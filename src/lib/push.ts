import webpush from "web-push";
import { withUser, type Identity } from "@/lib/db";

// Web Push (VAPID). Browser notifications for time-sensitive events — currently
// a new inbound reply, sent from the Gmail webhook. Entirely optional: with no
// VAPID keys configured, every function here is a no-op and the in-app bell still
// works. Subscriptions are own-only at the RLS level (like email_account): a
// founder must never be able to read a teammate's push endpoints.

export type PushSubscriptionInput = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

export type PushPayload = {
  title: string;
  body: string;
  url?: string;
  tag?: string;
};

export function pushEnabled(): boolean {
  return !!process.env.VAPID_PUBLIC_KEY && !!process.env.VAPID_PRIVATE_KEY;
}

export function publicKey(): string | null {
  return process.env.VAPID_PUBLIC_KEY ?? null;
}

function configure(): boolean {
  if (!pushEnabled()) return false;
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || "mailto:noreply@example.com",
    process.env.VAPID_PUBLIC_KEY!,
    process.env.VAPID_PRIVATE_KEY!,
  );
  return true;
}

/** Upsert a device subscription for the caller. Re-subscribing the same endpoint
 *  (e.g. after a browser refresh) is a no-op. */
export async function saveSubscription(id: Identity, sub: PushSubscriptionInput): Promise<void> {
  await withUser(id, async (client) => {
    await client.query(
      `INSERT INTO push_subscription (owner_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
      [id.userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth],
    );
  });
}

export async function deleteSubscription(id: Identity, endpoint: string): Promise<void> {
  await withUser(id, async (client) => {
    await client.query(`DELETE FROM push_subscription WHERE endpoint = $1`, [endpoint]);
  });
}

export async function countSubscriptions(id: Identity): Promise<number> {
  return withUser(id, async (client) => {
    const r = await client.query<{ n: string }>(`SELECT count(*) AS n FROM push_subscription`);
    return Number(r.rows[0]?.n ?? 0);
  });
}

/**
 * Best-effort push to every device an owner has registered. Never throws — a
 * failed notification must not break the caller (the Gmail webhook). Endpoints
 * that Google/Mozilla report as gone (404/410) are pruned.
 */
export async function sendPushToOwner(ownerId: string, payload: PushPayload): Promise<number> {
  if (!configure()) return 0;
  const id: Identity = { userId: ownerId, role: "member" };
  const subs = await withUser(id, async (client) => {
    const r = await client.query<{ endpoint: string; p256dh: string; auth: string }>(
      `SELECT endpoint, p256dh, auth FROM push_subscription WHERE owner_id = $1`,
      [ownerId],
    );
    return r.rows;
  }).catch(() => []);

  const dead: string[] = [];
  let sent = 0;
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
        );
        sent++;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) dead.push(s.endpoint);
        else console.error("push send failed:", status ?? err);
      }
    }),
  );

  if (dead.length) {
    await withUser(id, async (client) => {
      await client.query(`DELETE FROM push_subscription WHERE endpoint = ANY($1::text[])`, [dead]);
    }).catch(() => {});
  }
  return sent;
}
