import fs from "node:fs";
import path from "node:path";
import { todayTaipei } from "./time.ts";
import { APP_VERSION } from "./version.ts";

export const ARCHIVE_SCHEMA_VERSION = 4;

export interface SchemaMigrationRecord {
  version: number;
  date: string;
  summary: string;
}

export const SCHEMA_MIGRATIONS: SchemaMigrationRecord[] = [
  {
    version: 1,
    date: "2025-01-01",
    summary: "Initial SQLite + Markdown + raw.json dual-track archive with FTS5 and SHA-256 deduplicated _assets.",
  },
  {
    version: 2,
    date: "2026-01-01",
    summary: "Added trigram CJK FTS5, deletion audit events, model metadata, citations, sensitive tags, and ChatGPT branches.",
  },
  {
    version: 3,
    date: "2026-12-05",
    summary:
      "Lifetime Archival Edition: schema_version header, README_FOR_FUTURE_ME.md, bit-exact original images with WebP thumbs, raw official import vault (_imports_raw), multi-location SHA-256 backups, life_stages, people directory, notes channel, and Asia/Taipei date timeline.",
  },
  {
    version: 4,
    date: "2026-12-06",
    summary:
      "Scale & Ecosystem Edition: materialized messages.taipei_date index, people.is_self reclassification, assets.ocr_text/ocr_status, conversation_embeddings & related_conversation_ids, Calendar .ics support, zero-server offline_viewer.html, and local read-only MCP server.",
  },
];

function readPackageVersions(): { appVersion: string; dependencies: Record<string, string> } {
  try {
    const pkgPath = path.resolve(process.cwd(), "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        version?: string;
        dependencies?: Record<string, string>;
      };
      return {
        appVersion: String(pkg.version || APP_VERSION),
        dependencies: pkg.dependencies || {},
      };
    }
  } catch {
    // Fallback below
  }
  return { appVersion: APP_VERSION, dependencies: {} };
}

