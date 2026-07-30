-- slid — dev seed: 1 founder + 2 members, each with their own board.
-- Fixed UUIDs so scripts/rls-test.ts can reference them.
--
-- NOTE: RLS is FORCED, so even the owner running this must satisfy the write
-- policies. We set the identity GUCs per block via set_config(...) so each
-- user's rows are inserted "as" that user. Idempotent via ON CONFLICT (id).

-- Orgs. cloutkart.com keeps the original model (only the founder reads across);
-- tryonepatch.com is a second company whose members see each other but never
-- cloutkart's boards — the pairing rls-test asserts in both directions.
INSERT INTO org (domain, read_across) VALUES
  ('cloutkart.com',   false),
  ('tryonepatch.com', true)
ON CONFLICT (domain) DO UPDATE SET read_across = EXCLUDED.read_across;

-- Users (app_user is not RLS-scoped)
INSERT INTO app_user (id, email, name, role) VALUES
  ('00000000-0000-0000-0000-000000000001', 'founder@cloutkart.com', 'Priya', 'founder'),
  ('00000000-0000-0000-0000-00000000000a', 'alice@cloutkart.com',   'Alice', 'member'),
  ('00000000-0000-0000-0000-00000000000b', 'bob@cloutkart.com',     'Bob',   'member'),
  ('00000000-0000-0000-0000-00000000000c', 'carol@tryonepatch.com', 'Carol', 'member'),
  ('00000000-0000-0000-0000-00000000000d', 'dev@tryonepatch.com',   'Dev',   'member')
ON CONFLICT (id) DO NOTHING;

-- org is derived from the email domain (schema.sql backfills, this keeps the
-- seeded rows correct on a re-run).
UPDATE app_user SET org = lower(split_part(email, '@', 2)) WHERE org IS DISTINCT FROM lower(split_part(email, '@', 2));

-- Demo ingest token for Alice (the capture extension authenticates with this).
UPDATE app_user SET ingest_token = 'alice-ingest-demo-token'
  WHERE id = '00000000-0000-0000-0000-00000000000a';

-- ---- Alice's board -------------------------------------------------------
SELECT set_config('app.user_id', '00000000-0000-0000-0000-00000000000a', false);
SELECT set_config('app.role', 'member', false);

INSERT INTO contact (id, owner_id, name, company, role_title, channel, stage, digest, unread, last_activity_at, email) VALUES
  ('a0000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a',
   'Lucas Meyer', 'Nordic Studio', 'Founder', 'email', 'queued',
   'Warm Lisbon intro — pitching creative services', false, now() - interval '2 days', 'lucas@nordicstudio.co'),
  ('a0000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000a',
   'Sofia Rossi', 'Bloom DTC', 'Head of Growth', 'email', 'contacted',
   'Sent 3 samples; opened twice, no reply yet', false, now() - interval '5 days', 'sofia@bloomdtc.com'),
  ('a0000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000a',
   'Marcus Cole', 'Reels Co', 'CMO', 'linkedin', 'replied',
   'Interested — asked what turnaround looks like', true, now() - interval '3 hours', NULL),
  ('a0000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-00000000000a',
   'Elena Park', 'Vega Labs', 'CEO', 'email', 'meeting',
   'Discovery call Thu; evaluating for a rebrand', false, now() - interval '1 day', 'elena@vegalabs.io')
ON CONFLICT (id) DO NOTHING;

-- Elena has a meeting scheduled today → feeds the Today "meetings" bucket.
UPDATE contact SET next_meeting_at = date_trunc('day', now()) + interval '15 hours'
  WHERE id = 'a0000000-0000-0000-0000-000000000004';

-- Marcus is a LinkedIn contact (used by the capture-extension matching demo).
UPDATE contact SET linkedin_url = 'https://www.linkedin.com/in/marcuscole'
  WHERE id = 'a0000000-0000-0000-0000-000000000003';

-- Tags (Phase 6 filters) + a couple of saved templates (one deliberately generic
-- to demonstrate the anti-generic guardrail).
UPDATE contact SET tags = ARRAY['lisbon', 'warm']::text[] WHERE id = 'a0000000-0000-0000-0000-000000000001';
UPDATE contact SET tags = ARRAY['inbound']::text[]        WHERE id = 'a0000000-0000-0000-0000-000000000003';

INSERT INTO template (id, owner_id, name, body) VALUES
  ('a3000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'Turnaround reply',
   'Hi {{name}} — for a 6-asset batch we turn around in ~5 business days, first proof on day 3. Want a slot this week?'),
  ('a3000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000a', 'Generic intro',
   'Hi there, I hope this email finds you well. I just wanted to reach out and touch base — circling back to see if you might be interested. Let me know your thoughts!')
ON CONFLICT (id) DO NOTHING;

-- A dormant, snoozed backlog card → demonstrates the snoozed pill + auto-resurface.
INSERT INTO contact (id, owner_id, name, company, role_title, channel, stage, digest, unread, last_activity_at, email, snooze_until) VALUES
  ('a0000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-00000000000a',
   'Ravi Shah', 'Kite', 'Founder', 'email', 'queued',
   'Snoozed — circle back after their launch', false, now() - interval '8 days', 'ravi@kite.co', now() + interval '5 days')
