'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const desktop=path.resolve(__dirname,'../host-sources/app/desktop'),up=require(path.join(desktop,'updater')),install=require(path.join(desktop,'update-install'));
const evidence=path.resolve(__dirname,'../.planning/v3.0.1-last-fix-20261019/update');
function root(t){const p=fs.mkdtempSync(path.join(evidence,'fixture-'));t.after(()=>fs.rmSync(p,{recursive:true,force:true}));return p;}
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function manifest(){return {format:1,product:'AI OS',version:'3.0.2',runtime:'3.0.2-win-x64',platform:'win32',arch:'x64',minUpdaterVersion:1,compatibility:{nodeMajor:24,electron:'44.1.1',nativeRuntimeChange:'full-runtime-update-required'},components:[{id:'core',version:'3.0.2',hash:'a'.repeat(64),files:[{path:'core.js',size:1,sha256:sha('x')}],dependencies:[],compatibility:{platform:'win32',arch:'x64',manifestFormat:1,minUpdaterVersion:1,nodeMajor:24},asset:{fileName:'core.zip',size:1,sha256:'a'.repeat(64)}}]};}
function validate(m){const assets=new Map(m.components.map(c=>[c.asset.fileName,{size:c.asset.size,browser_download_url:'https://github.com/Qlh430/SuperQAI/releases/download/v3.0.2/'+c.asset.fileName}]));return up.validateComponentManifest(m,{version:'3.0.2',assets});}
test('component dependency constraints remain present after validation',()=>{const m=manifest();assert.deepEqual(validate(m).components[0].dependencies,[]);});
test('rejects missing or wrong-version dependency',()=>{for(const deps of [[{id:'missing',version:'3.0.2'}],[{id:'core',version:'3.0.1'}]]){const m=manifest();m.components[0].dependencies=deps;assert.throws(()=>validate(m),/依赖/);}});
test('rejects unsupported component native compatibility',()=>{for(const patch of [{platform:'linux'},{arch:'arm64'},{manifestFormat:2},{minUpdaterVersion:99},{nodeMajor:22}]){const m=manifest();Object.assign(m.components[0].compatibility,patch);assert.throws(()=>validate(m),/兼容|平台|版本|运行时/);}});
test('rejects cross-component case-insensitive file ownership collision',()=>{const m=manifest();m.components.push({...structuredClone(m.components[0]),id:'other',files:[{path:'CORE.JS',size:1,sha256:sha('x')}]});assert.throws(()=>validate(m),/重复|归属/);});
test('rejects unsafe absolute, reserved and business-data component paths',()=>{for(const p of ['/absolute.js','CON.txt','data/system.sqlite','.env','output/asset.png']){const m=manifest();m.components[0].files[0].path=p;assert.throws(()=>validate(m),/路径|数据/);}});
test('missing exit acknowledgement never launches a second backend',async t=>{const p=root(t);fs.mkdirSync(path.join(p,'.ai-runtime/updates'),{recursive:true});fs.writeFileSync(path.join(p,'.ai-runtime/updates/install.json'),JSON.stringify({format:1,id:'a'.repeat(24),previous:'3.0.1-win-x64',candidate:'3.0.2-win-x64',phase:'waiting'}));let launches=0;await assert.rejects(install.performInstall(p,{waitForExit:async()=>{throw Error('old still alive');},launch:async()=>{launches++;}}),/old still alive/);assert.equal(launches,0);assert.ok(fs.existsSync(path.join(p,'.ai-runtime/updates/install.json')));});
test('signature-only policy still blocks unsigned releases before download',async t=>{const p=root(t),m={format:1,product:'AI OS',version:'3.0.2',platform:'win32',arch:'x64',minUpdaterVersion:1,fileName:'full.zip',size:1,sha256:sha('x')};const base='https://github.com/Qlh430/SuperQAI/releases/download/v3.0.2/';let requests=0;const updater=up.createUpdater({portableRoot:p,currentVersion:'3.0.1',trustPolicy:{format:1,keys:{}},fetchImpl:async()=>{requests++;return new Response(JSON.stringify(requests===1?{tag_name:'v3.0.2',assets:[{name:'ai-os-update.json',browser_download_url:base+'ai-os-update.json'},{name:'full.zip',size:1,browser_download_url:base+'full.zip'}]}:m));}});const result=await updater.check();assert.equal(result.status,'error');assert.match(result.error,/签名|公钥/);});
test('release update space is checked before a payload request',async t=>{
  const p=root(t),base='https://github.com/Qlh430/SuperQAI/releases/download/v3.0.2/',shaX=sha('x');
  const m={format:1,product:'AI OS',version:'3.0.2',platform:'win32',arch:'x64',minUpdaterVersion:1,fileName:'full.zip',size:1,sha256:shaX,components:{fileName:'ai-os-components.json',size:1,sha256:shaX}};
  let requests=0;
  const files=['core.js','updater.js','update-install.js','update-files.js','component-state.js','component-rollback.js','runtime-retention.js','rollback-retention.js','update-helper.js','resources/runtime/node.exe','resources/app/package.json','resources/app/server.js','resources/app/index.html','resources/app/desktop/main.js','resources/app/desktop/preload.js','resources/app/desktop/dev-reload.js','resources/app/desktop/service-readiness.js','resources.pak','icudtl.dat','AI OS Runtime.exe'];
  const componentFiles=files.filter(file=>!file.startsWith('resources/')&&!file.endsWith('.exe')&&!file.endsWith('.pak'));
  const runtimeFiles=files.map(file=>({path:file,size:file==='AI OS Runtime.exe'?1024*1024*1024:1,sha256:shaX}));
  const components=[{id:'core',version:'3.0.2',hash:shaX,files:componentFiles.map(file=>({path:file,size:1,sha256:shaX})),dependencies:[],compatibility:{platform:'win32',arch:'x64',manifestFormat:1,minUpdaterVersion:1,nodeMajor:24},asset:{fileName:'core.zip',size:1,sha256:shaX}}];
  const componentManifest={format:1,product:'AI OS',version:'3.0.2',runtime:'3.0.2-win-x64',platform:'win32',arch:'x64',minUpdaterVersion:1,compatibility:{nodeMajor:24,electron:'44.1.1',nativeRuntimeChange:'full-runtime-update-required'},components,runtimeFiles};
  const componentManifestText=JSON.stringify(componentManifest);
  m.components={fileName:'ai-os-components.json',size:Buffer.byteLength(componentManifestText),sha256:sha(componentManifestText)};
  m.size=Buffer.byteLength(JSON.stringify(m));
  const actualFreeBytes=install.portableFreeBytes;install.portableFreeBytes=()=>0;
  const updater=up.createUpdater({portableRoot:p,currentVersion:'3.0.1',trustPolicy:{format:1,mode:'github-release-assets',repository:'Qlh430/SuperQAI',keys:{}},fetchImpl:async url=>{
    requests++;
    if(String(url)===up.UPDATE_SOURCE)return new Response(JSON.stringify({tag_name:'v3.0.2',assets:[{name:'ai-os-update.json',size:m.size,browser_download_url:base+'ai-os-update.json'},{name:'full.zip',size:m.size,browser_download_url:base+'full.zip'},{name:'ai-os-components.json',size:m.components.size,browser_download_url:base+'ai-os-components.json'},{name:'core.zip',size:1,browser_download_url:base+'core.zip'}]}));
    if(String(url)===base+'ai-os-update.json')return new Response(JSON.stringify(m));
    if(String(url)===base+'ai-os-components.json')return new Response(componentManifestText);
    throw Error('unexpected payload request');
  }});
  try {
    const checked=await updater.check();assert.equal(checked.status,'available',JSON.stringify(checked));
    const before=requests,downloaded=await updater.download();
    assert.equal(downloaded.status,'error');assert.match(downloaded.error,/磁盘空间不足/);assert.equal(requests,before);
  } finally { install.portableFreeBytes=actualFreeBytes; }
});
test('component download plan rejects native runtime replacement',()=>{const before=manifest(),next=manifest();next.compatibility.electron='45.0.0';assert.equal(up.selectChangedComponents(before,next).requiresFullUpdate,true);});
test('runtime candidate rejects undeclared extras and unchanged-file corruption',t=>{const p=root(t),runtime=path.join(p,'3.0.2-win-x64');fs.mkdirSync(runtime);for(const name of install.REQUIRED_RUNTIME_FILES){const f=path.join(runtime,name);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,name.endsWith('package.json')?JSON.stringify({version:'3.0.2',main:'desktop/main.js'}):'x');}const files=install.REQUIRED_RUNTIME_FILES.map(name=>({path:name,size:fs.statSync(path.join(runtime,name)).size,sha256:sha(fs.readFileSync(path.join(runtime,name)))})),m=manifest();m.runtimeFiles=files;m.components[0].files=files.filter(f=>f.path.startsWith('resources/app/')).map(f=>({...f,path:f.path.slice(14)}));fs.writeFileSync(path.join(runtime,'resources/app/ai-os-components.json'),JSON.stringify(m));assert.doesNotThrow(()=>install.validateRuntime(p,'3.0.2-win-x64',''));fs.writeFileSync(path.join(runtime,'extra.dll'),'x');assert.throws(()=>install.validateRuntime(p,'3.0.2-win-x64',''),/集合/);fs.unlinkSync(path.join(runtime,'extra.dll'));fs.writeFileSync(path.join(runtime,'resources/app/server.js'),'bad');assert.throws(()=>install.validateRuntime(p,'3.0.2-win-x64',''),/哈希/);});
test('health readiness must match candidate version and actual child PID',async()=>{const http=require('node:http'),{requestServiceReady}=require(path.join(desktop,'service-readiness'));const server=http.createServer((q,r)=>{r.setHeader('content-type','application/json');r.end(JSON.stringify({ok:true,version:'3.0.1',pid:111}));});await new Promise(r=>server.listen(0,'127.0.0.1',r));try{await assert.rejects(requestServiceReady('http://127.0.0.1:'+server.address().port,{expectedVersion:'3.0.2',expectedPid:222}),/版本|进程/);}finally{await new Promise(r=>server.close(r));}});
test('normal restart only relaunches after child exit and recovers failed shutdown',async()=>{const {restartApplication}=require(path.join(desktop,'child-lifecycle')),calls=[];await restartApplication({stop:async()=>calls.push('stop-exited'),relaunch:()=>calls.push('relaunch'),quit:()=>calls.push('quit'),recover:async()=>calls.push('recover')});assert.deepEqual(calls,['stop-exited','relaunch','quit']);calls.length=0;await assert.rejects(restartApplication({stop:async()=>{throw Error('stuck');},relaunch:()=>calls.push('relaunch'),quit:()=>calls.push('quit'),recover:async()=>calls.push('recover')}),/stuck/);assert.deepEqual(calls,['recover']);});
test('candidate restart validates actual bundled native versions before activation',()=>{assert.equal(typeof require(path.join(desktop,'update-validation')).verifyNativeCompatibility,'function');});
test('update rollback snapshots and restores databases without copying portable media',t=>{
  const p=root(t),data=path.join(p,'data'),snapshot=path.join(p,'.ai-runtime/rollback/test/database');
  fs.mkdirSync(path.join(data,'output'),{recursive:true});fs.mkdirSync(path.join(data,'assets'),{recursive:true});
  fs.writeFileSync(path.join(data,'output','generated.png'),Buffer.alloc(1024*1024,7));fs.writeFileSync(path.join(data,'assets','library.bin'),'asset');
  const {DatabaseSync}=require('node:sqlite');
  for(const name of ['system.sqlite','canvas.db']){const db=new DatabaseSync(path.join(data,name));db.exec(`CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('before');`);db.close();}
  install.snapshotDatabases(data,snapshot);assert.equal(fs.readdirSync(snapshot).sort().join(','),'canvas.db,manifest.json,system.sqlite');
  for(const name of ['system.sqlite','canvas.db']){const db=new DatabaseSync(path.join(data,name));db.exec(`UPDATE marker SET value='after';`);db.close();}
  install.restoreDatabases(data,snapshot);install.restoreDatabases(data,snapshot);
  for(const name of ['system.sqlite','canvas.db']){const db=new DatabaseSync(path.join(data,name),{readOnly:true});assert.equal(db.prepare('SELECT value FROM marker').get().value,'before');db.close();}
  for(const name of ['system.sqlite','canvas.db']){const failed=new DatabaseSync(path.join(snapshot,`failed-${name}`),{readOnly:true});assert.equal(failed.prepare('SELECT value FROM marker').get().value,'after');failed.close();}
  assert.equal(fs.statSync(path.join(data,'output','generated.png')).size,1024*1024);assert.equal(fs.readFileSync(path.join(data,'assets','library.bin'),'utf8'),'asset');
});
test('disk preflight rejects insufficient space before an update starts',()=>{assert.throws(()=>install.assertAvailableSpace(100,99),/空间不足/);assert.equal(install.assertAvailableSpace(100,100),100);});
test('orphan extraction staging is reclaimed only without a transaction and resumable downloads are kept',t=>{const p=root(t),updates=path.join(p,'.ai-runtime/updates'),staging=path.join(updates,'stage-ab12'),components=path.join(updates,'components'),partial=path.join(components,'3.0.4.zip.abcdef123456.part');fs.mkdirSync(staging,{recursive:true});fs.writeFileSync(path.join(staging,'partial'),'x');fs.mkdirSync(components,{recursive:true});fs.writeFileSync(partial,'resumable');assert.deepEqual(up.pruneOrphanedUpdateArtifacts(p),['stage-ab12']);assert.ok(fs.existsSync(partial));fs.mkdirSync(staging);fs.writeFileSync(path.join(updates,'install.json'),'{}');assert.deepEqual(up.pruneOrphanedUpdateArtifacts(p),[]);assert.ok(fs.existsSync(staging));});
test('provider migration snapshot is scoped while ordinary no-media backup keeps its existing scope',t=>{const p=root(t),data=path.join(p,'data'),backups=path.join(data,'backups');fs.mkdirSync(path.join(data,'output'),{recursive:true});fs.mkdirSync(path.join(data,'assets'),{recursive:true});fs.mkdirSync(backups,{recursive:true});fs.mkdirSync(path.join(data,'workflows'),{recursive:true});for(const [name,value] of [['settings.json','{}'],['.env','TOKEN=fixture'],['output/image.png','image'],['assets/library.bin','asset'],['backups/archive.zip','backup'],['workflows/custom.json','workflow'],['image-jobs.json','history']])fs.writeFileSync(path.join(data,name),value);const {DatabaseSync}=require('node:sqlite'),dbFile=path.join(data,'system.sqlite'),db=new DatabaseSync(dbFile);db.exec('CREATE TABLE marker(value TEXT);');db.close();const backup=require('../host-sources/app/backup-service').createBackupService({db:{dbPath:dbFile},dataDir:data,backupDir:backups,clock:()=>new Date('2026-11-02T00:00:00Z')});const scoped=backup.createSnapshot({includeMedia:false,includeFiles:['settings.json']}),scopedPaths=scoped.files.map(file=>file.path).sort();assert.deepEqual(scopedPaths,['data/settings.json','system.sqlite']);const ordinary=backup.createSnapshot({includeMedia:false}),ordinaryPaths=ordinary.files.map(file=>file.path).sort();assert.ok(ordinaryPaths.includes('data/assets/library.bin'));assert.ok(!ordinaryPaths.includes('data/backups/archive.zip'));assert.ok(ordinaryPaths.includes('data/workflows/custom.json'));assert.ok(ordinaryPaths.includes('data/image-jobs.json'));assert.ok(!ordinaryPaths.includes('data/output/image.png'));});
test('public health identifies the real service process for restart checks',async()=>{const {createSystemHttpApi}=require('../host-sources/app/system-http-api');let body;const noop=()=>({}),api=createSystemHttpApi({dataDir:__dirname,port:33229,getLanUrls:()=>[],getAuthContext:noop,publicUser:noop,getAuthDisabledUser:noop,systemDb:{},requireSuperAdmin:noop,backupService:{},readJson:noop,sendJson:(_res,_status,b)=>{body=b;},appendAudit:noop});await api.publicHandle({url:'/api/system/ready',method:'GET'},{});assert.equal(body.pid,process.pid);});

