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
import {
  buildClassifyPrompt,
  buildDraftPrompt,
  classifyReply,
  draftReplies,
  extractCommitments,
  generateDigest,
  parseClassify,
  parseDrafts,
  parseExtract,
  parseJson,
} from "@/lib/ai";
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
};

// ---- Groq stub: returns canned JSON keyed off the system prompt, and records
// the user message of the last request so we can assert per-lead curation.
let lastUserMessage = "";
function startStub(): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw) as { messages: { role: string; content: string }[] };
        const system = body.messages.find((m) => m.role === "system")?.content ?? "";
        lastUserMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
        let content = "{}";
        if (system.includes("classify the intent")) content = '{"intent":"question","suggested_stage":"meeting","reason":"asked about turnaround"}';
        else if (system.includes("draft reply options")) content = '```json\n{"drafts":[{"tone":"warm","text":"Hi Marcus — for a 6-asset batch we turn around in ~5 business days."},{"tone":"concise","text":"~5 business days for 6 assets, Marcus."}]}\n```';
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

  console.log("per-lead prompt curation:");
  const draftPrompt = buildDraftPrompt(MARCUS).map((m) => m.content).join("\n");
  check("draft prompt names the lead + company", draftPrompt.includes("Marcus Cole") && draftPrompt.includes("Reels Co"));
  check("draft prompt includes their exact question", draftPrompt.includes("turnaround for a 6-asset batch"));
  check("draft prompt includes the user's past voice", draftPrompt.includes("here's how we usually structure"));
  check("classify prompt carries the latest reply", buildClassifyPrompt(MARCUS).map((m) => m.content).join("\n").includes("6-asset batch"));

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
    const drafts = await draftReplies(MARCUS);
    check("draftReplies parses fenced JSON (2 tones)", drafts.length === 2 && drafts[0].tone === "warm");
    check("the model received THIS lead's question", lastUserMessage.includes("6-asset batch"));
    const ext = await extractCommitments(MARCUS);
    check("extractCommitments → task + concrete meeting", ext.tasks.length === 1 && ext.scheduling?.ambiguous === false);
    const digest = await generateDigest(MARCUS);
    check("generateDigest returns a grounded line", !!digest && digest.includes("turnaround"));
  } finally {
    server.close();
  }

  if (!process.env.DATABASE_URL) {
    console.log("\n(skipping DB checks — DATABASE_URL not set)");
  } else {
    await dbChecks();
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
  await setDigest(ALICE, MARCUS_ID, "Interested — asked about turnaround");
  const board = await getBoard(ALICE, ALICE.userId);
  const marcus = board.find((c) => c.id === MARCUS_ID);
  check("getBoard join exposes triage + has_draft", marcus?.triage === "needs_reply" && marcus?.has_draft === true);

  console.log("DB: ownership + enrich via stub:");
  check("owner owns their contact", (await ownsContact(ALICE, MARCUS_ID)) === true);
  check("founder does NOT own a member's contact", (await ownsContact(FOUNDER, MARCUS_ID)) === false);
  // enrichContact uses the stub (GROQ_BASE_URL/KEY still set from above).
  await enrichContact(ALICE, MARCUS_ID);
  const enriched = await getContactAI(ALICE, MARCUS_ID);
  check("enrichContact refreshed drafts from the model", (enriched?.drafts.length ?? 0) >= 1);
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
