import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildZipCentralRecord,
  buildZipEndRecords,
  buildZipLocalHeader,
} from "../src/backup.ts";

/**
 * Regression tests for the 2026-12-19 backup ZIP corruption: the writer used
 * classic 32-bit fields with `>>> 0` truncation and no ZIP64, so once the
 * archive passed 4 GiB every local-header offset (and the central directory
 * offset in the EOCD) wrapped modulo 2^32 and standard readers failed.
 *
 * These tests exercise the header/record builders directly with overflow
 * values, so no multi-GiB fixture file is needed. They cover: offset-only
 * overflow, size-only overflow, ZIP64 EOCD emission, and byte-level
 * compatibility of the small-archive (classic) layout.
 */

const GiB = 1024 ** 3;
const nameBuf = Buffer.from("deepseek/chat/raw.json", "utf8");
const base = { nameBuf, crc32: 0xdeadbeef, dosTime: 0, dosDate: 0x21 };

function parseExtra(buf: Buffer, extraStart: number, extraLength: number): bigint[] {
  assert.equal(buf.readUInt16LE(extraStart), 0x0001, "extra field must be ZIP64 (0x0001)");
  const dataLength = buf.readUInt16LE(extraStart + 2);
  assert.equal(dataLength, extraLength - 4);
  const values: bigint[] = [];
  for (let i = 0; i < dataLength / 8; i++) {
    values.push(buf.readBigUInt64LE(extraStart + 4 + i * 8));
  }
  return values;
}

describe("backup ZIP64 writer", () => {
  it("small entry keeps the classic layout (no ZIP64 extra, version 20)", () => {
    const local = buildZipLocalHeader({ ...base, sizeBytes: 1234 });
    assert.equal(local.length, 30 + nameBuf.length);
    assert.equal(local.readUInt16LE(4), 20);
    assert.equal(local.readUInt32LE(18), 1234);
    assert.equal(local.readUInt32LE(22), 1234);
    assert.equal(local.readUInt16LE(28), 0);

    const central = buildZipCentralRecord({ ...base, sizeBytes: 1234, localHeaderOffset: 5678 });
    assert.equal(central.length, 46 + nameBuf.length);
    assert.equal(central.readUInt16LE(6), 20);
    assert.equal(central.readUInt32LE(20), 1234);
    assert.equal(central.readUInt32LE(42), 5678);
    assert.equal(central.readUInt16LE(30), 0);

    const end = buildZipEndRecords({ entryCount: 3, centralSize: 200, centralOffset: 1000 });
    assert.equal(end.length, 22);
    assert.equal(end.readUInt32LE(0), 0x06054b50);
    assert.equal(end.readUInt16LE(10), 3);
    assert.equal(end.readUInt32LE(12), 200);
    assert.equal(end.readUInt32LE(16), 1000);
  });

  it("local-header offset past 4 GiB saturates and moves to ZIP64 extra (2026-12-19 bug)", () => {
    // First corrupted entry in the real backup sat at 4,306,211,438 and was
    // stored truncated as 11,244,142. It must now round-trip exactly.
    const offset = 4_306_211_438;
    const central = buildZipCentralRecord({ ...base, sizeBytes: 100, localHeaderOffset: offset });
    assert.equal(central.readUInt16LE(6), 45, "version needed must be 4.5");
    assert.equal(central.readUInt32LE(20), 100, "small size stays in classic field");
    assert.equal(central.readUInt32LE(42), 0xffffffff, "offset field must saturate, not wrap");
    const extraLength = central.readUInt16LE(30);
    const values = parseExtra(central, 46 + nameBuf.length, extraLength);
    assert.deepEqual(values, [BigInt(offset)]);

    // Offsets past 8 GiB (the real archive was 9.18 GB) must also round-trip.
    const bigOffset = 8 * GiB + 12345;
    const big = buildZipCentralRecord({ ...base, sizeBytes: 100, localHeaderOffset: bigOffset });
    assert.deepEqual(
      parseExtra(big, 46 + nameBuf.length, big.readUInt16LE(30)),
      [BigInt(bigOffset)]
    );
  });

  it("entry size past 4 GiB saturates in local and central headers, extra order size,size,offset", () => {
    const size = 4 * GiB + 7;
    const local = buildZipLocalHeader({ ...base, sizeBytes: size });
    assert.equal(local.readUInt16LE(4), 45);
    assert.equal(local.readUInt32LE(18), 0xffffffff);
    assert.equal(local.readUInt32LE(22), 0xffffffff);
    assert.deepEqual(
      parseExtra(local, 30 + nameBuf.length, local.readUInt16LE(28)),
      [BigInt(size), BigInt(size)]
    );

    const offset = 5 * GiB;
    const central = buildZipCentralRecord({ ...base, sizeBytes: size, localHeaderOffset: offset });
    assert.equal(central.readUInt32LE(20), 0xffffffff);
    assert.equal(central.readUInt32LE(24), 0xffffffff);
    assert.equal(central.readUInt32LE(42), 0xffffffff);
    assert.deepEqual(
      parseExtra(central, 46 + nameBuf.length, central.readUInt16LE(30)),
      [BigInt(size), BigInt(size), BigInt(offset)]
    );
  });

  it("central directory past 4 GiB emits ZIP64 EOCD + locator with saturated classic EOCD", () => {
    const entryCount = 18_633;
    const centralSize = 2_344_897;
    const centralOffset = 9_182_104_595; // actual value in the 2026-12-19 backup
    const end = buildZipEndRecords({ entryCount, centralSize, centralOffset });
    assert.equal(end.length, 56 + 20 + 22);

    // ZIP64 EOCD
    assert.equal(end.readUInt32LE(0), 0x06064b50);
    assert.equal(end.readBigUInt64LE(4), 44n);
    assert.equal(end.readUInt16LE(14), 45);
    assert.equal(end.readBigUInt64LE(24), BigInt(entryCount));
    assert.equal(end.readBigUInt64LE(32), BigInt(entryCount));
    assert.equal(end.readBigUInt64LE(40), BigInt(centralSize));
    assert.equal(end.readBigUInt64LE(48), BigInt(centralOffset));

    // Locator points at the ZIP64 EOCD, right after the central directory.
    assert.equal(end.readUInt32LE(56), 0x07064b50);
    assert.equal(end.readBigUInt64LE(56 + 8), BigInt(centralOffset + centralSize));
    assert.equal(end.readUInt32LE(56 + 16), 1);

    // Classic EOCD: count fits, size fits, offset saturates instead of wrapping.
    const eocd = end.subarray(56 + 20);
    assert.equal(eocd.readUInt32LE(0), 0x06054b50);
    assert.equal(eocd.readUInt16LE(10), entryCount);
    assert.equal(eocd.readUInt32LE(12), centralSize);
    assert.equal(eocd.readUInt32LE(16), 0xffffffff);
  });

  it("entry count past 65535 saturates the classic count instead of throwing", () => {
    const end = buildZipEndRecords({ entryCount: 70_000, centralSize: 100, centralOffset: 200 });
    assert.equal(end.length, 56 + 20 + 22);
    assert.equal(end.readBigUInt64LE(32), 70_000n);
    const eocd = end.subarray(56 + 20);
    assert.equal(eocd.readUInt16LE(8), 0xffff);
    assert.equal(eocd.readUInt16LE(10), 0xffff);
    assert.equal(eocd.readUInt32LE(16), 200);
  });
});
