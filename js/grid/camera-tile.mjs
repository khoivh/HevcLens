// One camera in the grid. Routes by codec: H264 goes to a native <video>
// (hardware-decoded, essentially free), HEVC goes through one persistent
// libavcodec streaming decoder owned by the tile.

import { HlsSource } from '../hls-source.mjs?v=grid-20260715-19';
import { Mp4Source } from '../mp4-source.mjs';
import {
  MoqPlayer,
  isMoqUrl,
} from '../moq-player.mjs?v=viewer-20260729-no-drop-1';
import {
  selectHlsPlaybackEngine,
  selectMp4PlaybackEngine,
} from '../playback-routing.mjs?v=grid-20260715-19';

const STATS_INTERVAL_MS = 1000;
// Default catch-up budget if the config does not specify one. By default this
// only limits how much work one tile may do per animation frame; stale-frame
// dropping is opt-in via config.dropLateFrames.
export class CameraTile {
  constructor({
    index,
    view,
    createDecoder,
    renderer,
    nativePlayer,
    utils,
    config,
    fetchImpl,
    sleep,
    WebTransportClass = globalThis.WebTransport,
    VideoDecoderClass = globalThis.VideoDecoder,
    now = () => performance.now(),
    onStats = null,
  }) {
    this.index = index;
    this.view = view;
    this.createDecoder = createDecoder;
    this.decoder = null;
    this.renderer = renderer;
    this.nativePlayer = nativePlayer;
    this.utils = utils;
    this.config = config;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    this.WebTransportClass = WebTransportClass;
    this.VideoDecoderClass = VideoDecoderClass;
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
    this.moqPlayer = null;
  }

  async start(url) {
    if (this.running) await this.stop();

    this.url = url;
    this.stopped = false;
    this.running = true;
    this.resetStats();
    this.view.setState('loading', 'Đang mở…');

    try {
      const sourceType = await this.resolveSourceType(url);
      if (sourceType === 'moq') {
        await this.runMoq(url);
        return;
      }
      const playbackUrl = await this.resolvePlaybackUrl(sourceType, url);

      const engine = await this.resolveEngine(sourceType, playbackUrl);
      this.engine = engine;

      // HLS resolves to 'hlsjs' or 'native'; MP4 resolves to 'native'. Every
      // Every engine other than libavcodec is a browser-decoded path.
      if (engine !== 'libavcodec') {
        await this.runNative(sourceType, playbackUrl);
        return;
      }
      await this.runLibavcodec(sourceType, playbackUrl);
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

  async resolveSourceType(url) {
    if (isMoqUrl(url)) return 'moq';
    if (this.utils.hasExplicitMediaExtension?.(url)) {
      return this.utils.detectSourceType(url);
    }

    const options = {
      cache: 'no-store',
      headers: { Range: 'bytes=0-0' },
    };
    try {
      const response = await this.fetch(url, options);
      const probed = this.utils.sourceTypeFromContentType?.(
        response.headers?.get?.('Content-Type'),
      );
      if (probed) return probed;
    } catch (_) {
      // Cross-origin private camera endpoints are retried through our proxy.
    }

    const proxyUrl = this.browserMediaUrl(url);
    if (proxyUrl !== url) {
      try {
        const response = await this.fetch(proxyUrl, options);
        const probed = this.utils.sourceTypeFromContentType?.(
          response.headers?.get?.('Content-Type'),
        );
        if (probed) return probed;
      } catch (_) {
        // Preserve the existing HLS fallback when neither probe is conclusive.
      }
    }
    return this.utils.detectSourceType(url);
  }

  browserMediaUrl(value) {
    if (!globalThis.location?.origin) return value;
    let url;
    try {
      url = new URL(value);
    } catch (_) {
      return value;
    }
    const privateHost =
      /^(?:localhost|127(?:\.\d+){3}|10(?:\.\d+){3}|192\.168(?:\.\d+){2})$/i
        .test(url.hostname) ||
      /^172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2}$/.test(url.hostname);
    if (!url.username && !privateHost) return value;
    return globalThis.location.origin +
      '/api/media-proxy?url=' + encodeURIComponent(value);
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

    if (this.config.hlsEngine === 'libavcodec') return 'libavcodec';

    // For HLS the codec is not known until a segment is parsed, so prefer the
    // native stack and let it fall back to libavcodec if the browser rejects HEVC.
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
      await this.fallbackNativeHlsToLibavcodec(sourceType, url, error);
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
      await this.fallbackNativeHlsToLibavcodec(sourceType, url, error);
    }
  }

  shouldRenderNativeToCanvas() {
    return this.config.nativeRenderMode === 'canvas' &&
      typeof this.view.video.requestVideoFrameCallback === 'function';
  }

  async fallbackNativeHlsToLibavcodec(sourceType, url, error) {
    if (this.stopped) throw error;
    // Only HLS is speculative: its codec is unknown until a segment parses, so a
    // native/hls.js failure may mean the playlist is HEVC. MP4 was already
    // probed and routed by codec, so a native failure there is a real error.
    if (sourceType !== 'hls') throw error;
    if (!this.shouldFallbackHlsErrorToLibavcodec(error)) throw error;

    this.nativePlayer.stop();
    this.view.log('Native HLS lỗi (' + error.message + ') → libavcodec');
    await this.runLibavcodec(sourceType, url);
  }

