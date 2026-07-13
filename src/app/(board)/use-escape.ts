"use client";

import { useEffect, useRef } from "react";

// Escape closes the *topmost* open layer (popover < modal < nested picker),
// whatever component owns it. Each layer registers its close handler while
// open; one window listener always calls the most recently opened one.

const stack: (() => void)[] = [];

function onKey(e: KeyboardEvent) {
  if (e.key !== "Escape" || stack.length === 0) return;
  e.preventDefault();
  stack[stack.length - 1]();
}

export function useEscape(active: boolean, close: () => void) {
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });
  useEffect(() => {
    if (!active) return;
    const fn = () => closeRef.current();
    stack.push(fn);
    if (stack.length === 1) window.addEventListener("keydown", onKey);
    return () => {
      const i = stack.lastIndexOf(fn);
      if (i >= 0) stack.splice(i, 1);
      if (stack.length === 0) window.removeEventListener("keydown", onKey);
    };
  }, [active]);
}
