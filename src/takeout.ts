import crypto from "node:crypto";
import path from "node:path";
import { sanitizeCitations } from "./detectors.ts";
import {
  ArchiveStorage,
  guessMimeFromFilename,
  shortHash,
  sniffMimeFromBytes,
} from "./storage.ts";
import type { AttachmentInput, MessageInput } from "./storage.ts";
import { parseTimestampMs, toTaipeiDate, toTaipeiIso } from "./time.ts";
import type { ZipStreamEntry } from "./zip_stream.ts";

export interface TakeoutSummarySink {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
}

function bumpSummary(summary: TakeoutSummarySink, status: string): void {
  if (status === "created") summary.created += 1;
  else if (status === "updated") summary.updated += 1;
  else if (status === "unchanged") summary.unchanged += 1;
  else summary.skipped += 1;
}

const yieldEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function decodeHtmlEntities(str: string): string {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&rsquo;/gi, "'")
    .replace(/&lsquo;/gi, "'")
    .replace(/&rdquo;/gi, '"')
    .replace(/&ldquo;/gi, '"')
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/\u00a0/g, " ");
}

function parseTzOffset(tzRaw?: string): string {
  const tz = (tzRaw || "").trim().toUpperCase();
  if (!tz || tz === "CST" || tz === "TST" || tz === "HKT" || tz === "SGT") return "+08:00";
  if (tz === "UTC" || tz === "GMT" || tz === "Z") return "+00:00";
  if (tz === "JST" || tz === "KST") return "+09:00";
  if (tz === "PST") return "-08:00";
  if (tz === "PDT") return "-07:00";
  if (tz === "EST") return "-05:00";
  if (tz === "EDT") return "-04:00";
  const m = /^(?:GMT|UTC)?([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(tz);
  if (m) {
    const sign = m[1];
    const hh = String(Number(m[2])).padStart(2, "0");
    const mm = String(Number(m[3] || "0")).padStart(2, "0");
    return `${sign}${hh}:${mm}`;
  }
  return "+08:00";
}

function formatValidatedTaipeiIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  offset: string
): string {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second)
  ) {
    return "";
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return "";

  const iso =
    `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}` +
    `T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}${offset}`;
  return toTaipeiIso(iso);
}

const EN_MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

/**
 * 2.1: Parses Traditional Chinese and English Google Takeout timestamps into Taipei ISO-8601.
 * Handles real-world Takeout edge cases such as "晚上20:10:00 CST" (24h clock + Chinese period),
 * "中午12:51:36 CST", "凌晨12:05:00 CST", "下午5:11:42 CST", and English AM/PM or 24h formats.
 */
export function parseTakeoutTs(raw: string): string {
  if (!raw || typeof raw !== "string") return "";
  const cleaned = decodeHtmlEntities(raw)
    .replace(/[\u00a0\u202f\u2009]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";

  // 1) Traditional Chinese: YYYY年M月D日 [上午|下午|中午|凌晨|晚上|清晨] H:MM[:SS] [CST|UTC|GMT±H[:MM]]
  const zhRe =
    /(\d{4})年(\d{1,2})月(\d{1,2})日\s*(上午|下午|中午|凌晨|晚上|清晨)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(CST|UTC|GMT(?:[+-]\d{1,2}(?::?\d{2})?)?|[+-]\d{2}:?\d{2}|Z)?/i;
  const zm = zhRe.exec(cleaned);
  if (zm) {
    const year = Number(zm[1]);
    const month = Number(zm[2]);
    const day = Number(zm[3]);
    const period = zm[4] || "";
    let hh = Number(zm[5]);
    const mi = Number(zm[6]);
    const ss = Number(zm[7] || "0");
    const tz = zm[8] || "CST";

    if (period === "上午" || period === "凌晨" || period === "清晨") {
      if (hh === 12) hh = 0;
    } else if (period === "中午") {
      if (hh >= 1 && hh <= 10) hh += 12;
    } else if (period === "下午" || period === "晚上") {
      if (hh >= 1 && hh <= 11) hh += 12;
    }

    return formatValidatedTaipeiIso(year, month, day, hh, mi, ss, parseTzOffset(tz));
  }

  // 2) English Month-first: "Dec 3, 2026, 5:11:42 PM CST" or "December 3, 2026 at 17:11:42 UTC"
  const en1Re =
    /([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})(?:,|\s+at)?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(CST|UTC|GMT(?:[+-]\d{1,2}(?::?\d{2})?)?|PST|PDT|EST|EDT|JST|KST|[+-]\d{2}:?\d{2}|Z)?/i;
  const em1 = en1Re.exec(cleaned);
  if (em1) {
    const month = EN_MONTHS[em1[1].toLowerCase()];
    if (month) {
      const day = Number(em1[2]);
      const year = Number(em1[3]);
      let hh = Number(em1[4]);
      const mi = Number(em1[5]);
      const ss = Number(em1[6] || "0");
      const ampm = (em1[7] || "").toUpperCase();
      const tz = em1[8] || "UTC";
      if (ampm === "AM" && hh === 12) hh = 0;
      else if (ampm === "PM" && hh >= 1 && hh <= 11) hh += 12;
      return formatValidatedTaipeiIso(year, month, day, hh, mi, ss, parseTzOffset(tz));
    }
  }

  // 3) English Day-first: "3 Dec 2026, 17:11:42 UTC" or "3 Dec 2026, 5:11:42 PM CST"
  const en2Re =
    /(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})(?:,|\s+at)?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(CST|UTC|GMT(?:[+-]\d{1,2}(?::?\d{2})?)?|PST|PDT|EST|EDT|JST|KST|[+-]\d{2}:?\d{2}|Z)?/i;
  const em2 = en2Re.exec(cleaned);
  if (em2) {
    const month = EN_MONTHS[em2[2].toLowerCase()];
    if (month) {
      const day = Number(em2[1]);
      const year = Number(em2[3]);
      let hh = Number(em2[4]);
      const mi = Number(em2[5]);
      const ss = Number(em2[6] || "0");
      const ampm = (em2[7] || "").toUpperCase();
      const tz = em2[8] || "UTC";
      if (ampm === "AM" && hh === 12) hh = 0;
      else if (ampm === "PM" && hh >= 1 && hh <= 11) hh += 12;
      return formatValidatedTaipeiIso(year, month, day, hh, mi, ss, parseTzOffset(tz));
    }
  }

  // 4) ISO-8601 fallback
  if (/^\d{4}-\d{2}-\d{2}T/.test(cleaned)) {
    return toTaipeiIso(cleaned);
  }
  return "";
}

function convertHtmlListsToMarkdown(html: string): string {
  // Lightweight nested <ul>/<ol>/<li> scanner without external HTML parser dependencies
  const tagRe = /<(\/?)(ul|ol|li)(?:\s[^>]*)?>/gi;
  let out = "";
  let lastIndex = 0;
  const stack: Array<"ul" | "ol"> = [];
  const counters: number[] = [];

  for (const m of html.matchAll(tagRe)) {
    const idx = m.index ?? 0;
    out += html.slice(lastIndex, idx);
    lastIndex = idx + m[0].length;

    const isClose = m[1] === "/";
    const tag = m[2].toLowerCase() as "ul" | "ol" | "li";

    if (tag === "ul" || tag === "ol") {
      if (!isClose) {
        stack.push(tag);
        counters.push(0);
        out += "\n";
      } else {
        stack.pop();
        counters.pop();
        out += "\n";
      }
    } else if (tag === "li") {
      if (!isClose) {
        const depth = Math.max(0, stack.length - 1);
        const indent = "  ".repeat(depth);
        const top = stack[stack.length - 1];
        if (top === "ol") {
          counters[counters.length - 1] = (counters[counters.length - 1] || 0) + 1;
          out += `\n${indent}${counters[counters.length - 1]}. `;
        } else {
          out += `\n${indent}- `;
        }
      } else {
        out += "\n";
      }
    }
  }
  out += html.slice(lastIndex);
  return out;
}

/**
 * 2.2: Enhanced zero-dependency HTML fragment to Markdown converter.
 * Strips <style>/<script>, preserves fenced <pre><code> blocks, handles headings,
 * blockquotes, bold/italic, nested lists, tables, and safe <a> links.
 */
export function htmlFragmentToMarkdown(frag: string): string {
  let s = String(frag || "");
  if (!s) return "";

  // Strip <style> and <script> completely (Takeout HTML often embeds ~140 KB MDL CSS)
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  s = s.replace(/<!--[\s\S]*?-->/g, "");

  // Protect <pre><code>...</code></pre> and <pre>...</pre> blocks verbatim
  const placeholders: string[] = [];
  const stash = (value: string): string => {
    const idx = placeholders.length;
    placeholders.push(value);
    return `\uE010${idx}\uE011`;
  };

  s = s.replace(
    /<pre\b[^>]*>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/gi,
    (_, attrs: string, inner: string) => {
      const langMatch = /class=["'][^"']*language-([a-zA-Z0-9_+-]+)/i.exec(attrs || "");
      const lang = langMatch ? langMatch[1] : "";
      const code = decodeHtmlEntities(inner.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""))
        .replace(/^\r?\n/, "")
        .replace(/\r?\n$/, "");
      return `\n\n${stash(`\`\`\`${lang}\n${code}\n\`\`\``)}\n\n`;
    }
  );
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner: string) => {
    const code = decodeHtmlEntities(inner.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""))
      .replace(/^\r?\n/, "")
      .replace(/\r?\n$/, "");
    return `\n\n${stash(`\`\`\`\n${code}\n\`\`\``)}\n\n`;
  });

  // Inline <code>
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner: string) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\r?\n/g, " ");
    return stash(`\`${code}\``);
  });

  // Tables: convert <tr><td>/<th> rows cleanly
  s = s.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, tableInner: string) => {
    const rowMatches = Array.from(tableInner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi));
    if (rowMatches.length === 0) return tableInner;
    const mdRows: string[] = [];
    for (let rIdx = 0; rIdx < rowMatches.length; rIdx += 1) {
      const rowHtml = rowMatches[rIdx][1];
      const cellMatches = Array.from(rowHtml.matchAll(/<(t[hd])\b[^>]*>([\s\S]*?)<\/t[hd]>/gi));
      if (cellMatches.length === 0) continue;
      const isHeader = cellMatches.every((c) => c[1].toLowerCase() === "th");
      const cells = cellMatches.map((c) =>
        decodeHtmlEntities(c[2].replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, ""))
          .replace(/\s+/g, " ")
          .replace(/\|/g, "\\|")
          .trim()
      );
      mdRows.push(`| ${cells.join(" | ")} |`);
      if (rIdx === 0 && isHeader) {
        mdRows.push(`| ${cells.map(() => "---").join(" | ")} |`);
      }
    }
    return mdRows.length > 0 ? `\n\n${mdRows.join("\n")}\n\n` : "";
  });

  // Headings h1-h6
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl: string, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    return text ? `\n\n${"#".repeat(Number(lvl))} ${text}\n\n` : "";
  });

  // Blockquotes
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner: string) => {
    const body = htmlFragmentToMarkdown(inner);
    if (!body) return "";
    const quoted = body
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    return `\n\n${quoted}\n\n`;
  });

  // Links <a href="...">label</a>
  s = s.replace(/<a\b[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, rawHref: string, inner: string) => {
    const href = decodeHtmlEntities(rawHref).trim();
    const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!href || /^javascript:/i.test(href)) {
      return label;
    }
    if (!label || label === href) {
      return label || href;
    }
    return `[${label}](${href})`;
  });

  // Strong & emphasis
  s = s.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_, inner: string) => {
    const clean = inner.trim();
    return clean ? `**${clean}**` : "";
  });
  s = s.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_, inner: string) => {
    const clean = inner.trim();
    return clean ? `*${clean}*` : "";
  });

  // Lists (nested <ul>/<ol>/<li>)
  s = convertHtmlListsToMarkdown(s);

  // Breaks and block boundaries
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<hr\s*\/?>/gi, "\n\n---\n\n");
  s = s.replace(/<\/(p|div|section|article|tr)>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeHtmlEntities(s);

  // Normalize line whitespace outside code blocks
  s = s
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n");

  // Restore protected code blocks / inline code
  s = s.replace(/\uE010(\d+)\uE011/g, (_, idx: string) => placeholders[Number(idx)] ?? "");

  return s.replace(/\n{3,}/g, "\n\n").trim();
}

