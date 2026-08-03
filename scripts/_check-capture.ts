/**
 * TEMPORARY, READ-ONLY. A before/after view of Gmail capture, so you can send a
 * test email and see exactly what slid did with it. Changes nothing.
 *
 * Usage:
 *   npx tsx scripts/_check-capture.ts        # snapshot
 *   …send a test email…
 *   npx tsx scripts/_check-capture.ts        # snapshot again and compare
 */
import { Client } from "pg";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const url = process.env.DATABASE_OWNER_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_OWNER_URL / DATABASE_URL not set");

async function main() {
  const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await c.connect();

  // 1. The watch. Everything below depends on it: no watch, no captures at all.
  console.log("Gmail watch (the dependency for ALL of this):");
  const watches = await c.query<{ owner: string; mailbox: string; expiration: string | null }>(
    `SELECT au.email AS owner, ea.email AS mailbox, ea.watch_expiration AS expiration
     FROM email_account ea JOIN app_user au ON au.id = ea.owner_id
     ORDER BY au.email`,
  );
  if (watches.rowCount === 0) console.log("  ✗ no connected mailbox at all");
  for (const w of watches.rows) {
    const exp = w.expiration ? new Date(w.expiration) : null;
    const live = exp !== null && exp.getTime() > Date.now();
    console.log(
      `  ${live ? "✓" : "✗"} ${w.mailbox.padEnd(28)} ${
        !exp ? "watch NEVER enabled" : live ? `active until ${exp.toLocaleString()}` : `EXPIRED ${exp.toLocaleString()}`
      }`,
    );
    if (!live) {
      console.log("      → nothing will be captured. Click 'enable gmail replies' on the board.");
    }
  }

  // 2. What has actually been captured recently.
  console.log("\nCaptured sends (via='gmail'), most recent first:");
  const sends = await c.query<{ at: string; body: string; contact: string; email: string | null }>(
    `SELECT j.occurred_at AS at, left(coalesce(j.body,''), 48) AS body,
            ct.name AS contact, ct.email
     FROM journal_event j JOIN contact ct ON ct.id = j.contact_id
     WHERE j.kind = 'sent' AND j.via = 'gmail'
     ORDER BY j.occurred_at DESC LIMIT 8`,
  );
  if (sends.rowCount === 0) {
    console.log("  (none yet — if you've just sent one, give the webhook ~10s and re-run)");
  }
  for (const s of sends.rows) {
    console.log(`  ${new Date(s.at).toLocaleString()}  ${s.contact} <${s.email ?? "?"}>  "${s.body}"`);
  }

  // 3. Cards the capture created, and whether enrichment filled them in.
  console.log("\nCards auto-created in Reached out (newest 8):");
  const cards = await c.query<{
    name: string; email: string | null; company: string | null; role: string | null;
    digest: string | null; created: string;
  }>(
    `SELECT name, email, company, role_title AS role, left(coalesce(digest,''), 40) AS digest, created_at AS created
     FROM contact
     WHERE stage = 'contacted' AND channel = 'email'
     ORDER BY created_at DESC LIMIT 8`,
  );
  for (const r of cards.rows) {
    console.log(
      `  ${new Date(r.created).toLocaleString()}  ${r.name}\n` +
        `      email:   ${r.email ?? "—"}\n` +
        `      company: ${r.company ?? "— (blank: free provider, or the domain gave nothing)"}\n` +
        `      role:    ${r.role ?? "— (fills in when they reply, from their signature)"}\n` +
        `      hook:    ${r.digest || "—"}`,
    );
  }

  const counts = await c.query<{ sent24: number; total: number }>(
    `SELECT
       (SELECT count(*)::int FROM journal_event
         WHERE kind='sent' AND via='gmail' AND occurred_at >= now() - interval '24 hours') AS sent24,
       (SELECT count(*)::int FROM journal_event WHERE kind='sent' AND via='gmail') AS total`,
  );
  console.log(`\nTotals: ${counts.rows[0].sent24} sent in the last 24h · ${counts.rows[0].total} captured all time`);

  await c.end();
}

main().catch((e) => {
  console.error("check failed:", e.message);
  process.exit(1);
});
