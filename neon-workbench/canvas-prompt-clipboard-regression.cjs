const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture } = require('./dom-scaling-test-support.cjs');
const output = path.resolve(__dirname, '../.design/prompt-clipboard-20261203');

async function main() {
  const fixture = await openFixture({ width: 1440, height: 960 });
  const { page, context } = fixture;
  const requests = [];
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/qa-clipboard-*.png', route => {
    const { pathname } = new URL(route.request().url());
    const letter = pathname.match(/-([A-G])\.png$/)?.[1] || 'A';
    const colors = { A: '#60758a', B: '#9b835d', C: '#5e816d', D: '#8c6479', E: '#978547', F: '#455588', G: '#397b82' };
    return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="${colors[letter]}"/><text fill="white" x="48" y="63" text-anchor="middle" font-size="46">${letter}</text></svg>` });
  });
  await page.route('**/api/image-jobs', async route => {
    const body = route.request().postDataJSON();
    requests.push({ prompt: body.prompt, refs: body.reference_images.map(({ assetId, url, sourceNodeId }) => ({ assetId, url, sourceNodeId })) });
    await route.fulfill({ status: 400, json: { error: '验收拦截，未执行生成。', code: 'invalid_request' } });
  });
  try {
    const ids = await page.evaluate(() => {
      const first = addCanvasImageGeneratorNode({ x: 0, y: 0 }, { focus: false });
      const second = addCanvasImageGeneratorNode({ x: 1100, y: 0 }, { focus: false });
      const sources = Object.fromEntries([...('ABCDEFG')].map((letter, index) => {
        const node = addCanvasImage(`/qa-clipboard-${letter}.png`, `验收图 ${letter}`, { x: -900, y: index * 300 });
        node.dataset.assetId = `qa-clipboard-${letter}`;
        syncCanvasNodeModel(node);
        return [letter, node.dataset.id];
      }));
      for (const [target, letters] of [[first, 'ABCDE'], [second, 'FG']]) {
        for (const letter of letters) CanvasReferenceBridge.add({ targetNodeId: target.dataset.id, sourceNodeId: sources[letter] });
      }
      return { first: first.dataset.id, second: second.dataset.id, sources };
    });
    const select = async id => {
      await page.evaluate(id => {
        const node = ensureCanvasNodeMounted(id);
        selectCanvasNode(node);
        Object.assign(canvasState, { x: 550 - Number(node.dataset.x), y: 55, scale: 1 });
        applyCanvasTransformNow();
      }, id);
      const node = page.locator(`[data-id="${id}"].canvas-node`);
      await node.getByRole('textbox', { name: '提示词', exact: true }).waitFor();
      return node;
    };
    const editorOf = node => node.getByRole('textbox', { name: '提示词', exact: true });
    const textOf = node => node.locator('textarea.canvas-node-prompt').inputValue();
    const labelsOf = editor => editor.locator('.flora-prompt-mention-chip').allTextContents();
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    const paste = async (editor, text) => {
      await page.evaluate(text => navigator.clipboard.writeText(text), text);
      await editor.press('Control+v');
    };
    const selectedText = (editor, start, end) => editor.evaluate((element, { start, end }) => {
      const range = document.createRange();
      range.setStartBefore(element.querySelectorAll('.flora-prompt-mention-chip')[start]);
      range.setEndAfter(element.querySelectorAll('.flora-prompt-mention-chip')[end]);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }, { start, end });
    const first = await select(ids.first);
    const editor = editorOf(first);
    await paste(editor, '以图5为主体，参考图2');
    assert.deepEqual(await labelsOf(editor), ['@图片5', '@图片2']);
    assert.equal(await textOf(first), '以@图片5为主体，参考@图片2');

    await editor.fill('');
    const raw = '以图5为主体，参考图 2与图片1。\n图片 2、@图5、@图片1、图二、Image 5\n图片数量、图像分辨率、图10、图21、Image 2D、图一百、图片一共五张。';
    const plain = '以图5为主体，参考图2与图1。\n图2、图5、图1、图2、图5\n图片数量、图像分辨率、图10、图21、Image 2D、图一百、图片一共五张。';
    await paste(editor, raw);
    assert.deepEqual(await labelsOf(editor), ['@图片5', '@图片2', '@图片1', '@图片2', '@图片5', '@图片1', '@图片2', '@图片5']);
    assert.match(await first.locator('.flora-prompt-mention-warning').innerText(), /图10、图21.*缺少对应素材/);
    await editor.press('Control+a');
    await editor.press('Control+c');
    assert.equal(await clipboard(), plain);
    await selectedText(editor, 0, 1);
    await editor.press('Control+c');
    assert.equal(await clipboard(), '图5为主体，参考图2');
    await selectedText(editor, 0, 1);
    const selectedBox = await editor.evaluate(() => getSelection().getRangeAt(0).getBoundingClientRect().toJSON());
    await page.mouse.click(selectedBox.x + selectedBox.width / 2, selectedBox.y + selectedBox.height / 2, { button: 'right' });
    await page.locator('.flora-prompt-copy-menu:popover-open').getByRole('button', { name: '复制', exact: true }).click();
    await page.waitForFunction(() => navigator.clipboard.readText().then(value => value === '图5为主体，参考图2'));
    await selectedText(editor, 2, 2);
    await editor.press('Control+x');
    assert.equal(await clipboard(), '图1');
    assert.equal((await labelsOf(editor)).length, 7);
    await editor.press('Control+z');
    assert.equal((await labelsOf(editor)).length, 8);
    await editor.press('Control+End');
    await first.getByRole('button', { name: '复制提示词', exact: true }).click();
    await page.waitForFunction(expected => navigator.clipboard.readText().then(value => value === expected), plain);

    const second = await select(ids.second);
    const target = editorOf(second);
    await target.press('Control+v');
    assert.deepEqual(await labelsOf(target), ['@图片2', '@图片1', '@图片2', '@图片1', '@图片2']);
    await target.press('Control+a');
    await target.press('Control+c');
    assert.equal(await clipboard(), plain);
    assert.deepEqual(await second.evaluate(node => readCanvasPromptMentions(node).map(ref => ref.sourceNodeId)),
      ['G', 'F', 'G', 'F', 'G'].map(letter => ids.sources[letter]));
    assert.match(await second.locator('.flora-prompt-mention-warning').innerText(), /图5.*缺少对应素材/);

    await select(ids.first);
    await editor.fill('');
    await paste(editor, '  图5图2  <b>文本</b>\n\n图三\n');
    const whitespace = '  @图片5@图片2  <b>文本</b>\n\n@图片3\n';
    assert.equal(await textOf(first), whitespace);
    await editor.press('Control+a');
    await editor.press('Control+c');
    assert.equal(await clipboard(), '  图5图2  <b>文本</b>\n\n图3\n');
    await first.getByRole('button', { name: '放大操作区', exact: true }).click();
    await editor.fill('');
    await paste(editor, '以图5为主体，参考图2');
    await editor.press('End');
    await paste(editor, '\n图5的构图');
    assert.equal(await textOf(first), '以@图片5为主体，参考@图片2\n@图片5的构图');
    await page.evaluate(({ first, sources }) => {
      const incoming = getCanvasIncomingReferenceMaterials(first);
      const key = letter => incoming.find(ref => ref.sourceNodeId === sources[letter]).key;
      CanvasReferenceBridge.sort({ targetNodeId: first, fromKey: key('E'), toKey: key('A'), placement: 'before' });
      CanvasReferenceBridge.sort({ targetNodeId: first, fromKey: key('A'), toKey: key('D'), placement: 'after' });
    }, ids);
    await first.getByRole('button', { name: '复制提示词', exact: true }).click();
    const exported = '以图5为主体，参考图2\n图5的构图';
    await page.waitForFunction(expected => navigator.clipboard.readText().then(value => value === expected), exported);
    await editor.press('Control+a');
    await editor.press('Control+v');
    assert.deepEqual(await labelsOf(editor), ['@图片5', '@图片2', '@图片5']);
    assert.deepEqual(await editor.locator('.flora-prompt-mention-chip img').evaluateAll(imgs => imgs.map(img => img.getAttribute('src'))),
      ['/qa-clipboard-A.png', '/qa-clipboard-B.png', '/qa-clipboard-A.png']);
    fs.mkdirSync(output, { recursive: true });
    await page.screenshot({ path: path.join(output, 'expanded-round-trip.png') });
    await page.evaluate(async id => {
      const node = getCanvasNode(id);
      const field = node.querySelector('.canvas-node-model');
      field.add(new Option('验收图片模型', 'qa-clipboard'));
      field.value = 'qa-clipboard';
      field.dataset.modelSelection = 'exact';
      delete field.dataset.catalogUnavailable;
      node.dataset.canvasModel = 'qa-clipboard';
      return runCanvasImageEdit(node);
    }, ids.first);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].refs.map(ref => [ref.assetId, ref.url]), [['qa-clipboard-B', '/qa-clipboard-B.png'], ['qa-clipboard-A', '/qa-clipboard-A.png']]);
    assert.match(requests[0].prompt, /^以@图片2为主体，参考@图片1\n@图片2的构图/);
    assert.deepEqual(fixture.errors, []);
    fs.writeFileSync(path.join(output, 'request-and-clipboard.json'), JSON.stringify({ exported, requests }, null, 2));
    console.log(JSON.stringify({ checked: ['普通和放大粘贴', '缺失编号', '空格和换行', '全文和局部纯文本', '右键复制', '剪切与撤销', '跨节点', '排序和往返', '拦截生成请求'], output }));
  } finally { await fixture.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
