import { z } from "zod";
import { STAGES, type Draft, type Intent, type LeadContext, type SchedulingProposal, type SearchFilter, type Stage, type TriagePriority } from "@/lib/types";

// Groq inference over the OpenAI-compatible chat API. Hand-rolled with fetch to
// keep deps small. INBOUND ONLY: this layer reads, classifies, drafts, and
// extracts — it never sends anything. Every output is a suggestion a human
// confirms. All output must be grounded in the provided thread (no invention).

type Msg = { role: "system" | "user"; content: string };
type Provider = { name: string; baseUrl: string; model: string; key: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Parse a rate-limit "Please try again in 940ms / 1.2s" hint into ms. */
function retryAfterMs(body: string): number | null {
  const m = body.match(/try again in ([\d.]+)\s*(ms|s)/i);
  if (!m) return null;
  return m[2].toLowerCase() === "s" ? Math.round(parseFloat(m[1]) * 1000) : Math.round(parseFloat(m[1]));
}

/**
 * Ordered list of OpenAI-compatible providers, tried in sequence with fail-over.
 * Read at call time so tests/env changes take effect without a restart.
 *   AI_*           → primary (e.g. OpenRouter)
 *   AI_FALLBACK_*  → secondary (e.g. Cerebras direct)
 *   GROQ_*         → final fallback (legacy default)
 */
function providers(): Provider[] {
  const out: Provider[] = [];
  const add = (name: string, key?: string, baseUrl?: string, model?: string) => {
    if (key && baseUrl && model) out.push({ name, key, baseUrl, model });
  };
  add("primary", process.env.AI_API_KEY, process.env.AI_BASE_URL, process.env.AI_MODEL);
  add("fallback", process.env.AI_FALLBACK_API_KEY, process.env.AI_FALLBACK_BASE_URL, process.env.AI_FALLBACK_MODEL);
  if (process.env.GROQ_API_KEY) {
    out.push({
      name: "groq",
      key: process.env.GROQ_API_KEY,
      baseUrl: process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1",
      model: process.env.GROQ_MODEL || "llama-3.1-8b-instant",
    });
  }
  return out;
}

export function aiEnabled(): boolean {
  return providers().length > 0;
}

/**
 * One provider call. Fail-over strategy tuned for slid's bursty, latency-sensitive
 * load: a provider that still has a fallback behind it **spills immediately on a
 * rate limit (429)** — no point waiting on a throttled provider when another is
 * ready — and retries at most once on a transient 5xx. The LAST provider (nowhere
 * to spill) backs off and retries in place. Throws so the caller can fail over.
 */
async function callProvider(
  p: Provider,
  messages: Msg[],
  opts: { json?: boolean; temperature?: number },
  isLast: boolean,
): Promise<string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${p.key}`, "content-type": "application/json" };
  if (p.baseUrl.includes("openrouter")) headers["X-Title"] = "slid";
  const maxAttempts = isLast ? 6 : 2;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: p.model,
        messages,
        temperature: opts.temperature ?? 0.3,
        ...(opts.json ? { response_format: { type: "json_object" } } : {}),
        // OpenRouter-only: route to the highest-throughput backend for the model.
        ...(p.baseUrl.includes("openrouter") ? { provider: { sort: "throughput" } } : {}),
      }),
    });
    if (res.ok) {
      const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      return json.choices?.[0]?.message?.content ?? "";
    }
    const body = await res.text();
    const transient = res.status === 429 || res.status >= 500;
    const spillNow = !isLast && res.status === 429; // fail over instantly on rate limit
    if (transient && !spillNow && attempt < maxAttempts - 1) {
      const wait = (res.status === 429 ? retryAfterMs(body) : null) ?? Math.min(8000, 500 * 2 ** attempt);
      await sleep(wait + 250);
      continue;
    }
    throw new Error(`${p.name} ${res.status}: ${body}`);
  }
}

async function groqChat(messages: Msg[], opts: { json?: boolean; temperature?: number } = {}): Promise<string> {
  const provs = providers();
  if (!provs.length) throw new Error("No AI provider configured (set AI_API_KEY or GROQ_API_KEY)");
  let lastErr: unknown;
  for (let i = 0; i < provs.length; i++) {
    const isLast = i === provs.length - 1;
    try {
      return await callProvider(provs[i], messages, opts, isLast);
    } catch (err) {
      lastErr = err;
      if (!isLast) console.error(`[ai] "${provs[i].name}" → failing over:`, (err as Error).message);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("all AI providers failed");
}

/** Parse a model response as JSON, tolerating ```json fences and stray prose. */
export function parseJson(content: string): unknown {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : content).trim();
  const start = body.search(/[[{]/);
  try {
    return JSON.parse(start >= 0 ? body.slice(start) : body);
  } catch {
    return null;
  }
}

// ---- Context formatting (pure) -------------------------------------------

export function threadText(ctx: LeadContext): string {
  const lines = ctx.thread
    .slice()
    .reverse()
    .map((e) => `- [${e.kind}] ${e.body ?? ""}`.trim());
  return lines.join("\n") || "(no logged events yet)";
}

function leadHeader(ctx: LeadContext): string {
  const who = [ctx.name, ctx.role_title, ctx.company].filter(Boolean).join(" · ");
  return `Lead: ${who}\nChannel: ${ctx.channel}\nCurrent stage: ${ctx.stage}\nToday: ${ctx.currentDate}`;
}

const GROUNDING =
  "Stay strictly grounded in the thread below. Never invent facts, numbers, names, or commitments that are not present. If something is unknown, leave it out.";

// ---- Prompt builders (pure, exported for tests) ---------------------------

export function buildClassifyPrompt(ctx: LeadContext): Msg[] {
  return [
    {
      role: "system",
      content:
        "You classify the intent of an inbound reply in a sales-outreach thread and suggest (never apply) a pipeline stage. " +
        `Reply as JSON: {"intent": one of ["interested","question","objection","not_now","auto_reply"], "suggested_stage": one of [${STAGES.map((s) => `"${s}"`).join(",")}] or null, "confidence": a number 0-1 for how sure you are, "reason": short string}. ` +
        GROUNDING,
    },
    {
      role: "user",
      content: `${leadHeader(ctx)}\n\nTheir latest reply:\n${ctx.latestReply ?? "(none)"}\n\nThread:\n${threadText(ctx)}`,
    },
  ];
}

export function buildDraftPrompt(ctx: LeadContext): Msg[] {
  return [
    {
      role: "system",
      content:
        "You write reply options a busy founder can edit and send (you never send). Write like a thoughtful human who has read the whole thread — never a template. Each draft must:\n" +
        "- open by acknowledging their specific message/ask in their own terms;\n" +
        "- answer every concrete question or request they raised;\n" +
        "- weave in relevant context from the thread (the original hook, their company/role, what was already discussed) so it reads as written for THEM;\n" +
        "- carry things forward with a clear, low-friction next step;\n" +
        "- sound natural and mirror the sender's own voice from their past replies when provided.\n" +
        "Make each draft genuinely useful and complete — well-developed prose, not a skeleton. Differentiate the tones: 'warm' = friendly and relational, two or three short paragraphs; 'detailed' = thorough and specific, covering the nuances; 'concise' = crisp but still a complete, self-contained reply. " +
        'Reply as JSON: {"drafts": [{"tone": one of ["warm","concise","detailed"], "text": string, "confidence": a number 0-1 for how well this reply fits}]}. Provide all three tones. ' +
        GROUNDING,
    },
    {
      role: "user",
      content:
        `${leadHeader(ctx)}\n\nTheir latest reply (answer what they actually asked):\n${ctx.latestReply ?? "(none)"}\n\n` +
        `Thread + notes:\n${threadText(ctx)}\n\n` +
        `The user's past replies that landed well (mirror this voice):\n${ctx.pastGoodReplies.map((r) => `- ${r}`).join("\n") || "(none provided)"}`,
    },
  ];
}

export function buildRefinePrompt(ctx: LeadContext, current: string, instruction: string): Msg[] {
  return [
    {
      role: "system",
      content:
        "You revise a SINGLE draft reply per the user's instruction. Change only what the instruction asks; keep it personalized to THIS lead and grounded in the thread. " +
        'Reply as JSON: {"draft": {"tone": one of ["warm","concise","detailed"], "text": string, "confidence": a number 0-1}}. ' +
        GROUNDING,
    },
    {
      role: "user",
      content:
        `${leadHeader(ctx)}\n\nCurrent draft:\n${current}\n\nInstruction: ${instruction}\n\n` +
        `Their latest reply:\n${ctx.latestReply ?? "(none)"}\n\nThread + notes:\n${threadText(ctx)}`,
    },
  ];
}

export function buildSubjectPrompt(ctx: LeadContext, body: string): Msg[] {
  return [
    {
      role: "system",
      content:
        "You write the subject line for ONE outreach email. Make it specific to this lead and to what the email actually says — 3 to 8 words, sentence case, no trailing period, no clickbait, and never a generic opener like 'Quick question' or 'Touching base'. " +
        'Reply as JSON: {"subject": string}. ' +
        GROUNDING,
    },
    {
      role: "user",
      content: `${leadHeader(ctx)}\n\nThe email being sent:\n${body || "(not written yet)"}\n\nThread:\n${threadText(ctx)}`,
    },
  ];
}

export function buildSearchQueryPrompt(q: string, currentDate: string): Msg[] {
  return [
    {
      role: "system",
      content:
        "You convert a natural-language search over a sales-outreach board into a JSON filter. " +
        `Fields (ALL optional): {"text": free-text keywords to match names/companies/notes, "stage": one of [${STAGES.map((s) => `"${s}"`).join(",")}], "channel": one of ["email","linkedin"], "unread": boolean, "repliedWithinDays": integer, "tag": string}. ` +
        "Resolve relative dates against Today. Include ONLY fields the query clearly implies; omit the rest. Return {} if nothing maps.",
    },
    { role: "user", content: `Today: ${currentDate}\nQuery: ${q}` },
  ];
}

export function buildExtractPrompt(ctx: LeadContext): Msg[] {
  return [
    {
      role: "system",
      content:
        "You extract concrete commitments from the lead's latest reply. Two kinds: action items the user owes, and a scheduling intent if the lead proposed/agreed to meet. Resolve relative dates against 'Today'. Use the exact local wall-clock time the lead stated — do NOT convert time zones (e.g. '10 PM' → '...T22:00'). If a time is proposed but ambiguous, set ambiguous=true and datetime=null. " +
        'Reply as JSON: {"tasks": [string], "scheduling": {"title": string, "phrase": string, "datetime": ISO-8601 string or null, "ambiguous": boolean} or null}. ' +
        GROUNDING,
    },
    {
      role: "user",
      content: `${leadHeader(ctx)}\n\nTheir latest reply:\n${ctx.latestReply ?? "(none)"}\n\nThread:\n${threadText(ctx)}`,
    },
  ];
}

export function buildDigestPrompt(ctx: LeadContext): Msg[] {
  const scheme: Record<Stage, string> = {
    queued: "why we're reaching out — the angle/hook",
    contacted: "what was sent · what's pending",
    replied: "what they said · the ask (summarize, don't quote)",
    meeting: "where it stands · next step",
    won: "the outcome",
  };
  return [
    {
      role: "system",
      content:
        `You write a one-line card digest for a '${ctx.stage}' lead. For this stage, convey: ${scheme[ctx.stage]}. One line, max ~14 words, no fabrication. ` +
        'Reply as JSON: {"digest": string}. ' +
        GROUNDING,
    },
    { role: "user", content: `${leadHeader(ctx)}\n\nThread:\n${threadText(ctx)}` },
  ];
}

export function buildBriefPrompt(ctx: LeadContext): Msg[] {
  return [
    {
      role: "system",
      content:
        "You write a pre-meeting brief (2-4 short sentences) from the thread: who they are, what they asked, current state, and any open commitments. Drawn only from the thread. " +
        'Reply as JSON: {"brief": string}. ' +
        GROUNDING,
    },
    { role: "user", content: `${leadHeader(ctx)}\n\nThread:\n${threadText(ctx)}` },
  ];
}

export function buildTriagePrompt(ctx: LeadContext): Msg[] {
  return [
    {
      role: "system",
      content:
        "You triage an inbound reply by the effort it needs. " +
        'Reply as JSON: {"priority": one of ["needs_reply","quick_ack","ignore"]}. ' +
        "needs_reply = a substantive human response; quick_ack = a short acknowledgement; ignore = auto-reply/out-of-office. " +
        GROUNDING,
    },
    { role: "user", content: `${leadHeader(ctx)}\n\nTheir latest reply:\n${ctx.latestReply ?? "(none)"}` },
  ];
}

export function buildMeetingNotesPrompt(ctx: LeadContext, notes: string): Msg[] {
  return [
    {
      role: "system",
      content:
        "You turn rough call notes into a clean journal summary and extract follow-ups. Resolve relative dates against 'Today'. " +
        'Reply as JSON: {"summary": string, "tasks": [string], "scheduling": {"title": string, "phrase": string, "datetime": ISO-8601 or null, "ambiguous": boolean} or null}. ' +
        "Only use what's in the notes; do not invent.",
    },
    { role: "user", content: `${leadHeader(ctx)}\n\nRough notes:\n${notes}` },
  ];
}

// ---- Parsers (pure, exported for tests) -----------------------------------

const stageEnum = z.enum(STAGES as [Stage, ...Stage[]]);

const classifySchema = z.object({
  intent: z.enum(["interested", "question", "objection", "not_now", "auto_reply"]),
  suggested_stage: stageEnum.nullable().optional(),
  confidence: z.number().min(0).max(1).optional(),
  reason: z.string().optional(),
});
export function parseClassify(content: string): { intent: Intent; suggestedStage: Stage | null; confidence: number | null; reason: string } | null {
  const p = classifySchema.safeParse(parseJson(content));
  if (!p.success) return null;
  return {
    intent: p.data.intent,
    suggestedStage: p.data.suggested_stage ?? null,
    confidence: p.data.confidence ?? null,
    reason: p.data.reason ?? "",
  };
}

const draftSchema = z.object({
  tone: z.enum(["warm", "concise", "detailed"]),
  text: z.string().min(1),
  confidence: z.number().min(0).max(1).optional(),
});
const draftsSchema = z.object({ drafts: z.array(draftSchema).min(1) });
export function parseDrafts(content: string): Draft[] {
  const p = draftsSchema.safeParse(parseJson(content));
  return p.success ? p.data.drafts : [];
}

const refineSchema = z.object({ draft: draftSchema });
export function parseRefine(content: string): Draft | null {
  const p = refineSchema.safeParse(parseJson(content));
  return p.success ? p.data.draft : null;
}

const schedulingSchema = z
  .object({
    title: z.string(),
    phrase: z.string(),
    datetime: z.string().nullable().optional(),
    ambiguous: z.boolean().optional(),
  })
  .nullable();
const extractSchema = z.object({ tasks: z.array(z.string()).default([]), scheduling: schedulingSchema.optional() });
export function parseExtract(content: string): { tasks: string[]; scheduling: SchedulingProposal } {
  const p = extractSchema.safeParse(parseJson(content));
  if (!p.success) return { tasks: [], scheduling: null };
  const s = p.data.scheduling;
  return {
    tasks: p.data.tasks.filter((t) => t.trim()),
    scheduling: s
      ? { title: s.title, phrase: s.phrase, datetime: s.datetime ?? null, ambiguous: s.ambiguous ?? !s.datetime }
      : null,
  };
}

function parseField(content: string, key: string): string | null {
  const obj = parseJson(content);
  if (obj && typeof obj === "object" && typeof (obj as Record<string, unknown>)[key] === "string") {
    return ((obj as Record<string, unknown>)[key] as string).trim();
  }
  return null;
}

const triageSchema = z.object({ priority: z.enum(["needs_reply", "quick_ack", "ignore"]) });
export function parseTriage(content: string): TriagePriority | null {
  const p = triageSchema.safeParse(parseJson(content));
  return p.success ? p.data.priority : null;
}

const notesSchema = z.object({
  summary: z.string(),
  tasks: z.array(z.string()).default([]),
  scheduling: schedulingSchema.optional(),
});
export function parseMeetingNotes(content: string): { summary: string; tasks: string[]; scheduling: SchedulingProposal } | null {
  const p = notesSchema.safeParse(parseJson(content));
  if (!p.success) return null;
  const s = p.data.scheduling;
  return {
    summary: p.data.summary,
    tasks: p.data.tasks.filter((t) => t.trim()),
    scheduling: s ? { title: s.title, phrase: s.phrase, datetime: s.datetime ?? null, ambiguous: s.ambiguous ?? !s.datetime } : null,
  };
}

const searchFilterSchema = z.object({
  text: z.string().optional(),
  stage: stageEnum.optional(),
  channel: z.enum(["email", "linkedin"]).optional(),
  unread: z.boolean().optional(),
  repliedWithinDays: z.number().int().min(0).max(3650).optional(),
  tag: z.string().optional(),
});
/** Parse a model response into a structured search filter, or null when nothing
 *  maps (caller falls back to plain keyword search). */
export function parseSearchQuery(content: string): SearchFilter | null {
  const p = searchFilterSchema.safeParse(parseJson(content));
  if (!p.success) return null;
  const f: SearchFilter = p.data;
  return Object.values(f).some((v) => v !== undefined && v !== "") ? f : null;
}

// ---- High-level calls -----------------------------------------------------

export async function classifyReply(ctx: LeadContext) {
  return parseClassify(await groqChat(buildClassifyPrompt(ctx), { json: true }));
}
export async function refineDraft(ctx: LeadContext, current: string, instruction: string): Promise<Draft | null> {
  return parseRefine(await groqChat(buildRefinePrompt(ctx, current, instruction), { json: true, temperature: 0.5 }));
}
/** A subject line for the email currently in the composer. */
export async function suggestSubject(ctx: LeadContext, body: string): Promise<string | null> {
  return parseField(await groqChat(buildSubjectPrompt(ctx, body), { json: true, temperature: 0.5 }), "subject");
}
/** Map a natural-language query to a structured board filter (null on no match). */
export async function nlSearchFilter(q: string): Promise<SearchFilter | null> {
  const today = new Date().toISOString().slice(0, 10);
  return parseSearchQuery(await groqChat(buildSearchQueryPrompt(q, today), { json: true }));
}
export async function draftReplies(ctx: LeadContext): Promise<Draft[]> {
  return parseDrafts(await groqChat(buildDraftPrompt(ctx), { json: true, temperature: 0.6 }));
}
export async function extractCommitments(ctx: LeadContext) {
  return parseExtract(await groqChat(buildExtractPrompt(ctx), { json: true }));
}
export async function generateDigest(ctx: LeadContext): Promise<string | null> {
  return parseField(await groqChat(buildDigestPrompt(ctx), { json: true }), "digest");
}
export async function generateBrief(ctx: LeadContext): Promise<string | null> {
  return parseField(await groqChat(buildBriefPrompt(ctx), { json: true }), "brief");
}
export async function triageReply(ctx: LeadContext): Promise<TriagePriority | null> {
  return parseTriage(await groqChat(buildTriagePrompt(ctx), { json: true }));
}
export async function structureMeetingNotes(ctx: LeadContext, notes: string) {
  return parseMeetingNotes(await groqChat(buildMeetingNotesPrompt(ctx, notes), { json: true }));
}
