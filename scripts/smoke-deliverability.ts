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
  reputationScore,
  volumeStatus,
  warmupDay,
  warmupLabel,
} from "@/lib/deliverability";
import { checkSpamRisk } from "@/lib/guardrail";
import { companyFromEmail } from "@/lib/contact-enrich";
import { clearLabelCache, hasMessageWithAddress, isBounceMessage, labelNamesFor, outboundVerdict, parseDeliveryStatus, parseRecipients, placementOf, type ParsedMessage } from "@/lib/gmail";
import { isMachineryAddress, isWarmupLabelled, isWarmupSubject, tagsForCapturedSend } from "@/lib/outbound-tags";
import { applyBounce, applyOutboundSend, applyPlacement, bounceStats, noteInboundSpam, sentLast24h } from "@/lib/email-account";
import { addContact, getBoard, setPlacement } from "@/lib/queries";
import { bucketToday, isDueForFollowup } from "@/lib/followup";
import { asideColumnFor, isNonPipeline, type Contact } from "@/lib/types";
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
    toRecipients: [], ccRecipients: [], inReplyTo: null, subject: "Re: intro", snippet: "", body: "",
    bulk: { listUnsubscribe: false, listId: false, precedenceBulk: false, autoSubmitted: false },
    calendarNotice: null, deliveryStatus: null, labelIds: ["INBOX"], internalDate: null, ...over,
  };
}

