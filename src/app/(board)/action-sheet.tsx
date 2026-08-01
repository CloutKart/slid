"use client";

import { useState } from "react";
import styles from "./board.module.css";
import { useEscape } from "./use-escape";
import { STAGES, type Contact, type Stage } from "@/lib/types";

/**
 * The touch stand-in for right-click.
 *
 * A phone has neither drag-and-drop nor a context menu, which left the board
 * read-only in practice: a card could be advanced one stage from inside the
 * expanded card and nothing else. This sheet is where those actions live, and
 * `Move to` in particular is the first way on touch to send a card *backwards*
 * through the funnel.
 *
 * Everything here calls a handler the board already owns, so nothing new can go
 * wrong — the optimistic update, the rollback and the toast are the same code
 * the desktop paths run.
 */
export default function ActionSheet({
  contact,
  stageLabels,
  snoozePresets,
  onMove,
  onEdit,
  onSnooze,
  onUnsnooze,
  onDelete,
  onClose,
}: {
  contact: Contact;
  stageLabels: Record<Stage, { label: string; num: string }>;
  snoozePresets: { label: string; until: Date }[];
  onMove: (stage: Stage) => void;
  onEdit: () => void;
  onSnooze: (until: Date) => void;
  onUnsnooze: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const [pane, setPane] = useState<"root" | "move" | "snooze">("root");
  // Escape steps back out of a submenu before it closes the sheet — the same
  // thing the back-arrow does, so the two never disagree.
  useEscape(true, () => (pane === "root" ? onClose() : setPane("root")));

  const run = (fn: () => void) => {
    fn();
    onClose();
  };

  return (
    <div className={styles.sheetWrap} onClick={onClose} role="presentation">
      <div
        className={styles.sheet}
        role="menu"
        aria-label={`Actions for ${contact.name}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.sheetHead}>
          {pane !== "root" && (
            <button className={styles.sheetBack} onClick={() => setPane("root")} aria-label="Back">
              ←
            </button>
          )}
          <div className={styles.sheetTitle}>{contact.name}</div>
          <div className={styles.cardMeta} style={{ marginBottom: 0 }}>
            {pane === "root" ? (contact.company ?? contact.email ?? "") : pane === "move" ? "move to" : "snooze until"}
          </div>
        </div>

        {pane === "root" && (
          <>
            <button className={styles.sheetItem} role="menuitem" onClick={() => setPane("move")}>
              Move to<span className={styles.sheetChevron}>→</span>
            </button>
            <button className={styles.sheetItem} role="menuitem" onClick={() => run(onEdit)}>
              ✎ Edit card
            </button>
            {contact.snooze_until ? (
              <button className={styles.sheetItem} role="menuitem" onClick={() => run(onUnsnooze)}>
                zzz Wake now
              </button>
            ) : (
              <button className={styles.sheetItem} role="menuitem" onClick={() => setPane("snooze")}>
                zzz Snooze<span className={styles.sheetChevron}>→</span>
              </button>
            )}
            <button
              className={`${styles.sheetItem} ${styles.sheetItemDanger}`}
              role="menuitem"
              onClick={() => run(onDelete)}
            >
              ✕ Delete card
            </button>
          </>
        )}

        {pane === "move" &&
          STAGES.map((s) => (
            <button
              key={s}
              className={styles.sheetItem}
              role="menuitem"
              disabled={s === contact.stage}
              onClick={() => run(() => onMove(s))}
            >
              <span className={styles.sheetNum}>{stageLabels[s].num}</span>
              {stageLabels[s].label}
              {s === contact.stage && <span className={styles.sheetChevron}>✓</span>}
            </button>
          ))}

        {pane === "snooze" &&
          snoozePresets.map((p) => (
            <button
              key={p.label}
              className={styles.sheetItem}
              role="menuitem"
              onClick={() => run(() => onSnooze(p.until))}
            >
              {p.label}
            </button>
          ))}

        <button className={styles.sheetCancel} onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}
