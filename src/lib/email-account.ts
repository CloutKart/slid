import { pool, withUser, type Identity } from "@/lib/db";
import { decryptToken, encryptToken } from "@/lib/crypto";
import { refreshAccessToken, watchMailbox } from "@/lib/gmail";

// Email-account + inbound-reply data layer. Deliberately takes a plain Identity
// (not AppSession) so lib/auth.ts can call saveEmailAccount() without importing
// lib/session (which imports auth → cycle). The webhook has no user session; it
// resolves an owner via ownerForMailbox() and then acts as that owner.

export type EmailAccount = {
  email: string;
  accessToken: string;
  refreshToken: string;
  historyId: string | null;
  watchExpiration: string | null;
};

/** Upsert the caller's connected mailbox. Tokens are encrypted before storage.
 *  A missing refreshToken (Google only returns it on first consent) never
 *  clobbers a stored one. */
export async function saveEmailAccount(
  id: Identity,
  input: { provider?: string; email: string; accessToken: string; refreshToken?: string | null },
): Promise<void> {
  const at = input.accessToken ? encryptToken(input.accessToken) : null;
  const rt = input.refreshToken ? encryptToken(input.refreshToken) : null;
  await withUser(id, async (client) => {
    await client.query(
      `INSERT INTO email_account (owner_id, provider, email, access_token, refresh_token)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_id, email) DO UPDATE SET
         provider      = EXCLUDED.provider,
         access_token  = COALESCE(EXCLUDED.access_token, email_account.access_token),
         refresh_token = COALESCE(EXCLUDED.refresh_token, email_account.refresh_token)`,
      [id.userId, input.provider ?? "gmail", input.email.toLowerCase(), at, rt],
    );
  });
}

