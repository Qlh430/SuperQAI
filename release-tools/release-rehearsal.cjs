"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const source = require("./release-source-sync.cjs");
const { within } = require("./p0-integrity.cjs");
const { verifyReleaseConsistency, smokePortable } = require("./release-consistency.cjs");
const { copyTree } = require("../host-sources/app/desktop/update-files");

const root = path.resolve(__dirname, "..");
const qualificationVersion = "4.0.999";
const proof = "neon-workbench/dist/workbench-build-proof.json";
const write = (file,value) => fs.writeFileSync(file,JSON.stringify(value,null,2)+"\n");

async function rehearse(existing) {
  const parent = within(root,".planning/bendo-clipboard-release-qa");
  fs.mkdirSync(parent,{recursive:true});
  if(existing&&!/^rehearsal-[A-Za-z0-9_-]+$/.test(existing))throw new Error("隔离演练目录名无效");
  const scope = existing?within(parent,existing):fs.mkdtempSync(path.join(parent,"rehearsal-"));
  const lockFile = path.join(scope,"source-lock.json");
  if(!fs.existsSync(lockFile)) {
    const dev=await source.development(root);
    if(dev.status!=="一致且已验证")throw new Error("开发输入未通过演练核验 "+JSON.stringify({ pending:dev.pending, processState:dev.processState, processError:dev.processError }));
    const launcherRoot = within(root,"AI-OS-Portable-1.0.5-win-x64");
    const commit=execFileSync("git",["rev-parse","HEAD"],{cwd:root,encoding:"utf8"}).trim();
    write(lockFile,{...dev,version:qualificationVersion,rehearsal:true,checkpoint:{commit,branch:"isolated-development-snapshot"},
      nativeFiles:source.fileRecords(dev.runtime,source.nativeReleasePaths(dev.runtime)),
      launcher:source.fileRecords(launcherRoot,["BenDo.exe"])});
    fs.writeFileSync(path.join(scope,"RELEASE_NOTES_ZH.md"),"# BenDo "+qualificationVersion+" 隔离演练\n\n用于复制粘贴与发布一致性验证。\n");
  }
  console.log("隔离演练目录 "+scope);
  const timings={};
  const measured=async (label,fn)=>{
    const started=Date.now();
    const result=await fn();
    timings[label]=Date.now()-started;
    return result;
  };
  await measured("assemblyAndArchivesMs",()=>execFileSync(process.execPath,[path.join(__dirname,"package-v304.cjs")],{
    cwd:root,stdio:"inherit",env:{...process.env,AI_OS_RELEASE_VERSION:qualificationVersion,AI_OS_RELEASE_OUTPUT:"release",
      AI_OS_RELEASE_COMMIT:"", AI_OS_CSS_COMPILER_PROOF:proof,
      AI_OS_RELEASE_REHEARSAL_DIR:path.relative(root,scope).replaceAll("\\","/")},
  }));
  const previous=within(root,".planning/release-4.0.2/archive-verify/portable/.ai-runtime/versions/4.0.2-win-x64");
  const portable=path.join(scope,"portable"),release=path.join(scope,"release");
  const verification=await measured("compareThreeVersionsMs",()=>verifyReleaseConsistency({
    release,portable,baseline:previous,scratch:path.join(fs.mkdtempSync(path.join(scope,"inventory-")),"archive-check"),
  }));
  write(path.join(scope,"consistency.json"),verification);
  const smokeRoot=path.join(fs.mkdtempSync(path.join(scope,"boot-")),"portable");
  const smoke=await measured("realPortableSmokeMs",async()=>{
    copyTree(portable,smokeRoot);
    return smokePortable({portable:smokeRoot,runClipboard:({url,app})=>execFileSync(process.execPath,[
      path.join(root,"neon-workbench/canvas-node-clipboard-regression.cjs"),"--extended",
    ], {cwd:root,encoding:"utf8",env:{...process.env,AI_OS_TEST_URL:url,BENDO_CLIPBOARD_ARTIFACT:app,BENDO_CLIPBOARD_LIVE:"1"}}).trim()});
  });
  write(path.join(scope,"portable-smoke.json"),smoke);
  write(path.join(scope,"timing.json"),timings);
  console.log(JSON.stringify({verification,smoke,timings},null,2));
}

rehearse(process.argv[2]).catch(error=>{console.error(error.message);process.exitCode=1;});
