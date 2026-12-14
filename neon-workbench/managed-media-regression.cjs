// Run with node --test from the development checkout. Uses no desktop data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { createAssetLibraryService } = require('../host-sources/app/asset-library-service');
const { createMediaFileService } = require('../host-sources/app/media-file-service');
const { createImageSyncService } = require('../host-sources/app/image-sync-service');

test('managed imports share original bytes within one owner and recover after interruption', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bendo-import-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The desktop deploys design-sources as CommonJS.
  const modulePath = path.join(dir, 'system-db.cjs');
  fs.copyFileSync(path.join(__dirname, 'design-sources/system-db.js'), modulePath);
  const db = require(modulePath).createSystemDb({ dbPath: path.join(dir, 'system.sqlite') });
  try {
    db.migrate();
    db.migrate();
    for (const id of ['alpha', 'beta']) {
      db.insertUser({ id, username:id, displayName:id, role:'user', status:'active',
        passwordHash:crypto.randomBytes(32).toString('hex'), mustChangePassword:false });
    }
    const outputDir = path.join(dir, 'output');
    fs.mkdirSync(outputDir);
    const library = createAssetLibraryService({ db, resourceAccess:{}, projectService:{} });
    const media = createMediaFileService({ outputDir, publicDir:dir,
      fetchImpl:async () => assert.fail('network is not required') });
    const save = media.managedImporter(db, library);
    const user = id => ({ auth:{ user:{ id } } });
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    await assert.rejects(save(user('alpha'), async function* () {
      yield bytes;
      throw Error('interrupted');
    }, 'a.png', 'image/png'), /interrupted/);
    assert.deepEqual(fs.readdirSync(outputDir), []);
    assert.ok(!db.managedMedia('alpha', hash));
    const fail = media.managedImporter({ ...db, indexManagedMedia() { throw Error('rollback'); } }, library);
    await assert.rejects(fail(user('alpha'), bytes, 'a.png', 'image/png'), /rollback/);
    assert.deepEqual(fs.readdirSync(outputDir), []);
    assert.equal(db.listAllResources().length, 0);
    const req = user('alpha');
    const first = save(req, bytes, 'a.png', 'image/png');
    req.auth.user.id = 'beta';
    const items = await Promise.all([first, ...Array.from({ length:9 }, (_, i) =>
      save(user('alpha'), bytes, i + '.png', 'image/png'))]);
    assert.equal(new Set(items.map(item => item.url)).size, 1);
    assert.equal(db.managedMedia('alpha', hash).refId, items[0].url);
    assert.deepEqual(fs.readdirSync(outputDir), []);
    const original = media.resolveManaged(items[0].url);
    assert.ok(original.startsWith(path.join(dir, 'users', 'alpha', 'originals', 'images') + path.sep));
    assert.deepEqual(await save.reuse('alpha', hash, bytes.length), items[0]);
    assert.equal(await save.reuse('beta', hash, bytes.length), null);
    const jobA = { origin: 'test', taskId: 'a' };
    const jobB = { origin: 'test', taskId: 'b' };
    const generated = await Promise.all([jobA, jobB].map(job => save.generated('alpha', bytes, 'test.png', 'image/png', job)));
    assert.notEqual(generated[0].url, generated[1].url);
    assert.equal(media.resolveManaged(generated[0].url), original);
    assert.equal(media.resolveManaged(generated[1].url), original);
    assert.deepEqual(await save.generated('alpha', bytes, 'test.png', 'image/png', jobA), generated[0]);
    const other = await save(user('beta'), bytes, 'a.png', 'image/png');
    assert.notEqual(other.url, items[0].url);
    assert.equal(db.managedMedia('beta', hash).refId, other.url);
    const damaged = original;
    fs.writeFileSync(damaged, Buffer.alloc(bytes.length));
    const replacement = await save(user('alpha'), bytes, 'a.png', 'image/png');
    assert.notEqual(replacement.url, items[0].url);
    assert.equal(db.managedMedia('alpha', hash).refId, replacement.url);
    assert.deepEqual(fs.readFileSync(media.resolveManaged(replacement.url)), bytes);
    assert.deepEqual(fs.readFileSync(media.resolveManaged(other.url)), bytes);
    assert.deepEqual(fs.readFileSync(damaged), Buffer.alloc(bytes.length));
    const replacementPath = media.resolveManaged(replacement.url);
    const laterCopy = replacementPath + '.copy';
    fs.copyFileSync(replacementPath, laterCopy);
    fs.renameSync(laterCopy, replacementPath);
    assert.equal(media.resolveManaged(replacement.url), '');
    assert.ok(await media.verifyManaged(replacement.url));
    const apiImages = createImageSyncService({ outputDir, persistGenerated:save.generated });
    const apiResult = await apiImages.syncResponse({ data:[{ b64_json:bytes.toString('base64') }] }, {
      ownerUserId:'alpha', taskId:'api-image-1',
    });
    assert.equal(media.resolveManaged(apiResult.savedImages[0].url), replacementPath);
    const moduleFiles = ['comfyui-client.js', 'audio-output-persistence.js'];
    const [comfyModule, audioModule] = moduleFiles.map(filename => {
      const copy = path.join(dir, filename + '.cjs');
      fs.copyFileSync(path.join(__dirname, 'design-sources', filename), copy);
      return require(copy);
    });
    const video = Buffer.from('00000018667479706d703432000000006d703432', 'hex');
    const comfy = comfyModule.createComfyUiClient({
      outputDir, getDefaultUrl:() => 'http://127.0.0.1',
      fetchImpl:async url => String(url).includes('fixture.mp4')
        ? new Response(video, { headers:{ 'content-type':'video/mp4' } })
        : new Response(bytes, { headers:{ 'content-type':'image/png' } }),
      imageReferenceToFile:media.imageReferenceToFile, persistGenerated:save.generated,
      inspectHistory() {}, collectVideoOutputs:() => [{ filename:'fixture.mp4', type:'output' }],
      formatErrorMessage:error => error.message,
    });
    const [comfyImage] = await comfy.saveHistoryImages('http://127.0.0.1', {
      outputs:{ 1:{ images:[{ filename:'fixture.png', type:'output' }] } },
    }, 'qa', ['1'], { ownerUserId:'alpha', taskId:'comfy-image-1' });
    assert.notEqual(comfyImage, apiResult.savedImages[0].url);
    assert.equal(media.resolveManaged(comfyImage), replacementPath);
    const [comfyVideo] = await comfy.saveHistoryVideos('http://127.0.0.1', {}, 'qa', [], {
      ownerUserId:'alpha', taskId:'comfy-video-1', stream:true, maxBytes:1024,
    });
    assert.deepEqual(fs.readFileSync(media.resolveManaged(comfyVideo)),video);
    const persistAudio = audioModule.createAudioOutputPersistence({ outputDir, persistGenerated:save.generated });
    const audio = Buffer.from('524946462400000057415645666d74201000000001000100401f0000803e0000020010006461746100000000','hex');
    const savedAudio = await persistAudio({ auth:user('alpha').auth, contentType:'audio/wav', data:audio });
    assert.deepEqual(fs.readFileSync(media.resolveManaged(savedAudio.url)),audio);
    const input = await media.imageReferenceToFile(comfyImage, 'reference.png');
    assert.deepEqual(Buffer.from(await input.blob.arrayBuffer()),bytes);
    db.deleteResource(db.getResourceByRef('output_media',replacement.url).id);
    assert.ok(!media.resolveManaged(replacement.url));
    assert.equal(media.resolveManaged(comfyImage),replacementPath);
    assert.ok(await save.reuse('alpha',hash,bytes.length));
    const pending = crypto.randomUUID();
    db.startMediaWrite(pending,'alpha');
    const pendingFile = path.join(dir,'users','alpha','temp',pending + '.part');
    fs.writeFileSync(pendingFile,bytes);
    media.managedImporter(db,library);
    assert.equal(db.flagInterruptedMedia(),0);
    assert.deepEqual(fs.readFileSync(pendingFile),bytes);
  } finally { db.close(); }
});
