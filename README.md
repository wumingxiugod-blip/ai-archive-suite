# AI Archive Suite — 本機全平台對話資料庫

一套本機優先（Local-First）的跨平台 AI 與通訊對話歸檔系統：結合 **Node.js 22 內建 SQLite + FTS5 全文檢索**、**人類可讀 Markdown / `raw.json` 雙軌寫碟**、**WebP 圖片自動壓縮去重**、**只增不刪事件日誌（Audit Log）**、**桌面端 AI 本地監控**，以及 **Chrome 擴充功能即時側錄**。

---

## 核心功能

### 1. 真實雙軌持久化（重啟不遺失）
- **SQLite 資料庫 (`AI_Archive/archive.db`)**：使用 Node.js 22 內建 `node:sqlite`（WAL 模式 + FTS5 全文索引），零原生編譯依賴。
- **人類可讀檔案 (`AI_Archive/<platform>/<account>/<date>_<title>/`)**：每篇對話自動產出 `conversation.md`（含 YAML frontmatter、訊息時間、修改前版本紀錄與已刪除訊息封存區）與 `raw.json`。
- **圖片自動壓縮去重 (`AI_Archive/_assets/`)**：透過 `sharp` 自動轉存 WebP、記錄真實 `width`/`height` 並以 SHA-256 去重。
- **持久化設定檔 (`config.json`)**：WebP 畫質、是否保留 `raw.json`、桌面端監控路徑與掃描間隔全部持久化存碟。

### 2. 發送／修改／刪除時間追蹤、中文全文檢索與本機安全防護 (v2.3.0)
- **全平台精確時間戳（JSON + SSE 串流 + XHR / `batchexecute`）**：
  - 網頁擴充功能以唯讀 MAIN-world 攔截器覆蓋 10 大 AI 平台：不只解析歷史 JSON，也攔截新訊息送出（POST / `text/event-stream` SSE）與 Google `batchexecute`/XHR（Gemini、AI Studio），優先標記精確來源時間（`timestamp_source: "source"`），無法取得時誠實標記首次側錄時間（`timestamp_source: "captured"`）。
  - 官方匯入檔保留原始精確時間戳，並在合併時自動將 `"captured"` 升級補齊為官方精確時間（`timestamp_enriched`）。
- **只增不刪與防誤刪機制**：
  - **防 AI 串流誤刪**：偵測串流中自動延遲擷取，後端採雙重快照冷卻期（2-strike）確認刪除，並記錄「最後看到 `last_seen_at` ～ 偵測消失 `deleted_at`」誠實區間。
  - **長對話虛擬捲動保護**：捲動中產生的部分快照絕不直接確認刪除；僅針對位於可視區間內的缺席訊息累計「待確認刪除」標記，回到完整視圖時立即加速確認。
  - **安全側邊欄整篇刪除偵測**：僅在側邊欄未收合、未搜尋過濾時比對；未完整載入時採「可視時間視窗保護」，絕不誤刪超出懶載入範圍的舊對話。
  - **修改版本歷史**：訊息修改自動保留最多 20 筆 `previous_versions` 並記錄 `message_edited` 事件。
- **中文與多語全文檢索**：3 字以上中文自動命中 SQLite FTS5 `trigram` 索引（支援 BM25 排序與高亮摘要）；1–2 字短詞與 `%`/`_` 等符號採跳脫 `LIKE ... ESCAPE '\'` 並產出安全高亮摘要。
- **完整分頁時間軸與無截斷匯出**：Web UI 支援「載入更多紀錄」分頁瀏覽完整對話歷史，`/api/export/events` 採分頁迴圈無截斷匯出完整 JSONL。
- **本機深度安全防護**：
  - **全端點 Token 驗證 + Host 標頭檢查**：所有讀取（`/api/conversations`、`/api/stats`、`/api/events`、`/api/export/*`、`/api/assets/*`）與寫入端點皆強制驗證 `X-Archive-Token`；本機模式嚴格驗證 `Host` 為 `127.0.0.1` / `localhost` / `[::1]` 加實際埠號，阻斷 DNS rebinding。
  - **擴充 ID 自動鎖定（TOFU + 白名單）**：`/api/auth/token` 首次配對後自動鎖定您的擴充 ID（可於 Dashboard「儲存設定」檢視或管理 `allowed_extension_ids`），避免其他已安裝擴充讀取您的 Token。
  - **防 XSS 搜尋摘要 + 嚴格 CSP + 連結白名單**：搜尋摘要先由後端以私有標記字元與 HTML 跳脫處理，前端再以純 DOM 節點渲染；儀表板套用每次請求隨機 `nonce` 的嚴格 CSP，附件端點加上 `sandbox` 隔離，外部連結僅允許 `http://` 與 `https://`。

### 3. 進階紀錄、備份與敏感保護 (v2.4.0)
- **一鍵備份 (ZIP) 與完整性檢查**：
  - 啟動時自動執行 SQLite `PRAGMA integrity_check`，儀表板頂部即時顯示狀態，並可於「儲存設定」手動重檢（`GET /api/integrity`）。
  - 儀表板一鍵下載完整備份 ZIP（`GET /api/backup`），使用 WAL 安全快照 `VACUUM INTO` 打包 `archive.db`、`_assets/**`、`config.json` 與 `backup_manifest.json`。
