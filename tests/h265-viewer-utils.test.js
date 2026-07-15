const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildDecodeArgs,
  buildHevcDecodeArgs,
  calculateRenderSize,
  calculateGopSampleCount,
  chooseNextRangeOffset,
  detectSourceType,
  getErrorMessage,
  isFfmpegMemoryError,
  parseContentRangeTotal,
  parseSeekSeconds,
  selectMp4InitBuffer,
  samplesToAnnexB,
  shouldLogFfmpegMessage,
  shouldRotateFfmpeg,
  yuv420pToRgba,
} = require('../h265-viewer-utils.js');

test('getErrorMessage preserves Error and non-Error rejection details', () => {
  assert.equal(getErrorMessage(new Error('worker crashed')), 'worker crashed');
  assert.equal(getErrorMessage('WebAssembly out of memory'), 'WebAssembly out of memory');
  assert.equal(getErrorMessage(undefined), 'Không có chi tiết lỗi');
});

test('logs fatal WebAssembly failures', () => {
  assert.equal(shouldLogFfmpegMessage('Aborted(out of memory)'), true);
});

test('rotates FFmpeg after the configured number of successful GOPs', () => {
  assert.equal(shouldRotateFfmpeg(99, 100), false);
  assert.equal(shouldRotateFfmpeg(100, 100), true);
});

test('detects fatal WASM memory errors without treating normal abort logs as fatal', () => {
  assert.equal(isFfmpegMemoryError(new Error('RuntimeError: memory access out of bounds')), true);
  assert.equal(isFfmpegMemoryError('Aborted(out of memory)'), true);
  assert.equal(isFfmpegMemoryError(undefined, 'Aborted()'), false);
});

test('detects HLS and direct MP4 sources', () => {
  assert.equal(detectSourceType('http://camera/live/index.m3u8?token=x'), 'hls');
  assert.equal(detectSourceType('http://camera/archive/video.mp4?token=x'), 'mp4');
});

test('parses total file size from Content-Range', () => {
  assert.equal(parseContentRangeTotal('bytes 0-1048575/133242982'), 133242982);
  assert.throws(() => parseContentRangeTotal(null), /Content-Range/);
});

test('parses non-negative absolute seek seconds', () => {
  assert.equal(parseSeekSeconds('120.5'), 120.5);
  assert.throws(() => parseSeekSeconds('-1'), /seek/);
  assert.throws(() => parseSeekSeconds('abc'), /seek/);
});

test('selects MP4Box init buffer from current and legacy results', () => {
  const currentBuffer = new ArrayBuffer(4);
  const legacyBuffer = new ArrayBuffer(8);

  assert.equal(
    selectMp4InitBuffer({ tracks: [{ id: 7 }], buffer: currentBuffer }, 7),
    currentBuffer,
  );
  assert.equal(
    selectMp4InitBuffer([{ id: 7, buffer: legacyBuffer }], 7),
    legacyBuffer,
  );
});

test('calculates GOP sample count from MP4 sync samples', () => {
  const samples = Array.from({ length: 120 }, (_, index) => ({
    is_sync: index === 0 || index === 50 || index === 100,
  }));

  assert.equal(calculateGopSampleCount(samples, 25), 50);
  assert.equal(calculateGopSampleCount([{ is_sync: true }], 25), 25);
});

test('uses MP4Box next offset after seek parsing', () => {
  assert.equal(chooseNextRangeOffset(0, 8388607, 23437123), 23437123);
  assert.equal(chooseNextRangeOffset(100, 199, undefined), 200);
});

test('converts length-prefixed HEVC samples to Annex-B with parameter sets', () => {
  const samples = [{
    description: {
      hvcC: {
        lengthSizeMinusOne: 3,
        nalu_arrays: [{ nalu_type: 32, 0: { data: new Uint8Array([1, 2]) }, length: 1 }],
      },
    },
    data: new Uint8Array([0, 0, 0, 2, 3, 4]),
  }];

  assert.deepEqual(Array.from(samplesToAnnexB(samples)), [
    0, 0, 0, 1, 1, 2,
    0, 0, 0, 1, 3, 4,
  ]);
});

test('limits 1080p video to 960x540', () => {
  assert.deepEqual(
    calculateRenderSize(1920, 1080, 960, 540),
    { width: 960, height: 540 },
  );
});

test('does not enlarge a smaller source', () => {
  assert.deepEqual(
    calculateRenderSize(640, 360, 960, 540),
    { width: 640, height: 360 },
  );
});

test('returns even dimensions for odd source ratios', () => {
  const size = calculateRenderSize(1281, 721, 960, 540);

  assert.equal(size.width % 2, 0);
  assert.equal(size.height % 2, 0);
  assert.ok(size.width <= 960);
  assert.ok(size.height <= 540);
});

test('builds a 25fps source-resolution H265 to YUV420p decode command', () => {
  const args = buildDecodeArgs('input.mp4', 'output.yuv', 25);

  assert.deepEqual(args, [
    '-i', 'input.mp4',
    '-an',
    '-vf', 'setpts=PTS-STARTPTS,fps=25',
    '-pix_fmt', 'yuv420p',
    '-f', 'rawvideo',
    'output.yuv',
  ]);
  assert.equal(args.includes('copy'), false);
});

test('builds a raw Annex-B HEVC decode command', () => {
  assert.deepEqual(buildHevcDecodeArgs('input.hevc', 'output.yuv', 25), [
    '-framerate', '25',
    '-i', 'input.hevc',
    '-an',
    '-pix_fmt', 'yuv420p',
    '-f', 'rawvideo',
    'output.yuv',
  ]);
});

test('never thins HEVC frames with an fps filter', () => {
  // Measured: `-vf fps=` cut total throughput 34% because HEVC must decode every
  // frame for inter-frame prediction anyway, so the filter is pure added cost.
  assert.equal(
    buildHevcDecodeArgs('input.hevc', 'output.yuv', 25).includes('-vf'),
    false,
  );
});

test('hides normal ffmpeg lifecycle noise but keeps failures', () => {
  assert.equal(shouldLogFfmpegMessage('ffmpeg version 5.1.4'), false);
  assert.equal(shouldLogFfmpegMessage('Aborted()'), false);
  assert.equal(shouldLogFfmpegMessage('Invalid data found'), true);
});

test('converts neutral black YUV420p to opaque RGBA', () => {
  const rgba = yuv420pToRgba(
    new Uint8Array([16, 16, 16, 16, 128, 128]),
    2,
    2,
  );

  assert.deepEqual(Array.from(rgba), [
    0, 0, 0, 255,
    0, 0, 0, 255,
    0, 0, 0, 255,
    0, 0, 0, 255,
  ]);
});
