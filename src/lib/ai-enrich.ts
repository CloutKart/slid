import { aiEnabled, analyzeReply } from "@/lib/ai";
import { addTask, buildLeadContext, fillContactBlanks, setDigest, upsertContactAI } from "@/lib/ai-store";
import { getAutoMove, getContact, moveCard, pendingSuggestions } from "@/lib/queries";
import { logAi, timed } from "@/lib/ai-log";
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
/** Stage names as they read in a sentence, matching the board's column labels. */
const STAGE_WORD: Record<Stage, string> = {
  queued: "Queued",
  contacted: "Reached out",
  replied: "Replied",
  meeting: "In talks",
  won: "Closed",
};

/** Why auto-move said no. Written into the log so a refusal explains itself. */
export function declineReason(from: Stage, to: Stage): string {
  if (to === from) return "it's already there";
  if (to === "won") return "auto-move never closes a deal";
  return "auto-move never moves a card backwards";
}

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

  const { value: a, ms } = await timed(() => analyzeReply(ctx));
  const who = ctx.name;
  if (!a) {
    // The model was unreachable or returned something unusable. Recorded rather
    // than swallowed: "the AI did nothing" and "the AI failed" look identical
    // from the board, and only one of them is worth chasing.
    await logAi(session, {
      action: "analyze", outcome: "failed", source: "auto", contactId, ms,
      summary: `Couldn't read ${who}'s reply — the model returned nothing usable`,
    });
    return;
  }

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
    await logAi(session, {
      action: "analyze",
      outcome: "produced",
      source: "auto",
      contactId,
      ms,
      summary: `Read ${who}'s reply${a.intent ? ` — ${a.intent.replace("_", " ")}` : ""}`,
      detail: { intent: a.intent, suggestedStage: a.suggestedStage, confidence: a.confidence },
    });

    if (a.suggestedStage && (await getAutoMove(session.userId))) {
      const card = await getContact(session, contactId);
      if (card && mayAutoMove(card.stage, a.suggestedStage)) {
        await moveCard(session, contactId, a.suggestedStage, "auto");
        await logAi(session, {
          action: "move", outcome: "changed", source: "auto", contactId,
          summary: `Moved ${who} to ${STAGE_WORD[a.suggestedStage]}`,
          detail: { from: card.stage, to: a.suggestedStage },
        });
      } else if (card) {
        await logAi(session, {
          action: "move", outcome: "declined", source: "auto", contactId,
          summary: `Didn't move ${who} to ${STAGE_WORD[a.suggestedStage]} — ${declineReason(card.stage, a.suggestedStage)}`,
          detail: { from: card.stage, to: a.suggestedStage },
        });
      }
    }
    for (const t of a.tasks) {
      await addTask(session, contactId, t, "ai");
      await logAi(session, {
        action: "task", outcome: "changed", source: "auto", contactId,
        summary: `Added a task for ${who}: “${t}”`,
      });
    }
    if (a.digest) {
      await setDigest(session, contactId, a.digest);
      await logAi(session, {
        action: "digest", outcome: "changed", source: "auto", contactId,
        summary: `Rewrote ${who}'s summary`, detail: { digest: a.digest },
      });
    }
    // Who they are, read from their signature. Fills blank fields only — a card
    // auto-created from a send knows nothing but the address, and this is what
    // turns it into a person. Never overwrites anything already set.
    if (a.contact) {
      // The return value is the fields it ACTUALLY filled, not the ones the
      // model proposed — blanks-only means most proposals change nothing, and
      // the log should say what happened rather than what was suggested.
      const filled = await fillContactBlanks(session, contactId, a.contact);
      await logAi(session, {
        action: "fields",
        outcome: filled.length > 0 ? "changed" : "noop",
        source: "auto",
        contactId,
        summary:
          filled.length > 0
            ? `Filled ${who}'s ${filled.map((f) => f.replace("_", " ")).join(", ")} from their signature`
            : `Read ${who}'s signature — nothing was blank to fill`,
        detail: { proposed: a.contact, filled },
      });
    }
  } catch (err) {
    console.error("enrichContact persist failed:", err);
  }
}

/**
 * Apply every stage suggestion already sitting on the board.
 *
 * Auto-move used to act only at the moment a reply was enriched, which left
 * everything suggested BEFORE it was switched on — or before it existed —
 * parked in Queued for ever. Turning a setting on should apply to the pile it
 * was turned on for, not only to what happens next.
 *
 * Cheap and idempotent by construction: one query for the pending suggestions,
 * and a move only where mayAutoMove agrees. Once a card has moved its stage
 * matches the suggestion, so the next sweep skips it.
 *
 * Returns how many it moved, so the caller can decide whether to say anything.
 */
export async function sweepAutoMoves(session: AppSession): Promise<number> {
  if (!(await getAutoMove(session.userId))) return 0;
  const pending = await pendingSuggestions(session);
  let moved = 0;
  for (const p of pending) {
    if (!mayAutoMove(p.stage, p.suggested)) continue;
    // Sequential rather than parallel: this runs on a board visit, and a burst
    // of writes from one page load is how you find out your connection pool is
    // smaller than your backlog.
    const ok = await moveCard(session, p.id, p.suggested, "auto");
    if (!ok) continue;
    moved++;
    await logAi(session, {
      action: "move", outcome: "changed", source: "auto", contactId: p.id,
      summary: `Moved ${ok.name} to ${STAGE_WORD[p.suggested]}`,
      detail: { from: p.stage, to: p.suggested, via: "sweep" },
    });
  }
  return moved;
}
