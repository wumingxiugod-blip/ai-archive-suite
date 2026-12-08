import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ARCHIVE_SCHEMA_VERSION } from "./schema_doc.ts";

export const USER_METADATA_DIR_NAME = "_user_metadata";
export const LIFE_STAGES_FILENAME = "life_stages.json";
export const PEOPLE_FILENAME = "people.json";

export interface PersistedLifeStage {
  id: number;
  name: string;
  start_date: string;
  end_date: string;
  color: string;
  note: string;
  created_at: string;
}

export interface PersistedPersonAlias {
  id?: number;
  platform: string;
  speaker_name: string;
}

export interface PersistedPerson {
  id: number;
  display_name: string;
  note: string;
  is_self: boolean;
  created_at: string;
  updated_at: string;
  aliases: PersistedPersonAlias[];
}

export interface LifeStagesMetadataFile {
  schema_version: number;
  updated_at: string;
  life_stages: PersistedLifeStage[];
}

export interface PeopleMetadataFile {
  schema_version: number;
  updated_at: string;
  people: PersistedPerson[];
}

export function getUserMetadataDir(archiveDir: string): string {
  return path.join(path.resolve(archiveDir), USER_METADATA_DIR_NAME);
}

export function getLifeStagesMetadataPath(archiveDir: string): string {
  return path.join(getUserMetadataDir(archiveDir), LIFE_STAGES_FILENAME);
}

export function getPeopleMetadataPath(archiveDir: string): string {
  return path.join(getUserMetadataDir(archiveDir), PEOPLE_FILENAME);
}

export function writeJsonAtomic(targetPath: string, payload: unknown): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function writeLifeStagesMetadataFile(
  archiveDir: string,
  items: PersistedLifeStage[],
  updatedAt: string
): string {
  const sorted = [...items].sort((a, b) => a.id - b.id);
  const envelope: LifeStagesMetadataFile = {
    schema_version: ARCHIVE_SCHEMA_VERSION,
    updated_at: updatedAt,
    life_stages: sorted,
  };
  const target = getLifeStagesMetadataPath(archiveDir);
  writeJsonAtomic(target, envelope);
  return target;
}

export function writePeopleMetadataFile(
  archiveDir: string,
  items: PersistedPerson[],
  updatedAt: string
): string {
  const sorted = [...items]
    .map((p) => ({
      id: p.id,
      display_name: p.display_name,
      note: p.note,
      is_self: Boolean(p.is_self),
      created_at: p.created_at,
      updated_at: p.updated_at,
      aliases: [...(p.aliases || [])].sort(
        (a, b) =>
          (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER) ||
          a.platform.localeCompare(b.platform) ||
          a.speaker_name.localeCompare(b.speaker_name)
      ),
    }))
    .sort((a, b) => a.id - b.id);

  const envelope: PeopleMetadataFile = {
    schema_version: ARCHIVE_SCHEMA_VERSION,
    updated_at: updatedAt,
    people: sorted,
  };
  const target = getPeopleMetadataPath(archiveDir);
  writeJsonAtomic(target, envelope);
  return target;
}

function isDateYmd(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s);
}

