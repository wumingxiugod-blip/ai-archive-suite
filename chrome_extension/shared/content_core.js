/**
 * Content script core: auto-detects active AI platform, observes conversation updates
 * with debounce, localizes images via session fetch, and dispatches payloads to background.js.
 */
(function () {
  "use strict";

  const DEBOUNCE_MS = 3500;
  let debounceTimer = null;
  let lastUrl = location.href;
  let lastSignature = "";
  let autoSyncEnabled = true;
  let isBatchRunning = false;
  let batchAbortRequested = false;

  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get({ autoSync: true }, (res) => {
      autoSyncEnabled = res.autoSync !== false;
    });
    chrome.storage.onChanged.addListener((changes) => {
      if (changes.autoSync) autoSyncEnabled = changes.autoSync.newValue !== false;
    });
  }

  async function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  async function localizeImageUrl(url) {
    if (!url) return null;
    if (url.startsWith("data:")) return url;
    try {
      const resp = await fetch(url, { credentials: "include" });
      if (!resp.ok) return null;
      const blob = await resp.blob();
      if (!blob.size || blob.size > 25 * 1024 * 1024) return null;
      return await blobToDataUrl(blob);
    } catch (_) {
      // Cross-origin CDN image: ask background service worker to fetch it
      try {
        const res = await chrome.runtime.sendMessage({ type: "FETCH_IMAGE_B64", url });
        return res && res.dataUrl ? res.dataUrl : null;
      } catch (__) {
        return null;
      }
    }
  }

  async function captureAndSend(force = false) {
    const adapter = window.AIArchiveAdapters && window.AIArchiveAdapters.getAdapterForUrl(location.href);
    if (!adapter) return { ok: false, reason: "unsupported_page" };

    const domToMd = window.AIArchiveDomToMd.domToMarkdown;
    const messages = adapter.extractMessages(domToMd);
    if (!messages || !messages.length) {
      return { ok: false, reason: "no_messages_found" };
    }

    const title = adapter.getTitle();
    const externalId = adapter.getConversationId(location.href);
    const sig = `${externalId}|${title}|${messages.length}|${messages.map(m => m.content.length).join(",")}`;
    if (!force && sig === lastSignature) {
      return { ok: true, status: "unchanged_client" };
    }

    // Download & inline images while user session cookies are active
    for (const msg of messages) {
      if (!msg.attachments || !msg.attachments.length) continue;
      for (const att of msg.attachments) {
        if (!att.data_url && att.original_url) {
          const dataUrl = await localizeImageUrl(att.original_url);
          if (dataUrl) att.data_url = dataUrl;
        }
      }
    }

    const payload = {
      platform: adapter.platform,
      external_id: externalId,
      title,
      url: location.href,
      source_type: "web",
      messages
    };

    try {
      const resp = await chrome.runtime.sendMessage({ type: "INGEST_CONVERSATION", payload });
      if (resp && resp.ok) {
        lastSignature = sig;
      }
      return resp || { ok: false };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  function scheduleCapture() {
    if (!autoSyncEnabled || isBatchRunning) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      captureAndSend(false);
    }, DEBOUNCE_MS);
  }

  // Observe DOM changes inside the chat container
  const observer = new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      lastSignature = "";
    }
    scheduleCapture();
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true
  });

  // Also capture when leaving the tab
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && autoSyncEnabled && !isBatchRunning) {
      captureAndSend(false);
    }
  });

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function sleepAbortable(ms) {
    const step = 150;
    for (let t = 0; t < ms; t += step) {
      if (batchAbortRequested) return false;
      await sleep(Math.min(step, ms - t));
    }
    return !batchAbortRequested;
  }

  function setBatchState(state) {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ googleAiBatchState: state });
    }
  }

  function getVisibleThreadButtons() {
    return Array.from(document.querySelectorAll("nav button[data-thread-id], button.qqMZif[data-thread-id]")).filter(btn => {
      const rect = btn.getBoundingClientRect ? btn.getBoundingClientRect() : { width: 1, height: 1 };
      return rect.width > 0 && rect.height > 0;
    });
  }

  async function ensureSidebarOpen() {
    let btns = getVisibleThreadButtons();
    if (btns.length > 0) return btns;
    const toggleBtn = document.querySelector(
      'button[aria-label="開啟側欄"], button[aria-label*="側欄"], button[aria-label*="sidebar" i], button[aria-label*="history" i]'
    );
    if (toggleBtn) {
      toggleBtn.click();
      for (let i = 0; i < 25; i++) {
        if (batchAbortRequested) return [];
        await sleep(200);
        btns = getVisibleThreadButtons();
        if (btns.length > 0) return btns;
      }
    }
    return btns;
  }

  function parseTotalHint(btns) {
    for (const b of btns) {
      const lbl = b.getAttribute("aria-label") || "";
      const m = lbl.match(/共\s*(\d+)\s*項/) || lbl.match(/of\s*(\d+)/i);
      if (m) return parseInt(m[1], 10) || 0;
    }
    return btns.length;
  }

  async function waitForThreadLoaded(expectedTid, adapter, domToMd) {
    const deadline = Date.now() + 14000;
    let settledSince = 0;
    let lastCount = -1;
    let lastLen = -1;

    while (Date.now() < deadline) {
      if (batchAbortRequested) return false;
      let curMtid = "";
      try {
        curMtid = new URL(location.href).searchParams.get("mtid") || "";
      } catch (_) {}

      const msgs = adapter.extractMessages(domToMd);
      const totalLen = msgs.reduce((acc, m) => acc + (m.content ? m.content.length : 0), 0);
      const hasAssistant = msgs.some(m => m.role === "assistant");

      if (curMtid === expectedTid && msgs.length > 0 && hasAssistant) {
        if (msgs.length === lastCount && totalLen === lastLen) {
          if (!settledSince) settledSince = Date.now();
          if (Date.now() - settledSince >= 900) return true;
        } else {
          settledSince = Date.now();
          lastCount = msgs.length;
          lastLen = totalLen;
        }
      }
      await sleep(250);
    }
    return true;
  }

  async function runGoogleAiBatch() {
    if (isBatchRunning) return { ok: false, reason: "already_running" };
    const adapter = window.AIArchiveAdapters && window.AIArchiveAdapters.getAdapterForUrl(location.href);
    if (!adapter || adapter.platform !== "google_ai") {
      return { ok: false, reason: "not_google_ai_page" };
    }

    isBatchRunning = true;
    batchAbortRequested = false;
    const domToMd = window.AIArchiveDomToMd.domToMarkdown;
    const visitedIds = new Set();
    let saved = 0;
    let errors = 0;
    let totalHint = 0;

    setBatchState({
      running: true,
      finished: false,
      done: 0,
      saved: 0,
      errors: 0,
      totalHint: 0,
      currentTitle: "正在展開側邊欄...",
      lastMessage: "準備開始批次同步"
    });

    try {
      while (!batchAbortRequested) {
        let btns = await ensureSidebarOpen();
        if (batchAbortRequested) break;
        if (!btns.length) {
          setBatchState({
            running: false,
            finished: false,
            done: visitedIds.size,
            saved,
            errors,
            totalHint,
            currentTitle: "",
            lastMessage: "找不到「最近的討論串」側欄項目，請先手動展開左側欄再試。"
          });
          break;
        }

        totalHint = Math.max(totalHint, parseTotalHint(btns), btns.length);
        let nextBtn = btns.find(b => !visitedIds.has(b.getAttribute("data-thread-id")));

        // Lazy-load more items by scrolling the last button into view
        let scrollTries = 0;
        while (!nextBtn && scrollTries < 6 && !batchAbortRequested) {
          const prevCount = btns.length;
          const lastBtn = btns[btns.length - 1];
          if (lastBtn && lastBtn.scrollIntoView) {
            lastBtn.scrollIntoView({ block: "end", behavior: "instant" });
          }
          const scroller = document.querySelector("nav div.cIl10d") || (lastBtn && lastBtn.closest("nav"));
          if (scroller) scroller.scrollTop = scroller.scrollHeight;

          setBatchState({
            running: true,
            finished: false,
            done: visitedIds.size,
            saved,
            errors,
            totalHint,
            currentTitle: "正在往下捲動載入更多討論串...",
            lastMessage: `已載入 ${prevCount} 筆，嘗試載入下一批...`
          });

          if (!(await sleepAbortable(1300))) break;
          btns = await ensureSidebarOpen();
          totalHint = Math.max(totalHint, parseTotalHint(btns), btns.length);
          nextBtn = btns.find(b => !visitedIds.has(b.getAttribute("data-thread-id")));
          if (btns.length <= prevCount) {
            scrollTries++;
          } else {
            scrollTries = 0;
          }
        }

        if (!nextBtn || batchAbortRequested) break;

        const tid = nextBtn.getAttribute("data-thread-id");
        const titleEl = nextBtn.querySelector(".Se0jFd");
        const title = ((titleEl && titleEl.textContent) || nextBtn.getAttribute("aria-label") || tid).trim();
        visitedIds.add(tid);

        setBatchState({
          running: true,
          finished: false,
          done: visitedIds.size,
          saved,
          errors,
          totalHint,
          currentTitle: title,
          lastMessage: `正在開啟並存檔第 ${visitedIds.size} / ${totalHint || "?"} 篇...`
        });

        if (nextBtn.scrollIntoView) {
          nextBtn.scrollIntoView({ block: "center", behavior: "instant" });
        }
        nextBtn.click();

        await waitForThreadLoaded(tid, adapter, domToMd);
        if (batchAbortRequested) break;

        const res = await captureAndSend(true);
        if (res && (res.ok || res.queued)) {
          saved++;
        } else {
          errors++;
        }

        if (!(await sleepAbortable(700))) break;
      }

      const stoppedByUser = batchAbortRequested;
      setBatchState({
        running: false,
        finished: !stoppedByUser,
        done: visitedIds.size,
        saved,
        errors,
        totalHint,
        currentTitle: "",
        lastMessage: stoppedByUser
          ? `已手動停止（已處理 ${visitedIds.size} 篇，成功 ${saved} 篇）`
          : `批次同步完成！共處理 ${visitedIds.size} 篇，成功存檔 ${saved} 篇${errors ? `，略過/失敗 ${errors} 篇` : ""}`
      });
    } finally {
      isBatchRunning = false;
      batchAbortRequested = false;
    }

    return { ok: true, done: visitedIds.size, saved, errors };
  }

  // Listen for manual sync and batch requests from popup.js
  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === "GET_PAGE_INFO") {
        const adapter = window.AIArchiveAdapters.getAdapterForUrl(location.href);
        sendResponse({
          supported: !!adapter,
          platform: adapter ? adapter.platform : null,
          label: adapter ? adapter.label : null,
          title: adapter ? adapter.getTitle() : document.title,
          batchRunning: isBatchRunning
        });
        return true;
      }
      if (msg && msg.type === "FORCE_SYNC_NOW") {
        captureAndSend(true).then(sendResponse);
        return true;
      }
      if (msg && msg.type === "START_GOOGLE_AI_BATCH") {
        runGoogleAiBatch();
        sendResponse({ ok: true, started: true });
        return true;
      }
      if (msg && msg.type === "STOP_GOOGLE_AI_BATCH") {
        batchAbortRequested = true;
        sendResponse({ ok: true, stopping: true });
        return true;
      }
    });
  }

  // Initial delayed capture after page settles
  setTimeout(() => {
    if (autoSyncEnabled && !isBatchRunning) captureAndSend(false);
  }, 4000);
})();
