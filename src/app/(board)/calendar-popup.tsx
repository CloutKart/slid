"use client";

import { useState } from "react";
import type { Contact } from "@/lib/types";
import { useEscape } from "./use-escape";
import styles from "./board.module.css";

// Bespoke, terminal-styled calendar. Hand-rolled with `Date` — no date library
// (keeps the dependency surface small). One month grid serves both surfaces:
//   CalendarPicker — choose a day + time (replaces native datetime-local)
//   CalendarAgenda — month overview of every scheduled meeting

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const PRESETS = ["09:00", "10:00", "11:30", "14:00", "16:30"];

const startOfMonth = (d: Date) => new Date(d.getFullYear(), d.getMonth(), 1);
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const sameDay = (a: Date, b: Date) => dayKey(a) === dayKey(b);
const pad = (n: number) => String(n).padStart(2, "0");
const hhmm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** Month cells, Monday-first, padded with leading blanks. */
function monthDays(month: Date): (Date | null)[] {
  const lead = (startOfMonth(month).getDay() + 6) % 7;
  const count = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells: (Date | null)[] = Array.from({ length: lead }, () => null);
  for (let d = 1; d <= count; d++) cells.push(new Date(month.getFullYear(), month.getMonth(), d));
  return cells;
}

function MonthGrid({
  month,
  setMonth,
  selected,
  dots,
  onPick,
}: {
  month: Date;
  setMonth: (d: Date) => void;
  selected?: Date | null;
  dots?: Set<string>;
  onPick: (d: Date) => void;
}) {
  const today = new Date();
  const shift = (n: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + n, 1));
  return (
    <>
      <div className={styles.calHead}>
        <button className={styles.calNav} onClick={() => shift(-1)} aria-label="Previous month">
          ‹
        </button>
        <span className={styles.calMonth}>
          {MONTHS[month.getMonth()]} {month.getFullYear()}
        </span>
        <button className={styles.calNav} onClick={() => shift(1)} aria-label="Next month">
          ›
        </button>
      </div>
      <div className={styles.calGrid}>
        {WEEKDAYS.map((w) => (
          <span key={w} className={styles.calWeekday}>
            {w}
          </span>
        ))}
        {monthDays(month).map((d, i) =>
          d === null ? (
            <span key={`blank-${i}`} />
          ) : (
            <button
              key={dayKey(d)}
              className={[
                styles.calDay,
                sameDay(d, today) ? styles.calDayToday : "",
                selected && sameDay(d, selected) ? styles.calDaySel : "",
              ].join(" ")}
              onClick={() => onPick(d)}
            >
              {d.getDate()}
              {dots?.has(dayKey(d)) && <span className={styles.calDot} />}
            </button>
          ),
        )}
      </div>
    </>
  );
}

/** Day + time picker. Emits a concrete Date; the caller decides what to do. */
export function CalendarPicker({
  initial,
  title = "pick a date & time",
  onCancel,
  onConfirm,
}: {
  initial?: Date | null;
  title?: string;
  onCancel: () => void;
  onConfirm: (d: Date) => void;
}) {
  useEscape(true, onCancel);
  const [month, setMonth] = useState(startOfMonth(initial ?? new Date()));
  const [day, setDay] = useState<Date | null>(initial ?? null);
  const [time, setTime] = useState(initial ? hhmm(initial) : "10:00");

  const parsed = (() => {
    const m = time.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    return h <= 23 && min <= 59 ? { h, min } : null;
  })();

  function confirm() {
    if (!day || !parsed) return;
    const d = new Date(day);
    d.setHours(parsed.h, parsed.min, 0, 0);
    onConfirm(d);
  }

  return (
    <>
      <div className={styles.overlay} onClick={onCancel} />
      <div className={styles.calWrap} onClick={onCancel}>
        <div className={styles.calPopup} onClick={(e) => e.stopPropagation()}>
          <p className="eyebrow" style={{ marginBottom: 10 }}>
            {title}
          </p>
          <MonthGrid month={month} setMonth={setMonth} selected={day} onPick={setDay} />
          <div className={styles.calTimeRow}>
            <span className={styles.followupLabel}>time</span>
            <input
              className="input"
              style={{ width: 78, flex: "none" }}
              value={time}
              onChange={(e) => setTime(e.target.value)}
              placeholder="HH:MM"
              aria-label="Time"
            />
            {PRESETS.map((p) => (
              <button
                key={p}
                className={time === p ? styles.tagPillActive : styles.tagPill}
                onClick={() => setTime(p)}
              >
                {p}
              </button>
            ))}
          </div>
          <div className={styles.actionRow} style={{ marginTop: 12, justifyContent: "flex-end" }}>
            <button className="btn" onClick={onCancel}>
              cancel
            </button>
            <button className="btn btn--primary" disabled={!day || !parsed} onClick={confirm}>
              set
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

/** Month overview of scheduled meetings: days with a meeting are dotted; pick a
 *  day to list them, click one to open the card. */
export function CalendarAgenda({
  contacts,
  now,
  ownerFirst,
  onClose,
  onOpen,
}: {
  contacts: Contact[];
  /** First name of the board's owner when observing, else null for "you". */
  ownerFirst: string | null;
  /** Shared board clock — keeps "upcoming" pure. */
  now: number;
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  useEscape(true, onClose);
  const today = new Date(now);
  const [month, setMonth] = useState(startOfMonth(today));
  const [day, setDay] = useState<Date>(today);

  const meetings = contacts.filter((c) => c.next_meeting_at);
  const upcoming = meetings.filter((c) => new Date(c.next_meeting_at!).getTime() >= now);
  const dots = new Set(meetings.map((c) => dayKey(new Date(c.next_meeting_at!))));
  const onDay = meetings
    .filter((c) => sameDay(new Date(c.next_meeting_at!), day))
    .sort((a, b) => new Date(a.next_meeting_at!).getTime() - new Date(b.next_meeting_at!).getTime());

  return (
    <>
      <div className={styles.overlay} onClick={onClose} />
      <div className={styles.calWrap} onClick={onClose}>
        <div className={styles.calPopup} onClick={(e) => e.stopPropagation()}>
          <p className="eyebrow" style={{ marginBottom: 10 }}>
            {ownerFirst ? `${ownerFirst}'s calendar` : "your calendar"} · {upcoming.length} upcoming
          </p>
          <MonthGrid month={month} setMonth={setMonth} selected={day} dots={dots} onPick={setDay} />
          <div className={styles.calAgenda}>
            {onDay.length === 0 && (
              <div className={styles.bellEmpty}>
                nothing on {day.toLocaleDateString([], { month: "short", day: "numeric" })}.
              </div>
            )}
            {onDay.map((c) => (
              <button
                key={c.id}
                className={styles.calAgendaRow}
                onClick={() => {
                  onOpen(c.id);
                  onClose();
                }}
              >
                <span className={styles.calAgendaTime}>
                  {new Date(c.next_meeting_at!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
                <span className={styles.cardName}>{c.name}</span>
                <span className={styles.cardMeta} style={{ marginBottom: 0 }}>
                  {c.company ?? ""}
                </span>
              </button>
            ))}
          </div>
          <div className={styles.actionRow} style={{ marginTop: 12, justifyContent: "flex-end" }}>
            <button className="btn btn--primary" onClick={onClose}>
              done
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
