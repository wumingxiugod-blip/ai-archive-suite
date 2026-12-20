/**
 * Chrome MV3 Background Service Worker:
 * - Relays conversation payloads & sidebar reconciliation to local Life Archive Suite daemon
 * - Auto-bootstraps local X-Archive-Token via extension-only /api/auth/token (or uses manual override)
 * - Auto-fallback between http://127.0.0.1:18765 and http://127.0.0.1:3000
 * - Preserves chronological distinct snapshots in offline queue (up to 500 items with smart compaction) so edits/deletes are never lost
 */

const DEFAULT_API_BASE = "http://127.0.0.1:18765";
const FALLBACK_API_BASES = ["http://127.0.0.1:18765", "http://127.0.0.1:3000"];
const QUEUE_KEY = "offlineQueue";
const QUEUE_META_KEY = "offlineQueueMeta";
const MAX_QUEUE_ITEMS = 500;

function getExtensionVersion() {
  try {
    return String((chrome.runtime.getManifest && chrome.runtime.getManifest().version) || "3.2.0");
  } catch (_) {
    return "3.2.0";
  }
}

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

let activeFlushPromise = null;

function createHttpError(message, httpStatus = 0, authFailed = false) {
  const err = new Error(message);
  err.httpStatus = httpStatus;
  err.authFailed = authFailed;
  return err;
}

async function resolveApiTokenDetails(base, forceRefresh = false) {
  const stored = await chrome.storage.local.get({ apiToken: "", cachedTokens: {} });
  if (stored.apiToken && stored.apiToken.trim()) {
    return { token: stored.apiToken.trim(), manual: true, status: 200, error: "" };
  }
  const cacheMap = stored.cachedTokens || {};
  if (!forceRefresh && cacheMap[base]) {
    return { token: cacheMap[base], manual: false, status: 200, error: "" };
  }
  try {
    // MV3 extensions with host_permissions only include Origin header on non-GET/HEAD requests
    let res = await fetch(`${base}/api/auth/token`, { method: "POST" });
    if (res.status === 404 || res.status === 405) {
      res = await fetch(`${base}/api/auth/token`, { method: "GET" });
    }
    if (res.ok) {
      const data = await res.json();
      if (data && data.api_token) {
        cacheMap[base] = String(data.api_token);
        await chrome.storage.local.set({ cachedTokens: cacheMap });
        return { token: cacheMap[base], manual: false, status: res.status, error: "" };
      }
    }
    let detail = "";
    try {
      const errBody = await res.json();
      if (errBody && errBody.detail) detail = String(errBody.detail);
    } catch (_) {}
    return {
      token: "",
      manual: false,
      status: res.status,
      error: detail || `HTTP ${res.status}`
    };
  } catch (err) {
    return { token: "", manual: false, status: 0, error: String(err) };
  }
}

async function resolveApiToken(base, forceRefresh = false) {
  const info = await resolveApiTokenDetails(base, forceRefresh);
  return info.token;
}

async function resolveWorkingApiBase() {
  const candidates = await getCandidateBases();
  for (const base of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`${base}/api/health?extension_version=${encodeURIComponent(getExtensionVersion())}`, {
        headers: { "X-Extension-Version": getExtensionVersion() },
        signal: controller.signal
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        await chrome.storage.local.set({ lastWorkingApiBase: base });
        const auth = await resolveApiTokenDetails(base, true);
        let authOk = Boolean(auth.token);
        let authStatus = auth.status || (authOk ? 200 : 401);
        let authError = auth.error || "";
        if (authOk && auth.manual) {
          try {
            const verifyRes = await fetch(`${base}/api/life-stages`, {
              method: "GET",
              headers: { "X-Archive-Token": auth.token }
            });
            if (!verifyRes.ok) {
              authOk = false;
              authStatus = verifyRes.status;
              authError = `手動 API Token 驗證失敗 (HTTP ${verifyRes.status})`;
            }
          } catch (_) {}
        }
        return { online: true, authOk, authStatus, authError, apiBase: base, data };
      }
    } catch (_) {
      // try next candidate
    }
  }
  const { apiBase } = await chrome.storage.local.get({ apiBase: "" });
  return { online: false, authOk: false, authStatus: 0, authError: "", apiBase: normalizeBase(apiBase || DEFAULT_API_BASE), data: null };
}

