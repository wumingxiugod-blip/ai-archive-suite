# AI Archive Suite v3.1.0 — 終身封存版（本機全平台個人對話資料庫）

一套為數十年後仍可完整閱讀與獨立重建而設計的本機優先（Local-First）跨平台個人知識與對話封存系統：結合 **Node.js 22 內建 SQLite + FTS5 全文檢索**、**人類可讀 Markdown / `raw.json` 雙軌寫碟與零依賴重建**、**零伺服器離線閱讀器 (`offline_viewer.html`)**、**原圖原位元保真 (`keep_original_images`)**、**原始匯出檔唯讀保險庫 (`_imports_raw/`) 與一鍵重解析**、**串流異地備份與定期 SHA-256／解密驗證**、**本機唯讀 MCP Server**、**只增不刪事件日誌（Audit Log）**、**桌面端 AI 與個人筆記資料夾監控**，以及 **Chrome 擴充功能即時側錄**。

---

## v3.1.0 終身封存版核心特色（含 v3.0.0 全能力＋規模與生態升級）

### 1. 檔案保真、零依賴重建、大檔匯入與保險庫重解析
- **從資料夾完整重建資料庫（Worker 背景執行）**：就算 `archive.db` 損毀或遺失，只要保留 `AI_Archive/` 資料夾即可透過 `npm run rebuild-db` 完整重建 SQLite 與 FTS5 索引（優先讀 `raw.json`，無 `raw.json` 時自動降級解析 `conversation.md`）。系統並透過 `worker_threads` 在背景執行定期完整性檢查與臨時 DB 重建比對驗證，不阻塞擴充側錄。
- **圖片預設保留原檔**：`keep_original_images` 預設為 `true`，所有圖片按原格式、原位元組（bit-exact）永久存於 `AI_Archive/_assets/`，並可選產生衍生 `.webp` 縮圖供儀表板預覽。
- **百 MB～4 GB 串流大檔匯入與 `_imports_raw/` 重解析**：`/api/import` 支援磁碟串流暫存與進度條（另提供 CLI `npm run import -- <檔案路徑>`）。所有匯入的官方原始 ZIP / JSON / HTML / TXT / ICS 均以原位元組唯讀（`0444`）保存於 `AI_Archive/_imports_raw/<platform>/`，日後可透過儀表板或 `npm run reparse-vault` 一鍵用新版解析器重新解析。
- **零伺服器離線瀏覽器 (`AI_Archive/offline_viewer.html`)**：單檔純 HTML（零外部 CDN），無須 Node.js，數十年後直接以任何瀏覽器開啟並選擇 `AI_Archive/` 資料夾，即可搜尋、篩選與閱讀所有對話與圖片。

### 2. 完整異地備份、SHA-256 驗證、解密演練與長期可讀性
- **非阻塞串流備份與進階鏡像策略**：無論是瀏覽器一鍵下載 ZIP（`GET /api/backup`）或本機異地鏡像（`POST /api/backup/run`），均完整涵蓋 `archive.db`（WAL 安全快照）、所有 `conversation.md`、`raw.json`、`offline_viewer.html`、`_assets/`、`_imports_raw/`、`README_FOR_FUTURE_ME.md`、已剝離 `api_token` 的 `config.json` 與逐檔 SHA-256 `backup_manifest.json`。支援 `mirror_db_policy`（`always` / `weekly` / `skip`）節省雲端同步流量，以及 `mirror_prune_orphans` 將異地孤兒檔案安全移至 `_archived_removed/<YYYY-MM-DD>/`（絕不硬刪）。
- **排程異地備份、每季雜湊抽檢、加密子集解密演練與 5 年介質遷移提醒**：
  - 於「儲存設定」填入一或多個異地目標路徑，即可定時鏡像備份並每 90 天逐檔驗證 SHA-256，偵測到遺失或位元損毀（bit-rot）時立即發出紅色嚴重警示。
  - 可選開啟敏感對話子集加密（搭配環境變數 `ARCHIVE_BACKUP_PASSPHRASE`，採標準 AES-256-GCM + scrypt 封裝），並可在「封存維護中心」執行一鍵解密演練確認密語可用。
  - 距建庫或上次介質遷移滿 5 年時自動提醒複製資料至新硬碟並標記已遷移。
