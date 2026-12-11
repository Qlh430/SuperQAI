"use strict";

const path = require("node:path");

function createMediaVideoMetadataService({ fs = require("node:fs"), mediaInfoFactory } = {}) {
  const factory = mediaInfoFactory || require("./vendor/mediainfo.js/dist/cjs/index.cjs").mediaInfoFactory;
  const wasmPath = path.join(__dirname, "vendor/mediainfo.js/dist/MediaInfoModule.wasm");

  async function inspect(file) {
    let descriptor;
    let analyzer;
    try {
      const stat = await fs.promises.stat(file);
      if (!stat.isFile() || stat.size <= 0) throw new Error("视频原件为空。");
      descriptor = await fs.promises.open(file, "r");
      analyzer = await factory({
        format: "object", coverData: false, full: false, chunkSize: 256 * 1024,
        locateFile: () => wasmPath,
      });
      const report = await analyzer.analyzeData(stat.size, async (chunkSize, offset) => {
        const buffer = Buffer.alloc(Math.min(chunkSize, stat.size - offset));
        const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, offset);
        return buffer.subarray(0, bytesRead);
      });
      const tracks = report?.media?.track || [];
      const video = tracks.find(track => track["@type"] === "Video");
      if (!video) throw new Error("文件中没有视频轨道。");
      const number = value => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const audioTracks = tracks.filter(track => track["@type"] === "Audio");
      return {
        width: number(video.Width), height: number(video.Height),
        fps: number(video.FrameRate), nominalFps: number(video.FrameRate_Original || video.FrameRate),
        frameMode: String(video.FrameRate_Mode || "").toUpperCase(),
        frames: number(video.FrameCount),
        duration: number(video.Duration),
        startsAt: 0,
        rotation: number(video.Rotation),
        audio: audioTracks.map(track => ({
          codec: String(track.Format || track.CodecID || ""),
          channels: number(track.Channels),
          sampleRate: number(track.SamplingRate),
          duration: number(track.Duration) || number(video.Duration),
          startsAt: number(track.Delay) / 1000,
        })),
      };
    } catch (error) {
      if (["ENOENT", "EACCES"].includes(error?.code)) throw new Error("无法读取当前视频原件，请重新选择可访问的本地视频。");
      if (/ffprobe/i.test(error?.message || "")) throw new Error("视频元数据读取服务不可用。");
      throw error;
    } finally {
      await descriptor?.close().catch(() => {});
      analyzer?.close?.();
    }
  }

  async function checkReady() {
    if (!fs.existsSync(wasmPath)) throw new Error("视频元数据组件缺少运行文件。");
    const mediaInfo = await factory({ format: "object", coverData: false, full: false,
      locateFile: () => wasmPath });
    mediaInfo.close();
    return true;
  }

  return Object.freeze({ inspect, checkReady });
}

module.exports = { createMediaVideoMetadataService };
