const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture, writeJSON } = require('./dom-scaling-test-support.cjs');

const proof = path.resolve(__dirname, '../.design/agent-video-cover-qa');
const endpoint = 'https://videos.example.test';
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#536cbf"/></svg>';

async function main() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bendo-video-cover-'));
  const red = path.join(scratch, 'red.mp4');
  const green = path.join(scratch, 'green.mp4');
  let fixture;
  try {
    for (const [file, color] of [[red, 'red'], [green, 'lime']]) {
      execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=black:s=160x96:r=12:d=0.8',
        '-f', 'lavfi', '-i', 'color=' + color + ':s=160x96:r=12:d=1.7',
        '-filter_complex', 'concat=n=2:v=1:a=0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file]);
    }
    const files = { 'red.mp4': fs.readFileSync(red), 'green.mp4': fs.readFileSync(green) };
    const mediaRequests = [];
    const serveVideo = (route, body, headers = {}) => {
      const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range || '');
      if (!range) return route.fulfill({ contentType: 'video/mp4', headers, body });
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
      return route.fulfill({
        status: 206, contentType: 'video/mp4', body: body.subarray(start, end + 1),
        headers: { ...headers, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${body.length}` },
      });
    };
    const assets = [
      { asset: { id: 'video-library', name: '资产库已有封面' },
        resource: { type: 'video', metadata: { url: '/output/qa-existing.mp4', posterUrl: '/output/agent-video-cover.svg' } } },
      { asset: { id: 'image-library', name: '资产库图片' },
        resource: { type: 'image', metadata: { url: '/output/agent-image.svg', thumbnailUrl: '/output/agent-video-cover.svg' } } },
    ];
    fixture = await openFixture({ width: 1440, height: 960, preparePage: async page => {
      await page.route('**/api/upload-media', async route => {
        const bytes = route.request().postDataBuffer();
        const name = Object.entries(files).find(([, data]) => bytes?.equals(data))?.[0];
        if (!name) return route.fulfill({ status: 400, json: { error: 'unrecognized test upload' } });
        await route.fulfill({ json: { url: '/output/qa-upload-' + name, asset: { id: 'asset-' + name, name } } });
      });
      await page.route('**/api/asset-library?scope=*', route => route.fulfill({ json: { entries: assets } }));
      await page.route('**/api/canvas-agent/conversation*', route => {
        const query = new URL(route.request().url()).searchParams;
        if (query.get('action') === 'list') return route.fulfill({ json: { sessions: [] } });
        const body = route.request().postDataJSON();
        const creating = body?.action === 'create';
        return route.fulfill({ status: creating ? 201 : 200, json: {
          boardId: query.get('board_id') || body?.board_id, conversationId: creating ? 'qa-next' : 'qa-original',
          items: [],
        } });
      });
      await page.route('**/output/agent-video-cover.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: image }));
      await page.route('**/output/qa-*.mp4', route => {
        const name = new URL(route.request().url()).pathname.split('/').at(-1);
        mediaRequests.push(name);
        if (name === 'qa-existing.mp4') return route.abort();
        return serveVideo(route, name.includes('green') ? files['green.mp4'] : files['red.mp4']);
      });
      await page.route(endpoint + '/*.mp4', route => {
        const allowed = route.request().url().endsWith('/green.mp4');
        mediaRequests.push(allowed ? 'remote-green' : 'remote-denied');
        return serveVideo(route, files['green.mp4'], {
          'Access-Control-Allow-Origin': allowed ? '*' : 'https://unrelated.example.test',
        });
      });
    } });

    const { page } = fixture;
    page.setDefaultTimeout(8000);
    await page.evaluate(() => AiOsModuleLoader.ensure(['canvas-agent-ui']));
    await page.locator('#canvasAgentToggle[aria-expanded="false"]').click();
    const panel = page.locator('#canvasAgentPanel');
    const prompt = page.locator('#canvasAgentPrompt');
    const videoTiles = panel.locator('#canvasAgentContext [data-agent-material-type="video"]');
    const frames = tile => tile.locator('img[src]');
    const chooseReference = async (name, search) => {
      await prompt.press('Control+End');
      await page.keyboard.insertText(' @');
      const picker = page.locator('#canvasAgentMaterialPicker');
      if (search) await picker.getByRole('searchbox').fill(search);
      await picker.getByRole('button', { name }).click();
    };

    await page.locator('#canvasAgentContextAdd').click();
    const chooser = page.waitForEvent('filechooser');
    await page.locator('[data-agent-attachment="upload"]').click();
    await (await chooser).setFiles([red, green]);
    await videoTiles.nth(1).waitFor();
    await frames(videoTiles.first()).waitFor({ timeout: 6000 });
    await frames(videoTiles.nth(1)).waitFor({ timeout: 6000 });
    const color = locator => locator.evaluate(async img => {
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
    });
    const inTile = index => frames(videoTiles.nth(index));
    const redCover = await color(inTile(0));
    const greenCover = await color(inTile(1));
    assert.ok(redCover[0] > 175 && redCover[1] < 65, String(redCover));
    assert.ok(greenCover[1] > 175 && greenCover[0] < 65, String(greenCover));
    await chooseReference(/red.mp4/);
    const mention = prompt.locator('.canvas-agent-numbered-reference');
    const label = mention.locator('.flora-prompt-mention-label');
    assert.equal(await label.textContent(), '@视频1');
    await mention.locator('img.is-loaded').waitFor();
    assert.deepEqual(await color(mention.locator('img')), redCover);
    await videoTiles.nth(1).locator('button').first().press('Alt+ArrowLeft');
    await mention.locator('img.is-loaded').waitFor();
    assert.deepEqual(await color(mention.locator('img')), greenCover);
    assert.equal(await label.textContent(), '@视频1');

    const paste = entries => prompt.evaluate((input, entries) => {
      const clipboardData = new DataTransfer();
      for (const [type, value] of Object.entries(entries)) clipboardData.setData(type, value);
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, entries);
    const copied = await prompt.evaluate(input => {
      const clipboardData = new DataTransfer();
      window.getSelection().selectAllChildren(input);
      input.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }));
      return clipboardData.getData('text/plain');
    });
    assert.equal(copied.trim(), '视频1');
    await prompt.fill('');
    await paste({ 'text/plain': copied });
    await mention.locator('img.is-loaded').waitFor();
    assert.deepEqual(await color(mention.locator('img')), greenCover);

    await page.locator('#canvasAgentContextAdd').click();
    await page.locator('[data-agent-attachment="library"]').click();
    await page.locator('#canvasAssetLibraryPanel [data-asset-id="video-library"] [data-asset-insert]').click();
    assert.deepEqual(await color(inTile(2)), [83, 108, 191]);
    await page.locator('#canvasAgentContextAdd').click();
    await page.locator('[data-agent-attachment="library"]').click();
    await page.locator('#canvasAssetLibraryPanel [data-asset-id="image-library"] [data-asset-insert]').click();
    const imageTile = panel.locator('#canvasAgentContext [data-agent-material-type="image"] img');
    assert.deepEqual(await color(imageTile), [83, 108, 191]);

    const canvasId = await page.evaluate(() =>
      addCanvasVideoNode({ x: 12000, y: 9000 }, { src: '/output/qa-canvas-green.mp4', name: '离屏画布视频' }).dataset.id);
    await chooseReference(/离屏画布视频/);
    await mention.last().locator('img.is-loaded').waitFor({ timeout: 12000 });
    assert.equal(await label.last().textContent(), '@视频3');
    assert.deepEqual(await color(mention.last().locator('img')), greenCover);
    assert.deepEqual(await color(inTile(2)), greenCover);
    assert.equal(await page.locator(`.canvas-node[data-id="${canvasId}"]`).count(), 0, '取帧不挂载离屏节点');

    await paste({ 'text/plain': endpoint + '/green.mp4' });
    assert.deepEqual(await color(inTile(4)), greenCover);
    const blockedRequest = page.waitForEvent('requestfailed', request => request.url().endsWith('/denied.mp4'));
    await paste({ 'text/html': `<video src="${endpoint}/denied.mp4"></video>` });
    await videoTiles.nth(5).locator('.canvas-agent-context-placeholder').waitFor();
    await blockedRequest;
    assert.equal(await frames(videoTiles.nth(5)).count(), 0);
    assert.equal(await panel.locator('video').count(), 0, '附件栏和引用标签只渲染图片，不挂载播放器');
    fs.mkdirSync(proof, { recursive: true });
    await panel.locator('#canvasAgentForm').screenshot({ path: path.join(proof, 'video-covers.png') });
    const measurePan = async () => {
      const requestsBeforePan = mediaRequests.length;
      await page.evaluate(() => {
        const context = document.querySelector('#canvasAgentContext');
        const sample = { directMutations: 0, durations: [], observer: new MutationObserver(records => {
          sample.directMutations += records.length;
        }) };
        sample.observer.observe(context, { childList: true });
        let previous = performance.now();
        function frame(timestamp) {
          sample.durations.push(timestamp - previous);
          previous = timestamp;
          sample.frame = requestAnimationFrame(frame);
        }
        sample.frame = requestAnimationFrame(frame);
        window.__panSample = sample;
      });
      await page.mouse.move(130, 400);
      await page.mouse.down({ button: 'middle' });
      await page.mouse.move(380, 550, { steps: 30 });
      await page.mouse.move(130, 400, { steps: 30 });
      await page.mouse.up({ button: 'middle' });
      await page.mouse.wheel(0, 120);
      await page.mouse.wheel(0, -120);
      const sample = await page.evaluate(() => {
        const { directMutations, durations, observer, frame } = window.__panSample;
        observer.disconnect();
        cancelAnimationFrame(frame);
        const sorted = durations.slice(1).sort((a, b) => a - b);
        return { directMutations, frames: sorted.length, p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] };
      });
      assert.equal(sample.directMutations, 0, '画布操作保持附件栏 DOM');
      assert.equal(mediaRequests.length, requestsBeforePan, '画布拖动和缩放不重复读取视频');
      return sample;
    };
    const sevenMaterials = await measurePan();
    await page.evaluate(() => {
      for (let index = 1; index <= 13; index++) {
        addCanvasText({ x: 16000 + index * 400, y: 9000 }, { name: '混合附件 ' + index, text: '测试正文 ' + index, focus: false });
      }
    });
    for (let index = 1; index <= 13; index++) {
      await chooseReference(new RegExp('混合附件 ' + index + '(?:\\s|$)'), '混合附件 ' + index);
    }
    assert.equal(await panel.locator('#canvasAgentContext [data-agent-material-type]').count(), 20);
    const twentyMaterials = await measurePan();

    await panel.locator('#canvasAgentNewConversationHeader').click();
    await page.waitForFunction(() => document.querySelector('#canvasAgentPrompt').value === '');
    assert.equal(await videoTiles.count(), 0);
    await prompt.evaluate((input, bytes) => {
      const clipboardData = new DataTransfer();
      const file = new File([new Uint8Array(bytes)], 'clipboard.mp4', { type: 'video/mp4' });
      clipboardData.items.add(file);
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, [...files['red.mp4']]);
    await inTile(0).waitFor();
    assert.deepEqual(await color(inTile(0)), redCover);
    await chooseReference(/clipboard.mp4/);
    assert.equal(await label.textContent(), '@视频1');
    assert.deepEqual(await color(mention.locator('img')), redCover);
    assert.deepEqual(mediaRequests, ['qa-canvas-green.mp4', 'remote-green', 'remote-denied']);
    assert.deepEqual(fixture.errors, []);
    writeJSON(path.join(proof, 'checks.json'), { redCover, greenCover, mediaRequests, sevenMaterials, twentyMaterials });
  } finally {
    await fixture?.close();
    for (const file of [red, green]) if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(scratch);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
