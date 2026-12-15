/**
 * Passive Main-World Fetch & XHR Observer (read-only):
 * Extracts exact server-side message creation timestamps across all 10 Web AI platforms:
 * - JSON history endpoints (ChatGPT, Claude, DeepSeek, Qwen, Grok, Kimi, Copilot)
 * - SSE / streaming send responses (text/event-stream, ndjson) for newly sent & generated turns
 * - Outgoing chat-send POST request timestamps (exact user send time)
 * - XHR & Fetch Google batchexecute / RPC frames (Gemini, Google AI Studio, Google AI Mode)
 * Relays { id, text_hint, role, created_at } pairs to content_core.js via window.postMessage.
 * Never reads or forwards auth headers, cookies, or credentials.
 */
(function (root) {
  "use strict";

  const INTERESTING_URL_RE =
    /(\/backend-api\/conversation|\/chat_conversations|\/completion|\/api\/v0\/chat\/|\/api\/v1\/chats|\/rest\/app-chat\/|\/batchexecute|\/\$rpc\/|MakerSuiteService|\/api\/chat\/|\/c\/api\/conversations|\/conversations\/|\/messages)/i;

  const ACCOUNT_URL_RE =
    /(\/backend-api\/me(?:\?|$)|\/api\/auth\/session(?:\?|$)|\/api\/auth\/check(?:\?|$)|\/api\/v0\/users\/current|\/api\/v1\/users\/me|\/api\/v[12]\/auths\/?(?:\?|$)|\/api\/v2\/users\/status(?:\?|$)|\/api\/bootstrap\/[^/]+\/current_user_access(?:\?|$)|\/api\/organizations(?:\/[0-9a-f-]{36})?(?:\?|$)|\/api\/session(?:\?|$)|\/api\/user(?:\?|$|\/info|\/profile)|\/rest\/app-chat\/user|\/userinfo(?:\?|$))/i;

  const SEND_URL_RE =
    /(\/backend-api\/conversation$|\/backend-api\/f\/conversation|\/completion$|\/api\/v0\/chat\/completion|\/api\/v1\/chats\/.*\/completions|\/rest\/app-chat\/conversations\/.*\/responses|\/api\/chat\/.*\/completion|GenerateContent|StreamGenerateContent)/i;

  function toIso(val) {
    if (val === null || val === undefined || val === "") return "";
    if (Array.isArray(val) && val.length >= 1 && typeof val[0] === "number" && val[0] > 1_500_000_000 && val[0] < 4_500_000_000) {
      return toIso(val[0]);
    }
    if (typeof val === "number" && Number.isFinite(val) && val > 1_500_000_000) {
      const ms = val > 1e12 ? val : val * 1000;
      if (ms < 1_500_000_000_000 || ms > 4_500_000_000_000) return "";
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? "" : d.toISOString().replace(/\.\d{3}Z$/, "Z");
    }
    const s = String(val).trim();
    if (/^\d{10,13}(\.\d+)?$/.test(s)) {
      return toIso(Number(s));
    }
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
      const ms = Date.parse(s);
      if (!Number.isNaN(ms)) {
        return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
      }
    }
    return "";
  }

  function normalizeTextHint(raw) {
    if (!raw) return "";
    if (typeof raw === "string") {
      return raw.replace(/\s+/g, " ").trim().slice(0, 80);
    }
    if (Array.isArray(raw)) {
      const joined = raw
        .map((p) => (typeof p === "string" ? p : p && typeof p.text === "string" ? p.text : ""))
        .filter(Boolean)
        .join(" ");
      return joined.replace(/\s+/g, " ").trim().slice(0, 80);
    }
    if (typeof raw === "object") {
      if (Array.isArray(raw.parts)) return normalizeTextHint(raw.parts);
      if (typeof raw.text === "string") return normalizeTextHint(raw.text);
      if (typeof raw.content === "string") return normalizeTextHint(raw.content);
    }
    return "";
  }

  function pushEntry(out, seen, id, createdAt, textHint, role) {
    const cleanId = String(id || "").trim();
    const cleanHint = normalizeTextHint(textHint);
    const iso = toIso(createdAt);
    if (!iso || (!cleanId && !cleanHint)) return;
    const dedup = `${cleanId}|${cleanHint}|${iso}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    const entry = { created_at: iso };
    if (cleanId) entry.id = cleanId;
    if (cleanHint) entry.text_hint = cleanHint;
    if (role) entry.role = String(role).toLowerCase();
    out.push(entry);
  }

  function extractEntriesFromJson(data, out = [], seen = new Set()) {
    if (!data || typeof data !== "object") return out;

    // 1) ChatGPT / DeepSeek v2 mapping
    if (data.mapping && typeof data.mapping === "object") {
      for (const [nodeId, node] of Object.entries(data.mapping)) {
        if (!node || typeof node !== "object") continue;
        const msg = node.message;
        if (!msg || typeof msg !== "object") continue;
        const id = msg.id || nodeId;
        const role = msg.author && msg.author.role ? msg.author.role : msg.role;
        pushEntry(out, seen, id, msg.create_time || msg.inserted_at || msg.created_at, msg.content, role);
      }
    }

    // 2) Single message envelope (common in ChatGPT SSE frames & Claude message_start)
    const directMsg =
      (data.message && typeof data.message === "object" && data.message) ||
      (data.v && data.v.message && typeof data.v.message === "object" && data.v.message) ||
      (data.chat_message && typeof data.chat_message === "object" && data.chat_message) ||
      null;
    if (directMsg) {
      const id = directMsg.id || directMsg.uuid || directMsg.message_id || "";
      const role =
        (directMsg.author && directMsg.author.role) ||
        directMsg.sender ||
        directMsg.role ||
        "";
      pushEntry(
        out,
        seen,
        id,
        directMsg.create_time || directMsg.created_at || directMsg.inserted_at || directMsg.timestamp,
        directMsg.content || directMsg.text,
        role
      );
    }

    // 3) Claude: { chat_messages: [...] }
    if (Array.isArray(data.chat_messages)) {
      for (const m of data.chat_messages) {
        if (!m || typeof m !== "object") continue;
        pushEntry(
          out,
          seen,
          m.uuid || m.id,
          m.created_at || m.updated_at,
          m.text || m.content,
          m.sender === "human" ? "user" : m.sender || m.role
        );
      }
    }

    // 4) DeepSeek v3 / Kimi / Copilot / generic messages arrays
    const candidateArrays = [
      data.messages,
      data.items,
      data.activities,
      data.turns,
      data.data && data.data.chat_messages,
      data.data && data.data.messages,
      data.data && data.data.biz_data && data.data.biz_data.chat_messages,
      data.data && data.data.items,
    ];
    for (const arr of candidateArrays) {
      if (!Array.isArray(arr)) continue;
      for (const m of arr) {
        if (!m || typeof m !== "object") continue;
        const id = m.id || m.message_id || m.uuid || m.turn_id || "";
        const ts =
          m.inserted_at ||
          m.created_at ||
          m.createdAt ||
          m.create_time ||
          m.createTime ||
          m.timestamp;
        const role =
          m.role ||
          (m.author && typeof m.author === "string" ? m.author : m.author && m.author.role) ||
          "";
        pushEntry(out, seen, id, ts, m.content || m.text || m.query || m.answer, role);
      }
    }

    // 5) Qwen: { chat: { history: { messages: { [id]: { timestamp } } } } }
    const qwenMsgs = data.chat && data.chat.history && data.chat.history.messages;
    if (qwenMsgs && typeof qwenMsgs === "object") {
      for (const [id, m] of Object.entries(qwenMsgs)) {
        if (!m || typeof m !== "object") continue;
        pushEntry(out, seen, id, m.timestamp || m.created_at, m.content, m.role);
      }
    }

    // 6) Grok: { responses: [...] } or single response SSE frame
    if (Array.isArray(data.responses)) {
      for (const r of data.responses) {
        const obj = r && r.response && typeof r.response === "object" ? r.response : r;
        if (!obj || typeof obj !== "object") continue;
        pushEntry(
          out,
          seen,
          obj.responseId || obj._id || obj.id,
          obj.createTime || obj.create_time,
          obj.message || obj.content,
          obj.sender || obj.role
        );
      }
    }
    if (data.result && data.result.response && typeof data.result.response === "object") {
      const obj = data.result.response;
      pushEntry(
        out,
        seen,
        obj.responseId || obj._id || obj.id,
        obj.createTime || obj.create_time,
        obj.message || obj.content,
        obj.sender || obj.role
      );
    }

    // 7) Kimi / Copilot single streaming frame with top-level id + created_at/timestamp
    if (
      (data.id || data.message_id || data.uuid) &&
      (data.created_at || data.createdAt || data.create_time || data.timestamp)
    ) {
      pushEntry(
        out,
        seen,
        data.id || data.message_id || data.uuid,
        data.created_at || data.createdAt || data.create_time || data.timestamp,
        data.content || data.text,
        data.role || ""
      );
    }

    return out;
  }

  function extractEntriesFromSseText(text) {
    const out = [];
    const seen = new Set();
    if (!text || typeof text !== "string") return out;

    const lines = text.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line === "[DONE]" || line === "data: [DONE]") continue;
      const jsonStr = line.startsWith("data:") ? line.slice(5).trim() : line;
      if (!jsonStr.startsWith("{") && !jsonStr.startsWith("[")) continue;
      try {
        const parsed = JSON.parse(jsonStr);
        extractEntriesFromJson(parsed, out, seen);
      } catch (_) {
        // Ignore non-JSON SSE lines
      }
    }
    return out;
  }

  function walkGoogleRpcNode(node, out, seen, depth = 0) {
    if (depth > 12 || node === null || node === undefined) return;
    if (typeof node === "string") {
      const trimmed = node.trim();
      if ((trimmed.startsWith("[") || trimmed.startsWith("{")) && trimmed.length >= 4 && trimmed.length <= 2_000_000) {
        try {
          const inner = JSON.parse(trimmed);
          walkGoogleRpcNode(inner, out, seen, depth + 1);
        } catch (_) {}
      }
      return;
    }

    if (Array.isArray(node)) {
      // Look for Google turn/conversation tuples inside the same array frame:
      // e.g. ["c_abc123", "r_def456", ..., [1735689600, 123456000], ..., "prompt text"]
      let foundId = "";
      let foundIso = "";
      let foundText = "";

      for (const el of node) {
        if (!foundId && typeof el === "string" && /^(?:c|r|rc)_[a-zA-Z0-9_-]{4,}$/.test(el)) {
          foundId = el;
        } else if (!foundId && typeof el === "string" && /^prompts\/[a-zA-Z0-9_-]{6,}$/.test(el)) {
          foundId = el;
        }
        if (!foundIso) {
          const maybeIso = toIso(el);
          if (maybeIso) foundIso = maybeIso;
        }
        if (
          !foundText &&
          typeof el === "string" &&
          el.length >= 4 &&
          el.length <= 2000 &&
          !/^(?:c|r|rc)_/.test(el) &&
          !/^https?:\/\//.test(el) &&
          !/^[\[\{]/.test(el.trim()) &&
          !/^wrb\.fr$/.test(el)
        ) {
          foundText = el;
        }
      }

      if (foundIso && (foundId || foundText)) {
        pushEntry(out, seen, foundId, foundIso, foundText, "");
      }

      for (const el of node) {
        if (el && (typeof el === "object" || (typeof el === "string" && (el[0] === "[" || el[0] === "{")))) {
          walkGoogleRpcNode(el, out, seen, depth + 1);
        }
      }
      return;
    }

    if (typeof node === "object") {
      extractEntriesFromJson(node, out, seen);
      for (const val of Object.values(node)) {
        if (val && (typeof val === "object" || (typeof val === "string" && (val[0] === "[" || val[0] === "{")))) {
          walkGoogleRpcNode(val, out, seen, depth + 1);
        }
      }
    }
  }

  function extractEntriesFromBatchExecute(rawText) {
    const out = [];
    const seen = new Set();
    if (!rawText || typeof rawText !== "string") return out;

    const cleaned = rawText.replace(/^\)\]\}'\s*/, "");
    const lines = cleaned.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || /^\d+$/.test(line)) continue;
      if (!line.startsWith("[") && !line.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(line);
        walkGoogleRpcNode(parsed, out, seen, 0);
      } catch (_) {}
    }
    return out;
  }

  function extractEntriesFromOutgoingRequest(url, bodyText, sentIso) {
    const out = [];
    const seen = new Set();
    if (!url || !SEND_URL_RE.test(url) || !bodyText || typeof bodyText !== "string") return out;
    const iso = toIso(sentIso) || new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

    try {
      const parsed = JSON.parse(bodyText);
      if (parsed && typeof parsed === "object") {
        // ChatGPT outgoing: { messages: [{ id, author: { role: "user" }, content: { parts: [...] } }] }
        if (Array.isArray(parsed.messages)) {
          for (const m of parsed.messages) {
            if (!m || typeof m !== "object") continue;
            pushEntry(out, seen, m.id || m.message_id || "", iso, m.content || m.text, "user");
          }
        }
        // Claude / DeepSeek / Kimi / Grok outgoing: { prompt: "..." } or { content: "..." } or { message: "..." }
        const text = parsed.prompt || parsed.content || parsed.message || parsed.query || "";
        if (typeof text === "string" && text.trim()) {
          pushEntry(out, seen, parsed.message_id || parsed.id || "", iso, text, "user");
        }
      }
    } catch (_) {}
    return out;
  }

  function isSafeHttpUrl(raw) {
    if (!raw || typeof raw !== "string") return false;
    try {
      const u = new URL(raw.trim());
      return u.protocol === "http:" || u.protocol === "https:";
    } catch (_) {
      return false;
    }
  }

  function normalizeCitation(raw) {
    if (!raw) return null;
    if (typeof raw === "string") {
      if (!isSafeHttpUrl(raw)) return null;
      try {
        const u = new URL(raw.trim());
        return { url: u.href, title: u.hostname.replace(/^www\./i, ""), domain: u.hostname.replace(/^www\./i, "") };
      } catch (_) {
        return null;
      }
    }
    if (typeof raw !== "object") return null;
    const urlStr = String(
      raw.url || raw.uri || raw.href || raw.link || raw.source_url || (raw.web && raw.web.uri) || ""
    ).trim();
    if (!isSafeHttpUrl(urlStr)) return null;
    try {
      const u = new URL(urlStr);
      const domain = String(raw.domain || u.hostname.replace(/^www\./i, "")).trim().slice(0, 120);
      const title = String(
        raw.title || raw.name || (raw.web && raw.web.title) || raw.attribution || domain
      ).trim().slice(0, 240);
      const snippet = String(raw.snippet || raw.description || raw.quote || "").trim().slice(0, 320);
      const item = { url: u.href, title, domain };
      if (snippet) item.snippet = snippet;
      return item;
    } catch (_) {
      return null;
    }
  }

  function sanitizeAccountId(raw) {
    if (typeof raw !== "string") return "";
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed.length > 120) return "";
    // Reject anything that looks like a JWT/Bearer token or secret
    if (/^(eyj|bearer\s|sk-|ghp_|aiza)/i.test(trimmed) || trimmed.split(".").length >= 3 && !trimmed.includes("@")) {
      return "";
    }
    const clean = trimmed.replace(/[^a-z0-9._@-]/g, "_").replace(/^_+|_+$/g, "");
    return clean ? clean.slice(0, 48) : "";
  }

  /**
   * Read-only non-credential account identifier extraction from profile/session JSON responses.
   * Explicitly ignores tokens, cookies, passwords, secrets, and auth headers.
   */
  function extractEmailFromText(text) {
    if (typeof text !== "string") return "";
    const m = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    return m ? m[0] : "";
  }

  function extractAccountIdFromJson(data) {
    if (!data || typeof data !== "object") return "";
    // Claude /api/organizations returns an array; the personal org name
    // is "<email>'s Organization" (probed Dec 15 2026).
    if (Array.isArray(data)) {
      for (const item of data.slice(0, 5)) {
        if (!item || typeof item !== "object") continue;
        for (const raw of [item.email, item.email_address, item.name]) {
          if (typeof raw !== "string") continue;
          const m = raw.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
          if (m) {
            const clean = sanitizeAccountId(m[0]);
            if (clean) return clean;
          }
        }
      }
      return "";
    }
    const candidates = [
      data.email,
      data.email_address,
      data.user && data.user.email,
      data.user && data.user.email_address,
      data.account && data.account.email,
      data.account && data.account.email_address,
      data.current_user && data.current_user.email,
      data.current_user && data.current_user.email_address,
      data.profile && data.profile.email,
      data.user_info && data.user_info.email,
      data.result && data.result.email,
      data.data && data.data.email,
      data.data && data.data.email_address,
      data.data && data.data.account && data.data.account.email_address,
      data.data && data.data.biz_data && data.data.biz_data.email,
      data.data && data.data.user && data.data.user.email,
      // Claude single-org GET /api/organizations/<uuid>: name is
      // "<email>'s Organization" (list endpoint is not called on
      // chat pages, probed Dec 15 2026). Email regex below guards
      // plain display names.
      extractEmailFromText(data.name),
      data.username,
      data.user && data.user.username,
      data.handle,
      data.screen_name,
      data.user && data.user.handle,
      data.data && data.data.username,
      data.data && data.data.biz_data && data.data.biz_data.mobile_number_masked,
      // Muse /api/auth/check has no email; viewer_id is the stable
      // account identifier (probed Dec 15 2026). Never read the
      // access_token that shares this response.
      data.viewer_id,
      data.viewer && data.viewer.id,
      data.account_id,
      data.user && data.user.id,
      data.data && data.data.id,
      data.id
    ];
    for (const raw of candidates) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      // Prefer email or short handle/id
      const clean = sanitizeAccountId(raw);
      if (clean && clean.length >= 2) return clean;
    }
    return "";
  }

  function createEmptyMeta() {
    return {
      model_name: "",
      system_prompt: "",
      custom_instructions: "",
      project_name: "",
      detected_account_id: "",
      model_params: {},
      message_models: {},
      message_citations: {}
    };
  }

  function hasMetadata(meta) {
    if (!meta || typeof meta !== "object") return false;
    return Boolean(
      meta.model_name ||
      meta.system_prompt ||
      meta.custom_instructions ||
      meta.project_name ||
      meta.detected_account_id ||
      (meta.model_params && Object.keys(meta.model_params).length > 0) ||
      (meta.message_models && Object.keys(meta.message_models).length > 0) ||
      (meta.message_citations && Object.keys(meta.message_citations).length > 0)
    );
  }

  function cleanModelName(raw) {
    if (!raw || typeof raw !== "string") return "";
    return raw.trim().replace(/^models\//i, "").slice(0, 120);
  }

  function recordParam(meta, key, val) {
    if (val === null || val === undefined || val === "") return;
    if (typeof val === "number" && Number.isFinite(val)) {
      meta.model_params[key] = val;
    } else if (typeof val === "boolean") {
      meta.model_params[key] = val;
    } else if (typeof val === "string" && val.trim()) {
      const n = Number(val);
      if (Number.isFinite(n) && /^-?\d+(\.\d+)?$/.test(val.trim())) {
        meta.model_params[key] = n;
      } else {
        meta.model_params[key] = val.trim().slice(0, 80);
      }
    }
  }

  function pushMessageCitations(meta, msgId, rawList) {
    if (!msgId || !Array.isArray(rawList) || !rawList.length) return;
    const key = String(msgId).trim();
    if (!key) return;
    const existing = meta.message_citations[key] || [];
    const seenUrls = new Set(existing.map((c) => c.url));
    for (const raw of rawList) {
      const item = normalizeCitation(raw);
      if (!item || seenUrls.has(item.url)) continue;
      seenUrls.add(item.url);
      existing.push(item);
      if (existing.length >= 30) break;
    }
    if (existing.length) {
      meta.message_citations[key] = existing;
    }
  }

  function extractTextFromSystemField(raw) {
    if (!raw) return "";
    if (typeof raw === "string") return raw.trim();
    if (Array.isArray(raw)) {
      return raw
        .map((p) => (typeof p === "string" ? p : p && typeof p.text === "string" ? p.text : ""))
        .filter(Boolean)
        .join("\n")
        .trim();
    }
    if (typeof raw === "object") {
      if (Array.isArray(raw.parts)) return extractTextFromSystemField(raw.parts);
      if (typeof raw.text === "string") return raw.text.trim();
      if (typeof raw.content === "string") return raw.content.trim();
    }
    return "";
  }

  function collectCitationsFromMsgMetadata(md) {
    const out = [];
    if (!md || typeof md !== "object") return out;
    const lists = [
      md.citations,
      md.sources,
      md.references,
      md.web_search_results,
      md.webSearchResults,
      md.citedWebSearchResults,
      md.groundingChunks,
      md.grounding_chunks,
      md.groundingMetadata && md.groundingMetadata.groundingChunks
    ];
    for (const lst of lists) {
      if (Array.isArray(lst)) {
        for (const item of lst) {
          out.push(item && item.metadata && typeof item.metadata === "object" ? item.metadata : item);
        }
      }
    }
    if (Array.isArray(md.content_references)) {
      for (const ref of md.content_references) {
        if (!ref || typeof ref !== "object") continue;
        if (Array.isArray(ref.items)) out.push(...ref.items);
        if (Array.isArray(ref.sources)) out.push(...ref.sources);
        if (ref.url) out.push(ref);
      }
    }
    if (Array.isArray(md.search_result_groups)) {
      for (const grp of md.search_result_groups) {
        if (grp && Array.isArray(grp.entries)) out.push(...grp.entries);
      }
    }
    return out;
  }

  function extractGenerationConfig(cfg, meta) {
    if (!cfg || typeof cfg !== "object") return;
    recordParam(meta, "temperature", cfg.temperature);
    recordParam(meta, "top_p", cfg.top_p !== undefined ? cfg.top_p : cfg.topP);
    recordParam(meta, "top_k", cfg.top_k !== undefined ? cfg.top_k : cfg.topK);
    recordParam(
      meta,
      "max_output_tokens",
      cfg.max_output_tokens !== undefined
        ? cfg.max_output_tokens
        : cfg.maxOutputTokens !== undefined
          ? cfg.maxOutputTokens
          : cfg.max_tokens
    );
    const tb =
      cfg.thinking_budget !== undefined
        ? cfg.thinking_budget
        : cfg.thinkingBudget !== undefined
          ? cfg.thinkingBudget
          : cfg.thinkingConfig && cfg.thinkingConfig.thinkingBudget;
    recordParam(meta, "thinking_budget", tb);
    recordParam(meta, "frequency_penalty", cfg.frequency_penalty);
    recordParam(meta, "presence_penalty", cfg.presence_penalty);
  }

  function extractMetadataFromJson(data, meta = createEmptyMeta()) {
    if (!data || typeof data !== "object") return meta;

    const topModel = cleanModelName(
      data.default_model_slug ||
      data.model_slug ||
      (typeof data.model === "string" ? data.model : "") ||
      data.model_name ||
      (data.chat && typeof data.chat.models === "object" && Array.isArray(data.chat.models) ? data.chat.models[0] : "")
    );
    if (topModel && !meta.model_name) meta.model_name = topModel;

    const topProject = String(
      data.gizmo_name ||
      (data.project && typeof data.project === "object" ? data.project.name : "") ||
      data.project_name ||
      (data.gizmo_id ? `GPT:${data.gizmo_id}` : "") ||
      ""
    ).trim();
    if (topProject && !meta.project_name) meta.project_name = topProject.slice(0, 140);

    const sysPrompt = extractTextFromSystemField(
      data.system_prompt || data.systemPrompt || data.system_instruction || data.systemInstruction || data.system
    );
    if (sysPrompt && !meta.system_prompt) meta.system_prompt = sysPrompt.slice(0, 12000);

    extractGenerationConfig(data, meta);
    extractGenerationConfig(data.generationConfig || data.generation_config || data.model_config || data.params, meta);

    // ChatGPT mapping metadata (system prompt, custom instructions, per-message model & citations)
    if (data.mapping && typeof data.mapping === "object") {
      for (const [nodeId, node] of Object.entries(data.mapping)) {
        if (!node || typeof node !== "object" || !node.message || typeof node.message !== "object") continue;
        const msg = node.message;
        const id = String(msg.id || nodeId || "").trim();
        const role = (msg.author && msg.author.role) || msg.role || "";
        const md = msg.metadata && typeof msg.metadata === "object" ? msg.metadata : {};

        if (role === "system") {
          const text = extractTextFromSystemField(msg.content);
          if (text && !meta.system_prompt) meta.system_prompt = text.slice(0, 12000);
        }
        if (msg.content && msg.content.content_type === "user_editable_context") {
          const parts = [
            msg.content.user_profile ? `[Profile]\n${msg.content.user_profile}` : "",
            msg.content.user_instructions ? `[Instructions]\n${msg.content.user_instructions}` : ""
          ].filter(Boolean);
          if (parts.length && !meta.custom_instructions) {
            meta.custom_instructions = parts.join("\n\n").slice(0, 12000);
          }
        }
        if (md.user_context_message_data && typeof md.user_context_message_data === "object") {
          const ucmd = md.user_context_message_data;
          const parts = [
            ucmd.about_user_message ? `[About User]\n${ucmd.about_user_message}` : "",
            ucmd.about_model_message ? `[Response Style]\n${ucmd.about_model_message}` : ""
          ].filter(Boolean);
          if (parts.length && !meta.custom_instructions) {
            meta.custom_instructions = parts.join("\n\n").slice(0, 12000);
          }
        }

        const msgModel = cleanModelName(md.model_slug || md.default_model_slug || msg.model_slug || msg.model || "");
        if (msgModel) {
          if (id) meta.message_models[id] = msgModel;
          if (!meta.model_name) meta.model_name = msgModel;
        }
        const rawCits = collectCitationsFromMsgMetadata(md);
        if (rawCits.length && id) pushMessageCitations(meta, id, rawCits);
      }
    }

    // Single message envelope (SSE frames)
    const directMsg =
      (data.message && typeof data.message === "object" && data.message) ||
      (data.v && data.v.message && typeof data.v.message === "object" && data.v.message) ||
      (data.chat_message && typeof data.chat_message === "object" && data.chat_message) ||
      null;
    if (directMsg) {
      const id = String(directMsg.id || directMsg.uuid || directMsg.message_id || "").trim();
      const md = directMsg.metadata && typeof directMsg.metadata === "object" ? directMsg.metadata : {};
      const mModel = cleanModelName(md.model_slug || directMsg.model_slug || directMsg.model || "");
      if (mModel) {
        if (id) meta.message_models[id] = mModel;
        if (!meta.model_name) meta.model_name = mModel;
      }
      const rawCits = collectCitationsFromMsgMetadata(md);
      if (rawCits.length && id) pushMessageCitations(meta, id, rawCits);
    }

    // Grok / DeepSeek / Claude / Qwen arrays
    const arrays = [
      data.chat_messages,
      data.messages,
      data.responses,
      data.items,
      data.data && data.data.chat_messages,
      data.data && data.data.messages,
      data.data && data.data.biz_data && data.data.biz_data.chat_messages
    ];
    for (const arr of arrays) {
      if (!Array.isArray(arr)) continue;
      for (const rawItem of arr) {
        const m = rawItem && rawItem.response && typeof rawItem.response === "object" ? rawItem.response : rawItem;
        if (!m || typeof m !== "object") continue;
        const id = String(m.id || m.uuid || m.message_id || m.responseId || m._id || "").trim();
        const mModel = cleanModelName(m.model || m.model_name || m.model_slug || (m.metadata && m.metadata.model_slug) || "");
        if (mModel) {
          if (id) meta.message_models[id] = mModel;
          if (!meta.model_name) meta.model_name = mModel;
        }
        const rawCits = [
          ...collectCitationsFromMsgMetadata(m),
          ...collectCitationsFromMsgMetadata(m.metadata)
        ];
        if (rawCits.length && id) pushMessageCitations(meta, id, rawCits);
      }
    }

    // Gemini / AI Studio candidates groundingMetadata
    if (Array.isArray(data.candidates)) {
      for (const cand of data.candidates) {
        if (!cand || typeof cand !== "object") continue;
        const cits = collectCitationsFromMsgMetadata(cand.groundingMetadata || cand);
        if (cits.length) pushMessageCitations(meta, "__latest_assistant__", cits);
      }
    }

    return meta;
  }

  function extractMetadataFromSseText(text) {
    const meta = createEmptyMeta();
    if (!text || typeof text !== "string") return meta;
    const lines = text.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line === "[DONE]" || line === "data: [DONE]") continue;
      const jsonStr = line.startsWith("data:") ? line.slice(5).trim() : line;
      if (!jsonStr.startsWith("{") && !jsonStr.startsWith("[")) continue;
      try {
        extractMetadataFromJson(JSON.parse(jsonStr), meta);
      } catch (_) {}
    }
    return meta;
  }

  const GOOGLE_MODEL_RE = /^(?:models\/)?((?:gemini|gemma|imagen|veo|learnlm)-[a-z0-9._-]+)$/i;

  function walkGoogleRpcMetadata(node, meta, depth = 0) {
    if (depth > 12 || node === null || node === undefined) return;
    if (typeof node === "string") {
      const trimmed = node.trim();
      if (!meta.model_name) {
        const mm = trimmed.match(GOOGLE_MODEL_RE);
        if (mm && mm[1]) {
          meta.model_name = mm[1];
          return;
        }
      }
      if ((trimmed.startsWith("[") || trimmed.startsWith("{")) && trimmed.length >= 4 && trimmed.length <= 2_000_000) {
        try {
          walkGoogleRpcMetadata(JSON.parse(trimmed), meta, depth + 1);
        } catch (_) {}
      }
      return;
    }

    if (Array.isArray(node)) {
      // Detect grounding link tuples like ["https://example.com/...", "Example Title"]
      if (
        node.length >= 2 &&
        typeof node[0] === "string" &&
        /^https?:\/\//i.test(node[0]) &&
        typeof node[1] === "string" &&
        node[1].trim().length >= 2 &&
        node[1].trim().length <= 200 &&
        !/^https?:\/\//i.test(node[1])
      ) {
        pushMessageCitations(meta, "__latest_assistant__", [{ url: node[0], title: node[1] }]);
      }
      // Detect MakerSuiteService / AI Studio model+params array pattern: ["models/gemini-...", temperature, ..., topP, topK]
      if (
        node.length >= 2 &&
        typeof node[0] === "string" &&
        GOOGLE_MODEL_RE.test(node[0].trim())
      ) {
        const mm = node[0].trim().match(GOOGLE_MODEL_RE);
        if (mm && mm[1] && !meta.model_name) meta.model_name = mm[1];
        if (typeof node[1] === "number" && node[1] >= 0 && node[1] <= 2 && meta.model_params.temperature === undefined) {
          recordParam(meta, "temperature", node[1]);
        }
      }
      for (const el of node) {
        if (el !== null && el !== undefined) {
          walkGoogleRpcMetadata(el, meta, depth + 1);
        }
      }
      return;
    }

    if (typeof node === "object") {
      extractMetadataFromJson(node, meta);
      for (const val of Object.values(node)) {
        if (val && (typeof val === "object" || typeof val === "string")) {
          walkGoogleRpcMetadata(val, meta, depth + 1);
        }
      }
    }
  }

  function extractMetadataFromBatchExecute(rawText) {
    const meta = createEmptyMeta();
    if (!rawText || typeof rawText !== "string") return meta;

    let candidateText = rawText.replace(/^\)\]\}'\s*/, "");
    // Support form-urlencoded f.req=... from outgoing batchexecute POSTs
    if (/(?:^|&)f\.req=/i.test(candidateText)) {
      try {
        const params = new URLSearchParams(candidateText);
        const freq = params.get("f.req");
        if (freq) candidateText = freq;
      } catch (_) {}
    }

    const lines = candidateText.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || /^\d+$/.test(line)) continue;
      if (!line.startsWith("[") && !line.startsWith("{")) continue;
      try {
        walkGoogleRpcMetadata(JSON.parse(line), meta, 0);
      } catch (_) {}
    }
    return meta;
  }

  function extractMetadataFromOutgoingRequest(url, bodyText) {
    const meta = createEmptyMeta();
    if (!url || !bodyText || typeof bodyText !== "string") return meta;

    if (/\/batchexecute|\/\$rpc\/|MakerSuiteService|GenerateContent/i.test(url)) {
      const batchMeta = extractMetadataFromBatchExecute(bodyText);
      if (hasMetadata(batchMeta)) return batchMeta;
    }

    try {
      const parsed = JSON.parse(bodyText);
      if (parsed && typeof parsed === "object") {
        extractMetadataFromJson(parsed, meta);
      }
    } catch (_) {}
    return meta;
  }

  function emitEntries(entries) {
    if (!entries || !entries.length || typeof window === "undefined" || typeof window.postMessage !== "function") {
      return;
    }
    window.postMessage(
      { source: "ai-archive-net", type: "AI_ARCHIVE_NET_TIMESTAMPS", entries },
      "*"
    );
  }

  function emitMetadata(metadata) {
    if (!hasMetadata(metadata) || typeof window === "undefined" || typeof window.postMessage !== "function") {
      return;
    }
    window.postMessage(
      { source: "ai-archive-net", type: "AI_ARCHIVE_NET_METADATA", metadata },
      "*"
    );
  }

  function inspectResponseText(url, contentType, text) {
    if (!text) return;
    if (ACCOUNT_URL_RE.test(url || "")) {
      try {
        const parsed = JSON.parse(text);
        const acct = extractAccountIdFromJson(parsed);
        if (acct) {
          const acctMeta = createEmptyMeta();
          acctMeta.detected_account_id = acct;
          emitMetadata(acctMeta);
        }
      } catch (_) {}
      if (!INTERESTING_URL_RE.test(url || "")) return;
    }

    const ct = (contentType || "").toLowerCase();
    let entries = [];
    let meta = createEmptyMeta();
    if (
      text.startsWith(")]}'") ||
      /\/batchexecute|\/\$rpc\/|MakerSuiteService/i.test(url || "")
    ) {
      entries = extractEntriesFromBatchExecute(text);
      meta = extractMetadataFromBatchExecute(text);
    } else if (ct.includes("event-stream") || ct.includes("ndjson") || text.includes("\ndata:")) {
      entries = extractEntriesFromSseText(text);
      meta = extractMetadataFromSseText(text);
    } else {
      try {
        const parsed = JSON.parse(text);
        entries = extractEntriesFromJson(parsed);
        meta = extractMetadataFromJson(parsed);
      } catch (_) {
        entries = extractEntriesFromSseText(text);
        meta = extractMetadataFromSseText(text);
      }
    }
    emitEntries(entries);
    emitMetadata(meta);
  }

  async function inspectStreamingResponse(url, resp) {
    try {
      if (!resp.body || typeof resp.body.getReader !== "function") {
        const text = await resp.text();
        inspectResponseText(url, resp.headers && resp.headers.get("content-type"), text);
        return;
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let totalRead = 0;
      const MAX_BYTES = 4 * 1024 * 1024;
      while (totalRead < MAX_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        totalRead += value ? value.byteLength : 0;
        buffer += decoder.decode(value, { stream: true });
        const lastNewline = buffer.lastIndexOf("\n");
        if (lastNewline >= 0) {
          const chunk = buffer.slice(0, lastNewline);
          buffer = buffer.slice(lastNewline + 1);
          const entries = extractEntriesFromSseText(chunk);
          if (entries.length) emitEntries(entries);
          const meta = extractMetadataFromSseText(chunk);
          if (hasMetadata(meta)) emitMetadata(meta);
        }
      }
      if (buffer.trim()) {
        const entries = extractEntriesFromSseText(buffer);
        if (entries.length) emitEntries(entries);
        const meta = extractMetadataFromSseText(buffer);
        if (hasMetadata(meta)) emitMetadata(meta);
      }
    } catch (_) {}
  }

  function installInterceptors() {
    if (typeof window === "undefined" || window.__AI_ARCHIVE_NET_INTERCEPTOR__) return;
    window.__AI_ARCHIVE_NET_INTERCEPTOR__ = true;

    // 1) Passive fetch interceptor (JSON + SSE + batchexecute + outgoing send timestamp & metadata)
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (...args) {
        try {
          const req = args[0];
          const init = args[1] || {};
          const url = typeof req === "string" ? req : req && typeof req.url === "string" ? req.url : "";
          const method = String(init.method || (req && req.method) || "GET").toUpperCase();
          if (url && method === "POST" && typeof init.body === "string") {
            if (SEND_URL_RE.test(url)) {
              const sentEntries = extractEntriesFromOutgoingRequest(
                url,
                init.body,
                new Date().toISOString()
              );
              emitEntries(sentEntries);
            }
            if (SEND_URL_RE.test(url) || INTERESTING_URL_RE.test(url)) {
              emitMetadata(extractMetadataFromOutgoingRequest(url, init.body));
            }
          }

          const promise = origFetch.apply(this, args);
          if (url && (INTERESTING_URL_RE.test(url) || ACCOUNT_URL_RE.test(url))) {
            promise
              .then((resp) => {
                if (!resp || !resp.ok) return;
                const ct = ((resp.headers && resp.headers.get("content-type")) || "").toLowerCase();
                const isStream = ct.includes("event-stream") || ct.includes("ndjson");
                const isInterestingCt =
                  isStream ||
                  ct.includes("json") ||
                  ct.includes("text/plain") ||
                  ct.includes("javascript") ||
                  /\/batchexecute|\/\$rpc\/|MakerSuiteService/i.test(url);
                if (!isInterestingCt) return;

                const cloned = resp.clone();
                if (isStream) {
                  void inspectStreamingResponse(url, cloned);
                } else {
                  cloned
                    .text()
                    .then((txt) => inspectResponseText(url, ct, txt))
                    .catch(() => {});
                }
              })
              .catch(() => {});
          }
          return promise;
        } catch (_) {
          return origFetch.apply(this, args);
        }
      };
    }

    // 2) Passive XMLHttpRequest interceptor (Gemini batchexecute, AI Studio RPC, XHR platforms)
    if (typeof window.XMLHttpRequest === "function") {
      const XHRProto = window.XMLHttpRequest.prototype;
      const origOpen = XHRProto.open;
      const origSend = XHRProto.send;

      XHRProto.open = function (method, url, ...rest) {
        try {
          this.__aiArchiveUrl = typeof url === "string" ? url : String(url || "");
          this.__aiArchiveMethod = String(method || "GET").toUpperCase();
        } catch (_) {}
        return origOpen.call(this, method, url, ...rest);
      };

      XHRProto.send = function (body) {
        try {
          const url = this.__aiArchiveUrl || "";
          const method = this.__aiArchiveMethod || "GET";
          if (url && method === "POST" && typeof body === "string") {
            if (SEND_URL_RE.test(url)) {
              emitEntries(extractEntriesFromOutgoingRequest(url, body, new Date().toISOString()));
            }
            if (SEND_URL_RE.test(url) || INTERESTING_URL_RE.test(url)) {
              emitMetadata(extractMetadataFromOutgoingRequest(url, body));
            }
          }
          if (url && (INTERESTING_URL_RE.test(url) || ACCOUNT_URL_RE.test(url))) {
            this.addEventListener("load", function () {
              try {
                if (this.status < 200 || this.status >= 300) return;
                if (this.responseType && this.responseType !== "" && this.responseType !== "text") return;
                const ct = this.getResponseHeader ? this.getResponseHeader("content-type") || "" : "";
                inspectResponseText(url, ct, this.responseText || "");
              } catch (_) {}
            });
          }
        } catch (_) {}
        return origSend.call(this, body);
      };
    }
  }

  installInterceptors();

  const exported = {
    toIso,
    normalizeTextHint,
    extractEntriesFromJson,
    extractEntriesFromSseText,
    extractEntriesFromBatchExecute,
    extractEntriesFromOutgoingRequest,
    extractMetadataFromJson,
    extractMetadataFromSseText,
    extractMetadataFromBatchExecute,
    extractMetadataFromOutgoingRequest,
    extractAccountIdFromJson,
    sanitizeAccountId
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  } else {
    root.__AI_ARCHIVE_NETWORK_PARSER__ = exported;
  }
})(typeof window !== "undefined" ? window : globalThis);
