"use strict";

const SCALES = Object.freeze(["2x", "4x"]);
const VERSION = "kandinsky-video-sr-2.0";
const NODE_TYPES = { "21": "LoadVideo", "22": "KandinskyVideoSRLoader",
  "23": "KandinskyVideoSRUpscale", "24": "SaveVideo" };

function prepareVideoSrWorkflow(template, objectInfo) {
  if (Object.keys(template).length !== 4
    || Object.entries(NODE_TYPES).some(([id, type]) => template[id]?.class_type !== type)) {
    throw new Error("视频放大模板的四个节点不完整。");
  }
  for (const [id, field, source] of [["23", "video", "21"], ["23", "models", "22"], ["24", "video", "23"]]) {
    const input = template[id].inputs?.[field];
    if (!Array.isArray(input) || input[0] !== source || input[1] !== 0) {
      throw new Error(`视频放大模板连接错误：${id}.${field}。`);
    }
  }
  for (const type of Object.values(NODE_TYPES)) {
    if (!objectInfo[type]) throw new Error(`ComfyUI 缺少视频放大节点 ${type}。`);
  }
  const workflow = structuredClone(template);
  const choices = (id, name) => {
    const input = objectInfo[NODE_TYPES[id]].input;
    const schema = input?.required?.[name] || input?.optional?.[name];
    return Array.isArray(schema?.[0]) ? schema[0] : schema?.[1]?.options;
  };
  for (const [key, name] of Object.entries(workflow["22"].inputs)) {
    const advertised = choices("22", key)?.find(value => value.replaceAll("\\", "/") === name.replaceAll("\\", "/"));
    if (!advertised) throw new Error(`ComfyUI 缺少视频放大依赖 ${key}：${name}。`);
    workflow["22"].inputs[key] = advertised;
  }
  if (!SCALES.every(scale => choices("23", "scale")?.includes(scale))
    || !["encoder", "kernels", "stitch"].every(key => choices("23", key)?.includes(workflow["23"].inputs[key]))) {
    throw new Error("ComfyUI 视频放大节点不支持模板指定的倍率、编码或拼接参数。");
  }
  return workflow;
}

function buildVideoSrWorkflow(template, { scale, input, prefix }) {
  if (!SCALES.includes(scale)) throw new Error("视频放大倍率仅支持 2x 或 4x。");
  const workflow = structuredClone(template);
  workflow["21"].inputs.file = input;
  workflow["23"].inputs.scale = scale;
  workflow["24"].inputs.filename_prefix = prefix;
  return workflow;
}

function validateVideoSrSource(source, scale) {
  if (!SCALES.includes(scale)) throw new Error("视频放大倍率仅支持 2x 或 4x。");
  if (!(source.width > 0 && source.height > 0 && source.fps > 0 && source.duration > 0) || source.rotation) {
    throw new Error("无法保证该视频的原始分辨率和时间轴，请提供无旋转标记且可读取帧率的原视频。");
  }
  if (source.frameMode && source.frameMode !== "CFR") {
    throw new Error("当前视频放大功能暂不支持可变帧率视频。");
  }
  if (Math.abs(source.fps - 24) > 0.0001 || Math.abs(source.nominalFps - 24) > 0.0001) {
    throw new Error("当前仅验证了 24 FPS 视频。Kandinsky Video SR 对高于 24 FPS 的视频会抽帧，其他帧率暂不提交。");
  }
  if (source.audio.length > 1) throw new Error("当前视频放大功能无法保证保留多个音轨。");
  if (source.frames && Math.abs(source.frames / source.duration - source.fps) > 0.1
      || source.nominalFps > 0 && Math.abs(source.nominalFps - source.fps) > 0.1) {
    throw new Error("当前视频放大功能无法保证保留可变帧率视频的时间轴。");
  }
  return { width: source.width * parseInt(scale, 10), height: source.height * parseInt(scale, 10) };
}

function validateVideoSrResult(input, output, target) {
  if (output.width !== target.width || output.height !== target.height) {
    throw new Error(`视频放大输出 ${output.width} × ${output.height}，预期 ${target.width} × ${target.height}。`);
  }
  const tolerance = 2 / input.fps;
  if (Math.abs(output.fps - input.fps) > 0.01 || Math.abs(output.duration - input.duration) > tolerance
      || input.frames && output.frames && input.frames !== output.frames) {
    throw new Error("视频放大结果的帧率、帧数或时长与原视频不一致。");
  }
  if (input.audio.length !== output.audio.length || input.audio.some((audio, index) => {
    const result = output.audio[index];
    return audio.channels !== result.channels || Math.abs(audio.duration - result.duration) > tolerance
      || Math.abs((audio.startsAt - input.startsAt) - (result.startsAt - output.startsAt)) > tolerance;
  })) {
    throw new Error("视频放大结果的原始音轨未保留或音画时间轴不一致。");
  }
}

module.exports = { VERSION, SCALES, prepareVideoSrWorkflow, buildVideoSrWorkflow,
  validateVideoSrSource, validateVideoSrResult };
