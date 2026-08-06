import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { logAi, type AiAction } from "@/lib/ai-log";
import {
  aiEnabled,
  analyzeReply,
  classifyReply,
  draftFollowUps,
  draftForLead,
  extractCommitments,
  generateBrief,
  generateDigest,
  needsFollowUp,
  refineDraft,
  structureMeetingNotes,
  suggestSubject,
  triageReply,
} from "@/lib/ai";
import {
  addTask,
  buildLeadContext,
  getContactAI,
  listTasks,
  ownsContact,
  setDigest,
  upsertContactAI,
} from "@/lib/ai-store";
import { addEvent, getContact } from "@/lib/queries";
import { followUpDraftLocked, nextFollowUpDueAt } from "@/lib/followup";

// GET  /api/ai?contactId=  -> { ai, tasks }         (read; own-or-founder)
// POST /api/ai             -> run an AI action       (mutate; own-board only)
//
// Every action produces a SUGGESTION persisted for the drawer to show; nothing
// here changes a stage or writes a calendar event — the human confirms those.

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  // A read-only (observer) session. RLS would refuse the write anyway;
  // this says so plainly instead of returning an empty success.
  if (err instanceof ReadOnlyError)
    return NextResponse.json({ error: "read_only" }, { status: 403 });
  if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
  console.error("ai route error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const contactId = z.guid().parse(new URL(req.url).searchParams.get("contactId"));
    const [ai, tasks] = await Promise.all([getContactAI(session, contactId), listTasks(session, contactId)]);
    return NextResponse.json({ ai, tasks, aiEnabled: aiEnabled() });
  } catch (err) {
    return fail(err);
  }
}

const postSchema = z.object({
  action: z.enum(["analyze", "classify", "draft", "extract", "digest", "brief", "triage", "notes", "refine", "subject", "followup"]),
  contactId: z.guid(),
  notes: z.string().max(8000).optional(),
  draft: z.string().max(8000).optional(),
  instruction: z.string().max(500).optional(),
  tone: z.enum(["warm", "concise", "detailed"]).optional(),
});

/** What each action does to the board, for the log's outcome column. */
const ACTION_OUTCOME: Record<AiAction, "changed" | "produced"> = {
  analyze: "changed",
  classify: "produced",
  draft: "produced",
  followup: "produced",
  refine: "produced",
  subject: "produced",
  brief: "produced",
  extract: "changed",
  digest: "changed",
  triage: "changed",
  notes: "changed",
  task: "changed",
  fields: "changed",
  move: "changed",
};

