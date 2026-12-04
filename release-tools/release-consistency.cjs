"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const { records } = require("./portable-baseline.cjs");
const { within, hashFile } = require("./p0-integrity.cjs");
const updater = require("../host-sources/app/desktop/updater");
const updateFiles = require("../host-sources/app/desktop/update-files");
const source = require("./release-source-sync.cjs");
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));

function compareFiles(expected, actual, owners = new Map()) {
  const baseline = new Map(expected.map(item => [item.path, item]));
  const candidate = new Map(actual.map(item => [item.path, item]));
  const differences = [];
  for (const file of new Set([...baseline.keys(), ...candidate.keys()])) {
    const before = baseline.get(file), after = candidate.get(file);
    if (!before || !after || before.sha256 !== after.sha256 || before.size !== after.size) {
      differences.push({
        file, component: owners.get(file) || null, origin: before?.origin || null,
        reason: !before ? "extra" : !after ? "missing" : "content-mismatch",
        expected: before?.sha256 || null, actual: after?.sha256 || null,
      });
    }
  }
  return differences;
}

function checkFiles(expected, actual, owners) {
  const differences = compareFiles(expected, actual, owners);
  if (differences.length) throw new Error("有效文件不一致 " + JSON.stringify(differences));
}

function verifyZip(archive, files, scope, prefix = "") {
  const digest = crypto.createHash("sha256").update(JSON.stringify([files, prefix])).digest("hex");
  const inventory = path.join(scope, digest + ".json");
  fs.writeFileSync(inventory, JSON.stringify(files));
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", path.join(__dirname, "verify-release-zip.ps1"), "-Archive", archive, "-Inventory", inventory,
    ...(prefix ? ["-Prefix", prefix + "/"] : [])], { windowsHide: true, stdio: "pipe", timeout: 15 * 60_000 });
}

async function applyComponentArchives({ baseline, manifest, release, scratch }) {
  const before = read(path.join(baseline, "resources/app/ai-os-components.json"));
  const plan = updater.selectChangedComponents(before, manifest);
  if (plan.requiresFullUpdate) return { reason: plan.reason, requiresFullUpdate: true };
  const runtime = path.join(scratch, manifest.runtime);
  updater.copyManagedRuntime(baseline, runtime, before);
  const app = path.join(runtime, "resources/app");
  const owners = new Map(manifest.components.flatMap(c => c.files.map(f => ["resources/app/" + f.path, c.id])));
  for (const component of plan.changed) {
    const asset = within(release, component.asset.fileName);
    if (fs.statSync(asset).size !== component.asset.size || hashFile(asset) !== component.asset.sha256) throw new Error("组件归档指纹错误 " + component.id);
    const directory = await updater.extractComponentZipSafe(asset, path.join(scratch, "extracted", component.id), component.id);
    checkFiles(component.files, records(directory));
    for (const file of component.removedFiles) updateFiles.removePathStrict(within(app, file));
    for (const file of component.files) updateFiles.copyFileVerified(within(directory, file.path), within(app, file.path), file);
  }
  fs.copyFileSync(within(release, "ai-os-components.json"), path.join(app, "ai-os-components.json"));
  require("../host-sources/app/desktop/update-install").validateRuntime(scratch, manifest.runtime, "");
  checkFiles(manifest.runtimeFiles, records(runtime).filter(f => f.path !== "resources/app/ai-os-components.json"), owners);
  return { runtime, requiresFullUpdate: false, changed: plan.changed.map(c => c.id), retired: plan.changed.flatMap(c => c.removedFiles) };
}

