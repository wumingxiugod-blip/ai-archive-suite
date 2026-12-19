import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { describe, it } from "node:test";
import AdmZip from "adm-zip";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  BackupDataChangedError,
  hashFileStream,
  runDirectoryMirrorBackup,
  streamArchiveBackupZip,
} from "../src/backup.ts";
import { ArchiveStorage, describeStorageError, rollbackQuietly } from "../src/storage.ts";
import { removeTempDir } from "./helpers/test_utils.ts";

type UpsertParams = Parameters<ArchiveStorage["upsertConversation"]>[0];

function makeStorage(): { root: string; archiveDir: string; storage: ArchiveStorage } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-archive-backup-consistency-"));
  const archiveDir = path.join(root, "AI_Archive");
  const storage = new ArchiveStorage({
    archive_dir: archiveDir,
    skip_startup_integrity_check: true,
  });
  return { root, archiveDir, storage };
}

async function seed(storage: ArchiveStorage, externalId: string, title: string): Promise<void> {
  await storage.upsertConversation({
    platform: "codex",
    account_id: "default",
    external_id: externalId,
    title,
    url: "",
    source_type: "import",
    messages: [
      { role: "user", content: `question ${externalId}` },
      { role: "assistant", content: `answer ${externalId}` },
    ],
  } as UpsertParams);
}

