const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { buildService } = require('./qwen-image21-service-regression.cjs');

async function main() {
  const workflowFile = path.resolve(process.env.BENDO_OUTPAINT_WORKFLOW
    || path.join(__dirname, '../host-sources/app/workflows/qwen2.1-turbo-outpaint.json'));
  const evidence = path.resolve(__dirname, '../.design/qwen-outpaint-20261203');
  const fromCapture = process.argv.includes('--from-browser-capture');
  const request = fromCapture ? JSON.parse(fs.readFileSync(path.join(evidence, 'request-snapshot.json'), 'utf8')) : null;
  const geometry = {
    sourceWidth: 2048,
    sourceHeight: 2048,
    outputWidth: 3641,
    outputHeight: 2048,
    imageX: 796,
    imageY: 0,
    rotation: 0,
    ratio: '16:9',
    padding: { left: 796, top: 0, right: 797, bottom: 0 },
  };
  const expectedGeometry = request?.post.geometry || { ...geometry, mask: 'rgba-alpha', workflowVersion: 'qwen2.1-turbo-outpaint-v1' };
  const pngHeader = (width, height, colorType = 6) => {
    const header = Buffer.alloc(27);
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(header);
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    header[24] = 8;
    header[25] = colorType;
    return 'data:image/png;base64,' + header.toString('base64');
  };
  const dataUrl = request
    ? 'data:image/png;base64,' + fs.readFileSync(path.join(evidence, 'request-alpha.png')).toString('base64')
    : pngHeader(geometry.outputWidth, geometry.outputHeight);
  const template = JSON.parse(fs.readFileSync(workflowFile, 'utf8'));
  const expectedNodes = Object.values(template).filter(node =>
    node.class_type !== 'LoadImageGoohai').concat([
    { class_type: 'LoadImage', inputs: { image: '' } },
    { class_type: 'EmptyImage', inputs: { width: 1, height: 1, color: 0, batch_size: 1 } },
    { class_type: 'InvertMask', inputs: { mask: '' } },
    { class_type: 'ImageCompositeMasked', inputs: { destination: '', source: '', mask: '', x: 0, y: 0, resize_source: false } },
  ]);
  const objectInfo = {};
  for (const node of expectedNodes) {
    const schema = (objectInfo[node.class_type] ||= { input: { optional: {} } }).input.optional;
    for (const [key, value] of Object.entries(node.inputs)) {
      schema[key] = /^(?:unet|lora|vae|clip)_name$/.test(key) ? [[String(value).replaceAll('\\', '/')]] : ['STRING'];
    }
  }
  let capabilityResponse;
  const fixture = buildService({
    workflowOverrides: { outpaint: workflowFile }, objectInfo,
    getImageReferenceDimensions: () => ({ width: expectedGeometry.outputWidth, height: expectedGeometry.outputHeight }),
    onResponse: (status, body) => { capabilityResponse = { status, body }; },
  });
  await fixture.service.handleUpscale({ method: 'GET' }, {}, 'outpaint');
  assert.equal(capabilityResponse.status, 200);
  assert.equal(capabilityResponse.body.workflow_version, 'qwen2.1-turbo-outpaint-v1');
  const prompt = request?.post.prompt || '让外扩区域自然延续。';
  await fixture.service.runTask('qa-outpaint', {
    workflowType: 'outpaint',
    image: dataUrl,
    name: 'qa-geometry.png',
    geometry: expectedGeometry,
    prompt,
  });

  const [workflow] = fixture.submitted;
  assert.ok(workflow, '使用新工作流完成请求提交');
  assert.equal(workflow['339'].inputs.image, fixture.uploadedNames[0]);
  assert.equal(workflow['339'].class_type, 'LoadImage');
  assert.deepEqual(workflow['358'].inputs, {
    width: expectedGeometry.outputWidth, height: expectedGeometry.outputHeight, batch_size: 1, color: 0x808080,
  });
  assert.deepEqual(workflow['356'].inputs['遮罩'], ['338', 1]);
  assert.deepEqual(workflow['348'].inputs['遮罩'], ['338', 1]);
  assert.deepEqual(workflow['348'].inputs['图像'], ['338', 0]);
  assert.equal(workflow['338'].class_type, '孤海外补画板可视化');
  assert.deepEqual(workflow['338'].inputs['图像'], ['360', 0]);
  assert.deepEqual(workflow['338'].inputs['遮罩'], ['339', 1]);
  assert.deepEqual(['左', '右', '上', '下'].map(edge => workflow['338'].inputs[edge]), [0, 0, 0, 0]);
  assert.equal(workflow['338'].inputs['单位'], '像素');
  assert.equal(workflow['338'].inputs.gh_visual_layout, undefined);
  assert.deepEqual(workflow['360'].inputs.mask, ['359', 0]);
  assert.deepEqual(workflow['359'].inputs.mask, ['339', 1]);
  assert.deepEqual(workflow['336'], template['336'], '保留裁剪恢复和羽化');
  assert.equal(workflow['337'].inputs['值'], 2048);
  assert.equal(workflow['338'].inputs['最大输出长边'], Math.max(expectedGeometry.outputWidth, expectedGeometry.outputHeight));
  assert.equal(workflow['354'].inputs.unet_name, 'qwen_image_2.1_turbo_int8_convrot.safetensors');
  assert.equal(workflow['346'].inputs.lora_name, 'Qwen-功能2.1/Qwen2.1_扩图_GH_3750.safetensors');
  assert.equal(workflow['346'].inputs.strength_model, 0.7);
  assert.equal(workflow['342'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(workflow['343'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.equal(workflow['344'].inputs.sampler_name, 'euler');
  assert.equal(workflow['345'].inputs.sigmas, '1.0, 0.978453, 0.954180, 0.926626, 0.895080, 0.845148, 0.704534, 0.414568, 0.150000, 0');
  assert.equal(workflow['353'].inputs.value, '移除图像中的灰色区域，无缝自然延展为完整图像。');
  assert.equal(workflow['352'].inputs.value, prompt);
  assert.deepEqual(fixture.tasks.get('qa-outpaint').geometry, expectedGeometry, '任务状态冻结提交时几何');
  assert.equal(fixture.tasks.get('qa-outpaint').status, 'success');
  assert.equal(fixture.uploadedInputs[0] === dataUrl, true, '上传的正是浏览器构图快照');
  if (fromCapture) fs.writeFileSync(path.join(evidence, 'comfy-prompt-intercept.json'), JSON.stringify({
    transport: 'ComfyUI 客户端测试替身', geometry: expectedGeometry, prompt: workflow,
  }, null, 2));

  const unavailable = buildService({
    workflowOverrides: { outpaint: workflowFile },
    getImageReferenceDimensions: () => ({ width: geometry.outputWidth, height: geometry.outputHeight }),
  });
  await assert.rejects(
    unavailable.service.runTask('qa-missing-node', {
      workflowType: 'outpaint', image: pngHeader(geometry.outputWidth, geometry.outputHeight), geometry,
    }),
    /缺少扩图节点或输入/,
  );
  assert.deepEqual(unavailable.uploadedNames, [], '节点缺失时不上传图片');
  assert.deepEqual(unavailable.submitted, [], '节点缺失时不提交任务');

  const oversizedGeometry = {
    ...geometry,
    outputWidth: 5121,
    padding: { ...geometry.padding, right: 2277 },
  };
  const larger = buildService({
    workflowOverrides: { outpaint: workflowFile }, objectInfo,
    getImageReferenceDimensions: () => ({ width: oversizedGeometry.outputWidth, height: oversizedGeometry.outputHeight }),
  });
  await larger.service.runTask('qa-large', {
    workflowType: 'outpaint', image: pngHeader(oversizedGeometry.outputWidth, oversizedGeometry.outputHeight), geometry: oversizedGeometry,
  });
  assert.equal(larger.submitted[0]['338'].inputs['最大输出长边'], 5121);

  const constrainedInfo = structuredClone(objectInfo);
  constrainedInfo.EmptyImage.input.required = { width: ['INT', { max: 5100 }] };
  const oversized = buildService({
    workflowOverrides: { outpaint: workflowFile },
    objectInfo: constrainedInfo,
    getImageReferenceDimensions: () => ({ width: oversizedGeometry.outputWidth, height: oversizedGeometry.outputHeight }),
  });
  await assert.rejects(
    oversized.service.runTask('qa-oversized', {
      workflowType: 'outpaint', image: pngHeader(oversizedGeometry.outputWidth, oversizedGeometry.outputHeight), geometry: oversizedGeometry,
    }),
    /当前 ComfyUI 节点无法处理/,
  );
  assert.deepEqual(oversized.uploadedNames, [], '超长图在上传前被拦截');
  assert.deepEqual(oversized.submitted, [], '超长图在工作流提交前被拦截');
  const binaryId = '82a6047f-9a28-46da-a172-352731a32a0b';
  const metadata = Buffer.from(JSON.stringify({ geometry, prompt: '补充提示' }));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(metadata.length);
  const binaryPng = Buffer.from(pngHeader(geometry.outputWidth, geometry.outputHeight).split(',').at(-1), 'base64');
  for (let attempt = 0; attempt < 2; attempt++) {
    const request = Readable.from([header, metadata, binaryPng]);
    request.method = 'POST';
    request.headers = { 'content-type': 'application/octet-stream', 'x-bendo-outpaint-id': binaryId };
    request.auth = { user: { id: 'qa-owner' } };
    await fixture.service.handleUpscale(request, {}, 'outpaint');
    assert.deepEqual(capabilityResponse, { status: 202, body: { task_id: binaryId } });
  }
  assert.equal(fixture.submitted.length, 2, '相同请求 ID 只提交一次');
  assert.deepEqual(fixture.uploadedInputs.at(-1), binaryPng);
  const wrongSize = buildService({
    workflowOverrides: { outpaint: workflowFile }, objectInfo,
    getImageReferenceDimensions: () => ({ width: 200, height: 200 }),
  });
  await assert.rejects(
    wrongSize.service.runTask('qa-output-mismatch', { workflowType: 'outpaint', image: dataUrl, geometry: expectedGeometry }),
    /输出尺寸为 200 × 200px/,
  );
  await assert.rejects(
    wrongSize.service.runTask('qa-rgb-only', { workflowType: 'outpaint', image: pngHeader(3641, 2048, 2), geometry }),
    /带透明遮罩的 PNG/,
  );

  assert.equal(template['332'], undefined, 'API 工作流不保留比较器临时图片 URL');
  assert.equal(template['331'].class_type, 'SaveImage');
  assert.equal(template['334'].class_type, 'SamplerCustomAdvanced');
  console.log('Qwen2.1 Turbo 扩图工作流注入、模型配置和几何快照通过。');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
