import type { PoolClient } from "pg";
import { pool, withUser, type Identity } from "@/lib/db";
import { decryptToken, encryptToken } from "@/lib/crypto";
import { recipientDisplayName, refreshAccessToken, watchMailbox } from "@/lib/gmail";
import { companyFromEmail } from "@/lib/contact-enrich";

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

/**
 * Emails actually delivered through this mailbox in the last 24 hours.
 *
 * Rolling window rather than calendar day on purpose: it closes the
 * 30-at-23:59-plus-30-at-00:01 hole, and sidesteps the local-vs-UTC day
 * boundary that has already caused one bug in this codebase.
 *
 * Counts via='gmail' only, so LinkedIn touches and hand-logged notes — which
 * also use kind='sent' — don't inflate it. Includes sends slid didn't make:
 * anything Instantly puts through the same mailbox is captured from SENT.
 */
export async function sentLast24h(id: Identity, ownerId?: string): Promise<number> {
  const owner = ownerId ?? id.userId;
  return withUser(id, async (client) => {
    // `owner` may be someone else's board — a founder, an org peer or an
    // observer looking at it. No extra check is needed here: journal_event's
    // read policy already decides, so asking about a board you may not read
    // returns 0 rather than someone else's volume.
    const res = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM journal_event
       WHERE owner_id = $1 AND kind = 'sent' AND via = 'gmail'
         AND occurred_at >= now() - interval '24 hours'`,
      [owner],
    );
    return res.rows[0]?.n ?? 0;
  });
}

/** Hard-bounce events vs. emails sent, for the bounce rate. Both scoped to the
 *  same 30-day window so the ratio is meaningful. Do not derive this from
 *  contact.email_status: that is a current list-hygiene state, so it loses
 *  repeat hard-bounce events for the same address. */
export async function bounceStats(
  id: Identity,
  ownerId?: string,
): Promise<{ bounced: number; sent: number; replied: number }> {
  const owner = ownerId ?? id.userId;
  return withUser(id, async (client) => {
    // Replies ride along in the same query rather than a second round-trip:
    // engagement is a genuine positive reputation signal (mailbox providers
    // read replies as "people want this mail"), so the meter needs it.
    const res = await client.query<{ bounced: number; sent: number; replied: number }>(
      `SELECT
         (SELECT count(*)::int FROM journal_event
           WHERE owner_id = $1 AND bounce_kind = 'hard'
             AND occurred_at >= now() - interval '30 days') AS bounced,
         (SELECT count(*)::int FROM journal_event
           WHERE owner_id = $1 AND kind = 'sent' AND via = 'gmail'
             AND occurred_at >= now() - interval '30 days') AS sent,
         (SELECT count(*)::int FROM journal_event
           WHERE owner_id = $1 AND kind = 'reply'
             AND occurred_at >= now() - interval '30 days') AS replied`,
      [owner],
    );
    return res.rows[0] ?? { bounced: 0, sent: 0, replied: 0 };
  });
}

export type WarmupState = { warmupStartedAt: string | null; plateau: number | null };

export async function getWarmupState(id: Identity): Promise<WarmupState> {
  return withUser(id, async (client) => {
    const res = await client.query<{ warmup_started_at: string | null; daily_send_plateau: number | null }>(
      `SELECT warmup_started_at, daily_send_plateau FROM email_account
       WHERE owner_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [id.userId],
    );
    const row = res.rows[0];
    return { warmupStartedAt: row?.warmup_started_at ?? null, plateau: row?.daily_send_plateau ?? null };
  });
}