class CollectWritable extends Writable {
  chunks: Buffer[] = [];
  onFirstWrite?: () => void;
  private fired = false;
  _write(chunk: Buffer, _enc: string, cb: (err?: Error | null) => void): void {
    if (!this.fired) {
      this.fired = true;
      this.onFirstWrite?.();
    }
    this.chunks.push(Buffer.from(chunk));
    cb();
  }
  get buffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

describe("backup point-in-time consistency", () => {
  it("write during freeze retries and produces a consistent zip (DB/jsonl/files same instant)", async () => {
    const { root, storage } = makeStorage();
    try {
      await seed(storage, "conv-a", "Alpha");
      const out = new CollectWritable();
      let attempts = 0;
      const result = await streamArchiveBackupZip(storage, out, {
        onBeforeDbSnapshot: async (attempt) => {
          attempts = attempt;
          if (attempt === 1) {
            // Simulate a YouTube import landing mid-backup.
            await seed(storage, "conv-b", "Beta imported mid-backup");
          }
        },
      });
      assert.equal(attempts, 2, "first freeze must be discarded, second must succeed");
      assert.equal(result.manifest.stats.total_conversations, 2);

      const zip = new AdmZip(out.buffer);
      const names = zip.getEntries().map((e) => e.entryName);
      assert.ok(
        names.some((n) => n.includes("Beta_imported_mid-backup") && n.endsWith("raw.json")),
        `zip must contain conv-b files, got: ${names.join(", ")}`
      );
      const jsonl = zip.readAsText("_audit_events.jsonl");
      const jsonlLines = jsonl.split("\n").filter((l) => l.trim()).length;
      assert.equal(
        jsonlLines,
        result.manifest.stats.total_events,
        "jsonl lines in zip must equal DB snapshot event count"
      );
      // Manifest hashes must match zip contents.
      for (const f of result.manifest.files) {
        const entry = zip.getEntry(f.path);
        assert.ok(entry, `manifest file missing from zip: ${f.path}`);
        assert.equal(entry!.header.size, f.size_bytes, f.path);
        const sha = crypto.createHash("sha256").update(zip.readFile(entry!)!).digest("hex");
        assert.equal(sha, f.sha256, f.path);
      }
      // DB inside the zip is the same instant: 2 conversations, events match jsonl.
      const dbEntry = zip.getEntry("archive.db");
      const dbPath = path.join(root, "zip-archive.db");
      fs.writeFileSync(dbPath, zip.readFile(dbEntry!)!);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const conv = db.prepare("SELECT COUNT(*) AS c FROM conversations").get() as { c: number };
        const ev = db.prepare("SELECT COUNT(*) AS c FROM audit_events").get() as { c: number };
        assert.equal(Number(conv.c), 2);
        assert.equal(Number(ev.c), jsonlLines);
      } finally {
        db.close();
      }
    } finally {
      storage.close();
      removeTempDir(root);
    }
  });

  it("continuous writes exhaust freeze attempts and fail explicitly with nothing streamed", async () => {
    const { root, storage } = makeStorage();
    try {
      await seed(storage, "conv-a", "Alpha");
      const out = new CollectWritable();
      await assert.rejects(
        streamArchiveBackupZip(storage, out, {
          maxFreezeAttempts: 1,
          onBeforeDbSnapshot: async () => {
            await seed(storage, "conv-b", "Beta");
          },
        }),
        /無法取得一致快照/
      );
      assert.equal(out.buffer.length, 0, "no partial zip may be streamed on freeze failure");
    } finally {
      storage.close();
      removeTempDir(root);
    }
  });

  it("file modified mid-stream aborts instead of emitting an inconsistent zip", async () => {
    const { root, archiveDir, storage } = makeStorage();
    try {
      await seed(storage, "conv-a", "Alpha");
      const mdPath = fs
        .readdirSync(path.join(archiveDir, "codex"), { recursive: true })
        .map(String)
        .find((n) => n.endsWith("conversation.md"));
      assert.ok(mdPath);
      const out = new CollectWritable();
      out.onFirstWrite = () => {
        // In-place overwrite of the frozen byte range (append would not
        // affect the frozen prefix and would still be consistent).
        const full = path.join(archiveDir, "codex", mdPath!);
        const buf = fs.readFileSync(full);
        buf[0] = buf[0] === 88 ? 89 : 88;
        fs.writeFileSync(full, buf);
      };
      await assert.rejects(streamArchiveBackupZip(storage, out), (err: unknown) => {
        assert.ok(err instanceof BackupDataChangedError);
        assert.match((err as Error).message, /寫出期間被修改/);
        return true;
      });
    } finally {
      storage.close();
      removeTempDir(root);
    }
  });

  it("directory mirror manifest stats match the mirrored jsonl", async () => {
    const { root, storage } = makeStorage();
    try {
      await seed(storage, "conv-a", "Alpha");
      const dest = path.join(root, "mirror");
      const result = await runDirectoryMirrorBackup(storage, dest);
      assert.equal(result.ok, true, result.error);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(dest, "backup_manifest.json"), "utf8")
      ) as { stats: { total_events: number; total_conversations: number } };
      const jsonlLines = fs
        .readFileSync(path.join(dest, "_audit_events.jsonl"), "utf8")
        .split("\n")
        .filter((l) => l.trim()).length;
      assert.equal(jsonlLines, manifest.stats.total_events);
      assert.equal(manifest.stats.total_conversations, 1);
      assert.ok(fs.existsSync(path.join(dest, "archive.db")));
    } finally {
      storage.close();
      removeTempDir(root);
    }
  });


  it("jsonl append mid-stream is excluded and zip stays consistent", async () => {
    const { root, archiveDir, storage } = makeStorage();
    try {
      await seed(storage, "conv-a", "Alpha");
      const out = new CollectWritable();
      out.onFirstWrite = () => {
        fs.appendFileSync(
          path.join(archiveDir, "_audit_events.jsonl"),
          JSON.stringify({ event_type: "late_append" }) + "\n"
        );
      };
      const result = await streamArchiveBackupZip(storage, out);
      const zip = new AdmZip(out.buffer);
      const jsonl = zip.readAsText("_audit_events.jsonl");
      assert.ok(!jsonl.includes("late_append"), "frozen zip must exclude mid-stream append");
      assert.equal(
        jsonl.split("\n").filter((l) => l.trim()).length,
        result.manifest.stats.total_events
      );
    } finally {
      storage.close();
      removeTempDir(root);
    }
  });

  it("mirror write during copy fails explicitly and does not update manifest", async () => {
    const { root, storage } = makeStorage();
    try {
      await seed(storage, "conv-a", "Alpha");
      const dest = path.join(root, "mirror");
      const first = await runDirectoryMirrorBackup(storage, dest);
      assert.equal(first.ok, true, first.error);
      const manifestBefore = fs.readFileSync(path.join(dest, "backup_manifest.json"), "utf8");
      const second = await runDirectoryMirrorBackup(storage, dest, {
        onBeforeConsistencyGate: async () => {
          await seed(storage, "conv-b", "Beta during mirror");
        },
      });
      assert.equal(second.ok, false);
      assert.match(second.error || "", /備份期間資料有寫入/);
      assert.equal(
        fs.readFileSync(path.join(dest, "backup_manifest.json"), "utf8"),
        manifestBefore,
        "manifest must not be updated on consistency failure"
      );
    } finally {
      storage.close();
      removeTempDir(root);
    }
  });

  it("hashFileStream with maxBytes 0 hashes nothing", async () => {
    const { root, storage } = makeStorage();
    try {
      const f = path.join(root, "empty.bin");
      fs.writeFileSync(f, "not empty on disk");
      const info = await hashFileStream(f, { maxBytes: 0 });
      assert.equal(info.size_bytes, 0);
      assert.equal(
        info.sha256,
        crypto.createHash("sha256").update(Buffer.alloc(0)).digest("hex")
      );
    } finally {
      storage.close();
      removeTempDir(root);
    }
  });

  it("rollbackQuietly never masks the original error; SQLITE_FULL is described", () => {
    const fakeDb = {
      exec: () => {
        throw new Error("cannot rollback - no transaction is active");
      },
    };
    assert.doesNotThrow(() => rollbackQuietly(fakeDb));
    const described = describeStorageError(
      new Error("database or disk is full"),
      "rebuild-verify 失敗"
    );
    assert.match(described, /database or disk is full/);
    assert.match(described, /SQLITE_FULL/);
    assert.doesNotMatch(described, /cannot rollback/);
  });
});
