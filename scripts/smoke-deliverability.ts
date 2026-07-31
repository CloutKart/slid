/**
 * Phase 10 verification — deliverability:
 *  - DNS record PARSING (pure, offline: no lookups, fixtures are captured TXT)
 *  - warmup ramp, daily caps, volume status, bounce rate (pure)
 *  - spam-risk scoring (pure)
 *  - bounce report parsing (pure)
 *  - 24h volume counting + bounce application against the seeded DB
 *
 * Usage: npx tsx scripts/smoke-deliverability.ts   (DB parts need DATABASE_URL)
 * Run AFTER npm run db:apply.
 */
import { parseDkim, parseDmarc, parseSpf } from "@/lib/dns-auth";
import {
  DEFAULT_PLATEAU,
  bounceLevel,
  dailyCapFor,
  volumeStatus,
  warmupDay,
  warmupLabel,
} from "@/lib/deliverability";
import { checkSpamRisk } from "@/lib/guardrail";
import { isBounceMessage, parseDeliveryStatus, type ParsedMessage } from "@/lib/gmail";
import { applyBounce, bounceStats, sentLast24h } from "@/lib/email-account";
import { addContact, getBoard } from "@/lib/queries";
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

/** node's resolveTxt returns each record as an array of chunks. */
const txt = (...records: string[]): string[][] => records.map((r) => [r]);

function msg(over: Partial<ParsedMessage>): ParsedMessage {
  return {
    id: "m1", threadId: "t1", from: "Lucas <lucas@x.co>", fromEmail: "lucas@x.co",
    toRecipients: [], inReplyTo: null, subject: "Re: intro", snippet: "", body: "",
    calendarNotice: null, deliveryStatus: null, labelIds: ["INBOX"], ...over,
  };
}

const NOW = Date.now();
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW - n * DAY).toISOString();