// ==================== Attachment & Directory Index Helpers ====================

const MEDIA_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".mp3",
  ".wav",
  ".m4a",
  ".ogg",
  ".aac",
]);

const NON_MEDIA_EXTS = new Set([
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".7z",
  ".rar",
  ".xlsx",
  ".xls",
  ".pptx",
  ".ppt",
  ".docx",
  ".doc",
  ".pdf",
  ".py",
  ".js",
  ".ts",
  ".jsx",
  ".tsx",
  ".html",
  ".htm",
  ".css",
  ".csv",
  ".json",
  ".xml",
  ".yaml",
  ".yml",
  ".md",
  ".txt",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".exe",
  ".dmg",
  ".iso",
]);

const MAX_TAKEOUT_MEDIA_BYTES = 50 * 1024 * 1024;

interface DirFileIndex {
  byExactName: Map<string, ZipStreamEntry>;
  byLowerName: Map<string, ZipStreamEntry>;
  byLowerStem: Map<string, ZipStreamEntry>;
}

function buildDirIndex(entries: ZipStreamEntry[]): Map<string, DirFileIndex> {
  const dirMap = new Map<string, DirFileIndex>();
  for (const e of entries) {
    const dir = path.posix.dirname(e.entryName);
    let idx = dirMap.get(dir);
    if (!idx) {
      idx = {
        byExactName: new Map(),
        byLowerName: new Map(),
        byLowerStem: new Map(),
      };
      dirMap.set(dir, idx);
    }
    const base = path.posix.basename(e.entryName);
    const lowBase = base.toLowerCase();
    const stem = path.posix.parse(base).name.toLowerCase();
    idx.byExactName.set(base, e);
    if (!idx.byLowerName.has(lowBase)) idx.byLowerName.set(lowBase, e);
    if (stem && !idx.byLowerStem.has(stem)) idx.byLowerStem.set(stem, e);
  }
  return dirMap;
}

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

type ResolvedTakeoutRef =
  | { kind: "media"; key: string; attachment: AttachmentInput }
  | { kind: "non_media"; key: string; filename: string }
  | { kind: "external_attachment"; key: string; url: string; label: string }
  | null;

async function resolveTakeoutRef(
  rawRef: string,
  baseDir: string,
  entryMap: Map<string, ZipStreamEntry> | undefined,
  dirIndex: Map<string, DirFileIndex> | undefined,
  labelHint = ""
): Promise<ResolvedTakeoutRef> {
  const decodedHtml = decodeHtmlEntities(rawRef || "").trim();
  if (!decodedHtml) return null;

  if (/^https?:\/\//i.test(decodedHtml)) {
    if (decodedHtml.toLowerCase().includes("myactivity.google.com/attachment")) {
      return {
        kind: "external_attachment",
        key: `url:${decodedHtml}`,
        url: decodedHtml,
        label: labelHint || "Google Activity 附件",
      };
    }
    return null;
  }
  if (/^(?:data:|javascript:|mailto:|#)/i.test(decodedHtml)) return null;

  const stripped = decodedHtml.split(/[?#]/)[0];
  const decodedPath = safeDecodeUriComponent(stripped).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!decodedPath) return null;

  const fname = path.posix.basename(decodedPath);
  const ext = path.posix.extname(fname).toLowerCase();

  // If no ZIP entry map (e.g., single HTML upload), preserve non-media / filename reference
  if (!entryMap) {
    if (NON_MEDIA_EXTS.has(ext) || MEDIA_EXTS.has(ext)) {
      return { kind: "non_media", key: `ref:${fname.toLowerCase()}`, filename: fname };
    }
    return null;
  }

  // Resolve target entry within baseDir (exact -> lower -> stem fallback)
  let target: ZipStreamEntry | undefined;
  const candidateRel = baseDir && baseDir !== "." ? path.posix.normalize(`${baseDir}/${decodedPath}`) : decodedPath;
  target = entryMap.get(candidateRel) || entryMap.get(decodedPath);

  if (!target && dirIndex) {
    const dir = dirIndex.get(baseDir);
    if (dir) {
      const lowBase = fname.toLowerCase();
      const stem = path.posix.parse(fname).name.toLowerCase();
      target = dir.byExactName.get(fname) || dir.byLowerName.get(lowBase) || dir.byLowerStem.get(stem);
    }
  }

  if (!target) {
    // Non-media file referenced by name even if absent from ZIP
    if (NON_MEDIA_EXTS.has(ext)) {
      return { kind: "non_media", key: `missing:${fname.toLowerCase()}`, filename: fname };
    }
    return null;
  }

  const targetBase = path.posix.basename(target.entryName);
  const targetExt = path.posix.extname(targetBase).toLowerCase();
  const dedupKey = `entry:${target.entryName}`;

  if (NON_MEDIA_EXTS.has(targetExt) || target.uncompressedSize > MAX_TAKEOUT_MEDIA_BYTES) {
    return { kind: "non_media", key: dedupKey, filename: labelHint || targetBase };
  }

  if (MEDIA_EXTS.has(targetExt)) {
    const raw = await target.readBuffer(MAX_TAKEOUT_MEDIA_BYTES);
    const guessed = guessMimeFromFilename(targetBase);
    const sniffed = sniffMimeFromBytes(raw);
    return {
      kind: "media",
      key: dedupKey,
      attachment: {
        raw_bytes: raw,
        mime: sniffed ? sniffed.mime : guessed,
        filename: targetBase,
        alt: labelHint || targetBase,
      },
    };
  }

  // Extensionless or unknown extension (e.g. AI Mode "Unknown name" JPEG): sniff bytes!
  const raw = await target.readBuffer(MAX_TAKEOUT_MEDIA_BYTES);
  const sniffed = sniffMimeFromBytes(raw);
  if (sniffed && (sniffed.mime.startsWith("image/") || sniffed.mime.startsWith("audio/"))) {
    const outName = targetBase.includes(".") ? targetBase : `${targetBase}${sniffed.ext}`;
    return {
      kind: "media",
      key: dedupKey,
      attachment: {
        raw_bytes: raw,
        mime: sniffed.mime,
        filename: outName,
        alt: labelHint || outName,
      },
    };
  }

  return { kind: "non_media", key: dedupKey, filename: labelHint || targetBase };
}

// ==================== Outer-Cell Splitting Helpers ====================

interface ParsedOuterCell {
  leftHtml: string;
  rightHtml: string;
  captionHtml: string;
}

function splitTakeoutOuterCells(htmlText: string): ParsedOuterCell[] {
  const bodyIdx = htmlText.search(/<body\b/i);
  const body = bodyIdx >= 0 ? htmlText.slice(bodyIdx) : htmlText;
  const rawCells = body.split(/<div\s+class="outer-cell[^"]*">/i).slice(1);
  const results: ParsedOuterCell[] = [];

  for (const rawCell of rawCells) {
    // Split by `<div class="content-cell` so nested <div> tags inside responses never truncate content
    const parts = rawCell.split(/<div\s+class="content-cell([^"]*)">/i);
    // parts = [headerChunk, class1, html1, class2, html2, ...]
    let leftHtml = "";
    let rightHtml = "";
    let captionHtml = "";

    for (let i = 1; i + 1 < parts.length; i += 2) {
      const cls = (parts[i] || "").toLowerCase();
      // Remove trailing closing </div> tags belonging to outer-cell / mdl-grid wrapper
      const chunk = (parts[i + 1] || "").replace(/(?:\s*<\/div>)+\s*$/i, "");
      if (cls.includes("mdl-typography--caption")) {
        captionHtml = captionHtml ? `${captionHtml}\n${chunk}` : chunk;
      } else if (cls.includes("mdl-typography--text-right")) {
        rightHtml = rightHtml ? `${rightHtml}\n${chunk}` : chunk;
      } else if (!leftHtml) {
        leftHtml = chunk;
      }
    }

    if (leftHtml || rightHtml || captionHtml) {
      results.push({ leftHtml, rightHtml, captionHtml });
    }
  }
  return results;
}

function extractMediaRefsFromHtml(html: string): Array<{ url: string; label: string }> {
  const refs: Array<{ url: string; label: string }> = [];
  if (!html) return refs;
  for (const m of html.matchAll(/<img\b[^>]+src=["']([^"']+)["'][^>]*>/gi)) {
    refs.push({ url: m[1], label: "" });
  }
  for (const m of html.matchAll(/<source\b[^>]+src=["']([^"']+)["'][^>]*>/gi)) {
    refs.push({ url: m[1], label: "" });
  }
  for (const m of html.matchAll(/<a\b[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, "")).trim();
    refs.push({ url: m[1], label });
  }
  return refs;
}

function extractFirstTimestampFromText(text: string): { ts: string; matchedLineIndex: number } {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const ts = parseTakeoutTs(line);
    if (ts) return { ts, matchedLineIndex: i };
  }
  return { ts: "", matchedLineIndex: -1 };
}

function extractTimestampMatchInHtml(html: string): { ts: string; matchIndex: number; matchLength: number } {
  // Match Chinese or English Takeout timestamp inside HTML text
  const patterns = [
    /\d{4}年\d{1,2}月\d{1,2}日[\s\u00a0\u202f]*(?:上午|下午|中午|凌晨|晚上|清晨)?[\s\u00a0\u202f]*\d{1,2}:\d{2}(?::\d{2})?(?:[\s\u00a0\u202f]*(?:CST|UTC|GMT(?:[+-]\d{1,2}(?::?\d{2})?)?|[+-]\d{2}:?\d{2}|Z))?/i,
    /[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}(?:,|\s+at)?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?(?:\s*(?:CST|UTC|GMT(?:[+-]\d{1,2}(?::?\d{2})?)?|PST|PDT|EST|EDT|JST|KST|[+-]\d{2}:?\d{2}|Z))?/i,
    /\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}(?:,|\s+at)?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?(?:\s*(?:CST|UTC|GMT(?:[+-]\d{1,2}(?::?\d{2})?)?|PST|PDT|EST|EDT|JST|KST|[+-]\d{2}:?\d{2}|Z))?/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m) {
      const ts = parseTakeoutTs(m[0]);
      if (ts) {
        return { ts, matchIndex: m.index, matchLength: m[0].length };
      }
    }
  }
  return { ts: "", matchIndex: -1, matchLength: 0 };
}

