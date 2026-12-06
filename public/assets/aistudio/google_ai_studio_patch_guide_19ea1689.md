# AI Archive Suite v3.0.0（`wumingxiugod-blip/ai-archive-suite`）修改規格書

> **給 Google AI Studio 的執行指令**：請根據以下實測驗證過的規格，直接修改 `wumingxiugod-blip/ai-archive-suite`（v3.0.0 Node.js / TypeScript 版）程式碼，補齊 Google Takeout 深度解析、語料角色隔離與 Windows 檔名安全防護。  
> **約束條件**：
> 1. 保留現有 v3.0.0 全部功能（`StreamingZipReader`、`AI_Archive/_imports_raw/` 唯讀保險庫、`npm run rebuild-db`、`Asia/Taipei` 時間軸、`X-Archive-Token` 安全防護、`keep_original_images`、異地備份與 SHA-256 驗證）。
> 2. 僅使用現有 `package.json` 依賴與 Node.js 22 內建 API（勿新增外部 HTML 解析套件，避免破壞零外部解析器依賴）。
> 3. 所有修改完成後必須通過 `npm run build`（`tsc --noEmit`）與 `npm test`。

---

## 修改總覽

| 檔案 | 修改重點 |
| :--- | :--- |
| `src/storage.ts` | 修正 Windows 控制字元／保留字元檔名防護；補齊平台標籤與 `exportCorpus` 的 `self_only`／`activity`／`other` 角色判定邏輯 |
| `src/importers.ts` | 升級 Google Takeout 完整解析（`Gemini Apps` 多輪重組與附件、`AI Mode` + Lens 配對、`Gemini in Workspace`、`NotebookLM`、`YouTube` CSV/HTML、`Chrome` 與其餘 `我的活動` 依日分組），並避免 Takeout ZIP 重複讀取大型 JSON/HTML |
| `public/index.html` | 補齊 `PLATFORMS` 篩選頁籤（`notebooklm`、`google_activity` 等）與匯入說明文字 |
| `tests/archive.test.ts` | 補齊上述所有格式、時間戳、附件配對、Windows 檔名防護與 `self_only` 純淨度回歸測試 |

---

## 一、`src/storage.ts` 修改項目

### 1.1 強化 `sanitizeFilename` 與 `sanitizeAccountId`（修復 Windows `EINVAL` 崩潰風險）
目前 `src/storage.ts` 第 496–511 行的 `sanitizeFilename` 與 `sanitizeAccountId` 僅移除 `[\\/:*?"<>|\r\n\t]+`，未移除其餘 ASCII 控制字元，且先 `.replace(/^[._ ]+|[._ ]+$/g, "")` 後才 `.slice(0, maxLen)`。實測真實 Gemini 對話標題若帶有從 PDF 複製的 `\x10`–`\x1f` 控制字元，會在 Windows 觸發 `EINVAL` 寫檔失敗。

**修改方式**：
1. 正則改為移除全範圍控制字元與非法路徑字元：`[\x00-\x1f\x7f\\/:*?"<>|]+`。
2. 截斷 `.slice(0, maxLen)` **之後**，再次移除尾端 `[._ ]+`（Windows 不允許資料夾／檔名以 `.` 或空白結尾）。
3. 檢查結果（不分大小寫）是否為 Windows 保留裝置名稱 `CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`，若是則加上前綴 `_`。

### 1.2 擴充平台清單與修正 `exportCorpus` 角色判定（保護 `corpus_self_only.jsonl` 純淨度）
目前 `src/storage.ts` 第 27–67 行與第 4516–4525 行存在兩個語意衝突：
- `youtube` 屬於 `ACTIVITY_PLATFORMS`（`channelType === "activity"`），但第 4516–4525 行寫死 `channelType === "activity" ? "activity" : ...`，導致 YouTube **本人留言／直播聊天室／上傳影片說明**即使匯入時設為 `role: "user"`，匯出 `self_only` 時仍會被強制壓成 `"activity"` 而遺失。
- 若將 NotebookLM `Sources`（多為外部教材 PDF）匯入 `notebooklm`（`channelType === "ai"`），目前非 `"user"` 的訊息一律標為 `"ai"`，容易與 AI 模型回覆混淆。

