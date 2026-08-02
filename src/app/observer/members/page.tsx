import { redirect } from "next/navigation";
import { getAppSession } from "@/lib/session";
import { listTeam } from "@/lib/queries";
import { orgLabel, titleFor } from "@/lib/org";
import { signOut } from "@/lib/auth";
import styles from "../observer.module.css";

/**
 * Whose board to look at.
 *
 * The roster comes from listTeam(), which scopes an observer to its own org —
 * and that scoping matters here rather than at the RLS layer, because this page
 * shows names and email addresses, which policies on the pipeline tables would
 * never have protected.
 */
export default async function ObserverMembersPage() {
  const session = await getAppSession();
  if (!session) redirect("/observer");
  if (session.role !== "observer") redirect("/");

  const team = await listTeam(session);
  const label = orgLabel(null, session.org) ?? session.org ?? "team";

  async function leave() {
    "use server";
    await signOut({ redirectTo: "/signin" });
  }

  return (
    <main style={{ minHeight: "100dvh", display: "grid", placeItems: "center", padding: 24 }}>
      <div
        style={{
          width: "min(420px, 100%)",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius)",
          padding: 24,
          background: "var(--panel)",
        }}
      >
        <p className="eyebrow" style={{ marginBottom: 8 }}>
          observing · {label}
        </p>
        <h1 style={{ fontSize: 22, margin: "0 0 4px", letterSpacing: "-0.02em", fontWeight: 600 }}>
          Whose board?
        </h1>
        <p style={{ color: "var(--fg-dim)", margin: "0 0 18px", fontSize: 13 }}>
          Everything is read-only — you can look at anything and change nothing.
        </p>

        {team.length === 0 ? (
          <p style={{ color: "var(--fg-faint)", fontSize: 12 }}>
            Nobody from {label} has signed in yet, so there are no boards to show.
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column" }}>
            {team.map((m, i) => (
              <a
                key={m.id}
                href={`/?owner=${m.id}`}
                className={styles.memberRow}
                // Staggered so the list assembles rather than blinking in. Capped
                // at four so a long roster never keeps you waiting.
                style={{ animationDelay: `${Math.min(i, 4) * 45}ms` }}
              >
                <div className={styles.memberName}>
                  {m.name ?? m.email}
                  {titleFor(m.email, m.role) && (
                    <span className={styles.memberTitle}> · {titleFor(m.email, m.role)}</span>
                  )}
                </div>
                <div className={styles.memberMail}>{m.email}</div>
                <span className={styles.memberGo} aria-hidden>
                  →
                </span>
              </a>
            ))}
          </div>
        )}

        <form action={leave} style={{ marginTop: 18 }}>
          <button type="submit" className="btn" style={{ width: "100%" }}>
            leave observer mode
          </button>
        </form>
      </div>
    </main>
  );
}
