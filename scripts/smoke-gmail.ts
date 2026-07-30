/**
 * Phase 2 verification (no live Gmail needed):
 *  - crypto: encrypt → decrypt roundtrip
 *  - gmail pure helpers: Pub/Sub decode, From parsing, inbound detection
 *  - email-account: save/get tokens (encrypted at rest, decrypt matches)
 *  - the "reply → card moves to Replied" core via applyInboundReply against the
 *    seeded DB, incl. dedupe + no-match + thread caching
 *
 * Usage: npx tsx scripts/smoke-gmail.ts   (needs DATABASE_URL, TOKEN_ENCRYPTION_KEY)
 * Run AFTER npm run db:apply.
 */
import { decryptToken, encryptToken } from "@/lib/crypto";
import {
  buildMimeMessage,
  cleanBody,
  decodeEntities,
  decodePubSub,
  encodeHeaderValue,
  extractBody,
  isInboundReply,
  parseCalendarNotice,
  parseEmail,
  parseName,
  stripQuotedReply,
  type ParsedMessage,
} from "@/lib/gmail";
import {
  applyInboundReply,
  getEmailAccount,
  ownerForMailbox,
  saveEmailAccount,
} from "@/lib/email-account";
import { getBoard } from "@/lib/queries";
import type { AppSession } from "@/lib/session";
import type { Identity } from "@/lib/db";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const ALICE_ID = "00000000-0000-0000-0000-00000000000a";
const ALICE: AppSession = { userId: ALICE_ID, role: "member", name: "Alice", email: "alice@cloutkart.com" };
const ALICE_IDN: Identity = { userId: ALICE_ID, role: "member" };

let failures = 0;
function check(label: string, ok: boolean) {
  console.log(`${ok ? "  ✓" : "  ✗"} ${label}`);
  if (!ok) failures++;
}

function makeMsg(over: Partial<ParsedMessage>): ParsedMessage {
  return {
    id: "m1",
    threadId: "t1",
    from: "Lucas <lucas@nordicstudio.co>",
    fromEmail: "lucas@nordicstudio.co",
    subject: "Re: intro",
    snippet: "Sounds great, what's turnaround?",
    body: "Sounds great, what's turnaround?",
    calendarNotice: null,
    labelIds: ["INBOX"],
    ...over,
  };
}

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");

