/**
 * Remove the seeded demo people — Priya, Alice, Bob, Carol, Dev.
 *
 * db/seed.sql exists for scratch databases, and `npm run db:apply` is the only
 * thing that loads it. Run against a real deployment even once and those five
 * stay: they hold boards, they appear on the team roster, and an observer
 * picking a member sees them alongside the actual team.
 *
 * Targeted by the seed's fixed UUIDs, not by name. "Alice" is a name a real
 * colleague can have; `00000000-0000-0000-0000-00000000000a` is not an id
 * gen_random_uuid() will ever produce. The email must match the seed's too, so
 * a row that has been repurposed for a real person is left alone and reported.
 *
 * Every owned table is ON DELETE CASCADE from app_user, so removing the user
 * removes their cards, history, tasks, AI rows, tokens and braincell log with
 * them — one delete, nothing orphaned.
 *
 *   npx tsx scripts/purge-demo-users.ts           # dry run
 *   npx tsx scripts/purge-demo-users.ts --apply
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

/** id → email, exactly as db/seed.sql writes them. Both must match. */
const SEEDED: [string, string][] = [
  ["00000000-0000-0000-0000-000000000001", "founder@cloutkart.com"],
  ["00000000-0000-0000-0000-00000000000a", "alice@cloutkart.com"],
  ["00000000-0000-0000-0000-00000000000b", "bob@cloutkart.com"],
  ["00000000-0000-0000-0000-00000000000c", "carol@tryonepatch.com"],
  ["00000000-0000-0000-0000-00000000000d", "dev@tryonepatch.com"],
];

type Found = { id: string; email: string; name: string | null; role: string; cards: number };

async function main() {
  const db = new Client({ connectionString: url });
  await db.connect();
  console.log(apply ? "mode: APPLY — this deletes\n" : "mode: dry run\n");

  const rows = (
    await db.query<Found>(
      `SELECT u.id, u.email, u.name, u.role,
              (SELECT count(*)::int FROM contact c WHERE c.owner_id = u.id) AS cards
         FROM app_user u
        WHERE u.id = ANY($1::uuid[])
        ORDER BY u.name`,
      [SEEDED.map(([id]) => id)],
    )
  ).rows;

  if (rows.length === 0) {
    console.log("no seeded demo users here — nothing to remove");
    await db.end();
    return;
  }

  const expected = new Map(SEEDED);
  const safe = rows.filter((r) => expected.get(r.id) === r.email.toLowerCase());
  const repurposed = rows.filter((r) => expected.get(r.id) !== r.email.toLowerCase());

  for (const r of safe) {
    console.log(`  ${apply ? "removing" : "would remove"}  ${(r.name ?? "?").padEnd(8)} ${r.email.padEnd(26)} ${r.role.padEnd(8)} ${r.cards} card(s)`);
  }
  for (const r of repurposed) {
    // A seeded id carrying somebody else's address is not a demo account any
    // more. Deleting it would take a real person's board with it.
    console.log(`  ! LEAVING   ${(r.name ?? "?").padEnd(8)} ${r.email} — seeded id, but not the seeded address`);
  }

  if (!apply) {
    console.log(`\ndry run — nothing deleted. ${safe.length} user(s) would go, with everything they own.`);
    await db.end();
    return;
  }
  if (safe.length === 0) {
    console.log("\nnothing safe to remove");
    await db.end();
    return;
  }

  await db.query("BEGIN");
  try {
    const res = await db.query(`DELETE FROM app_user WHERE id = ANY($1::uuid[])`, [safe.map((r) => r.id)]);
    await db.query("COMMIT");
    console.log(`\n✓ removed ${res.rowCount} demo user(s) and everything they owned`);
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  }
  await db.end();
}

main().catch((err) => {
  console.error("✗ purge-demo-users failed:", err);
  process.exit(1);
});
