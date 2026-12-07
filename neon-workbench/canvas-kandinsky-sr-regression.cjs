const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildService } = require('./qwen-image21-service-regression.cjs');

const file = path.join(__dirname,'../host-sources/app/workflows/kandinsky-sr-2.0.json');
const text = fs.readFileSync(file,'utf8');
const original = JSON.parse(text);
const option = (...values) => ['COMBO',{options:values}];
const objectInfo = Object.fromEntries(Object.values(original).filter(node=>!node.class_type.includes('rgthree'))
  .map(node=>[node.class_type,{input:{required:{}}}]));
objectInfo.KandinskyImageSRLoader.input.required.model = option(original['2'].inputs.model);
objectInfo.VAELoader.input.required.vae_name = [['ae.safetensors']];
objectInfo.KandinskyImageSRUpscale.input.required.scale = option('2x','4x');
objectInfo.KandinskyImageSRUpscale.input.required.kernels = option('exact');

async function main() {
  let response;
  const f = buildService({ workflowOverrides:{kandinskySr:file}, objectInfo,
    onResponse:(status,body)=>response={status,body} });
  await f.service.handleUpscale({method:'GET'}, {}, 'kandinsky-sr');
  assert.deepEqual(response,{status:200,body:{available:true,scales:['2x','4x']}});
  const input = '/output/original-image.png';
  for(const [index,scale] of ['2x','4x'].entries()){
    const id = `qa-${scale}`;
    f.tasks.set(id,{ownerUserId:'qa-owner'});
    await f.service.runTask(id,{workflowType:'kandinsky-sr',image:input,name:'original-image.png',scale});
    const prompt = f.submitted[index];
    const expected = structuredClone(original);
    delete expected['103'];
    expected['4'].inputs.image = f.uploadedNames[index];
    expected['5'].inputs.scale = scale;
    expected['6'].inputs.filename_prefix = prompt['6'].inputs.filename_prefix;
    assert.match(expected['6'].inputs.filename_prefix,/^kandinsky_sr_/);
    assert.deepEqual(prompt,expected);
    assert.equal(f.uploadedInputs[index],input);
    assert.equal(f.tasks.get(id).status,'success');
    assert.equal(f.tasks.get(id).workflow_type,'kandinsky-sr');
    assert.equal(f.tasks.get(id).scale,scale);
  }
  assert.equal(f.registered.length,2);
  assert.equal(fs.readFileSync(file,'utf8'),text);
  await assert.rejects(f.service.runTask('bad',{workflowType:'kandinsky-sr',image:input,scale:'3x'}),/2x.*4x/);
  assert.equal(f.uploadedInputs.length,2);
  const missing = buildService({workflowOverrides:{kandinskySr:file},objectInfo:{},
    onResponse:(status,body)=>response={status,body}});
  await missing.service.handleUpscale({method:'GET'},{},'kandinsky-sr');
  assert.equal(response.status,503);
  await assert.rejects(missing.service.runTask('missing',{workflowType:'kandinsky-sr',image:input,scale:'4x'}),/节点/);
  assert.equal(missing.uploadedInputs.length,0);
  console.log('KandinskySR API contract, validation, original input and asset registration passed');
}
main().catch(error=>{console.error(error);process.exitCode=1});
