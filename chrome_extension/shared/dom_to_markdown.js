/**
 * DOM-to-Markdown converter tailored for AI chat responses.
 * Preserves fenced code blocks (with language), inline code, lists, tables, links, and images.
 */
(function (root) {
  "use strict";

  const IGNORED_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "BUTTON", "NAV", "HEADER", "FOOTER", "TEXTAREA"
  ]);

  function detectCodeLang(preEl, codeEl) {
    const candidates = [
      codeEl && codeEl.className,
      preEl && preEl.className,
      codeEl && codeEl.getAttribute && codeEl.getAttribute("data-language"),
      preEl && preEl.getAttribute && preEl.getAttribute("data-language")
    ].filter(Boolean).join(" ");

    const m = candidates.match(/(?:language-|lang-)([a-zA-Z0-9_+#.-]+)/i);
    if (m) return m[1].toLowerCase();

    // Check common code block header label (e.g., "python", "javascript")
    if (preEl && preEl.querySelector) {
      const header = preEl.querySelector("span, div");
      if (header && header !== codeEl) {
        const txt = (header.textContent || "").trim().toLowerCase();
        if (/^[a-z0-9+#._-]{1,18}$/.test(txt) && txt !== "copy" && txt !== "copied") {
          return txt;
        }
      }
    }
    return "";
  }

  function isContentImage(img) {
    const src = img.currentSrc || img.src || "";
    if (!src || src.startsWith("chrome-extension://")) return false;
    // Skip tiny UI icons / avatars when layout size is available
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (w > 0 && h > 0 && w < 48 && h < 48) return false;
    const alt = (img.alt || "").toLowerCase();
    if (alt.includes("avatar") || alt.includes("profile picture")) return false;
    return true;
  }

  function convertTable(tableEl, images) {
    const rows = Array.from(tableEl.querySelectorAll("tr"));
    if (!rows.length) return "";
    const grid = rows.map(tr =>
      Array.from(tr.querySelectorAll("th, td")).map(cell =>
        nodeToMarkdown(cell, images).replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|").trim()
      )
    );
    const cols = Math.max(...grid.map(r => r.length));
    if (!cols) return "";
    const norm = grid.map(r => {
      while (r.length < cols) r.push("");
      return r;
    });
    const header = "| " + norm[0].join(" | ") + " |";
    const sep = "| " + norm[0].map(() => "---").join(" | ") + " |";
    const body = norm.slice(1).map(r => "| " + r.join(" | ") + " |");
    return "\n\n" + [header, sep, ...body].join("\n") + "\n\n";
  }

  function nodeToMarkdown(node, images) {
    if (!node) return "";
    if (node.nodeType === 3) {
      return node.nodeValue || "";
    }
    if (node.nodeType !== 1) return "";

    const tag = node.tagName.toUpperCase();
    if (IGNORED_TAGS.has(tag)) return "";
    if (node.getAttribute && node.getAttribute("aria-hidden") === "true") return "";

    // KaTeX annotation preservation
    if (node.classList && node.classList.contains("katex")) {
      const ann = node.querySelector("annotation[encoding='application/x-tex']");
      if (ann && ann.textContent) {
        const isDisplay = node.classList.contains("katex-display") || (node.parentElement && node.parentElement.classList.contains("katex-display"));
        return isDisplay ? `\n\n$$\n${ann.textContent.trim()}\n$$\n\n` : `$${ann.textContent.trim()}$`;
      }
    }

    if (tag === "PRE") {
      const codeEl = node.querySelector("code") || node;
      const lang = detectCodeLang(node, codeEl);
      const rawCode = (codeEl.textContent || "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
      return `\n\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`;
    }

    if (tag === "CODE") {
      if (node.parentElement && node.parentElement.tagName.toUpperCase() === "PRE") {
        return node.textContent || "";
      }
      const txt = (node.textContent || "").replace(/`/g, "\\`");
      return `\`${txt}\``;
    }

    if (tag === "IMG") {
      if (!isContentImage(node)) return "";
      const src = node.currentSrc || node.src;
      const alt = (node.alt || "image").replace(/[\[\]]/g, "");
      images.push({ original_url: src, alt });
      return `\n\n![${alt}](${src})\n\n`;
    }

    if (tag === "TABLE") {
      return convertTable(node, images);
    }

    if (tag === "BR") return "\n";
    if (tag === "HR") return "\n\n---\n\n";

    const childrenMd = Array.from(node.childNodes).map(c => nodeToMarkdown(c, images)).join("");

    switch (tag) {
      case "H1": return `\n\n# ${childrenMd.trim()}\n\n`;
      case "H2": return `\n\n## ${childrenMd.trim()}\n\n`;
      case "H3": return `\n\n### ${childrenMd.trim()}\n\n`;
      case "H4": return `\n\n#### ${childrenMd.trim()}\n\n`;
      case "P":
      case "DIV":
      case "SECTION":
      case "ARTICLE": {
        const trimmed = childrenMd.trim();
        return trimmed ? `\n\n${trimmed}\n\n` : "";
      }
      case "STRONG":
      case "B": {
        const t = childrenMd.trim();
        return t ? `**${t}**` : "";
      }
      case "EM":
      case "I": {
        const t = childrenMd.trim();
        return t ? `*${t}*` : "";
      }
      case "A": {
        const href = node.getAttribute("href") || "";
        const t = childrenMd.trim() || href;
        if (!href || href.startsWith("javascript:")) return t;
        return `[${t}](${href})`;
      }
      case "UL": {
        const items = Array.from(node.children)
          .filter(c => c.tagName && c.tagName.toUpperCase() === "LI")
          .map(li => "- " + nodeToMarkdown(li, images).trim().replace(/\n+/g, "\n  "));
        return items.length ? `\n\n${items.join("\n")}\n\n` : "";
      }
      case "OL": {
        const items = Array.from(node.children)
          .filter(c => c.tagName && c.tagName.toUpperCase() === "LI")
          .map((li, i) => `${i + 1}. ` + nodeToMarkdown(li, images).trim().replace(/\n+/g, "\n   "));
        return items.length ? `\n\n${items.join("\n")}\n\n` : "";
      }
      case "BLOCKQUOTE": {
        const lines = childrenMd.trim().split("\n").map(l => `> ${l}`);
        return `\n\n${lines.join("\n")}\n\n`;
      }
      default:
        return childrenMd;
    }
  }

  function domToMarkdown(el) {
    const images = [];
    const raw = nodeToMarkdown(el, images);
    const cleaned = raw.replace(/\n{3,}/g, "\n\n").trim();
    // Deduplicate image URLs per message
    const seen = new Set();
    const uniqueImages = images.filter(img => {
      if (seen.has(img.original_url)) return false;
      seen.add(img.original_url);
      return true;
    });
    return { markdown: cleaned, images: uniqueImages };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { domToMarkdown };
  } else {
    root.AIArchiveDomToMd = { domToMarkdown };
  }
})(typeof window !== "undefined" ? window : globalThis);
