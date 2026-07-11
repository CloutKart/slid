import type { TemplateWarning } from "@/lib/types";

// Anti-generic guardrail (pure, client-safe). Warns when a message reads like a
// mass template rather than something written for this one person. Heuristic and
// explainable — instant, never blocks, only nudges.

// Exported: this doubles as the banned-phrase list handed to the model in
// lib/ai.ts, so "what we flag" and "what we tell the AI to avoid" can never drift.
export const CLICHES = [
  "i hope this email finds you well",
  "i hope you are doing well",
  "reach out",
  "reaching out",
  "touch base",
  "circle back",
  "circling back",
  "quick question",
  "just following up",
  "just checking in",
  "came across your profile",
  "let me know your thoughts",
  "picking your brain",
  "synergy",
  "to whom it may concern",
];

/** Words that scream "a language model wrote this". Not flagged by the guardrail
 *  (too many false positives on real writing) but banned in generation. */
export const AI_TELLS = [
  "delve",
  "leverage",
  "seamless",
  "robust",
  "elevate",
  "landscape",
  "realm",
  "testament",
  "underscore",
  "pivotal",
  "furthermore",
  "moreover",
  "in today's fast-paced",
  "unlock the potential",
  "at your earliest convenience",
];
const PLACEHOLDER = /\{\{\s*\w+\s*\}\}|\[[A-Za-z ]+\]|<[A-Za-z ]+>|\bFIRST[_ ]?NAME\b/i;

export function checkTemplated(text: string): TemplateWarning {
  const reasons: string[] = [];
  const lower = text.toLowerCase();
  const hits = CLICHES.filter((c) => lower.includes(c));
  if (hits.length) reasons.push(`cliché phrasing: ${hits.slice(0, 3).join(", ")}`);
  if (PLACEHOLDER.test(text)) reasons.push("unfilled placeholder (e.g. {{name}} / [Name])");
  const hasNumber = /\d/.test(text);
  const hasSpecific = /(?:^|[.!?]\s+|\s)[A-Z][a-z]{2,}/.test(text.replace(/^\s*\w+/, ""));
  if (!hasNumber && !hasSpecific && text.length > 40) reasons.push("no specific detail about this lead");
  return { tooTemplated: reasons.length > 0, reasons };
}
