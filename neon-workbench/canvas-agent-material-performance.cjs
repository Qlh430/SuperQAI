const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
const stage = process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture, loadModels, settle, quantiles, writeJSON } = require('./dom-scaling-test-support.cjs');
const output = path.resolve(__dirname, '../.design/agent-materials-20261203');
const scenarios = [['closed', 0], ['empty', 0], ['image1', 1], ['image5', 5], ['image10', 10], ['mixed20', 20], ['history20', 20]];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const names = ['renderCanvasAgentContext', 'createCanvasAgentContextChip', 'renderCanvasAgentMentions',
  'getCanvasAgentClipboardReferenceGroups', 'getAgentNodeReferences', 'getAgentNodeById', 'syncCanvasAgentReferenceHighlight'];

async function main() {
  const phase = process.argv[2];
  assert.ok(['before', 'after'].includes(phase), '使用 before 或 after');
  const original = fs.readFileSync(path.join(stage, 'canvas-agent-ui.js'), 'utf8');
  let instrumented = original;
  for (const name of names) {
    instrumented = instrumented.replace(new RegExp(`(^  function ${name}\\([^\\r\\n]*?\\) \\{)`, 'm'),
      match => match + `\n    window.__agentPerf.count("${name}");`);
  }
  instrumented = instrumented.replace(/\}\)\(\);\s*$/, `
    window.__agentPerf.attach = ids => {
      state.mentionedNodeIds.clear();
      state.excludedNodeIds.clear();
      for (const id of ids) rememberCanvasAgentReference(id);
      renderCanvasAgentContext();
    };
    window.__agentPerf.addHistory = ids => {
      const nodes = ids.map(getAgentNodeById).filter(Boolean);
      const attachments = getCanvasAgentSubmissionAttachments(getAgentNodeReferences(nodes));
      for (let index = 0; index < 36; index++) {
        renderCanvasAgentMessage("user", "验收历史对话。".repeat(30), { transient: true, attachments: attachments.slice(0, 2) });
        renderCanvasAgentMessage("assistant", "验收附件上下文。".repeat(40), { transient: true });
      }
    };
  })();`);
  const fixture = await openFixture({ width: 1440, height: 960, preparePage: async page => {
    await page.addInitScript(() => {
      const perf = window.__agentPerf = {
        sample: null,
        count(key, n = 1) {
          if (this.sample) this.sample.counts[key] = (this.sample.counts[key] || 0) + n;
        },
      };
      let last = 0;
      const frame = time => {
        if (perf.sample && last >= perf.sample.start) perf.sample.frames.push(time - last);
        last = time;
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      new PerformanceObserver(list => {
        if (perf.sample) perf.sample.longTasks.push(...list.getEntries().map(entry => entry.duration));
      }).observe({ type: 'longtask' });
    });
    await page.route('**/canvas-agent-ui.js*', route => route.fulfill({ contentType: 'application/javascript', body: instrumented }));
    await page.route('**/output/agent-perf-*', route => route.request().url().endsWith('.png')
      ? route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="96"><rect width="128" height="96" fill="#427352"/></svg>' })
      : route.fulfill({ status: 404, body: '' }));
  } });
  try {
    const { page, context, errors } = fixture;
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await loadModels(fixture, 96, 'A');
    await page.evaluate(() => AiOsModuleLoader.ensure(['canvas-agent-ui']));
    await page.locator('#canvasAgentPanel').waitFor({ state: 'attached' });
    const fixtureIds = await page.evaluate(() => {
      for (const name of ['serializeCanvasBoard', 'ensureCanvasNodeMounted', 'renderCanvasConnectionsNow', 'applyCanvasTransformNow']) {
        const original = window[name];
        if (typeof original !== 'function') continue;
        window[name] = function (...args) {
          __agentPerf.count(name);
          return original.apply(this, args);
        };
      }
      const bridge = window.CanvasReferenceBridge;
      window.CanvasReferenceBridge = Object.freeze({ ...bridge, list(options) {
        if (options?.agent) __agentPerf.count(options.sourceNodeIds ? 'indexedMaterialReads' : 'canvasCatalogScans');
        return bridge.list(options);
      } });
      for (const [name, key] of [['#canvasPlane', 'canvasDOM'], ['#canvasAgentContext', 'attachmentDOM'],
        ['#canvasAgentPanel', 'agentDOM']]) {
        new MutationObserver(records => __agentPerf.count(key, records.length))
          .observe(document.querySelector(name), { childList: true, subtree: true, attributes: true });
      }
      const images = [], mixed = [];
      for (let index = 0; index < 20; index++) {
        const point = { x: 900 * (index % 4), y: 520 + 720 * Math.floor(index / 4) };
        const png = `/output/agent-perf-${index}.png`;
        const image = addCanvasImage(png, `验收图片${index + 1}`, point);
        images.push(image.dataset.id);
        const kind = index % 4;
        const item = kind === 0 ? image : kind === 1
          ? addCanvasVideoNode({ x: point.x + 410, y: point.y }, { src: `/output/agent-perf-${index}.mp4`, name: `验收视频${index}` })
          : kind === 2 ? addCanvasAudioNode({ x: point.x + 410, y: point.y }, { src: `/output/agent-perf-${index}.mp3`, name: `验收音频${index}` })
            : addCanvasText({ x: point.x + 410, y: point.y }, { text: `验收文本正文${index}`, focus: false });
        mixed.push(item.dataset.id);
      }
      return { images, mixed };
    });
    const resume = process.env.AGENT_PERF_FROM;
    const samples = resume ? JSON.parse(fs.readFileSync(path.join(output, `performance-${phase}.json`))).samples : {};
    const network = [];
    page.on('request', req => network.push({ type: req.resourceType(), url: req.url() }));
    let traceEvents = [];
    cdp.on('Tracing.dataCollected', ({ value }) => traceEvents.push(...value));
    const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
    const panel = page.locator('#canvasAgentPanel');
    const toggle = page.locator('#canvasAgentToggle');
    const prompt = page.locator('#canvasAgentPrompt');
    for (const [name, count] of scenarios.slice(resume ? Math.max(0, scenarios.findIndex(([name]) => name === resume)) : 0)) {
      console.log(`性能场景 ${name}`);
      if ((await panel.getAttribute('aria-hidden') !== 'true') !== (name !== 'closed')) await toggle.click();
      const ids = (name.includes('20') ? fixtureIds.mixed : fixtureIds.images).slice(0, count);
      await page.evaluate(({ ids, name }) => {
        __agentPerf.attach(ids);
        if (name === 'history20') __agentPerf.addHistory(ids);
        clearCanvasSelection();
        Object.assign(canvasState, { x: 120, y: 130, scale: 0.48 });
        applyCanvasTransformNow();
      }, { ids, name });
      await settle(page, 550);
      const box = await page.locator('#infiniteCanvas').boundingBox();
      const actions = {
        pan: async () => {
          await page.mouse.move(box.x + 62, box.y + 360);
          await page.mouse.down({ button: 'middle' });
          for (let index = 0; index <= 24; index++) {
            const angle = index / 24 * Math.PI * 2;
            await page.mouse.move(box.x + 62 + Math.sin(angle) * 56, box.y + 360 + (Math.cos(angle) - 1) * 51);
            await pause(15);
          }
          await page.mouse.up({ button: 'middle' });
        },
        zoom: async () => {
          await page.mouse.move(box.x + 62, box.y + 350);
          for (let index = 0; index < 24; index++) {
            await page.mouse.wheel(0, index < 12 ? -18 : 18);
            await pause(15);
          }
        },
        node: async () => {
          await page.evaluate(() => {
            const first = [...canvasVirtualStore.values()].find(node => Number(node.x) === 0 && Number(node.y) === 0);
            const node = ensureCanvasNodeMounted(first.id);
            selectCanvasNode(node);
            node.dataset.agentPerfTarget = "";
          });
          const target = page.locator('[data-agent-perf-target]:visible').first();
          const bounds = await target.boundingBox({ timeout: 3000 });
          if (!bounds) return;
          await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 8);
          await page.mouse.down();
          await page.mouse.move(bounds.x + bounds.width / 2 + 32, bounds.y + 19, { steps: 9 });
          await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 8, { steps: 9 });
          await page.mouse.up();
          for (let index = 0; index < 12; index++) await page.mouse.move(bounds.x + index * 6, bounds.y + 20);
          await page.mouse.click(bounds.x + 20, bounds.y + 35);
        },
        ...(name === 'closed' ? {} : { prompt: async () => {
          await prompt.fill('验证素材与画布移动');
          for (let index = 0; index < 3; index++) {
            await prompt.press('End');
            await prompt.press('Shift+Digit2');
            await prompt.press('Escape');
            await prompt.press('Backspace');
          }
          await prompt.fill('');
        } }),
      };
      samples[name] = { count, displayed: await page.locator('#canvasAgentContext [data-agent-node-id]').count(), actions: {} };
      for (const [action, run] of Object.entries(actions)) {
        console.log(`采样 ${name}/${action}`);
        traceEvents = [];
        const networkStart = network.length, initial = await metrics();
        await cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline', transferMode: 'ReportEvents' });
        const cameraBefore = await page.evaluate(() => [canvasState.x, canvasState.y, canvasState.scale]);
        await page.evaluate(() => { __agentPerf.sample = { start: performance.now(), frames: [], longTasks: [], counts: {} }; });
        let actionError;
        try { await run(); }
        catch (error) { actionError = String(error.message).split("\n")[0]; }
        await pause(150);
        const sample = await page.evaluate(() => {
          const sample = __agentPerf.sample;
          __agentPerf.sample = null;
          return { ...sample, camera: [canvasState.x, canvasState.y, canvasState.scale] };
        });
        const finished = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
        await cdp.send('Tracing.end');
        await finished;
        const end = await metrics();
        const frames = quantiles(sample.frames);
        samples[name].actions[action] = { ...sample, actionError, frameStats: frames, cameraBefore, fps: frames.count ? 1000 * frames.count / sample.frames.reduce((sum, frame) => sum + frame, 0) : 0,
          heapBytes: end.JSHeapUsedSize, heapChangeBytes: end.JSHeapUsedSize - initial.JSHeapUsedSize,
          trace: Object.fromEntries(['Decode Image', 'Paint', 'Layout', 'UpdateLayerTree'].map(event => [event, traceEvents.filter(item => item.name === event && ['X', 'B'].includes(item.ph)).length])),
          network: network.slice(networkStart).reduce((counts, item) => ({ ...counts, [item.type]: (counts[item.type] || 0) + 1 }), {}) };
        writeJSON(path.join(output, `performance-${phase}.json`), { phase, samples, pending: true, browser: fixture.browserVersion,
          agentBundle: crypto.createHash('sha256').update(original).digest('hex') });
      }
    }
    const retained = [];
    for (let index = 0; index < 4; index++) {
      await toggle.click();
      await toggle.click();
      await cdp.send('HeapProfiler.collectGarbage');
      const { JSHeapUsedSize, Nodes, JSEventListeners } = await metrics();
      retained.push({ JSHeapUsedSize, Nodes, JSEventListeners });
    }
    assert.deepEqual(errors, []);
    writeJSON(path.join(output, `performance-${phase}.json`), { phase, samples, retained, browser: fixture.browserVersion,
      agentBundle: crypto.createHash('sha256').update(original).digest('hex') });
    console.log(JSON.stringify(Object.fromEntries(Object.entries(samples).map(([name, sample]) => [
      name, Object.fromEntries(Object.entries(sample.actions).map(([action, metrics]) => [action, {
        p95: metrics.frameStats.p95, rebuild: metrics.counts.renderCanvasAgentContext || 0,
        lookups: metrics.counts.getAgentNodeById || 0, scans: metrics.counts.serializeCanvasBoard || 0,
        hydrate: metrics.counts.ensureCanvasNodeMounted || 0,
      }]))
    ]))));
  } finally {
    await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
