import NextAuth from "next-auth";
import { getOrCreateUser } from "@/lib/db";
import { saveEmailAccount } from "@/lib/email-account";

const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events";

const teamDomain = (process.env.TEAM_DOMAIN || "").toLowerCase();
const allowedEmails = (process.env.ALLOWED_EMAILS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

/** Team gating: allow the Workspace domain OR an explicit allowlist entry. */
function isAllowed(email?: string | null): boolean {
  if (!email) return false;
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
      console.error("[auth:error]", error);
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
    {
      id: "google",
      name: "Google",
      type: "oauth",
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      checks: ["state"],
      authorization: {
        url: "https://accounts.google.com/o/oauth2/v2/auth",
        params: {
          scope: `openid email profile ${GMAIL_SCOPE} ${CALENDAR_SCOPE}`,
          access_type: "offline", // ask for a refresh token
          prompt: "consent", // force re-consent so the refresh token is returned
          response_type: "code",
        },
      },
      token: "https://oauth2.googleapis.com/token",
      userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
      profile(profile) {
        const p = profile as {
          sub: string;
          name?: string;
          email?: string;
          picture?: string;
        };
        return {
          id: p.sub,
          name: p.name,
          email: p.email,
          image: p.picture,
        };
      },
    },
  ],
  callbacks: {
    async signIn({ user }) {
      return isAllowed(user.email);
    },
    async jwt({ token, user, account }) {
      // `user`/`account` are present only on the initial sign-in. Upsert app_user,
      // cache id + role on the token, and store the encrypted Gmail tokens.
      if (user?.email) {
        const record = await getOrCreateUser(user.email, user.name ?? null);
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
