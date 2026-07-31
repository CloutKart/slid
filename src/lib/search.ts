import { withUser } from "@/lib/db";
import { identity, type AppSession } from "@/lib/session";
import type { SearchFilter, SearchHit } from "@/lib/types";

const CONTACT_COLS = `id, owner_id, name, company, role_title, channel, stage, digest, unread, last_activity_at, email, gmail_thread_id, linkedin_url, snooze_until, next_meeting_at, next_meeting_link, tags, email_status`;

/** Full-text-ish search across a board: contact fields, tags, and journal bodies.
 *  Returns matching contacts with the most recent matching journal snippet. */
export async function search(session: AppSession, ownerId: string, q: string): Promise<SearchHit[]> {
  const term = q.trim();
  if (!term) return [];
  const like = `%${term}%`;
  return withUser(identity(session), async (client) => {
    const res = await client.query<SearchHit>(
      `SELECT ${CONTACT_COLS.split(", ").map((c) => `c.${c}`).join(", ")},
              (SELECT j.body FROM journal_event j
               WHERE j.contact_id = c.id AND j.body ILIKE $2
               ORDER BY j.occurred_at DESC LIMIT 1) AS snippet
       FROM contact c
       WHERE c.owner_id = $1
         AND (
           c.name ILIKE $2 OR c.company ILIKE $2 OR c.role_title ILIKE $2
           OR c.digest ILIKE $2
           OR EXISTS (SELECT 1 FROM unnest(c.tags) t WHERE t ILIKE $2)
           OR EXISTS (SELECT 1 FROM journal_event j WHERE j.contact_id = c.id AND j.body ILIKE $2)
         )
       ORDER BY c.last_activity_at DESC
       LIMIT 25`,
      [ownerId, like],
    );
    return res.rows;
  });
}

/** Search by a structured filter parsed from natural language (lib/ai.ts
 *  `nlSearchFilter`). Every clause is parameterized; an empty filter is just the
 *  owner's board. Falls back to the same snippet behaviour as `search`. */
export async function searchStructured(
  session: AppSession,
  ownerId: string,
  f: SearchFilter,
): Promise<SearchHit[]> {
  const cols = CONTACT_COLS.split(", ").map((c) => `c.${c}`).join(", ");
  const where: string[] = ["c.owner_id = $1"];
  const params: unknown[] = [ownerId];
  const bind = (v: unknown): string => `$${params.push(v)}`;

  let textParam: string | null = null;
  if (f.text?.trim()) {
    textParam = bind(`%${f.text.trim()}%`);
    where.push(
      `(c.name ILIKE ${textParam} OR c.company ILIKE ${textParam} OR c.role_title ILIKE ${textParam}
        OR c.digest ILIKE ${textParam}
        OR EXISTS (SELECT 1 FROM unnest(c.tags) t WHERE t ILIKE ${textParam})
        OR EXISTS (SELECT 1 FROM journal_event j WHERE j.contact_id = c.id AND j.body ILIKE ${textParam}))`,
    );
  }
  if (f.stage) where.push(`c.stage = ${bind(f.stage)}`);
  if (f.channel) where.push(`c.channel = ${bind(f.channel)}`);
  if (f.unread !== undefined) where.push(`c.unread = ${bind(f.unread)}`);
  if (f.tag?.trim()) where.push(`${bind(f.tag.trim().toLowerCase())} = ANY(c.tags)`);
  if (f.repliedWithinDays !== undefined) {
    where.push(
      `EXISTS (SELECT 1 FROM journal_event j
               WHERE j.contact_id = c.id AND j.kind = 'reply'
                 AND j.occurred_at >= now() - make_interval(days => ${bind(f.repliedWithinDays)}))`,
    );
  }

  const snippet = textParam
    ? `(SELECT j.body FROM journal_event j
        WHERE j.contact_id = c.id AND j.body ILIKE ${textParam}
        ORDER BY j.occurred_at DESC LIMIT 1)`
    : `NULL`;

  return withUser(identity(session), async (client) => {
    const res = await client.query<SearchHit>(
      `SELECT ${cols}, ${snippet} AS snippet
       FROM contact c
       WHERE ${where.join(" AND ")}
       ORDER BY c.last_activity_at DESC
       LIMIT 25`,
      params,
    );
    return res.rows;
  });
}