export async function setWarmupState(id: Identity, state: WarmupState): Promise<void> {
  await withUser(id, async (client) => {
    await client.query(
      `UPDATE email_account SET warmup_started_at = $2, daily_send_plateau = $3 WHERE owner_id = $1`,
      [id.userId, state.warmupStartedAt, state.plateau],
    );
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

/**
 * Record where OUR mail to this contact landed.
 *
 * The direction matters and is easy to get backwards. `placement` always means
 * "mail we sent to this address arrived in their <folder>" — which is the thing
 * a deliverability test measures, and the thing that decides whether outreach
 * was ever seen. Where THEIR mail lands in OUR mailbox is a different fact and
 * is never written here.
 *
 * That direction is also why the source is usually manual: Gmail reports labels
 * for mailboxes we are authorised on, and we are not authorised on a prospect's
 * mailbox — or on a third-party seed inbox like Instantly's. The one case slid
 * can read for itself is a test addressed to the connected mailbox, where the
 * message we sent and the message that arrived are the same message.
 *
 * Idempotent — it writes a state, not an event — but it journals a note the
 * first time a placement CHANGES, so "started landing in spam on the 3rd" stays
 * readable in the timeline instead of being silently overwritten.
 */
export async function applyPlacement(
  ownerId: string,
  p: {
    /** Who we sent to. Matched against an existing card; never creates one. */
    recipientEmail: string;
    threadId: string | null;
    placement: "inbox" | "spam" | "promotions";
    source: "auto" | "manual";
  },
): Promise<{ matched: boolean; changed?: boolean; contactId?: string }> {
  const id: Identity = { userId: ownerId, role: "member" };
  return withUser(id, async (client) => {
    const found = await client.query<{ id: string; placement: string | null }>(
      `SELECT id, placement FROM contact
       WHERE owner_id = $1
         AND (
           ($2::text IS NOT NULL AND gmail_thread_id = $2)
           OR (channel = 'email' AND email IS NOT NULL AND lower(email) = lower($3))
         )
       ORDER BY (gmail_thread_id = $2) DESC NULLS LAST, last_activity_at DESC
       LIMIT 1`,
      [ownerId, p.threadId, p.recipientEmail],
    );
    const row = found.rows[0];
    if (!row) return { matched: false };

    const changed = row.placement !== p.placement;
    await client.query(
      `UPDATE contact SET placement = $2, placement_at = now(), placement_source = $3 WHERE id = $1`,
      [row.id, p.placement, p.source],
    );
    if (changed) {
      // A note rather than a new event kind: the timeline already renders notes,
      // and this is exactly the sort of thing you want to read there in sequence.
      await client.query(
        `INSERT INTO journal_event (contact_id, owner_id, kind, body, via)
         VALUES ($1, $2, 'note', $3, 'gmail')`,
        [row.id, ownerId, `Landed in ${p.placement}`],
      );
    }
    return { matched: true, changed, contactId: row.id };
  });
}

/**
 * Their reply was filtered into OUR spam folder.
 *
 * Not a placement — the direction is inbound, and writing it into `placement`
 * would claim the opposite of what happened. It is still worth knowing: a reply
 * you never saw looks identical to no reply at all, and the card would sit there
 * quietly going stale.
 *
 * Journals a note against an existing card and nothing more: no stage move, no
 * unread badge, no new card. Deduped on the Gmail message id, because history
 * replays.
 */
export async function noteInboundSpam(
  ownerId: string,
  r: { senderEmail: string; threadId: string | null; messageId: string; subject?: string | null },
): Promise<{ matched: boolean; contactId?: string }> {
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

    await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id, via)
       VALUES ($1, $2, 'note', $3, $4, 'gmail')
       ON CONFLICT (owner_id, external_id) DO NOTHING`,
      [
        contactId,
        ownerId,
        `Their reply was filtered to spam${r.subject ? ` — "${r.subject}"` : ""}`,
        r.messageId,
      ],
    );
    return { matched: true, contactId };
  });
}

export type InboundReply = {
  senderEmail: string;
  threadId: string | null;
  messageId: string;
  snippet: string;
  subject?: string | null;
  /** The sender's display name, used only when creating a card for someone we
   *  have never contacted. */
  senderName?: string | null;
  /** True when this is a stranger who passed inboundVerdict — someone writing
   *  to us unprompted. False for every ordinary reply, which must only ever be
   *  journalled onto a card that already exists. */
  mayCreate?: boolean;
  tags?: string[];
};

/**
 * Apply an inbound email reply to the matching contact on `ownerId`'s board:
 * move it to Replied, flag unread, append a deduped `reply` event, and cache
 * the Gmail thread id. Matches by thread id first, else by the prospect's email
 * on an email-channel card. Idempotent per Gmail message id.
 */
/**
 * Serialise every find-or-create for one person on one board.
 *
 * Gmail can deliver two pushes for a mailbox close enough together that both
 * webhook invocations read the same history window. Each then looks for the
 * card, each finds nothing — the other's INSERT has not committed yet — and
 * each inserts one. The journal insert dedupes on the Gmail message id, so the
 * loser writes no history, and what is left is a second, empty card for the
 * same person on the same thread. That is what rounak@clout-kart.com's board
 * showed: nine pairs created 40–500 ms apart, the second of each with nothing
 * attached.
 *
 * A transaction-scoped advisory lock makes the second invocation wait for the
 * first to commit; its SELECT then runs on a fresh snapshot, sees the card, and
 * journals onto it. Released automatically at COMMIT or ROLLBACK, so nothing
 * can leak it.
 *
 * A lock rather than a UNIQUE index, because a person can legitimately keep two
 * hand-made cards with one address, and an index would turn that into an error
 * in addContact. One key per call, so two callers can never take locks in
 * opposite orders and deadlock.
 */
async function lockPerson(client: PoolClient, ownerId: string, email: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `capture:${ownerId}:${email.trim().toLowerCase()}`,
  ]);
}

export async function applyInboundReply(
  ownerId: string,
  r: InboundReply,
): Promise<{ matched: boolean; duplicate?: boolean; created?: boolean; contactId?: string }> {
  const id: Identity = { userId: ownerId, role: "member" };
  return withUser(id, async (client) => {
    await lockPerson(client, ownerId, r.senderEmail);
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
    let contactId = found.rows[0]?.id;
    let created = false;
    if (!contactId) {
      // An unmatched inbound message is dropped unless the caller has decided it
      // is a person writing to us (see lib/inbound-lead.ts). Everything else —
      // newsletters, notifications, receipts — leaves no trace, which is the
      // behaviour every inbound path had before this one.
      if (!r.mayCreate) return { matched: false };
      const ins = await client.query<{ id: string }>(
        // Stage 'queued', NOT 'contacted' or 'replied', and the distinction is
        // accounting rather than taste: 'contacted' would claim we reached out,
        // and 'replied' would count this as an answer to outreach that never
        // happened — inflating reply rate with people who found US.
        // `unread` is what puts it in front of you in Today.
        `INSERT INTO contact (owner_id, name, company, channel, stage, email, gmail_thread_id, digest, tags, unread, last_activity_at)
         VALUES ($1, $2, $3, 'email', 'queued', $4, $5, $6, $7::text[], true, now())
         RETURNING id`,
        [
          ownerId,
          recipientDisplayName({ name: r.senderName ?? null, email: r.senderEmail }),
          companyFromEmail(r.senderEmail),
          r.senderEmail.toLowerCase(),
          r.threadId,
          r.subject?.trim() || null,
          r.tags ?? [],
        ],
      );
      contactId = ins.rows[0].id;
      created = true;
    }

    const inserted = await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id)
       VALUES ($1, $2, 'reply', $3, $4)
       ON CONFLICT (owner_id, external_id) DO NOTHING
       RETURNING id`,
      [contactId, ownerId, r.snippet || r.subject || "(reply)", r.messageId],
    );
    if (inserted.rowCount === 0) return { matched: true, duplicate: true, contactId };

    // A card we just created is already correct: moving it to 'replied' here
    // would undo the whole point of putting it in 'queued'.
    if (created) return { matched: true, created: true, contactId };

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
  /** Tags for a card this creates (see lib/outbound-tags.ts): provenance plus
   *  test/warmup/internal classification. Only applied on creation — an
   *  existing card's tags are the user's, not ours to rewrite. */
  tags?: string[];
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
    await lockPerson(client, ownerId, s.recipient.email);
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
      // A nameless header still reads like a person rather than an address, and
      // a company guessed from the domain beats an empty column — both are
      // replaced the moment the prospect replies with a real signature
      // (fillContactBlanks), and neither ever overwrites something typed.
      const name = recipientDisplayName(s.recipient);
      const company = companyFromEmail(s.recipient.email);
      const ins = await client.query<{ id: string }>(
        `INSERT INTO contact (owner_id, name, company, channel, stage, email, gmail_thread_id, digest, tags, last_activity_at)
         VALUES ($1, $2, $3, 'email', 'contacted', $4, $5, $6, $7::text[], now())
         RETURNING id`,
        [
          ownerId,
          name,
          company,
          s.recipient.email.toLowerCase(),
          s.threadId,
          s.subject?.trim() || null,
          s.tags ?? [],
        ],
      );
      contactId = ins.rows[0].id;
      created = true;
    }

    // via='gmail' is what makes this count toward daily sending volume — this
    // path is how Instantly's sends get seen, since they go out through the
    // same connected mailbox and land in its SENT folder.
    const inserted = await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id, via)
       VALUES ($1, $2, 'sent', $3, $4, 'gmail')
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

