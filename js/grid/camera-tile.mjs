// One camera in the grid. Routes by codec: H264 goes to a native <video>
// (hardware-decoded, essentially free), HEVC goes through the shared FFmpeg
// worker pool and is painted via the shared WebGL renderer.

import { HlsSource } from '../hls-source.mjs?v=grid-20260715-19';
import { Mp4Source } from '../mp4-source.mjs';
import {
  selectHlsPlaybackEngine,
  selectMp4PlaybackEngine,
} from '../playback-routing.mjs?v=grid-20260715-19';

const STATS_INTERVAL_MS = 1000;
// Default catch-up budget if the config does not specify one. By default this
// only limits how much work one tile may do per animation frame; stale-frame
// dropping is opt-in via config.dropLateFrames.
const DEFAULT_MAX_CATCHUP_FRAMES = 2;

export class CameraTile {
  constructor({
    index,
    view,
    pool,
    renderer,
    scheduler,
    nativePlayer,
    utils,
    config,
    fetchImpl,
    sleep,
    now = () => performance.now(),
    onStats = null,
  }) {
    this.index = index;
    this.view = view;
    this.pool = pool;
    this.renderer = renderer;
    this.scheduler = scheduler;
    this.nativePlayer = nativePlayer;
    this.utils = utils;
    this.config = config;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    this.now = now;
    this.onStats = onStats;

    this.url = null;
    this.stopped = true;
    this.running = false;
    this.engine = null;
    this.stats = {
      renderedFrames: 0,
      fps: 0,
      decodeMs: 0,
      dropped: 0,
      resolution: null,
    };
    this.frameWindow = [];
    this.droppedFrames = 0;
  }

  async start(url) {
    if (this.running) await this.stop();

    this.url = url;
    this.stopped = false;
    this.running = true;
    this.resetStats();
    this.view.setState('loading', 'Đang mở…');

    try {
      const sourceType = this.utils.detectSourceType(url);
      const playbackUrl = await this.resolvePlaybackUrl(sourceType, url);

      const engine = await this.resolveEngine(sourceType, playbackUrl);
      this.engine = engine;

      // HLS resolves to 'hlsjs' or 'native'; MP4 resolves to 'native'. Every
      // engine other than 'ffmpeg' is a browser-decoded path.
      if (engine !== 'ffmpeg') {
        await this.runNative(sourceType, playbackUrl);
        return;
      }
      await this.runFfmpeg(sourceType, playbackUrl);
    } catch (error) {
      if (this.stopped) {
        this.view.setState('idle', 'Đã dừng');
      } else {
        this.view.setState('error', error.message);
      }
    } finally {
      this.running = false;
      this.engine = null;
    }
  }

  async resolvePlaybackUrl(sourceType, url) {
    if (sourceType !== 'hls') return url;
    return await this.createSource('hls').resolveMediaPlaylist(url);
  }

  async resolveEngine(sourceType, url) {
    if (sourceType === 'mp4') {
      const source = this.createSource('mp4');
      const codec = await source.probeCodec(url);
      const engine = selectMp4PlaybackEngine(codec);
      if (engine === 'unsupported') {
        throw new Error('Codec không hỗ trợ: ' + codec);
      }
      this.view.setCodec(codec);
      return engine;
    }

    if (this.config.hlsEngine === 'ffmpeg') return 'ffmpeg';

    // For HLS the codec is not known until a segment is parsed, so prefer the
    // native stack and let it fall back to FFmpeg if the browser rejects HEVC.
    return selectHlsPlaybackEngine({
      hlsJsSupported: this.nativePlayer.supportsHlsJs(),
      nativeHlsSupported: this.nativePlayer.supportsNativeHls(),
    });
  }

  async runNative(sourceType, url) {
    const renderToCanvas = this.shouldRenderNativeToCanvas();
    if (renderToCanvas) {
      this.view.showCanvasWithDecodeVideo();
    } else {
      this.view.showVideo();
    }

    try {
      if (sourceType === 'mp4') {
        await this.nativePlayer.playDirect(url);
      } else {
        await this.nativePlayer.playHls(url, this.engine);
      }
    } catch (error) {
      await this.fallbackNativeHlsToFfmpeg(sourceType, url, error);
      return;
    }

    this.view.setState('ok', 'Native ' + sourceType.toUpperCase());
    this.view.setEngine('native');
    try {
      if (renderToCanvas) {
        await this.waitForNativeCanvas();
      } else {
        await this.waitForNative();
      }
    } catch (error) {
      await this.fallbackNativeHlsToFfmpeg(sourceType, url, error);
    }
  }

