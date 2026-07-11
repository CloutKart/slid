import { pool, withUser } from "@/lib/db";
import { identity, type AppSession } from "@/lib/session";
import type { Contact, EventKind, JournalEvent, NewContact, Stage, TeamMember } from "@/lib/types";

const CONTACT_COLS = `id, owner_id, name, company, role_title, channel, stage, digest, unread, last_activity_at, email, gmail_thread_id, linkedin_url, snooze_until, next_meeting_at, next_meeting_link, tags`;

/** Contacts for `ownerId`. RLS permits a founder to read any owner; a member
 *  passing another owner's id simply gets zero rows. */
export async function getBoard(session: AppSession, ownerId: string): Promise<Contact[]> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `SELECT c.*, ca.triage AS triage,
              (ca.drafts IS NOT NULL AND jsonb_array_length(ca.drafts) > 0) AS has_draft
       FROM contact c LEFT JOIN contact_ai ca ON ca.contact_id = c.id
       WHERE c.owner_id = $1 ORDER BY c.last_activity_at DESC`,
      [ownerId],
    );
    return res.rows;
  });
}

/** Create a queued contact on the caller's own board (writes are own-only). */
export async function addContact(session: AppSession, input: NewContact): Promise<Contact> {
  return withUser(identity(session), async (client) => {
    const digest = input.hook?.trim() || null;
    const res = await client.query<Contact>(
      `INSERT INTO contact (owner_id, name, company, role_title, channel, stage, digest, email, linkedin_url)
       VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7, $8)
       RETURNING ${CONTACT_COLS}`,
      [
        session.userId,
        input.name,
        input.company ?? null,
        input.role_title ?? null,
        input.channel,
        digest,
        input.email?.trim().toLowerCase() || null,
        input.linkedin_url?.trim() || null,
      ],
    );
    const contact = res.rows[0];
    if (digest) {
      await client.query(
        `INSERT INTO journal_event (contact_id, owner_id, kind, body) VALUES ($1, $2, 'note', $3)`,
        [contact.id, session.userId, digest],
      );
    }
    return contact;
  });
}

/** Advance/move a card. Returns null if the caller can't write it (RLS: a
 *  founder cannot move a member's card — writes are own-only). */
export async function moveCard(
  session: AppSession,
  contactId: string,
  toStage: Stage,
): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact SET stage = $2, last_activity_at = now() WHERE id = $1 RETURNING ${CONTACT_COLS}`,
      [contactId, toStage],
    );
    if (res.rowCount === 0) return null;
    await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body) VALUES ($1, $2, 'moved', $3)`,
      [contactId, session.userId, `Moved to ${toStage}`],
    );
    return res.rows[0];
  });
}

/** Append a journal touch (log message/meeting/note) and bump activity. */
export async function addEvent(
  session: AppSession,
  contactId: string,
  kind: Extract<EventKind, "sent" | "meeting" | "note" | "call">,
  body: string,
): Promise<JournalEvent | null> {
  return withUser(identity(session), async (client) => {
    // Enforce ownership via a writeable-scoped UPDATE first (RLS gate).
    const owned = await client.query(
      `UPDATE contact SET last_activity_at = now() WHERE id = $1 RETURNING id`,
      [contactId],
    );
    if (owned.rowCount === 0) return null;
    const res = await client.query<JournalEvent>(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body)
       VALUES ($1, $2, $3, $4)
       RETURNING id, contact_id, owner_id, kind, body, occurred_at`,
      [contactId, session.userId, kind, body],
    );
    return res.rows[0];
  });
}

/** Replace a card's tags (normalized: trimmed, lowercased, de-duped). */
export async function setTags(
  session: AppSession,
  contactId: string,
  tags: string[],
): Promise<Contact | null> {
  const clean = [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact SET tags = $2 WHERE id = $1 RETURNING ${CONTACT_COLS}`,
      [contactId, clean],
    );
    return res.rows[0] ?? null;
  });
}

/** Cache the Gmail thread a card now belongs to (set after we send the first
 *  message), so their reply is matched back to this card by the webhook. */
