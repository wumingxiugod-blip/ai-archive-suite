# Life Archive Suite（人生封存）v3.2.0 — 終身封存版（本機全平台對話與個人紀錄資料庫）

一套為數十年後仍可完整閱讀與獨立重建而設計的本機優先（Local-First）跨平台個人知識與對話封存系統：結合 **Node.js 22 內建 SQLite + FTS5 全文檢索**、**人類可讀 Markdown / `raw.json` 雙軌寫碟與零依賴重建**、**零伺服器離線閱讀器 (`offline_viewer.html`)**、**原圖原位元保真 (`keep_original_images`)**、**原始匯出檔唯讀保險庫 (`_imports_raw/`) 與一鍵重解析**、**串流異地備份與定期 SHA-256／解密驗證**、**本機唯讀 MCP Server**、**只增不刪事件日誌（Audit Log）**、**桌面端 AI 與個人筆記資料夾監控**，以及 **Chrome 擴充功能即時側錄**。

---

## v3.2.0 終身封存版核心特色（含 v3.1.0 全能力＋Muse 支援、批次備份補漏與資料安全強化）

### 1. 檔案保真、零依賴重建、大檔匯入與保險庫重解析
- **從資料夾完整重建資料庫（Worker 背景執行）**：就算 `archive.db` 損毀或遺失，只要保留 `AI_Archive/` 資料夾即可透過 `npm run rebuild-db` 完整重建 SQLite、FTS5 索引與使用者人工標註（優先讀 `raw.json`，無 `raw.json` 時自動降級解析 `conversation.md`，並從 `_user_metadata/life_stages.json` 與 `people.json` 保留原 ID 還原人生階段、人物與別名）。系統並透過 `worker_threads` 在背景執行定期完整性檢查與臨時 DB 重建比對驗證，不阻塞擴充側錄。
- **使用者人工標註純文字雙寫（`_user_metadata/`）**：每次建立、更新或刪除「人生階段」與「人物對照表（含 `is_self` 與別名）」時，系統會以原子寫入（暫存檔 + rename）同步輸出 `AI_Archive/_user_metadata/life_stages.json` 與 `people.json`，並納入異地備份與重建驗證，避免刪庫重建後遺失人工標註與隱私脫敏名單。
- **圖片預設保留原檔**：`keep_original_images` 預設為 `true`，所有圖片按原格式、原位元組（bit-exact）永久存於 `AI_Archive/_assets/`，並可選產生衍生 `.webp` 縮圖供儀表板預覽。
- **百 MB～4 GB 串流大檔匯入與 `_imports_raw/` 重解析**：`/api/import` 支援磁碟串流暫存與進度條（另提供 CLI `npm run import -- <檔案路徑>`）。所有匯入的官方原始 ZIP / JSON / HTML / TXT / ICS 均以原位元組唯讀（`0444`）保存於 `AI_Archive/_imports_raw/<platform>/`，日後可透過儀表板或 `npm run reparse-vault` 一鍵用新版解析器重新解析。
- **零伺服器離線瀏覽器（含分片全文搜尋 `AI_Archive/_viewer_index/`）**：單檔純 HTML（零外部 CDN），無須 Node.js，數十年後直接以任何瀏覽器開啟並選擇 `AI_Archive/` 資料夾，即可瀏覽並對數十萬則訊息全文搜尋（自動依年份／月份切分 5 MB 以內索引片）。
- **本機批次變更前安全快照（`_pre_change_snapshots/`）**：執行「本人發言重分類」或 `_imports_raw/` 重解析前自動保存受影響的 `conversation.md` 與 `raw.json`（保留近 5 份，不複製 `_assets/`）。