/** The caller's mailbox with decrypted tokens, or null if not connected. */
export async function getEmailAccount(id: Identity): Promise<EmailAccount | null> {
  return withUser(id, async (client) => {
    const res = await client.query<{
      email: string;
      access_token: Buffer | null;
      refresh_token: Buffer | null;
      history_id: string | null;
      watch_expiration: string | null;
    }>(
      `SELECT email, access_token, refresh_token, history_id, watch_expiration
       FROM email_account WHERE owner_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [id.userId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      email: row.email,
      accessToken: row.access_token ? decryptToken(row.access_token) : "",
      refreshToken: row.refresh_token ? decryptToken(row.refresh_token) : "",
      historyId: row.history_id,
      watchExpiration: row.watch_expiration,
    };
  });
}

export async function setWatchState(
  id: Identity,
  state: { historyId: string; watchExpiration: string | null },
): Promise<void> {
  await withUser(id, async (client) => {
    await client.query(
      `UPDATE email_account SET history_id = $2, watch_expiration = $3 WHERE owner_id = $1`,
      [id.userId, state.historyId, state.watchExpiration],
    );
  });
}

export async function updateHistoryId(id: Identity, historyId: string): Promise<void> {
  await withUser(id, async (client) => {
    await client.query(`UPDATE email_account SET history_id = $2 WHERE owner_id = $1`, [
      id.userId,
      historyId,
    ]);
  });
}

export async function clearWatch(id: Identity): Promise<void> {
  await withUser(id, async (client) => {
    await client.query(`UPDATE email_account SET watch_expiration = NULL WHERE owner_id = $1`, [
      id.userId,
    ]);
  });
}

export type RenewResult = { email: string; ok: boolean; expiration?: string | null; error?: string };

/** Re-register the Gmail watch for every connected mailbox. Watches expire in
 *  ≤7 days, so a daily cron calls this to keep push delivery alive. Each account
 *  is isolated (one failure never aborts the rest). No user session exists here,
 *  so we enumerate owners via app_user (not RLS-scoped) and act as each owner —
 *  the same pattern the webhook uses. Mirrors the manual POST /api/gmail flow. */
export async function renewAllWatches(
  topic: string,
): Promise<{ total: number; renewed: number; failed: number; results: RenewResult[] }> {
  const users = await pool().query<{ id: string }>(`SELECT id FROM app_user`);
  const results: RenewResult[] = [];
  for (const u of users.rows) {
    const id: Identity = { userId: u.id, role: "member" };
    const account = await getEmailAccount(id).catch(() => null);
    if (!account?.refreshToken) continue; // not connected — skip
    try {
      const accessToken = await refreshAccessToken(account.refreshToken);
      const result = await watchMailbox(accessToken, topic);
      const expiration = result.expiration ? new Date(Number(result.expiration)).toISOString() : null;
      await setWatchState(id, { historyId: result.historyId, watchExpiration: expiration });
      results.push({ email: account.email, ok: true, expiration });
    } catch (err) {
      results.push({ email: account.email, ok: false, error: err instanceof Error ? err.message : "unknown" });
    }
  }
  const renewed = results.filter((r) => r.ok).length;
  return { total: results.length, renewed, failed: results.length - renewed, results };
}

/** Resolve a mailbox address to its owner via app_user (NOT RLS-scoped, so the
 *  webhook can read it with no session). Assumes the connected Gmail equals the
 *  user's login email (single-Google-identity model). */
export async function ownerForMailbox(email: string): Promise<string | null> {
  const res = await pool().query<{ id: string }>(
    `SELECT id FROM app_user WHERE lower(email) = lower($1) LIMIT 1`,
    [email],
  );
  return res.rows[0]?.id ?? null;
}

export type InboundReply = {
  senderEmail: string;
  threadId: string | null;
  messageId: string;
  snippet: string;
  subject?: string | null;
};

/**
 * Apply an inbound email reply to the matching contact on `ownerId`'s board:
 * move it to Replied, flag unread, append a deduped `reply` event, and cache
 * the Gmail thread id. Matches by thread id first, else by the prospect's email
 * on an email-channel card. Idempotent per Gmail message id.
 */
export async function applyInboundReply(
  ownerId: string,
  r: InboundReply,
): Promise<{ matched: boolean; duplicate?: boolean; contactId?: string }> {
  const id: Identity = { userId: ownerId, role: "member" };
  return withUser(id, async (client) => {
    const found = await client.query<{ id: string }>(
      `SELECT id FROM contact
       WHERE owner_id = $1
         AND (
           ($2::text IS NOT NULL AND gmail_thread_id = $2)
           OR (channel = 'email' AND email IS NOT NULL AND lower(email) = lower($3))
         )
       ORDER BY (gmail_thread_id = $2) DESC NULLS LAST, last_activity_at DESC
       LIMIT 1`,
      [ownerId, r.threadId, r.senderEmail],
    );
    const contactId = found.rows[0]?.id;
    if (!contactId) return { matched: false };

    const inserted = await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id)
       VALUES ($1, $2, 'reply', $3, $4)
       ON CONFLICT (owner_id, external_id) DO NOTHING
       RETURNING id`,
      [contactId, ownerId, r.snippet || r.subject || "(reply)", r.messageId],
    );
    if (inserted.rowCount === 0) return { matched: true, duplicate: true, contactId };

    await client.query(
      `UPDATE contact
       SET stage = 'replied', unread = true,
           gmail_thread_id = COALESCE(gmail_thread_id, $2),
           snooze_until = NULL, -- a reply wakes a dormant card
           last_activity_at = now()
       WHERE id = $1`,
      [contactId, r.threadId],
    );
    return { matched: true, contactId };
  });
}

export type OutboundSend = {
  /** Who it went to. Only used to create a card when nothing matches. */
  recipient: { name: string | null; email: string };
  threadId: string | null;
  messageId: string;
  snippet: string;
  subject?: string | null;
  /** False when the message was a reply / group mail / internal — journal it onto
   *  an existing card, but never create a new one. */
  mayCreate: boolean;
};

/**
 * Record an email the user sent from Gmail directly (not through slid).
 *
 * Matches the same way inbound does — thread id first, then the address — so a
 * follow-up you write in Gmail lands on the card it belongs to. When nothing
 * matches AND the send passed outboundVerdict, the prospect gets a new card
 * already in `contacted`: you have, after all, reached out.
 *
 * Idempotent per Gmail message id, which is also how slid's OWN sends are kept
 * from double-journaling — /api/email/send stores the same id, so this insert
 * conflicts and does nothing.
 */
