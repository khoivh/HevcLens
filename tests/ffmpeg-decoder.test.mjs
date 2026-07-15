import test from 'node:test';
import assert from 'node:assert/strict';
import viewerUtils from '../h265-viewer-utils.js';
import { FfmpegDecoder } from '../js/ffmpeg-decoder.mjs';

function createFakeFfmpegClass({ failFirstExec = false, codec = 'hevc' } = {}) {
  return class FakeFfmpeg {
    static instances = [];

    constructor() {
      this.listeners = [];
      this.execCount = 0;
      this.terminated = false;
      this.constructor.instances.push(this);
    }

    on(event, listener) {
      if (event === 'log') this.listeners.push(listener);
    }

    off(event, listener) {
      if (event === 'log') {
        this.listeners = this.listeners.filter(item => item !== listener);
      }
    }

    async load() {}
    async writeFile() {}
    async deleteFile() {}

    terminate() {
      this.terminated = true;
    }

    async exec(args) {
      this.lastArgs = args;
      this.execCount++;
      if (failFirstExec && this.constructor.instances.length === 1) {
        throw new Error('RuntimeError: memory access out of bounds');
      }
      for (const listener of this.listeners) {
        listener({ message: 'Video: ' + codec + ' (Main), yuv420p, 16x16' });
      }
      return 0;
    }

    async readFile() {
      return new Uint8Array(384);
    }
  };
}

function createDecoder(FFmpegClass, maxFfmpegGops = 100) {
  return new FfmpegDecoder({
    FFmpegClass,
    utils: {
      ...viewerUtils,
      samplesToAnnexB: () => new Uint8Array([0, 0, 0, 1]),
    },
    frameSize: (width, height) => width * height * 3 / 2,
    config: {
      targetFps: 25,
      maxFfmpegGops,
      ffmpegCorePath: '/static/ffmpeg-st/',
    },
    log: () => {},
    origin: 'http://localhost:8765',
  });
}

test('rotates the worker before decoding beyond the GOP limit', async () => {
  const FakeFfmpeg = createFakeFfmpegClass();
  const decoder = createDecoder(FakeFfmpeg, 1);
  await decoder.load();
  decoder.successfulGops = 1;

  const decoded = await decoder.decodeFmp4Segment(
    new Uint8Array([1]),
    new Uint8Array([2]),
    4,
  );

  assert.equal(FakeFfmpeg.instances.length, 2);
  assert.equal(FakeFfmpeg.instances[0].terminated, true);
  assert.equal(decoded.frameCount, 1);
  assert.equal(decoder.successfulGops, 1);
});

test('reloads and retries the same HEVC GOP once after fatal WASM memory failure', async () => {
  const FakeFfmpeg = createFakeFfmpegClass({ failFirstExec: true });
  const decoder = createDecoder(FakeFfmpeg);
  await decoder.load();

  const decoded = await decoder.decodeHevcSamples([], 145, 25, true);

  assert.equal(FakeFfmpeg.instances.length, 2);
  assert.equal(FakeFfmpeg.instances[0].terminated, true);
  assert.equal(decoded.frameCount, 1);
  assert.equal(decoder.successfulGops, 1);
});

test('reads H264 dimensions when decoding an fMP4 segment', async () => {
  const FakeFfmpeg = createFakeFfmpegClass({ codec: 'h264' });
  const decoder = createDecoder(FakeFfmpeg);
  await decoder.load();

  const decoded = await decoder.decodeFmp4Segment(
    new Uint8Array([1]),
    new Uint8Array([2]),
    17,
  );

  assert.deepEqual(decoded.sourceSize, { width: 16, height: 16 });
  assert.equal(decoded.frameCount, 1);
});

test('decodes a standalone HLS media segment such as MPEG-TS', async () => {
  const FakeFfmpeg = createFakeFfmpegClass({ codec: 'hevc' });
  const decoder = createDecoder(FakeFfmpeg);
  await decoder.load();

  const decoded = await decoder.decodeHlsSegment(new Uint8Array([1, 2, 3]), 2, 'ts');

  assert.deepEqual(decoded.sourceSize, { width: 16, height: 16 });
  assert.equal(decoded.frameCount, 1);
  assert.ok(FakeFfmpeg.instances[0].lastArgs.includes('hls2.ts'));
});
