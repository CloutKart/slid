import { pool, withUser } from "@/lib/db";
import { identity, type AppSession } from "@/lib/session";
import type { Contact, EventKind, JournalEvent, NewContact, Stage, TeamMember } from "@/lib/types";

const CONTACT_COLS = `id, owner_id, name, company, role_title, channel, stage, digest, unread, last_activity_at, email, gmail_thread_id, linkedin_url, snooze_until, next_meeting_at, next_meeting_link, tags, email_status, placement, placement_at, placement_source`;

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

/** One card by id. RLS decides visibility (own-or-founder read), so a member
 *  asking for someone else's contact simply gets null. */
export async function getContact(session: AppSession, contactId: string): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `SELECT ${CONTACT_COLS} FROM contact WHERE id = $1`,
      [contactId],
    );
    return res.rows[0] ?? null;
  });
}

/** Delete a contact and all its cascade-dependents (journal, AI, tasks, attachments).
 *  RLS enforces owner_id = current user, so members can't delete each other's cards. */
export async function deleteContact(session: AppSession, contactId: string): Promise<boolean> {
  return withUser(identity(session), async (client) => {
    const res = await client.query(
      `DELETE FROM contact WHERE id = $1`,
      [contactId],
    );
    return (res.rowCount ?? 0) > 0;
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

/**
 * Bulk-create contacts on the caller's own board in ONE transaction.
 *
 * The import route used to call addContact per row, and each of those opens its
 * own transaction — a few hundred leads meant a few hundred round-trips and a
 * serverless timeout. Hooks still become `note` events, inserted in the same
 * transaction so a partial import can't leave cards without their journal line.
 */
export async function addContactsBulk(
  session: AppSession,
  inputs: NewContact[],
): Promise<Contact[]> {
  if (inputs.length === 0) return [];
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `INSERT INTO contact (owner_id, name, company, role_title, channel, stage, digest, email, linkedin_url)
       SELECT $1, name, company, role_title, channel, 'queued', digest, email, linkedin_url
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[])
            AS t(name, company, role_title, channel, digest, email, linkedin_url)
       RETURNING ${CONTACT_COLS}`,
      [
        session.userId,
        inputs.map((i) => i.name),
        inputs.map((i) => i.company ?? null),
        inputs.map((i) => i.role_title ?? null),
        inputs.map((i) => i.channel),
        inputs.map((i) => i.hook?.trim() || null),
        inputs.map((i) => i.email?.trim().toLowerCase() || null),
        inputs.map((i) => i.linkedin_url?.trim() || null),
      ],
    );

    // One `note` per card that came with a hook — same as addContact does.
    const withHooks = res.rows.filter((c) => c.digest);
    if (withHooks.length > 0) {
      await client.query(
        `INSERT INTO journal_event (contact_id, owner_id, kind, body)
         SELECT id, $1, 'note', body
         FROM unnest($2::uuid[], $3::text[]) AS t(id, body)`,
        [session.userId, withHooks.map((c) => c.id), withHooks.map((c) => c.digest)],
      );
    }
    return res.rows;
  });
}

/** Advance/move a card. Returns null if the caller can't write it (RLS: a
 *  founder cannot move a member's card — writes are own-only). */
export async function moveCard(
  session: AppSession,
  contactId: string,
  toStage: Stage,
  /** "auto" when slid applied an AI suggestion unattended. The journal has to
   *  distinguish the two: a card that moved on its own and a card someone moved
   *  look identical afterwards, and only one of them is worth questioning. */
  by: "user" | "auto" = "user",
): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact SET stage = $2, last_activity_at = now() WHERE id = $1 RETURNING ${CONTACT_COLS}`,
      [contactId, toStage],
    );
    if (res.rowCount === 0) return null;
    await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body) VALUES ($1, $2, 'moved', $3)`,
      [contactId, session.userId, by === "auto" ? `Moved to ${toStage} automatically (ai suggestion)` : `Moved to ${toStage}`],
    );
    return res.rows[0];
  });
}

/**
 * Whether this owner has asked slid to apply AI stage suggestions itself.
 *
 * Read on the webhook path, which has no session — hence the plain owner id and
 * the unscoped pool, the same shape as ownerForMailbox. app_user is not
 * RLS-scoped, and this is the owner's own flag either way.
 */
