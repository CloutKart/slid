/**
 * TEMPORARY. Removes the demo/seed rows that an early `npm run db:apply` left in
 * a real database. DRY RUN BY DEFAULT — prints what it would delete and changes
 * nothing. Pass --delete to actually remove them.
 *
 *   npx tsx scripts/_cleanup-demo.ts            # show only
 *   npx tsx scripts/_cleanup-demo.ts --delete   # remove
 *
 * Only ever touches the three fixed seed UUIDs from db/seed.sql. Deleting an
 * app_user cascades to that user's contacts, journal, tasks, mailbox row and
 * attachments — which is the point, but it is why the dry run prints every card
 * first: if anything real was ever put on a demo board, you want to see it now.
 */
import { Client } from "pg";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const url = process.env.DATABASE_OWNER_URL;
if (!url) throw new Error("DATABASE_OWNER_URL is not set");

const DEMO_USERS = [
  "00000000-0000-0000-0000-000000000001", // founder@cloutkart.com (Priya)
  "00000000-0000-0000-0000-00000000000a", // alice@cloutkart.com
  "00000000-0000-0000-0000-00000000000b", // bob@cloutkart.com
  "00000000-0000-0000-0000-00000000000c", // carol@tryonepatch.com
  "00000000-0000-0000-0000-00000000000d", // dev@tryonepatch.com
];

const doDelete = process.argv.includes("--delete");

async function main() {
  const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await c.connect();

  const users = await c.query<{ id: string; email: string; name: string | null; role: string }>(
    `SELECT id, email, name, role FROM app_user WHERE id = ANY($1::uuid[]) ORDER BY email`,
    [DEMO_USERS],
  );
  if (users.rows.length === 0) {
    console.log("No demo users present — nothing to do.");
    await c.end();
    return;
  }

  console.log("Demo users found:");
  for (const u of users.rows) console.log(`  ${u.email}  (${u.name ?? "—"}, role=${u.role})`);

  const cards = await c.query<{ owner: string; name: string; company: string | null; stage: string; events: number }>(
    `SELECT au.email AS owner, ct.name, ct.company, ct.stage,
            (SELECT count(*)::int FROM journal_event j WHERE j.contact_id = ct.id) AS events
     FROM contact ct JOIN app_user au ON au.id = ct.owner_id
     WHERE ct.owner_id = ANY($1::uuid[])
     ORDER BY au.email, ct.name`,
    [DEMO_USERS],
  );
  console.log(`\nCards on those boards (${cards.rows.length}) — everything here is deleted too:`);
  for (const r of cards.rows) {
    console.log(`  ${r.owner.padEnd(24)} ${r.name} · ${r.company ?? "—"} · ${r.stage} · ${r.events} journal`);
  }

  // Anything the demo boards own that is NOT part of the original seed would be
  // real data someone added by hand — worth shouting about before cascading.
  const strays = await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM contact
     WHERE owner_id = ANY($1::uuid[])
       AND NOT (id::text LIKE 'a0000000-%' OR id::text LIKE 'b0000000-%' OR id::text LIKE 'c0000000-%')`,
    [DEMO_USERS],
  );
  if (strays.rows[0].n > 0) {
    console.log(`\n⚠  ${strays.rows[0].n} card(s) on these boards are NOT from the seed —`);
    console.log("   someone may have added real work here. Review before deleting.");
  }

  if (!doDelete) {
    console.log("\nDRY RUN — nothing was changed. Re-run with --delete to remove the above.");
    await c.end();
    return;
  }

  const res = await c.query(`DELETE FROM app_user WHERE id = ANY($1::uuid[])`, [DEMO_USERS]);
  console.log(`\n✓ deleted ${res.rowCount} demo user(s) and everything cascading from them`);
  const left = await c.query<{ users: number; contacts: number }>(
    `SELECT (SELECT count(*)::int FROM app_user) AS users, (SELECT count(*)::int FROM contact) AS contacts`,
  );
  console.log(`  remaining: users=${left.rows[0].users}  contacts=${left.rows[0].contacts}`);
  await c.end();
}

main().catch((e) => {
  console.error("cleanup failed:", e.message);
  process.exit(1);
});
