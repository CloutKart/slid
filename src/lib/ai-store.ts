import { pool, withUser } from "@/lib/db";
import { getVoice } from "@/lib/voice";
import { identity, type AppSession } from "@/lib/session";
import type { ContactAI, Draft, Intent, LeadContext, OwnerTask, SchedulingProposal, Stage, Task, TriagePriority } from "@/lib/types";

// Context assembly + persistence for the AI layer. Session-based (own-or-founder
// reads, own-only writes via RLS). buildLeadContext gathers everything the model
// needs to curate output for one specific lead.

export async function buildLeadContext(
  session: AppSession,
  contactId: string,
): Promise<LeadContext | null> {
  return withUser(identity(session), async (client) => {
    const cr = await client.query<{
      owner_id: string;
      name: string;
      company: string | null;
      role_title: string | null;
      stage: Stage;
      channel: "email" | "linkedin";
      tags: string[] | null;
      digest: string | null;
      last_activity_at: string;
      next_meeting_at: string | null;
    }>(
      `SELECT owner_id, name, company, role_title, stage, channel, tags, digest,
              last_activity_at, next_meeting_at
       FROM contact WHERE id = $1`,
      [contactId],
    );
    const contact = cr.rows[0];
    if (!contact) return null;

    const ev = await client.query<{ kind: string; body: string | null; occurred_at: string }>(
      `SELECT kind, body, occurred_at FROM journal_event WHERE contact_id = $1 ORDER BY occurred_at ASC LIMIT 60`,
      [contactId],
    );
    const newestFirst = [...ev.rows].reverse();
    const latestReply = newestFirst.find((e) => e.kind === "reply")?.body ?? null;
    const lastTouch = newestFirst[0] ?? null;
    const lastOutbound = newestFirst.find((e) => e.kind === "sent") ?? null;

    // Are we waiting on THEM? (our last real touch was outbound, with no reply
    // since) — that's a follow-up, not a reply.
    const lastMeaningful = newestFirst.find((e) => e.kind === "sent" || e.kind === "reply");
    const awaitingReply = lastMeaningful?.kind === "sent";

    // The owner's recent sends elsewhere = their voice (mirror it).
    const past = await client.query<{ body: string }>(
      `SELECT body FROM journal_event
       WHERE owner_id = $1 AND kind = 'sent' AND contact_id <> $2 AND body IS NOT NULL
       ORDER BY occurred_at DESC LIMIT 5`,
      [contact.owner_id, contactId],
    );

    // What we still owe them — a real, citable reason to be writing.
    const tasks = await client.query<{ body: string }>(
      `SELECT body FROM task WHERE contact_id = $1 AND done = false ORDER BY created_at ASC LIMIT 8`,
      [contactId],
    );

    const [voice, sender] = await Promise.all([
      getVoice(contact.owner_id),
      pool().query<{ name: string | null; email: string; org: string | null }>(
        `SELECT name, email, org FROM app_user WHERE id = $1`,
        [contact.owner_id],
      ),
    ]);

    const days = (Date.now() - new Date(contact.last_activity_at).getTime()) / 86_400_000;

    const rawOrg = sender.rows[0]?.org || (sender.rows[0]?.email ? sender.rows[0].email.split("@")[1] : "");
    const domainName = rawOrg ? rawOrg.split(".")[0] : "";
    const senderOrg = domainName ? domainName.charAt(0).toUpperCase() + domainName.slice(1) : null;

    return {
      name: contact.name,
      company: contact.company,
      role_title: contact.role_title,
      stage: contact.stage,
      channel: contact.channel,
      currentDate: new Date().toISOString().slice(0, 10),
      thread: ev.rows.map((e) => ({ kind: e.kind, body: e.body, occurred_at: e.occurred_at })),
      latestReply,
      pastGoodReplies: past.rows.map((r) => r.body),
      tags: contact.tags ?? [],
      hook: contact.digest,
      daysSinceLastTouch: Math.max(0, Math.floor(days)),
      daysSinceOutbound: lastOutbound
        ? Math.max(0, Math.floor((Date.now() - new Date(lastOutbound.occurred_at).getTime()) / 86_400_000))
        : null,
      lastTouchKind: lastTouch?.kind ?? null,
      openTasks: tasks.rows.map((t) => t.body),
      nextMeetingAt: contact.next_meeting_at,
      awaitingReply,
      senderName: sender.rows[0]?.name ?? sender.rows[0]?.email?.split("@")[0] ?? "",
      senderOrg,
      signoff: voice.signoff,
      voiceSamples: voice.samples,
    };
  });
}