**修改方式**：
1. 在 `PLATFORM_LABELS` 補齊細分或整合標籤（與 `public/index.html` 保持一致；建議保留 `google_activity` 或另增 `google_search`、`google_maps`、`google_lens`、`google_play`、`google_assistant` 並全數列入 `ACTIVITY_PLATFORMS`）。
2. 修改 `src/storage.ts` 第 4516–4525 行的 `speakerRole` 判斷優先序：
   - 若 `m.role === "other"` 或 `m.role === "system"` → `speakerRole = m.role`（確保 NotebookLM 來源教材永遠不會偽裝成 `"ai"`，也不會混入 `self_only`）。
   - 若 `m.role === "activity"` → `speakerRole = "activity"`（確保 Chrome 瀏覽紀錄、YouTube 觀看／搜尋紀錄、Google Search、Play Store 紀錄永遠歸類為 `"activity"`）。
   - 若 `channelType === "notes"` 或 `m.role === "user"` → `speakerRole = "self"`（讓筆記、AI 提問、YouTube 本人留言／聊天室、Google Assistant `Said` 語音指令都能正確匯出到 `corpus_self_only.jsonl`）。
   - 其餘依原邏輯：`channelType === "social" ? "other" : "ai"`。

---

## 二、`src/importers.ts` 修改項目

目前 `importTakeoutHtml`（第 1678–1740 行）僅以簡單正規切出 `outer-cell`，存在以下缺口：時間戳一律留空 `""`、不支援多輪對話重組、不抽取圖片／音訊附件、會將數萬筆活動記錄拆成數萬個資料夾，且尚未支援 `NotebookLM`、`Gemini in Workspace` 與 `YouTube` CSV。請依下列 8 點重構為完整的 Google Takeout 解析管線：

### 2.1 新增 `parseTakeoutTs`（繁中／英文 Google Takeout 時間戳解析）
- 支援繁體中文格式：`YYYY年M月D日 [上午|下午|中午|凌晨|晚上|清晨] H:MM:SS [CST|UTC|GMT±H[:MM]]`
  - **關鍵邊界（實測資料已出現 `晚上20:xx`）**：
    - `上午`、`凌晨`、`清晨`：僅 `hh === 12` 轉 `0`（其餘 `hh` 不動）。
    - `中午`：僅 `1 <= hh <= 10` 時 `+ 12`（`中午12:` 維持 `12`、`中午11:` 維持 `11`）。
    - `下午`、`晚上`：**僅在 `1 <= hh <= 11` 時 `+ 12`**；若 `hh >= 12`（例如 Takeout 實際出現過的 `晚上20:15:30`）則保持原值，不可盲目 `+ 12` 導致無效時間。
  - 時區對應：`CST` 視為台北時間 `+08:00`；`UTC` 視為 `+00:00`；`GMT±H[:MM]` 解析偏移量；最終統一轉換為標準 ISO 8601 字串（建議使用 `toTaipeiIso` 或 UTC ISO，並與 `src/time.ts` 相容）。
- 支援英文格式：`Dec 3, 2026, 5:11:42 PM CST` 或 `3 Dec 2026, 17:11:42 UTC`。

### 2.2 升級 `htmlFragmentToMarkdown`
- 先移除 `<style>...</style>` 與 `<script>...</script>` 區塊（Takeout HTML 檔頭常包含約 140 KB 的 Material Design Lite CSS）。
- 補齊常用標籤轉換：
  - `<pre><code>...</code></pre>` 轉為圍欄程式碼區塊 ```` ```\n...\n``` ````（區塊內保留原始換行與縮排），行內 `<code>` 轉為 `` `...` ``。
  - `<h1>`–`<h6>` 轉為 `#`–`######`、`<blockquote>` 轉為 `> `、`<strong>`/`<b>` 轉 `**...**`、`<em>`/`<i>` 轉 `*...*`、`<ul>`/`<ol>`/`<li>` 處理縮排清單、`<tr>`/`<td>`/`<th>` 轉為表格列。
  - `<a href="...">label</a>`：若 `href` 與 `label` 相同或為 `javascript:` 則保留純文字，否則轉為 `[label](href)`。

