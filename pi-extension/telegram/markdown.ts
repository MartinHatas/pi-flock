/**
 * TG-4: Markdown (as models write it) to Telegram's HTML: bold (double stars or underscores), italic (single ones),
 * inline code, fenced code (as <pre>), http(s) links and # headings (bold). Everything else is escaped, so the result only ever
 * holds those tags. Telegram may still refuse it: the publisher then sends the Markdown as plain text.
 */

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A text run without code: escaped, then headings, links, bold and italic. */
function formatRun(text: string): string {
  return escapeHtml(text)
    .replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, "<b>$1</b>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, url: string) => `<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`)
    .replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, "<b>$1</b>")
    .replace(/__(?=\S)([^_\n]+?)__/g, "<b>$1</b>")
    // Single markers only at word edges: `2*3*4` and `snake_case_name` stay as they are.
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]+?)\*(?![\w*])/g, "$1<i>$2</i>")
    .replace(/(^|[^\w_])_(?=\S)([^_\n]+?)_(?![\w_])/g, "$1<i>$2</i>");
}

/** Inline `code` spans keep their text as written. */
const formatInline = (text: string) =>
  text.split(/(`[^`\n]+`)/).map((part, i) => (i % 2 ? `<code>${escapeHtml(part.slice(1, -1))}</code>` : formatRun(part))).join("");

export function markdownToHtml(markdown: string): string {
  const out: string[] = [];
  let last = 0;
  for (const match of markdown.matchAll(/```([\w+-]*)[ \t]*\n?([\s\S]*?)\n?```/g)) {
    out.push(formatInline(markdown.slice(last, match.index)));
    const code = escapeHtml(match[2]);
    out.push(match[1] ? `<pre><code class="language-${match[1]}">${code}</code></pre>` : `<pre>${code}</pre>`);
    last = match.index! + match[0].length;
  }
  out.push(formatInline(markdown.slice(last)));
  return out.join("");
}
