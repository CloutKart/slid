# slid — features & how it works

A kanban ledger for personal-scale client outreach (email + LinkedIn) for the
CloutKart / onepatch teams. Cards slide between columns as a reply lands, a
meeting gets scheduled, or a deal closes. Built as a Next.js 16 app over
Postgres, with Gmail as the source of truth for what was actually said.

This document describes what the app does and how, for someone who wants the
full picture without reading the source. For a shipped/in-progress checklist
by UI area, see [`FEATURES.md`](../FEATURES.md) at the repo root; for setup
instructions see [`README.md`](../README.md); for the security model in full
see `db/schema.sql`.

---

## 1. The board

The core object is a **contact** — one prospect on one person's pipeline. Every
contact has a `channel` (`email` or `linkedin`) and moves through five stages:

| # | Stage | Meaning |
|---|---|---|
| 01 | **Queued** | Someone worth reaching out to, not yet contacted |
| 02 | **Reached out** | You've sent the first touch, waiting to hear back |
| 03 | **Replied** | They answered — you owe them a response |
| 04 | **In talks** | An active back-and-forth, often with a meeting on the books |
| 05 | **Closed** | Won (or the thread is done) |

Cards carry a **digest** — a one-line summary shown on the card face
("Interested — asked about turnaround"), a **health indicator** (see §6), tags,
and a **relative-time** stamp of last activity. Clicking a card grows it into an
expanded view (a FLIP animation from the clicked tile) holding the full context,
journal, AI panel, and — for emailable contacts — a real composer.

Cards can be dragged between columns, or advanced one stage via a button in the
expanded view. Every stage move is logged as a `moved` journal event.

### Board views

- **Board** — the five-column kanban, filterable by tag and by relationship
  health.
- **Today** — everything that actually needs you right now, bucketed:
  *replies to handle*, *quick acknowledgements*, *meetings today*, *follow-ups
  due*, *quiet leads* (gone cold). This is the view slid opens to by default.
- **Tasks** — every open commitment across the board (manual or AI-extracted),
  each linking back to its card.
- **Stats** — pipeline analytics (see §9).

---

## 2. Multi-user & organisations

### Roles

- **Member** — sees and writes only their own board.
- **Founder** — reads every board (read-only across boards; a founder still
  cannot move someone else's card). One email address, set by `FOUNDER_EMAIL`,
  is promoted to founder on first login and never demoted.

### Organisations (added for the onepatch/CloutKart split)

An **org** is an email domain. Domains listed in `ORG_READ_ACROSS` get
**mutual read-across**: members of that domain see each other's boards — the
same way a founder does — but never another domain's, and never write to a
colleague's card. Domains not listed stay isolated (the default, and the
current setting for `clout-kart.com`).

- Enforced entirely in Postgres via an `app_can_read_peer()` RLS function that
  derives org membership from the database — a forged or stale session claim
  cannot grant access it isn't in.
- The board-switcher dropdown (header, next to the wordmark) appears once
  there's more than one board a user may open: everyone for a founder, your
  org's colleagues if it has read-across, otherwise hidden entirely.
- `TEAM_DOMAIN` also accepts a comma-separated list, so sign-in can be gated
  (`TEAM_GATING=true`) to multiple company domains at once.
- The header label above "your board" is looked up per-domain (`lib/org.ts`)
  — currently `tryonepatch.com` reads "onepatch"; other domains fall back to
  the generic label.

### Sign-in

Google OAuth only (Auth.js / NextAuth v5), `openid email profile` plus three
Gmail/Calendar scopes (below). `prompt: consent` forces a refresh token on
every sign-in. On first login a row is created in `app_user`; org, role, and
read-across are (re)computed and written every time someone signs in, so a
domain's access can be revoked by flipping `ORG_READ_ACROSS` and having that
domain's members sign in again — no re-deploy needed.

---

## 3. Gmail integration

### Reading replies (Phase 2)

A Gmail **watch** (`POST /api/gmail`) registers a Pub/Sub push subscription
against the mailbox. When new mail lands, Google pushes an envelope to
`/api/gmail/webhook`, which:

1. Resolves the mailbox to its owner.
2. Diffs Gmail's history since the last known point.
3. For each new message: is it a calendar RSVP notice (logged as a one-line
   `meeting` touch, never marked unread)? Is it a genuine inbound reply
   (matched to a card by cached thread id, else by sender address)?
4. A matched reply moves the card to **Replied**, flags it unread, appends a
   `reply` journal event (deduped by Gmail message id), wakes it from snooze,
   and fires a browser push notification.
5. Best-effort AI enrichment runs afterward (§4) — never blocking reply
   ingestion if it fails.

Watches expire within 7 days; a daily cron (`/api/gmail/renew`) re-registers
every connected mailbox.

