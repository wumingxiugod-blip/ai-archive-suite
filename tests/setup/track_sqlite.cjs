// 追蹤所有尚未關閉的 node:sqlite 連線。
// 目的：Windows 無法刪除「仍被開啟」的資料庫檔案（EBUSY/EPERM），Linux 卻可以；
// 這個前置模組讓測試在 Linux 上也能抓到這類只有 Windows 才會失敗的問題。
const sqlite = require("node:sqlite");
const Original = sqlite.DatabaseSync;
const live = new Set();

class TrackedDatabaseSync extends Original {
  constructor(...args) {
    super(...args);
    this.__trackedPath = String(args[0]);
    this.__trackedStack = new Error().stack || "";
    live.add(this);
  }
  close() {
    live.delete(this);
    return super.close();
  }
}

sqlite.DatabaseSync = TrackedDatabaseSync;
globalThis.__openDatabases = live;
