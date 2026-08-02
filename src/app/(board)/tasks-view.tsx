"use client";

import { useEffect, useState } from "react";
import type { OwnerTask } from "@/lib/types";
import styles from "./board.module.css";

// Board-wide task list: every commitment (manual or AI-extracted) across the
// board, each referencing its person + company and linking back to the card.
// Own-or-founder read; toggling is own-only (checkboxes disabled when read-only).

export default function TasksView({
  owner,
  canWrite,
  now,
  onOpen,
}: {
  owner: string;
  canWrite: boolean;
  /** Shared board clock — keeps "overdue" pure and in sync. */
  now: number;
  onOpen: (contactId: string) => void;
}) {
  const [tasks, setTasks] = useState<OwnerTask[] | null>(null);

  useEffect(() => {
    let active = true;
    const load = () => {
      fetch(`/api/tasks?owner=${owner}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (active && d) setTasks(d.tasks ?? []);
        })
        .catch(() => {});
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
    };
  }, [owner]);

  async function toggle(t: OwnerTask) {
    if (!canWrite) return;
    setTasks((ts) => ts?.map((x) => (x.id === t.id ? { ...x, done: !x.done } : x)) ?? ts);
    try {
      await fetch("/api/tasks", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ taskId: t.id, done: !t.done }),
      });
    } catch {
      /* optimistic; a focus refetch will reconcile */
    }
  }

  if (tasks === null) {
    return (
      <div className={styles.today}>
        <div className={styles.todayEmpty}>loading…</div>
      </div>
    );
  }

  const open = tasks.filter((t) => !t.done);
  const done = tasks.filter((t) => t.done);

  const row = (t: OwnerTask, i = 0) => {
    const overdue = !t.done && !!t.due_at && new Date(t.due_at).getTime() < now;
    return (
      <div
        key={t.id}
        className={`${styles.taskListRow} ${styles.rowIn}`}
        style={{ animationDelay: `${Math.min(i, 4) * 45}ms` }}
      >
        {/* A real checkbox underneath, so keyboard, screen readers and the
            disabled state all keep working — the box you see is its label. */}
        <label className={styles.check}>
          <input type="checkbox" checked={t.done} disabled={!canWrite} onChange={() => toggle(t)} />
          <span className={styles.checkBox} aria-hidden />
        </label>
        <span className={`${styles.taskBody} ${t.done ? styles.taskBodyDone : ""}`}>{t.body}</span>
        {t.due_at && (
          <span
            className={overdue ? styles.chipAccent : styles.chip}
            title={new Date(t.due_at).toLocaleString()}
          >
            {overdue ? "overdue" : `due ${new Date(t.due_at).toLocaleDateString()}`}
          </span>
        )}
        {t.source === "ai" && <span className={styles.aiTag}>ai</span>}
        <button className={styles.taskRef} onClick={() => onOpen(t.contact_id)} title="Open contact">
          {t.contact_name}
          {t.contact_company ? ` · ${t.contact_company}` : ""}
        </button>
      </div>
    );
  };

  return (
    <div className={styles.today}>
      <div className={styles.todayHead}>
        <span className={styles.todayDate}>tasks</span>
        <div className={styles.summaryChips}>
          <span className={`${styles.summaryChip} ${open.length ? styles.summaryChipAccent : ""}`}>
            <b>{open.length}</b> open
          </span>
          {done.length > 0 && (
            <span className={styles.summaryChip}>
              <b>{done.length}</b> done
            </span>
          )}
        </div>
      </div>

      {tasks.length === 0 && (
        <div className={styles.todayEmpty}>
          No tasks yet — commitments you log or the AI extracts from replies show up here.
        </div>
      )}

      {open.map((t, i) => row(t, i))}

      {done.length > 0 && (
        <>
          <div className={styles.taskDoneHead}>done</div>
          {done.map((t, i) => row(t, i))}
        </>
      )}
    </div>
  );
}
