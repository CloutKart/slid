# slid — LinkedIn capture (optional)

A tiny Chrome extension that **passively journals** the LinkedIn messages you send
and receive into slid. It exists because LinkedIn has no messaging API and any
automated approach violates their ToS and risks account bans (brief §11).

## What it does — and never does

- ✅ Observes the conversation **you are already viewing** and reports each message
  (text + the other person's name/profile URL) to your slid instance.
- ✅ Runs entirely in **your own browser session**.
- ❌ Never sends a message, clicks anything, opens threads, or bulk-acts.
- ❌ Never scrapes beyond the open conversation.

It is journaling your behaviour, not simulating it. Delete `content.js` and capture
stops completely.

## Install (unpacked)

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select
   this `extension/` folder.
2. In slid, click **capture** (top bar) to get your **ingest endpoint** + **token**.
3. Open the extension's **Options**, paste both, click **save & grant access**
   (this grants permission to reach your slid host), then **send test touch** to
   confirm a touch lands on your board.
4. Open LinkedIn messaging and use it normally — touches appear in the matching
   card's journal (a new card is created if there's no match).

## Notes

- Matching is by the prospect's LinkedIn profile URL (set it on the card, or the
  capture backfills it), else by name.
- LinkedIn's DOM changes over time; if capture goes quiet, the selectors in
  `content.js` need a refresh. It fails closed — it never misbehaves.
- Rotating the token in slid immediately invalidates the old one.