  shouldFallbackHlsErrorToLibavcodec(error) {
    const mode = this.config.hlsLibavcodecFallback ?? 'codec-error';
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
    let lastDroppedCount = null;
    let lastSampleAt = this.now();

    while (!this.stopped && !this.nativePlayer.isEnded()) {
      const error = this.nativePlayer.getError?.();
      if (error) throw error;

      this.stats.resolution = video.videoWidth
        ? video.videoWidth + 'x' + video.videoHeight
        : null;

      const quality = video.getVideoPlaybackQuality?.();
      if (quality) {
        const sampledAt = this.now();
        const elapsedSeconds = Math.max(
          0.001,
          (sampledAt - lastSampleAt) / 1000,
        );
        const decoded = quality.totalVideoFrames;
        if (lastFrameCount !== null) {
          this.stats.fps = Math.round((decoded - lastFrameCount) / elapsedSeconds);
          this.stats.renderedFrames = decoded;
        }
        if (lastDroppedCount !== null) {
          this.stats.dropped = quality.droppedVideoFrames - lastDroppedCount;
        }
        lastFrameCount = decoded;
        lastDroppedCount = quality.droppedVideoFrames;
        lastSampleAt = sampledAt;
      }

      this.emitStats();
      await this.sleep(STATS_INTERVAL_MS);
    }

    this.nativePlayer.stop();
    this.view.setState('idle', 'Kết thúc');
  }

  async runLibavcodec(sourceType, url) {
    this.view.showCanvas();
    this.view.setEngine('libavcodec');
    this.engine = 'libavcodec';

    if (!this.decoder) {
      this.decoder = this.createDecoder({
        canvas: this.view.canvas,
        onFrame: frame => {
          this.stats.renderedFrames++;
          this.stats.resolution = frame.width + 'x' + frame.height;
          this.countFrame(false);
          this.emitStats();
        },
        onError: error => this.view.log('libavcodec: ' + error.message),
      });
    }
    await this.decoder.load();

    const source = this.createSource(sourceType);
    const decodedQueue = [];
    const stats = {
      droppedSegments: 0,
      renderedFrames: 0,
      completed: false,
      error: null,
    };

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

    this.view.setState('ok', 'libavcodec ' + sourceType.toUpperCase());

    while (!this.stopped && !stats.completed) {
      if (stats.error) break;
      this.stats.dropped = stats.droppedSegments + this.droppedFrames;
      await this.sleep(20);
    }

    await producer;
    if (stats.error && !this.stopped) throw stats.error;
    this.view.setState('idle', 'Kết thúc');
  }

  async runMoq(url) {
    this.view.showCanvas();
    this.view.setEngine('moq');
    this.engine = 'moq';

    if (!this.decoder) {
      let player = null;
      this.decoder = this.createDecoder({
        canvas: this.view.canvas,
        onFrame: frame => {
          this.stats.renderedFrames++;
          this.stats.resolution = frame.width + 'x' + frame.height;
          this.countFrame(false);
          this.emitStats();
        },
        onError: error => player?.handleStreamingError(error),
      });
      player = new MoqPlayer({
        canvas: this.view.canvas,
        decoder: null,
        renderer: null,
        fetchImpl: this.fetch,
        WebTransportClass: this.WebTransportClass,
        VideoDecoderClass: this.VideoDecoderClass,
        streamingHevcDecoder: this.decoder,
        sleep: this.sleep,
        targetFps: this.config.targetFps,
        log: message => this.view.log(message),
      });
      this.moqPlayer = player;
    }

    if (!this.moqPlayer.isSupported()) {
      throw new Error('Trình duyệt không hỗ trợ WebTransport');
    }

    try {
      const codec = await this.moqPlayer.play(url);
      this.view.setCodec(codec);
      this.view.setState('ok', 'MoQ ' + codec);

      while (!this.stopped && !this.moqPlayer.getError()) {
        await this.sleep(100);
      }
      const error = this.moqPlayer.getError();
      if (error && !this.stopped) throw error;
    } catch (error) {
      this.moqPlayer.stop();
      throw error;
    }
  }

  // Rolling one-second window, so the reported fps reflects what the tile is
  // actually painting rather than the target.
  countFrame(increment = true) {
    const now = performance.now();
    if (increment) this.stats.renderedFrames++;
    this.frameWindow.push(now);
    while (this.frameWindow.length && now - this.frameWindow[0] > 1000) {
      this.frameWindow.shift();
    }
    this.stats.fps = this.frameWindow.length;
  }

  createSource(sourceType) {
    const dependencies = {
      fetchImpl: this.fetch,
      decoder: this.decoder,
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
    this.moqPlayer?.stop();
    this.nativePlayer.stop();
    this.decoder?.reset();
    while (this.running) await this.sleep(20);
    this.view.setState('idle', 'Đã dừng');
  }

  destroy() {
    this.stopped = true;
    this.moqPlayer?.stop();
    this.nativePlayer.stop();
    this.decoder?.destroy();
    this.decoder = null;
  }
}