export async function getAutoMove(ownerId: string): Promise<boolean> {
  const res = await pool().query<{ auto_move: boolean }>(
    `SELECT auto_move FROM app_user WHERE id = $1`,
    [ownerId],
  );
  return res.rows[0]?.auto_move ?? false;
}

export async function setAutoMove(session: AppSession, on: boolean): Promise<boolean> {
  const res = await pool().query<{ auto_move: boolean }>(
    `UPDATE app_user SET auto_move = $2 WHERE id = $1 RETURNING auto_move`,
    [session.userId, on],
  );
  return res.rows[0]?.auto_move ?? false;
}

/**
 * Cards whose AI-suggested stage is not where they currently sit.
 *
 * The join is on contact_ai, so a card the model never looked at is absent
 * rather than defaulted — there is no such thing as a suggestion of "stay put".
 */
export async function pendingSuggestions(
  session: AppSession,
): Promise<{ id: string; stage: Stage; suggested: Stage }[]> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<{ id: string; stage: Stage; suggested: Stage }>(
      `SELECT c.id, c.stage, ca.suggested_stage AS suggested
       FROM contact c
       JOIN contact_ai ca ON ca.contact_id = c.id
       WHERE c.owner_id = $1
         AND ca.suggested_stage IS NOT NULL
         AND ca.suggested_stage <> c.stage`,
      [session.userId],
    );
    return res.rows;
  });
}

export type UpdateContactInput = {
  name?: string;
  company?: string | null;
  role_title?: string | null;
  channel?: "email" | "linkedin";
  email?: string | null;
  linkedin_url?: string | null;
  digest?: string | null;
};

/** Update contact fields (name, company, role, channel, email, linkedin_url, digest). */
export async function updateContactDetails(
  session: AppSession,
  contactId: string,
  input: UpdateContactInput,
): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact
       SET name = COALESCE($2, name),
           company = $3,
           role_title = $4,
           channel = COALESCE($5, channel),
           email = $6,
           linkedin_url = $7,
           digest = $8,
           last_activity_at = now()
       WHERE id = $1 RETURNING ${CONTACT_COLS}`,
      [
        contactId,
        input.name?.trim() || null,
        input.company?.trim() || null,
        input.role_title?.trim() || null,
        input.channel ?? null,
        input.email?.trim().toLowerCase() || null,
        input.linkedin_url?.trim() || null,
        input.digest?.trim() || null,
      ],
    );
    return res.rows[0] ?? null;
  });
}

/** Append a journal touch (log message/meeting/note) and bump activity.
 *
 *  `externalId` stamps the touch with the provider's own id — pass the Gmail
 *  message id when we sent the mail ourselves, so the SENT copy that comes back
 *  through the webhook conflicts on (owner_id, external_id) and is dropped
 *  instead of journaling the same email twice.
 *
 *  `via` records which system actually delivered it ('gmail' for a real email).
 *  A LinkedIn message and a hand-logged note both write kind='sent' too, so
 *  without this the daily email-volume count would be guesswork. */
export async function addEvent(
  session: AppSession,
  contactId: string,
  kind: Extract<EventKind, "sent" | "meeting" | "note" | "call">,
  body: string,
  externalId?: string | null,
  via?: string | null,
): Promise<JournalEvent | null> {
  return withUser(identity(session), async (client) => {
    // Enforce ownership via a writeable-scoped UPDATE first (RLS gate).
    const owned = await client.query(
      `UPDATE contact SET last_activity_at = now() WHERE id = $1 RETURNING id`,
      [contactId],
    );
    if (owned.rowCount === 0) return null;
    const res = await client.query<JournalEvent>(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id, via)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (owner_id, external_id) DO NOTHING
       RETURNING id, contact_id, owner_id, kind, body, occurred_at`,
      [contactId, session.userId, kind, body, externalId ?? null, via ?? null],
    );
    return res.rows[0] ?? null;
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

/**
 * Record by hand where mail to this contact landed.
 *
 * This is the path that carries the data slid cannot see for itself: a spam test
 * run through Instantly reports placement against ITS seed inboxes, which no
 * Gmail token of ours can read. You copy the answer across; slid keeps it beside
 * everything else it knows about the address.
 *
 * `null` clears it back to unknown, which the panel counts separately from
 * inbox — a placement rate must never be padded with cards nobody checked.
 */
