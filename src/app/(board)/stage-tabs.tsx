"use client";

import { useEffect, useState } from "react";
import styles from "./board.module.css";

export type TabItem = { key: string; num: string; label: string; count: number };

/**
 * Column tabs for the phone board.
 *
 * On a narrow screen the board becomes a row of scroll-snap panes, one column
 * per swipe. That's a good gesture but a poor map: you can't see how far along
 * the row you are or what's left. These tabs are the map — every column, its
 * count, and where you currently stand.
 *
 * Navigation runs both ways: tapping a tab scrolls its column into view, and
 * swiping the board moves the highlight. They read the same source of truth —
 * the actual scroll position — so they cannot disagree.
 *
 * Rendered only under the mobile breakpoint; on desktop all seven columns are
 * visible at once and a tab strip would be noise.
 */
export default function StageTabs({
  items,
  getColumn,
}: {
  items: TabItem[];
  getColumn: (key: string) => HTMLElement | null;
}) {
  const [active, setActive] = useState<string | null>(items[0]?.key ?? null);

  // Which column is most on screen. Ratio rather than "first visible": with a
  // deliberate sliver of the neighbour showing, two columns always intersect
  // and only the larger share is the one being looked at.
  useEffect(() => {
    const els = items.map((i) => getColumn(i.key)).filter((e): e is HTMLElement => !!e);
    if (els.length === 0) return;
    const ratios = new Map<Element, number>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) ratios.set(e.target, e.intersectionRatio);
        let best: Element | null = null;
        let bestRatio = 0;
        for (const [el, r] of ratios) {
          if (r > bestRatio) {
            best = el;
            bestRatio = r;
          }
        }
        const key = best?.getAttribute("data-col");
        if (key) setActive(key);
      },
      { root: els[0].parentElement, threshold: [0.25, 0.5, 0.75, 1] },
    );
    for (const el of els) io.observe(el);
    return () => io.disconnect();
  }, [items, getColumn]);

  return (
    <div className={styles.stageTabs} role="tablist" aria-label="Board columns">
      {items.map((it) => (
        <button
          key={it.key}
          role="tab"
          aria-selected={active === it.key}
          className={active === it.key ? styles.stageTabActive : styles.stageTab}
          onClick={() =>
            getColumn(it.key)?.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" })
          }
        >
          <span className={styles.stageTabNum}>{it.num}</span>
          <span className={styles.stageTabLabel}>{it.label}</span>
          {it.count > 0 && <span className={styles.stageTabCount}>{it.count}</span>}
        </button>
      ))}
    </div>
  );
}
