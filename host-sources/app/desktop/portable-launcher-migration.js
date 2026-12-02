"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { promisify } = require("node:util");
const { hashFile, inside } = require("./update-files");

const legacyHashes = new Set([
  "63126a6286bab172815b14dcf605810411ed401343dc99a3b788335ff12167b1",
]);
const probePrefix = "--verify-bendo-launcher=";

function verifyLauncher(app, launcher) {
  const argument = probePrefix + randomUUID();
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      app.removeListener("second-instance", acknowledge);
      if (error) reject(error);
      else resolve();
    };
    const acknowledge = (_event, argv) => {
      if (argv.includes(argument)) finish();
    };
    const timer = setTimeout(() => finish(Error("未收到 BenDo.exe 启动当前 Runtime 的确认。")), 15_000);
    app.on("second-instance", acknowledge);
    const child = spawn(launcher, ["--hidden", argument], {
      cwd: path.dirname(launcher), windowsHide: true, stdio: "ignore",
    });
    child.once("error", finish);
    child.once("exit", code => {
      if (code !== 0) finish(Error("BenDo.exe 无法启动当前 Runtime。"));
    });
  });
}

const shortcutCommand = String.raw`
$ErrorActionPreference = 'Stop'
$root = $env:BENDO_SHORTCUT_MIGRATION_ROOT
$legacy = Join-Path $root 'AI OS.exe'
$branded = Join-Path $root 'BenDo.exe'
$icon = $branded + ',0'
$shell = New-Object -ComObject WScript.Shell
$options = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:BENDO_SHORTCUT_MIGRATION_LOCATIONS)) | ConvertFrom-Json
foreach ($option in $options) {
  if (!$option.directory -or !(Test-Path -LiteralPath $option.directory -PathType Container)) { continue }
  $items = Get-ChildItem -LiteralPath $option.directory -Filter '*.lnk' -File -Force -Recurse:([bool]$option.recursive)
  foreach ($file in $items) {
    if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    $link = $shell.CreateShortcut($file.FullName)
    if ($link.TargetPath -ine $legacy -and $link.TargetPath -ine $branded) { continue }
    if ($link.TargetPath -ine $branded -or $link.IconLocation -ine $icon) {
      $link.TargetPath = $branded
      $link.IconLocation = $icon
      if ($link.Description -match '^AI OS(?:$| portable desktop launcher$)') { $link.Description = 'BenDo' }
      $link.Save()
      $saved = $shell.CreateShortcut($file.FullName)
      if ($saved.TargetPath -ine $branded -or $saved.IconLocation -ine $icon) {
        throw "Shortcut verification failed: $($file.FullName)"
      }
    }
    if ($option.rename -and $file.BaseName -ieq 'AI OS') {
      $destination = Join-Path $file.DirectoryName 'BenDo.lnk'
      if (!(Test-Path -LiteralPath $destination)) {
        Move-Item -LiteralPath $file.FullName -Destination $destination
      }
    }
  }
}
`;

async function updateProductShortcuts(root, directories) {
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", shortcutCommand], {
    windowsHide: true, timeout: 30_000,
    env: {
      ...process.env,
      BENDO_SHORTCUT_MIGRATION_ROOT: root,
      BENDO_SHORTCUT_MIGRATION_LOCATIONS: Buffer.from(JSON.stringify(directories), "utf8").toString("base64"),
    },
  });
}

async function migratePortableLauncher({ root, appRoot, verifyLaunch, updateShortcuts, legacyHashes: knownLegacy = legacyHashes }) {
  const legacy = inside(root, "AI OS.exe");
  if (!fs.existsSync(legacy)) return;
  const legacyHash = hashFile(legacy);
  const launcher = inside(root, "BenDo.exe");
  const payload = inside(appRoot, "desktop/portable-launcher/BenDo.exe");
  const payloadHash = hashFile(payload);
  const alreadyInstalled = fs.existsSync(launcher);
  if (alreadyInstalled && hashFile(launcher) !== payloadHash) throw Error("BenDo.exe 与随包启动器不同，已保留原文件。");
  if (!knownLegacy.has(legacyHash)) throw Error("AI OS.exe 不属于已验证的旧启动器，已保留原文件。");
  if (!alreadyInstalled) fs.copyFileSync(payload, launcher, fs.constants.COPYFILE_EXCL);
  try {
    if (hashFile(launcher) !== payloadHash) throw Error("BenDo.exe 与随包启动器校验不一致。");
    await verifyLaunch(launcher);
  } catch (error) {
    if (!alreadyInstalled && hashFile(launcher) === payloadHash) fs.unlinkSync(launcher);
    throw error;
  }
  await updateShortcuts(root);
  const backup = inside(root, ".ai-runtime/launcher-backup/AI OS.exe");
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  if (!fs.existsSync(backup)) fs.copyFileSync(legacy, backup, fs.constants.COPYFILE_EXCL);
  if (hashFile(backup) !== legacyHash || hashFile(legacy) !== legacyHash) throw Error("旧启动器备份校验不一致。");
  fs.unlinkSync(legacy);
}

module.exports = { migratePortableLauncher, verifyLauncher, updateProductShortcuts, probePrefix };
