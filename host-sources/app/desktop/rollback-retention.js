"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { inside, readJson, removeInside, updateResultMatchesRuntime, runtimeName } = require("./update-files");

const TRANSACTION_ID_RE = /^[a-f0-9]{24}$/;
const DEFAULT_KEEP_SUCCESSFUL = 1;
const DEFAULT_KEEP_FAILED = 1;
const DEFAULT_MINIMUM_AGE_MS = 10 * 60_000;

function readLatestResult(root) {
  try {
    const result = readJson(inside(root, ".ai-runtime/updates/result.json"));
    return result && typeof result === "object" ? result : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw Object.assign(new Error(`回滚保留状态无效：${error.message}`), { code: "rollback_retention_state_invalid" });
  }
}

function hasFailedData(directory) {
  for (const failed of [
    path.join(directory, "failed-data"),
    path.join(directory, "data"),
    path.join(directory, "restore-data"),
    path.join(directory, "RECOVERY.txt"),
    path.join(directory, "database", "failed-system.sqlite"),
    path.join(directory, "database", "failed-canvas.db"),
  ]) {
    let stat;
    try { stat = fs.lstatSync(failed); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (stat.isSymbolicLink()) throw Error("回滚快照不能包含符号链接或目录联接");
    return true;
  }
  const database = path.join(directory, "database");
  if (fs.existsSync(database)) {
    if (fs.lstatSync(database).isSymbolicLink()) throw Error("回滚快照不能包含符号链接或目录联接");
    if (fs.readdirSync(database).some(name => /^(?:retry-\d+-)?failed-(?:system\.sqlite|canvas\.db)(?:-wal|-shm)?$/.test(name))) return true;
  }
  return false;
}

function listTransactions(root) {
  const rollbackRoot = inside(root, ".ai-runtime/rollback");
  let entries;
  try {
    entries = fs.readdirSync(rollbackRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }

  const transactions = [];
  for (const entry of entries) {
    if (!TRANSACTION_ID_RE.test(entry.name) || entry.isSymbolicLink()) continue;
    const directory = path.join(rollbackRoot, entry.name);
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    transactions.push({
      id: entry.name,
      kind: hasFailedData(directory) ? "failed" : "successful",
      mtimeMs: stat.mtimeMs,
    });
  }
  return transactions;
}
function knownSnapshot(directory) {
  const allowed = new Set(["database/manifest.json", "database/system.sqlite", "database/canvas.db", "components/meta.json", "components/state.json"]);
  const visit = (dir, prefix = "") => fs.readdirSync(dir, { withFileTypes: true }).every(entry => {
    if (entry.isSymbolicLink()) return false;
    const relative = prefix + entry.name;
    if (entry.isDirectory()) return ["database", "components"].includes(relative) && visit(path.join(dir, entry.name), relative + "/");
    return entry.isFile() && allowed.has(relative);
  });
  return visit(directory);
}

function safeNoSymlinkTree(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return false;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!safeNoSymlinkTree(target)) return false;
    } else if (!entry.isFile()) {
      return false;
    }
  }
  return true;
}

function knownFailedRecoverySnapshot(directory) {
  const allowedTopDirs = new Set(["database", "components", "failed-data", "data", "restore-data"]);
  const allowedTopFiles = new Set(["RECOVERY.txt"]);
  const allowedDbFiles = new Set(["manifest.json", "system.sqlite", "canvas.db"]);
  const failedDbRe = /^(?:retry-\d+-)?failed-(?:system\.sqlite|canvas\.db)(?:-wal|-shm)?$/;
  const allowedComponentFiles = new Set(["meta.json", "state.json"]);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return false;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!allowedTopDirs.has(entry.name)) return false;
      if (entry.name === "database") {
        for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
          if (sub.isSymbolicLink() || !sub.isFile()) return false;
          if (!allowedDbFiles.has(sub.name) && !failedDbRe.test(sub.name)) return false;
        }
      } else if (entry.name === "components") {
        for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
          if (sub.isSymbolicLink() || !sub.isFile() || !allowedComponentFiles.has(sub.name)) return false;
        }
      } else if (!safeNoSymlinkTree(full)) {
        return false;
      }
    } else if (entry.isFile()) {
      if (!allowedTopFiles.has(entry.name)) return false;
    } else {
      return false;
    }
  }
  return true;
}

function readActiveRuntimeSafe(root) {
  try {
    return runtimeName(fs.readFileSync(inside(root, ".ai-runtime/.active-runtime"), "utf8").trim());
  } catch {
    return "";
  }
}

function retentionCount(value, fallback, maximum) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) return fallback;
  return Math.min(number, maximum);
}

