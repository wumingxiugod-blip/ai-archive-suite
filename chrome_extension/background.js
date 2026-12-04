/**
 * Chrome MV3 Background Service Worker:
 * - Relays conversation payloads & sidebar reconciliation to local AI Archive Suite daemon
 * - Auto-bootstraps local X-Archive-Token via extension-only /api/auth/token (or uses manual override)
 * - Auto-fallback between http://127.0.0.1:18765 and http://127.0.0.1:3000
 * - Preserves chronological distinct snapshots in offline queue (up to 500 items with smart compaction) so edits/deletes are never lost
 */

const DEFAULT_API_BASE = "http://127.0.0.1:18765";
const FALLBACK_API_BASES = ["http://127.0.0.1:18765", "http://127.0.0.1:3000"];
const QUEUE_KEY = "offlineQueue";
const QUEUE_META_KEY = "offlineQueueMeta";
const MAX_QUEUE_ITEMS = 500;

function setTabBadge(tabId, text, color) {
  if (typeof tabId !== "number") return;
  try {
    chrome.action.setBadgeText({ tabId, text });
    chrome.action.setBadgeBackgroundColor({ tabId, color });
  } catch (_) {}
}

function normalizeBase(url) {
  return String(url || DEFAULT_API_BASE).trim().replace(/\/+$/, "") || DEFAULT_API_BASE;
}

function snapshotFingerprint(payload) {
  const msgs = Array.isArray(payload && payload.messages) ? payload.messages : [];
  const summary = msgs.map((m) => `${m.role || ""}:${(m.content || "").length}:${(m.content || "").slice(0, 32)}`).join("|");
  return `${payload.platform || ""}|${payload.external_id || ""}|${msgs.length}|${summary}`;
}

function compactOfflineQueue(queue, maxItems = MAX_QUEUE_ITEMS) {
  let dropped = 0;
  if (queue.length <= maxItems) return { queue, dropped };

  // Step 1: Compact intermediate snapshots for conversations with > 5 queued entries,
  // preserving the oldest baseline, any snapshot where message count decreased (potential deletion), and the 3 newest.
  const byConv = new Map();
  queue.forEach((item, idx) => {
    const key = `${item.platform || ""}|${item.account_id || "default"}|${item.external_id || ""}`;
    const list = byConv.get(key) || [];
    list.push(idx);
    byConv.set(key, list);
  });

  const removeIndices = new Set();
  for (const indices of byConv.values()) {
    if (indices.length <= 5) continue;
    let prevLen = -1;
    for (let i = 0; i < indices.length; i++) {
      const qIdx = indices[i];
      const msgLen = Array.isArray(queue[qIdx].messages) ? queue[qIdx].messages.length : 0;
      const isBaseline = i === 0;
      const isRecent = i >= indices.length - 3;
      const isShrink = prevLen >= 0 && msgLen < prevLen;
      if (!isBaseline && !isRecent && !isShrink) {
        removeIndices.add(qIdx);
      }
      prevLen = msgLen;
    }
  }

  let compacted = queue.filter((_item, idx) => !removeIndices.has(idx));

  // Step 2: If still above cap, drop oldest entries and record exact dropped count (never silently)
  while (compacted.length > maxItems) {
    compacted.shift();
    dropped += 1;
  }

  return { queue: compacted, dropped };
}

async function getCandidateBases() {
  const { apiBase } = await chrome.storage.local.get({ apiBase: "" });
  const candidates = [];
  if (apiBase && apiBase.trim()) {
    candidates.push(normalizeBase(apiBase));
  }
  for (const fb of FALLBACK_API_BASES) {
    if (!candidates.includes(fb)) candidates.push(fb);
  }
  return candidates;
}

async function resolveApiToken(base, forceRefresh = false) {
  const stored = await chrome.storage.local.get({ apiToken: "", cachedTokens: {} });
  if (stored.apiToken && stored.apiToken.trim()) {
    return stored.apiToken.trim();
  }
  const cacheMap = stored.cachedTokens || {};
  if (!forceRefresh && cacheMap[base]) {
    return cacheMap[base];
  }
  try {
    const res = await fetch(`${base}/api/auth/token`, { method: "GET" });
    if (res.ok) {
      const data = await res.json();
      if (data && data.api_token) {
        cacheMap[base] = String(data.api_token);
        await chrome.storage.local.set({ cachedTokens: cacheMap });
        return cacheMap[base];
      }
    }
  } catch (_) {}
  return "";
}

async function resolveWorkingApiBase() {
  const candidates = await getCandidateBases();
  for (const base of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const res = await fetch(`${base}/api/health`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        await chrome.storage.local.set({ lastWorkingApiBase: base });
        await resolveApiToken(base, false);
        return { online: true, apiBase: base, data };
      }
    } catch (_) {
      // try next candidate
    }
  }
  const { apiBase } = await chrome.storage.local.get({ apiBase: "" });
  return { online: false, apiBase: normalizeBase(apiBase || DEFAULT_API_BASE), data: null };
}

async function postJsonToDaemon(endpointPath, payload) {
  const candidates = await getCandidateBases();
  let lastErr = null;

  for (const base of candidates) {
    try {
      let token = await resolveApiToken(base, false);
      let res = await fetch(`${base}${endpointPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { "X-Archive-Token": token } : {})
        },
        body: JSON.stringify(payload)
      });

      if (res.status === 401) {
        token = await resolveApiToken(base, true);
        if (token) {
          res = await fetch(`${base}${endpointPath}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Archive-Token": token
            },
            body: JSON.stringify(payload)
          });
        }
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      await chrome.storage.local.set({ lastWorkingApiBase: base });
      return await res.json();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Daemon unreachable");
}

