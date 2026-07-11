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

  useEffect(() => {
    if (!q.trim()) {
      return;
    }
    const id = setTimeout(() => {
      fetch(`/api/search?owner=${owner}&q=${encodeURIComponent(q)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setHits(d.hits ?? []))
        .catch(() => {});
    }, 160);
    return () => clearTimeout(id);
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