async function main() {
  console.log("crypto roundtrip:");
  const secret = "ya29.super-secret-refresh-token";
  const blob = encryptToken(secret);
  check("ciphertext differs from plaintext", !blob.toString("utf8").includes(secret));
  check("decrypt recovers the token", decryptToken(blob) === secret);

  console.log("gmail pure helpers:");
  const data = Buffer.from(JSON.stringify({ emailAddress: "alice@cloutkart.com", historyId: 424242 })).toString("base64");
  const note = decodePubSub({ message: { data } });
  check(
    "decodePubSub reads emailAddress + historyId",
    !!note && note.emailAddress === "alice@cloutkart.com" && note.historyId === "424242",
  );
  check("parseEmail strips display name", parseEmail("Lucas Meyer <Lucas@Nordicstudio.co>") === "lucas@nordicstudio.co");
  check("inbound reply detected", isInboundReply(makeMsg({}), "alice@cloutkart.com"));
  check("own SENT message ignored", !isInboundReply(makeMsg({ labelIds: ["SENT"] }), "alice@cloutkart.com"));
  check("message from self ignored", !isInboundReply(makeMsg({ fromEmail: "alice@cloutkart.com" }), "alice@cloutkart.com"));

  console.log("reply body extraction (entities + truncation fix):");
  check(
    "decodeEntities handles numeric + named",
    decodeEntities("you&#39;re &amp; we&#39;d &quot;in&quot;") === `you're & we'd "in"`,
  );
  check(
    "stripQuotedReply drops the quoted history",
    stripQuotedReply("New message.\nOn Tue, Jul 8 2026 at 9am Bob <b@x.co> wrote:\n> old text") === "New message.",
  );
  check(
    "extractBody prefers text/plain",
    extractBody({
      mimeType: "multipart/alternative",
      parts: [
        { mimeType: "text/html", body: { data: b64url("<p>hi</p>") } },
        { mimeType: "text/plain", body: { data: b64url("hi there") } },
      ],
    }) === "hi there",
  );
  check(
    "cleanBody decodes + de-quotes a real reply",
    cleanBody("Hi Shivam, could you send three more &#39;concepts&#39;?\nOn Thu Jul 10 Shivam wrote:\n> original") ===
      "Hi Shivam, could you send three more 'concepts'?",
  );

  console.log("calendar notification detection:");
  check("parseName pulls the display name", parseName("Shivam Bailwal <shivam@x.co>") === "Shivam Bailwal");
  const rsvp = parseCalendarNotice({ from: "Shivam Bailwal <shivam@x.co>", subject: "Accepted: Call with Arthur", hasCalendarPart: true });
  check("RSVP → short accepted summary", rsvp?.response === "accepted" && rsvp.summary === "📅 Shivam Bailwal accepted — Call with Arthur");
  check(
    "text/calendar part alone flags a notice",
    parseCalendarNotice({ from: "calendar-notification@google.com", subject: "Invitation: Sync", hasCalendarPart: false })?.summary.startsWith("📅") === true,
  );
  check("a normal reply is not a calendar notice", parseCalendarNotice({ from: "Lucas <lucas@x.co>", subject: "Re: intro", hasCalendarPart: false }) === null);

  console.log("outbound MIME header safety:");
  const injected = buildMimeMessage({
    from: "alice@cloutkart.com",
    to: "lucas@nordicstudio.co",
    // A newline here used to end the Subject header and start a new one.
    subject: "Pricing\r\nBcc: attacker@evil.test",
    text: "body",
  }).toString("utf8");
  const headerBlock = injected.split("\r\n\r\n")[0];
  check("CRLF in the subject cannot inject a header", !/^bcc:/im.test(headerBlock));
  check("subject survives as a single folded header", headerBlock.includes("Subject: Pricing Bcc: attacker@evil.test"));

  check(
    "a quote in a filename is encoded, not left to break the param",
    !buildMimeMessage({
      from: "alice@cloutkart.com",
      to: "lucas@nordicstudio.co",
      subject: "deck",
      text: "body",
      attachments: [{ filename: 'we"ird.pdf', mimeType: "application/pdf", content: Buffer.from("x") }],
    })
      .toString("utf8")
      .includes('filename="we"ird.pdf"'),
  );
  check("plain ASCII subjects are left alone", encodeHeaderValue("Quick pricing question") === "Quick pricing question");
  check("non-ASCII is RFC-2047 encoded", encodeHeaderValue("café ☕").startsWith("=?UTF-8?B?"));
  check(
    "long non-ASCII folds into words within the 75-char limit",
    encodeHeaderValue("héllo ".repeat(40))
      .split("\r\n ")
      .every((w) => w.length <= 75),
  );

  console.log("email-account (tokens encrypted at rest):");
  await saveEmailAccount(ALICE_IDN, {
    email: "alice@cloutkart.com",
    accessToken: "access-abc",
    refreshToken: "refresh-xyz",
  });
  const acct = await getEmailAccount(ALICE_IDN);
  check("getEmailAccount decrypts tokens", acct?.refreshToken === "refresh-xyz" && acct?.accessToken === "access-abc");
  check("ownerForMailbox resolves the login email", (await ownerForMailbox("alice@cloutkart.com")) === ALICE_ID);
  check("ownerForMailbox unknown → null", (await ownerForMailbox("stranger@nowhere.com")) === null);

  console.log("reply → card moves to Replied:");
  // Lucas is one of Alice's contacts (lucas@nordicstudio.co). Simulate his reply.
  // Unique ids per run so this is idempotent against a non-pristine DB.
  const msgId = `gmail-msg-${Date.now()}`;
  const threadId = `thread-lucas-${Date.now()}`;
  const r1 = await applyInboundReply(ALICE_ID, {
    senderEmail: "lucas@nordicstudio.co",
    threadId,
    messageId: msgId,
    snippet: "Sounds great — what's turnaround?",
  });
  check("reply matched Lucas by email", r1.matched && !r1.duplicate);
  const board1 = await getBoard(ALICE, ALICE_ID);
  const lucas = board1.find((c) => c.email === "lucas@nordicstudio.co");
  check("Lucas moved to replied + unread", lucas?.stage === "replied" && lucas?.unread === true);
  check("a Gmail thread id is cached on the card", !!lucas?.gmail_thread_id);

  const r2 = await applyInboundReply(ALICE_ID, {
    senderEmail: "lucas@nordicstudio.co",
    threadId,
    messageId: msgId,
    snippet: "dup",
  });
  check("same Gmail message id deduped", r2.matched === true && r2.duplicate === true);

  const r3 = await applyInboundReply(ALICE_ID, {
    senderEmail: "nobody@stranger.com",
    threadId: `thread-x-${Date.now()}`,
    messageId: `gmail-msg-nm-${Date.now()}`,
    snippet: "unmatched",
  });
  check("reply from unknown sender → no match", r3.matched === false);
}

main()
  .then(() => {
    console.log(failures === 0 ? "\n✓ Phase 2 smoke passed" : `\n✗ ${failures} check(s) failed`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error("✗ smoke-gmail failed to run:", err);
    process.exit(1);
  });
