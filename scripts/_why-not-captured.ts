/**
 * TEMPORARY, READ-ONLY. Answers "why didn't that sent email show up in slid?"
 *
 * Reads the most recent messages from the connected mailbox's SENT folder and
 * runs each one through the EXACT functions the webhook uses, printing the
 * verdict and the reason. Makes no writes to Gmail or the database.
 *
 * Usage: npx tsx scripts/_why-not-captured.ts [count]
 */
import { Client } from "pg";
import { decryptToken } from "@/lib/crypto";
import {
  getMessage,
  isOutboundSend,
  outboundVerdict,
  recipientDisplayName,
  refreshAccessToken,
} from "@/lib/gmail";
import { companyFromEmail } from "@/lib/contact-enrich";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const url = process.env.DATABASE_OWNER_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_OWNER_URL / DATABASE_URL not set");
const COUNT = Number(process.argv[2] ?? 5);

async function main() {
  const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await c.connect();

  const acct = await c.query<{
    owner: string; mailbox: string; refresh_token: Buffer | null; watch_expiration: string | null;
  }>(
    `SELECT au.email AS owner, ea.email AS mailbox, ea.refresh_token, ea.watch_expiration
     FROM email_account ea JOIN app_user au ON au.id = ea.owner_id
     ORDER BY ea.created_at ASC`,
  );
  if (acct.rowCount === 0) {
    console.log("✗ no connected mailbox");
    await c.end();
    return;
  }

  for (const row of acct.rows) {
    console.log(`\n=== ${row.mailbox}  (slid user: ${row.owner}) ===`);

    // 1. The watch. If this isn't live, Google never told us about ANY of it —
    //    the messages below would be captured, but nothing was ever delivered.
    const exp = row.watch_expiration ? new Date(row.watch_expiration) : null;
    const watchLive = exp !== null && exp.getTime() > Date.now();
    console.log(
      `watch: ${
        !exp ? "✗ NEVER ENABLED" : watchLive ? `✓ active until ${exp.toLocaleString()}` : `✗ EXPIRED ${exp.toLocaleString()}`
      }`,
    );
    if (!watchLive) {
      console.log("       → Google is not pushing anything to slid. Click 'enable gmail replies'.");
      console.log("       → Everything below shows what WOULD be captured once it is.");
    }

    if (!row.refresh_token) {
      console.log("✗ no refresh token stored — cannot read the mailbox");
      continue;
    }

    const accessToken = await refreshAccessToken(decryptToken(row.refresh_token));

    // 2. Pull recent SENT messages directly (not via history, which needs a watch).
    const listRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?labelIds=SENT&maxResults=${COUNT}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!listRes.ok) {
      console.log(`✗ Gmail list failed ${listRes.status}: ${(await listRes.text()).slice(0, 200)}`);
      continue;
    }
    const list = (await listRes.json()) as { messages?: { id: string }[] };
    if (!list.messages?.length) {
      console.log("no messages in SENT");
      continue;
    }

    console.log(`\nlast ${list.messages.length} sent message(s), through slid's own logic:\n`);
    for (const ref of list.messages) {
      const msg = await getMessage(accessToken, ref.id);
      const to = msg.toRecipients.map((r) => r.email).join(", ") || "(none)";
      console.log(`  "${(msg.subject ?? "(no subject)").slice(0, 60)}"`);
      console.log(`     from: ${msg.fromEmail ?? "?"}   to: ${to}`);

      // The first gate: is this even recognised as OUR send?
      if (!isOutboundSend(msg, row.mailbox)) {
        const why = !msg.labelIds.includes("SENT")
          ? "no SENT label"
          : msg.labelIds.includes("DRAFT")
            ? "still a draft"
            : !msg.fromEmail
              ? "no From address"
              : `From (${msg.fromEmail}) ≠ connected mailbox (${row.mailbox})`;
        console.log(`     ✗ NOT treated as your send — ${why}`);
        if (msg.fromEmail && msg.fromEmail !== row.mailbox.toLowerCase()) {
          console.log("       → Instantly is sending as a different address/alias than the one");
          console.log("         slid is connected to. That mismatch is why nothing appears.");
        }
        console.log("");
        continue;
      }

      // The second gate: may it CREATE a card, or only journal onto one?
      const v = outboundVerdict(msg, row.mailbox);
      if (!v.capture) {
        console.log(`     ~ recognised, but will NOT create a card — ${v.reason}`);
        console.log("       (it would still be journaled onto an existing card for that address)");
      } else {
        for (const r of v.recipients) {
          console.log(
            `     ✓ WOULD create: "${recipientDisplayName(r)}" <${r.email}>` +
              `  company: ${companyFromEmail(r.email) ?? "—"}`,
          );
        }
      }

      // Did it in fact land?
      const seen = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM journal_event WHERE external_id = $1`,
        [msg.id],
      );
      console.log(`     in slid already: ${seen.rows[0].n > 0 ? "yes" : "no"}\n`);
    }
  }

  await c.end();
}

main().catch((e) => {
  console.error("failed:", e.message);
  process.exit(1);
});
