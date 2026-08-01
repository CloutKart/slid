// Shared, dependency-free types + constants. Safe to import from client
// components (no server-only code, no `pg`). Server query functions live in
// lib/queries.ts and import these.

export type Stage = "queued" | "contacted" | "replied" | "meeting" | "won";
export type Channel = "email" | "linkedin";
export type EventKind = "sent" | "view" | "reply" | "note" | "meeting" | "moved" | "call";

export const STAGES: Stage[] = ["queued", "contacted", "replied", "meeting", "won"];

/**
 * Tags marking a card that isn't real pipeline.
 *
 * Deliverability seeds and warmup traffic are genuine sends — they count toward
 * sending volume and domain reputation, because mailbox providers see them like
 * any other mail. They are NOT prospects, so they must stay out of the pipeline
 * numbers (stage counts, reply rate, funnel) and out of the follow-up engine,
 * which would otherwise nag you to chase a seed inbox every three days.
 */
export const NON_PIPELINE_TAGS = ["test", "warmup"] as const;

export function isNonPipeline(tags: string[] | null | undefined): boolean {
  return !!tags?.some((t) => (NON_PIPELINE_TAGS as readonly string[]).includes(t));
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
  excluded: { tests: number; warmups: number; sends: number };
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
