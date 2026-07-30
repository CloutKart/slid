import type { Channel, NewContact } from "@/lib/types";

// CSV / Sales Navigator import (pure). Nobody hand-enters 50 prospects.

/** Minimal RFC-4180-ish CSV parser: quoted fields, "" escapes, commas, CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const HEADER_ALIASES: Record<string, string> = {
  name: "name",
  "full name": "name",
  fullname: "name",
  "first name": "first",
  firstname: "first",
  "last name": "last",
  lastname: "last",
  company: "company",
  "company name": "company",
  organization: "company",
  account: "company",
  title: "role",
  role: "role",
  "job title": "role",
  position: "role",
  email: "email",
  "email address": "email",
  linkedin: "linkedin",
  "linkedin url": "linkedin",
  "profile url": "linkedin",
  "linkedin profile": "linkedin",
  channel: "channel",
  hook: "hook",
  note: "hook",
  notes: "hook",
  reason: "hook",
};

export type ImportParse = { contacts: NewContact[]; skipped: number; errors: string[] };

/** Same shape `parseEmail` accepts in lib/gmail.ts — reply matching compares
 *  against these, so a malformed address here is a card that can never match. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Map a CSV (with a header row) to NewContact[]. Combines first/last name and
 *  infers channel (LinkedIn if a profile URL but no email). */
export function parseImport(text: string): ImportParse {
  const rows = parseCsv(text);
  if (rows.length < 2) {
    return { contacts: [], skipped: 0, errors: ["CSV needs a header row and at least one data row"] };
  }
  const header = rows[0].map((h) => HEADER_ALIASES[h.trim().toLowerCase()] ?? "");
  const contacts: NewContact[] = [];
  const errors: string[] = [];
  let skipped = 0;
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    const get = (key: string) => {
      const idx = header.indexOf(key);
      return idx >= 0 ? (cells[idx] ?? "").trim() : "";
    };
    let name = get("name");
    if (!name) name = [get("first"), get("last")].filter(Boolean).join(" ").trim();
    if (!name) {
      skipped++;
      continue;
    }
    const linkedin = get("linkedin") || null;
    // Drop anything that isn't a real address: storing it would produce a card
    // that silently never matches an inbound reply.
    const rawEmail = get("email");
    const email = rawEmail && EMAIL_RE.test(rawEmail) ? rawEmail : null;
    if (rawEmail && !email) errors.push(`Ignored an invalid email for "${name}": ${rawEmail.slice(0, 60)}`);
    const raw = get("channel").toLowerCase();
    const channel: Channel =
      raw === "linkedin" || raw === "email" ? (raw as Channel) : linkedin && !email ? "linkedin" : "email";
    contacts.push({
      name,
      company: get("company") || null,
      role_title: get("role") || null,
      channel,
      email,
      linkedin_url: linkedin,
      hook: get("hook") || null,
    });
  }
  return { contacts, skipped, errors };
}