### 2. 完整異地備份、歷史版本保護、自動修復、獨立 Python 還原與長期可讀性
- **資料預設與程式碼分離（且不覆蓋既有封存）**：全新安裝預設將封存資料夾放在程式碼目錄外（Windows：`%USERPROFILE%\Documents\AI_Archive`；macOS / Linux：`~/AI_Archive`），避免重新 clone 或 `git clean` 誤刪封存。若無 `config.json` 但專案根目錄下 `AI_Archive/` 已有資料，首次啟動會自動沿用既有資料夾；若 `config.json` 指向別處而 `AI_Archive/` 同時存在資料，會發出 `archive_dir_mismatch` 嚴重警示。「搬移封存資料夾」採用兩階段寫入鎖定（暫停監控與寫入 API → 同步增量與 DB 快照 → 逐檔 SHA-256 驗證並保留 POSIX 權限與 mtime → 鎖定舊伺服器寫入直到重啟），避免搬移期間掉資料。
- **覆寫前歷史版本保護（`_versions/`）**：異地鏡像備份在覆寫任何既有檔案前，會先將舊檔備份到副本的 `_versions/<YYYY-MM-DD>/<相對路徑>`（同日僅保留第一份，避免同日連續寫壞沖掉早上好版本），依「每個相對檔案獨立計算」保留近 30 天每日版本＋更早每季 1 份，且 `archive.db` 歷史副本上限 3 份。
- **非阻塞串流備份、權威雜湊防護與自動副本修復**：無論是瀏覽器一鍵下載 ZIP（`GET /api/backup`）或本機異地鏡像（`POST /api/backup/run`），均完整涵蓋 `archive.db`（WAL 安全快照）、所有 `conversation.md`、`raw.json`、`offline_viewer.html`、`_viewer_index/`、`_reviews/`、`_assets/`、`_imports_raw/`、`_user_metadata/`、`_software/`、`_tools/standalone_restore.py`、`README_FOR_FUTURE_ME.md`、已剝離 `api_token` 與 `heartbeat_url` 的 `config.json` 與逐檔 SHA-256 `backup_manifest.json`。支援 `mirror_db_policy`（`always` / `weekly` / `skip`）與 `mirror_prune_orphans`（移至 `_archived_removed/`）。每季校驗不僅檢查逐檔 SHA-256 與檔案名權威雜湊，也實際以唯讀方式驗證副本能否完整重建 SQLite；若偵測到副本損毀，會自動嘗試從來源封存或其他健康副本修復並重新校驗。
- **備份同一時間點一致性（打包期間可繼續寫入）**：ZIP 備份先凍結檔案清單與位元組範圍算雜湊、`archive.db` VACUUM 快照最後拍，核對 DB 寫入標記與檔案集合未變才寫出，寫出逐檔驗 SHA-256；期間有新寫入自動重凍結（最多 3 次），持續寫入則明確失敗，不靜默產出 DB／`_audit_events.jsonl`／對話檔案時間錯位的備份。異地鏡像同樣在複製後核對來源，變動即回報失敗且不更新 manifest。使用者打包期間不需停手；還原後 rebuild-verify 預期 0 項不一致（鏡像 `mirror_db_policy=weekly/skip` 時 DB 本就較舊，不在此保證內）。
- **可重現軟體快照（`_software/`）＋零依賴 Python 3 獨立還原工具（`_tools/standalone_restore.py`）**：備份時自動將本專案原始碼與 `package-lock.json` 打包至 `_software/`（保留最新 3 份＋各主版號最新 1 份），並寫入僅用 Python 3 標準函式庫的 `_tools/standalone_restore.py`，未來不需 Node.js 也能從封存重建 SQLite 與 CSV。
- **主動失敗通知、外部選用死人開關與全平台靜默警示**：
  - 建庫滿 7 天未設異地備份、副本無法修復或全平台長期停收時，會於桌面（或封存目錄）建立持久純文字提醒檔 `!AI_Archive需要處理.txt`（問題解決後自動刪除），並讓系統匣每 `alert_renotify_hours` 小時重複提醒。
  - 可於「儲存設定」選填外部心跳網址（如 Healthchecks.io；預設停用完全不對外連線，啟用時僅送空 GET 訊號且不含任何私人資料）。
  - 距建庫或上次介質遷移滿 5 年時自動提醒複製資料至新硬碟並標記已遷移。
- **給 20 年後自己的說明文件與 Schema v4**：自動於 `AI_Archive/README_FOR_FUTURE_ME.md` 維護純文字繁中指南；`schema_version: 4` 統一寫入 SQLite `PRAGMA user_version`、`conversation.md` frontmatter、`raw.json` 與 `backup_manifest.json`。
- **各平台蒐集健康監控、擴充版本相容檢查、重複偵測與年度活動統計**：於「封存維護中心」檢視平台健康度、Chrome 擴充版本相容性（`X-Extension-Version`）、官方匯出收件匣狀態、跨平台相似／重複對話（可關聯或合併）與年度活動熱圖。