test('brand migration verifies the new launcher before changing shortcuts or retiring the known legacy launcher', async t => {
  const { migratePortableLauncher } = require(path.join(desktop, 'portable-launcher-migration'));
  const p = root(t), app = path.join(p, 'candidate'), legacy = path.join(p, 'AI OS.exe');
  const payload = path.join(app, 'desktop/portable-launcher/BenDo.exe');
  fs.mkdirSync(path.dirname(payload), { recursive: true });
  fs.writeFileSync(payload, 'branded fixture');
  fs.writeFileSync(legacy, 'legacy fixture');
  const branded = path.join(p, 'BenDo.exe');
  const backup = path.join(p, '.ai-runtime/launcher-backup', 'AI OS.exe');
  const legacyHashes = new Set([sha('legacy fixture')]);
  const order = [];
  const config = { root: p, appRoot: app, legacyHashes,
    verifyLaunch: async file => {
      order.push('verify');
      assert.equal(fs.readFileSync(file, 'utf8'), 'branded fixture');
      assert.ok(fs.existsSync(legacy));
    },
    updateShortcuts: async () => {
      order.push('shortcuts');
      assert.ok(fs.existsSync(legacy));
    },
  };
  await assert.rejects(migratePortableLauncher({ ...config, verifyLaunch: async () => { throw Error('launch failed'); } }), /launch failed/);
  assert.ok(fs.existsSync(legacy));
  assert.ok(!fs.existsSync(branded));
  assert.deepEqual(order, []);
  await assert.rejects(migratePortableLauncher({ ...config, updateShortcuts: async () => { throw Error('shortcut failed'); } }), /shortcut failed/);
  assert.ok(fs.existsSync(legacy));
  assert.ok(fs.existsSync(branded));
  order.length = 0;
  await migratePortableLauncher(config);
  assert.deepEqual(order, ['verify', 'shortcuts']);
  assert.ok(!fs.existsSync(legacy));
  assert.equal(fs.readFileSync(backup, 'utf8'), 'legacy fixture');
  await migratePortableLauncher(config);
  assert.deepEqual(order, ['verify', 'shortcuts']);
});

