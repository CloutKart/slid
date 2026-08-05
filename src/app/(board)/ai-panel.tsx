"use client";

import { useEffect, useState } from "react";
import type { Contact, ContactAI, Draft, DraftTone, Stage, Task } from "@/lib/types";
import { countdownTo, followUpDraftLocked, followUpLockMessage, localFromProposed } from "@/lib/followup";
import { CalendarPicker } from "./calendar-popup";
import styles from "./board.module.css";

const STAGE_LABEL: Record<Stage, string> = {
  queued: "Queued",
  contacted: "Reached out",
  replied: "Replied",
  meeting: "In talks",
  won: "Closed",
};

const STAGE_COLOR: Record<Stage, string> = {
  queued: "var(--stage-queued)",
  contacted: "var(--stage-contacted)",
  replied: "var(--stage-replied)",
  meeting: "var(--stage-meeting)",
  won: "var(--stage-won)",
};

/**
 * Turn a `<input type="date">` value into an absolute instant at 17:00 the
 * user's LOCAL time — the same convention `parseDuePhrase` uses for the
 * `/promise … by friday` fast-command. Sending the bare "YYYY-MM-DD" instead
 * let the server parse it in ITS zone (UTC on Vercel), so a promise due at 5pm
 * showed up on the wrong day for anyone east of Greenwich.
 */
function dueFromDateInput(value: string): string | null {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 17, 0, 0, 0);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

