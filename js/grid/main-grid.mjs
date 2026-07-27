import { GRID_CONFIG } from '../config.mjs?v=grid-20260715-19';
import { FfmpegDecoder } from '../ffmpeg-decoder.mjs?v=grid-20260715-19';
import { GridApp } from './grid-app.mjs?v=grid-20260715-19';
import { parseCameraLines } from './camera-source.mjs?v=grid-20260715-19';

// The grid sizes itself to the URLs you paste; this is only the ceiling.
const MAX_CAMERAS = 16;
const DEMO_CAMERAS = 16;
const AGGREGATE_INTERVAL_MS = 1000;
// The bench samples double as a demo source so the grid can be exercised without
// real cameras: a cheap 360p grid stream paired with the 1080p main stream.
const DEMO_SUB = '/bench/media/sub-360p.mp4';
const DEMO_MAIN = '/bench/media/main-1080p.mp4';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const dom = {
  urls: document.getElementById('urls'),
  startButton: document.getElementById('startBtn'),
  stopButton: document.getElementById('stopBtn'),
  demoButton: document.getElementById('demoBtn'),
  poolSize: document.getElementById('poolSize'),
  poolHint: document.getElementById('poolHint'),
  aggregate: document.getElementById('aggregate'),
  grid: document.getElementById('grid'),
  log: document.getElementById('log'),
};

function log(message, level = 'info') {
  const line = document.createElement('div');
  const time = new Date().toLocaleTimeString('vi-VN', { hour12: false });
  line.className = level;
  line.textContent = '[' + time + '] ' + message;
  dom.log.appendChild(line);
  dom.log.scrollTop = dom.log.scrollHeight;
}

function readCameras() {
  const cameras = parseCameraLines(dom.urls.value);

  if (cameras.length > MAX_CAMERAS) {
    log('Chỉ lấy ' + MAX_CAMERAS + ' camera đầu, bỏ qua ' +
        (cameras.length - MAX_CAMERAS) + ' dòng thừa.', 'warn');
  }
  return cameras.slice(0, MAX_CAMERAS);
}

function requireGlobal(value, message) {
  if (value) return value;
  log(message, 'error');
  return null;
}

const utils = requireGlobal(globalThis.H265ViewerUtils, 'Thiếu h265-viewer-utils.js');
const webgl = requireGlobal(globalThis.H265YuvWebGL, 'Thiếu h265-yuv-webgl.js');
const ffmpegWasm = requireGlobal(globalThis.FFmpegWASM, 'Thiếu ffmpeg.js');

if (utils && webgl && ffmpegWasm) {
  boot(utils, webgl, ffmpegWasm);
}

function boot(utils, webgl, ffmpegWasm) {
  const poolSize = Math.max(1, Math.min(12, parseInt(dom.poolSize.value, 10) || 6));
  dom.poolSize.disabled = true;
  dom.poolHint.textContent = 'Pool ' + poolSize + ' worker (H265 fallback WASM)';

  const app = new GridApp({
    document,
    container: dom.grid,
    maxCameras: MAX_CAMERAS,
    poolSize,
    createDecoder: () => new FfmpegDecoder({
      FFmpegClass: ffmpegWasm.FFmpeg,
      utils,
      frameSize: webgl.yuv420FrameSize,
      config: GRID_CONFIG,
      // Per-decode logs from every tile would drown the panel; tiles surface
      // their own errors through their status overlay.
      log: () => {},
      origin: window.location.origin,
    }),
    YuvWebGLRenderer: webgl.YuvWebGLRenderer,
    utils,
    config: GRID_CONFIG,
    fetchImpl: window.fetch.bind(window),
    sleep,
    log,
  });

  dom.demoButton.addEventListener('click', () => {
    // Each demo camera pairs a 360p grid stream with the 1080p main stream, so
    // double-clicking a tile shows the zoom path.
    dom.urls.value = Array.from(
      { length: DEMO_CAMERAS },
      () => DEMO_SUB + ' | ' + DEMO_MAIN,
    ).join('\n');
    log('Đã nạp ' + DEMO_CAMERAS + ' camera demo (luồng phụ 360p, nhấp đúp xem luồng chính 1080p).');
  });

  dom.startButton.addEventListener('click', () => {
    const cameras = readCameras();
    if (!cameras.length) {
      log('Chưa nhập URL nào.', 'warn');
      return;
    }
    dom.startButton.disabled = true;
    dom.stopButton.disabled = false;
    app.startAll(cameras).catch(error => {
      log('Lỗi khởi động grid: ' + error.message, 'error');
      dom.startButton.disabled = false;
    });
  });

  dom.stopButton.addEventListener('click', async () => {
    dom.stopButton.disabled = true;
    await app.stopAll();
    dom.startButton.disabled = false;
  });

  setInterval(() => {
    const stats = app.getAggregate();
    dom.aggregate.textContent =
      stats.activeCameras + ' cam (' + stats.nativeCount + ' native, ' +
      stats.ffmpegCount + ' wasm) · ' + stats.totalFps + ' fps tổng · pool ' +
      stats.poolBusy + '/' + stats.poolSize +
      (stats.poolQueued ? ' · chờ ' + stats.poolQueued : '');
  }, AGGREGATE_INTERVAL_MS);

  app.initialize()
    .then(() => { dom.startButton.disabled = false; })
    .catch(error => log('Lỗi khởi tạo pool: ' + error.message, 'error'));
}