function pruneRollbackSnapshots(root, options = {}) {
  const portableRoot = path.resolve(root);
  if (fs.existsSync(inside(portableRoot, ".ai-runtime/updates/install.json")) ||
      fs.existsSync(inside(portableRoot, ".ai-runtime/updates/helper.json"))) {
    return { skipped: "update-in-progress", protected: [], kept: [], removed: [], errors: [] };
  }

  const allowConfirmedFailedCleanup = options.allowConfirmedFailedCleanup === true;
  if (allowConfirmedFailedCleanup && fs.existsSync(inside(portableRoot, ".ai-runtime/updates/ready.json"))) {
    return { skipped: "update-ready", protected: [], kept: [], removed: [], errors: [] };
  }
  const latest = readLatestResult(portableRoot);
  const activeRuntime = readActiveRuntimeSafe(portableRoot);
  const latestMatchesActive = Boolean(latest && activeRuntime && updateResultMatchesRuntime(latest, activeRuntime));
  const transactions = listTransactions(portableRoot);
  if (latest && TRANSACTION_ID_RE.test(String(latest.id || ""))) {
    const current = transactions.find((transaction) => transaction.id === latest.id);
    if (current && ["rolled-back", "error"].includes(String(latest.status || ""))) current.kind = "failed";
  }

  const keepSuccessful = retentionCount(options.keepSuccessful, DEFAULT_KEEP_SUCCESSFUL, 100);
  const keepFailed = retentionCount(options.keepFailed, DEFAULT_KEEP_FAILED, 100);
  const minimumAgeMs = retentionCount(options.minimumAgeMs, DEFAULT_MINIMUM_AGE_MS, 365 * 24 * 60 * 60_000);
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const protectedIds = new Set(
    latest && TRANSACTION_ID_RE.test(String(latest.id || "")) && (!allowConfirmedFailedCleanup || latestMatchesActive)
      ? [String(latest.id)]
      : [],
  );
  const keepIds = new Set(protectedIds);
  // These snapshots can contain projects created after the pre-update snapshot.
  // A count/age policy must never silently delete unrecovered user writes.
  for (const transaction of transactions) {
    const dir = inside(portableRoot, `.ai-runtime/rollback/${transaction.id}`);
    const hasFailed = hasFailedData(dir);
    if (allowConfirmedFailedCleanup) {
      if (hasFailed) {
        if (!knownFailedRecoverySnapshot(dir)) {
          protectedIds.add(transaction.id);
          keepIds.add(transaction.id);
        } else if (latestMatchesActive && String(latest?.id || "") === transaction.id && ["rolled-back", "error"].includes(String(latest?.status || ""))) {
          protectedIds.add(transaction.id);
          keepIds.add(transaction.id);
        }
      } else if (!knownSnapshot(dir)) {
        protectedIds.add(transaction.id);
        keepIds.add(transaction.id);
      }
      continue;
    }
    if (hasFailed || !knownSnapshot(dir)) {
      protectedIds.add(transaction.id);
      keepIds.add(transaction.id);
    }
  }

  for (const [kind, count] of [["successful", keepSuccessful], ["failed", keepFailed]]) {
    const protectedCount = transactions.filter(transaction => transaction.kind === kind && keepIds.has(transaction.id)).length;
    transactions
      .filter((transaction) => transaction.kind === kind && !keepIds.has(transaction.id))
      .sort((left, right) => right.mtimeMs - left.mtimeMs)
      .slice(0, Math.max(0, count - protectedCount))
      .forEach((transaction) => keepIds.add(transaction.id));
  }
  for (const transaction of transactions) {
    if (now - transaction.mtimeMs < minimumAgeMs) keepIds.add(transaction.id);
  }

  const removed = [];
  const errors = [];
  const candidates = transactions
    .filter((transaction) => !keepIds.has(transaction.id))
    .sort((left, right) => left.mtimeMs - right.mtimeMs);
  for (const transaction of candidates) {
    if (options.dryRun) {
      removed.push(transaction.id);
      continue;
    }
    try {
      removeInside(portableRoot, `.ai-runtime/rollback/${transaction.id}`);
      removed.push(transaction.id);
    } catch (error) {
      errors.push({ id: transaction.id, message: String(error.message || error) });
    }
  }

  return {
    skipped: "",
    protected: [...protectedIds].sort(),
    kept: [...keepIds].sort(),
    removed,
    errors,
  };
}

module.exports = {
  TRANSACTION_ID_RE,
  DEFAULT_KEEP_SUCCESSFUL,
  DEFAULT_KEEP_FAILED,
  DEFAULT_MINIMUM_AGE_MS,
  hasFailedData,
  knownFailedRecoverySnapshot,
  listTransactions,
  pruneRollbackSnapshots,
};
