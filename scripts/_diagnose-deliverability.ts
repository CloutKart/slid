/**
 * TEMPORARY, READ-ONLY. Explains why the deliverability panel isn't showing.
 * Changes nothing.
 *
 * Usage: npx tsx scripts/_diagnose-deliverability.ts [you@domain.com]
 */
import { Client } from "pg";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const url = process.env.DATABASE_OWNER_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_OWNER_URL / DATABASE_URL not set");
const who = process.argv[2]?.toLowerCase() ?? null;

let bad = 0;
const check = (l: string, ok: boolean, detail = "") => {
  console.log(`  ${ok ? "✓" : "✗"} ${l}${detail ? ` — ${detail}` : ""}`);
  if (!ok) bad++;
};

async function main() {
  const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await c.connect();

  console.log("migration state (the route reads all of these):");
  const col = async (t: string, n: string) =>
    (
      await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name=$1 AND column_name=$2`,
        [t, n],
      )
    ).rows[0].n === 1;

  const needed: [string, string][] = [
    ["journal_event", "via"],
    ["journal_event", "bounce_kind"],
    ["email_account", "warmup_started_at"],
    ["email_account", "daily_send_plateau"],
    ["email_account", "watch_expiration"],
    ["contact", "email_status"],
    ["contact", "bounced_at"],
  ];
  let allPresent = true;
  for (const [t, n] of needed) {
    const ok = await col(t, n);
    check(`${t}.${n}`, ok);
    if (!ok) allPresent = false;
  }

  if (!allPresent) {
    // Report only what the MISSING columns actually break. A blanket "everything
    // is broken" is worse than useless when six of seven columns are present.
    const missing = [];
    for (const [t, n] of needed) if (!(await col(t, n))) missing.push(`${t}.${n}`);
    console.log(`\n  ⚠  Missing: ${missing.join(", ")}`);
    console.log("     Consequences of these specific columns:");
    if (missing.some((m) => m.endsWith(".bounce_kind"))) {
      console.log("       · bounceStats() throws → /api/deliverability 500s → the whole");
      console.log("         stats panel hides itself");
      console.log("       · applyBounce() throws → bounces are silently not recorded");
    }
    if (missing.includes("contact.email_status")) {
      console.log("       · CONTACT_COLS selects it, so adding a contact / moving a card fail too");
    }
    if (missing.includes("journal_event.via")) {
      console.log("       · 24h sending volume cannot be counted");
    }
    console.log("\n     Fix:  npm run db:migrate");
    await c.end();
    process.exit(1);
  }

  console.log("\nconnected mailbox (the panel only renders when one exists):");
  const accounts = await c.query<{ email: string; owner: string; has_token: boolean }>(
    `SELECT ea.email, au.email AS owner, (ea.refresh_token IS NOT NULL) AS has_token
     FROM email_account ea JOIN app_user au ON au.id = ea.owner_id
     ${who ? "WHERE lower(au.email) = $1" : ""}
     ORDER BY au.email`,
    who ? [who] : [],
  );
  if (accounts.rowCount === 0) {
    check(who ? `${who} has a connected mailbox` : "any connected mailbox exists", false, "none found");
    console.log("\n  The panel is hidden because the route returns { connected: false }.");
    console.log("  Connect Gmail on the board first.");
  } else {
    for (const a of accounts.rows) {
      check(`${a.owner} → ${a.email}`, true, a.has_token ? "refresh token present" : "NO refresh token");
    }
  }

  console.log("\nwhat the panel would show:");
  const stats = await c.query<{ sent24: number; bounced: number }>(
    `SELECT
       (SELECT count(*)::int FROM journal_event
         WHERE kind='sent' AND via='gmail' AND occurred_at >= now() - interval '24 hours') AS sent24,
       (SELECT count(*)::int FROM contact WHERE email_status = 'hard_bounce') AS bounced`,
  );
  console.log(`    sent in last 24h (via=gmail): ${stats.rows[0].sent24}`);
  console.log(`    hard-bounced contacts:        ${stats.rows[0].bounced}`);
  if (stats.rows[0].sent24 === 0) {
    console.log("    (0 is expected until someone re-clicks 'enable gmail replies' —");
    console.log("     a watch registered before this week doesn't report SENT at all)");
  }

  await c.end();
  console.log(bad === 0 ? "\n✓ nothing blocking the panel at the database level" : `\n✗ ${bad} problem(s)`);
}

main().catch((e) => {
  console.error("diagnose failed:", e.message);
  process.exit(1);
});
