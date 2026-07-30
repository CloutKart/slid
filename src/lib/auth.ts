import { inspect } from "node:util";
import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import { getOrCreateUser } from "@/lib/db";
import { saveEmailAccount } from "@/lib/email-account";

const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
// Sending is always human-initiated (you click Send in the composer) — slid never
// sends on its own. Adding this scope means existing users must sign in again;
// `prompt: "consent"` below already forces that re-consent.
const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events";

/** Comma-separated env list → lowercased, trimmed, de-duped. */
function envList(value: string | undefined): string[] {
  return [
    ...new Set(
      (value || "")
        .split(",")
        .map((s) => s.trim().toLowerCase().replace(/^@/, ""))
        .filter(Boolean),
    ),
  ];
}

// TEAM_DOMAIN accepts a comma-separated LIST, so more than one company domain can
// share an instance (e.g. "clout-kart.com,tryonepatch.com"). A single value still
// works exactly as before.
const teamDomains = envList(process.env.TEAM_DOMAIN);
const allowedEmails = envList(process.env.ALLOWED_EMAILS);
const teamGating = process.env.TEAM_GATING === "true";

/** Optional team gating — only when TEAM_GATING=true. Otherwise any Google account may sign in. */
export function isAllowed(email?: string | null): boolean {
  if (!email) return false;
  if (!teamGating) return true;
  const e = email.toLowerCase();
  // Match on the domain part exactly — endsWith("@" + d) would also let
  // "evil-clout-kart.com" through if a domain were ever listed without the dot.
  const domain = e.slice(e.lastIndexOf("@") + 1);
  if (teamDomains.includes(domain)) return true;
  return allowedEmails.includes(e);
}

// Auth.js `debug` logging prints OAuth metadata (tokens among it) — useful
// locally, not something to stream into a production log. Errors and warnings
// are always kept, INCLUDING their `cause`: Auth.js wraps the real failure there,
// so without it a production sign-in error reads only "Configuration" and is
// undiagnosable. The cause of a callback failure is a stack/DB message, not a
// credential — it is the `debug` channel that carries those.
const authDebug = process.env.NODE_ENV !== "production";

export const { handlers, auth, signIn, signOut } = NextAuth({
  secret: process.env.NEXTAUTH_SECRET,
  trustHost: true,
  debug: authDebug,
  logger: {
    error(error: Error) {
      const e = error as Error & { cause?: unknown };
      console.error("[auth:error]", e.name, "-", e.message);
      if (e.cause) console.error("[auth:error:cause]", inspect(e.cause, { depth: 6 }));
    },
    warn(code: string) {
      console.warn("[auth:warn]", code);
    },
    debug(code: string, metadata: unknown) {
      if (authDebug) console.log("[auth:debug]", code, metadata);
    },
  },
  session: { strategy: "jwt" },
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      authorization: {
        params: {
          scope: `openid email profile ${GMAIL_SCOPE} ${GMAIL_SEND_SCOPE} ${CALENDAR_SCOPE}`,
          access_type: "offline", // ask for a refresh token
          prompt: "consent", // force re-consent so the refresh token is returned
        },
      },
    }),
  ],
  callbacks: {
    async signIn({ user }) {
      return isAllowed(user.email);
    },
    async jwt({ token, user, account }) {
      // `user`/`account` are present only on the initial sign-in. Upsert app_user,
      // cache id + role on the token, and store the encrypted Gmail tokens.
      if (user?.email) {
        let record;
        try {
          record = await getOrCreateUser(user.email, user.name ?? null);
        } catch (err) {
          // Provisioning is the one step sign-in cannot proceed without — a user
          // with no app_user row has no id to scope any query by. Rethrow, but
          // log loudly first: Auth.js turns anything thrown here into a bare
          // "Configuration" error page that says nothing about the real cause.
          console.error(
            `[jwt] getOrCreateUser failed for ${user.email}:`,
            err instanceof Error ? `${err.name}: ${err.message}` : err,
          );
          throw err;
        }
        token.userId = record.id;
        token.role = record.role;
        // Cached purely so the UI knows whether to offer the board switcher.
        // RLS is the actual boundary, so a stale `true` here grants nothing.
        token.org = record.org;
        token.orgReadAcross = record.readAcross;
        if (account && (account.access_token || account.refresh_token)) {
          try {
            await saveEmailAccount(
              { userId: record.id, role: record.role },
              {
                email: user.email,
                accessToken: account.access_token ?? "",
                refreshToken: account.refresh_token ?? null,
              },
            );
          } catch (err) {
            console.error("saveEmailAccount on login failed:", err);
          }
        }
      }
      return token;
    },
    async session({ session, token }) {
      const t = token as {
        userId?: string;
        role?: "founder" | "member";
        org?: string;
        orgReadAcross?: boolean;
      };
      if (t.userId) {
        session.user.id = t.userId;
        session.user.role = t.role ?? "member";
        session.user.org = t.org ?? null;
        session.user.orgReadAcross = t.orgReadAcross ?? false;
      }
      return session;
    },
  },
});
