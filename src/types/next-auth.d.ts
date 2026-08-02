import type { DefaultSession } from "next-auth";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: "founder" | "member" | "observer";
      /** The user's email domain — their organisation. */
      org: string | null;
      /** Whether that org's members may read each other's boards (UI hint only;
       *  RLS is the enforcement — see db/schema.sql app_can_read_peer). */
      orgReadAcross: boolean;
      /** Epoch ms an observer session expires. Null for a real sign-in. */
      observerUntil: number | null;
    } & DefaultSession["user"];
  }
}

// NOTE: the JWT token is read via a local cast in lib/auth.ts because
// `next-auth/jwt` re-exports @auth/core's JWT, so augmenting it here would
// create a standalone interface rather than merge into the callback's token.
