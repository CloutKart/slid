import { redirect } from "next/navigation";
import { signIn } from "@/lib/auth";
import { getAppSession } from "@/lib/session";
import { observerEnabled } from "@/lib/observer";

export default async function SignInPage() {
  // getAppSession, never auth(): the raw session only knows whether the cookie
  // decodes, while this page's counterpart at "/" also enforces the observer
  // deadline. When the two disagree they redirect at each other for ever, which
  // is what ERR_TOO_MANY_REDIRECTS looked like from the outside.
  const session = await getAppSession();
  if (session) redirect(session.role === "observer" ? "/observer/members" : "/");

  return (
    <main
      style={{
        minHeight: "100dvh",
        display: "grid",
        placeItems: "center",
        padding: "24px",
      }}
    >
      <div
        style={{
          width: "min(360px, 100%)",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius)",
          padding: "28px",
          background: "var(--panel)",
        }}
      >
        {/* Both companies share this instance, so the sign-in page names both —
            a onepatch person shouldn't land on a page branded for someone else. */}
        <p className="eyebrow" style={{ marginBottom: 8 }}>
          onepatch &amp; cloutkart outreach
        </p>
        {/* The wordmark is the whole name; it stands in for the <h1>, so the
            accessible name lives in the alt text rather than beside it. */}
        <h1 style={{ margin: "0 0 4px", lineHeight: 0 }}>
          <img src="/logo.png" alt="slid" style={{ height: 34, width: "auto", objectFit: "contain" }} />
        </h1>
        <p style={{ color: "var(--fg-dim)", margin: "0 0 24px" }}>
          A kanban ledger for outreach. Cards slide when a reply lands.
        </p>
        <form
          action={async () => {
            "use server";
            await signIn("google", { redirectTo: "/" });
          }}
        >
          <button type="submit" className="btn btn--primary" style={{ width: "100%" }}>
            Continue with Google
          </button>
        </form>
        <p style={{ color: "var(--fg-faint)", fontSize: 11, marginTop: 16 }}>
          Sign in with any Google account.
        </p>

        {/* Says why it's missing, but only off production: a stranger has no
            business learning that a PIN door exists, while the person deploying
            has every business knowing why it vanished. */}
        {!observerEnabled() && process.env.NODE_ENV !== "production" && (
          <p style={{ color: "var(--fg-faint)", fontSize: 11, marginTop: 14 }}>
            observer mode is off — set OBSERVER_PINS (e.g.{" "}
            <code>clout-kart.com:2907,tryonepatch.com:1404</code>) and restart.
          </p>
        )}

        {/* Only offered when OBSERVER_PINS is configured — a door that opens
            onto a locked room is worse than no door. */}
        {observerEnabled() && (
          <>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                margin: "20px 0 14px",
                color: "var(--fg-faint)",
                fontSize: 11,
              }}
            >
              <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
              or
              <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
            </div>
            <a href="/observer" className="btn" style={{ display: "block", textAlign: "center" }}>
              Observer mode
            </a>
            <p style={{ color: "var(--fg-faint)", fontSize: 11, marginTop: 10 }}>
              View a team&rsquo;s boards with a PIN. Read-only.
            </p>
          </>
        )}
      </div>
    </main>
  );
}