// ==================== 2.3 Gemini Apps Activity HTML ====================

const GEMINI_NOISE_RE =
  /^(?:Cleared previous feedback|Gave feedback|Selected preferred draft|Used Gemini Apps|已清除先前的意見回饋|已提供意見回饋|已使用 Gemini 應用程式)/i;

export async function importGeminiAppsHtml(
  storage: ArchiveStorage,
  htmlText: string,
  sourcePath: string,
  accountId: string,
  summary: TakeoutSummarySink,
  entryMap?: Map<string, ZipStreamEntry>,
  dirIndex?: Map<string, DirFileIndex>
): Promise<boolean> {
  const cells = splitTakeoutOuterCells(htmlText);
  if (cells.length === 0) return false;

  const baseDir = path.posix.dirname(sourcePath.replace(/\\/g, "/"));

  interface GeminiTurn {
    origIndex: number;
    ts: string;
    tsMs: number | null;
    prompt: string;
    response: string;
    attachments: AttachmentInput[];
    nonMediaNotes: string[];
  }

  interface GeminiConvGroup {
    externalId: string;
    url: string;
    turns: GeminiTurn[];
  }

  const groups = new Map<string, GeminiConvGroup>();

  for (let idx = 0; idx < cells.length; idx += 1) {
    if (idx > 0 && idx % 200 === 0) await yieldEventLoop();
    const cell = cells[idx];
    const plainHead = decodeHtmlEntities(cell.leftHtml.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""))
      .replace(/\u00a0/g, " ")
      .replace(/^\s+/, "")
      .trim();
    if (!plainHead) continue;

    // Skip pure feedback / noise records
    if (GEMINI_NOISE_RE.test(plainHead)) continue;
    if (/^Created Gemini Canvas titled\b/i.test(plainHead) && !/^Prompted(?=\s|$)/i.test(plainHead)) {
      continue;
    }

    // Only process Prompted records (avoid JS \b after CJK characters)
    if (!/^(?:Prompted(?=\s|$)|已輸入提示詞|輸入提示詞)/i.test(plainHead)) {
      continue;
    }

    const tsInfo = extractTimestampMatchInHtml(cell.leftHtml);
    let beforeTsHtml = cell.leftHtml;
    let afterTsHtml = "";
    if (tsInfo.matchIndex >= 0) {
      beforeTsHtml = cell.leftHtml.slice(0, tsInfo.matchIndex);
      afterTsHtml = cell.leftHtml.slice(tsInfo.matchIndex + tsInfo.matchLength);
    }

    // Collect local attachment references from left ("Attached ...") and right columns
    const leftAttRefs: Array<{ url: string; label: string }> = [];
    const harvestAttachedSegments = (htmlChunk: string): string => {
      let cleaned = htmlChunk.replace(
        /(?:<br\s*\/?>|\n)*\s*Attached\s+\d+\s+files?\.?[\s\S]*?(?=(?:<br\s*\/?>\s*<br\s*\/?>|<p\b|$))/gi,
        (seg) => {
          leftAttRefs.push(...extractMediaRefsFromHtml(seg));
          return "";
        }
      );
      cleaned = cleaned.replace(
        /(?:<br\s*\/?>|\n)*\s*(?:Attached|已附加)\s*<a\b[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>\.?/gi,
        (_, href: string, lbl: string) => {
          leftAttRefs.push({ url: href, label: decodeHtmlEntities(lbl.replace(/<[^>]+>/g, "")).trim() });
          return "";
        }
      );
      return cleaned;
    };
    const cleanedBeforeHtml2 = harvestAttachedSegments(beforeTsHtml);
    const cleanedAfterHtml = harvestAttachedSegments(afterTsHtml);

    const rightRefs = extractMediaRefsFromHtml(cell.rightHtml);
    const seenKeys = new Set<string>();
    const attachments: AttachmentInput[] = [];
    const nonMediaNotes: string[] = [];

    for (const ref of [...leftAttRefs, ...rightRefs]) {
      const resolved = await resolveTakeoutRef(ref.url, baseDir, entryMap, dirIndex, ref.label);
      if (!resolved) continue;
      if (seenKeys.has(resolved.key)) continue;
      seenKeys.add(resolved.key);
      if (resolved.kind === "media") {
        attachments.push(resolved.attachment);
      } else if (resolved.kind === "non_media") {
        nonMediaNotes.push(`[附件: ${resolved.filename}]`);
      } else if (resolved.kind === "external_attachment") {
        nonMediaNotes.push(`[附件: ${resolved.label}](${resolved.url})`);
      }
    }

    let promptMd = htmlFragmentToMarkdown(cleanedBeforeHtml2)
      .replace(/^(?:Prompted(?=\s|$)|已輸入提示詞|輸入提示詞)[ \t]*/i, "")
      .trim();
    const responseMd = htmlFragmentToMarkdown(cleanedAfterHtml).trim();

    if (nonMediaNotes.length > 0) {
      promptMd = [promptMd, ...nonMediaNotes].filter(Boolean).join("\n\n").trim();
    }
    if (!promptMd && !responseMd && attachments.length === 0) continue;

    // Group multi-turn conversation by gemini.google.com/app/<conv_id> in caption
    const convMatch = /https?:\/\/gemini\.google\.com\/app\/([a-zA-Z0-9_-]+)/i.exec(
      `${cell.captionHtml}\n${cell.leftHtml}`
    );
    const convId = convMatch ? convMatch[1] : "";
    const externalId = convId
      ? `gemini_app_${convId}`
      : `gemini_app_single_${shortHash(`${tsInfo.ts}|${promptMd.slice(0, 120)}|${idx}`, 16)}`;
    const url = convId ? `https://gemini.google.com/app/${convId}` : "";

    let group = groups.get(externalId);
    if (!group) {
      group = { externalId, url, turns: [] };
      groups.set(externalId, group);
    }
    group.turns.push({
      origIndex: idx,
      ts: tsInfo.ts,
      tsMs: tsInfo.ts ? parseTimestampMs(tsInfo.ts) : null,
      prompt: promptMd,
      response: responseMd,
      attachments,
      nonMediaNotes,
    });
  }

  let importedAny = false;
  let groupIdx = 0;
  for (const group of groups.values()) {
    if (groupIdx > 0 && groupIdx % 25 === 0) await yieldEventLoop();
    groupIdx += 1;
    // Sort chronologically: older timestamp first; tie-break by -origIndex (since HTML is newest-first)
    group.turns.sort((a, b) => {
      if (a.tsMs !== null && b.tsMs !== null && a.tsMs !== b.tsMs) {
        return a.tsMs - b.tsMs;
      }
      if (a.tsMs !== null && b.tsMs === null) return -1;
      if (a.tsMs === null && b.tsMs !== null) return 1;
      return b.origIndex - a.origIndex;
    });

    const messages: MessageInput[] = [];
    let firstPromptLine = "";
    let firstTs = "";
    let lastTs = "";

    for (const turn of group.turns) {
      if (turn.ts && !firstTs) firstTs = turn.ts;
      if (turn.ts) lastTs = turn.ts;
      if (turn.prompt || turn.attachments.length > 0) {
        if (!firstPromptLine && turn.prompt) {
          firstPromptLine = turn.prompt.split(/\r?\n/)[0].trim().slice(0, 60);
        }
        messages.push({
          role: "user",
          content: turn.prompt,
          created_at: turn.ts,
          attachments: turn.attachments.length > 0 ? turn.attachments : undefined,
        });
      }
      if (turn.response) {
        messages.push({
          role: "assistant",
          content: turn.response,
          created_at: turn.ts,
        });
      }
    }

    if (messages.length === 0) continue;

    const res = await storage.upsertConversation({
      platform: "gemini",
      account_id: accountId,
      external_id: group.externalId,
      title: firstPromptLine || "Gemini Conversation",
      url: group.url,
      messages,
      source_type: "import",
      created_at: firstTs,
      updated_at: lastTs || firstTs,
    });
    bumpSummary(summary, res.status);
    importedAny = true;
  }

  return importedAny;
}

// ==================== 2.4 AI Mode Activity HTML ====================

