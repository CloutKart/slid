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
