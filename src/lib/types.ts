// Shared, dependency-free types + constants. Safe to import from client
// components (no server-only code, no `pg`). Server query functions live in
// lib/queries.ts and import these.

export type Stage = "queued" | "contacted" | "replied" | "meeting" | "won";
export type Channel = "email" | "linkedin";
export type EventKind = "sent" | "view" | "reply" | "note" | "meeting" | "moved" | "call";

export const STAGES: Stage[] = ["queued", "contacted", "replied", "meeting", "won"];

/**
 * Columns that sit apart from the five-stage funnel.
 *
 * These are driven by TAGS, not by `stage`, and that distinction is the point:
 * a deliverability seed cannot meaningfully be queued → contacted → replied, so
 * making it a stage would corrupt the pipeline's meaning. A card carrying one of
 * these tags leaves the funnel entirely and appears here instead — exactly once,
 * in the first matching column.
 *
 * They are genuine sends: they still count toward sending volume, bounce rate
 * and the reputation meter, because mailbox providers saw them like any other
 * mail. They are not prospects, so they stay out of the pipeline numbers and out
 * of the follow-up engine, which would otherwise nag you to chase a seed inbox
 * every three days.
 */
export const ASIDE_COLUMNS = [
  {
    key: "tests",
    label: "Tests",
    num: "T1",
    tags: ["test", "warmup"],
    blurb: "deliverability seeds & warmup — real sends, not prospects",
  },
  {
    key: "personals",
    label: "Personals",
    num: "T2",
    tags: ["internal"],
    blurb: "mail to your own team",
  },
] as const;

export type AsideColumnKey = (typeof ASIDE_COLUMNS)[number]["key"];

/** Which aside column a card belongs to, or null when it's real pipeline.
 *  First match wins, so a card tagged both `test` and `internal` — which the
 *  capture does produce for a test sent to a colleague — lands in Tests. */
export function asideColumnFor(tags: string[] | null | undefined): AsideColumnKey | null {
  if (!tags?.length) return null;
  for (const col of ASIDE_COLUMNS) {
    if (tags.some((t) => (col.tags as readonly string[]).includes(t))) return col.key;
  }
  return null;
}

/** True when a card is NOT part of the pipeline — it lives in an aside column,
 *  is excluded from every funnel figure, and never triggers a follow-up nudge. */
export function isNonPipeline(tags: string[] | null | undefined): boolean {
  return asideColumnFor(tags) !== null;
}

/**
 * Where a message landed in the recipient's mailbox.
 *
 * This is what a deliverability test is FOR — a send that reached the spam
 * folder is, for every practical purpose, a send that did not happen. Null
 * (absent from this list) means "not known", and the distinction is load-bearing
 * everywhere it's counted: treating unknown as inbox manufactures a reassuring
 * placement rate out of cards nobody ever checked.
 */
export const PLACEMENTS = [
  { key: "inbox", label: "inbox", color: "var(--health-active)" },
  { key: "promotions", label: "promotions", color: "var(--health-warm)" },
  { key: "spam", label: "spam", color: "var(--accent)" },
] as const;

export type Placement = (typeof PLACEMENTS)[number]["key"];

export function placementMeta(p: Placement | null | undefined) {
  return PLACEMENTS.find((x) => x.key === p) ?? null;
}

export type Contact = {
  id: string;
  owner_id: string;
  name: string;
  company: string | null;
  role_title: string | null;
  channel: Channel;
  stage: Stage;
  digest: string | null;
  unread: boolean;
  last_activity_at: string;
  email: string | null;
  gmail_thread_id: string | null;
  linkedin_url: string | null;
  snooze_until: string | null;
  next_meeting_at: string | null;
  next_meeting_link: string | null; // one-click join (Google Meet), set by "add to calendar"
  /** Deliverability: 'hard_bounce' means the address is dead and must not be
   *  mailed again — repeatedly sending to dead addresses is what turns a bounce
   *  problem into a domain-reputation problem. Set by the Gmail webhook. */
  email_status?: "ok" | "soft_bounce" | "hard_bounce";
  /** Where mail to this address actually landed. Null is "not known", which is
   *  deliberately NOT the same as 'inbox' — see PLACEMENTS. */
  placement?: Placement | null;
  placement_at?: string | null;
  placement_source?: "auto" | "manual" | null;
  tags: string[];
  // Joined from contact_ai for the board/Today (optional — absent on some queries).
  triage?: TriagePriority | null;
  has_draft?: boolean;
};

export type JournalEvent = {
  id: string;
  contact_id: string;
  owner_id: string;
  kind: EventKind;
  body: string | null;
  occurred_at: string;
};

export type TeamMember = { id: string; name: string | null; email: string; role: string };

export type NewContact = {
  name: string;
  company?: string | null;
  role_title?: string | null;
  channel: Channel;
  hook?: string | null;
  email?: string | null;
  linkedin_url?: string | null;
};

// ---- Phase 4 (AI inbound) ----