### 3. 個人回憶瀏覽、標註、寫作與本機生態整合
- **那年今天（On This Day）與年度回顧離線報告（`_reviews/<YYYY>.html`）**：首頁直接呈現往年今日（台北時間）的跨平台紀錄（自動標記 `captured` 時間不確定性），每年並自動產生零外部連線的靜態年度回顧頁（亦可於維護中心隨時手動產生與檢視）。
- **官方匯出收件匣（`AI_Archive/_inbox/`）**：下載各平台官方備份 ZIP/JSON/TXT/ICS 後直接拖進 `_inbox/`（或 `<account_id>/` 子資料夾），系統待寫入穩定後自動偵測平台、SHA-256 去重、匯入並歸檔至 `_imports_raw/`；失敗檔案移至 `_inbox/_failed/` 並發出警告。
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
- **Chrome 擴充即時側錄（11 大 Web AI＋自動多帳號偵測＋增量側欄批次備份）**：ChatGPT、Claude、Gemini、Google AI Mode (`udm=50`)、Google AI Studio（含系統指令／模型／參數）、Grok、DeepSeek、Qwen、Kimi、Microsoft Copilot、Muse（含主聊天室與副聊天室）。
- **側欄批次備份支援平台**：ChatGPT、Claude、Grok、Kimi、Qwen、Muse、Google AI Mode。批次前會自動捲動側欄載入更多歷史項目，結尾顯示「側欄共載入 N 筆」；增量模式會重抓最近 10 篇已封存對話，避免在手機或別台電腦接續的對話永遠不更新。
- **桌面端與筆記監控**：Cursor、Antigravity、Codex、VS Code Copilot，以及自訂本地筆記資料夾（`.md` / `.txt` / `.docx`）。
- **LINE 本機媒體自動備份（opt-in）**：增量備份電腦版 LINE `Data`+`Cache` 的明文圖片/影片/語音（檔頭判斷）、`.eimg` 加密縮圖冷備份與 `.edb` 資料庫快照，sha256 去重；手機媒體可經 adb 拉取。儀表板「儲存設定」→「LINE 本機備份」可開啟關、填媒體目的地（預設 `<archive_dir>/_line_backup`）與匯出 txt 資料夾，並按「立即備份（電腦）／＋手機（需接線）／只統計不複製」（按鈕會先儲存目前設定再執行）；開啟後由維護排程定期執行。對話文字為半自動：手機逐聊天室匯出 txt 放進 txt 資料夾後自動匯入，貼圖／表情回應無法對照到訊息。亦可直接改 `config.json` 的 `line_backup_*` 或呼叫 `POST /api/line-backup/scan`（`{"adb":true}` 拉手機、`{"dry_run":true}` 只統計）。獨立腳本版在 `scripts/line_backup.py`。注意：LINE 官方雲端備份與 `.eimg`/`.edb` 為加密格式，冷備份僅保存原檔、不能直接開啟。
- **官方備份匯入（支援百 MB～4 GB 檔案）**：ChatGPT（含分支與引用）、Claude、DeepSeek、Grok、Qwen、Kimi、Muse（manifest / ZIP / JSON / TXT 匯出）、Google Takeout（含 Google Calendar `.ics`）、Meta (Instagram / Facebook / Messenger 完整分離與活動檔)、Discord（官方包與 Exporter 合併保護）、LINE (`.txt` 時間窗續接)、Chrome History、Life Archive `raw.json`。

---

## 本機快速啟動與 24 小時常駐（三步驟）

需要 **Node.js 22.16+**（內建免旗標 `node:sqlite` 與 FTS5 trigram 中文全文檢索；啟動時自動檢查版本與 SQLite FTS5 支援）。`sharp` 影像縮圖為選用功能，即使環境缺少原生二進位也會自動降級保留原圖並正常啟動。

1. **安裝依賴（含鎖定版 `package-lock.json`）**：
   ```bash
   npm ci
   ```
   *(若尚未建立或更新鎖定檔，亦可執行 `npm install`)*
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

# 不依賴 Node.js，用 Python 3 標準函式庫從資料夾獨立重建 SQLite 與 CSV（--csv 為輸出資料夾，會寫入 conversations.csv 與 messages.csv）
python3 AI_Archive/_tools/standalone_restore.py --archive ./AI_Archive --out ./rebuilt.sqlite --csv ./rebuilt_csv
py -3 AI_Archive\_tools\standalone_restore.py --archive .\AI_Archive --out .\rebuilt.sqlite --csv .\rebuilt_csv

# 執行完整自動化測試（涵蓋黃金檔回歸、跨平台安全、備份版本與自動修復等全套驗證）
npm test

# TypeScript 型別檢查
npm run build

# 本機開發模式（綁定 127.0.0.1:3000）
npm run dev

# 雲端預覽模式（綁定 0.0.0.0:3000 — 僅供預覽開發，存放真實私密資料時請務必改用 npm start；
# 非本機綁定時儀表板不嵌入 API token、/api/auth/token 擴充功能配對一律回 403）
npm run dev:preview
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


