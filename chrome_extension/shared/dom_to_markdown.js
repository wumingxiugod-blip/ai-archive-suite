/**
 * DOM-to-Markdown converter tailored for AI chat responses & file-upload cards.
 * Preserves fenced code blocks (with language), inline code, lists, tables, links,
 * uploaded/generated images, and file attachment cards (PDF, DOCX, CSV, TXT, etc.).
 */
(function (root) {
  "use strict";

  const IGNORED_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "NAV", "HEADER", "FOOTER", "TEXTAREA", "FORM", "INPUT"
  ]);

  const FILE_EXT_RE = /([^\s/\\:*?"<>|[\]()]{1,120}\.(pdf|docx?|xlsx?|pptx?|csv|txt|md|json|zip|rar|7z|png|jpe?g|webp|gif|bmp|mp3|wav|m4a|mp4|mov|py|js|ts|html|css|xml))\b/i;
  const FILE_TYPE_BADGE_RE = /\b(PDF|DOCX?|XLSX?|PPTX?|CSV|TXT|ZIP|IMAGE|AUDIO|VIDEO)\b/i;

  function guessFileType(filename, hintText) {
    const m = (filename || "").match(/\.([a-z0-9]{2,5})$/i);
    if (m) return m[1].toUpperCase();
    const h = (hintText || "").match(FILE_TYPE_BADGE_RE);
    if (h) return h[1].toUpperCase();
    return "FILE";
  }

  function detectCodeLang(preEl, codeEl) {
    const candidates = [
      codeEl && codeEl.className,
      preEl && preEl.className,
      codeEl && codeEl.getAttribute && codeEl.getAttribute("data-language"),
      preEl && preEl.getAttribute && preEl.getAttribute("data-language")
    ].filter(Boolean).join(" ");

    const m = candidates.match(/(?:language-|lang-)([a-zA-Z0-9_+#.-]+)/i);
    if (m) return m[1].toLowerCase();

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
    const alt = (img.alt || "").toLowerCase();
    if (alt.includes("avatar") || alt.includes("profile picture") || alt.includes("google logo")) return false;

    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    // Allow uploaded previews (blob:/data:/user-upload containers) even when thumbnail is compact (>= 24px)
    const isLikelyUpload =
      src.startsWith("blob:") ||
      src.startsWith("data:image/") ||
      /upload|attachment|preview|thumbnail/i.test((img.className || "") + " " + alt);

    if (w > 0 && h > 0) {
      if (isLikelyUpload) return w >= 20 || h >= 20;
      if (w < 48 && h < 48) return false;
    }
    return true;
  }

  /**
   * Detect whether a DOM element represents a file upload card / attachment chip
   * (e.g., Google AI Mode PDF/document upload card rendered as button, div, or link).
   */
  function extractFileCardInfo(el) {
    if (!el || el.nodeType !== 1) return null;
    const attrName =
      (el.getAttribute && (el.getAttribute("data-file-name") || el.getAttribute("data-filename") || el.getAttribute("download"))) || "";
    const aria = (el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title"))) || "";
    const cls = (typeof el.className === "string" ? el.className : "") || "";
    const rawText = (el.textContent || "").trim();

    // Avoid matching huge message containers as a single file card
    if (rawText.length > 220 && !attrName) return null;

    const combined = `${attrName} ${aria} ${rawText}`.trim();
    const extMatch = combined.match(FILE_EXT_RE);

    const hasExplicitFileSignal =
      Boolean(attrName) ||
      Boolean(el.getAttribute && el.getAttribute("data-attachment-id")) ||
      /file[-_]?card|attachment[-_]?card|upload[-_]?chip|file[-_]?chip|document[-_]?chip/i.test(cls);

    if (!extMatch && !hasExplicitFileSignal) return null;

    // Never read local filesystem paths (e.g. C:\...)
    let filename = (attrName || (extMatch ? extMatch[1] : "") || aria || rawText.split("\n")[0] || "uploaded_file").trim();
    filename = filename.replace(/^[a-zA-Z]:[\\/].*[\\/]/, "").replace(/^.*[\\/]/, "");
    if (!filename) filename = "uploaded_file";

    const fileType = guessFileType(filename, combined);
    let href = (el.getAttribute && el.getAttribute("href")) || "";
    if (!href && el.querySelector) {
      const link = el.querySelector("a[href]");
      if (link) href = link.getAttribute("href") || "";
    }
    // Only keep safe web/blob/data URLs; never local file:// paths
    if (href && !/^(https?:|blob:|data:)/i.test(href)) {
      href = "";
    }

    let previewUrl = "";
    if (el.querySelector) {
      const thumb = el.querySelector("img");
      if (thumb && isContentImage(thumb)) {
        previewUrl = thumb.currentSrc || thumb.src || "";
      }
    }

    return {
      filename,
      file_type: fileType,
      original_url: href,
      preview_url: previewUrl,
      alt: filename
    };
  }

  function convertTable(tableEl, images, files) {
    const rows = Array.from(tableEl.querySelectorAll("tr"));
    if (!rows.length) return "";
    const grid = rows.map(tr =>
      Array.from(tr.querySelectorAll("th, td")).map(cell =>
        nodeToMarkdown(cell, images, files).replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|").trim()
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

  function nodeToMarkdown(node, images, files) {
    if (!node) return "";
    if (node.nodeType === 3) {
      return node.nodeValue || "";
    }
    if (node.nodeType !== 1) return "";

    const tag = node.tagName.toUpperCase();
    if (IGNORED_TAGS.has(tag)) return "";
    if (node.getAttribute && node.getAttribute("aria-hidden") === "true") return "";
    // Screen-reader-only labels (e.g. ChatGPT's sr-only "你說：" heading and
    // speaker label) are accessibility text, not message content.
    const classTokens = (typeof node.className === "string" ? node.className : "").split(/\s+/);
    if (classTokens.includes("sr-only")) return "";
    // Kimi per-message action rows ("編輯 複製 分享") inside chat-content-item.
    if (
      classTokens.some((t) =>
        [
          "segment-user-action-row",
          "segment-user-actions",
          "segment-assistant-action-row",
          "segment-assistant-actions",
          "segment-assistant-actions-content"
        ].includes(t)
      )
    ) {
      return "";
    }
    // Platform UI chrome inside message nodes (Grok/Claude Dec 2026 DOM):
    // thought/trace labels and per-message action bars are not content.
    const testId = (node.getAttribute && node.getAttribute("data-testid")) || "";
    if (
      [
        "conversation-trace-slot",
        "conversation-trace",
        "conversation-thought",
        "conversation-thought-toggle",
        "user-message-actions",
        "assistant-message-actions",
        "response-footer-actions"
      ].includes(testId)
    ) {
      return "";
    }
    const roleAttr = node.getAttribute ? (node.getAttribute("role") || "").toLowerCase() : "";
    if (["navigation", "banner", "contentinfo", "search", "complementary"].includes(roleAttr)) return "";

    // Check file-upload cards BEFORE ignoring <BUTTON>, since upload chips are often <button> or role="button"
    const cardInfo = extractFileCardInfo(node);
    if (cardInfo) {
      files.push(cardInfo);
      if (cardInfo.preview_url) {
        images.push({ original_url: cardInfo.preview_url, alt: cardInfo.filename });
      }
      return "";
    }

    if (tag === "BUTTON") {
      // Generated / uploaded images are often wrapped in a button
      // (ChatGPT: <button><img alt="產生的圖片 1"></button>); keep the
      // content image, drop the button chrome around it.
      if (node.querySelectorAll) {
        const parts = [];
        for (const img of Array.from(node.querySelectorAll("img"))) {
          if (!isContentImage(img)) continue;
          const src = img.currentSrc || img.src;
          const alt = (img.alt || "image").replace(/[\[\]]/g, "");
          images.push({ original_url: src, alt });
          parts.push(`\n\n![${alt}](${src})\n\n`);
        }
        if (parts.length) return parts.join("");
      }
      return "";
    }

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
      return convertTable(node, images, files);
    }

    if (tag === "BR") return "\n";
    if (tag === "HR") return "\n\n---\n\n";

    const childrenMd = Array.from(node.childNodes).map(c => nodeToMarkdown(c, images, files)).join("");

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
          .map(li => "- " + nodeToMarkdown(li, images, files).trim().replace(/\n+/g, "\n  "));
        return items.length ? `\n\n${items.join("\n")}\n\n` : "";
      }
      case "OL": {
        const items = Array.from(node.children)
          .filter(c => c.tagName && c.tagName.toUpperCase() === "LI")
          .map((li, i) => `${i + 1}. ` + nodeToMarkdown(li, images, files).trim().replace(/\n+/g, "\n   "));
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
    const files = [];
    const raw = nodeToMarkdown(el, images, files);
    const cleaned = raw.replace(/\n{3,}/g, "\n\n").trim();

    const seenImg = new Set();
    const uniqueImages = images.filter(img => {
      if (!img.original_url || seenImg.has(img.original_url)) return false;
      seenImg.add(img.original_url);
      return true;
    });

    const seenFile = new Set();
    const uniqueFiles = files.filter(f => {
      const key = `${f.filename}|${f.file_type}|${f.original_url}`;
      if (seenFile.has(key)) return false;
      seenFile.add(key);
      return true;
    });

    return { markdown: cleaned, images: uniqueImages, files: uniqueFiles };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { domToMarkdown, extractFileCardInfo, guessFileType };
  } else {
    root.AIArchiveDomToMd = { domToMarkdown, extractFileCardInfo, guessFileType };
  }
})(typeof window !== "undefined" ? window : globalThis);