async function enqueueOffline(payload) {
  const data = await chrome.storage.local.get({
    [QUEUE_KEY]: [],
    [QUEUE_META_KEY]: { droppedCount: 0, lastDropAt: "", maxItems: MAX_QUEUE_ITEMS }
  });
  let queue = Array.isArray(data[QUEUE_KEY]) ? data[QUEUE_KEY] : [];
  const meta = data[QUEUE_META_KEY] || { droppedCount: 0, lastDropAt: "", maxItems: MAX_QUEUE_ITEMS };
  const fp = snapshotFingerprint(payload);
  const alreadyQueued = queue.some((item) => item && item.__fp === fp);
  if (!alreadyQueued) {
    queue.push({ ...payload, __fp: fp, __queued_at: new Date().toISOString() });
    const res = compactOfflineQueue(queue, MAX_QUEUE_ITEMS);
    queue = res.queue;
    if (res.dropped > 0) {
      meta.droppedCount = (meta.droppedCount || 0) + res.dropped;
      meta.lastDropAt = new Date().toISOString();
    }
  }
  meta.maxItems = MAX_QUEUE_ITEMS;
  await chrome.storage.local.set({ [QUEUE_KEY]: queue, [QUEUE_META_KEY]: meta });
  if (meta.droppedCount > 0 || queue.length >= Math.floor(MAX_QUEUE_ITEMS * 0.8)) {
    try {
      chrome.action.setBadgeText({ text: "!" });
      chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
    } catch (_) {}
  }
  return { queuedCount: queue.length, droppedCount: meta.droppedCount || 0, maxItems: MAX_QUEUE_ITEMS };
}

async function flushOfflineQueue() {
  const data = await chrome.storage.local.get({
    [QUEUE_KEY]: [],
    [QUEUE_META_KEY]: { droppedCount: 0, lastDropAt: "", maxItems: MAX_QUEUE_ITEMS }
  });
  const queue = Array.isArray(data[QUEUE_KEY]) ? data[QUEUE_KEY] : [];
  if (!queue.length) return { flushed: 0, remaining: 0 };

  const remaining = [];
  let flushed = 0;
  for (const rawItem of queue) {
    const clean = { ...rawItem };
    delete clean.__fp;
    delete clean.__queued_at;
    try {
      await postJsonToDaemon("/api/ingest", clean);
      flushed++;
    } catch (_) {
      remaining.push(rawItem);
    }
  }
  const nextMeta =
    remaining.length === 0
      ? { droppedCount: 0, lastDropAt: "", maxItems: MAX_QUEUE_ITEMS }
      : { ...(data[QUEUE_META_KEY] || {}), maxItems: MAX_QUEUE_ITEMS };
  await chrome.storage.local.set({ [QUEUE_KEY]: remaining, [QUEUE_META_KEY]: nextMeta });
  if (remaining.length === 0) {
    try {
      chrome.action.setBadgeText({ text: "" });
    } catch (_) {}
  }
  return { flushed, remaining: remaining.length };
}

async function fetchImageAsDataUrl(url) {
  const resp = await fetch(url);
  if (!resp.ok) return null;
  const buf = await resp.arrayBuffer();
  const mime = resp.headers.get("content-type") || "image/png";
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return `data:${mime.split(";")[0]};base64,${btoa(binary)}`;
}

if (typeof chrome !== "undefined" && chrome.alarms) {
  chrome.alarms.create("flushQueue", { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === "flushQueue") {
      flushOfflineQueue();
    }
  });
}

if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;
    const tabId = sender && sender.tab ? sender.tab.id : undefined;

    if (msg.type === "INGEST_CONVERSATION") {
      postJsonToDaemon("/api/ingest", msg.payload)
        .then((result) => {
          chrome.storage.local.set({ lastSyncAt: new Date().toISOString(), lastSyncPlatform: msg.payload.platform });
          setTabBadge(tabId, "✓", "#16a34a");
          sendResponse({ ok: true, result });
        })
        .catch(async (err) => {
          const qInfo = await enqueueOffline(msg.payload);
          setTabBadge(tabId, qInfo.droppedCount > 0 ? "!" : "Q", qInfo.droppedCount > 0 ? "#dc2626" : "#d97706");
          sendResponse({
            ok: false,
            queued: true,
            queuedCount: qInfo.queuedCount,
            droppedCount: qInfo.droppedCount,
            error: String(err)
          });
        });
      return true;
    }

    if (msg.type === "RECONCILE_SIDEBAR") {
      postJsonToDaemon("/api/reconcile/sidebar", msg.payload)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (msg.type === "FETCH_IMAGE_B64") {
      fetchImageAsDataUrl(msg.url)
        .then((dataUrl) => sendResponse({ ok: !!dataUrl, dataUrl }))
        .catch(() => sendResponse({ ok: false, dataUrl: null }));
      return true;
    }

    if (msg.type === "CHECK_HEALTH") {
      resolveWorkingApiBase()
        .then((res) => sendResponse(res))
        .catch(() => sendResponse({ online: false, apiBase: DEFAULT_API_BASE }));
      return true;
    }

    if (msg.type === "FLUSH_QUEUE") {
      flushOfflineQueue().then(sendResponse);
      return true;
    }
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { compactOfflineQueue, snapshotFingerprint, MAX_QUEUE_ITEMS };
}
