"use client";

import { useCallback, useEffect, useState } from "react";
import type { AiLogRow } from "@/lib/ai-log";
import styles from "./board.module.css";

/**
 * What braincell did, in order.
 *
 * "braincell" is what the AI is called in the UI; the code, the tables and the
 * routes stay `ai_*`, the same split ORG_LABELS makes between a domain and what
 * a company calls itself.
 *
 * The panel exists because braincell now writes to the board unprompted —
 * rewriting summaries, adding tasks, filling fields, moving cards — and none of
 * that was legible anywhere. Two things make this a log rather than a feed:
 *
 *  - it shows what it DIDN'T do. A declined move and a failed call are entries,
 *    because "the AI did nothing" and "the AI tried and failed" look identical
 *    from the board and only one is worth chasing.
 *  - every row says whether slid decided (`auto`) or you asked (`you asked`),
 *    which is the distinction the whole panel is for.
 */

const OUTCOME: Record<AiLogRow["outcome"], { label: string; color: string } | null> = {
  changed: null, // the ordinary case; the summary already says what changed
  produced: null,
  declined: { label: "declined", color: "var(--stage-contacted)" },
  failed: { label: "failed", color: "var(--accent)" },
  noop: { label: "no change", color: "var(--fg-faint)" },
};

function dayLabel(iso: string, now: number): string {
  const d = new Date(iso);
  const today = new Date(now);
  const isSame = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (isSame(d, today)) return "today";
  const yesterday = new Date(now - 86_400_000);
  if (isSame(d, yesterday)) return "yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
}

// 24-hour: a log column is fixed-width, and "09:17 PM" wraps where "21:17"
// doesn't. Tabular figures keep the column aligned as the minutes change.
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

export default function AiLogView({
  owner,
  now,
  onOpen,
}: {
  owner: string;
  /** The board's shared clock. Reading Date.now() during render is impure and
   *  would disagree with the timestamps every other view shows. */
  now: number;
  onOpen: (id: string) => void;
}) {
  const [rows, setRows] = useState<AiLogRow[] | null>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (before?: string) => {
    const qs = new URLSearchParams({ owner });
    if (before) qs.set("before", before);
    const res = await fetch(`/api/ai-log?${qs}`);
    if (!res.ok) return [];
    const { events } = (await res.json()) as { events: AiLogRow[] };
    return events;
  }, [owner]);

  useEffect(() => {
    let active = true;
    load().then((events) => {
      if (!active) return;
      setRows(events);
      setMore(events.length === 200);
    });
    return () => {
      active = false;
    };
  }, [load]);

  if (rows === null) {
    return (
      <div className={styles.today}>
        <div className={styles.todayEmpty}>loading…</div>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className={styles.today}>
        <div className={styles.todayHead}>
          <span className={styles.todayDate}>braincell</span>
        </div>
        {/* Says what will appear, not "no data" — an empty log is only reassuring
            if you know what it would have contained. */}
        <div className={styles.todayEmpty}>
          nothing yet. Every time braincell reads a reply, writes a summary, adds a task
          or moves a card, it will be listed here — including the times it declined to act.
        </div>
      </div>
    );
  }

  // Grouped by day, newest first. The rows arrive in that order already, so the
  // grouping is a fold rather than a sort.
  const days: { label: string; items: AiLogRow[] }[] = [];
  for (const r of rows) {
    const label = dayLabel(r.created_at, now);
    const last = days[days.length - 1];
    if (last && last.label === label) last.items.push(r);
    else days.push({ label, items: [r] });
  }

  return (
    <div className={styles.today}>
      <div className={styles.todayHead}>
        <span className={styles.todayDate}>braincell</span>
        <div className={styles.summaryChips}>
          <span className={styles.summaryChip}>
            {rows.filter((r) => r.source === "auto").length} on its own
          </span>
          <span className={styles.summaryChip}>
            {rows.filter((r) => r.source === "user").length} you asked for
          </span>
        </div>
      </div>

      {days.map((day) => (
        <section key={day.label} className={styles.todaySection}>
          <div className={styles.todaySectionHead}>
            <span className={styles.tick} style={{ background: "var(--border)", minHeight: 12 }} />
            <span className="eyebrow">{day.label}</span>
            <span className={styles.columnCount}>{day.items.length}</span>
          </div>
          {day.items.map((r, i) => {
            const chip = OUTCOME[r.outcome];
            return (
              <div
                key={r.id}
                className={`${styles.aiLogRow} ${styles.rowIn}`}
                style={{ animationDelay: `${Math.min(i, 4) * 45}ms` }}
              >
                <span className={styles.aiLogTime}>{clock(r.created_at)}</span>
                <span className={styles.aiLogSummary}>{r.summary}</span>
                {chip && (
                  <span className={styles.aiLogChip} style={{ color: chip.color }}>
                    {chip.label}
                  </span>
                )}
                <span
                  className={styles.aiLogSource}
                  style={{ color: r.source === "auto" ? "var(--accent)" : "var(--fg-faint)" }}
                >
                  {r.source === "auto" ? "auto" : "you asked"}
                </span>
                {/* Null once the card is deleted — the summary still names them,
                    which is why it was written with the name in it. */}
                {r.contact_id ? (
                  <button className={styles.taskRef} onClick={() => onOpen(r.contact_id!)}>
                    {r.contact_name ?? "open"}
                  </button>
                ) : (
                  <span className={styles.aiLogGone}>card deleted</span>
                )}
              </div>
            );
          })}
        </section>
      ))}

      {more && (
        <button
          className="btn"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const next = await load(rows[rows.length - 1]?.created_at);
            setRows([...rows, ...next]);
            setMore(next.length === 200);
            setBusy(false);
          }}
        >
          {busy ? "…" : "show more"}
        </button>
      )}
    </div>
  );
}
