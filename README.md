# AI Archive Suite — 本機全平台對話資料庫

一套本機優先（Local-First）的跨平台 AI 與通訊對話歸檔系統：結合 **Node.js 22 內建 SQLite + FTS5 全文檢索**、**人類可讀 Markdown / `raw.json` 雙軌寫碟**、**WebP 圖片自動壓縮去重**、**只增不刪事件日誌（Audit Log）**、**桌面端 AI 本地監控**，以及 **Chrome 擴充功能即時側錄**。

---

## 核心功能

### 1. 真實雙軌持久化（重啟不遺失）
- **SQLite 資料庫 (`AI_Archive/archive.db`)**：使用 Node.js 22 內建 `node:sqlite`（WAL 模式 + FTS5 全文索引），零原生編譯依賴。
- **人類可讀檔案 (`AI_Archive/<platform>/<account>/<date>_<title>/`)**：每篇對話自動產出 `conversation.md`（含 YAML frontmatter、訊息時間、修改前版本紀錄與已刪除訊息封存區）與 `raw.json`。
- **圖片自動壓縮去重 (`AI_Archive/_assets/`)**：透過 `sharp` 自動轉存 WebP、記錄真實 `width`/`height` 並以 SHA-256 去重。
- **持久化設定檔 (`config.json`)**：WebP 畫質、是否保留 `raw.json`、桌面端監控路徑與掃描間隔全部持久化存碟。

### 2. 發送／修改／刪除時間追蹤與只增不刪合併
- **每則訊息時間戳**：
  - 網頁擴充功能優先擷取 DOM 原生 `<time datetime>` / `[data-timestamp]`，無原生時間則於首次偵測時自動記錄 `first_seen_at`（標記 `timestamp_source: "captured"`）。
  - 官方匯入檔保留原始精確時間戳（標記 `timestamp_source: "source"`）。
- **只增不刪（Append-Only）**：
  - 偵測到訊息被修改 → 自動保留 `previous_versions` 歷史版本並寫入 `message_edited` 事件。
  - 偵測到訊息在平台上消失 → **絕不覆蓋抹除**，自動移入 `deleted_messages` 並記錄 `deleted_at` 與 `message_deleted` 事件。
  - 對話刪除採軟刪除（`is_deleted` + `deleted_at`），可隨時還原。
- **即時側錄 × 官方匯入時間互補**：先用側錄保住當下內容與被刪訊息，日後匯入官方備份時自動將 `"captured"` 時間升級補齊為官方精確時間（`timestamp_enriched`），且絕不覆蓋已有 `"source"` 時間或抹除曾被刪除的訊息。
- **時間軸查詢與匯出**：Web UI 內建「時間軸／刪除紀錄 (Audit Log)」，並提供 `/api/events` 與 `/api/export/events` JSONL 匯出。

### 3. 全平台支援
- **Chrome 擴充即時側錄（9 大 Web AI）**：ChatGPT、Claude、Gemini、Google AI Mode (`udm=50` 含左側歷史批次備份與檔案上傳卡)、Grok、DeepSeek、Qwen、Kimi、Microsoft Copilot。
- **桌面端本地監控（真實檔案掃描）**：Cursor (`state.vscdb`)、Antigravity (`.gemini/antigravity/brain`)、Codex (`.codex/sessions/*.jsonl`)、VS Code Copilot (`workspaceStorage/*/chatSessions/*.json`)。
- **官方備份匯入（JSON / ZIP / HTML / TXT）**：ChatGPT、Claude、DeepSeek (v2/v3)、Grok、Qwen、Google Takeout (Gemini / AI Mode / 我的活動)、Meta (IG / FB / Messenger 含 Mojibake 修復)、Discord (官方資料包 ZIP / DiscordChatExporter JSON)、LINE (`.txt`)、Chrome History、AI Archive `raw.json`。
- **數位分身語料匯出 (Corpus ETL)**：一鍵匯出 `corpus_self_only.jsonl`（純本人發言＋上一句 `prompt_context`）與 `corpus_all.jsonl`。

---

## 本機快速啟動（三步驟）

需要 **Node.js 22+**（內建 `node:sqlite`）。

1. **安裝依賴**：
   ```bash
   npm install
   ```
2. **啟動本機後台**（預設安全綁定 `127.0.0.1:18765`，僅允許本機與 Chrome 擴充連線）：
   - Windows 可直接雙擊 **`start_local.bat`**
   - 或在終端機執行：
     ```bash
     npm start
     ```
   啟動後瀏覽器開啟 `http://127.0.0.1:18765` 即可使用 Dashboard。
3. **安裝 Chrome 擴充功能**：
   - 開啟 `chrome://extensions/` → 右上角開啟「開發人員模式」
   - 點擊「載入未封裝項目」→ 選擇本專案的 `chrome_extension` 資料夾
   - 擴充預設自動連線 `http://127.0.0.1:18765`（若本機使用 `:3000` 也會自動回退偵測，並可在彈窗中自訂後台網址）

---

## 測試與開發指令

```bash
# 執行自動化測試（SQLite 持久化、WebP 轉檔、刪除/修改事件、側錄×匯入合併、桌面端監控）
npm test

# TypeScript 型別檢查
npm run build

# 雲端預覽模式（綁定 0.0.0.0:3000）
npm run dev
```
