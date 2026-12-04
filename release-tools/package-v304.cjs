'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{execFileSync}=require('node:child_process');
const A=require('./portable-baseline.cjs'),root=path.resolve(__dirname,'..'),home=path.join(root,'AI-OS-Portable-1.0.5-win-x64');
const version=process.env.AI_OS_RELEASE_VERSION;
if(!/^\d+\.\d+\.\d+$/.test(version))throw Error('Invalid AI_OS_RELEASE_VERSION: '+version);
const output=process.env.AI_OS_RELEASE_OUTPUT||'release';
if(!/^[a-z0-9-]+$/.test(output))throw Error('Invalid release output directory');
const {within}=require('./p0-integrity.cjs');
const rehearsal=process.env.AI_OS_RELEASE_REHEARSAL_DIR||'';
if(rehearsal&&!/^\.planning\/bendo-clipboard-release-qa\/rehearsal-[A-Za-z0-9_-]+$/.test(rehearsal))throw Error('Rehearsal output must use its isolated directory');
const runtimeId=version+'-win-x64',scope=within(root,rehearsal||'.planning/release-'+version),portable=path.join(scope,'portable'),release=path.join(scope,output);
const notesFile=path.join(scope,'RELEASE_NOTES_ZH.md'),notes=fs.readFileSync(notesFile,'utf8');
if(!notes.trim()||!notes.includes(version))throw Error('Missing release notes for the requested version');
const sourceTools=require('./release-source-sync.cjs'),sourceLock=JSON.parse(fs.readFileSync(path.join(scope,'source-lock.json'),'utf8'));
if(Boolean(sourceLock.rehearsal)!==Boolean(rehearsal))throw Error('Release and rehearsal snapshots must use separate scopes');
const verifySnapshot=()=>rehearsal?sourceTools.verifyDevelopmentSnapshot(root,sourceLock):sourceTools.verifyLock(root,sourceLock);
verifySnapshot();
if(sourceLock.version!==version)throw Error('Release source lock version mismatch');
try{execFileSync('git',['rev-parse','--verify','--quiet','refs/tags/v'+version],{cwd:root,stdio:'pipe'});throw Error('Version tag already exists; publish a new patch version');}
catch(error){if(error.status!==1)throw error;}
if(process.env.AI_OS_RELEASE_COMMIT&&process.env.AI_OS_RELEASE_COMMIT!==sourceLock.checkpoint.commit)throw Error('Release checkpoint mismatch');
const active=sourceLock.active,sourceRuntime=sourceLock.runtime;
const sha=require('./p0-integrity.cjs').hashFile;
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n');
const stageEntries=sourceLock.effective.filter(file=>['index.html','module-manifest.js','neon-workbench.html','desktop/startup.html'].includes(file.path));
const proofFile=process.env.AI_OS_CSS_COMPILER_PROOF||`.planning/release-${version}/css-proof/proof.json`;
process.env.AI_OS_CSS_COMPILER_PROOF=proofFile;
const gate=require('./css-source-preflight.cjs').assess(root);
if(!gate.releaseEligible)throw Error('CSS source release gate failed: '+JSON.stringify(gate.problems));
const proof=JSON.parse(fs.readFileSync(path.join(root,proofFile),'utf8'));
const stateFile=path.join(scope,'assembly-state.json');
const bind=crypto.createHash('sha256').update(JSON.stringify({
  lock:sha(path.join(scope,'source-lock.json')),proof:sha(path.join(root,proofFile)),notes:sha(notesFile),version,output,
})).digest('hex');
const state=fs.existsSync(stateFile)?JSON.parse(fs.readFileSync(stateFile,'utf8')):{bind,archives:{}};
if(state.bind!==bind||(!fs.existsSync(stateFile)&&(fs.existsSync(release)||fs.existsSync(portable))))throw Error('Assembly directory is already bound to different inputs');
function saveState(){
  const temporary=stateFile+'.tmp';
  write(temporary,state);
  fs.renameSync(temporary,stateFile);
}
saveState();
fs.mkdirSync(portable,{recursive:true});
fs.mkdirSync(release,{recursive:true});
const runtime=path.join(portable,'.ai-runtime/versions',runtimeId);
function copyLockedFiles(files, fromRoot, toRoot) {
 for(const file of files){
  const from=within(fromRoot,file.path),to=within(toRoot,file.path);
  fs.mkdirSync(path.dirname(to),{recursive:true});
  if(!fs.existsSync(to)||fs.statSync(to).size!==file.size||sha(to)!==file.sha256)fs.copyFileSync(from,to);
  if(fs.statSync(to).size!==file.size||sha(to)!==file.sha256)throw Error('Runtime copy mismatch: '+file.path);
 }
}
function archive(source,files,name,prefix=''){
 const destination=path.join(release,name),partial=destination+'.partial';
 const input=crypto.createHash('sha256').update(JSON.stringify([prefix,files])).digest('hex');
 const prior=state.archives[name];
 if(prior?.input===input&&fs.existsSync(destination)&&fs.statSync(destination).size===prior.size&&sha(destination)===prior.sha256)return;
 if(fs.existsSync(partial))fs.unlinkSync(partial);
 A.zipFiles(source,files,partial,prefix);
 const next={input,size:fs.statSync(partial).size,sha256:sha(partial)};
 fs.renameSync(partial,destination);
 state.archives[name]=next;
 saveState();
}
const app=path.join(runtime,'resources/app');
copyLockedFiles(sourceLock.nativeFiles,sourceRuntime,runtime);
copyLockedFiles(sourceLock.effective.filter(file=>file.origin==='active-runtime'),sourceLock.app,app);
copyLockedFiles(sourceLock.effective.filter(file=>file.origin==='fixed-stage'),sourceLock.stage,app);
copyLockedFiles(sourceLock.launcher,home,portable);
fs.writeFileSync(path.join(portable,'.ai-runtime/.active-runtime'),runtimeId+'\n');
write(path.join(portable,'ai-os-portable.json'),{product:'AI OS',version,format:1,portable:true,dataDirectory:'data',runtimeDirectory:'.ai-runtime/versions/'+runtimeId,versionsDirectory:'.ai-runtime/versions',activePointer:'.ai-runtime/.active-runtime'});
fs.mkdirSync(path.join(portable,'data'),{recursive:true});
const sourceSync=require('./release-source-sync.cjs').assess(root,app);
if(!sourceSync.ok)throw Error('Release source synchronization failed: '+JSON.stringify(sourceSync.problems));
write(path.join(release,'release-source-sync.json'),sourceSync);
verifySnapshot();
sourceTools.verifyEffective(app,sourceLock);
if(sha(path.join(app,'desktop/portable-launcher/BenDo.exe'))!==sha(path.join(portable,'BenDo.exe')))throw Error('Portable and update launcher payloads differ');
const previewVerification = require('../neon-workbench/visual-presets-build.cjs')
  .verifyReleasePreviews(path.join(root, 'neon-workbench'), app);