const AI_MODE_RESP_SPLIT_RE =
  /<p\b[^>]*>\s*<strong\b[^>]*>\s*Search(?:&#39;|'|’|&rsquo;)?s\s+response:\s*<\/strong>\s*(?:<\/p>|<br\s*\/?>)/i;

const AI_MODE_PROMPT_RE =
  /<p\b[^>]*>\s*<strong\b[^>]*>\s*Your\s+prompt:\s*<\/strong>\s*(?:<br\s*\/?>)?([\s\S]*?)<\/p>/i;

export async function importAiModeHtml(
  storage: ArchiveStorage,
  htmlText: string,
  sourcePath: string,
  accountId: string,
  summary: TakeoutSummarySink,
  entryMap?: Map<string, ZipStreamEntry>,
  dirIndex?: Map<string, DirFileIndex>
): Promise<boolean> {
  const cells = splitTakeoutOuterCells(htmlText);
  if (cells.length === 0) return false;

  const baseDir = path.posix.dirname(sourcePath.replace(/\\/g, "/"));

  interface AiModeEvent {
    kind: "search" | "lens" | "attached";
    origIndex: number;
    ts: string;
    tsMs: number | null;
    prompt: string;
    response: string;
    attachments: AttachmentInput[];
    notes: string[];
  }

  const events: AiModeEvent[] = [];

  for (let idx = 0; idx < cells.length; idx += 1) {
    if (idx > 0 && idx % 200 === 0) await yieldEventLoop();
    const cell = cells[idx];
    const plainHead = decodeHtmlEntities(cell.leftHtml.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""))
      .replace(/\u00a0/g, " ")
      .replace(/^\s+/, "")
      .trim();
    if (!plainHead) continue;

    if (/^(?:Used\s+AI\s+Mode|已使用\s*AI\s*模式)/i.test(plainHead)) continue;

    const tsInfo = extractTimestampMatchInHtml(cell.leftHtml);
    const ts = tsInfo.ts;
    const tsMs = ts ? parseTimestampMs(ts) : null;

    const attachments: AttachmentInput[] = [];
    const notes: string[] = [];
    const seenKeys = new Set<string>();

    const collectRefs = async (htmlChunk: string) => {
      for (const ref of extractMediaRefsFromHtml(htmlChunk)) {
        const resolved = await resolveTakeoutRef(ref.url, baseDir, entryMap, dirIndex, ref.label);
        if (!resolved || seenKeys.has(resolved.key)) continue;
        seenKeys.add(resolved.key);
        if (resolved.kind === "media") {
          attachments.push(resolved.attachment);
        } else if (resolved.kind === "non_media") {
          notes.push(`[附件: ${resolved.filename}]`);
        } else if (resolved.kind === "external_attachment") {
          notes.push(`[附件: ${resolved.label}](${resolved.url})`);
        }
      }
    };

    if (/^(?:Searched with Google Lens|使用 Google 智慧鏡頭搜尋)/i.test(plainHead)) {
      await collectRefs(cell.rightHtml);
      await collectRefs(cell.leftHtml);
      events.push({
        kind: "lens",
        origIndex: idx,
        ts,
        tsMs,
        prompt: "",
        response: "",
        attachments,
        notes,
      });
      continue;
    }

    if (/^(?:Attached(?=\s|$)|已附加)/i.test(plainHead)) {
      await collectRefs(cell.leftHtml);
      await collectRefs(cell.rightHtml);
      events.push({
        kind: "attached",
        origIndex: idx,
        ts,
        tsMs,
        prompt: "",
        response: "",
        attachments,
        notes,
      });
      continue;
    }

    if (/^(?:Searched for|已搜尋)/i.test(plainHead)) {
      await collectRefs(cell.rightHtml);

      let promptText = "";
      let responseText = "";

      const respSplit = AI_MODE_RESP_SPLIT_RE.exec(cell.leftHtml);
      const beforeRespHtml = respSplit ? cell.leftHtml.slice(0, respSplit.index) : cell.leftHtml;
      const afterRespHtml = respSplit
        ? cell.leftHtml.slice(respSplit.index + respSplit[0].length)
        : "";

      const promptMatch = AI_MODE_PROMPT_RE.exec(beforeRespHtml);
      if (promptMatch) {
        promptText = htmlFragmentToMarkdown(promptMatch[1]).trim();
      } else {
        // Fallback: query text inside <a> immediately after "Searched for"
        const linkMatch = /(?:Searched for|已搜尋)\s*<a\b[^>]*>([\s\S]*?)<\/a>/i.exec(beforeRespHtml);
        if (linkMatch) {
          promptText = decodeHtmlEntities(linkMatch[1].replace(/<[^>]+>/g, "")).trim();
        } else {
          // Strip timestamp & prefix
          const headBeforeTs =
            tsInfo.matchIndex >= 0 ? cell.leftHtml.slice(0, tsInfo.matchIndex) : beforeRespHtml;
          promptText = htmlFragmentToMarkdown(headBeforeTs)
            .replace(/^(?:Searched for|已搜尋)\s*/i, "")
            .trim();
        }
      }

      if (afterRespHtml) {
        responseText = htmlFragmentToMarkdown(afterRespHtml).trim();
      }

      events.push({
        kind: "search",
        origIndex: idx,
        ts,
        tsMs,
        prompt: promptText,
        response: responseText,
        attachments,
        notes,
      });
    }
  }

  if (events.length === 0) return false;

  // Reverse to chronological order (oldest -> newest)
  events.reverse();

  // Pair preceding Lens/Attached events within 300 seconds before a Searched for event
  interface FinalAiModeEntry {
    ts: string;
    prompt: string;
    response: string;
    attachments: AttachmentInput[];
  }

  const pairedEntries: FinalAiModeEntry[] = [];
  const pendingAttachments: AiModeEvent[] = [];

  const flushUnpairedPending = () => {
    for (const p of pendingAttachments) {
      if (p.kind === "lens" && (p.attachments.length > 0 || p.notes.length > 0)) {
        const text = ["[Google Lens 圖片查詢]", ...p.notes].filter(Boolean).join("\n");
        pairedEntries.push({
          ts: p.ts,
          prompt: text,
          response: "",
          attachments: p.attachments,
        });
      }
    }
    pendingAttachments.length = 0;
  };

  for (const ev of events) {
    if (ev.kind === "lens" || ev.kind === "attached") {
      pendingAttachments.push(ev);
      continue;
    }

    // Search event: attach any pending Lens/Attached within 300 seconds before this search
    const mergedAtts: AttachmentInput[] = [];
    const mergedNotes: string[] = [];
    const remainingUnpaired: AiModeEvent[] = [];

    for (const p of pendingAttachments) {
      const within300s =
        ev.tsMs !== null &&
        p.tsMs !== null &&
        ev.tsMs - p.tsMs >= 0 &&
        ev.tsMs - p.tsMs <= 300_000;
      if (within300s) {
        mergedAtts.push(...p.attachments);
        mergedNotes.push(...p.notes);
      } else {
        remainingUnpaired.push(p);
      }
    }
    pendingAttachments.length = 0;
    for (const u of remainingUnpaired) {
      if (u.kind === "lens" && (u.attachments.length > 0 || u.notes.length > 0)) {
        pairedEntries.push({
          ts: u.ts,
          prompt: ["[Google Lens 圖片查詢]", ...u.notes].filter(Boolean).join("\n"),
          response: "",
          attachments: u.attachments,
        });
      }
    }

    mergedAtts.push(...ev.attachments);
    mergedNotes.push(...ev.notes);
    const fullPrompt = [ev.prompt, ...mergedNotes].filter(Boolean).join("\n\n").trim();
    if (fullPrompt || ev.response || mergedAtts.length > 0) {
      pairedEntries.push({
        ts: ev.ts,
        prompt: fullPrompt,
        response: ev.response,
        attachments: mergedAtts,
      });
    }
  }
  flushUnpairedPending();

  // Group by Taipei date (YYYY-MM-DD)
  const byDay = new Map<string, MessageInput[]>();
  for (const entry of pairedEntries) {
    const day = entry.ts ? toTaipeiDate(entry.ts) || "undated" : "undated";
    const list = byDay.get(day) || [];
    if (entry.prompt || entry.attachments.length > 0) {
      list.push({
        role: "user",
        content: entry.prompt,
        created_at: entry.ts,
        attachments: entry.attachments.length > 0 ? entry.attachments : undefined,
      });
    }
    if (entry.response) {
      list.push({
        role: "assistant",
        content: entry.response,
        created_at: entry.ts,
      });
    }
    byDay.set(day, list);
  }

  let importedAny = false;
  let dayIdx = 0;
  for (const [day, messages] of byDay.entries()) {
    if (dayIdx > 0 && dayIdx % 25 === 0) await yieldEventLoop();
    dayIdx += 1;
    if (messages.length === 0) continue;
    const firstTs = messages.find((m) => m.created_at)?.created_at || "";
    const lastTs = [...messages].reverse().find((m) => m.created_at)?.created_at || firstTs;
    const res = await storage.upsertConversation({
      platform: "google_ai",
      account_id: accountId,
      external_id: `google_ai_takeout_${day}`,
      title: `AI Mode (${day})`,
      messages,
      source_type: "import",
      created_at: firstTs,
      updated_at: lastTs,
    });
    bumpSummary(summary, res.status);
    importedAny = true;
  }

  return importedAny;
}

// ==================== 2.5 Gemini in Workspace Conversation History (*.txt JSON) ====================

export function tryParseGeminiWorkspaceTxt(text: string): Record<string, unknown> | null {
  const trimmed = (text || "").replace(/^\uFEFF/, "").trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.conversation_turns)) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

