# slid

A kanban ledger for personal-scale client outreach (email + LinkedIn), for the
CloutKart team. Cards slide between columns when a reply lands.

**Phases 1–6 built (v1 complete).**
- **P1 Foundation:** multi-user board on real data, Google login + team gating,
  founder read-across, Postgres RLS.
- **P2 Email (Gmail):** login grants `gmail.readonly`; a Gmail `watch` →
  Pub/Sub push → `/api/gmail/webhook` matches an inbound reply to a contact and
  slides the card to **Replied** (unread + `reply` event), surfaced live in-app.
- **P3 Follow-up engine:** a **Today** view (replies to handle / meetings today /
  follow-ups due), per-stage **cadence** nudges (the coral "due" flag), and
  **snooze** — cards go dormant with a wake date and resurface automatically. A
  reply wakes a snoozed card.
- **P4 AI inbound (Groq):** on a reply, best-effort enrichment produces a
  **suggested** stage move (tap to accept — never auto-applied), **per-lead draft
  replies** (tonal variants, grounded in that thread), **commitment extraction**
  (action tasks + a scheduling proposal → one-tap **add to calendar**), the
  stage-aware **card digest**, a **pre-meeting brief**, batch **triage** of the
  Today replies, and **meeting-notes → journal**. Inbound/email only; the human
  always sends. Runs without a key (AI just off).
