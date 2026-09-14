import { z } from "zod";
import { AI_TELLS, CLICHES, SPAM_TRIGGERS, checkTemplated } from "@/lib/guardrail";
import { STAGES, type Draft, type Intent, type LeadContext, type SchedulingProposal, type SearchFilter, type Stage, type TriagePriority } from "@/lib/types";

// Groq inference over the OpenAI-compatible chat API. Hand-rolled with fetch to
// keep deps small. INBOUND ONLY: this layer reads, classifies, drafts, and
// extracts — it never sends anything. Every output is a suggestion a human
// confirms. All output must be grounded in the provided thread (no invention).

type Msg = { role: "system" | "user"; content: string };
type Provider = { name: string; baseUrl: string; model: string; key: string };
type ChatOpts = {
  json?: boolean;
  temperature?: number;
  timeoutMs?: number;
  /** Output cap. Also stops OpenRouter reserving the model's whole output window against credits. */
  maxTokens?: number;
  /** gpt-oss reasoning depth. "low" is ~3x fewer tokens and ~40% faster than the default. */
  reasoning?: "low" | "medium" | "high";
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Longest we'll ever wait between attempts, however patient the provider asks
 *  us to be. A "try again in 300s" hint would otherwise stall a user-facing
 *  request for five minutes. */
const MAX_BACKOFF_MS = 8000;

/** How long a single provider call may take before we give up and fail over. */
const DEFAULT_TIMEOUT_MS = 12_000;
/** Drafting is the heavy one (three tones); the small JSON calls are quick. */
const DRAFT_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_TOKENS = 1024;

/** A provider that answers 401/402/403/404 (bad key, out of credit, retired
 *  model) will keep doing so. Skip it for a while instead of paying its
 *  round-trip on every request. */
const PROVIDER_COOLDOWN_MS = 10 * 60_000;
const DEAD_STATUSES = new Set([401, 402, 403, 404]);
const cooldownUntil = new Map<string, number>();

/** Parse a rate-limit "Please try again in 940ms / 1.2s" hint into ms. */
function retryAfterMs(body: string, header?: string | null): number | null {
  const secs = header ? Number(header) : NaN;
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const m = body.match(/try again in ([\d.]+)\s*(ms|s)/i);
  if (!m) return null;
  const ms = m[2].toLowerCase() === "s" ? parseFloat(m[1]) * 1000 : parseFloat(m[1]);
  return Number.isFinite(ms) ? Math.round(ms) : null;
}

/**
 * Ordered list of OpenAI-compatible providers, tried in sequence with fail-over.
 * Read at call time so tests/env changes take effect without a restart.
 *   AI_*           → primary (e.g. Cerebras)
 *   AI_FALLBACK_*  → secondary (e.g. OpenRouter)
 *   GROQ_*         → final fallback
 */
function providers(): Provider[] {
  const out: Provider[] = [];
  const add = (name: string, key?: string, baseUrl?: string, model?: string) => {
    if (key && baseUrl && model) out.push({ name, key, baseUrl: baseUrl.replace(/\/$/, ""), model });
  };
  add("primary", process.env.AI_API_KEY, process.env.AI_BASE_URL, process.env.AI_MODEL);
  add("fallback", process.env.AI_FALLBACK_API_KEY, process.env.AI_FALLBACK_BASE_URL, process.env.AI_FALLBACK_MODEL);
  if (process.env.GROQ_API_KEY) {
    out.push({
      name: "groq",
      key: process.env.GROQ_API_KEY,
      baseUrl: (process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/$/, ""),
      // llama-3.1-8b-instant was retired on Groq; gpt-oss-120b matches the primary model.
      model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
    });
  }
  return out;
}

export function aiEnabled(): boolean {
  return providers().length > 0;
}

/** Provider-specific request body: token cap, reasoning depth, routing. */
function requestBody(p: Provider, messages: Msg[], opts: ChatOpts): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: p.model,
    messages,
    temperature: opts.temperature ?? 0.3,
    max_tokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
  };
  if (opts.json) body.response_format = { type: "json_object" };

  const openrouter = p.baseUrl.includes("openrouter");
  if (/gpt-oss/i.test(p.model)) {
    const effort = opts.reasoning ?? "low";
    if (openrouter) {
      // exclude: don't ship the reasoning text back — we only read content.
      body.reasoning = { effort, exclude: true };
    } else {
      body.reasoning_effort = effort; // Cerebras + Groq
      if (p.baseUrl.includes("groq.com")) body.include_reasoning = false;
    }
  }
  if (openrouter) {
    // Fastest backend, and only ones that honour every parameter we send
    // (several gpt-oss hosts silently ignore response_format).
    body.provider = { sort: "throughput", require_parameters: true };
  }
  return body;
}

