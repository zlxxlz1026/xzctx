import { Marked, Renderer, type Tokens } from "marked";
import hljs from "highlight.js/lib/common";
import DOMPurify from "dompurify";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function highlightCode(code: string, lang?: string): {
  html: string;
  label: string;
} {
  const cleanLang = (lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (cleanLang && hljs.getLanguage(cleanLang)) {
    try {
      const res = hljs.highlight(code, {
        language: cleanLang,
        ignoreIllegals: true,
      });
      return { html: res.value, label: cleanLang };
    } catch {
      // fall through to escaped plain text
    }
  }
  return {
    html: escapeHtml(code),
    label: cleanLang || "text",
  };
}

function createMarkedInstance(breaks: boolean): Marked {
  const renderer = new Renderer();

  renderer.code = ({ text, lang }: Tokens.Code): string => {
    const { html, label } = highlightCode(text, lang);
    const lineCount = text.length === 0 ? 0 : text.split("\n").length;
    const linesLabel = lineCount === 1 ? "1 line" : `${lineCount} lines`;

    return [
      `<div class="code-well" data-lang="${escapeHtml(label)}">`,
      `<div class="code-well-header">`,
      `<span class="code-well-lang">${escapeHtml(label)}</span>`,
      `<span class="code-well-meta">`,
      `<span class="code-well-lines">${linesLabel}</span>`,
      `<button type="button" class="code-copy-btn" data-copy-code="1" aria-label="Copy code">Copy</button>`,
      `</span>`,
      `</div>`,
      `<pre class="code-well-pre"><code class="hljs language-${escapeHtml(label)}">${html}</code></pre>`,
      `</div>`,
    ].join("");
  };

  renderer.table = function (token: Tokens.Table): string {
    const headerCells = token.header
      .map((cell, idx) => {
        const align = token.align[idx];
        const alignAttr = align ? ` style="text-align:${align}"` : "";
        return `<th${alignAttr}>${this.parser.parseInline(cell.tokens)}</th>`;
      })
      .join("");

    const bodyRows = token.rows
      .map((row) => {
        const cells = row
          .map((cell, idx) => {
            const align = token.align[idx];
            const alignAttr = align ? ` style="text-align:${align}"` : "";
            return `<td${alignAttr}>${this.parser.parseInline(cell.tokens)}</td>`;
          })
          .join("");
        return `<tr>${cells}</tr>`;
      })
      .join("");

    return `<div class="md-table-wrap"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`;
  };

  renderer.link = function ({ href, title, tokens }: Tokens.Link): string {
    const safeHref = href ?? "";
    const text = this.parser.parseInline(tokens);
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
    return `<a href="${escapeHtml(safeHref)}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
  };

  return new Marked({
    gfm: true,
    breaks,
    renderer,
  });
}

const proseMarked = createMarkedInstance(false);
const promptMarked = createMarkedInstance(true);

// Ensure all sanitized external links carry safe target & rel attributes
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    const href = node.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(href)) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
  }
});

const PURIFY_CONFIG = {
  ADD_TAGS: ["button"],
  ADD_ATTR: [
    "target",
    "rel",
    "data-copy-code",
    "data-lang",
    "aria-label",
    "type",
  ],
  FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "input"],
  FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover"],
};

export function renderMarkdownToSafeHtml(
  markdown: string,
  opts: { breaks?: boolean } = {},
): string {
  if (!markdown) return "";
  const parser = opts.breaks ? promptMarked : proseMarked;
  const rawHtml = parser.parse(markdown) as string;
  return DOMPurify.sanitize(rawHtml, PURIFY_CONFIG);
}
