/**
 * Chrome MV3 Background Service Worker:
 * - Relays conversation payloads to local Python daemon (http://127.0.0.1:18765)
 * - Shows a crisp green "✓" badge on the extension icon when saved (or amber "Q" when queued offline)
 * - Fetches cross-origin CDN images on behalf of content scripts
 * - Maintains an offline queue in chrome.storage.local when the daemon is temporarily stopped
 */

const DEFAULT_API_BASE = "http://127.0.0.1:18765";
const QUEUE_KEY = "offlineQueue";
const MAX_QUEUE_ITEMS = 50;

function setTabBadge(tabId, text, color) {
  if (typeof tabId !== "number") return;
  try {
    chrome.action.setBadgeText({ tabId, text });
    chrome.action.setBadgeBackgroundColor({ tabId, color });
  } catch (_) {}
}

async function getApiBase() {
  const { apiBase } = await chrome.storage.local.get({ apiBase: DEFAULT_API_BASE });
  return (apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
}

async function postToDaemon(payload) {
  const base = await getApiBase();
  const res = await fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return await res.json();
}

async function enqueueOffline(payload) {
  const data = await chrome.storage.local.get({ [QUEUE_KEY]: [] });
  const queue = Array.isArray(data[QUEUE_KEY]) ? data[QUEUE_KEY] : [];
  const idx = queue.findIndex(
    item => item.platform === payload.platform && item.external_id === payload.external_id
  );
  if (idx >= 0) {
    queue[idx] = payload;
  } else {
    queue.push(payload);
    if (queue.length > MAX_QUEUE_ITEMS) queue.shift();
  }
  await chrome.storage.local.set({ [QUEUE_KEY]: queue });
  return queue.length;
}

async function flushOfflineQueue() {
  const data = await chrome.storage.local.get({ [QUEUE_KEY]: [] });
  const queue = Array.isArray(data[QUEUE_KEY]) ? data[QUEUE_KEY] : [];
  if (!queue.length) return { flushed: 0, remaining: 0 };

  const remaining = [];
  let flushed = 0;
  for (const item of queue) {
    try {
      await postToDaemon(item);
      flushed++;
    } catch (_) {
      remaining.push(item);
    }
  }
  await chrome.storage.local.set({ [QUEUE_KEY]: remaining });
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

chrome.alarms.create("flushQueue", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "flushQueue") {
    flushOfflineQueue();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  const tabId = sender && sender.tab ? sender.tab.id : undefined;

  if (msg.type === "INGEST_CONVERSATION") {
    postToDaemon(msg.payload)
      .then((result) => {
        chrome.storage.local.set({ lastSyncAt: new Date().toISOString(), lastSyncPlatform: msg.payload.platform });
        setTabBadge(tabId, "✓", "#16a34a");
        sendResponse({ ok: true, result });
      })
      .catch(async (err) => {
        const queuedCount = await enqueueOffline(msg.payload);
        setTabBadge(tabId, "Q", "#d97706");
        sendResponse({ ok: false, queued: true, queuedCount, error: String(err) });
      });
    return true;
  }

  if (msg.type === "FETCH_IMAGE_B64") {
    fetchImageAsDataUrl(msg.url)
      .then((dataUrl) => sendResponse({ ok: !!dataUrl, dataUrl }))
      .catch(() => sendResponse({ ok: false, dataUrl: null }));
    return true;
  }

  if (msg.type === "CHECK_HEALTH") {
    getApiBase()
      .then((base) => fetch(`${base}/api/health`))
      .then((r) => r.json())
      .then((data) => sendResponse({ online: true, data }))
      .catch(() => sendResponse({ online: false }));
    return true;
  }

  if (msg.type === "FLUSH_QUEUE") {
    flushOfflineQueue().then(sendResponse);
    return true;
  }
});
