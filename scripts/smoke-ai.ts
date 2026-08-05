/**
 * Phase 4 verification — no real Groq key needed:
 *  - pure parsers tolerate fenced / malformed JSON
 *  - prompts are curated per-lead (contain the specific lead's details + question)
 *  - a local Groq STUB exercises the full network path (classify/draft/extract/
 *    digest), and we assert the request the model received carried this lead's
 *    specifics (proving drafts aren't a find-and-replace template)
 *  - DB: buildLeadContext + contact_ai/tasks persistence + enrichContact, and
 *    that a founder cannot write AI state for a member's card
 *
 * Usage: npx tsx scripts/smoke-ai.ts   (DB parts need DATABASE_URL + TOKEN_ENCRYPTION_KEY)
 * Run AFTER npm run db:apply.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mayAutoMove } from "@/lib/ai-enrich";
import {
  analyzeReply,
  buildAnalyzePrompt,
  buildClassifyPrompt,
  buildDraftPrompt,
  buildFollowUpPrompt,
  buildRefinePrompt,
  classifyReply,
  draftFollowUps,
  draftReplies,
  needsFollowUp,
  extractCommitments,
  generateDigest,
  nlSearchFilter,
  parseAnalyze,
  parseClassify,
  parseDrafts,
  parseExtract,
  parseJson,
  parseRefine,
  parseSearchQuery,
  refineDraft,
} from "@/lib/ai";
import { checkTemplated } from "@/lib/guardrail";
import type { LeadContext } from "@/lib/types";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

let failures = 0;
function check(label: string, ok: boolean) {
  console.log(`${ok ? "  ✓" : "  ✗"} ${label}`);
  if (!ok) failures++;
}

// A distinctive lead so we can prove curation flows through to the model.
const MARCUS: LeadContext = {
  name: "Marcus Cole",
  company: "Reels Co",
  role_title: "CMO",
  stage: "replied",
  channel: "email",
  currentDate: "2026-07-09",
  thread: [
    { kind: "sent", body: "Sent intro + portfolio link", occurred_at: "2026-07-07T10:00:00Z" },
    { kind: "reply", body: "Looks great — what's turnaround for a 6-asset batch?", occurred_at: "2026-07-09T06:00:00Z" },
  ],
  latestReply: "Looks great — what's turnaround for a 6-asset batch?",
  pastGoodReplies: ["Happy to help — here's how we usually structure a first batch."],
  tags: ["dtc", "warm"],
  hook: "Saw their Q3 launch — our 5-day turnaround fits their timeline",
  daysSinceLastTouch: 0,
  daysSinceOutbound: 2,
  lastTouchKind: "reply",
  openTasks: ["Send turnaround timeline for a 6-asset batch"],
  nextMeetingAt: null,
  awaitingReply: false, // THEY wrote last → we owe a reply
  senderName: "Alice",
  signoff: "Alice",
  voiceSamples: null,
};

/** Same lead, but they've gone quiet on us — the follow-up case. */
const COLD: LeadContext = {
  ...MARCUS,
  stage: "contacted",
  thread: [{ kind: "sent", body: "Sent intro + portfolio link", occurred_at: "2026-06-25T10:00:00Z" }],
  latestReply: null,
  daysSinceLastTouch: 14,
  daysSinceOutbound: 14,
  lastTouchKind: "sent",
  openTasks: [],
  awaitingReply: true, // WE wrote last → they owe us
};

// ---- Groq stub: returns canned JSON keyed off the system prompt, and records
// the user message of the last request so we can assert per-lead curation.
let lastUserMessage = "";
let deslopCalls = 0;
let totalCalls = 0; // every request the "provider" served — proves call counts
let slopNext = false; // when true, the stub returns cliché-ridden drafts

const ANALYZE_JSON =
  '{"intent":"question","suggested_stage":"meeting","confidence":0.82,"priority":"needs_reply",' +
  '"tasks":["Send turnaround timeline for a 6-asset batch"],' +
  '"scheduling":{"title":"Call with Marcus","phrase":"Tuesday","datetime":"2026-07-14T15:00:00","ambiguous":false},' +
  '"digest":"Interested — asked turnaround for a 6-asset batch",' +
  '"contact":{"name":"Marcus Cole","company":"Reels Co","role_title":"CMO"}}';