export async function setPlacement(
  session: AppSession,
  contactId: string,
  placement: "inbox" | "spam" | "promotions" | null,
): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact
       SET placement = $2,
           placement_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END,
           placement_source = CASE WHEN $2::text IS NULL THEN NULL ELSE 'manual' END
       WHERE id = $1
       RETURNING ${CONTACT_COLS}`,
      [contactId, placement],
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

/** The Google Calendar event this card's meeting came from, if "add to calendar"
 *  created one. Lets the calendar route PATCH the real event on a reschedule
 *  instead of leaving it stranded at the old time. */
export async function getCalendarEventId(
  session: AppSession,
  contactId: string,
): Promise<string | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<{ google_event_id: string | null }>(
      `SELECT google_event_id FROM contact WHERE id = $1`,
      [contactId],
    );
    return res.rows[0]?.google_event_id ?? null;
  });
}

/** Set (or clear, with null) an upcoming meeting time; logs a meeting event.
 *  `link` is the one-click join URL from "add to calendar" and `eventId` the
 *  Calendar event behind it. Omit them to leave the existing values untouched
 *  (e.g. a manual time tweak); clearing the meeting clears both. */
export async function scheduleMeeting(
  session: AppSession,
  contactId: string,
  at: Date | null,
  link?: string | null,
  eventId?: string | null,
): Promise<Contact | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Contact>(
      `UPDATE contact
       SET next_meeting_at = $2,
           next_meeting_link = CASE
             WHEN $2::timestamptz IS NULL THEN NULL
             WHEN $3::text IS NOT NULL THEN $3
             ELSE next_meeting_link END,
           google_event_id = CASE
             WHEN $2::timestamptz IS NULL THEN NULL
             WHEN $4::text IS NOT NULL THEN $4
             ELSE google_event_id END,
           last_activity_at = now()
       WHERE id = $1 RETURNING ${CONTACT_COLS}`,
      [contactId, at ? at.toISOString() : null, link ?? null, eventId ?? null],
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

/**
 * The roster for the owner selector — i.e. whose boards this caller may open.
 *
 * A founder gets everyone. A member of a read-across org gets THEIR ORG ONLY;
 * scoping matters here because this returns names and email addresses, so an
 * unscoped list would leak the other company's people even though RLS would have
 * kept their pipeline data hidden. Everyone else gets an empty roster and no
 * selector. app_user is not RLS-scoped, so this guard lives in app code (brief §8).
 */
export async function listTeam(session: AppSession): Promise<TeamMember[]> {
  if (session.role === "founder") {
    // Observer rows are machinery, not people: they own nothing, so offering one
    // in the switcher opens an empty board titled after a PIN.
    const res = await pool().query<TeamMember>(
      `SELECT id, name, email, role FROM app_user
       WHERE role <> 'observer'
       ORDER BY (role = 'founder') DESC, name ASC`,
    );
    return res.rows;
  }

  // An observer gets its own org's people and nobody else's — the same scoping
  // argument as read-across below, and for the same reason: this returns names
  // and addresses, which RLS on the pipeline tables would not have protected.
  // Observer rows themselves are excluded; there is no board behind them.
  if (session.role === "observer") {
    const res = await pool().query<TeamMember>(
      `SELECT u.id, u.name, u.email, u.role
       FROM app_user u
       JOIN app_user me ON me.id = $1 AND me.role = 'observer'
       WHERE u.org = me.org AND u.role <> 'observer'
       ORDER BY (u.role = 'founder') DESC, u.name ASC`,
      [session.userId],
    );
    return res.rows;
  }

  // Re-read the flag from the DB rather than trusting the session's cached copy,
  // so revoking a domain's read-across takes effect without waiting for re-login.
  const res = await pool().query<TeamMember>(
    `SELECT u.id, u.name, u.email, u.role
     FROM app_user u
     JOIN app_user me ON me.id = $1
     JOIN org o       ON o.domain = me.org AND o.read_across
     WHERE u.org = me.org
     ORDER BY (u.id = $1) DESC, u.name ASC`,
    [session.userId],
  );
  return res.rows;
}
