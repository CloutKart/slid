// Pure parser for the journal's slash commands (client-safe, no server imports)
// so the card can preview exactly what a command will do before it runs.
//
//   /note    <text>                  → a journal note
//   /meeting <text>                  → a meeting touch
//   /call    <text>                  → a call touch
//   /promise <text> [by <when>]      → a commitment, optionally with a due date
//
// `by <when>` accepts: 2026-07-20 · today · tomorrow · friday · next friday · 3d · 2w

export type JournalCommandKind = "note" | "meeting" | "call" | "promise";

export type JournalCommand = {
  kind: JournalCommandKind;
  body: string;
  dueAt: Date | null; // only meaningful for /promise
};

export const COMMAND_HELP = "/note · /meeting · /call · /promise <text> by <when>";

const ALIASES: Record<string, JournalCommandKind> = {
  note: "note", n: "note",
  meeting: "meeting", m: "meeting",
  call: "call", c: "call",
  promise: "promise", p: "promise",
};

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Resolve a "by <when>" phrase into a Date (17:00 local), or null if unparseable. */
export function parseDuePhrase(phrase: string, now: number): Date | null {
  const p = phrase.trim().toLowerCase().replace(/^next\s+/, "");
  if (!p) return null;
  const at5 = (d: Date) => {
    d.setHours(17, 0, 0, 0);
    return d;
  };

  const iso = p.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return at5(new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])));

  if (p === "today") return at5(new Date(now));
  if (p === "tomorrow") {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    return at5(d);
  }

  const rel = p.match(/^(\d+)\s*(d|day|days|w|week|weeks)$/);
  if (rel) {
    const d = new Date(now);
    d.setDate(d.getDate() + Number(rel[1]) * (rel[2].startsWith("w") ? 7 : 1));
    return at5(d);
  }

  const wd = WEEKDAYS.indexOf(p);
  if (wd >= 0) {
    const d = new Date(now);
    const delta = (wd - d.getDay() + 7) % 7 || 7; // the NEXT one; never today
    d.setDate(d.getDate() + delta);
    return at5(d);
  }
  return null;
}

/** Parse a leading "/kind rest" command; null when the input isn't a command. */
export function parseCommand(raw: string, now: number): JournalCommand | null {
  const m = raw.match(/^\s*\/(\w+)\s*([\s\S]*)$/);
  if (!m) return null;
  const kind = ALIASES[m[1].toLowerCase()];
  if (!kind) return null;

  let body = m[2].trim();
  let dueAt: Date | null = null;

  if (kind === "promise") {
    const by = body.match(/\s+by\s+(\S.*)$/i);
    if (by) {
      const parsed = parseDuePhrase(by[1], now);
      if (parsed) {
        dueAt = parsed;
        body = body.slice(0, by.index).trim();
      }
    }
  }

  return body ? { kind, body, dueAt } : null;
}
