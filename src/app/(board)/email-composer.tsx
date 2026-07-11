"use client";

import { useEffect, useRef, useState } from "react";
import type { Attachment, Contact, Draft, DraftTone } from "@/lib/types";
import { countdownTo } from "@/lib/followup";
import styles from "./board.module.css";

// The card's right-hand block: take an AI draft, edit it, attach files, and send
// it for real from the user's connected Gmail. Nothing sends without this click.
// Files upload straight to Supabase via a signed URL, so a 20 MB deck never has
// to squeeze through a serverless function.

const MAX_BYTES = 25 * 1024 * 1024;

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export default function EmailComposer({
  contact,
  canWrite,
  now,
  lastSent,
  onSent,
}: {
  contact: Contact;
  canWrite: boolean;
  /** Shared clock — keeps the "sent 2h ago" label pure + in sync with the board. */
  now: number;
  /** Most recent `sent` touch, so reopening the card tells you you've already emailed. */
  lastSent: { at: string; body: string | null } | null;
  onSent: (c: Contact) => void;
}) {
  const isReply = !!contact.gmail_thread_id;
  const [to, setTo] = useState(contact.email ?? "");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [tone, setTone] = useState<DraftTone | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [aiEnabled, setAiEnabled] = useState(false);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState<string[]>([]);
  const [busy, setBusy] = useState<"send" | "draft" | "refine" | "subject" | null>(null);
  const [refineInput, setRefineInput] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const seeded = useRef(false);

  // Pull the stored AI drafts and seed the body with the first one.
  useEffect(() => {
    let active = true;
    fetch(`/api/ai?contactId=${contact.id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!active || !d) return;
        setAiEnabled(!!d.aiEnabled);
        const list: Draft[] = d.ai?.drafts ?? [];
        setDrafts(list);
        if (list[0] && !seeded.current) {
          seeded.current = true;
          setTone(list[0].tone);
          setBody(list[0].text);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [contact.id]);

  useEffect(() => {
    let active = true;
    fetch(`/api/attachments?contactId=${contact.id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (active && d) setFiles(d.attachments ?? []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [contact.id]);

  async function aiAction(action: "draft" | "refine") {
    setBusy(action);
    setError(null);
    try {
      const res = await fetch("/api/ai", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          contactId: contact.id,
          ...(action === "refine" ? { draft: body, instruction: refineInput.trim(), ...(tone ? { tone } : {}) } : {}),
        }),
      });
      if (!res.ok) return setError("AI request failed");
      const d = await res.json();
      if (action === "refine" && d.draft) {
        setBody(d.draft.text);
        setTone(d.draft.tone);
        setRefineInput("");
        if (d.drafts) setDrafts(d.drafts);
      } else if (d.drafts?.length) {
        setDrafts(d.drafts);
        setTone(d.drafts[0].tone);
        setBody(d.drafts[0].text);
      }
    } finally {
      setBusy(null);
    }
  }

  /** Ask the model for a subject line based on what's actually in the body. */
  async function suggestSubject() {
    setBusy("subject");
    setError(null);
    try {
      const res = await fetch("/api/ai", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "subject", contactId: contact.id, draft: body }),
      });
      if (!res.ok) return setError("Could not suggest a subject.");
      const d = await res.json();
      if (d.subject) setSubject(d.subject);
    } finally {
      setBusy(null);
    }
  }

  async function addFiles(list: FileList | null) {
    if (!list?.length) return;
    setError(null);
    const staged = files.reduce((n, f) => n + Number(f.size_bytes), 0);
    for (const file of Array.from(list)) {
      if (staged + file.size > MAX_BYTES) {
        setError(`"${file.name}" would push this email past ${humanSize(MAX_BYTES)}.`);
        continue;
      }
      setUploading((u) => [...u, file.name]);
      try {
        // 1) reserve a row + get a signed URL, 2) PUT the bytes straight to Supabase
        const res = await fetch("/api/attachments", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            contactId: contact.id,
            filename: file.name,
            mimeType: file.type || "application/octet-stream",
            size: file.size,
          }),
        });
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          setError(d.error === "storage_not_configured" ? "File storage isn't configured." : "Upload failed.");
          continue;
        }
        const { attachment, uploadUrl } = await res.json();
        const put = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "content-type": file.type || "application/octet-stream" },
          body: file,
        });
        if (!put.ok) {
          await fetch(`/api/attachments?id=${attachment.id}`, { method: "DELETE" });
          setError(`Could not upload "${file.name}".`);
          continue;
        }
        setFiles((f) => [...f, attachment]);
      } finally {
        setUploading((u) => u.filter((n) => n !== file.name));
      }
    }
    if (fileRef.current) fileRef.current.value = "";
  }

  async function removeFile(a: Attachment) {
    setFiles((f) => f.filter((x) => x.id !== a.id));
    await fetch(`/api/attachments?id=${a.id}`, { method: "DELETE" }).catch(() => {});
  }

  async function send() {
    if (!to.trim() || !body.trim()) return;
    setBusy("send");
    setError(null);
    setStatus(null);
    try {
      const res = await fetch("/api/email/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contactId: contact.id,
          to: to.trim(),
          subject: subject.trim(),
          body,
          attachmentIds: files.map((f) => f.id),
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          d.error === "reconnect_required"
            ? "Gmail needs reconnecting to allow sending — sign out and back in."
            : d.error === "not_connected"
              ? "Connect Gmail first."
              : String(d.detail ?? d.error ?? "Send failed").slice(0, 200),
        );
        return;
      }
      setStatus(isReply ? "Replied ✓" : "Sent ✓");
      setBody("");
      setSubject("");
      setFiles([]);
      seeded.current = false;
      if (d.contact) onSent(d.contact);
    } finally {
      setBusy(null);
    }
  }

  if (!contact.email) {
    return (
      <div className={styles.compose}>
        <p className="eyebrow">compose</p>
        <div className={styles.aiNote}>
          No email on this card — add one to send from slid. (LinkedIn threads stay copy-paste.)
        </div>
      </div>
    );
  }

  const totalBytes = files.reduce((n, f) => n + Number(f.size_bytes), 0);

  return (
    <div className={styles.compose}>
      <p className="eyebrow" style={{ marginBottom: 8 }}>
        compose · {isReply ? "reply in thread" : "new email"}
      </p>

      {/* You've emailed this person before — say so plainly on reopen. */}
      {lastSent && (
        <div className={styles.sentBanner}>
          <span className={styles.sentTick}>✓</span>
          <div style={{ minWidth: 0 }}>
            <div>
              you already emailed {contact.name.split(" ")[0]} · {countdownTo(lastSent.at, now)}
            </div>
            {lastSent.body && <div className={styles.sentPreview}>{lastSent.body.slice(0, 90)}</div>}
          </div>
        </div>
      )}

      <div className={styles.composeField}>
        <span className={styles.followupLabel}>to</span>
        <input className="input" value={to} onChange={(e) => setTo(e.target.value)} disabled={!canWrite} />
      </div>
      <div className={styles.composeField}>
        <span className={styles.followupLabel}>subj</span>
        <input
          className="input"
          placeholder={isReply ? "Re: (keeps the thread's subject)" : "Subject"}
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          disabled={!canWrite}
        />
        {canWrite && aiEnabled && (
          <button
            className="btn"
            style={{ flex: "none" }}
            disabled={busy === "subject"}
            onClick={suggestSubject}
            title="Suggest a subject line from the email body"
          >
            {busy === "subject" ? "…" : "suggest"}
          </button>
        )}
      </div>

      {drafts.length > 0 && (
        <div className={styles.toneTabs} style={{ marginTop: 8 }}>
          {drafts.map((d) => (
            <button
              key={d.tone}
              className={tone === d.tone ? styles.toneActive : styles.toneTab}
              onClick={() => {
                setTone(d.tone);
                setBody(d.text);
              }}
            >
              {d.tone}
              {d.confidence != null && (
                <span style={{ marginLeft: 5, opacity: d.confidence < 0.5 ? 1 : 0.55 }}>
                  {Math.round(d.confidence * 100)}%
                </span>
              )}
            </button>
          ))}
        </div>
      )}

      <textarea
        className={`input ${styles.composeBody}`}
        style={{ marginTop: 6 }}
        placeholder="Write your email — or generate a draft below."
        value={body}
        onChange={(e) => setBody(e.target.value)}
        disabled={!canWrite}
      />

      {canWrite && aiEnabled && (
        <div className={styles.actionRow} style={{ marginTop: 6 }}>
          <input
            className="input"
            style={{ flex: 1, minWidth: 0 }}
            placeholder="refine: “shorter”, “mention pricing”…"
            value={refineInput}
            onChange={(e) => setRefineInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && refineInput.trim() && body.trim() && aiAction("refine")}
          />
          <button
            className="btn"
            disabled={!refineInput.trim() || !body.trim() || busy === "refine"}
            onClick={() => aiAction("refine")}
          >
            {busy === "refine" ? "…" : "refine"}
          </button>
          <button className="btn" disabled={busy === "draft"} onClick={() => aiAction("draft")}>
            {busy === "draft" ? "…" : drafts.length ? "regenerate" : "draft"}
          </button>
        </div>
      )}

      {/* Attachments */}
      <div className={styles.attachBlock}>
        <div className={styles.actionRow}>
          <button className="btn" disabled={!canWrite} onClick={() => fileRef.current?.click()}>
            attach files
          </button>
          {totalBytes > 0 && (
            <span className={styles.cardMeta} style={{ marginBottom: 0 }}>
              {files.length} file{files.length === 1 ? "" : "s"} · {humanSize(totalBytes)}
            </span>
          )}
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => addFiles(e.target.files)}
          />
        </div>
        {(files.length > 0 || uploading.length > 0) && (
          <div className={styles.attachList}>
            {files.map((f) => (
              <span key={f.id} className={styles.attachChip} title={`${f.filename} · ${humanSize(Number(f.size_bytes))}`}>
                {f.filename}
                <span className={styles.attachSize}>{humanSize(Number(f.size_bytes))}</span>
                {canWrite && (
                  <button className={styles.tagX} onClick={() => removeFile(f)} aria-label="Remove">
                    ×
                  </button>
                )}
              </span>
            ))}
            {uploading.map((n) => (
              <span key={n} className={styles.attachChip} style={{ opacity: 0.6 }}>
                {n} <span className={styles.attachSize}>uploading…</span>
              </span>
            ))}
          </div>
        )}
      </div>

      {error && (
        <div className={styles.chipAccent} style={{ marginTop: 8, display: "block", padding: "6px 8px" }}>
          {error}
        </div>
      )}

      <div className={styles.actionRow} style={{ marginTop: 10, alignItems: "center" }}>
        {canWrite && (
          <button
            className="btn btn--primary"
            disabled={!to.trim() || !body.trim() || busy === "send" || uploading.length > 0}
            onClick={send}
          >
            {busy === "send" ? "sending…" : isReply ? "send reply" : "send email"}
          </button>
        )}
        {status && (
          <span className={styles.cardMeta} style={{ marginBottom: 0 }}>
            {status}
          </span>
        )}
      </div>
    </div>
  );
}
