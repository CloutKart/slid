"use client";

import { useEffect, useRef, useState } from "react";
import type { SearchHit } from "@/lib/types";
import { useEscape } from "./use-escape";
import styles from "./board.module.css";

type Command = { label: string; run: () => void };

export default function Palette({
  owner,
  onClose,
  onOpen,
  commands,
}: {
  owner: string;
  onClose: () => void;
  onOpen: (contactId: string) => void;
  commands: Command[];
}) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  useEscape(true, onClose);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Two-tier search. The fast tier (160ms) is keyword-only, so typing stays
  // instant and never costs an AI call. The slow tier (800ms after the last
  // keystroke) re-asks with ai=1 — the server may then spend ONE AI parse on a
  // zero-hit natural-language phrase like "replied yesterday". Without the
  // split, every prefix of such a query triggered its own parse.
  useEffect(() => {
    if (!q.trim()) {
      return;
    }
    let stale = false;
    let aiApplied = false; // a late keyword response must not wipe AI hits
    const fast = setTimeout(() => {
      fetch(`/api/search?owner=${owner}&q=${encodeURIComponent(q)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!stale && !aiApplied && d) setHits(d.hits ?? []);
        })
        .catch(() => {});
    }, 160);
    const slow =
      q.trim().split(/\s+/).length >= 2
        ? setTimeout(() => {
            fetch(`/api/search?owner=${owner}&q=${encodeURIComponent(q)}&ai=1`)
              .then((r) => (r.ok ? r.json() : null))
              .then((d: { hits?: SearchHit[] } | null) => {
                if (!stale && d) {
                  aiApplied = true;
                  setHits(d.hits ?? []);
                }
              })
              .catch(() => {});
          }, 800)
        : null;
    return () => {
      stale = true;
      clearTimeout(fast);
      if (slow) clearTimeout(slow);
    };
  }, [q, owner]);

  const shownCommands = q.trim()
    ? commands.filter((c) => c.label.toLowerCase().includes(q.toLowerCase()))
    : commands;

  return (
    <div className={styles.paletteWrap} onClick={onClose}>
      <div className={styles.palette} onClick={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className={styles.paletteInput}
          placeholder="Search contacts + journal, or jump to…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <div className={styles.paletteList}>
          {shownCommands.map((c) => (
            <button
              key={c.label}
              className={styles.paletteItem}
              onClick={() => {
                c.run();
                onClose();
              }}
            >
              <span className={styles.paletteKind}>go</span>
              {c.label}
            </button>
          ))}
          {(q.trim() ? hits : []).map((h) => (
            <button
              key={h.id}
              className={styles.paletteItem}
              onClick={() => {
                onOpen(h.id);
                onClose();
              }}
            >
              <span className={styles.paletteKind}>{h.channel === "email" ? "mail" : "in"}</span>
              <span className={styles.cardName}>{h.name}</span>
              <span className={styles.cardMeta} style={{ marginBottom: 0 }}>
                {h.snippet ?? [h.role_title, h.company].filter(Boolean).join(" · ")}
              </span>
            </button>
          ))}
          {q.trim() && hits.length === 0 && shownCommands.length === 0 && (
            <div className={styles.bellEmpty}>No matches.</div>
          )}
        </div>
      </div>
    </div>
  );
}
