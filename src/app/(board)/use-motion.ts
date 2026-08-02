"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Motion that needs JavaScript.
 *
 * Everything that can be a CSS transition is one — those degrade for free under
 * the global prefers-reduced-motion rule in globals.css. What lives here is the
 * motion that has to know something CSS cannot: that a number CHANGED, that a
 * count went UP rather than down, that a card is new since the last poll.
 *
 * Each hook checks reduced motion itself, because none of them are transitions.
 */

/** Matches usePrefersReducedMotion in board.tsx; duplicated rather than exported
 *  across files so this module stays independently importable. */
function useReducedMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduce(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return reduce;
}

/**
 * A number that counts up to its value.
 *
 * Three constraints, without which this is an irritation rather than a flourish:
 *
 *  - it runs ONLY when the value actually changes. The stats page re-polls every
 *    60 seconds; re-animating the same figure each time would make a page you
 *    check daily unreadable for the first half-second, every time.
 *  - it snaps under reduced motion, on the first frame.
 *  - it starts from the PREVIOUS value, not from zero, so a figure ticking from
 *    12 to 13 doesn't sweep the whole way up again.
 */
export function useCountUp(value: number, ms = 600): number {
  const reduce = useReducedMotion();
  // Starts at zero, NOT at the value. Stats data arrives after mount, so a KPI
  // is born holding its final figure — seeding state from it meant the first
  // render already equalled the target and nothing ever counted.
  const [display, setDisplay] = useState(0);
  // What is actually on screen right now. The animation resumes from HERE, not
  // from the target: React re-invokes effects on mount in development, and a
  // cleanup that optimistically recorded the target made the second run see
  // "already arrived" and stop — leaving the figure frozen at zero.
  const shown = useRef(0);
  const raf = useRef<number | null>(null);

  useEffect(() => {
    if (value === shown.current) return;
    // Reduced motion takes the same path with no duration rather than a second
    // branch: one code path, and no synchronous setState inside an effect.
    const duration = reduce ? 0 : ms;
    const start = performance.now();
    const a = shown.current;
    const b = value;
    const step = (t: number) => {
      const p = duration === 0 ? 1 : Math.min(1, (t - start) / duration);
      // Ease-out: fast to begin, settling at the end — the same shape as
      // --ease-out, so it agrees with the bar filling beside it.
      const eased = 1 - Math.pow(1 - p, 3);
      const at = a + (b - a) * eased;
      shown.current = at;
      setDisplay(at);
      if (p < 1) raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
    return () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current);
    };
  }, [value, ms, reduce]);

  return display;
}

/**
 * True for one beat after `value` RISES.
 *
 * Deliberately one-directional: a badge popping when a reply lands is
 * information, the same badge popping as you clear your unreads is confetti for
 * doing the washing up.
 */
export function useRise(value: number, ms = 400): boolean {
  const reduce = useReducedMotion();
  const prev = useRef(value);
  const [rising, setRising] = useState(false);

  useEffect(() => {
    const wentUp = value > prev.current;
    prev.current = value;
    if (!wentUp || reduce) return;
    // Scheduled rather than set synchronously: an effect that sets state before
    // paint forces an extra render pass for no benefit.
    const on = requestAnimationFrame(() => setRising(true));
    const off = window.setTimeout(() => setRising(false), ms);
    return () => {
      cancelAnimationFrame(on);
      window.clearTimeout(off);
    };
  }, [value, ms, reduce]);

  return rising;
}

/**
 * Ids that have just become interesting — a reply landing while you watch.
 *
 * The board replaces its whole contact list every 15 seconds, so without this
 * the only sign of a reply is that something silently moved. Diffing the two
 * lists says WHICH card changed, which is the whole point.
 *
 * Never fires on the first list it sees: on mount everything is "new", and a
 * board that pulses in its entirety on load has told you nothing.
 */
export function useArrivals<T extends { id: string; stage: string; unread: boolean }>(
  items: T[],
  ms = 1400,
): Set<string> {
  const reduce = useReducedMotion();
  const seen = useRef<Map<string, { stage: string; unread: boolean }> | null>(null);
  const [arrived, setArrived] = useState<Set<string>>(new Set());

  useEffect(() => {
    const next = new Map(items.map((c) => [c.id, { stage: c.stage, unread: c.unread }]));
    const before = seen.current;
    seen.current = next;
    if (!before || reduce) return;

    const fresh = new Set<string>();
    for (const [id, now] of next) {
      const was = before.get(id);
      if (!was) continue; // a brand-new card is not necessarily a reply
      const justReplied = was.stage !== "replied" && now.stage === "replied";
      const justUnread = !was.unread && now.unread;
      if (justReplied || justUnread) fresh.add(id);
    }
    if (fresh.size === 0) return;

    // Next frame, not this one: the pulse should begin once the new list has
    // painted, so it composes with the FLIP already gliding the card to its new
    // column rather than fighting it — and it keeps a synchronous setState out
    // of the effect.
    const on = requestAnimationFrame(() => setArrived(fresh));
    const off = window.setTimeout(() => setArrived(new Set()), ms);
    return () => {
      cancelAnimationFrame(on);
      window.clearTimeout(off);
    };
  }, [items, ms, reduce]);

  return arrived;
}

/**
 * Hold a row in the DOM long enough for it to animate away.
 *
 * Removing an item from a list is instant in React; the row is simply gone next
 * render, which is why snoozing something in Today felt like a glitch. This
 * marks it leaving, waits, then runs the real removal.
 */
export function useLeaving(ms = 200) {
  const reduce = useReducedMotion();
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const timers = useRef<number[]>([]);

  useEffect(
    () => () => {
      for (const t of timers.current) window.clearTimeout(t);
    },
    [],
  );

  function leave(id: string, then: () => void) {
    if (reduce) {
      then();
      return;
    }
    setLeaving((s) => new Set(s).add(id));
    timers.current.push(
      window.setTimeout(() => {
        setLeaving((s) => {
          const n = new Set(s);
          n.delete(id);
          return n;
        });
        then();
      }, ms),
    );
  }

  return { leaving, leave };
}
