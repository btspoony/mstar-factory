// Eval'd worker source for `holdWriteLock`: a second connection that holds the write lock from
// another thread, so a synchronous caller can be blocked on it and released on a timer.
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.path);
db.exec("BEGIN IMMEDIATE");
parentPort.postMessage("locked");
parentPort.once("message", () => {
  setTimeout(() => {
    db.exec("ROLLBACK");
    db.close();
    parentPort.postMessage("released");
  }, workerData.holdMs);
});