/** True only if the caller owns this contact (AI writes are own-board only). */
export async function ownsContact(session: AppSession, contactId: string): Promise<boolean> {
  return withUser(identity(session), async (client) => {
    const r = await client.query(`SELECT 1 FROM contact WHERE id = $1 AND owner_id = $2`, [
      contactId,
      session.userId,
    ]);
    return (r.rowCount ?? 0) > 0;
  });
}

/**
 * Fill EMPTY contact fields from details read out of a reply's signature.
 *
 * Blanks only, and that is the whole point: `COALESCE(NULLIF(col,''), $n)`
 * keeps any existing value, so something a human typed — or a company already
 * inferred from the domain — can never be overwritten by a model's reading of
 * a signature. The worst case is that a field stays as it was.
 *
 * Returns the fields it actually wrote, so callers can log what changed.
 */
export async function fillContactBlanks(
  session: AppSession,
  contactId: string,
  fields: { name?: string; company?: string; role_title?: string },
): Promise<string[]> {
  const name = fields.name?.trim() || null;
  const company = fields.company?.trim() || null;
  const roleTitle = fields.role_title?.trim() || null;
  if (!name && !company && !roleTitle) return [];

  return withUser(identity(session), async (client) => {
    // `before` captures the pre-update values: RETURNING sees the row AFTER the
    // update, so asking there which columns had been blank always answers "none".
    const res = await client.query<{ filled: string[] }>(
      `WITH before AS (
         SELECT id,
                NULLIF(name, '')       AS name,
                NULLIF(company, '')    AS company,
                NULLIF(role_title, '') AS role_title
         FROM contact WHERE id = $1
       )
       UPDATE contact c SET
         name       = COALESCE(before.name, $2, c.name),
         company    = COALESCE(before.company, $3),
         role_title = COALESCE(before.role_title, $4)
       FROM before
       WHERE c.id = before.id
       RETURNING ARRAY_REMOVE(ARRAY[
         CASE WHEN $2::text IS NOT NULL AND before.name       IS NULL THEN 'name'       END,
         CASE WHEN $3::text IS NOT NULL AND before.company    IS NULL THEN 'company'    END,
         CASE WHEN $4::text IS NOT NULL AND before.role_title IS NULL THEN 'role_title' END
       ], NULL) AS filled`,
      [contactId, name, company, roleTitle],
    );
    return res.rows[0]?.filled ?? [];
  });
}

/** Replace the card's stage-aware digest (RLS own-only). */
export async function setDigest(session: AppSession, contactId: string, digest: string): Promise<void> {
  await withUser(identity(session), async (client) => {
    await client.query(`UPDATE contact SET digest = $2 WHERE id = $1`, [contactId, digest]);
  });
}

export async function getContactAI(session: AppSession, contactId: string): Promise<ContactAI | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<{
      contact_id: string;
      intent: Intent | null;
      suggested_stage: Stage | null;
      drafts: Draft[];
      brief: string | null;
      proposed_meeting: SchedulingProposal;
      triage: TriagePriority | null;
      confidence: number | null;
      updated_at: string;
    }>(
      `SELECT contact_id, intent, suggested_stage, drafts, brief, proposed_meeting, triage, confidence, updated_at
       FROM contact_ai WHERE contact_id = $1`,
      [contactId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return { ...row, drafts: row.drafts ?? [] };
  });
}

export type ContactAIPatch = {
  intent?: Intent;
  suggestedStage?: Stage | null;
  drafts?: Draft[];
  brief?: string;
  proposedMeeting?: SchedulingProposal;
  triage?: TriagePriority;
  confidence?: number | null;
};

/** Upsert AI state for a contact. Only provided fields change (COALESCE keeps
 *  the rest); pass a field to set it. Writes are own-only via RLS. */