write(path.join(release,'visual-preview-verification.json'), previewVerification);
write(path.join(release,'release-source-lock.json'),sourceLock);
require('./canvas-representation-contract.cjs').assertCanvasRepresentationCompatible(
 fs.readFileSync(path.join(app,'script.js'),'utf8'),
 fs.readFileSync(path.join(app,'canvas-representation-host.js'),'utf8'),
 app
);
const pkg=JSON.parse(fs.readFileSync(path.join(app,'package.json'),'utf8'));pkg.version=version;fs.writeFileSync(path.join(app,'package.json'),JSON.stringify(pkg,null,2)+'\n');
const manifest={format:1,product:'AI OS',version,runtime:runtimeId,platform:'win32',arch:'x64',minUpdaterVersion:1,
  compatibility:{nodeMajor:24,electron:'44.1.1',nativeRuntimeChange:'full-runtime-update-required'},
  authentication:{mode:'github-release-assets',repository:'Qlh430/SuperQAI',publisherDigitalSignature:false},
  protocolEvolution:'Deliver a format-1 updater bridge before any future manifest protocol change.',
  components:A.componentRecords(A.records(app).filter(f=>f.path!=='ai-os-components.json'),version),
  runtimeFiles:A.records(runtime).filter(f=>f.path!=='resources/app/ai-os-components.json')};
