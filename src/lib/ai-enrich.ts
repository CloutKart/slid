import { aiEnabled, analyzeReply } from "@/lib/ai";
import { addTask, buildLeadContext, fillContactBlanks, setDigest, upsertContactAI } from "@/lib/ai-store";
import { getAutoMove, getContact, moveCard } from "@/lib/queries";
import { STAGES, type Stage } from "@/lib/types";
import type { AppSession } from "@/lib/session";

/**
 * May slid apply this suggestion by itself?
 *
 * Pure, and deliberately narrower than "whatever the model said". Auto-move is
 * opt-in, but opting in should not hand the model the two decisions it is worst
 * placed to make:
 *
 *  - **Never to Closed.** Winning a deal is a fact about the world that a person
 *    knows and an email rarely states. It is also the figure most people quote,
 *    so a model deciding it would corrupt the one number nobody re-derives.
 *  - **Forwards only.** A suggestion to move a card BACK usually means the model
 *    misread a thread, not that a relationship regressed. Going backwards
 *    silently rewrites history and resets the follow-up clock; that stays a
 *    human decision.
 */
export function mayAutoMove(from: Stage, to: Stage): boolean {
  if (to === from) return false;
  if (to === "won") return false;
  return STAGES.indexOf(to) > STAGES.indexOf(from);
}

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
    // Apply the stage suggestion, if this owner has asked for that and the move
    // is one we are willing to make unattended. The move is journalled by
    // moveCard like any other, with a body that says it was automatic — the
    // board must always be able to say who moved a card and why.
    if (a.suggestedStage && (await getAutoMove(session.userId))) {
      const card = await getContact(session, contactId);
      if (card && mayAutoMove(card.stage, a.suggestedStage)) {
        await moveCard(session, contactId, a.suggestedStage, "auto");
      }
    }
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
