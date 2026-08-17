/**
 * Clear mail-warming cards off the board.
 *
 * The webhook now drops labelled warmup mail before it reaches a card, but that
 * only helps mail that has yet to arrive. Everything Apollo and Instantly sent
 * while the gate did not exist is already on the board as ordinary `#auto`
 * cards, sitting in the funnel and counting as pipeline.
 *
 * Asks Gmail, per card, whether that address appears under a warmup label —
 * rather than enumerating the label, which holds hundreds of thousands of
 * messages to the board's hundreds of cards.
 *
 * Two deliberate limits, the same ones retag-captured.ts draws:
 *   · only `#auto` cards are considered. A card a person made by hand is
 *     theirs, whatever Gmail thinks of the address;
 *   · dry run unless --apply, because the default action deletes.
 *
 *   npx tsx scripts/purge-warmup.ts                 # show what would go
 *   npx tsx scripts/purge-warmup.ts --apply         # delete them
 *   npx tsx scripts/purge-warmup.ts --apply --tag   # keep them, tag #warmup
 *   npx tsx scripts/purge-warmup.ts --owner=a@b.com # one mailbox only
 *
 * Needs WARMUP_LABELS set, and DATABASE_OWNER_URL for the write.
 */
import { Client } from "pg";
import { envList } from "../src/lib/outbound-tags";
import { hasMessageWithAddress, listLabels, refreshAccessToken } from "../src/lib/gmail";
import { decryptToken } from "../src/lib/crypto";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const url = process.env.DATABASE_OWNER_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_OWNER_URL / DATABASE_URL not set");

const apply = process.argv.includes("--apply");
/** Keep the card, add `#warmup`. It then drops out of every stat and moves to
 *  the test column — the same end state, reversibly. */
const tagOnly = process.argv.includes("--tag");
const onlyOwner = process.argv.find((a) => a.startsWith("--owner="))?.slice("--owner=".length)?.toLowerCase();

const wanted = envList(process.env.WARMUP_LABELS);
if (wanted.length === 0) throw new Error("WARMUP_LABELS is not set — nothing to match on");

type Account = { owner_id: string; email: string; refresh_token: Buffer };
type Card = { id: string; name: string; email: string; tags: string[] };

async function main() {
  const db = new Client({ connectionString: url });
  await db.connect();

  console.log(`warmup labels: ${wanted.join(" | ")}`);
  console.log(apply ? (tagOnly ? "mode: APPLY (tag #warmup)" : "mode: APPLY (delete)") : "mode: dry run\n");

  const accounts = (
    await db.query<Account>(
      `SELECT owner_id, email, refresh_token FROM email_account
       WHERE refresh_token IS NOT NULL ${onlyOwner ? "AND lower(email) = $1" : ""}`,
      onlyOwner ? [onlyOwner] : [],
    )
  ).rows;
  if (accounts.length === 0) {
    console.log("no connected mailboxes");
    await db.end();
    return;
  }

  let hits = 0;
  for (const account of accounts) {
    console.log(`\n${account.email}`);
    // Encrypted at rest — the ciphertext would come back as invalid_grant.
    const accessToken = await refreshAccessToken(decryptToken(account.refresh_token));

    // Names → ids, because messages.list filters on ids and a person's label is
    // an opaque one.
    const labels = await listLabels(accessToken);
    const ids = [...labels.entries()]
      .filter(([, name]) => wanted.includes(name.trim().toLowerCase()))
      .map(([id]) => id);
    if (ids.length === 0) {
      // Loud rather than silent: "0 cards matched" reads like a clean board,
      // and a typo in WARMUP_LABELS produces exactly that.
      console.log(`  ! none of those labels exist here. Labels found: ${[...labels.values()].join(" | ")}`);
      continue;
    }
    console.log(`  matched ${ids.length} label(s)`);

    const cards = (
      await db.query<Card>(
        `SELECT id, name, email, tags FROM contact
         WHERE owner_id = $1 AND email IS NOT NULL AND 'auto' = ANY(tags)
         ORDER BY created_at`,
        [account.owner_id],
      )
    ).rows;
    console.log(`  ${cards.length} machine-created card(s) to check`);

    for (const card of cards) {
      let warmup = false;
      try {
        warmup = await hasMessageWithAddress(accessToken, ids, card.email);
      } catch (err) {
        console.error(`  ? ${card.email}: lookup failed, leaving alone —`, (err as Error).message);
        continue;
      }
      if (!warmup) continue;
      hits++;
      console.log(`  ${apply ? (tagOnly ? "tagged " : "deleted") : "would  "} ${card.name} <${card.email}>`);
      if (!apply) continue;
      if (tagOnly) {
        await db.query(
          `UPDATE contact SET tags = (SELECT array_agg(DISTINCT t) FROM unnest(tags || ARRAY['warmup']) t)
           WHERE id = $1`,
          [card.id],
        );
      } else {
        await db.query(`DELETE FROM contact WHERE id = $1`, [card.id]);
      }
    }
  }

  console.log(`\n${hits} warmup card(s) ${apply ? (tagOnly ? "tagged" : "deleted") : "found"}`);
  if (!apply && hits > 0) console.log("re-run with --apply to act on them");
  await db.end();
}

main().catch((err) => {
  console.error("✗ purge-warmup failed:", err);
  process.exit(1);
});
