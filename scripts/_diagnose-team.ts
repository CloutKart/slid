/**
 * TEMPORARY, READ-ONLY. Explains why the board-switcher dropdown is or isn't
 * showing for a given user. Changes nothing.
 *
 * Usage: npx tsx scripts/_diagnose-team.ts rounak@tryonepatch.com
 */
import { Client } from "pg";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const email = (process.argv[2] ?? "rounak@tryonepatch.com").toLowerCase();
const url = process.env.DATABASE_OWNER_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_OWNER_URL / DATABASE_URL not set");

async function main() {
  const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await c.connect();

  console.log(`looking at: ${email}\n`);

  const me = await c.query<{ id: string; email: string; org: string | null; role: string }>(
    `SELECT id, email, org, role FROM app_user WHERE lower(email) = $1`,
    [email],
  );
  if (me.rowCount === 0) {
    console.log("✗ that user has never signed in — no app_user row exists.");
    await c.end();
    return;
  }
  const u = me.rows[0];
  console.log(`  user     id=${u.id}`);
  console.log(`  role     ${u.role}`);
  console.log(`  org      ${u.org ?? "(NULL — they signed in before orgs existed; a fresh sign-in sets it)"}`);

  const orgs = await c.query<{ domain: string; read_across: boolean }>(
    `SELECT domain, read_across FROM org ORDER BY domain`,
  );
  console.log(`\n  org table (${orgs.rowCount} row(s)):`);
  if (orgs.rowCount === 0) console.log("    (empty — rows are written at sign-in)");
  for (const o of orgs.rows) console.log(`    ${o.domain.padEnd(24)} read_across=${o.read_across}`);

  const mates = await c.query<{ email: string; name: string | null }>(
    `SELECT email, name FROM app_user WHERE org = $1 ORDER BY email`,
    [u.org],
  );
  console.log(`\n  people in ${u.org ?? "(no org)"} (${mates.rowCount}):`);
  for (const m of mates.rows) console.log(`    ${m.email}${m.name ? ` (${m.name})` : ""}`);

  // Exactly the query lib/queries.ts listTeam runs for a non-founder.
  const team = await c.query(
    `SELECT u.id, u.name, u.email, u.role
     FROM app_user u
     JOIN app_user me ON me.id = $1
     JOIN org o       ON o.domain = me.org AND o.read_across
     WHERE u.org = me.org
     ORDER BY (u.id = $1) DESC, u.name ASC`,
    [u.id],
  );

  console.log(`\n  listTeam() returns ${team.rowCount} row(s) → dropdown ${(team.rowCount ?? 0) > 1 ? "SHOWS" : "HIDDEN"}`);
  console.log("\n  verdict:");
  if (u.role === "founder") {
    console.log("    they're a founder — they get every user regardless of org.");
  } else if (!u.org) {
    console.log("    ✗ no org on their row. They must sign out and back in.");
  } else {
    const orgRow = orgs.rows.find((o) => o.domain === u.org);
    if (!orgRow) {
      console.log(`    ✗ no org row for '${u.org}'. Written at sign-in — have them sign in again.`);
    } else if (!orgRow.read_across) {
      console.log(`    ✗ '${u.org}' has read_across=false.`);
      console.log("      ORG_READ_ACROSS is probably not set in Vercel Production. Set it,");
      console.log("      redeploy, then have a member of that org sign in again — login is");
      console.log("      what copies the env value into this table.");
    } else if ((mates.rowCount ?? 0) < 2) {
      console.log(`    ✓ config is correct, but '${u.org}' only has ${mates.rowCount} user.`);
      console.log("      There is nobody else to switch to, so the dropdown is correctly hidden.");
      console.log("      It appears once a second person from that domain signs in.");
    } else {
      console.log("    ✓ everything looks right — the dropdown should be showing.");
    }
  }

  await c.end();
}

main().catch((e) => {
  console.error("diagnose failed:", e.message);
  process.exit(1);
});
