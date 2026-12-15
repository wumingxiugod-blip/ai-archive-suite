document.addEventListener("DOMContentLoaded", async () => {
  const statusPill = document.getElementById("daemonStatus");
  const pagePlatform = document.getElementById("pagePlatform");
  const apiBaseInput = document.getElementById("apiBaseInput");
  const apiTokenInput = document.getElementById("apiTokenInput");
  const accountIdInput = document.getElementById("accountIdInput");
  const accountSourceHint = document.getElementById("accountSourceHint");
  const queueCount = document.getElementById("queueCount");
  const queueWarning = document.getElementById("queueWarning");
  const btnFlushQueue = document.getElementById("btnFlushQueue");
  const toggleAutoSync = document.getElementById("toggleAutoSync");
  const exclusionControls = document.getElementById("exclusionControls");
  const toggleExcludePlatform = document.getElementById("toggleExcludePlatform");
  const toggleExcludeConversation = document.getElementById("toggleExcludeConversation");
  const batchSection = document.getElementById("batchSection");
  const chkBatchIncremental = document.getElementById("chkBatchIncremental");
  const btnBatchGoogleAi = document.getElementById("btnBatchGoogleAi");
  const btnAbortBatch = document.getElementById("btnAbortBatch");
  const statusMsg = document.getElementById("statusMsg");
  const batchLog = document.getElementById("batchLog");
  const extIdDisplay = document.getElementById("extIdDisplay");
  if (extIdDisplay && chrome.runtime && chrome.runtime.id) {
    extIdDisplay.textContent = chrome.runtime.id;
  }

  let activePlatform = null;
  let activeLabel = "";
  let activeExternalId = "";
  let activeTitle = "";
  let autoDetectedAccountId = "default";
  let resolvedApiBase = "http://127.0.0.1:18765";

  function renderAccountHint(manualVal, autoVal, source) {
    if (!accountSourceHint) return;
    if (manualVal) {
      accountSourceHint.textContent = `手動覆寫（清空即切回自動偵測：${autoVal || "default"}）`;
      accountSourceHint.style.color = "#fbbf24";
    } else if (source === "dom" || source === "network") {
      accountSourceHint.textContent = `自動偵測（${source === "dom" ? "頁面帳戶" : "工作階段"}）：${autoVal}`;
      accountSourceHint.style.color = "#4ade80";
    } else {
      accountSourceHint.textContent = "目前使用預設標籤 default（可輸入覆寫）";
      accountSourceHint.style.color = "#94a3b8";
    }
  }

  const stored = await chrome.storage.local.get({
    autoSync: true,
    offlineQueue: [],
    offlineQueueMeta: { droppedCount: 0, lastDropAt: "", maxItems: 500 },
    accountOverrides: {},
    excludedPlatforms: [],
    excludedConversations: {},
    apiBase: "",
    apiToken: "",
    lastWorkingApiBase: ""
  });
  toggleAutoSync.checked = stored.autoSync !== false;

  function renderQueueStatus(len, meta) {
    const maxItems = (meta && meta.maxItems) || 500;
    const dropped = (meta && meta.droppedCount) || 0;
    queueCount.textContent = `${len} / ${maxItems} 筆`;
    if (btnFlushQueue) btnFlushQueue.style.display = len > 0 ? "block" : "none";
    if (queueWarning) {
      if (dropped > 0) {
        queueWarning.style.display = "block";
        queueWarning.textContent = `⚠ 離線佇列曾達上限，已捨棄 ${dropped} 筆最舊快照，請盡快啟動本機後台並同步！`;
      } else if (len >= Math.floor(maxItems * 0.8)) {
        queueWarning.style.display = "block";
        queueWarning.textContent = `⚠ 離線佇列已達 ${Math.round((len / maxItems) * 100)}% 容量，請啟動本機後台以免遺失紀錄。`;
      } else {
        queueWarning.style.display = "none";
      }
    }
  }
  renderQueueStatus((stored.offlineQueue || []).length, stored.offlineQueueMeta);

  function flushQueueAndRender(prefix = "正在同步離線佇列...") {
    statusMsg.textContent = prefix;
    chrome.runtime.sendMessage({ type: "FLUSH_QUEUE" }, (res) => {
      if (res) {
        renderQueueStatus(res.remaining || 0, { droppedCount: 0, maxItems: 500 });
        if (res.remaining > 0 && res.lastError) {
          statusMsg.textContent = `同步中斷：已送出 ${res.flushed || 0} 筆，剩餘 ${res.remaining} 筆（${res.lastError}）`;
        } else {
          statusMsg.textContent = `同步完成：已送出 ${res.flushed || 0} 筆，剩餘 ${res.remaining || 0} 筆`;
        }
      }
    });
  }

  if (btnFlushQueue) {
    btnFlushQueue.addEventListener("click", () => {
      flushQueueAndRender();
    });
  }

  resolvedApiBase = (stored.apiBase || stored.lastWorkingApiBase || "http://127.0.0.1:18765").replace(/\/+$/, "");
  apiBaseInput.value = stored.apiBase || "";
  if (apiTokenInput) apiTokenInput.value = stored.apiToken || "";

  function checkHealth() {
    statusPill.textContent = "檢查中...";
    chrome.runtime.sendMessage({ type: "CHECK_HEALTH" }, async (res) => {
      if (res && res.apiBase) {
        resolvedApiBase = res.apiBase;
        if (!apiBaseInput.value.trim()) {
          apiBaseInput.placeholder = res.apiBase;
        }
      }
      if (res && res.online) {
        if (res.authOk === false) {
          statusPill.textContent = "驗證未授權";
          statusPill.className = "pill offline";
          statusMsg.textContent = res.authError
            ? `後台已連線但驗證失敗：${res.authError}`
            : `後台已連線但擴充功能未獲授權 (HTTP ${res.authStatus || 401})，請至 Dashboard「儲存設定」核對擴充 ID 或 API Token。`;
        } else {
          statusPill.textContent = "後台已連線";
          statusPill.className = "pill online";
          const latest = await chrome.storage.local.get({ offlineQueue: [] });
          if (Array.isArray(latest.offlineQueue) && latest.offlineQueue.length > 0) {
            flushQueueAndRender("已連線並授權，正在自動同步離線佇列...");
          }
        }
      } else {
        statusPill.textContent = "後台未啟動";
        statusPill.className = "pill offline";
      }
    });
  }

  apiBaseInput.addEventListener("change", async () => {
    const val = apiBaseInput.value.trim().replace(/\/+$/, "");
    await chrome.storage.local.set({ apiBase: val });
    statusMsg.textContent = val ? `已切換後台網址為 ${val}` : "已切回自動偵測 (18765 / 3000)";
    checkHealth();
  });

  if (apiTokenInput) {
    apiTokenInput.addEventListener("change", async () => {
      const val = apiTokenInput.value.trim();
      await chrome.storage.local.set({ apiToken: val });
      statusMsg.textContent = val ? "已儲存手動 API Token" : "已切回自動配對本機 Token";
      checkHealth();
    });
  }

  toggleAutoSync.addEventListener("change", () => {
    chrome.storage.local.set({ autoSync: toggleAutoSync.checked });
    statusMsg.textContent = toggleAutoSync.checked ? "已開啟自動同步" : "已暫停自動同步";
  });

  accountIdInput.addEventListener("change", async () => {
    if (!activePlatform) return;
    const data = await chrome.storage.local.get({ accountOverrides: {} });
    const map = data.accountOverrides || {};
    const val = accountIdInput.value.trim();
    if (val && val !== autoDetectedAccountId) {
      map[activePlatform] = val;
      renderAccountHint(val, autoDetectedAccountId, "override");
      statusMsg.textContent = `已將 ${activePlatform} 帳號手動標記為「${val}」`;
    } else {
      delete map[activePlatform];
      accountIdInput.value = autoDetectedAccountId || "default";
      renderAccountHint("", autoDetectedAccountId, autoDetectedAccountId !== "default" ? "dom" : "default");
      statusMsg.textContent = `已切回自動偵測帳號（${autoDetectedAccountId || "default"}）`;
    }
    await chrome.storage.local.set({ accountOverrides: map });
  });

  if (toggleExcludePlatform) {
    toggleExcludePlatform.addEventListener("change", async () => {
      if (!activePlatform) return;
      const data = await chrome.storage.local.get({ excludedPlatforms: [] });
      const list = new Set(Array.isArray(data.excludedPlatforms) ? data.excludedPlatforms : []);
      if (toggleExcludePlatform.checked) {
        list.add(activePlatform);
      } else {
        list.delete(activePlatform);
      }
      await chrome.storage.local.set({ excludedPlatforms: Array.from(list) });
      statusMsg.textContent = toggleExcludePlatform.checked
        ? `已排除平台「${activePlatform}」的自動存檔`
        : `已恢復平台「${activePlatform}」的自動存檔`;
    });
  }

  if (toggleExcludeConversation) {
    toggleExcludeConversation.addEventListener("change", async () => {
      if (!activePlatform || !activeExternalId) return;
      const key = `${activePlatform}:${activeExternalId}`;
      const data = await chrome.storage.local.get({ excludedConversations: {} });
      const map = data.excludedConversations && typeof data.excludedConversations === "object"
        ? { ...data.excludedConversations }
        : {};
      if (toggleExcludeConversation.checked) {
        map[key] = {
          platform: activePlatform,
          title: activeTitle || activeExternalId,
          excludedAt: new Date().toISOString()
        };
      } else {
        delete map[key];
      }
      await chrome.storage.local.set({ excludedConversations: map });
      statusMsg.textContent = toggleExcludeConversation.checked
        ? "已排除目前對話（不再自動存檔，仍可手動立即備份）"
        : "已恢復目前對話的自動存檔";
    });
  }

  checkHealth();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id) {
    chrome.tabs.sendMessage(tab.id, { type: "GET_PAGE_INFO" }, (info) => {
      if (chrome.runtime.lastError || !info || !info.supported) {
        pagePlatform.textContent = "非支援的 AI 頁面";
        return;
      }
      activePlatform = info.platform;
      activeLabel = info.label || info.platform;
      activeExternalId = info.externalId || "";
      activeTitle = info.title || "";
      autoDetectedAccountId = info.autoAccountId || info.detectedAccountId || "default";
      pagePlatform.textContent = activeLabel;
      const overrideVal = (stored.accountOverrides || {})[activePlatform] || "";
      accountIdInput.value = overrideVal || info.detectedAccountId || "default";
      renderAccountHint(overrideVal, autoDetectedAccountId, info.accountSource || "default");
      if (exclusionControls) {
        exclusionControls.style.display = "block";
        const exclPlats = Array.isArray(stored.excludedPlatforms) ? stored.excludedPlatforms : [];
        const exclConvs = stored.excludedConversations || {};
        if (toggleExcludePlatform) {
          toggleExcludePlatform.checked = info.platformExcluded || exclPlats.includes(activePlatform);
        }
        if (toggleExcludeConversation) {
          const convKey = activeExternalId ? `${activePlatform}:${activeExternalId}` : "";
          toggleExcludeConversation.checked = Boolean(info.conversationExcluded || (convKey && exclConvs[convKey]));
          toggleExcludeConversation.disabled = !activeExternalId;
        }
      }
      const supportsBatch =
        info.supportsBatchSidebarBackup ||
        activePlatform === "google_ai" ||
        activePlatform === "qwen" ||
        activePlatform === "kimi";
      if (supportsBatch && batchSection) {
        batchSection.style.display = "block";
        btnBatchGoogleAi.textContent = `批次備份 ${activeLabel} 左側歷史`;
        if (info.batchRunning && btnAbortBatch) {
          btnAbortBatch.style.display = "block";
          btnBatchGoogleAi.disabled = true;
        }
      }
    });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "BATCH_BACKUP_PROGRESS") {
      statusMsg.textContent = `進行中 [${msg.current} / ${msg.total}]（成功 ${msg.saved} / 略過 ${msg.skipped} / 失敗 ${msg.failed}）：${String(msg.label || "").slice(0, 26)}`;
    }
  });

  document.getElementById("btnSyncNow").addEventListener("click", async () => {
    statusMsg.textContent = "正在擷取對話與附件...";
    batchLog.style.display = "none";
    if (!tab || !tab.id) return;
    chrome.tabs.sendMessage(
      tab.id,
      { type: "FORCE_SYNC_NOW", accountId: accountIdInput.value.trim() },
      (res) => {
        if (chrome.runtime.lastError) {
          statusMsg.textContent = "此頁面尚未載入擴充功能，請重新整理網頁。";
          return;
        }
        if (res && res.ok) {
          const st = res.result ? res.result.status : "saved";
          const acct = (res.result && res.result.account_id) || accountIdInput.value.trim();
          statusMsg.textContent = `同步成功 (${st} · 帳號：${acct})`;
        } else if (res && res.queued) {
          renderQueueStatus(res.queuedCount, { droppedCount: res.droppedCount || 0, maxItems: 500 });
          statusMsg.textContent = res.authFailed
            ? `後台驗證失敗 (${res.httpStatus || "Auth"})，已暫存離線佇列！`
            : "後台未啟動，已先存入離線佇列！";
        } else {
          statusMsg.textContent = "未偵測到對話內容：" + ((res && (res.reason || res.error)) || "unknown");
        }
      }
    );
  });

  if (btnAbortBatch) {
    btnAbortBatch.addEventListener("click", () => {
      if (!tab || !tab.id) return;
      chrome.tabs.sendMessage(tab.id, { type: "ABORT_BATCH_BACKUP" }, () => {
        statusMsg.textContent = "正在中止批次備份（等待目前這篇結束）...";
      });
    });
  }

  btnBatchGoogleAi.addEventListener("click", async () => {
    if (!tab || !tab.id) return;
    const incrementalOnly = chkBatchIncremental ? chkBatchIncremental.checked : true;
    statusMsg.textContent = `正在依序備份左側 ${activeLabel || "AI"} 歷史清單（請勿關閉分頁）...`;
    batchLog.style.display = "none";
    batchLog.textContent = "";
    btnBatchGoogleAi.disabled = true;
    if (btnAbortBatch) btnAbortBatch.style.display = "block";
    chrome.tabs.sendMessage(
      tab.id,
      {
        type: "BATCH_BACKUP_SIDEBAR",
        accountId: accountIdInput.value.trim(),
        incrementalOnly
      },
      (res) => {
        btnBatchGoogleAi.disabled = false;
        if (btnAbortBatch) btnAbortBatch.style.display = "none";
        if (chrome.runtime.lastError) {
          statusMsg.textContent = "頁面未回應，請重新整理目標網頁後再試。";
          return;
        }
        if (res && res.ok) {
          const prefix = res.aborted ? "批次已中止" : "批次完成";
          statusMsg.textContent = `${prefix}（帳號：${res.accountId}）：側欄共載入 ${res.sidebarLoadedCount ?? res.total} 筆，成功 ${res.saved}、略過 ${res.skippedCount || 0}、失敗 ${res.failedCount || 0}`;
          const lines = [];
          if (res.succeeded && res.succeeded.length) {
            lines.push(`【成功 ${res.succeeded.length} 篇】`);
            res.succeeded.forEach(x => lines.push(`✓ ${x.label} (${x.status})`));
          }
          if (res.skipped && res.skipped.length) {
            lines.push(`\n【略過 ${res.skipped.length} 篇】`);
            res.skipped.forEach(x => lines.push(`⚠ ${x.label} — ${x.reason}`));
          }
          if (res.failed && res.failed.length) {
            lines.push(`\n【失敗 ${res.failed.length} 篇】`);
            res.failed.forEach(x => lines.push(`✗ ${x.label} — ${x.reason}`));
          }
          if (lines.length) {
            batchLog.textContent = lines.join("\n");
            batchLog.style.display = "block";
          }
        } else {
          statusMsg.textContent = (res && res.reason) || "批次備份失敗";
        }
      }
    );
  });

  document.getElementById("btnOpenDashboard").addEventListener("click", () => {
    chrome.tabs.create({ url: resolvedApiBase || "http://127.0.0.1:18765" });
  });
});
