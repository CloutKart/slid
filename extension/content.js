// slid capture — content script. PASSIVE ONLY.
//
// This observes the LinkedIn conversation you are already viewing and reports
// each message to slid. It NEVER sends messages, clicks anything, opens threads,
// or reads beyond the open conversation. It is journaling your behaviour, not
// automating it. Removing this file disables capture entirely.
//
// LinkedIn's DOM/class names change over time — the selectors below are
// best-effort and may need updating. When they drift, capture simply stops
// (fails closed); it never does anything unsafe.

const SEEN = new Set();

function hash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return "li_" + (h >>> 0).toString(36);
}

// The other party in the open thread (name + profile URL), used to match a card.
function participant() {
  const link = document.querySelector(
    '.msg-thread a[href*="/in/"], a.msg-thread__link-to-profile, .msg-title-bar a[href*="/in/"]',
  );
  const nameEl = document.querySelector(
    ".msg-title-bar h2, .msg-entity-lockup__entity-title, .msg-thread__title",
  );
  const url = link ? new URL(link.getAttribute("href"), location.origin).href.split("?")[0] : null;
  const name = nameEl ? nameEl.textContent.trim() : null;
  return { name, url };
}

function report(node) {
  const bodyEl = node.querySelector(".msg-s-event-listitem__body, .msg-s-event__content");
  if (!bodyEl) return;
  const text = bodyEl.textContent.trim();
  if (!text) return;

  // Direction heuristic: LinkedIn marks the other party's items with a modifier
  // class. Everything else is treated as something you sent.
  const received =
    node.classList.contains("msg-s-event-listitem--other") ||
    !!node.querySelector(".msg-s-event-listitem--other");

  const { name, url } = participant();
  const externalId = hash((url || name || "") + "|" + text);
  if (SEEN.has(externalId)) return;
  SEEN.add(externalId);

  chrome.runtime.sendMessage({
    type: "slid:touch",
    touch: { direction: received ? "received" : "sent", text, name, linkedinUrl: url, externalId },
  });
}

function scan(root) {
  root.querySelectorAll(".msg-s-event-listitem").forEach(report);
}

const observer = new MutationObserver((mutations) => {
  for (const m of mutations) {
    m.addedNodes.forEach((n) => {
      if (n.nodeType !== 1) return;
      if (n.matches && n.matches(".msg-s-event-listitem")) report(n);
      else scan(n);
    });
  }
});

let attached = null;
function start() {
  const list = document.querySelector(".msg-s-message-list-container, .msg-s-message-list");
  if (list && list !== attached) {
    attached = list;
    scan(list);
    observer.observe(list, { childList: true, subtree: true });
  }
}

// LinkedIn is a single-page app; re-check as you navigate between threads.
setInterval(start, 3000);
start();
