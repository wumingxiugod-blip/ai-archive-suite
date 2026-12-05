import fs from "node:fs";
import path from "node:path";
import { todayTaipei } from "./time.ts";

export const ARCHIVE_SCHEMA_VERSION = 3;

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
        appVersion: String(pkg.version || "3.0.0"),
        dependencies: pkg.dependencies || {},
      };
    }
  } catch {
    // Fallback below
  }
  return { appVersion: "3.0.0", dependencies: {} };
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

  return `# 給未來的我 — AI Archive Suite 終身封存格式說明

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
├── archive.db                       # SQLite 索引與全文檢索資料庫（可刪除後用資料夾完整重建）
├── _assets/                         # 圖片與附件（以原檔 SHA-256 雜湊去重儲存）
│   ├── <sha256前兩碼>/<sha256>.<ext>  # 原始檔案逐位元保存（keep_original_images=true）
│   └── thumbs/<sha256>.webp         # 選配衍生縮圖（不取代原檔）
├── _imports_raw/                    # 官方匯出原始壓縮檔保險庫（唯讀保存，留作未來重新解析）
│   └── <platform>/<YYYY-MM-DD>_<sha256>.<ext>
└── <platform>/                      # 各平台對話資料夾（如 chatgpt, claude, line, notes...）
    └── [<account_id>/]              # 多帳號時以子資料夾區分；單帳號直接放於平台層
        └── <YYYY-MM-DD>_<標題>_<短雜湊>/
            ├── conversation.md      # 人類直接可讀的 Markdown 對話全文（含 YAML 檔頭）
            └── raw.json             # 結構化完整紀錄（含訊息時間、編輯歷程、刪除紀錄、分支與引用）
\`\`\`

---

## 2. 檔案與欄位意義

### 2.1 \`conversation.md\`（人類可讀主檔）
- 編碼：**UTF-8**（不含 BOM）。
- 檔頭（\`--- ... ---\` YAML Frontmatter）：
  - \`schema_version\`：格式版本（目前為 \`${schemaVersion}\`）。
  - \`platform\`：來源平台代碼（如 \`chatgpt\`、\`claude\`、\`gemini\`、\`line\`、\`instagram\`、\`notes\` 等）。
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

### 2.2 \`raw.json\`（機器可精準重建的主檔）
- 編碼：**UTF-8 JSON**。
- 除上述對話中繼資料外，完整保留：
  - \`messages[]\`：每則訊息的 \`seq\`、\`role\`（\`user\` / \`assistant\` / \`system\`）、\`speaker\`、\`content_md\`、\`created_at\`、\`first_seen_at\`、\`last_seen_at\`、\`timestamp_source\`（\`source\` 或 \`captured\`）、\`platform_msg_id\`、\`model_name\`、\`citations[]\`、\`sensitive_tags[]\`、\`edited_at\`、\`previous_versions[]\`、\`attachments[]\`、\`msg_hash\`。
  - \`deleted_messages[]\`：在原平台被刪除的訊息與 \`deleted_at\`。
  - \`branches[]\`：非主線分支對話。
  - \`model_params\`：當時的模型參數（如 \`temperature\`、\`top_p\` 等）。

### 2.3 \`backup_manifest.json\`（備份完整性清單）
- 位於每次異地備份與 ZIP 備份根目錄。
- 內含 \`schema_version\`、\`created_at\`、\`integrity\`（資料庫完整性檢查結果）與 \`files[]\`（每個備份檔案的相對路徑 \`path\`、位元組大小 \`size_bytes\` 與 \`sha256\`）。
- 備份內的 \`config.json\` **已移除 \`api_token\`**，以防備份檔外流造成本機 API 授權外洩；還原啟動時程式會自動重新產生新的隨機 token。

### 2.4 \`archive.db\`（SQLite 3 索引資料庫）
- 標準 SQLite 3 格式（WAL 模式），主要資料表：
  - \`conversations\`、\`messages\`、\`assets\`、\`audit_events\`
  - \`conversations_fts\`（unicode61）、\`conversations_fts_trigram\`（中文 3 字以上全文檢索）
  - \`raw_imports\`（原始官方匯出檔保險庫紀錄）
  - \`life_stages\`（人生階段日期區間）
  - \`people\` / \`person_aliases\`（跨平台人物對照表）
  - \`maintenance_runs\`（自動備份、副本校驗與重建驗證紀錄）
  - \`adapter_events\`（收集健康監控事件）
  - \`schema_meta\`（資料庫架構版本與遷移紀錄）

---

## 3. 不靠這個程式如何讀取、驗證與還原

1. **直接閱讀對話**：打開任何 \`<platform>/<對話資料夾>/conversation.md\`（可用任何文字編輯器、Markdown 閱讀器、VS Code 或 Obsidian 開啟）。
2. **全文搜尋**：在終端機直接執行 \`rg "關鍵字" AI_Archive\`（ripgrep）或 \`grep -rn "關鍵字" AI_Archive\`，即可搜尋全部對話。
3. **驗證備份檔案未損毀（位元腐化檢查）**：
   - 使用 \`backup_manifest.json\` 中的 \`sha256\` 與系統內建工具比對：
     - Windows PowerShell：\`Get-FileHash <檔案路徑> -Algorithm SHA256\`
     - macOS / Linux：\`sha256sum <檔案路徑>\`
4. **若曾經啟用敏感子集加密（\`sensitive_encrypted.enc.json\`）**：
   - 演算法為標準 **AES-256-GCM**，金鑰派生使用 **scrypt**（參數 \`N=16384, r=8, p=1, keylen=32\`，salt 與 iv 與 authTag 皆以 base64 明文記載於封包 JSON 檔頭）。任何支援 AES-256-GCM 與 scrypt 的語言（Node.js、Python \`cryptography\`、OpenSSL）皆可獨立解密。
5. **用現有程式從資料夾重建 \`archive.db\`**：
   - 即使刪除 \`archive.db\`，只要執行 \`npm run rebuild-db\` 即可從所有 \`raw.json\`（或 \`conversation.md\` 備援）與 \`_assets/\` 完整重建資料庫與全文檢索索引。

---

## 4. 建置時相依套件版本紀錄

${depsList || "- （無額外相依套件）"}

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
