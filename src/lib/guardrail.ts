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

// ---- Spam risk -------------------------------------------------------------
// Separate concern from `checkTemplated`, which asks "does this read like a
// mass mailing". This asks "will a filter bin it, and will that cost us the
// domain". A message can be beautifully personal and still trip every filter
// there is by shouting about a FREE GUARANTEE through three shortened links.
//
// Same posture as the rest of this file: heuristic, explainable, instant, and
// never blocking. Scores are a nudge, not a verdict.

/** Phrases with a long history in spam corpora. Exported so lib/ai.ts can ban
 *  them at generation time too — the same contract CLICHES has, so what we
 *  flag and what the model is told to avoid cannot drift apart. */
export const SPAM_TRIGGERS = [
  "act now",
  "buy now",
  "click here",
  "congratulations",
  "credit card",
  "dear friend",
  "double your",
  "earn money",
  "for free",
  "free trial",
  "guarantee",
  "instant access",
  "limited time",
  "make money",
  "no obligation",
  "no strings attached",
  "once in a lifetime",
  "order now",
  "risk free",
  "risk-free",
  "special promotion",
  "this is not spam",
  "urgent",
  "why pay more",
  "winner",
  "work from home",
  "100% free",
  "100% satisfied",
];

/** Link shorteners hide the destination from both the recipient and the
 *  filter, which is exactly why spam uses them — and why they score badly. */
const SHORTENERS = /\b(?:bit\.ly|tinyurl\.com|t\.co|goo\.gl|ow\.ly|is\.gd|buff\.ly|rebrand\.ly|cutt\.ly|shorturl\.at)\b/i;

const URL_RE = /https?:\/\/[^\s<>()]+/gi;

/** Words in caps that aren't ordinary acronyms (NDA, SEO, B2B, CEO). */
const SHOUTED = /\b[A-Z]{4,}\b/g;

export type SpamRisk = {
  /** 0 = clean. Roughly "number of weighted problems"; the level matters more. */
  score: number;
  level: "clean" | "caution" | "risky";
  reasons: string[];
};

export type SpamRiskInput = {
  subject?: string;
  body: string;
  /** Attachments on a FIRST cold email are a well-known filter trigger; on a
   *  reply to an ongoing thread they're entirely normal. */
  attachmentCount?: number;
  /** True when this is the opening message rather than a reply. */
  isFirstTouch?: boolean;
};

/**
 * Score outbound copy for the things that get mail filtered.
 *
 * Weighted, because these are not equal: a faked `Re:` on a cold email is a
 * deliberate deception filters look for, while one extra link is a mild smell.
 * The thresholds are set so a normal, well-written cold email scores `clean` —
 * a checker that flags everything gets ignored, and then it protects nothing.
 */
export function checkSpamRisk(input: SpamRiskInput): SpamRisk {
  const { subject = "", body, attachmentCount = 0, isFirstTouch = false } = input;
  const reasons: string[] = [];
  let score = 0;

  const lower = `${subject}\n${body}`.toLowerCase();
  const triggers = SPAM_TRIGGERS.filter((t) => lower.includes(t));
  if (triggers.length) {
    score += triggers.length;
    reasons.push(`spam-filter phrase${triggers.length > 1 ? "s" : ""}: ${triggers.slice(0, 3).join(", ")}`);
  }

  const links = body.match(URL_RE) ?? [];
  if (links.length > 2) {
    score += links.length - 2;
    reasons.push(`${links.length} links — cold email does better with one`);
  }
  if (SHORTENERS.test(body)) {
    score += 2;
    reasons.push("shortened link (bit.ly etc) — hides the destination, filters treat it as evasion");
  }

  // Strip Markdown emphasis first, or **BOLD** headings read as shouting.
  const shouted = body.replace(/\*+/g, "").match(SHOUTED) ?? [];
  if (shouted.length) {
    score += shouted.length;
    reasons.push(`SHOUTED word${shouted.length > 1 ? "s" : ""}: ${shouted.slice(0, 3).join(", ")}`);
  }
  if (/[!?]{2,}/.test(`${subject} ${body}`)) {
    score += 1;
    reasons.push("repeated !! or ?? reads as hype");
  }
  if (/\$\$|\bfree\b.*\bfree\b/i.test(body)) {
    score += 1;
    reasons.push("money/urgency wording repeated");
  }

  if (subject.trim()) {
    if (isFirstTouch && /^\s*(re|fwd?)\s*:/i.test(subject)) {
      // Deliberate deception — pretending to be a reply to a conversation that
      // never happened. Filters and recipients both punish this.
      score += 3;
      reasons.push('subject fakes "Re:" on a first email — a real deliverability offence, not a trick worth using');
    }
    if (subject.length > 70) {
      score += 1;
      reasons.push(`subject is ${subject.length} chars — it will be truncated`);
    }
    if ((subject.replace(/\*+/g, "").match(SHOUTED) ?? []).length) {
      score += 1;
      reasons.push("subject SHOUTS");
    }
  }

  if (isFirstTouch && attachmentCount > 0) {
    score += 2;
    reasons.push("attachment on a first cold email — filters distrust it; link to the file instead");
  }

  const level: SpamRisk["level"] = score >= 5 ? "risky" : score >= 2 ? "caution" : "clean";
  return { score, level, reasons };
}
