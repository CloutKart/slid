"use client";

import { useState } from "react";
import { toast } from "./toast";
import { useEscape } from "./use-escape";
import styles from "./board.module.css";

export default function ImportModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: () => void;
}) {
  useEscape(true, onClose);
  const [csv, setCsv] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ created: number; skipped: number; errors: string[] } | null>(null);

  async function run() {
    if (!csv.trim() || busy) return;
    setBusy(true);
    try {
      const res = await fetch("/api/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ csv }),
      });
      if (res.ok) {
        const d = await res.json();
        setResult(d);
        if (d.created > 0) {
          onImported();
          toast(`imported ${d.created} lead${d.created === 1 ? "" : "s"} ✓`);
        }
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.modal} onClick={onClose}>
      <div className={styles.modalCard} onClick={(e) => e.stopPropagation()} style={{ width: "min(560px, 100%)" }}>
        <p className="eyebrow" style={{ marginBottom: 12 }}>
          import — csv / sales navigator
        </p>
        <p style={{ color: "var(--fg-dim)", fontSize: 12, marginTop: 0 }}>
          Paste a CSV with a header row. Recognized columns: name (or first/last),
          company, title, email, linkedin url, channel, note.
        </p>
        <input
          type="file"
          accept=".csv,text/csv"
          style={{ marginBottom: 10, color: "var(--fg-dim)", fontSize: 12 }}
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (f) setCsv(await f.text());
          }}
        />
        <textarea
          className="input"
          rows={8}
          placeholder="name,company,title,email&#10;Lucas Meyer,Nordic Studio,Founder,lucas@nordicstudio.co"
          value={csv}
          onChange={(e) => setCsv(e.target.value)}
        />
        {result && (
          <p style={{ fontSize: 12, marginTop: 8, color: "var(--fg)" }}>
            Imported <b>{result.created}</b> · skipped {result.skipped}
            {result.errors.length > 0 && <span style={{ color: "var(--accent)" }}> · {result.errors.length} errors</span>}
          </p>
        )}
        <div className={styles.actionRow} style={{ marginTop: 12, justifyContent: "flex-end" }}>
          <button className="btn" onClick={onClose}>
            {result ? "done" : "cancel"}
          </button>
          <button className="btn btn--primary" disabled={busy || !csv.trim()} onClick={run}>
            {busy ? "importing…" : "import"}
          </button>
        </div>
      </div>
    </div>
  );
}
