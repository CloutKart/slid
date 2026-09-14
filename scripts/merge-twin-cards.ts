/**
 * Remove the empty twin cards that concurrent Gmail pushes left behind.
 *
 * Before applyOutboundSend and applyInboundReply took a per-person lock, two
 * webhook invocations reading the same history window could each create a card
 * for one send. The journal deduped the message, so the second card was left
 * with nothing on it: same owner, same address, same Gmail thread, created
 * within a second, no history.
 *
 * Deletes a card only when ALL of that holds, and only when it carries nothing
 * a person could have added since — no history, tasks, AI rows or attachments.
 * Anything else is reported and left alone, because a genuinely separate card
 * for the same address is a person's decision, not a race.
 *
 *   npx tsx scripts/merge-twin-cards.ts            # dry run
 *   npx tsx scripts/merge-twin-cards.ts --apply
 */
import { Client } from "pg";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const url = process.env.DATABASE_OWNER_URL;
if (!url) throw new Error("DATABASE_OWNER_URL is not set (owner role — this crosses users)");
const apply = process.argv.includes("--apply");

type Twin = { id: string; board: string; email: string; keeper: string; gap_ms: number; empty: boolean };

async function main() {
  const db = new Client({ connectionString: url });
  await db.connect();
  console.log(apply ? "mode: APPLY\n" : "mode: dry run\n");

  const rows = (
    await db.query<Twin>(
      `WITH ranked AS (
         SELECT c.*, first_value(c.id) OVER w AS keeper_id,
                first_value(c.created_at) OVER w AS keeper_at,
                row_number() OVER w AS rn
           FROM contact c
          WHERE c.email IS NOT NULL AND c.gmail_thread_id IS NOT NULL
         WINDOW w AS (PARTITION BY c.owner_id, lower(c.email), c.gmail_thread_id ORDER BY c.created_at, c.id)
       )
       SELECT r.id, u.email AS board, r.email, r.keeper_id AS keeper,
              (extract(epoch FROM r.created_at - r.keeper_at) * 1000)::int AS gap_ms,
              NOT EXISTS (SELECT 1 FROM journal_event j WHERE j.contact_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM task t WHERE t.contact_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM contact_ai a WHERE a.contact_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM attachment x WHERE x.contact_id = r.id) AS empty
         FROM ranked r JOIN app_user u ON u.id = r.owner_id
        WHERE r.rn > 1
        ORDER BY u.email, r.email`,
    )
  ).rows;

  // "Within a few seconds" is the race's fingerprint; a twin made minutes later
  // was made on purpose, or by something this script knows nothing about.
  const races = rows.filter((r) => r.empty && r.gap_ms <= 5000);
  const leave = rows.filter((r) => !races.includes(r));

  for (const r of races) console.log(`  ${apply ? "removing" : "would remove"}  ${r.board.padEnd(24)} ${r.email}  (+${r.gap_ms} ms)`);
  for (const r of leave) console.log(`  ! leaving     ${r.board.padEnd(24)} ${r.email}  (${r.empty ? `+${r.gap_ms} ms apart` : "has its own history"})`);

  if (!apply || races.length === 0) {
    console.log(`\n${races.length} twin card(s) ${apply ? "to remove" : "would be removed"}`);
    await db.end();
    return;
  }
  await db.query("BEGIN");
  try {
    const res = await db.query(`DELETE FROM contact WHERE id = ANY($1::uuid[])`, [races.map((r) => r.id)]);
    await db.query("COMMIT");
    console.log(`\n✓ removed ${res.rowCount} twin card(s)`);
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  }
  await db.end();
}

main().catch((err) => {
  console.error("✗ merge-twin-cards failed:", err);
  process.exit(1);
});
