"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import styles from "./board.module.css";

/** Must match .toastLeaving in board.module.css. */
const EXIT_MS = 160;

// Minimal toast store — module-level, zero deps, same external-store pattern as
// the board clock. Call `toast("…")` from anywhere; <Toasts/> renders the stack.
// Exists so a failed optimistic save is *said*, not silently reverted.

type Toast = { id: number; msg: string; kind: "info" | "error" };

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const EMPTY: Toast[] = [];

function emit() {
  for (const l of listeners) l();
}

export function toast(msg: string, kind: Toast["kind"] = "info") {
  toasts = [...toasts, { id: nextId++, msg, kind }];
  emit();
}

function dismiss(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function Toasts() {
  const items = useSyncExternalStore(subscribe, () => toasts, () => EMPTY);
  if (items.length === 0) return null;
  return (
    <div className={styles.toastWrap} aria-live="polite">
      {items.map((t) => (
        <ToastRow key={t.id} t={t} />
      ))}
    </div>
  );
}

function ToastRow({ t }: { t: Toast }) {
  // Toasts rose in and then simply vanished. Marking the row as leaving lets it
  // animate away before the store drops it — the same two-step the Today rows
  // use when you snooze one.
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const hide = setTimeout(() => setLeaving(true), 3500);
    const drop = setTimeout(() => dismiss(t.id), 3500 + EXIT_MS);
    return () => {
      clearTimeout(hide);
      clearTimeout(drop);
    };
  }, [t.id]);

  // Clicking still dismisses, and still gets the exit rather than snapping out.
  function close() {
    if (leaving) return;
    setLeaving(true);
    setTimeout(() => dismiss(t.id), EXIT_MS);
  }

  return (
    <button
      className={`${styles.toast} ${t.kind === "error" ? styles.toastError : ""} ${
        leaving ? styles.toastLeaving : ""
      }`}
      onClick={close}
    >
      {t.msg}
    </button>
  );
}
