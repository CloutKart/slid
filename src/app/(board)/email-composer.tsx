"use client";

import { useEffect, useRef, useState } from "react";
import type { AttachmentPreview, Contact, Draft, DraftTone } from "@/lib/types";
import { countdownTo, followUpDraftLocked, followUpLockMessage } from "@/lib/followup";
import { checkSpamRisk, checkTemplated } from "@/lib/guardrail";
import type { VolumeStatus } from "@/lib/deliverability";
import { mdToHtml } from "@/lib/markdown";
import { toast } from "./toast";
import { useEscape } from "./use-escape";
import styles from "./board.module.css";

// The card's right-hand block: take an AI draft, edit it, attach files, and send
// it for real from the user's connected Gmail. Nothing sends without this click.
// Files upload straight to Supabase via a signed URL, so a 20 MB deck never has
// to squeeze through a serverless function.

const MAX_BYTES = 25 * 1024 * 1024;

/** A staged file, plus a blob URL for files picked in THIS session (instant
 *  thumbnail, no round-trip). Files loaded on card open use the signed URL. */
type StagedFile = AttachmentPreview & { localUrl?: string };

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const isImage = (mime: string) => mime.startsWith("image/");

/** A short badge for non-image files: PDF, DOC, XLS, ZIP… */
function fileKind(filename: string, mime: string): string {
  if (mime.includes("pdf")) return "PDF";
  if (mime.includes("word") || /\.docx?$/i.test(filename)) return "DOC";
  if (mime.includes("sheet") || mime.includes("excel") || /\.xlsx?$/i.test(filename)) return "XLS";
  if (mime.includes("presentation") || /\.pptx?$/i.test(filename)) return "PPT";
  if (mime.includes("zip") || /\.(zip|rar|7z)$/i.test(filename)) return "ZIP";
  if (mime.startsWith("video/")) return "VID";
  if (mime.startsWith("text/")) return "TXT";
  const ext = filename.split(".").pop();
  return ext && ext.length <= 4 ? ext.toUpperCase() : "FILE";
}

