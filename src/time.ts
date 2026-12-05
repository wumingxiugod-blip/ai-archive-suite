/**
 * Pure Asia/Taipei (UTC+8, no DST) date & time utilities.
 * All archival day-boundary slicing MUST use Asia/Taipei, never UTC.
 */

export const TAIPEI_TIMEZONE = "Asia/Taipei";
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const taipeiDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TAIPEI_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const taipeiTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TAIPEI_TIMEZONE,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function isValidDateString(value: string | undefined | null): value is string {
  if (!value || typeof value !== "string") return false;
  if (!DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function parseTimestampMs(iso: string | undefined | null): number | null {
  if (!iso || typeof iso !== "string") return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  // Handle plain YYYY-MM-DD as Taipei midnight
  if (DATE_RE.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T00:00:00+08:00`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function toTaipeiDate(iso: string | undefined | null): string {
  const ms = parseTimestampMs(iso);
  if (ms === null) return "";
  return taipeiDateFormatter.format(new Date(ms));
}

export function toTaipeiTime(iso: string | undefined | null): string {
  const ms = parseTimestampMs(iso);
  if (ms === null) return "";
  return taipeiTimeFormatter.format(new Date(ms));
}

export function toTaipeiIso(iso: string | undefined | null): string {
  const ms = parseTimestampMs(iso);
  if (ms === null) return "";
  const shifted = new Date(ms + TAIPEI_OFFSET_MS);
  const yyyy = String(shifted.getUTCFullYear()).padStart(4, "0");
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
  const ss = String(shifted.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+08:00`;
}

export function todayTaipei(now: Date = new Date()): string {
  return taipeiDateFormatter.format(now);
}

/**
 * Converts a Taipei calendar date (YYYY-MM-DD) into exact UTC ISO & millisecond bounds.
 * Because Asia/Taipei is fixed at UTC+8 with no daylight saving time:
 * 2025-03-10 00:00:00+08:00 === 2025-03-09T16:00:00.000Z
 * 2025-03-10 23:59:59.999+08:00 === 2025-03-10T15:59:59.999Z
 */
export function taipeiDayBounds(dateStr: string): {
  startMs: number;
  endMs: number;
  startUtc: string;
  endUtc: string;
} {
  if (!isValidDateString(dateStr)) {
    throw new Error(`Invalid Taipei date string: ${dateStr}`);
  }
  const startMs = Date.parse(`${dateStr}T00:00:00.000+08:00`);
  const endMs = Date.parse(`${dateStr}T23:59:59.999+08:00`);
  return {
    startMs,
    endMs,
    startUtc: new Date(startMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
    endUtc: new Date(endMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

export function taipeiRangeBounds(
  startDate?: string,
  endDate?: string
): { startMs: number | null; endMs: number | null } {
  const startMs = startDate && isValidDateString(startDate) ? taipeiDayBounds(startDate).startMs : null;
  const endMs = endDate && isValidDateString(endDate) ? taipeiDayBounds(endDate).endMs : null;
  return { startMs, endMs };
}

export function isTimestampInTaipeiRange(
  iso: string | undefined | null,
  startDate?: string,
  endDate?: string
): boolean {
  if (!startDate && !endDate) return true;
  const ms = parseTimestampMs(iso);
  if (ms === null) return false;
  const { startMs, endMs } = taipeiRangeBounds(startDate, endDate);
  if (startMs !== null && ms < startMs) return false;
  if (endMs !== null && ms > endMs) return false;
  return true;
}
