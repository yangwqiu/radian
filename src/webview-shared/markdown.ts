import hljs from "highlight.js/lib/common";
import { marked } from "marked";

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    // Escape raw HTML from model output (defense in depth alongside CSP).
    html(html: string): string {
      return escapeHtml(html);
    },
    code(code: string, infostring: string | undefined): string {
      const lang = (infostring ?? "").trim().split(/\s+/)[0];
      const valid = lang && hljs.getLanguage(lang);
      const body = valid ? hljs.highlight(code, { language: lang }).value : escapeHtml(code);
      return `<pre><code class="hljs${valid ? ` language-${escapeHtml(lang)}` : ""}">${body}</code></pre>`;
    },
    link(href: string, title: string | null | undefined, text: string): string {
      if (/^\s*javascript:/i.test(href)) return text;
      const t = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapeHtml(href)}"${t}>${text}</a>`;
    },
  },
});

export function renderMarkdown(text: string): string {
  return marked.parse(text, { async: false }) as string;
}