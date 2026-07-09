// slid capture — background service worker. The only network call this extension
// makes: POSTing a captured touch to your slid instance. It talks to nothing else
// and never contacts LinkedIn.

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "slid:touch") return;
  chrome.storage.sync.get(["slidUrl", "token"], async ({ slidUrl, token }) => {
    if (!slidUrl || !token) {
      sendResponse({ ok: false, error: "not configured" });
      return;
    }
    try {
      const res = await fetch(slidUrl.replace(/\/$/, "") + "/api/linkedin", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: JSON.stringify(msg.touch),
      });
      sendResponse({ ok: res.ok, status: res.status });
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
  });
  return true; // keep the message channel open for the async response
});