export async function applyOutboundSend(
  ownerId: string,
  s: OutboundSend,
): Promise<{ matched: boolean; created?: boolean; duplicate?: boolean; contactId?: string }> {
  const id: Identity = { userId: ownerId, role: "member" };
  return withUser(id, async (client) => {
    const found = await client.query<{ id: string }>(
      `SELECT id FROM contact
       WHERE owner_id = $1
         AND (
           ($2::text IS NOT NULL AND gmail_thread_id = $2)
           OR (channel = 'email' AND email IS NOT NULL AND lower(email) = lower($3))
         )
       ORDER BY (gmail_thread_id = $2) DESC NULLS LAST, last_activity_at DESC
       LIMIT 1`,
      [ownerId, s.threadId, s.recipient.email],
    );

    let contactId = found.rows[0]?.id;
    let created = false;
    if (!contactId) {
      if (!s.mayCreate) return { matched: false };
      const name =
        s.recipient.name?.trim() ||
        // "lucas.meyer@x.co" → "Lucas Meyer", so a nameless header still reads
        // like a person rather than an address.
        s.recipient.email
          .slice(0, s.recipient.email.lastIndexOf("@"))
          .split(/[._-]+/)
          .filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ") ||
        s.recipient.email;
      const ins = await client.query<{ id: string }>(
        `INSERT INTO contact (owner_id, name, channel, stage, email, gmail_thread_id, digest, last_activity_at)
         VALUES ($1, $2, 'email', 'contacted', $3, $4, $5, now())
         RETURNING id`,
        [ownerId, name, s.recipient.email.toLowerCase(), s.threadId, s.subject?.trim() || null],
      );
      contactId = ins.rows[0].id;
      created = true;
    }

    const inserted = await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id)
       VALUES ($1, $2, 'sent', $3, $4)
       ON CONFLICT (owner_id, external_id) DO NOTHING
       RETURNING id`,
      [contactId, ownerId, s.snippet || s.subject || "(sent)", s.messageId],
    );
    // Already seen — most often because slid sent it and journaled it itself.
    if (inserted.rowCount === 0) return { matched: true, duplicate: true, contactId };

    if (!created) {
      // Reaching out is activity, and it wakes a card you'd snoozed: deciding to
      // write to someone is at least as strong a signal as hearing back.
      await client.query(
        `UPDATE contact
         SET stage = CASE WHEN stage = 'queued' THEN 'contacted' ELSE stage END,
             gmail_thread_id = COALESCE(gmail_thread_id, $2),
             snooze_until = NULL,
             last_activity_at = now()
         WHERE id = $1`,
        [contactId, s.threadId],
      );
    }
    return { matched: true, created, contactId };
  });
}

/** Log a Google Calendar notification (RSVP/invite/update) as a short `meeting`
 *  journal line. Unlike a reply, this does NOT mark the card unread or move it to
 *  Replied — it's an informational touch, not something the user must answer.
 *  Same matching + dedupe (by Gmail message id) as applyInboundReply. */
export async function applyCalendarNotice(
  ownerId: string,
  r: { senderEmail: string; threadId: string | null; messageId: string; summary: string },
): Promise<{ matched: boolean; duplicate?: boolean; contactId?: string }> {
  const id: Identity = { userId: ownerId, role: "member" };
  return withUser(id, async (client) => {
    const found = await client.query<{ id: string }>(
      `SELECT id FROM contact
       WHERE owner_id = $1
         AND (
           ($2::text IS NOT NULL AND gmail_thread_id = $2)
           OR (channel = 'email' AND email IS NOT NULL AND lower(email) = lower($3))
         )
       ORDER BY (gmail_thread_id = $2) DESC NULLS LAST, last_activity_at DESC
       LIMIT 1`,
      [ownerId, r.threadId, r.senderEmail],
    );
    const contactId = found.rows[0]?.id;
    if (!contactId) return { matched: false };

    const inserted = await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id)
       VALUES ($1, $2, 'meeting', $3, $4)
       ON CONFLICT (owner_id, external_id) DO NOTHING
       RETURNING id`,
      [contactId, ownerId, r.summary, r.messageId],
    );
    if (inserted.rowCount === 0) return { matched: true, duplicate: true, contactId };

    await client.query(
      `UPDATE contact
       SET last_activity_at = now(), gmail_thread_id = COALESCE(gmail_thread_id, $2)
       WHERE id = $1`,
      [contactId, r.threadId],
    );
    return { matched: true, contactId };
  });
}
