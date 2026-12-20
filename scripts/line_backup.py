#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
LINE 自動增量備份（本機可取得的資料）

為什麼不是直接抓 Google Drive 雲端備份？
  LINE 官方雲端備份是加密的隱藏封裝檔，只能由 LINE 自己在還原時讀取，
  一般檔案清單看不到、也不能下載解密。所以這個工具備份「本機拿得到」的部分：

  1. 電腦版 LINE 快取（Windows: %LOCALAPPDATA%\\LINE）
     掃描裡面已載入/已下載的圖片、影片、語音、檔案。
     快取檔常常沒有副檔名，所以用檔頭 (magic bytes) 判斷類型。
  2. Android 手機（透過 adb，USB 偵錯）
     拉 Pictures/LINE、Movies/LINE、DCIM/LINE、Download/LINE，
     並嘗試 Android/data/jp.naver.line.android/storage/mo（新版 Android 可能擋）。
  3. 聊天匯出 txt（手機「傳送聊天記錄」匯出的檔案放的資料夾）
     複製歸檔；加 --inbox 可再丟一份到 Life Archive Suite 的 _inbox 自動匯入。

特性：
  - 只讀來源、永遠不刪來源、不改 LINE 資料夾
  - sha256 去重，增量備份，第二次跑只複製新檔
  - 依 年/月/類型 歸檔，附 manifest.jsonl 與執行報告
  - --dry-run 先看會複製什麼；--watch 每 N 分鐘跑一次
  - --install-task 在 Windows 建立每日排程（工作排程器）

限制（老實說）：
  - 從沒在電腦/手機上開啟或下載過的圖片影片、已過期的媒體，抓不到。
  - 電腦版資料庫 (.db) 是加密的；--db-snapshot 只做原始快照保存，不能直接讀。
  - 聊天文字要靠手機匯出 txt，LINE 沒有官方 API 可自動匯出全部聊天。

用法範例：
  python line_backup.py --dest D:\\LINE_Backup --desktop
  python line_backup.py --dest D:\\LINE_Backup --desktop --adb --txt-dir G:\\My Drive\\LINE匯出
  python line_backup.py --dest D:\\LINE_Backup --desktop --dry-run
  python line_backup.py --dest D:\\LINE_Backup --desktop --watch 60
  python line_backup.py --dest D:\\LINE_Backup --desktop --install-task
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

# 讓 Windows 主控台輸出中文不爆掉
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:
        pass

STATE_NAME = ".line_backup_state.json"
MANIFEST_NAME = "manifest.jsonl"

ADB_DIRS = [
    "/sdcard/Pictures/LINE",
    "/sdcard/Movies/LINE",
    "/sdcard/DCIM/LINE",
    "/sdcard/Download/LINE",
    "/sdcard/Android/data/jp.naver.line.android/storage/mo",
]

