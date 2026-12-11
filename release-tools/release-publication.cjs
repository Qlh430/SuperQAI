"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { hashFile, within } = require("./p0-integrity.cjs");
const updater = require("../host-sources/app/desktop/updater");

async function publishVerifiedAssets({ remote, files, state, save, commit }) {
  const expected = new Map(files.map(file => [file.path, file]));
  const uploaded = state.uploaded ||= {};
  const attempted = state.attempted ||= {};
  const checkpoint = (phase) => { state.phase = phase; save(state); };
  let release = await remote.get();
  if (!release) {
    await remote.prepare();
    release = await remote.get();
  }
  if (release?.commit !== commit || release.prerelease) throw new Error("远端发布提交或类型与锁定状态不同");

  async function verify(asset, file) {
    if (!file || asset.size !== file.size) throw new Error("远端文件或大小与清单不符 " + asset.name);
    const previous = uploaded[file.path];
    if (asset.id && !asset.digest && previous?.id === asset.id && previous.sha256 === file.sha256 && previous.updatedAt === asset.updated_at) return;
    if (await remote.digest(asset) !== "sha256:" + file.sha256) throw new Error("远端文件指纹与清单不符 " + asset.name);
    uploaded[file.path] = { id: asset.id || null, updatedAt: asset.updated_at || null, sha256: file.sha256 };
    save(state);
  }

  if (release.draft) {
    for (const asset of release.assets) {
      if (asset.state === "starter" && asset.size === 0 && attempted[asset.name] && expected.has(asset.name)) {
        await remote.removeIncomplete(asset);
      } else {
        await verify(asset, expected.get(asset.name));
      }
    }
    release = await remote.get();
    const present = new Set(release.assets.map(asset => asset.name));
    for (const file of files) {
      if (present.has(file.path)) continue;
      attempted[file.path] = true;
      checkpoint("uploading");
      await remote.upload(file);
      const asset = (await remote.get()).assets.find(candidate => candidate.name === file.path);
      if (!asset) throw new Error("上传后没有找到远端文件 " + file.path);
      await verify(asset, file);
    }
    const current = await remote.get();
    if (!current.draft || current.commit !== commit) throw new Error("发布草稿在核验期间改变");
    await verifyAll(current);
    checkpoint("remote-verified");
    await remote.publish();
    release = await remote.get();
  }
  if (!release || release.draft || release.prerelease || release.commit !== commit) throw new Error("未看到预期的正式发布");
  await verifyAll(release);
  checkpoint("published");
  await remote.verifyUpdate();
  checkpoint("update-enabled");
  return { url: release.html_url, assets: release.assets.map(asset => ({ name: asset.name, url: asset.browser_download_url })) };

  async function verifyAll(current) {
    if (current.assets.length !== files.length || new Set(current.assets.map(asset => asset.name)).size !== files.length) {
      throw new Error("远端文件集合与发布清单不同");
    }
    for (const asset of current.assets) await verify(asset, expected.get(asset.name));
  }
}

function githubRelease({ root, directory, scratch, version, commit, previousVersion }) {
  const repository = "Qlh430/SuperQAI";
  const tag = "v" + version;
  const prefix = "repos/" + repository + "/";
  const gh = (args, opts = {}) => execFileSync("gh", args, { cwd: root, encoding: "utf8", windowsHide: true, ...opts });
  const api = (endpoint, args = []) => JSON.parse(gh(["api", prefix + endpoint, ...args]));
  const readOptional = endpoint => {
    try { return api(endpoint); }
    catch (error) {
      if (/HTTP 404\b/.test(String(error.stderr || ""))) return null;
      throw error;
    }
  };
  function remoteCommit() {
    let object = readOptional("git/ref/tags/" + tag)?.object;
    for (let depth = 0; object?.type === "tag" && depth < 5; depth++) object = api("git/tags/" + object.sha).object;
    return object?.type === "commit" ? object.sha : null;
  }
  return {
    get() {
      const release = readOptional("releases/tags/" + tag)
        || api("releases?per_page=100").find(item => item.draft && item.tag_name === tag);
      return release && { ...release, commit: remoteCommit() };
    },
    prepare() {
      const existing = remoteCommit();
      if (existing && existing !== commit) throw new Error("远端版本标签已被其他提交使用");
      if (!existing) {
        const ref = "refs/tags/" + tag;
        const localCommit = execFileSync("git", ["rev-parse", ref + "^{commit}"], { cwd: root, encoding: "utf8" }).trim();
        if (localCommit !== commit) throw new Error("本地版本标签与锁定提交不同");
        execFileSync("git", ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential",
          "push", "--no-follow-tags", "https://github.com/" + repository + ".git", ref + ":" + ref],
        { cwd: root, stdio: "inherit", windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
        if (remoteCommit() !== commit) throw new Error("远端版本标签尚未指向锁定提交");
      }
      gh(["release","create",tag,"--repo",repository,"--draft","--verify-tag","--title","BenDo V"+version,
        "--notes-file",within(directory,"RELEASE_NOTES_ZH.md")]);
    },
    upload(file) {
      gh(["release","upload",tag,within(directory,file.path),"--repo",repository], { stdio: "inherit" });
    },
    digest(asset) {
      if (/^sha256:[a-f0-9]{64}$/i.test(asset.digest || "")) return asset.digest.toLowerCase();
      const download = within(scratch, "asset-" + Number(asset.id) + ".partial");
      const fd = fs.openSync(download, "w");
      try {
        gh(["api",prefix+"releases/assets/"+Number(asset.id),"-H","Accept: application/octet-stream"], { stdio: ["ignore",fd,"pipe"] });
        return "sha256:" + hashFile(download);
      } finally {
        fs.closeSync(fd);
        fs.unlinkSync(download);
      }
    },
    removeIncomplete(asset) {
      gh(["api",prefix+"releases/assets/"+Number(asset.id),"--method","DELETE"]);
    },
    publish() {
      gh(["release","edit",tag,"--repo",repository,"--draft=false","--latest"]);
    },
    async verifyUpdate() {
      const response=await fetch(updater.UPDATE_SOURCE,{headers:{"User-Agent":"BenDo-Release-Verification"},signal:AbortSignal.timeout(30_000)});
      if(!response.ok)throw new Error("公开更新入口 HTTP "+response.status);
      const latest=await response.json();
      const release=updater.parseRelease(latest,previousVersion);
      if(release?.version!==version)throw new Error("手动更新入口尚未返回目标版本");
      // Use the same URL and manifest checks as the installed updater.
      const update=await fetch(release.manifestUrl,{headers:{"User-Agent":"BenDo-Release-Verification","Accept":"application/octet-stream"},
        signal:AbortSignal.timeout(30_000)});
      if(!update.ok)throw new Error("公开更新清单 HTTP "+update.status);
      updater.validateManifest(await update.json(),release);
    },
  };
}

module.exports = { publishVerifiedAssets, githubRelease };
