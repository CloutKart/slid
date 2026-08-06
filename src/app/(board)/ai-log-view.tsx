"use client";

import { useCallback, useEffect, useState } from "react";
import type { AiLogGroup, AiLogRow } from "@/lib/ai-log";
import styles from "./board.module.css";

/**
 * What braincell did, grouped by the card it happened to.
 *
 * "braincell" is what the AI is called in the UI; the code, the tables and the
 * routes stay `ai_*`, the same split ORG_LABELS makes between a domain and what
 * a company calls itself.
 *
 * Grouped by contact rather than by day, because "what has braincell done to
 * this lead" is the question people arrive with — a chronological feed makes
 * you collect one card's four entries out of fifteen interleaved ones.
 *
 * Two things still make it a log rather than a feed:
 *
 *  - it shows what it DIDN'T do. A declined move and a failed call are entries,
 *    because "braincell did nothing" and "braincell tried and failed" look
 *    identical from the board and only one is worth chasing.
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

// 24-hour: a log column is fixed-width, and "09:17 PM" wraps where "21:17"
// doesn't. Tabular figures keep the column aligned as the minutes change.
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

/** A group can span days, so a row from before today has to say which day.
 *  Today's rows don't — the header already carries how recent the group is. */
function stamp(iso: string, now: number): string {
  const d = new Date(iso);
  if (d.toDateString() === new Date(now).toDateString()) return clock(iso);
  return `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${clock(iso)}`;
}

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  const d = Math.round(s / 86_400);
  return d < 14 ? `${d}d ago` : `${Math.round(d / 7)}w ago`;
}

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
  const [groups, setGroups] = useState<AiLogGroup[] | null>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (before?: string) => {
      const qs = new URLSearchParams({ owner });
      if (before) qs.set("before", before);
      const res = await fetch(`/api/ai-log?${qs}`);
      if (!res.ok) return [];
      const body = (await res.json()) as { groups: AiLogGroup[] };
      return body.groups;
    },
    [owner],
  );

  useEffect(() => {
    let active = true;
    load().then((gs) => {
      if (!active) return;
      setGroups(gs);
      setMore(gs.length === 25);
    });
    return () => {
      active = false;
    };
  }, [load]);

  if (groups === null) {
    return (
      <div className={styles.today}>
        <div className={styles.todayEmpty}>loading…</div>
      </div>
    );
  }

  if (groups.length === 0) {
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

  const shown = groups.flatMap((g) => g.events);

  return (
    <div className={styles.today}>
      <div className={styles.todayHead}>
        <span className={styles.todayDate}>braincell</span>
        <div className={styles.summaryChips}>
          <span className={styles.summaryChip}>
            {shown.filter((r) => r.source === "auto").length} on its own
          </span>
          <span className={styles.summaryChip}>
            {shown.filter((r) => r.source === "user").length} you asked for
          </span>
        </div>
      </div>

      {groups.map((g, gi) => (
        <section
          key={g.contactId ?? "deleted"}
          className={`${styles.aiGroup} ${styles.rowIn}`}
          style={{ animationDelay: `${Math.min(gi, 4) * 45}ms` }}
        >
          <div className={styles.aiGroupHead}>
            {g.contactId ? (
              <button className={styles.aiGroupName} onClick={() => onOpen(g.contactId!)}>
                {g.contactName ?? "open card"}
                {g.company && <span className={styles.aiGroupCo}> · {g.company}</span>}
              </button>
            ) : (
              // The card is gone; the summaries still name whom they were about,
              // which is why the name was written into them at log time.
              <span className={styles.aiGroupName}>deleted cards</span>
            )}
            <span className={styles.aiGroupCount}>
              {g.total} action{g.total === 1 ? "" : "s"}
            </span>
            <span className={styles.aiGroupAgo}>{ago(g.lastAt, now)}</span>
          </div>

          <div className={styles.aiGroupBody}>
            {g.events.map((r) => {
              const chip = OUTCOME[r.outcome];
              return (
                <div key={r.id} className={styles.aiLogRow}>
                  <span className={styles.aiLogTime}>{stamp(r.created_at, now)}</span>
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
                </div>
              );
            })}
            {/* The count comes from the aggregate, so it is the truth rather than
                the size of the page. Say so plainly when the two differ. */}
            {g.total > g.events.length && (
              <div className={styles.aiGroupTrim}>
                showing the last {g.events.length} of {g.total}
              </div>
            )}
          </div>
        </section>
      ))}

      {more && (
        <button
          className="btn"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const next = await load(groups[groups.length - 1]?.lastAt);
            setGroups([...groups, ...next]);
            setMore(next.length === 25);
            setBusy(false);
          }}
        >
          {busy ? "…" : "show more"}
        </button>
      )}
    </div>
  );
}
