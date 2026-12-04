const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.AI_OS_TEST_URL ||= 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture } = require('./dom-scaling-test-support.cjs');

const items = Array.from({ length: 18 }, (_, index) => ({
  id: `material-${index}`, type: ['image', 'video', 'text'][index % 3],
  name: `测试素材 ${index}`, sourceNodeId: `material-${index}`, compatible: true,
}));
const panel = '.flora-reference-picker:not([hidden])';
const evidence = process.env.PICKER_QA_DIR;
const capture = (page, name) => evidence && page.screenshot({ path: path.join(evidence, `${name}.png`) });
const nextPaint = page => page.evaluate(async () => {
  for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
});

async function setup(page) {
  await page.evaluate(items => {
    window.__qaReferenceTarget = addCanvasImageGeneratorNode({ x: 200, y: 100 }, { focus: false });
    selectCanvasNode(__qaReferenceTarget);
    const bridge = window.CanvasReferenceBridge;
    window.__qaOriginalReferenceBridge = bridge;
    window.__qaAddedReferences = new Set();
    window.CanvasReferenceBridge = {
      ...bridge,
      list: () => items,
      isAdded: ({ sourceNodeId, assetId }) => __qaAddedReferences.has(sourceNodeId || assetId),
      add: ({ sourceNodeId }) => __qaAddedReferences.add(sourceNodeId),
      addAsset: ({ asset }) => __qaAddedReferences.add(asset.assetId),
      canAddAsset: () => ({ ok: true }),
    };
    const viewport = document.querySelector('#infiniteCanvas');
    viewport.style.margin = '28px 42px 32px 50px';
    viewport.style.width = 'auto';
    viewport.style.minHeight = '0';
    Object.assign(canvasState, { x: 240, y: 40, scale: .75 });
    applyCanvasTransformNow();
  }, items);
  await page.locator('.flora-generator-add-reference:visible').first().waitFor();
}

async function moveAnchor(page, selector, x, y) {
  await page.evaluate(({ selector, x, y }) => {
    const anchor = document.querySelector(selector);
    const viewport = document.querySelector('#infiniteCanvas');
    const bounds = viewport.getBoundingClientRect();
    // Place the real button at a controlled screen position without altering
    // canvas state or the production panel's positioning implementation.
    anchor.style.removeProperty('translate');
    const viewScale = anchor.getBoundingClientRect().width / anchor.offsetWidth || 1;
    const rect = anchor.getBoundingClientRect();
    anchor.style.translate = [
      (bounds.left + x * bounds.width - (rect.left + rect.width / 2)) / viewScale,
      (bounds.top + y * bounds.height - (rect.top + rect.height / 2)) / viewScale,
    ].map(value => `${value}px`).join(' ');
  }, { selector, x, y });
}

function readPlacement(page, selector) {
  return page.evaluate(({ selector, panel }) => {
    const anchor = document.querySelector(selector);
    const picker = document.querySelector(panel);
    const canvas = document.querySelector('#infiniteCanvas');
    return {
      anchor: anchor.getBoundingClientRect().toJSON(),
      panel: picker.getBoundingClientRect().toJSON(),
      canvas: canvas.getBoundingClientRect().toJSON(),
      screen: { width: innerWidth, height: innerHeight },
      visibility: getComputedStyle(picker).visibility,
    };
  }, { selector, panel });
}

async function verify(page, selector, allowed = ['right', 'left', 'down', 'up']) {
  const point = await readPlacement(page, selector);
  const { anchor, panel: p, canvas: c, screen } = point;
  assert.equal(point.visibility, 'visible');
  assert.ok(p.left >= Math.max(c.left, 0) + 7.5 && p.right <= Math.min(c.right, screen.width) - 7.5 &&
    p.top >= Math.max(c.top, 0) + 7.5 && p.bottom <= Math.min(c.bottom, screen.height) - 7.5,
  `面板超出可视画布 ${JSON.stringify(point)}`);
  const gaps = { right: p.left - anchor.right, left: anchor.left - p.right, down: p.top - anchor.bottom, up: anchor.top - p.bottom };
  assert.ok(allowed.some(side => Math.abs(gaps[side] - 8) < 1.5), `面板应紧贴入口 ${JSON.stringify({ allowed, gaps })}`);
}

