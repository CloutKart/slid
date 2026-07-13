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
- ✅ **Hover timeline** — a Sent → Replied → Meeting → Closed rail fades in on hover, with
  reached milestones filled in their stage colors (derived from the stage; no extra fetch,
  no layout shift, `prefers-reduced-motion` respected)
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

## Journal
- ✅ Per-contact timeline of every touch: `sent` · `reply` · `note` · `meeting` · `call` · `moved`
- ✅ Manual logging from the card: log message, log their reply, log meeting, add note
- ✅ **Fast commands** in the log box — type `/note`, `/meeting`, `/call`, or `/promise` and the
  card previews exactly what it will do before you run it. `/promise Send the SOW by friday`
  creates a commitment with a due date (accepts `2026-07-20`, `today`, `tomorrow`, a weekday,
  `next friday`, `3d`, `2w`). Aliases: `/n` `/m` `/c` `/p`.

## Relationship intelligence
- ✅ **Health states** computed from stage + activity: active / warm / cold / dormant
  (replaces lead scoring); shown on cards, in the expanded card, and as a filter
- ✅ **Follow-up cadence engine** — per-stage "due" logic drives Today + the board flag
- ✅ **Snooze / dormant** with auto-resurface (and a reply wakes a snoozed card)

## Follow-up reminders (so a lead can't quietly die)
- ✅ The **bell** surfaces **follow-ups due** (past its stage cadence) and **gone quiet** (past 2×
  — re-engage or let go), using the *same* rules as Today so the two can never disagree
- ✅ **Daily push digest** (09:00 IST cron) — *"5 replies · 5 follow-ups due · 4 gone quiet"* pushed
  to your devices, so a cold lead reaches you even with the tab closed
- ✅ **Follow-up email generation** — a lead who never replied gets a *follow-up* draft, not a
  nonsensical "reply". It must add one new concrete reason to respond (a bump with no new
  information is spam), and a long-dormant lead gets a graceful way to say no

## The email engine (writes like a salesperson, not a bot)
- ✅ **Anti-AI style spec** — bans the tells outright: *"I hope this email finds you well"*,
  *"circle back"*, *"touch base"*, *"leverage"*, *"delve"*… The banned list **is** the same list
  the guardrail flags on, so what we forbid and what we detect can never drift apart
- ✅ Enforced: get to the point in sentence one, use contractions, **one ask**, at least one
  **concrete detail lifted from the thread**, under ~120 words, no summarising their email back
- ✅ **Self-check + rewrite** — every draft is run through the guardrail; if it smells templated,
  the specific complaints are fed back and it's rewritten **once** (and only kept if it's actually
  cleaner). The composer shows the verdict: `reads specific ✓` / `too templated`
- ✅ **Your voice** — a settings panel (sign-off + a couple of emails you've really written) that
  the model mirrors, so drafts sound like *you* and end the way you actually end an email
- ✅ **Real personalisation signal** — drafts see the tags, the original hook, how long they've been
  quiet, what you still owe them, and the meeting on the books

## AI assistant (suggestion-only — never auto-sends or auto-moves)
- ✅ Multi-provider chain with **fail-over**: Cerebras → OpenRouter → Groq (429/5xx retry,
  fail-fast spillover); AI features simply switch off if no key is set
- ✅ **One-call analysis** — an inbound reply gets intent classification, a suggested stage,
  triage, commitment/scheduling extraction, and a fresh digest from a **single** AI call
  (was 5 parallel calls per reply); the card's **analyze** button runs the same combined pass
- ✅ **Draft replies** in 3 tones (warm / concise / detailed), grounded in the thread and
  mirroring your past voice — written **on demand** from the composer, never speculatively in
  the background
- ✅ **Pre-meeting brief**; **triage** (needs-reply / quick-ack / ignore)
- ✅ **Structure call notes** → clean journal summary + follow-ups
- ✅ Per-contact **AI memory** (persisted classification, drafts, brief, proposal, triage)
- ✅ **Draft refinement** — tweak a draft by instruction ("shorter", "mention pricing"),
  replacing only the tone tab you're editing, instead of regenerating from scratch
- ✅ **Confidence indicators** on the classification and each draft; below 50% renders in the
  accent color as a "double-check me" cue

## Sending email (from the card)
- ✅ **Two-block expanded card** — details on the left (digest/health, meeting prep, AI
  suggestions, journal, log actions), a full **email composer** on the right. Stacks on narrow
  screens; LinkedIn-only cards keep the copy-paste draft
- ✅ **Compose & send** from your connected Gmail: To / Subject / body, seeded from the AI draft
  (tone tabs), with **regenerate** and **refine** inline. Nothing ever sends by itself — a human
  clicks Send
- ✅ **Formatting that actually renders** — drafts use Markdown (`**bold**`, numbered lists), and
  emails go out as **multipart/alternative**: real HTML for mail clients, clean plain text as the
  fallback. Recipients see **bold**, not literal asterisks. A **write / preview** toggle shows
  exactly how it'll look in their inbox
- ✅ **Subject suggestion** — one click writes a subject line from what the email actually says
  (specific to the lead, never "Quick question")
- ✅ **"You already emailed them"** — reopening a card you've sent from shows when you last sent
  and a preview of it, so you never double-send by accident
- ✅ **Replies thread properly** — sends onto the card's existing Gmail conversation (`Re:` subject
  + `In-Reply-To`/`References`), so the prospect sees one continuous thread. A first send to a
  queued card advances it to **Reached out** and caches the thread id so their reply matches back