export default function EmailComposer({
  contact,
  canWrite,
  ownerFirst,
  now,
  lastSent,
  followUpMode,
  onSent,
}: {
  contact: Contact;
  canWrite: boolean;
  /** First name of the board's owner when observing, else null for "you". */
  ownerFirst: string | null;
  /** Shared clock — keeps the "sent 2h ago" label pure + in sync with the board. */
  now: number;
  /** Most recent `sent` touch, so reopening the card tells you you've already emailed. */
  lastSent: { at: string; body: string | null } | null;
  /** They haven't replied — so the AI writes a follow-up, not a reply. */
  followUpMode: boolean;
  onSent: (c: Contact) => void;
}) {
  const isReply = !!contact.gmail_thread_id;
  // Reached-out cards get one follow-up email per cadence period, not one per
  // click — drafting the day you sent the first message is premature. Replied
  // / In-talks cards are never gated (see followUpDraftLocked).
  const draftLocked = followUpDraftLocked(contact, now);
  const [to, setTo] = useState(contact.email ?? "");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [tone, setTone] = useState<DraftTone | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [aiEnabled, setAiEnabled] = useState(false);
  const [files, setFiles] = useState<StagedFile[]>([]);
  const [uploading, setUploading] = useState<string[]>([]);
  const [lightbox, setLightbox] = useState<StagedFile | null>(null);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState<"send" | "draft" | "refine" | "subject" | null>(null);
  const [refineInput, setRefineInput] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Sending volume through this mailbox in the last 24h, including whatever
  // Instantly put through it. Advisory: never gates the Send button.
  const [volume, setVolume] = useState<VolumeStatus | null>(null);
  // Esc closes the image lightbox before the card itself (layer stack).
  useEscape(!!lightbox, () => setLightbox(null));
  const fileRef = useRef<HTMLInputElement>(null);
  const seeded = useRef(false);
  // The seed-fetch effect below only fires on contact.id — i.e. once, at open
  // — so it wants draftLocked's value AT THAT MOMENT, not a live subscription
  // that would re-run the fetch every time the shared clock ticks. A ref reads
  // the current value without becoming a dependency, same pattern as filesRef.
  const draftLockedRef = useRef(draftLocked);
  useEffect(() => {
    draftLockedRef.current = draftLocked;
  }, [draftLocked]);
  // Mirror of `files` so the unmount cleanup can revoke blob URLs without
  // re-running (and prematurely revoking) on every upload.
  const filesRef = useRef<StagedFile[]>([]);
  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  // Release blob URLs when the card closes, so image previews don't leak memory.
  useEffect(
    () => () => {
      for (const f of filesRef.current) if (f.localUrl) URL.revokeObjectURL(f.localUrl);
    },
    [],
  );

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
        // Don't auto-fill the body from a stored draft while locked — that
        // would leak the "disabled" section's content in through the back door.
        if (list[0] && !seeded.current && !draftLockedRef.current) {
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

  // Only for a board you can write to — it describes YOUR mailbox, and the
  // route is own-mailbox-only anyway.
  useEffect(() => {
    if (!canWrite) return;
    let active = true;
    fetch("/api/deliverability")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (active && d?.connected && d.volume) setVolume(d.volume);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [canWrite]);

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
      if (!res.ok) {
        // Belt-and-suspenders: the button is hidden while locked, so this only
        // fires on a stale page or a stage change that happened mid-click.
        if (res.status === 409) return setError("no follow-up due yet — refresh the card");
        return setError("AI request failed");
      }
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
    // Running total — must accumulate as we go. Computing it once up front let a
    // multi-select of N individually-small files sail past the cap together.
    let staged = files.reduce((n, f) => n + Number(f.size_bytes), 0);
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
        // Preview instantly from the local file — no need to round-trip a signed URL.
        const localUrl = isImage(file.type) ? URL.createObjectURL(file) : undefined;
        staged += file.size;
        setFiles((f) => [...f, { ...attachment, previewUrl: null, localUrl }]);
      } finally {
        setUploading((u) => u.filter((n) => n !== file.name));
      }
    }
    if (fileRef.current) fileRef.current.value = "";
  }

  async function removeFile(a: StagedFile) {
    if (a.localUrl) URL.revokeObjectURL(a.localUrl);
    setFiles((f) => f.filter((x) => x.id !== a.id));
    setLightbox((l) => (l?.id === a.id ? null : l));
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
      toast(`sent to ${contact.name} ✓`);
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
      <p className={styles.colLabel}>communication</p>
      <p className="eyebrow" style={{ marginBottom: 8 }}>
        reply · {followUpMode ? (isReply ? "follow-up in thread" : "first email") : "in thread"}
      </p>

      {/* You've emailed this person before — say so plainly on reopen. */}
      {lastSent && (
        <div className={styles.sentBanner}>
          <span className={styles.sentTick}>✓</span>
          <div style={{ minWidth: 0 }}>
            <div>
              {ownerFirst ?? "you"} already emailed {contact.name.split(" ")[0]} ·{" "}
              {countdownTo(lastSent.at, now)}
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

      {!draftLocked && drafts.length > 0 && (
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

      <div className={styles.composeTabs}>
        <button
          className={!preview ? styles.toneActive : styles.toneTab}
          onClick={() => setPreview(false)}
        >
          write
        </button>
        <button
          className={preview ? styles.toneActive : styles.toneTab}
          onClick={() => setPreview(true)}
          title="How it will look in their inbox"
        >
          preview
        </button>
        <span style={{ flex: 1 }} />
        <span className={styles.attachSize}>**bold** · *italic* · 1. lists</span>
      </div>

      {preview ? (
        <div
          className={styles.composePreview}
          // Safe: mdToHtml escapes all input before inserting its own tags.
          dangerouslySetInnerHTML={{ __html: mdToHtml(body || "_Nothing to preview yet._") }}
        />
      ) : (
        <textarea
          className={`input ${styles.composeBody}`}
          placeholder="Write your email — or generate a draft below. **bold** and lists are rendered when sent."
          value={body}
          onChange={(e) => setBody(e.target.value)}
          disabled={!canWrite}
        />
      )}

      {canWrite && aiEnabled && !draftLocked && (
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
            {busy === "draft"
              ? "…"
              : drafts.length
                ? "regenerate"
                : followUpMode
                  ? "draft follow-up"
                  : "draft reply"}
          </button>
        </div>
      )}

      {/* In place of the draft controls while the cadence hasn't elapsed yet —
          writing and sending by hand is still fully available above; only the
          AI-generated nudge is held back. */}
      {canWrite && aiEnabled && draftLocked && (
        <div className={styles.aiNote} style={{ marginTop: 6 }}>
          {followUpLockMessage(contact, now)}
        </div>
      )}

      {/* Two different questions, deliberately separate chips: does it read like
          a human wrote it (templated), and will a filter bin it (spam risk). A
          message can be warm and personal and still trip every filter there is. */}
      {body.trim().length > 40 && !preview && (
        <div style={{ marginTop: 6, display: "flex", gap: 6, flexWrap: "wrap" }}>
          {(() => {
            const w = checkTemplated(body);
            return w.tooTemplated ? (
              <span className={styles.chipAccent} title={w.reasons.join("; ")}>
                too templated — {w.reasons[0]}
              </span>
            ) : (
              <span className={styles.chip}>reads specific ✓</span>
            );
          })()}
          {(() => {
            const risk = checkSpamRisk({
              subject,
              body,
              attachmentCount: files.length,
              isFirstTouch: !isReply,
            });
            if (risk.level === "clean") return <span className={styles.chip}>spam risk low ✓</span>;
            return (
              <span
                className={risk.level === "risky" ? styles.chipAccent : styles.chip}
                title={risk.reasons.join("; ")}
              >
                spam risk {risk.level === "risky" ? "high" : "medium"} — {risk.reasons[0]}
              </span>
            );
          })()}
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
          <div className={styles.attachGrid}>
            {files.map((f) => {
              const src = f.localUrl ?? f.previewUrl;
              const image = isImage(f.mime_type) && !!src;
              return (
                <div key={f.id} className={styles.attachTile}>
                  <button
                    className={styles.attachThumb}
                    title={image ? "Preview" : "Open"}
                    onClick={() => {
                      if (image) setLightbox(f);
                      else if (f.previewUrl) window.open(f.previewUrl, "_blank", "noreferrer");
                    }}
                    disabled={!image && !f.previewUrl}
                  >
                    {image ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={src!} alt={f.filename} className={styles.attachImg} />
                    ) : (
                      <span className={styles.attachKind}>{fileKind(f.filename, f.mime_type)}</span>
                    )}
                  </button>
                  <div className={styles.attachInfo}>
                    <span className={styles.attachName} title={f.filename}>
                      {f.filename}
                    </span>
                    <span className={styles.attachSize}>{humanSize(Number(f.size_bytes))}</span>
                  </div>
                  {canWrite && (
                    <button className={styles.attachRemove} onClick={() => removeFile(f)} aria-label="Remove">
                      ×
                    </button>
                  )}
                </div>
              );
            })}
            {uploading.map((n) => (
              <div key={n} className={styles.attachTile} style={{ opacity: 0.55 }}>
                <span className={styles.attachThumb}>
                  <span className={styles.attachKind}>…</span>
                </span>
                <div className={styles.attachInfo}>
                  <span className={styles.attachName}>{n}</span>
                  <span className={styles.attachSize}>uploading…</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Full-size preview */}
      {lightbox && (lightbox.localUrl ?? lightbox.previewUrl) && (
        <>
          <div className={styles.overlay} onClick={() => setLightbox(null)} style={{ zIndex: 80 }} />
          <div className={styles.lightbox} onClick={() => setLightbox(null)}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={(lightbox.localUrl ?? lightbox.previewUrl)!}
              alt={lightbox.filename}
              className={styles.lightboxImg}
              onClick={(e) => e.stopPropagation()}
            />
            <span className={styles.lightboxName}>
              {lightbox.filename} · {humanSize(Number(lightbox.size_bytes))}
            </span>
          </div>
        </>
      )}

      {/* This address previously bounced. A hard bounce means it no longer
          exists — mailing it again does nothing but damage the sending domain,
          which is the whole reason it's flagged here rather than silently. */}
      {canWrite && contact.email_status === "hard_bounce" && (
        <div className={styles.chipAccent} style={{ marginTop: 8, display: "block", padding: "6px 8px" }}>
          this address bounced permanently — it no longer exists. Sending again only hurts your domain
          reputation; find another address instead.
        </div>
      )}
      {canWrite && contact.email_status === "soft_bounce" && (
        <div className={styles.aiNote} style={{ marginTop: 8 }}>
          last delivery here was deferred (full mailbox or a temporary block) — worth a retry, but
          keep an eye on it
        </div>
      )}

      {error && (
        <div className={styles.chipAccent} style={{ marginTop: 8, display: "block", padding: "6px 8px" }}>
          {error}
        </div>
      )}

      {/* Total volume through this mailbox, Instantly's included. Advisory: the
          Send button stays enabled at any number. */}
      {canWrite && volume && volume.level !== "ok" && (
        <div
          className={volume.level === "over" ? styles.chipAccent : styles.aiNote}
          style={{ marginTop: 8, display: "block", padding: "6px 8px" }}
        >
          {volume.label}
          {volume.level === "over" && " — every extra send while the domain is young costs reputation"}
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