/**
 * Record a delivery failure against whichever card owns the failed address.
 *
 * A HARD bounce marks the address dead so the composer can warn before anyone
 * mails it again — continuing to send to addresses that don't exist is what
 * turns a bounce problem into a reputation problem. A SOFT bounce (full
 * mailbox, greylisting) is journaled but leaves the address usable, since
 * treating it as fatal would quietly kill live prospects.
 *
 * Deduped by Gmail message id like every other webhook write.
 */
export async function applyBounce(
  ownerId: string,
  b: { recipient: string; kind: "hard" | "soft"; status: string | null; diagnostic: string | null; messageId: string },
): Promise<{ matched: boolean; duplicate?: boolean; contactId?: string }> {
  const id: Identity = { userId: ownerId, role: "member" };
  return withUser(id, async (client) => {
    const found = await client.query<{ id: string }>(
      `SELECT id FROM contact
       WHERE owner_id = $1 AND email IS NOT NULL AND lower(email) = lower($2)
       ORDER BY last_activity_at DESC LIMIT 1`,
      [ownerId, b.recipient],
    );
    const contactId = found.rows[0]?.id;
    if (!contactId) return { matched: false };

    const label = b.kind === "hard" ? "Delivery failed permanently" : "Delivery delayed";
    const body = [label, b.status ? `(${b.status})` : null, b.diagnostic].filter(Boolean).join(" ");
    const inserted = await client.query(
      `INSERT INTO journal_event (contact_id, owner_id, kind, body, external_id, via, bounce_kind)
       VALUES ($1, $2, 'note', $3, $4, 'gmail', $5)
       ON CONFLICT (owner_id, external_id) DO NOTHING
       RETURNING id`,
      [contactId, ownerId, body, b.messageId, b.kind],
    );
    if (inserted.rowCount === 0) return { matched: true, duplicate: true, contactId };

    // Only a hard bounce condemns the address. Note this does NOT bump
    // last_activity_at: a bounce is not engagement, and letting it reset the
    // follow-up clock would hide a dead card from the very nudges meant to
    // surface it.
    await client.query(
      `UPDATE contact
       SET email_status = $2,
           bounced_at = now()
       WHERE id = $1`,
      [contactId, b.kind === "hard" ? "hard_bounce" : "soft_bounce"],
    );
    return { matched: true, contactId };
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
