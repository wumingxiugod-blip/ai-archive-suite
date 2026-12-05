/**
 * Content script core:
 * - Auto-detects active AI platform & account_id (10 platforms incl. Google AI Studio)
 * - Streaming-in-progress guard (waits until AI finishes streaming so partial answers never trigger false deletes)
 * - Virtual-scroll partial snapshot guard (marks scrolled-down DOM views as is_partial_snapshot)
 * - Listens to MAIN-world network_interceptor for exact server timestamps (timestamp_source: "source")
 * - Persists messageFirstSeenMap in chrome.storage.local (LRU up to 2000 keys) keyed by platform_msg_id
 * - Periodically reconciles visible sidebar conversation IDs to auto-detect platform-level deleted chats
 * - Preserves full Google AI Mode sidebar batch backup & file-upload card handling
 */
(function (root) {
  "use strict";

  const DEBOUNCE_MS = 3500;
  const STREAMING_RETRY_MS = 2500;
  const FIRST_SEEN_STORAGE_KEY = "messageFirstSeenCache";
  const MAX_FIRST_SEEN_KEYS = 2000;
  const SIDEBAR_RECONCILE_INTERVAL_MS = 45000;

  let debounceTimer = null;
  let lastUrl = typeof location !== "undefined" ? location.href : "";
  let lastSignature = "";
  let autoSyncEnabled = true;
  let accountOverrides = {};
  let excludedPlatforms = [];
  let excludedConversations = {};
  let batchRunning = false;
  let lastReconcileAt = 0;

  const messageFirstSeenMap = new Map();
  const networkTimestampMap = new Map();
  const networkTextTimestampMap = new Map();
  const networkModelMap = new Map();
  const networkCitationsMap = new Map();
  let networkMetadata = {
    model_name: "",
    system_prompt: "",
    custom_instructions: "",
    project_name: "",
    model_params: {}
  };
  let firstSeenSaveTimer = null;

  function resetPerConversationNetworkState() {
    networkMetadata = {
      model_name: "",
      system_prompt: "",
      custom_instructions: "",
      project_name: "",
      model_params: {}
    };
    networkModelMap.clear();
    networkCitationsMap.clear();
  }

  function isExcludedTarget(platform, externalId, platformsList = excludedPlatforms, convMap = excludedConversations) {
    const cleanPlatform = String(platform || "").trim().toLowerCase();
    const cleanExtId = String(externalId || "").trim();
    const key = cleanPlatform && cleanExtId ? `${cleanPlatform}:${cleanExtId}` : "";
    if (Array.isArray(platformsList) && cleanPlatform && platformsList.includes(cleanPlatform)) {
      return { excluded: true, reason: "excluded_platform", key };
    }
    if (convMap && typeof convMap === "object" && key && convMap[key]) {
      return { excluded: true, reason: "excluded_conversation", key };
    }
    return { excluded: false, reason: "", key };
  }

  function normalizeHintKey(text) {
    return String(text || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 80);
  }

  function persistFirstSeenCache() {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
    clearTimeout(firstSeenSaveTimer);
    firstSeenSaveTimer = setTimeout(() => {
      try {
        while (messageFirstSeenMap.size > MAX_FIRST_SEEN_KEYS) {
          const oldestKey = messageFirstSeenMap.keys().next().value;
          messageFirstSeenMap.delete(oldestKey);
        }
        chrome.storage.local.set({
          [FIRST_SEEN_STORAGE_KEY]: Object.fromEntries(messageFirstSeenMap.entries())
        });
      } catch (_) {}
    }, 1000);
  }

  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(
      {
        autoSync: true,
        accountOverrides: {},
        excludedPlatforms: [],
        excludedConversations: {},
        [FIRST_SEEN_STORAGE_KEY]: {}
      },
      (res) => {
        autoSyncEnabled = res.autoSync !== false;
        accountOverrides = res.accountOverrides || {};
        excludedPlatforms = Array.isArray(res.excludedPlatforms) ? res.excludedPlatforms : [];
        excludedConversations = res.excludedConversations && typeof res.excludedConversations === "object" ? res.excludedConversations : {};
        const cached = res[FIRST_SEEN_STORAGE_KEY] || {};
        for (const [k, v] of Object.entries(cached)) {
          if (typeof v === "string" && v) messageFirstSeenMap.set(k, v);
        }
      }
    );
    chrome.storage.onChanged.addListener((changes) => {
      if (changes.autoSync) autoSyncEnabled = changes.autoSync.newValue !== false;
      if (changes.accountOverrides) accountOverrides = changes.accountOverrides.newValue || {};
      if (changes.excludedPlatforms) {
        excludedPlatforms = Array.isArray(changes.excludedPlatforms.newValue) ? changes.excludedPlatforms.newValue : [];
      }
      if (changes.excludedConversations) {
        excludedConversations =
          changes.excludedConversations.newValue && typeof changes.excludedConversations.newValue === "object"
            ? changes.excludedConversations.newValue
            : {};
      }
    });
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("message", (event) => {
      if (event.source !== window || !event.data || event.data.source !== "ai-archive-net") return;
      if (event.data.type === "AI_ARCHIVE_NET_TIMESTAMPS") {
        const entries = Array.isArray(event.data.entries) ? event.data.entries : [];
        for (const item of entries) {
          if (!item || !item.created_at) continue;
          if (item.id) {
            networkTimestampMap.set(String(item.id), String(item.created_at));
          }
          if (item.text_hint) {
            const hKey = normalizeHintKey(item.text_hint);
            if (hKey && !networkTextTimestampMap.has(hKey)) {
              networkTextTimestampMap.set(hKey, String(item.created_at));
            }
          }
        }
        return;
      }
      if (event.data.type === "AI_ARCHIVE_NET_METADATA" && event.data.metadata) {
        const md = event.data.metadata;
        if (md.model_name) networkMetadata.model_name = String(md.model_name).trim();
        if (md.system_prompt) networkMetadata.system_prompt = String(md.system_prompt).trim();
        if (md.custom_instructions) networkMetadata.custom_instructions = String(md.custom_instructions).trim();
        if (md.project_name) networkMetadata.project_name = String(md.project_name).trim();
        if (md.model_params && typeof md.model_params === "object") {
          networkMetadata.model_params = { ...networkMetadata.model_params, ...md.model_params };
        }
        if (md.message_models && typeof md.message_models === "object") {
          for (const [k, v] of Object.entries(md.message_models)) {
            if (k && v) networkModelMap.set(String(k), String(v));
          }
        }
        if (md.message_citations && typeof md.message_citations === "object") {
          for (const [k, list] of Object.entries(md.message_citations)) {
            if (k && Array.isArray(list) && list.length) {
              const existing = networkCitationsMap.get(String(k)) || [];
              const seen = new Set(existing.map((c) => c.url));
              const merged = [...existing];
              for (const item of list) {
                if (item && item.url && !seen.has(item.url)) {
                  seen.add(item.url);
                  merged.push(item);
                }
              }
              networkCitationsMap.set(String(k), merged.slice(0, 30));
            }
          }
        }
      }
    });
  }

  function resolveAccountId(adapter) {
    if (!adapter) return "default";
    const manual = (accountOverrides[adapter.platform] || "").trim();
    if (manual) return manual;
    if (typeof adapter.getAccountId === "function") {
      return adapter.getAccountId(location.href) || "default";
    }
    return "default";
  }

  function detectPartialScrollView() {
    if (typeof document === "undefined") return false;
    try {
      const main = document.querySelector("main") || document.querySelector("[role='main']");
      if (main) {
        // Check main or its scrollable child containers
        const candidates = [main, ...Array.from(main.querySelectorAll("div")).slice(0, 30)];
        for (const el of candidates) {
          if (el.scrollHeight > el.clientHeight + 400 && el.scrollTop > 200) {
            return true;
          }
        }
      }
      if (typeof window !== "undefined" && window.scrollY > 300) {
        return true;
      }
    } catch (_) {}
    return false;
  }

  function showSavedToast(text, bgColor = "#15803d") {
    try {
      let el = document.getElementById("ai-archive-saved-toast");
      if (!el) {
        el = document.createElement("div");
        el.id = "ai-archive-saved-toast";
        Object.assign(el.style, {
          position: "fixed",
          right: "18px",
          bottom: "18px",
          zIndex: "2147483647",
          padding: "7px 13px",
          borderRadius: "999px",
          color: "#ffffff",
          fontSize: "12px",
          fontWeight: "600",
          fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Microsoft JhengHei', sans-serif",
          boxShadow: "0 6px 20px rgba(0,0,0,0.32)",
          pointerEvents: "none",
          transition: "opacity 0.25s ease",
          opacity: "0"
        });
        document.documentElement.appendChild(el);
      }
      el.style.background = bgColor;
      el.textContent = text;
      el.style.opacity = "1";
      clearTimeout(el._hideTimer);
      el._hideTimer = setTimeout(() => {
        el.style.opacity = "0";
      }, 2500);
    } catch (_) {}
  }

  async function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  async function localizeSafeUrl(url) {
    if (!url || !/^(https?:|blob:|data:)/i.test(url)) return null;
    if (url.startsWith("data:")) return url;
    try {
      const resp = await fetch(url, { credentials: "include" });
      if (!resp.ok) return null;
      const blob = await resp.blob();
      if (!blob.size || blob.size > 25 * 1024 * 1024) return null;
      return await blobToDataUrl(blob);
    } catch (_) {
      try {
        if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
          const res = await chrome.runtime.sendMessage({ type: "FETCH_IMAGE_B64", url });
          return res && res.dataUrl ? res.dataUrl : null;
        }
      } catch (__) {}
      return null;
    }
  }

  async function finalizeMessageAttachments(messages, fetcher = localizeSafeUrl) {
    for (const msg of messages) {
      const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
      if (!atts.length) continue;

      const noteLines = [];
      for (const att of atts) {
        const targetUrl = att.original_url || att.preview_url || "";
        if (targetUrl) {
          const dataUrl = await fetcher(targetUrl);
          if (dataUrl) {
            att.data_url = dataUrl;
            continue;
          }
        }
        if (att.kind === "file" || att.filename) {
          const fname = att.filename || att.alt || "uploaded_file";
          const ftype = att.file_type ? ` (${att.file_type})` : "";
          noteLines.push(`> 📎 上傳附件：**${fname}**${ftype}（原檔內容未從網頁端取得，僅保留附件資訊）`);
        }
      }

      if (noteLines.length) {
        const existing = (msg.content || "").trim();
        const additions = noteLines.filter(line => !existing.includes(line));
        if (additions.length) {
          msg.content = existing ? `${existing}\n\n${additions.join("\n")}` : additions.join("\n");
        }
      }
    }
    return messages;
  }

  function collectGoogleAiSidebarThreads(doc = document) {
    const rawEls = Array.from(
      doc.querySelectorAll(
        "nav a, aside a, [role='navigation'] a, [role='navigation'] [role='listitem'], [role='navigation'] button, nav button, aside button, [data-thread-id], [data-conversation-id]"
      )
    );
    const SKIP_LABELS = /^(新對話|New chat|開始新對話|隱藏|展開|設定|Settings|搜尋|Search|登入|Sign in|刪除|Delete|更多|More|關閉|Close|返回|Back|歷史紀錄|History)$/i;
    const seenKeys = new Set();
    const items = [];

    for (let idx = 0; idx < rawEls.length; idx++) {
      const el = rawEls[idx];
      if (typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        if ((rect.width > 0 || rect.height > 0) && (rect.width < 40 || rect.height < 16 || rect.left > 440)) {
          continue;
        }
      }

      const href = (el.getAttribute && el.getAttribute("href")) || "";
      const aria = (el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title"))) || "";
      const threadId = (el.getAttribute && (el.getAttribute("data-thread-id") || el.getAttribute("data-conversation-id"))) || "";
      const visibleText = (el.textContent || "").trim().replace(/\s+/g, " ");
      const childImg = el.querySelector ? el.querySelector("img") : null;
      const imgAlt = childImg ? (childImg.getAttribute("alt") || "").trim() : "";

      const isThreadLink = /udm=50/i.test(href) || Boolean(threadId);
      const hasAttachmentThumb = Boolean(childImg) && (isThreadLink || Boolean(aria));

      const rawLabel = visibleText || aria || imgAlt || (threadId ? `討論串 ${threadId}` : "") || (isThreadLink ? `檔案/圖片對話 #${items.length + 1}` : "");
      if (!rawLabel) continue;
      if (SKIP_LABELS.test(rawLabel) || SKIP_LABELS.test(visibleText)) continue;
      if (!isThreadLink && !hasAttachmentThumb && !aria && visibleText.length > 140) continue;
      if (!isThreadLink && !hasAttachmentThumb && !aria && visibleText.length < 2) continue;

      const dedupKey = threadId || href || (aria ? `aria:${aria}` : `txt:${visibleText}:${idx}`);
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);

      items.push({
        el,
        label: rawLabel.slice(0, 80),
        href,
        threadId,
        key: dedupKey
      });
    }
    return items;
  }

  async function maybeReconcileSidebar(adapter, accountId) {
    if (!adapter || typeof adapter.extractSidebarConversationIds !== "function") return;
    if (isExcludedTarget(adapter.platform, "").excluded) return;
    const nowMs = Date.now();
    if (nowMs - lastReconcileAt < SIDEBAR_RECONCILE_INTERVAL_MS) return;

    const snap =
      window.AIArchiveAdapters && typeof window.AIArchiveAdapters.extractSidebarSnapshot === "function"
        ? window.AIArchiveAdapters.extractSidebarSnapshot(adapter, document)
        : {
            visible_ids: adapter.extractSidebarConversationIds() || [],
            is_collapsed: false,
            is_filtered: false,
            sidebar_complete: false,
          };

    // Never reconcile when sidebar is collapsed, filtered by search, or has < 2 links
    if (snap.is_collapsed || snap.is_filtered || !Array.isArray(snap.visible_ids) || snap.visible_ids.length < 2) {
      return;
    }

    lastReconcileAt = nowMs;
    try {
      await chrome.runtime.sendMessage({
        type: "RECONCILE_SIDEBAR",
        payload: {
          platform: adapter.platform,
          account_id: accountId,
          visible_external_ids: snap.visible_ids,
          sidebar_complete: Boolean(snap.sidebar_complete),
          is_filtered: Boolean(snap.is_filtered),
          is_collapsed: Boolean(snap.is_collapsed),
          threshold: 2
        }
      });
    } catch (_) {}
  }

  async function captureAndSend(force = false, explicitAccountId = "") {
    const adapter = window.AIArchiveAdapters && window.AIArchiveAdapters.getAdapterForUrl(location.href);
    if (!adapter) return { ok: false, reason: "unsupported_page" };

    const streaming = Boolean(
      window.AIArchiveAdapters &&
        typeof window.AIArchiveAdapters.isPageStreaming === "function" &&
        window.AIArchiveAdapters.isPageStreaming(document)
    );
    if (streaming && !force) {
      // Wait for AI streaming to finish before sending snapshot (prevents half-answer false deletes)
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => captureAndSend(false), STREAMING_RETRY_MS);
      return { ok: true, status: "deferred_streaming" };
    }

    const domToMd = window.AIArchiveDomToMd.domToMarkdown;
    const messages = adapter.extractMessages(domToMd);
    if (!messages || !messages.length) {
      return { ok: false, reason: "no_messages_or_attachments_found" };
    }

    await finalizeMessageAttachments(messages);

    const accountId = (explicitAccountId || "").trim() || resolveAccountId(adapter);
    const title = adapter.getTitle(messages);
    const externalId = adapter.getConversationId(location.href, messages);

    const exclusion = isExcludedTarget(adapter.platform, externalId);
    if (exclusion.excluded && !force) {
      return { ok: false, reason: exclusion.reason, excluded: true, accountId, title };
    }

    const domMeta =
      window.AIArchiveAdapters && typeof window.AIArchiveAdapters.extractPlatformMetadata === "function"
        ? window.AIArchiveAdapters.extractPlatformMetadata(adapter.platform, document)
        : { model_name: "", system_prompt: "", custom_instructions: "", project_name: "", model_params: {} };

    const mergedModelName = (networkMetadata.model_name || domMeta.model_name || "").trim();
    const mergedSystemPrompt = (domMeta.system_prompt || networkMetadata.system_prompt || "").trim();
    const mergedCustomInstructions = (domMeta.custom_instructions || networkMetadata.custom_instructions || "").trim();
    const mergedProjectName = (networkMetadata.project_name || domMeta.project_name || "").trim();
    const mergedModelParams = {
      ...(domMeta.model_params || {}),
      ...(networkMetadata.model_params || {})
    };

    // Stamp timestamps, model_name, and citations
    const captureIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    let cacheDirty = false;
    let lastAssistantIdx = -1;
    messages.forEach((m, idx) => {
      if (m.role === "assistant") lastAssistantIdx = idx;

      if (!m.model_name && m.platform_msg_id && networkModelMap.has(m.platform_msg_id)) {
        m.model_name = networkModelMap.get(m.platform_msg_id);
      } else if (!m.model_name && m.role === "assistant" && mergedModelName) {
        m.model_name = mergedModelName;
      }

      if (m.platform_msg_id && networkCitationsMap.has(m.platform_msg_id)) {
        const netCits = networkCitationsMap.get(m.platform_msg_id) || [];
        const domCits = Array.isArray(m.citations) ? m.citations : [];
        const seen = new Set(domCits.map((c) => c.url));
        const combined = [...domCits];
        for (const c of netCits) {
          if (c && c.url && !seen.has(c.url)) {
            seen.add(c.url);
            combined.push(c);
          }
        }
        if (combined.length) m.citations = combined.slice(0, 30);
      }

      if (m.platform_msg_id && networkTimestampMap.has(m.platform_msg_id)) {
        m.created_at = networkTimestampMap.get(m.platform_msg_id);
        m.timestamp_source = "source";
        return;
      }
      const hintKey = normalizeHintKey(m.content);
      if (hintKey && networkTextTimestampMap.has(hintKey)) {
        m.created_at = networkTextTimestampMap.get(hintKey);
        m.timestamp_source = "source";
        return;
      }
      if (m.created_at && m.timestamp_source === "source") return;

      const key = m.platform_msg_id
        ? `id:${adapter.platform}|${m.platform_msg_id}`
        : `pos:${accountId}|${externalId}|${idx}|${m.role || "assistant"}|${(m.content || "").slice(0, 80)}`;
      if (!messageFirstSeenMap.has(key)) {
        messageFirstSeenMap.set(key, captureIso);
        cacheDirty = true;
      }
      m.created_at = messageFirstSeenMap.get(key);
      m.timestamp_source = "captured";
    });
    if (lastAssistantIdx >= 0 && networkCitationsMap.has("__latest_assistant__")) {
      const m = messages[lastAssistantIdx];
      const existing = Array.isArray(m.citations) ? m.citations : [];
      const seen = new Set(existing.map((c) => c.url));
      const combined = [...existing];
      for (const c of networkCitationsMap.get("__latest_assistant__") || []) {
        if (c && c.url && !seen.has(c.url)) {
          seen.add(c.url);
          combined.push(c);
        }
      }
      if (combined.length) m.citations = combined.slice(0, 30);
    }
    if (cacheDirty) persistFirstSeenCache();

    const attSig = messages
      .map(m => `${m.platform_msg_id || ""}:${(m.content || "").length}:${(m.attachments || []).length}:${(m.citations || []).length}:${m.model_name || ""}:${m.timestamp_source || ""}`)
      .join(",");
    const metaSig = `${mergedModelName}|${mergedProjectName}|${mergedSystemPrompt.length}|${JSON.stringify(mergedModelParams)}`;
    const sig = `${accountId}|${externalId}|${title}|${metaSig}|${messages.length}|${attSig}`;

    if (!force && sig === lastSignature) {
      void maybeReconcileSidebar(adapter, accountId);
      return { ok: true, status: "unchanged_client", accountId, title };
    }

    const isPartialSnapshot = detectPartialScrollView();

    const payload = {
      platform: adapter.platform,
      account_id: accountId,
      external_id: externalId,
      title,
      url: location.href,
      source_type: "web",
      model_name: mergedModelName,
      system_prompt: mergedSystemPrompt,
      custom_instructions: mergedCustomInstructions,
      project_name: mergedProjectName,
      model_params: mergedModelParams,
      is_streaming: streaming,
      is_partial_snapshot: isPartialSnapshot,
      messages
    };

    try {
      const resp = await chrome.runtime.sendMessage({ type: "INGEST_CONVERSATION", payload });
      if (resp && resp.ok) {
        lastSignature = sig;
        const st = resp.result && resp.result.status;
        if (force || st === "created" || st === "updated") {
          showSavedToast(`✓ 已存進本機（${adapter.label} · ${accountId}）`, "#15803d");
        }
        void maybeReconcileSidebar(adapter, accountId);
      } else if (resp && resp.queued) {
        showSavedToast(`⏳ 後台未開，已暫存離線佇列 (${resp.queuedCount})`, "#b45309");
      }
      return resp ? { ...resp, title, accountId } : { ok: false, reason: "no_background_response", title, accountId };
    } catch (err) {
      return { ok: false, error: String(err), title, accountId };
    }
  }

  async function batchBackupGoogleAiSidebar(explicitAccountId = "") {
    if (batchRunning) return { ok: false, reason: "already_running" };
    const adapter = window.AIArchiveAdapters && window.AIArchiveAdapters.getAdapterForUrl(location.href);
    if (!adapter || adapter.platform !== "google_ai") {
      return { ok: false, reason: "not_google_ai_page" };
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const accountId = (explicitAccountId || "").trim() || resolveAccountId(adapter);
    const items = collectGoogleAiSidebarThreads(document);

    if (!items.length) {
      return { ok: false, reason: "未找到左側歷史討論串，請先展開 Google AI 模式左側歷史紀錄側邊欄後再試。" };
    }

    batchRunning = true;
    const succeeded = [];
    const skipped = [];
    const failed = [];

    try {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        showSavedToast(`⏳ 批次備份中 [${i + 1}/${items.length}] ${item.label.slice(0, 18)}...`, "#1d4ed8");
        try {
          item.el.click();
          await sleep(3200);
          const res = await captureAndSend(true, accountId);
          if (res && (res.ok || res.queued)) {
            const st = (res.result && res.result.status) || (res.queued ? "queued" : "saved");
            if (st === "skipped") {
              skipped.push({ label: item.label, reason: (res.result && res.result.reason) || "backend_skipped" });
            } else {
              succeeded.push({ label: item.label, status: st });
            }
          } else {
            const reason = (res && (res.reason || res.error)) || "capture_failed";
            if (reason === "no_messages_or_attachments_found") {
              skipped.push({ label: item.label, reason: "頁面未偵測到文字或附件內容" });
            } else {
              failed.push({ label: item.label, reason });
            }
          }
        } catch (err) {
          failed.push({ label: item.label, reason: String(err) });
        }
      }

      const summaryText = `✓ 批次完成：成功 ${succeeded.length}、略過 ${skipped.length}、失敗 ${failed.length}（${accountId}）`;
      showSavedToast(summaryText, failed.length ? "#b45309" : "#15803d");
      return {
        ok: true,
        total: items.length,
        saved: succeeded.length,
        skippedCount: skipped.length,
        failedCount: failed.length,
        succeeded,
        skipped,
        failed,
        accountId
      };
    } finally {
      batchRunning = false;
    }
  }

  function scheduleCapture() {
    if (!autoSyncEnabled || batchRunning) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      captureAndSend(false);
    }, DEBOUNCE_MS);
  }

  if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
    const observer = new MutationObserver(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        lastSignature = "";
        resetPerConversationNetworkState();
      }
      scheduleCapture();
    });

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && autoSyncEnabled && !batchRunning) {
        captureAndSend(false);
      }
    });

    setTimeout(() => {
      if (autoSyncEnabled) captureAndSend(false);
    }, 4000);
  }

  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === "GET_PAGE_INFO") {
        const adapter = window.AIArchiveAdapters.getAdapterForUrl(location.href);
        let externalId = "";
        if (adapter) {
          try {
            externalId = adapter.getConversationId(location.href, []);
          } catch (_) {}
        }
        const platformExcluded = adapter ? excludedPlatforms.includes(adapter.platform) : false;
        const convKey = adapter && externalId ? `${adapter.platform}:${externalId}` : "";
        const conversationExcluded = Boolean(convKey && excludedConversations[convKey]);
        sendResponse({
          supported: !!adapter,
          platform: adapter ? adapter.platform : null,
          label: adapter ? adapter.label : null,
          title: adapter ? adapter.getTitle() : document.title,
          externalId,
          platformExcluded,
          conversationExcluded,
          detectedAccountId: adapter ? resolveAccountId(adapter) : "default"
        });
        return true;
      }
      if (msg && msg.type === "FORCE_SYNC_NOW") {
        captureAndSend(true, msg.accountId || "").then(sendResponse);
        return true;
      }
      if (msg && msg.type === "BATCH_BACKUP_GOOGLE_AI") {
        batchBackupGoogleAiSidebar(msg.accountId || "").then(sendResponse);
        return true;
      }
    });
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { collectGoogleAiSidebarThreads, finalizeMessageAttachments, isExcludedTarget };
  }
})(typeof window !== "undefined" ? window : globalThis);
