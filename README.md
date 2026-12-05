# AI Archive Suite v3.0.0 — 終身封存版（本機全平台個人對話資料庫）

一套為數十年後仍可完整閱讀與獨立重建而設計的本機優先（Local-First）跨平台個人知識與對話封存系統：結合 **Node.js 22 內建 SQLite + FTS5 全文檢索**、**人類可讀 Markdown / `raw.json` 雙軌寫碟與零依賴重建**、**原圖原位元保真 (`keep_original_images`)**、**原始匯出檔唯讀保險庫 (`_imports_raw/`)**、**串流異地備份與定期 SHA-256 驗證**、**只增不刪事件日誌（Audit Log）**、**桌面端 AI 與個人筆記資料夾監控**，以及 **Chrome 擴充功能即時側錄**。

---

## v3.0.0 終身封存版核心升級（F1–F4 / A1–A4 / B1–B4 / C1–C5）

### 1. 檔案保真、零依賴重建與大檔匯入 (A1–A3)
- **從資料夾完整重建資料庫 (`A1`)**：就算 `archive.db` 損毀或遺失，只要保留 `AI_Archive/` 資料夾即可透過 `npm run rebuild-db` 完整重建 SQLite 與 FTS5 索引（優先讀 `raw.json`，無 `raw.json` 時自動降級解析 `conversation.md`）。系統並內建每週一次「臨時 DB 重建比對驗證」。
- **圖片預設保留原檔 (`A2`)**：`keep_original_images` 預設為 `true`，所有圖片按原格式、原位元組（bit-exact）永久存於 `AI_Archive/_assets/`，並可選產生衍生 `.webp` 縮圖供儀表板預覽。
- **百 MB 以上大檔匯入與原始檔保險庫 (`A3`)**：`/api/import` 改用磁碟串流暫存（上限 4 GB，不再吃爆記憶體），另提供 CLI `npm run import -- <檔案路徑>`。所有匯入的官方原始 ZIP / JSON / HTML / TXT 均以原位元組唯讀（`0444`）保存於 `AI_Archive/_imports_raw/<platform>/` 並記錄 SHA-256。

### 2. 完整異地備份、SHA-256 驗證與長期可讀性 (F1–F2, A4, B1–B4)
- **真正完整的非阻塞串流備份 (`F1 + F2`)**：無論是瀏覽器一鍵下載 ZIP（`GET /api/backup`）或本機異地鏡像（`POST /api/backup/run`），均完整涵蓋 `archive.db`（WAL 安全快照）、所有 `conversation.md`、`raw.json`、`_assets/`、`_imports_raw/`、`README_FOR_FUTURE_ME.md`、已剝離 `api_token` 的 `config.json` 與逐檔 SHA-256 `backup_manifest.json`，全程非同步分塊串流不阻塞主執行緒。
- **排程異地備份、每季雜湊抽檢與 5 年介質遷移提醒 (`A4`)**：
  - 於「儲存設定」填入一或多個異地目標路徑（例如外接硬碟、NAS 或雲端同步夾），即可定時鏡像備份並每 90 天逐檔驗證 SHA-256，偵測到遺失或位元損毀（bit-rot）時立即在儀表板與 Windows 系統匣發出紅色嚴重警示。
  - 可選開啟敏感對話子集加密（搭配環境變數 `ARCHIVE_BACKUP_PASSPHRASE`，採標準 AES-256-GCM + scrypt 封裝）。
  - 距建庫或上次介質遷移滿 5 年時自動提醒複製資料至新硬碟並標記已遷移。
- **給 20 年後自己的說明文件與 Schema 版本號 (`B1`)**：自動於 `AI_Archive/README_FOR_FUTURE_ME.md` 維護純文字繁中指南（含資料夾結構、SQLite 表格定義、Node.js 與相依套件版本、無本程式時獨立閱讀與還原教學）；`schema_version: 3` 統一寫入 SQLite `PRAGMA user_version`、`conversation.md` frontmatter、`raw.json` 與 `backup_manifest.json`。
- **各平台蒐集健康監控與官方匯出提醒 (`B2 + B3`)**：於「封存維護中心」檢視每個平台最後蒐集時間、每週訊息量、瀏覽器擴充零訊息異常事件，當常用平台超過設定天數（預設 14 天）無新資料、或官方資料包超過 120 天未匯入時發出提醒。
- **串流化數位分身語料匯出 (`B4`)**：`/api/export/corpus` 採分頁串流寫出 JSONL，支援依 **人生階段**、**台北時間起訖日期**、**平台**、**排除敏感訊息（預設開啟）** 與 **隱私脫敏（C5）** 篩選匯出。

