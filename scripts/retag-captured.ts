/**
 * Retag machine-created cards with the CURRENT tagging rules.
 *
 * Cards captured from Gmail before subject-based tagging shipped — or captured
 * while TEST_SUBJECTS was unset in the deployment — carry only `#auto`. They
 * therefore sit in the funnel and count as pipeline, even though they are
 * deliverability tests or mail to your own team.
 *
 * This replays `tagsForCapturedSend` over cards that already carry `#auto`,
 * using each card's stored subject (`digest`) and address, and ADDS whatever
 * the rules now produce.
 *
 * Two deliberate limits:
 *   · only `#auto` cards are considered — a card a person created by hand is
 *     theirs, and its tags are not ours to rewrite;
 *   · tags are only ever added, never removed, so a hand-added `#lisbon`
 *     survives and an incorrect guess can be undone in the UI.
 *
 * Dry run by default. Nothing is written without --apply.
 *
 *   npx tsx scripts/retag-captured.ts                 # show what would change
 *   npx tsx scripts/retag-captured.ts --apply         # write it
 *   npx tsx scripts/retag-captured.ts --owner=a@b.com # one user only
 */
import { Client } from "pg";
import { tagConfigFromEnv, tagsForCapturedSend } from "../src/lib/outbound-tags";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const url = process.env.DATABASE_OWNER_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_OWNER_URL / DATABASE_URL not set");

const apply = process.argv.includes("--apply");
const owner = process.argv.find((a) => a.startsWith("--owner="))?.slice("--owner=".length)?.toLowerCase();

type Row = { id: string; name: string; email: string | null; digest: string | null; tags: string[]; owner: string };

async function main() {
  const config = tagConfigFromEnv();
  console.log("rules in effect (from this shell's environment):");
  console.log(`  TEST_SUBJECTS   ${config.testSubjects.join(" | ") || "(none)"}`);
  console.log(`  WARMUP_SUBJECTS ${config.warmupSubjects.join(" | ") || "(none)"}`);
  console.log(`  TEAM_DOMAIN     ${config.teamDomains.join(" | ") || "(none)"}`);
  if (!config.testSubjects.length && !config.warmupSubjects.length && !config.teamDomains.length) {
    console.log("\n  Nothing is configured, so nothing can be tagged. Set them in .env.local first.");
    process.exit(1);
  }

  // Managed Postgres requires TLS; a local scratch container has none, so asking
  // for it there fails the connection outright.
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url!);
  const c = new Client({ connectionString: url, ssl: local ? undefined : { rejectUnauthorized: false } });
  await c.connect();

  const res = await c.query<Row>(
    `SELECT ct.id, ct.name, ct.email, ct.digest, ct.tags, au.email AS owner
     FROM contact ct JOIN app_user au ON au.id = ct.owner_id
     WHERE 'auto' = ANY(ct.tags) ${owner ? "AND lower(au.email) = $1" : ""}
     ORDER BY au.email, ct.last_activity_at DESC`,
    owner ? [owner] : [],
  );

  console.log(`\n${res.rowCount} machine-created card(s) examined\n`);

  let changed = 0;
  for (const r of res.rows) {
    if (!r.email) continue;
    const proposed = tagsForCapturedSend({ subject: r.digest, recipientEmail: r.email }, config);
    const added = proposed.filter((t) => !r.tags.includes(t));
    if (added.length === 0) continue;
    changed++;
    console.log(`  ${apply ? "+" : "would add"} ${added.map((t) => `#${t}`).join(" ")}  →  ${r.name} <${r.email}>`);
    console.log(`      subject: ${r.digest ?? "(none)"}`);
    if (apply) {
      // Union in SQL rather than writing the array we computed, so a concurrent
      // edit in the UI between the SELECT and the UPDATE isn't clobbered.
      await c.query(
        `UPDATE contact SET tags = ARRAY(SELECT DISTINCT unnest(tags || $2::text[])) WHERE id = $1`,
        [r.id, added],
      );
    }
  }

  await c.end();
  if (changed === 0) {
    console.log("  nothing to change — every captured card already matches the current rules");
  } else if (apply) {
    console.log(`\n✓ ${changed} card(s) retagged. Reload the board.`);
  } else {
    console.log(`\n${changed} card(s) would change. Re-run with --apply to write.`);
  }
}

main().catch((e) => {
  console.error("retag failed:", e.message);
  process.exit(1);
});
