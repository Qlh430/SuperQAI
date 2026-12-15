"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { inside, atomicWrite, readJson, transaction } = require("./update-files");
const { performInstall, protectStorageUpgrade } = require("./update-install");
const { requestServiceReady } = require("./service-readiness");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function alive(pid) { if (!Number.isSafeInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch { return false; } }
function ownsProcess(pid, executable) {
  if (!alive(pid)) return false;
  if (process.platform !== "win32") return true;
  const actual = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; $p.ExecutablePath`], {encoding:"utf8",windowsHide:true,timeout:10_000}).trim();
  try { return fs.realpathSync.native(actual).toLowerCase() === fs.realpathSync.native(executable).toLowerCase(); } catch { return false; }
}
function processesAt(executables) {
  if (process.platform !== "win32") return [];
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); @(Get-CimInstance Win32_Process -Filter \"Name = 'AI OS Runtime.exe' OR Name = 'node.exe'\" | Select-Object ProcessId,ExecutablePath) | ConvertTo-Json -Compress"], {encoding:"utf8",windowsHide:true,timeout:15_000}).trim();
  const targets = executables.map(file => fs.realpathSync.native(file).toLowerCase());
  return (output ? [].concat(JSON.parse(output)) : []).filter(item => {
    try { return targets.includes(fs.realpathSync.native(item.ExecutablePath).toLowerCase()); } catch { return false; }
  }).map(item => Number(item.ProcessId));
}
async function waitExit(pid, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (alive(pid)) { if (Date.now() >= deadline) throw Error("等待旧进程退出超时，更新未切换。"); await delay(150); }
}
async function run(root, resumeId) {
  root = fs.realpathSync(root);
  const lock = inside(root, ".ai-runtime/updates/helper.json");
  if (fs.existsSync(lock)) {
    const previous = readJson(lock);
    if (ownsProcess(previous.pid, process.execPath)) return;
    fs.unlinkSync(lock);
  }
  const handle = fs.openSync(lock, "wx");
  fs.writeFileSync(handle, JSON.stringify({pid:process.pid})); fs.closeSync(handle);
  process.send?.({type:"ready"});
  process.disconnect?.();
  const tx = transaction(root);
  const runtimeExe = name => inside(root, `.ai-runtime/versions/${name}/AI OS Runtime.exe`);
  const nodeExe = name => inside(root, `.ai-runtime/versions/${name}/resources/runtime/node.exe`);
  let launched;
  const hooks = {
    async waitForExit(state) {
      if (ownsProcess(state.parentPid, runtimeExe(state.previous))) await waitExit(state.parentPid);
      if (ownsProcess(state.serverPid, nodeExe(state.previous))) await waitExit(state.serverPid);
      // Electron's renderer children can release profile handles slightly after its parent exits.
      await delay(500);
    },
    async launch(version, state) {
      const env = {...process.env, AI_OS_PORTABLE_ROOT:root}; delete env.ELECTRON_RUN_AS_NODE;
      if (state.rollback) delete env.AI_OS_UPDATE_ID; else env.AI_OS_UPDATE_ID = state.id;
      const child = spawn(runtimeExe(version), ["--initialize", ...(state.hidden ? ["--hidden"] : [])], {cwd:root,env,windowsHide:true,detached:true,stdio:"ignore"});
      await new Promise((resolve,reject) => { child.once("spawn", resolve); child.once("error", reject); });
      child.unref(); launched = child;
      if (!state.rollback) atomicWrite(inside(root, `.ai-runtime/updates/${state.id}-process.json`), {id:state.id,candidate:version,pid:child.pid});
      return child;
    },
    async waitForReady(child, state) {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        if (!state.rollback && state.storagePid) {
          const failure = inside(root, `.ai-runtime/updates/${state.id}-failure.json`);
          if (fs.existsSync(failure)) throw Error(readJson(failure).error);
        }
        if (!alive(child.pid)) throw Error("新版本在启动检查完成前退出。");
        try {
          const report = state.rollback ? readJson(inside(root, "data/.logs/runtime-diagnostics.json")) : readJson(inside(root, `.ai-runtime/updates/${state.id}-health.json`));
          const matches = state.rollback ? report.runtimeName === state.candidate : report.id === state.id && report.candidate === state.candidate;
          if (matches && report.pid === child.pid && ownsProcess(report.serverPid, nodeExe(state.candidate))) {
            const url = new URL(report.localUrl);
            if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw Error("更新健康检查地址无效。");
            await requestServiceReady(url.href, { expectedVersion:state.candidate.replace(/-win-x64.*$/, ""), expectedPid:report.serverPid });
            return;
          }
        } catch {}
        await delay(200);
      }
      throw Error("新版本启动检查超时。");
    },
    async stopCandidate(child, state) {
      let report = {};
      try { report = readJson(inside(root, `.ai-runtime/updates/${state.id}-process.json`)); } catch {}
      const discovered = processesAt([runtimeExe(state.candidate), nodeExe(state.candidate)]);
      const pids = [...new Set([child?.pid || report.pid, report.serverPid, ...discovered].filter(Boolean))];
      // Confirm the executable before acting on persisted PIDs after an interrupted update.
      for (const pid of pids) if (pid !== process.pid && (ownsProcess(pid, runtimeExe(state.candidate)) || ownsProcess(pid, nodeExe(state.candidate)))) {
        // The storage supervisor itself is a detached child of Electron. Tree
        // termination would also kill the process responsible for rollback.
        try {
          if (process.platform === "win32" && !state.storagePid)
            execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {windowsHide:true,stdio:"pipe",timeout:15_000});
          else process.kill(pid);
        } catch (error) {
          if (alive(pid)) throw error;
        }
        await waitExit(pid);
      }
      await delay(500);
      if (state.storagePid) {
        // Windows can keep exited Chromium children in the CIM snapshot.
        // Wait for live stragglers, then fail closed if a writer is still active.
        const remaining = processesAt([runtimeExe(state.candidate), nodeExe(state.candidate)]);
        for (const pid of remaining) {
          if (pid !== process.pid && alive(pid)) await waitExit(pid, 10000);
        }
      }
    },
  };
  if (resumeId && resumeId === tx.id && tx.storagePid) {
    hooks.resumeStorage = async state => {
      const file = inside(root, ".ai-runtime/updates/storage-progress.json");
      const startedAt = Date.now();
      let last = 0, phase = "";
      const report = (message, completed = 0, total = 0, status = "backup") => {
        const now = Date.now();
        if (message === phase && now - last < 400 && completed !== total) return;
        last = now;
        phase = message;
        if (!alive(state.storagePid)) throw Error("升级期间桌面进程退出，已停止迁移。");
        // On Windows a concurrent progress reader can briefly deny replacement.
        // Only intermediate counters may be coalesced. The handoff must persist.
        for (let attempt = 0; ; attempt++) {
          try {
            atomicWrite(file, { id: state.id, startedAt, at: now, status, message, completed, total });
            break;
          } catch (error) {
            if (!["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
            if (status === "backup") return;
            if (attempt >= 6) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
          }
        }
      };
      try {
        if (!ownsProcess(state.storagePid, runtimeExe(state.candidate))) throw Error("升级进程身份校验失败。");
        report("正在核对升级事务及数据库");
        const snapshot = protectStorageUpgrade(root, state.candidate, state.id, report);
        if (!snapshot) throw Error("备份前数据库版本已变化。");
        report("备份校验完成，正在启动服务", snapshot.files.length, snapshot.files.length, "verified");
        return snapshot;
      } catch (error) {
        const reason = {
          EBUSY: "文件被占用，请关闭占用该文件的程序后重试",
          ENOSPC: "磁盘空间不足，请释放空间后重试",
          EACCES: "无法访问文件，请检查目录权限",
          EPERM: "文件操作被拒绝，请检查文件占用及权限",
        }[error.code];
        const message = `升级备份失败（${phase || "准备"}）：${reason ? reason + "。" : ""}${error.message}`;
        try {
          report(message, 0, 0, "failed");
          await delay(1500);
        } catch {}
        throw Error(message);
      }
    };
  }
  try { return await performInstall(root, hooks); }
  finally {
    if (fs.existsSync(lock) && readJson(lock).pid === process.pid) fs.unlinkSync(lock);
    // Candidate startup can precede transaction completion; retry only after unlock.
    if (!fs.existsSync(inside(root, ".ai-runtime/updates/install.json"))) {
      try {
        require("./updater").pruneOrphanedUpdateArtifacts(root, { completedOnly: true });
        if (readJson(inside(root, ".ai-runtime/updates/result.json")).status === "updated") {
          require("./rollback-retention").pruneRollbackSnapshots(root);
          require("./runtime-retention").pruneRuntimeSnapshots(root);
        }
      }
      catch (error) { atomicWrite(inside(root, ".ai-runtime/updates/helper-error.json"), { error: error.message, at: new Date().toISOString() }); }
    }
  }
}
if (require.main === module) run(process.argv[2], process.argv[3]).catch(error => {
  try { atomicWrite(inside(process.argv[2], ".ai-runtime/updates/helper-error.json"), {error:error.message,at:new Date().toISOString()}); } catch {}
  process.exitCode = 1;
});
module.exports = { run, alive };