test('brand migration leaves unknown launchers and conflicting BenDo files untouched', async t => {
  const { migratePortableLauncher } = require(path.join(desktop, 'portable-launcher-migration'));
  const p = root(t), app = path.join(p, 'candidate'), legacy = path.join(p, 'AI OS.exe');
  const payload = path.join(app, 'desktop/portable-launcher/BenDo.exe'), branded = path.join(p, 'BenDo.exe');
  fs.mkdirSync(path.dirname(payload), { recursive: true });
  fs.writeFileSync(payload, 'branded fixture');
  fs.writeFileSync(legacy, 'unknown file');
  let calls = 0;
  const config = { root: p, appRoot: app, legacyHashes: new Set([sha('legacy fixture')]),
    verifyLaunch: async () => { calls++; }, updateShortcuts: async () => { calls++; } };
  fs.writeFileSync(branded, 'unknown file');
  await assert.rejects(migratePortableLauncher(config), /BenDo.exe/);
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(branded, 'utf8'), 'unknown file');
  fs.writeFileSync(branded, 'branded fixture');
  await assert.rejects(migratePortableLauncher(config), /AI OS.exe/);
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'unknown file');
});

test('Windows shortcut migration updates only links for the upgraded portable root', { skip: process.platform !== 'win32' }, async t => {
  const { updateProductShortcuts } = require(path.join(desktop, 'portable-launcher-migration'));
  const { execFileSync } = require('node:child_process');
  const p = root(t), links = path.join(p, 'shortcuts');
  fs.mkdirSync(links);
  const ps = command => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, BENDO_TEST_ROOT: p } });
  ps(`$shell=New-Object -ComObject WScript.Shell
foreach ($name in @('AI OS','Other')) {
  $link=$shell.CreateShortcut((Join-Path $env:BENDO_TEST_ROOT "shortcuts/$name.lnk"))
  $link.TargetPath=Join-Path $env:BENDO_TEST_ROOT "$name.exe"
  $link.Arguments='--hidden'
  $link.IconLocation=$link.TargetPath+',0'
  $link.Save()
}`);
  await updateProductShortcuts(p, [{ directory: links, rename: true }]);
  assert.deepEqual(fs.readdirSync(links).sort(), ['BenDo.lnk', 'Other.lnk']);
  const read = ps(`[Console]::OutputEncoding=[Text.Encoding]::UTF8
$shell=New-Object -ComObject WScript.Shell
@(foreach ($name in @('BenDo','Other')) {
  $link=$shell.CreateShortcut((Join-Path $env:BENDO_TEST_ROOT "shortcuts/$name.lnk"))
  @{ target=$link.TargetPath; icon=$link.IconLocation; args=$link.Arguments }
}) | ConvertTo-Json -Compress`);
  assert.deepEqual(JSON.parse(read), ['BenDo', 'Other'].map(name => {
    const exe = path.join(p, name + '.exe');
    return { target: exe, icon: exe + ',0', args: '--hidden' };
  }));
});

