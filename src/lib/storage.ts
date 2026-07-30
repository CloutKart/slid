// Supabase Storage for email attachments. Hand-rolled over fetch (same posture as
// lib/gmail.ts — no SDK, small dependency surface).
//
// The browser uploads DIRECTLY to Supabase via a short-lived signed URL, so large
// files never pass through a serverless function (Vercel caps request bodies at
// ~4.5 MB — that limit is the whole reason we don't inline attachments). The send
// route then pulls the bytes back server-side to build the MIME message.
//
// The bucket is PRIVATE: every read/write here goes through the service-role key,
// which stays server-side. Per-user isolation is enforced by our own `attachment`
// table (own-only RLS) plus owner-scoped storage paths — never by the client.

const BUCKET = "email-attachments";

/** Total bytes we'll accept for one email (Gmail's own ceiling is ~25 MB). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export function storageEnabled(): boolean {
  return !!process.env.SUPABASE_URL && !!process.env.SUPABASE_SERVICE_ROLE_KEY;
}

function base(): string {
  const url = process.env.SUPABASE_URL;
  if (!url) throw new Error("SUPABASE_URL is not set");
  return url.replace(/\/+$/, "");
}

function serviceKey(): string {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
  return key;
}

function authHeaders(): Record<string, string> {
  const key = serviceKey();
  return { Authorization: `Bearer ${key}`, apikey: key };
}

/** Owner-scoped path so one user's files can never collide with another's. */
export function attachmentPath(ownerId: string, attachmentId: string, filename: string): string {
  const safe = filename.replace(/[^\w.\-]+/g, "_").slice(0, 120) || "file";
  return `${ownerId}/${attachmentId}/${safe}`;
}

/**
 * Create the private bucket if it doesn't exist (idempotent).
 *
 * `file_size_limit` is the only real ceiling on an upload: the browser PUTs
 * straight to a signed URL, so the `size` it declared to our API is unverified.
 * Supabase enforcing it server-side is what actually stops a 1 GB upload.
 *
 * Memoized — this ran on every single attachment POST, one wasted round-trip
 * per file. Same lazy-singleton shape as `pool()` in lib/db.ts. A failure is not
 * cached, so a transient error doesn't poison the process.
 */
let _bucketReady: Promise<void> | null = null;

export function ensureBucket(): Promise<void> {
  _bucketReady ??= createBucket().catch((err) => {
    _bucketReady = null;
    throw err;
  });
  return _bucketReady;
}

async function createBucket(): Promise<void> {
  const res = await fetch(`${base()}/storage/v1/bucket`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({
      id: BUCKET,
      name: BUCKET,
      public: false,
      file_size_limit: MAX_ATTACHMENT_BYTES,
    }),
  });
  if (res.ok) return;

  // 409 = already exists. Push the size limit onto it anyway — a bucket created
  // before this limit existed would otherwise stay unbounded forever.
  const body = await res.text();
  if (res.status !== 409 && !body.includes("already exists")) {
    throw new Error(`bucket create ${res.status}: ${body.slice(0, 200)}`);
  }
  const update = await fetch(`${base()}/storage/v1/bucket/${BUCKET}`, {
    method: "PUT",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ public: false, file_size_limit: MAX_ATTACHMENT_BYTES }),
  });
  if (!update.ok) {
    // Non-fatal: uploads still work, they're just not capped at the bucket level
    // (the send route's own size check still applies).
    console.error(`bucket size-limit update ${update.status}: ${(await update.text()).slice(0, 160)}`);
  }
}

/** A short-lived URL the BROWSER can PUT the file to, straight to Supabase. */
export async function signedUploadUrl(path: string): Promise<string> {
  const res = await fetch(`${base()}/storage/v1/object/upload/sign/${BUCKET}/${path}`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: "{}",
  });
  if (!res.ok) throw new Error(`storage sign ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = (await res.json()) as { url?: string; signedUrl?: string; token?: string };
  const rel = json.url ?? json.signedUrl;
  if (rel) return rel.startsWith("http") ? rel : `${base()}/storage/v1${rel}`;
  if (json.token) {
    return `${base()}/storage/v1/object/upload/sign/${BUCKET}/${path}?token=${json.token}`;
  }
  throw new Error("storage sign: no url/token in response");
}

/**
 * A short-lived, read-only URL the browser can use to PREVIEW an attachment.
 * The bucket is private, so this is the only way the client ever sees a file —
 * the service key never leaves the server, and the link expires.
 */
export async function signedDownloadUrl(path: string, expiresIn = 3600): Promise<string | null> {
  try {
    const res = await fetch(`${base()}/storage/v1/object/sign/${BUCKET}/${path}`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ expiresIn }),
    });
    if (!res.ok) return null; // e.g. the upload never completed — no preview, no crash
    const json = (await res.json()) as { signedURL?: string; signedUrl?: string };
    const rel = json.signedURL ?? json.signedUrl;
    if (!rel) return null;
    return rel.startsWith("http") ? rel : `${base()}/storage/v1${rel}`;
  } catch {
    return null;
  }
}

/** Pull the bytes back server-side (to build the outbound MIME message). */
export async function downloadObject(path: string): Promise<Buffer> {
  const res = await fetch(`${base()}/storage/v1/object/${BUCKET}/${path}`, { headers: authHeaders() });
  if (!res.ok) throw new Error(`storage download ${res.status}: ${path}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Best-effort delete — a failure here must never break the caller, but it IS
 *  logged: silently swallowing it would leak orphaned files into the bucket. */
export async function removeObject(path: string): Promise<void> {
  try {
    const res = await fetch(`${base()}/storage/v1/object/${BUCKET}/${path}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    if (!res.ok) {
      console.error(`storage delete ${res.status} for ${path}: ${(await res.text()).slice(0, 160)}`);
    }
  } catch (err) {
    console.error(`storage delete failed for ${path}:`, err);
  }
}
