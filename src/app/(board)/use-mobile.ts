"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** The one breakpoint. Must stay in step with the `max-width: 720px` blocks in
 *  board.module.css — CSS owns layout, this hook only switches behaviour. */
export const MOBILE_QUERY = "(max-width: 720px)";

/**
 * True on a phone-width viewport.
 *
 * Starts false and resolves in an effect, same shape as usePrefersReducedMotion:
 * the server has no viewport, so anything else would hydrate against a guess.
 * That means the first client frame is the desktop branch — fine, because every
 * layout difference is CSS, and only behaviour (long-press, sheet animation)
 * reads this.
 */
export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(MOBILE_QUERY);
    const update = () => setMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return mobile;
}

/** Movement past this many pixels means the finger is scrolling, not pressing. */
const SLOP = 10;

/**
 * Press-and-hold, the touch stand-in for right-click.
 *
 * The hard part is not the timer, it's the two things that must NOT happen:
 * a scroll that starts on a card must never fire the hold, and a hold that
 * fires must never also be delivered as a click that opens the card. So the
 * timer is cancelled by any movement past SLOP, and `shouldSuppressClick()`
 * consumes a one-shot flag that the element's onClick checks first.
 *
 * Pointer events cover mouse, touch and pen alike; a long mouse-press on a
 * desktop touchscreen is a real gesture too, so it isn't gated on media query.
 */
export function usePressHold(onHold: (x: number, y: number) => void, ms = 450) {
  const timer = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const suppress = useRef(false);
  const held = useRef(onHold);
  useEffect(() => {
    held.current = onHold;
  });

  const cancel = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  }, []);

  useEffect(() => cancel, [cancel]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // Right-click already has the desktop context menu; don't race it.
      if (e.button !== 0) return;
      start.current = { x: e.clientX, y: e.clientY };
      timer.current = window.setTimeout(() => {
        const at = start.current;
        cancel();
        if (!at) return;
        suppress.current = true;
        navigator.vibrate?.(8);
        held.current(at.x, at.y);
      }, ms);
    },
    [cancel, ms],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const at = start.current;
      if (!at) return;
      if (Math.abs(e.clientX - at.x) > SLOP || Math.abs(e.clientY - at.y) > SLOP) cancel();
    },
    [cancel],
  );

  /** True exactly once after a hold fired, so the click it produced is dropped. */
  const shouldSuppressClick = useCallback(() => {
    if (!suppress.current) return false;
    suppress.current = false;
    return true;
  }, []);

  return {
    holdProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onPointerLeave: cancel,
    },
    shouldSuppressClick,
  };
}