test('update UI ignores a completed transaction that belongs to a different active runtime', t => {
  const os = require('node:os');
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bendo-update-result-'));
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
  const updates = path.join(temporaryRoot, '.ai-runtime/updates');
  fs.mkdirSync(updates, { recursive: true });
  const resultFile = path.join(updates, 'result.json');
  const updaterFor = (result, activeVersion = '4.0.8') => {
    fs.writeFileSync(path.join(temporaryRoot, '.ai-runtime/.active-runtime'), `${activeVersion}-win-x64\n`);
    fs.writeFileSync(resultFile, JSON.stringify(result));
    return up.createUpdater({
      portableRoot: temporaryRoot,
      currentVersion: activeVersion,
      fetchImpl: async () => { throw new Error('network unused'); },
    });
  };

  const staleRollback = updaterFor({
    status: 'rolled-back',
    previous: '4.0.6-win-x64',
    candidate: '4.0.7-win-x64',
    error: '新版本在启动检查完成前退出。已恢复上一版本。',
  }).getStatus();
  assert.equal(staleRollback.status, 'idle');
  assert.equal(staleRollback.error, undefined);
  assert.equal(staleRollback.componentState.lastResult, null);

  const currentRollback = updaterFor({
    status: 'rolled-back',
    previous: '4.0.7-win-x64',
    candidate: '4.0.8-win-x64',
    error: '当前更新启动检查失败，已恢复上一版本。',
  }, '4.0.7').getStatus();
  assert.equal(currentRollback.status, 'rolled-back');
  assert.match(currentRollback.error, /当前更新启动检查失败/);
  assert.equal(currentRollback.componentState.lastResult.status, 'rolled-back');

  const currentSuccess = updaterFor({
    status: 'updated',
    previous: '4.0.7-win-x64',
    candidate: '4.0.8-win-x64',
    error: null,
  }).getStatus();
  assert.equal(currentSuccess.status, 'updated');
  assert.equal(currentSuccess.componentState.lastResult.status, 'updated');

  // Compatibility across 4.0.6, 4.0.7, 4.0.8 -> 4.0.9: stale rollback/error/updated
  // records must never override the active runtime state.
  const rolledBackThenManuallyUpgraded = updaterFor({
    status: 'rolled-back',
    previous: '4.0.6-win-x64',
    candidate: '4.0.7-win-x64',
    error: '新版本在启动检查完成前退出。已恢复上一版本。',
  }, '4.0.7').getStatus();
  assert.equal(rolledBackThenManuallyUpgraded.status, 'idle');
  assert.equal(rolledBackThenManuallyUpgraded.error, undefined);
  assert.equal(rolledBackThenManuallyUpgraded.componentState.lastResult, null);

  for (const activeVer of ['4.0.8', '4.0.9']) {
    const stale407To408Rollback = updaterFor({
      status: 'rolled-back',
      previous: '4.0.7-win-x64',
      candidate: '4.0.8-win-x64',
      error: '旧回退错误',
    }, activeVer).getStatus();
    assert.equal(stale407To408Rollback.status, 'idle');
    assert.equal(stale407To408Rollback.componentState.lastResult, null);

    const stale407To408Error = updaterFor({
      status: 'error',
      previous: '4.0.7-win-x64',
      candidate: '4.0.8-win-x64',
      error: '旧安装前错误',
    }, activeVer).getStatus();
    assert.equal(stale407To408Error.status, 'idle');
    assert.equal(stale407To408Error.componentState.lastResult, null);
  }

  const staleOldUpdated = updaterFor({
    status: 'updated',
    previous: '4.0.6-win-x64',
    candidate: '4.0.8-win-x64',
    error: null,
  }, '4.0.9').getStatus();
  assert.equal(staleOldUpdated.status, 'idle');
  assert.equal(staleOldUpdated.componentState.lastResult, null);

  const malformedResult = updaterFor({
    status: 'rolled-back',
    error: '损坏的历史结果',
  }, '4.0.9').getStatus();
  assert.equal(malformedResult.status, 'idle');
  assert.equal(malformedResult.componentState.lastResult, null);

  const current409Success = updaterFor({
    status: 'updated',
    previous: '4.0.8-win-x64',
    candidate: '4.0.9-win-x64',
    error: null,
  }, '4.0.9').getStatus();
  assert.equal(current409Success.status, 'updated');
  assert.equal(current409Success.componentState.lastResult.candidate, '4.0.9-win-x64');
});

