"use client";

import { useEffect, useSyncExternalStore } from "react";
import styles from "./board.module.css";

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
  useEffect(() => {
    const id = setTimeout(() => dismiss(t.id), 3500);
    return () => clearTimeout(id);
  }, [t.id]);
  return (
    <button
      className={`${styles.toast} ${t.kind === "error" ? styles.toastError : ""}`}
      onClick={() => dismiss(t.id)}
    >
      {t.msg}
    </button>
  );
}
