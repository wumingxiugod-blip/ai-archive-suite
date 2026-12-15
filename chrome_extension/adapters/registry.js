/**
 * Modular Web Platform Adapters for all 11 supported Web AI platforms:
 * ChatGPT, Claude, Gemini, Google AI Mode (udm=50), Google AI Studio, Grok, DeepSeek, Qwen, Kimi, Copilot, Muse.
 * Features:
 * - Stable platform_msg_id extraction (data-message-id / data-message-uuid / data-turn-id)
 * - Real DOM timestamp extraction (<time datetime>, data-timestamp)
 * - Streaming-in-progress detection (stop buttons / streaming classes)
 * - Stable Google AI Mode thread ID resolution (no volatile ved/mstk/gs_lcrp hash churn)
 * - Sidebar conversation ID extraction for platform-level deleted-conversation reconciliation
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

  function extractPlatformMessageId(node) {
    if (!node || typeof node.getAttribute !== "function") return "";
    // ChatGPT (Dec 2026 DOM): assistant wrapper carries
    // data-chatgpt-search-message-ids="<uuid> <uuid>" (duplicated).
    const chatgptIds = (node.getAttribute("data-chatgpt-search-message-ids") || "").trim();
    if (chatgptIds) return chatgptIds.split(/\s+/)[0];
    const directAttrs = [
      "data-message-id",
      "data-message-uuid",
      "data-turn-id",
      "data-response-id",
      "data-msg-id"
    ];
    for (const attr of directAttrs) {
      const val = (node.getAttribute(attr) || "").trim();
      if (val) return val;
    }
    if (typeof node.querySelector === "function") {
      const inner = node.querySelector(
        "[data-message-id], [data-message-uuid], [data-turn-id], [data-response-id], [data-chatgpt-search-message-ids]"
      );
      if (inner) {
        const innerChatgptIds = (inner.getAttribute("data-chatgpt-search-message-ids") || "").trim();
        if (innerChatgptIds) return innerChatgptIds.split(/\s+/)[0];
        for (const attr of directAttrs) {
          const val = (inner.getAttribute(attr) || "").trim();
          if (val) return val;
        }
      }
    }
    if (typeof node.closest === "function") {
      const parent = node.closest("[data-message-id], [data-message-uuid], [data-turn-id]");
      if (parent) {
        for (const attr of directAttrs) {
          const val = (parent.getAttribute(attr) || "").trim();
          if (val) return val;
        }
      }
    }
    const domId = (node.getAttribute("id") || "").trim();
    if (domId && domId.length >= 6 && /[0-9a-f-]{6,}/i.test(domId)) {
      return domId;
    }
    return "";
  }

  function isPageStreaming(doc = typeof document !== "undefined" ? document : null) {
    if (!doc || typeof doc.querySelector !== "function") return false;
    const streamingSelectors = [
      "button[data-testid='stop-button']",
      "button[aria-label*='Stop generating']",
      "button[aria-label*='Stop streaming']",
      "button[aria-label*='Stop response']",
      "button[aria-label*='停止生成']",
      "button[aria-label*='停止回應']",
      "button[aria-label*='停止回复']",
      ".result-streaming",
      "[data-is-streaming='true']",
      "[data-streaming='true']",
      "ms-run-button[aria-label*='Stop']"
    ];
    for (const sel of streamingSelectors) {
      const el = doc.querySelector(sel);
      if (!el) continue;
      if (typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
      }
      return true;
    }
    return false;
  }

  function extractSidebarIdsByLinkRegex(linkRegex, containerSelectors, doc = typeof document !== "undefined" ? document : null) {
    if (!doc || typeof doc.querySelectorAll !== "function") return [];
    const containers = [];
    for (const sel of containerSelectors || ["nav", "aside", "[role='navigation']"]) {
      doc.querySelectorAll(sel).forEach((el) => containers.push(el));
    }
    const scopes = containers.length > 0 ? containers : [doc];
    const ids = new Set();
    for (const scope of scopes) {
      const links = scope.querySelectorAll("a[href]");
      links.forEach((a) => {
        const href = a.getAttribute("href") || "";
        const m = href.match(linkRegex);
        if (m && m[1]) ids.add(m[1]);
      });
    }
    return Array.from(ids);
  }

  function inspectSidebarState(containerSelectors, doc = typeof document !== "undefined" ? document : null) {
    if (!doc || typeof doc.querySelectorAll !== "function") {
      return { is_collapsed: true, is_filtered: false, sidebar_complete: false };
    }
    const containers = [];
    for (const sel of containerSelectors || ["nav", "aside", "[role='navigation']"]) {
      doc.querySelectorAll(sel).forEach((el) => containers.push(el));
    }
    if (containers.length === 0) {
      return { is_collapsed: true, is_filtered: false, sidebar_complete: false };
    }

    let anyVisible = false;
    let isFiltered = false;
    let hasCollapsedGroups = false;
    let hasMoreBelow = false;

    for (const c of containers) {
      if (c.getAttribute && c.getAttribute("aria-hidden") === "true") continue;
      if (c.hasAttribute && c.hasAttribute("inert")) continue;
      if (typeof c.closest === "function" && c.closest("[inert], [aria-hidden='true']")) continue;
      if (typeof c.getBoundingClientRect === "function") {
        const rect = c.getBoundingClientRect();
        if (rect.width >= 60 && rect.height >= 120) anyVisible = true;
      } else {
        anyVisible = true;
      }

      if (typeof c.querySelectorAll === "function") {
        // Detect active sidebar search/filter input
        const inputs = c.querySelectorAll("input, [role='searchbox']");
        inputs.forEach((inp) => {
          const val = (inp.value || inp.textContent || "").trim();
          if (val.length > 0) isFiltered = true;
        });

        // Detect collapsed sidebar groups/folders
        const collapsed = c.querySelectorAll("[aria-expanded='false']");
        if (collapsed && collapsed.length > 0) {
          hasCollapsedGroups = true;
        }

        // Detect explicit "Load more" / "Show more" buttons
        const buttons = c.querySelectorAll("button, [role='button']");
        buttons.forEach((btn) => {
          const txt = (btn.textContent || btn.getAttribute("aria-label") || "").trim();
          if (/^(show more|load more|more|顯示更多|載入更多|加载更多)$/i.test(txt)) {
            hasMoreBelow = true;
          }
        });

        // Detect scrollable container not scrolled to the bottom (lazy-loaded older chats below)
        const scrollables = [c, ...Array.from(c.querySelectorAll("div")).slice(0, 20)];
        for (const el of scrollables) {
          if (
            typeof el.scrollHeight === "number" &&
            typeof el.clientHeight === "number" &&
            el.scrollHeight > el.clientHeight + 80
          ) {
            const remaining = el.scrollHeight - el.clientHeight - (el.scrollTop || 0);
            if (remaining > 40) {
              hasMoreBelow = true;
            }
          }
        }
      }
    }

    const isCollapsed = !anyVisible;
    const sidebarComplete = !isCollapsed && !isFiltered && !hasCollapsedGroups && !hasMoreBelow;
    return {
      is_collapsed: isCollapsed,
      is_filtered: isFiltered,
      sidebar_complete: sidebarComplete,
    };
  }

  function extractSidebarSnapshot(adapter, doc = typeof document !== "undefined" ? document : null) {
    if (!adapter || typeof adapter.extractSidebarConversationIds !== "function") {
      return { visible_ids: [], is_collapsed: true, is_filtered: false, sidebar_complete: false };
    }
    const selectors = adapter.sidebarSelectors || ["nav", "aside", "[role='navigation']"];
    const state = inspectSidebarState(selectors, doc);
    if (state.is_collapsed || state.is_filtered) {
      return { visible_ids: [], ...state, sidebar_complete: false };
    }
    const visibleIds = adapter.extractSidebarConversationIds(doc) || [];
    return {
      visible_ids: visibleIds,
      ...state,
    };
  }

  const INTERNAL_AI_HOSTS_RE =
    /^(?:chatgpt\.com|chat\.openai\.com|claude\.ai|gemini\.google\.com|aistudio\.google\.com|grok\.com|chat\.deepseek\.com|chat\.qwen\.ai|kimi\.moonshot\.cn|kimi\.com|www\.kimi\.com|kimi\.ai|www\.kimi\.ai|copilot\.microsoft\.com|muse\.ai)$/i;

  function isSafeCitationUrl(raw) {
    if (!raw || typeof raw !== "string") return false;
    try {
      const u = new URL(raw.trim());
      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
      if (INTERNAL_AI_HOSTS_RE.test(u.hostname)) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  function extractCitationsFromNode(node) {
    if (!node || typeof node.querySelectorAll !== "function") return [];
    const seen = new Set();
    const citations = [];
    const selectors = [
      "[data-testid*='citation'] a[href]",
      "[data-testid*='source'] a[href]",
      "[class*='citation'] a[href]",
      "[class*='grounding'] a[href]",
      "[class*='source-chip'] a[href]",
      "[class*='sources'] a[href]",
      "[class*='reference'] a[href]",
      "ms-grounding-sources a[href]",
      "source-footnote a[href]",
      "a[data-testid*='citation'][href]",
      "a[class*='citation'][href]",
      "a[target='_blank'][rel*='noopener'][href]"
    ];
    for (const sel of selectors) {
      const anchors = node.querySelectorAll(sel);
      if (!anchors || !anchors.length) continue;
      anchors.forEach((a) => {
        if (citations.length >= 30) return;
        const href = (a.getAttribute && a.getAttribute("href")) || "";
        if (!isSafeCitationUrl(href)) return;
        try {
          const u = new URL(href.trim());
          if (seen.has(u.href)) return;
          seen.add(u.href);
          const domain = u.hostname.replace(/^www\./i, "");
          const title = (
            (a.getAttribute && (a.getAttribute("title") || a.getAttribute("aria-label"))) ||
            (a.textContent || "")
          )
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 200) || domain;
          citations.push({ url: u.href, title, domain });
        } catch (_) {}
      });
    }
    return citations;
  }

  function extractModelFromNode(node) {
    if (!node || typeof node.getAttribute !== "function") return "";
    const attrs = ["data-message-model-slug", "data-model", "data-model-name", "data-model-slug"];
    for (const attr of attrs) {
      const val = (node.getAttribute(attr) || "").trim();
      if (val) return val.slice(0, 120);
    }
    if (typeof node.querySelector === "function") {
      const inner = node.querySelector(
        "[data-message-model-slug], [data-model], [data-model-name], [data-testid='model-badge']"
      );
      if (inner) {
        for (const attr of attrs) {
          const val = (inner.getAttribute && inner.getAttribute(attr) || "").trim();
          if (val) return val.slice(0, 120);
        }
        const txt = (inner.textContent || "").replace(/\s+/g, " ").trim();
        if (txt && txt.length <= 80) return txt;
      }
    }
    return "";
  }

  function firstCleanText(doc, selectors, maxLen = 120) {
    if (!doc || typeof doc.querySelector !== "function") return "";
    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      if (!el) continue;
      const raw =
        typeof el.value === "string" && el.value.trim()
          ? el.value
          : (el.textContent || (el.getAttribute && el.getAttribute("aria-label")) || "");
      const cleaned = raw.replace(/\s+/g, " ").trim();
      if (cleaned) return cleaned.slice(0, maxLen);
    }
    return "";
  }

  function firstNumericInput(doc, selectors) {
    if (!doc || typeof doc.querySelector !== "function") return undefined;
    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      if (!el) continue;
      const raw =
        typeof el.value === "string" && el.value.trim() !== ""
          ? el.value.trim()
          : ((el.getAttribute && (el.getAttribute("aria-valuenow") || el.getAttribute("value"))) ||
              (el.textContent || "")).trim();
      if (raw !== "" && /^-?\d+(\.\d+)?$/.test(raw)) {
        const num = Number(raw);
        if (Number.isFinite(num)) return num;
      }
    }
    return undefined;
  }

  function extractAiStudioMetadata(doc = typeof document !== "undefined" ? document : null) {
    const out = {
      model_name: "",
      system_prompt: "",
      custom_instructions: "",
      project_name: "",
      model_params: {}
    };
    if (!doc || typeof doc.querySelector !== "function") return out;

    out.model_name = firstCleanText(
      doc,
      [
        "ms-model-selector [class*='model-name']",
        "ms-model-selector button",
        "[data-test-id='model-selector']",
        "[data-testid='model-selector']",
        "button[aria-label*='Model']",
        ".model-selector-button"
      ],
      120
    ).replace(/^(Model|模型)\s*[:：]?\s*/i, "");

    const sysEl = doc.querySelector(
      "ms-system-instructions textarea, textarea[aria-label*='System'], textarea[placeholder*='System instruction'], [data-test-id='system-instructions'] textarea, [data-testid='system-instructions'] textarea"
    );
    if (sysEl) {
      const txt = (typeof sysEl.value === "string" ? sysEl.value : sysEl.textContent || "").trim();
      if (txt) out.system_prompt = txt.slice(0, 12000);
    }

    const temp = firstNumericInput(doc, [
      "input[aria-label*='Temperature']",
      "[data-test-id='temperature-slider'] input",
      "ms-slider[aria-label*='Temperature'] input",
      "input[name='temperature']"
    ]);
    if (temp !== undefined) out.model_params.temperature = temp;

    const topP = firstNumericInput(doc, [
      "input[aria-label*='Top P']",
      "input[aria-label*='Top-P']",
      "[data-test-id='top-p-slider'] input",
      "input[name='topP']"
    ]);
    if (topP !== undefined) out.model_params.top_p = topP;

    const topK = firstNumericInput(doc, [
      "input[aria-label*='Top K']",
      "input[aria-label*='Top-K']",
      "input[name='topK']"
    ]);
    if (topK !== undefined) out.model_params.top_k = topK;

    const maxOut = firstNumericInput(doc, [
      "input[aria-label*='Output length']",
      "input[aria-label*='Max output tokens']",
      "[data-test-id='output-length-input']",
      "input[name='maxOutputTokens']"
    ]);
    if (maxOut !== undefined) out.model_params.max_output_tokens = maxOut;

    const thinkBudget = firstNumericInput(doc, [
      "input[aria-label*='Thinking budget']",
      "[data-test-id='thinking-budget-input']"
    ]);
    if (thinkBudget !== undefined) out.model_params.thinking_budget = thinkBudget;

    return out;
  }

  function extractPlatformMetadata(platform, doc = typeof document !== "undefined" ? document : null) {
    if (platform === "aistudio") return extractAiStudioMetadata(doc);
    const out = {
      model_name: "",
      system_prompt: "",
      custom_instructions: "",
      project_name: "",
      model_params: {}
    };
    if (!doc || typeof doc.querySelector !== "function") return out;

    if (platform === "chatgpt") {
      out.model_name = firstCleanText(doc, [
        "[data-testid='model-switcher-dropdown-button']",
        "[data-testid='model-selector-button']",
        "button[aria-label*='Model selector']"
      ]);
      out.project_name = firstCleanText(doc, [
        "[data-testid='gizmo-title']",
        "[data-testid='project-header']",
        "header a[href*='/g/g-']"
      ], 140);
    } else if (platform === "claude") {
      out.model_name = firstCleanText(doc, [
        "[data-testid='model-selector-dropdown']",
        "button[data-testid*='model-selector']"
      ]);
      out.project_name = firstCleanText(doc, [
        "a[href*='/project/']",
        "[data-testid='project-name']"
      ], 140);
    } else if (platform === "gemini") {
      out.model_name = firstCleanText(doc, [
        "[data-test-id='bard-mode-menu-button']",
        "bard-mode-switcher button"
      ]);
      out.project_name = firstCleanText(doc, [
        "[data-test-id='gem-name']",
        "a[href*='/gem/']"
      ], 140);
    } else {
      out.model_name = firstCleanText(doc, [
        "[data-testid='model-selector']",
        "[class*='model-selector']",
        "[class*='model-name']"
      ]);
    }
    return out;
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
    const platformMsgId = extractPlatformMessageId(node);
    const modelName = extractModelFromNode(node);
    const citations = role === "assistant" ? extractCitationsFromNode(node) : [];
    const msg = {
      role,
      content: markdown,
      attachments
    };
    if (platformMsgId) {
      msg.platform_msg_id = platformMsgId;
    }
    if (modelName) {
      msg.model_name = modelName;
    }
    if (citations.length) {
      msg.citations = citations;
    }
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

  function sanitizeAccountIdentifier(raw) {
    const cleaned = String(raw || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._@-]/g, "_")
      .replace(/^_+|_+$/g, "");
    return cleaned ? cleaned.slice(0, 48) : "";
  }

  /**
   * Read-only detection of currently signed-in Google account from DOM attributes/aria-label or authuser URL param.
   * Supports multi-locale Google UI (zh-Hant, zh-Hans, en, ja) and [data-email] / [data-ogsr-up].
   * Never reads or stores passwords/tokens/cookies.
   */
  function detectGoogleAccountId(urlStr, doc = typeof document !== "undefined" ? document : null) {
    const EMAIL_RE = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/;
    try {
      if (doc && typeof doc.querySelectorAll === "function") {
        // 1) Explicit [data-email] attribute
        const emailNodes = doc.querySelectorAll("[data-email]");
        for (const el of emailNodes) {
          const val = (el.getAttribute && el.getAttribute("data-email")) || "";
          const m = val.match(EMAIL_RE);
          if (m) return sanitizeAccountIdentifier(m[1]) || "default";
        }

        // 2) Multi-locale Google account button / avatar container (aria-label, title, alt, [data-ogsr-up])
        const acctNodes = doc.querySelectorAll(
          [
            "a[aria-label*='@']",
            "button[aria-label*='@']",
            "[data-ogsr-up]",
            "a[aria-label*='Google Account']",
            "button[aria-label*='Google Account']",
            "a[aria-label*='Google 帳戶']",
            "button[aria-label*='Google 帳戶']",
            "a[aria-label*='Google 账号']",
            "button[aria-label*='Google 账号']",
            "a[aria-label*='Google アカウント']",
            "button[aria-label*='Google アカウント']",
            "a[aria-label*='Google']",
            "button[aria-label*='Google']",
            "img[alt*='@']"
          ].join(", ")
        );
        for (const el of acctNodes) {
          const candidates = [
            el.getAttribute && el.getAttribute("aria-label"),
            el.getAttribute && el.getAttribute("title"),
            el.getAttribute && el.getAttribute("alt"),
            el.getAttribute && el.getAttribute("data-ogsr-up"),
            el.textContent && el.textContent.length <= 160 ? el.textContent : ""
          ];
          for (const text of candidates) {
            if (!text) continue;
            const m = String(text).match(EMAIL_RE);
            if (m) return sanitizeAccountIdentifier(m[1]) || "default";
          }
        }
      }
      if (urlStr) {
        const u = new URL(urlStr);
        const authuser = u.searchParams.get("authuser");
        if (authuser !== null && authuser !== "") {
          return sanitizeAccountIdentifier(`google_u${authuser}`) || "default";
        }
        const pathU = u.pathname.match(/\/u\/(\d+)\//);
        if (pathU) {
          return `google_u${pathU[1]}`;
        }
      }
    } catch (_) {}
    return "default";
  }

  /**
   * Read-only account email from DOM aria-label/title/data-email.
   * Grok (Dec 15 2026 probe) puts the signed-in email in the account
   * button's aria-label; Qwen/Claude/Kimi show only the display name.
   */
  function detectDomEmailAccountId(doc = typeof document !== "undefined" ? document : null) {
    const EMAIL_RE = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/;
    try {
      if (!doc || typeof doc.querySelectorAll !== "function") return "default";
      const nodes = doc.querySelectorAll(
        "[data-email], a[aria-label*='@'], button[aria-label*='@'], img[alt*='@']"
      );
      for (const el of nodes) {
        const candidates = [
          el.getAttribute && el.getAttribute("data-email"),
          el.getAttribute && el.getAttribute("aria-label"),
          el.getAttribute && el.getAttribute("title"),
          el.getAttribute && el.getAttribute("alt")
        ];
        for (const text of candidates) {
          if (!text) continue;
          const m = String(text).match(EMAIL_RE);
          if (m) return sanitizeAccountIdentifier(m[1]) || "default";
        }
      }
    } catch (_) {}
    return "default";
  }

  function collectSidebarHistoryItems(platform, doc = typeof document !== "undefined" ? document : null) {
    if (!doc || typeof doc.querySelectorAll !== "function") return [];
    if (platform === "grok") {
      // Grok (Dec 15 2026 probe on grok.com/c/<uuid>): sidebar history
      // items are plain <button>title</button> with no href/id, each
      // immediately followed in document order by an actions button
      // aria-label="<title> 的動作". Nav buttons (新增對話/程式庫/專案/聊天)
      // have no such paired actions button. Like Qwen/Muse, items
      // carry no externalId: batch clicks each title button and
      // resolves the id from the URL after navigation (/c/<uuid>).
      // Key is title + occurrence index.
      const scopes = Array.from(
        doc.querySelectorAll("nav, aside, [class*='sidebar']") || []
      );
      const buttons = [];
      const seenBtn = new Set();
      for (const scope of scopes.length ? scopes : [doc]) {
        for (const btn of Array.from(scope.querySelectorAll("button") || [])) {
          if (seenBtn.has(btn)) continue;
          seenBtn.add(btn);
          buttons.push(btn);
        }
      }
      const items = [];
      const labelCounts = new Map();
      for (let i = 0; i < buttons.length; i++) {
        const aria =
          (buttons[i].getAttribute && buttons[i].getAttribute("aria-label")) || "";
        const m = aria.match(/^(.+?)\s*的動作$/);
        if (!m) continue;
        const label = m[1].replace(/\s+/g, " ").trim().slice(0, 80);
        if (!label) continue;
        // Title button is the nearest preceding button with that text.
        let titleBtn = null;
        for (let j = i - 1; j >= 0 && j >= i - 3; j--) {
          const t = (buttons[j].textContent || "").replace(/\s+/g, " ").trim();
          if (t === label) { titleBtn = buttons[j]; break; }
        }
        if (!titleBtn) continue;
        if (typeof titleBtn.getBoundingClientRect === "function") {
          const rect = titleBtn.getBoundingClientRect();
          if (rect && (rect.width === 0 || rect.height === 0)) continue;
        }
        const occurrence = labelCounts.get(label) || 0;
        labelCounts.set(label, occurrence + 1);
        items.push({
          el: titleBtn,
          label,
          href: "",
          threadId: "",
          externalId: "",
          key: `grok:${label}#${occurrence}`
        });
      }
      return items;
    }
    if (platform === "muse") {
      // Muse (Dec 15 2026 probe): the chat list lives in a dialog opened
      // by [data-testid="hatch-chat-switcher-trigger"]; rows are
      // div[data-testid="hatch-thread-row"][role="button"] with no href
      // or id, textContent = title + relative time ("傳訊給鄭承岡並自我介紹12h",
      // "查看最新 Gmail週日", main chat row "主要聊天室2h"). Like Qwen,
      // items carry no externalId: batch clicks each row and resolves
      // the id from the URL after navigation (/thread/<uuid>, or / for
      // the main chat). Key is title (relative-time suffix stripped,
      // it changes while the batch runs) + occurrence index.
      const rowEls = Array.from(
        doc.querySelectorAll('[data-testid="hatch-thread-row"]') || []
      );
      const items = [];
      const labelCounts = new Map();
      for (const el of rowEls) {
        if (el.getAttribute && el.getAttribute("aria-hidden") === "true") continue;
        if (typeof el.closest === "function" && el.closest("[inert], [aria-hidden='true']")) continue;
        if (typeof el.getBoundingClientRect === "function") {
          const rect = el.getBoundingClientRect();
          if (rect && (rect.width === 0 || rect.height === 0)) continue;
        }
        const raw = (el.textContent || "").replace(/\s+/g, " ").trim();
        const label = raw
          .replace(/(?:\d+[smhd]|\d+\s*(?:分鐘|小時|天|週|個月|年)前?|週[一二三四五六日天]|昨天|今天|剛剛)$/, "")
          .trim()
          .slice(0, 80);
        if (!label) continue;
        const occurrence = labelCounts.get(label) || 0;
        labelCounts.set(label, occurrence + 1);
        items.push({
          el,
          label,
          href: "",
          threadId: "",
          externalId: "",
          key: `muse:${label}#${occurrence}`
        });
      }
      return items;
    }
    const configByPlatform = {
      chatgpt: {
        selectors: [
          "nav a[href*='/c/']",
          "aside a[href*='/c/']",
          "[class*='sidebar'] a[href*='/c/']"
        ],
        idRegex: /\/c\/([a-zA-Z0-9_-]+)/
      },
      claude: {
        selectors: [
          "nav a[href*='/chat/']",
          "aside a[href*='/chat/']",
          "[class*='sidebar'] a[href*='/chat/']"
        ],
        idRegex: /\/chat\/([a-zA-Z0-9_-]+)/
      },
      qwen: {
        selectors: [
          "nav a[href*='/c/']",
          "aside a[href*='/c/']",
          "[class*='sidebar'] a[href*='/c/']",
          "[class*='history'] a[href*='/c/']",
          "[role='navigation'] a[href*='/c/']"
        ],
        idRegex: /\/c\/([a-zA-Z0-9_-]+)/
      },
      kimi: {
        selectors: [
          "nav a[href*='/chat/']",
          "aside a[href*='/chat/']",
          "[class*='sidebar'] a[href*='/chat/']",
          "[data-testid='sidebar'] a[href*='/chat/']",
          "[class*='history'] a[href*='/chat/']",
          "[role='navigation'] a[href*='/chat/']"
        ],
        idRegex: /\/chat\/([a-zA-Z0-9_-]+)/
      }
    };
    const cfg = configByPlatform[platform];
    if (!cfg) return [];

    const nodes = Array.from(doc.querySelectorAll(cfg.selectors.join(", ")));
    const seen = new Set();
    const items = [];
    for (const el of nodes) {
      if (el.getAttribute && el.getAttribute("aria-hidden") === "true") continue;
      if (typeof el.closest === "function" && el.closest("[inert], [aria-hidden='true']")) continue;
      const href = (el.getAttribute && el.getAttribute("href")) || "";
      const m = href.match(cfg.idRegex);
      if (!m || !m[1]) continue;
      const externalId = m[1];
      if (seen.has(externalId)) continue;
      seen.add(externalId);
      const label = (
        (el.textContent || "").replace(/\s+/g, " ").trim() ||
        (el.getAttribute && (el.getAttribute("title") || el.getAttribute("aria-label"))) ||
        `${platform}_${externalId.slice(0, 8)}`
      ).slice(0, 80);
      items.push({
        el,
        label,
        href,
        threadId: externalId,
        externalId,
        key: externalId
      });
    }
    if (items.length > 0 || platform !== "qwen") return items;

    // Qwen (Dec 2026 DOM, live console probe on chat.qwen.ai/c/<id>):
    // sidebar items are <a class="chat-item-drag-link" aria-label="chat-item">
    // WITHOUT href, inside .sidebar-nav__chats; nav/aside count 0 and no
    // a[href*='/c/'] exists anywhere. The conversation id is not in the
    // sidebar DOM at all (only in the main pane's data-chat-id), so items
    // carry no externalId: batch backup clicks each item and resolves the
    // id from the URL after navigation. Key is label + occurrence index
    // (duplicate titles exist, e.g. "New chat" x3) so the live item can be
    // re-found after each navigation.
    const linkEls = Array.from(
      doc.querySelectorAll(".sidebar-nav__chats .chat-item-drag-link, .chat-item-drag-link") || []
    );
    const labelCounts = new Map();
    for (const el of linkEls) {
      if (el.getAttribute && el.getAttribute("aria-hidden") === "true") continue;
      if (typeof el.closest === "function" && el.closest("[inert], [aria-hidden='true']")) continue;
      if (typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        if (rect && (rect.width === 0 || rect.height === 0)) continue;
      }
      const label = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
      if (!label) continue;
      const occurrence = labelCounts.get(label) || 0;
      labelCounts.set(label, occurrence + 1);
      items.push({
        el,
        label,
        href: "",
        threadId: "",
        externalId: "",
        key: `qwen:${label}#${occurrence}`
      });
    }
    return items;
  }

  function inferGoogleAiTitle(urlStr, extractedMessages) {
    let q = "";
    try {
      q = (new URL(urlStr).searchParams.get("q") || "").trim();
    } catch (_) {}
    const docTitle = (typeof document !== "undefined" ? document.title : "")
      .replace(/\s*-\s*Google.*$/i, "")
      .trim();
    const isGenericGoogleTitle = !docTitle || /^google(?:\s*(?:搜尋|搜索|search))?$/i.test(docTitle);
    if (!isGenericGoogleTitle && (!q || q.length > 80)) return docTitle;
    if (q) return q.split("\n")[0].slice(0, 120);
    if (!isGenericGoogleTitle) return docTitle;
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

  /**
   * Item E: Stable Google AI Mode conversation ID.
   * Prefers URL mtid/thread_id/cid or active DOM thread ID attributes (never inactive sidebar items),
   * and otherwise hashes ONLY stable query/first-user-turn text (ignoring volatile ved/mstk/gs_lcrp params).
   */
  function resolveStableGoogleAiId(urlStr, extractedMessages, doc = typeof document !== "undefined" ? document : null) {
    let stableQ = "";
    try {
      const u = new URL(urlStr);
      const explicitThread =
        u.searchParams.get("mtid") || u.searchParams.get("thread_id") || u.searchParams.get("cid") || "";
      if (explicitThread.trim()) {
        return `gai_t_${explicitThread.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}`;
      }
      stableQ = (u.searchParams.get("q") || "").trim().replace(/\s+/g, " ").toLowerCase();
    } catch (_) {}

    if (doc && typeof doc.querySelector === "function") {
      const activeThread = doc.querySelector(
        "[aria-current='true'][data-thread-id], [aria-current='page'][data-thread-id], [aria-selected='true'][data-thread-id], [aria-current='true'][data-aim-thread-id], [aria-current='page'][data-aim-thread-id], [aria-selected='true'][data-aim-thread-id], [aria-current='true'][data-conversation-id], [aria-selected='true'][data-conversation-id]"
      );
      if (activeThread) {
        const tid = (
          activeThread.getAttribute("data-aim-thread-id") ||
          activeThread.getAttribute("data-thread-id") ||
          activeThread.getAttribute("data-conversation-id") ||
          ""
        ).trim();
        if (tid) return `gai_t_${tid.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}`;
      }

      if (typeof doc.querySelectorAll === "function") {
        const candidates = doc.querySelectorAll("[data-aim-thread-id], [data-thread-id], [data-conversation-id]");
        for (const cand of candidates) {
          if (
            typeof cand.closest === "function" &&
            cand.closest(
              "[data-xid='threads-list-root'], #aim-lhs-panel-threads-view-container, [data-xid='aim-threads-view'], [role='navigation'], nav, aside"
            )
          ) {
            continue;
          }
          const tid = (
            (cand.getAttribute &&
              (cand.getAttribute("data-aim-thread-id") ||
                cand.getAttribute("data-thread-id") ||
                cand.getAttribute("data-conversation-id"))) ||
            ""
          ).trim();
          if (tid) return `gai_t_${tid.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}`;
        }
      }
    }

    let firstUser = "";
    if (Array.isArray(extractedMessages)) {
      const uMsg = extractedMessages.find((m) => m && m.role === "user" && (m.content || (m.attachments && m.attachments.length)));
      if (uMsg) {
        firstUser = (uMsg.content || (uMsg.attachments[0] && uMsg.attachments[0].filename) || "")
          .trim()
          .replace(/\s+/g, " ")
          .toLowerCase()
          .slice(0, 160);
      }
    }

    const seed = firstUser || stableQ || inferGoogleAiTitle(urlStr, extractedMessages).toLowerCase();
    return "gai_" + hashStr(seed);
  }

  /**
   * Item 4.4: Stable Google AI Studio conversation ID.
   * Uses real /prompts/<id> when assigned; before assignment (e.g. /prompts/new_chat),
   * never hashes mutable document.title—hashes first user turn text or a per-session draft ID.
   */
  let aiStudioSessionDraftId = "";
  function resolveStableAiStudioId(urlStr, extractedMessages, doc = typeof document !== "undefined" ? document : null) {
    const m = String(urlStr || "").match(/\/(?:apps|(?:app\/)?prompts)\/([a-zA-Z0-9_-]+)/);
    if (m && m[1] && !/^(new_chat|new|create)$/i.test(m[1])) {
      return m[1];
    }

    if (doc && typeof doc.querySelector === "function") {
      const attrNode = doc.querySelector("[data-prompt-id], [data-conversation-id]");
      if (attrNode) {
        const pid = (attrNode.getAttribute("data-prompt-id") || attrNode.getAttribute("data-conversation-id") || "").trim();
        if (pid && !/^(new_chat|new)$/i.test(pid)) {
          return pid.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
        }
      }
      const canonical = doc.querySelector("link[rel='canonical']");
      if (canonical) {
        const href = canonical.getAttribute("href") || "";
        const cm = href.match(/\/(?:apps|(?:app\/)?prompts)\/([a-zA-Z0-9_-]+)/);
        if (cm && cm[1] && !/^(new_chat|new|create)$/i.test(cm[1])) {
          return cm[1];
        }
      }
    }

    if (Array.isArray(extractedMessages)) {
      const firstUser = extractedMessages.find(
        (msg) => msg && msg.role === "user" && (msg.content || (msg.attachments && msg.attachments.length))
      );
      if (firstUser) {
        const seed = (firstUser.content || (firstUser.attachments[0] && firstUser.attachments[0].filename) || "")
          .trim()
          .replace(/\s+/g, " ")
          .toLowerCase()
          .slice(0, 160);
        if (seed) return "aistudio_draft_" + hashStr(seed);
      }
    }

    if (!aiStudioSessionDraftId) {
      aiStudioSessionDraftId = "aistudio_draft_" + hashStr(String(urlStr || "").split("?")[0] + ":" + Date.now());
    }
    return aiStudioSessionDraftId;
  }

  function extractGoogleAiSidebarIds(doc = typeof document !== "undefined" ? document : null) {
    if (!doc || typeof doc.querySelectorAll !== "function") return [];
    const containers = [];
    for (const sel of [
      "[data-xid='threads-list-root']",
      "#aim-lhs-panel-threads-view-container",
      "[data-xid='aim-threads-view']",
      "[aria-label*='AI 模式']",
      "[aria-label*='記錄']",
      "[aria-label*='紀錄']",
      "[aria-label*='History']",
      "nav",
      "aside",
      "[role='navigation']"
    ]) {
      doc.querySelectorAll(sel).forEach((el) => containers.push(el));
    }
    const scopes = containers.length > 0 ? containers : [doc];
    const ids = new Set();

    for (const scope of scopes) {
      scope.querySelectorAll("[data-aim-thread-id], [data-thread-id], [data-conversation-id], a[href*='udm=50']").forEach((el) => {
        if (el.hasAttribute && el.hasAttribute("data-journey-id")) return;
        const tid = (
          (el.getAttribute && (el.getAttribute("data-aim-thread-id") || el.getAttribute("data-thread-id") || el.getAttribute("data-conversation-id"))) ||
          ""
        ).trim();
        if (tid) {
          ids.add(`gai_t_${tid.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}`);
          return;
        }
        const href = (el.getAttribute && el.getAttribute("href")) || "";
        if (href && /[?&]udm=50(?:&|$)/i.test(href) && /[?&](?:q|mtid|thread_id|cid)=/i.test(href)) {
          try {
            const fullUrl = href.startsWith("http") ? href : `https://www.google.com${href.startsWith("/") ? "" : "/"}${href}`;
            ids.add(resolveStableGoogleAiId(fullUrl, null, null));
          } catch (_) {}
        }
      });
    }
    return Array.from(ids);
  }

  /**
   * Google AI Studio "Build" view (/apps/<id>): the classic prompts-page
   * selectors (ms-chat-turn / [data-turn-role]) do not exist there at all.
   * Observed structure (Dec 2026, accessibility tree + visible DOM):
   * - No ms-* custom elements in the light DOM; turns render as bare text
   *   nodes directly under <main>, one h3 heading per model turn
   *   ("Gemini 4 Neon Ran for 43m 38s") followed by its Plan list and
   *   response text.
   * - A user turn is the bare text (plus an attachment button, e.g. a .md
   *   file) between two model turns, or before the first model turn.
   * - Action buttons ("Good response", "Bad response", "View changes",
   *   "Restore to this version", "<n> files") close a model turn.
   * Walk <main> in document order (piercing shadow roots), split turns at
   * those headings / end markers, and build messages directly from text.
   * The list is virtualised (only nearby turns are mounted), so one capture
   * may hold a subset; storage merge keeps turns saved by earlier captures.
   */
  const AI_STUDIO_BUILD_HEADING_RE = /ran for/i;
  const AI_STUDIO_BUILD_END_BUTTON_RE =
    /^(good response|bad response|view changes|restore to this version|\d+\s+files?)$/i;
  const AI_STUDIO_BUILD_FILENAME_RE = /\.[a-z0-9]{1,10}$/i;

  function aiStudioBuildModelName(headingText) {
    const m = String(headingText || "")
      .trim()
      .match(/^(.*?)\s+ran for\s+/i);
    return m ? m[1].trim() : "";
  }

  function collectAiStudioBuildItems(root, out) {
    if (!root) return;
    const children = root.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      if (!node) continue;
      if (node.nodeType === 3) {
        const text = (node.textContent || "").replace(/\s+/g, " ").trim();
        if (text) out.push({ kind: "text", text });
        continue;
      }
      if (node.nodeType !== 1) continue;
      const tag = String(node.tagName || "").toLowerCase();
      if (tag === "script" || tag === "style" || tag === "textarea" || tag === "input" || tag === "select") continue;
      if (tag === "header" || tag === "nav" || tag === "aside" || tag === "footer") continue;
      if (node.getAttribute && node.getAttribute("aria-hidden") === "true") continue;
      if (tag === "h3") {
        const text = (node.textContent || "").replace(/\s+/g, " ").trim();
        if (text && AI_STUDIO_BUILD_HEADING_RE.test(text)) {
          out.push({ kind: "heading", text, model: aiStudioBuildModelName(text) });
        }
        continue;
      }
      if (tag === "button") {
        const text = (node.textContent || "").replace(/\s+/g, " ").trim();
        if (text) out.push({ kind: "button", text });
        continue;
      }
      collectAiStudioBuildItems(node, out);
      if (node.shadowRoot) collectAiStudioBuildItems(node.shadowRoot, out);
    }
  }

  function extractAiStudioBuildMessages(doc = typeof document !== "undefined" ? document : null) {
    if (!doc || typeof doc.querySelector !== "function") return [];
    const root = doc.querySelector("main") || doc.body || null;
    if (!root) return [];
    const items = [];
    collectAiStudioBuildItems(root, items);
    const turns = [];
    let current = null;
    const flush = () => {
      if (current) {
        const content = current.parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
        if (content) {
          const msg = { role: current.role, content };
          if (current.model_name) msg.model_name = current.model_name;
          if (current.attachments.length) msg.attachments = current.attachments;
          turns.push(msg);
        }
      }
      current = null;
    };
    for (const item of items) {
      if (item.kind === "heading") {
        flush();
        current = { role: "assistant", parts: [], model_name: item.model || "", attachments: [] };
        continue;
      }
      if (item.kind === "button") {
        if (AI_STUDIO_BUILD_END_BUTTON_RE.test(item.text)) {
          flush();
          continue;
        }
        if (AI_STUDIO_BUILD_FILENAME_RE.test(item.text)) {
          if (!current) current = { role: "user", parts: [], model_name: "", attachments: [] };
          current.attachments.push({
            kind: "file",
            filename: item.text,
            file_type: "",
            original_url: "",
            preview_url: "",
            alt: item.text
          });
          continue;
        }
        continue;
      }
      if (!current) current = { role: "user", parts: [], model_name: "", attachments: [] };
      current.parts.push(item.text);
    }
    flush();
    return turns;
  }

  /**
   * Muse (muse.ai) live conversation extraction.
   * Observed structure (Dec 2026 live console probes, main chat on
   * muse.ai/ and side chats on /thread/<uuid>):
   * - No shadow DOM hiding turns, no iframes, no message data-testid /
   *   data-message-id / data-turn-id, no <article> turns.
   * - Messages are direct children of the [role="log"] container
   *   (<div class="flex flex-col gap-2"> each), plus date dividers
   *   (<div class="pt-10 pb-4 text-center"> / "py-4 text-center").
   * - Each message renders in ONE of two forms depending on the
   *   virtualised viewport window:
   *   a) sr-only form: empty div.opacity-0 plus
   *      span.sr-only.whitespace-pre holding the full text prefixed
   *      "用戶訊息：" / "助理訊息：" (English: "User message:" /
   *      "Assistant message:"). domToMd skips sr-only subtrees, so
   *      these convert to "" — taking only prefix turns (the original
   *      adapter) failed side chats with
   *      no_messages_or_attachments_found, and silently dropped
   *      whichever main-chat turns were in visible form.
   *   b) visible form: div.opacity-100 wrapping the bubble; user
   *      bubbles are right-aligned (group/msg ... ms-auto items-end)
   *      and their text starts with "你：", assistant bubbles have no
   *      label. Attachment cards are their own log child.
   * - So extraction walks ALL log children in order: prefix turns use
   *   the sr-only text (plain text), visible bubbles go through
   *   domToMd (Markdown / images / file cards), date dividers and
   *   empty placeholders are skipped, and an adjacent visible+sr-only
   *   pair with identical role+content is de-duplicated in case both
   *   forms of one message are ever rendered together.
   * - document.title is generic ("聊天室 — Muse"), so the title comes
   *   from the first user turn instead.
   * - Content may contain [[hatch_widget:...]] UI tokens; strip them.
   * - No per-turn timestamps in the DOM; capture time is used.
   */
  const MUSE_TURN_PREFIX_RE = /^(用戶訊息|助理訊息|User message|Assistant message)[:：]\s*/;
  const MUSE_VISIBLE_USER_RE = /^(你|You)[:：]\s*/;
  const MUSE_WIDGET_RE = /\[\[hatch_widget:[^\]]+\]\]/g;

  function extractMuseMessages(domToMd, doc = typeof document !== "undefined" ? document : null) {
    if (!doc || typeof doc.querySelector !== "function") return [];
    const log = doc.querySelector('[role="log"]');
    if (!log) return [];
    const cleanMuseText = (raw) =>
      String(raw || "")
        .replace(MUSE_WIDGET_RE, "")
        .replace(MUSE_TURN_PREFIX_RE, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    const messages = [];
    let lastForm = "";
    for (const el of Array.from(log.children || [])) {
      const t = (el.textContent || "").trim();
      const cls = typeof el.className === "string" ? el.className : "";
      if (/\btext-center\b/.test(cls)) continue; // date divider
      const prefixMatch = t.match(/^(用戶訊息|助理訊息|User message|Assistant message)[:：]/);
      let role;
      let form;
      if (prefixMatch) {
        form = "sr";
        role = /^(用戶訊息|User message)$/.test(prefixMatch[1]) ? "user" : "assistant";
      } else {
        form = "visible";
        const html = typeof el.innerHTML === "string" ? el.innerHTML : "";
        role =
          MUSE_VISIBLE_USER_RE.test(t) || html.includes("ms-auto") ? "user" : "assistant";
      }
      const msg = buildMessageFromNode(el, role, domToMd);
      let content = cleanMuseText(msg ? msg.content : "");
      if (form === "visible") content = content.replace(MUSE_VISIBLE_USER_RE, "").trim();
      const attachments = (msg && msg.attachments) || [];
      if (!content && !attachments.length) {
        // sr-only form (domToMd skips it) or a visible bubble domToMd
        // could not convert: fall back to the plain text.
        const srEl =
          el.querySelector && typeof el.querySelector === "function"
            ? el.querySelector(".sr-only")
            : null;
        content = cleanMuseText(srEl ? srEl.textContent : t).replace(
          MUSE_VISIBLE_USER_RE,
          ""
        ).trim();
      }
      if (!content && !attachments.length) continue;
      const prev = messages[messages.length - 1];
      if (
        prev &&
        lastForm &&
        lastForm !== form &&
        prev.role === role &&
        prev.content === content &&
        !(prev.attachments && prev.attachments.length) &&
        !attachments.length
      ) {
        continue; // same message rendered in both forms
      }
      const out = { ...(msg || { role, attachments }), role, content, attachments };
      if (out.role === "assistant" && !out.model_name) out.model_name = "Muse";
      messages.push(out);
      lastForm = form;
    }
    return messages;
  }

  /**
   * ChatGPT live conversation extraction.
   * Observed structure (Dec 2026, live console probe on chatgpt.com/c/<id>):
   * - The old markers are gone: [data-message-author-role], <article>,
   *   [data-testid^='conversation-turn'], [data-turn], [data-message-id],
   *   main section and [role='log'] all count 0.
   * - Each message has an sr-only <h4 data-conversation-role="user|assistant">
   *   ("你說：" / "ChatGPT 說："). The heading's parent element holds exactly
   *   that one message: user parent = heading + user text; assistant text
   *   parent = div[data-final-response] with heading + reply (and
   *   data-chatgpt-search-message-ids); assistant image parent = heading +
   *   generated-image button. Verified by text lengths: user parent +
   *   assistant parent = the pair container's text length.
   * - [data-talvt-turn-state] wraps a user+assistant PAIR, not one message,
   *   so it must not be used as the message node.
   * - Generated images are <button><img alt="產生的圖片 1"></button>;
   *   dom_to_markdown extracts content images out of buttons.
   * Old selectors are tried first for older DOMs still in the wild.
   */
  const CHATGPT_HEADING_PREFIX_RE =
    /^(?:#{1,6}\s*)?(?:你說|ChatGPT 說|You said|ChatGPT said)[:：]?\s*\n+/;
  const CHATGPT_SPEAKER_LABEL_RE = /^(?:你|ChatGPT|You)\s*\n+/;

  function extractChatGptMessages(domToMd, doc = typeof document !== "undefined" ? document : null) {
    if (!doc || typeof doc.querySelectorAll !== "function") return [];
    const legacySelectors = ["[data-message-author-role]", "article[data-testid^='conversation-turn']"];
    for (const sel of legacySelectors) {
      const nodes = Array.from(doc.querySelectorAll(sel) || []);
      if (nodes.length > 0) {
        return extractAlternating(nodes, (el, idx) => {
          const attr = el.getAttribute("data-message-author-role");
          if (attr) return attr === "user" ? "user" : "assistant";
          const inner = el.querySelector ? el.querySelector("[data-message-author-role]") : null;
          if (inner) return inner.getAttribute("data-message-author-role") === "user" ? "user" : "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
        }, domToMd);
      }
    }
    const headings = Array.from(doc.querySelectorAll("[data-conversation-role]") || []).filter((h) => {
      const role = (h.getAttribute("data-conversation-role") || "").toLowerCase();
      return role === "user" || role === "assistant";
    });
    const seenNodes = new Set();
    const messages = [];
    for (const heading of headings) {
      const role = heading.getAttribute("data-conversation-role").toLowerCase();
      const node = heading.parentElement || heading;
      if (seenNodes.has(node)) continue;
      seenNodes.add(node);
      const msg = buildMessageFromNode(node, role, domToMd);
      if (!msg) continue;
      // sr-only heading / speaker labels are skipped by dom_to_markdown;
      // strip them here too in case they reach the markdown as text.
      msg.content = (msg.content || "")
        .replace(CHATGPT_HEADING_PREFIX_RE, "")
        .replace(CHATGPT_SPEAKER_LABEL_RE, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (msg.content || (msg.attachments && msg.attachments.length > 0)) messages.push(msg);
    }
    return messages;
  }

  /**
   * Grok live conversation extraction.
   * Observed structure (Dec 2026, live console probe on grok.com):
   * - Legacy markers are gone: [data-testid='message-bubble'] and
   *   main [class*='message'] both count 0.
   * - Turns are [data-testid='user-message'] / [data-testid='assistant-message']
   *   in document order. Each starts with an <h2> speaker heading
   *   ("您" / "Grok"); assistant turns then have a conversation-trace-slot
   *   thought label ("思考了54 秒" / "24 秒 後停止", thought content itself
   *   is collapsed and not in the DOM), the response body, and a footer
   *   section. User turns end with user-message-actions ("2 / 2" branch
   *   pagination). dom_to_markdown skips the trace/actions chrome; the
   *   heading and any leftover thought label are stripped here.
   * - A stopped assistant turn may have no response body at all; after
   *   stripping it is empty and dropped.
   */
  const GROK_HEADING_PREFIX_RE = /^(?:#{1,6}\s*)?(?:Grok|您|You)(?:\s*\n+|\s*$)/;
  const GROK_THOUGHT_LABEL_RE =
    /^(?:思考了\s*\d+\s*秒|\d+\s*秒\s*後停止|Thought for\s+\d+\s*(?:s|seconds?)|Stopped after\s+\d+\s*(?:s|seconds?))(?:\s*\n+|\s*$)/i;
  const GROK_PAGINATION_SUFFIX_RE = /\n+\d+\s*\/\s*\d+\s*$/;

  function extractGrokMessages(domToMd, doc = typeof document !== "undefined" ? document : null) {
    if (!doc || typeof doc.querySelectorAll !== "function") return [];
    const legacy = Array.from(doc.querySelectorAll("[data-testid='message-bubble'], .message-bubble") || []);
    if (legacy.length > 0) {
      return extractAlternating(legacy, (el, idx) => {
        const cls = ((el.className || "") + " " + (el.getAttribute("data-role") || "")).toLowerCase();
        if (cls.includes("user") || cls.includes("human") || cls.includes("items-end")) return "user";
        if (cls.includes("assistant") || cls.includes("grok") || cls.includes("items-start")) return "assistant";
        return idx % 2 === 0 ? "user" : "assistant";
      }, domToMd);
    }
    const nodes = Array.from(
      doc.querySelectorAll("[data-testid='user-message'], [data-testid='assistant-message']") || []
    );
    const messages = [];
    for (const node of nodes) {
      const role = node.getAttribute("data-testid") === "user-message" ? "user" : "assistant";
      const msg = buildMessageFromNode(node, role, domToMd);
      if (!msg) continue;
      msg.content = (msg.content || "")
        .replace(GROK_HEADING_PREFIX_RE, "")
        .replace(GROK_THOUGHT_LABEL_RE, "")
        .replace(GROK_PAGINATION_SUFFIX_RE, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (msg.content || (msg.attachments && msg.attachments.length > 0)) messages.push(msg);
    }
    return messages;
  }

  /**
   * Kimi live conversation extraction.
   * Observed structure (Dec 2026, live console probe on www.kimi.ai/chat/<id>):
   * - Turns are .chat-content-item.chat-content-item-user / -assistant.
   * - Inside each item, .segment.segment-user / .segment-assistant holds the
   *   full message text (same length as the item), followed by action rows
   *   (.segment-user-action-row / .segment-user-actions /
   *   .segment-assistant-actions, text like "編輯 複製 分享").
   *   Substring selectors like [class*='segment-user'] match the segment
   *   AND both action rows, so combining item+segment selectors (the old
   *   code) duplicates every message. Extract items only; fall back to
   *   exact-token segment elements when no items exist.
   * - kimi.ai / www.kimi.ai must be in the manifest host permissions and
   *   content script matches, or the extension never injects there.
   */
  function extractKimiMessages(domToMd, doc = typeof document !== "undefined" ? document : null) {
    if (!doc || typeof doc.querySelectorAll !== "function") return [];
    const items = Array.from(doc.querySelectorAll(".chat-content-item") || []);
    if (items.length > 0) {
      return extractAlternating(items, (el, idx) => {
        const cls = typeof el.className === "string" ? el.className : "";
        if (cls.includes("chat-content-item-user")) return "user";
        if (cls.includes("chat-content-item-assistant")) return "assistant";
        return idx % 2 === 0 ? "user" : "assistant";
      }, domToMd);
    }
    const segments = Array.from(doc.querySelectorAll(".segment-user, .segment-assistant") || []).filter((el) => {
      const tokens = (typeof el.className === "string" ? el.className : "").split(/\s+/);
      return tokens.includes("segment") && (tokens.includes("segment-user") || tokens.includes("segment-assistant"));
    });
    if (segments.length > 0) {
      return extractAlternating(segments, (el) => {
        const tokens = (typeof el.className === "string" ? el.className : "").split(/\s+/);
        return tokens.includes("segment-user") ? "user" : "assistant";
      }, domToMd);
    }
    const nodes = Array.from(doc.querySelectorAll("main [class*='message']") || []);
    return extractAlternating(nodes, (el, idx) => {
      const cls = (typeof el.className === "string" ? el.className : "").toLowerCase();
      if (cls.includes("user")) return "user";
      if (cls.includes("assistant") || cls.includes("kimi")) return "assistant";
      return idx % 2 === 0 ? "user" : "assistant";
    }, domToMd);
  }

  const ADAPTERS = [
    {
      platform: "chatgpt",
      label: "ChatGPT",
      supportsBatchSidebarBackup: true,
      match: (url) => /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/c\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "chatgpt_" + hashStr(url + document.title);
      },
      getTitle: () => (document.title || "ChatGPT").replace(/\s*[-|]\s*ChatGPT$/i, "").trim() || "ChatGPT Conversation",
      extractSidebarConversationIds: () => extractSidebarIdsByLinkRegex(/\/c\/([a-zA-Z0-9_-]+)/, ["nav", "aside"]),
      extractMessages: (domToMd) => extractChatGptMessages(domToMd)
    },
    {
      platform: "claude",
      label: "Claude",
      supportsBatchSidebarBackup: true,
      match: (url) => /^https:\/\/claude\.ai\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/chat\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "claude_" + hashStr(url);
      },
      getTitle: () => (document.title || "Claude").replace(/\s*[-|]\s*Claude$/i, "").trim() || "Claude Conversation",
      extractSidebarConversationIds: () => extractSidebarIdsByLinkRegex(/\/chat\/([a-zA-Z0-9_-]+)/, ["nav", "aside"]),
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "[data-testid='user-message'], [data-testid='assistant-message'], .font-claude-message, [data-testid='chat-message-content']",
          "main [class*='Message'], main article"
        ]);
        return extractAlternating(nodes, (el, idx) => {
          if (el.matches("[data-testid='user-message']")) return "user";
          if (el.matches("[data-testid='assistant-message']")) return "assistant";
          if ((el.className || "").includes("user")) return "user";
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
      extractSidebarConversationIds: () => extractSidebarIdsByLinkRegex(/\/app\/([a-zA-Z0-9_-]+)/, ["nav", "aside", "bard-sidenav"]),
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
      platform: "aistudio",
      label: "Google AI Studio",
      match: (url) => /^https:\/\/aistudio\.google\.com\//i.test(url),
      getAccountId: (url) => detectGoogleAccountId(url),
      getConversationId: (url, extractedMessages) => resolveStableAiStudioId(url, extractedMessages),
      getTitle: () => (document.title || "Google AI Studio").replace(/\s*[-|]\s*Google AI Studio$/i, "").trim() || "AI Studio Prompt",
      sidebarSelectors: ["nav", "aside", "ms-prompt-history"],
      extractSidebarConversationIds: (doc) =>
        extractSidebarIdsByLinkRegex(/\/(?:apps|(?:app\/)?prompts)\/([a-zA-Z0-9_-]+)/, ["nav", "aside", "ms-prompt-history"], doc)
          .filter((id) => !/^(new_chat|new|create)$/i.test(id)),
      extractMessages: (domToMd) => {
        const nodes = queryFirst([
          "ms-chat-turn",
          "[data-turn-role]",
          ".chat-turn-container"
        ]);
        if (nodes.length > 0) {
          return extractAlternating(nodes, (el, idx) => {
          const attrRole = (el.getAttribute("data-turn-role") || "").toLowerCase();
          if (attrRole === "user") return "user";
          if (attrRole === "model" || attrRole === "assistant") return "assistant";
          if (el.querySelector && el.querySelector("[data-turn-role='User'], .user-prompt-container")) {
            return "user";
          }
          if (el.querySelector && el.querySelector("[data-turn-role='Model'], .model-prompt-container")) {
            return "assistant";
          }
          const cls = (typeof el.className === "string" ? el.className : "").toLowerCase();
          if (cls.includes("user")) return "user";
          if (cls.includes("model") || cls.includes("assistant")) return "assistant";
          return idx % 2 === 0 ? "user" : "assistant";
          }, domToMd);
        }
        // Build view (/apps/<id>) has no ms-chat-turn elements at all:
        // fall back to the h3-delimited <main> walk.
        const href = typeof location !== "undefined" ? String(location.href || "") : "";
        if (/\/apps\//i.test(href)) {
          return extractAiStudioBuildMessages(document);
        }
        return [];
      }
    },
    {
      platform: "google_ai",
      label: "Google AI Mode",
      supportsBatchSidebarBackup: true,
      match: (url) => /^https:\/\/www\.google\.com\/search/i.test(url) && /[?&]udm=50(?:&|$)/i.test(url),
      getAccountId: (url) => detectGoogleAccountId(url),
      getConversationId: (url, extractedMessages) => resolveStableGoogleAiId(url, extractedMessages),
      getTitle: (extractedMessages) => inferGoogleAiTitle(location.href, extractedMessages),
      sidebarSelectors: [
        "[data-xid='threads-list-root']",
        "#aim-lhs-panel-threads-view-container",
        "[role='navigation'][aria-label*='AI']",
        "aside",
        "[aria-label*='History']",
        "[aria-label*='紀錄']",
        "[aria-label*='記錄']"
      ],
      extractSidebarConversationIds: (doc) => extractGoogleAiSidebarIds(doc),
      extractMessages: (domToMd) => {
        const turnNodes = queryFirst([
          "[data-attrid='aim_turn'], [data-scope-id='turn'], [data-aim-turn]"
        ]);
        if (turnNodes.length >= 1) {
          const splitMsgs = [];
          turnNodes.forEach((turnEl, idx) => {
            const aimcEls = turnEl.querySelectorAll
              ? Array.from(turnEl.querySelectorAll("[data-subtree='aimc']"))
              : [];
            if (aimcEls.length > 0) {
              const userNodes = [];
              const explicitUser = turnEl.querySelectorAll
                ? Array.from(turnEl.querySelectorAll("[data-aim-user-turn], [data-rfsp]"))
                : [];
              if (explicitUser.length > 0) {
                for (const u of explicitUser) {
                  if (!u.closest || !u.closest("[data-subtree='aimc']")) {
                    userNodes.push(u);
                  }
                }
              } else if (turnEl.children) {
                for (const ch of Array.from(turnEl.children)) {
                  const isAimc =
                    (ch.getAttribute && ch.getAttribute("data-subtree") === "aimc") ||
                    (ch.querySelector && ch.querySelector("[data-subtree='aimc']"));
                  if (!isAimc) userNodes.push(ch);
                }
              }
              for (const uNode of userNodes) {
                const uMsg = buildMessageFromNode(uNode, "user", domToMd);
                if (uMsg) splitMsgs.push(uMsg);
              }
              for (const aNode of aimcEls) {
                if (
                  aNode.parentElement &&
                  aNode.parentElement.closest &&
                  aNode.parentElement.closest("[data-subtree='aimc']")
                ) {
                  continue;
                }
                const aMsg = buildMessageFromNode(aNode, "assistant", domToMd);
                if (aMsg) splitMsgs.push(aMsg);
              }
              return;
            }
            const attrRole = (turnEl.getAttribute("data-role") || turnEl.getAttribute("data-turn-role") || "").toLowerCase();
            let role = idx % 2 === 0 ? "user" : "assistant";
            if (attrRole === "user" || turnEl.hasAttribute("data-aim-user-turn")) role = "user";
            else if (attrRole === "assistant" || attrRole === "model" || turnEl.hasAttribute("data-aim-model-turn")) role = "assistant";
            else {
              const cls = (typeof turnEl.className === "string" ? turnEl.className : "").toLowerCase();
              if (cls.includes("user") || cls.includes("query")) role = "user";
              else if (cls.includes("model") || cls.includes("response") || cls.includes("answer")) role = "assistant";
            }
            const msg = buildMessageFromNode(turnEl, role, domToMd);
            if (msg) splitMsgs.push(msg);
          });
          if (splitMsgs.length > 0) return splitMsgs;
        }

        const explicitTurnNodes = queryFirst([
          "[data-aim-user-turn], [data-aim-model-turn]"
        ]);
        if (explicitTurnNodes.length >= 1) {
          const extracted = extractAlternating(explicitTurnNodes, (el, idx) => {
            if (el.hasAttribute("data-aim-user-turn")) return "user";
            if (el.hasAttribute("data-aim-model-turn")) return "assistant";
            return idx % 2 === 0 ? "user" : "assistant";
          }, domToMd);
          if (extracted.length > 0) return extracted;
        }

        let hasConversationSignal = false;
        try {
          const sp = new URL(location.href).searchParams;
          if ((sp.get("q") || "").trim() || (sp.get("mtid") || "").trim() || (sp.get("thread_id") || "").trim()) {
            hasConversationSignal = true;
          }
        } catch (_) {}
        if (!hasConversationSignal && document.querySelector("[data-aim-query], [data-subtree='aimc'], [data-scope-id='turn']")) {
          hasConversationSignal = true;
        }
        if (!hasConversationSignal) {
          return [];
        }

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
      supportsBatchSidebarBackup: true,
      match: (url) => /^https:\/\/(grok\.com|x\.com\/i\/grok)/i.test(url),
      getAccountId: () => detectDomEmailAccountId(),
      getConversationId: (url) => {
        const m =
          url.match(/\/chat\/([a-zA-Z0-9_-]+)/) ||
          url.match(/\/c\/([a-zA-Z0-9_-]+)/) ||
          url.match(/conversation=([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "grok_" + hashStr(url);
      },
      getTitle: () => (document.title || "Grok").replace(/\s*[-|/]\s*Grok$/i, "").trim() || "Grok Conversation",
      extractSidebarConversationIds: () => extractSidebarIdsByLinkRegex(/\/chat\/([a-zA-Z0-9_-]+)/, ["nav", "aside"]),
      extractMessages: (domToMd) => extractGrokMessages(domToMd)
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
      extractSidebarConversationIds: () => extractSidebarIdsByLinkRegex(/\/s\/([a-zA-Z0-9_-]+)/, ["nav", "aside"]),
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
      supportsBatchSidebarBackup: true,
      match: (url) => /^https:\/\/(chat\.qwen\.ai|tongyi\.aliyun\.com|qianwen\.aliyun\.com)\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/c\/([a-zA-Z0-9_-]+)/) || url.match(/sessionId=([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "qwen_" + hashStr(url);
      },
      getTitle: () => (document.title || "Qwen").replace(/\s*[-|]\s*(Qwen|通義千問|通义千问)$/i, "").trim() || "Qwen Conversation",
      extractSidebarConversationIds: () => extractSidebarIdsByLinkRegex(/\/c\/([a-zA-Z0-9_-]+)/, ["nav", "aside"]),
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
      supportsBatchSidebarBackup: true,
      // Dec 15 2026 probes: no email in DOM (user menu shows display
      // name only) and no JSON account endpoint visible in resource
      // timing. localStorage msh_user_id is a stable 20-char account
      // id; use it as the account identifier (not an email).
      getAccountId: () => {
        try {
          const raw =
            typeof localStorage !== "undefined"
              ? localStorage.getItem("msh_user_id") || ""
              : "";
          return sanitizeAccountIdentifier(raw) || "default";
        } catch (_) {
          return "default";
        }
      },
      match: (url) => /^https:\/\/(kimi\.moonshot\.cn|(?:www\.)?kimi\.(?:com|ai))\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/chat\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : "kimi_" + hashStr(url);
      },
      getTitle: () => (document.title || "Kimi").replace(/\s*[-|]\s*Kimi.*$/i, "").trim() || "Kimi Conversation",
      extractSidebarConversationIds: () =>
        extractSidebarIdsByLinkRegex(/\/chat\/([a-zA-Z0-9_-]+)/, ["nav", "aside", "[class*='sidebar']", "[data-testid='sidebar']"]),
      extractMessages: (domToMd) => extractKimiMessages(domToMd)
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
      extractSidebarConversationIds: () => extractSidebarIdsByLinkRegex(/\/chats\/([a-zA-Z0-9_-]+)/, ["nav", "aside"]),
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
    },
    {
      platform: "muse",
      label: "Muse",
      match: (url) => /^https:\/\/muse\.ai\//i.test(url),
      getConversationId: (url) => {
        const m = url.match(/\/thread\/([a-zA-Z0-9_-]+)/);
        if (m) return m[1];
        // Main chat lives on muse.ai/ (sometimes with query params such
        // as ?activation_view=setup); hash origin+path only so the id
        // stays stable across query-string variants.
        try {
          const u = new URL(url);
          return "muse_" + hashStr(u.origin + u.pathname);
        } catch (_) {
          return "muse_" + hashStr(url);
        }
      },
      getTitle: (extractedMessages) => {
        const firstUser = (extractedMessages || []).find(
          (m) => m && m.role === "user" && (m.content || "").trim()
        );
        if (firstUser) {
          const line = firstUser.content.trim().split(/\r?\n/)[0].trim();
          if (line) return line.slice(0, 60);
        }
        return "Muse Conversation";
      },
      supportsBatchSidebarBackup: true,
      sidebarSelectors: ["nav", "aside"],
      extractSidebarConversationIds: (doc) =>
        extractSidebarIdsByLinkRegex(/\/thread\/([a-zA-Z0-9_-]+)/, ["nav", "aside"], doc),
      extractMessages: (domToMd) => extractMuseMessages(domToMd)
    }
  ];

  function getAdapterForUrl(url) {
    return ADAPTERS.find(a => a.match(url)) || null;
  }

  const exported = {
    ADAPTERS,
    getAdapterForUrl,
    detectGoogleAccountId,
    sanitizeAccountIdentifier,
    collectSidebarHistoryItems,
    inferGoogleAiTitle,
    resolveStableGoogleAiId,
    resolveStableAiStudioId,
    extractGoogleAiSidebarIds,
    inspectSidebarState,
    extractSidebarSnapshot,
    buildMessageFromNode,
    extractPlatformMessageId,
    extractCitationsFromNode,
    extractModelFromNode,
    extractAiStudioMetadata,
    extractAiStudioBuildMessages,
    extractMuseMessages,
    detectDomEmailAccountId,
    extractChatGptMessages,
    extractGrokMessages,
    extractKimiMessages,
    extractPlatformMetadata,
    isPageStreaming
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  } else {
    root.AIArchiveAdapters = exported;
  }
})(typeof window !== "undefined" ? window : globalThis);
