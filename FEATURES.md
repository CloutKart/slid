# slid — Features

**slid** is a kanban outreach *relationship journal* — not a traditional CRM. Every feature
aims to reduce cognitive load and preserve context. Terminal aesthetic throughout (monospace,
burnt-coral accent, hairline borders, minimal motion).

Legend: ✅ shipped · 🧪 in progress (uncommitted)

---

## Board & cards
- ✅ Kanban with 5 stages: **Queued → Reached out → Replied → In talks → Closed**
- ✅ Drag-and-drop between stages; **FLIP animations** on reorder; optimistic updates
- ✅ Rich cards: name, role · company, channel tag, **AI digest line**, tags, stage tick
- ✅ Emphasis only where it matters: **unread reply** dot, **overdue** ("due") flag
- ✅ **Relationship-health dot** per card (cold / warm / active / dormant)
- ✅ **Expanding card** — clicking a tile grows it into a large centered card (FLIP from the
  tile) holding digest, AI, journal & actions (replaced the side drawer)
- ✅ Tag filter **and** health filter on the board
- ✅ Live board refresh (polls own board so webhook-driven replies surface without reload)

## Today (default view)
- ✅ Landing view with today's date + summary chips
- ✅ Buckets: **replies to handle · quick acknowledgements · meetings today · follow-ups due ·
  quiet leads**, each card one bucket by priority, with relative "last activity" times
- ✅ One-tap snooze from due/quiet rows

## Tasks
- ✅ Board-wide **Tasks tab** — every commitment (manual or AI-extracted) across the board,
  each labeled with its **person · company** and linking back to the card
- ✅ Per-contact task checklist in the card (toggle done); read-only for founders on a
  teammate's board

## Relationship intelligence
- ✅ **Health states** computed from stage + activity: active / warm / cold / dormant
  (replaces lead scoring); shown on cards, in the expanded card, and as a filter
- ✅ **Follow-up cadence engine** — per-stage "due" logic drives Today + the board flag
- ✅ **Snooze / dormant** with auto-resurface (and a reply wakes a snoozed card)

## AI assistant (suggestion-only — never auto-sends or auto-moves)
- ✅ Multi-provider chain with **fail-over**: Cerebras → OpenRouter → Groq (429/5xx retry,
  fail-fast spillover); AI features simply switch off if no key is set
- ✅ **Classify** inbound reply intent → suggested stage (you confirm)
- ✅ **Draft replies** in 3 tones (warm / concise / detailed), grounded in the thread and
  mirroring your past voice
- ✅ **Commitment extraction** → tasks; **scheduling extraction** → "add to calendar"
- ✅ **Pre-meeting brief**; **triage** (needs-reply / quick-ack / ignore)
- ✅ **Structure call notes** → clean journal summary + follow-ups
- ✅ Per-contact **AI memory** (persisted classification, drafts, brief, proposal, triage)
- 🧪 **Draft refinement** (tweak a draft by instruction instead of full regenerate)
- 🧪 **Confidence indicators** on classification + drafts
- 🧪 **Natural-language search** ("replied yesterday", "waiting on pricing")

## Gmail integration
- ✅ Google OAuth with `gmail.readonly` + `calendar.events` scopes; **encrypted** token storage
- ✅ Push pipeline: `users.watch` → Pub/Sub → **webhook** → card moves to Replied + unread
- ✅ Reply matching by Gmail thread id / sender email; **dedupe** by message id
- ✅ **Full reply body** capture — text/plain body, HTML entities decoded, quoted history stripped
- ✅ **Calendar notifications condensed** — RSVP/invite emails log a one-line touch, not a
  wall of text, and never masquerade as a prospect reply
- ✅ **Daily watch-renewal cron** (`/api/gmail/renew` + `vercel.json`) so pushes never lapse
  (watches expire ≤7 days); secured by `CRON_SECRET`

## Calendar
- ✅ Create a real **Google Calendar event** from an AI scheduling proposal ("add to calendar")
- ✅ Accepts date-only or full datetime; sets the card's next meeting; surfaces Google errors

## LinkedIn
- ✅ Passive-capture browser extension (per-user ingest token) journals messages you send/
  receive in your own session — no scraping, sending, or automation
- ✅ Manual "log LinkedIn message / their reply" from any card

## Search & command palette
- ✅ **⌘K command palette** — jump to views, new outreach, import; keyboard-first
- ✅ Full-text search across contacts (name/company/role/digest/tags) + journal bodies

## Analytics (Stats view)
- ✅ KPIs: contacts, active pipeline, reply rate, win rate, median time-to-reply, due now,
  unread, meetings upcoming, avg touches/contact
- ✅ Reply-rate by channel (bars), stage funnel with share%, **top tags**, **8-week activity**

## Templates & quality
- ✅ Saved **templates** (CRUD) insertable into the log box
- ✅ **Anti-generic guardrail** — flags clichés / unfilled placeholders in your copy

## Import
- ✅ **CSV / LinkedIn Sales Navigator import** — header aliasing, first/last-name join,
  channel inference, skips nameless rows

## Auth, roles & security
- ✅ Google sign-in (NextAuth v5); **team gating** by domain / allowlist
- ✅ **Founder vs member** roles; founder can view any member's board (read-across) via an
  owner selector — but **cannot write** a member's cards
- ✅ **Postgres Row-Level Security** (FORCE) — own-only writes, own-or-founder reads, enforced
  via transaction-scoped identity (`withUser`); email tokens are owner-only, never founder-readable

## Design & UX
- ✅ Terminal aesthetic: monospace, burnt-coral accent, hairline borders, calm motion
- ✅ **Theme-aware** custom scrollbars; `prefers-reduced-motion` respected
- ✅ Notification **bell** for unread replies; **snooze tray**

---

## Under the hood
- Next.js 16 (App Router) · React 19 · TypeScript · Postgres (Supabase-hosted) · NextAuth v5
- Hosted on Vercel; Gmail push via Google Pub/Sub
- Smoke/RLS test scripts for queries, AI, Gmail, follow-up, analytics, and RLS isolation
