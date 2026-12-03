"""Base class and safe SQLite reading helpers for desktop AI watchers."""

from __future__ import annotations

import shutil
import sqlite3
import tempfile
from pathlib import Path
from typing import Any, Dict, List

from backend.storage import ArchiveStorage


class BaseWatcher:
    platform: str = "desktop"

    def __init__(self, root_path: str | Path, storage: ArchiveStorage) -> None:
        self.root_path = Path(root_path).expanduser()
        self.storage = storage

    def exists(self) -> bool:
        return self.root_path.exists()

    def scan(self) -> Dict[str, int]:
        """Scan local storage and upsert new/updated conversations. Returns summary counts."""
        raise NotImplementedError

    @staticmethod
    def safe_read_sqlite_kv(db_path: Path, table: str = "ItemTable") -> Dict[str, str]:
        """Copy SQLite DB (and WAL/SHM if present) to a temp dir to avoid locking live IDE apps."""
        if not db_path.exists() or not db_path.is_file():
            return {}
        result: Dict[str, str] = {}
        with tempfile.TemporaryDirectory(prefix="ai_arch_db_") as tmp:
            tmp_dir = Path(tmp)
            dst_db = tmp_dir / db_path.name
            try:
                shutil.copy2(db_path, dst_db)
                for suffix in ("-wal", "-shm"):
                    sidecar = Path(str(db_path) + suffix)
                    if sidecar.exists():
                        shutil.copy2(sidecar, Path(str(dst_db) + suffix))
            except Exception:
                return {}

            conn = None
            try:
                conn = sqlite3.connect(str(dst_db), timeout=10)
                cur = conn.cursor()
                tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
                target_tables = [t for t in (table, "cursorDiskKV", "ItemTable") if t in tables]
                for tbl in dict.fromkeys(target_tables):
                    try:
                        for key, val in cur.execute(f"SELECT key, value FROM {tbl}"):
                            if isinstance(val, bytes):
                                val = val.decode("utf-8", errors="ignore")
                            result[f"{tbl}::{key}"] = str(val)
                    except Exception:
                        continue
            except Exception:
                return {}
            finally:
                if conn is not None:
                    conn.close()
        return result
