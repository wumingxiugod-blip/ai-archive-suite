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

  function emitEntries(entries) {
    if (!entries || !entries.length || typeof window === "undefined" || typeof window.postMessage !== "function") {
      return;
    }
    window.postMessage(
      { source: "ai-archive-net", type: "AI_ARCHIVE_NET_TIMESTAMPS", entries },
      "*"
    );
  }

  function inspectResponseText(url, contentType, text) {
    if (!text) return;
    const ct = (contentType || "").toLowerCase();
    let entries = [];
    if (
      text.startsWith(")]}'") ||
      /\/batchexecute|\/\$rpc\/|MakerSuiteService/i.test(url || "")
    ) {
      entries = extractEntriesFromBatchExecute(text);
    } else if (ct.includes("event-stream") || ct.includes("ndjson") || text.includes("\ndata:")) {
      entries = extractEntriesFromSseText(text);
    } else {
      try {
        entries = extractEntriesFromJson(JSON.parse(text));
      } catch (_) {
        entries = extractEntriesFromSseText(text);
      }
    }
    emitEntries(entries);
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
        }
      }
      if (buffer.trim()) {
        const entries = extractEntriesFromSseText(buffer);
        if (entries.length) emitEntries(entries);
      }
    } catch (_) {}
  }

  function installInterceptors() {
    if (typeof window === "undefined" || window.__AI_ARCHIVE_NET_INTERCEPTOR__) return;
    window.__AI_ARCHIVE_NET_INTERCEPTOR__ = true;

    // 1) Passive fetch interceptor (JSON + SSE + batchexecute + outgoing send timestamp)
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (...args) {
        try {
          const req = args[0];
          const init = args[1] || {};
          const url = typeof req === "string" ? req : req && typeof req.url === "string" ? req.url : "";
          const method = String(init.method || (req && req.method) || "GET").toUpperCase();
          if (url && method === "POST" && typeof init.body === "string" && SEND_URL_RE.test(url)) {
            const sentEntries = extractEntriesFromOutgoingRequest(
              url,
              init.body,
              new Date().toISOString()
            );
            emitEntries(sentEntries);
          }

          const promise = origFetch.apply(this, args);
          if (url && INTERESTING_URL_RE.test(url)) {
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
          if (url && method === "POST" && typeof body === "string" && SEND_URL_RE.test(url)) {
            emitEntries(extractEntriesFromOutgoingRequest(url, body, new Date().toISOString()));
          }
          if (url && INTERESTING_URL_RE.test(url)) {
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
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  } else {
    root.__AI_ARCHIVE_NETWORK_PARSER__ = exported;
  }
})(typeof window !== "undefined" ? window : globalThis);
