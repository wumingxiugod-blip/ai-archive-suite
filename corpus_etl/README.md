# 跨平台 AI + 社群聊天離線語料庫建置工具（Corpus ETL Toolkit）

專為**每季／每半年批次收割官方匯出檔**設計的零維護離線清洗管線。**不需要安裝第三方套件**（純 Python 標準函式庫即可執行；若已安裝 Pillow 則會自動將圖片壓縮為 WebP 省 60–80% 空間）。

## 支援自動辨識的匯出格式

- **AI 對話**：ChatGPT (`ZIP`/`JSON`)、Claude (`ZIP`/`JSON`)、DeepSeek (`JSON`/`ZIP`)、Grok (`ZIP`/`JSON`)、Qwen (`JSON`)、Google Takeout（`Gemini Apps` JSON/HTML、`AI Mode` HTML、`Gemini in Workspace`、`NotebookLM` 對話與來源），以及本機桌面端 **Cursor、Antigravity、Codex、VS Code Copilot**。
- **Google 個人活動與影音紀錄**：Google Takeout 中的 **YouTube**（留言、直播聊天室、上傳影片、觀看／搜尋紀錄）、**Chrome**（瀏覽歷史／書籤）、**Google Search / Assistant / Maps / Lens / Play Store** 等活動紀錄（活動類紀錄會歸入 `activity` 角色與 `markdown/activity/`，不混入 `corpus_self_only.jsonl`）。
- **社群聊天**：
  - **Instagram / Facebook / Messenger**：Meta 帳號中心官方 JSON / ZIP（**內建自動修復 Meta 著名的 Latin-1 中文亂碼 Bug**，並自動抽出照片／影片／語音）。
  - **LINE**：官方匯出 `.txt`（完整支援台灣繁體中文上午／下午時間與多行訊息）。
  - **Discord**：官方「要求所有個人資料」ZIP，以及 DiscordChatExporter JSON。

## 使用方式（3 步驟）

1. **填寫你的名字**：打開 `config.json`，在 `self_names` 填入你在 IG、FB、LINE、Discord 的顯示名稱／暱稱（這樣程式才能精準標記 `speaker_role: "self"`）。
2. **丟進官方備份檔**：把下載回來的 `.zip`、`.json`、`.txt` 全部丟進 `raw_exports/` 資料夾（可以隨意建子資料夾，不用解壓縮）。
3. **執行清洗**：雙擊 **`run_etl.bat`**（或執行 `python build_corpus.py`）。每次重跑都會透過 SHA-256 自動去重，**完全不會產生重複訊息**。

## 輸出產物（`Corpus_Output/`）

- `corpus_self_only.jsonl`：**純「你自己說過的話」語料庫**，每筆自動附上上一句對方的話（`prompt_context`），可直接拿來做數位分身微調、風格分析或個人 RAG。
- `corpus_all.jsonl`：完整跨平台標準化語料（標記 `self` / `other` / `ai`）。
- `corpus.db`：SQLite + FTS5 全文檢索資料庫。
- `markdown/`：人類可讀且 Git 友善的 Markdown（社群聊天室會自動按「**聯絡人 / 年-月.md**」切檔，避免單檔過大卡死）。
- `_media/`：全域 SHA-256 去重後的圖片、語音與影片。
- `stats.json`：各平台訊息量與本人總字數統計。

## 各平台官方匯出路徑速查

- **ChatGPT**：設定 → 資料控制 → 匯出資料
- **Claude**：設定 → 隱私 → 匯出資料
- **DeepSeek**：設定 → 資料管理 → 匯出資料
- **Gemini**：[Google Takeout](https://takeout.google.com/) → 僅勾選「Gemini 應用程式活動」
- **IG / FB / Messenger**：Meta 帳號中心 → 你的資訊和權限 → 下載你的資訊（格式請務必選 **JSON**）
- **Discord**：使用者設定 → 隱私與安全 → 要求所有個人資料
- **LINE**：進入重要聊天室 → 右上角選單 → 設定 → 傳送聊天紀錄（`.txt`）
