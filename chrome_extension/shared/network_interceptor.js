/**
 * Passive Main-World Fetch Observer (read-only):
 * Extracts exact server-side message creation timestamps from conversation JSON responses
 * (ChatGPT backend-api, Claude chat_conversations, DeepSeek history, Qwen chats, Grok conversations)
 * and relays { id, created_at } pairs to content_core.js via window.postMessage.
 * Never reads or forwards auth headers, cookies, or credentials.
 */
(function () {
  "use strict";
  if (typeof window === "undefined" || window.__AI_ARCHIVE_NET_INTERCEPTOR__) return;
  window.__AI_ARCHIVE_NET_INTERCEPTOR__ = true;

  const origFetch = window.fetch;
  if (typeof origFetch !== "function") return;

  const INTERESTING_URL_RE =
    /(\/backend-api\/conversation\/|\/chat_conversations\/|\/api\/v0\/chat\/history_messages|\/api\/v1\/chats\/|\/rest\/app-chat\/conversations)/i;

  function toIso(val) {
    if (val === null || val === undefined || val === "") return "";
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      const ms = val > 1e12 ? val : val * 1000;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? "" : d.toISOString().replace(/\.\d{3}Z$/, "Z");
    }
    const s = String(val).trim();
    if (/^\d{10,13}(\.\d+)?$/.test(s)) {
      return toIso(Number(s));
    }
    const ms = Date.parse(s);
    if (!Number.isNaN(ms)) {
      return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    }
    return "";
  }

  function extractEntries(data) {
    const out = [];
    if (!data || typeof data !== "object") return out;

    // 1) ChatGPT / DeepSeek v2 mapping: { mapping: { [id]: { message: { id, create_time } } } }
    if (data.mapping && typeof data.mapping === "object") {
      for (const [nodeId, node] of Object.entries(data.mapping)) {
        if (!node || typeof node !== "object") continue;
        const msg = node.message;
        if (!msg || typeof msg !== "object") continue;
        const id = String(msg.id || nodeId || "").trim();
        const iso = toIso(msg.create_time || msg.inserted_at);
        if (id && iso) out.push({ id, created_at: iso });
      }
    }

    // 2) Claude: { chat_messages: [{ uuid, created_at }] }
    if (Array.isArray(data.chat_messages)) {
      for (const m of data.chat_messages) {
        if (!m || typeof m !== "object") continue;
        const id = String(m.uuid || m.id || "").trim();
        const iso = toIso(m.created_at);
        if (id && iso) out.push({ id, created_at: iso });
      }
    }

    // 3) DeepSeek v3 / generic messages array
    const msgList = Array.isArray(data.messages)
      ? data.messages
      : data.data && Array.isArray(data.data.chat_messages)
        ? data.data.chat_messages
        : data.data && Array.isArray(data.data.messages)
          ? data.data.messages
          : null;
    if (Array.isArray(msgList)) {
      for (const m of msgList) {
        if (!m || typeof m !== "object") continue;
        const id = String(m.id || m.message_id || m.uuid || "").trim();
        const iso = toIso(m.inserted_at || m.created_at || m.create_time || m.timestamp);
        if (id && iso) out.push({ id, created_at: iso });
      }
    }

    // 4) Qwen: { chat: { history: { messages: { [id]: { timestamp } } } } }
    const qwenMsgs = data.chat && data.chat.history && data.chat.history.messages;
    if (qwenMsgs && typeof qwenMsgs === "object") {
      for (const [id, m] of Object.entries(qwenMsgs)) {
        if (!m || typeof m !== "object") continue;
        const iso = toIso(m.timestamp || m.created_at);
        if (id && iso) out.push({ id, created_at: iso });
      }
    }

    // 5) Grok: { responses: [{ responseId/_id, createTime/create_time }] }
    if (Array.isArray(data.responses)) {
      for (const r of data.responses) {
        const obj = r && r.response && typeof r.response === "object" ? r.response : r;
        if (!obj || typeof obj !== "object") continue;
        const id = String(obj.responseId || obj._id || obj.id || "").trim();
        const iso = toIso(obj.createTime || obj.create_time);
        if (id && iso) out.push({ id, created_at: iso });
      }
    }

    return out;
  }

  window.fetch = function (...args) {
    const promise = origFetch.apply(this, args);
    try {
      const req = args[0];
      const url = typeof req === "string" ? req : req && typeof req.url === "string" ? req.url : "";
      if (url && INTERESTING_URL_RE.test(url)) {
        promise
          .then((resp) => {
            if (!resp || !resp.ok) return;
            const ct = (resp.headers && resp.headers.get("content-type")) || "";
            if (!ct.includes("json")) return;
            resp
              .clone()
              .json()
              .then((json) => {
                const entries = extractEntries(json);
                if (entries.length > 0) {
                  window.postMessage(
                    { source: "ai-archive-net", type: "AI_ARCHIVE_NET_TIMESTAMPS", entries },
                    "*"
                  );
                }
              })
              .catch(() => {});
          })
          .catch(() => {});
      }
    } catch (_) {
      // Never interfere with host page fetch
    }
    return promise;
  };
})();
