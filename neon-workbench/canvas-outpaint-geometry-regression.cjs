const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const script = fs.readFileSync(require.resolve('./design-sources/script-before-save-bridge.js'), 'utf8');
const geometrySource = script.match(/\/\* 扩图像素坐标和变换 \*\/([^]*?)\/\* 扩图像素坐标和变换结束 \*\//)[1];
const { window } = vm.createContext({ window: {} });
vm.runInNewContext(geometrySource, { window });
const geometry = window.CanvasOutpaintGeometry;
const plain = value => JSON.parse(JSON.stringify(value));
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 0.000001, `${message}: ${actual} != ${expected}`);
const assertContained = (state, label) => {
  const bounds = geometry.getRotatedBounds(state);
  assert.ok(bounds.left >= state.frameX - 1e-6 && bounds.top >= state.frameY - 1e-6, label);
  assert.ok(bounds.right <= state.frameX + state.width + 1e-6 && bounds.bottom <= state.frameY + state.height + 1e-6, label);
};

const initial = geometry.createInitialGeometry(2048, 2048);
assert.deepEqual(
  plain([initial.width, initial.height, initial.imageX, initial.imageY, initial.rotation, initial.ratio]),
  [2048, 2048, 0, 0, 0, null],
  '默认构图与原图一致',
);
assert.deepEqual(plain(geometry.getPadding(initial)), { left: 0, top: 0, right: 0, bottom: 0 });
assert.equal(geometry.hasExtension(geometry.snapshot(geometry.rotateImage(initial, 90))), false);
assert.equal(geometry.hasExtension(geometry.snapshot(geometry.rotateImage(initial, 30))), true);

const landscape = geometry.setAspectRatio(initial, '16:9');
assert.deepEqual(
  plain([geometry.snapshot(landscape).outputWidth, geometry.snapshot(landscape).outputHeight]),
  [3641, 2048],
  '16:9 外框使用不裁切原图的最小尺寸',
);
assert.deepEqual(plain(geometry.getPadding(landscape)), { left: 796, top: 0, right: 797, bottom: 0 });

const moved = geometry.moveImage(landscape, 400, 0);
assert.deepEqual(plain(geometry.getPadding(moved)), { left: 1196, top: 0, right: 397, bottom: 0 });
assert.equal(moved.ratio, '16:9');
assert.deepEqual([moved.frameX, moved.frameY, moved.width, moved.height],
  [landscape.frameX, landscape.frameY, landscape.width, landscape.height]);
close(geometry.getRotatedBounds(moved).centerX - geometry.getRotatedBounds(landscape).centerX, 400, '外框保持，原图移动');

const turned = geometry.rotateImage(moved, 17);
assert.equal(turned.rotation, 17);
assert.ok(turned.height > moved.height, '旋转后扩框容纳完整图像');
assert.equal(turned.ratio, '16:9', '自动扩框保持比例锁定');
assertContained(turned, '旋转图像不裁切');
close(geometry.getRotatedBounds(turned).centerX, geometry.getRotatedBounds(moved).centerX, '旋转固定图片中心');
assert.ok(Object.values(geometry.getPadding(turned)).every(value => value >= 0));
assert.equal(
  geometry.getPadding(turned).left + Math.ceil(geometry.getRotatedBounds(turned).width) + geometry.getPadding(turned).right,
  geometry.snapshot(turned).outputWidth,
  '旋转后的水平边界被完整保留',
);

for (const handle of ['top', 'bottom', 'left', 'right', 'top-left', 'top-right', 'bottom-left', 'bottom-right']) {
  for (const delta of [-320, 320, 9000]) {
    const resized = geometry.resizeFrame(turned, handle, delta, delta * .6);
    close(resized.width / resized.height, 16 / 9, `${handle} 保持 16:9`);
    assertContained(resized, `${handle} 不裁切原图`);
    close(geometry.getRotatedBounds(resized).centerX, geometry.getRotatedBounds(turned).centerX, '拖外框不移动原图');
    close(geometry.getRotatedBounds(resized).centerY, geometry.getRotatedBounds(turned).centerY, '拖外框不移动原图');
    if (handle.includes('top')) close(resized.frameY + resized.height, turned.frameY + turned.height, '底边固定');
    if (handle.includes('bottom')) close(resized.frameY, turned.frameY, '顶边固定');
    if (handle.includes('left')) close(resized.frameX + resized.width, turned.frameX + turned.width, '右边固定');
    if (handle.includes('right')) close(resized.frameX, turned.frameX, '左边固定');
  }
}

const free = geometry.unlockAspectRatio(landscape);
assert.equal(free.ratio, null);
const freeResize = geometry.resizeFrame(free, 'bottom-right', 256, 112);
close(freeResize.width, free.width + 256, '自由模式宽度独立调整');
close(freeResize.height, free.height + 112, '自由模式高度独立调整');
assert.deepEqual(plain(geometry.resetGeometry(freeResize)), plain(initial), '复位也适用于自由模式构图');
assert.deepEqual(plain(geometry.resetGeometry(turned)), plain(initial));
assert.deepEqual(plain(geometry.createInitialGeometry(1600, 2400)), {
  width: 1600, height: 2400, frameX: 0, frameY: 0, imageX: 0, imageY: 0,
  rotation: 0, ratio: null, sourceWidth: 1600, sourceHeight: 2400,
});
for (const [width, height] of [[1600, 2400], [4096, 1080], [4101, 2879]]) {
  let state = geometry.createInitialGeometry(width, height);
  for (const ratio of ['9:16', '3:4', '21:9', 'source']) {
    state = geometry.setAspectRatio(state, ratio);
    state = geometry.moveImage(state, 1682, -85);
    state = geometry.rotateImage(state, 31.311);
    assertContained(state, `${width} × ${height} ${ratio}`);
    assertContained(geometry.resizeFrame(state, 'bottom-right', -1000, -700), '高分辨率图缩框后完整保留');
  }
}
const poster = geometry.setAspectRatio(geometry.createInitialGeometry(3936, 3936), 'source');
assert.equal(geometry.snapshot(geometry.resizeFrame(poster, 'top-right', 1564, -1564)).outputWidth, 5500);
console.log('扩图几何默认、比例、八控点、移动、旋转、复位通过。');