### 2.3 重構 `我的活動/Gemini Apps/我的活動.html` 解析
1. **切分優化**：先從 `<body` 開始截取，再以 `<div class="outer-cell` 切分；各 cell 拆出左欄 `mdl-typography--body-1`、右欄 `mdl-typography--text-right`、底部 `mdl-typography--caption`。
2. **過濾雜訊**：跳過純操作紀錄（`Cleared previous feedback`、`Gave feedback`、`Selected preferred draft`、`Used Gemini Apps`、無內文的 `Created Gemini Canvas titled ...`），只處理 `Prompted` 記錄。
3. **重組多輪對話**：從 `caption` 區塊擷取 `https://gemini.google.com/app/<conv_id>`，以 `external_id = "gemini_app_<conv_id>"` 將同一對話的所有回合聚合在一起（找不到 URL 時才退回單筆 ID）。因 Takeout HTML 採新到舊逆序排列，聚合後依 `(ts, -origIndex)` 排序還原為**時間正序**，並以第一句非空提問首行（最多 60 字）作為 `title`。
4. **抽取本地附件**：
   - 解析左欄 `Attached N file.` 中的 `<a href="...">` 與右欄 `<img src="...">` / `<source src="...">`（需 `decodeURIComponent` 並去除 `#`/`?`，並於 `Gemini Apps/` 同目錄下做精準路徑＋去副檔名 stem fallback，以 `Set` 去重避免左右欄重複附上同一張圖）。
   - **圖片／音訊**（`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.mp3`, `.wav`, `.m4a`, `.ogg`, `.aac` 或 `sniffMimeFromBytes` 命中 `image/` / `audio/`）：透過 `entry.readBuffer()` 轉為 `AttachmentInput`（`raw_bytes`）交由 `storage` 存入 `_assets/`。
   - **大型非媒體檔案**（`.zip`, `.xlsx`, `.pptx`, `.docx`, `.pdf`, `.py`, `.html` 等）：**勿寫入 `_assets/`**，改在提問文字末尾附加 `[附件: 檔名]`，避免把 Takeout 內 1 GB 以上的壓縮檔或講義重複複製進圖庫。

### 2.4 重構 `我的活動/AI Mode/我的活動.html` 解析
1. 跳過 `Used AI Mode`；辨識 `Searched for`、`Searched with Google Lens` 與 `Attached`。
2. 同時相容兩種真實 HTML 回覆分隔格式：
   - `<p><strong>Search(?:&#39;|'|’)?s response:</strong></p>`
   - `<p><strong>Search(?:&#39;|'|’)?s response:</strong><br>`
   並同樣解析 `<p><strong>Your prompt:</strong><br>...</p>`（若無則退回 `Searched for` 後方的 `<a>` 查詢文字）。
3. **時間正序與附件配對**：將事件反轉為時間正序後，若在 `Searched for` 提問前 **300 秒內**出現 `Searched with Google Lens`（右欄含 `<img src>`）或 `Attached`（含本地檔案或 `myactivity.google.com/attachment` 連結），自動合併到該次 `Searched for` 提問的附件／圖片中（注意：`AI Mode/` 資料夾內的 `Unknown name` 等無副檔名檔案實為 JPEG，需配合 stem 比對與 `sniffMimeFromBytes` 辨識）。未配對到的獨立 Google Lens 圖片則以 `[Google Lens 圖片查詢]` 保留。
4. **依台北日期分組**：使用 `external_id = "google_ai_takeout_<YYYY-MM-DD>"`（`platform: "google_ai"`、`title: "AI Mode (<YYYY-MM-DD>)"`），避免數千筆 AI Mode 查詢各自產生獨立資料夾。

### 2.5 新增 `Gemini in Workspace/Conversation History/*.txt` 解析
- 辨識 `Takeout/Gemini in Workspace/Conversation History/*.txt`（實際內容為 JSON，包含 `conversation_turns`、`title`、`creation_time`）。
- 依 `turn_index` 排序：`user_turn.prompt` 寫入 `role: "user"`；`system_turn` 合併 `text[].data`、將 `citations` 轉為 Markdown 參考連結，並從同目錄解析 `images[]`（`<image_id>.jpg/.png/.webp`）放入 `attachments`。
- 若使用者透過單檔上傳該 `.txt`，需在 `nameLower.endsWith(".txt")` 分支中優先偵測 `conversation_turns` JSON，不可直接拋出「僅支援 LINE」。

### 2.6 新增 `NotebookLM` (`Takeout/NotebookLM/**`) 解析
1. 讀取筆記本中繼資料 `Takeout/NotebookLM/<notebook>/ metadata.json` 或 `<notebook>/<notebook> metadata.json`（注意 Takeout 內建檔名有時開頭含空白 `" metadata.json"`），取得 `title`、`createTime`、`lastViewed`。
2. **`Chat History/Chat Session - <id>.html`**：
   - 以 `/^(USER|MODEL):\s*/m` 切出所有對話區塊，轉換為 Markdown 後**跳過空白區塊並反轉陣列**（Takeout 的 Chat Session HTML 為新到舊逆序儲存，反轉後才是正確的 `USER` → `MODEL` 對話順序）。
   - 以 `platform: "notebooklm"`、`external_id: "notebooklm_chat_<id>"`、`title: "<nb_title> (Chat)"` 入庫，時間戳使用該筆記本 `lastViewed || createTime`。