# (判斷函式用的檔頭, 副檔名, 分類)
def sniff(head: bytes) -> tuple[str, str] | None:
    """用檔頭判斷類型，回傳 (副檔名, 分類)；判斷不出來回傳 None。"""
    if head.startswith(b"\xff\xd8\xff"):
        return ".jpg", "images"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png", "images"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return ".gif", "images"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return ".webp", "images"
    if head.startswith(b"BM"):
        return ".bmp", "images"
    if len(head) >= 12 and head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in (b"M4A ", b"M4B ", b"mp42", b"isom", b"iso2", b"avc1", b"dash"):
            # mp42/isom 多半是影片；M4A 是音訊
            if brand in (b"M4A ", b"M4B "):
                return ".m4a", "audio"
            return ".mp4", "videos"
        if brand in (b"qt  ",):
            return ".mov", "videos"
        return ".mp4", "videos"
    if head.startswith(b"\x1a\x45\xdf\xa3"):
        return ".webm", "videos"  # webm/mkv 同檔頭，先歸 webm
    if head.startswith(b"ID3") or head[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2"):
        return ".mp3", "audio"
    if head.startswith(b"OggS"):
        return ".ogg", "audio"
    if head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return ".wav", "audio"
    if head.startswith(b"%PDF"):
        return ".pdf", "files"
    if head.startswith(b"PK\x03\x04"):
        return ".zip", "files"
    return None


KNOWN_EXTS = {
    ".jpg": "images", ".jpeg": "images", ".png": "images", ".gif": "images",
    ".webp": "images", ".bmp": "images", ".heic": "images",
    ".mp4": "videos", ".mov": "videos", ".webm": "videos", ".mkv": "videos",
    ".avi": "videos", ".3gp": "videos",
    ".m4a": "audio", ".mp3": "audio", ".ogg": "audio", ".wav": "audio", ".aac": "audio",
    ".pdf": "files", ".zip": "files", ".docx": "files", ".xlsx": "files",
    ".pptx": "files",
}

# 程式本體/安裝包/日誌，不是聊天媒體，永遠略過
SKIP_EXTS = {".msix", ".msixbundle", ".appx", ".exe", ".dll", ".pak",
             ".log", ".ini", ".json", ".xml", ".db", ".db-wal", ".db-shm"}
SKIP_NAME_PREFIXES = ("update_log", "opensource_notice", "splashscreen",
                      "square150x150logo", "square310x310logo", "storelogo")
# 電腦版 LINE 根目錄下要整棵略過的資料夾（程式本體在 bin）
DESKTOP_SKIP_DIRS = {"bin"}


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def safe_stem(name: str) -> str:
    stem = Path(name).stem
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", stem).strip(" .")
    return (stem or "file")[:60]


class Backup:
    def __init__(self, dest: Path, dry_run: bool, min_kb: int, include_encrypted: bool = False):
        self.dest = dest
        self.dry_run = dry_run
        self.min_bytes = min_kb * 1024
        self.include_encrypted = include_encrypted
        self.state_path = dest / STATE_NAME
        self.state = self._load_state()
        self.stats = {"scanned": 0, "copied": 0, "copied_bytes": 0,
                      "dup": 0, "skipped_small": 0, "skipped_unknown": 0, "skipped_program": 0, "errors": 0}
        self.by_category: dict[str, int] = {}
        self.unknown_kinds: dict[str, int] = {}
        self.manifest_rows: list[dict] = []

    def _load_state(self) -> dict:
        if self.state_path.exists():
            try:
                return json.loads(self.state_path.read_text(encoding="utf-8"))
            except Exception:
                print(f"[警告] 狀態檔損壞，將重建：{self.state_path}")
        return {"hashes": {}, "seen": {}}

    def save_state(self) -> None:
        if self.dry_run:
            return
        self.dest.mkdir(parents=True, exist_ok=True)
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(self.state_path)
        if self.manifest_rows:
            with (self.dest / MANIFEST_NAME).open("a", encoding="utf-8") as f:
                for row in self.manifest_rows:
                    f.write(json.dumps(row, ensure_ascii=False) + "\n")

    def consider(self, path: Path, source_label: str, force_category: str | None = None) -> None:
        """檢查一個檔案，要不要備份。"""
        try:
            st = path.stat()
        except OSError:
            return
        if not path.is_file():
            return
        self.stats["scanned"] += 1
        if force_category is None and (
                path.suffix.lower() in SKIP_EXTS
                or path.name.lower().startswith(SKIP_NAME_PREFIXES)):
            self.stats["skipped_program"] += 1
            return
        seen_key = f"{source_label}|{path}|{st.st_size}|{int(st.st_mtime)}"
        if seen_key in self.state["seen"]:
            self.stats["dup"] += 1
            return
        if st.st_size < self.min_bytes and force_category is None:
            self.stats["skipped_small"] += 1
            return

        ext = path.suffix.lower()
        category = force_category or KNOWN_EXTS.get(ext)
        if category is None and self.include_encrypted and ext == ".eimg":
            category = "encrypted_cache"
        if category is None:
            try:
                with path.open("rb") as f:
                    head = f.read(16)
            except OSError as e:
                print(f"[錯誤] 讀不到 {path}：{e}")
                self.stats["errors"] += 1
                return
            hit = sniff(head)
            if hit is None and self.include_encrypted and ext == "" \
                    and source_label == "desktop-cache":
                category, ext = "encrypted_cache", ".bin"
                hit = (ext, category)
            if hit is None:
                self.stats["skipped_unknown"] += 1
                kind = ext or ("檔頭 " + head[:4].hex())
                self.unknown_kinds[kind] = self.unknown_kinds.get(kind, 0) + 1
                return
            ext, category = hit

        try:
            digest = sha256_of(path)
        except OSError as e:
            print(f"[錯誤] 讀不到 {path}：{e}")
            self.stats["errors"] += 1
            return
        self.state["seen"][seen_key] = digest
        if digest in self.state["hashes"]:
            self.stats["dup"] += 1
            return

        when = datetime.fromtimestamp(st.st_mtime)
        if category == "encrypted_cache":
            rel = Path("encrypted_cache") / f"{digest[:8]}_{safe_stem(path.name)}{ext}"
        elif category == "chat_exports":
            rel = Path("chat_exports") / f"{digest[:8]}_{safe_stem(path.name)}{ext or '.txt'}"
        else:
            rel = (Path(f"{when:%Y}") / f"{when:%Y-%m}" / category
                   / f"{digest[:8]}_{safe_stem(path.name)}{ext}")
        target = self.dest / rel
        print(f"{'[dry-run] ' if self.dry_run else ''}備份 {category}: {path} -> {rel}")
        if not self.dry_run:
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                shutil.copy2(path, target)
            except OSError as e:
                print(f"[錯誤] 複製失敗 {path}：{e}")
                self.stats["errors"] += 1
                return
        self.state["hashes"][digest] = str(rel)
        self.by_category[category] = self.by_category.get(category, 0) + 1
        self.stats["copied"] += 1
        self.stats["copied_bytes"] += st.st_size
        self.manifest_rows.append({
            "sha256": digest, "source": str(path), "source_label": source_label,
            "dest": str(rel), "category": category, "size": st.st_size,
            "mtime": when.isoformat(timespec="seconds"),
            "backed_up_at": datetime.now().isoformat(timespec="seconds"),
        })

    def scan_dir(self, root: Path, label: str, force_category: str | None = None,
                 only_exts: set[str] | None = None,
                 exclude_dirs: set[str] | None = None) -> None:
        if not root.exists():
            print(f"[略過] 找不到來源資料夾：{root}")
            return
        print(f"掃描 {label}：{root}")
        for dirpath, dirnames, filenames in os.walk(root):
            # 不要掃到備份目的地本身（避免自己備份自己）
            if Path(dirpath).resolve() == self.dest.resolve():
                dirnames[:] = []
                continue
            if exclude_dirs:
                dirnames[:] = [d for d in dirnames
                               if d.lower() not in exclude_dirs
                               and not d.lower().startswith("qtpipelinecache")]
            for name in filenames:
                p = Path(dirpath) / name
                if only_exts and p.suffix.lower() not in only_exts:
                    continue
                self.consider(p, label, force_category=force_category)


def desktop_line_dir() -> Path | None:
    local = os.environ.get("LOCALAPPDATA")
    if local:
        p = Path(local) / "LINE"
        if p.exists():
            return p
    home = Path.home()
    for cand in (home / "AppData/Local/LINE",
                 home / "Library/Containers/jp.naver.line.mac/Data"):
        if cand.exists():
            return cand
    return None


def adb_pull(dest: Path) -> Path | None:
    """用 adb 把手機 LINE 媒體資料夾拉到暫存區，回傳暫存路徑。"""
    adb = shutil.which("adb")
    if not adb:
        print("[略過] 找不到 adb。請安裝 Android platform-tools 並加入 PATH。")
        return None
    devices = subprocess.run([adb, "devices"], capture_output=True, text=True)
    ready = [ln for ln in devices.stdout.splitlines()[1:] if ln.strip().endswith("\tdevice")]
    if not ready:
        print("[略過] adb 沒有已授權的手機。請接 USB、開啟 USB 偵錯並在手機上允許。")
        print(devices.stdout.strip())
        return None
    staging = dest / "_adb_staging"
    staging.mkdir(parents=True, exist_ok=True)
    for remote in ADB_DIRS:
        check = subprocess.run([adb, "shell", "test", "-d", remote],
                               capture_output=True, text=True)
        if check.returncode != 0:
            print(f"[略過] 手機上沒有 {remote}（或權限不足）")
            continue
        local = staging / remote.strip("/").replace("/", "_")
        print(f"adb pull {remote} -> {local}")
        r = subprocess.run([adb, "pull", "-a", remote, str(local)],
                           capture_output=True, text=True)
        tail = (r.stdout + r.stderr).strip().splitlines()
        if tail:
            print("  " + tail[-1])
    return staging


def db_snapshot(line_dir: Path, dest: Path, dry_run: bool) -> None:
    """複製電腦版 LINE 的 .db 原始檔做快照（加密、不能直接讀，僅保存）。"""
    dbs = [p for p in line_dir.rglob("*") if p.is_file()
           and p.suffix.lower() in (".db", ".db-wal", ".db-shm", ".edb", ".edb-wal", ".edb-shm")
           and p.stat().st_size > 0]
    if not dbs:
        print("[略過] 電腦版 LINE 資料夾裡找不到 .db 檔")
        return
    snap = dest / "db_snapshots" / f"{datetime.now():%Y-%m-%d}"
    for p in dbs:
        rel = p.relative_to(line_dir)
        target = snap / rel
        print(f"{'[dry-run] ' if dry_run else ''}db 快照：{rel} ({p.stat().st_size/1e6:.1f} MB)")
        if dry_run:
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            shutil.copy2(p, target)
        except OSError as e:
            print(f"[錯誤] db 快照失敗（LINE 可能正在使用）：{rel}：{e}")


def probe_desktop() -> int:
    """印電腦版 LINE 資料夾結構摘要（遞迴統計、不印檔名）。"""
    line_dir = desktop_line_dir()
    if line_dir is None:
        print("找不到電腦版 LINE 資料夾（%LOCALAPPDATA%\\LINE）")
        return 1
    print(f"LINE 資料夾：{line_dir}")

    def aggregate(root: Path) -> tuple[int, int, dict[str, int]]:
        count = total = 0
        exts: dict[str, int] = {}
        for dirpath, _dirnames, filenames in os.walk(root):
            for name in filenames:
                fp = Path(dirpath) / name
                count += 1
                try:
                    total += fp.stat().st_size
                except OSError:
                    pass
                ext = fp.suffix.lower() or "(無副檔名)"
                exts[ext] = exts.get(ext, 0) + 1
        return count, total, exts

    for child in sorted(line_dir.iterdir()):
        if not child.is_dir():
            continue
        if child.name.lower() in DESKTOP_SKIP_DIRS:
            print(f"  {child.name}  (程式本體，略過)")
            continue
        count, total, exts = aggregate(child)
        top = "、".join(f"{e}×{n}" for e, n in sorted(exts.items(), key=lambda kv: -kv[1])[:6])
        print(f"  {child.name}  共 {count} 檔 / {total/1e6:.1f} MB  {top}")
        for sub in sorted(child.iterdir()):
            if not sub.is_dir():
                continue
            c2, t2, e2 = aggregate(sub)
            if c2 == 0:
                continue
            top2 = "、".join(f"{e}×{n}" for e, n in sorted(e2.items(), key=lambda kv: -kv[1])[:6])
            # 雜湊命名的資料夾只印前 8 碼，避免洗版也保護隱私
            name = sub.name if len(sub.name) <= 20 else sub.name[:8] + "…"
            print(f"    {child.name}\\{name}  共 {c2} 檔 / {t2/1e6:.1f} MB  {top2}")
    return 0


def install_task(argv: list[str]) -> int:
    if os.name != "nt":
        print("排程安裝只支援 Windows；其他系統請用 cron 或 --watch。")
        return 1
    args = [a for a in argv if a != "--install-task"]
    cmd = subprocess.list2cmdline([sys.executable, str(Path(__file__).resolve())] + args)
    r = subprocess.run(
        ["schtasks", "/Create", "/F", "/SC", "DAILY", "/ST", "03:00",
         "/TN", "LINE_Backup", "/TR", cmd],
        capture_output=True, text=True)
    print((r.stdout + r.stderr).strip())
    if r.returncode == 0:
        print("已建立每日 03:00 排程「LINE_Backup」。電腦要在開機狀態才會跑。")
    return r.returncode


def run_once(args: argparse.Namespace) -> dict:
    dest = Path(args.dest).expanduser()
    bk = Backup(dest, dry_run=args.dry_run, min_kb=args.min_kb,
                include_encrypted=args.include_encrypted)

    line_dir = None
    if args.desktop:
        line_dir = desktop_line_dir()
        if line_dir is None:
            print("[略過] 找不到電腦版 LINE 資料夾（%LOCALAPPDATA%\\LINE）。")
            print("       電腦版 LINE 有安裝並登入過嗎？或用 --source 指定路徑。")
        else:
            scanned_any = False
            for sub in ("Data", "Cache"):
                sub_dir = line_dir / sub
                if sub_dir.exists():
                    bk.scan_dir(sub_dir, f"desktop-{sub.lower()}",
                                exclude_dirs={"qmlcache"})
                    scanned_any = True
            if not scanned_any:
                bk.scan_dir(line_dir, "desktop-cache",
                            exclude_dirs=DESKTOP_SKIP_DIRS)
            if args.db_snapshot:
                db_snapshot(line_dir, dest, args.dry_run)

    if args.adb:
        staging = adb_pull(dest)
        if staging:
            bk.scan_dir(staging, "android-adb")

    for src in args.source or []:
        bk.scan_dir(Path(src).expanduser(), f"source:{src}")

    if args.txt_dir:
        txt_root = Path(args.txt_dir).expanduser()
        bk.scan_dir(txt_root, "chat-export", force_category="chat_exports",
                    only_exts={".txt"})
        if args.inbox and not args.dry_run:
            inbox = Path(args.inbox).expanduser()
            inbox.mkdir(parents=True, exist_ok=True)
            copied = 0
            if txt_root.exists():
                for p in txt_root.rglob("*.txt"):
                    target = inbox / p.name
                    if not target.exists() or target.stat().st_size != p.stat().st_size:
                        shutil.copy2(p, target)
                        copied += 1
            print(f"已丟 {copied} 個 txt 到 Life Archive Suite inbox：{inbox}")

    bk.save_state()
    s = bk.stats
    print("-" * 60)
    print(f"掃描 {s['scanned']} 檔｜新備份 {s['copied']} 檔 "
          f"({s['copied_bytes']/1e6:.1f} MB)｜重複略過 {s['dup']}｜"
          f"太小略過 {s['skipped_small']}｜未知類型 {s['skipped_unknown']}｜"
          f"程式檔略過 {s['skipped_program']}｜"
          f"錯誤 {s['errors']}")
    if bk.by_category:
        print("分類：" + "、".join(f"{k} {v}" for k, v in sorted(bk.by_category.items())))
    if bk.unknown_kinds:
        top = sorted(bk.unknown_kinds.items(), key=lambda kv: -kv[1])[:10]
        print("未知類型組成：" + "、".join(f"{k}×{v}" for k, v in top))
    if args.dry_run:
        print("（dry-run：沒有真的複製）")
    return s


def main() -> int:
    ap = argparse.ArgumentParser(description="LINE 自動增量備份（圖片/影片/匯出 txt）")
    ap.add_argument("--dest", default="LINE_Backup", help="備份目的地資料夾")
    ap.add_argument("--desktop", action="store_true",
                    help="掃描電腦版 LINE 快取（%%LOCALAPPDATA%%\\LINE）")
    ap.add_argument("--adb", action="store_true",
                    help="透過 adb 拉 Android 手機的 LINE 媒體資料夾")
    ap.add_argument("--source", action="append",
                    help="額外來源資料夾，可重複指定")
    ap.add_argument("--txt-dir", help="聊天匯出 txt 所在資料夾")
    ap.add_argument("--inbox", help="Life Archive Suite 的 _inbox 路徑，txt 會再丟一份過去")
    ap.add_argument("--include-encrypted", action="store_true",
                    help="把 .eimg 等加密快取原檔冷備份（現在打不開，保留給未來解密工具）")
    ap.add_argument("--db-snapshot", action="store_true",
                    help="另外快照電腦版 LINE 的加密 .db 原始檔（不能直接讀）")
    ap.add_argument("--min-kb", type=int, default=10,
                    help="小於這個 KB 的檔略過（濾縮圖/貼圖快取，預設 10）")
    ap.add_argument("--dry-run", action="store_true", help="只列出會備份什麼，不複製")
    ap.add_argument("--watch", type=int, metavar="分鐘",
                    help="每 N 分鐘重跑一次（Ctrl+C 結束）")
    ap.add_argument("--probe", action="store_true",
                    help="只印電腦版 LINE 資料夾結構摘要後結束（不備份）")
    ap.add_argument("--install-task", action="store_true",
                    help="Windows：建立每日 03:00 的工作排程後結束")
    args = ap.parse_args()

    if args.probe:
        return probe_desktop()
    if not (args.desktop or args.adb or args.source or args.txt_dir):
        ap.error("至少選一個來源：--desktop / --adb / --source / --txt-dir")
    if args.install_task:
        return install_task(sys.argv[1:])

    if args.watch:
        print(f"每 {args.watch} 分鐘備份一次，Ctrl+C 結束。")
        while True:
            print(f"\n=== {datetime.now():%Y-%m-%d %H:%M:%S} ===")
            run_once(args)
            time.sleep(args.watch * 60)
    else:
        run_once(args)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