  shouldRenderNativeToCanvas() {
    return this.config.nativeRenderMode === 'canvas' &&
      typeof this.view.video.requestVideoFrameCallback === 'function';
  }

  async fallbackNativeHlsToFfmpeg(sourceType, url, error) {
    if (this.stopped) throw error;
    // Only HLS is speculative: its codec is unknown until a segment parses, so a
    // native/hls.js failure may mean the playlist is HEVC. MP4 was already
    // probed and routed by codec, so a native failure there is a real error.
    if (sourceType !== 'hls') throw error;
    if (!this.shouldFallbackHlsErrorToFfmpeg(error)) throw error;

    this.nativePlayer.stop();
    this.view.log('Native HLS lỗi (' + error.message + ') → FFmpeg');
    await this.runFfmpeg(sourceType, url);
  }

  shouldFallbackHlsErrorToFfmpeg(error) {
    const mode = this.config.hlsFfmpegFallback ?? 'codec-error';
    if (mode === 'always') return true;
    if (mode === 'never') return false;

    const message = String(error?.message || error || '');
    if (error?.name === 'AbortError') return true;
    return /codec|unsupported|notsupported|not supported|mime|mediasource|sourcebuffer|source buffer|h265|hevc|hvc1|hev1/i
      .test(message);
  }

  async waitForNativeCanvas() {
    const video = this.view.video;
    let callbackId = null;

    const paintFrame = () => {
      if (this.stopped || this.nativePlayer.isEnded()) return;
      if (this.renderer.drawVideoTo(this.view.context2d, video)) {
        this.stats.resolution = video.videoWidth + 'x' + video.videoHeight;
        this.countFrame();
      }
      callbackId = video.requestVideoFrameCallback(paintFrame);
    };
    callbackId = video.requestVideoFrameCallback(paintFrame);

    try {
      while (!this.stopped && !this.nativePlayer.isEnded()) {
        const error = this.nativePlayer.getError?.();
        if (error) throw error;

        const quality = video.getVideoPlaybackQuality?.();
        if (quality) this.stats.dropped = quality.droppedVideoFrames;

        this.emitStats();
        await this.sleep(STATS_INTERVAL_MS);
      }
    } finally {
      if (
        callbackId !== null &&
        typeof video.cancelVideoFrameCallback === 'function'
      ) {
        video.cancelVideoFrameCallback(callbackId);
      }
    }

    this.nativePlayer.stop();
    this.view.setState('idle', 'Kết thúc');
  }

  async waitForNative() {
    const video = this.view.video;
    // The browser decodes and paints native video itself, so its frames never
    // pass through playSegment(). Sample the decoder's own counter instead —
    // unlike requestVideoFrameCallback it keeps ticking without a compositor
    // (headless, backgrounded tab).
    let lastFrameCount = null;

    while (!this.stopped && !this.nativePlayer.isEnded()) {
      const error = this.nativePlayer.getError?.();
      if (error) throw error;

      this.stats.resolution = video.videoWidth
        ? video.videoWidth + 'x' + video.videoHeight
        : null;

      const quality = video.getVideoPlaybackQuality?.();
      if (quality) {
        const decoded = quality.totalVideoFrames;
        if (lastFrameCount !== null) {
          this.stats.fps = decoded - lastFrameCount;
          this.stats.renderedFrames = decoded;
        }
        lastFrameCount = decoded;
        this.stats.dropped = quality.droppedVideoFrames;
      }

      this.emitStats();
      await this.sleep(STATS_INTERVAL_MS);
    }

    this.nativePlayer.stop();
    this.view.setState('idle', 'Kết thúc');
  }

  async runFfmpeg(sourceType, url) {
    this.view.showCanvas();
    this.view.setEngine('ffmpeg');
    this.engine = 'ffmpeg';

    const source = this.createSource(sourceType);
    const decodedQueue = [];
    const stats = { droppedSegments: 0, completed: false, error: null };

    // `url` is already the resolved media playlist (start() resolves it once via
    // resolvePlaybackUrl before engine routing). Re-resolving here only re-polls
    // the same playlist and delays first frame, so reuse it as-is.
    const sourceUrl = url;

    const producer = (
      sourceType === 'mp4'
        ? source.produce(sourceUrl, decodedQueue, stats, 0)
        : source.produce(sourceUrl, decodedQueue, stats)
    ).catch(error => {
      stats.error = error;
    }).finally(() => {
      stats.completed = true;
    });

    this.view.setState('ok', 'FFmpeg ' + sourceType.toUpperCase());

    while (!this.stopped && (!stats.completed || decodedQueue.length > 0)) {
      if (stats.error) break;
      if (decodedQueue.length === 0) {
        await this.sleep(20);
        continue;
      }

      const decoded = decodedQueue.shift();
      this.stats.decodeMs = decoded.decodeMs ?? 0;
      this.stats.dropped = stats.droppedSegments + this.droppedFrames;
      this.stats.resolution =
        decoded.sourceSize.width + 'x' + decoded.sourceSize.height;
      await this.playSegment(decoded);
    }

    await producer;
    if (stats.error && !this.stopped) throw stats.error;
    this.view.setState('idle', 'Kết thúc');
  }

