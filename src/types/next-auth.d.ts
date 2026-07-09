import type { DefaultSession } from "next-auth";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: "founder" | "member";
    } & DefaultSession["user"];
  }
}

// NOTE: the JWT token is read via a local cast in lib/auth.ts because
// `next-auth/jwt` re-exports @auth/core's JWT, so augmenting it here would
// create a standalone interface rather than merge into the callback's token.
