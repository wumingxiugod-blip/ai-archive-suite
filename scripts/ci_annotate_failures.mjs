// 把 node:test 的 TAP 結果中「失敗的測試」轉成 GitHub Actions 註解（::error::）。
// 好處：不用登入 GitHub、不用展開日誌，失敗的測試名稱就會直接出現在該次執行的 Annotations 區塊。
// 用法：node scripts/ci_annotate_failures.mjs [test-results.tap]
import fs from "node:fs";

const file = process.argv[2] || "test-results.tap";
if (!fs.existsSync(file)) {
  console.log(`::warning title=${"測試結果檔不存在"}::找不到 ${file}，無法列出失敗的測試`);
  process.exit(0);
}

const esc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escProp = (s) => esc(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
const failures = [];
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(/^\s*not ok \d+ - (.*?)(?: # (?:SKIP|TODO).*)?$/);
  if (!m) continue;
  const detail = [];
  if (lines[i + 1] && lines[i + 1].trim() === "---") {
    for (let j = i + 2; j < lines.length && lines[j].trim() !== "..."; j++) {
      const t = lines[j].trim();
      if (/^(error|code|location):/.test(t)) detail.push(t.slice(0, 240));
    }
  }
  const joined = detail.join(" | ");
  if (/subtests? failed/i.test(joined)) continue; // 外層群組，只列最內層真正失敗的測試
  failures.push({ name: m[1], detail: joined });
}

const MAX = 20;
failures.slice(0, MAX).forEach((f) => {
  console.log(`::error title=${escProp("測試失敗")}::${esc(f.detail ? `${f.name} —— ${f.detail}` : f.name)}`);
});
if (failures.length > MAX) console.log(`::error title=${escProp("測試失敗")}::另有 ${failures.length - MAX} 個失敗未列出`);

if (process.env.GITHUB_STEP_SUMMARY) {
  const md = [`### 失敗的測試（${failures.length}）`, "", ...failures.map((f) => `- ${f.name}${f.detail ? `\n  - \`${f.detail.replace(/`/g, "'")}\`` : ""}`), ""].join("\n");
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
}
console.log(`共 ${failures.length} 個失敗的測試`);
