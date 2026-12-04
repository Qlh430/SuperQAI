"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");
const source = require("./release-source-sync.cjs");
const { hashFile, within } = require("./p0-integrity.cjs");
const { verifyReleaseConsistency, smokePortable } = require("./release-consistency.cjs");
const { githubRelease, publishVerifiedAssets } = require("./release-publication.cjs");
const { compareVersions } = require("../host-sources/app/desktop/updater");
const { copyTree } = require("../host-sources/app/desktop/update-files");

const root = path.resolve(__dirname, "..");
const versionPattern = /^\d+\.\d+\.\d+$/;
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const git = (...args) => execFileSync("git",args,{ cwd:root,encoding:"utf8" }).trim();
const launchTest = path.join(root,"neon-workbench/canvas-node-clipboard-regression.cjs");
const buildReceipt = "neon-workbench/dist/workbench-build-proof.json";

async function preflight(version) {
  const development = await source.development(root);
  let checkpoint, checkpointError, buildError;
  try { checkpoint = source.assertCheckpoint(root, development.gitInputs); }
  catch (error) { checkpointError = error.message; }
  try {
    require("./css-compiler-proof.cjs").verifyProof(root,buildReceipt);
  } catch (error) { buildError = error.message; }
  const pending = development.pending.map(difference => {
    const current = development.effective.find(file=>file.path===difference.path);
    return {...difference, owner:current?.owner || null, component: current?.component || null, origin: current?.origin || null};
  });
  return {
    version, ok: development.status === "一致且已验证" && !!checkpoint && !buildError,
    runtime: development.active, running: development.processState, pending, checkpoint, checkpointError, buildError,
  };
}

