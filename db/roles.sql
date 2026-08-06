-- slid — application DB role
--
-- The running app connects as `outreach_app`: a NON-owner role WITHOUT
-- BYPASSRLS, so every query it runs is subject to the policies in schema.sql.
-- Run this as the owner (Supabase `postgres`) via scripts/apply-schema.ts.
-- The role's PASSWORD is set separately by apply-schema.ts from DATABASE_URL,
-- so no secret lives in this file.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'outreach_app') THEN
    CREATE ROLE outreach_app LOGIN;
  END IF;
END
$$;

-- Belt-and-suspenders: this role must never bypass RLS. Supabase's managed
-- `postgres` role cannot alter SUPERUSER attributes, and newly-created roles
-- are non-superusers by default, so only assert the RLS-specific attribute here.
ALTER ROLE outreach_app NOBYPASSRLS;

GRANT USAGE ON SCHEMA public TO outreach_app;

-- app_user is not RLS-scoped; the app reads/upserts it directly (login).
GRANT SELECT, INSERT, UPDATE ON app_user TO outreach_app;

-- Pipeline + mailbox tables: full CRUD, but RLS decides which rows.
GRANT SELECT, INSERT, UPDATE, DELETE ON contact       TO outreach_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON journal_event TO outreach_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON email_account TO outreach_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON task          TO outreach_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON contact_ai    TO outreach_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON template      TO outreach_app;

-- Phase 7 tables. Own-only at the RLS level (no founder override), same posture
-- as email_account — but they still need the table-level grant to be reachable
-- at all. Forgetting these left push + attachments failing with
-- "permission denied" on any freshly applied database.
GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscription TO outreach_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON attachment        TO outreach_app;

-- org is config, not user data: not RLS-scoped, like app_user. The app upserts a
-- row at login so the read-across flag tracks ORG_READ_ACROSS.
GRANT SELECT, INSERT, UPDATE ON org TO outreach_app;

GRANT EXECUTE ON FUNCTION app_current_user_id() TO outreach_app;
GRANT EXECUTE ON FUNCTION app_current_role()    TO outreach_app;
GRANT EXECUTE ON FUNCTION app_can_read_peer(uuid) TO outreach_app;

-- observer_attempt is lockout state, not user data: read before any identity
-- exists (see schema.sql Phase 12), so it is not RLS-scoped.
GRANT SELECT, INSERT, UPDATE ON observer_attempt TO outreach_app;

GRANT EXECUTE ON FUNCTION app_can_observe(uuid) TO outreach_app;

-- ai_event: the AI transparency log. Read is widened by policy (own → founder →
-- peer → observer); writes stay own-only. No DELETE — a log you can quietly
-- prune is not one.
GRANT SELECT, INSERT ON ai_event TO outreach_app;
