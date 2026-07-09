import { randomBytes } from "node:crypto";
import { pool, withUser, type Identity } from "@/lib/db";
import type { AppSession } from "@/lib/session";

// LinkedIn logging. There is NO sending, scraping, or automation here — and there
// must never be (brief §11: it violates LinkedIn's ToS and risks account bans).
// Touches arrive only from manual logging or the passive-capture extension, which
// journals what the user themselves did in their own browser. This module only
// resolves a per-user ingest token and appends the reported touch to the journal.

function genToken(): string {
  return "slk_" + randomBytes(24).toString("base64url");
}

/** Resolve an ingest token to its owner (app_user is not RLS-scoped, like the
 *  Gmail mailbox → owner lookup). */
export async function ownerForIngestToken(token: string): Promise<string | null> {
  if (!token) return null;
  const res = await pool().query<{ id: string }>(
    `SELECT id FROM app_user WHERE ingest_token = $1 LIMIT 1`,
    [token],
  );
  return res.rows[0]?.id ?? null;
}

export async function getIngestToken(session: AppSession): Promise<string | null> {
  const res = await pool().query<{ ingest_token: string | null }>(
    `SELECT ingest_token FROM app_user WHERE id = $1`,
    [session.userId],
  );
  return res.rows[0]?.ingest_token ?? null;
}

export async function ensureIngestToken(session: AppSession): Promise<string> {
  return (await getIngestToken(session)) ?? rotateIngestToken(session);
}

export async function rotateIngestToken(session: AppSession): Promise<string> {
  const token = genToken();
  await pool().query(`UPDATE app_user SET ingest_token = $2 WHERE id = $1`, [session.userId, token]);
  return token;
}

export type LinkedInTouch = {
  direction: "sent" | "received";
  text: string;
  name?: string | null;
  linkedinUrl?: string | null;
  company?: string | null;
  roleTitle?: string | null;
  externalId?: string | null;
};

/**
 * Append a LinkedIn touch to the owner's journal. Matches an existing LinkedIn
 * card by profile URL (then name); creates a queued card if there's no match so
 * the touch has a home. Deduped by externalId. An inbound touch moves the card
 * to Replied; an outbound touch advances a queued card to Reached out.
 */
export async function logLinkedInTouch(
  ownerId: string,
  t: LinkedInTouch,
): Promise<{ contactId: string; created: boolean; duplicate: boolean }> {
  const id: Identity = { userId: ownerId, role: "member" };
  return withUser(id, async (c) => {
    let contactId: string | undefined;
    if (t.linkedinUrl) {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM contact WHERE owner_id = $1 AND channel = 'linkedin' AND linkedin_url = $2 LIMIT 1`,
        [ownerId, t.linkedinUrl],
      );
      contactId = r.rows[0]?.id;
    }
    if (!contactId && t.name) {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM contact WHERE owner_id = $1 AND channel = 'linkedin' AND lower(name) = lower($2)
         ORDER BY last_activity_at DESC LIMIT 1`,
        [ownerId, t.name],
      );
      contactId = r.rows[0]?.id;
    }

    let created = false;
    if (!contactId) {
      const ins = await c.query<{ id: string }>(
        `INSERT INTO contact (owner_id, name, company, role_title, channel, stage, linkedin_url)
         VALUES ($1, $2, $3, $4, 'linkedin', 'queued', $5) RETURNING id`,
        [ownerId, t.name?.trim() || "LinkedIn contact", t.company ?? null, t.roleTitle ?? null, t.linkedinUrl ?? null],
      );
      contactId = ins.rows[0].id;
      created = true;
    } else if (t.linkedinUrl) {
      await c.query(`UPDATE contact SET linkedin_url = COALESCE(linkedin_url, $2) WHERE id = $1`, [
        contactId,
        t.linkedinUrl,
      ]);
    }

    const kind = t.direction === "received" ? "reply" : "sent";
    const inserted = await c.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (owner_id, external_id) DO NOTHING RETURNING id`,
      [contactId, ownerId, kind, t.text, t.externalId ?? null],
    );
    if (inserted.rowCount === 0) return { contactId, created, duplicate: true };

    if (t.direction === "received") {
      await c.query(
        `UPDATE contact SET stage = 'replied', unread = true, snooze_until = NULL, last_activity_at = now() WHERE id = $1`,
        [contactId],
      );
    } else {
      await c.query(
        `UPDATE contact SET stage = CASE WHEN stage = 'queued' THEN 'contacted' ELSE stage END,
                            last_activity_at = now() WHERE id = $1`,
        [contactId],
      );
    }
    return { contactId, created, duplicate: false };
  });
}
