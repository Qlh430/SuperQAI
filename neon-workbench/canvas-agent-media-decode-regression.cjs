const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
const stage = process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const before = process.argv[2];
const { openFixture, settle, writeJSON } = require('./dom-scaling-test-support.cjs');
const video = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x568464:s=96x96:r=12',
  '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']);
const output = path.resolve(__dirname, '../.design/agent-materials-20261203', 'video-decode.json');

async function measure(assets) {
  const body = fs.readFileSync(path.join(assets, 'canvas-agent-ui.js'), 'utf8').replace(/\}\)\(\);\s*$/, `
    window.__qaAttachVideo = id => {
      rememberCanvasAgentReference(id);
      renderCanvasAgentContext();
    };
    })();`);
  const fixture = await openFixture({ width: 1440, height: 960, preparePage: async page => {
    await page.route('**/canvas-agent-ui.js*', route => route.fulfill({ contentType: 'application/javascript', body }));
    if (assets !== stage) {
      await page.route('**/script.js*', route => route.fulfill({
        contentType: 'application/javascript', body: fs.readFileSync(path.join(assets, 'script.js')),
      }));
    }
    await page.route('**/output/agent-decode.mp4', route => {
      const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range || '');
      if (!range) return route.fulfill({ contentType: 'video/mp4', body: video });
      const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), video.length - 1) : video.length - 1;
      return route.fulfill({ status: 206, contentType: 'video/mp4', body: video.subarray(start, end + 1),
        headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${video.length}` } });
    });
  } });
  try {
    const { page, context } = fixture;
    const cdp = await context.newCDPSession(page);
    await cdp.send('Media.enable');
    const players = new Map();
    cdp.on('Media.playerPropertiesChanged', ({ playerId, properties }) => {
      const current = players.get(playerId) || {};
      for (const property of properties) current[property.name] = property.value;
      players.set(playerId, current);
    });
    const id = await page.evaluate(async () => {
      await AiOsModuleLoader.ensure(['canvas-agent-ui']);
      const node = addCanvasVideoNode({ x: 4320, y: 2200 }, { src: '/output/agent-decode.mp4', name: '测试短视频' });
      return node.dataset.id;
    });
    await page.locator('#canvasAgentToggle[aria-expanded="false"]').click();
    await settle(page, 550);
    players.clear();
    const queries = [];
    page.on('request', req => { if (req.url().endsWith('/output/agent-decode.mp4')) queries.push(req.resourceType()); });
    await page.evaluate(id => {
      window.__agentMedia = { elements: 0, decodedFrames: 0 };
      const seen = new WeakSet();
      const agent = document.querySelector('#canvasAgentContext');
      const observe = () => {
        for (const video of agent.querySelectorAll('video')) {
          if (seen.has(video)) continue;
          seen.add(video);
          __agentMedia.elements += 1;
          video.requestVideoFrameCallback(() => { __agentMedia.decodedFrames += 1; });
        }
      };
      new MutationObserver(observe).observe(agent, { childList: true, subtree: true });
      __qaAttachVideo(id);
      observe();
    }, id);
    if (assets === stage) await page.locator('#canvasAgentContext img.canvas-agent-video-cover.is-loaded').waitFor();
    else await settle(page, 750);
    const requestsBeforePan = queries.length;
    const playersBeforePan = players.size;
    await page.mouse.move(105, 450);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(165, 490, { steps: 18 });
    await page.mouse.move(105, 450, { steps: 18 });
    await page.mouse.up({ button: 'middle' });
    await settle(page, 750);
    return {
      ...(await page.evaluate(() => __agentMedia)), mediaRequests: queries.length,
      decoderPlayers: [...players.values()].filter(props => props.kVideoDecoderName).map(props => props.kVideoDecoderName),
      addedRequestsDuringPan: queries.length - requestsBeforePan,
      addedPlayersDuringPan: players.size - playersBeforePan,
    };
  } finally {
    await fixture.close();
  }
}

(async () => {
  const results = { ...(before ? { before: await measure(path.resolve(before)) } : {}), after: await measure(stage) };
  assert.equal(results.after.elements, 0);
  assert.equal(results.after.decodedFrames, 0);
  assert.equal(results.after.decoderPlayers.length, 1, '只为缺少封面的视频解码一次');
  assert.equal(results.after.addedRequestsDuringPan, 0);
  assert.equal(results.after.addedPlayersDuringPan, 0);
  writeJSON(output, results);
  console.log(JSON.stringify(results));
})().catch(err => { console.error(err); process.exitCode = 1; });