async function placeAt(page, selector, x, y, allowed) {
  const close = page.locator(panel + ' .flora-reference-picker-close');
  if (await close.isVisible()) await close.click();
  await moveAnchor(page, selector, x, y);
  await page.locator(selector).evaluate(button => button.click());
  await nextPaint(page);
  await verify(page, selector, allowed);
}

async function checkNativeMotion(page, selector) {
  await page.locator(selector).click();
  await verify(page, selector, ['right', 'left']);
  await capture(page, '1440-open');
  const initial = await readPlacement(page, selector);
  const x = initial.canvas.left + 165, y = initial.canvas.top + 140;
  assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('#infiniteCanvas')?.id, [x, y]), 'infiniteCanvas');
  await page.mouse.move(x, y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(x - 76, y + 38, { steps: 7 });
  await page.mouse.up({ button: 'middle' });
  await nextPaint(page);
  const panned = await readPlacement(page, selector);
  assert.ok(Math.abs(initial.anchor.left - panned.anchor.left) > 40);
  await verify(page, selector);
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, -195);
  await nextPaint(page);
  const zoomed = await readPlacement(page, selector);
  assert.ok(Math.hypot(zoomed.anchor.x - panned.anchor.x, zoomed.anchor.y - panned.anchor.y) > 2);
  await verify(page, selector);
  const old = zoomed.anchor.x;
  await page.evaluate(() => {
    const node = __qaReferenceTarget;
    node.dataset.x = String(Number(node.dataset.x) + 50);
    updateCanvasNodePosition(node);
  });
  await nextPaint(page);
  assert.notEqual((await readPlacement(page, selector)).anchor.x, old);
  await verify(page, selector);
  await page.setViewportSize({ width: 910, height: 875 });
  await nextPaint(page);
  await verify(page, selector);
  await page.locator('#infiniteCanvas').evaluate(view => { view.style.marginRight = '112px'; });
  await nextPaint(page);
  await verify(page, selector);
  await page.locator('#infiniteCanvas').evaluate(view => { view.style.marginRight = '42px'; });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await nextPaint(page);
}

