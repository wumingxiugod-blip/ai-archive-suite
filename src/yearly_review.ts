import fs from "node:fs";
import path from "node:path";
import { ArchiveStorage, escapeHtmlText, PLATFORM_LABELS } from "./storage.ts";

export interface YearlyReviewData {
  year: number;
  total_conversations: number;
  total_messages: number;
  total_self_messages: number;
  total_chars: number;
  active_days: number;
  monthly_counts: Array<{ month: number; messages: number }>;
  busiest_days: Array<{ date: string; messages: number }>;
  longest_conversations: Array<{
    id: number;
    title: string;
    platform: string;
    platform_label: string;
    chars: number;
    messages: number;
    first_date: string;
  }>;
  top_people: Array<{
    display_name: string;
    is_self: boolean;
    messages: number;
  }>;
  top_keywords: Array<{ word: string; count: number }>;
  life_stages: Array<{
    id: number;
    name: string;
    start_date: string;
    end_date: string;
    note: string;
    color: string;
  }>;
}

const STOPWORDS = new Set([
  // Common Chinese stopwords & filler
  "的", "了", "是", "在", "我", "有", "和", "就", "不", "人", "都", "一", "一個", "上", "也",
  "很", "到", "說", "要", "去", "你", "會", "著", "沒有", "看", "好", "自己", "這", "這個",
  "那", "那個", "可以", "因為", "所以", "但是", "如果", "就是", "什麼", "怎麼", "這樣", "那樣",
  "我們", "他們", "它們", "她們", "大家", "一下", "一些", "已經", "還是", "或者", "然後", "現在",
  "可能", "應該", "需要", "想要", "知道", "覺得", "開始", "使用", "問題", "時候", "東西", "事情",
  "今天", "明天", "昨天", "真的", "其實", "比較", "非常", "直接", "完全", "最後", "目前", "透過",
  "關於", "進行", "以及", "並且", "而且", "不過", "只是", "不會", "不是", "不能", "不要", "不用",
  // Common English stopwords & markdown/code boilerplate
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had", "are", "was", "were",
  "been", "being", "will", "would", "could", "should", "can", "may", "might", "not", "but", "you",
  "your", "yours", "they", "them", "their", "what", "when", "where", "which", "who", "how", "why",
  "all", "any", "both", "each", "more", "most", "other", "some", "such", "only", "own", "same",
  "than", "too", "very", "just", "into", "over", "after", "before", "about", "above", "below",
  "between", "through", "during", "while", "here", "there", "then", "also", "like", "make", "made",
  "use", "using", "used", "get", "got", "one", "two", "new", "out", "now", "see", "way", "well",
  "http", "https", "www", "com", "org", "const", "let", "var", "return", "function", "true", "false",
  "null", "undefined", "import", "export", "async", "await", "string", "number", "boolean",
]);

/**
 * Pure tokenizer using Node built-in `Intl.Segmenter` for Chinese + English word extraction.
 * Zero external dependencies and deterministic output.
 */