- **給 20 年後自己的說明文件與 Schema v4**：自動於 `AI_Archive/README_FOR_FUTURE_ME.md` 維護純文字繁中指南；`schema_version: 4` 統一寫入 SQLite `PRAGMA user_version`、`conversation.md` frontmatter、`raw.json` 與 `backup_manifest.json`。
- **各平台蒐集健康監控、重複偵測與年度活動統計**：於「封存維護中心」檢視平台健康度、官方匯出提醒、跨平台相似／重複對話（可關聯或合併）與年度活動熱圖。

### 3. 個人回憶瀏覽、標註、寫作與本機生態整合
- **按日期瀏覽（索引化台北時間 `Asia/Taipei`）**：透過 `messages.taipei_date` 索引快速分頁瀏覽每日跨平台互動，並完整渲染圖片與附件。
- **人生階段標籤與人物對照表（含「這是本人」重分類）**：自訂日期區間標籤，合併跨平台暱稱並支援標記「這是本人」（自動保護本人姓名不被隱私脫敏，並可一鍵回溯重分類既有訊息角色）。
- **個人寫作與筆記資料夾監控（增量快取）**：監控 `.md`、`.txt` 與 `.docx` 並以 `notes` 平台入庫，使用 `stampCache` 跳過未異動檔案，並保留 `previous_versions` 完整修改史。
- **可選本機附件文字擷取 / OCR 與本機語意混合搜尋**：支援擷取 `.txt`/`.md`/`.csv`/`.json`/`.docx` 與 Windows 內建 OCR 寫入 FTS5 索引；並可選接本機 loopback（如 Ollama `http://127.0.0.1:11434/api/embeddings`）進行 FTS5 + 向量 RRF 混合搜尋（嚴格禁止外部非 loopback 位址，離線自動降級回 FTS5）。
- **本機唯讀 MCP Server (`npm run mcp`)**：零外部依賴、透過 stdio JSON-RPC 2.0 讓 Claude Desktop / Cursor 等本機 AI 查詢個人封存（預設排除敏感訊息 `exclude_sensitive: true`）。
- **串流化數位分身語料匯出與隱私脫敏**：`/api/export/corpus` 分頁串流寫出 JSONL；選擇性隱私脫敏僅於匯出當下將手機、Email、`@帳號` 與第三人姓名替換為 `[PHONE]`、`[EMAIL]`、`[ACCOUNT]`、`[PERSON_N]`，**絕不更動資料庫與原始封存檔**。

### 4. 安全防護、防誤刪與高精度紀錄
- **低誤報敏感偵測與嚴格參數白名單**：只標記真正的密鑰／密碼字面值且絕不遮蔽原檔；`model_params` 嚴格僅保留標準模型參數白名單。
- **全平台精確時間戳 + 2-strike 防串流誤刪 + 虛擬捲動保護 + 安全側邊欄刪除比對**：保留發送／修改／刪除時間與 `previous_versions`，ChatGPT 完整保留所有旁支（`branches`）及引用來源（`citations`）。
- **本機縱深防禦**：全端點 `X-Archive-Token` 驗證、嚴格 `Host` 標頭防 DNS Rebinding、Chrome 擴充 ID 自動鎖定（TOFU）、每次請求隨機 `nonce` 嚴格 CSP、搜尋摘要與安全 Markdown 渲染防 XSS、附件 `sandbox` 隔離，且備份內 `config.json` 自動剝離 `api_token`。

---