- ✅ **Attachments (docs & images)** up to Gmail's ~25 MB — files upload **straight from the browser
  to Supabase Storage** via a signed URL (so large decks never squeeze through a serverless
  function), then get pulled server-side into the MIME message. Files are **own-only** at the RLS
  level. Optional: with no storage keys, sending still works — you just can't attach
- ✅ **Attachment previews** — image thumbnails (click to enlarge in a lightbox) and type badges
  (PDF / DOC / XLS / ZIP…) for everything else, so you can see what you're actually sending. The
  bucket stays **private**: previews use short-lived signed URLs, never a public link
- ✅ Every send is journaled as a `sent` touch (attachment names included)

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
- ✅ **Custom calendar picker** — bespoke, terminal-styled month grid + time presets, replacing
  the native `datetime-local` everywhere (card scheduling and the AI's ambiguous-time flow)
- ✅ **Calendar agenda popup** — a header `calendar` button opens a month overview that dots
  every day with a meeting and lists that day's meetings; click one to open the card
- ✅ **Google Meet link** minted per event → one-click **join** button on the card and in Today
- ✅ **Countdown** ("in 2h", "in 3d") on Today's meeting rows and the card's meeting-prep strip
- ✅ **Meeting prep** — the pre-meeting brief + open commitments surface together on the card

## LinkedIn
- ✅ Passive-capture browser extension (per-user ingest token) journals messages you send/
  receive in your own session — no scraping, sending, or automation
- ✅ Manual "log LinkedIn message / their reply" from any card

## Search & command palette
- ✅ **⌘K command palette** — jump to views, new outreach, import; keyboard-first
- ✅ Full-text search across contacts (name/company/role/digest/tags) + journal bodies
- ✅ **Natural-language search** ("replied yesterday", "unread linkedin leads") — keyword runs
  first so single-term lookups stay instant; only a zero-hit multi-word phrase spends an AI
  call to parse a structured filter, and only once you've **stopped typing** (never per
  keystroke); any AI failure falls back to keyword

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

## Notifications
- ✅ **Grouped bell** — only genuinely time-sensitive things: **new replies**, **meetings
  within 24h** (snoozed and past ones excluded), and **overdue promises**; badge = total
- ✅ **Promises** — commitments can carry a `due_at`; past-due + open shows an `overdue` chip
  on the card and in the Tasks tab
- ✅ **Browser push notifications** (Web Push + VAPID + service worker) — a new inbound reply
  pushes to every device you've enabled, even with the tab closed; click opens the board.
  Dead endpoints (`404`/`410`) are pruned automatically. Fully optional: with no VAPID keys
  it's simply off and the in-app bell still works. Push endpoints are **own-only** at the RLS
  level — a founder can never read a teammate's devices.

## Design & UX
- ✅ Terminal aesthetic: monospace, burnt-coral accent, hairline borders, calm motion
- ✅ **Theme-aware** custom scrollbars; `prefers-reduced-motion` respected
- ✅ **Snooze tray**; expanding card; ⌘K palette

---

## Under the hood
- Next.js 16 (App Router) · React 19 · TypeScript · Postgres (Supabase-hosted) · NextAuth v5
- Hosted on Vercel; Gmail push via Google Pub/Sub
- Smoke/RLS test scripts for queries, AI, Gmail, follow-up, analytics, and RLS isolation