async function post(body: Record<string, unknown>) {
  const res = await fetch("/api/ai", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.ok ? res.json() : null;
}

export default function AIPanel({
  contact,
  canWrite,
  ownerFirst,
  autoMove,
  now,
  hideDrafts = false,
  acceptingStage = null,
  onAcceptStage,
  onContactUpdate,
}: {
  contact: Contact;
  canWrite: boolean;
  /** First name of the board's owner when observing, else null for "you". */
  ownerFirst: string | null;
  /** True when slid applies suggestions itself. A suggestion still showing here
   *  while it is on is one auto-move deliberately declined to make. */
  autoMove: boolean;
  now: number;
  /** True when the email composer owns drafting — avoids two draft editors. */
  hideDrafts?: boolean;
  /** Stage being accepted — drives the suggestion pulse before the card flies home. */
  acceptingStage?: Stage | null;
  onAcceptStage: (stage: Stage) => void;
  onContactUpdate: (c: Contact) => void;
}) {
  const [ai, setAi] = useState<ContactAI | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [calError, setCalError] = useState<string | null>(null);
  const [tone, setTone] = useState<DraftTone | null>(null);
  const [draftText, setDraftText] = useState("");
  const [refineInput, setRefineInput] = useState("");
  const [newTask, setNewTask] = useState("");
  const [newDue, setNewDue] = useState("");
  const [notes, setNotes] = useState("");
  const [copied, setCopied] = useState(false);
  const [dismissMove, setDismissMove] = useState(false);
  const [showPicker, setShowPicker] = useState(false);

  useEffect(() => {
    let active = true;
    fetch(`/api/ai?contactId=${contact.id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!active || !d) return;
        setAi(d.ai);
        setTasks(d.tasks ?? []);
        setEnabled(!!d.aiEnabled);
        const first: Draft | undefined = d.ai?.drafts?.[0];
        if (first) {
          setTone(first.tone);
          setDraftText(first.text);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [contact.id]);

  async function run(action: string) {
    setBusy(action);
    try {
      const d = await post({ action, contactId: contact.id });
      if (!d) return;
      if (action === "draft" && d.drafts) {
        setAi((a) => ({ ...(a ?? emptyAI(contact.id)), drafts: d.drafts }));
        if (d.drafts[0]) {
          setTone(d.drafts[0].tone);
          setDraftText(d.drafts[0].text);
        }
      } else if (action === "analyze" && d.analysis) {
        // One call returned everything; tasks + digest were persisted
        // server-side, so re-fetch the stored state for the full picture.
        const r = await fetch(`/api/ai?contactId=${contact.id}`).then((x) => x.json());
        setTasks(r.tasks ?? []);
        setAi(r.ai);
        setDismissMove(false);
        if (d.analysis.digest) onContactUpdate({ ...contact, digest: d.analysis.digest });
      } else if (action === "classify" && d.classify) {
        setAi((a) => ({
          ...(a ?? emptyAI(contact.id)),
          intent: d.classify.intent,
          suggested_stage: d.classify.suggestedStage,
          confidence: d.classify.confidence ?? null,
        }));
        setDismissMove(false);
      } else if (action === "extract") {
        // tasks were created server-side; re-fetch
        const r = await fetch(`/api/ai?contactId=${contact.id}`).then((x) => x.json());
        setTasks(r.tasks ?? []);
        setAi(r.ai);
      } else if (action === "brief" && d.brief) {
        setAi((a) => ({ ...(a ?? emptyAI(contact.id)), brief: d.brief }));
      } else if (action === "digest" && d.digest) {
        onContactUpdate({ ...contact, digest: d.digest });
      }
    } finally {
      setBusy(null);
    }
  }

  /** Tweak the current draft by instruction ("shorter", "mention pricing") rather
   *  than regenerating from scratch — keeps the tone tab you're editing. */
  async function refine() {
    if (!refineInput.trim() || !draftText.trim()) return;
    setBusy("refine");
    try {
      const d = await post({
        action: "refine",
        contactId: contact.id,
        draft: draftText,
        instruction: refineInput.trim(),
        ...(tone ? { tone } : {}),
      });
      if (d?.draft) {
        setDraftText(d.draft.text);
        setTone(d.draft.tone);
        if (d.drafts) setAi((a) => ({ ...(a ?? emptyAI(contact.id)), drafts: d.drafts }));
        setRefineInput("");
      }
    } finally {
      setBusy(null);
    }
  }

  async function toggleTask(t: Task) {
    setTasks((ts) => ts.map((x) => (x.id === t.id ? { ...x, done: !x.done } : x)));
    await fetch("/api/tasks", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: t.id, done: !t.done }),
    });
  }

  async function addManualTask() {
    if (!newTask.trim()) return;
    const res = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contactId: contact.id,
        body: newTask.trim(),
        dueAt: dueFromDateInput(newDue),
      }),
    });
    if (res.ok) {
      const { task } = await res.json();
      setTasks((ts) => [...ts, task]);
      setNewTask("");
      setNewDue("");
    }
  }

  async function addToCalendar(startISO: string) {
    setBusy("calendar");
    setCalError(null);
    try {
      const res = await fetch("/api/calendar", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contactId: contact.id,
          title: ai?.proposed_meeting?.title || `Call with ${contact.name}`,
          startISO,
          attendeeEmail: contact.email,
          description: `slid — thread with ${contact.name}`,
        }),
      });
      if (res.ok) {
        const { contact: updated } = await res.json();
        if (updated) onContactUpdate(updated);
        setAi((a) => (a ? { ...a, proposed_meeting: null } : a));
      } else {
        const d = await res.json().catch(() => ({}));
        setCalError(String(d.detail || d.error || `failed (${res.status})`).slice(0, 200));
      }
    } finally {
      setBusy(null);
    }
  }

  async function structureNotes() {
    if (!notes.trim()) return;
    setBusy("notes");
    try {
      const d = await post({ action: "notes", contactId: contact.id, notes });
      if (d) {
        setNotes("");
        const r = await fetch(`/api/ai?contactId=${contact.id}`).then((x) => x.json());
        setTasks(r.tasks ?? []);
        setAi(r.ai);
      }
    } finally {
      setBusy(null);
    }
  }

  const draftLocked = followUpDraftLocked(contact, now);
  const showSuggestedMove =
    !dismissMove && ai?.suggested_stage && ai.suggested_stage !== contact.stage;
  const proposal = ai?.proposed_meeting;
  const hasMeeting = !!contact.next_meeting_at;
  // Interpret the model's proposed time as local wall-clock (it often tags a
  // bare Z, which would shift the meeting by the user's UTC offset).
  const proposedWhen = proposal?.datetime ? localFromProposed(proposal.datetime) : null;

  return (
    <div className={styles.ai}>
      {/* Time-sensitive meeting prep comes first when a meeting is on the books. */}
      {hasMeeting && (
        <div className={styles.meetingPrep}>
          <p className="eyebrow" style={{ marginBottom: 8 }}>
            meeting
          </p>
          <div className={styles.meetingStrip}>
            <span className={styles.cardMeta} style={{ marginBottom: 0 }}>
              {new Date(contact.next_meeting_at!).toLocaleString()}
            </span>
            <span className={styles.countdown}>{countdownTo(contact.next_meeting_at!, now)}</span>
            {contact.next_meeting_link && (
              <a
                className="btn btn--primary"
                href={contact.next_meeting_link}
                target="_blank"
                rel="noreferrer"
              >
                join
              </a>
            )}
          </div>
          {ai?.brief ? (
            <div className={styles.meetingBrief}>{ai.brief}</div>
          ) : (
            canWrite &&
            enabled && (
              <button className="btn" disabled={busy === "brief"} onClick={() => run("brief")} style={{ marginTop: 8 }}>
                {busy === "brief" ? "…" : "generate brief"}
              </button>
            )
          )}
        </div>
      )}

      {showSuggestedMove && (
        <div
          className={`${styles.aiSuggest} ${
            acceptingStage === ai!.suggested_stage ? styles.aiSuggestAccepting : ""
          }`}
        >
          <div className={styles.aiSuggestLabel}>ai suggestion</div>
          {autoMove && (
            // Otherwise this reads as auto-move being broken. It isn't: these
            // are exactly the two moves it won't make unattended.
            <div className={styles.aiSuggestWhy}>
              auto-move only goes forwards, and never closes — this one is yours
            </div>
          )}
          <div className={styles.aiSuggestMove}>move to</div>
          <div
            className={styles.aiSuggestStage}
            style={{ color: STAGE_COLOR[ai!.suggested_stage!] }}
          >
            {STAGE_LABEL[ai!.suggested_stage!].toUpperCase()}
            {acceptingStage === ai!.suggested_stage && <span className={styles.aiSuggestTick}> ✓</span>}
          </div>
          {canWrite && !acceptingStage && (
            <div className={styles.aiSuggestActions}>
              <button
                className="btn btn--primary"
                onClick={() => onAcceptStage(ai!.suggested_stage!)}
              >
                accept
              </button>
              <button className="btn" onClick={() => setDismissMove(true)}>
                dismiss
              </button>
            </div>
          )}
        </div>
      )}

      <p className="eyebrow" style={{ marginBottom: 8, display: "flex", alignItems: "center", gap: 6 }}>
        <span>ai · inbound{ai?.intent ? ` · ${ai.intent.replace("_", " ")}` : ""}</span>
        {ai?.confidence != null && (
          <span
            className={ai.confidence < 0.5 ? styles.chipAccent : styles.chip}
            title={ai.confidence < 0.5 ? "Low confidence — double-check this" : "Model confidence"}
          >
            {Math.round(ai.confidence * 100)}% sure
          </span>
        )}
      </p>

      {!enabled && (
        <div className={styles.aiNote}>AI is off — set GROQ_API_KEY to generate live. Showing stored suggestions.</div>
      )}

      {/* Pre-meeting brief when no meeting is scheduled */}
      {!hasMeeting && ai?.brief && (
        <div className={styles.aiBlock}>
          <p className="eyebrow" style={{ marginBottom: 4 }}>
            brief
          </p>
          <div>{ai.brief}</div>
        </div>
      )}

      {/* Draft replies — only when the composer isn't handling them, and only
          once a follow-up is actually due for a Reached-out card (drafting the
          day you sent the first message is premature; Replied/In-talks cards
          are never gated). */}
      {!hideDrafts && draftLocked && (
        <div className={styles.aiBlock}>
          <p className="eyebrow" style={{ marginBottom: 4 }}>
            draft reply
          </p>
          <div className={styles.aiNote}>{followUpLockMessage(contact, now)}</div>
        </div>
      )}
      {!hideDrafts && !draftLocked && ai?.drafts && ai.drafts.length > 0 && (
        <div className={styles.aiBlock}>
          <p className="eyebrow" style={{ marginBottom: 4 }}>
            draft reply — {ownerFirst ? `for ${ownerFirst} to send` : "edit & send from your email"}
          </p>
          <div className={styles.toneTabs}>
            {ai.drafts.map((d) => (
              <button
                key={d.tone}
                className={tone === d.tone ? styles.toneActive : styles.toneTab}
                onClick={() => {
                  setTone(d.tone);
                  setDraftText(d.text);
                }}
                title={d.confidence != null ? `${Math.round(d.confidence * 100)}% confidence` : undefined}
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
          <textarea className="input" rows={5} value={draftText} onChange={(e) => setDraftText(e.target.value)} />
          {canWrite && enabled && (
            <div className={styles.actionRow} style={{ marginTop: 6 }}>
              <input
                className="input"
                style={{ flex: 1, minWidth: 0 }}
                placeholder="refine: “shorter”, “mention pricing”…"
                value={refineInput}
                onChange={(e) => setRefineInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && refine()}
              />
              <button className="btn" disabled={!refineInput.trim() || busy === "refine"} onClick={refine}>
                {busy === "refine" ? "…" : "refine"}
              </button>
            </div>
          )}
          <div className={styles.actionRow} style={{ marginTop: 6 }}>
            <button
              className="btn"
              onClick={() => {
                navigator.clipboard?.writeText(draftText);
                setCopied(true);
                setTimeout(() => setCopied(false), 1200);
              }}
            >
              {copied ? "copied ✓" : "copy"}
            </button>
            {canWrite && enabled && (
              <button className="btn" disabled={busy === "draft"} onClick={() => run("draft")}>
                {busy === "draft" ? "…" : "regenerate"}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Scheduling proposal → add to calendar */}
      {proposal && (
        <div className={styles.aiBlock}>
          <p className="eyebrow" style={{ marginBottom: 4 }}>
            scheduling · {proposal.phrase}
          </p>
          <div>{proposal.title}</div>
          {proposal.datetime && !proposal.ambiguous && proposedWhen ? (
            <div className={styles.actionRow} style={{ marginTop: 6 }}>
              <span className={styles.cardMeta}>{proposedWhen.toLocaleString()}</span>
              {canWrite && (
                <button className="btn btn--primary" disabled={busy === "calendar"} onClick={() => addToCalendar(proposedWhen.toISOString())}>
                  {busy === "calendar" ? "…" : "add to calendar"}
                </button>
              )}
            </div>
          ) : (
            <div className={styles.actionRow} style={{ marginTop: 6 }}>
              <span className={styles.cardMeta}>ambiguous — pick a time</span>
              {canWrite && (
                <button className="btn btn--primary" disabled={busy === "calendar"} onClick={() => setShowPicker(true)}>
                  {busy === "calendar" ? "…" : "pick a time"}
                </button>
              )}
            </div>
          )}
          {showPicker && (
            <CalendarPicker
              title={`meeting with ${contact.name}`}
              onCancel={() => setShowPicker(false)}
              onConfirm={(d) => {
                setShowPicker(false);
                addToCalendar(d.toISOString());
              }}
            />
          )}
          {calError && (
            <div className={styles.chipAccent} style={{ marginTop: 6, display: "block", padding: "4px 6px" }}>
              {calError}
            </div>
          )}
        </div>
      )}

      {/* Tasks / commitments */}
      <div className={styles.aiBlock}>
        <p className="eyebrow" style={{ marginBottom: 4 }}>
          tasks
        </p>
        {tasks.length === 0 && <div className={styles.cardMeta}>No open commitments.</div>}
        {tasks.map((t) => {
          const overdue = !t.done && !!t.due_at && new Date(t.due_at).getTime() < now;
          return (
            <label key={t.id} className={styles.taskRow}>
              <input type="checkbox" checked={t.done} disabled={!canWrite} onChange={() => toggleTask(t)} />
              <span style={{ textDecoration: t.done ? "line-through" : "none", opacity: t.done ? 0.5 : 1 }}>
                {t.body}
              </span>
              {t.due_at && (
                <span className={overdue ? styles.chipAccent : styles.chip} title={new Date(t.due_at).toLocaleString()}>
                  {overdue ? "overdue" : `due ${new Date(t.due_at).toLocaleDateString()}`}
                </span>
              )}
              {t.source === "ai" && <span className={styles.aiTag}>ai</span>}
            </label>
          );
        })}
        {canWrite && (
          <div className={styles.actionRow} style={{ marginTop: 6 }}>
            <input
              className="input"
              style={{ flex: 1, minWidth: 0 }}
              placeholder="Add a task…"
              value={newTask}
              onChange={(e) => setNewTask(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addManualTask()}
            />
            <input
              className="input"
              type="date"
              style={{ flex: "none", width: 140 }}
              title="Optional due date (a promise)"
              value={newDue}
              onChange={(e) => setNewDue(e.target.value)}
            />
            <button className="btn" onClick={addManualTask}>
              add
            </button>
          </div>
        )}
      </div>

      {/* Meeting notes → journal */}
      {canWrite && enabled && (
        <div className={styles.aiBlock}>
          <p className="eyebrow" style={{ marginBottom: 4 }}>
            paste call notes → journal
          </p>
          <textarea
            className="input"
            rows={3}
            placeholder="Rough notes from the call…"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
          <button className="btn" style={{ marginTop: 6 }} disabled={!notes.trim() || busy === "notes"} onClick={structureNotes}>
            {busy === "notes" ? "structuring…" : "structure notes"}
          </button>
        </div>
      )}

      {/* Generate controls. "analyze" = classify + triage + commitments + digest
          in one AI call (was three separate buttons = three calls). */}
      {canWrite && enabled && (
        <div className={styles.actionRow} style={{ marginTop: 8 }}>
          <button
            className="btn"
            disabled={!!busy}
            onClick={() => run("analyze")}
            title="Classify intent, triage, extract commitments, refresh digest — one call"
          >
            {busy === "analyze" ? "analyzing…" : "analyze"}
          </button>
          <button
            className="btn"
            disabled={!!busy || draftLocked}
            title={draftLocked ? followUpLockMessage(contact, now) : undefined}
            onClick={() => run("draft")}
          >
            draft
          </button>
        </div>
      )}
    </div>
  );
}

function emptyAI(contactId: string): ContactAI {
  return {
    contact_id: contactId,
    intent: null,
    suggested_stage: null,
    drafts: [],
    brief: null,
    proposed_meeting: null,
    triage: null,
    confidence: null,
    updated_at: null,
  };
}