export async function setGmailThread(
  session: AppSession,
  contactId: string,
  threadId: string,
): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact SET gmail_thread_id = $2 WHERE id = $1 RETURNING ${CONTACT_COLS}`,
      [contactId, threadId],
    );
    return res.rows[0] ?? null;
  });
}

/** Mark a card read (clears the unread flag). No-op for non-owners. */
export async function markRead(session: AppSession, contactId: string): Promise<void> {
  await withUser(identity(session), async (client) => {
    await client.query(`UPDATE contact SET unread = false WHERE id = $1`, [contactId]);
  });
}

/** Snooze a card until `until` (dormant; resurfaces automatically once past). */
export async function snoozeCard(
  session: AppSession,
  contactId: string,
  until: Date,
): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact SET snooze_until = $2 WHERE id = $1 RETURNING ${CONTACT_COLS}`,
      [contactId, until.toISOString()],
    );
    if (res.rowCount === 0) return null;
    await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body) VALUES ($1, $2, 'note', $3)`,
      [contactId, session.userId, `Snoozed until ${until.toISOString()}`],
    );
    return res.rows[0];
  });
}

/** Wake a snoozed card immediately. */
export async function unsnoozeCard(session: AppSession, contactId: string): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact SET snooze_until = NULL WHERE id = $1 RETURNING ${CONTACT_COLS}`,
      [contactId],
    );
    return res.rows[0] ?? null;
  });
}

/** Set (or clear, with null) an upcoming meeting time; logs a meeting event.
 *  `link` is the one-click join URL from "add to calendar". Omit it to leave any
 *  existing link untouched (e.g. a manual time tweak); clearing the meeting
 *  clears the link too. */
export async function scheduleMeeting(
  session: AppSession,
  contactId: string,
  at: Date | null,
  link?: string | null,
): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact
       SET next_meeting_at = $2,
           next_meeting_link = CASE
             WHEN $2::timestamptz IS NULL THEN NULL
             WHEN $3::text IS NOT NULL THEN $3
             ELSE next_meeting_link END,
           last_activity_at = now()
       WHERE id = $1 RETURNING ${CONTACT_COLS}`,
      [contactId, at ? at.toISOString() : null, link ?? null],
    );
    if (res.rowCount === 0) return null;
    if (at) {
      await client.query(
        `INSERT INTO journal_event (contact_id, owner_id, kind, body) VALUES ($1, $2, 'meeting', $3)`,
        [contactId, session.userId, `Meeting scheduled for ${at.toISOString()}`],
      );
    }
    return res.rows[0];
  });
}

/** Set stage = replied, unread = true, append a reply event. Used by tests now
 *  and by the Gmail webhook in Phase 2. */
export async function logReply(
  session: AppSession,
  contactId: string,
  body: string,
): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact SET stage = 'replied', unread = true, last_activity_at = now()
       WHERE id = $1 RETURNING ${CONTACT_COLS}`,
      [contactId],
    );
    if (res.rowCount === 0) return null;
    await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body) VALUES ($1, $2, 'reply', $3)`,
      [contactId, session.userId, body],
    );
    return res.rows[0];
  });
}

/** Timeline for the drawer. RLS: own-or-founder read. */
export async function getContactJournal(
  session: AppSession,
  contactId: string,
): Promise<JournalEvent[]> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<JournalEvent>(
      `SELECT id, contact_id, owner_id, kind, body, occurred_at
       FROM journal_event WHERE contact_id = $1 ORDER BY occurred_at DESC`,
      [contactId],
    );
    return res.rows;
  });
}

/** Founder-only team roster for the owner selector. app_user is not RLS-scoped,
 *  so the founder-only guard lives here in app code (brief §8). */
export async function listTeam(session: AppSession): Promise<TeamMember[]> {
  if (session.role !== "founder") throw new Error("FORBIDDEN");
  const res = await pool().query<TeamMember>(
    `SELECT id, name, email, role FROM app_user ORDER BY (role = 'founder') DESC, name ASC`,
  );
  return res.rows;
}