3. **`Artifacts/*.md`**：直接讀取 Markdown 以 `role: "assistant"` 匯入；**略過無副檔名的互動式 JS/Angular 網頁檔**（例如 `拉丁字卡`、`天然災害 測驗`，這類檔案內含 `app-root` 與逾 1.5 MB 混淆程式碼，不應納入文本庫）。
4. **`Sources/*.html`**：搭配同目錄 `* metadata.json` 取得 `title` 與 `sourceAddedTimestamp`，將 HTML 轉為 Markdown 後以 **`role: "other"`**（不可用 `"user"` 或 `"assistant"`）寫入，確保講義／課本 PDF 文字可全文檢索但不混入 `self_only` 與 AI 回覆。

### 2.7 新增 `YouTube 和 YouTube Music/` CSV 與 Watch/Search 整合
1. **CSV 解析（`comments/comments.csv`、`聊天室/聊天室.csv`、`影片中繼資料/影片.csv`）**：
   - 先讀取 `頻道/頻道.csv`（或 `channels/channels.csv`）取得本人頻道名稱作為 `speaker`。
   - **關鍵格式處理**：YouTube 匯出留言欄位（`留言文字`、`聊天室留言文字`）常為**缺少外層中括號的多段 JSON 物件串接**，例如 `{"text":"@user"},{"text":" 內容"}`。請先嘗試 `JSON.parse(raw)`，失敗再試 `JSON.parse(`[${raw}]`)` 串接每個 `text` 欄位。
   - 本人留言、直播聊天室、上傳影片標題說明一律設為 `role: "user"`，並分別聚合為 `yt_comments`（或按月 `yt_comments_<YYYY-MM>`）、`yt_livechat`、`yt_uploads` 寫入 `platform: "youtube"`。
2. **觀看與搜尋紀錄去重（`watch-history.html`、`search-history.html`、`我的活動/YouTube/我的活動.html`）**：
   - `Takeout/我的活動/YouTube/我的活動.html` 與 `watch-history.html` 內容高度重疊；統一將 `Watched`／`Viewed` 歸入 `yt_watch_<YYYY-MM-DD>`、`Searched for` 歸入 `yt_search_<YYYY-MM-DD>`，每則皆設定 `role: "activity"` 與唯一 `platform_msg_id`（例如依據 `ts|text` 的 SHA-1 前綴）做訊息層去重，避免同時出現重複觀看條目與數千個獨立資料夾。

### 2.8 升級 `Takeout` 主流程與其餘 `我的活動` 服務（效能＋去重＋依日分組）
1. **專屬 Takeout ZIP 分流（避免重複讀取大檔）**：
   - 在 `importArchiveFile` 開啟 ZIP 後，先檢查是否存在 `Takeout/` 路徑（`/^takeout\//i`）。若為 Google Takeout ZIP，直接進入 `importGoogleTakeoutZip`：
     - **JSON 迴圈白名單**：只解析 `Chrome/歷史記錄.json`（或 `BrowserHistory.json`）、`NotebookLM/**/metadata.json`，以及檔名含 `activity`/`我的活動`/`gemini` 的 JSON；跳過上萬筆無關設定／問卷／Timeline JSON，避免把 82 MB `歷史記錄.json` 讀兩次。
     - **HTML 迴圈精準分派**：只依路徑分派 `我的活動/*/我的活動.html`（或 `My Activity/*/MyActivity.html`）、`YouTube*/觀看記錄/*.html`、`NotebookLM/**/Chat History/*.html`、`NotebookLM/**/Sources/*.html` 與 `Chrome/書籤.html`（或 `Bookmarks.html`），自動略過 Gemini Canvas 產生的遊戲／網頁附件 HTML（例如 `Chemical_Game-*.html`）。
2. **Chrome 紀錄整合**：
   - 若 ZIP 內已含 `Chrome/歷史記錄.json`，則跳過 `我的活動/Chrome/我的活動.html` 避免重複；並在 `importChromeHistoryJson` 中加入 `(ts, url)` 去重（過濾同秒內的 `CLIENT_REDIRECT` 跳轉）與將 `role` 設為 `"activity"`。同時新增 `Chrome/書籤.html`（`<A HREF="..." ADD_DATE="...">`）解析。
