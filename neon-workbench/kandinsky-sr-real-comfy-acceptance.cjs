const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
assert.ok(process.env.KANDINSKY_SOURCE_PNG, 'Set KANDINSKY_SOURCE_PNG to the local PNG fixture.');
const source = path.resolve(process.env.KANDINSKY_SOURCE_PNG);
const templateFile = path.join(root, 'host-sources/app/workflows/kandinsky-sr-2.0.json');
const evidence = path.join(root, '.design/kandinsky-sr-20261205');
const output = path.join(evidence, 'results');
const comfyUrl = process.env.KANDINSKY_COMFY_URL || 'http://127.0.0.1:8188';
const requestedScales = process.argv.slice(2);
assert.ok(requestedScales.every(scale => ['2x', '4x'].includes(scale)), 'Scale argument must be 2x or 4x.');
assert.equal(new Set(requestedScales).size, requestedScales.length, 'List each real GPU task only once.');
for (const scale of requestedScales) {
  assert.ok(!fs.existsSync(path.join(evidence, `${scale}-prompt.json`)), `${scale} has an existing prompt record.`);
}
const templateBytes = fs.readFileSync(templateFile);
const template = JSON.parse(templateBytes.toString('utf8'));
const originalBytes = fs.readFileSync(source);
const originalDimensions = { width: originalBytes.readUInt32BE(16), height: originalBytes.readUInt32BE(20) };
const originalTemplateHash = crypto.createHash('sha256').update(templateBytes).digest('hex');
const sourceHash = crypto.createHash('sha256').update(originalBytes).digest('hex');

function loadCommonJs(file) {
  const loaded = new Module(file, module);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  loaded._compile(fs.readFileSync(file, 'utf8'), file);
  return loaded.exports;
}

function pngDimensions(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.toString('ascii', 1, 4), 'PNG');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes: bytes.length };
}

