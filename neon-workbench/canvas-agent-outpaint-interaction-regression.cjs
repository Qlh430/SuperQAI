const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture, writeJSON } = require('./dom-scaling-test-support.cjs');

const output = path.resolve(__dirname, '../.design/agent-outpaint-interaction-20261204');
const cover = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="#916049"/><circle cx="214" cy="88" r="44" fill="#efd28f"/><path d="M0 214 80 120 154 222 250 135 320 195V240H0Z" fill="#49666a"/></svg>';

async function testAgent(page) {
  await page.route('**/api/asset-library?scope=*', route => route.fulfill({ json: { entries: [{
    asset: { id: 'ui-qa-image', name: '测试风景图片' },
    resource: { type: 'image', metadata: { url: '/output/ui-qa.svg', thumbnailUrl: '/output/ui-qa-cover.svg' } },
  }] } }));
  await page.evaluate(() => AiOsModuleLoader.ensure(['canvas-agent-ui']));
  await page.locator('#canvasAgentToggle[aria-expanded="false"]').click();
  const prompt = page.locator('#canvasAgentPrompt');
  const menu = page.locator('#canvasAgentAttachmentPopover');
  const picker = page.locator('#canvasAgentMaterialPicker');
  const tiles = page.locator('#canvasAgentContext [data-agent-material-type]');
  const text = () => prompt.evaluate(input => input.value);
  const openMenu = () => page.locator('#canvasAgentContextAdd').click();
  const sourceId = await page.evaluate(() => addCanvasText({ x: 240, y: 320 },
    { text: '来自画布的正文', focus: false }).dataset.id);
  const boardCount = () => page.evaluate(() => serializeCanvasBoard().nodes.length);
  const initialBoardCount = await boardCount();
  await prompt.fill('原有草稿');
  await openMenu();
  assert.ok(await menu.isVisible(), '加号应打开原有三卡片菜单');
  assert.deepEqual(await menu.locator('strong').allTextContents(), ['从画布选择', '从资产库选择', '本地上传']);
  assert.equal(await picker.isVisible(), false);
  await menu.screenshot({ path: path.join(output, 'agent-attachment-menu.png') });
  await menu.getByRole('button', { name: /从画布选择/ }).click();
  assert.ok(await page.locator('[data-canvas-agent-picker-banner]').isVisible());
  await page.locator('#canvasPlane [data-id="' + sourceId + '"]').click();
  await page.keyboard.press('Escape');
  assert.equal(await tiles.count(), 1);
  assert.equal(await text(), '原有草稿');
  await openMenu();
  await menu.getByRole('button', { name: /从资产库选择/ }).click();
  await page.locator('#canvasAssetLibraryPanel [data-asset-insert]').first().click();
  await page.waitForFunction(() => document.querySelector('#canvasAssetLibraryPanel').hidden);
  assert.equal(await tiles.count(), 2);
  assert.equal(await text(), '原有草稿');
  const localFiles = [{ name: '本地参考一.txt', mimeType: 'text/plain', buffer: Buffer.from('第一份资料') },
    { name: '本地参考二.txt', mimeType: 'text/plain', buffer: Buffer.from('第二份资料') }];
  const upload = async () => {
    await openMenu();
    const chooser = page.waitForEvent('filechooser');
    await menu.getByRole('button', { name: /本地上传/ }).click();
    await (await chooser).setFiles(localFiles);
  };
  await upload();
  await page.waitForFunction(() => document.querySelectorAll('#canvasAgentContext [data-agent-material-type]').length === 4);
  await upload();
  await page.waitForFunction(() => !document.querySelector('#canvasAgentFileInput').value);
  assert.equal(await tiles.count(), 4);
  assert.equal(await text(), '原有草稿');
  assert.equal(await boardCount(), initialBoardCount, '常规 Agent 附件不应生成画布节点');
  await prompt.fill('前文 @');
  await picker.getByRole('button', { name: /测试风景图片/ }).click();
  await page.keyboard.insertText('后文');
  const chip = prompt.locator('.canvas-agent-numbered-reference');
  assert.equal(await chip.textContent(), '@图片1');
  assert.equal(await text(), '前文 @图片1 后文');
  const pointer = await prompt.evaluate(input => {
    const walker = document.createTreeWalker(input, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const offset = node.data.indexOf('后文');
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(node, offset); range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width * 0.8, y: (rect.top + rect.bottom) / 2 };
    }
  });
  const chipBefore = await chip.elementHandle();
  await page.mouse.click(pointer.x, pointer.y);
  await page.keyboard.insertText('中');
  assert.equal(await text(), '前文 @图片1 后中文');
  assert.equal(await chipBefore.evaluate(node => node.isConnected), true);
  await prompt.press('Home');
  await page.keyboard.insertText('起');
  assert.equal(await text(), '起前文 @图片1 后中文');
  await prompt.press('End');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: '候选', selectionStart: 2, selectionEnd: 2 });
  await cdp.send('Input.insertText', { text: '中文' });
  assert.equal(await text(), '起前文 @图片1 后中文中文');
  await cdp.detach();
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.insertText('新行');
  assert.match(await text(), /后中文中文\n新行/);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Backspace');
  assert.match(await text(), /\n行$/);
  await page.keyboard.press('End');
  await page.locator('.canvas-agent-prompt-area').screenshot({ path: path.join(output, 'agent-caret.png'), caret: 'initial' });
  await page.keyboard.insertText('@');
  const item = picker.getByRole('button', { name: /测试风景图片/ });
  await page.waitForFunction(() => document.querySelector('#canvasAgentMaterialPicker [data-reference-id="asset:ui-qa-image"] img')?.naturalWidth > 0);
  const row = await item.evaluate(element => {
    const box = element.getBoundingClientRect();
    const thumb = element.querySelector('.flora-reference-picker-thumb').getBoundingClientRect();
    return { contained: thumb.top >= box.top && thumb.bottom <= box.bottom, size: thumb.height };
  });
  assert.ok(row.contained && row.size >= 40, JSON.stringify(row));
  const distance = await picker.evaluate(panel => {
    const caret = window.getSelection().getRangeAt(0).getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    return Math.min(Math.abs(bounds.bottom - caret.top), Math.abs(bounds.top - caret.bottom));
  });
  assert.ok(distance <= 10, '引用浮层应紧贴编辑器实际光标');
  assert.ok(await item.evaluate(element => element.classList.contains('is-selected')));
  const beforeHover = await item.boundingBox();
  await item.hover();
  assert.deepEqual(await item.boundingBox(), beforeHover);
  await picker.screenshot({ path: path.join(output, 'agent-reference-picker.png') });
  await item.click();
  assert.equal(await chip.count(), 2);
  const exported = await prompt.evaluate(input => {
    const range = document.createRange();
    range.selectNodeContents(input);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    const clipboardData = new DataTransfer();
    input.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }));
    return clipboardData.getData('text/plain');
  });
  assert.equal(exported, '起前文 图1 后中文中文\n行图1 ');
  await prompt.fill('');
  await prompt.evaluate((input, exported) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', exported);
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }, exported);
  assert.equal(await chip.count(), 2);
  assert.equal(await text(), '起前文 @图片1 后中文中文\n行@图片1 ');
}