**Authentication**: the webhook fails closed. It accepts either a signed
Google OIDC bearer token (verified against Google's JWKS — the strong path) or
a legacy shared-secret query parameter, compared in constant time. With
neither configured, every request is rejected.

### Capturing sends (added recently)

The watch also covers the **Sent** label, so outreach written directly in
Gmail — never touching slid — still reaches the board:

- A sent message is journaled onto the matching card, exactly like an inbound
  reply is matched (thread id, then sender address).
- When nothing matches, **a card is created**, already in *Reached out* — but
  only when the send passes a strict filter (`outboundVerdict`): a brand-new
  thread (no `In-Reply-To`), at most 3 recipients, none of them on your own
  domain, none of them a `no-reply@`/`notifications@`-style address. Replies,
  group mail, and internal mail are journaled onto an existing card if one
  exists, and otherwise ignored entirely — this keeps a busy Sent folder from
  filling the board with noise.
- A recipient's card name is derived sensibly: a real Gmail display name wins;
  otherwise the address's local part is turned into a name
  (`lucas.meyer@x.co` → *Lucas Meyer*), rather than showing a raw address.
- A card already past Reached out is never dragged backwards by a send —
  writing to someone who already replied keeps them at Replied.
- Sending choosing to reach out also **wakes a snoozed card**.
- Sends made *through slid's own composer* are stamped with their Gmail
  message id, so the copy that arrives back via the webhook is recognised as
  already journaled and not duplicated.

### Sending (Phase 2/7)

`POST /api/email/send` sends for real through the connected Gmail
(`gmail.send` scope), only ever in response to a human clicking Send. Replies
thread onto the existing Gmail conversation (`Re:` subject, `In-Reply-To` /
`References` headers). Drafts arrive as Markdown and are sent as
`multipart/alternative` (real HTML + a plain-text fallback), so bold and lists
render instead of showing literal asterisks. A queued card advances to
*Reached out* on its first real send; later stages are left alone.

MIME headers are sanitised against injection (CR/LF stripped, quotes/backslash
RFC-2047 encoded) — subjects can originate from an AI suggestion, so they are
treated as untrusted input.

### Attachments

Files are staged before sending: the browser uploads directly to a private
Supabase Storage bucket via a short-lived signed URL (so a large deck never
passes through the serverless function — Vercel caps request bodies at
~4.5 MB). The send route pulls the bytes back server-side to build the MIME
message. Size is enforced both client-side and at the storage-bucket level
(25 MB combined per email).

---

## 4. AI (inbound only)

**Principle, unconditionally**: AI *reads, classifies, drafts, and
suggests* — it never sends, never applies a stage move, never books a
calendar event without a tap. Every output is confirmed by a human. The whole
layer is optional; without an API key configured, this section is simply off
and the rest of the app is unaffected.

Provider-agnostic (`lib/ai.ts`): tries an ordered chain of OpenAI-compatible
endpoints with fail-over — a primary (e.g. Cerebras, fast), a fallback (e.g.
OpenRouter), then Groq as the last resort. A 429 spills to the next provider
immediately if one exists; the last provider in the chain retries in place
with backoff (capped, and bounded even against a rate-limit hint that asks for
longer). Every call carries a timeout so a hung provider can't stall a
request indefinitely.

### What it does

- **Analyze** (one combined call replacing five separate ones): intent
  classification, a suggested stage move, triage priority (needs a real
  reply / a quick ack / ignore), extracted commitments (tasks + a proposed
  meeting time), and a refreshed card digest — all from one reply, one call.
- **Draft** — three tones (warm / concise / detailed) for either a *reply*
  (they wrote first) or a *follow-up* (they've gone quiet), chosen
  automatically based on who's waiting on whom. Drafts are run through the
  anti-generic guardrail (§8) and, if flagged, rewritten once against the
  specific complaint.
- **Refine** — edit a single draft by instruction ("shorter", "mention
  pricing") without regenerating the others.
- **Subject suggestion** — a specific subject line grounded in the body just
  written.
- **Brief** — a 2–4 sentence pre-meeting summary, generated automatically once
  a meeting is on the books.
- **Meeting notes → journal** — paste rough call notes, get a clean summary,
  extracted follow-up tasks, and a scheduling proposal, all written to the
  card.
- **Natural-language search** — a query like "replied yesterday about
  pricing" is parsed into a structured filter only when a plain keyword search
  comes up empty, and only after the user's typing has settled (so it doesn't
  burn a call per keystroke).

### Personalisation

Every prompt is built from a `LeadContext` assembled per-card: the thread,
tags, the original outreach hook, days since last touch (and specifically
since *you* last emailed — a note-to-self doesn't reset that clock), open
commitments, and the sender's own writing **voice** — either explicit samples
of real emails the user has written, or their recent sent messages,
mirrored for register and phrasing so drafts don't read like a language model.

### Confidence & guardrails

- Every classification and draft carries a model self-reported confidence
  score, surfaced in the UI as a "double-check this" cue below 50%.
- A suggested stage move is a dismissible chip, never an automatic change.
- A proposed meeting time from the model is interpreted as the *user's local
  wall-clock time* (guards against the model tagging a bare UTC `Z` on a time
  the lead actually meant locally).

---

## 5. LinkedIn

**No automation, no scraping, no sending — ever.** Two paths, both purely
journaling what a human did:

- **Manual logging** — from a card, "log LinkedIn msg" or "log their reply".
- **Passive-capture extension** (`extension/`, unpacked MV3) — observes the
  LinkedIn conversation the user is already viewing in their own browser and
  reports each message via a per-user bearer ingest token
  (`/api/linkedin`, rotatable from the "linkedin capture" panel). It never
  clicks, sends, or opens anything itself — if LinkedIn's DOM drifts and the
  selectors break, it simply stops capturing rather than doing anything
  unsafe.

Matching is by profile URL, then by name; an unmatched inbound touch creates a
new queued card so it has a home (LinkedIn DMs are a narrow enough channel
that this doesn't produce noise the way auto-creating on every inbound email
would).

---

## 6. Follow-up engine

Pure logic (`lib/followup.ts`), shared identically by the board, Today view,
the notification bell, and the daily digest — so none of them can disagree
about what "due" means.

- **Cadence** — days of silence before an active card is "due" for a nudge,
  per stage: Queued 2d, Reached out 3d, Replied 2d, In talks 5d, Closed never.
- **Snooze** — a card goes dormant until a wake date; it's excluded from the
  board/Today/notifications while snoozed, and resurfaces automatically once
  the date passes (checked at read time, no background job). A reply, or now
  a fresh outbound send, wakes it early.
- **Relationship health** — a calm status dot, not a lead score, derived from
  stage + activity: **active** (unread reply / in talks / replied / closed),
  **warm** (reached out, awaiting them), **cold** (fresh backlog), **dormant**
  (snoozed, or gone quiet well past 2× its cadence).
- **Notifications** (the bell) — only genuinely time-sensitive items: an
  unread reply, a meeting within 24h, an overdue task/"promise", a follow-up
  past cadence, or a lead gone quiet. A daily cron
  (`/api/cron/digest`) pushes a one-line summary — "2 replies · 1 meeting
  today · 3 follow-ups due" — to each user's registered devices.

---

## 7. Calendar & meetings

"Add to calendar" (from an AI scheduling proposal, or manually via a
terminal-styled date/time picker built without a date library) creates a real
Google Calendar event, requesting a Meet room, and caches the join link on
the card. Rescheduling **moves the same event** (rather than creating a
second, orphaned one) by storing the Google event id on the card; clearing a
meeting deletes the event. A card with a meeting today shows a live countdown
and a one-click join button in the AI panel.

---

## 8. Everything else in the pipeline toolkit

- **Templates** — saved reusable message bodies, insertable into the composer
  or the journal log box.
- **Anti-generic guardrail** — a pure, instant heuristic (`lib/guardrail.ts`)
  that flags cliché phrasing ("just circling back", "hope this finds you
  well"), unfilled placeholders (`{{name}}`), or a lack of any specific
  detail. Used on templates, on the composer body, and to trigger the AI
  draft-rewrite pass — so what's *flagged* and what's *banned from
  generation* can never drift apart (same list, both places).
- **Tags & filters** — free-form tags per card, filterable on the board
  alongside the health-status pills.
- **Journal slash-commands** — typing `/note`, `/meeting`, `/call`, or
  `/promise <text> by <when>` in the log box previews and runs a structured
  action; `by friday` / `by 3d` / `by 2026-08-01` all resolve to a real due
  date.
- **CSV / Sales Navigator import** — a header-aliasing parser (recognises
  `full name`, `linkedin url`, `profile url`, etc.), inferring channel from
  whether a row has an email or a LinkedIn URL. Bulk-inserted in a single
  transaction (capped at 500 rows) rather than one round-trip per row.
  Invalid emails are dropped rather than silently stored as unmatchable junk.
- **Export to Excel** — the viewed board downloads as a CSV (··· menu or
  ⌘K palette), Excel/Sheets-native. The first seven columns use the same
  header names the importer recognises, so a file can be exported, edited,
  and re-imported. Cell values that would be interpreted as a spreadsheet
  formula (`=`, `+`, `-`, `@`-prefixed — a real risk given card names can
  originate from someone else's Gmail display name) are neutralised before
  writing.
- **Full-text-ish search** (⌘K command palette) — instant keyword search
  across contact fields, tags, and journal bodies; falls through to the
  AI natural-language parse only on a settled multi-word query with no
  keyword hits.
- **Browser push notifications** (Web Push / VAPID) — opt-in per device;
  entirely optional, the in-app bell works regardless. Dead endpoints
  (410/404 from the push service) are pruned automatically.

---

## 9. Deliverability & domain reputation

A cold-email domain is easy to burn and slow to recover. Because Instantly
sends through the same connected Gmail, slid's sent-capture sees **total**
outbound volume — its own and Instantly's — which makes it a useful vantage
point even though it sends only a fraction of it.

Everything here is **advisory**. Nothing blocks a send: slid can't intercept
Instantly's volume anyway, so gating its own small share would be theatre.

- **SPF / DKIM / DMARC checker** — resolves the connected mailbox's domain and
  reports each record as pass/warn/fail with the literal record to publish when
  something's wrong. Two SPF records is a hard fail (receivers permerror, which
  authorises nobody); an empty DKIM `p=` is a revoked key; `p=none` on DMARC is
  a warning rather than a pass, since monitor-only still delivers spoofed mail.
- **Warmup ramp** — a conservative daily ceiling by age of the domain
  (10 → 20 → 35 → 50 → 75 → plateau), against a rolling 24-hour count of
  everything sent through the mailbox. The Stats view lets the mailbox owner
  record the start date and steady-state ceiling. Rolling rather than
  calendar-day closes the send-30-at-23:59-and-30-more-at-00:01 hole and
  sidesteps local-vs-UTC boundary bugs.
- **Spam-risk checker** — a second, separate chip beside the existing
  "reads specific ✓": trigger phrases, shouting, link count, URL shorteners,
  attachments on a first touch, and a faked `Re:` subject. Tuned so a genuinely
  good cold email scores clean — a checker that flags everything gets ignored.
  The trigger list is also fed to the AI generation prompt, the same contract
  the cliché list already has.
- **Bounce detection** — delivery-failure reports arriving in the watched inbox
  are parsed from their `message/delivery-status` part, separating hard (5.x.x,
  address is dead) from soft (4.x.x, temporary). A hard bounce marks the card
  and warns before anyone mails that address again; continuing to send to dead
  addresses is what turns a bounce problem into a reputation problem. Bounces
  deliberately don't bump `last_activity_at` — a failure isn't engagement, and
  letting it reset the follow-up clock would hide the dead card.
- **Stats panel** — 24h volume vs. ceiling, editable warmup settings, an
  event-based 30-day hard-bounce rate, Gmail capture/watch health, and the
  three DNS records. DNS results show when they were checked and can be
  refreshed explicitly. These appear above the pipeline numbers because if the
  domain is unhealthy none of those numbers are going to improve.

## 10. Analytics

Derived entirely from `contact` + `journal_event` — no separate event store.
Reply rate by channel, median time-to-reply (hours from first `sent` to first
`reply`), stage funnel with per-stage percentages, top tags, and an 8-week
activity chart (touches vs. replies).

---

## 11. Security model

The single load-bearing decision in the schema: the app connects as
`outreach_app`, a Postgres role **without `BYPASSRLS`**, and Row-Level
Security is `ENABLE`d *and* `FORCE`d on every user-data table — including
against the table owner, closing the usual Supabase gap where the owner role
bypasses its own policies.

Every request runs inside `withUser()`, which sets two transaction-local GUCs
(`app.user_id`, `app.role`) via bound parameters (never string interpolation,
and `is_local = true` so identity can never leak to the next borrower of a
pooled connection). Policies read those GUCs; **with no identity set, every
policy denies by default** — that's the deliberate failure mode, not a bug.

| Table | Read | Write |
|---|---|---|
| `contact`, `journal_event`, `task`, `contact_ai`, `template` | own, or founder, or org peer (if read-across) | own only |
| `email_account`, `push_subscription`, `attachment` | **own only — no founder or org override, ever** | own only |
| `app_user`, `org` | not RLS-scoped (config); guarded in application code | login only |

Mailbox tokens (`access_token`, `refresh_token`) are AES-256-GCM encrypted at
rest and never logged; LinkedIn ingest tokens and the Gmail webhook secret are
compared in constant time. The webhook and both cron routes fail closed —
absence of their credential is treated as "reject everything", matching the
posture of the RLS layer itself.

---

## 12. What's deliberately *not* here

- **No automated sending of any kind.** Every email is a human clicking Send.
  AI drafts, suggests, classifies — never dispatches.
- **No LinkedIn automation or scraping.** The extension is a passive observer
  of what the user does themselves in their own session.
- **No lead scoring.** "Relationship health" is a status signal from stage +
  recency, not a ranked score.
- **No background stage changes.** A card only moves stage on an explicit
  action — a drag, a click on "advance", accepting an AI suggestion, or (very
  narrowly) a real outbound send out of Queued/Reached-out. Nothing ever
  silently reclassifies a live conversation.
