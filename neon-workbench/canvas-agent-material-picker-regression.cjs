const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
const stage = process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture, writeJSON } = require('./dom-scaling-test-support.cjs');
const output = path.resolve(__dirname, '../.design/agent-materials-20261203');

async function main() {
  const fixture = await openFixture({ width: 1440, height: 960, preparePage: async page => {
    const agent = fs.readFileSync(path.join(stage, 'canvas-agent-ui.js'), 'utf8').replace(/\}\)\(\);\s*$/, `
      window.__qaAttach = ids => {
        for (const id of ids) rememberCanvasAgentReference(id);
        renderCanvasAgentContext();
      };
      })();`);
    await page.route('**/canvas-agent-ui.js*', route => route.fulfill({ contentType: 'application/javascript', body: agent }));
    await page.route('**/output/agent-picker-*.png', route => {
      const letter = new URL(route.request().url()).pathname.match(/-([A-F])\.png$/)?.[1] || 'A';
      const background = ({ A: '#758da0', B: '#a18a67', C: '#789181', D: '#8d6175', E: '#9a8d57', F: '#68649b' })[letter];
      const body = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="${background}"/><text x="50" y="61" fill="white" text-anchor="middle" font-size="38">${letter}</text></svg>`;
      return route.fulfill({ contentType: 'image/svg+xml', body });
    });
    await page.route('**/api/image-thumbnails*', route => {
      const url = new URL(route.request().url()).searchParams.get('source') || '';
      return route.fulfill({ json: { item: { thumbnailUrl: url.replace('agent-picker-', 'agent-picker-thumb-'), lightweight: true, width: 100, height: 100 } } });
    });
    await page.route('**/api/asset-library?scope=*', route => route.fulfill({ json: { entries: [{
      asset: { id: 'standalone-library-asset', name: '资产库测试图片' },
      resource: { type: 'image', metadata: { url: '/output/agent-picker-B.png', thumbnailUrl: '/output/agent-picker-thumb-B.png' } },
    }] } }));
  } });
  try {
    const { page, context } = fixture;
    await context.grantPermissions(['clipboard-read','clipboard-write']);
    const ids = await page.evaluate(async () => {
      await AiOsModuleLoader.ensure(['canvas-agent-ui']);
      const sources = {};
      for (const [index, letter] of [...'ABCDEF'].entries()) {
        const node = addCanvasImage(`/output/agent-picker-${letter}.png`, `验收素材 ${letter}`, { x: index % 3 * 440, y: 20 + Math.floor(index / 3) * 440 });
        node.dataset.assetId = `fixture-asset-${letter}`;
        syncCanvasNodeModel(node);
        sources[letter] = node.dataset.id;
      }
      return sources;
    });
    await page.locator('#canvasAgentToggle[aria-expanded="false"]').click();
    await page.evaluate(ids => __qaAttach([...('ABCDE')].map(letter => ids[letter])), ids);
    assert.equal(await page.locator('#canvasAgentContext [data-agent-node-id]').count(), 5);
    await page.evaluate(id => selectCanvasNode(ensureCanvasNodeMounted(id)), ids.F);
    assert.equal(await page.locator('#canvasAgentContext [data-agent-node-id]').count(), 5, '普通画布选择不会自动成为附件');
    const boardLength = await page.evaluate(() => serializeCanvasBoard().nodes.length);
    const prompt = page.locator('#canvasAgentPrompt');
    const picker = page.locator('#canvasAgentMaterialPicker');
    const chip = letter => page.locator(`#canvasAgentContext [data-agent-node-id="${ids[letter]}"]`);
    const pickerItem = letter => page.locator(`[data-agent-mention-id="${ids[letter]}"]:visible`).first();
    await prompt.fill('参考 @');
    await pickerItem('E').click({ timeout: 5500 });
    assert.match(await prompt.evaluate(input => input.value), /@图片5/);
    await prompt.press('End');
    await prompt.press('Shift+Digit2');
    await pickerItem('B').click();
    assert.match(await prompt.evaluate(input => input.value), /@图片5\s+@图片2/);
    await prompt.press('End');
    await prompt.press('Shift+Digit2');
    await picker.getByRole('button', { name: '图片', exact: true }).click();
    assert.equal(await pickerItem('E').isVisible(), true);
    const geometry = await picker.evaluate(panel => {
      const caret = window.getSelection().getRangeAt(0).getBoundingClientRect();
      const bounds = panel.getBoundingClientRect();
      const distance = Math.min(Math.abs(bounds.bottom - caret.top), Math.abs(bounds.top - caret.bottom));
      return { distance, left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom };
    });
    assert.ok(geometry.distance <= 11 && geometry.left >= 0 && geometry.top >= 0 && geometry.right <= 1440 && geometry.bottom <= 960, JSON.stringify(geometry));
    await page.waitForFunction(() => [...document.querySelectorAll('#canvasAgentMaterialPicker img')].some(img => img.naturalWidth > 0));
    fs.mkdirSync(output, { recursive: true });
    await page.screenshot({ path: path.join(output, 'agent-picker.png') });
    await pickerItem('E').click();
    assert.match(await prompt.evaluate(input => input.value), /@图片5\s+@图片2\s+@图片5/);
    await prompt.press('End');
    await prompt.press('Shift+Digit2');
    await pickerItem('F').click();
    assert.match(await prompt.evaluate(input => input.value), /@图片6/);
    assert.equal(await page.locator('#canvasAgentContext [data-agent-node-id]').count(), 6);
    await page.waitForFunction(() => [...document.querySelectorAll('.canvas-agent-numbered-reference img')].some(img => img.naturalWidth > 0));
    await page.screenshot({ path: path.join(output, 'agent-positions.png') });
    await chip('E').dragTo(chip('A'), { targetPosition: { x: 3, y: 16 } });
    assert.deepEqual(await page.locator('#canvasAgentContext [data-agent-node-id]').evaluateAll(items => items.map(item => item.dataset.agentNodeId)),
      ['E', 'A', 'B', 'C', 'D', 'F'].map(letter => ids[letter]));
    assert.match(await prompt.evaluate(input => input.value), /@图片5\s+@图片2\s+@图片5\s+@图片6/);
    assert.equal(await page.locator('.canvas-agent-numbered-reference').first().getAttribute('title'), '验收素材 D');
    await prompt.press('End');
    await prompt.press('Shift+Digit2');
    await picker.getByRole('tab', { name: '资产库' }).click();
    await picker.getByRole('button', { name: /资产库测试图片/ }).click();
    assert.match(await prompt.evaluate(input => input.value), /@图片7/);
    await prompt.press('End');
    await prompt.press('Shift+Digit2');
    await picker.getByRole('button', { name: '本地上传' }).click();
    await page.locator('#canvasAgentFileInput').setInputFiles({ name: '字幕验收.txt', mimeType: 'text/plain', buffer: Buffer.from('本地文本附件正文') });
    await page.waitForFunction(() => document.querySelector('#canvasAgentPrompt').value.includes('@文本1'));
    assert.equal(await page.evaluate(() => serializeCanvasBoard().nodes.length), boardLength, '从画布、资产库、上传添加均未创建节点');
    writeJSON(path.join(output, 'position-check.json'), { prompt: await prompt.evaluate(input => input.value), ids, geometry, boardLength });
  } finally {
    await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
