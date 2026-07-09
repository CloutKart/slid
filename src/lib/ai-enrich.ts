import { aiEnabled, classifyReply, draftReplies, extractCommitments, generateDigest, triageReply } from "@/lib/ai";
import { addTask, buildLeadContext, setDigest, upsertContactAI } from "@/lib/ai-store";
import type { AppSession } from "@/lib/session";

// One-shot enrichment for a contact after an inbound reply: classify, pre-draft,
// extract commitments, refresh the digest, triage. Best-effort and fully
// isolated — any failure (or a missing GROQ_API_KEY) is swallowed so it can
// never break reply logging. Nothing here is auto-applied to the pipeline.
export async function enrichContact(session: AppSession, contactId: string): Promise<void> {
  if (!aiEnabled()) return;
  const ctx = await buildLeadContext(session, contactId);
  if (!ctx) return;

  const [cls, drafts, ext, digest, triage] = await Promise.allSettled([
    classifyReply(ctx),
    draftReplies(ctx),
    extractCommitments(ctx),
    generateDigest(ctx),
    triageReply(ctx),
  ]);

  try {
    if (cls.status === "fulfilled" && cls.value) {
      await upsertContactAI(session, contactId, {
        intent: cls.value.intent,
        suggestedStage: cls.value.suggestedStage,
      });
    }
    if (drafts.status === "fulfilled" && drafts.value.length) {
      await upsertContactAI(session, contactId, { drafts: drafts.value });
    }
    if (ext.status === "fulfilled") {
      for (const t of ext.value.tasks) await addTask(session, contactId, t, "ai");
      if (ext.value.scheduling) await upsertContactAI(session, contactId, { proposedMeeting: ext.value.scheduling });
    }
    if (digest.status === "fulfilled" && digest.value) await setDigest(session, contactId, digest.value);
    if (triage.status === "fulfilled" && triage.value) await upsertContactAI(session, contactId, { triage: triage.value });
  } catch (err) {
    console.error("enrichContact persist failed:", err);
  }
}
