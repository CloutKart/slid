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

const teamDomain = (process.env.TEAM_DOMAIN || "").toLowerCase();
const allowedEmails = (process.env.ALLOWED_EMAILS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const teamGating = process.env.TEAM_GATING === "true";

/** Optional team gating — only when TEAM_GATING=true. Otherwise any Google account may sign in. */
function isAllowed(email?: string | null): boolean {
  if (!email) return false;
  if (!teamGating) return true;
  const e = email.toLowerCase();
  if (teamDomain && e.endsWith("@" + teamDomain)) return true;
  return allowedEmails.includes(e);
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  secret: process.env.NEXTAUTH_SECRET,
  trustHost: true,
  debug: true,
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
      console.log("[auth:debug]", code, metadata);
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
          console.error("[jwt] getOrCreateUser failed:", err);
          throw err;
        }
        token.userId = record.id;
        token.role = record.role;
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
      const t = token as { userId?: string; role?: "founder" | "member" };
      if (t.userId) {
        session.user.id = t.userId;
        session.user.role = t.role ?? "member";
      }
      return session;
    },
  },
});
