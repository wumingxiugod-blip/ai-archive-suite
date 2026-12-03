document.addEventListener("DOMContentLoaded", async () => {
  const statusPill = document.getElementById("daemonStatus");
  const pagePlatform = document.getElementById("pagePlatform");
  const queueCount = document.getElementById("queueCount");
  const toggleAutoSync = document.getElementById("toggleAutoSync");
  const statusMsg = document.getElementById("statusMsg");
  const batchBox = document.getElementById("googleAiBatchBox");
  const batchInfo = document.getElementById("batchInfo");
  const btnBatch = document.getElementById("btnBatchGoogleAi");
  const btnStopBatch = document.getElementById("btnStopBatchGoogleAi");

  const stored = await chrome.storage.local.get({ autoSync: true, offlineQueue: [], googleAiBatchState: null });
  toggleAutoSync.checked = stored.autoSync !== false;
  queueCount.textContent = `${(stored.offlineQueue || []).length} 筆`;

  function renderBatchState(st) {
    if (!st) return;
    if (st.running) {
      btnBatch.style.display = "none";
      btnStopBatch.style.display = "block";
      const cur = st.currentTitle ? `\n目前：${st.currentTitle}` : "";
      batchInfo.textContent = `${st.lastMessage || "批次同步進行中..."}${cur}`;
    } else {
      btnBatch.style.display = "block";
      btnStopBatch.style.display = "none";
      if (st.lastMessage) {
        batchInfo.textContent = st.lastMessage;
      }
    }
  }

  toggleAutoSync.addEventListener("change", () => {
    chrome.storage.local.set({ autoSync: toggleAutoSync.checked });
    statusMsg.textContent = toggleAutoSync.checked ? "已開啟自動同步" : "已暫停自動同步";
  });

  chrome.runtime.sendMessage({ type: "CHECK_HEALTH" }, (res) => {
    if (res && res.online) {
      statusPill.textContent = "後台已連線";
      statusPill.className = "pill online";
    } else {
      statusPill.textContent = "後台未啟動";
      statusPill.className = "pill offline";
    }
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id) {
    chrome.tabs.sendMessage(tab.id, { type: "GET_PAGE_INFO" }, (info) => {
      if (chrome.runtime.lastError || !info || !info.supported) {
        pagePlatform.textContent = "非支援的 AI 頁面";
        return;
      }
      pagePlatform.textContent = info.label || info.platform;
      if (info.platform === "google_ai") {
        batchBox.style.display = "block";
        let st = stored.googleAiBatchState;
        if (st && st.running && !info.batchRunning) {
          st = { ...st, running: false, lastMessage: "上次批次同步已中斷，可重新開始。" };
          chrome.storage.local.set({ googleAiBatchState: st });
        }
        renderBatchState(st);
      }
    });
  }

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.googleAiBatchState) {
      renderBatchState(changes.googleAiBatchState.newValue);
    }
    if (changes.offlineQueue) {
      queueCount.textContent = `${(changes.offlineQueue.newValue || []).length} 筆`;
    }
  });

  document.getElementById("btnSyncNow").addEventListener("click", async () => {
    statusMsg.textContent = "正在擷取對話與圖片...";
    if (!tab || !tab.id) return;
    chrome.tabs.sendMessage(tab.id, { type: "FORCE_SYNC_NOW" }, (res) => {
      if (chrome.runtime.lastError) {
        statusMsg.textContent = "此頁面尚未載入擴充功能，請重新整理網頁。";
        return;
      }
      if (res && res.ok) {
        const st = res.result ? res.result.status : "saved";
        statusMsg.textContent = `同步成功 (${st})`;
      } else if (res && res.queued) {
        queueCount.textContent = `${res.queuedCount} 筆`;
        statusMsg.textContent = "後台未啟動，已先存入離線佇列！";
      } else {
        statusMsg.textContent = "未偵測到對話內容：" + (res && (res.reason || res.error) || "unknown");
      }
    });
  });

  btnBatch.addEventListener("click", () => {
    if (!tab || !tab.id) return;
    chrome.tabs.sendMessage(tab.id, { type: "START_GOOGLE_AI_BATCH" }, (res) => {
      if (chrome.runtime.lastError) {
        batchInfo.textContent = "請先重新整理 Google AI Mode 頁面後再開始。";
        return;
      }
      if (res && res.ok) {
        renderBatchState({ running: true, lastMessage: "正在啟動批次同步..." });
      }
    });
  });

  btnStopBatch.addEventListener("click", () => {
    if (!tab || !tab.id) return;
    chrome.tabs.sendMessage(tab.id, { type: "STOP_GOOGLE_AI_BATCH" }, () => {
      batchInfo.textContent = "正在停止中，目前這一篇存完即停...";
    });
  });

  document.getElementById("btnOpenDashboard").addEventListener("click", () => {
    chrome.tabs.create({ url: "http://127.0.0.1:18765" });
  });
});
