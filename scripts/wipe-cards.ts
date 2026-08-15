/**
 * Delete cards — everyone's, or one person's.
 *
 * THIS IS NOT A RESET. Gmail's push delivers only new mail and history.list
 * will not reach back more than about a week, so nothing deleted here comes
 * back on its own. Whatever goes is gone until someone reaches out again.
 *
 * What a card takes with it, from the foreign keys in db/schema.sql:
 *   journal_event  CASCADE   every send, reply, stage change and note
 *   task           CASCADE   every task attached to it
 *   contact_ai     CASCADE   digest, brief, drafts, intent
 *   attachment     CASCADE   files on the card
 *   ai_event       SET NULL  the braincell entry survives, orphaned — which is
 *                            the point of writing the person's name into the
 *                            summary at log time
 *
 * Analytics is computed from contact + journal_event, so every stat for every
 * affected user goes to zero at the same time.
 *
 *   npx tsx scripts/wipe-cards.ts                      # dry run, counts per user
 *   npx tsx scripts/wipe-cards.ts --owner=a@b.com --apply
 *   npx tsx scripts/wipe-cards.ts --apply --all-users  # everyone. Read it twice.
 *   npx tsx scripts/wipe-cards.ts --auto-only --apply --all-users
 *
 * --all-users is required rather than implied: wiping every board in the
 * deployment should not be what happens when you forget an argument.
 */
import { Client } from "pg";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

// The OWNER url deliberately: this deletes across every user, which is exactly
// what RLS exists to stop the app role from doing.
const url = process.env.DATABASE_OWNER_URL;
if (!url) throw new Error("DATABASE_OWNER_URL is not set (owner role — the app role cannot cross users)");

const apply = process.argv.includes("--apply");
const allUsers = process.argv.includes("--all-users");
/** Only machine-created cards. Leaves anything a person added by hand. */
const autoOnly = process.argv.includes("--auto-only");
const onlyOwner = process.argv.find((a) => a.startsWith("--owner="))?.slice("--owner=".length)?.toLowerCase();

if (!onlyOwner && !allUsers) {
  throw new Error(
    "refusing to touch every board without --all-users (or name one with --owner=someone@example.com)",
  );
}

type Row = {
  user_id: string;
  email: string;
  name: string | null;
  cards: number;
  events: number;
  tasks: number;
  ai: number;
  attachments: number;
  orphaned: number;
};

const scope = autoOnly ? "'auto' = ANY(c.tags)" : "TRUE";

async function main() {
  const db = new Client({ connectionString: url });
  await db.connect();

  console.log(autoOnly ? "scope: machine-created (#auto) cards only" : "scope: EVERY card");
  console.log(onlyOwner ? `owner: ${onlyOwner}` : "owner: every user in this deployment");
  console.log(apply ? "mode: APPLY — this deletes\n" : "mode: dry run\n");

  const rows = (
    await db.query<Row>(
      `SELECT u.id AS user_id, u.email, u.name,
              count(c.id)::int AS cards,
              (SELECT count(*)::int FROM journal_event j
                 JOIN contact jc ON jc.id = j.contact_id
                WHERE jc.owner_id = u.id AND ${scope.replace(/\bc\./g, "jc.")}) AS events,
              (SELECT count(*)::int FROM task t
                 JOIN contact tc ON tc.id = t.contact_id
                WHERE tc.owner_id = u.id AND ${scope.replace(/\bc\./g, "tc.")}) AS tasks,
              (SELECT count(*)::int FROM contact_ai a
                 JOIN contact ac ON ac.id = a.contact_id
                WHERE ac.owner_id = u.id AND ${scope.replace(/\bc\./g, "ac.")}) AS ai,
              (SELECT count(*)::int FROM attachment at
                 JOIN contact atc ON atc.id = at.contact_id
                WHERE atc.owner_id = u.id AND ${scope.replace(/\bc\./g, "atc.")}) AS attachments,
              (SELECT count(*)::int FROM ai_event e
                 JOIN contact ec ON ec.id = e.contact_id
                WHERE ec.owner_id = u.id AND ${scope.replace(/\bc\./g, "ec.")}) AS orphaned
         FROM app_user u
         LEFT JOIN contact c ON c.owner_id = u.id AND ${scope}
        WHERE ($1::text IS NULL OR lower(u.email) = $1)
        GROUP BY u.id, u.email, u.name
        HAVING count(c.id) > 0
        ORDER BY count(c.id) DESC`,
      [onlyOwner ?? null],
    )
  ).rows;

  if (rows.length === 0) {
    console.log("nothing matches — no cards would be deleted");
    await db.end();
    return;
  }

  const total = { cards: 0, events: 0, tasks: 0, ai: 0, attachments: 0, orphaned: 0 };
  for (const r of rows) {
    console.log(
      `  ${(r.name ?? r.email).padEnd(22)} ${String(r.cards).padStart(5)} cards  ` +
        `${String(r.events).padStart(6)} history  ${String(r.tasks).padStart(4)} tasks  ` +
        `${String(r.ai).padStart(4)} ai  ${String(r.attachments).padStart(3)} files  ` +
        `${String(r.orphaned).padStart(4)} braincell entries orphaned`,
    );
    total.cards += r.cards;
    total.events += r.events;
    total.tasks += r.tasks;
    total.ai += r.ai;
    total.attachments += r.attachments;
    total.orphaned += r.orphaned;
  }
  console.log(
    `\n  TOTAL${" ".repeat(18)}${String(total.cards).padStart(5)} cards  ` +
      `${String(total.events).padStart(6)} history  ${String(total.tasks).padStart(4)} tasks  ` +
      `${String(total.ai).padStart(4)} ai  ${String(total.attachments).padStart(3)} files  ` +
      `${String(total.orphaned).padStart(4)} braincell entries orphaned`,
  );

  if (!apply) {
    console.log("\ndry run — nothing was deleted. Re-run with --apply to do it.");
    await db.end();
    return;
  }

  // One transaction: a wipe that half-finished would leave boards in a state
  // nobody chose and nobody can describe.
  await db.query("BEGIN");
  try {
    const res = await db.query(
      `DELETE FROM contact c
        USING app_user u
        WHERE c.owner_id = u.id
          AND ($1::text IS NULL OR lower(u.email) = $1)
          AND ${scope}`,
      [onlyOwner ?? null],
    );
    await db.query("COMMIT");
    console.log(`\n✓ deleted ${res.rowCount} card(s), and everything the cascades take with them`);
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  }
  await db.end();
}

main().catch((err) => {
  console.error("✗ wipe-cards failed:", err);
  process.exit(1);
});