/** A message shaped like one WE sent, for the outboundVerdict checks. */
const MB = "alice@cloutkart.com";
const sent = (over: Partial<ParsedMessage>) =>
  msg({ from: `Alice <${MB}>`, fromEmail: MB, labelIds: ["SENT"], inReplyTo: null, ...over });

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

  console.log("company from email domain:");
  check("hyphenated domain becomes a name", companyFromEmail("sam@nordic-studio.co") === "Nordic Studio");
  check("single label is capitalised", companyFromEmail("sam@acme.com") === "Acme");
  check("compound suffix is stripped", companyFromEmail("sam@acme.co.uk") === "Acme");
  check("acronym-ish words upper-case", companyFromEmail("sam@bright.ai") === "Bright");
  // A guessed company is written to the card as fact, so a wrong guess is worse
  // than an empty field — free providers must yield nothing at all.
  check("gmail → null", companyFromEmail("sam@gmail.com") === null);
  check("outlook → null", companyFromEmail("sam@outlook.com") === null);
  check("proton → null", companyFromEmail("sam@proton.me") === null);
  check("yahoo.co.uk → null", companyFromEmail("sam@yahoo.co.uk") === null);
  check("no domain → null", companyFromEmail("not-an-email") === null);
  check("empty → null", companyFromEmail("") === null && companyFromEmail(null) === null);
  check("bare hostname → null", companyFromEmail("sam@localhost") === null);
  check("IP literal → null", companyFromEmail("sam@192.168.0.1") === null);

  console.log("machinery addresses are skipped, not carded:");
  // All three came out of a real Sent folder and all three previously read
  // "WOULD create" — a VERP return-path is not a lead under any filter.
  check(
    "HubSpot unsubscribe VERP return-path",
    isMachineryAddress("1axcmogun3vzc9lg6ijxng83z3yf72ok1vl4l1-rounak=clout-kart.com@bf05x.hubspotemail.net"),
  );
  check("mail-tester probe", isMachineryAddress("test-y81qy6pof@srv1.mail-tester.com"));
  check("any = in the local part is VERP", isMachineryAddress("bounce-abc=x.com@mail.example.com"));
  check("a long opaque token local part", isMachineryAddress("a1b2c3d4e5f6g7h8i9j0k1l2m3@example.com"));
  check("sendgrid subdomain", isMachineryAddress("x@em1234.sendgrid.net"));
  check("unsubscribe@ local part", isMachineryAddress("unsubscribe@example.com"));
  // The important negatives: real prospects must survive all of the above.
  check("a real prospect is NOT machinery", !isMachineryAddress("james.c@clearnexttechnologies.com"));
  check("a gmail prospect is NOT machinery", !isMachineryAddress("oliviacarter1245@gmail.com"));
  check("a dotted name is NOT machinery", !isMachineryAddress("rounak.srivastava268@nmims.in"));
  check("a numeric student id is NOT machinery", !isMachineryAddress("1000020309@dit.edu.in"));

  const machineryVerdict = outboundVerdict(
    sent({ toRecipients: parseRecipients("1axc-r=clout-kart.com@bf05x.hubspotemail.net") }),
    MB,
  );
  check("outboundVerdict refuses to create a card for machinery", machineryVerdict.capture === false);

  console.log("auto-tagging a captured send:");
  const cfg = {
    testSubjects: ["on-call reliability at hike", "testing lead generation"],
    warmupSubjects: ["warmup"],
    teamDomains: ["clout-kart.com", "tryonepatch.com"],
    warmupLabels: ["Apollo Mailwarming", "375.15K"],
  };
  const tagsOf = (subject: string | null, email: string) =>
    tagsForCapturedSend({ subject, recipientEmail: email }, cfg);

  check("every captured card is marked as machine-created", tagsOf("anything", "a@x.co").includes("auto"));
  // The Hike blast: one fixed template across a rotating seed list, so the
  // SUBJECT is the signal, not the recipients.
  check(
    "a configured test subject tags #test",
    tagsOf("On-call reliability at Hike", "james.c@clearnexttechnologies.com").includes("test"),
  );
  check(
    "…for every recipient of that same template",
    tagsOf("On-call reliability at Hike", "shepherd@swiftfirstsolutions.com").includes("test"),
  );
  check("subject match is case-insensitive", tagsOf("ON-CALL RELIABILITY AT HIKE", "a@x.co").includes("test"));
  check("a real campaign is NOT tagged test", !tagsOf("3 free AI creatives for Cocokind", "a@x.co").includes("test"));
  check("warmup subjects tag #warmup", tagsOf("warmup ping", "a@x.co").includes("warmup"));
  check(
    "mail to our own domains is tagged internal",
    tagsOf("Testing Lead Generation LOGS", "shivam@clout-kart.com").includes("internal"),
  );
  check(
    "…and can carry both internal and test",
    tagsOf("Testing Lead Generation LOGS", "shivam@clout-kart.com").includes("test"),
  );
  check("a prospect is not tagged internal", !tagsOf("hello", "james.c@clearnexttechnologies.com").includes("internal"));
  check("no config → only the provenance tag", tagsForCapturedSend({ subject: "x", recipientEmail: "a@b.co" }, {
    testSubjects: [], warmupSubjects: [], teamDomains: [], warmupLabels: [],
  }).join() === "auto");

  console.log("mail-warming pools, recognised by their gmail label:");
  {
    // The label is the signal because the SUBJECT cannot be: warmup tools
    // randomise and rotate subjects on purpose, which is the whole reason
    // WARMUP_SUBJECTS was never going to catch this traffic.
    check("Apollo's label is warmup", isWarmupLabelled(["INBOX", "Apollo Mailwarming"], cfg));
    check("Instantly's label is warmup", isWarmupLabelled(["375.15K"], cfg));
    check("case and stray space don't matter", isWarmupLabelled(["  apollo mailwarming "], cfg));
    check("ordinary mail is untouched", !isWarmupLabelled(["INBOX", "CATEGORY_UPDATES"], cfg));
    // Exact match, not substring: the point of a nested or similarly-named
    // label is that it is a DIFFERENT label.
    check("a label that merely contains the name is not a match",
      !isWarmupLabelled(["Apollo Mailwarming Leads"], cfg));
    check("with nothing configured, nothing is warmup",
      !isWarmupLabelled(["Apollo Mailwarming"], { ...cfg, warmupLabels: [] }));
  }

  console.log("the warmup pool gmail does NOT label:"); 
  {
    // Apollo labels its traffic; a second network in the same mailbox carried
    // nothing but SENT and marked itself only in the subject. Without this the
    // label rule is perfectly configured and still lets it all through.
    const sub = { ...cfg, warmupSubjects: ["- wbx"] };
    check("a subject marker is warmup", isWarmupSubject("Planned for Saturday - wbx yfl", sub));
    check("case does not matter", isWarmupSubject("PLANNED - WBX YFL", sub));
    check("real outreach is untouched", !isWarmupSubject("A stalled queue does not raise an error", sub));
    check("no subject at all is not warmup", !isWarmupSubject(null, sub));
    check("with nothing configured, nothing matches",
      !isWarmupSubject("Planned for Saturday - wbx yfl", { ...cfg, warmupSubjects: [] }));
    // The two rules are independent: a labelled pool needs no subject marker,
    // and an unlabelled one needs no label.
    check("labels still work without any subject marker",
      isWarmupLabelled(["Apollo Mailwarming"], { ...cfg, warmupSubjects: [] }));
  }

  console.log("resolving a message's label ids to names:");
  {
    // A message carries opaque ids; only the mailbox's label list says what
    // they mean. Stubbed, because the point under test is the mapping and the
    // cache, not Google.
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(
        JSON.stringify({ labels: [
          { id: "INBOX", name: "INBOX" },
          { id: "Label_9", name: "Apollo Mailwarming" },
          { id: "Label_12", name: "375.15K" },
        ] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      clearLabelCache();
      const names = await labelNamesFor("tok", "alice@cloutkart.com", ["INBOX", "Label_9"]);
      check("an opaque id becomes its name", names.includes("Apollo Mailwarming"));
      check("and gmail's own labels survive", names.includes("INBOX"));
      check("the warmup rule then matches it", isWarmupLabelled(names, cfg));

      // An id with no entry is dropped rather than passed through, so a typo in
      // WARMUP_LABELS can never match a raw "Label_44" by accident.
      const unknown = await labelNamesFor("tok", "alice@cloutkart.com", ["Label_44"]);
      check("an unknown id resolves to nothing", unknown.length === 0);

      const before = calls;
      await labelNamesFor("tok", "alice@cloutkart.com", ["Label_12"]);
      check("the label list is fetched once per mailbox, not once per message", calls === before);
      await labelNamesFor("tok", "bob@cloutkart.com", ["Label_12"]);
      check("…and separately for a different mailbox", calls === before + 1);
    } finally {
      globalThis.fetch = realFetch;
      clearLabelCache();
    }
  }

  console.log("finding the warmup cards already on the board:");
  {
    // Backs scripts/purge-warmup.ts. Asked per ADDRESS, because the label holds
    // hundreds of thousands of messages and the board holds hundreds of cards.
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = String(input);
      urls.push(u);
      // Only the second label knows this address — the case that proves the
      // labels are asked about separately.
      const hit = u.includes("Label_12");
      return new Response(JSON.stringify(hit ? { messages: [{ id: "m1" }] } : {}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const found = await hasMessageWithAddress("tok", ["Label_9", "Label_12"], "warm@pool.test");
      check("an address under one of the labels is found", found === true);
      // Repeating labelIds on messages.list is an AND, so one request naming
      // both labels would only match mail filed under BOTH — and would answer
      // "not warmup" for every real warmup message.
      check("each label is a request of its own, never ANDed", urls.length === 2);
      check("…and the address is quoted so it matches whole",
        urls.every((u) => u.includes(encodeURIComponent('"warm@pool.test"'))));

      urls.length = 0;
      const none = await hasMessageWithAddress("tok", ["Label_9"], "real@prospect.test");
      check("an address that appears under no warmup label is left alone", none === false);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log("tests are excluded from pipeline, not from deliverability:");
  const seedCard = (tags: string[]): Contact => ({
    id: "s", owner_id: ALICE_ID, name: "Seed", company: null, role_title: null,
    channel: "email", stage: "contacted", digest: null, unread: false,
    last_activity_at: new Date(NOW - 9 * DAY).toISOString(), email: "seed@x.co",
    gmail_thread_id: null, linkedin_url: null, snooze_until: null,
    next_meeting_at: null, next_meeting_link: null, tags,
  });
  console.log("board column routing:");
  check("a seed goes to the Tests column", asideColumnFor(["auto", "test"]) === "tests");
  check("warmup shares the Tests column", asideColumnFor(["auto", "warmup"]) === "tests");
  check("internal mail goes to Personals", asideColumnFor(["auto", "internal"]) === "personals");
  // The capture produces exactly this for a test sent to a colleague. It must
  // land in ONE column, and Tests is the more specific reason it isn't pipeline.
  check("test + internal lands in Tests, not both", asideColumnFor(["auto", "test", "internal"]) === "tests");
  check("a real prospect stays in the funnel", asideColumnFor(["auto"]) === null);
  check("an untagged card stays in the funnel", asideColumnFor([]) === null && asideColumnFor(null) === null);
  check("a hand-added tag doesn't move a card", asideColumnFor(["lisbon", "warm"]) === null);

  check("a #test card is non-pipeline", isNonPipeline(["auto", "test"]));
  check("a #warmup card is non-pipeline", isNonPipeline(["auto", "warmup"]));
  check("a plain auto-created card is still pipeline", !isNonPipeline(["auto"]));
  check("an untagged card is pipeline", !isNonPipeline([]) && !isNonPipeline(null));
  // 9 days quiet in `contacted` would normally be well past the 3-day cadence.
  check("a real card that stale IS due", isDueForFollowup(seedCard(["auto"]), NOW));
  check("…but a seed never nags", !isDueForFollowup(seedCard(["auto", "test"]), NOW));
  check("…nor does warmup", !isDueForFollowup(seedCard(["auto", "warmup"]), NOW));
  check("…nor internal team mail", !isDueForFollowup(seedCard(["auto", "internal"]), NOW));
  const buckets = bucketToday(
    [seedCard(["auto"]), { ...seedCard(["auto", "test"]), id: "t" }, { ...seedCard(["auto", "test"]), id: "u", unread: true }],
    NOW,
  );
  check("Today shows the real card only", buckets.due.length + buckets.quiet.length === 1);
  // Even a bounce-back landing on a seed card must stay out of "needs you".
  check("an unread seed does not appear in replies", buckets.replies.length === 0);

  console.log("reputation meter:");
  const perfectAuth = {
    spf: { status: "pass" as const },
    dkim: { status: "pass" as const },
    dmarc: { status: "pass" as const },
  };
  const okVolume = { level: "ok" as const, sent: 10, cap: 50 };

  const strong = reputationScore({
    auth: perfectAuth,
    volume: okVolume,
    bounces: { bounced: 0, sent: 100 },
    replied: 15,
    captureStatus: "active",
  });
  check("all-green scores strong", strong.band === "strong" && strong.score === 100);
  check("full confidence when the watch is active", strong.confidence === "full");
  check("no deductions reads as no problems", strong.headline === "no problems detected");

  const noSpf = reputationScore({
    auth: { ...perfectAuth, spf: { status: "fail", problem: "no SPF record" } },
    volume: okVolume,
    bounces: { bounced: 0, sent: 100 },
    replied: 15,
    captureStatus: "active",
  });
  check("an SPF failure drops the score materially", noSpf.score < strong.score - 10);
  check("…and becomes the headline", noSpf.headline.includes("SPF"));

  const pNone = reputationScore({
    auth: { ...perfectAuth, dmarc: { status: "warn", problem: "policy is p=none" } },
    volume: okVolume,
    bounces: { bounced: 0, sent: 100 },
    replied: 15,
    captureStatus: "active",
  });
  check("p=none costs exactly half the DMARC weight", pNone.score === 95);

  // The two honesty properties. These matter more than the arithmetic: a meter
  // that invents a reassuring number from missing data is worse than no meter.
  const fresh = reputationScore({
    auth: perfectAuth,
    volume: okVolume,
    bounces: { bounced: 0, sent: 0 },
    replied: 0,
    captureStatus: "active",
  });
  const bounceComp = fresh.components.find((c) => c.key === "bounces");
  const engageComp = fresh.components.find((c) => c.key === "engagement");
  check("zero sends does NOT score a perfect bounce rate", bounceComp?.earned === null);
  check("…nor a perfect engagement score", engageComp?.earned === null);
  check("…and says why", bounceComp?.note === "nothing sent yet");
  check("…with the total re-normalised over what IS measurable", fresh.score === 100);

  const blind = reputationScore({
    auth: perfectAuth,
    volume: okVolume,
    bounces: { bounced: 0, sent: 100 },
    replied: 15,
    captureStatus: "expired",
  });
  check("an expired watch reports partial confidence", blind.confidence === "partial");
  const notEnabled = reputationScore({
    auth: perfectAuth, volume: okVolume, bounces: { bounced: 0, sent: 100 }, replied: 15,
    captureStatus: "not_enabled",
  });
  check("a watch that was never enabled is also partial", notEnabled.confidence === "partial");

  const bad = reputationScore({
    auth: {
      spf: { status: "fail", problem: "no SPF" },
      dkim: { status: "fail", problem: "no DKIM" },
      dmarc: { status: "fail", problem: "no DMARC" },
    },
    volume: { level: "over", sent: 200, cap: 50 },
    bounces: { bounced: 12, sent: 100 },
    replied: 0,
    captureStatus: "active",
  });
  check("everything wrong scores poor", bad.band === "poor" && bad.score === 0);
  check("a 12% bounce rate zeroes that component", bad.components.find((c) => c.key === "bounces")?.earned === 0);

  const noDns = reputationScore({
    auth: null,
    volume: okVolume,
    bounces: { bounced: 0, sent: 100 },
    replied: 15,
    captureStatus: "active",
  });
  check("a DNS lookup failure excludes those components rather than failing them",
    noDns.components.filter((c) => c.earned === null).length === 3 && noDns.score === 100);

  console.log("inbox placement (pure):");
  {
    // Spam outranks everything: a message can carry SPAM alongside category
    // labels, and the folder it is actually sitting in is the answer.
    check("SPAM wins over any other label", placementOf(["SPAM", "CATEGORY_PROMOTIONS", "INBOX"]) === "spam");
    check("promotions is distinguished from the primary inbox", placementOf(["INBOX", "CATEGORY_PROMOTIONS"]) === "promotions");
    check("plain INBOX is inbox", placementOf(["INBOX", "UNREAD"]) === "inbox");
    // A message that was only ever sent was never received anywhere, so it has
    // no placement — recording one would invent a delivery that didn't happen.
    check("a SENT-only copy has no placement", placementOf(["SENT"]) === null);
    check("no labels at all has no placement", placementOf([]) === null);
  }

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

    console.log("DB: enrichment fills BLANKS ONLY:");
    const { fillContactBlanks } = await import("@/lib/ai-store");

    // A card that arrived knowing only an address — exactly what the SENT
    // capture creates — should take everything the signature offers.
    const blank = await addContact(ALICE, {
      name: "Blank Card", channel: "email", email: `blank${uniq}@nordic-studio.co`,
      company: null, role_title: null, hook: null,
    });
    const filledA = await fillContactBlanks(ALICE, blank.id, {
      name: "Lucas Meyer", company: "Nordic Studio", role_title: "Head of Growth",
    });
    const afterBlank = (await getBoard(ALICE, ALICE_ID)).find((c) => c.id === blank.id);
    check("empty company is filled", afterBlank?.company === "Nordic Studio");
    check("empty role is filled", afterBlank?.role_title === "Head of Growth");
    check("filled fields are reported", filledA.includes("company") && filledA.includes("role_title"));
    // name was already set at creation, so it must NOT be replaced.
    check("an existing name is never replaced", afterBlank?.name === "Blank Card");

    // THE assertion this whole design exists for: a value someone typed must
    // survive a model proposing something different.
    const typed = await addContact(ALICE, {
      name: "Typed Card", channel: "email", email: `typed${uniq}@x.test`,
      company: "Acme Corp", role_title: "CEO", hook: null,
    });
    const filledB = await fillContactBlanks(ALICE, typed.id, {
      company: "Something The Model Guessed", role_title: "Intern",
    });
    const afterTyped = (await getBoard(ALICE, ALICE_ID)).find((c) => c.id === typed.id);
    check("a hand-entered company is NOT overwritten", afterTyped?.company === "Acme Corp");
    check("a hand-entered role is NOT overwritten", afterTyped?.role_title === "CEO");
    check("nothing is reported as filled", filledB.length === 0);

    // Partial data is normal: a signature with only a company shouldn't blank
    // the other columns.
    const partial = await addContact(ALICE, {
      name: "Partial Card", channel: "email", email: `partial${uniq}@x.test`,
      company: null, role_title: "Founder", hook: null,
    });
    await fillContactBlanks(ALICE, partial.id, { company: "Kite" });
    const afterPartial = (await getBoard(ALICE, ALICE_ID)).find((c) => c.id === partial.id);
    check("the blank field fills…", afterPartial?.company === "Kite");
    check("…and the set one is untouched", afterPartial?.role_title === "Founder");
    check("an empty extraction is a no-op", (await fillContactBlanks(ALICE, partial.id, {})).length === 0);

    console.log("DB: a captured send fills company from the domain:");
    const corp = await applyOutboundSend(ALICE_ID, {
      recipient: { name: null, email: `founder${uniq}@nordic-studio.co` },
      threadId: `t-corp-${uniq}`, messageId: `m-corp-${uniq}`,
      snippet: "hello", subject: "intro", mayCreate: true,
    });
    const corpCard = (await getBoard(ALICE, ALICE_ID)).find((c) => c.id === corp.contactId);
    check("company inferred from a company domain", corpCard?.company === "Nordic Studio");
    // The local part carries a uniqueness suffix, so this asserts the shape of
    // the derivation (capitalised from the address) rather than an exact string.
    check("…and the name derived from the local part", corpCard?.name?.startsWith("Founder") === true);

    const free = await applyOutboundSend(ALICE_ID, {
      recipient: { name: null, email: `someone${uniq}@gmail.com` },
      threadId: `t-free-${uniq}`, messageId: `m-free-${uniq}`,
      snippet: "hello", subject: "intro", mayCreate: true,
    });
    const freeCard = (await getBoard(ALICE, ALICE_ID)).find((c) => c.id === free.contactId);
    check("a free provider leaves company empty rather than guessing 'Gmail'", !freeCard?.company);

    console.log("DB: analytics excludes tests, deliverability still counts them:");
    const { getAnalytics } = await import("@/lib/analytics");
    const { setTags } = await import("@/lib/queries");

    const beforeStats = await getAnalytics(ALICE, ALICE_ID);
    const beforeVolume = await sentLast24h(ALICE_IDN);

    const seed = await addContact(ALICE, {
      name: "Seed Inbox", channel: "email", email: `seed${uniq}@seedlist.test`,
      company: null, role_title: null, hook: null,
    });
    await setTags(ALICE, seed.id, ["auto", "test"]);
    // A real send to that seed: it hits an inbox, so it must count for the
    // domain even though it is not pipeline.
    await withUser(ALICE_IDN, async (client) => {
      await client.query(
        `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id, via)
         VALUES ($1,$2,'sent','seed send',$3,'gmail')`,
        [seed.id, ALICE_ID, `seed-send-${uniq}`],
      );
    });

    const afterStats = await getAnalytics(ALICE, ALICE_ID);
    const afterVolume = await sentLast24h(ALICE_IDN);

    check("a seed card does NOT raise total contacts", afterStats.totalContacts === beforeStats.totalContacts);
    check(
      "…nor the Reached out count",
      afterStats.stageCounts.queued === beforeStats.stageCounts.queued &&
        afterStats.stageCounts.contacted === beforeStats.stageCounts.contacted,
    );
    check("…nor the touch count behind avg touches", afterStats.avgTouchesPerContact === beforeStats.avgTouchesPerContact);
    check("it IS reported as an excluded test", afterStats.excluded.tests > beforeStats.excluded.tests);
    check("…with its sends counted there", afterStats.excluded.sends > beforeStats.excluded.sends);
    // The whole point of the split: providers saw this email, so the domain did.
    check("and it DOES count toward 24h sending volume", afterVolume === beforeVolume + 1);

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

  console.log("\ninbox placement (db):");
  {
    const uniq = Date.now();
    const seed = `place${uniq}@seedlist.test`;
    const card = await addContact(ALICE, {
      name: "Placement Seed", channel: "email", email: seed, hook: "seed",
    });

    const p1 = await applyPlacement(ALICE_ID, {
      recipientEmail: seed, threadId: null, placement: "spam", source: "auto",
    });
    check("placement matches the card for the address we sent to", p1.matched && p1.contactId === card!.id);
    check("a first placement counts as a change", p1.changed === true);

    const p2 = await applyPlacement(ALICE_ID, {
      recipientEmail: seed, threadId: null, placement: "spam", source: "auto",
    });
    // History replays; the same answer twice must not fill the timeline with
    // identical "landed in spam" notes.
    check("re-reporting the same placement is not a change", p2.changed === false);

    const board = await getBoard(ALICE, ALICE_ID);
    const after = board.find((c) => c.id === card!.id)!;
    check("the card carries the placement", after.placement === "spam");
    check("the source is recorded", after.placement_source === "auto");

    // The single most important guarantee here: a spam folder is full of mail
    // from strangers, and none of it may become a lead.
    const before = board.length;
    const p3 = await applyPlacement(ALICE_ID, {
      recipientEmail: `stranger${uniq}@nowhere.test`, threadId: null, placement: "spam", source: "auto",
    });
    const board2 = await getBoard(ALICE, ALICE_ID);
    check("an unmatched address matches nothing", p3.matched === false);
    check("and no card is created for it", board2.length === before);

    const cleared = await setPlacement(ALICE, card!.id, null);
    check("clearing a placement resets it to unknown", cleared?.placement === null);
    check("and clears the source with it", !cleared?.placement_source);

    const manual = await setPlacement(ALICE, card!.id, "inbox");
    check("setting it by hand records the manual source", manual?.placement === "inbox" && manual?.placement_source === "manual");
  }

  console.log("\ntheir reply filtered into our spam:");
  {
    const uniq = Date.now();
    const sender = `quiet${uniq}@prospect.test`;
    const card = await addContact(ALICE, {
      name: "Quiet Prospect", channel: "email", email: sender, hook: "intro",
    });

    const n1 = await noteInboundSpam(ALICE_ID, {
      senderEmail: sender, threadId: null, messageId: `spam-${uniq}`, subject: "Re: intro",
    });
    check("a spam-foldered reply is noted against the card", n1.matched && n1.contactId === card!.id);

    const board = await getBoard(ALICE, ALICE_ID);
    const after = board.find((c) => c.id === card!.id)!;
    // The whole point of the branch: spam must not drive the pipeline.
    check("it does not move the card to replied", after.stage === "queued");
    check("it does not raise an unread badge", after.unread === false);
    // Nor is it a placement — the direction is inbound.
    check("it is not recorded as a placement", !after.placement);

    const n2 = await noteInboundSpam(ALICE_ID, {
      senderEmail: sender, threadId: null, messageId: `spam-${uniq}`, subject: "Re: intro",
    });
    check("replaying the same message is deduped", n2.matched === true);

    const n3 = await noteInboundSpam(ALICE_ID, {
      senderEmail: `unknown${uniq}@nowhere.test`, threadId: null, messageId: `spam-x-${uniq}`,
    });
    check("spam from someone with no card is ignored", n3.matched === false);
  }

  console.log(failures === 0 ? "\n✓ deliverability smoke passed" : `\n✗ ${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("✗ smoke-deliverability failed to run:", err);
  process.exit(1);
});