async function main() {
  assert.ok(originalDimensions.width > 0 && originalDimensions.height > 0);
  fs.mkdirSync(output, { recursive: true });
  const { createComfyUiClient } = loadCommonJs(path.join(root, 'neon-workbench/design-sources/comfyui-client.js'));
  const { createComfyWorkflowTaskService } = loadCommonJs(path.join(root, 'neon-workbench/design-sources/comfy-workflow-task-service.js'));
  const { createMediaGenerationHttpApi } = loadCommonJs(path.join(root, 'neon-workbench/design-sources/media-generation-http-api.js'));
  const { inspectComfyHistory } = loadCommonJs(path.join(root, 'neon-workbench/design-sources/minimax-h3-workflow.js'));
  const uploads = [];
  const submitted = [];
  const registrations = [];
  const tasks = new Map();
  let capability;
  const client = createComfyUiClient({
    getDefaultUrl: () => comfyUrl,
    fetchImpl: fetch,
    imageReferenceToFile: async (value, filename) => {
      if (!String(value).startsWith('data:image/png;base64,')) throw new Error('Acceptance input must be the selected original PNG.');
      const buffer = Buffer.from(value.slice('data:image/png;base64,'.length), 'base64');
      assert.equal(crypto.createHash('sha256').update(buffer).digest('hex'), sourceHash);
      uploads.push({ filename, sha256: sourceHash, bytes: buffer.length });
      return { filename, blob: new Blob([buffer], { type: 'image/png' }) };
    },
    outputDir: output,
    inspectHistory: inspectComfyHistory,
    collectVideoOutputs: () => [],
    formatErrorMessage: error => String(error?.message || error),
    promptTimeoutMs: 120_000,
    pollTimeoutMs: 600_000,
    uploadTimeoutMs: 120_000,
    downloadTimeoutMs: 600_000,
    pollIntervalMs: 1_500,
    maxPolls: 500,
  });
  const service = createComfyWorkflowTaskService({
    mediaTaskService: {
      set: (id, value) => tasks.set(id, value),
      get: id => tasks.get(id),
      update: (id, value) => tasks.set(id, { ...(tasks.get(id) || {}), ...value }),
      cleanupExpired: () => {},
    },
    registerMedia: async (owner, media, mime, extra) => {
      registrations.push({ owner, media, mime, extra });
      return { id: `qa-asset-${registrations.length}`, ...media };
    },
    updateTask: (id, value) => tasks.set(id, { ...(tasks.get(id) || {}), ...value }),
    workflowFiles: {
      ttp: path.join(root, 'host-sources/app/workflows/TTP-upscale.json'),
      seedvr2: path.join(root, 'host-sources/app/workflows/SeedVR2-upscale2.json'),
      kandinskySr: templateFile,
      shoeSwap: path.join(root, 'host-sources/app/workflows/shoe-swap.json'),
      outpaint: path.join(root, 'host-sources/app/workflows/qwen2.1-turbo-outpaint.json'),
      runninghubOutpaint: path.join(root, 'host-sources/app/workflows/runninghub-outpaint.json'),
      flux2KleinEdit: path.join(root, 'host-sources/app/workflows/flux2-klein-edit-9b.json'),
      qwenEditAngle: path.join(root, 'host-sources/app/workflows/qwen-edit-angle-2511.json'),
      qwenImage21Redraw: path.join(root, 'host-sources/app/workflows/qwen-image21-redraw.json'),
      removeBackground: path.join(root, 'host-sources/app/workflows/background-removal.json'),
    },
    comfyClient: {
      normalizeUrl: value => client.normalizeUrl(value),
      fetchObjectInfo: url => client.fetchObjectInfo(url),
      uploadDataUrl: (...args) => client.uploadDataUrl(...args),
      submitPrompt: async (url, workflow) => {
        submitted.push(structuredClone(workflow));
        return client.submitPrompt(url, workflow);
      },
      waitForHistory: (url, id, progress) => client.waitForHistory(url, id, progress),
      saveHistoryImages: (...args) => client.saveHistoryImages(...args),
    },
    comfyBackgroundRemoval: {},
    getImageReferenceDimensions: () => originalDimensions,
    runRunningHubOutpaintTask: async () => {},
    readJson: async () => ({}),
    sendJson: (_response, status, body) => { capability = { status, body }; },
    formatErrorMessage: error => String(error?.message || error),
  });
  const api = createMediaGenerationHttpApi({
    handleApiVideo: async () => {},
    handleApiVideoResume: async () => {},
    handleMinimaxH3Video: async () => {},
    handleH3CommerceCapabilities: async () => {},
    handleH3CommerceVideo: async () => {},
    handleQwenImage21: async () => {},
    handleQwenImage21Redraw: async () => {},
    handleUpscale: (req, res, type) => service.handleUpscale(req, res, type),
    handleUpscaleStatus: (req, res) => service.handleUpscaleStatus(req, res),
  });

  const health = await fetch(`${comfyUrl}/system_stats`, { signal: AbortSignal.timeout(8_000) });
  assert.ok(health.ok, `ComfyUI health request failed: ${health.status}`);
  assert.equal(await api.handle({ method: 'GET', url: '/api/kandinsky-sr' }, {}), true);
  assert.deepEqual(capability, { status: 200, body: { available: true, scales: ['2x', '4x'] } });
  if (!requestedScales.length) {
    console.log('Live ComfyUI service and KandinskySR capability verified.');
    return;
  }

  const inputData = `data:image/png;base64,${originalBytes.toString('base64')}`;
  const results = [];
  for (const scale of requestedScales) {
    const taskId = `kandinsky-${scale}`;
    tasks.set(taskId, { ownerUserId: 'local-qa-user', status: 'queued' });
    await service.runTask(taskId, { workflowType: 'kandinsky-sr', image: inputData, name: path.basename(source), scale });
    const task = tasks.get(taskId);
    assert.equal(task.status, 'success', `${scale} failed: ${task.error || task.message}`);
    const prompt = submitted.at(-1);
    const expected = structuredClone(template);
    delete expected['103'];
    expected['4'].inputs.image = task.input;
    expected['5'].inputs.scale = scale;
    expected['6'].inputs.filename_prefix = prompt['6'].inputs.filename_prefix;
    assert.deepEqual(prompt, expected);
    assert.equal(prompt['2'].inputs.model, 'kandinsky-sr\\kandinsky_image_sr_2.0_bf16.safetensors');
    assert.equal(prompt['3'].inputs.vae_name, 'ae.safetensors');
    assert.equal(prompt['5'].inputs.creativity, 4);
    assert.equal(prompt['5'].inputs.tile_batch_size, 1);
    assert.equal(prompt['5'].inputs.kernels, 'exact');
    assert.equal(Object.keys(prompt).includes('103'), false);
    assert.equal(task.workflow_type, 'kandinsky-sr');
    assert.equal(task.scale, scale);
    const url = task.images[0];
    assert.ok(url?.startsWith('/output/kandinsky_sr_'));
    const filename = path.basename(url);
    const local = path.join(output, filename);
    const dimensions = pngDimensions(local);
    assert.equal(dimensions.width, originalDimensions.width * (scale === '2x' ? 2 : 4));
    assert.equal(dimensions.height, originalDimensions.height * (scale === '2x' ? 2 : 4));
    assert.ok(task.progress === 100);
    await fs.promises.copyFile(local, path.join(evidence, `${scale}-output.png`));
    await fs.promises.writeFile(path.join(evidence, `${scale}-prompt.json`), JSON.stringify({
      promptId: task.prompt_id,
      scale,
      prompt,
      input: uploads.at(-1),
      output: { url, ...dimensions },
    }, null, 2));
    results.push({ scale, taskId, promptId: task.prompt_id, input: uploads.at(-1), output: { url, ...dimensions } });
    console.log(`${scale} complete: ${dimensions.width} x ${dimensions.height} (${dimensions.bytes} bytes)`);
  }
  assert.equal(submitted.length, requestedScales.length);
  assert.equal(uploads.length, requestedScales.length);
  assert.equal(registrations.length, requestedScales.length);
  assert.ok(registrations.every(entry => entry.owner === 'local-qa-user' && entry.mime === 'image/png'));
  assert.equal(fs.readFileSync(templateFile, 'utf8'), templateBytes.toString('utf8'));
  const report = { comfyUrl, original: { file: path.basename(source), ...originalDimensions, bytes: originalBytes.length, sha256: sourceHash },
    templateSha256: originalTemplateHash, checks: { health: health.status, requiredNodes: true, model: template['2'].inputs.model,
      vae: template['3'].inputs.vae_name, scales: ['2x', '4x'], creativity: 4, tile_batch_size: 1, kernels: 'exact',
      comparerRemovedFromSubmittedClone: true, sourceTemplatePreserved: true },
    results };
  fs.writeFileSync(path.join(evidence, 'real-comfy-acceptance.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