export function extractTopKeywords(texts: string[], limit = 25): Array<{ word: string; count: number }> {
  const counts = new Map<string, number>();
  const segmenter = new Intl.Segmenter("zh-TW", { granularity: "word" });

  for (const raw of texts) {
    if (!raw) continue;
    // Strip URLs and code fences so boilerplate does not dominate keywords
    const cleaned = raw
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/[`*_~#>[\]()]/g, " ");
    for (const seg of segmenter.segment(cleaned)) {
      if (!seg.isWordLike) continue;
      const word = seg.segment.trim().toLowerCase();
      if (!word) continue;
      // Skip single ASCII chars and pure numbers
      if (/^[a-z0-9_]+$/i.test(word) && (word.length < 3 || /^\d+$/.test(word))) continue;
      // Skip single Chinese characters (keep 2+ char words for meaningful keywords)
      if (/^[\u4e00-\u9fff]$/.test(word)) continue;
      if (word.length > 32) continue;
      if (STOPWORDS.has(word)) continue;
      counts.set(word, (counts.get(word) || 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, limit)
    .map(([word, count]) => ({ word, count }));
}

export function computeYearlyReviewData(storage: ArchiveStorage, year: number): YearlyReviewData {
  const yr = Math.floor(Number(year));
  const startDate = `${yr}-01-01`;
  const endDate = `${yr}-12-31`;

  const rows = storage.listMessagesForTaipeiDateRange(startDate, endDate);

  const monthly = new Array<number>(12).fill(0);
  const dailyMap = new Map<string, number>();
  const convStats = new Map<
    number,
    { id: number; title: string; platform: string; chars: number; messages: number; first_date: string }
  >();
  const speakerCounts = new Map<string, number>(); // key = `${platform}\0${speaker}`
  const textsForKeywords: string[] = [];

  let totalSelfMessages = 0;
  let totalChars = 0;

  for (const r of rows) {
    const td = String(r.taipei_date || "");
    const monthNum = Number(td.slice(5, 7));
    if (monthNum >= 1 && monthNum <= 12) {
      monthly[monthNum - 1] += 1;
    }
    if (td) {
      dailyMap.set(td, (dailyMap.get(td) || 0) + 1);
    }

    const text = String(r.content_md || "");
    const chars = text.length;
    totalChars += chars;
    if (r.role === "user") {
      totalSelfMessages += 1;
      textsForKeywords.push(text);
    } else if (textsForKeywords.length < 20000) {
      textsForKeywords.push(text);
    }

    const cid = Number(r.conversation_id);
    let cs = convStats.get(cid);
    if (!cs) {
      cs = {
        id: cid,
        title: String(r.title || "Untitled"),
        platform: String(r.platform || ""),
        chars: 0,
        messages: 0,
        first_date: td,
      };
      convStats.set(cid, cs);
    }
    cs.chars += chars;
    cs.messages += 1;

    const spk = String(r.speaker || "").trim();
    if (spk) {
      const key = `${r.platform}\0${spk}`;
      speakerCounts.set(key, (speakerCounts.get(key) || 0) + 1);
    }
  }

  // Map speakers to known people via people + person_aliases
  const peopleList = storage.listPeople();
  const aliasToPerson = new Map<string, { display_name: string; is_self: boolean }>();
  for (const p of peopleList) {
    for (const al of p.aliases) {
      aliasToPerson.set(`${al.platform.toLowerCase()}\0${al.speaker_name}`, {
        display_name: p.display_name,
        is_self: p.is_self,
      });
    }
  }

  const personAgg = new Map<string, { display_name: string; is_self: boolean; messages: number }>();
  const genericSpeakers = new Set(["user", "assistant", "system", "me", "ai", "model", "chrome"]);
  for (const [key, cnt] of speakerCounts.entries()) {
    const [plat, spk] = key.split("\0");
    const mapped = aliasToPerson.get(`${plat.toLowerCase()}\0${spk}`);
    if (mapped) {
      const cur = personAgg.get(mapped.display_name) || {
        display_name: mapped.display_name,
        is_self: mapped.is_self,
        messages: 0,
      };
      cur.messages += cnt;
      personAgg.set(mapped.display_name, cur);
    } else if (!genericSpeakers.has(spk.toLowerCase())) {
      const cur = personAgg.get(spk) || { display_name: spk, is_self: false, messages: 0 };
      cur.messages += cnt;
      personAgg.set(spk, cur);
    }
  }

  const topPeople = Array.from(personAgg.values())
    .sort((a, b) => (b.messages !== a.messages ? b.messages - a.messages : a.display_name.localeCompare(b.display_name)))
    .slice(0, 10);

  const busiestDays = Array.from(dailyMap.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, 5)
    .map(([date, messages]) => ({ date, messages }));

  const longestConversations = Array.from(convStats.values())
    .sort((a, b) => (b.chars !== a.chars ? b.chars - a.chars : a.id - b.id))
    .slice(0, 5)
    .map((c) => ({
      ...c,
      platform_label: PLATFORM_LABELS[c.platform] || c.platform,
    }));

  const lifeStages = storage
    .listLifeStages()
    .filter((st) => {
      const s = st.start_date || "0000-01-01";
      const e = st.end_date || "9999-12-31";
      return s <= endDate && e >= startDate;
    })
    .map((st) => ({
      id: st.id,
      name: st.name,
      start_date: st.start_date,
      end_date: st.end_date,
      note: st.note,
      color: st.color,
    }));

  return {
    year: yr,
    total_conversations: convStats.size,
    total_messages: rows.length,
    total_self_messages: totalSelfMessages,
    total_chars: totalChars,
    active_days: dailyMap.size,
    monthly_counts: monthly.map((messages, idx) => ({ month: idx + 1, messages })),
    busiest_days: busiestDays,
    longest_conversations: longestConversations,
    top_people: topPeople,
    top_keywords: extractTopKeywords(textsForKeywords, 24),
    life_stages: lifeStages,
  };
}

/**
 * Renders a completely self-contained, zero-external-resource, deterministic static HTML page
 * for a given year's archive review.
 */
export function renderYearlyReviewHtml(data: YearlyReviewData): string {
  const maxMonth = Math.max(1, ...data.monthly_counts.map((m) => m.messages));
  const barsHtml = data.monthly_counts
    .map((m) => {
      const pct = Math.round((m.messages / maxMonth) * 100);
      return `<div class="bar-col">
        <div class="bar-val">${m.messages.toLocaleString()}</div>
        <div class="bar-track"><div class="bar-fill" style="height:${pct}%"></div></div>
        <div class="bar-lbl">${m.month}月</div>
      </div>`;
    })
    .join("\n");

  const stagesHtml =
    data.life_stages.length > 0
      ? data.life_stages
          .map(
            (s) =>
              `<div class="stage-card" style="border-left:4px solid ${escapeHtmlText(s.color || "#3b82f6")}">
                <div class="stage-name">${escapeHtmlText(s.name)}</div>
                <div class="stage-dates">${escapeHtmlText(s.start_date)} ~ ${escapeHtmlText(s.end_date || "至今")}</div>
                ${s.note ? `<div class="stage-note">${escapeHtmlText(s.note)}</div>` : ""}
              </div>`
          )
          .join("\n")
      : `<p class="muted">此年度尚未標註人生階段。</p>`;

  const busiestHtml =
    data.busiest_days.length > 0
      ? data.busiest_days
          .map(
            (d, i) =>
              `<li><span class="rank">#${i + 1}</span> <strong>${escapeHtmlText(d.date)}</strong> — ${d.messages.toLocaleString()} 則訊息</li>`
          )
          .join("\n")
      : `<li class="muted">無資料</li>`;

  const longestHtml =
    data.longest_conversations.length > 0
      ? data.longest_conversations
          .map(
            (c, i) =>
              `<li><span class="rank">#${i + 1}</span> <strong>${escapeHtmlText(c.title)}</strong> <span class="tag">${escapeHtmlText(c.platform_label)}</span> — ${c.chars.toLocaleString()} 字（${c.messages} 則，${escapeHtmlText(c.first_date)}）</li>`
          )
          .join("\n")
      : `<li class="muted">無資料</li>`;

  const peopleHtml =
    data.top_people.length > 0
      ? data.top_people
          .map(
            (p) =>
              `<div class="chip">${escapeHtmlText(p.display_name)}${p.is_self ? "（本人）" : ""} · <strong>${p.messages.toLocaleString()}</strong></div>`
          )
          .join("\n")
      : `<p class="muted">此年度無人物統計資料。</p>`;

  const keywordsHtml =
    data.top_keywords.length > 0
      ? data.top_keywords
          .map(
            (k) =>
              `<span class="kw-chip">${escapeHtmlText(k.word)} <small>${k.count}</small></span>`
          )
          .join("\n")
      : `<p class="muted">此年度無高頻詞資料。</p>`;

  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${data.year} 年度回顧 — Life Archive Suite</title>
  <style>
    :root {
      --bg: #0f172a; --card: #1e293b; --border: #334155;
      --text: #f1f5f9; --muted: #94a3b8; --accent: #3b82f6;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 32px 20px 64px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft JhengHei", sans-serif;
      background: var(--bg); color: var(--text); line-height: 1.6;
    }
    .wrap { max-width: 920px; margin: 0 auto; }
    header { margin-bottom: 28px; border-bottom: 1px solid var(--border); padding-bottom: 16px; }
    h1 { margin: 0 0 6px; font-size: 28px; }
    h2 { margin: 0 0 14px; font-size: 18px; color: #e2e8f0; }
    .muted { color: var(--muted); font-size: 14px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
    .kpi-num { font-size: 24px; font-weight: 700; color: #93c5fd; }
    .kpi-lbl { font-size: 12px; color: var(--muted); margin-top: 2px; }
    section { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px 20px; margin-bottom: 16px; }
    .chart { display: grid; grid-template-columns: repeat(12, 1fr); gap: 8px; align-items: end; height: 170px; padding-top: 12px; }
    .bar-col { display: flex; flex-direction: column; align-items: center; height: 100%; }
    .bar-val { font-size: 11px; color: var(--muted); margin-bottom: 4px; }
    .bar-track { flex: 1; width: 100%; max-width: 34px; background: #0f172a; border-radius: 6px; display: flex; align-items: flex-end; overflow: hidden; }
    .bar-fill { width: 100%; background: var(--accent); border-radius: 6px 6px 0 0; min-height: 2px; }
    .bar-lbl { font-size: 12px; color: var(--muted); margin-top: 6px; }
    ol, ul { margin: 0; padding-left: 0; list-style: none; }
    li { padding: 7px 0; border-bottom: 1px solid rgba(51,65,85,0.5); font-size: 14px; }
    li:last-child { border-bottom: none; }
    .rank { display: inline-block; width: 28px; color: #93c5fd; font-weight: 700; }
    .tag { font-size: 11px; padding: 2px 7px; border-radius: 4px; background: #0f172a; border: 1px solid var(--border); color: var(--muted); }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; }
    .chip, .kw-chip { background: #0f172a; border: 1px solid var(--border); border-radius: 8px; padding: 5px 10px; font-size: 13px; }
    .kw-chip small { color: var(--muted); margin-left: 4px; }
    .stage-card { background: #0f172a; border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; margin-bottom: 8px; }
    .stage-name { font-weight: 700; font-size: 15px; }
    .stage-dates { font-size: 12px; color: var(--muted); }
    .stage-note { font-size: 13px; margin-top: 4px; color: #cbd5e1; }
    footer { margin-top: 24px; font-size: 12px; color: var(--muted); text-align: center; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>${data.year} 年度回顧</h1>
      <div class="muted">Life Archive Suite 本機離線統計（Asia/Taipei 時區，零外部連線、零 AI 呼叫）</div>
    </header>

    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-num">${data.total_conversations.toLocaleString()}</div><div class="kpi-lbl">活躍對話篇數</div></div>
      <div class="kpi"><div class="kpi-num">${data.total_messages.toLocaleString()}</div><div class="kpi-lbl">總訊息則數</div></div>
      <div class="kpi"><div class="kpi-num">${data.total_self_messages.toLocaleString()}</div><div class="kpi-lbl">本人發言則數</div></div>
      <div class="kpi"><div class="kpi-num">${data.total_chars.toLocaleString()}</div><div class="kpi-lbl">總字數</div></div>
      <div class="kpi"><div class="kpi-num">${data.active_days}</div><div class="kpi-lbl">活躍天數</div></div>
    </div>

    <section>
      <h2>所屬人生階段</h2>
      ${stagesHtml}
    </section>

    <section>
      <h2>各月訊息量</h2>
      <div class="chart">${barsHtml}</div>
    </section>

    <section>
      <h2>最忙的 5 天</h2>
      <ul>${busiestHtml}</ul>
    </section>

    <section>
      <h2>字數最多的 5 個對話</h2>
      <ul>${longestHtml}</ul>
    </section>

    <section>
      <h2>最常出現的人物</h2>
      <div class="chips">${peopleHtml}</div>
    </section>

    <section>
      <h2>年度高頻詞（Intl.Segmenter 本機斷詞）</h2>
      <div class="chips">${keywordsHtml}</div>
    </section>

    <footer>本頁為完全自包含靜態 HTML，可於任何瀏覽器永久離線開啟。</footer>
  </div>
</body>
</html>
`;
}

export function getYearlyReviewPath(archiveDir: string, year: number): string {
  return path.join(path.resolve(archiveDir), "_reviews", `${Math.floor(year)}.html`);
}

export function listGeneratedReviewYears(archiveDir: string): number[] {
  const dir = path.join(path.resolve(archiveDir), "_reviews");
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /^\d{4}\.html$/.test(e.name))
      .map((e) => Number(e.name.slice(0, 4)))
      .filter((y) => Number.isInteger(y))
      .sort((a, b) => b - a);
  } catch {
    return [];
  }
}

export function writeYearlyReviewHtml(
  storage: ArchiveStorage,
  year: number
): { year: number; file_path: string; rel_path: string; data: YearlyReviewData } {
  const yr = Math.floor(Number(year));
  const data = computeYearlyReviewData(storage, yr);
  const html = renderYearlyReviewHtml(data);
  const filePath = getYearlyReviewPath(storage.archive_dir, yr);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp_${process.pid}_${Date.now()}`;
  fs.writeFileSync(tmpPath, html, "utf8");
  fs.renameSync(tmpPath, filePath);
  return {
    year: yr,
    file_path: filePath,
    rel_path: `_reviews/${yr}.html`,
    data,
  };
}
