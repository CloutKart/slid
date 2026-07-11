"use client";

import { useEffect, useState } from "react";
import type { Template } from "@/lib/types";
import { checkTemplated } from "@/lib/guardrail";
import { useEscape } from "./use-escape";
import styles from "./board.module.css";

function Warning({ text }: { text: string }) {
  const w = checkTemplated(text);
  if (!w.tooTemplated) return <span className={styles.chip}>reads specific ✓</span>;
  return (
    <span className={styles.chipAccent} title={w.reasons.join("; ")}>
      too templated — {w.reasons[0]}
    </span>
  );
}

export default function TemplatesModal({
  onClose,
  onInsert,
  initialBody = "",
}: {
  onClose: () => void;
  onInsert: (body: string) => void;
  initialBody?: string;
}) {
  useEscape(true, onClose);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [name, setName] = useState("");
  const [body, setBody] = useState(initialBody);

  useEffect(() => {
    fetch("/api/templates")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setTemplates(d.templates ?? []))
      .catch(() => {});
  }, []);

  async function save() {
    if (!name.trim() || !body.trim()) return;
    const res = await fetch("/api/templates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: name.trim(), body: body.trim() }),
    });
    if (res.ok) {
      const { template } = await res.json();
      setTemplates((t) => [template, ...t]);
      setName("");
      setBody("");
    }
  }

  async function remove(id: string) {
    await fetch(`/api/templates?id=${id}`, { method: "DELETE" });
    setTemplates((t) => t.filter((x) => x.id !== id));
  }

  return (
    <div className={styles.modal} onClick={onClose}>
      <div className={styles.modalCard} onClick={(e) => e.stopPropagation()} style={{ width: "min(560px, 100%)" }}>
        <p className="eyebrow" style={{ marginBottom: 12 }}>
          templates
        </p>

        <div className={styles.templateList}>
          {templates.length === 0 && <div className={styles.cardMeta}>No templates yet.</div>}
          {templates.map((t) => (
            <div key={t.id} className={styles.templateItem}>
              <div className={styles.templateHead}>
                <span className={styles.cardName}>{t.name}</span>
                <Warning text={t.body} />
                <span style={{ flex: 1 }} />
                <button className="btn" onClick={() => { onInsert(t.body); onClose(); }}>
                  insert
                </button>
                <button className="btn" onClick={() => remove(t.id)}>
                  ✕
                </button>
              </div>
              <div className={styles.cardMeta}>{t.body}</div>
            </div>
          ))}
        </div>

        <p className="eyebrow" style={{ margin: "16px 0 6px" }}>
          save a template
        </p>
        <input className="input" placeholder="Template name" value={name} onChange={(e) => setName(e.target.value)} />
        <textarea
          className="input"
          rows={4}
          style={{ marginTop: 8 }}
          placeholder="Message body…"
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
        <div className={styles.actionRow} style={{ marginTop: 6, alignItems: "center" }}>
          {body.trim() && <Warning text={body} />}
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={onClose}>
            done
          </button>
          <button className="btn btn--primary" disabled={!name.trim() || !body.trim()} onClick={save}>
            save
          </button>
        </div>
      </div>
    </div>
  );
}
