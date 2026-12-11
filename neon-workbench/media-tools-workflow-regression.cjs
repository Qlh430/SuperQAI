"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { prepareVideoSrWorkflow, buildVideoSrWorkflow, validateVideoSrSource, validateVideoSrResult } =
  require("./design-sources/kandinsky-video-sr.cjs");
const { addKleinRelightGate, buildKleinRelightWorkflow } = require("./design-sources/klein-relight-workflow.cjs");
const workflow = name => JSON.parse(fs.readFileSync(path.join(__dirname, "../host-sources/app/workflows", name), "utf8"));

const videoTemplate = workflow("kandinsky-video-sr-2.0.json");
const options = values => ["COMBO", { options: values }];
const info = {
  LoadVideo: {}, SaveVideo: {},
  KandinskyVideoSRLoader: { input: { required: Object.fromEntries(Object.entries(videoTemplate["22"].inputs)
    .map(([key, value]) => [key, options([value.replaceAll("\\", "/")])])) } },
  KandinskyVideoSRUpscale: { input: { required: {
    scale: options(["2x", "4x"]), encoder: options(["auto"]), kernels: options(["fast"]), stitch: options(["pixels"]),
  } } },
};
const prepared = prepareVideoSrWorkflow(videoTemplate, info);
const two = buildVideoSrWorkflow(prepared, { scale: "2x", input: "a.mp4", prefix: "video/a" });
const four = buildVideoSrWorkflow(prepared, { scale: "4x", input: "b.mp4", prefix: "video/b" });
for (const [result, scale, filename] of [[two, "2x", "a"], [four, "4x", "b"]]) {
  assert.deepEqual(result["23"].inputs, { ...videoTemplate["23"].inputs, scale });
  assert.deepEqual(result["24"].inputs, { ...videoTemplate["24"].inputs, filename_prefix: `video/${filename}` });
  assert.equal(result["21"].inputs.file, `${filename}.mp4`);
  assert.deepEqual(result["22"].inputs, prepared["22"].inputs);
}
assert.equal(videoTemplate["23"].inputs.scale, "2x");
assert.throws(() => buildVideoSrWorkflow(prepared, { scale: "8x" }), /2x 或 4x/);
const source = { width: 1280, height: 720, fps: 24, nominalFps: 24, frames: 48, duration: 2, startsAt: 0,
  audio: [{ channels: 2, duration: 2, startsAt: 0 }] };
const target = validateVideoSrSource(source, "2x");
assert.deepEqual(target, { width: 2560, height: 1440 });
assert.throws(() => validateVideoSrSource({ ...source, fps: 30 }, "2x"), /抽帧/);
assert.doesNotThrow(() => validateVideoSrResult(source, { ...source, ...target }, target));
assert.throws(() => validateVideoSrResult(source, { ...source, ...target, audio: [] }, target), /音轨/);
assert.throws(() => validateVideoSrResult(source, { ...source, ...target, frames: 47 }, target), /帧数/);
const relightTemplate = workflow("klein-adaptive-lighting-relight.json");
for (const profile of ["light", "medium", "heavy"]) {
  const result = addKleinRelightGate(buildKleinRelightWorkflow(relightTemplate,
    { profile, seed: 1, imageName: "original.png", outputPrefix: "qa" }));
  assert.deepEqual(result["51"].inputs.text_input, ["90002", 0]);
  assert.deepEqual(result["72"].inputs["遮罩"], ["90005", 0]);
  assert.deepEqual(result["19"].inputs.images, ["68", 0]);
  assert.equal(Object.values(result).filter(node => node.class_type === "KSampler").length, 1);
}
console.log("溶图三档门禁、视频两档独立提交、视频帧率和音轨校验通过。");