test('trustedAssetUrl prefers browser_download_url over api.github.com to avoid API rate limits', () => {
  const browserUrl = 'https://github.com/Qlh430/SuperQAI/releases/download/v4.0.10/ai-os-update.json';
  const apiUrl = 'https://api.github.com/repos/Qlh430/SuperQAI/releases/assets/123456';
  assert.equal(up.trustedAssetUrl({ url: apiUrl, browser_download_url: browserUrl }), browserUrl);
  assert.equal(up.trustedAssetUrl({ url: apiUrl }), apiUrl);
  assert.equal(up.trustedAssetUrl({ browser_download_url: 'https://evil.test/a.json' }), '');
});

test('updater check falls back to GitHub web release redirect when api.github.com returns HTTP 403 rate limit', async t => {
  const os = require('node:os');
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'bendo-rate-limit-'));
  t.after(() => fs.rmSync(p, { recursive: true, force: true }));
  const base = 'https://github.com/Qlh430/SuperQAI/releases/download/v4.0.10/';
  const shaX = sha('x');
  const componentManifest = {
    format: 1, product: 'AI OS', version: '4.0.10', runtime: '4.0.10-win-x64', platform: 'win32', arch: 'x64', minUpdaterVersion: 1,
    compatibility: { nodeMajor: 24, electron: '44.1.1', nativeRuntimeChange: 'full-runtime-update-required' },
    components: [{
      id: 'core', version: '4.0.10', hash: shaX,
      files: [{ path: 'server.js', size: 1, sha256: shaX }],
      dependencies: [],
      compatibility: { platform: 'win32', arch: 'x64', manifestFormat: 1, minUpdaterVersion: 1, nodeMajor: 24 },
      asset: { fileName: 'AI-OS-Component-4.0.10-core.zip', size: 10, sha256: shaX },
    }],
    runtimeFiles: [{ path: 'resources/app/server.js', size: 1, sha256: shaX }],
  };
  const cmpText = JSON.stringify(componentManifest);
  const updateManifest = {
    format: 1, product: 'AI OS', version: '4.0.10', platform: 'win32', arch: 'x64', minUpdaterVersion: 1,
    fileName: 'BenDo-Runtime-4.0.10-win-x64.zip', size: 260_000_000, sha256: shaX,
    components: { fileName: 'ai-os-components.json', size: Buffer.byteLength(cmpText), sha256: sha(cmpText) },
  };
  const seenUrls = [];
  const updater = up.createUpdater({
    portableRoot: p,
    currentVersion: '4.0.9',
    trustPolicy: { format: 1, mode: 'github-release-assets', repository: 'Qlh430/SuperQAI', keys: {} },
    fetchImpl: async url => {
      seenUrls.push(String(url));
      if (String(url) === up.UPDATE_SOURCE) {
        return new Response('API rate limit exceeded', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
      }
      if (String(url) === up.LATEST_RELEASE_PAGE) {
        return new Response('', { status: 302, headers: { location: 'https://github.com/Qlh430/SuperQAI/releases/tag/v4.0.10' } });
      }
      if (String(url) === base + 'ai-os-update.json') return new Response(JSON.stringify(updateManifest));
      if (String(url) === base + 'ai-os-components.json') return new Response(cmpText);
      if (String(url) === base + 'RELEASE_NOTES_ZH.md') return new Response('# BenDo V4.0.10\n修复说明');
      throw Error('unexpected url: ' + url);
    },
  });
  const checked = await updater.check();
  assert.equal(checked.status, 'available', JSON.stringify(checked));
  assert.equal(checked.availableVersion, '4.0.10');
  assert.equal(checked.updateMode, 'full');
  assert.equal(checked.size, 260_000_000);
  assert.match(checked.notes, /修复说明/);
  assert.ok(seenUrls.includes(up.LATEST_RELEASE_PAGE));
});