async function postJsonToDaemon(endpointPath, payload) {
  const candidates = await getCandidateBases();
  let lastErr = null;

  for (const base of candidates) {
    try {
      let auth = await resolveApiTokenDetails(base, false);
      if (!auth.token) {
        if (auth.status > 0) {
          const isAuth = auth.status === 401 || auth.status === 403;
          throw createHttpError(auth.error || `HTTP ${auth.status}`, auth.status, isAuth);
        }
        throw createHttpError(auth.error || "Daemon unreachable", 0, false);
      }

      let res = await fetch(`${base}${endpointPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Archive-Token": auth.token,
          "X-Extension-Version": getExtensionVersion()
        },
        body: JSON.stringify(payload)
      });

      if (res.status === 401 && !auth.manual) {
        auth = await resolveApiTokenDetails(base, true);
        if (auth.token) {
          res = await fetch(`${base}${endpointPath}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Archive-Token": auth.token,
              "X-Extension-Version": getExtensionVersion()
            },
            body: JSON.stringify(payload)
          });
        } else if (auth.status > 0) {
          const isAuth = auth.status === 401 || auth.status === 403;
          throw createHttpError(auth.error || `HTTP ${auth.status}`, auth.status, isAuth);
        }
      }

      if (!res.ok) {
        let detail = "";
        try {
          const errBody = await res.json();
          if (errBody && errBody.detail) detail = String(errBody.detail);
        } catch (_) {}
        const isAuth = res.status === 401 || res.status === 403;
        throw createHttpError(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`, res.status, isAuth);
      }
      await chrome.storage.local.set({ lastWorkingApiBase: base });
      return await res.json();
    } catch (err) {
      if (!lastErr || !lastErr.authFailed || (err && (err.authFailed || (err.httpStatus && err.httpStatus > 0)))) {
        lastErr = err;
      }
    }
  }
  throw lastErr || createHttpError("Daemon unreachable", 0, false);
}

async function getJsonFromDaemon(endpointPath) {
  const candidates = await getCandidateBases();
  let lastErr = null;
  for (const base of candidates) {
    try {
      let auth = await resolveApiTokenDetails(base, false);
      if (!auth.token) {
        if (auth.status > 0) {
          const isAuth = auth.status === 401 || auth.status === 403;
          throw createHttpError(auth.error || `HTTP ${auth.status}`, auth.status, isAuth);
        }
        throw createHttpError(auth.error || "Daemon unreachable", 0, false);
      }

      let res = await fetch(`${base}${endpointPath}`, {
        method: "GET",
        headers: {
          "X-Archive-Token": auth.token,
          "X-Extension-Version": getExtensionVersion()
        }
      });

      if (res.status === 401 && !auth.manual) {
        auth = await resolveApiTokenDetails(base, true);
        if (auth.token) {
          res = await fetch(`${base}${endpointPath}`, {
            method: "GET",
            headers: { "X-Archive-Token": auth.token }
          });
        }
      }

      if (!res.ok) {
        const isAuth = res.status === 401 || res.status === 403;
        throw createHttpError(`HTTP ${res.status}`, res.status, isAuth);
      }
      await chrome.storage.local.set({ lastWorkingApiBase: base });
      return await res.json();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || createHttpError("Daemon unreachable", 0, false);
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

async function flushOfflineQueueInternal() {
  const data = await chrome.storage.local.get({
    [QUEUE_KEY]: [],
    [QUEUE_META_KEY]: { droppedCount: 0, lastDropAt: "", maxItems: MAX_QUEUE_ITEMS }
  });
  const queue = Array.isArray(data[QUEUE_KEY]) ? data[QUEUE_KEY] : [];
  if (!queue.length) return { flushed: 0, remaining: 0, lastError: "", authFailed: false, httpStatus: 0 };

  const remaining = [];
  let flushed = 0;
  let lastError = "";
  let authFailed = false;
  let httpStatus = 0;
  for (let i = 0; i < queue.length; i++) {
    const rawItem = queue[i];
    const clean = { ...rawItem };
    delete clean.__fp;
    delete clean.__queued_at;
    try {
      await postJsonToDaemon("/api/ingest", clean);
      flushed++;
    } catch (err) {
      lastError = err && err.message ? err.message : String(err);
      authFailed = Boolean(err && err.authFailed);
      httpStatus = (err && err.httpStatus) || 0;
      if (!httpStatus || authFailed) {
        remaining.push(...queue.slice(i));
        break;
      }
      remaining.push(rawItem);
    }
  }
  const prevMeta = data[QUEUE_META_KEY] || { droppedCount: 0, lastDropAt: "", maxItems: MAX_QUEUE_ITEMS };
  const nextMeta =
    remaining.length === 0
      ? { droppedCount: 0, lastDropAt: "", maxItems: MAX_QUEUE_ITEMS }
      : { ...prevMeta, maxItems: MAX_QUEUE_ITEMS };
  const storagePatch = { [QUEUE_KEY]: remaining, [QUEUE_META_KEY]: nextMeta };
  if (flushed > 0) {
    storagePatch.lastSyncAt = new Date().toISOString();
  }
  await chrome.storage.local.set(storagePatch);
  try {
    if (remaining.length === 0) {
      chrome.action.setBadgeText({ text: "" });
    } else if ((nextMeta.droppedCount || 0) > 0 || remaining.length >= Math.floor(MAX_QUEUE_ITEMS * 0.8)) {
      chrome.action.setBadgeText({ text: "!" });
      chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
    }
  } catch (_) {}
  return { flushed, remaining: remaining.length, lastError, authFailed, httpStatus };
}

function flushOfflineQueue() {
  if (!activeFlushPromise) {
    activeFlushPromise = flushOfflineQueueInternal().finally(() => {
      activeFlushPromise = null;
    });
  }
  return activeFlushPromise;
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
          const httpStatus = (err && err.httpStatus) || 0;
          const authFailed = Boolean(err && err.authFailed);
          setTabBadge(tabId, qInfo.droppedCount > 0 || authFailed ? "!" : "Q", qInfo.droppedCount > 0 || authFailed ? "#dc2626" : "#d97706");
          sendResponse({
            ok: false,
            queued: true,
            queuedCount: qInfo.queuedCount,
            droppedCount: qInfo.droppedCount,
            httpStatus,
            authFailed,
            error: (err && err.message) || String(err)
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

    if (msg.type === "FETCH_ARCHIVED_EXTERNAL_IDS") {
      const platform = encodeURIComponent(String(msg.platform || ""));
      const accountId = encodeURIComponent(String(msg.account_id || ""));
      const qs = accountId ? `?platform=${platform}&account_id=${accountId}` : `?platform=${platform}`;
      getJsonFromDaemon(`/api/conversations/external-ids${qs}`)
        .then((res) =>
          sendResponse({
            ok: true,
            external_ids: Array.isArray(res && res.external_ids) ? res.external_ids : [],
            conversations: Array.isArray(res && res.conversations) ? res.conversations : []
          })
        )
        .catch((err) => sendResponse({ ok: false, external_ids: [], conversations: [], error: String(err) }));
      return true;
    }
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    compactOfflineQueue,
    snapshotFingerprint,
    resolveApiTokenDetails,
    resolveApiToken,
    postJsonToDaemon,
    getJsonFromDaemon,
    flushOfflineQueue,
    MAX_QUEUE_ITEMS
  };
}
