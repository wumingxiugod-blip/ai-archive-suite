# AI Archive Suite — 全平台 AI 對話自動備份與本機檢索系統

將你在 **14 個 AI 平台（9 個網頁端 + 5 個桌面端）** 的所有對話、程式碼區塊與圖片附件，統一自動歸檔為本機 **SQLite 全文檢索資料庫 + 人類可讀的 Markdown 檔案**，支援常駐背景持續存檔。

## 支援平台清單

- **網頁端（透過 Chrome 擴充功能即時自動同步）**：
  - Google AI Mode (`google.com/search?udm=50`)
  - ChatGPT (`chatgpt.com`)
  - Claude (`claude.ai`)
  - Gemini (`gemini.google.com`)
  - Grok (`grok.com` / `x.com/i/grok`)
  - DeepSeek (`chat.deepseek.com`)
  - Qwen (`chat.qwen.ai` / `tongyi.aliyun.com`)
  - Kimi (`kimi.moonshot.cn` / `kimi.com`)
  - Microsoft Copilot (`copilot.microsoft.com`)
- **桌面端（透過 Python 本機檔案監控自動同步）**：
  - Cursor (`%APPDATA%\Cursor\User\...\state.vscdb`)
  - Antigravity (`%USERPROFILE%\.gemini\antigravity\brain\`)
  - Codex (`%USERPROFILE%\.codex\sessions\*.jsonl`)
  - VS Code GitHub Copilot Chat (`%APPDATA%\Code\User\workspaceStorage\*\chatSessions\*.json`)
  - ChatGPT 桌面 / Qwen 桌面：因雲端帳號與網頁版互通，透過網頁端同步或官方匯出即可完整備份。

## Windows 快速安裝（3 步驟）

### 步驟 1：啟動 Python 後台
1. 解壓縮本資料夾到你想長期放置的位置（例如 `D:\Tools\ai_archive_suite`）。
2. 雙擊 **`start_daemon.bat`**。
   - 首次執行會自動建立 `.venv` 並安裝所需套件（需有 Python 3.10+）。
   - 啟動後會在右下角系統匣顯示圖示，並在 `http://127.0.0.1:18765` 開啟本機搜尋介面。

### 步驟 2：安裝 Chrome 擴充功能
1. 在 Chrome 網址列輸入 `chrome://extensions/`。
2. 開啟右上角的 **「開發人員模式」**。
3. 點擊左上角 **「載入未封裝項目」**，選擇本專案內的 **`chrome_extension`** 資料夾。
4. 之後只要在 Chrome 打開上述任一 AI 網頁聊天，對話結束約 3.5 秒後就會自動存到本機；就算後台暫時沒開，也會先存進離線佇列，後台啟動後自動補傳。

### 步驟 3：設定開機自動靜默常駐（選用）
- 雙擊 **`install_autostart.bat`**，即可加入 Windows 開機自動啟動（透過 `start_background.vbs` 無黑窗靜默常駐系統匣）。

## 檔案儲存結構與省空間設計

所有對話預設存在專案內的 `AI_Archive/`（可在 `config.json` 修改 `archive_dir`）：

```text
AI_Archive/
├── archive.db                 # SQLite + FTS5 全文檢索主索引
├── _assets/                   # 全域 SHA-256 去重圖片庫（預設自動轉高畫質 WebP）
│   └── ab/abcdef1234....webp
├── chatgpt/
│   └── 2026-12-03_對話標題_a1b2c3/
│       ├── conversation.md    # 含 YAML frontmatter、程式碼區塊與本地圖片相對路徑
│       └── raw.json           # 原始結構化備份（可在設定中關閉）
├── claude/
├── gemini/
├── cursor/
└── ...
```

- **切換 WebP / 保留原圖**：開啟 `http://127.0.0.1:18765` 點右上角 **「儲存設定」**，即可一鍵切換圖片自動轉 WebP 或保留原始 PNG/JPG。
- **補齊過去歷史對話**：點右上角 **「匯入官方備份」**，上傳 ChatGPT、Claude、DeepSeek 或 Google Takeout (Gemini) 下載的 JSON / ZIP 檔即可批次匯入並自動去重。
- **維護網頁端改版**：若某個 AI 網站改版導致擷取不到訊息，只需修改 `chrome_extension/adapters/registry.js` 中對應平台的 CSS selector，不影響其他平台。
