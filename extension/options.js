const $ = (id) => document.getElementById(id);
const status = (t) => ($("status").textContent = t);

chrome.storage.sync.get(["slidUrl", "token"], ({ slidUrl, token }) => {
  $("slidUrl").value = slidUrl || "";
  $("token").value = token || "";
});

$("save").onclick = async () => {
  const slidUrl = $("slidUrl").value.trim();
  const token = $("token").value.trim();
  await chrome.storage.sync.set({ slidUrl, token });
  // Ask for permission to reach the slid host (needed for the background POST).
  try {
    const origin = new URL(slidUrl).origin + "/*";
    await chrome.permissions.request({ origins: [origin] });
  } catch {
    /* leave existing permissions as-is */
  }
  status("saved");
};

$("test").onclick = async () => {
  const { slidUrl, token } = await chrome.storage.sync.get(["slidUrl", "token"]);
  if (!slidUrl || !token) return status("set the URL + token first");
  try {
    const res = await fetch(slidUrl.replace(/\/$/, "") + "/api/linkedin", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({
        direction: "sent",
        text: "slid capture test",
        name: "Test Contact",
        externalId: "test_" + Date.now(),
      }),
    });
    status(res.ok ? "test ok — a touch was logged in slid" : "test failed: " + res.status);
  } catch (err) {
    status("test error: " + err);
  }
};
