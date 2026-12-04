/**
 * Modular Web Platform Adapters for all 9 supported Web AI platforms:
 * ChatGPT, Claude, Gemini, Google AI Mode (udm=50), Grok, DeepSeek, Qwen, Kimi, Copilot.
 * Includes read-only active Google account detection (no credentials stored) and
 * full file-upload card support for Google AI Mode (PDF-only, image-only, text+attachments).
 */
(function (root) {
  "use strict";

  function hashStr(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function queryFirst(selectors) {
    for (const sel of selectors) {
      const nodes = document.querySelectorAll(sel);
      if (nodes && nodes.length > 0) return Array.from(nodes);
    }
    return [];
  }

  function normalizeDomTimestamp(raw) {
    if (!raw) return "";
    const s = String(raw).trim();
    if (!s) return "";
    if (/^\d{10,13}$/.test(s)) {
      const n = Number(s);
      const ms = s.length >= 13 ? n : n * 1000;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? "" : d.toISOString().replace(/\.\d{3}Z$/, "Z");
    }
    const parsed = Date.parse(s);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "Z");
    }
    return "";
  }

  function extractDomTimestamp(node) {
    if (!node || typeof node.getAttribute !== "function") return "";
    const attrs = ["data-timestamp", "data-created-at", "data-message-time", "data-time"];
    for (const attr of attrs) {
      const val = normalizeDomTimestamp(node.getAttribute(attr));
      if (val) return val;
    }
    if (typeof node.querySelector === "function") {
      const timeEl = node.querySelector("time[datetime], [data-timestamp], [data-created-at]");
      if (timeEl) {
        const raw =
          timeEl.getAttribute("datetime") ||
          timeEl.getAttribute("data-timestamp") ||
          timeEl.getAttribute("data-created-at");
        const val = normalizeDomTimestamp(raw);
        if (val) return val;
      }
    }
    return "";
  }

  function buildMessageFromNode(node, role, domToMd) {
    const res = domToMd(node);
    const markdown = (res.markdown || "").trim();
    const images = res.images || [];
    const files = res.files || [];

    if (!markdown && !images.length && !files.length) return null;

    const attachments = [];
    for (const img of images) {
      attachments.push({
        kind: "image",
        original_url: img.original_url,
        alt: img.alt || "image",
        filename: img.alt || "image"
      });
    }
    for (const f of files) {
      attachments.push({
        kind: "file",
        filename: f.filename,
        file_type: f.file_type,
        original_url: f.original_url || "",
        preview_url: f.preview_url || "",
        alt: f.filename
      });
    }

    const domTs = extractDomTimestamp(node);
    const msg = {
      role,
      content: markdown,
      attachments
    };
    if (domTs) {
      msg.created_at = domTs;
      msg.timestamp_source = "source";
    }
    return msg;
  }

  function extractAlternating(nodes, inferRole, domToMd) {
    const messages = [];
    nodes.forEach((node, idx) => {
      const role = inferRole(node, idx);
      const msg = buildMessageFromNode(node, role, domToMd);
      if (msg) messages.push(msg);
    });
    return messages;
  }

  /**
   * Read-only detection of currently signed-in Google account from DOM aria-label or authuser URL param.
   * Never reads or stores passwords/tokens.
   */
  function detectGoogleAccountId(urlStr) {
    try {
      if (typeof document !== "undefined") {
        const acctBtn = document.querySelector(
          "a[aria-label*='@'], button[aria-label*='@'], a[aria-label*='Google'], button[aria-label*='Google']"
        );
        const label = acctBtn ? (acctBtn.getAttribute("aria-label") || "") : "";
        const emailMatch = label.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
        if (emailMatch) {
          return emailMatch[1].toLowerCase().replace(/[^a-z0-9._@-]/g, "_").slice(0, 40);
        }
      }
      const u = new URL(urlStr);
      const authuser = u.searchParams.get("authuser");
      if (authuser !== null && authuser !== "") {
        return `google_u${authuser}`;
      }
      const pathU = u.pathname.match(/\/u\/(\d+)\//);
      if (pathU) {
        return `google_u${pathU[1]}`;
      }
    } catch (_) {}
    return "default";
  }

  function inferGoogleAiTitle(urlStr, extractedMessages) {
    try {
      const q = new URL(urlStr).searchParams.get("q");
      if (q && q.trim()) return q.trim();
    } catch (_) {}
    const docTitle = (typeof document !== "undefined" ? document.title : "")
      .replace(/\s*-\s*Google.*$/i, "")
      .trim();
    if (docTitle && !/^google$/i.test(docTitle)) return docTitle;
    if (Array.isArray(extractedMessages)) {
      for (const m of extractedMessages) {
        if (m.role === "user") {
          if (m.content) return m.content.split("\n")[0].slice(0, 60);
          if (m.attachments && m.attachments.length) {
            const firstAtt = m.attachments[0];
            return `[附件] ${firstAtt.filename || firstAtt.alt || "uploaded_file"}`;
          }
        }
      }
    }
    return "Google AI Mode Conversation";
  }

  const ADAPTERS = [
    {
      platform: "chatgpt",
      label: "ChatGPT",
      match: (url) => /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/c\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "chatgpt_" + hashStr(url + document.title);
      },
      getTitle: () => (document.title || "ChatGPT").replace(/\s*[-|]\s*ChatGPT$/i, "").trim() || "ChatGPT Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst(["[data-message-author-role]", "article[data-testid^='conversation-turn']"]);
        return extractAlternating(nodes, (el, idx) => {
          const attr = el.getAttribute("data-message-author-role");
          if (attr) return attr === "user" ? "user" : "assistant";
          const inner = el.querySelector("[data-message-author-role]");
          if (inner) return inner.getAttribute("data-message-author-role") === "user" ? "user" : "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "claude",
      label: "Claude",
      match: (url) => /^https:\/\/claude\.ai\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/chat\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "claude_" + hashStr(url);
      },
      getTitle: () => (document.title || "Claude").replace(/\s*[-|]\s*Claude$/i, "").trim() || "Claude Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[data-testid='user-message'], .font-claude-message, [data-testid='chat-message-content']",
          "main [class*='Message'], main article"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          if (el.matches("[data-testid='user-message']") || (el.className || "").includes("user")) return "user";
          if ((el.className || "").includes("claude")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "gemini",
      label: "Gemini",
      match: (url) => /^https:\/\/gemini\.google\.com\//i.test(url),
      getAccountId: (url) => detectGoogleAccountId(url),
      getConversationId: (url) => {
        const m = url.match(/\/app\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "gemini_" + hashStr(url);
      },
      getTitle: () => (document.title || "Gemini").replace(/\s*[-|]\s*(Google\s*)?Gemini$/i, "").trim() || "Gemini Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "user-query, model-response",
          ".user-query-container, .model-response-text"
        ]);
        return extractAlternating(nodes, (el) => {
          const tag = el.tagName.toLowerCase();
          if (tag === "user-query" || (el.className || "").includes("user-query")) return "user";
          return "assistant";
        }, domToMd);
      }
    },
    {
      platform: "google_ai",
      label: "Google AI Mode",
      match: (url) => /^https:\/\/www\.google\.com\/search/i.test(url) && /[?&]udm=50(?:&|$)/i.test(url),
      getAccountId: (url) => detectGoogleAccountId(url),
      getConversationId: (url, extractedMessages) => {
        const u = new URL(url);
        const q = u.searchParams.get("q") || "";
        const mst = u.searchParams.get("mstk") || u.searchParams.get("ved") || u.searchParams.get("gs_lcrp") || "";
        const fallbackTitle = inferGoogleAiTitle(url, extractedMessages);
        return "gai_" + hashStr(`${q || fallbackTitle}:${mst.slice(0, 24)}`);
      },
      getTitle: (extractedMessages) => inferGoogleAiTitle(location.href, extractedMessages),
      extractMessages: (domToMd) => {
        // 1) Prefer explicit turn containers in DOM order (preserves user file-only / image-only / text+file turns)
        const nodes = queryFirst([
          "[data-attrid='aim_turn'], [data-scope-id='turn'], [data-aim-turn]",
          "[data-aim-user-turn], [data-aim-model-turn]",
          "[role='main'] [role='listitem']"
        ]);
        if (nodes.length >= 1) {
          const extracted = extractAlternating(nodes, (el, idx) => {
            const attrRole = (el.getAttribute("data-role") || el.getAttribute("data-turn-role") || "").toLowerCase();
            if (attrRole === "user" || el.hasAttribute("data-aim-user-turn")) return "user";
            if (attrRole === "assistant" || attrRole === "model" || el.hasAttribute("data-aim-model-turn")) return "assistant";
            const cls = (typeof el.className === "string" ? el.className : "").toLowerCase();
            if (cls.includes("user") || cls.includes("query")) return "user";
            if (cls.includes("model") || cls.includes("response") || cls.includes("answer")) return "assistant";
            return idx % 2 === 0 ? "user" : "assistant";
          }, domToMd);
          if (extracted.length > 0) return extracted;
        }

        // 2) Fallback: separate user query / uploaded file cards from AI response inside [role='main'] / #rcnt
        const mainArea = document.querySelector("[role='main']") || document.querySelector("#rcnt") || document.body;
        const fullRes = domToMd(mainArea);
        const msgs = [];

        let qText = "";
        try {
          qText = (new URL(location.href).searchParams.get("q") || "").trim();
        } catch (_) {}
        if (!qText) {
          const qEl = document.querySelector("[data-aim-query], [role='heading'][aria-level='2']");
          if (qEl) qText = (qEl.textContent || "").trim();
        }

        const userAttachments = [];
        for (const f of fullRes.files || []) {
          userAttachments.push({
            kind: "file",
            filename: f.filename,
            file_type: f.file_type,
            original_url: f.original_url || "",
            preview_url: f.preview_url || "",
            alt: f.filename
          });
        }
        // If there is no text query and images exist, attach images to user turn as well as preserving markdown
        if (!qText && (fullRes.images || []).length && !userAttachments.length) {
          for (const img of fullRes.images) {
            userAttachments.push({
              kind: "image",
              original_url: img.original_url,
              alt: img.alt || "uploaded_image",
              filename: img.alt || "uploaded_image"
            });
          }
        }

        if (qText || userAttachments.length) {
          msgs.push({
            role: "user",
            content: qText,
            attachments: userAttachments
          });
        }

        const respImages = (fullRes.images || []).map(img => ({
          kind: "image",
          original_url: img.original_url,
          alt: img.alt || "image",
          filename: img.alt || "image"
        }));
        if (fullRes.markdown || respImages.length) {
          msgs.push({
            role: "assistant",
            content: fullRes.markdown,
            attachments: respImages
          });
        }

        return msgs;
      }
    },
    {
      platform: "grok",
      label: "Grok",
      match: (url) => /^https:\/\/(grok\.com|x\.com\/i\/grok)/i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/chat\/([a-zA-Z0-9_-]+)/) || url.match(/conversation=([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "grok_" + hashStr(url);
      },
      getTitle: () => (document.title || "Grok").replace(/\s*[-|/]\s*Grok$/i, "").trim() || "Grok Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[data-testid='message-bubble'], .message-bubble",
          "main [class*='message'], main article"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const cls = ((el.className || "") + " " + (el.getAttribute("data-role") || "")).toLowerCase();
          if (cls.includes("user") || cls.includes("human") || cls.includes("items-end")) return "user";
          if (cls.includes("assistant") || cls.includes("grok") || cls.includes("items-start")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "deepseek",
      label: "DeepSeek",
      match: (url) => /^https:\/\/chat\.deepseek\.com\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/s\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "deepseek_" + hashStr(url);
      },
      getTitle: () => (document.title || "DeepSeek").replace(/\s*[-|]\s*DeepSeek$/i, "").trim() || "DeepSeek Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          ".ds-message, [class*='ds-markdown'], [data-testid='message']",
          "main [class*='message']"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const cls = (el.className || "").toLowerCase();
          if (cls.includes("markdown") || el.querySelector(".ds-markdown")) return "assistant";
          if (cls.includes("user")) return "user";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "qwen",
      label: "Qwen",
      match: (url) => /^https:\/\/(chat\.qwen\.ai|tongyi\.aliyun\.com|qianwen\.aliyun\.com)\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/c\/([a-zA-Z0-9_-]+)/) || url.match(/sessionId=([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "qwen_" + hashStr(url);
      },
      getTitle: () => (document.title || "Qwen").replace(/\s*[-|]\s*(Qwen|通義千問|通义千问)$/i, "").trim() || "Qwen Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[class*='chat-message'], [class*='message-item'], [data-role]",
          "main article, main [class*='bubble']"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const role = (el.getAttribute("data-role") || el.className || "").toLowerCase();
          if (role.includes("user") || role.includes("question")) return "user";
          if (role.includes("assistant") || role.includes("answer")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "kimi",
      label: "Kimi",
      match: (url) => /^https:\/\/(kimi\.moonshot\.cn|(?:www\.)?kimi\.com)\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/chat\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "kimi_" + hashStr(url);
      },
      getTitle: () => (document.title || "Kimi").replace(/\s*[-|]\s*Kimi.*$/i, "").trim() || "Kimi Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[class*='chat-content-item'], [class*='segment-user'], [class*='segment-assistant']",
          "main [class*='message']"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const cls = (el.className || "").toLowerCase();
          if (cls.includes("user")) return "user";
          if (cls.includes("assistant") || cls.includes("kimi")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    },
    {
      platform: "copilot",
      label: "Microsoft Copilot",
      match: (url) => /^https:\/\/copilot\.microsoft\.com\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/chats\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "copilot_" + hashStr(url);
      },
      getTitle: () => (document.title || "Copilot").replace(/\s*[-|]\s*(Microsoft\s*)?Copilot$/i, "").trim() || "Copilot Conversation",
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[data-content='user-message'], [data-content='ai-message']",
          "[class*='user-message'], [class*='ai-message'], main article"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          const dc = (el.getAttribute("data-content") || el.className || "").toLowerCase();
          if (dc.includes("user")) return "user";
          if (dc.includes("ai") || dc.includes("bot") || dc.includes("assistant")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    }
  ];

  function getAdapterForUrl(url) {
    return ADAPTERS.find(a => a.match(url)) || null;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { ADAPTERS, getAdapterForUrl, detectGoogleAccountId, inferGoogleAiTitle, buildMessageFromNode };
  } else {
    root.AIArchiveAdapters = { ADAPTERS, getAdapterForUrl, detectGoogleAccountId, inferGoogleAiTitle, buildMessageFromNode };
  }
})(typeof window !== "undefined" ? window : globalThis);