ON CONFLICT (id) DO NOTHING;

INSERT INTO journal_event (id, contact_id, owner_id, kind, body, occurred_at) VALUES
  ('a1000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000003',
   '00000000-0000-0000-0000-00000000000a', 'sent', 'Sent intro + portfolio link', now() - interval '2 days'),
  ('a1000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-000000000003',
   '00000000-0000-0000-0000-00000000000a', 'reply', 'Looks great — what does turnaround look like for a 6-asset batch?', now() - interval '3 hours')
ON CONFLICT (id) DO NOTHING;

-- AI demo for Marcus (he asked about turnaround) so the drawer's AI panel has
-- content even before a GROQ_API_KEY is configured.
INSERT INTO contact_ai (contact_id, owner_id, intent, suggested_stage, drafts, brief, triage) VALUES
  ('a0000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000a',
   'question', 'meeting',
   '[{"tone":"warm","text":"Hi Marcus — great to hear it landed! For a 6-asset batch we typically turn things around in 5 business days, with a first-look proof by day 3 so you can steer early. Want me to hold a slot this week to walk through the direction?"},{"tone":"concise","text":"Thanks Marcus — 6-asset batches run ~5 business days, first proof on day 3. Happy to kick off whenever you are."}]'::jsonb,
   'Marcus Cole (CMO, Reels Co) replied to the intro; interested and asked what turnaround looks like for a 6-asset batch. Next: send the timeline and offer a call.',
   'needs_reply')
ON CONFLICT (contact_id) DO NOTHING;

INSERT INTO task (id, contact_id, owner_id, body, source) VALUES
  ('a2000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000003',
   '00000000-0000-0000-0000-00000000000a', 'Send turnaround timeline for a 6-asset batch', 'ai')
ON CONFLICT (id) DO NOTHING;

INSERT INTO email_account (id, owner_id, provider, email) VALUES
  ('ae000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-00000000000a', 'gmail', 'alice@cloutkart.com')
ON CONFLICT (id) DO NOTHING;

-- ---- Bob's board ---------------------------------------------------------
SELECT set_config('app.user_id', '00000000-0000-0000-0000-00000000000b', false);
SELECT set_config('app.role', 'member', false);

INSERT INTO contact (id, owner_id, name, company, role_title, channel, stage, digest, unread, last_activity_at, email) VALUES
  ('b0000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000b',
   'Nina Alvarez', 'Craft & Co', 'Owner', 'linkedin', 'queued',
   'Referral from Dani — cold but strong fit', false, now() - interval '1 day', NULL),  -- linkedin_url set below
  ('b0000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000b',
   'Tom Becker', 'Hearth', 'Marketing Lead', 'email', 'replied',
   'Not now — revisit after their Q3 launch', true, now() - interval '6 hours', 'tom@hearth.co'),
  ('b0000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b',
   'Aisha Khan', 'Loop Retail', 'Founder', 'email', 'won',
   'Signed a 3-month pilot', false, now() - interval '4 days', 'aisha@loopretail.com')
ON CONFLICT (id) DO NOTHING;

UPDATE contact SET linkedin_url = 'https://www.linkedin.com/in/ninaalvarez'
  WHERE id = 'b0000000-0000-0000-0000-000000000001';

INSERT INTO journal_event (id, contact_id, owner_id, kind, body, occurred_at) VALUES
  ('b1000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000002',
   '00000000-0000-0000-0000-00000000000b', 'reply', 'Appreciate it — let''s reconnect after our Q3 launch.', now() - interval '6 hours')
ON CONFLICT (id) DO NOTHING;

INSERT INTO email_account (id, owner_id, provider, email) VALUES
  ('be000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-00000000000b', 'gmail', 'bob@cloutkart.com')
ON CONFLICT (id) DO NOTHING;

-- ---- Carol's board (tryonepatch.com) -------------------------------------
-- Exists so the org read-across path has something real to read: Dev must see
-- this card, while Alice and Bob (cloutkart.com) must not.
SELECT set_config('app.user_id', '00000000-0000-0000-0000-00000000000c', false);
SELECT set_config('app.role', 'member', false);

INSERT INTO contact (id, owner_id, name, company, role_title, channel, stage, digest, unread, last_activity_at, email) VALUES
  ('c0000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000c',
   'Priya Nair', 'Patchwork Retail', 'Buyer', 'email', 'contacted',
   'Sent the onepatch pilot deck — awaiting a read', false, now() - interval '2 days', 'priya@patchworkretail.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO journal_event (id, contact_id, owner_id, kind, body, occurred_at) VALUES
  ('c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
   '00000000-0000-0000-0000-00000000000c', 'sent', 'Sent the pilot deck', now() - interval '2 days')
ON CONFLICT (id) DO NOTHING;

-- Reset the session GUCs so nothing leaks past seeding.
SELECT set_config('app.user_id', '', false);
SELECT set_config('app.role', '', false);