export async function importGeminiWorkspaceTxt(
  storage: ArchiveStorage,
  parsed: Record<string, unknown>,
  sourcePath: string,
  accountId: string,
  summary: TakeoutSummarySink,
  entryMap?: Map<string, ZipStreamEntry>,
  dirIndex?: Map<string, DirFileIndex>
): Promise<boolean> {
  const rawTurns = Array.isArray(parsed.conversation_turns)
    ? parsed.conversation_turns.filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
    : [];
  if (rawTurns.length === 0) return false;

  const baseDir = path.posix.dirname(sourcePath.replace(/\\/g, "/"));
  const stem = path.posix.parse(sourcePath.replace(/\\/g, "/")).name;
  const title = String(parsed.title || stem || "Gemini in Workspace").trim();
  const convCreated = parseTakeoutTs(String(parsed.creation_time || "")) || String(parsed.creation_time || "");

  const getTurnIndex = (t: Record<string, unknown>): number | null => {
    const ut = t.user_turn && typeof t.user_turn === "object" ? (t.user_turn as Record<string, unknown>) : null;
    const st = t.system_turn && typeof t.system_turn === "object" ? (t.system_turn as Record<string, unknown>) : null;
    const raw = t.turn_index ?? ut?.turn_index ?? st?.turn_index;
    if (raw === undefined || raw === null || raw === "") return null;
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  };

  const getTurnFallbackTs = (t: Record<string, unknown>): string => {
    const ut = t.user_turn && typeof t.user_turn === "object" ? (t.user_turn as Record<string, unknown>) : null;
    const st = t.system_turn && typeof t.system_turn === "object" ? (t.system_turn as Record<string, unknown>) : null;
    return String(
      t.creation_time ||
        t.timestamp ||
        t.turn_last_modified ||
        ut?.creation_time ||
        ut?.timestamp ||
        ut?.turn_last_modified ||
        st?.creation_time ||
        st?.timestamp ||
        st?.turn_last_modified ||
        ""
    );
  };

  const hasTurnIndex = rawTurns.some((t) => getTurnIndex(t) !== null);
  const sortedTurns = [...rawTurns].sort((a, b) => {
    if (hasTurnIndex) {
      const ia = getTurnIndex(a);
      const ib = getTurnIndex(b);
      if (ia !== null && ib !== null && ia !== ib) return ia - ib;
      if (ia !== null && ib === null) return -1;
      if (ia === null && ib !== null) return 1;
    }
    const ta = getTurnFallbackTs(a);
    const tb = getTurnFallbackTs(b);
    const ma = ta ? parseTimestampMs(parseTakeoutTs(ta) || ta) : null;
    const mb = tb ? parseTimestampMs(parseTakeoutTs(tb) || tb) : null;
    if (ma !== null && mb !== null && ma !== mb) return ma - mb;
    return ta.localeCompare(tb);
  });
  const messages: MessageInput[] = [];
  let firstTs = convCreated;
  let lastTs = convCreated;

  const trackTs = (ts: string) => {
    if (!ts) return;
    if (!firstTs) firstTs = ts;
    lastTs = ts;
  };

  const resolveWorkspaceImages = async (rawImages: unknown[]): Promise<AttachmentInput[]> => {
    const out: AttachmentInput[] = [];
    for (const img of rawImages) {
      let imgId = "";
      if (typeof img === "string") {
        imgId = img.trim();
      } else if (img && typeof img === "object") {
        const io = img as Record<string, unknown>;
        imgId = String(io.filename || io.image_id || io.id || io.path || "").trim();
      }
      if (!imgId) continue;

      let resolved: ResolvedTakeoutRef = await resolveTakeoutRef(imgId, baseDir, entryMap, dirIndex);
      if (!resolved && !path.posix.extname(imgId)) {
        for (const ext of [".jpg", ".jpeg", ".png", ".webp", ".gif"]) {
          resolved = await resolveTakeoutRef(`${imgId}${ext}`, baseDir, entryMap, dirIndex);
          if (resolved) break;
        }
      }
      if (resolved && resolved.kind === "media") {
        out.push(resolved.attachment);
      }
    }
    return out;
  };

  for (const turn of sortedTurns) {
    const turnTsRaw = String(turn.creation_time || turn.timestamp || turn.turn_last_modified || "");
    const turnTs = (turnTsRaw ? parseTakeoutTs(turnTsRaw) || turnTsRaw : "") || convCreated;
    trackTs(turnTs);

    const userTurn = (turn.user_turn as Record<string, unknown>) || null;
    const flatUserPrompt = typeof turn.user_prompt === "string" ? turn.user_prompt.trim() : "";
    const flatUserAtts = Array.isArray(turn.attachments) ? await resolveWorkspaceImages(turn.attachments) : [];

    if (userTurn && typeof userTurn === "object") {
      const prompt = String(userTurn.prompt || userTurn.text || "").trim();
      const uTsRaw = String(userTurn.creation_time || userTurn.timestamp || userTurn.turn_last_modified || "");
      const uTs = (uTsRaw ? parseTakeoutTs(uTsRaw) || uTsRaw : "") || turnTs;
      trackTs(uTs);
      const uAtts = Array.isArray(userTurn.attachments)
        ? await resolveWorkspaceImages(userTurn.attachments)
        : flatUserAtts;
      if (prompt || uAtts.length > 0) {
        messages.push({
          role: "user",
          content: prompt,
          created_at: uTs,
          attachments: uAtts.length > 0 ? uAtts : undefined,
        });
      }
    } else if (flatUserPrompt || flatUserAtts.length > 0) {
      messages.push({
        role: "user",
        content: flatUserPrompt,
        created_at: turnTs,
        attachments: flatUserAtts.length > 0 ? flatUserAtts : undefined,
      });
    }

    const sysTurn = (turn.system_turn as Record<string, unknown>) || null;
    const flatModelResp = typeof turn.model_response === "string" ? turn.model_response.trim() : "";

    if ((sysTurn && typeof sysTurn === "object") || flatModelResp) {
      const sObj = sysTurn && typeof sysTurn === "object" ? sysTurn : {};
      const sTsRaw = String(sObj.creation_time || sObj.timestamp || sObj.turn_last_modified || "");
      const sTs = (sTsRaw ? parseTakeoutTs(sTsRaw) || sTsRaw : "") || turnTs;
      trackTs(sTs);

      const textChunks: string[] = [];
      if (Array.isArray(sObj.text)) {
        for (const item of sObj.text) {
          if (typeof item === "string" && item.trim()) {
            textChunks.push(item.trim());
          } else if (item && typeof item === "object") {
            const d = String((item as Record<string, unknown>).data ?? (item as Record<string, unknown>).text ?? "").trim();
            if (d) textChunks.push(d);
          }
        }
      } else if (typeof sObj.text === "string" && sObj.text.trim()) {
        textChunks.push(sObj.text.trim());
      } else if (flatModelResp) {
        textChunks.push(flatModelResp);
      }

      // Citations -> Markdown links + structured CitationItem[]
      const rawCits = Array.isArray(sObj.citations)
        ? sObj.citations
        : Array.isArray(turn.citations)
          ? turn.citations
          : [];
      const citInputs: Array<{ url?: string; title?: string; snippet?: string }> = [];
      const citLines: string[] = [];
      for (const c of rawCits) {
        if (!c || typeof c !== "object") continue;
        const co = c as Record<string, unknown>;
        const url = String(co.url || co.uri || co.link || "").trim();
        const cTitle = String(co.display_text || co.title || co.name || url).trim();
        if (url && /^https?:\/\//i.test(url)) {
          citInputs.push({ url, title: cTitle, snippet: String(co.snippet || "").trim() });
          citLines.push(`- [${cTitle}](${url})`);
        }
      }
      if (citLines.length > 0) {
        textChunks.push(`**參考來源：**\n${citLines.join("\n")}`);
      }

      // Images from sibling directory (<image_id>.jpg / .png / .webp)
      const rawImages = Array.isArray(sObj.images) ? sObj.images : [];
      const attachments = await resolveWorkspaceImages(rawImages);

      const respText = textChunks.join("\n\n").trim();
      const safeCitations = sanitizeCitations(citInputs);
      if (respText || attachments.length > 0) {
        messages.push({
          role: "assistant",
          content: respText,
          created_at: sTs,
          citations: safeCitations.length > 0 ? safeCitations : undefined,
          attachments: attachments.length > 0 ? attachments : undefined,
        });
      }
    }
  }

  if (messages.length === 0) return false;

  const convIdRaw = String(parsed.conversation_id || parsed.id || "");
  const externalId = convIdRaw
    ? `gemini_ws_${convIdRaw}`
    : `gemini_ws_${shortHash(`${stem}|${convCreated}|${title}`, 16)}`;

  const res = await storage.upsertConversation({
    platform: "gemini",
    account_id: accountId,
    external_id: externalId,
    title,
    messages,
    source_type: "import",
    created_at: firstTs,
    updated_at: lastTs || firstTs,
  });
  bumpSummary(summary, res.status);
  return true;
}

// ==================== 2.6 NotebookLM (Takeout/NotebookLM/**) ====================

export async function importNotebookLmFromZip(
  storage: ArchiveStorage,
  entries: ZipStreamEntry[],
  entryMap: Map<string, ZipStreamEntry>,
  accountId: string,
  summary: TakeoutSummarySink
): Promise<boolean> {
  const nbEntries = entries.filter((e) => /(?:^|\/)notebooklm\//i.test(e.entryName));
  if (nbEntries.length === 0) return false;

  interface NbMeta {
    title: string;
    createTime: string;
    lastViewed: string;
  }

  // Extract notebook folder key: everything up to `<prefix>/NotebookLM/<notebookName>`
  // Also tolerate untitled/root exports where Chat History / Sources / Artifacts sit directly under NotebookLM/
  const getNotebookRoot = (entryName: string): { root: string; nbName: string; subPath: string } | null => {
    const m = /^((?:.*\/)?notebooklm)\/([^/]+)\/(.+)$/i.exec(entryName);
    if (!m) return null;
    if (/^(?:chat history|sources|artifacts)$/i.test(m[2])) {
      return { root: `${m[1]}/__root__`, nbName: "NotebookLM", subPath: `${m[2]}/${m[3]}` };
    }
    return { root: `${m[1]}/${m[2]}`, nbName: m[2], subPath: m[3] };
  };

  // 1) Load notebook metadata (note: Takeout sometimes names it " metadata.json" with a leading space,
  // and nests createTime / lastViewed inside a `metadata` sub-object!)
  const nbMetaMap = new Map<string, NbMeta>();
  for (const e of nbEntries) {
    const info = getNotebookRoot(e.entryName);
    if (!info) continue;
    const lowSub = info.subPath.toLowerCase();
    // Root-level metadata file of the notebook (not inside Sources/)
    if (!info.subPath.includes("/") && lowSub.endsWith("metadata.json")) {
      try {
        const data = JSON.parse(await e.readText()) as Record<string, unknown>;
        const innerMeta =
          data.metadata && typeof data.metadata === "object"
            ? (data.metadata as Record<string, unknown>)
            : {};
        nbMetaMap.set(info.root, {
          title: String(data.title || info.nbName).trim(),
          createTime: String(
            data.createTime || data.createdTime || innerMeta.createTime || innerMeta.createdTime || ""
          ).trim(),
          lastViewed: String(
            data.lastViewed || data.lastViewedTime || innerMeta.lastViewed || innerMeta.lastViewedTime || ""
          ).trim(),
        });
      } catch {
        // ignore invalid metadata
      }
    }
  }

  let importedAny = false;

  for (const e of nbEntries) {
    const info = getNotebookRoot(e.entryName);
    if (!info) continue;
    const meta = nbMetaMap.get(info.root) || {
      title: info.nbName,
      createTime: "",
      lastViewed: "",
    };
    const subNorm = info.subPath;
    const lowSub = subNorm.toLowerCase();
    const base = path.posix.basename(subNorm);
    const lowBase = base.toLowerCase();

    // 2) Chat History/*.html (e.g., "Chat History/Chat Session - <id>.html")
    if (lowSub.startsWith("chat history/") && (lowBase.endsWith(".html") || lowBase.endsWith(".htm"))) {
      const htmlText = await e.readText();
      if (/<app-root\b/i.test(htmlText)) continue;
      const bodyIdx = htmlText.search(/<body\b/i);
      const md = htmlFragmentToMarkdown(bodyIdx >= 0 ? htmlText.slice(bodyIdx) : htmlText);
      if (!md) continue;

      // Split by ^(USER|MODEL): markers (tolerating leading whitespace and bold/heading wrappers from HTML)
      const turnRe = /^[ \t]*(?:\*{1,2}|#{1,6}\s*)?(USER|MODEL):(?:\*{1,2})?\s*/gm;
      const markers = Array.from(md.matchAll(turnRe));
      const turns: Array<{ role: "user" | "assistant"; content: string }> = [];
      for (let i = 0; i < markers.length; i += 1) {
        const cur = markers[i];
        const next = markers[i + 1];
        const start = (cur.index ?? 0) + cur[0].length;
        const end = next?.index ?? md.length;
        const content = md.slice(start, end).trim();
        if (!content) continue;
        turns.push({
          role: cur[1].toUpperCase() === "USER" ? "user" : "assistant",
          content,
        });
      }
      if (turns.length === 0) continue;

      // Takeout NotebookLM Chat Session HTML is newest-first -> reverse to chronological USER -> MODEL!
      turns.reverse();

      const ts = meta.lastViewed || meta.createTime || "";
      const messages: MessageInput[] = turns.map((t) => ({
        role: t.role,
        content: t.content,
        created_at: ts,
      }));

      const idMatch = /Chat Session\s*-\s*([^.]+)$/i.exec(path.posix.parse(base).name);
      const sessionId = idMatch ? idMatch[1].trim() : shortHash(e.entryName, 16);

      const res = await storage.upsertConversation({
        platform: "notebooklm",
        account_id: accountId,
        external_id: `notebooklm_chat_${sessionId}`,
        title: `${meta.title} (Chat)`,
        messages,
        source_type: "import",
        created_at: meta.createTime || ts,
        updated_at: ts || meta.createTime,
      });
      bumpSummary(summary, res.status);
      importedAny = true;
      continue;
    }

    // 3) Artifacts/*.md (skip extensionless interactive JS/Angular app-root files!)
    if (lowSub.startsWith("artifacts/")) {
      if (!lowBase.endsWith(".md")) continue;
      const mdText = (await e.readText()).trim();
      if (!mdText || /<app-root\b/i.test(mdText)) continue;
      const stem = path.posix.parse(base).name;
      const ts = meta.lastViewed || meta.createTime || "";
      const res = await storage.upsertConversation({
        platform: "notebooklm",
        account_id: accountId,
        external_id: `notebooklm_artifact_${shortHash(`${info.nbName}/${subNorm}`, 16)}`,
        title: `${meta.title} — ${stem}`,
        messages: [{ role: "assistant", speaker: "NotebookLM", content: mdText, created_at: ts }],
        source_type: "import",
        created_at: meta.createTime || ts,
        updated_at: ts || meta.createTime,
      });
      bumpSummary(summary, res.status);
      importedAny = true;
      continue;
    }

    // 4) Sources/*.html -> role: "other" (NEVER "user" or "assistant", strictly isolated from self_only!)
    if (lowSub.startsWith("sources/") && (lowBase.endsWith(".html") || lowBase.endsWith(".htm"))) {
      const htmlText = await e.readText();
      if (/<app-root\b/i.test(htmlText)) continue;
      const bodyIdx = htmlText.search(/<body\b/i);
      const mdText = htmlFragmentToMarkdown(bodyIdx >= 0 ? htmlText.slice(bodyIdx) : htmlText);
      if (!mdText) continue;

      // Look up sibling source metadata JSON
      const srcDir = path.posix.dirname(e.entryName);
      const stem = path.posix.parse(base).name;
      let srcTitle = stem;
      let srcAddedTs = meta.createTime || "";

      const innerStem = stem.replace(/\.(?:pdf|docx?|pptx?|xlsx?|txt|md|html?)$/i, "");
      const metaCandidates = [
        `${srcDir}/${stem} metadata.json`,
        `${srcDir}/${stem}.metadata.json`,
        `${srcDir}/${base} metadata.json`,
        ...(innerStem && innerStem !== stem
          ? [`${srcDir}/${innerStem} metadata.json`, `${srcDir}/${innerStem}.metadata.json`]
          : []),
      ];
      for (const cand of metaCandidates) {
        const metaEntry = entryMap.get(cand);
        if (metaEntry) {
          try {
            const sMeta = JSON.parse(await metaEntry.readText()) as Record<string, unknown>;
            if (sMeta.title) srcTitle = String(sMeta.title).trim();
            const sInner =
              sMeta.metadata && typeof sMeta.metadata === "object"
                ? (sMeta.metadata as Record<string, unknown>)
                : {};
            const sRev =
              sInner.revisionData && typeof sInner.revisionData === "object"
                ? (sInner.revisionData as Record<string, unknown>)
                : {};
            const rawAdded = sMeta.sourceAddedTimestamp || sInner.sourceAddedTimestamp || sRev.dateAdded;
            if (rawAdded) srcAddedTs = String(rawAdded).trim();
          } catch {
            // ignore
          }
          break;
        }
      }

      const res = await storage.upsertConversation({
        platform: "notebooklm",
        account_id: accountId,
        external_id: `notebooklm_source_${shortHash(`${info.nbName}/${subNorm}`, 16)}`,
        title: `${meta.title} — [Source] ${srcTitle}`,
        messages: [
          {
            role: "other",
            speaker: srcTitle || "Source",
            content: mdText,
            created_at: srcAddedTs,
          },
        ],
        source_type: "import",
        created_at: srcAddedTs,
        updated_at: srcAddedTs,
      });
      bumpSummary(summary, res.status);
      importedAny = true;
    }
  }

  return importedAny;
}

// ==================== 2.7 YouTube CSV & Watch/Search Deduplication ====================

export function decodeYouTubeCommentText(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";

  const extractFromParsed = (val: unknown): string | null => {
    if (Array.isArray(val)) {
      const chunks: string[] = [];
      for (const item of val) {
        if (typeof item === "string") chunks.push(item);
        else if (item && typeof item === "object" && "text" in item) {
          chunks.push(String((item as Record<string, unknown>).text ?? ""));
        }
      }
      return chunks.length > 0 ? chunks.join("") : null;
    }
    if (val && typeof val === "object" && "text" in val) {
      return String((val as Record<string, unknown>).text ?? "");
    }
    return null;
  };

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      const out = extractFromParsed(parsed);
      if (out !== null) return out.trim();
    } catch {
      // YouTube Takeout often exports concatenated JSON objects without outer brackets:
      // {"text":"@user"},{"text":" ok"}
      try {
        const wrapped = JSON.parse(`[${trimmed}]`);
        const out = extractFromParsed(wrapped);
        if (out !== null) return out.trim();
      } catch {
        // Fallback to raw string
      }
    }
  }

  return trimmed;
}