async function main() {
  console.log("SPF parsing:");
  check("correct Workspace record passes", parseSpf(txt("v=spf1 include:_spf.google.com ~all")).status === "pass");
  check("missing record fails", parseSpf(txt("some-unrelated-txt")).status === "fail");
  // Two SPF records make receivers permerror, which authorises NOBODY — the
  // most damaging misconfiguration of the three, so it must not be a warning.
  check(
    "TWO spf records is a hard fail, not a warning",
    parseSpf(txt("v=spf1 include:_spf.google.com ~all", "v=spf1 include:mailgun.org ~all")).status === "fail",
  );
  check("+all is flagged", parseSpf(txt("v=spf1 include:_spf.google.com +all")).status === "warn");
  check("?all is flagged", parseSpf(txt("v=spf1 include:_spf.google.com ?all")).status === "warn");
  check("no google include is flagged", parseSpf(txt("v=spf1 include:mailgun.org ~all")).status === "warn");
  check("-all passes", parseSpf(txt("v=spf1 include:_spf.google.com -all")).status === "pass");
  check("advice is a pasteable record", parseSpf(txt("nope")).advice.startsWith("v=spf1"));

  console.log("DKIM parsing:");
  check("valid key passes", parseDkim(txt("v=DKIM1; k=rsa; p=MIIBIjANBg"), "google", "x.co").status === "pass");
  check("missing record fails", parseDkim(txt(), "google", "x.co").status === "fail");
  // An empty p= is how a DKIM key is REVOKED — the record exists but signs
  // nothing, so treating "record present" as success would be wrong.
  check("empty p= (revoked key) fails", parseDkim(txt("v=DKIM1; k=rsa; p="), "google", "x.co").status === "fail");
  check("advice names the selector host", parseDkim(txt(), "google", "x.co").advice.includes("google._domainkey.x.co"));

  console.log("DMARC parsing:");
  check("p=quarantine with rua passes", parseDmarc(txt("v=DMARC1; p=quarantine; rua=mailto:d@x.co")).status === "pass");
  check("p=reject with rua passes", parseDmarc(txt("v=DMARC1; p=reject; rua=mailto:d@x.co")).status === "pass");
  // p=none is monitor-only: spoofed mail still lands. Right place to start,
  // wrong place to stay — so it reports as a warning rather than a pass.
  check("p=none is a warning, not a pass", parseDmarc(txt("v=DMARC1; p=none; rua=mailto:d@x.co")).status === "warn");
  check("no rua is a warning", parseDmarc(txt("v=DMARC1; p=quarantine")).status === "warn");
  check("missing record fails", parseDmarc(txt()).status === "fail");

  console.log("warmup ramp:");
  const started = (d: number) => daysAgo(d);
  check("day 0 → 10", dailyCapFor(started(0), NOW) === 10);
  check("day 2 → 10 (end of first band)", dailyCapFor(started(2), NOW) === 10);
  check("day 3 → 20 (band boundary)", dailyCapFor(started(3), NOW) === 20);
  check("day 6 → 20", dailyCapFor(started(6), NOW) === 20);
  check("day 7 → 35", dailyCapFor(started(7), NOW) === 35);
  check("day 13 → 35", dailyCapFor(started(13), NOW) === 35);
  check("day 14 → 50", dailyCapFor(started(14), NOW) === 50);
  check("day 28 → plateau", dailyCapFor(started(28), NOW) === DEFAULT_PLATEAU);
  check("plateau override is respected", dailyCapFor(started(28), NOW, 20) === 20);
  // A plateau lower than the ramp must clamp it — otherwise a user who set a
  // deliberately cautious ceiling would still be told to send more.
  check("a low plateau clamps an early band", dailyCapFor(started(0), NOW, 5) === 5);
  check("no warmup date → plateau, not a made-up limit", dailyCapFor(null, NOW) === DEFAULT_PLATEAU);
  check("warmupDay counts whole days", warmupDay(started(5), NOW) === 5);
  check("warmupDay null without a start date", warmupDay(null, NOW) === null);
  check("label says the start date is unset", warmupLabel(null, NOW).includes("not set"));
  check("label reports completion past the ramp", warmupLabel(started(40), NOW).includes("complete"));

  console.log("volume status:");
  check("well under → ok", volumeStatus(5, 50).level === "ok");
  check("80% → near", volumeStatus(40, 50).level === "near");
  check("at the cap → near, not over", volumeStatus(50, 50).level === "over" === false);
  check("one past the cap → over", volumeStatus(51, 50).level === "over");
  check("remaining never goes negative", volumeStatus(80, 50).remaining === 0);
  check("over-label states the excess", volumeStatus(60, 50).label.includes("10 over"));

  console.log("bounce rate:");
  check("no sends → ok", bounceLevel(0, 0).level === "ok");
  check("1% → ok", bounceLevel(1, 100).level === "ok");
  check("2% → near", bounceLevel(2, 100).level === "near");
  check("5% → over", bounceLevel(5, 100).level === "over");

  console.log("spam risk:");
  // The most important case: a good cold email must score CLEAN. A checker
  // that flags everything gets ignored, and then it protects nothing.
  const good = checkSpamRisk({
    subject: "Question about your Q3 packaging run",
    body: "Hi Lucas — saw Nordic Studio shipped the Lisbon capsule last month. We handle 6-asset batches in about 5 days. Worth a quick look?\n\nShivam",
    isFirstTouch: true,
  });
  check("a genuinely good cold email is clean", good.level === "clean");
  check("clean email has no reasons", good.reasons.length === 0);

  check("trigger phrases are caught", checkSpamRisk({ body: "ACT NOW for your risk-free guarantee" }).level !== "clean");
  check("shouting is caught", checkSpamRisk({ body: "this is URGENT and IMPORTANT for you" }).reasons.some((r) => r.includes("SHOUT")));
  check("normal acronyms are not shouting", checkSpamRisk({ body: "Sent the NDA and the SEO brief over to B2B ops." }).level === "clean");
  check("markdown bold is not shouting", checkSpamRisk({ body: "We ship in **5 days** with a proof on day 3, all good." }).level === "clean");
  check("shortener is caught", checkSpamRisk({ body: "details here https://bit.ly/xyz" }).reasons.some((r) => r.includes("shortened")));
  check(
    "many links are caught",
    checkSpamRisk({ body: "a https://a.co b https://b.co c https://c.co d https://d.co" }).reasons.some((r) => r.includes("links")),
  );
  check(
    "links in the subject are counted",
    checkSpamRisk({ subject: "Read https://a.co https://b.co https://c.co", body: "Hi Lucas" }).reasons.some((r) => r.includes("links")),
  );
  check(
    "multiple destinations on a first touch are caught",
    checkSpamRisk({ body: "See https://studio.co and https://calendar.co", isFirstTouch: true }).reasons.some((r) => r.includes("destinations")),
  );
  check(
    "multiple destinations on a reply are not penalised",
    !checkSpamRisk({ body: "See https://studio.co and https://calendar.co", isFirstTouch: false }).reasons.some((r) => r.includes("destinations")),
  );
  check(
    "raw IP links are caught",
    checkSpamRisk({ body: "Open http://192.0.2.1/offer" }).reasons.some((r) => r.includes("raw IP")),
  );
  check(
    "hidden zero-width characters are caught",
    checkSpamRisk({ body: "normal\u200B copy" }).reasons.some((r) => r.includes("zero-width")),
  );
  check(
    "faked Re: on a first email is caught",
    checkSpamRisk({ subject: "Re: our chat", body: "hello there", isFirstTouch: true }).reasons.some((r) => r.includes("Re:")),
  );
  check(
    "a real Re: on a reply is fine",
    !checkSpamRisk({ subject: "Re: our chat", body: "hello there", isFirstTouch: false }).reasons.some((r) => r.includes("Re:")),
  );
  check(
    "attachment on a first touch is flagged",
    checkSpamRisk({ body: "deck attached", attachmentCount: 1, isFirstTouch: true }).reasons.some((r) => r.includes("attachment")),
  );
  check(
    "attachment on a reply is NOT flagged",
    !checkSpamRisk({ body: "deck attached", attachmentCount: 1, isFirstTouch: false }).reasons.some((r) => r.includes("attachment")),
  );

  console.log("bounce report parsing:");
  const hardDsn = [
    "Reporting-MTA: dns; googlemail.com",
    "Final-Recipient: rfc822; dead.address@nowhere.test",
    "Action: failed",
    "Status: 5.1.1",
    "Diagnostic-Code: smtp; 550-5.1.1 The email account that you tried to reach does not exist.",
  ].join("\n");
  const hard = parseDeliveryStatus(hardDsn);
  check("hard bounce is classified hard", hard?.kind === "hard");
  check("failed recipient is extracted", hard?.recipient === "dead.address@nowhere.test");
  check("status code is kept", hard?.status === "5.1.1");
  check("diagnostic is kept", !!hard?.diagnostic?.includes("does not exist"));

  const softDsn = "Final-Recipient: rfc822; <full@mailbox.test>\nAction: delayed\nStatus: 4.2.2";
  const soft = parseDeliveryStatus(softDsn);
  // 4.x.x is temporary (full mailbox). Treating it as fatal would quietly
  // delete live prospects, so it must NOT be classified hard.
  check("soft bounce is classified soft", soft?.kind === "soft");
  check("angle brackets are stripped from the address", soft?.recipient === "full@mailbox.test");
  check("a report with no Final-Recipient yields null", parseDeliveryStatus("Status: 5.1.1") === null);

  check("mailer-daemon sender is a bounce", isBounceMessage(msg({ fromEmail: "mailer-daemon@googlemail.com" })));
  check("a delivery-status part is a bounce", isBounceMessage(msg({ deliveryStatus: hardDsn })));
  check("'Undeliverable' subject is a bounce", isBounceMessage(msg({ subject: "Undeliverable: your message" })));
  check("an ordinary reply is NOT a bounce", !isBounceMessage(msg({ subject: "Re: intro" })));

  if (!process.env.DATABASE_URL) {
    console.log("\n(DATABASE_URL unset — skipping DB checks)");
  } else {
    console.log("DB: 24h volume counting:");
    const before = await sentLast24h(ALICE_IDN);
    const uniq = Date.now();
    const target = await addContact(ALICE, {
      name: "Volume Test", channel: "email", email: `vol${uniq}@x.test`,
      company: null, role_title: null, hook: null,
    });
    const { withUser } = await import("@/lib/db");
    // Two gmail sends inside the window, one outside, plus a LinkedIn touch and
    // a hand-logged note — only the first two may count. Written through
    // withUser because journal_event is RLS-forced: a raw pool insert has no
    // identity GUC set and is rejected, which is the point of the model.
    await withUser(ALICE_IDN, async (client) => {
      await client.query(
        `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id, via, occurred_at) VALUES
          ($1,$2,'sent','in window a',$3,'gmail', now() - interval '1 hour'),
          ($1,$2,'sent','in window b',$4,'gmail', now() - interval '20 hours'),
          ($1,$2,'sent','too old',    $5,'gmail', now() - interval '30 hours'),
          ($1,$2,'sent','linkedin',   $6,NULL,    now() - interval '1 hour'),
          ($1,$2,'sent','hand-logged',NULL,NULL,  now() - interval '1 hour')`,
        [target.id, ALICE_ID, `v1-${uniq}`, `v2-${uniq}`, `v3-${uniq}`, `li_${uniq}`],
      );
    });
    const after = await sentLast24h(ALICE_IDN);
    check("counts only gmail sends inside the window", after - before === 2);

    console.log("DB: bounce application:");
    const beforeBounces = await bounceStats(ALICE_IDN);
    const bounced = await addContact(ALICE, {
      name: "Bounce Test", channel: "email", email: `bounce${uniq}@x.test`,
      company: null, role_title: null, hook: null,
    });
    const r1 = await applyBounce(ALICE_ID, {
      recipient: `bounce${uniq}@x.test`, kind: "hard", status: "5.1.1",
      diagnostic: "does not exist", messageId: `b-${uniq}`,
    });
    check("bounce matched the card by address", r1.matched && r1.contactId === bounced.id);
    const board = await getBoard(ALICE, ALICE_ID);
    check("card is marked hard_bounce", board.find((c) => c.id === bounced.id)?.email_status === "hard_bounce");

    const r2 = await applyBounce(ALICE_ID, {
      recipient: `bounce${uniq}@x.test`, kind: "hard", status: "5.1.1",
      diagnostic: "does not exist", messageId: `b-${uniq}`,
    });
    check("the same bounce report is deduped", r2.duplicate === true);

    const r3 = await applyBounce(ALICE_ID, {
      recipient: `bounce${uniq}@x.test`, kind: "hard", status: "5.1.1",
      diagnostic: "does not exist", messageId: `b-second-${uniq}`,
    });
    check("a distinct hard-bounce report for the same address is recorded", r3.matched && !r3.duplicate);

    const r4 = await applyBounce(ALICE_ID, {
      recipient: `nobody-here-${uniq}@x.test`, kind: "hard", status: "5.1.1",
      diagnostic: null, messageId: `b-none-${uniq}`,
    });
    check("a bounce for an unknown address matches nothing", r4.matched === false);

    const stats = await bounceStats(ALICE_IDN);
    check("bounce stats count hard-bounce events, not unique contacts", stats.bounced - beforeBounces.bounced === 2);
    check("bounce stats report sent volume", stats.sent >= 2);
  }

  console.log(failures === 0 ? "\n✓ deliverability smoke passed" : `\n✗ ${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("✗ smoke-deliverability failed to run:", err);
  process.exit(1);
});