/** The sentence, in the past tense a log wants. */
const ACTION_VERB: Record<AiAction, string> = {
  analyze: "Analysed the reply",
  classify: "Classified the reply",
  draft: "Drafted a reply",
  followup: "Drafted a follow-up",
  refine: "Refined the draft",
  subject: "Suggested a subject",
  brief: "Wrote a meeting brief",
  extract: "Extracted commitments",
  digest: "Rewrote the summary",
  triage: "Triaged the reply",
  notes: "Structured the call notes",
  task: "Added a task",
  fields: "Filled blank fields",
  move: "Moved the card",
};

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const input = postSchema.parse(await req.json());

    if (!(await ownsContact(session, input.contactId))) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
    if (!aiEnabled()) {
      return NextResponse.json({ error: "ai_disabled" }, { status: 503 });
    }
    const ctx = await buildLeadContext(session, input.contactId);
    if (!ctx) return NextResponse.json({ error: "not_found" }, { status: 404 });

    // Wrapped rather than logged in each of eleven branches: one place to add a
    // row means a new action cannot be added without one. The outcome comes
    // from the response the branch actually produced, so a 502 from an
    // unparseable model reads as "failed" without the branch knowing about it.
    const started = Date.now();
    const res = await (async (): Promise<NextResponse> => {
      switch (input.action) {
      case "analyze": {
        // Intent + stage suggestion + triage + commitments + digest in ONE
        // provider call — replaces clicking classify/extract/digest separately.
        const a = await analyzeReply(ctx);
        if (!a) return NextResponse.json({ error: "parse_failed" }, { status: 502 });
        await upsertContactAI(session, input.contactId, {
          ...(a.intent ? { intent: a.intent } : {}),
          suggestedStage: a.suggestedStage,
          ...(a.confidence != null ? { confidence: a.confidence } : {}),
          ...(a.priority ? { triage: a.priority } : {}),
          ...(a.scheduling ? { proposedMeeting: a.scheduling } : {}),
        });
        for (const t of a.tasks) await addTask(session, input.contactId, t, "ai");
        if (a.digest) await setDigest(session, input.contactId, a.digest);
        return NextResponse.json({ analysis: a });
      }
      case "classify": {
        const r = await classifyReply(ctx);
        if (r) await upsertContactAI(session, input.contactId, { intent: r.intent, suggestedStage: r.suggestedStage, confidence: r.confidence });
        return NextResponse.json({ classify: r });
      }
      case "draft": {
        // A Reached-out card with no reply is ALWAYS the follow-up branch
        // (needsFollowUp is true whenever we're the one waiting) — gate it here
        // rather than in draftForLead so the UI's "hidden until due" and the
        // API's "refused until due" can never say different things. The UI
        // hides the button for exactly this reason; this only fires on a stale
        // page, a race with a stage change, or a direct API call.
        const contact = await getContact(session, input.contactId);
        if (contact && followUpDraftLocked(contact, Date.now())) {
          return NextResponse.json(
            { error: "not_due", dueAt: nextFollowUpDueAt(contact) },
            { status: 409 },
          );
        }
        // Pick the right email for the lead's state: a pending inbound reply means
        // we owe them an answer; otherwise they've gone quiet and it's a follow-up.
        const drafts = await draftForLead(ctx);
        await upsertContactAI(session, input.contactId, { drafts });
        return NextResponse.json({ drafts, kind: needsFollowUp(ctx) ? "followup" : "reply" });
      }
      case "followup": {
        const drafts = await draftFollowUps(ctx);
        await upsertContactAI(session, input.contactId, { drafts });
        return NextResponse.json({ drafts, kind: "followup" });
      }
      case "subject": {
        // Suggest a subject line for whatever is currently in the composer.
        const subject = await suggestSubject(ctx, input.draft?.trim() ?? "");
        return NextResponse.json({ subject });
      }
      case "refine": {
        if (!input.draft?.trim() || !input.instruction?.trim()) {
          return NextResponse.json({ error: "invalid" }, { status: 400 });
        }
        const refined = await refineDraft(ctx, input.draft.trim(), input.instruction.trim());
        if (!refined) return NextResponse.json({ error: "parse_failed" }, { status: 502 });
        // Keep the edited tab stable: force the caller's tone, then replace that
        // tone's draft in place (or append if it's new).
        const draft = input.tone ? { ...refined, tone: input.tone } : refined;
        const existing = (await getContactAI(session, input.contactId))?.drafts ?? [];
        const drafts = existing.some((d) => d.tone === draft.tone)
          ? existing.map((d) => (d.tone === draft.tone ? draft : d))
          : [...existing, draft];
        await upsertContactAI(session, input.contactId, { drafts });
        return NextResponse.json({ draft, drafts });
      }
      case "extract": {
        const { tasks, scheduling } = await extractCommitments(ctx);
        for (const t of tasks) await addTask(session, input.contactId, t, "ai");
        await upsertContactAI(session, input.contactId, { proposedMeeting: scheduling });
        return NextResponse.json({ tasks, scheduling });
      }
      case "digest": {
        const digest = await generateDigest(ctx);
        if (digest) await setDigest(session, input.contactId, digest);
        return NextResponse.json({ digest });
      }
      case "brief": {
        const brief = await generateBrief(ctx);
        if (brief) await upsertContactAI(session, input.contactId, { brief });
        return NextResponse.json({ brief });
      }
      case "triage": {
        const triage = await triageReply(ctx);
        if (triage) await upsertContactAI(session, input.contactId, { triage });
        return NextResponse.json({ triage });
      }
      case "notes": {
        if (!input.notes?.trim()) return NextResponse.json({ error: "invalid" }, { status: 400 });
        const r = await structureMeetingNotes(ctx, input.notes.trim());
        if (!r) return NextResponse.json({ error: "parse_failed" }, { status: 502 });
        await addEvent(session, input.contactId, "note", r.summary);
        for (const t of r.tasks) await addTask(session, input.contactId, t, "ai");
        if (r.scheduling) await upsertContactAI(session, input.contactId, { proposedMeeting: r.scheduling });
        return NextResponse.json(r);
      }
      }
    })();

    const ok = res.status < 400;
    await logAi(session, {
      action: input.action,
      outcome: ok ? ACTION_OUTCOME[input.action] : "failed",
      // Every branch here runs because someone pressed something. The panel
      // leans on this to separate what you asked for from what slid decided.
      source: "user",
      contactId: input.contactId,
      ms: Date.now() - started,
      summary: `${ok ? ACTION_VERB[input.action] : `Couldn't ${ACTION_VERB[input.action].toLowerCase()}`} for ${ctx.name}`,
    });
    return res;
  } catch (err) {
    return fail(err);
  }
}
