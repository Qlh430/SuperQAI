const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture } = require('./dom-scaling-test-support.cjs');
const output = path.resolve(__dirname, '../.design/agent-materials-20261203/mixed-request');

async function main() {
  const { page, context, browser, errors, savedModels } = await openFixture({ width: 1440, height: 960 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/output/clipboard-*', route => route.request().url().endsWith('.png')
    ? route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${route.request().url().endsWith('-b.png') ? '#9a602b' : '#427352'}"/></svg>` })
    : route.fulfill({ status: 404, body: '' }));
  const submitted = [];
  const audioRequests = [];
  const agentRequests = [];
  let firstTurnCaptured, releaseFirstTurn;
  const capture = new Promise(resolve => { firstTurnCaptured = resolve; });
  const firstTurnBarrier = new Promise(resolve => { releaseFirstTurn = resolve; });
  const drafts = new Map();
  let activeConversation = 'mixed-clipboard-first';
  await page.route('**/api/minimax-h3-video', async route => {
    if (route.request().method() === 'POST') submitted.push(route.request().postDataJSON());
    await route.fulfill({ status: 400, json: { error: '验收拦截，未提交生成。' } });
  });
  await page.route('**/api/providers/audio-models', route => route.fulfill({ json: {
    models: [{ id: 'qa-clipboard-tts', modelId: 'qwen-tts', providerId: 'local-comfyui',
      displayName: '验收语音模型', capabilities: ['audio.generate'], modelProtocol: 'audio-speech' }],
  } }));
  await page.route('**/api/providers/generate-audio', async route => {
    audioRequests.push(route.request().postDataJSON());
    await route.fulfill({ status: 400, json: { error: '语音请求验收拦截。' } });
  });
  await page.route('**/api/canvas-agent/skills*', route =>
    route.fulfill({ json: { skills: [], pickerSkills: [], configured: true, agentSettings: { configured: true } } }));
  await page.route('**/api/canvas-agent/conversation*', async route => {
    const request = route.request();
    const query = new URL(request.url()).searchParams;
    const body = request.method() === 'POST' ? request.postDataJSON() : {};
    if (query.get('action') === 'list') {
      const sessions = ['mixed-clipboard-first', 'mixed-clipboard-second'].map(conversationId => ({ conversationId, title: conversationId }));
      return route.fulfill({ json: { sessions } });
    }
    if (body.action === 'activate') activeConversation = body.conversation_id;
    const conversationId = query.get('conversation_id') || body.conversation_id || activeConversation;
    if (body.conversation) {
      const revision = (drafts.get(conversationId)?.revision || 0) + 1;
      drafts.set(conversationId, { ...body.conversation, revision });
    }
    const boardId = query.get('board_id') || body.board_id || 'dom-scaling-mock-board';
    await route.fulfill({ json: drafts.get(conversationId) || { boardId, conversationId, revision: 0, messages: [] } });
  });
  await page.route('**/api/canvas-agent/turn', async route => {
    const received = route.request().postDataJSON();
    agentRequests.push(received);
    if (agentRequests.length === 1) {
      firstTurnCaptured();
      await firstTurnBarrier;
    }
    const count = received.vision_images?.length || 0;
    await route.fulfill({ json: { message: '验收回复', response_id: 'mock-turn-' + agentRequests.length, tool_calls: [],
      ...(count ? { vision_receipt: { count, mime_type: 'image/jpeg' } } : {}) } });
  });
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const paste = async (editor, raw) => {
    await page.evaluate(raw => navigator.clipboard.writeText(raw), raw);
    await editor.press('Control+v');
  };
  try {
    const ids = await page.evaluate(() => {
      const node = addCanvasMinimaxH3Node({ x: 40, y: 20 }, { mode: 'reference' });
      const target = addCanvasText({ x: 800, y: 30 }, { text: '目标节点原文', focus: false });
      const image = addCanvasImage('/output/clipboard-image.png', '图 A', { x: -900, y: 0 });
      const video = addCanvasVideoNode({ x: -900, y: 600 }, { src: '/output/clipboard-video.mp4', name: '视频 A', assetId: 'fixture-video-a' });
      const audio = addCanvasAudioNode({ x: -900, y: 1200 }, { src: '/output/clipboard-audio.mp3', name: '音频 A', assetId: 'fixture-audio-a' });
      const prose = addCanvasText({ x: -900, y: 1800 }, { text: '文本素材正文', focus: false });
      const secondVideo = addCanvasVideoNode({ x: -900, y: 2450 }, { src: '/output/clipboard-video-b.mp4', name: '视频 B', assetId: 'fixture-video-b' });
      const secondImage = addCanvasImage('/output/clipboard-image-b.png', '图 B', { x: -1400, y: 0 });
      const secondProse = addCanvasText({ x: -1400, y: 1600 }, { text: '目标文本素材正文', focus: false });
      for (const source of [image, video, audio, prose]) {
        connectCanvasNodes(source.dataset.id, node.dataset.id);
      }
      connectCanvasNodes(secondVideo.dataset.id, node.dataset.id);
      connectCanvasNodes(secondImage.dataset.id, target.dataset.id);
      connectCanvasNodes(secondProse.dataset.id, target.dataset.id);
      selectCanvasNode(node);
      Object.assign(canvasState, { x: 540, y: 36, scale: 1 });
      applyCanvasTransformNow();
      return Object.fromEntries(Object.entries({ node, target, image, video, audio, prose, secondVideo, secondImage, secondProse })
        .map(([key, el]) => [key, el.dataset.id]));
    });
    const id = ids.node;
    const node = page.locator(`.canvas-node[data-id="${id}"]`);
    const editor = node.getByRole('textbox', { name: '提示词', exact: true });
    await editor.waitFor();
    const raw = '以图一为主体，参考 Video 2、视频一和 Audio 1。\n采用 Text 1，重复图1。';
    const plain = '以图1为主体，参考 视频2、视频1和 音频1。\n采用 文本1，重复图1。';
    const labels = ['@图片1', '@视频2', '@视频1', '@音频1', '@文本1', '@图片1'];
    const editorLabels = () => editor.locator('.flora-prompt-mention-label').allTextContents();
    await paste(editor, raw);
    assert.deepEqual(await editorLabels(), labels);
    await editor.press('Control+a');
    await editor.press('Control+c');
    assert.equal(await clipboard(), plain);
    await editor.locator('.flora-prompt-mention-chip').nth(1).evaluate(el => {
      const range = document.createRange();
      range.selectNode(el);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await editor.press('Control+x');
    assert.equal(await clipboard(), '视频2');
    await editor.press('Control+z');
    assert.deepEqual(await editorLabels(), labels);
    await node.getByRole('button', { name: '放大操作区', exact: true }).click();
    await editor.press('Control+a');
    await paste(editor, raw);
    assert.deepEqual(await editorLabels(), labels);
    await page.evaluate(({ node, video, secondVideo }) => CanvasReferenceBridge.sort({
      targetNodeId: node, fromKey: `video:${secondVideo}:output`, toKey: `video:${video}:output`, placement: 'before',
    }), ids);
    assert.deepEqual(await editorLabels(), labels);
    assert.equal(await editor.locator('.flora-prompt-mention-chip').nth(1).getAttribute('title'), '视频 A');
    await node.getByRole('button', { name: '@ 引用素材' }).click();
    assert.deepEqual(await page.locator('.flora-reference-picker-item[data-reference-type="video"][data-reference-position] strong').allTextContents(),
      ['视频1 · 视频 B', '视频2 · 视频 A']);
    await fs.promises.mkdir(output, { recursive: true });
    await page.screenshot({ path: path.join(output, 'mixed-h3-picker.png') });
    await editor.press('Escape');
    await page.screenshot({ path: path.join(output, 'mixed-h3.png') });
    const resolved = await page.evaluate(async id => {
      await saveCanvasBoardNow();
      const node = getCanvasNode(id);
      const refs = resolveCanvasPromptMaterials(node);
      await runCanvasMinimaxH3Node(node);
      return refs.materials;
    }, id);
    assert.equal(submitted.length, 1);
    const request = submitted[0];
    assert.match(request.prompt, /参考 <Video 2>、<Video 1>和 <Audio 1>/);
    assert.match(request.prompt, /@文本1：\n文本素材正文/);
    assert.match(request.prompt, /以<Picture 1>为主体/);
    assert.deepEqual(request.videos.map(ref => ref.url), ['/output/clipboard-video-b.mp4', '/output/clipboard-video.mp4']);
    assert.deepEqual(resolved.filter(ref => ref.type === 'video').map(ref => ref.sourceNodeId), [ids.video, ids.secondVideo]);
    assert.deepEqual(resolved.filter(ref => ref.type === 'video').map(ref => ref.assetId), ['fixture-video-a', 'fixture-video-b']);
    assert.deepEqual(request.audios.map(ref => ref.url), ['/output/clipboard-audio.mp3']);
    assert.deepEqual(request.images.map(ref => ref.url), ['/output/clipboard-image.png']);
    const saved = savedModels.get(id);
    assert.deepEqual(saved.promptMentions.map(ref => ref.label), labels);
    assert.deepEqual(saved.refOrder.filter(key => key.startsWith('video:')), [`video:${ids.secondVideo}:output`, `video:${ids.video}:output`]);

    await page.evaluate(target => selectCanvasNode(ensureCanvasNodeMounted(target)), ids.target);
    const target = page.locator(`.canvas-node[data-id="${ids.target}"]`);
    await target.getByRole('textbox', { name: '提示词', exact: true }).waitFor();
    const targetEditor = target.getByRole('textbox', { name: '提示词', exact: true });
    await paste(targetEditor, plain);
    assert.deepEqual(await targetEditor.locator('.flora-prompt-mention-label').allTextContents(), ['@图片1', '@文本1', '@图片1']);
    assert.match(await target.locator('.flora-prompt-mention-warning').innerText(), /不支持.*视频2.*音频1/);
    assert.deepEqual(await target.evaluate(node => readCanvasPromptMentions(node).map(ref => ref.sourceNodeId)),
      [ids.secondImage, ids.secondProse, ids.secondImage]);

    const audioNodeId = await page.evaluate(async () => {
      await loadCanvasAudioModels();
      const node = addCanvasAudioGeneratorNode({ x: 30, y: 40 });
      selectCanvasNode(node);
      return node.dataset.id;
    });
    const audioNode = page.locator(`.canvas-node[data-id="${audioNodeId}"]`);
    await audioNode.locator('.canvas-audio-generator-mode').selectOption('speech');
    await audioNode.locator('.canvas-audio-generator-model').selectOption('qa-clipboard-tts');
    await audioNode.locator('.canvas-audio-generator-speed').selectOption('clone');
    await page.evaluate(({ audio, prose, audioNodeId }) => {
      connectCanvasNodes(audio, audioNodeId);
      connectCanvasNodes(prose, audioNodeId);
    }, { ...ids, audioNodeId });
    await paste(audioNode.getByRole('textbox', { name: '提示词', exact: true }), '文本一\nAudio 1');
    assert.deepEqual(await audioNode.locator('.flora-prompt-mention-label').allTextContents(), ['@文本1', '@音频1']);
    await Promise.all([
      page.waitForResponse('**/api/providers/generate-audio'),
      audioNode.locator('.canvas-audio-generator-run').click(),
    ]);
    assert.deepEqual(audioRequests.map(({ prompt, parameters }) => ({ prompt, parameters })), [{
      prompt: '文本素材正文', parameters: { voiceMode: 'clone', referenceAudio: '/output/clipboard-audio.mp3' },
    }]);

    const commerceId = await page.evaluate(imageId => {
      const node = addCanvasMinimaxH3Node({ x: 45, y: 45 }, { modelId: 'h3-commerce' });
      connectCanvasNodes(imageId, node.dataset.id, 'h3-commerce:2');
      selectCanvasNode(node);
      return node.dataset.id;
    }, ids.image);
    const commerce = page.locator(`.canvas-node[data-id="${commerceId}"]`);
    const commerceEditor = commerce.getByRole('textbox', { name: 'H3 带货提示词 A', exact: true });
    await paste(commerceEditor, '图片3、图1、Audio 1');
    assert.deepEqual(await commerceEditor.locator('.flora-prompt-mention-label').allTextContents(), ['@图片3']);
    assert.deepEqual(await commerce.evaluate(node => readCanvasPromptMentions(node, undefined, 'a')
      .map(ref => [ref.commerceSlot, ref.sourceNodeId])), [[2, ids.image]]);

    await page.evaluate(async () => {
      await saveCanvasBoardNow();
      const board = serializeCanvasBoard();
      restoreCanvasBoard(board);
      canvasState.activeBoardPersisted = false;
    });
    await page.evaluate(id => {
      const node = ensureCanvasNodeMounted(id);
      selectCanvasNode(node);
      Object.assign(canvasState, { x: 540, y: 36, scale: 1 });
      applyCanvasTransformNow();
    }, id);
    await editor.waitFor();
    assert.deepEqual(await editorLabels(), labels);
    assert.equal(await editor.locator('.flora-prompt-mention-chip').nth(1).getAttribute('title'), '视频 A');

    await Promise.all([
      page.waitForResponse(response => response.url().includes('/api/canvas-agent/conversation?board_id='), { timeout: 6000 }),
      page.evaluate(() => {
        window.AiOsDesktop.getSession = () => ({ user: { id: 'qa-mixed-clipboard' } });
        canvasState.activeBoardPersisted = true;
        // Clear the isolated fixture's Agent session before loading its mocked conversation.
        window.dispatchEvent(new CustomEvent('canvas:board-changed', { detail: { boardId: '' } }));
        dispatchCanvasBoardChanged({ force: true });
      }),
    ]);
    await page.locator('#canvasAgentToggle[aria-expanded="false"]').click();
    const agentPrompt = page.locator('#canvasAgentPrompt');
    for (const source of [ids.image, ids.video, ids.audio, ids.prose, ids.secondVideo, ids.secondImage]) {
      await agentPrompt.fill('@');
      const item = page.locator(`#canvasAgentMaterialPicker [data-agent-mention-id="${source}"]`);
      const name = await page.evaluate(source => CanvasReferenceBridge.list({ agent: true, sourceNodeIds: [source] })[0]?.name, source);
      await page.locator('#canvasAgentMaterialPicker [aria-label="搜索素材"]').fill(name);
      await item.click();
    }
    await agentPrompt.fill('');
    await paste(agentPrompt, plain + ' 视频3');
    assert.equal(await agentPrompt.evaluate(input => input.value), '以@图片1为主体，参考 @视频2、@视频1和 @音频1。\n采用 @文本1，重复@图片1。 视频3');
    const agentLabels = () => page.locator('.canvas-agent-numbered-reference').evaluateAll(tags =>
      tags.map(tag => tag.querySelector('.flora-prompt-mention-label').textContent));
    assert.deepEqual(await agentLabels(), labels);
    assert.match(await page.locator('#canvasAgentStatus').innerText(), /视频3.*缺少/);
    await agentPrompt.press('Control+a');
    await agentPrompt.press('Control+x');
    assert.equal(await clipboard(), plain + ' 视频3');
    assert.equal(await agentPrompt.evaluate(input => input.value), '');
    await agentPrompt.press('Control+z');
    assert.deepEqual(await agentLabels(), labels);
    await agentPrompt.press('ArrowRight');
    await page.screenshot({ path: path.join(output, 'mixed-agent.png') });
    assert.equal(await page.evaluate(() => JSON.parse(
      sessionStorage.getItem('canvas-agent-composer-draft-v1:qa-mixed-clipboard:dom-scaling-mock-board:mixed-clipboard-first')
    )?.positionalMaterialAliases.length), 6);
    await agentPrompt.fill('');
    await paste(agentPrompt, '请只读列出画布信息，参考 Text 1、Audio 1、Video 2、Image 2、Image 1。');
    const firstResponse = page.waitForResponse('**/api/canvas-agent/turn', { timeout: 10000 });
    const reorderWhileRunning = (async () => {
      await Promise.race([capture, firstResponse]);
      await page.locator(`#canvasAgentContext [data-agent-node-id="${ids.secondVideo}"] button`).first().press('Alt+ArrowLeft');
      releaseFirstTurn();
    })();
    await Promise.all([firstResponse, reorderWhileRunning, page.locator('#canvasAgentSend').click()])
      .catch(async error => { throw new Error(await page.locator('#canvasAgentStatus').innerText(), { cause: error }); });
    const materials = agentRequests[0].canvas.agent_materials;
    for (const [alias, nodeId] of [['@图片1', ids.image], ['@图片2', ids.secondImage],
      ['@视频2', ids.secondVideo], ['@音频1', ids.audio], ['@文本1', ids.prose]]) {
      assert.equal(materials.find(ref => ref.aliases.includes(alias))?.node_id, nodeId);
    }
    assert.equal(materials.find(ref => ref.position === 1 && ref.type === 'text')?.text, '文本素材正文');
    assert.equal(materials.find(ref => ref.position === 2 && ref.type === 'video')?.media_url, '/output/clipboard-video-b.mp4');
    assert.equal(materials.find(ref => ref.position === 2 && ref.type === 'video')?.asset_id, 'fixture-video-b');
    assert.equal(materials.find(ref => ref.type === 'audio')?.media_in_model_input, false);
    assert.equal(agentRequests[0].vision_images.length, 2);
    for (const image of agentRequests[0].vision_images) assert.match(image, /^data:image\/jpeg;base64,\/9j\//);
    const submittedColors = await page.evaluate(async images => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d');
      const colors = [];
      for (const src of images) {
        const image = new Image();
        image.src = src;
        await image.decode();
        ctx.drawImage(image, 0, 0, 1, 1);
        colors.push(Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3));
      }
      return colors;
    }, agentRequests[0].vision_images);
    assert.ok(submittedColors[0][1] > submittedColors[0][0] && submittedColors[1][0] > submittedColors[1][1]);
    assert.deepEqual(agentRequests[0].canvas.agent_image_attachments.map(ref => [ref.reference_label, ref.node_id]),
      [['@图片1', ids.image], ['@图片2', ids.secondImage]]);
    await page.waitForFunction(() => document.querySelector('#canvasAgentMessages')?.innerText.includes('验收回复'));
    await agentPrompt.fill('');
    await paste(agentPrompt, '请只读核对 Video 2。');
    await Promise.all([
      page.waitForResponse('**/api/canvas-agent/turn', { timeout: 10000 }),
      page.locator('#canvasAgentSend').click(),
    ]);
    const secondTurnVideo = agentRequests[1].canvas.agent_materials.find(ref => ref.aliases.includes('@视频2'));
    assert.equal(secondTurnVideo?.node_id, ids.video);
    assert.equal(secondTurnVideo?.media_url, '/output/clipboard-video.mp4');
    assert.equal(materials.find(ref => ref.aliases.includes('@视频2'))?.node_id, ids.secondVideo);
    assert.ok(agentRequests[1].conversation_context.some(item => item.role === 'user' && item.content.includes('@视频2')));
    assert.deepEqual(errors, []);
    await fs.promises.writeFile(path.join(output, 'request.json'), JSON.stringify({
      request, audio: audioRequests[0], agent: materials, resolved, labels, copied: plain,
      secondTurnVideo, vision: agentRequests[0].canvas.agent_image_attachments, submittedColors,
    }, null, 2));
    console.log(JSON.stringify({ checked: ['四类混合粘贴、局部剪切、全选复制、放大编辑、排序、保存恢复、跨节点、能力提示、固定工作流槽位、Agent 草稿和提交别名、H3 和克隆语音请求拦截'], output }));
  } finally {
    releaseFirstTurn();
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