/**
 * One provider call. A provider that still has a fallback behind it **spills
 * immediately on a rate limit (429)** — no point waiting on a throttled
 * provider when another is ready — and retries at most once on a transient
 * 5xx. The LAST provider (nowhere to spill) backs off and retries in place.
 * Throws so the caller can fail over.
 */
async function callProvider(p: Provider, messages: Msg[], opts: ChatOpts, isLast: boolean): Promise<string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${p.key}`, "content-type": "application/json" };
  if (p.baseUrl.includes("openrouter")) headers["X-Title"] = "slid";
  const maxAttempts = isLast ? 6 : 2;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const payload = JSON.stringify(requestBody(p, messages, opts));
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${p.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        // Without a deadline a hung provider holds the request open until the
        // platform kills the whole function — no fail-over, no error, just a
        // spinner. A timeout is treated as transient so the chain still spills.
        signal: AbortSignal.timeout(timeoutMs),
        body: payload,
      });
    } catch (err) {
      const timedOut = (err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError";
      const label = timedOut ? `timed out after ${timeoutMs}ms` : `network error: ${(err as Error).message}`;
      if (attempt < maxAttempts - 1 && !isLast) throw new Error(`${p.name} ${label}`); // spill immediately
      if (attempt < maxAttempts - 1) {
        await sleep(Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt));
        continue;
      }
      throw new Error(`${p.name} ${label}`);
    }

    if (res.ok) {
      const json = (await res.json()) as { choices?: { finish_reason?: string; message?: { content?: string | null } }[] };
      const choice = json.choices?.[0];
      const content = choice?.message?.content ?? "";
      // An empty answer (e.g. the cap was spent on reasoning) is a failure, not a result.
      if (!content.trim()) throw new Error(`${p.name} empty response (finish_reason: ${choice?.finish_reason ?? "none"})`);
      return content;
    }
    const body = await res.text();
    if (DEAD_STATUSES.has(res.status)) {
      cooldownUntil.set(p.name, Date.now() + PROVIDER_COOLDOWN_MS);
      throw new Error(`${p.name} ${res.status} (skipping for ${PROVIDER_COOLDOWN_MS / 60_000}m): ${body.slice(0, 300)}`);
    }
    const transient = res.status === 429 || res.status >= 500;
    const spillNow = !isLast && res.status === 429; // fail over instantly on rate limit
    if (transient && !spillNow && attempt < maxAttempts - 1) {
      // The provider's own hint wins, but never past MAX_BACKOFF_MS — a long
      // "try again in …" is a reason to give up on it, not to sit and wait.
      const hinted = res.status === 429 ? retryAfterMs(body, res.headers.get("retry-after")) : null;
      const wait = Math.min(MAX_BACKOFF_MS, hinted ?? 500 * 2 ** attempt);
      await sleep(wait + 250);
      continue;
    }
    throw new Error(`${p.name} ${res.status}: ${body.slice(0, 500)}`);
  }
}

async function groqChat(messages: Msg[], opts: ChatOpts = {}): Promise<string> {
  const all = providers();
  if (!all.length) throw new Error("No AI provider configured (set AI_API_KEY or GROQ_API_KEY)");
  // Skip providers in cooldown — unless that would leave nothing to try.
  const now = Date.now();
  const live = all.filter((p) => (cooldownUntil.get(p.name) ?? 0) <= now);
  const provs = live.length ? live : all;
  let lastErr: unknown;
  for (let i = 0; i < provs.length; i++) {
    const isLast = i === provs.length - 1;
    try {
      const out = await callProvider(provs[i], messages, opts, isLast);
      cooldownUntil.delete(provs[i].name);
      return out;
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

// Prompt-size caps: every AI call ships the thread, so a long relationship was
// paying full token freight on each of them. The model needs the recent shape
// of the conversation, not every word of a 60-event history.
const THREAD_MAX_EVENTS = 30;
const THREAD_MAX_BODY = 400;

export function threadText(ctx: LeadContext): string {
  const lines = ctx.thread
    .slice(-THREAD_MAX_EVENTS) // thread is oldest-first; keep the most recent
    .reverse()
    .map((e) => {
      const body = e.body ?? "";
      const clipped = body.length > THREAD_MAX_BODY ? `${body.slice(0, THREAD_MAX_BODY)}…` : body;
      return `- [${e.kind}] ${clipped}`.trim();
    });
  return lines.join("\n") || "(no logged events yet)";
}

function leadHeader(ctx: LeadContext): string {
  const who = [ctx.name, ctx.role_title, ctx.company].filter(Boolean).join(" · ");
  const lines = [
    `Lead: ${who}`,
    `Channel: ${ctx.channel}`,
    `Current stage: ${ctx.stage}`,
    `Today: ${ctx.currentDate}`,
    `Last touch: ${ctx.lastTouchKind ?? "none"}, ${ctx.daysSinceLastTouch} day(s) ago`,
  ];
  if (ctx.hook) lines.push(`Why we first reached out: ${ctx.hook}`);
  if (ctx.tags.length) lines.push(`Tags: ${ctx.tags.join(", ")}`);
  if (ctx.openTasks.length) lines.push(`Still owed to them: ${ctx.openTasks.join("; ")}`);
  if (ctx.nextMeetingAt) lines.push(`Meeting booked: ${ctx.nextMeetingAt}`);
  return lines.join("\n");
}

/** The sender's own voice — the strongest signal that a human wrote this. */
function voiceBlock(ctx: LeadContext): string {
  const senderOrg = ctx.senderOrg ? ctx.senderOrg : "our company";
  const parts: string[] = [`You are writing AS ${ctx.senderName || "the sender"} from ${senderOrg}.`];
  if (ctx.voiceSamples?.trim()) {
    parts.push(
      `Emails THEY have actually written — mirror this register, sentence length and phrasing (do not copy the content):\n${ctx.voiceSamples.trim()}`,
    );
  } else if (ctx.pastGoodReplies.length) {
    parts.push(`Their past messages (mirror this voice):\n${ctx.pastGoodReplies.map((r) => `- ${r}`).join("\n")}`);
  }
  parts.push(
    ctx.signoff?.trim()
      ? `End with exactly this sign-off: "${ctx.signoff.trim()}"`
      : `Sign off simply as ${ctx.senderName || "the sender"} — no "Best regards".`,
  );
  return parts.join("\n\n");
}

const GROUNDING =
  "Stay strictly grounded in the thread below. Never invent facts, numbers, names, or commitments that are not present. If something is unknown, leave it out.";

// The anti-"AI slop" spec. The banned list is imported from lib/guardrail.ts, the
// same list `checkTemplated` flags on — so what we forbid in generation and what
// we detect afterwards can never drift apart.
const STYLE =
  "WRITE LIKE AN ELITE, HIGH-CONVERTING OUTREACH STRATEGIST (peer-to-peer, sharp, direct, zero fluff). Non-negotiable:\n" +
  "- Format into crisp, short paragraphs (1-2 sentences each) separated by blank lines.\n" +
  "- Get to the point in the first sentence. No preamble, no throat-clearing, no pleasantries about the weather or how they're doing.\n" +
  "- Use contractions (I'll, we're, don't, it's). Vary sentence length; short sentences build momentum. A fragment is fine.\n" +
  "- Keep it under ~120 words. Shorter is almost always better.\n" +
  "- Include at least ONE concrete detail lifted from the thread — a number, a date, their company, or something specific about their brand/product. If you have no specific detail, say less rather than padding.\n" +
  "- Make exactly ONE ask. Not three options, not a menu.\n" +
  "- Don't summarise their message back to them. They know what they wrote.\n" +
  "- No bullet lists unless you are genuinely listing things. No headers. No bold for emphasis.\n" +
  `- NEVER use these phrases: ${[...CLICHES, ...AI_TELLS, ...SPAM_TRIGGERS].map((c) => `"${c}"`).join(", ")}.\n` +
  "- Never SHOUT in capitals, never use more than one link, never use a link shortener, and never fake a 'Re:' subject. These get mail filtered as spam and damage the sending domain.\n" +
  "- Never open with 'I hope', 'I wanted to', 'I'm reaching out', 'Just', or 'Dear'.\n" +
  "It should be impossible to tell an AI wrote it.";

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

const DRAFT_JSON =
  'Reply as JSON: {"drafts": [{"tone": one of ["warm","concise","detailed"], "text": string, "confidence": a number 0-1}]}. Provide all three tones. ' +
  "The tones differ in warmth and length, NOT in how templated they are — all three must obey the style rules. " +
  "'concise' = 2-3 sentences. 'warm' = friendly, still short. 'detailed' = covers the specifics, still under the word cap.";

/** A REPLY: they wrote to us, we answer them. */
export function buildDraftPrompt(ctx: LeadContext): Msg[] {
  const orgName = ctx.senderOrg ? ctx.senderOrg : "our company";
  return [
    {
      role: "system",
      content:
        "You draft a reply to an email a prospect just sent. The human will read it, tweak it, and send it themselves.\n\n" +
        STYLE +
        "\n\nFor a REPLY specifically, strictly follow this high-converting structure:\n" +
        "1. SALUTATION: '[FirstName],' on its own line (e.g. 'Marcus,'). Never use 'Thanks for reaching out', 'Great question', or pleasantries.\n" +
        "2. DIRECT ANSWER FIRST: Answer the actual question, objection, or point they raised directly in the first sentence. Be direct, clear, and confident.\n" +
        "3. PROOF / VALUE ADD: Give 1-2 sentences of concrete context, proof point, or how " + orgName + " executes it. If you owe them something (see 'Still owed to them'), say when it's coming.\n" +
        "4. SINGLE CLEAR NEXT STEP: End with one low-friction next step (e.g. proposed meeting times or single closing question).\n\n" +
        DRAFT_JSON +
        " " +
        GROUNDING,
    },
    {
      role: "user",
      content:
        `${leadHeader(ctx)}\n\n${voiceBlock(ctx)}\n\n` +
        `THEIR MESSAGE (answer this):\n${ctx.latestReply ?? "(none)"}\n\n` +
        `Thread so far:\n${threadText(ctx)}`,
    },
  ];
}

/**
 * A FOLLOW-UP: they never replied. Fundamentally a different email — there is
 * nothing to answer, so the draft has to earn its place by adding something new.
 * The old prompt asked the model to "answer what they actually asked", which is
 * incoherent when they've said nothing.
 */
export function buildFollowUpPrompt(ctx: LeadContext): Msg[] {
  // Silence only counts from when WE last emailed. A note I wrote to myself
  // yesterday doesn't mean they've "only been quiet a day".
  const gone = ctx.daysSinceOutbound ?? ctx.daysSinceLastTouch;
  const cold = gone >= 10;
  const orgName = ctx.senderOrg ? ctx.senderOrg : "our team";
  const opener =
    ctx.daysSinceOutbound === null
      ? "You draft the FIRST email to a prospect we haven't contacted yet."
      : `You draft a follow-up to a prospect who hasn't replied in ${gone} days.`;
  return [
    {
      role: "system",
      content:
        `${opener} The human will tweak it and send it.\n\n` +
        STYLE +
        (ctx.daysSinceOutbound === null
          ? "\n\nFor a FIRST OUTREACH EMAIL specifically, use this high-converting 4-part structure:\n" +
            "1. SALUTATION: '[FirstName],' on its own line (e.g. 'Priscilla,'). Never use 'Hi' or 'Dear'.\n" +
            "2. HOOK & BRAND INSIGHT: Start immediately with a sharp, insightful observation contrasting what the prospect does well with a specific gap or creative/product challenge before the scroll (e.g. 'Every DTC brand claims clean now. Cocokind actually is — but when the creative looks like every other white-background product shot in the category, that difference doesn't land before the scroll.').\n" +
            "3. POSITIONING & VALUE PROP: State clearly what your company (" + orgName + ") does for brands in their exact category. Use high-contrast positioning: 'At " + orgName + ", we build... The goal isn't [generic outcome] — it's [sharp, precise result].'\n" +
            "4. ZERO-RISK OFFER: Offer a concrete, high-value, zero-commitment deliverable (e.g. 'We'd like to build 3 free creatives for [Company], zero commitment. If they perform, we talk partnership. The assets are yours either way.').\n" +
            "5. FRICTIONLESS CTA: Single short line asking for low-pressure confirmation (e.g. 'Worth a 20-minute call this week?').\n"
          : "\n\nFor a follow-up specifically:\n" +
            "- Do NOT just 'bump' or 'check in'. A follow-up with no new information is spam. Give them ONE new, concrete reason to reply: a relevant detail, a specific offer, a deadline, or something you can do for them.\n" +
            "- Reference the last thing that actually happened between you (see the thread), not a generic 'my previous email'.\n" +
            "- Low pressure. Assume they're busy and it isn't personal.\n" +
            (cold
              ? "- It's been a long time. Acknowledge that plainly and briefly, and give them a graceful way to say no or to close the loop (a one-line 'if this isn't a priority, say so and I'll stop').\n"
              : "- Keep it light and short — this is a nudge, not a pitch.\n")) +
        DRAFT_JSON +
        " " +
        GROUNDING,
    },
    {
      role: "user",
      content:
        `${leadHeader(ctx)}\n\n${voiceBlock(ctx)}\n\n` +
        `They have NOT replied. Do not pretend they said anything.\n\n` +
        `Everything that has happened with them:\n${threadText(ctx)}`,
    },
  ];
}


