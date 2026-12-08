/**
 * U1: Pure full-text shard search core shared by both unit tests (direct import)
 * and `offline_viewer.html` (embedded via `getViewerSearchCoreSource()`).
 *
 * Strategy:
 * - Zero external dependencies; plain ES2020 JavaScript compatible in any browser.
 * - Splits query into whitespace-separated terms (all terms must match within a message or conversation).
 * - CJK handling: follows FTS5 conventions — 1-2 char CJK terms and 3+ char terms both perform
 *   exact case-insensitive substring scans across message text, returning matched message indices
 *   and highlighted context snippets.
 */

export interface ViewerShardMessage {
  idx: number;
  role: string;
  speaker: string;
  created_at: string;
  text: string;
}

export interface ViewerShardEntry {
  id: number;
  folder_relpath: string;
  title: string;
  platform: string;
  account_id: string;
  date: string;
  messages: ViewerShardMessage[];
}

export interface ViewerShardFile {
  schema_version: number;
  shard_id: string;
  year: string;
  month?: string;
  entries: ViewerShardEntry[];
}

export interface ViewerSearchHitMessage {
  idx: number;
  role: string;
  speaker: string;
  created_at: string;
  snippet: string;
}

export interface ViewerSearchMatch {
  id: number;
  folder_relpath: string;
  title: string;
  platform: string;
  account_id: string;
  date: string;
  matched_messages: ViewerSearchHitMessage[];
  total_message_hits: number;
}

export function searchViewerShardEntries(
  entries: ViewerShardEntry[],
  rawQuery: string,
  options?: { maxMatchesPerConv?: number; snippetRadius?: number }
): ViewerSearchMatch[] {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];

  const maxPerConv = Math.max(1, (options && options.maxMatchesPerConv) || 5);
  const radius = Math.max(20, (options && options.snippetRadius) || 60);
  const results: ViewerSearchMatch[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || !Array.isArray(entry.messages)) continue;
    const matchedMessages: ViewerSearchHitMessage[] = [];
    let totalHits = 0;

    for (let j = 0; j < entry.messages.length; j += 1) {
      const msg = entry.messages[j];
      const text = String((msg && msg.text) || "");
      if (!text) continue;
      const lower = text.toLowerCase();
      let allFound = true;
      let firstPos = -1;
      for (let t = 0; t < terms.length; t += 1) {
        const pos = lower.indexOf(terms[t]);
        if (pos === -1) {
          allFound = false;
          break;
        }
        if (firstPos === -1 || pos < firstPos) firstPos = pos;
      }
      if (!allFound) continue;
      totalHits += 1;
      if (matchedMessages.length < maxPerConv) {
        const start = Math.max(0, firstPos - radius);
        const end = Math.min(text.length, firstPos + terms[0].length + radius);
        const prefix = start > 0 ? "..." : "";
        const suffix = end < text.length ? "..." : "";
        const snippet = prefix + text.slice(start, end).replace(/\s+/g, " ") + suffix;
        matchedMessages.push({
          idx: typeof msg.idx === "number" ? msg.idx : j,
          role: String(msg.role || ""),
          speaker: String(msg.speaker || ""),
          created_at: String(msg.created_at || ""),
          snippet,
        });
      }
    }

    if (totalHits > 0) {
      results.push({
        id: entry.id,
        folder_relpath: entry.folder_relpath,
        title: entry.title,
        platform: entry.platform,
        account_id: entry.account_id,
        date: entry.date,
        matched_messages: matchedMessages,
        total_message_hits: totalHits,
      });
    }
  }

  return results;
}

/**
 * Returns the exact pure-JS source of `searchViewerShardEntries` for embedding inside
 * `offline_viewer.html`, ensuring the browser viewer runs the exact same tested algorithm.
 */
export function getViewerSearchCoreSource(): string {
  return `
function searchViewerShardEntries(entries, rawQuery, options) {
  var q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return [];
  var terms = q.split(/\\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  var maxPerConv = Math.max(1, (options && options.maxMatchesPerConv) || 5);
  var radius = Math.max(20, (options && options.snippetRadius) || 60);
  var results = [];
  for (var i = 0; i < entries.length; i += 1) {
    var entry = entries[i];
    if (!entry || !Array.isArray(entry.messages)) continue;
    var matchedMessages = [];
    var totalHits = 0;
    for (var j = 0; j < entry.messages.length; j += 1) {
      var msg = entry.messages[j];
      var text = String((msg && msg.text) || "");
      if (!text) continue;
      var lower = text.toLowerCase();
      var allFound = true;
      var firstPos = -1;
      for (var t = 0; t < terms.length; t += 1) {
        var pos = lower.indexOf(terms[t]);
        if (pos === -1) { allFound = false; break; }
        if (firstPos === -1 || pos < firstPos) firstPos = pos;
      }
      if (!allFound) continue;
      totalHits += 1;
      if (matchedMessages.length < maxPerConv) {
        var start = Math.max(0, firstPos - radius);
        var end = Math.min(text.length, firstPos + terms[0].length + radius);
        var prefix = start > 0 ? "..." : "";
        var suffix = end < text.length ? "..." : "";
        var snippet = prefix + text.slice(start, end).replace(/\\s+/g, " ") + suffix;
        matchedMessages.push({
          idx: typeof msg.idx === "number" ? msg.idx : j,
          role: String(msg.role || ""),
          speaker: String(msg.speaker || ""),
          created_at: String(msg.created_at || ""),
          snippet: snippet
        });
      }
    }
    if (totalHits > 0) {
      results.push({
        id: entry.id,
        folder_relpath: entry.folder_relpath,
        title: entry.title,
        platform: entry.platform,
        account_id: entry.account_id,
        date: entry.date,
        matched_messages: matchedMessages,
        total_message_hits: totalHits
      });
    }
  }
  return results;
}
`.trim();
}