function parseCsvSimple(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.replace(/^\uFEFF/, "").trim());
  return rows.slice(1).map((cols) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] ?? "";
    });
    return obj;
  });
}

function pickCsvCol(row: Record<string, string>, candidates: string[]): string {
  for (const c of candidates) {
    if (row[c] !== undefined && row[c] !== "") return row[c];
  }
  const lowerEntries = Object.entries(row);
  for (const c of candidates) {
    const lc = c.toLowerCase();
    const hit = lowerEntries.find(([k, v]) => k.toLowerCase() === lc && v !== "");
    if (hit) return hit[1];
  }
  return "";
}

function ytMsgDedupId(ts: string, text: string): string {
  // Canonicalize by video ID when present so watch-history.html (which includes channel line)
  // deduplicates cleanly against 我的活動/YouTube/我的活動.html (which may omit channel line).
  const vidMatch =
    /(?:youtube\.com\/(?:watch\?[^)\s]*?\bv=|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/.exec(text);
  const key = vidMatch
    ? `vid:${vidMatch[1]}`
    : (text.split(/\r?\n/)[0] || text).replace(/\s+/g, " ").trim().toLowerCase();
  const h = crypto.createHash("sha1").update(`${ts}|${key}`, "utf8").digest("hex").slice(0, 16);
  return `yt_${h}`;
}

export async function importYouTubeFromTakeout(
  storage: ArchiveStorage,
  entries: ZipStreamEntry[],
  accountId: string,
  summary: TakeoutSummarySink
): Promise<boolean> {
  const ytEntries = entries.filter((e) => {
    const low = e.entryName.toLowerCase();
    return low.includes("youtube") && (low.endsWith(".csv") || low.endsWith(".html") || low.endsWith(".htm"));
  });
  if (ytEntries.length === 0) return false;

  // 1) Read channel name from 頻道/頻道.csv or channels/channels.csv
  let selfSpeaker = "Me";
  for (const e of ytEntries) {
    const low = e.entryName.toLowerCase();
    if (low.endsWith(".csv") && (low.includes("/頻道/") || low.includes("/channels/"))) {
      try {
        const rows = parseCsvSimple(await e.readText());
        if (rows.length > 0) {
          const name = pickCsvCol(rows[0], [
            "頻道名稱 (原始)",
            "頻道標題",
            "Channel name (original)",
            "Channel title (original)",
            "Channel title",
            "Title",
            "名稱",
            "Channel Name",
          ]).trim();
          if (name) {
            selfSpeaker = name;
            break;
          }
        }
      } catch {
        // ignore
      }
    }
  }

  let importedAny = false;

  // 2) CSVs: comments, live chat, video uploads (all role: "user")
  const commentsByMonth = new Map<string, MessageInput[]>();
  const liveChatMsgs: MessageInput[] = [];
  const uploadMsgs: MessageInput[] = [];

  for (const e of ytEntries) {
    const low = e.entryName.toLowerCase();
    if (!low.endsWith(".csv")) continue;

    if (low.includes("comments/") || low.includes("留言/") || low.endsWith("/comments.csv") || low.endsWith("/留言.csv")) {
      const rows = parseCsvSimple(await e.readText());
      for (const r of rows) {
        const rawText = pickCsvCol(r, ["留言文字", "Comment text", "Text", "內容"]);
        const text = decodeYouTubeCommentText(rawText);
        if (!text) continue;
        const tsRaw = pickCsvCol(r, [
          "留言建立時間戳記",
          "建立時間戳記",
          "Comment create timestamp",
          "Timestamp",
          "時間戳記",
        ]);
        const ts = parseTakeoutTs(tsRaw) || (tsRaw ? toTaipeiIso(tsRaw) || tsRaw : "");
        const videoId = pickCsvCol(r, ["影片 ID", "Video ID"]).trim();
        const commentId = pickCsvCol(r, ["留言 ID", "Comment ID"]).trim();
        const content = videoId ? `${text}\n(https://www.youtube.com/watch?v=${videoId})` : text;
        const month = ts ? (toTaipeiDate(ts) || ts.slice(0, 10)).slice(0, 7) : "undated";
        const list = commentsByMonth.get(month) || [];
        list.push({
          role: "user",
          speaker: selfSpeaker,
          content,
          created_at: ts,
          platform_msg_id: commentId || undefined,
        });
        commentsByMonth.set(month, list);
      }
    } else if (
      low.includes("聊天室/") ||
      low.includes("live chat") ||
      low.endsWith("/聊天室.csv") ||
      low.endsWith("/live_chat.csv") ||
      low.endsWith("/live chats.csv")
    ) {
      const rows = parseCsvSimple(await e.readText());
      for (const r of rows) {
        const rawText = pickCsvCol(r, ["聊天室留言文字", "Live chat message", "Message text", "留言文字", "Text"]);
        const text = decodeYouTubeCommentText(rawText);
        if (!text) continue;
        const tsRaw = pickCsvCol(r, ["聊天室建立時間戳記", "Live chat create timestamp", "Timestamp", "時間戳記"]);
        const ts = parseTakeoutTs(tsRaw) || (tsRaw ? toTaipeiIso(tsRaw) || tsRaw : "");
        const videoId = pickCsvCol(r, ["影片 ID", "Video ID"]).trim();
        const msgId = pickCsvCol(r, ["聊天室 ID", "Live chat ID"]).trim();
        const content = videoId ? `${text}\n(https://www.youtube.com/watch?v=${videoId})` : text;
        liveChatMsgs.push({
          role: "user",
          speaker: selfSpeaker,
          content,
          created_at: ts,
          platform_msg_id: msgId || undefined,
        });
      }
    } else if (
      low.includes("影片中繼資料/") ||
      low.includes("video metadata/") ||
      low.endsWith("/影片.csv") ||
      low.endsWith("/videos.csv")
    ) {
      const rows = parseCsvSimple(await e.readText());
      for (const r of rows) {
        const title = pickCsvCol(r, [
          "影片標題 (原版)",
          "影片標題 (原始)",
          "Video title (original)",
          "影片標題",
          "Video title",
          "Title",
        ]).trim();
        const desc = pickCsvCol(r, [
          "影片說明 (原文)",
          "影片說明 (原始)",
          "Video description (original)",
          "影片說明",
          "Video description",
          "Description",
        ]).trim();
        if (!title && !desc) continue;
        const tsRaw = pickCsvCol(r, ["影片建立時間戳記", "Video create timestamp", "影片發布時間戳記", "Timestamp"]);
        const ts = parseTakeoutTs(tsRaw) || (tsRaw ? toTaipeiIso(tsRaw) || tsRaw : "");
        const videoId = pickCsvCol(r, ["影片 ID", "Video ID"]).trim();
        const parts = [title ? `**${title}**` : "", desc, videoId ? `https://www.youtube.com/watch?v=${videoId}` : ""].filter(Boolean);
        uploadMsgs.push({
          role: "user",
          speaker: selfSpeaker,
          content: parts.join("\n\n"),
          created_at: ts,
          platform_msg_id: videoId ? `yt_upload_${videoId}` : undefined,
        });
      }
    }
  }

  let commentMonthIdx = 0;
  for (const [month, msgs] of commentsByMonth.entries()) {
    if (commentMonthIdx > 0 && commentMonthIdx % 25 === 0) await yieldEventLoop();
    commentMonthIdx += 1;
    if (msgs.length === 0) continue;
    msgs.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
    const firstTs = msgs.find((m) => m.created_at)?.created_at || "";
    const lastTs = [...msgs].reverse().find((m) => m.created_at)?.created_at || firstTs;
    const res = await storage.upsertConversation({
      platform: "youtube",
      account_id: accountId,
      external_id: month === "undated" ? "yt_comments" : `yt_comments_${month}`,
      title: month === "undated" ? "YouTube 留言紀錄" : `YouTube 留言紀錄 (${month})`,
      messages: msgs,
      source_type: "import",
      created_at: firstTs,
      updated_at: lastTs,
    });
    bumpSummary(summary, res.status);
    importedAny = true;
  }

  if (liveChatMsgs.length > 0) {
    liveChatMsgs.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
    const firstTs = liveChatMsgs.find((m) => m.created_at)?.created_at || "";
    const lastTs = [...liveChatMsgs].reverse().find((m) => m.created_at)?.created_at || firstTs;
    const res = await storage.upsertConversation({
      platform: "youtube",
      account_id: accountId,
      external_id: "yt_livechat",
      title: "YouTube 直播聊天室紀錄",
      messages: liveChatMsgs,
      source_type: "import",
      created_at: firstTs,
      updated_at: lastTs,
    });
    bumpSummary(summary, res.status);
    importedAny = true;
  }

  if (uploadMsgs.length > 0) {
    uploadMsgs.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
    const firstTs = uploadMsgs.find((m) => m.created_at)?.created_at || "";
    const lastTs = [...uploadMsgs].reverse().find((m) => m.created_at)?.created_at || firstTs;
    const res = await storage.upsertConversation({
      platform: "youtube",
      account_id: accountId,
      external_id: "yt_uploads",
      title: "YouTube 上傳影片紀錄",
      messages: uploadMsgs,
      source_type: "import",
      created_at: firstTs,
      updated_at: lastTs,
    });
    bumpSummary(summary, res.status);
    importedAny = true;
  }

  // 3) Watch & Search HTML deduplication across watch-history.html, search-history.html, and 我的活動/YouTube/我的活動.html
  const watchByDay = new Map<string, MessageInput[]>();
  const searchByDay = new Map<string, MessageInput[]>();
  const seenWatchIds = new Set<string>();
  const seenSearchIds = new Set<string>();

  // Sort so dedicated watch-history.html / search-history.html run BEFORE 我的活動/YouTube (preserving channel name)
  const ytHtmlEntries = ytEntries
    .filter((e) => {
      const low = e.entryName.toLowerCase();
      return (
        (low.endsWith(".html") || low.endsWith(".htm")) &&
        (low.includes("watch-history") ||
          low.includes("search-history") ||
          low.includes("觀看記錄") ||
          low.includes("搜尋記錄") ||
          low.includes("我的活動") ||
          low.includes("my activity"))
      );
    })
    .sort((a, b) => {
      const aAct = /我的活動|my activity/i.test(a.entryName) ? 1 : 0;
      const bAct = /我的活動|my activity/i.test(b.entryName) ? 1 : 0;
      return aAct - bAct;
    });

  for (const e of ytHtmlEntries) {
    const low = e.entryName.toLowerCase();

    const htmlText = await e.readText();
    const cells = splitTakeoutOuterCells(htmlText);
    for (let cellIdx = 0; cellIdx < cells.length; cellIdx += 1) {
      if (cellIdx > 0 && cellIdx % 200 === 0) await yieldEventLoop();
      const cell = cells[cellIdx];
      const tsInfo = extractTimestampMatchInHtml(cell.leftHtml);
      const ts = tsInfo.ts;
      const beforeTs = tsInfo.matchIndex >= 0 ? cell.leftHtml.slice(0, tsInfo.matchIndex) : cell.leftHtml;
      const md = htmlFragmentToMarkdown(beforeTs).trim();
      if (!md) continue;

      const isWatched = /^(?:Watched|Viewed|已觀看)/i.test(md);
      const isSearch =
        !isWatched &&
        (/^(?:Searched for|已搜尋)/i.test(md) || low.includes("search-history") || low.includes("搜尋記錄"));
      const day = ts ? toTaipeiDate(ts) || "undated" : "undated";
      const msgId = ytMsgDedupId(ts, md);

      if (isSearch) {
        if (seenSearchIds.has(msgId)) continue;
        seenSearchIds.add(msgId);
        const list = searchByDay.get(day) || [];
        list.push({
          role: "activity",
          speaker: "YouTube",
          content: md,
          created_at: ts,
          platform_msg_id: msgId,
        });
        searchByDay.set(day, list);
      } else {
        if (seenWatchIds.has(msgId)) continue;
        seenWatchIds.add(msgId);
        const list = watchByDay.get(day) || [];
        list.push({
          role: "activity",
          speaker: "YouTube",
          content: md,
          created_at: ts,
          platform_msg_id: msgId,
        });
        watchByDay.set(day, list);
      }
    }
  }

  let watchDayIdx = 0;
  for (const [day, msgs] of watchByDay.entries()) {
    if (watchDayIdx > 0 && watchDayIdx % 25 === 0) await yieldEventLoop();
    watchDayIdx += 1;
    msgs.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
    const firstTs = msgs.find((m) => m.created_at)?.created_at || "";
    const lastTs = [...msgs].reverse().find((m) => m.created_at)?.created_at || firstTs;
    const res = await storage.upsertConversation({
      platform: "youtube",
      account_id: accountId,
      external_id: `yt_watch_${day}`,
      title: `YouTube 觀看紀錄 (${day})`,
      messages: msgs,
      source_type: "import",
      created_at: firstTs,
      updated_at: lastTs,
    });
    bumpSummary(summary, res.status);
    importedAny = true;
  }

  let searchDayIdx = 0;
  for (const [day, msgs] of searchByDay.entries()) {
    if (searchDayIdx > 0 && searchDayIdx % 25 === 0) await yieldEventLoop();
    searchDayIdx += 1;
    msgs.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
    const firstTs = msgs.find((m) => m.created_at)?.created_at || "";
    const lastTs = [...msgs].reverse().find((m) => m.created_at)?.created_at || firstTs;
    const res = await storage.upsertConversation({
      platform: "youtube",
      account_id: accountId,
      external_id: `yt_search_${day}`,
      title: `YouTube 搜尋紀錄 (${day})`,
      messages: msgs,
      source_type: "import",
      created_at: firstTs,
      updated_at: lastTs,
    });
    bumpSummary(summary, res.status);
    importedAny = true;
  }

  return importedAny;
}

// ==================== 2.8 Chrome Bookmarks + Generic My Activity Services ====================

export async function importChromeBookmarksHtml(
  storage: ArchiveStorage,
  htmlText: string,
  accountId: string,
  summary: TakeoutSummarySink
): Promise<boolean> {
  const messages: MessageInput[] = [];
  const seenUrls = new Set<string>();

  for (const m of htmlText.matchAll(/<a\b([^>]+)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1] || "";
    const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(attrs);
    if (!hrefMatch) continue;
    const href = decodeHtmlEntities(hrefMatch[1]).trim();
    if (!href || !/^https?:\/\//i.test(href) || seenUrls.has(href)) continue;
    seenUrls.add(href);

    const addDateMatch = /\badd_date=["'](\d+)["']/i.exec(attrs);
    let ts = "";
    if (addDateMatch) {
      const sec = Number(addDateMatch[1]);
      if (Number.isFinite(sec) && sec > 0) {
        const ms = sec > 1e12 ? sec : sec * 1000;
        ts = toTaipeiIso(new Date(ms).toISOString());
      }
    }
    const label = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, "")).trim();
    messages.push({
      role: "activity",
      speaker: "Chrome",
      content: label ? `[${label}](${href})` : href,
      created_at: ts,
    });
  }

  if (messages.length === 0) return false;
  messages.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
  const firstTs = messages.find((m) => m.created_at)?.created_at || "";
  const lastTs = [...messages].reverse().find((m) => m.created_at)?.created_at || firstTs;

  const res = await storage.upsertConversation({
    platform: "chrome",
    account_id: accountId,
    external_id: "chrome_bookmarks",
    title: "Chrome 書籤",
    messages,
    source_type: "import",
    created_at: firstTs,
    updated_at: lastTs,
  });
  bumpSummary(summary, res.status);
  return true;
}

function mapMyActivityServicePlatform(serviceName: string): string {
  const low = serviceName.toLowerCase();
  if (low === "search" || low.includes("google 搜尋") || low === "image search" || low === "video search") {
    return "google_search";
  }
  if (low.includes("lens") || low.includes("智慧鏡頭")) {
    return "google_lens";
  }
  if (low === "maps" || low.includes("地圖")) {
    return "google_maps";
  }
  if (low.includes("play store") || low.includes("play 商店") || low.includes("google play")) {
    return "google_play";
  }
  if (
    low.includes("assistant") ||
    low.includes("助理") ||
    low.includes("voice match") ||
    low.includes("song search")
  ) {
    return "google_assistant";
  }
  if (low === "chrome") return "chrome";
  if (low === "youtube") return "youtube";
  return "google_activity";
}

export async function importGenericMyActivityHtml(
  storage: ArchiveStorage,
  htmlText: string,
  sourcePath: string,
  serviceName: string,
  accountId: string,
  summary: TakeoutSummarySink,
  entryMap?: Map<string, ZipStreamEntry>,
  dirIndex?: Map<string, DirFileIndex>
): Promise<string | null> {
  const cells = splitTakeoutOuterCells(htmlText);
  if (cells.length === 0) return null;

  const baseDir = path.posix.dirname(sourcePath.replace(/\\/g, "/"));
  const platform = mapMyActivityServicePlatform(serviceName);
  const serviceLow = serviceName.toLowerCase();
  const isAssistant = serviceLow.includes("assistant") || serviceLow.includes("助理");
  const attachMedia =
    isAssistant ||
    serviceLow.includes("lens") ||
    serviceLow.includes("智慧鏡頭") ||
    serviceLow.includes("song search") ||
    serviceLow.includes("voice match");

  const byDay = new Map<string, MessageInput[]>();

  let processedCells = 0;
  for (let idx = cells.length - 1; idx >= 0; idx -= 1) {
    if (processedCells > 0 && processedCells % 200 === 0) await yieldEventLoop();
    processedCells += 1;
    const cell = cells[idx];
    const tsInfo = extractTimestampMatchInHtml(cell.leftHtml);
    const ts = tsInfo.ts;
    const beforeTs = tsInfo.matchIndex >= 0 ? cell.leftHtml.slice(0, tsInfo.matchIndex) : cell.leftHtml;
    const md = htmlFragmentToMarkdown(beforeTs).trim();
    if (!md) continue;

    const mdHead = md.replace(/\u00a0/g, " ");
    const isAssistantSaid = isAssistant && /^(?:Said(?=\s|$)|說了)/i.test(mdHead);
    const role = isAssistantSaid ? "user" : "activity";
    const speaker = isAssistantSaid ? "Me" : serviceName;

    const attachments: AttachmentInput[] = [];
    if (attachMedia) {
      const seenKeys = new Set<string>();
      for (const ref of [...extractMediaRefsFromHtml(cell.rightHtml), ...extractMediaRefsFromHtml(cell.leftHtml)]) {
        const resolved = await resolveTakeoutRef(ref.url, baseDir, entryMap, dirIndex, ref.label);
        if (resolved && resolved.kind === "media" && !seenKeys.has(resolved.key)) {
          seenKeys.add(resolved.key);
          attachments.push(resolved.attachment);
        }
      }
    }

    const day = ts ? toTaipeiDate(ts) || "undated" : "undated";
    const list = byDay.get(day) || [];
    list.push({
      role,
      speaker,
      content: md,
      created_at: ts,
      attachments: attachments.length > 0 ? attachments : undefined,
    });
    byDay.set(day, list);
  }

  let importedAny = false;
  const serviceSlug = serviceName
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_")
    .replace(/^_+|_+$/g, "") || "activity";

  let dayIdx = 0;
  for (const [day, msgs] of byDay.entries()) {
    if (dayIdx > 0 && dayIdx % 25 === 0) await yieldEventLoop();
    dayIdx += 1;
    if (msgs.length === 0) continue;
    msgs.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
    const firstTs = msgs.find((m) => m.created_at)?.created_at || "";
    const lastTs = [...msgs].reverse().find((m) => m.created_at)?.created_at || firstTs;
    const res = await storage.upsertConversation({
      platform,
      account_id: accountId,
      external_id: `takeout_${serviceSlug}_${day}`,
      title: `${serviceName} (${day})`,
      messages: msgs,
      source_type: "import",
      created_at: firstTs,
      updated_at: lastTs,
    });
    bumpSummary(summary, res.status);
    importedAny = true;
  }

  return importedAny ? platform : null;
}

/**
 * Dispatches a single uploaded or ZIP-extracted Takeout HTML file to the right specialized parser.
 */
export async function importSingleTakeoutHtml(
  storage: ArchiveStorage,
  htmlText: string,
  sourcePath: string,
  accountId: string,
  summary: TakeoutSummarySink,
  entryMap?: Map<string, ZipStreamEntry>,
  dirIndex?: Map<string, DirFileIndex>
): Promise<string | null> {
  const normPath = sourcePath.replace(/\\/g, "/");
  const lowPath = normPath.toLowerCase();

  // Chrome Bookmarks HTML
  if (
    lowPath.endsWith("書籤.html") ||
    lowPath.endsWith("bookmarks.html") ||
    /<!DOCTYPE NETSCAPE-Bookmark-file-1>/i.test(htmlText.slice(0, 500))
  ) {
    const ok = await importChromeBookmarksHtml(storage, htmlText, accountId, summary);
    return ok ? "chrome" : null;
  }

  if (!htmlText.includes("outer-cell")) return null;

  if (lowPath.includes("ai mode") || lowPath.includes("ai 模式") || lowPath.includes("ai_mode")) {
    const ok = await importAiModeHtml(storage, htmlText, normPath, accountId, summary, entryMap, dirIndex);
    return ok ? "google_ai" : null;
  }

  if (lowPath.includes("gemini")) {
    const ok = await importGeminiAppsHtml(storage, htmlText, normPath, accountId, summary, entryMap, dirIndex);
    return ok ? "gemini" : null;
  }

  // Extract service folder name from "我的活動/<service>/我的活動.html" or "My Activity/<service>/MyActivity.html"
  const svcMatch = /(?:我的活動|my activity)\/([^/]+)\//i.exec(normPath);
  const serviceName = svcMatch ? svcMatch[1] : path.posix.basename(path.posix.dirname(normPath)) || "Google Activity";
  return await importGenericMyActivityHtml(
    storage,
    htmlText,
    normPath,
    serviceName,
    accountId,
    summary,
    entryMap,
    dirIndex
  );
}

/**
 * 2.8: Dedicated Google Takeout ZIP orchestrator.
 * Strictly whitelists JSON/HTML/CSV/TXT paths to avoid re-reading 80+ MB Chrome history JSON,
 * skips unrelated Canvas HTMLs/videos/settings JSONs, and deduplicates Chrome & YouTube across folders.
 */
export async function importGoogleTakeoutZip(
  storage: ArchiveStorage,
  entries: ZipStreamEntry[],
  entryMap: Map<string, ZipStreamEntry>,
  accountId: string,
  summary: TakeoutSummarySink,
  detectedSet: Set<string>,
  handlers: {
    importChromeHistoryJson: (
      storage: ArchiveStorage,
      data: { "Browser History": Array<Record<string, unknown>> },
      accountId: string,
      summary: TakeoutSummarySink
    ) => Promise<void>;
    importGeminiTakeoutJson: (
      storage: ArchiveStorage,
      items: unknown[],
      accountId: string,
      summary: TakeoutSummarySink
    ) => Promise<void>;
    importCalendarIcs?: (
      storage: ArchiveStorage,
      icsText: string,
      filename: string,
      accountId: string,
      summary: TakeoutSummarySink
    ) => Promise<boolean>;
  }
): Promise<void> {
  const dirIndex = buildDirIndex(entries);

  // 1) Chrome History JSON (whitelisted, read ONCE) & Chrome Bookmarks HTML
  let hasChromeHistoryJson = false;
  for (const e of entries) {
    const low = e.entryName.toLowerCase();
    const base = path.posix.basename(low);
    if (base.startsWith(".")) continue;
    if (
      low.includes("/chrome/") &&
      (base === "歷史記錄.json" || base === "browserhistory.json" || base === "history.json")
    ) {
      try {
        const data = JSON.parse(await e.readText()) as Record<string, unknown>;
        if (data && Array.isArray(data["Browser History"])) {
          await handlers.importChromeHistoryJson(
            storage,
            data as { "Browser History": Array<Record<string, unknown>> },
            accountId,
            summary
          );
          detectedSet.add("chrome");
          hasChromeHistoryJson = true;
        }
      } catch {
        // ignore invalid JSON
      }
    } else if (low.includes("/chrome/") && (base === "書籤.html" || base === "bookmarks.html")) {
      const ok = await importChromeBookmarksHtml(storage, await e.readText(), accountId, summary);
      if (ok) detectedSet.add("chrome");
    }
  }

  // 2) NotebookLM (Chat History, Artifacts/*.md, Sources/*.html)
  const nbOk = await importNotebookLmFromZip(storage, entries, entryMap, accountId, summary);
  if (nbOk) detectedSet.add("notebooklm");

  // 3) Gemini in Workspace/Conversation History/*.txt
  for (const e of entries) {
    const low = e.entryName.toLowerCase();
    if (low.includes("gemini in workspace/conversation history/") && low.endsWith(".txt")) {
      const parsed = tryParseGeminiWorkspaceTxt(await e.readText());
      if (parsed) {
        const ok = await importGeminiWorkspaceTxt(
          storage,
          parsed,
          e.entryName,
          accountId,
          summary,
          entryMap,
          dirIndex
        );
        if (ok) detectedSet.add("gemini");
      }
    }
  }

  // 4) YouTube CSVs + Watch/Search HTML + 我的活動/YouTube (unified & deduplicated)
  const ytOk = await importYouTubeFromTakeout(storage, entries, accountId, summary);
  if (ytOk) detectedSet.add("youtube");

  // 4b) Google Calendar (.ics)
  if (handlers.importCalendarIcs) {
    for (const e of entries) {
      const low = e.entryName.toLowerCase();
      const base = path.posix.basename(low);
      if (base.startsWith(".") || !low.endsWith(".ics")) continue;
      try {
        const icsText = await e.readText();
        const ok = await handlers.importCalendarIcs(storage, icsText, path.posix.basename(e.entryName), accountId, summary);
        if (ok) detectedSet.add("calendar");
      } catch {
        // ignore invalid .ics
      }
    }
  }

  // 5) My Activity HTML & whitelisted Activity/Gemini JSONs
  let activityEntryIdx = 0;
  for (const e of entries) {
    if (activityEntryIdx > 0 && activityEntryIdx % 25 === 0) await yieldEventLoop();
    activityEntryIdx += 1;
    const norm = e.entryName.replace(/\\/g, "/");
    const low = norm.toLowerCase();
    const base = path.posix.basename(low);
    if (base.startsWith(".")) continue;

    // Whitelisted My Activity HTML: only "我的活動/<service>/我的活動.html" or "My Activity/<service>/MyActivity.html"
    // (automatically ignores Gemini Canvas HTML attachments like Chemical_Game-*.html!)
    const activityHtmlMatch = /(?:^|\/)(?:我的活動|my activity)\/([^/]+)\/(?:我的活動|myactivity)\.html?$/i.exec(norm);
    if (activityHtmlMatch) {
      const serviceName = activityHtmlMatch[1];
      const svcLow = serviceName.toLowerCase();

      // Skip YouTube (already deduplicated in step 4)
      if (svcLow === "youtube") continue;
      // Skip My Activity/Chrome if Chrome/歷史記錄.json was already imported
      if (svcLow === "chrome" && hasChromeHistoryJson) continue;

      const htmlText = await e.readText();
      if (svcLow.includes("gemini")) {
        const ok = await importGeminiAppsHtml(storage, htmlText, norm, accountId, summary, entryMap, dirIndex);
        if (ok) detectedSet.add("gemini");
      } else if (svcLow.includes("ai mode") || svcLow.includes("ai 模式") || svcLow.includes("ai_mode")) {
        const ok = await importAiModeHtml(storage, htmlText, norm, accountId, summary, entryMap, dirIndex);
        if (ok) detectedSet.add("google_ai");
      } else {
        const plat = await importGenericMyActivityHtml(
          storage,
          htmlText,
          norm,
          serviceName,
          accountId,
          summary,
          entryMap,
          dirIndex
        );
        if (plat) detectedSet.add(plat);
      }
      continue;
    }

    // Whitelisted Gemini Activity JSON (if user exported My Activity as JSON instead of HTML)
    if (
      low.endsWith(".json") &&
      (base.includes("activity") || base.includes("我的活動") || base.includes("gemini")) &&
      !low.includes("/chrome/") &&
      !low.includes("/notebooklm/")
    ) {
      try {
        const data = JSON.parse(await e.readText());
        if (Array.isArray(data) && data.length > 0 && typeof data[0] === "object" && data[0] !== null) {
          const first = data[0] as Record<string, unknown>;
          const isGeminiJson =
            String(first.header || "").includes("Gemini") ||
            (Array.isArray(first.products) && first.products.some((p) => String(p).includes("Gemini")));
          if (isGeminiJson) {
            await handlers.importGeminiTakeoutJson(storage, data, accountId, summary);
            detectedSet.add("gemini");
          }
        }
      } catch {
        // ignore non-activity JSON
      }
    }
  }
}