/** Feed the guardrail's specific complaints back and demand a rewrite. */
export function buildDeslopPrompt(ctx: LeadContext, drafts: Draft[], reasons: string[]): Msg[] {
  return [
    {
      role: "system",
      content:
        "Your drafts were rejected for sounding like AI-generated sales spam. Rewrite them so a human would never suspect a machine wrote them.\n\n" +
        `What was wrong: ${reasons.join("; ")}.\n\n` +
        STYLE +
        "\n\nKeep the same intent and the same three tones — fix ONLY the way it's written. Cut words. Get specific. " +
        DRAFT_JSON +
        " " +
        GROUNDING,
    },
    {
      role: "user",
      content:
        `${leadHeader(ctx)}\n\n${voiceBlock(ctx)}\n\nThe rejected drafts:\n` +
        drafts.map((d) => `[${d.tone}]\n${d.text}`).join("\n\n") +
        `\n\nThread:\n${threadText(ctx)}`,
    },
  ];
}

export function buildRefinePrompt(ctx: LeadContext, current: string, instruction: string): Msg[] {
  return [
    {
      role: "system",
      content:
        "You revise a SINGLE draft reply per the user's instruction. Change only what the instruction asks; keep it personalized to THIS lead and grounded in the thread.\n\n" +
        STYLE +
        "\n\n" +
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

/** What the one-line card digest should convey, per stage. Shared by the
 *  standalone digest prompt and the combined analyze prompt. */
const DIGEST_SCHEME: Record<Stage, string> = {
  queued: "why we're reaching out — the angle/hook",
  contacted: "what was sent · what's pending",
  replied: "what they said · the ask (summarize, don't quote)",
  meeting: "where it stands · next step",
  won: "the outcome",
};

export function buildDigestPrompt(ctx: LeadContext): Msg[] {
  return [
    {
      role: "system",
      content:
        `You write a one-line card digest for a '${ctx.stage}' lead. For this stage, convey: ${DIGEST_SCHEME[ctx.stage]}. One line, max ~14 words, no fabrication. ` +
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

/**
 * The combined per-reply analysis: intent + suggested stage + triage + commitments
 * + digest in ONE call. These are four small JSON outputs over the identical
 * context — asking for them separately quadrupled the API bill for no quality
 * gain. Drafting stays separate (heavier, on-demand only).
 */
export function buildAnalyzePrompt(ctx: LeadContext): Msg[] {
  return [
    {
      role: "system",
      content:
        "You analyze an inbound reply in a sales-outreach thread and produce, in one pass:\n" +
        "1. intent — classify their reply.\n" +
        "2. suggested_stage — suggest (never apply) a pipeline stage, or null.\n" +
        "3. priority — triage by the effort a response needs: needs_reply = a substantive human response; quick_ack = a short acknowledgement; ignore = auto-reply/out-of-office.\n" +
        "4. tasks + scheduling — concrete commitments from their latest reply: action items the user owes, and a scheduling intent if the lead proposed/agreed to meet. Resolve relative dates against 'Today'. Use the exact local wall-clock time the lead stated — do NOT convert time zones (e.g. '10 PM' → '...T22:00'). If a time is proposed but ambiguous, set ambiguous=true and datetime=null.\n" +
        `5. digest — a one-line card digest for a '${ctx.stage}' lead conveying: ${DIGEST_SCHEME[ctx.stage]}. One line, max ~14 words.\n` +
        "6. contact — who they are, read ONLY from an email signature or an explicit self-description in their reply " +
        "(\"I'm the Head of Growth at Nordic Studio\"). Omit any field the reply does not actually state — never infer a " +
        "job title from how they write, and never guess a company from their email address. An omitted field is correct; " +
        "a plausible invention is not, because it gets written to the card as fact.\n" +
        'Reply as JSON: {"intent": one of ["interested","question","objection","not_now","auto_reply"], ' +
        `"suggested_stage": one of [${STAGES.map((s) => `"${s}"`).join(",")}] or null, ` +
        '"confidence": a number 0-1 for how sure you are of the classification, ' +
        '"priority": one of ["needs_reply","quick_ack","ignore"], ' +
        '"tasks": [string], ' +
        '"scheduling": {"title": string, "phrase": string, "datetime": ISO-8601 string or null, "ambiguous": boolean} or null, ' +
        '"digest": string, ' +
        '"contact": {"name": string, "company": string, "role_title": string} with any field omitted when unknown, or null}. ' +
        GROUNDING,
    },
    {
      role: "user",
      content: `${leadHeader(ctx)}\n\nTheir latest reply:\n${ctx.latestReply ?? "(none)"}\n\nThread:\n${threadText(ctx)}`,
    },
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

// Combined analysis. Every field is independently `.catch`-ed so one malformed
// part (a weird intent string, a broken scheduling object) degrades to null
// instead of discarding the whole response — we paid for the call, keep what's
// usable. Only non-JSON garbage returns null overall.
const analyzeSchema = z.object({
  intent: z.enum(["interested", "question", "objection", "not_now", "auto_reply"]).optional().catch(undefined),
  suggested_stage: stageEnum.nullable().optional().catch(undefined),
  confidence: z.number().min(0).max(1).optional().catch(undefined),
  priority: z.enum(["needs_reply", "quick_ack", "ignore"]).optional().catch(undefined),
  tasks: z.array(z.string()).catch([]),
  scheduling: schedulingSchema.optional().catch(undefined),
  digest: z.string().optional().catch(undefined),
  // Read from the reply's signature. Persisted into BLANK card fields only
  // (see fillContactBlanks) — never over anything a human typed.
  contact: z
    .object({
      name: z.string().optional(),
      company: z.string().optional(),
      role_title: z.string().optional(),
    })
    .nullable()
    .optional()
    .catch(undefined),
});

/** Contact details read out of a reply's signature. Every field optional:
 *  an omission means "the reply didn't say", which is a valid answer. */
export type ExtractedContact = { name?: string; company?: string; role_title?: string };

export type Analysis = {
  intent: Intent | null;
  suggestedStage: Stage | null;
  confidence: number | null;
  priority: TriagePriority | null;
  tasks: string[];
  scheduling: SchedulingProposal;
  digest: string | null;
  contact: ExtractedContact | null;
};

export function parseAnalyze(content: string): Analysis | null {
  const p = analyzeSchema.safeParse(parseJson(content));
  if (!p.success) return null;
  const s = p.data.scheduling;
  return {
    intent: p.data.intent ?? null,
    suggestedStage: p.data.suggested_stage ?? null,
    confidence: p.data.confidence ?? null,
    priority: p.data.priority ?? null,
    tasks: (p.data.tasks ?? []).filter((t) => t.trim()),
    scheduling: s
      ? { title: s.title, phrase: s.phrase, datetime: s.datetime ?? null, ambiguous: s.ambiguous ?? !s.datetime }
      : null,
    digest: p.data.digest?.trim() || null,
    contact: cleanExtractedContact(p.data.contact),
  };
}

/** Drop blank/whitespace fields and cap length, so a model returning `""` or a
 *  paragraph can't write junk into a card. Returns null when nothing usable
 *  survives — the common and correct case for a reply with no signature. */
function cleanExtractedContact(raw: ExtractedContact | null | undefined): ExtractedContact | null {
  if (!raw) return null;
  const take = (v: string | undefined, max: number) => {
    const t = v?.trim();
    return t && t.length <= max ? t : undefined;
  };
  const out: ExtractedContact = {
    name: take(raw.name, 120),
    company: take(raw.company, 120),
    role_title: take(raw.role_title, 120),
  };
  return out.name || out.company || out.role_title ? out : null;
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
/** Everything an inbound reply needs, in one call (see buildAnalyzePrompt). */
export async function analyzeReply(ctx: LeadContext): Promise<Analysis | null> {
  return parseAnalyze(await groqChat(buildAnalyzePrompt(ctx), { json: true }));
}
export async function refineDraft(ctx: LeadContext, current: string, instruction: string): Promise<Draft | null> {
  return parseRefine(
    await groqChat(buildRefinePrompt(ctx, current, instruction), {
      json: true,
      temperature: 0.5,
      timeoutMs: DRAFT_TIMEOUT_MS,
      maxTokens: 2048,
      reasoning: "medium",
    }),
  );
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
/**
 * Generate drafts, then hold them to the same standard we hold the user's own
 * templates to: run every draft through `checkTemplated`. If any smells like a
 * mass-mail cliché, feed the specific complaints back and rewrite ONCE. Costs an
 * extra call only when it actually reads like slop.
 */
async function draftsWithDeslop(ctx: LeadContext, prompt: Msg[]): Promise<Draft[]> {
  const drafts = parseDrafts(
    await groqChat(prompt, { json: true, temperature: 0.7, timeoutMs: DRAFT_TIMEOUT_MS, maxTokens: 2048, reasoning: "medium" }),
  );
  if (drafts.length === 0) return drafts;

  const reasons = [...new Set(drafts.flatMap((d) => checkTemplated(d.text).reasons))];
  if (reasons.length === 0) return drafts;

  try {
    const rewritten = parseDrafts(
      await groqChat(buildDeslopPrompt(ctx, drafts, reasons), {
        json: true,
        temperature: 0.7,
        timeoutMs: DRAFT_TIMEOUT_MS,
      maxTokens: 2048,
      reasoning: "medium",
      }),
    );
    if (rewritten.length === 0) return drafts;
    // Only keep the rewrite if it's actually cleaner — never regress.
    const before = drafts.filter((d) => checkTemplated(d.text).tooTemplated).length;
    const after = rewritten.filter((d) => checkTemplated(d.text).tooTemplated).length;
    return after <= before ? rewritten : drafts;
  } catch (err) {
    console.error("de-slop pass failed, keeping originals:", err);
    return drafts;
  }
}

/** Reply drafts — they wrote to us. */
export async function draftReplies(ctx: LeadContext): Promise<Draft[]> {
  return draftsWithDeslop(ctx, buildDraftPrompt(ctx));
}

/** Follow-up drafts — they went quiet and we need to earn a reply. */
export async function draftFollowUps(ctx: LeadContext): Promise<Draft[]> {
  return draftsWithDeslop(ctx, buildFollowUpPrompt(ctx));
}

/** Which email does this lead actually need? A pending inbound reply means we owe
 *  them an answer; otherwise we're the ones waiting, so it's a follow-up. */
export function needsFollowUp(ctx: LeadContext): boolean {
  return ctx.awaitingReply || !ctx.latestReply;
}

/** Pick the right kind of draft for the lead's current state. */
export async function draftForLead(ctx: LeadContext): Promise<Draft[]> {
  return needsFollowUp(ctx) ? draftFollowUps(ctx) : draftReplies(ctx);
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