export function generateFutureMeReadme(options?: {
  appVersion?: string;
  schemaVersion?: number;
  generatedDate?: string;
}): string {
  const pkgInfo = readPackageVersions();
  const appVersion = options?.appVersion || pkgInfo.appVersion;
  const schemaVersion = options?.schemaVersion ?? ARCHIVE_SCHEMA_VERSION;
  const generatedDate = options?.generatedDate || todayTaipei();
  const depsList = Object.entries(pkgInfo.dependencies)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, ver]) => `- \`${name}\`: \`${ver}\``)
    .join("\n");

  const migrationsMd = SCHEMA_MIGRATIONS.map(
    (m) => `- **Schema v${m.version}** (${m.date}): ${m.summary}`
  ).join("\n");

  return `# 給未來的我 — Life Archive Suite（人生封存）終身封存格式說明

> **請先讀這句話**：這個資料夾裡的 \`conversation.md\`、\`raw.json\`、\`_assets/\` 與 \`_imports_raw/\` 才是真正的封存本體。  
> \`archive.db\` 與當年的 Node.js 程式都只是可拋棄、可隨時重建的索引。即使幾十年後這個程式早已無法執行，你只需要任何純文字編輯器、瀏覽器或基本腳本，就能完整讀懂這裡保存的一切。

- **封存格式版本（\`schema_version\`）**：\`${schemaVersion}\`
- **產生程式版本**：\`ai-archive-suite v${appVersion}\`
- **建置時 Node.js 版本**：\`${process.version}\`
- **預設切日時區**：\`Asia/Taipei\`（UTC+8，無日光節約時間）
- **最後更新日期**：\`${generatedDate}\`

---

## 1. 資料夾結構總覽

\`\`\`text
AI_Archive/
├── README_FOR_FUTURE_ME.md          # 本說明文件（純文字 Markdown，UTF-8）
├── offline_viewer.html              # 零伺服器離線瀏覽器（無需 Node.js，雙擊即可搜尋與閱讀封存）
├── archive.db                       # SQLite 3 索引與全文檢索資料庫（可刪除後用資料夾完整重建）
├── _audit_events.jsonl              # 附加式事件日誌（JSON Lines，完整記錄新增／修改／刪除時間，供重建還原）
├── _assets/                         # 圖片與附件（以原檔 SHA-256 雜湊去重儲存）
│   ├── <sha256前兩碼>/<sha256>.<ext>  # 原始檔案逐位元保存（keep_original_images=true）
│   └── thumbs/<sha256>.webp         # 選配衍生縮圖（不取代原檔）
├── _imports_raw/                    # 官方匯出原始壓縮檔保險庫（唯讀保存，留作未來重新解析）
│   └── <platform>/<YYYY-MM-DD>_<sha256>.<ext>
├── _user_metadata/                  # 使用者人工標註純文字副本（JSON，UTF-8，可獨立於 archive.db 還原）
│   ├── life_stages.json             # 人生階段清單（保留原 id、起訖日期、顏色與備註）
│   └── people.json                  # 人物對照表（保留原 id、is_self 與各平台別名陣列）
├── _viewer_index/                   # 離線瀏覽器分片全文搜尋索引（每片上限 5 MB，依年份／月份切分）
│   └── <YYYY>.json                  # 或 <YYYY>-<MM>.json（UTF-8 JSON）
├── _reviews/                        # 年度回顧靜態 HTML（完全離線、零外部連結，直接用瀏覽器開啟）
│   └── <YYYY>.html
├── _inbox/                          # 官方匯出檔自動監控收件匣（放下官方匯出檔即自動匯入並封存原檔）
│   └── _failed/                     # 無法辨識或解析失敗的檔案隔離區
├── _pre_change_snapshots/           # 本機批次異動前安全快照（重分類／重解析前自動保留文字檔，最多 5 份）
├── _software/                       # 本軟體原始碼＋package-lock.json 可重現快照（供未來離線安裝）
│   └── ai-archive-suite-<ver>-<commit>.zip
├── _tools/                          # 不依賴 Node.js 的獨立還原工具
│   └── standalone_restore.py        # 僅使用 Python 3 標準函式庫，從資料夾重建 SQLite 與 CSV
└── <platform>/                      # 各平台對話資料夾（如 chatgpt, claude, line, notes, calendar...）
    └── [<account_id>/]              # 多帳號時以子資料夾區分；單帳號直接放於平台層
        └── <YYYY-MM-DD>_<標題>_<短雜湊>/
            ├── conversation.md      # 人類直接可讀的 Markdown 對話全文（含 YAML 檔頭）
            └── raw.json             # 結構化完整紀錄（含訊息時間、編輯歷程、刪除紀錄、分支、引用與事件）
\`\`\`

> **異地備份副本額外目錄**：異地副本根目錄另含 \`backup_manifest.json\`（SHA-256 清單）與 \`_versions/<YYYY-MM-DD>/\`（覆寫前歷史版本保護：保留近 30 天每日版本與更早每季 1 份，\`archive.db\` 最多保留 3 份）。

---

## 2. 檔案與欄位意義

### 2.1 \`conversation.md\`（人類可讀主檔）
- 編碼：**UTF-8**（不含 BOM）。
- 檔頭（\`--- ... ---\` YAML Frontmatter）：
  - \`schema_version\`：格式版本（目前為 \`${schemaVersion}\`）。
  - \`platform\`：來源平台代碼（如 \`chatgpt\`、\`claude\`、\`gemini\`、\`line\`、\`instagram\`、\`notes\`、\`calendar\` 等）。
  - \`account_id\`：帳號識別（預設 \`default\`）。
  - \`external_id\`：該對話在原平台的唯一 ID（或筆記檔案相對路徑雜湊）。
  - \`title\`：對話標題。
  - \`source_type\`：收集來源（\`web\` 擴充功能即時側錄、\`import\` 官方匯出匯入、\`web+import\` 兩者合併、\`desktop\` 桌面端、\`notes_watcher\` 個人筆記監控）。
  - \`model_name\` / \`project_name\`：當時使用的 AI 模型與專案／GPT／Gem 名稱。
  - \`has_sensitive\` / \`sensitive_types\`：是否偵測到 API Key 或密碼樣式（僅標記，**絕不改動原始內容**）。
  - \`created_at\` / \`updated_at\` / \`last_seen_at\`：建立、更新與最後目擊時間（ISO-8601）。
  - \`is_deleted\` / \`deleted_at\`：是否已從原平台刪除（本機永不硬刪）。
- 內文：
  - 每個 \`## <發言者> · <時間>\` 區塊為一則訊息。
  - 若時間旁標註 \`(captured)\`，代表原平台當時未暴露精確發送時間，該時間是「首次被系統看到的時間」，**未必等於真實發送日**。
  - 若訊息曾被修改，下方 \`<details><summary>Previous Versions</summary>\` 保留所有舊版本。
  - 若有替代分支（例如 ChatGPT 重新生成）或已刪除訊息，會列於文末 \`Alternate Branches\` 與 \`Deleted Messages Archive\` 區塊。
  - **降級解析限制提醒**：若缺少 \`raw.json\` 而改由 \`conversation.md\` 降級重建，當某則訊息正文裡剛好包含長得像訊息標題的獨立行（例如 \`## Speaker · 2025-01-01T00:00:00Z\`）時，降級解析器可能會誤切分訊息（重建報告會列出 \`parse_warnings\` 提示）；因此 **\`raw.json\` 才是結構無損的權威主檔**，請務必妥善保留。

### 2.2 \`raw.json\`（機器可精準重建的主檔）
- 編碼：**UTF-8 JSON**。
- 除上述對話中繼資料外，完整保留：
  - \`messages[]\`：每則訊息的 \`seq\`、\`role\`（\`user\` / \`assistant\` / \`system\`）、\`speaker\`、\`content_md\`、\`created_at\`、\`first_seen_at\`、\`last_seen_at\`、\`timestamp_source\`（\`source\` 或 \`captured\`）、\`platform_msg_id\`、\`model_name\`、\`citations[]\`、\`sensitive_tags[]\`、\`edited_at\`、\`previous_versions[]\`、\`attachments[]\`、\`msg_hash\`。
  - \`deleted_messages[]\`：在原平台被刪除的訊息與 \`deleted_at\`。
  - \`branches[]\`：非主線分支對話。
  - \`model_params\`：當時的模型參數（如 \`temperature\`、\`top_p\` 等）。
  - \`events[]\`：該對話專屬的稽核事件紀錄（建立、新增、編輯、刪除、還原時間），作為單資料夾自包含備援。

### 2.3 \`_audit_events.jsonl\`（全域稽核事件日誌）
- 編碼：**UTF-8 JSON Lines**（每行一筆獨立 JSON 物件，僅附加不覆寫）。
- 完整記錄每一筆 \`conversation_created\`、\`message_added\`、\`message_edited\`、\`message_deleted\`、\`conversation_deleted\`、\`conversation_restored\` 事件及其 \`occurred_at\`、\`recorded_at\`、\`external_id\`、\`previous_content\` 與 \`new_content\`。
- 刪除 \`archive.db\` 執行重建時，會自動從 \`_audit_events.jsonl\`（並以各 \`raw.json\` 內的 \`events[]\` 補齊）完整還原 \`audit_events\` 資料表，不會遺失「何時新增、何時修改、何時刪除」的歷史紀錄。

### 2.4 \`_user_metadata/life_stages.json\` 與 \`people.json\`（使用者人工標註純文字副本）
- 編碼：**UTF-8 JSON**（每次新增、修改或刪除人生階段／人物對照後以暫存檔＋原子 rename 自動寫出，並納入異地備份與 manifest）。
- \`life_stages.json\`：含 \`schema_version\`、\`updated_at\` 與 \`life_stages[]\`（每筆含 \`id\`、\`name\`、\`start_date\`、\`end_date\`、\`color\`、\`note\`、\`created_at\`）。
- \`people.json\`：含 \`schema_version\`、\`updated_at\` 與 \`people[]\`（每筆含 \`id\`、\`display_name\`、\`note\`、\`is_self\`、\`created_at\`、\`updated_at\` 與 \`aliases[]\`，其中別名含 \`id\`、\`platform\`、\`speaker_name\`）。
- 刪除 \`archive.db\` 重建或全新啟動時，系統會從這兩個 JSON 檔完整還原並保留原 \`id\`，確保語料匯出隱私脫敏與人物標註永不遺失。

### 2.5 \`backup_manifest.json\` 與 \`_versions/\`（備份完整性清單與歷史版本保護）
- 位於每次異地備份與 ZIP 備份根目錄。
- 內含 \`schema_version\`、\`created_at\`、\`integrity\`（資料庫完整性檢查結果）與 \`files[]\`（每個備份檔案的相對路徑 \`path\`、位元組大小 \`size_bytes\` 與 \`sha256\`）。
- 備份內的 \`config.json\` **已移除 \`api_token\` 與 \`heartbeat_url\`**，以防備份檔外流造成本機 API 授權或外部心跳 URL 外洩；還原啟動時程式會自動重新產生新的隨機 token。
- 每次異地備份覆寫既有檔案前，會先將舊檔保留至 \`_versions/<YYYY-MM-DD>/<相對路徑>\`（同一天僅保留第一份，避免同日連續寫壞時沖掉早上的好版本），並保留近 30 天每日版本＋更早每季 1 份。

### 2.6 \`_viewer_index/\`、\`_reviews/\` 與 \`_software/\`
- \`_viewer_index/\`：供 \`offline_viewer.html\` 離線全文搜尋使用的分片 JSON 索引（每檔不超過 5 MB），與主檔各自獨立，可隨時重新產生。
- \`_reviews/<YYYY>.html\`：每年自動產生的獨立離線年度回顧頁（完全自包含 CSS，無任何外部網路連線）。
- \`_software/\`：包含本程式原始碼與鎖定版 \`package-lock.json\` 的 ZIP 快照，未來若需重裝執行環境請使用 \`npm ci\` 還原精確依賴版本。

### 2.7 \`archive.db\`（SQLite 3 索引資料庫）
- 標準 SQLite 3 格式（WAL 模式），主要資料表：
  - \`conversations\`（含 \`related_conversation_ids\`）、\`messages\`（含 \`taipei_date\` 索引欄位）、\`assets\`（含 \`ocr_text\` / \`ocr_status\`）、\`audit_events\`
  - \`conversations_fts\`（unicode61）、\`conversations_fts_trigram\`（中文 3 字以上全文檢索）
  - \`conversation_embeddings\`（選配本機語意向量索引）
  - \`raw_imports\`（原始官方匯出檔保險庫紀錄）
  - \`life_stages\`（人生階段日期區間，同步備份至 \`_user_metadata/life_stages.json\`）
  - \`people\`（含 \`is_self\` 標記） / \`person_aliases\`（跨平台人物對照表，同步備份至 \`_user_metadata/people.json\`）
  - \`maintenance_runs\`（自動備份、副本校驗與重建驗證紀錄）
  - \`adapter_events\`（收集健康監控事件）
  - \`schema_meta\`（資料庫架構版本與遷移紀錄）

---

## 3. 不靠這個程式如何讀取、驗證與還原

1. **零伺服器離線瀏覽器**：直接用任何現代瀏覽器雙擊開啟 \`AI_Archive/offline_viewer.html\`，不需啟動 Node.js 即可全文篩選與開啟 \`conversation.md\`。
2. **直接閱讀對話**：打開任何 \`<platform>/<對話資料夾>/conversation.md\`（可用任何文字編輯器、Markdown 閱讀器、VS Code 或 Obsidian 開啟）。
3. **直接閱讀事件時間軸**：用任何文字編輯器或 \`jq\` 開啟 \`_audit_events.jsonl\`，即可查詢所有新增、編輯、刪除事件紀錄。
4. **全文搜尋**：在終端機直接執行 \`rg "關鍵字" AI_Archive\`（ripgrep）或 \`grep -rn "關鍵字" AI_Archive\`，即可搜尋全部對話。
5. **直接查詢 \`archive.db\`（不依賴 Node.js / \`node:sqlite\`）**：\`archive.db\` 是標準 SQLite 3 檔案，可直接用系統 \`sqlite3 archive.db\`、Python 內建 \`sqlite3\` 模組或 DB Browser for SQLite 讀取。
6. **驗證備份檔案未損毀（位元腐化檢查）**：
   - 使用 \`backup_manifest.json\` 中的 \`sha256\` 與系統內建工具比對：
     - Windows PowerShell：\`Get-FileHash <檔案路徑> -Algorithm SHA256\`
     - macOS / Linux：\`sha256sum <檔案路徑>\`
7. **若曾經啟用敏感子集加密（\`sensitive_encrypted.enc.json\`）**：
   - 演算法為標準 **AES-256-GCM**，金鑰派生使用 **scrypt**（參數 \`N=16384, r=8, p=1, keylen=32\`，salt 與 iv 與 authTag 皆以 base64 明文記載於封包 JSON 檔頭）。任何支援 AES-256-GCM 與 scrypt 的語言（Node.js、Python \`cryptography\`、OpenSSL）皆可獨立解密。
8. **不靠 Node.js 用 Python 3 獨立還原（\`_tools/standalone_restore.py\`）**：
   - 僅使用 Python 3 內建標準函式庫（零第三方套件），可直接從封存資料夾重建標準 SQLite 資料庫與 CSV 匯出（\`--csv\` 參數為**輸出資料夾路徑**，執行後會在該資料夾內產生 \`conversations.csv\` 與 \`messages.csv\`）：
     \`\`\`bash
     python3 _tools/standalone_restore.py --archive . --out ./rebuilt.sqlite --csv ./rebuilt_csv
     py -3 _tools\\standalone_restore.py --archive . --out .\\rebuilt.sqlite --csv .\\rebuilt_csv
     \`\`\`
9. **用現有程式從資料夾重建 \`archive.db\` 與還原設定**：
   - 即使刪除 \`archive.db\`，只要解壓 \`_software/\` 內快照並執行 \`npm ci\` 安裝鎖定相依後，執行 \`npm run rebuild-db\` 即可從所有 \`raw.json\`（或 \`conversation.md\` 備援）、\`_audit_events.jsonl\`、\`_user_metadata/\` 與 \`_assets/\` 完整重建資料庫、人生階段、人物對照表、事件日誌與全文檢索索引。
   - **從備份還原後的路徑設定**：啟動程式前，請確認專案目錄 \`config.json\` 內的 \`archive_dir\` 指向你還原出來的封存資料夾路徑（或直接將封存內容放在專案根目錄下的 \`AI_Archive/\`，首次無 \`config.json\` 啟動時程式會自動偵測既有資料並沿用，避免另建空資料夾）。

---

## 4. 建置時執行環境與相依套件版本紀錄

> **長期失效風險提示**：本程式執行時依賴 Node.js 22 內建的 \`node:sqlite\` 模組（\`DatabaseSync\` 及內建 FTS5 trigram 分詞器，需 Node.js \`>=22.16.0\`）。未來 Node.js 版本若變更或移除 \`node:sqlite\` API，可能導致程式無法直接啟動；但這**完全不影響封存資料本身**——\`conversation.md\`、\`raw.json\`、\`_audit_events.jsonl\`、\`_assets/\`、\`_imports_raw/\`、\`_tools/standalone_restore.py\` 與標準 SQLite 3 格式的 \`archive.db\` 均可獨立於本程式長期讀取。重現當年 Node 環境時請使用 \`npm ci\`（搭配跨平台 \`package-lock.json\`）。

- 執行時期內建模組：\`node:sqlite\`（Node.js \`${process.version}\`，最低需求 \`>=22.16.0\`）
${depsList || "- （無額外 npm 相依套件）"}

---

## 5. 格式版本遷移歷史

${migrationsMd}
`;
}

export function ensureFutureMeReadme(archiveDir: string, appVersion?: string): string {
  const targetPath = path.join(archiveDir, "README_FOR_FUTURE_ME.md");
  const content = generateFutureMeReadme({ appVersion, schemaVersion: ARCHIVE_SCHEMA_VERSION });
  try {
    if (fs.existsSync(targetPath)) {
      const existing = fs.readFileSync(targetPath, "utf8");
      // Avoid unnecessary disk churn if schema & app versions match
      const stripDate = (s: string) => s.replace(/^- \*\*最後更新日期\*\*：.*$/m, "");
      if (stripDate(existing) === stripDate(content)) {
        return targetPath;
      }
    }
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.writeFileSync(targetPath, content, "utf8");
  } catch {
    // Non-fatal if archiveDir is temporarily read-only
  }
  return targetPath;
}