async function checkContent(page, selector) {
  const picker = page.locator(panel);
  const cards = picker.locator('.flora-reference-picker-item');
  for (const type of ['image', 'video', 'text']) {
    await picker.locator(`[data-reference-type="${type}"]:is(button):not(.flora-reference-picker-item)`).click();
    assert.equal(await cards.count(), 6);
    assert.ok(await cards.evaluateAll((nodes, type) => nodes.every(node => node.dataset.referenceType === type), type));
  }
  await picker.locator('[data-reference-type="all"]').click();
  const search = picker.getByRole('searchbox');
  await picker.getByRole('button', { name: '关闭素材面板' }).hover();
  await search.focus();
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
  await verify(page, selector);
  await search.fill('测试素材 3');
  assert.equal(await cards.count(), 1);
  await cards.first().click();
  await cards.first().click();
  assert.equal(await page.evaluate(() => __qaAddedReferences.size), 1);
  assert.match(await cards.first().innerText(), /已添加/);
  await nextPaint(page);
  await verify(page, selector);
  await search.fill('');
  let respond;
  const release = new Promise(resolve => { respond = resolve; });
  let markRequested;
  const requested = new Promise(resolve => { markRequested = resolve; });
  const assets = route => {
    markRequested();
    return release.then(() => route.fulfill({ json: { entries: [
      { asset: { id: 'qa-library', name: '延迟加载的资产' }, preview: { kind: 'image', url: '/qa-picker.png' } },
    ] } }));
  };
  await page.route('**/api/asset-library?*', assets);
  await page.route('**/qa-picker.png', route => route.fulfill({ contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64') }));
  await picker.getByRole('tab', { name: '资产' }).click();
  let loading;
  try {
    await requested;
    await verify(page, selector);
    loading = await readPlacement(page, selector);
  } finally { respond(); }
  await picker.getByRole('button', { name: /延迟加载的资产/ }).waitFor();
  assert.equal(await cards.count(), 1, '三个资产来源中的同 ID 只出现一次');
  await nextPaint(page);
  await verify(page, selector);
  const loaded = await readPlacement(page, selector);
  assert.ok(Math.abs(loaded.panel.height - loading.panel.height) <= 32, '切换资产分类时，短列表和加载占位的面板高度应接近');
  await cards.first().click();
  assert.equal(await page.evaluate(() => __qaAddedReferences.size), 2);
  await picker.getByRole('tab', { name: '画布' }).click();
  assert.ok(await cards.count() > 0 && await cards.count() <= 18, '画布分类应恢复首屏卡片');
  const file = page.waitForEvent('filechooser');
  await picker.getByRole('button', { name: '本地上传' }).click();
  assert.equal(await (await file).element().getAttribute('aria-label'), '选择参考素材');
  const box = await readPlacement(page, selector);
  await page.mouse.click(box.canvas.right - 20, box.canvas.top + 18);
  assert.equal(await picker.count(), 0, '点击画布空白关闭');
}

async function checkNarrow(page, selector) {
  await page.setViewportSize({ width: 390, height: 790 });
  await page.evaluate(() => selectCanvasNode(__qaReferenceTarget));
  await nextPaint(page);
  await placeAt(page, selector, .5, .17, ['down']);
  await placeAt(page, selector, .5, .83, ['up']);
  await page.setViewportSize({ width: 390, height: 535 });
  await nextPaint(page);
  await placeAt(page, selector, .5, .28, ['down']);
  await verify(page, selector, ['down']);
  const grid = page.locator(`${panel} .flora-reference-picker-grid`);
  const gridMetrics = await grid.evaluate(list => {
    list.scrollTop = list.scrollHeight;
    return { scrollTop: list.scrollTop, visible: list.clientHeight, full: list.scrollHeight };
  });
  assert.ok(gridMetrics.scrollTop > 0 && gridMetrics.visible < gridMetrics.full);
  const bounds = await page.locator(panel).boundingBox();
  for (const control of [page.locator(panel).getByRole('tab').first(),
    page.locator(panel).getByRole('searchbox'), page.locator(panel).getByRole('button', { name: '本地上传' })]) {
    const rect = await control.boundingBox();
    assert.ok(rect && rect.y >= bounds.y && rect.y + rect.height <= bounds.y + bounds.height);
  }
  await capture(page, '390-constrained');
}

async function checkCommerce(page) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => {
    const node = addCanvasMinimaxH3Node({ x: 250, y: 70 }, { modelId: 'h3-commerce' });
    selectCanvasNode(node);
    Object.assign(canvasState, { x: 220, y: 40, scale: .75 });
    applyCanvasTransformNow();
    window.__qaSlotActions = [];
    CanvasReferenceBridge.pickCommerceImage = (_, slot) => __qaSlotActions.push(['canvas', slot]);
    CanvasReferenceBridge.useSelectedCommerceImage = (_, slot) => __qaSlotActions.push(['selected', slot]);
    window.addEventListener('flora-h3-commerce-slot-assign', event =>
      __qaSlotActions.push(['image', event.detail.slot, event.detail.image.id]), { capture: true });
  });
  const slot = index => `.canvas-node.is-selected .canvas-h3-commerce-slot[data-slot="${index}"] .canvas-h3-commerce-slot-choose`;
  await page.locator(slot(0)).waitFor();
  for (const [index, side] of [[0, 'right'], [1, 'left'], [2, 'right'], [3, 'left']]) {
    await placeAt(page, slot(index), side === 'right' ? .08 : .92, index < 2 ? .1 : .88, [side]);
    assert.equal(await page.locator(panel).locator('.flora-reference-picker-item').count(), 6);
  }
  await page.locator(panel).getByRole('button', { name: '从画布选择' }).click();
  await placeAt(page, slot(1), .8, .3, ['left']);
  await page.locator(panel).getByRole('button', { name: '使用当前选中素材' }).click();
  await placeAt(page, slot(0), .2, .3, ['right']);
  await page.locator(panel).locator('.flora-reference-picker-item').first().click();
  assert.deepEqual(await page.evaluate(() => __qaSlotActions), [['canvas', 3], ['selected', 1], ['image', 0, 'material-0']]);
  await placeAt(page, slot(2), .2, .3, ['right']);
  const file = page.waitForEvent('filechooser');
  await page.locator(panel).getByRole('button', { name: '本地上传' }).click();
  assert.equal(await (await file).element().evaluate(input => input.closest('.canvas-h3-commerce-slot').dataset.slot), '2');
  assert.equal(await page.locator(panel).count(), 0);
}

async function checkPromptMentions(page) {
  const node = page.locator('.canvas-node.is-selected');
  const editor = node.getByRole('textbox', { name: '提示词', exact: true });
  const trigger = node.getByRole('button', { name: '@ 引用素材', exact: true });
  const picker = page.locator(`${panel}.is-prompt-mention`);
  const results = [];
  const draft = Array.from({ length: 10 }, () => '保留这一行提示词').join('\n');
  for (const [width, height] of [[1440, 900], [1728, 960], [768, 720], [390, 600], [390, 420]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => {
      document.querySelector('#infiniteCanvas').style.margin = '';
      Object.assign(canvasState, { x: Math.max(0, innerWidth / 2 - 330), y: 35, scale: .6 });
      applyCanvasTransformNow();
    });
    await nextPaint(page);
    const anchor = await trigger.boundingBox();
    await page.evaluate(({ dx, dy }) => {
      canvasState.x += dx;
      canvasState.y += dy;
      applyCanvasTransformNow();
    }, { dx: width / 2 - anchor.x, dy: height / 2 - anchor.y });
    await nextPaint(page);
    for (const expanded of [false, true]) {
      if (expanded) await node.getByRole('button', { name: '放大操作区', exact: true }).evaluate(button => button.click());
      await editor.fill(draft);
      if (expanded) {
        await editor.press('Control+Home');
        for (let line = 0; line < 5; line++) await editor.press('ArrowDown');
        await editor.press('End');
        await page.keyboard.insertText('@');
      } else {
        await editor.press('Control+Home');
        const caret = await editor.evaluate(() => getSelection().getRangeAt(0).getBoundingClientRect().toJSON());
        await page.evaluate(({ dx, dy }) => {
          canvasState.x += dx;
          canvasState.y += dy;
          applyCanvasTransformNow();
        }, { dx: Math.min(120, width / 2) - caret.x, dy: height * .35 - caret.y });
        await nextPaint(page);
        await page.keyboard.insertText('@');
      }
      await picker.waitFor().catch(async error => {
        const geometry = await editor.evaluate(element => ({ editor: element.getBoundingClientRect().toJSON(),
          caret: getSelection().getRangeAt(0).getBoundingClientRect().toJSON(), scrollTop: element.scrollTop }));
        throw new Error(JSON.stringify({ width, height, expanded, geometry }), { cause: error });
      });
      await picker.locator('.flora-reference-picker-item').nth(5).waitFor();
      await nextPaint(page);
      const metrics = await picker.evaluate(element => {
        const box = element.getBoundingClientRect();
        const list = element.querySelector('.flora-reference-picker-grid');
        list.scrollTop = 0;
        const listBox = list.getBoundingClientRect();
        const controls = [...element.querySelectorAll('[role=tablist], .flora-reference-picker-toolbar, .flora-reference-picker-upload')];
        const positions = () => controls.map(control => control.getBoundingClientRect().top);
        const before = positions();
        const fullRows = [...list.querySelectorAll('.flora-reference-picker-item')].filter(item => {
          const row = item.getBoundingClientRect();
          return row.top >= listBox.top && row.bottom <= listBox.bottom;
        }).length;
        list.scrollTop = list.scrollHeight;
        const upload = controls.at(-1).getBoundingClientRect();
        const localScroll = list.scrollTop > 0;
        list.scrollTop = 0;
        return { box: box.toJSON(), fullRows, listHeight: list.clientHeight, localScroll, fixed: before.every((top, i) => top === positions()[i]),
          reachesUpload: element.contains(document.elementFromPoint(upload.x + upload.width / 2, upload.y + upload.height / 2)),
          topLayer: element.matches(':popover-open') };
      });
      results.push({ width, height, expanded, ...metrics });
      await capture(page, `${width}-prompt-mention-${expanded ? 'expanded' : 'normal'}`);
      if (expanded) {
        await picker.getByRole('searchbox').focus();
        await picker.getByRole('button', { name: '关闭素材面板' }).click();
        assert.ok(await editor.evaluate(element => document.activeElement === element));
      } else {
        await page.keyboard.press('Escape');
      }
      await picker.waitFor({ state: 'hidden' });
      await page.keyboard.press('Backspace');
      if (expanded) {
        await node.getByRole('button', { name: '添加参考素材', exact: true }).click();
        const addPicker = page.locator(`${panel}:not(.is-prompt-mention)`);
        await addPicker.getByRole('searchbox').click();
        await addPicker.getByRole('button', { name: '关闭素材面板' }).click();
        await node.getByRole('button', { name: '关闭放大操作区', exact: true }).click();
      }
      assert.equal(await editor.innerText(), draft);
    }
  }
  for (const result of results) {
    const { box, width, height, expanded, fullRows, listHeight, localScroll, fixed, reachesUpload, topLayer } = result;
    const detail = JSON.stringify(result);
    assert.ok(box.left >= 7 && box.right <= width - 7 && box.top >= 7 && box.bottom <= height - 7, detail);
    assert.ok(box.width >= 320 && box.width <= 360 && box.height <= 520, detail);
    const minimumRows = box.height >= 500 ? 5 : box.height >= 420 ? 4 : box.height >= 340 ? 3 : box.height >= 270 ? 2 : 1;
    assert.ok(fullRows >= minimumRows, detail);
    assert.ok(listHeight >= 44, detail);
    assert.ok(localScroll && fixed && reachesUpload, detail);
    if (expanded) assert.ok(topLayer, detail);
  }
  console.log(JSON.stringify(results.map(({ width, height, expanded, fullRows, box }) => ({ width, height, expanded, fullRows, panelHeight: box.height }))));
}

async function checkCaretPlacement(page) {
  const node = page.locator('.canvas-node.is-selected');
  const editor = node.getByRole('textbox', { name: '提示词', exact: true });
  const trigger = node.getByRole('button', { name: '@ 引用素材', exact: true });
  const picker = page.locator(`${panel}.is-prompt-mention`);
  const results = [];
  const settle = async () => {
    await picker.waitFor();
    await picker.locator('.flora-reference-picker-item').nth(5).waitFor();
    await nextPaint(page);
  };
  const caretRect = () => editor.evaluate(element => {
    const range = getSelection().getRangeAt(0).cloneRange();
    range.collapse(false);
    const box = range.getBoundingClientRect();
    if (!box.height && element.textContent === '') {
      const rect = element.getBoundingClientRect();
      return { x: rect.left + element.clientLeft, top: rect.top, bottom: rect.top + 32, empty: true };
    }
    return { x: box.right, top: box.top, bottom: box.bottom };
  });
  const inspect = async (name, caret, side) => {
    const metrics = await picker.evaluate(element => {
      const { width, height, offsetLeft: x, offsetTop: y } = visualViewport;
      const list = element.querySelector('.flora-reference-picker-grid');
      return { panel: element.getBoundingClientRect().toJSON(), viewport: { width, height, x, y },
        listHeight: list.clientHeight, scrolls: list.scrollHeight > list.clientHeight };
    });
    const { panel: box, viewport } = metrics;
    const downGap = box.top - caret.bottom;
    const upGap = caret.top - box.bottom;
    const expectedLeft = Math.min(Math.max(caret.x, viewport.x + 8), viewport.x + viewport.width - 8 - box.width);
    const detail = JSON.stringify({ name, caret, expectedLeft, downGap, upGap, ...metrics });
    assert.ok(Math.abs(expectedLeft - box.left) < 1, detail);
    assert.ok(Math.abs((side === 'down' ? downGap : upGap) - 8) < (caret.empty ? 4 : 1), detail);
    assert.ok(box.top >= viewport.y + 7 && box.bottom <= viewport.y + viewport.height - 7, detail);
    assert.ok(metrics.listHeight >= 44 && metrics.scrolls, detail);
    results.push({ name, side, ...metrics });
  };
  const panTo = async (x, y) => {
    const caret = await caretRect();
    await page.evaluate(({ dx, dy }) => {
      canvasState.x += dx;
      canvasState.y += dy;
      applyCanvasTransformNow();
    }, { dx: x - caret.x, dy: y - caret.top });
    await nextPaint(page);
  };
  const setDraft = async (draft, key) => {
    await editor.fill(draft);
    await editor.press(key);
  };
  const typeAt = async () => {
    await page.keyboard.insertText('@');
    const caret = await caretRect();
    await settle();
    return caret;
  };
  await page.setViewportSize({ width: 1440, height: 960 });
  for (const [name, scale, x, y, key, side] of [
    ['普通首行靠左', .6, 170, 240, 'Home', 'down'],
    ['普通末尾靠右', 1, 1396, 205, 'End', 'down'],
    ['普通靠下', 1.5, 725, 777, 'End', 'up'],
  ]) {
    await page.evaluate(scale => { canvasState.scale = scale; applyCanvasTransformNow(); }, scale);
    await nextPaint(page);
    await setDraft('首行文字用于定位', key);
    await panTo(x, y);
    const caret = await typeAt();
    await inspect(name, caret, side);
    if (name === '普通首行靠左') {
      await panTo(340, 240);
      await inspect('画布平移', await caretRect(), 'down');
      await page.setViewportSize({ width: 1200, height: 920 });
      await nextPaint(page);
      await inspect('窗口尺寸变化', await caretRect(), 'down');
      await page.setViewportSize({ width: 1440, height: 960 });
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.5 });
      await nextPaint(page);
      await inspect('浏览器缩放', await caretRect(), 'down');
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
      await cdp.detach();
    }
    await page.keyboard.press('Escape');
  }
  await setDraft('前段 后段', 'Home');
  for (let i = 0; i < 2; i++) await editor.press('ArrowRight');
  await panTo(600, 230);
  const caret = await caretRect();
  await trigger.evaluate(button => button.click());
  await settle();
  await inspect('工具栏 @ 使用文本光标', caret, 'down');
  await picker.getByRole('searchbox').fill('测试素材');
  await picker.getByRole('button', { name: '图片', exact: true }).click();
  await inspect('搜索和筛选后', caret, 'down');
  await picker.getByRole('button', { name: '关闭素材面板' }).click();
  assert.equal(await editor.innerText(), '前段 后段');
  assert.deepEqual(await caretRect(), caret);
  await editor.press('Shift+ArrowLeft');
  await trigger.evaluate(button => button.click());
  await settle();
  await picker.getByRole('searchbox').focus();
  await page.keyboard.press('Escape');
  assert.equal(await editor.evaluate(() => getSelection().toString()), '段');
  await editor.fill('');
  await trigger.evaluate(button => button.click());
  await settle();
  await inspect('空提示词工具栏 @', await caretRect(), 'down');
  await page.keyboard.press('Escape');

  await node.getByRole('button', { name: '放大操作区', exact: true }).evaluate(button => button.click());
  await setDraft(Array.from({ length: 43 }, () => '长提示词可滚动').join('\n'), 'Control+Home');
  const first = await typeAt();
  await inspect('放大首行', first, 'down');
  await capture(page, 'expanded-caret-down');
  await editor.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await nextPaint(page);
  assert.equal(await picker.isVisible(), false, '光标滚出编辑区时隐藏浮层');
  await editor.evaluate(element => { element.scrollTop = 0; });
  await settle();
  await inspect('滚回原光标', await caretRect(), 'down');
  await page.keyboard.press('Escape');
  await editor.press('Control+End');
  const last = await typeAt();
  await inspect('滚动后末尾', last, 'up');
  await capture(page, 'expanded-caret-up');
  await page.keyboard.press('Escape');

  await page.route('**/qa-caret-*.png', route => route.fulfill({ contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="#438668"/></svg>' }));
  await page.evaluate(() => {
    for (const [index, name] of ['甲', '乙'].entries()) {
      const source = addCanvasImage(`/qa-caret-${index}.png`, `光标素材${name}`, { x: -900, y: index * 220 });
      __qaOriginalReferenceBridge.add({ sourceNodeId: source.dataset.id, targetNodeId: __qaReferenceTarget.dataset.id });
    }
    selectCanvasNode(__qaReferenceTarget);
  });
  await setDraft('前段 后段', 'Home');
  await editor.press('ArrowRight');
  await editor.press('ArrowRight');
  for (const name of ['甲', '乙']) {
    await page.keyboard.insertText('@');
    await picker.getByRole('searchbox').fill(`光标素材${name}`);
    await picker.getByRole('button', { name: new RegExp(`光标素材${name}`) }).click();
    await picker.waitFor({ state: 'hidden' });
  }
  assert.equal(await node.locator('textarea.canvas-node-prompt').inputValue(), '前段@图片1@图片2 后段');
  console.log(JSON.stringify(results.map(({ name, side, panel, listHeight }) => ({ name, side, height: panel.height, listHeight }))));
}

async function main() {
  if (evidence) fs.mkdirSync(evidence, { recursive: true });
  const fixture = await openFixture({ width: 1440, height: 1000 });
  const { page } = fixture;
  page.setDefaultTimeout(7000);
  const selector = '.canvas-node.is-selected .flora-generator-add-reference:not(.canvas-h3-commerce-slot-choose)';
  try {
    await setup(page);
    if (process.argv.includes('--caret')) {
      await checkCaretPlacement(page);
      assert.deepEqual(fixture.errors, []);
      return;
    }
    if (process.argv.includes('--prompt-mentions')) {
      await checkPromptMentions(page);
      assert.deepEqual(fixture.errors, []);
      return;
    }
    await checkNativeMotion(page, selector);
    await checkContent(page, selector);
    await moveAnchor(page, selector, .08, .1);
    await page.locator(selector).evaluate(button => button.click());
    await verify(page, selector, ['right']);
    for (const [x, y, side] of [[.92, .1, 'left'], [.08, .88, 'right'], [.92, .88, 'left'], [.5, .5, 'right'],
      [.03, .5, 'right'], [.97, .5, 'left'], [.5, .04, 'right'], [.5, .95, 'right']]) {
      await placeAt(page, selector, x, y, [side]);
    }
    for (const scale of [.5, 1, 2]) {
      await page.evaluate(scale => {
        canvasState.scale = scale;
        applyCanvasTransformNow();
      }, scale);
      await nextPaint(page);
      await placeAt(page, selector, .15, .25, ['right']);
    }
    await checkNarrow(page, selector);
    await checkCommerce(page);
    assert.deepEqual(fixture.errors, []);
    console.log('参考素材面板几何回归通过');
  } finally { await fixture.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
