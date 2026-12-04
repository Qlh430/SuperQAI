const assert = require('node:assert/strict');
const path = require('node:path');
process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
const { openFixture, writeJSON } = require('./dom-scaling-test-support.cjs');

async function main() {
  const fixture = await openFixture({ width: 1440, height: 960 });
  const { page } = fixture;
  const artifacts = path.resolve(__dirname, '../.design/agent-reference-chip-20261203');
  const cover = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="70"><rect width="100" height="70" fill="#76895b"/></svg>';
  await page.route('**/api/asset-library?scope=*', route => route.fulfill({ json: {
    entries: ['image', 'video', 'audio', 'text'].map(type => ({
      asset: { id: `qa-${type}`, name: `验收${type}` },
      resource: { type, metadata: { url: `/output/qa-chip-${type}`, thumbnailUrl: ['image','video'].includes(type) ? `/output/qa-chip-${type}-cover.svg` : undefined, text: '素材正文' } },
    })),
  } }));
  let originalRequests = 0;
  await page.route('**/output/qa-chip-*', route => {
    if (route.request().url().endsWith('-cover.svg')) return route.fulfill({ contentType: 'image/svg+xml', body: cover });
    originalRequests++;
    return route.abort();
  });
  try {
    await page.evaluate(() => AiOsModuleLoader.ensure(['canvas-agent-ui']));
    await page.locator('#canvasAgentToggle[aria-expanded="false"]').click();
    const prompt = page.locator('#canvasAgentPrompt');
    const picker = page.locator('#canvasAgentMaterialPicker');
    await prompt.fill('参考 @');
    await picker.getByRole('tab', { name: '资产库' }).click();
    for (const [index, type] of ['image', 'video', 'audio', 'text'].entries()) {
      if (index) {
        await prompt.press('End');
        await prompt.press('Shift+Digit2');
        if (!await picker.getByRole('tab', { name: '资产库' }).getAttribute('aria-selected').then(value => value === 'true')) {
          await picker.getByRole('tab', { name: '资产库' }).click();
        }
      }
      await picker.getByRole('button', { name: new RegExp(`验收${type}`) }).click();
    }
    const chips = page.locator('.canvas-agent-numbered-reference');
    const metrics = await chips.evaluateAll(tags => tags.map(tag => {
      const icon = tag.querySelector('.flora-prompt-mention-icon');
      const label = tag.querySelector('.flora-prompt-mention-label') || tag;
      const iconRect = icon.getBoundingClientRect();
      const labelRect = label.getBoundingClientRect();
      const style = getComputedStyle(tag);
      return {
        label: label.textContent.trim(), display: style.display, whiteSpace: style.whiteSpace,
        width: iconRect.width, height: iconRect.height,
        horizontalGap: labelRect.left - iconRect.right,
        centerOffset: Math.abs((iconRect.top + iconRect.bottom - labelRect.top - labelRect.bottom) / 2),
        fontSize: style.fontSize, media: icon.querySelector('img')?.getAttribute('src') || icon.textContent,
      };
    }));
    writeJSON(path.join(artifacts, process.argv[2] === 'before' ? 'before.json' : 'after.json'), { metrics, originalRequests });
    assert.equal(metrics.length, 4);
    for (const item of metrics) {
      assert.equal(item.display, 'inline-flex', JSON.stringify(item));
      assert.equal(item.whiteSpace, 'nowrap', JSON.stringify(item));
      assert.deepEqual([item.width, item.height], [16, 16]);
      assert.equal(item.fontSize, '14px');
      assert.ok(item.horizontalGap >= 4 && item.centerOffset < 1, JSON.stringify(item));
    }
    assert.deepEqual(metrics.map(item => item.label), ['@图片1', '@视频1', '@音频1', '@文本1']);
    assert.deepEqual(metrics.map(item => item.media), ['/output/qa-chip-image-cover.svg', '/output/qa-chip-video-cover.svg', '♪', 'T']);
    assert.equal(originalRequests, 0);
    assert.equal(await chips.locator('video').count(), 0);
    assert.deepEqual(fixture.errors, []);
    await page.locator('.canvas-agent-prompt-area').screenshot({ path: path.join(artifacts, 'agent-chips.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => {
      const tags = [...document.querySelectorAll('.canvas-agent-numbered-reference')];
      return tags.length === 4 && tags[0].getBoundingClientRect().top < tags[3].getBoundingClientRect().top;
    });
    assert.equal(await chips.evaluateAll(tags => tags.every(tag => {
      const icon = tag.firstElementChild.getBoundingClientRect();
      const label = tag.lastElementChild.getBoundingClientRect();
      return icon.right <= label.left && Math.abs(icon.top + icon.bottom - label.top - label.bottom) < 2;
    })), true, '窄屏换行时缩略图与标签文字一起换行');
    await page.locator('.canvas-agent-prompt-area').screenshot({ path: path.join(artifacts, 'agent-chips-narrow.png') });
    console.log('四种 Agent 标签同排、居中并使用缩略图或图标。');
  } finally {
    await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
