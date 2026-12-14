"use strict";

const roundConstants = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotateRight(value, count) {
  return (value >>> count) | (value << (32 - count));
}

class StreamingSha256 {
  constructor() {
    this.state = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    this.pending = new Uint8Array(64);
    this.pendingLength = 0;
    this.totalBytes = 0;
    this.schedule = new Uint32Array(64);
  }

  update(bytes) {
    this.totalBytes += bytes.length;
    let offset = 0;
    if (this.pendingLength) {
      const length = Math.min(64 - this.pendingLength, bytes.length);
      this.pending.set(bytes.subarray(0, length), this.pendingLength);
      this.pendingLength += length;
      offset += length;
      if (this.pendingLength === 64) {
        this.compress(this.pending);
        this.pendingLength = 0;
      }
    }
    while (offset + 64 <= bytes.length) {
      this.compress(bytes, offset);
      offset += 64;
    }
    if (offset < bytes.length) {
      this.pending.set(bytes.subarray(offset));
      this.pendingLength = bytes.length - offset;
    }
  }

  compress(block, start = 0) {
    const schedule = this.schedule;
    for (let index = 0; index < 16; index += 1) {
      const offset = start + index * 4;
      schedule[index] = ((block[offset] << 24) | (block[offset + 1] << 16)
        | (block[offset + 2] << 8) | block[offset + 3]) >>> 0;
    }
    for (let index = 16; index < 64; index += 1) {
      const first = schedule[index - 15];
      const second = schedule[index - 2];
      const smallSigma0 = rotateRight(first, 7) ^ rotateRight(first, 18) ^ (first >>> 3);
      const smallSigma1 = rotateRight(second, 17) ^ rotateRight(second, 19) ^ (second >>> 10);
      schedule[index] = (schedule[index - 16] + smallSigma0 + schedule[index - 7] + smallSigma1) >>> 0;
    }

    const state = this.state;
    let a = state[0] | 0, b = state[1] | 0, c = state[2] | 0, d = state[3] | 0;
    let e = state[4] | 0, f = state[5] | 0, g = state[6] | 0, h = state[7] | 0;
    for (let index = 0; index < 64; index += 1) {
      const bigSigma1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choose = (e & f) ^ (~e & g);
      const first = (h + bigSigma1 + choose + roundConstants[index] + schedule[index]) | 0;
      const bigSigma0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const second = (bigSigma0 + majority) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + first) | 0;
      d = c;
      c = b;
      b = a;
      a = (first + second) | 0;
    }
    state[0] += a;
    state[1] += b;
    state[2] += c;
    state[3] += d;
    state[4] += e;
    state[5] += f;
    state[6] += g;
    state[7] += h;
  }

  digest() {
    const paddedLength = this.pendingLength < 56 ? 64 : 128;
    const finalBlocks = new Uint8Array(paddedLength);
    finalBlocks.set(this.pending.subarray(0, this.pendingLength));
    finalBlocks[this.pendingLength] = 0x80;
    const view = new DataView(finalBlocks.buffer);
    const totalBits = this.totalBytes * 8;
    view.setUint32(paddedLength - 8, Math.floor(totalBits / 0x100000000));
    view.setUint32(paddedLength - 4, totalBits >>> 0);
    for (let offset = 0; offset < paddedLength; offset += 64) {
      this.compress(finalBlocks.subarray(offset, offset + 64));
    }
    return [...this.state].map(value => value.toString(16).padStart(8, "0")).join("");
  }
}

self.onmessage = async event => {
  const { id, file } = event.data || {};
  try {
    if (!(file instanceof Blob)) throw new Error("未收到可读取的文件。");
    const hash = new StreamingSha256();
    const reader = file.stream().getReader();
    let completed = 0;
    let lastProgress = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      completed += value.byteLength;
      if (completed === file.size || performance.now() - lastProgress > 80) {
        lastProgress = performance.now();
        self.postMessage({ id, type: "progress", completed, total: file.size });
      }
    }
    if (completed !== file.size) throw new Error("文件读取不完整，请重新选择。");
    self.postMessage({ id, type: "complete", sha256: hash.digest(), bytes: completed });
  } catch (error) {
    self.postMessage({ id, type: "error", error: String(error?.message || error) });
  }
};
