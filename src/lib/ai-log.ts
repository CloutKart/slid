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

/** One contact's worth of the log, newest action first. */
export type AiLogGroup = {
  contactId: string | null;
  /** Null when the card has been deleted; the summaries still name them. */
  contactName: string | null;
  company: string | null;
  /** When the most recent action in this group happened — what the groups are
   *  ordered by, and what the header shows. */
  lastAt: string;
  /** Every action for this contact, not just the ones returned below. */
  total: number;
  events: AiLogRow[];
};

/** How many events a single group returns. A contact with months of history
 *  should not push every other card off the page. */
const EVENTS_PER_GROUP = 20;

/**
 * The log, grouped by the card it happened to.
 *
 * Grouped in SQL rather than in the browser, and that is not a preference. A
 * contact's events can straddle a page boundary, so folding rows client-side
 * would make "6 actions" mean "6 loaded so far" — and pressing "show more"
 * would either duplicate the group or silently correct its count. Paging by
 * GROUP makes both impossible.
 */
export async function listAiGroups(
  session: AppSession,
  ownerId: string,
  limit = 25,
  before?: string | null,
): Promise<AiLogGroup[]> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<AiLogRow & { last_at: string; total: number; company: string | null }>(
      `WITH groups AS (
         SELECT contact_id, max(created_at) AS last_at, count(*)::int AS total
         FROM ai_event
         WHERE owner_id = $1
         GROUP BY contact_id
         -- The cursor is on the GROUP, not the row: "show more" must return
         -- whole groups older than the last one shown.
         HAVING $3::timestamptz IS NULL OR max(created_at) < $3
         ORDER BY last_at DESC
         LIMIT $2
       ), ranked AS (
         SELECT e.id, e.contact_id, e.action, e.outcome, e.source, e.summary, e.detail, e.ms,
                e.created_at, g.last_at, g.total,
                row_number() OVER (PARTITION BY e.contact_id ORDER BY e.created_at DESC) AS rn
         FROM ai_event e
         -- IS NOT DISTINCT FROM rather than =: every entry whose card was
         -- deleted carries a NULL contact_id, and NULL = NULL is never true, so
         -- an equality join would drop all of them. They belong in one group.
         JOIN groups g ON g.contact_id IS NOT DISTINCT FROM e.contact_id
         WHERE e.owner_id = $1
       )
       SELECT r.*, c.name AS contact_name, c.company
       FROM ranked r
       LEFT JOIN contact c ON c.id = r.contact_id
       WHERE r.rn <= ${EVENTS_PER_GROUP}
       ORDER BY r.last_at DESC, r.created_at DESC`,
      [ownerId, Math.min(limit, 100), before ?? null],
    );

    // The rows arrive grouped and ordered already, so this is a fold.
    const out: AiLogGroup[] = [];
    for (const r of res.rows) {
      const last = out[out.length - 1];
      if (last && last.contactId === (r.contact_id ?? null)) {
        last.events.push(r);
        continue;
      }
      out.push({
        contactId: r.contact_id ?? null,
        contactName: r.contact_name,
        company: r.company,
        lastAt: r.last_at,
        total: r.total,
        events: [r],
      });
    }
    return out;
  });
}
