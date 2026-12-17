const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),vm=require('vm');
const context={setTimeout,clearTimeout};vm.createContext(context);vm.runInContext(fs.readFileSync(__dirname+'/design-sources/canvas-representation-manager.js','utf8'),context);const {CanvasRepresentationManager}=context;
test('Light threshold has hysteresis during wheel boundary oscillation',()=>{
 const m=new CanvasRepresentationManager();let width=270;const store={get:()=>({kind:'image',width,height:200}),getRect:()=>({left:0,top:0,right:width,bottom:200})};
 const plan=()=>m.plan({visibleIds:['image'],viewport:{scale:1,width:800,height:600},store});
 assert.equal(plan().get('image'),'light');width=255;assert.equal(plan().get('image'),'light');width=230;assert.equal(plan().get('image'),'light');width=200;assert.equal(plan().has('image'),false);
});
test('failed original decode retains ready thumbnail and never marks original ready',async()=>{
 const source=fs.readFileSync(__dirname+'/design-sources/script-before-save-bridge.js','utf8');const f=source.slice(source.indexOf('function resolveCanvasSceneTexture('),source.indexOf('\nfunction renderCanvasSceneLayer('));
 const thumb={naturalWidth:640},entry={state:'ready',image:thumb,thumbnail:thumb,quality:'thumbnail',width:1800,height:1200};let task,present=0;
 class Image{set src(v){if(v)queueMicrotask(()=>this.onload?.());}decode(){return Promise.reject(Error('corrupt decode'));}}
 const scope={Image,Date,Set,Map,canvasSceneTextureCache:new Map([['/original',entry]]),canvasSceneOriginalDemand:new Set(),canvasSceneOriginalPixels:0,canvasState:{x:0,y:0,scale:1},canvasDetailReady:true,document:{querySelector:()=>({clientWidth:800,clientHeight:600,getBoundingClientRect:()=>({width:800})})},window:{devicePixelRatio:1,ImageLoadingRules:{chooseCanvasImageQuality:()=> 'original'}},canvasMediaScheduler:{isPending:()=>false,enqueue:t=>(task=t,'task')},scheduleCanvasSceneRender:()=>present++};
 vm.createContext(scope);vm.runInContext(f,scope);assert.equal(scope.resolveCanvasSceneTexture('/original',{x:0,y:0,width:500,height:300}),thumb);await task.run(new AbortController().signal);assert.equal(entry.image,thumb);assert.equal(entry.quality,'thumbnail');assert.equal(present,0);
});
test('thumbnail service failure falls back to the original image and caches the decoded result',async()=>{
 const source=fs.readFileSync(__dirname+'/design-sources/script-before-save-bridge.js','utf8');const f=source.slice(source.indexOf('function resolveCanvasSceneTexture('),source.indexOf('\nfunction renderCanvasSceneLayer('));
 let present=0,requests=0,task;
 class Image{set src(v){this._src=v;if(v==='/original')queueMicrotask(()=>this.onload?.());else queueMicrotask(()=>this.onerror?.());}get src(){return this._src;}decode(){return Promise.resolve();}}
 const scope={Image,Date,Set,Map,canvasSceneTextureCache:new Map(),canvasImageDimensions:new Map(),canvasSceneOriginalDemand:new Set(),canvasSceneOriginalPixels:0,canvasState:{x:0,y:0,scale:1},canvasDetailReady:true,document:{querySelector:()=>({clientWidth:800,clientHeight:600,getBoundingClientRect:()=>({width:800})})},window:{devicePixelRatio:1,ImageLoadingRules:{chooseCanvasImageQuality:()=> 'thumbnail'},imageResources:{requestThumbnail:async()=>{requests++;throw Error('thumbnail unavailable');}}},canvasMediaScheduler:{isPending:()=>false,enqueue:value=>{task=value;queueMicrotask(()=>value.run(new AbortController().signal));return 'fallback-task';}},scheduleCanvasSceneRender:()=>present++};
 vm.createContext(scope);vm.runInContext(f,scope);assert.equal(scope.resolveCanvasSceneTexture('/original',{x:0,y:0,width:500,height:300}),null);await new Promise(resolve=>setTimeout(resolve,20));assert.ok(task,'thumbnail failure must enqueue the original fallback');assert.equal(scope.resolveCanvasSceneTexture('/original',{x:0,y:0,width:500,height:300})?.src,'/original');assert.equal(requests,1,'one thumbnail request');assert.equal(scope.canvasSceneTextureCache.get('/original').state,'ready','fallback is cached as ready');assert.equal(present,1,'successful fallback schedules one scene redraw');
});
test('media with real results uses the lightweight hover port without requiring Full hydration',()=>{
 const source=fs.readFileSync(__dirname+'/design-sources/script-before-save-bridge.js','utf8');const start=source.indexOf('function supportsCanvasMediaPortPreview('),end=source.indexOf('\nlet canvasHoverPortPreview',start);const f=source.slice(start,end);
 const scope={window:{CanvasNodeVisuals:{project:model=>({renderer:model.renderer,source:model.resultSrc||'',mediaSource:model.mediaSrc||''})}}};vm.createContext(scope);vm.runInContext(f+';globalThis.supports=supportsCanvasMediaPortPreview;',scope);
 assert.equal(scope.supports({kind:'comfy',renderer:'image-generator',resultSrc:'/generated.png'}),true);
 assert.equal(scope.supports({kind:'video-api',renderer:'video-generator',resultSrc:'/poster.png',mediaSrc:'/clip.mp4'}),true);
 assert.equal(scope.supports({kind:'audio-generator',renderer:'audio-generator',mediaSrc:'/track.mp3'}),true);
 assert.equal(scope.supports({kind:'comfy',renderer:'image-generator'}),false);
 assert.equal(scope.supports({kind:'note',resultSrc:'/note.png'}),false);
});
test('chooseCanvasImageQuality switches by on-screen device pixels with hysteresis instead of requiring scale >= 2',()=>{
 const rules=require('../host-sources/app/image-loading-rules.js');
 assert.equal(rules.ORIGINAL_UPGRADE_DEVICE_PX,704);
 assert.equal(rules.ORIGINAL_DOWNGRADE_DEVICE_PX,544);
 // Enlarged node at 61% zoom filling 2000 device px must upgrade to original when idle
 assert.equal(rules.chooseCanvasImageQuality({visible:true,scale:0.61,detailReady:true,currentQuality:'thumbnail',displayedMaxSide:2000}),'original');
 // HiDPI 100% zoom card at 750 device px upgrades when idle, stays thumbnail while panning
 assert.equal(rules.chooseCanvasImageQuality({visible:true,scale:1,detailReady:true,currentQuality:'thumbnail',displayedMaxSide:750}),'original');
 assert.equal(rules.chooseCanvasImageQuality({visible:true,scale:1,detailReady:false,currentQuality:'thumbnail',displayedMaxSide:750}),'thumbnail');
 // Overview zoom with small on-screen nodes stays thumbnail
 assert.equal(rules.chooseCanvasImageQuality({visible:true,scale:0.08,detailReady:true,currentQuality:'thumbnail',displayedMaxSide:450}),'thumbnail');
 // Hysteresis: 704 stays thumbnail, 705 upgrades; original holds down to 544 (even during pan), downgrades at 543
 assert.equal(rules.chooseCanvasImageQuality({visible:true,scale:1,detailReady:true,currentQuality:'thumbnail',displayedMaxSide:704}),'thumbnail');
 assert.equal(rules.chooseCanvasImageQuality({visible:true,scale:1,detailReady:true,currentQuality:'thumbnail',displayedMaxSide:705}),'original');
 assert.equal(rules.chooseCanvasImageQuality({visible:true,scale:0.5,detailReady:false,currentQuality:'original',displayedMaxSide:600}),'original');
 assert.equal(rules.chooseCanvasImageQuality({visible:true,scale:0.5,detailReady:false,currentQuality:'original',displayedMaxSide:544}),'original');
 assert.equal(rules.chooseCanvasImageQuality({visible:true,scale:0.5,detailReady:false,currentQuality:'original',displayedMaxSide:543}),'thumbnail');
 assert.equal(rules.chooseCanvasImageQuality({visible:false,scale:2,detailReady:true,currentQuality:'original',displayedMaxSide:2000}),'unloaded');
});
test('scene original budget prioritizes largest visible centered nodes over zOrder edge nodes',()=>{
 const rules=require('../host-sources/app/image-loading-rules.js');
 const source=fs.readFileSync(__dirname+'/design-sources/script-before-save-bridge.js','utf8');
 const fn=source.slice(source.indexOf('function selectCanvasSceneOriginalPriorityKeys('),source.indexOf('\nfunction renderCanvasSceneLayer('));
 const cache=new Map();
 const nodes=[];
 // Put 9 smaller edge nodes first in zOrder, and 1 huge centered node last
 for(let i=0;i<9;i++){
  const key=`/edge-${i}.png`;
  cache.set(key,{state:'ready',quality:'thumbnail',width:2000,height:1500});
  nodes.push({id:`e${i}`,previewSource:key,x:i*20,y:0,width:760,height:570});
 }
 cache.set('/hero-center.png',{state:'ready',quality:'thumbnail',width:2336,height:1752});
 nodes.push({id:'hero',previewSource:'/hero-center.png',x:100,y:50,width:1400,height:1050});
 const scope={Map,Set,Math,Number,String,canvasState:{x:0,y:0,scale:1},canvasDetailReady:true,canvasSceneTextureCache:cache,window:{devicePixelRatio:1,ImageLoadingRules:rules}};
 vm.createContext(scope);vm.runInContext(fn,scope);
 const selected=scope.selectCanvasSceneOriginalPriorityKeys(nodes,{clientWidth:1600,clientHeight:1200},1);
 assert.equal(selected.size,8);
 assert.ok(selected.has('/hero-center.png'),'largest centered node must win original slot over earlier zOrder edge nodes');
});
test('manual node, selection and group resize finish handlers trigger quality and scene refresh',()=>{
 const source=fs.readFileSync(__dirname+'/design-sources/script-before-save-bridge.js','utf8');
 for(const marker of ['label: "调整组框"','label: "整体缩放节点"','label: "缩放节点"']){
  const idx=source.indexOf(marker);
  assert.ok(idx>0,`missing ${marker}`);
  const tail=source.slice(idx,idx+500);
  assert.match(tail,/scheduleCanvasImageQualityUpdate\(\);\s*scheduleCanvasSceneRender\(\);/,`${marker} must refresh image quality and scene layer on finish`);
 }
});