const CLEAN_DRAFTS =
  '```json\n{"drafts":[{"tone":"warm","text":"Hi Marcus — for a 6-asset batch we turn around in ~5 business days.","confidence":0.9},{"tone":"concise","text":"~5 business days for 6 assets, Marcus."}]}\n```';
// Everything we're trying to eliminate: clichés, no specifics, pure filler.
const SLOP_DRAFTS =
  '{"drafts":[{"tone":"warm","text":"Hi there, I hope this email finds you well. Just circling back to touch base and see if you had any thoughts on my previous note."},{"tone":"concise","text":"Just checking in to circle back on this."}]}';
function startStub(): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw) as { messages: { role: string; content: string }[] };
        const system = body.messages.find((m) => m.role === "system")?.content ?? "";
        lastUserMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
        totalCalls++;
        let content = "{}";
        // The combined analyze prompt embeds the digest scheme, so it MUST be
        // matched before the standalone "one-line card digest" branch.
        if (system.includes("You analyze an inbound reply")) content = ANALYZE_JSON;
        else if (system.includes("classify the intent")) content = '{"intent":"question","suggested_stage":"meeting","confidence":0.82,"reason":"asked about turnaround"}';
        // The de-slop rewrite MUST be matched before the draft prompts — it carries
        // the same STYLE block, so a looser check would swallow it.
        else if (system.includes("drafts were rejected")) { deslopCalls++; content = CLEAN_DRAFTS; }
        else if (system.includes("revise a SINGLE draft")) content = '{"draft":{"tone":"detailed","text":"Shorter, punchier version for Marcus.","confidence":0.77}}';
        else if (system.includes("natural-language search")) content = '{"text":"pricing","repliedWithinDays":1}';
        else if (system.includes("draft a reply") || system.includes("draft a follow-up")) content = slopNext ? SLOP_DRAFTS : CLEAN_DRAFTS;
        else if (system.includes("extract concrete commitments")) content = '{"tasks":["Send turnaround timeline for a 6-asset batch"],"scheduling":{"title":"Call with Marcus","phrase":"Tuesday","datetime":"2026-07-14T15:00:00Z","ambiguous":false}}';
        else if (system.includes("one-line card digest")) content = '{"digest":"Interested — asked turnaround for a 6-asset batch"}';
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}/v1` });
    });
  });
}

async function main() {
  console.log("auto-move: which suggestions slid may apply itself:");
  {
    // Forwards is fine — that is the whole point.
    check("queued → contacted", mayAutoMove("queued", "contacted") === true);
    check("contacted → replied", mayAutoMove("contacted", "replied") === true);
    check("replied → meeting", mayAutoMove("replied", "meeting") === true);
    check("skipping a stage forwards is still forwards", mayAutoMove("queued", "meeting") === true);

    // Closing a deal is a fact about the world that a person knows and an email
    // rarely states — and it is the figure everyone quotes.
    check("never to won, even from meeting", mayAutoMove("meeting", "won") === false);
    check("nor from anywhere else", mayAutoMove("queued", "won") === false);

    // Backwards usually means the model misread a thread, not that the
    // relationship regressed — and it silently resets the follow-up clock.
    check("never backwards", mayAutoMove("meeting", "contacted") === false);
    check("nor one step back", mayAutoMove("replied", "contacted") === false);

    check("a no-op is not a move", mayAutoMove("replied", "replied") === false);
  }


  console.log("pure parsers:");
  check("parseJson strips ```json fences", (parseJson('```json\n{"a":1}\n```') as { a: number })?.a === 1);
  check("parseJson returns null on garbage", parseJson("not json at all") === null);
  check("parseClassify reads intent + stage", parseClassify('{"intent":"interested","suggested_stage":"meeting"}')?.suggestedStage === "meeting");
  check("parseClassify rejects bad intent", parseClassify('{"intent":"nonsense"}') === null);
  check("parseDrafts returns [] on malformed", parseDrafts("{}").length === 0);
  check("parseExtract defaults scheduling to null", parseExtract('{"tasks":["x"]}').scheduling === null);
  check(
    "parseExtract flags ambiguous when datetime missing",
    parseExtract('{"tasks":[],"scheduling":{"title":"t","phrase":"soon","datetime":null}}').scheduling?.ambiguous === true,
  );

  console.log("combined analyze (pure):");
  const full = parseAnalyze(ANALYZE_JSON);
  check(
    "parseAnalyze reads every part",
    full?.intent === "question" && full?.priority === "needs_reply" && full?.tasks.length === 1 &&
      full?.scheduling?.ambiguous === false && !!full?.digest?.includes("turnaround"),
  );
  const partial = parseAnalyze('{"intent":"nonsense","priority":"needs_reply","tasks":["x"],"digest":"still useful"}');
  check(
    "parseAnalyze degrades a bad field, keeps the rest",
    partial?.intent === null && partial?.priority === "needs_reply" && partial?.tasks.length === 1 && partial?.digest === "still useful",
  );
  check("parseAnalyze null on garbage", parseAnalyze("not json") === null);
  const az = buildAnalyzePrompt(MARCUS).map((m) => m.content).join("\n");
  check("analyze prompt carries the lead's question", az.includes("6-asset batch"));
  check("analyze prompt keeps the wall-clock rule", az.includes("do NOT convert time zones"));
  check("analyze prompt keeps the per-stage digest scheme", az.includes("what they said · the ask"));
  check("analyze prompt asks for triage definitions", az.includes("auto-reply/out-of-office"));
  check("analyze prompt asks for signature-derived contact fields", az.includes('"contact"'));
  check(
    "…and forbids inventing them, since they're written to the card as fact",
    az.includes("never guess a company from their email address"),
  );

  console.log("confidence + refine + NL search (pure):");
  check("parseClassify reads confidence", parseClassify('{"intent":"interested","confidence":0.9}')?.confidence === 0.9);
  check("parseClassify tolerates missing confidence", parseClassify('{"intent":"interested"}')?.confidence === null);
  check("parseClassify rejects out-of-range confidence", parseClassify('{"intent":"interested","confidence":7}') === null);
  check("parseDrafts carries per-draft confidence", parseDrafts('{"drafts":[{"tone":"warm","text":"hi","confidence":0.6}]}')[0]?.confidence === 0.6);
  check("parseRefine returns one draft", parseRefine('{"draft":{"tone":"concise","text":"short","confidence":0.5}}')?.text === "short");
  check("parseRefine null on malformed", parseRefine('{"drafts":[]}') === null);
  check("parseSearchQuery maps fields", JSON.stringify(parseSearchQuery('{"text":"pricing","unread":true}')) === '{"text":"pricing","unread":true}');
  check("parseSearchQuery null on empty filter", parseSearchQuery("{}") === null);
  check("parseSearchQuery rejects a bad stage", parseSearchQuery('{"stage":"nope"}') === null);
  const refinePrompt = buildRefinePrompt(MARCUS, "Old draft text", "make it shorter").map((m) => m.content).join("\n");
  check("refine prompt carries the draft + instruction", refinePrompt.includes("Old draft text") && refinePrompt.includes("make it shorter"));

  console.log("per-lead prompt curation:");
  const draftPrompt = buildDraftPrompt(MARCUS).map((m) => m.content).join("\n");
  check("draft prompt names the lead + company", draftPrompt.includes("Marcus Cole") && draftPrompt.includes("Reels Co"));
  check("draft prompt includes their exact question", draftPrompt.includes("turnaround for a 6-asset batch"));
  check("draft prompt includes the user's past voice", draftPrompt.includes("here's how we usually structure"));
  check("classify prompt carries the latest reply", buildClassifyPrompt(MARCUS).map((m) => m.content).join("\n").includes("6-asset batch"));

  console.log("anti-AI style spec:");
  // CLICHES is stored lowercase (checkTemplated matches case-insensitively), and
  // that's the exact list handed to the model — so what we ban and what we flag
  // can never drift apart.
  check("draft prompt bans the worst clichés", draftPrompt.includes("i hope this email finds you well") && draftPrompt.includes("circle back"));
  check("draft prompt bans LLM tells", draftPrompt.includes("delve") && draftPrompt.includes("leverage"));
  check("draft prompt demands contractions + one ask", draftPrompt.includes("contractions") && draftPrompt.includes("ONE ask"));
  check("draft prompt carries the personalisation signal", draftPrompt.includes("Q3 launch") && draftPrompt.includes("dtc"));
  check("draft prompt carries what we still owe them", draftPrompt.includes("Still owed to them"));
  check("draft prompt pins the user's sign-off", draftPrompt.includes('End with exactly this sign-off: "Alice"'));

  console.log("reply vs follow-up:");
  check("a pending inbound reply → reply drafts", needsFollowUp(MARCUS) === false);
  check("they went quiet → follow-up drafts", needsFollowUp(COLD) === true);
  const fu = buildFollowUpPrompt(COLD).map((m) => m.content).join("\n");
  check("follow-up prompt says they have NOT replied", fu.includes("They have NOT replied"));
  check("follow-up prompt knows how long it's been", fu.includes("14 days") || fu.includes("14 day"));
  check("follow-up prompt forbids an empty 'bump'", fu.toLowerCase().includes("do not just 'bump'"));
  check("long-cold gets a graceful way out", fu.includes("graceful way to say no"));
  check("follow-up prompt never asks to answer a question", !fu.includes("answer the actual question"));

  console.log("full path via Groq stub:");
  const { server, url } = await startStub();
  // Force the stub to be the ONLY provider (a real .env.local may set AI_* keys).
  delete process.env.AI_API_KEY;
  delete process.env.AI_FALLBACK_API_KEY;
  process.env.GROQ_BASE_URL = url;
  process.env.GROQ_API_KEY = "test-key";
  try {
    const cls = await classifyReply(MARCUS);
    check("classifyReply → question / meeting", cls?.intent === "question" && cls?.suggestedStage === "meeting");
    check("classifyReply surfaces confidence", cls?.confidence === 0.82);
    totalCalls = 0;
    const az2 = await analyzeReply(MARCUS);
    check(
      "analyzeReply → intent + triage + task + meeting + digest in ONE call",
      totalCalls === 1 && az2?.intent === "question" && az2?.priority === "needs_reply" &&
        az2?.tasks.length === 1 && az2?.scheduling !== null && !!az2?.digest,
    );
    check(
      "analyzeReply reads the signature into contact fields",
      az2?.contact?.name === "Marcus Cole" && az2?.contact?.company === "Reels Co" &&
        az2?.contact?.role_title === "CMO",
    );
    const drafts = await draftReplies(MARCUS);
    check("draftReplies parses fenced JSON (2 tones)", drafts.length === 2 && drafts[0].tone === "warm");
    check("draftReplies carries confidence", drafts[0].confidence === 0.9);
    check("the model received THIS lead's question", lastUserMessage.includes("6-asset batch"));
    const refined = await refineDraft(MARCUS, "Old draft", "make it shorter");
    check("refineDraft returns a single revised draft", refined?.text === "Shorter, punchier version for Marcus.");
    check("refine request carried the instruction", lastUserMessage.includes("make it shorter"));
    const filter = await nlSearchFilter("who replied yesterday about pricing?");
    check("nlSearchFilter → structured filter", filter?.text === "pricing" && filter?.repliedWithinDays === 1);

    console.log("anti-AI de-slop loop:");
    check("a clean draft needs no rewrite", deslopCalls === 0);
    // Force the model to return cliché slop; the loop must catch it and rewrite.
    slopNext = true;
    deslopCalls = 0;
    const rescued = await draftReplies(MARCUS);
    slopNext = false;
    check("slop triggers exactly one rewrite pass", deslopCalls === 1);
    check("the rewritten drafts replace the slop", rescued[0]?.text.includes("5 business days"));
    check("guardrail passes on the rescued drafts", rescued.every((d) => !checkTemplated(d.text).tooTemplated));
    check("(sanity) the slop itself WOULD have been flagged", checkTemplated("Hi there, I hope this email finds you well. Just circling back to touch base.").tooTemplated);

    const followUps = await draftFollowUps(COLD);
    check("draftFollowUps returns drafts for a cold lead", followUps.length > 0);
    check("the follow-up prompt reached the model", lastUserMessage.includes("They have NOT replied"));
    const ext = await extractCommitments(MARCUS);
    check("extractCommitments → task + concrete meeting", ext.tasks.length === 1 && ext.scheduling?.ambiguous === false);
    const digest = await generateDigest(MARCUS);
    check("generateDigest returns a grounded line", !!digest && digest.includes("turnaround"));

    // DB checks use the stub too (enrichContact), so they run inside its lifetime.
    if (!process.env.DATABASE_URL) {
      console.log("\n(skipping DB checks — DATABASE_URL not set)");
    } else {
      await dbChecks();
    }
  } finally {
    server.close();
  }
}

