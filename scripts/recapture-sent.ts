/**
 * Re-import sent mail that slid missed — or lost.
 *
 * The webhook is push-driven: Gmail notifies slid once, and history.list will
 * not reach back much past a week. So a card deleted by mistake, or a send that
 * arrived while the mailbox was disconnected, does not come back on its own.
 *
 * This replays chosen messages through the SAME path the webhook uses —
 * outboundVerdict decides whether it may create a card, applyOutboundSend
 * writes it, tagsForCapturedSend labels it — so the result is the card slid
 * would have made at the time, not a hand-typed approximation. Re-running is
 * safe: applyOutboundSend dedupes on the Gmail message id.
 *
 *   npx tsx scripts/recapture-sent.ts --owner=rounak@tryonepatch.com \
 *     --query='in:sent newer_than:7d' --apply
 *
 * Anything Gmail search takes works in --query. Dry run without --apply.
 */
import { Client } from "pg";
import {
  getMessage,
  isWarmupLabelledMessage,
  outboundVerdict,
  refreshAccessToken,
  searchMessages,
} from "../src/lib/gmail";
import { applyOutboundSend } from "../src/lib/email-account";
import { decryptToken } from "../src/lib/crypto";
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
const query = process.argv.find((a) => a.startsWith("--query="))?.slice("--query=".length);
const limit = Number(process.argv.find((a) => a.startsWith("--limit="))?.slice("--limit=".length) ?? 25);

if (!owner) throw new Error("--owner=<mailbox> is required");
if (!query) throw new Error("--query=<gmail search> is required, e.g. --query='in:sent newer_than:7d'");

async function main() {
  const db = new Client({ connectionString: url });
  await db.connect();

  const account = (
    await db.query<{ owner_id: string; email: string; refresh_token: Buffer }>(
      `SELECT owner_id, email, refresh_token FROM email_account
        WHERE lower(email) = $1 AND refresh_token IS NOT NULL`,
      [owner],
    )
  ).rows[0];
  if (!account) throw new Error(`no connected mailbox for ${owner}`);

  const tagConfig = tagConfigFromEnv();
  // Decrypted, not read raw: tokens are encrypted at rest, and handing the
  // ciphertext to Google returns a confusing invalid_grant rather than
  // anything that says "you forgot to decrypt this".
  const accessToken = await refreshAccessToken(decryptToken(account.refresh_token));
  const ids = await searchMessages(accessToken, query!, limit);

  console.log(`${account.email} — ${ids.length} message(s) matching: ${query}`);
  console.log(apply ? "mode: APPLY\n" : "mode: dry run\n");

  let created = 0;
  let skipped = 0;
  for (const id of ids) {
    const msg = await getMessage(accessToken, id);

    // The same gate the webhook applies first. Re-importing a window of sent
    // mail must not drag the warmup back in behind the real outreach.
    if (await isWarmupLabelledMessage(accessToken, account.email, msg.labelIds, tagConfig)) {
      console.log(`  – warmup           ${msg.subject ?? "(no subject)"}`);
      skipped++;
      continue;
    }

    const verdict = outboundVerdict(msg, account.email);
    if (!verdict.capture) {
      console.log(`  – ${verdict.reason.padEnd(16)} ${msg.subject ?? "(no subject)"}`);
      skipped++;
      continue;
    }

    for (const recipient of verdict.recipients) {
      console.log(
        `  ${apply ? "+" : "would add"} ${(recipient.name ?? recipient.email).padEnd(22)} ` +
          `<${recipient.email}>  ${msg.subject ?? ""}`,
      );
      if (!apply) {
        created++;
        continue;
      }
      const res = await applyOutboundSend(account.owner_id, {
        recipient,
        threadId: msg.threadId,
        // Exactly the id the webhook would have used, so a card recovered here
        // and the same message arriving again are one card, not two.
        messageId: verdict.recipients.length > 1 ? `${msg.id}:${recipient.email}` : msg.id,
        snippet: msg.body || msg.snippet,
        subject: msg.subject,
        mayCreate: true,
        tags: tagsForCapturedSend({ subject: msg.subject, recipientEmail: recipient.email }, tagConfig),
      });
      if (res.duplicate) console.log(`      (already on the board — left alone)`);
      created++;

      // Date the card when the mail was SENT, not when the replay ran.
      //
      // applyOutboundSend stamps now(), which is right for the webhook — it
      // sees mail as it arrives. A re-import is by definition of an old
      // message, and now() would tell the board a three-day-old send happened
      // this minute: wrong on the card, and wrong again in the follow-up
      // timer, which is the number that decides when it nags.
      //
      // Only ever moves the date BACKWARDS, so a card that has since had real
      // activity is not dragged into the past by a replay.
      if (msg.internalDate && res.contactId) {
        await db.query(
          `UPDATE contact SET last_activity_at = $2
            WHERE id = $1 AND last_activity_at > $2`,
          [res.contactId, new Date(msg.internalDate).toISOString()],
        );
      }
    }
  }

  console.log(`\n${created} card(s) ${apply ? "written" : "would be written"}, ${skipped} message(s) skipped`);
  if (!apply) console.log("re-run with --apply to write them");
  await db.end();
}

main().catch((err) => {
  console.error("✗ recapture-sent failed:", err);
  process.exit(1);
});