export type Intent = "interested" | "question" | "objection" | "not_now" | "auto_reply";
export type DraftTone = "warm" | "concise" | "detailed";
export type Draft = { tone: DraftTone; text: string; confidence?: number };
export type TriagePriority = "needs_reply" | "quick_ack" | "ignore";

/** A parsed scheduling commitment the user confirms before it's written to the
 *  calendar. `datetime` is null when the phrase is too vague to resolve. */
export type SchedulingProposal = {
  title: string;
  phrase: string;
  datetime: string | null;
  ambiguous: boolean;
} | null;

export type Task = {
  id: string;
  contact_id: string;
  owner_id: string;
  body: string;
  done: boolean;
  source: "manual" | "ai";
  due_at: string | null; // a "promise" deadline; past-due + open = overdue
  created_at: string;
};

/** A task joined to its contact, for the board-wide Tasks view. */
export type OwnerTask = Task & {
  contact_name: string;
  contact_company: string | null;
  stage: Stage;
  channel: Channel;
};

export type ContactAI = {
  contact_id: string;
  intent: Intent | null;
  suggested_stage: Stage | null;
  drafts: Draft[];
  brief: string | null;
  proposed_meeting: SchedulingProposal;
  triage: TriagePriority | null;
  confidence: number | null; // model's self-reported confidence (0-1) for the classification
  updated_at: string | null;
};

/** Structured filter parsed from a natural-language search query (lib/ai.ts). */
export type SearchFilter = {
  text?: string;
  stage?: Stage;
  channel?: Channel;
  unread?: boolean;
  repliedWithinDays?: number;
  tag?: string;
};

// ---- Phase 6 (Supporting) ----

export type Template = { id: string; name: string; body: string; created_at: string };

/** A file staged for an outbound email. Bytes live in Supabase Storage; this is
 *  just the metadata + path. */
export type Attachment = {
  id: string;
  contact_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  storage_path: string;
  sent: boolean;
  created_at: string;
};

/** An attachment plus a short-lived signed URL, so the browser can preview it
 *  without the private bucket ever being public. */
export type AttachmentPreview = Attachment & { previewUrl: string | null };

export type ChannelStat = {
  channel: Channel;
  total: number;
  reached: number;
  replied: number;
  replyRate: number; // replied / reached, 0..1
};

export type TagStat = { tag: string; n: number };
export type WeekStat = { weekStart: string; touches: number; replies: number };

export type Analytics = {
  /** Cards deliberately left OUT of every figure below — deliverability seeds
   *  and warmup traffic. Real sends that affect the domain, but not prospects,
   *  so they're reported separately rather than silently dropped. */
  excluded: { tests: number; warmups: number; internals: number; sends: number };
  /** Where mail to these addresses landed, counted over cards where it is
   *  actually known. `recorded` is the denominator on purpose: a placement rate
   *  computed over every card would silently treat "never checked" as "inbox".
   *  Counted across ALL cards, tests included — placement is a deliverability
   *  figure, and the tests are the whole point of measuring it. */
  placement: { inbox: number; promotions: number; spam: number; recorded: number };
  totalContacts: number;
  stageCounts: Record<Stage, number>;
  byChannel: ChannelStat[];
  medianTimeToReplyHours: number | null;
  activePipeline: number; // stage in contacted/replied/meeting
  won: number;
  winRate: number; // won / reached, 0..1
  unread: number; // replies still to handle
  dueNow: number; // follow-ups past cadence
  meetingsUpcoming: number; // next_meeting_at >= now
  avgTouchesPerContact: number;
  topTags: TagStat[];
  weekly: WeekStat[]; // last 8 weeks of activity
};

export type SearchHit = Contact & { snippet: string | null };

export type TemplateWarning = { tooTemplated: boolean; reasons: string[] };

/** Everything the model is given to curate output for one specific lead.
 *  The extra fields are what let a draft cite something real — a tag, the
 *  original hook, how long they've been quiet, what we still owe them — instead
 *  of producing generic filler. */
export type LeadContext = {
  name: string;
  company: string | null;
  role_title: string | null;
  stage: Stage;
  channel: Channel;
  currentDate: string;
  thread: { kind: string; body: string | null; occurred_at: string }[];
  latestReply: string | null;
  pastGoodReplies: string[];
  // --- personalisation signal ---
  tags: string[];
  hook: string | null; // the card's digest: why we reached out in the first place
  daysSinceLastTouch: number; // since ANY journal event (drives cadence)
  /** Since WE last emailed them. A note I jot to myself shouldn't make a
   *  follow-up claim "it's been 0 days" — only an actual outbound counts. */
  daysSinceOutbound: number | null;
  lastTouchKind: string | null; // sent / reply / call / meeting / note
  openTasks: string[]; // commitments we still owe them
  nextMeetingAt: string | null;
  awaitingReply: boolean; // we sent, they haven't answered → a follow-up, not a reply
  // --- the sender ---
  senderName: string;
  senderOrg?: string | null;
  signoff: string | null;
  voiceSamples: string | null;
};
