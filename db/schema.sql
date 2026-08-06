-- slid — schema + Row-Level Security
--
-- Identity model (NOT Supabase Auth): every request runs inside a transaction
-- where lib/db.ts withUser() sets two transaction-local GUCs:
--     app.user_id  -> the caller's app_user.id (uuid)
--     app.role     -> 'founder' | 'member'
-- Policies read them via the helper functions below. With no identity set,
-- app_current_user_id() is NULL and every policy yields zero rows (by design).
--
-- Run this file as the TABLE OWNER (Supabase `postgres`) via scripts/apply-schema.ts.
-- gen_random_uuid() is core in Postgres 13+ (Supabase + modern local PG), so no
-- extension is required.

-- ---------------------------------------------------------------------------
-- Identity helpers (read the request-scoped GUCs; missing_ok = true)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_current_user_id() RETURNS uuid
  LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION app_current_role() RETURNS text
  LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('app.role', true), '') $$;

-- ---------------------------------------------------------------------------
-- app_user — intentionally NOT RLS-scoped (names must resolve for the founder
-- read-across + owner selector). Founder-only reads are guarded in app code
-- (see lib/queries.ts listTeam).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app_user (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email      text NOT NULL UNIQUE,
  name       text,
  role       text NOT NULL DEFAULT 'member' CHECK (role IN ('founder', 'member')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- contact — a prospect/thread on someone's board
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS contact (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id         uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  name             text NOT NULL,
  company          text,
  role_title       text,
  channel          text NOT NULL DEFAULT 'email'  CHECK (channel IN ('email', 'linkedin')),
  stage            text NOT NULL DEFAULT 'queued'
                     CHECK (stage IN ('queued', 'contacted', 'replied', 'meeting', 'won')),
  -- Stage-aware digest line shown on the card face. Phase 1: deterministic
  -- placeholder set by the app. Phase 4: replaced by the Groq-generated summary.
  digest           text,
  unread           boolean NOT NULL DEFAULT false,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS contact_owner_idx ON contact (owner_id, stage);

-- ---------------------------------------------------------------------------
-- journal_event — one logged touch. owner_id is denormalized so RLS on this
-- table never has to join back to contact.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS journal_event (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id  uuid NOT NULL REFERENCES contact(id) ON DELETE CASCADE,
  owner_id    uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  kind        text NOT NULL
                CHECK (kind IN ('sent', 'view', 'reply', 'note', 'meeting', 'moved')),
  body        text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS journal_contact_idx ON journal_event (contact_id, occurred_at DESC);

-- ---------------------------------------------------------------------------
-- email_account — connected mailbox. Owner-only for everything, including the
-- founder (seeing a teammate's pipeline is oversight; holding a token that
-- opens their inbox is not). Tokens are ciphertext (bytea), never plaintext.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_account (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id      uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  provider      text NOT NULL DEFAULT 'gmail',
  email         text NOT NULL,
  access_token  bytea,
  refresh_token bytea,
  history_id    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, email)
);

-- ---------------------------------------------------------------------------
-- Row-Level Security. ENABLE + FORCE so even the table owner obeys policies
-- (closes the Supabase-`postgres` gap). app_user is deliberately left open.
-- ---------------------------------------------------------------------------
ALTER TABLE contact       ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact       FORCE  ROW LEVEL SECURITY;
ALTER TABLE journal_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_event FORCE  ROW LEVEL SECURITY;
ALTER TABLE email_account ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_account FORCE  ROW LEVEL SECURITY;

-- contact: read = own-or-founder; write = own-only.
DROP POLICY IF EXISTS contact_read  ON contact;
CREATE POLICY contact_read ON contact FOR SELECT
  USING (owner_id = app_current_user_id() OR app_current_role() = 'founder');

DROP POLICY IF EXISTS contact_insert ON contact;
CREATE POLICY contact_insert ON contact FOR INSERT
  WITH CHECK (owner_id = app_current_user_id());

DROP POLICY IF EXISTS contact_update ON contact;
CREATE POLICY contact_update ON contact FOR UPDATE
  USING (owner_id = app_current_user_id())
  WITH CHECK (owner_id = app_current_user_id());

DROP POLICY IF EXISTS contact_delete ON contact;
CREATE POLICY contact_delete ON contact FOR DELETE
  USING (owner_id = app_current_user_id());

-- journal_event: same shape as contact.
DROP POLICY IF EXISTS journal_read ON journal_event;
CREATE POLICY journal_read ON journal_event FOR SELECT
  USING (owner_id = app_current_user_id() OR app_current_role() = 'founder');

DROP POLICY IF EXISTS journal_insert ON journal_event;
CREATE POLICY journal_insert ON journal_event FOR INSERT
  WITH CHECK (owner_id = app_current_user_id());

DROP POLICY IF EXISTS journal_update ON journal_event;
CREATE POLICY journal_update ON journal_event FOR UPDATE
  USING (owner_id = app_current_user_id())
  WITH CHECK (owner_id = app_current_user_id());

DROP POLICY IF EXISTS journal_delete ON journal_event;
CREATE POLICY journal_delete ON journal_event FOR DELETE
  USING (owner_id = app_current_user_id());

-- email_account: own-only for EVERYTHING. No founder override, ever.
DROP POLICY IF EXISTS email_account_all ON email_account;
CREATE POLICY email_account_all ON email_account FOR ALL
  USING (owner_id = app_current_user_id())
  WITH CHECK (owner_id = app_current_user_id());

-- ===========================================================================
-- Phase 2 (Gmail integration) — additive, idempotent.
--
-- Reply routing avoids any RLS bypass: the webhook resolves a mailbox address
-- to its owner via app_user (not RLS-scoped), then acts AS that owner through
-- withUser(). This assumes the connected Gmail equals the user's login email
-- (the single-Google-identity model). Encrypted tokens stay in the RLS-forced
-- email_account, readable only by their owner.
-- ===========================================================================

-- Match keys for inbound replies: the prospect's address, and the Gmail thread
-- id (cached once we've seen a message in that thread).
ALTER TABLE contact ADD COLUMN IF NOT EXISTS email           text;
ALTER TABLE contact ADD COLUMN IF NOT EXISTS gmail_thread_id text;
CREATE INDEX IF NOT EXISTS contact_email_idx  ON contact (owner_id, lower(email));
CREATE INDEX IF NOT EXISTS contact_thread_idx ON contact (owner_id, gmail_thread_id);

-- Dedupe: one journal row per Gmail message. NULLs are distinct in Postgres
-- uniques, so manual events (external_id IS NULL) never collide.
ALTER TABLE journal_event ADD COLUMN IF NOT EXISTS external_id text;
CREATE UNIQUE INDEX IF NOT EXISTS journal_external_uk ON journal_event (owner_id, external_id);

-- Track Gmail `watch` lifetime so we know when to renew (expires <= 7 days).
ALTER TABLE email_account ADD COLUMN IF NOT EXISTS watch_expiration timestamptz;

-- ===========================================================================
-- Phase 3 (Follow-up engine) — additive, idempotent.
--   snooze_until   : dormant until this time; the card resurfaces automatically
--                    once it passes (filtered at read time, no background job).
--   next_meeting_at: an upcoming scheduled meeting (feeds the Today "meetings"
--                    bucket; Phase 4's AI calendar flow populates the same field).
-- ===========================================================================
ALTER TABLE contact ADD COLUMN IF NOT EXISTS snooze_until    timestamptz;
ALTER TABLE contact ADD COLUMN IF NOT EXISTS next_meeting_at timestamptz;
CREATE INDEX IF NOT EXISTS contact_snooze_idx  ON contact (owner_id, snooze_until);
CREATE INDEX IF NOT EXISTS contact_meeting_idx ON contact (owner_id, next_meeting_at);

-- ===========================================================================
-- Phase 4 (AI inbound) — additive. All AI output is a SUGGESTION the user
-- confirms; nothing here is auto-applied. Same own-or-founder read / own-only
-- write RLS as the pipeline tables.
--
--   task       : action commitments extracted from a reply → a checklist.
--   contact_ai : per-lead AI state (intent, suggested stage, drafts, brief,
--                proposed meeting, triage priority). 1:1 with contact.
-- ===========================================================================
CREATE TABLE IF NOT EXISTS task (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id uuid NOT NULL REFERENCES contact(id) ON DELETE CASCADE,
  owner_id   uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  body       text NOT NULL,
  done       boolean NOT NULL DEFAULT false,
  source     text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ai')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS task_contact_idx ON task (contact_id, done);

CREATE TABLE IF NOT EXISTS contact_ai (
  contact_id       uuid PRIMARY KEY REFERENCES contact(id) ON DELETE CASCADE,
  owner_id         uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  intent           text,
  suggested_stage  text,
  drafts           jsonb NOT NULL DEFAULT '[]'::jsonb,
  brief            text,
  proposed_meeting jsonb,
  triage           text,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE task       ENABLE ROW LEVEL SECURITY;
ALTER TABLE task       FORCE  ROW LEVEL SECURITY;
ALTER TABLE contact_ai ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_ai FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS task_read ON task;
CREATE POLICY task_read ON task FOR SELECT
  USING (owner_id = app_current_user_id() OR app_current_role() = 'founder');
DROP POLICY IF EXISTS task_write ON task;
CREATE POLICY task_write ON task FOR ALL
  USING (owner_id = app_current_user_id())
  WITH CHECK (owner_id = app_current_user_id());

DROP POLICY IF EXISTS contact_ai_read ON contact_ai;
CREATE POLICY contact_ai_read ON contact_ai FOR SELECT
  USING (owner_id = app_current_user_id() OR app_current_role() = 'founder');
DROP POLICY IF EXISTS contact_ai_write ON contact_ai;
CREATE POLICY contact_ai_write ON contact_ai FOR ALL
  USING (owner_id = app_current_user_id())
  WITH CHECK (owner_id = app_current_user_id());

-- ===========================================================================
-- Phase 5 (LinkedIn) — additive. NO automation/scraping/sending anywhere. Touches
-- arrive only via manual logging or the optional passive-capture extension, which
-- authenticates with a per-user ingest token and journals what the user did in
-- their own browser. Matching uses the prospect's LinkedIn profile URL.
-- ===========================================================================
ALTER TABLE contact ADD COLUMN IF NOT EXISTS linkedin_url text;
CREATE INDEX IF NOT EXISTS contact_linkedin_idx ON contact (owner_id, linkedin_url);

-- Per-user token the capture extension sends as a bearer credential. Resolved to
-- an owner via app_user (not RLS-scoped), like the Gmail mailbox → owner lookup.
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS ingest_token text;
CREATE UNIQUE INDEX IF NOT EXISTS app_user_ingest_token_idx ON app_user (ingest_token) WHERE ingest_token IS NOT NULL;

-- ===========================================================================
-- Phase 6 (Supporting) — additive. Tags + filters, saved templates. Analytics
-- and full-text search derive from existing tables (no new source).
-- ===========================================================================
ALTER TABLE contact ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS contact_tags_idx ON contact USING GIN (tags);

CREATE TABLE IF NOT EXISTS template (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  name       text NOT NULL,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE template ENABLE ROW LEVEL SECURITY;
ALTER TABLE template FORCE  ROW LEVEL SECURITY;
DROP POLICY IF EXISTS template_read ON template;
CREATE POLICY template_read ON template FOR SELECT
  USING (owner_id = app_current_user_id() OR app_current_role() = 'founder');
DROP POLICY IF EXISTS template_write ON template;
CREATE POLICY template_write ON template FOR ALL
  USING (owner_id = app_current_user_id())
  WITH CHECK (owner_id = app_current_user_id());

-- ===========================================================================
-- Phase 7 (v1.5) — additive, idempotent.
--   contact_ai.confidence   : the model's self-reported confidence (0-1) for the
--     latest classification, surfaced in the UI as a "double-check me" cue. Each
--     draft carries its own confidence inside the existing `drafts` jsonb.
--   contact.next_meeting_link : one-click join URL for the upcoming meeting
--     (Google Meet `hangoutLink`, else the event's `htmlLink`). Set only by the
--     "add to calendar" flow; cleared when the meeting is cleared.
-- ===========================================================================
ALTER TABLE contact_ai ADD COLUMN IF NOT EXISTS confidence real;
ALTER TABLE contact    ADD COLUMN IF NOT EXISTS next_meeting_link text;

--   task.due_at : a "promise" deadline. Past-due + not done => an overdue promise
--     in the notification bell.
ALTER TABLE task ADD COLUMN IF NOT EXISTS due_at timestamptz;
CREATE INDEX IF NOT EXISTS task_due_idx ON task (owner_id, due_at) WHERE done = false;

--   push_subscription : browser Web Push endpoints, one row per device. Own-only
--     for everything (a founder must never read a teammate's push endpoints), the
--     same posture as email_account. The webhook acts AS the owner via withUser().
CREATE TABLE IF NOT EXISTS push_subscription (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  endpoint   text NOT NULL UNIQUE,
  p256dh     text NOT NULL,
  auth       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_owner_idx ON push_subscription (owner_id);

ALTER TABLE push_subscription ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_subscription FORCE  ROW LEVEL SECURITY;
DROP POLICY IF EXISTS push_subscription_all ON push_subscription;
CREATE POLICY push_subscription_all ON push_subscription FOR ALL
  USING (owner_id = app_current_user_id())
  WITH CHECK (owner_id = app_current_user_id());

--   journal_event.kind gains 'call' so the /call fast-command logs a real kind
--   rather than masquerading as a meeting.
ALTER TABLE journal_event DROP CONSTRAINT IF EXISTS journal_event_kind_check;
ALTER TABLE journal_event ADD CONSTRAINT journal_event_kind_check
  CHECK (kind IN ('sent', 'view', 'reply', 'note', 'meeting', 'moved', 'call'));

--   app_user.voice_* : the user's own writing voice, so drafts sound like THEM and
--     not like a language model. `voice_signoff` is how they actually end an email;
--     `voice_samples` is free text — a couple of emails they've really written,
--     which the model mirrors for register and phrasing.
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS voice_signoff text;
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS voice_samples text;

--   attachment : a file staged for an outbound email. The bytes live in Supabase
--     Storage (private bucket `email-attachments`); only the metadata + path are
--     here. Own-only for everything — a founder must never read a member's files,
--     the same posture as email_account / push_subscription.
CREATE TABLE IF NOT EXISTS attachment (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id     uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  contact_id   uuid NOT NULL REFERENCES contact(id) ON DELETE CASCADE,
  filename     text NOT NULL,
  mime_type    text NOT NULL DEFAULT 'application/octet-stream',
  size_bytes   bigint NOT NULL DEFAULT 0,
  storage_path text NOT NULL,
  sent         boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attachment_contact_idx ON attachment (contact_id, sent);

ALTER TABLE attachment ENABLE ROW LEVEL SECURITY;
ALTER TABLE attachment FORCE  ROW LEVEL SECURITY;
DROP POLICY IF EXISTS attachment_all ON attachment;
CREATE POLICY attachment_all ON attachment FOR ALL
  USING (owner_id = app_current_user_id())
  WITH CHECK (owner_id = app_current_user_id());

-- ===========================================================================
-- Phase 8 — additive, idempotent.
--
-- AI-extracted commitments are re-derived from the same reply every time the
-- user hits "analyze", so without a key the list doubled on every run. Scoped to
-- source = 'ai': a MANUAL task may legitimately repeat ("send the deck" twice),
-- and only the machine-generated ones are idempotent by nature.
-- ===========================================================================

-- contact.google_event_id : the Calendar event "add to calendar" created, so a
-- later reschedule PATCHes that event instead of stranding it at the old time
-- (the card's next_meeting_link kept pointing at the stale event) — and so
-- clearing the meeting can delete it. Null for meetings only ever set by hand.
ALTER TABLE contact ADD COLUMN IF NOT EXISTS google_event_id text;

-- Collapse any duplicates a pre-index database already accumulated, keeping the
-- oldest row (it may already be ticked done).
DELETE FROM task t
  USING task keep
 WHERE t.source = 'ai' AND keep.source = 'ai'
   AND t.contact_id = keep.contact_id
   AND lower(t.body) = lower(keep.body)
   AND (t.created_at, t.id) > (keep.created_at, keep.id); -- id breaks same-tx ties

CREATE UNIQUE INDEX IF NOT EXISTS task_ai_body_uk
  ON task (contact_id, lower(body)) WHERE source = 'ai';

-- ===========================================================================
-- Phase 9 — organisations + intra-org read-across. Additive, idempotent.
--
-- Until now there were exactly two visibility levels: your own board, and the
-- founder who sees everyone. That doesn't fit a second company sharing the
-- instance — its people need to see each OTHER's boards without seeing (or being
-- seen by) the first company.
--
-- An org is just an email domain. `read_across` opts a domain into mutual
-- visibility between its members; it defaults to FALSE, so adding a domain never
-- silently widens who can read what. The founder remains global.
--
-- What read-across grants is READ ONLY. Writes stay own-only for everyone — the
-- founder can't move a member's card today and an org peer can't either. The
-- own-only tables (email_account, push_subscription, attachment) are untouched:
-- seeing a colleague's pipeline is oversight, holding their mailbox token is not.
-- ===========================================================================
CREATE TABLE IF NOT EXISTS org (
  domain      text PRIMARY KEY,
  read_across boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Which org a user belongs to, derived from their login email's domain.
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS org text;
UPDATE app_user SET org = lower(split_part(email, '@', 2))
  WHERE org IS NULL AND position('@' in email) > 0;
CREATE INDEX IF NOT EXISTS app_user_org_idx ON app_user (org);

/*
 * True when the caller may read `target`'s rows because they share an org that
 * has read-across enabled.
 *
 * Deliberately derived from app_user + org rather than from a GUC: the app layer
 * sets app.user_id and app.role, so a bug there could claim a role, but it can
 * never claim membership of an org it isn't in. Both joins are primary-key
 * lookups, so this stays cheap per row.
 */
CREATE OR REPLACE FUNCTION app_can_read_peer(target uuid) RETURNS boolean
  LANGUAGE sql STABLE AS
$$ SELECT EXISTS (
     SELECT 1
     FROM app_user me
     JOIN app_user them ON them.org IS NOT NULL AND them.org = me.org
     JOIN org o         ON o.domain = me.org AND o.read_across
     WHERE me.id = app_current_user_id()
       AND them.id = target
   ) $$;

-- Widen the READ policies only. Each is own → founder → org peer.
DROP POLICY IF EXISTS contact_read ON contact;
CREATE POLICY contact_read ON contact FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id));

DROP POLICY IF EXISTS journal_read ON journal_event;
CREATE POLICY journal_read ON journal_event FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id));

DROP POLICY IF EXISTS task_read ON task;
CREATE POLICY task_read ON task FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id));

DROP POLICY IF EXISTS contact_ai_read ON contact_ai;
CREATE POLICY contact_ai_read ON contact_ai FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id));

DROP POLICY IF EXISTS template_read ON template;
CREATE POLICY template_read ON template FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id));

-- ===========================================================================
-- Phase 10 — deliverability. Additive, idempotent.
--
-- Protecting a sending domain needs three things recorded: how much is going
-- out, how far into warmup the domain is, and which addresses are dead.
-- Everything here is ADVISORY — no policy in the app blocks a send on it.
-- ===========================================================================

--   journal_event.via : which system actually delivered a `sent` touch.
--     Needed because a LinkedIn message, a hand-logged note and a real email
--     all write kind='sent', so counting emails was otherwise guesswork.
--     'gmail' is set by the two Gmail write paths (the composer's own send, and
--     the SENT-folder capture, which is how Instantly's volume gets counted).
ALTER TABLE journal_event ADD COLUMN IF NOT EXISTS via text;

--   Counting is always "the last 24 hours", never a calendar day: a rolling
--   window closes the send-30-at-23:59-and-30-more-at-00:01 hole, and avoids
--   the local-vs-UTC day-boundary trap entirely.
CREATE INDEX IF NOT EXISTS journal_sent_via_idx
  ON journal_event (owner_id, occurred_at) WHERE kind = 'sent' AND via = 'gmail';

--   email_account.warmup_started_at : when this domain began warming, which
--     fixes where it sits on the ramp. Null => no ramp, use the plateau.
--   email_account.daily_send_plateau : per-mailbox override of the steady-state
--     ceiling once warmup finishes.
ALTER TABLE email_account ADD COLUMN IF NOT EXISTS warmup_started_at  timestamptz;
ALTER TABLE email_account ADD COLUMN IF NOT EXISTS daily_send_plateau int;

--   contact.email_status : list hygiene. A hard bounce (5.x.x) means the
--     address is gone and must never be mailed again — repeatedly sending to
--     dead addresses is the fastest way to lose a domain's reputation. A soft
--     bounce (4.x.x, e.g. a full mailbox) is temporary and only recorded.
ALTER TABLE contact ADD COLUMN IF NOT EXISTS email_status text NOT NULL DEFAULT 'ok'
  CHECK (email_status IN ('ok', 'soft_bounce', 'hard_bounce'));
ALTER TABLE contact ADD COLUMN IF NOT EXISTS bounced_at timestamptz;

--   journal_event.bounce_kind : the outcome of an individual delivery report.
--     Keep this on the immutable journal row rather than deriving it from
--     contact.email_status: one address can hard-bounce more than once, while
--     the contact only retains its current list-hygiene state.
ALTER TABLE journal_event ADD COLUMN IF NOT EXISTS bounce_kind text
  CHECK (bounce_kind IN ('hard', 'soft'));

-- Bounces logged before bounce_kind existed already have a stable, Gmail-only
-- delivery-note label. Preserve those events when this migration first runs;
-- new writes below use the structured column directly.
UPDATE journal_event
SET bounce_kind = 'hard'
WHERE bounce_kind IS NULL
  AND kind = 'note'
  AND via = 'gmail'
  AND body LIKE 'Delivery failed permanently%';

UPDATE journal_event
SET bounce_kind = 'soft'
WHERE bounce_kind IS NULL
  AND kind = 'note'
  AND via = 'gmail'
  AND body LIKE 'Delivery delayed%';

CREATE INDEX IF NOT EXISTS journal_hard_bounce_idx
  ON journal_event (owner_id, occurred_at) WHERE bounce_kind = 'hard';

-- ---------------------------------------------------------------------------
-- Phase 11 — inbox placement
-- ---------------------------------------------------------------------------
-- Where a message to this address actually landed. This is the question a
-- deliverability test exists to answer, and until now slid had nowhere to put
-- the answer: it could tell you a send happened, never whether anyone saw it.
--
-- Two sources, and the column records which:
--   'auto'   — Gmail told us. Only possible for a mailbox slid is connected to,
--              because the API reports labels for authorised mailboxes only.
--   'manual' — you read it off a report (Instantly's spam test, say) and set it
--              yourself. This is the path that covers third-party seed inboxes,
--              which slid fundamentally cannot observe.
--
-- NULL means unknown, and must stay distinguishable from 'inbox'. "We never
-- checked" and "it was delivered" are different facts, and a placement rate
-- that quietly counts the first as the second is worse than no number at all.
ALTER TABLE contact ADD COLUMN IF NOT EXISTS placement text
  CHECK (placement IN ('inbox', 'spam', 'promotions'));
ALTER TABLE contact ADD COLUMN IF NOT EXISTS placement_at     timestamptz;
ALTER TABLE contact ADD COLUMN IF NOT EXISTS placement_source text
  CHECK (placement_source IN ('auto', 'manual'));

-- The deliverability panel counts placements per owner over recent activity.
CREATE INDEX IF NOT EXISTS contact_placement_idx
  ON contact (owner_id, placement) WHERE placement IS NOT NULL;

-- ===========================================================================
-- Phase 12 — observer mode. Additive, idempotent.
-- ===========================================================================
-- A PIN-gated read-only door: pick an org, enter its PIN, browse any of that
-- domain's boards without being able to change a thing.
--
-- The identity behind it is an ordinary app_user row per org that OWNS NOTHING.
-- That is the whole design. Every write policy in this file is keyed on
-- `owner_id = app_current_user_id()`, so an identity with no rows of its own
-- cannot write anywhere — not because each route remembers to check, but
-- because no row satisfies the policy. Read-only that survives someone adding a
-- route later and forgetting the guard.
ALTER TABLE app_user DROP CONSTRAINT IF EXISTS app_user_role_check;
ALTER TABLE app_user ADD CONSTRAINT app_user_role_check
  CHECK (role IN ('founder', 'member', 'observer'));

/*
 * True when the caller is an observer for `target`'s org.
 *
 * `me.role = 'observer'` is read from the ROW, not from the GUC, and that line
 * is load-bearing: a bug in the app layer that set app.role='observer' for an
 * ordinary user still reads nothing here, because the row behind app.user_id is
 * not an observer. Same reasoning as app_can_read_peer() above — the app can
 * claim a role, it cannot claim to be a different row.
 *
 * Note this ignores org.read_across: an observer is scoped to one org by
 * construction, so intra-org visibility is the point rather than a setting.
 */
CREATE OR REPLACE FUNCTION app_can_observe(target uuid) RETURNS boolean
  LANGUAGE sql STABLE AS
$$ SELECT app_current_role() = 'observer' AND EXISTS (
     SELECT 1
     FROM app_user me
     JOIN app_user them ON them.org IS NOT NULL AND them.org = me.org
     WHERE me.id = app_current_user_id()
       AND me.role = 'observer'
       AND them.id = target
   ) $$;

-- READ policies only, and only these five. email_account is deliberately absent
-- and must stay absent: it holds encrypted Gmail refresh tokens, and no side
-- door reaches those. attachment and push_subscription likewise stay own-only,
-- so an observed card simply lists no attachments.
DROP POLICY IF EXISTS contact_read ON contact;
CREATE POLICY contact_read ON contact FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id)
         OR app_can_observe(owner_id));

DROP POLICY IF EXISTS journal_read ON journal_event;
CREATE POLICY journal_read ON journal_event FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id)
         OR app_can_observe(owner_id));

DROP POLICY IF EXISTS task_read ON task;
CREATE POLICY task_read ON task FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id)
         OR app_can_observe(owner_id));