- **模型、系統指令與參數紀錄**：
  - 保留對話層級 `model_name`、`system_prompt`、`custom_instructions`、`project_name`（GPT / Project / Gem）與 `model_params`（`temperature`、`top_p`、`top_k`、`max_output_tokens`、`thinking_budget`），以及每則訊息的 `model_name`。
  - Google AI Studio 與其他 9 大平台同時透過 DOM 與唯讀網路攔截器擷取；*實務提醒：由於各家網頁前端與 `batchexecute` 結構會持續微調，建議在真實 Chrome 中抽測實際 AI Studio / 平台頁面確認欄位命中率。*
- **敏感資訊偵測標記（保真不遮蔽）與排除**：
  - 自動偵測 `sk-`、`sk-ant-`、`AIza`、`ghp_`、`AKIA`、PEM 私鑰、JWT 等密鑰樣式並加上警告標記（**絕不自動遮蔽原檔**，維持封存保真度）。
  - 儀表板支援「僅看敏感」篩選；語料匯出（Corpus ETL）預設勾選「排除含敏感資訊的訊息」（`exclude_sensitive=1`），避免密鑰外洩進訓練語料。
  - Chrome 擴充彈窗支援 **依平台排除** 與 **排除目前對話**（排除後停止自動存檔，仍可手動點擊立即備份）。
- **引用來源（Citations）**：
  - 保留 AI 搜尋／接地來源連結（僅限安全 `http://` / `https://`），於 SQLite、`conversation.md`、`raw.json` 與儀表板訊息下方整齊呈現。
- **ChatGPT 匯入保留所有分支**：
  - 官方匯入檔解析 `mapping` 樹狀結構時，除主線外一併完整保留所有重新生成或編輯提問後的旁支回應（`branches`），支援 FTS5 全文檢索、`conversation.md` 附錄與儀表板摺疊檢視。

### 4. 全平台支援
- **Chrome 擴充即時側錄（10 大 Web AI）**：ChatGPT、Claude、Gemini、Google AI Mode (`udm=50` 含側邊欄 ID 比對、歷史批次備份與檔案上傳卡)、**Google AI Studio**（含系統指令／模型／參數擷取與新對話草稿穩定 ID）、Grok、DeepSeek、Qwen、Kimi、Microsoft Copilot。
- **桌面端本地監控（真實檔案掃描）**：Cursor (`state.vscdb`)、Antigravity (`.gemini/antigravity/brain`)、Codex (`.codex/sessions/*.jsonl`)、VS Code Copilot (`workspaceStorage/*/chatSessions/*.json`)。
- **官方備份匯入（JSON / ZIP / HTML / TXT）**：ChatGPT（含完整分支、模型、系統/自訂指令與引用來源）、Claude、DeepSeek (v2/v3)、Grok、Qwen、Google Takeout (Gemini / AI Mode / 我的活動)、Meta (IG / FB / Messenger 含 Mojibake 修復)、Discord (官方資料包 ZIP / DiscordChatExporter JSON)、LINE (`.txt`)、Chrome History、AI Archive `raw.json`。
- **數位分身語料匯出 (Corpus ETL)**：一鍵匯出 `corpus_self_only.jsonl`（純本人發言＋上一句 `prompt_context`）與 `corpus_all.jsonl`（預設自動排除含敏感資訊訊息）。

---

## 本機快速啟動與 24 小時常駐（三步驟）

需要 **Node.js 22.13+**（內建免旗標 `node:sqlite`）。

1. **安裝依賴**：
   ```bash
   npm install
   ```
2. **啟動本機後台**（預設安全綁定 `127.0.0.1:18765`，僅允許本機與已鎖定的 Chrome 擴充連線）：
   - **推薦（24 小時系統匣常駐＋開機自啟）**：雙擊 **`install_autostart.bat`**（會登錄 Windows 工作排程器並立即啟動系統匣圖示 `tray_daemon.ps1`，含斷線自動重啟、右鍵快速開儀表板／封存夾；純無圖示背景請執行 `install_autostart.bat --headless`，移除請執行 `install_autostart.bat --uninstall`）。
   - **單次啟動系統匣**：雙擊 **`start_tray.vbs`**。
   - **前景終端機模式**：雙擊 **`start_local.bat`** 或執行 `npm start`。
   啟動後瀏覽器開啟 `http://127.0.0.1:18765` 即可使用 Dashboard。
3. **安裝 Chrome 擴充功能**：
   - 開啟 `chrome://extensions/` → 右上角開啟「開發人員模式」
   - 點擊「載入未封裝項目」→ 選擇本專案的 `chrome_extension` 資料夾
   - 擴充首次連線會自動與本機後台配對並鎖定本擴充 ID（可於 Dashboard「儲存設定」檢視或調整），自動偵測 `18765 / 3000` 埠口（支援 500 筆智慧壓縮離線佇列與容量警示）

---

## 測試與開發指令

```bash
# 執行自動化測試（持久化、WebP、防誤刪、安全防護 XSS/Host/Auth/Extension ID、CJK 搜尋、桌面端監控）
npm test

# TypeScript 型別檢查
npm run build

# 雲端預覽模式（綁定 0.0.0.0:3000 — 僅供預覽開發，含真實私密資料時請務必改用 npm start）
npm run dev
```