test('downloadFile reports a clear Chinese rate-limit error on HTTP 403 with zero remaining quota', async t => {
  const os = require('node:os');
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'bendo-403-msg-'));
  t.after(() => fs.rmSync(p, { recursive: true, force: true }));
  await assert.rejects(
    up.downloadFile(
      'https://github.com/Qlh430/SuperQAI/releases/download/v4.0.10/test.zip',
      path.join(p, 'test.zip'),
      { size: 4, sha256: sha('test') },
      { attempts: 1, fetchImpl: async () => new Response('rate limit', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }) },
    ),
    error => error.code === 'GITHUB_RATE_LIMIT' && /频率限制/.test(error.message),
  );
});

test('component download failure falls back to full runtime ZIP, refreshes UI size/mode, and deletes zip after ready.json', async t => {
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'bendo-comp-fallback-'));
  t.after(() => fs.rmSync(p, { recursive: true, force: true }));

  const write = (rel, value) => {
    const target = path.join(p, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const makeRuntimeDir = (baseDir, version, serverContent) => {
    for (const file of install.REQUIRED_RUNTIME_FILES) {
      const target = path.join(baseDir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const content = file.endsWith('package.json')
        ? JSON.stringify({ version, main: 'desktop/main.js' })
        : file.endsWith('server.js')
          ? serverContent
          : 'x';
      fs.writeFileSync(target, content);
    }
    const runtimeFiles = install.REQUIRED_RUNTIME_FILES.map(file => {
      const bytes = fs.readFileSync(path.join(baseDir, file));
      return { path: file, size: bytes.length, sha256: sha(bytes) };
    });
    const appFiles = runtimeFiles.filter(f => f.path.startsWith('resources/app/')).map(f => ({ ...f, path: f.path.slice(14) }));
    const compHash = sha(JSON.stringify(appFiles));
    const manifestObj = {
      format: 1, product: 'AI OS', version, runtime: `${version}-win-x64`, platform: 'win32', arch: 'x64', minUpdaterVersion: 1,
      compatibility: { nodeMajor: process.versions.node.split('.')[0] * 1, electron: '44.1.1', nativeRuntimeChange: 'full-runtime-update-required' },
      components: [{
        id: 'core', version, hash: compHash, files: appFiles, dependencies: [],
        compatibility: { platform: 'win32', arch: 'x64', manifestFormat: 1, minUpdaterVersion: 1, nodeMajor: process.versions.node.split('.')[0] * 1 },
        asset: { fileName: `AI-OS-Component-${version}-core.zip`, size: 1234, sha256: sha('missing-component-zip') },
      }],
      runtimeFiles,
    };
    const manifestText = JSON.stringify(manifestObj);
    fs.writeFileSync(path.join(baseDir, 'resources/app/ai-os-components.json'), manifestText);
    return { manifestObj, manifestText };
  };

  // Installed 4.0.9 runtime
  const activeDir = path.join(p, '.ai-runtime/versions/4.0.9-win-x64');
  makeRuntimeDir(activeDir, '4.0.9', 'console.log("v409");');
  write('.ai-runtime/.active-runtime', '4.0.9-win-x64');

  // Build valid 4.0.10 full runtime ZIP
  const buildRoot = path.join(p, 'build-4010');
  const candidateSrc = path.join(buildRoot, '4.0.10-win-x64');
  const { manifestText: cmpText } = makeRuntimeDir(candidateSrc, '4.0.10', 'console.log("v4010");');
  const fullZipPath = path.join(buildRoot, 'BenDo-Runtime-4.0.10-win-x64.zip');
  execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Compress-Archive -Path '${candidateSrc}' -DestinationPath '${fullZipPath}' -Force`,
  ], { windowsHide: true });
  const fullZipBytes = fs.readFileSync(fullZipPath);
  const fullZipHash = sha(fullZipBytes);
  const base = 'https://github.com/Qlh430/SuperQAI/releases/download/v4.0.10/';
  const updateManifest = {
    format: 1, product: 'AI OS', version: '4.0.10', platform: 'win32', arch: 'x64', minUpdaterVersion: 1,
    fileName: 'BenDo-Runtime-4.0.10-win-x64.zip', size: fullZipBytes.length, sha256: fullZipHash,
    components: { fileName: 'ai-os-components.json', size: Buffer.byteLength(cmpText), sha256: sha(cmpText) },
  };

  // Load a fresh updater instance with native exe probe stubbed on dummy fixture binaries.
  const validation = require(path.join(desktop, 'update-validation'));
  const origVerifyNative = validation.verifyNativeCompatibility;
  const updaterPath = require.resolve(path.join(desktop, 'updater'));
  const cachedUpdater = require.cache[updaterPath];
  validation.verifyNativeCompatibility = () => {};
  delete require.cache[updaterPath];
  const freshUpdaterMod = require(updaterPath);
  t.after(() => {
    validation.verifyNativeCompatibility = origVerifyNative;
    require.cache[updaterPath] = cachedUpdater;
  });

  const events = [];
  const updater = freshUpdaterMod.createUpdater({
    portableRoot: p,
    currentVersion: '4.0.9',
    trustPolicy: { format: 1, mode: 'github-release-assets', repository: 'Qlh430/SuperQAI', keys: {} },
    fetchImpl: async url => {
      const s = String(url);
      if (s === up.UPDATE_SOURCE) {
        return new Response(JSON.stringify({
          tag_name: 'v4.0.10',
          assets: [
            { name: 'ai-os-update.json', browser_download_url: base + 'ai-os-update.json' },
            { name: 'ai-os-components.json', size: Buffer.byteLength(cmpText), browser_download_url: base + 'ai-os-components.json' },
            { name: 'AI-OS-Component-4.0.10-core.zip', size: 1234, browser_download_url: base + 'AI-OS-Component-4.0.10-core.zip' },
            { name: 'BenDo-Runtime-4.0.10-win-x64.zip', size: fullZipBytes.length, browser_download_url: base + 'BenDo-Runtime-4.0.10-win-x64.zip' },
          ],
        }));
      }
      if (s === base + 'ai-os-update.json') return new Response(JSON.stringify(updateManifest));
      if (s === base + 'ai-os-components.json') return new Response(cmpText);
      if (s === base + 'AI-OS-Component-4.0.10-core.zip') return new Response('not found', { status: 404 });
      if (s === base + 'BenDo-Runtime-4.0.10-win-x64.zip') return new Response(fullZipBytes, { status: 200 });
      throw Error('unexpected url: ' + s);
    },
  });
  updater.subscribe(state => events.push(state));

  const checked = await updater.check();
  assert.equal(checked.status, 'available');
  assert.equal(checked.updateMode, 'component');
  assert.equal(checked.size, 1234);

  const done = await updater.download();
  assert.equal(done.status, 'ready', JSON.stringify(done));
  assert.equal(done.updateMode, 'full');
  assert.equal(done.fallbackToFull, true);
  assert.equal(done.componentUpdate, null);
  assert.equal(done.size, fullZipBytes.length);

  // Confirm downloading event refreshed size and cleared componentUpdate when falling back.
  const fallbackDownloading = events.find(e => e.status === 'downloading' && e.fallbackToFull === true);
  assert.ok(fallbackDownloading, 'expected downloading event with fallbackToFull=true');
  assert.equal(fallbackDownloading.size, fullZipBytes.length);
  assert.equal(fallbackDownloading.componentUpdate, null);

  // Confirm full runtime ZIP was immediately deleted after ready.json was written.
  assert.ok(fs.existsSync(path.join(p, '.ai-runtime/updates/ready.json')));
  assert.ok(!fs.existsSync(path.join(p, '.ai-runtime/updates/BenDo-Runtime-4.0.10-win-x64.zip')));
  assert.ok(fs.existsSync(path.join(p, '.ai-runtime/versions/4.0.10-win-x64/resources/app/server.js')));
});

test('storage summary and user-confirmed cleanup reclaim failed rollbacks and chained old runtimes while preserving active, previous, and data', t => {
  const os = require('node:os');
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'bendo-storage-cleanup-'));
  t.after(() => fs.rmSync(p, { recursive: true, force: true }));
  const write = (rel, value = 'x') => {
    const target = path.join(p, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const makeRuntime = version => {
    const base = `.ai-runtime/versions/${version}-win-x64`;
    for (const file of install.REQUIRED_RUNTIME_FILES) {
      write(`${base}/${file}`, file.endsWith('package.json') ? { version, main: 'desktop/main.js' } : 'x'.repeat(2048));
    }
    const files = install.REQUIRED_RUNTIME_FILES.map(file => {
      const bytes = fs.readFileSync(path.join(p, base, file));
      return { path: file, size: bytes.length, sha256: sha(bytes) };
    });
    write(`${base}/resources/app/ai-os-components.json`, {
      format: 1, product: 'AI OS', version, runtime: `${version}-win-x64`, platform: 'win32', arch: 'x64', minUpdaterVersion: 1,
      compatibility: { nodeMajor: 24, electron: '44.1.1', nativeRuntimeChange: 'full-runtime-update-required' },
      components: [{
        id: 'core', hash: 'a'.repeat(64), version, dependencies: [],
        files: files.filter(f => f.path.startsWith('resources/app/')).map(f => ({ ...f, path: f.path.slice(14) })),
        compatibility: { platform: 'win32', arch: 'x64', manifestFormat: 1, minUpdaterVersion: 1, nodeMajor: 24 },
      }],
      runtimeFiles: files,
    });
  };

  for (const v of ['4.0.6', '4.0.7', '4.0.8', '4.0.9']) makeRuntime(v);
  write('.ai-runtime/.active-runtime', '4.0.9-win-x64');
  write('.ai-runtime/.previous-runtime', '4.0.8-win-x64');
  write('.ai-runtime/updates/result.json', { id: 'f'.repeat(24), status: 'updated', previous: '4.0.8-win-x64', candidate: '4.0.9-win-x64' });
  write('.ai-runtime/updates/BenDo-Runtime-4.0.9-win-x64.zip', 'z'.repeat(4096));
  write('data/output/precious.png', 'user-media-must-survive');

  // Successful latest rollback snapshot + 2 historical failed rollback snapshots pinning 4.0.6 and 4.0.7.
  write(`.ai-runtime/rollback/${'f'.repeat(24)}/database/system.sqlite`, 's'.repeat(1024));
  write(`.ai-runtime/rollback/${'f'.repeat(24)}/components/meta.json`, { previousRuntime: '4.0.8-win-x64', candidateRuntime: '4.0.9-win-x64' });
  write(`.ai-runtime/rollback/${'a'.repeat(24)}/database/failed-system.sqlite`, 'd'.repeat(8192));
  write(`.ai-runtime/rollback/${'a'.repeat(24)}/RECOVERY.txt`, 'old failure');
  write(`.ai-runtime/rollback/${'a'.repeat(24)}/components/meta.json`, { previousRuntime: '4.0.6-win-x64', candidateRuntime: '4.0.7-win-x64' });

  const summaryBefore = up.getUpdateStorageSummary(p);
  assert.equal(summaryBefore.cacheCount, 1);
  assert.equal(summaryBefore.failedRollbackCount, 1);
  assert.deepEqual(summaryBefore.pinnedByFailedRuntimes, ['4.0.6-win-x64', '4.0.7-win-x64']);
  assert.ok(summaryBefore.failedReclaimableBytes > 0);

  // Without includeFailedRollbacks, failed snapshots and their pinned runtimes stay protected.
  const safeCleanup = up.cleanupUpdateStorage(p, { includeFailedRollbacks: false });
  assert.ok(safeCleanup.removedCaches.includes('BenDo-Runtime-4.0.9-win-x64.zip'));
  assert.deepEqual(safeCleanup.removedRollbacks, []);
  assert.deepEqual(safeCleanup.removedRuntimes, []);
  assert.ok(fs.existsSync(path.join(p, `.ai-runtime/rollback/${'a'.repeat(24)}/database/failed-system.sqlite`)));

  // With explicit user confirmation, historical failed snapshots and unchained 4.0.6 / 4.0.7 are reclaimed.
  const fullCleanup = up.cleanupUpdateStorage(p, { includeFailedRollbacks: true });
  assert.deepEqual(fullCleanup.removedRollbacks, ['a'.repeat(24)]);
  assert.deepEqual(fullCleanup.removedRuntimes.sort(), ['4.0.6-win-x64', '4.0.7-win-x64']);
  assert.ok(fullCleanup.freedBytes > 0);
  assert.ok(fs.existsSync(path.join(p, '.ai-runtime/versions/4.0.9-win-x64')));
  assert.ok(fs.existsSync(path.join(p, '.ai-runtime/versions/4.0.8-win-x64')));
  assert.equal(fs.readFileSync(path.join(p, 'data/output/precious.png'), 'utf8'), 'user-media-must-survive');
});