DROP POLICY IF EXISTS contact_ai_read ON contact_ai;
CREATE POLICY contact_ai_read ON contact_ai FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id)
         OR app_can_observe(owner_id));

DROP POLICY IF EXISTS template_read ON template;
CREATE POLICY template_read ON template FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id)
         OR app_can_observe(owner_id));

-- Failed-PIN counter. Four digits is 10,000 guesses, which is minutes of
-- scripted work, so the lock is what makes the PIN worth anything at all.
--
-- Counted per ORG rather than per IP on purpose: an attacker rotates addresses
-- freely and there are only two orgs. The cost is that someone can lock a
-- legitimate observer out for fifteen minutes, which is an acceptable price for
-- a side door.
--
-- Not RLS-scoped: it is read and written BEFORE any identity exists, so it
-- cannot depend on one. It holds no user data.
CREATE TABLE IF NOT EXISTS observer_attempt (
  org          text PRIMARY KEY,
  fails        int NOT NULL DEFAULT 0,
  locked_until timestamptz
);

-- ===========================================================================
-- Phase 14 — auto-move. Additive, idempotent.
-- ===========================================================================
-- Opt-in: apply the AI's suggested stage without waiting for a click.
--
-- Off by default, and it stays a choice rather than a default, because stage is
-- not only where a card sits. It sets the follow-up cadence (queued 2d,
-- contacted 3d, replied 2d, meeting 5d), it drives Today's due list, and reply
-- rate and win rate are computed from it. A wrong automatic move edits all
-- three silently. Every automatic move is journalled for that reason — so the
-- board can always say who moved a card and why.
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS auto_move boolean NOT NULL DEFAULT false;