async function dbChecks() {
  const { buildLeadContext, getContactAI, upsertContactAI, addTask, listTasks, setTaskDone, ownsContact, setDigest } = await import("@/lib/ai-store");
  const { enrichContact } = await import("@/lib/ai-enrich");
  const { getBoard } = await import("@/lib/queries");
  type S = import("@/lib/session").AppSession;
  const ALICE: S = { userId: "00000000-0000-0000-0000-00000000000a", role: "member", name: "Alice" };
  const FOUNDER: S = { userId: "00000000-0000-0000-0000-000000000001", role: "founder", name: "Priya" };
  const MARCUS_ID = "a0000000-0000-0000-0000-000000000003";

  console.log("DB: context + persistence:");
  const ctx = await buildLeadContext(ALICE, MARCUS_ID);
  check("buildLeadContext pulls the lead + their reply", ctx?.name === "Marcus Cole" && !!ctx?.latestReply?.includes("turnaround"));
  const seededAI = await getContactAI(ALICE, MARCUS_ID);
  check("seeded contact_ai loads (intent question, a draft)", seededAI?.intent === "question" && (seededAI?.drafts.length ?? 0) > 0);

  await upsertContactAI(ALICE, MARCUS_ID, { triage: "needs_reply", suggestedStage: "meeting" });
  const t = await addTask(ALICE, MARCUS_ID, "Prep the SOW", "manual");
  check("addTask attaches to the card", !!t && t.body === "Prep the SOW");
  const tasks = await listTasks(ALICE, MARCUS_ID);
  check("listTasks includes the seeded AI task + new one", tasks.length >= 2);
  if (t) {
    const done = await setTaskDone(ALICE, t.id, true);
    check("setTaskDone toggles", done?.done === true);
  }

  // AI tasks are re-extracted from the same reply every time the user hits
  // "analyze", so they must be idempotent — the list used to double each run.
  const aiBody = "Send the Q3 pricing sheet";
  const first = await addTask(ALICE, MARCUS_ID, aiBody, "ai");
  const second = await addTask(ALICE, MARCUS_ID, aiBody, "ai");
  const thirdCased = await addTask(ALICE, MARCUS_ID, aiBody.toUpperCase(), "ai");
  const aiDupes = (await listTasks(ALICE, MARCUS_ID)).filter(
    (x) => x.source === "ai" && x.body.toLowerCase() === aiBody.toLowerCase(),
  );
  check("re-adding the same AI task does not duplicate", aiDupes.length === 1);
  check("the existing AI task is handed back, not null", second?.id === first?.id);
  check("dedupe is case-insensitive", thirdCased?.id === first?.id);
  // Manual tasks are deliberately still free to repeat.
  const m1 = await addTask(ALICE, MARCUS_ID, "Chase the invoice", "manual");
  const m2 = await addTask(ALICE, MARCUS_ID, "Chase the invoice", "manual");
  check("manual tasks may still repeat", !!m1 && !!m2 && m1.id !== m2.id);
  await setDigest(ALICE, MARCUS_ID, "Interested — asked about turnaround");
  const board = await getBoard(ALICE, ALICE.userId);
  const marcus = board.find((c) => c.id === MARCUS_ID);
  check("getBoard join exposes triage + has_draft", marcus?.triage === "needs_reply" && marcus?.has_draft === true);

  console.log("DB: ownership + enrich via stub:");
  check("owner owns their contact", (await ownsContact(ALICE, MARCUS_ID)) === true);
  check("founder does NOT own a member's contact", (await ownsContact(FOUNDER, MARCUS_ID)) === false);
  // enrichContact uses the stub (GROQ_BASE_URL/KEY still set from above). It
  // must spend exactly ONE provider call and never draft in the background.
  const draftsBefore = (await getContactAI(ALICE, MARCUS_ID))?.drafts ?? [];
  totalCalls = 0;
  await enrichContact(ALICE, MARCUS_ID);
  check("enrichContact spends exactly ONE provider call", totalCalls === 1);
  const enriched = await getContactAI(ALICE, MARCUS_ID);
  check(
    "enrichContact persisted intent + triage from the one call",
    enriched?.intent === "question" && enriched?.triage === "needs_reply",
  );
  check(
    "enrichContact wrote NO background drafts",
    (enriched?.drafts.length ?? 0) === draftsBefore.length,
  );
}

main()
  .then(() => {
    console.log(failures === 0 ? "\n✓ Phase 4 smoke passed" : `\n✗ ${failures} check(s) failed`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error("✗ smoke-ai failed to run:", err);
    process.exit(1);
  });
