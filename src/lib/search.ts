import { withUser } from "@/lib/db";
import { identity, type AppSession } from "@/lib/session";
import type { SearchHit } from "@/lib/types";

const CONTACT_COLS = `id, owner_id, name, company, role_title, channel, stage, digest, unread, last_activity_at, email, gmail_thread_id, linkedin_url, snooze_until, next_meeting_at, tags`;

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
