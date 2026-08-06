import { withUser, type Identity } from "@/lib/db";
import { identity, type AppSession } from "@/lib/session";

/**
 * The AI's own record of what it did.
 *
 * Written at the point of EFFECT rather than the point of call: one enrichment
 * can rewrite a digest, add a task, fill two blank fields and move a card, and
 * those are four separate things a person would want to see.
 *
 * Every write here is best-effort and swallowed. A log exists to explain the
 * work; it must never be the reason the work fails.
 */

export type AiAction =
  | "analyze"
  | "classify"
  | "digest"
  | "task"
  | "fields"
  | "move"
  | "draft"
  | "followup"
  | "refine"
  | "subject"
  | "brief"
  | "notes"
  | "extract"
  | "triage";

export type AiOutcome =
  /** Something on the board is different because of this. */
  | "changed"
  /** It produced something for a person to use — a draft, a brief. Nothing moved. */
  | "produced"
  /** It could have acted and chose not to. The most reassuring entries here. */
  | "declined"
  /** The model or the provider failed. */
  | "failed"
  /** It ran and there was nothing to do. */
  | "noop";

export type AiEntry = {
  action: AiAction;
  outcome: AiOutcome;
  /** 'auto' when slid acted unprompted, 'user' when someone pressed a button. */
  source: "auto" | "user";
  /** The sentence shown in the panel. Written now, including the contact's
   *  name, because the card may not exist when this is read. */
  summary: string;
  contactId?: string | null;
  detail?: Record<string, unknown> | null;
  ms?: number | null;
};

async function insert(id: Identity, ownerId: string, e: AiEntry): Promise<void> {
  await withUser(id, async (client) => {
    await client.query(
      `INSERT INTO ai_event (owner_id, contact_id, action, outcome, source, summary, detail, ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        ownerId,
        e.contactId ?? null,
        e.action,
        e.outcome,
        e.source,
        e.summary,
        e.detail ? JSON.stringify(e.detail) : null,
        e.ms ?? null,
      ],
    );
  });
}

/** Log against a session (the /api/ai route, enrichment). */
export async function logAi(session: AppSession, e: AiEntry): Promise<void> {
  try {
    await insert(identity(session), session.userId, e);
  } catch (err) {
    // Deliberately swallowed, and deliberately loud in the server log: a
    // failure to record must not fail the thing being recorded, but it should
    // not vanish either.
    console.error("[ai-log] could not record", e.action, err);
  }
}

/** Time an operation for the `ms` column without wrapping every call site in a
 *  try/finally. Returns the result and how long it took. */
export async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - start };
}

// ---- Reading ---------------------------------------------------------------

export type AiLogRow = {
  id: string;
  contact_id: string | null;
  action: AiAction;
  outcome: AiOutcome;
  source: "auto" | "user";
  summary: string;
  detail: Record<string, unknown> | null;
  ms: number | null;
  created_at: string;
  /** Joined for the panel; null once the card is gone, which is why `summary`
   *  carries the name too. */
  contact_name: string | null;
};

export async function listAiEvents(
  session: AppSession,
  ownerId: string,
  limit = 200,
  before?: string | null,
): Promise<AiLogRow[]> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<AiLogRow>(
      `SELECT e.id, e.contact_id, e.action, e.outcome, e.source, e.summary, e.detail, e.ms,
              e.created_at, c.name AS contact_name
       FROM ai_event e
       LEFT JOIN contact c ON c.id = e.contact_id
       WHERE e.owner_id = $1
         AND ($3::timestamptz IS NULL OR e.created_at < $3)
       ORDER BY e.created_at DESC
       LIMIT $2`,
      [ownerId, Math.min(limit, 500), before ?? null],
    );
    return res.rows;
  });
}
