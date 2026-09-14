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
  isOutboundSend,
  listAddedMessages,
  outboundVerdict,
  parseCalendarNotice,
  parseEmail,
  parseName,
  parseRecipients,
  recipientDisplayName,
  stripQuotedReply,
  type ParsedMessage,
} from "@/lib/gmail";
import { followUpDraftLocked } from "@/lib/followup";
import {
  applyInboundReply,
  applyOutboundSend,
  getEmailAccount,
  ownerForMailbox,
  saveEmailAccount,
} from "@/lib/email-account";
import { addContact, getBoard, logReply } from "@/lib/queries";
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
    toRecipients: [],
    ccRecipients: [],
    bulk: { listUnsubscribe: false, listId: false, precedenceBulk: false, autoSubmitted: false },
    inReplyTo: null,
    subject: "Re: intro",
    snippet: "Sounds great, what's turnaround?",
    body: "Sounds great, what's turnaround?",
    calendarNotice: null,
    deliveryStatus: null,
    labelIds: ["INBOX"],
    internalDate: null,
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

  console.log("recipient parsing:");
  check(
    "quoted display name containing a comma stays ONE person",
    parseRecipients('"Meyer, Lucas" <lucas@nordicstudio.co>, sofia@bloomdtc.com').length === 2,
  );
  check(
    "…and keeps the right name/address",
    parseRecipients('"Meyer, Lucas" <lucas@nordicstudio.co>')[0]?.email === "lucas@nordicstudio.co",
  );
  check("bare addresses parse", parseRecipients("a@x.co, b@y.co").map((r) => r.email).join(",") === "a@x.co,b@y.co");
  check("duplicates collapse", parseRecipients("a@x.co, A@X.co").length === 1);
  check("empty header → none", parseRecipients(null).length === 0);

  // Gmail writes `someone@x.com <someone@x.com>` when it has no contact name.
  // Taking that literally put a raw address on the card where a name belongs.
  check(
    "an address repeated as the display name is not treated as a name",
    parseRecipients("zenngeist@gmail.com <zenngeist@gmail.com>")[0]?.name === null,
  );
  check(
    "a quoted repeated address is also rejected",
    parseRecipients('"lucas@nordicstudio.co" <lucas@nordicstudio.co>')[0]?.name === null,
  );
  check(
    "a genuine display name survives",
    parseRecipients("Lucas Meyer <lucas@nordicstudio.co>")[0]?.name === "Lucas Meyer",
  );

  console.log("recipient display names:");
  check("real name wins", recipientDisplayName({ name: "Lucas Meyer", email: "l@x.co" }) === "Lucas Meyer");
  check(
    "dotted local part becomes a name",
    recipientDisplayName({ name: null, email: "lucas.meyer@nordicstudio.co" }) === "Lucas Meyer",
  );
  check("single-word handle is capitalised", recipientDisplayName({ name: null, email: "zenngeist@gmail.com" }) === "Zenngeist");
  check(
    "underscores and hyphens split too",
    recipientDisplayName({ name: null, email: "mary-jane_watson@x.co" }) === "Mary Jane Watson",
  );
  check("plus-addressing is stripped", recipientDisplayName({ name: null, email: "sam+slid@x.co" }) === "Sam Slid");
  check(
    "an unusable local part falls back to the address",
    recipientDisplayName({ name: null, email: "...@x.co" }) === "...@x.co",
  );

  console.log("sent-capture rules (what may create a card):");
  const MB = "alice@cloutkart.com";
  const sent = (over: Partial<ParsedMessage>) =>
    makeMsg({ from: `Alice <${MB}>`, fromEmail: MB, labelIds: ["SENT"], inReplyTo: null, ...over });

  check("our own send is recognised as outbound", isOutboundSend(sent({}), MB));
  check("an inbound message is not outbound", !isOutboundSend(makeMsg({}), MB));
  check("a draft is never outbound", !isOutboundSend(sent({ labelIds: ["SENT", "DRAFT"] }), MB));
  check("an outbound send is not treated as an inbound reply", !isInboundReply(sent({}), MB));

  const v = (over: Partial<ParsedMessage>) => outboundVerdict(sent(over), MB);
  check(
    "new thread to one external person → CREATE",
    v({ toRecipients: parseRecipients("Lucas <lucas@nordicstudio.co>") }).capture === true,
  );
  check(
    "reply → no card (you didn't start it)",
    v({ toRecipients: parseRecipients("lucas@nordicstudio.co"), inReplyTo: "<abc@mail>" }).capture === false,
  );
  check(
    "colleague on your own domain → no card",
    v({ toRecipients: parseRecipients("bob@cloutkart.com") }).capture === false,
  );
  check("mail to yourself → no card", v({ toRecipients: parseRecipients(MB) }).capture === false);
  check(
    "no-reply robot → no card",
    v({ toRecipients: parseRecipients("no-reply@stripe.com") }).capture === false,
  );
  check(
    "notifications@ robot → no card",
    v({ toRecipients: parseRecipients("notifications@github.com") }).capture === false,
  );
  check(
    "group mail (4 people) → no card",
    v({ toRecipients: parseRecipients("a@x.co, b@y.co, c@z.co, d@w.co") }).capture === false,
  );
  check(
    "two prospects on one thread → both captured",
    (() => {
      const r = v({ toRecipients: parseRecipients("a@x.co, b@y.co") });
      return r.capture && r.recipients.length === 2;
    })(),
  );
  check(
    "colleague mixed in with a prospect → only the prospect",
    (() => {
      const r = v({ toRecipients: parseRecipients("bob@cloutkart.com, lucas@nordicstudio.co") });
      return r.capture && r.recipients.length === 1 && r.recipients[0].email === "lucas@nordicstudio.co";
    })(),
  );
  check("no recipients → no card", v({ toRecipients: [] }).capture === false);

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

  console.log("sent-capture against the DB (applyOutboundSend):");
  const uniq = Date.now();
  const stranger = `newlead${uniq}@freshprospect.test`;
  const out1 = await applyOutboundSend(ALICE_ID, {
    recipient: { name: "Fresh Prospect", email: stranger },
    threadId: `t-out-${uniq}`,
    messageId: `m-out-${uniq}`,
    snippet: "Quick note about your Q3 launch",
    subject: "Your Q3 launch",
    mayCreate: true,
  });
  check("emailing someone new creates a card", out1.matched && out1.created === true);
  const outBoard = await getBoard(ALICE, ALICE_ID);
  const fresh = outBoard.find((c) => c.id === out1.contactId);
  check("…the new card lands in 'contacted' (Reached out)", fresh?.stage === "contacted");
  check("…with their name, address and thread cached", fresh?.name === "Fresh Prospect" && fresh?.email === stranger && !!fresh?.gmail_thread_id);
  // A card the sent-capture just created is exactly the realistic case the
  // follow-up draft gate exists for: reached out seconds ago, nothing to nudge
  // yet. Confirms the DB row the gate reads matches what getContact returns —
  // the same call the /api/ai route makes before honouring a "draft" request.
  check("…and drafting a follow-up on it is locked (just reached out)", !!fresh && followUpDraftLocked(fresh, Date.now()));

  // The same Gmail message arriving again (a redelivery, or slid's own send
  // coming back through the webhook) must not journal or create twice.
  const out2 = await applyOutboundSend(ALICE_ID, {
    recipient: { name: "Fresh Prospect", email: stranger },
    threadId: `t-out-${uniq}`,
    messageId: `m-out-${uniq}`,
    snippet: "Quick note about your Q3 launch",
    mayCreate: true,
  });
  check("the same message id is deduped", out2.duplicate === true && out2.contactId === out1.contactId);
  check(
    "…and no second card appeared",
    (await getBoard(ALICE, ALICE_ID)).filter((c) => c.email === stranger).length === 1,
  );

  // A send to someone who already has a card is journaled onto it and advances a
  // queued card — never creates a duplicate. Uses a card this run owns, so the
  // assertion doesn't depend on a seeded card whose stage drifts between runs.
  const existingEmail = `existing${uniq}@knownprospect.test`;
  const own = await addContact(ALICE, {
    name: "Known Prospect",
    channel: "email",
    email: existingEmail,
    company: null,
    role_title: null,
    hook: null,
  });
  check("fixture card starts queued", own.stage === "queued");
  const out3 = await applyOutboundSend(ALICE_ID, {
    recipient: { name: "Known Prospect", email: existingEmail },
    threadId: null,
    messageId: `m-out-existing-${uniq}`,
    snippet: "Following up on the portfolio",
    mayCreate: true,
  });
  check("a send to an existing contact matches that card", out3.contactId === own.id && !out3.created);
  const ownAfter = (await getBoard(ALICE, ALICE_ID)).find((c) => c.id === own.id);
  check("…and advances it out of queued", ownAfter?.stage === "contacted");

  // But a live conversation is never dragged backwards: emailing someone who
  // already replied keeps them in Replied rather than resetting to Reached out.
  const liveEmail = `live${uniq}@knownprospect.test`;
  const live = await addContact(ALICE, {
    name: "Live Thread",
    channel: "email",
    email: liveEmail,
    company: null,
    role_title: null,
    hook: null,
  });
  await logReply(ALICE, live.id, "They answered first");
  await applyOutboundSend(ALICE_ID, {
    recipient: { name: "Live Thread", email: liveEmail },
    threadId: null,
    messageId: `m-out-live-${uniq}`,
    snippet: "my answer",
    mayCreate: true,
  });
  const liveAfter = (await getBoard(ALICE, ALICE_ID)).find((c) => c.id === live.id);
  check("a send does NOT drag a replied card back to contacted", liveAfter?.stage === "replied");

  // mayCreate=false is the "reply / group / internal" path: journal if the card
  // exists, otherwise do nothing at all.
  const out4 = await applyOutboundSend(ALICE_ID, {
    recipient: { name: null, email: `nobody${uniq}@elsewhere.test` },
    threadId: null,
    messageId: `m-out-skip-${uniq}`,
    snippet: "internal chatter",
    mayCreate: false,
  });
  check("a non-capturable send to an unknown address creates nothing", out4.matched === false);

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

  console.log("history batching (the cursor must always move forward):");
  {
    // The bug this exists to prevent: the cursor only advances after a batch is
    // handled, so an unbounded batch that outlives the function timeout never
    // finishes, never advances, and replays a window that only grows. A mailbox
    // on a mail-warming pool hits that within days and then ingests nothing.
    const realFetch = globalThis.fetch;
    const record = (id: string, msgs: number) => ({
      id,
      messagesAdded: Array.from({ length: msgs }, (_, i) => ({
        message: { id: `${id}-m${i}`, threadId: `t${id}` },
      })),
    });
    const serve = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

    // 10 records of 5 messages = 50, past a cap of 20.
    globalThis.fetch = (async () =>
      serve({ history: Array.from({ length: 10 }, (_, i) => record(String(100 + i), 5)), historyId: "999" })) as typeof fetch;
    try {
      const capped = await listAddedMessages("tok", "50", 20);
      check("the cap is respected", capped.refs.length === 20);
      check("and it says more is waiting", capped.more === true);
      // The cursor must name the last record actually COVERED. Using the
      // notification's id here would mark the 30 messages left behind as done.
      check("the cursor is the last record handled, not the newest", capped.cursor === "103");
      check("…which is behind the mailbox's current id", Number(capped.cursor) < 999);
      // Records are all-or-nothing: stopping inside one would strand the rest of
      // that record's messages behind a cursor claiming they were handled.
      check("no record is split", capped.refs.length % 5 === 0);

      const drained = await listAddedMessages("tok", "50", 500);
      check("a batch under the cap reports no remainder", drained.more === false);
      check("…returns everything", drained.refs.length === 50);
      check("…and takes the mailbox's own current id", drained.cursor === "999");
    } finally {
      globalThis.fetch = realFetch;
    }

    // Duplicates across pages must not consume the cap twice.
    let page = 0;
    globalThis.fetch = (async () => {
      page++;
      return page === 1
        ? serve({ history: [record("200", 3)], nextPageToken: "p2" })
        : serve({ history: [record("200", 3)], historyId: "300" });
    }) as typeof fetch;
    try {
      const deduped = await listAddedMessages("tok", "50", 100);
      check("a message repeated across pages is counted once", deduped.refs.length === 3);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log("concurrent pushes make ONE card, not two:");
  {
    // Two webhook invocations reading the same history window used to both miss
    // the card and both insert one; the journal deduped the message, leaving an
    // empty twin. Fire the same send twice at once, exactly as overlapping
    // pushes do, and the board must end up with a single card carrying it.
    const uniq = Date.now();
    const send = {
      recipient: { email: `race${uniq}@prospect.test`, name: "Race Prospect" },
      threadId: `thread-race-${uniq}`,
      messageId: `gmail-race-${uniq}`,
      snippet: "hello",
      subject: "Racing",
      mayCreate: true,
      tags: ["auto"],
    };
    const results = await Promise.all([
      applyOutboundSend(ALICE_ID, send),
      applyOutboundSend(ALICE_ID, send),
      applyOutboundSend(ALICE_ID, send),
    ]);
    const board = await getBoard(ALICE, ALICE_ID);
    const cards = board.filter((c) => c.email === send.recipient.email);
    check("three simultaneous captures leave one card", cards.length === 1);
    check("exactly one of them created it", results.filter((r) => r.created).length === 1);
    check("the others journaled as duplicates of that same card",
      results.filter((r) => r.duplicate).every((r) => r.contactId === cards[0]?.id));

    // A reply and a send for one person arriving together take the same lock,
    // so a stranger's first reply cannot race a send into two cards either.
    const who = `both${uniq}@prospect.test`;
    await Promise.all([
      applyOutboundSend(ALICE_ID, { ...send, recipient: { email: who, name: null }, threadId: `t-both-${uniq}`, messageId: `m-both-out-${uniq}` }),
      applyInboundReply(ALICE_ID, { senderEmail: who, threadId: `t-both-${uniq}`, messageId: `m-both-in-${uniq}`, snippet: "hi", mayCreate: true, tags: ["auto", "inbound"] }),
    ]);
    const after = (await getBoard(ALICE, ALICE_ID)).filter((c) => c.email === who);
    check("a send and a reply racing for one person also make one card", after.length === 1);
  }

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
