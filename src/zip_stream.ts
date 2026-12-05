import path from "node:path";
import type { Readable } from "node:stream";
import yauzl from "yauzl";
import type { Entry, ZipFile } from "yauzl";

const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024 * 1024; // 256 MiB single-entry read guard

export interface ZipStreamEntry {
  readonly entryName: string;
  readonly uncompressedSize: number;
  readonly compressedSize: number;
  readonly isDirectory: boolean;
  openReadStream(): Promise<Readable>;
  readBuffer(maxBytes?: number): Promise<Buffer>;
  readText(maxBytes?: number): Promise<string>;
}

/**
 * Normalizes a ZIP entry path to POSIX format and rejects Zip-Slip / traversal paths.
 * Returns null if the entry name is unsafe or empty.
 */
export function sanitizeZipEntryName(rawName: string): string | null {
  if (!rawName || rawName.includes("\0")) return null;
  const posixName = rawName.replace(/\\/g, "/");
  if (!posixName || posixName.startsWith("/") || /^[a-zA-Z]:/.test(posixName)) return null;
  const normalized = path.posix.normalize(posixName);
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    return null;
  }
  return normalized;
}

/**
 * True fd-based streaming ZIP & ZIP64 reader powered by yauzl.
 * Reads ONLY the Central Directory on open (zero full-file Buffer allocation),
 * supporting >2 GiB and >4 GiB archives while streaming individual entries on demand.
 */
export class StreamingZipReader {
  private zipFile: ZipFile;
  private closed = false;
  readonly entries: ZipStreamEntry[];
  readonly entryMap: Map<string, ZipStreamEntry>;
  readonly byBaseName: Map<string, ZipStreamEntry>;

  private constructor(zipFile: ZipFile, entries: ZipStreamEntry[]) {
    this.zipFile = zipFile;
    this.entries = entries;
    this.entryMap = new Map();
    this.byBaseName = new Map();
    for (const e of entries) {
      this.entryMap.set(e.entryName, e);
      const base = path.posix.basename(e.entryName);
      if (base && !this.byBaseName.has(base)) {
        this.byBaseName.set(base, e);
      }
    }
  }

  static async open(filePath: string): Promise<StreamingZipReader> {
    const zipFile = await new Promise<ZipFile>((resolve, reject) => {
      yauzl.open(
        filePath,
        {
          lazyEntries: true,
          autoClose: false,
          decodeStrings: true,
          validateEntrySizes: true,
        },
        (err, zf) => {
          if (err || !zf) reject(err || new Error("無法開啟 ZIP 檔案"));
          else resolve(zf);
        }
      );
    });

    const rawEntries: Array<{ entryName: string; raw: Entry }> = [];
    try {
      await new Promise<void>((resolve, reject) => {
        const onEntry = (entry: Entry) => {
          const isDir = entry.fileName.endsWith("/");
          if (!isDir) {
            const safeName = sanitizeZipEntryName(entry.fileName);
            if (safeName) {
              rawEntries.push({ entryName: safeName, raw: entry });
            }
          }
          zipFile.readEntry();
        };
        const onEnd = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          zipFile.removeListener("entry", onEntry);
          zipFile.removeListener("end", onEnd);
          zipFile.removeListener("error", onError);
        };
        zipFile.on("entry", onEntry);
        zipFile.once("end", onEnd);
        zipFile.once("error", onError);
        zipFile.readEntry();
      });
    } catch (err) {
      try {
        zipFile.close();
      } catch {
        // ignore close error
      }
      throw err;
    }

    const readerRef: { current: StreamingZipReader | null } = { current: null };
    const wrappedEntries: ZipStreamEntry[] = rawEntries.map(({ entryName, raw }) => {
      const openReadStream = (): Promise<Readable> => {
        if (!readerRef.current || readerRef.current.closed) {
          return Promise.reject(new Error("ZIP reader is already closed"));
        }
        return new Promise<Readable>((resolve, reject) => {
          zipFile.openReadStream(raw, (err, stream) => {
            if (err || !stream) reject(err || new Error(`無法串流讀取 ZIP 項目：${entryName}`));
            else resolve(stream);
          });
        });
      };

      const readBuffer = async (maxBytes = DEFAULT_MAX_ENTRY_BYTES): Promise<Buffer> => {
        if (raw.uncompressedSize > maxBytes) {
          throw new Error(
            `ZIP 內部單一檔案過大（${entryName}: ${raw.uncompressedSize} bytes，上限 ${maxBytes} bytes）`
          );
        }
        const stream = await openReadStream();
        const chunks: Buffer[] = [];
        let total = 0;
        return await new Promise<Buffer>((resolve, reject) => {
          let settled = false;
          const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            stream.destroy();
            reject(err);
          };
          stream.on("data", (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
              fail(new Error(`ZIP 項目解壓超過安全上限（${entryName} > ${maxBytes} bytes）`));
              return;
            }
            chunks.push(buf);
          });
          stream.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
          stream.on("end", () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks, total));
          });
        });
      };

      const readText = async (maxBytes = DEFAULT_MAX_ENTRY_BYTES): Promise<string> => {
        const buf = await readBuffer(maxBytes);
        return buf.toString("utf8");
      };

      return {
        entryName,
        uncompressedSize: raw.uncompressedSize,
        compressedSize: raw.compressedSize,
        isDirectory: false,
        openReadStream,
        readBuffer,
        readText,
      };
    });

    const reader = new StreamingZipReader(zipFile, wrappedEntries);
    readerRef.current = reader;
    return reader;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.zipFile.close();
    } catch {
      // ignore close errors
    }
  }
}