## 支援平台
- **Chrome 擴充即時側錄（10 大 Web AI＋自動多帳號偵測＋增量側欄批次備份）**：ChatGPT、Claude、Gemini、Google AI Mode (`udm=50`)、Google AI Studio（含系統指令／模型／參數）、Grok、DeepSeek、Qwen、Kimi、Microsoft Copilot。
- **桌面端與筆記監控**：Cursor、Antigravity、Codex、VS Code Copilot，以及自訂本地筆記資料夾（`.md` / `.txt` / `.docx`）。
- **官方備份匯入（支援百 MB～4 GB 檔案）**：ChatGPT（含分支與引用）、Claude、DeepSeek、Grok、Qwen、Kimi、Google Takeout（含 Google Calendar `.ics`）、Meta (Instagram / Facebook / Messenger 完整分離與活動檔)、Discord（官方包與 Exporter 合併保護）、LINE (`.txt` 時間窗續接)、Chrome History、AI Archive `raw.json`。

---

## 本機快速啟動與 24 小時常駐（三步驟）

需要 **Node.js 22.13+**（內建免旗標 `node:sqlite`）。

1. **安裝依賴**：
   ```bash
   npm install
   ```
2. **啟動本機後台**（預設安全綁定 `127.0.0.1:18765`）：
   - **推薦（24 小時系統匣常駐＋開機自啟＋維護警示通知）**：雙擊 **`install_autostart.bat`**（登錄 Windows 工作排程器並啟動 `tray_daemon.ps1`，支援斷線重啟、每 10 分鐘輪詢維護警示並跳出系統匣氣球通知，右鍵可一鍵執行異地備份與雜湊驗證；純無圖示背景請執行 `install_autostart.bat --headless`，日誌統一輸出於 `logs/daemon.log`；移除請執行 `install_autostart.bat --uninstall`）。
   - **單次啟動系統匣**：雙擊 **`start_tray.vbs`**。
   - **前景終端機模式**：雙擊 **`start_local.bat`** 或執行 `npm start`。
   啟動後瀏覽器開啟 `http://127.0.0.1:18765` 即可使用 Dashboard。
3. **安裝 Chrome 擴充功能**：
   - 開啟 `chrome://extensions/` → 右上角開啟「開發人員模式」
   - 點擊「載入未封裝項目」→ 選擇本專案的 `chrome_extension` 資料夾
   - 擴充首次連線會自動與本機後台配對並鎖定本擴充 ID（可於 Dashboard「儲存設定」檢視或管理）。

---

## CLI 維護、MCP 與測試指令

```bash
# 從 AI_Archive/ 資料夾重建 archive.db（無須舊 DB）
npm run rebuild-db
# 可選參數：npm run rebuild-db -- --archive ./AI_Archive --out ./AI_Archive/archive.db

# 命令列匯入大型官方資料包（不經瀏覽器上傳，支援 GB 級檔案並自動進 _imports_raw/ 保險庫）
npm run import -- "D:\Downloads\takeout.zip" --platform auto --account default

# 用新版解析器重解析 _imports_raw/ 內的原始匯出檔
npm run reparse-vault -- --all
# 亦可指定單筆或平台：npm run reparse-vault -- --id 12 --self-names "王小明,Ming"

# 啟動本機唯讀 MCP Server（stdio JSON-RPC 2.0，供 Claude Desktop / Cursor 使用）
npm run mcp

# 執行完整自動化測試（涵蓋 v2.2–v3.1 全部功能與安全驗證）
npm test

# TypeScript 型別檢查
npm run build

# 雲端預覽模式（綁定 0.0.0.0:3000 — 僅供預覽開發，存放真實私密資料時請務必改用 npm start）
npm run dev
```

### Claude Desktop / Cursor MCP 設定範例

將以下設定加入 Claude Desktop（`claude_desktop_config.json`）或 Cursor MCP 設定檔（請將路徑換成你的專案目錄）：

```json
{
  "mcpServers": {
    "ai-archive-suite": {
      "command": "npm",
      "args": ["run", "--silent", "mcp"],
      "cwd": "D:\\Tools\\ai_archive_suite"
    }
  }
}
```


