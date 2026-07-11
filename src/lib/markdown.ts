// Minimal Markdown → HTML / plain text, for outbound email. Hand-rolled (no
// dependency) and deliberately narrow: it only covers what the AI drafts actually
// contain — bold, italics, inline code, links, and numbered/bulleted lists.
//
// Why this exists: drafts arrive as Markdown ("**Signed NDA**"). Sending them as
// text/plain meant the recipient literally saw the asterisks. We now send a
// multipart/alternative — real HTML for mail clients, clean plain text as the
// fallback — so bold looks bold.

/** Escape first, then inject our own tags, so nothing a user types can be HTML. */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineHtml(s: string): string {
  return escapeHtml(s)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

const OL = /^\s*\d+[.)]\s+(.*)$/;
const UL = /^\s*[-*•]\s+(.*)$/; // requires the space, so "**bold**" is never a bullet

/**
 * Render Markdown to bare HTML — no colour/font wrapper, so it inherits whatever
 * theme it's dropped into. This is what the in-app preview uses (slid is dark;
 * baking in an email's near-black text would make it invisible).
 */
export function mdToHtml(md: string): string {
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  const closeList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = null;
    }
  };

  for (const line of md.replace(/\r\n/g, "\n").split("\n")) {
    const ol = line.match(OL);
    const ul = line.match(UL);
    if (ol) {
      if (list !== "ol") {
        closeList();
        out.push('<ol style="margin:8px 0;padding-left:22px">');
        list = "ol";
      }
      out.push(`<li>${inlineHtml(ol[1])}</li>`);
    } else if (ul) {
      if (list !== "ul") {
        closeList();
        out.push('<ul style="margin:8px 0;padding-left:22px">');
        list = "ul";
      }
      out.push(`<li>${inlineHtml(ul[1])}</li>`);
    } else if (line.trim()) {
      closeList();
      out.push(`<p style="margin:0 0 10px">${inlineHtml(line)}</p>`);
    } else {
      closeList();
    }
  }
  closeList();
  return out.join("\n");
}

/**
 * The version we actually SEND. Mail clients strip <style> tags, so the font and
 * colour have to be inline — and they assume the light background of an inbox.
 * Never use this for the in-app preview (see mdToHtml).
 */
export function mdToEmailHtml(md: string): string {
  return (
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif;' +
    'font-size:14px;line-height:1.55;color:#111">' +
    mdToHtml(md) +
    "</div>"
  );
}

/** Strip Markdown to clean plain text (the text/plain half of the email). */
export function mdToPlain(md: string): string {
  return md
    .replace(/\r\n/g, "\n")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*[-*•]\s+/gm, "- ") // normalise bullets; numbered lists read fine as-is
    .trim();
}
