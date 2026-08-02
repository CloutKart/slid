"use client";

import { useState, useTransition } from "react";
import styles from "./observer.module.css";

type Org = { domain: string; label: string };

/**
 * Two steps: pick a team, then type its PIN.
 *
 * Holds no secret of its own — the PIN is posted to a server action and checked
 * there. What it does hold is the message that comes back, which is deliberately
 * specific about being locked out and deliberately vague about everything else.
 */
export default function ObserverForm({
  orgs,
  attempt,
}: {
  orgs: Org[];
  attempt: (org: string, pin: string) => Promise<{ error: string }>;
}) {
  const [org, setOrg] = useState<Org | null>(orgs.length === 1 ? orgs[0] : null);
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [pending, start] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!org || pin.length < 4 || pending) return;
    setError("");
    start(async () => {
      const res = await attempt(org.domain, pin);
      if (res?.error) {
        setError(res.error);
        setPin("");
      }
    });
  }

  return (
    <main style={{ minHeight: "100dvh", display: "grid", placeItems: "center", padding: 24 }}>
      <div
        style={{
          width: "min(360px, 100%)",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius)",
          padding: 28,
          background: "var(--panel)",
        }}
      >
        <p className="eyebrow" style={{ marginBottom: 8 }}>
          observer mode
        </p>
        <h1 style={{ fontSize: 22, margin: "0 0 6px", letterSpacing: "-0.02em", fontWeight: 600 }}>
          {org ? org.label : "Which team?"}
        </h1>
        <p style={{ color: "var(--fg-dim)", margin: "0 0 22px", fontSize: 13 }}>
          {org
            ? "Enter the team PIN. You'll be able to read every board, and change nothing."
            : "Pick a team, then enter its PIN."}
        </p>

        {!org && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {orgs.map((o) => (
              <button key={o.domain} className={styles.orgBtn} onClick={() => setOrg(o)}>
                {o.label}
                {/* The domain, always — two orgs can share a label, and picking
                    the wrong one leads to a correct PIN opening an empty list. */}
                {o.label !== o.domain && <span className={styles.orgDomain}>· {o.domain}</span>}
                <span className={styles.orgGo} aria-hidden>
                  →
                </span>
              </button>
            ))}
          </div>
        )}

        {org && (
          <form onSubmit={submit}>
            <input
              className="input"
              // A numeric keypad on a phone, and no autofill: a shared team PIN
              // is not a password anyone should be storing in their browser.
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              autoFocus
              maxLength={8}
              placeholder="PIN"
              aria-label={`${org.label} PIN`}
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
              style={{ textAlign: "center", letterSpacing: "0.4em", fontSize: 20, padding: "12px 10px" }}
            />
            {error && (
              <p style={{ color: "var(--accent)", fontSize: 12, margin: "10px 0 0" }} role="alert">
                {error}
              </p>
            )}
            <button
              type="submit"
              className="btn btn--primary"
              disabled={pin.length < 4 || pending}
              style={{ width: "100%", marginTop: 14 }}
            >
              {pending ? "checking…" : "View boards"}
            </button>
          </form>
        )}

        <div style={{ display: "flex", gap: 14, marginTop: 18 }}>
          {org && orgs.length > 1 && (
            <button
              onClick={() => {
                setOrg(null);
                setPin("");
                setError("");
              }}
              style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "var(--fg-faint)", fontSize: 11 }}
            >
              ← another team
            </button>
          )}
          <a href="/signin" style={{ color: "var(--fg-faint)", fontSize: 11, marginLeft: "auto" }}>
            sign in instead
          </a>
        </div>
      </div>
    </main>
  );
}