for(const c of manifest.components){const fileName=`AI-OS-Component-${version}-${c.id}.zip`;archive(app,c.files,fileName,c.id);c.asset={fileName,size:state.archives[fileName].size,sha256:state.archives[fileName].sha256};}
// Persist component asset metadata back into the runtime after all exact archives exist.
fs.writeFileSync(path.join(app,'ai-os-components.json'),JSON.stringify(manifest,null,2)+'\n');fs.writeFileSync(path.join(release,'ai-os-components.json'),JSON.stringify(manifest,null,2)+'\n');
const portableFiles=A.records(portable),treeHash=crypto.createHash('sha256').update(JSON.stringify(portableFiles)).digest('hex');
write(path.join(release,'portable-files.json'),{format:1,product:'AI OS',version,treeHash,files:portableFiles});
const runtimeZip='BenDo-Runtime-'+runtimeId+'.zip';archive(runtime,A.records(runtime),runtimeZip,runtimeId);
write(path.join(release,'ai-os-update.json'),{format:1,product:'AI OS',version,platform:'win32',arch:'x64',minUpdaterVersion:1,fileName:runtimeZip,size:fs.statSync(path.join(release,runtimeZip)).size,sha256:sha(path.join(release,runtimeZip)),components:{fileName:'ai-os-components.json',size:fs.statSync(path.join(release,'ai-os-components.json')).size,sha256:sha(path.join(release,'ai-os-components.json'))},authentication:{mode:'github-release-assets',repository:'Qlh430/SuperQAI',publisherDigitalSignature:false}});
require('../host-sources/app/desktop/update-install.js').validateRuntime(portable,runtimeId);
const portableZip='BenDo-v'+version+'-win-x64-Portable.zip';archive(portable,portableFiles,portableZip);
const privacy={files:portableFiles.length,forbiddenPaths:[],literalFindings:[],textFiles:0,textBytes:0};
for(const f of portableFiles){if(/(^|\/)(?:data|output|\.git|\.planning|\.env|test-fixtures|\.desktop)(\/|$)|\.(?:sqlite(?:-wal|-shm)?|db|pem|pfx|key|log)$/i.test(f.path))privacy.forbiddenPaths.push(f.path);if(!/\.(?:js|cjs|mjs|css|html|json|svg|md|txt|yml|yaml|example)$/i.test(f.path))continue;const s=fs.readFileSync(path.join(portable,...f.path.split('/')),'utf8');privacy.textFiles++;privacy.textBytes+=Buffer.byteLength(s);for(const [kind,re] of [['private-key',/-----BEGIN (?:[A-Z ]*PRIVATE KEY)-----/],['github-token',/gh[pousr]_[A-Za-z0-9]{30,}/],['openai-key',/\bsk-(?:proj-)?[A-Za-z0-9_-]{35,}/],['aws-access-key',/\bAKIA[A-Z0-9]{16}\b/]])if(re.test(s))privacy.literalFindings.push({path:f.path,kind});}
privacy.ok=!privacy.forbiddenPaths.length&&!privacy.literalFindings.length;if(!privacy.ok)throw Error('Privacy audit failed: '+JSON.stringify(privacy));write(path.join(release,'privacy-audit.json'),privacy);write(path.join(release,'production-source-gate.json'),gate);
write(path.join(release,`v${version}-source-proof.json`),proof);
write(path.join(release,'release-provenance.json'),{version,repository:'https://github.com/Qlh430/SuperQAI',sourceBranch:sourceLock.checkpoint.branch,sourceCommit:sourceLock.checkpoint.commit,sourceLockSha256:sha(path.join(release,'release-source-lock.json')),activeRuntime:active,runtimeId,stageEntries:stageEntries.map(({path,size,sha256})=>({path,size,sha256})),compilerProofSha256:sha(path.join(root,process.env.AI_OS_CSS_COMPILER_PROOF)),compilerOutputs:proof.rounds[0].outputs,productionSourceGate:{ok:gate.ok,releaseEligible:gate.releaseEligible},assemblyToolSha256:sha(__filename)});
fs.writeFileSync(path.join(release,'RELEASE_NOTES_ZH.md'),notes);
const sums=[];for(const f of A.records(release).filter(f=>!['SHA256SUMS.txt','release-files.json'].includes(f.path)))sums.push(`${f.sha256}  ${f.path}`);fs.writeFileSync(path.join(release,'SHA256SUMS.txt'),sums.join('\n')+'\n');
verifySnapshot();
write(path.join(release,'release-files.json'),{version,status:rehearsal?'REHEARSAL':'READY',sourceCommit:sourceLock.checkpoint.commit,files:A.records(release).filter(file=>file.path!=='release-files.json')});
console.log(JSON.stringify({version,activeRuntime:active,runtimeId,portableFileCount:portableFiles.length,portableZip:{fileName:portableZip,size:fs.statSync(path.join(release,portableZip)).size,sha256:sha(path.join(release,portableZip))},runtimeZip:{fileName:runtimeZip,size:fs.statSync(path.join(release,runtimeZip)).size,sha256:sha(path.join(release,runtimeZip))},components:manifest.components.map(c=>c.asset),privacyOk:privacy.ok,cssReleaseEligible:gate.releaseEligible,release},null,2));
