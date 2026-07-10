"use client";

// Browser side of Web Push: register the service worker, ask permission, then
// hand the subscription to /api/push. Everything degrades quietly — an
// unsupported browser or a denied permission just leaves the in-app bell.

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function vapidKeyMatches(sub: PushSubscription, publicKey: string): boolean {
  const existing = sub.options?.applicationServerKey;
  if (!existing) return false;
  const expected = urlBase64ToUint8Array(publicKey);
  const got = new Uint8Array(existing as ArrayBuffer);
  if (got.length !== expected.length) return false;
  for (let i = 0; i < got.length; i++) if (got[i] !== expected[i]) return false;
  return true;
}

/** Whether this browser already has an active push subscription registered. */
export async function hasLocalPushSubscription(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return false;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return false;
  return !!(await reg.pushManager.getSubscription());
}

export type PushResult = { ok: boolean; reason?: string };

export async function subscribeToPush(): Promise<PushResult> {
  if (typeof window === "undefined") return { ok: false, reason: "no window" };
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    return { ok: false, reason: "not supported in this browser" };
  }

  const cfg = await fetch("/api/push").then((r) => (r.ok ? r.json() : null));
  if (!cfg?.enabled || !cfg.publicKey) return { ok: false, reason: "push not configured" };

  const permission = await Notification.requestPermission();
  if (permission !== "granted") return { ok: false, reason: "permission denied" };

  const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;

  let sub = await reg.pushManager.getSubscription();
  // Re-subscribe when VAPID keys changed — reusing a stale subscription makes
  // the server send with the new key and every push 401s silently.
  if (sub && !vapidKeyMatches(sub, cfg.publicKey)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(cfg.publicKey) as BufferSource,
  });

  const res = await fetch("/api/push", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(sub.toJSON()),
  });
  if (res.ok) return { ok: true };
  const err = await res.json().catch(() => ({}));
  if (res.status === 503) return { ok: false, reason: "push not configured on server" };
  if (res.status === 401) return { ok: false, reason: "sign in again" };
  return { ok: false, reason: err.error ?? "could not save subscription" };
}