  // Paced by the shared rAF scheduler rather than a private setTimeout chain, so
  // all tiles paint on one clock and frame intervals do not jitter under load.
  // Resolves when every frame of the segment has been drawn (or the tile stops).
  playSegment(decoded) {
    const frameInterval = 1000 / this.config.targetFps;
    const maxCatchupFrames = this.config.maxCatchupFrames || DEFAULT_MAX_CATCHUP_FRAMES;
    const dropLateFrames = this.config.dropLateFrames === true;
    const startedAt = this.now();
    let nextFrame = 0;

    return new Promise(resolve => {
      const unregister = this.scheduler.add(nowMs => {
        if (this.stopped) {
          unregister();
          resolve();
          return;
        }

        // Draw frames whose scheduled time has arrived. Cap the catch-up per
        // tick so one lagging tile cannot monopolise the frame budget and stall
        // the others. Optional stale-frame dropping is kept off for the default
        // grid path so the pipeline preserves camera FPS unless explicitly tuned.
        const dueFrame = Math.min(
          decoded.frameCount - 1,
          Math.floor((nowMs - startedAt) / frameInterval),
        );

        const firstUsefulFrame = dropLateFrames
          ? Math.max(0, dueFrame - maxCatchupFrames + 1)
          : nextFrame;
        if (dropLateFrames && nextFrame < firstUsefulFrame) {
          const skipped = firstUsefulFrame - nextFrame;
          nextFrame = firstUsefulFrame;
          this.droppedFrames += skipped;
          this.stats.dropped += skipped;
        }

        let drawn = 0;
        while (nextFrame <= dueFrame && drawn < maxCatchupFrames) {
          this.renderer.drawTo(
            this.view.context2d,
            decoded.raw,
            decoded.sourceSize.width,
            decoded.sourceSize.height,
            nextFrame,
          );
          this.countFrame();
          nextFrame++;
          drawn++;
        }

        if (nextFrame >= decoded.frameCount) {
          unregister();
          this.emitStats();
          resolve();
        }
      });
    });
  }

  // Rolling one-second window, so the reported fps reflects what the tile is
  // actually painting rather than the target.
  countFrame() {
    const now = performance.now();
    this.stats.renderedFrames++;
    this.frameWindow.push(now);
    while (this.frameWindow.length && now - this.frameWindow[0] > 1000) {
      this.frameWindow.shift();
    }
    this.stats.fps = this.frameWindow.length;
  }

  createSource(sourceType) {
    // Each decode borrows a worker from the pool instead of owning one.
    const pooledDecoder = {
      decodeFmp4Segment: (...args) => this.pool.withDecoder(
        decoder => decoder.decodeFmp4Segment(...args),
      ),
      decodeHevcSamples: (...args) => this.pool.withDecoder(
        decoder => decoder.decodeHevcSamples(...args),
      ),
      decodeHlsSegment: (...args) => this.pool.withDecoder(
        decoder => decoder.decodeHlsSegment(...args),
      ),
      get latestDiagnostic() {
        return null;
      },
    };

    const dependencies = {
      fetchImpl: this.fetch,
      decoder: pooledDecoder,
      ui: { log: message => this.view.log(message) },
      utils: this.utils,
      config: this.config,
      sleep: this.sleep,
      isStopped: () => this.stopped,
    };
    return sourceType === 'mp4'
      ? new Mp4Source(dependencies)
      : new HlsSource(dependencies);
  }

  emitStats() {
    this.view.setStats(this.stats);
    this.onStats?.(this.index, this.stats);
  }

  resetStats() {
    this.stats = {
      renderedFrames: 0,
      fps: 0,
      decodeMs: 0,
      dropped: 0,
      resolution: null,
    };
    this.frameWindow = [];
    this.droppedFrames = 0;
    this.view.setStats(this.stats);
  }

  async stop() {
    this.stopped = true;
    this.nativePlayer.stop();
    while (this.running) await this.sleep(20);
    this.view.setState('idle', 'Đã dừng');
  }
}
