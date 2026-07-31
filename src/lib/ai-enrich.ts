import { aiEnabled, analyzeReply } from "@/lib/ai";
import { addTask, buildLeadContext, fillContactBlanks, setDigest, upsertContactAI } from "@/lib/ai-store";
import type { AppSession } from "@/lib/session";

// One-shot enrichment for a contact after an inbound reply — classify, triage,
// extract commitments, refresh the digest — as a SINGLE combined AI call
// (analyzeReply). This used to be 5 parallel calls per reply; the four small
// JSON outputs share identical context, and drafts are now written only when
// the user asks for one in the composer. Best-effort and fully isolated — any
// failure (or no AI key) is swallowed so it can never break reply logging.
export async function enrichContact(session: AppSession, contactId: string): Promise<void> {
  if (!aiEnabled()) return;
  const ctx = await buildLeadContext(session, contactId);
  if (!ctx) return;

  const a = await analyzeReply(ctx);
  if (!a) return;

  try {
    await upsertContactAI(session, contactId, {
      ...(a.intent ? { intent: a.intent } : {}),
      suggestedStage: a.suggestedStage,
      ...(a.confidence != null ? { confidence: a.confidence } : {}),
      ...(a.priority ? { triage: a.priority } : {}),
      ...(a.scheduling ? { proposedMeeting: a.scheduling } : {}),
    });
    for (const t of a.tasks) await addTask(session, contactId, t, "ai");
    if (a.digest) await setDigest(session, contactId, a.digest);
    // Who they are, read from their signature. Fills blank fields only — a card
    // auto-created from a send knows nothing but the address, and this is what
    // turns it into a person. Never overwrites anything already set.
    if (a.contact) await fillContactBlanks(session, contactId, a.contact);
  } catch (err) {
    console.error("enrichContact persist failed:", err);
  }
}