- **P5 LinkedIn (no automation):** manual logging from a card ("log LinkedIn
  msg" / "log their reply") plus an **optional passive-capture extension**
  (`extension/`) that journals messages you send/receive in your own LinkedIn
  session via a per-user ingest token (`/api/linkedin`). Matches by profile URL /
  name, creates a card on no match. **Never sends, scrapes, or automates.**
- **P6 Supporting:** a **stats** view (reply rate by channel, median
  time-to-reply, stage funnel), full-text **search** + a **⌘K** command palette,
  **tags + filters**, **templates** with an anti-generic guardrail (warns when a
  message reads too templated), and **CSV / Sales Navigator import**. (Email
  open-tracking was cut — incompatible with the read-only send model; calendar
  links are covered by P4's add-to-calendar.)

## Stack

- Next.js 16 (App Router) + React 19 + TypeScript
- PostgreSQL with Row-Level Security (Supabase used purely as a hosted Postgres)
- NextAuth / Auth.js v5 (Google provider) — **not** Supabase Auth
- `pg` for DB access, `zod` for validation. Plain CSS design tokens (no UI framework).

## Security model (the important part)

The app connects as `outreach_app` — a **non-owner role without `BYPASSRLS`**.
Every request runs inside `withUser()` ([src/lib/db.ts](src/lib/db.ts)), which sets
two transaction-local GUCs (`app.user_id`, `app.role`). RLS policies in
[db/schema.sql](db/schema.sql) read them via `current_setting(...)`:

- `contact` / `journal_event`: read = own-or-founder, write = own-only
- `email_account`: own-only for everything — **no founder override**
- no identity set ⇒ zero rows

## Setup

1. **Database.** Create a Supabase project (or any Postgres 13+). Copy
   `.env.local.example` → `.env.local` and fill `DATABASE_OWNER_URL` (Supabase
   `postgres`, migrations only) and `DATABASE_URL` (the `outreach_app` role, app
   runtime). Then:
   ```bash
   npm install
   npm run db:apply      # schema + roles + DEMO SEED, as the owner
   npm run db:rls-test   # proves the isolation model (brief §14 acceptance test)
   ```
   `db:apply` loads `db/seed.sql` — demo people and pretend pipelines, which the
   smoke suites depend on. Against a database real people use, run
   **`npm run db:migrate`** instead: same schema and grants, no demo data.
2. **Auth.** Create a Google OAuth client (internal/testing consent). Set
   `GOOGLE_CLIENT_ID/SECRET`, `NEXTAUTH_SECRET` (`openssl rand -base64 32`),
   `NEXTAUTH_URL`, and gating (`TEAM_DOMAIN` and/or `ALLOWED_EMAILS`,
   `FOUNDER_EMAIL`). Redirect URI: `http://localhost:3000/api/auth/callback/google`.
3. **Run.** `npm run dev` → http://localhost:3000

## Scripts

| command | what |
|---|---|
| `npm run dev` / `build` / `start` | Next.js |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run db:migrate` | apply schema → roles (owner). **Use this on a real database** |
| `npm run db:apply` | the above **plus the dev seed** (demo users + fake boards) |
| `npm run db:rls-test` | assert RLS isolation as the app role |
| `npx tsx scripts/smoke-queries.ts` | exercise `lib/queries.ts` against seeded data |
| `npx tsx scripts/smoke-gmail.ts` | crypto + Gmail helpers + reply→Replied (needs `TOKEN_ENCRYPTION_KEY`) |
| `npx tsx scripts/smoke-followup.ts` | cadence bucketing + snooze/unsnooze/meeting + reply-wakes-snooze |
| `npx tsx scripts/smoke-ai.ts` | AI parsers + per-lead curation + Groq-stub path + contact_ai/tasks (no real key needed) |
| `npx tsx scripts/smoke-linkedin.ts` | ingest tokens + match/create/dedupe + inbound→Replied + no-automation invariant |
| `npx tsx scripts/smoke-support.ts` | CSV import + anti-generic guardrail + analytics + search + templates + tags |
| `npx tsx scripts/smoke-deliverability.ts` | SPF/DKIM/DMARC parsing + warmup ramp + spam risk + bounce parsing (all offline) |

## Gmail setup (Phase 2)

Reply auto-logging needs a bit of Google Cloud wiring (all in the *manual tasks*
list handed over separately):

1. Enable the **Gmail API** in the GCP project; add the `gmail.readonly` scope to
   the OAuth consent screen (keep the app internal/testing to avoid verification).
2. Create a **Pub/Sub topic** and grant `gmail-api-push@system.gserviceaccount.com`
   the Publisher role on it. Set `GMAIL_PUBSUB_TOPIC` to its full path.
3. Create a **push subscription** to `https://<public-host>/api/gmail/webhook`
   (needs a public HTTPS URL — deploy, or tunnel for dev). Give it an
   **OIDC service account** and set the audience to your endpoint URL; slid
   verifies Google's signature, issuer, audience, and the service-account email
   on every push. Set `GMAIL_PUBSUB_AUDIENCE` + `GMAIL_PUBSUB_SA_EMAIL` to match.
   The older `?token=<GMAIL_WEBHOOK_SECRET>` query-secret still works as a
   fallback during migration — drop it once OIDC is verified.
   **The webhook fails closed:** with neither credential configured it rejects
   every request, the same posture as the cron routes.
4. Set `TOKEN_ENCRYPTION_KEY` (`openssl rand -base64 32`).
5. Users sign in again (re-consent for the new scope), then click **enable gmail
   replies** on their board to register the watch. Renew the watch daily (it
   expires ≤7 days) — a cron hitting `POST /api/gmail` per user.

### Sent capture

The watch covers `SENT` as well as `INBOX`, so outreach you write **in Gmail**,
never touching slid, still reaches the board: the send is journaled onto the
matching card, and if there is no card the prospect gets one already in
**Reached out**.

Your Sent folder is not a prospect list, so a card is only *created* when the
message is **a new thread**, to **at most 3 people**, **outside your own domain**,
and not addressed to a robot (`no-reply@`, `notifications@`, …). Anything else —
a reply, a group mail, a note to a colleague — is journaled if a card already
exists and otherwise ignored. Existing cards advance out of *Queued*, but a
conversation already in *Replied* or later is never dragged backwards.

Re-registering the watch is what picks this up: existing users must click
**enable gmail replies** again (or wait for the daily `/api/gmail/renew` cron),
since a watch registered before this change still only reports `INBOX`.

## AI setup (Phase 4)

1. Set at least one provider: `AI_*` (primary, e.g. Cerebras), `AI_FALLBACK_*`
   (e.g. OpenRouter) and/or `GROQ_API_KEY` (optionally `GROQ_MODEL`, default
   `openai/gpt-oss-120b`). They are tried in that order. A provider that returns
   401/402/403/404 (bad key, no credit, retired model) is skipped for 10 minutes.
   Without any provider the app runs fine and AI is simply off.
2. Login now also requests the **`calendar.events`** scope so the "add to
   calendar" prompt can write events — existing users must **sign in again** to
   grant it (the same re-consent that enables Gmail).
3. All AI output is a **suggestion**: stage moves, drafts, and calendar events are
   only applied when the user taps. AI never sends email.

## LinkedIn (Phase 5)

No automation, scraping, or sending — ever (brief §11). Two paths:
- **Manual:** open a card → "log LinkedIn msg" / "log their reply".
- **Passive capture (optional):** in the top bar click **capture** to get an
  ingest endpoint + token, then load `extension/` (unpacked) and paste them into
  its options. It journals what you send/receive in your own LinkedIn session.
  See `extension/README.md`.

## Layout

```
db/            schema.sql (tables + RLS + P2/P3/P4 additions), roles.sql, seed.sql
src/lib/       db.ts (withUser), queries.ts, session.ts, auth.ts, types.ts,
               crypto.ts (token AES-GCM), email-account.ts, gmail.ts,
               followup.ts (cadence/snooze/Today — pure),
               ai.ts (Groq + pure prompts/parsers), ai-store.ts (context +
               contact_ai/tasks), ai-enrich.ts, calendar.ts, linkedin.ts,
               analytics.ts, search.ts, templates.ts, import-csv.ts,
               guardrail.ts (anti-generic — pure)
src/app/       (board) UI (board + Today + stats + AI panel + palette + capture),
               /signin, /api/{auth,contacts,journal,gmail,gmail/webhook,ai,tasks,
                     calendar,linkedin,linkedin/token,analytics,search,templates,import}
extension/     optional MV3 passive-capture Chrome extension (see its README)
scripts/       apply-schema, rls-test, smoke-{queries,gmail,followup,ai,linkedin,support}
```

## Verified

Build + typecheck pass. Against a real Postgres:
- **P1:** `db:rls-test` + `smoke-queries` (member isolation, founder read-across,
  own-only writes, email-token lockout, no-identity ⇒ empty).
- **P2:** `smoke-gmail` (token encrypt/decrypt roundtrip, Gmail helper parsing,
  and inbound reply → card moves to Replied + unread + `reply` event, with dedupe
  and no-match). Webhook route acks Pub/Sub, rejects bad tokens, routes a known
  mailbox to its owner and reads the encrypted token; `/api/gmail` is auth-gated.
- **P3:** `smoke-followup` (due detection, Today bucketing with reply>meeting>due
  priority, snooze excludes from board/Today, unsnooze, schedule-meeting today vs
  later, reply wakes a snoozed card, founder can't snooze a member's card).
- **P4:** `smoke-ai` (tolerant parsers, per-lead prompt curation, a local Groq
  stub driving classify/draft/extract/digest end-to-end and asserting the model
  received THIS lead's question, plus `contact_ai`/`task` persistence, the
  `getBoard` triage/`has_draft` join, owner-only AI writes, and `enrichContact`).
  RLS test now also covers `task` + `contact_ai`. All suites are idempotent.
- **P5:** `smoke-linkedin` (ingest token resolve + rotate/invalidate, match by
  URL/name, create-on-no-match, externalId dedupe, inbound→Replied, outbound
  advances queued, and a **no-automation invariant** asserting `lib/linkedin.ts`
  makes no HTTP call at all). The ingest route was exercised over HTTP: bad token
  → 401, valid token → logs a touch, CORS preflight ok.
- **P6:** `smoke-support` (CSV/Sales-Nav parsing incl. header aliases + channel
  inference, anti-generic guardrail flags clichés/placeholders and passes specific
  copy, analytics funnel/reply-rate/median, full-text search over contacts +
  journal, templates CRUD, tag normalize, founder-can't-tag-a-member, bulk import
  → board). All 6 suites pass on repeated runs; new routes are auth-gated.

Needs real credentials to exercise live: Google login + owner-switch, the Today /
snooze / AI-panel click-through, the end-to-end Gmail push (OAuth client, Pub/Sub
topic + push subscription, public URL), and — for real drafts/classification and
calendar writes — a `GROQ_API_KEY` and the `calendar.events` re-consent.