async function verifyReleaseConsistency({ release, portable, baseline, scratch }) {
  fs.mkdirSync(scratch, { recursive: false });
  const manifest = read(within(release, "ai-os-components.json"));
  const inventory = read(within(release, "portable-files.json"));
  const lock = read(within(release, "release-source-lock.json"));
  const runtime = within(portable, ".ai-runtime/versions/" + manifest.runtime);
  const app = within(runtime, "resources/app");
  const manifestPath = "resources/app/ai-os-components.json";
  const bundledManifest = source.fileRecords(runtime, [manifestPath])[0];
  const runtimeFiles = [...manifest.runtimeFiles, bundledManifest];
  const owners = new Map(manifest.components.flatMap(c => c.files.map(f => ["resources/app/" + f.path, c.id])));
  source.verifyEffective(app, lock);
  checkFiles(runtimeFiles, records(runtime), owners);
  checkFiles(inventory.files, records(portable));
  verifyZip(within(release, `BenDo-v${manifest.version}-win-x64-Portable.zip`), inventory.files, scratch);
  verifyZip(within(release, `BenDo-Runtime-${manifest.runtime}.zip`), runtimeFiles, scratch, manifest.runtime);
  const baselineManifest = read(within(baseline, manifestPath));
  const protectedResource = /^(?:resources\/app\/(?:assets\/(?:branding|examples)\/|bundled-skills\/|skills\/h3-commerce-video\/|desktop\/(?:icon\.ico|portable-launcher\/BenDo\.exe)))/i;
  const available = new Set(runtimeFiles.map(file => file.path));
  const missingProtected = baselineManifest.runtimeFiles.filter(file => protectedResource.test(file.path) && !available.has(file.path));
  if (missingProtected.length) {
    throw new Error("上一正式版的预装资源缺失 " + JSON.stringify(missingProtected.map(file => ({ file: file.path, component: "workbench-core" }))));
  }
  const workflow = "resources/app/workflows/";
  if (!available.has(workflow + "qwen2.1-turbo-outpaint.json") || available.has(workflow + "z-image-outpaint.json")) {
    throw new Error("扩图工作流交付清单错误");
  }
  const plan = updater.selectChangedComponents(baselineManifest, manifest);
  const applied = plan.requiresFullUpdate ? {
    requiresFullUpdate: true, reason: plan.reason, runtime,
    retired: baselineManifest.runtimeFiles.filter(file => !runtimeFiles.some(next => next.path === file.path)).map(f=>f.path),
  } : await applyComponentArchives({ baseline, manifest, release, scratch });
  for (const component of manifest.components.filter(c => !applied.changed?.includes(c.id))) {
    verifyZip(within(release, component.asset.fileName), component.files, scratch, component.id);
  }
  const preview = require("../neon-workbench/visual-presets-build.cjs").verifyReleasePreviews(
    path.resolve(__dirname, "../neon-workbench"), app,
  );
  return { portableFiles: inventory.files.length, runtimeFiles: runtimeFiles.length, components: manifest.components.length,
    development: true, portable: true, upgrade: applied, previews: preview,
    protectedResources: baselineManifest.runtimeFiles.filter(file => protectedResource.test(file.path)).length };
}

async function smokePortable({ portable, port = 33199, runClipboard, runOutpaint }) {
  const planningRoot = path.resolve(__dirname, "../.planning");
  portable = fs.realpathSync(portable);
  const relative = path.relative(fs.realpathSync(planningRoot), portable);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Portable 冒烟只能使用隔离目录");
  const data = path.join(portable, "data");
  if (fs.existsSync(data) && (fs.realpathSync(data) !== data || fs.readdirSync(data).length)) {
    throw new Error("Portable 冒烟需要全新的空白数据目录");
  }
  const diagnosticsFile = path.join(data, ".logs", "runtime-diagnostics.json");
  const manifest = read(within(portable, "ai-os-portable.json"));
  const runtime = within(portable, manifest.runtimeDirectory);
  const app = within(runtime, "resources/app");
  const portFree = await new Promise(resolve => {
    const server = require("node:net").createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
  if (!portFree) throw new Error("验收专用端口已占用 " + port);
  const launcher = within(portable, "BenDo.exe");
  const child = spawn(launcher, ["--initialize", "--hidden"], {
    cwd: portable, windowsHide: true, stdio: "ignore", env: { ...process.env, PORT: String(port), AI_OS_UPDATE_ID: "" },
  });
  let spawnError, report, diagnostics;
  child.once("error", error => { spawnError = error; });
  const url = "http://127.0.0.1:" + port;
  const start = Date.now();
  function ownDiagnostics() {
    const result = read(diagnosticsFile);
    if (path.resolve(result.appRoot) !== app || path.resolve(result.dataDirectory) !== data
      || result.localUrl !== url || Date.parse(result.createdAt) < start - 1000) throw new Error("启动诊断不属于本次隔离 Portable");
    return result;
  }
  try {
    while (Date.now() - start < 60_000) {
      if (spawnError) throw spawnError;
      try {
        diagnostics = ownDiagnostics();
        const response = await fetch(url+"/api/system/ready", { signal: AbortSignal.timeout(1800) });
        const ready = await response.json();
        if (response.ok && ready.ok && ready.pid === diagnostics.serverPid && ready.version === manifest.version) break;
      } catch { /* Wait for the isolated startup to finish. */ }
      diagnostics = null;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (!diagnostics) throw new Error("隔离 Portable 未能启动正确版本的服务");
    const script = await fetch(url+"/script.js", { signal: AbortSignal.timeout(5000) });
    const served = crypto.createHash("sha256").update(Buffer.from(await script.arrayBuffer())).digest("hex");
    if (!script.ok || served !== hashFile(within(app,"script.js"))) throw new Error("实际 Portable 返回了其他版本画布脚本");
    const clipboard=await runClipboard?.({url, app});
    const outpaint=await runOutpaint?.({url, app});
    report = { pid: diagnostics.pid, backendPid: diagnostics.serverPid, url, version: manifest.version, script: served,
      ready: true, clipboard: clipboard || null, outpaint: outpaint || null };
    return report;
  } finally {
    try { diagnostics = ownDiagnostics(); } catch { diagnostics = null; }
    for (const pid of new Set([diagnostics?.serverPid, diagnostics?.pid, child.pid].filter(Boolean))) {
      try { process.kill(pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  }
}

module.exports = { compareFiles, verifyZip, applyComponentArchives, verifyReleaseConsistency, smokePortable };