async function testRotation(page) {
  await page.evaluate(async () => {
    await AiOsModuleLoader.ensure(['canvas-node-media']);
    const node = addCanvasImage('/output/ui-qa.svg', '旋转验收图', { x: 330, y: 260 }, { assetId: 'outpaint-ui-qa' });
    selectCanvasNode(node);
    if (!await openCanvasInlineOutpaint(node)) throw Error('无法打开扩图');
  });
  const handle = page.locator('[data-inline-outpaint-rotate]');
  const results = [];
  for (const scale of [0.7, 1, 1.35]) {
    await page.evaluate(scale => { canvasState.scale = scale; applyCanvasTransform(); }, scale);
    await page.mouse.move(30, 160);
    await page.waitForTimeout(160);
    const base = await handle.boundingBox();
    const x = base.x + base.width / 2, y = base.y + base.height / 2;
    const same = async phase => {
      await page.waitForTimeout(160);
      const current = await handle.boundingBox();
      for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(base[key] - current[key]) < 0.25,
        JSON.stringify({ scale, phase, base, current }));
    };
    await page.mouse.move(x, y);
    assert.equal(await handle.evaluate(node => node.matches(':hover')), true);
    await same('hover');
    await page.mouse.down();
    await same('pressed');
    assert.equal(await handle.textContent().then(text => text.includes('0.0°')), true);
    await page.mouse.move(x + 24, y + 20, { steps: 6 });
    await page.mouse.up();
    const angle = await page.evaluate(() => canvasInlineOutpaintState.geometry.rotation);
    assert.ok(Math.abs(angle) > 0.5 && Math.abs(angle) < 30, JSON.stringify({ scale, angle }));
    await page.screenshot({ path: path.join(output, `outpaint-rotate-${scale}.png`) });
    await page.locator('[data-inline-outpaint-reset]').click();
    results.push({ scale, angle });
  }
  writeJSON(path.join(output, 'rotation.json'), results);
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const tests = process.argv.includes('--rotation') ? [testRotation] : process.argv.includes('--agent') ? [testAgent] : [testAgent, testRotation];
  for (const test of tests) {
    const fixture = await openFixture({ width: 1440, height: 960, preparePage: page =>
      page.route('**/output/ui-qa*.svg*', route => route.fulfill({ contentType: 'image/svg+xml', body: cover })),
    });
    try {
      await test(fixture.page);
      assert.deepEqual(fixture.errors, []);
      console.log(`${test.name} passed`);
    } finally {
      await fixture.close();
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