async function publish(version, approved) {
  if (!/^[a-f0-9]{40}$/.test(approved || "") || git("rev-parse","HEAD")!==approved) {
    throw new Error("正式发布需要明确提供本次已验收的完整提交 SHA");
  }
  const scope = within(root, ".planning/release-" + version);
  fs.mkdirSync(scope,{recursive:true});
  const stateFile = path.join(scope,"publication-state.json");
  const lease = stateFile+".lock";
  try {
    fs.writeFileSync(lease,String(process.pid),{flag:"wx"});
  } catch(error) {
    if(error.code!=="EEXIST")throw error;
    const owner=Number(fs.readFileSync(lease,"utf8"));
    if(!Number.isSafeInteger(owner)||owner<=1)throw new Error("发布锁无有效进程标识");
    try { process.kill(owner,0); throw new Error("已有同版本发布正在运行"); }
    catch(probe) { if(probe.code!=="ESRCH")throw probe; }
    fs.unlinkSync(lease);
    fs.writeFileSync(lease,String(process.pid),{flag:"wx"});
  }
  try {
    const state=fs.existsSync(stateFile)?read(stateFile):{version,commit:approved,steps:{}};
    if(state.version!==version||state.commit!==approved)throw new Error("发布记录属于其他版本或提交");
    const save=()=>{
      fs.writeFileSync(stateFile+".tmp",JSON.stringify(state,null,2)+"\n");
      fs.renameSync(stateFile+".tmp",stateFile);
    };
    const mark=(step,receipt)=>{
      state.steps[step]={...receipt,at:new Date().toISOString()};
      save();
    };
    const tag="v"+version;
    const versions=git("tag","--list","v*").split(/\r?\n/).map(v=>v.slice(1)).filter(v=>versionPattern.test(v));
    const previousVersion=state.previousVersion||versions.filter(v=>compareVersions(v,version)<0)
      .sort((a,b)=>compareVersions(b,a))[0];
    if(!previousVersion||versions.some(v=>compareVersions(v,version)>0))throw new Error("正式发布必须递增版本并保留有效更新基线");
    if(!state.steps.archives && versions.includes(version))throw new Error("目标版本已存在，不能覆盖");
    state.previousVersion=previousVersion;
    save();
    const lockPath=path.join(scope,"source-lock.json");
    if(!fs.existsSync(lockPath)) {
      const compilerProof = require("./css-compiler-proof.cjs");
      try { compilerProof.verifyProof(root, buildReceipt); }
      catch {
        const development = await source.development(root);
        source.assertCheckpoint(root, development.gitInputs, approved);
        const workbench = path.join(root, "neon-workbench");
        const { buildProject } = await import(pathToFileURL(path.join(workbench, "component-deploy.mjs")));
        buildProject(workbench);
        compilerProof.verifyProof(root, buildReceipt);
      }
      await source.lockDevelopment(root,version);
    }
    const lock=read(lockPath);
    if(lock.version!==version||lock.checkpoint.commit!==approved)throw new Error("源码锁与发布授权不符");
    source.verifyLock(root,lock);
    const lockHash=hashFile(lockPath);
    if(state.steps.lock?.sha256&&state.steps.lock.sha256!==lockHash)throw new Error("源码锁已改变");
    if(!state.steps.lock)mark("lock",{sha256:lockHash});
    const notes=path.join(scope,"RELEASE_NOTES_ZH.md");
    if(!fs.existsSync(notes)) {
      const changes=fs.readFileSync(within(root,"docs/NEXT_RELEASE_FIXES.md"),"utf8").split(/\r?\n/).filter(line=>line.startsWith("- "));
      if(!changes.length)throw new Error("缺少可以生成中文说明的修复清单");
      fs.writeFileSync(notes,"# BenDo V"+version+"\n\n"+changes.join("\n")+"\n",{flag:"wx"});
    }
    const release=path.join(scope,"release");
    const assetList=path.join(release,"release-files.json");
    if(!fs.existsSync(assetList)){
      execFileSync(process.execPath,[path.join(__dirname,"package-v304.cjs")],{cwd:root,stdio:"inherit",env:{
        ...process.env,AI_OS_RELEASE_VERSION:version,AI_OS_RELEASE_COMMIT:approved,AI_OS_RELEASE_OUTPUT:"release",
        AI_OS_RELEASE_REHEARSAL_DIR:"",
        AI_OS_CSS_COMPILER_PROOF:buildReceipt,
      }});
    }
    const index=read(assetList);
    if(index.status!=="READY"||index.version!==version||index.sourceCommit!==approved)throw new Error("正式归档清单与源码锁不符");
    const files=[...index.files,...source.fileRecords(release,["release-files.json"])];
    source.verifyRecords(release,files);
    const releaseLock=within(release,"release-source-lock.json");
    if(hashFile(releaseLock)!==lockHash)throw new Error("归档内的源码锁不符");
    const indexHash=hashFile(assetList);
    if(state.steps.archives?.sha256&&state.steps.archives.sha256!==indexHash)throw new Error("归档清单已经改变");
    if(!state.steps.archives)mark("archives",{sha256:indexHash,files:files.length});
    const portable=path.join(scope,"portable");
    const priorRelease = `.planning/release-${previousVersion}`;
    const runtimeSuffix = `.ai-runtime/versions/${previousVersion}-win-x64`;
    const prior = ["archive-verify/portable", "portable"]
      .map(directory => path.join(root, priorRelease, directory, runtimeSuffix))
      .find(directory => fs.existsSync(path.join(directory, "resources/app/ai-os-components.json")));
    if (!prior) throw new Error("缺少上一正式版用于升级验收的 Runtime " + previousVersion);
    const verifyDir=path.join(scope,"checks");
    fs.mkdirSync(verifyDir,{recursive:true});
    if(!state.steps.consistency) {
      const scratch=fs.mkdtempSync(path.join(verifyDir,"archives-"));
      const result=await verifyReleaseConsistency({release,portable,baseline:within(root,path.relative(root,prior).replaceAll("\\","/")),scratch:path.join(scratch,"verify")});
      const receipt=path.join(verifyDir,"consistency.json");
      fs.writeFileSync(receipt,JSON.stringify(result,null,2)+"\n");
      mark("consistency",{file:receipt,sha256:hashFile(receipt),indexHash});
    }
    if(!state.steps.smoke) {
      const scratch=fs.mkdtempSync(path.join(verifyDir,"portable-"));
      const smoke=path.join(scratch,"portable");
      copyTree(portable,smoke);
      const result=await smokePortable({portable:smoke,
        runClipboard:({url,app})=>execFileSync(process.execPath,[launchTest,"--extended"],{cwd:root,encoding:"utf8",
          env:{...process.env,AI_OS_TEST_URL:url,BENDO_CLIPBOARD_ARTIFACT:app,BENDO_CLIPBOARD_LIVE:"1"},timeout:120_000}).trim(),
        runOutpaint:({app})=>execFileSync(process.execPath,[path.join(root,"neon-workbench/canvas-qwen-outpaint-workflow-regression.cjs")],{
          cwd:root,encoding:"utf8",timeout:30_000,env:{...process.env,
            COMFY_TASK_MODULE:within(app,"comfy-workflow-task-service.js"),
            BENDO_OUTPAINT_WORKFLOW:within(app,"workflows/qwen2.1-turbo-outpaint.json"),
          },
        }).trim(),
      });
      const receipt=path.join(verifyDir,"portable-smoke.json");
      fs.writeFileSync(receipt,JSON.stringify(result,null,2)+"\n");
      mark("smoke",{file:receipt,sha256:hashFile(receipt),indexHash});
    }
    for(const key of ["consistency","smoke"]){
      const receipt=state.steps[key];
      if(receipt.indexHash!==indexHash||hashFile(receipt.file)!==receipt.sha256)throw new Error("验收证明已改变 "+key);
    }
    source.verifyLock(root,lock);
    if(!git("tag","--list",tag))git("tag",tag,approved);
    source.verifyRelease(root,release);
    const remote=githubRelease({root,directory:release,scratch:verifyDir,version,commit:approved,previousVersion});
    return await publishVerifiedAssets({remote,files,state,save,commit:approved});
  } finally {
    fs.unlinkSync(lease);
  }
}

if(require.main===module) {
  const [command,version,checkpoint,extra]=process.argv.slice(2);
  (async()=>{
    if(extra||!versionPattern.test(version||""))throw new Error("用法 node release-tools/bendo-release.cjs preflight X.Y.Z | publish X.Y.Z --approved=<提交 SHA>");
    if(command==="preflight"&&!checkpoint) {
      const result=await preflight(version);
      console.log(JSON.stringify(result,null,2));
      if(!result.ok)process.exitCode=1;
    } else if(command==="publish"&&checkpoint?.startsWith("--approved=")) {
      console.log(JSON.stringify(await publish(version,checkpoint.slice(11)),null,2));
    } else throw new Error("未知发布操作或缺少授权提交");
  })().catch(error=>{console.error(error.message);process.exitCode=1;});
}
