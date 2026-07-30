import { createRemoteJWKSet, jwtVerify } from "jose";
import { constantTimeEquals } from "@/lib/crypto";

// Authentication for the Gmail Pub/Sub push endpoint.
//
// Two independent credentials, either of which is sufficient:
//
//  1. An OIDC token Google signs and attaches to every push when the
//     subscription is configured with a service account. This is the real
//     guarantee — it proves the request came from Google Pub/Sub, and it can't
//     be replayed from an access log the way a URL secret can.
//  2. The legacy `?token=` shared secret. Kept so an existing subscription keeps
//     working while the OIDC one is being set up; drop GMAIL_WEBHOOK_SECRET once
//     GMAIL_PUBSUB_AUDIENCE is configured and verified.
//
// If NEITHER is configured the endpoint refuses everything — the same fail-closed
// posture as /api/gmail/renew and /api/cron/digest. An open webhook lets anyone
// who knows a user's email address drive their stored Gmail historyId forward,
// silently skipping their real replies.

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

// createRemoteJWKSet caches the key set and refreshes it on an unknown `kid`,
// so this is one fetch per cold start, not one per request.
let _jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
function jwks() {
  _jwks ??= createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));
  return _jwks;
}

function bearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : null;
}

export type PushAuthResult = { ok: true; via: "oidc" | "secret" } | { ok: false; reason: string };

/** Verify Google's signed OIDC token: signature, issuer, audience, and that the
 *  service account it names is the one we expect. */
async function verifyOidc(token: string, audience: string): Promise<PushAuthResult> {
  try {
    const { payload } = await jwtVerify(token, jwks(), {
      issuer: GOOGLE_ISSUERS,
      audience,
      clockTolerance: 60, // seconds — Pub/Sub tokens are short-lived
    });
    const expectedEmail = process.env.GMAIL_PUBSUB_SA_EMAIL;
    if (expectedEmail) {
      const email = typeof payload.email === "string" ? payload.email : null;
      if (payload.email_verified !== true) return { ok: false, reason: "oidc email not verified" };
      if (!email || email.toLowerCase() !== expectedEmail.toLowerCase()) {
        return { ok: false, reason: "oidc service account mismatch" };
      }
    }
    return { ok: true, via: "oidc" };
  } catch (err) {
    return { ok: false, reason: `oidc verify failed: ${(err as Error).message}` };
  }
}

/**
 * Authenticate an inbound Pub/Sub push. Fails closed: with neither
 * GMAIL_PUBSUB_AUDIENCE nor GMAIL_WEBHOOK_SECRET set, nothing is accepted.
 */
export async function authenticatePubSubPush(req: Request): Promise<PushAuthResult> {
  const audience = process.env.GMAIL_PUBSUB_AUDIENCE;
  const secret = process.env.GMAIL_WEBHOOK_SECRET;

  if (!audience && !secret) {
    return { ok: false, reason: "webhook auth not configured (set GMAIL_PUBSUB_AUDIENCE)" };
  }

  if (audience) {
    const token = bearer(req);
    if (token) {
      const result = await verifyOidc(token, audience);
      if (result.ok) return result;
      // A present-but-bad token is an attack signal, not a fallback case — but
      // if the shared secret is also configured, let that path have its say so a
      // half-migrated subscription doesn't drop mail on the floor.
      if (!secret) return result;
    } else if (!secret) {
      return { ok: false, reason: "missing OIDC bearer token" };
    }
  }

  if (secret) {
    const supplied = new URL(req.url).searchParams.get("token");
    if (constantTimeEquals(supplied, secret)) return { ok: true, via: "secret" };
  }

  return { ok: false, reason: "no valid credential" };
}