### 3. 個人回憶瀏覽、標註與寫作整合 (C1–C5)
- **按日期瀏覽（台北時間 `Asia/Taipei`）(`C1`)**：跨所有 AI 對話、通訊軟體與個人筆記依日期時間軸閱讀當天一切互動，並誠實標註僅有側錄時間（`captured`）的訊息。
- **人生階段標籤 (`C2`)**：自訂日期區間標籤（如「大學時期」「創業第一年」），自動標示在日期瀏覽頁並可直接用於語料篩選匯出。
- **跨平台人物清單 (`C3`)**：將同一人在 LINE、Instagram、Discord、Messenger 的不同暱稱合併歸戶並加上關係備註，附「前 20 名尚未歸戶的常見發言人」自動建議。
- **個人寫作與筆記資料夾監控 (`C4`)**：在「儲存設定」加入本地筆記資料夾（如 Obsidian vault、日記夾），自動監控 `.md`、`.txt` 與 `.docx` 並以 `notes` 平台入庫；每次編輯均自動保留 `previous_versions` 完整修改史。
- **語料匯出選擇性隱私脫敏 (`C5`)**：僅於匯出當下將手機號碼、Email、`@帳號`/ID 與人物清單中的第三人稱呼替換為 `[PHONE]`、`[EMAIL]`、`[HANDLE]`、`[PERSON_N]`，**絕不更動資料庫與原始封存檔**。

### 4. 安全防護、防誤刪與高精度紀錄 (F3–F4, v2.3–v2.4)
- **低誤報敏感偵測與嚴格參數白名單 (`F3 + F4`)**：修復程式變數（如 `os.environ["DB_PASSWORD"]`、`process.env.API_KEY`）造成的假陽性，只標記真正的密鑰／密碼字面值且絕不遮蔽原檔；`model_params` 嚴格僅保留標準模型參數白名單。
- **全平台精確時間戳 + 2-strike 防串流誤刪 + 虛擬捲動保護 + 安全側邊欄刪除比對**：保留發送／修改／刪除時間與 `previous_versions`，ChatGPT 官方匯入完整保留所有重新生成與編輯旁支（`branches`）及引用來源（`citations`）。
- **本機縱深防禦**：全端點 `X-Archive-Token` 驗證、嚴格 `Host` 標頭防 DNS Rebinding、Chrome 擴充 ID 自動鎖定（TOFU）、每次請求隨機 `nonce` 嚴格 CSP、搜尋摘要安全跳脫防 XSS、附件 `sandbox` 隔離，且所有備份內之 `config.json` 自動剝離 `api_token`。

---

## 支援平台
- **Chrome 擴充即時側錄（10 大 Web AI）**：ChatGPT、Claude、Gemini、Google AI Mode (`udm=50`)、Google AI Studio（含系統指令／模型／參數）、Grok、DeepSeek、Qwen、Kimi、Microsoft Copilot。
- **桌面端與筆記監控**：Cursor、Antigravity、Codex、VS Code Copilot，以及自訂本地筆記資料夾（`.md` / `.txt` / `.docx`）。
- **官方備份匯入（支援百 MB～4 GB 檔案）**：ChatGPT（含分支與引用）、Claude、DeepSeek、Grok、Qwen、Google Takeout、Meta (IG / FB / Messenger)、Discord、LINE (`.txt`)、Chrome History、AI Archive `raw.json`。

---

## 本機快速啟動與 24 小時常駐（三步驟）

需要 **Node.js 22.13+**（內建免旗標 `node:sqlite`）。

1. **安裝依賴**：
   ```bash
   npm install
   ```
2. **啟動本機後台**（預設安全綁定 `127.0.0.1:18765`）：
   - **推薦（24 小時系統匣常駐＋開機自啟＋維護警示通知）**：雙擊 **`install_autostart.bat`**（登錄 Windows 工作排程器並啟動 `tray_daemon.ps1`，支援斷線重啟、每 10 分鐘輪詢維護警示並跳出系統匣氣球通知，右鍵可一鍵執行異地備份與雜湊驗證；純無圖示背景請執行 `install_autostart.bat --headless`，移除請執行 `install_autostart.bat --uninstall`）。
   - **單次啟動系統匣**：雙擊 **`start_tray.vbs`**。
   - **前景終端機模式**：雙擊 **`start_local.bat`** 或執行 `npm start`。
   啟動後瀏覽器開啟 `http://127.0.0.1:18765` 即可使用 Dashboard。
3. **安裝 Chrome 擴充功能**：
   - 開啟 `chrome://extensions/` → 右上角開啟「開發人員模式」
   - 點擊「載入未封裝項目」→ 選擇本專案的 `chrome_extension` 資料夾
   - 擴充首次連線會自動與本機後台配對並鎖定本擴充 ID（可於 Dashboard「儲存設定」檢視或管理）。

---

## CLI 維護與測試指令

```bash
# 從 AI_Archive/ 資料夾重建 archive.db（無須舊 DB）
npm run rebuild-db
# 可選參數：npm run rebuild-db -- --archive ./AI_Archive --out ./AI_Archive/archive.db

# 命令列匯入大型官方資料包（不經瀏覽器上傳，支援 GB 級檔案並自動進 _imports_raw/ 保險庫）
npm run import -- "D:\Downloads\takeout.zip" --platform auto --account default

# 執行完整自動化測試（涵蓋 v2.2–v3.0 全部功能與安全驗證）
npm test

# TypeScript 型別檢查
npm run build

# 雲端預覽模式（綁定 0.0.0.0:3000 — 僅供預覽開發，存放真實私密資料時請務必改用 npm start）
npm run dev
```

