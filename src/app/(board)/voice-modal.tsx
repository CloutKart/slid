"use client";

import { useEffect, useState } from "react";
import { useEscape } from "./use-escape";
import styles from "./board.module.css";

// "Your voice" — the single biggest lever on drafts not reading like a robot.
// Paste a couple of emails you've actually written and the model mirrors your
// register, sentence length and sign-off instead of defaulting to LLM-house-style.

export default function VoiceModal({ onClose }: { onClose: () => void }) {
  useEscape(true, onClose);
  const [signoff, setSignoff] = useState("");
  const [samples, setSamples] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    fetch("/api/voice")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d?.voice) return;
        setSignoff(d.voice.signoff ?? "");
        setSamples(d.voice.samples ?? "");
      })
      .catch(() => {});
  }, []);

  async function save() {
    setBusy(true);
    try {
      const res = await fetch("/api/voice", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signoff: signoff.trim() || null, samples: samples.trim() || null }),
      });
      if (res.ok) {
        setSaved(true);
        setTimeout(() => setSaved(false), 1500);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.modal} onClick={onClose}>
      <div className={styles.modalCard} onClick={(e) => e.stopPropagation()} style={{ width: "min(620px, 100%)" }}>
        <p className="eyebrow" style={{ marginBottom: 8 }}>
          your voice
        </p>
        <p style={{ color: "var(--fg-dim)", fontSize: 12, marginTop: 0, marginBottom: 16 }}>
          Drafts are written to sound like <em>you</em>, not like a language model. Paste one or two
          emails you&apos;ve actually sent — the model mirrors your phrasing and register rather than
          inventing its own.
        </p>

        <div className={styles.field}>
          <label className={styles.label}>How you sign off</label>
          <input
            className="input"
            placeholder="Shivam — or “Cheers, Shivam”"
            value={signoff}
            onChange={(e) => setSignoff(e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.label}>A couple of emails you&apos;ve really written</label>
          <textarea
            className="input"
            rows={12}
            placeholder={
              "Paste 1–3 real emails, separated by a blank line.\n\n" +
              "Don't polish them — the point is to capture how you actually write:\n" +
              "how long your sentences run, whether you use contractions, how blunt\n" +
              "you are, how you open and close."
            }
            value={samples}
            onChange={(e) => setSamples(e.target.value)}
          />
        </div>

        <div className={styles.actionRow} style={{ marginTop: 8, alignItems: "center", justifyContent: "flex-end" }}>
          {saved && (
            <span className={styles.cardMeta} style={{ marginBottom: 0 }}>
              saved ✓
            </span>
          )}
          <button className="btn" onClick={onClose}>
            done
          </button>
          <button className="btn btn--primary" disabled={busy} onClick={save}>
            {busy ? "saving…" : "save"}
          </button>
        </div>
      </div>
    </div>
  );
}