export async function upsertContactAI(session: AppSession, contactId: string, p: ContactAIPatch): Promise<void> {
  await withUser(identity(session), async (client) => {
    await client.query(
      `INSERT INTO contact_ai (contact_id, owner_id, intent, suggested_stage, drafts, brief, proposed_meeting, triage, confidence, updated_at)
       VALUES ($1, $2, $3, $4, COALESCE($5::jsonb, '[]'::jsonb), $6, $7::jsonb, $8, $9, now())
       ON CONFLICT (contact_id) DO UPDATE SET
         intent           = COALESCE(EXCLUDED.intent, contact_ai.intent),
         suggested_stage  = COALESCE(EXCLUDED.suggested_stage, contact_ai.suggested_stage),
         drafts           = CASE WHEN $5 IS NULL THEN contact_ai.drafts ELSE EXCLUDED.drafts END,
         brief            = COALESCE(EXCLUDED.brief, contact_ai.brief),
         proposed_meeting = CASE WHEN $7 IS NULL THEN contact_ai.proposed_meeting ELSE EXCLUDED.proposed_meeting END,
         triage           = COALESCE(EXCLUDED.triage, contact_ai.triage),
         confidence       = COALESCE(EXCLUDED.confidence, contact_ai.confidence),
         updated_at       = now()`,
      [
        contactId,
        session.userId,
        p.intent ?? null,
        p.suggestedStage ?? null,
        p.drafts ? JSON.stringify(p.drafts) : null,
        p.brief ?? null,
        p.proposedMeeting ? JSON.stringify(p.proposedMeeting) : null,
        p.triage ?? null,
        p.confidence ?? null,
      ],
    );
  });
}

export async function listTasks(session: AppSession, contactId: string): Promise<Task[]> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Task>(
      `SELECT id, contact_id, owner_id, body, done, source, due_at, created_at
       FROM task WHERE contact_id = $1 ORDER BY done ASC, due_at ASC NULLS LAST, created_at ASC`,
      [contactId],
    );
    return res.rows;
  });
}

/** Every task on `ownerId`'s board, joined to its contact (name + company) for
 *  the board-wide Tasks view. RLS `task_read` is own-or-founder: a founder sees a
 *  member's tasks; a member passing another owner's id gets none. Open first. */
export async function listOwnerTasks(session: AppSession, ownerId: string): Promise<OwnerTask[]> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<OwnerTask>(
      `SELECT t.id, t.contact_id, t.owner_id, t.body, t.done, t.source, t.due_at, t.created_at,
              c.name AS contact_name, c.company AS contact_company, c.stage, c.channel
       FROM task t JOIN contact c ON c.id = t.contact_id
       WHERE t.owner_id = $1
       ORDER BY t.done ASC, t.due_at ASC NULLS LAST, c.name ASC, t.created_at ASC`,
      [ownerId],
    );
    return res.rows;
  });
}

export async function addTask(
  session: AppSession,
  contactId: string,
  body: string,
  source: "manual" | "ai" = "manual",
  dueAt?: Date | null,
): Promise<Task | null> {
  return withUser(identity(session), async (client) => {
    // Ownership gate: RLS would reject the insert anyway, but checking first
    // lets the caller distinguish "not yours" from a real failure.
    const owned = await client.query(`SELECT 1 FROM contact WHERE id = $1 AND owner_id = $2`, [
      contactId,
      session.userId,
    ]);
    if (owned.rowCount === 0) return null;
    // AI tasks are re-derived from the same reply on every `analyze`, so they
    // upsert against task_ai_body_uk instead of piling up. Manual tasks are left
    // free to repeat — writing "send the deck" twice is a legitimate thing to do.
    const res = await client.query<Task>(
      `INSERT INTO task (contact_id, owner_id, body, source, due_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (contact_id, lower(body)) WHERE source = 'ai' DO NOTHING
       RETURNING id, contact_id, owner_id, body, done, source, due_at, created_at`,
      [contactId, session.userId, body, source, dueAt ? dueAt.toISOString() : null],
    );
    if (res.rows[0]) return res.rows[0];
    // Conflict: hand back the row that already exists so callers see a task.
    const existing = await client.query<Task>(
      `SELECT id, contact_id, owner_id, body, done, source, due_at, created_at
       FROM task WHERE contact_id = $1 AND source = 'ai' AND lower(body) = lower($2)`,
      [contactId, body],
    );
    return existing.rows[0] ?? null;
  });
}

export async function setTaskDone(session: AppSession, taskId: string, done: boolean): Promise<Task | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Task>(
      `UPDATE task SET done = $2 WHERE id = $1
       RETURNING id, contact_id, owner_id, body, done, source, due_at, created_at`,
      [taskId, done],
    );
    return res.rows[0] ?? null;
  });
}
