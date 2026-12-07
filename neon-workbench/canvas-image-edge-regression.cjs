const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { openFixture, writeJSON } = require('./dom-scaling-test-support.cjs');

const [label, inputFile] = process.argv.slice(2);
assert.ok(label && inputFile, 'Provide an evidence label and an isolated real-image fixture manifest');
const asset = JSON.parse(fs.readFileSync(path.resolve(inputFile), 'utf8'));
const output = path.resolve(__dirname, '../.design/canvas-image-edges-0404');
const original = fs.readFileSync(asset.original);
const thumbnail = fs.readFileSync(asset.thumbnail);
assert.equal(createHash('sha256').update(original).digest('hex'), asset.sha256);
const scales = [0.61, 0.91, 1, 1.5];

async function run() {
  const fixture = await openFixture({
    width: 2140,
    height: 1850,
    preparePage: async page => {
      await page.route('**/output/**', route => {
        const resource = new URL(route.request().url()).pathname;
        if (resource === asset.url) return route.fulfill({ body: original, contentType: 'image/png' });
        if (resource === asset.thumbnailUrl) return route.fulfill({ body: thumbnail, contentType: 'image/webp' });
        return route.abort();
      });
      await page.route('**/api/image-thumbnails**', route => route.fulfill({
        json: { item: { thumbnailUrl: asset.thumbnailUrl, width: asset.width, height: asset.height } },
      }));
      await page.route('**/api/**', route => /^(GET|HEAD)$/.test(route.request().method()) ? route.fallback() : route.abort());
      await page.routeWebSocket('**/*', ws => ws.close());
      await page.addInitScript(() => {
        const decode = HTMLImageElement.prototype.decode;
        window.edgeDecodeCalls = [];
        HTMLImageElement.prototype.decode = function (...args) {
          if (this.src.includes('/output/')) edgeDecodeCalls.push(this.src);
          return decode.apply(this,args);
        };
      });
    },
  });
  const { page } = fixture;
  const mediaRequests = [];
  page.on('request', r => { if (r.url().includes('/output/')) mediaRequests.push(r.url()); });
  try {
    const viewport = { x: 900 + (65 - 900) * .61 / 1.5, y: 600 + (75 - 600) * .61 / 1.5, scale: .61 };
    await page.evaluate(async ({source, viewport, url})=>{
      const first = {...source, id:'first-image-edge-qa', x:.23, y:.37, zOrder:1};
      restoreCanvasBoard({id:'dom-scaling-mock-board',nodes:[first],connections:[],viewport});
      canvasState.isRestoring = false;
      await prepareCanvasClipboardPreviews([url]);
      const node = CanvasNodeRepresentation.hydrateNode(first.id);
      selectCanvasNode(node);
      await copyCanvasSceneSelection();
      for (let i=0; i<32; i++) pasteCanvasNodes({ preventDefault(){} });
      clearCanvasSelection();
      canvasState.isRestoring = true;
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    },{source:asset.source,viewport,url:asset.url});
    await page.waitForFunction(url=>canvasVirtualStore.values().length===33 && canvasSceneTextureCache.get(url)?.state==='ready'
      && canvasVirtualStore.mountedIds().length===0,asset.url);
    await page.waitForTimeout(450);
    await page.evaluate(() => {
      const models = canvasVirtualStore.values().sort((a,b)=>a.x-b.x);
      const ids = new Set(models.map(model=>model.id));
      const changes = [];
      for(const method of ['mountAdapter','unmountAdapter','replaceAdapter']) {
        const original = canvasVirtualizer[method];
        canvasVirtualizer[method] = function(id,...args) {
          if(ids.has(id)) changes.push({id,method,scale:canvasState.scale});
          return original.call(this,id,...args);
        };
      }
      window.edgeAudit = { models,changes, decodeStart:edgeDecodeCalls.length };
    });
    const requestsBefore = mediaRequests.length;
    const zoom = async scale => {
      await page.evaluate(target=>{
        const viewport = document.querySelector('#infiniteCanvas');
        const rect = viewport.getBoundingClientRect();
        const deltaY = -Math.log(target/canvasState.scale)/Math.log(CanvasViewRules.wheelZoomFactor(-1));
        viewport.dispatchEvent(new WheelEvent('wheel',{deltaY,clientX:rect.left+900,clientY:rect.top+600,bubbles:true,cancelable:true}));
      },scale);
      await page.waitForTimeout(450);
    };
    const views = [];
    for (const scale of [...scales,.91,.61,1.5]) {
      await zoom(scale);
      views.push(await page.evaluate(url=>({
        scale:canvasState.scale,mounted:canvasVirtualStore.mountedIds().length,
        sprites:canvasSceneLayer.getDiagnostics().spriteCount,
        layerModes:[...new Set(edgeAudit.models.map(n=>canvasRepresentation.manager.levels.get(n.id)))],
        ready:canvasSceneTextureCache.get(url)?.state,quality:canvasSceneTextureCache.get(url)?.quality,
      }),asset.url));
      const png = path.join(output,`${label}-${Math.round(scale*100)}.png`);
      if(!fs.existsSync(png)) await page.screenshot({path:png});
    }
    const events = await page.evaluate(()=>({mounts:edgeAudit.changes,decodes:edgeDecodeCalls.slice(edgeAudit.decodeStart)}));
    const zoomRequests = mediaRequests.slice(requestsBefore);
    await zoom(2.05);
    await page.waitForFunction(url=>canvasSceneTextureCache.get(url)?.quality==='original',asset.url);
    const hd = await page.evaluate(url=>{
      const entry=canvasSceneTextureCache.get(url);
      return {quality:entry.quality,width:entry.image.naturalWidth,height:entry.image.naturalHeight};
    },asset.url);
    await zoom(1.5);
    const afterHdZoomOut = await page.evaluate(url=>{
      const entry=canvasSceneTextureCache.get(url);
      return {quality:entry.quality,width:entry.image.naturalWidth,height:entry.image.naturalHeight};
    },asset.url);
    const paint = await page.evaluate(async ({ url, thumbnailUrl, width, height, scales })=>{
      const load = async source => {
        const picture = new Image();
        picture.src = source;
        await picture.decode();
        return picture;
      };
      const [original,thumbnail] = await Promise.all([load(url),load(thumbnailUrl)]);
      const sprite = document.createElement('canvas');
      const buffer = document.createElement('canvas');
      // Both comparison surfaces use the same deterministic readback path.
      sprite.getContext('2d',{willReadFrequently:true});
      buffer.getContext('2d',{willReadFrequently:true});
      const scene = new CanvasSceneLayer({canvas:sprite,createBuffer:()=>buffer});
      const reference = document.createElement('canvas');
      const context = reference.getContext('2d',{willReadFrequently:true});
      const sourceEdges = [];
      const sourceContext = document.createElement('canvas').getContext('2d',{willReadFrequently:true});
      sourceContext.canvas.width = width;
      sourceContext.canvas.height = height;
      sourceContext.drawImage(original,0,0);
      for(const rect of [[0,0,width,1],[0,height-1,width,1],[0,0,1,height],[width-1,0,1,height]]) {
        const pixels=sourceContext.getImageData(...rect).data;
        let black=0,transparent=0;
        for(let i=0;i<pixels.length;i+=4) {
          if(pixels[i]<10&&pixels[i+1]<10&&pixels[i+2]<10) black++;
          if(pixels[i+3]!==255) transparent++;
        }
        sourceEdges.push({pixels:pixels.length/4,black,transparent});
      }
      const rows = [];
      for(const model of edgeAudit.models) {
        const geometry = resolveNodeVisualGeometry(model);
        const bounds = geometry.contentBounds;
        const visual = CanvasNodeVisuals.project(model);
        const w = bounds.right-bounds.left, h = bounds.bottom-bounds.top;
        const spriteModel = {...model, visualGeometry:geometry, visualContent:visual, representation:'canvas-rich'};
        for(const scale of scales) for(const [quality,img] of [['thumbnail',thumbnail],['original',original]]) {
          const x = 24 + (bounds.left * scale % 1), y = 24 + (bounds.top * scale % 1);
          const boxW = w*scale, boxH = h*scale;
          const t = {x:x-bounds.left*scale,y:y-bounds.top*scale,scale};
          const roundedWidth = Math.ceil(boxW+49), roundedHeight = Math.ceil(boxH+49);
          scene.resize(roundedWidth,roundedHeight);
          reference.width = roundedWidth; reference.height = roundedHeight;
          const edgeRects = [
            [Math.floor(x+21),Math.floor(y)-2,Math.max(1,Math.floor(boxW-42)),5],
            [Math.floor(x+21),Math.floor(y+boxH)-2,Math.max(1,Math.floor(boxW-42)),5],
            [Math.floor(x)-2,Math.floor(y+21),5,Math.max(1,Math.floor(boxH-42))],
            [Math.floor(x+boxW)-2,Math.floor(y+21),5,Math.max(1,Math.floor(boxH-42))],
          ];
          context.save();
          context.translate(x,y); context.scale(scale,scale);
          context.beginPath();context.roundRect(0,0,w,h,geometry.borderRadius);context.clip();
          context.drawImage(img,0,0,w,h);
          context.restore();
          scene.render({visualNodes:[spriteModel],texturedNodeIds:[model.id],transform:t,resolveTexture:()=>img});
          const edges = edgeRects.map(rect => {
            const actual = scene.context.getImageData(...rect).data;
            const expected = context.getImageData(...rect).data;
            let alphaMismatch=0, darkPixels=0, maxDelta=0;
            for(let i=0;i<actual.length;i+=4) {
              if(Math.abs(actual[i+3]-expected[i+3])>20) alphaMismatch++;
              const actualPremul = actual[i]*actual[i+3]/255;
              const expectedPremul = expected[i]*expected[i+3]/255;
              if(expectedPremul-actualPremul>20) darkPixels++;
              maxDelta = Math.max(maxDelta,expectedPremul-actualPremul);
            }
            return {alphaMismatch,darkPixels,maxDelta};
          });
          let transparentUnderlayControl=null;
          if(model===edgeAudit.models[0]){
            scene.render({visualNodes:[{...spriteModel,visualGeometry:{...geometry,bodySurface:false}}],
              texturedNodeIds:[model.id],transform:t,resolveTexture:()=>img});
            transparentUnderlayControl=edgeRects.map(rect=>{
              const actual=scene.context.getImageData(...rect).data, expected=context.getImageData(...rect).data;
              let count=0;
              for(let i=3;i<actual.length;i+=4)if(Math.abs(actual[i]-expected[i])>20) count++;
              return count;
            });
          }
          rows.push({id:model.id,scale,quality,edges,transparentUnderlayControl});
        }
      }
      return {rows,sourceEdges,source:[original.naturalWidth,original.naturalHeight],thumbnail:[thumbnail.naturalWidth,thumbnail.naturalHeight]};
    },{url:asset.url,thumbnailUrl:asset.thumbnailUrl,width:asset.width,height:asset.height,scales});
    const points = await page.evaluate(()=>{
      const viewport = document.querySelector('#infiniteCanvas').getBoundingClientRect();
      const model = edgeAudit.models.at(-1);
      const b = resolveNodeVisualGeometry(model).contentBounds;
      const camera = window.CanvasAppliedViewport;
      return {id:model.id, x:viewport.left+camera.x+(b.left+b.right)/2*camera.scale,
        y:viewport.top+camera.y+(b.top+b.bottom)/2*camera.scale,blankX:viewport.left+430,blankY:viewport.bottom-95};
    });
    const interactions = [];
    const record = async state=>{
      await page.waitForTimeout(330);
      interactions.push(await page.evaluate(({id,state})=>{
        const element = canvasVirtualStore.getMounted(id);
        const card = element?.querySelector('.flora-node-card');
        const img = element?.querySelector('.canvas-node-result img');
        const style = card && getComputedStyle(card);
        const rect = node=>node?.getBoundingClientRect().toJSON();
        return {state,mounted:canvasVirtualStore.getMountedLevel(id)||null,selected:canvasState.selectedIds.has(id),
          hover:canvasRepresentation.hoveredId,card:style?{border:style.borderTopWidth,shadow:style.boxShadow,background:style.backgroundColor}:null,
          quality:img?.dataset.imagePaintQuality,
          image:rect(img),shell:rect(card),ready:img?img.complete&&img.naturalWidth>0:null};
      },{id:points.id,state}));
      await page.screenshot({path:path.join(output,`${label}-${state}.png`)});
    };
    await page.mouse.move(points.x,points.y);
    await record('hover');
    await page.mouse.click(points.x,points.y);
    await record('selected');
    await page.mouse.click(points.blankX,points.blankY);
    await record('deselected');
    const faults = paint.rows.flatMap(row=>row.edges).reduce((n,e)=>n+e.alphaMismatch+e.darkPixels,0);
    writeJSON(path.join(output,`${label}.json`),{views,paint,interactions,hd,afterHdZoomOut,faults,mediaRequests:zoomRequests,...events,errors:fixture.errors});
    assert.equal(paint.rows.length,33*4*2);
    assert.equal(faults,0,`Found ${faults} edge pixel mismatches against the rounded image surface`);
    assert.ok(views.every(v=>v.sprites===33 && v.mounted===0 && v.ready==='ready' && v.layerModes.join()==='canvas-rich'));
    assert.deepEqual(events.mounts,[]);
    assert.deepEqual(events.decodes,[]);
    assert.deepEqual(zoomRequests,[]);
    assert.deepEqual([hd.width,hd.height],paint.source);
    assert.deepEqual([afterHdZoomOut.width,afterHdZoomOut.height],paint.source);
    assert.equal(interactions[0].hover,points.id);
    assert.equal(interactions[1].selected,true);
    assert.equal(interactions[2].selected,false);
    for(const state of interactions.filter(state=>state.card)) {
      assert.ok(state.ready);
      assert.equal(state.card.border,'0px');
      assert.equal(state.card.background,'rgba(0, 0, 0, 0)');
      assert.ok(state.selected ? !state.card.shadow.includes('18px') : state.card.shadow==='none');
    }
    assert.deepEqual(fixture.errors,[]);
  } finally { await fixture.close(); }
}
run().catch(error=>{console.error(error);process.exitCode=1});