-- ===========================================================================
-- Phase 15 — the AI log. Additive, idempotent.
-- ===========================================================================
-- What the AI did, when, and whether it changed anything.
--
-- contact_ai holds only the LATEST state and tasks carry a bare source='ai'
-- flag, so until now the board could change without anything recording who
-- changed it. That is a poor bargain to offer someone before asking them to let
-- it move their cards.
--
-- One row per EFFECT, not per model call: a single enrichment writes a digest,
-- adds a task, fills two blank fields and maybe moves the card, and those are
-- four things you would want to see separately.
--
-- contact_id is ON DELETE SET NULL, and the contact's name is written into
-- `summary` at log time. A transparency log that erases itself when a card is
-- deleted is not a transparency log.
CREATE TABLE IF NOT EXISTS ai_event (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES contact(id) ON DELETE SET NULL,
  action     text NOT NULL,
  outcome    text NOT NULL CHECK (outcome IN ('changed', 'produced', 'declined', 'failed', 'noop')),
  -- 'auto' means slid did it unprompted; 'user' means someone pressed a button.
  -- This distinction is the reason the panel exists.
  source     text NOT NULL CHECK (source IN ('auto', 'user')),
  summary    text NOT NULL,
  detail     jsonb,
  ms         int,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_event_owner_idx ON ai_event (owner_id, created_at DESC);

ALTER TABLE ai_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_event FORCE  ROW LEVEL SECURITY;

-- The log describes a private pipeline, so it inherits that pipeline's boundary
-- exactly: the same four-branch read as journal_event, and own-only writes. An
-- observer can therefore read what the AI did to a board they may read, and
-- write nothing — which falls out of owning no rows, as everywhere else.
DROP POLICY IF EXISTS ai_event_read ON ai_event;
CREATE POLICY ai_event_read ON ai_event FOR SELECT
  USING (owner_id = app_current_user_id()
         OR app_current_role() = 'founder'
         OR app_can_read_peer(owner_id)
         OR app_can_observe(owner_id));

DROP POLICY IF EXISTS ai_event_insert ON ai_event;
CREATE POLICY ai_event_insert ON ai_event FOR INSERT
  WITH CHECK (owner_id = app_current_user_id());
