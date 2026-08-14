import { GRID_CONFIG } from '../config.mjs?v=grid-20260715-19';
import { StreamingHevcDecoder } from '../streaming-hevc-decoder.mjs?v=viewer-20260729-no-drop-1';
import { GridApp } from './grid-app.mjs?v=grid-20260731-mp4-probe-1';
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
  decoderHint: document.getElementById('decoderHint'),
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
if (utils && webgl) {
  boot(utils, webgl);
}

function boot(utils, webgl) {

  const app = new GridApp({
    document,
    container: dom.grid,
    maxCameras: MAX_CAMERAS,
    createDecoder: ({ canvas, onFrame, onError }) => new StreamingHevcDecoder({
      WorkerClass: globalThis.Worker,
      canvas,
      workerUrl: '/static/hevc-stream/hevc-stream-worker.js?grid=1&v=grid-moq-no-drop-1',
      wasmBinaryUrl: window.location.origin +
        '/static/libavcodec-grid/libavcodec.wasm?v=5.1.4-1t-64m-nosimd-1',
      onFrame,
      onError,
      threads: 1,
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
      stats.libavcodecCount + ' libavcodec) · ' + stats.totalFps + ' fps tổng';
  }, AGGREGATE_INTERVAL_MS);

  app.initialize()
    .then(() => { dom.startButton.disabled = false; })
    .catch(error => log('Lỗi khởi tạo grid: ' + error.message, 'error'));
}