3. **其餘 `我的活動` 服務（`Search`、`Google Lens`、`Maps`、`Google Play Store`、`Assistant`、`Song Search`、`Voice Match`、`Google Translate`、`Ads` 等）**：
   - 依 **`(service, YYYY-MM-DD)` 按台北日期分組**（取代目前 `takeout_html_<file>_<idx>` 一則建一個資料夾的方式）。
   - `Assistant` 中 `Said ...` 指令設為 `role: "user"` 並附上同目錄 `.mp3`；`Google Lens` 附上 `.jpg/.png`、`Song Search`/`Voice Match` 附上 `.mp3`；非 `Assistant Said` 之活動項目一律設為 `role: "activity"`。
4. **檔案大小與串流防呆**：
   - Takeout ZIP 內的非 HTML/JSON 大型壓縮檔或影片（如 YouTube 上傳的 `.mp4`）不要呼出 `entry.readBuffer()`，避免觸及 `zip_stream.ts` 256 MiB 單檔上限或佔用記憶體。

---

## 三、`public/index.html` 修改項目

1. 在 `PLATFORMS` 陣列（第 713–720 行）補入新平台篩選項目，確保可在左側篩選列與統計中正確顯示：
   - `["notebooklm", "NotebookLM"]`
   - 若 `src/storage.ts` 採用細分平台，同步補入 `["google_search", "Google Search"]`、`["google_lens", "Google Lens"]`、`["google_maps", "Maps"]`、`["google_play", "Play Store"]`、`["google_assistant", "Assistant"]`；若整合為單一平台，至少補入 `["google_activity", "Google 活動"]`。
2. 更新 `#importPlatform`（第 529–541 行）的選項說明文案，標註支援 Google Takeout 完整封存包（含 Gemini Apps、AI Mode、Workspace、NotebookLM、YouTube、Chrome、我的活動）。

---

## 四、`tests/archive.test.ts` 新增測試案例與驗收指令

請在 `tests/archive.test.ts` 補齊以下單元／整合測試（可參考現有 `huge_takeout_zip64.zip` 測試寫法以記憶體或暫存 ZIP 建構 Mock 壓縮檔）：

1. **Windows 檔名安全**：`sanitizeFilename("Bad\x10Ctrl\x11Chars")` 不含控制字元；`sanitizeFilename("CON")` 回傳 `"_CON"`；截斷後尾端無 `.` 或空白。
2. **Takeout 中文時間戳**：驗證 `2026年12月3日 晚上20:10:00 CST`（24 小時制混用 `晚上`）、`中午12:51:36 CST`、`凌晨12:05:00 CST`、`下午5:11:42 CST` 均正確解析且不拋錯。
3. **Gemini Apps HTML 多輪對話與附件去重**：同一個 `gemini.google.com/app/conv_1` 的 2 則逆序 cell 經匯入後應合併為 1 篇對話、共 4 則正序訊息；圖片附件在左右欄同時出現時僅存入 `_assets/` 1 次；`.zip` 附件只留下 `[附件: ...]` 不寫入 `_assets/`。
4. **AI Mode HTML 與 Lens 配對**：前置 12 秒的 `Searched with Google Lens` 圖片自動掛載至隨後的 `Searched for` 提問，且同時相容 `Search's response:</p>` 與 `Search's response:<br>` 兩種格式。
5. **NotebookLM**：`Chat Session` HTML 逆序反轉為 `USER` → `MODEL` 正序；無副檔名 `app-root` 互動測驗檔被略過；`Sources/*.html` 以 `role: "other"` 入庫，且執行 `exportCorpusJsonl({ mode: "self_only" })` 時**絕不出現**於 `corpus_self_only.jsonl`。
6. **YouTube & Chrome**：`comments.csv` 內的多物件 JSON（`{"text":"@u"},{"text":" ok"}`）正確解碼為 `@u ok` 且出現在 `corpus_self_only.jsonl`；`watch-history.html` 與 `我的活動/YouTube` 不重複且不進入 `self_only`；`Chrome/歷史記錄.json` 與 `書籤.html` 匯入後不進入 `self_only`，且不會重複解析 `我的活動/Chrome/我的活動.html`。
7. **Workspace `.txt`**：單檔或 ZIP 內的 `conversation_turns` `.txt` 正常匯入 `gemini` 平台並掛載圖片。

**最終驗收指令**：
```bash
npm run build
npm test
```
（兩者皆必須零錯誤通過。）
