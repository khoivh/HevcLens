// Orchestrates the camera grid: builds one tile per URL, owns the shared decoder
// pool and shared renderer, and reports aggregate load.

import { CameraTile } from './camera-tile.mjs?v=grid-20260715-19';
import { DecoderPool } from './decoder-pool.mjs?v=grid-20260715-19';
import { RenderScheduler } from './render-scheduler.mjs?v=grid-20260715-19';
import { SharedYuvRenderer } from './shared-renderer.mjs?v=grid-20260715-19';
import { TileView } from './tile-view.mjs?v=grid-20260715-19';
import { NativeMediaPlayer } from '../native-media-player.mjs?v=grid-20260715-19';

export class GridApp {
  constructor({
    document,
    container,
    maxCameras,
    poolSize,
    createDecoder,
    YuvWebGLRenderer,
    utils,
    config,
    fetchImpl,
    sleep,
    log,
    createNativePlayer = video => new NativeMediaPlayer({
      video,
      HlsClass: globalThis.Hls,
      hlsConfig: config.hlsConfig,
    }),
  }) {
    this.document = document;
    this.container = container;
    this.maxCameras = maxCameras;
    this.utils = utils;
    this.config = config;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    this.log = log;
    this.createNativePlayer = createNativePlayer;

    this.pool = new DecoderPool({ createDecoder, size: poolSize });
    this.renderer = new SharedYuvRenderer({
      YuvWebGLRenderer,
      document,
      devicePixelRatio: globalThis.devicePixelRatio || 1,
      maxDevicePixelRatio: config.maxCanvasPixelRatio || globalThis.devicePixelRatio || 1,
    });
    this.scheduler = new RenderScheduler({
      requestFrame: globalThis.requestAnimationFrame
        ? cb => globalThis.requestAnimationFrame(cb)
        // Headless/tests have no rAF; fall back to a ~60Hz timer.
        : cb => setTimeout(() => cb(performance.now()), 16),
      now: () => performance.now(),
    });
    this.tiles = [];
    this.runId = 0;
  }

  async initialize() {
    this.log('Đang warm-up 1 FFmpeg worker giống single viewer…');
    if (typeof this.pool.warmup === 'function') {
      await this.pool.warmup();
    } else {
      await this.pool.load();
    }
    this.log('Grid sẵn sàng. Worker còn lại sẽ load khi cần.', 'ok');
  }

  // Rebuilds the grid so it holds exactly one tile per URL. The layout follows
  // the camera count rather than a fixed cell count, so a 4-camera run does not
  // leave a dozen dead tiles on screen. Always rebuilds: tiles capture the
  // config by value at construction, so a re-tuned targetFps needs fresh tiles.
  setLayout(cameraCount) {
    const count = Math.max(0, Math.min(this.maxCameras, cameraCount));
    this.container.replaceChildren();
    this.container.style.setProperty('--columns', gridColumns(count));

    this.tiles = Array.from({ length: count }, (_, index) => {
      const view = new TileView({ document: this.document, index });
      view.root.addEventListener('dblclick', () => { this.toggleZoom(index); });
      this.container.appendChild(view.root);
      return new CameraTile({
        index,
        view,
        pool: this.pool,
        renderer: this.renderer,
        scheduler: this.scheduler,
        nativePlayer: this.createNativePlayer(view.video),
        utils: this.utils,
        config: this.config,
        fetchImpl: this.fetch,
        sleep: this.sleep,
      });
    });
  }

  // Starts one tile per camera. Each camera is { gridUrl, zoomUrl, hasSubstream }.
  // Tiles run concurrently; the pool applies whatever backpressure the CPU needs.
  async startAll(cameras) {
    const list = cameras.slice(0, this.maxCameras);
    // setLayout() discards the existing tile DOM, so anything still playing must
    // be shut down first or its playback loop keeps running against dead nodes.
    await this.stopAll();
    const runId = ++this.runId;
    this.cameras = list;
    this.zoomedIndex = null;
    this.setLayout(list.length);

    list.forEach((camera, index) => {
      this.tiles[index].view.setZoomable(camera.hasSubstream);
      this.startTile(index, camera.gridUrl, runId);
    });

    const withSub = list.filter(camera => camera.hasSubstream).length;
    this.log('Bắt đầu ' + list.length + ' camera' +
      (withSub ? ' (' + withSub + ' có luồng phụ — nhấp đúp để phóng to)' : '') + '.');
    return list.length;
  }

  async startTile(index, url, runId = this.runId) {
    const delay = index * (this.config.startStaggerMs || 0);
    if (delay) await this.sleep(delay);
    if (
      runId !== this.runId ||
      !this.tiles[index] ||
      this.cameras?.[index]?.gridUrl !== url
    ) {
      return;
    }
    this.tiles[index].start(url);
  }

  // Zoom fills the grid with one tile and switches it to the main stream; a
  // second toggle restores the substream grid. Only the zoomed tile changes
  // stream, so the others keep decoding their cheap substreams underneath.
  async toggleZoom(index) {
    if (!this.tiles[index]) return;

    if (this.zoomedIndex === index) {
      this.container.classList.remove('zoomed');
      this.tiles[index].view.root.classList.remove('zoomed-tile');
      this.zoomedIndex = null;
      await this.tiles[index].stop();
      this.tiles[index].start(this.cameras[index].gridUrl);
      return;
    }

    // Switching zoom target: return the previous tile to its substream first.
    if (this.zoomedIndex !== null) {
      const previous = this.zoomedIndex;
      this.tiles[previous].view.root.classList.remove('zoomed-tile');
      await this.tiles[previous].stop();
      this.tiles[previous].start(this.cameras[previous].gridUrl);
    }

    this.zoomedIndex = index;
    this.container.classList.add('zoomed');
    this.tiles[index].view.root.classList.add('zoomed-tile');
    await this.tiles[index].stop();
    this.tiles[index].start(this.cameras[index].zoomUrl);
  }

  async stopAll() {
    this.runId++;
    const running = this.tiles.filter(tile => tile.running);
    if (!running.length) return;

    await Promise.all(this.tiles.map(tile => tile.stop()));
    this.log('Đã dừng ' + running.length + ' camera.');
  }

  getAggregate() {
    const active = this.tiles.filter(tile => tile.running);
    const ffmpegTiles = active.filter(tile => tile.engine === 'ffmpeg');
    return {
      activeCameras: active.length,
      totalFps: active.reduce((sum, tile) => sum + tile.stats.fps, 0),
      // Anything not on the FFmpeg path is browser-decoded ('native' or 'hlsjs').
      nativeCount: active.length - ffmpegTiles.length,
      ffmpegCount: ffmpegTiles.length,
      poolBusy: this.pool.busyCount,
      poolQueued: this.pool.queueLength,
      poolSize: this.pool.size,
    };
  }
}

// Squarest layout that fits the cameras, so 16 lands on 4x4 and 9 on 3x3.
export function gridColumns(cameraCount) {
  if (cameraCount <= 1) return 1;
  return Math.ceil(Math.sqrt(cameraCount));
}