export function readLifeStagesMetadataFile(archiveDir: string): {
  exists: boolean;
  items: PersistedLifeStage[];
  error?: string;
} {
  const target = getLifeStagesMetadataPath(archiveDir);
  if (!fs.existsSync(target)) {
    return { exists: false, items: [] };
  }
  try {
    const raw = fs.readFileSync(target, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.life_stages)) {
      return {
        exists: true,
        items: [],
        error: "_user_metadata/life_stages.json 缺少有效的 life_stages 陣列",
      };
    }
    const items: PersistedLifeStage[] = [];
    const seenIds = new Set<number>();
    for (let i = 0; i < parsed.life_stages.length; i += 1) {
      const row = parsed.life_stages[i] as Record<string, unknown>;
      if (!row || typeof row !== "object") {
        return { exists: true, items: [], error: `_user_metadata/life_stages.json 第 ${i + 1} 筆格式無效` };
      }
      const id = Number(row.id);
      const name = String(row.name || "").trim();
      const startDate = String(row.start_date || "").trim();
      const endDate = String(row.end_date || "").trim();
      if (!Number.isInteger(id) || id <= 0 || seenIds.has(id)) {
        return { exists: true, items: [], error: `_user_metadata/life_stages.json 第 ${i + 1} 筆 id 無效或重複` };
      }
      if (!name || !isDateYmd(startDate) || !isDateYmd(endDate)) {
        return { exists: true, items: [], error: `_user_metadata/life_stages.json 第 ${i + 1} 筆名稱或日期無效` };
      }
      seenIds.add(id);
      const color = /^#[0-9a-fA-F]{6}$/.test(String(row.color || ""))
        ? String(row.color)
        : "#3b82f6";
      items.push({
        id,
        name,
        start_date: startDate,
        end_date: endDate,
        color,
        note: String(row.note || ""),
        created_at: String(row.created_at || ""),
      });
    }
    items.sort((a, b) => a.id - b.id);
    return { exists: true, items };
  } catch (err) {
    return {
      exists: true,
      items: [],
      error: `_user_metadata/life_stages.json 解析失敗: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function readPeopleMetadataFile(archiveDir: string): {
  exists: boolean;
  items: PersistedPerson[];
  error?: string;
} {
  const target = getPeopleMetadataPath(archiveDir);
  if (!fs.existsSync(target)) {
    return { exists: false, items: [] };
  }
  try {
    const raw = fs.readFileSync(target, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.people)) {
      return {
        exists: true,
        items: [],
        error: "_user_metadata/people.json 缺少有效的 people 陣列",
      };
    }
    const items: PersistedPerson[] = [];
    const seenIds = new Set<number>();
    for (let i = 0; i < parsed.people.length; i += 1) {
      const row = parsed.people[i] as Record<string, unknown>;
      if (!row || typeof row !== "object") {
        return { exists: true, items: [], error: `_user_metadata/people.json 第 ${i + 1} 筆格式無效` };
      }
      const id = Number(row.id);
      const displayName = String(row.display_name || "").trim();
      if (!Number.isInteger(id) || id <= 0 || seenIds.has(id)) {
        return { exists: true, items: [], error: `_user_metadata/people.json 第 ${i + 1} 筆 id 無效或重複` };
      }
      if (!displayName) {
        return { exists: true, items: [], error: `_user_metadata/people.json 第 ${i + 1} 筆 display_name 為空` };
      }
      if (row.aliases !== undefined && !Array.isArray(row.aliases)) {
        return { exists: true, items: [], error: `_user_metadata/people.json 第 ${i + 1} 筆 aliases 格式無效` };
      }
      seenIds.add(id);
      const aliases: PersistedPersonAlias[] = [];
      for (const rawAl of (row.aliases as unknown[]) || []) {
        if (!rawAl || typeof rawAl !== "object") {
          return { exists: true, items: [], error: `_user_metadata/people.json 第 ${i + 1} 筆包含無效別名` };
        }
        const alObj = rawAl as Record<string, unknown>;
        const plat = String(alObj.platform || "").trim().toLowerCase();
        const spk = String(alObj.speaker_name || "").trim();
        if (!plat || !spk) {
          return { exists: true, items: [], error: `_user_metadata/people.json 第 ${i + 1} 筆別名缺少 platform 或 speaker_name` };
        }
        const alId = alObj.id !== undefined ? Number(alObj.id) : undefined;
        aliases.push({
          ...(alId !== undefined && Number.isInteger(alId) && alId > 0 ? { id: alId } : {}),
          platform: plat,
          speaker_name: spk,
        });
      }
      aliases.sort(
        (a, b) =>
          (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER) ||
          a.platform.localeCompare(b.platform) ||
          a.speaker_name.localeCompare(b.speaker_name)
      );
      items.push({
        id,
        display_name: displayName,
        note: String(row.note || ""),
        is_self: Boolean(row.is_self),
        created_at: String(row.created_at || ""),
        updated_at: String(row.updated_at || ""),
        aliases,
      });
    }
    items.sort((a, b) => a.id - b.id);
    return { exists: true, items };
  } catch (err) {
    return {
      exists: true,
      items: [],
      error: `_user_metadata/people.json 解析失敗: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function hashLifeStagesCanonical(items: PersistedLifeStage[]): string {
  const normalized = [...items]
    .sort((a, b) => a.id - b.id)
    .map((s) => [s.id, s.name, s.start_date, s.end_date, s.color, s.note, s.created_at]);
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 24);
}

export function hashPeopleCanonical(items: PersistedPerson[]): string {
  const normalized = [...items]
    .sort((a, b) => a.id - b.id)
    .map((p) => [
      p.id,
      p.display_name,
      p.note,
      Boolean(p.is_self),
      p.created_at,
      p.updated_at,
      [...(p.aliases || [])]
        .sort(
          (a, b) =>
            a.platform.localeCompare(b.platform) ||
            a.speaker_name.localeCompare(b.speaker_name) ||
            (a.id ?? 0) - (b.id ?? 0)
        )
        .map((a) => [a.platform, a.speaker_name]),
    ]);
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 24);
}
