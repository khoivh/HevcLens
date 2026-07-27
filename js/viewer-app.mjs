import { HlsSource } from './hls-source.mjs?v=viewer-20260724-libavcodec-3';
import { Mp4Source } from './mp4-source.mjs?v=viewer-20260724-libavcodec-4';
import {
  selectHlsPlaybackEngine,
  selectMp4PlaybackEngine,
} from './playback-routing.mjs?v=viewer-20260715-14';
import { isWebRtcUrl } from './webrtc-player.mjs?v=viewer-20260724-1';
import { isMoqUrl } from './moq-player.mjs?v=viewer-20260724-libavcodec-3';

function redactUrlCredentials(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      url.username = '***';
      url.password = '***';
    }
    return url.href;
  } catch (_) {
    return value;
  }
}

export class ViewerApp {
  constructor({
    ui,
    decoder,
    renderer,
    nativePlayer,
    webRtcPlayer = null,
    moqPlayer = null,
    utils,
    config,
    fetchImpl,
    sleep,
    sourceFactory = null,
    now = () => performance.now(),
  }) {
    this.ui = ui;
    this.decoder = decoder;
    this.renderer = renderer;
    this.nativePlayer = nativePlayer;
    this.webRtcPlayer = webRtcPlayer;
    this.moqPlayer = moqPlayer;
    this.utils = utils;
    this.config = config;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    this.sourceFactory = sourceFactory;
    this.now = now;
    this.state = {
      running: false,
      stopped: false,
      paused: false,
      activeSourceType: null,
      activeUrl: null,
      activeEngine: null,
      restartRequest: null,
      // Codec probed on the first open, reused across seeks so we don't re-run
      // the multi-second probeCodec() on every seek of the same file.
      activeCodec: null,
    };
  }

  async initialize() {
    this.ui.log('Loading libavcodec HEVC WASM 8-thread + SIMD…');
    this.ui.setStatus('Đang load libavcodec WASM…', 'loading');
    await this.decoder.load();
    this.ui.log('libavcodec WASM streaming sẵn sàng.');
    this.ui.setReady();
  }

  load(url) {
    if (!url) {
      this.ui.log('Nhập URL m3u8', 'warn');
      return;
    }
    if (this.state.running) return;

    this.state.restartRequest = null;
    // A fresh load may target a different file — force a re-probe.
    this.state.activeCodec = null;
    this.run(url, 0);
  }

  stop() {
    this.state.restartRequest = null;
    this.state.stopped = true;
    if (this.state.activeEngine === 'moq') this.moqPlayer?.stop();
    else if (this.state.activeEngine === 'webrtc') this.webRtcPlayer?.stop();
    else if (this.state.activeEngine === 'native') this.nativePlayer.stop();
    this.ui.setStatus('Đang dừng…', 'loading');
  }

  // Live (HLS) vs playback (MP4) is decided by the active source type: HLS is a
  // live stream, MP4 is on-demand playback.
  isLiveSource() {
    return ['hls', 'webrtc', 'moq'].includes(this.state.activeSourceType);
  }

  togglePlayPause() {
    if (!this.state.running) return;
    return this.state.paused ? this.resumePlayback() : this.pausePlayback();
  }

  pausePlayback() {
    if (this.state.paused) return;
    this.state.paused = true;
    this.ui.setPlayPauseState(true);
    if (this.state.activeEngine === 'moq') this.moqPlayer?.pause();
    else if (this.state.activeEngine === 'webrtc') this.webRtcPlayer?.pause();
    else if (this.state.activeEngine === 'native') this.nativePlayer.pause();
    // libavcodec path: the render loop reads state.paused and stops consuming the
    // decoded queue; producers self-throttle once the queue fills.
    this.ui.setStatus('Đã tạm dừng', 'ok');
  }

  async resumePlayback() {
    if (!this.state.paused) return;
    this.state.paused = false;
    this.ui.setPlayPauseState(false);

    if (this.state.activeEngine === 'moq') {
      this.moqPlayer?.resume();
    } else if (this.state.activeEngine === 'webrtc') {
      try {
        await this.webRtcPlayer.resume();
      } catch (error) {
        this.ui.log('Không phát lại được: ' + error.message, 'warn');
      }
    } else if (this.state.activeEngine === 'native') {
      // Live → jump to the newest buffered frame; playback → resume in place.
      try {
        await this.nativePlayer.resume(this.isLiveSource());
      } catch (error) {
        this.ui.log('Không phát lại được: ' + error.message, 'warn');
      }
    }
    // FFmpeg live resume drops the stale queue to the newest frame; this is
    // handled by the render loop when it wakes from the paused state.
    this.ui.setStatus('Đang phát', 'ok');
  }

  seek(value) {
    if (!this.state.running || this.state.activeSourceType !== 'mp4') return;

    try {
      const seconds = this.utils.parseSeekSeconds(value);
      if (this.state.activeEngine === 'native') {
        this.nativePlayer.seek(seconds);
        this.ui.setStatus('Native MP4 — seek ' + seconds + 's', 'ok');
        return;
      }
      this.state.restartRequest = { url: this.state.activeUrl, seconds };
      this.ui.seekButton.disabled = true;
      this.state.stopped = true;
      this.ui.setStatus('Đang seek MP4 tới ' + seconds + 's…', 'loading');
    } catch (error) {
      this.ui.log(error.message, 'warn');
    }
  }

  async run(masterUrl, startSeconds) {
    this.state.running = true;
    this.state.stopped = false;
    this.ui.setPlaybackControls(true);
    this.ui.setStatus('Đang phân tích playlist…', 'loading');
    this.ui.log('Bắt đầu stream: ' + redactUrlCredentials(masterUrl));

    const sourceType = await this.resolveSourceType(masterUrl);
    const seekSeconds = sourceType === 'mp4' ? (startSeconds || 0) : 0;
    this.state.activeSourceType = sourceType;
    this.state.activeUrl = masterUrl;
    this.ui.setPlaybackControls(true, sourceType);

    if (sourceType === 'webrtc') {
      await this.runWebRtcPlayback(masterUrl);
      return;
    }
    if (sourceType === 'moq') {
      await this.runMoqPlayback(masterUrl);
      return;
    }

    let sourceUrl = masterUrl;
    const source = this.createSource(sourceType);

    if (sourceType === 'mp4') {
      sourceUrl = this.browserMediaUrl(masterUrl);
      try {
        // Reuse the codec probed on the first open: seeking restarts run() with
        // the same file, and probeCodec() downloads/parses several MB (measured
        // 1.2–3.5s) just to read a codec string that never changes.
        let codec = this.state.activeCodec;
        if (!codec) {
          codec = await source.probeCodec(sourceUrl);
          this.state.activeCodec = codec;
        }
        const engine = selectMp4PlaybackEngine(codec);
        if (engine === 'native') {
          await this.runNativePlayback(
            sourceUrl,
            sourceType,
            'native',
            'H264 ' + codec,
          );
          return;
        }
        if (engine === 'unsupported') {
          throw new Error('Codec MP4 không được hỗ trợ: ' + codec);
        }
      } catch (error) {
        if (this.state.stopped) {
          this.cleanup();
          return;
        }
        this.ui.log('Lỗi MP4: ' + error.message, 'error');
        this.nativePlayer?.stop();
        this.cleanup('Lỗi phát MP4', 'error');
        return;
      }
    } else {
      try {
        sourceUrl = await source.resolveMediaPlaylist(masterUrl);
      } catch (error) {
        this.ui.log('Lỗi playlist: ' + error.message, 'error');
        this.cleanup('Lỗi playlist', 'error');
        return;
      }

      const hlsEngine = selectHlsPlaybackEngine({
        hlsJsSupported:
          !/^h(?:vc1|ev1)/i.test(source.codec || '') &&
          (this.nativePlayer?.supportsHlsJs() || false),
        nativeHlsSupported:
          !this.hasUrlCredentials(sourceUrl) &&
          !/^h(?:vc1|ev1)/i.test(source.codec || '') &&
          (this.nativePlayer?.supportsNativeHls() || false),
      });
      if (hlsEngine !== 'libavcodec') {
        try {
          const label = hlsEngine === 'hlsjs'
            ? 'H264 HLS (hls.js)'
            : 'H264 HLS (native)';
          await this.runNativePlayback(sourceUrl, sourceType, hlsEngine, label);
          return;
        } catch (error) {
          if (this.state.stopped) {
            this.cleanup();
            return;
          }
          this.nativePlayer.stop();
          this.ui.log(
            'Native HLS lỗi: ' + error.message + ' — fallback libavcodec',
            'warn',
          );
          this.ui.showCanvasOutput();
          this.state.stopped = false;
        }
      }
    }

    this.state.activeEngine = 'libavcodec';
    if (this.ui.showMoqOutput) this.ui.showMoqOutput(false, true);
    else this.ui.showCanvasOutput();
    await this.decoder.load?.();
    // `sourceUrl` is already the resolved media playlist for HLS (resolved once
    // above, before the native attempt). Resolving again here just re-polls the
    // same playlist and delays first frame, so libavcodec reuses it as-is.

    const decodedQueue = [];
    const stats = {
      droppedSegments: 0,
      renderedFrames: 0,
      completed: false,
      error: null,
    };
    this.ui.log(
      'Pipeline ' + sourceType.toUpperCase() +
      ': MP4Box → libavcodec WASM streaming → WebGL',
    );

    const libavcodecStart = this.now();
    let firstFrameLogged = false;

    const producer = (
      sourceType === 'mp4'
        ? source.produce(sourceUrl, decodedQueue, stats, seekSeconds)
        : source.produce(sourceUrl, decodedQueue, stats)
    ).catch(error => {
      stats.error = new Error(
        this.utils.getErrorMessage(error, this.decoder.latestDiagnostic),
      );
    }).finally(() => {
      stats.completed = true;
    });

    while (!this.state.stopped && !stats.completed) {
      if (stats.error) break;
      if (!firstFrameLogged && stats.renderedFrames > 0) {
        firstFrameLogged = true;
        this.ui.log('⏱ ' + sourceType.toUpperCase() +
          ' time-to-first-access-unit: ' +
          Math.round(this.now() - libavcodecStart) + 'ms');
        this.ui.hideOverlay();
      }
      this.ui.setStatus(
        'H265 libavcodec streaming | ' + stats.renderedFrames +
        ' access units | drop ' + stats.droppedSegments,
        'ok',
      );
      await this.sleep(50);
    }

    await producer;
    if (stats.error) {
      this.ui.log('Lỗi ' + sourceType.toUpperCase() + ': ' + stats.error.message, 'error');
    }

    const requestedRestart = this.state.restartRequest;
    if (stats.error) {
      this.cleanup('Lỗi phát ' + sourceType.toUpperCase(), 'error');
    } else if (sourceType === 'mp4' && !this.state.stopped) {
      this.cleanup('Đã phát xong MP4', 'ok');
    } else {
      this.cleanup();
    }

    if (requestedRestart) {
      this.state.restartRequest = null;
      this.run(requestedRestart.url, requestedRestart.seconds);
    }
  }

  async runNativePlayback(url, sourceType, engine, label) {
    this.state.activeEngine = 'native';
    this.ui.showNativeOutput();
    this.ui.setStatus('Đang mở ' + label + ' bằng native player…', 'loading');
    this.ui.log('Pipeline ' + sourceType.toUpperCase() + ': ' + label + ' → native video');

    if (sourceType === 'mp4') {
      await this.nativePlayer.playDirect(url);
    } else {
      await this.nativePlayer.playHls(url, engine);
    }

    this.ui.setStatus('Đang phát ' + label + ' bằng native player', 'ok');
    const firstFrameTimeoutMs = this.config.hlsNativeFirstFrameTimeoutMs ?? 5000;
    const startedAt = this.now();
    let sawFirstFrame = false;
    while (
      !this.state.stopped &&
      !this.nativePlayer.isEnded() &&
      !this.nativePlayer.getError?.()
    ) {
      if (sourceType === 'hls') {
        const decodedFrames = this.nativePlayer.getDecodedFrameCount?.();
        if (decodedFrames !== null && decodedFrames > 0) sawFirstFrame = true;
        if (!sawFirstFrame &&
            decodedFrames !== null &&
            this.now() - startedAt > firstFrameTimeoutMs) {
          throw new Error('Native HLS không có frame đầu tiên');
        }
      }
      await this.sleep(100);
    }

    const playbackError = this.nativePlayer.getError?.();
    if (playbackError) throw playbackError;
    const ended = this.nativePlayer.isEnded();
    this.nativePlayer.stop();
    if (sourceType === 'mp4' && ended) {
      this.cleanup('Đã phát xong MP4', 'ok');
      return;
    }
    if (sourceType === 'hls' && ended && !this.state.stopped) {
      throw new Error('Native HLS kết thúc sớm');
    }
    this.cleanup();
  }

  async runWebRtcPlayback(url) {
    if (!this.webRtcPlayer?.isSupported()) {
      this.cleanup('Trình duyệt không hỗ trợ WebRTC', 'error');
      return;
    }
    this.state.activeEngine = 'webrtc';
    this.ui.showNativeOutput();
    this.ui.setStatus('Đang kết nối MediaMTX WHEP…', 'loading');
    this.ui.log('Pipeline WEBRTC: MediaMTX WHEP → native video');

    try {
      const codec = await this.webRtcPlayer.play(url);
      const label = codec === 'H264' ? 'H264 native' : codec + ' native';
      this.ui.setStatus('Live WebRTC ' + label, 'ok');
      this.ui.log('WebRTC negotiated codec: ' + codec);
      while (!this.state.stopped && !this.webRtcPlayer.getError()) {
        await this.sleep(100);
      }
      const error = this.webRtcPlayer.getError();
      if (error && !this.state.stopped) throw error;
      this.webRtcPlayer.stop();
      this.cleanup();
    } catch (error) {
      this.webRtcPlayer.stop();
      this.ui.log('Lỗi WebRTC: ' + error.message, 'error');
      this.cleanup('Lỗi phát WebRTC', 'error');
    }
  }

  async runMoqPlayback(url) {
    if (!this.moqPlayer?.isSupported()) {
      this.cleanup('Trình duyệt không hỗ trợ WebTransport', 'error');
      return;
    }
    this.state.activeEngine = 'moq';
    this.ui.setStatus('Đang kết nối MediaMTX MoQ…', 'loading');
    this.ui.log(
      'Pipeline MOQ: WebTransport → H264 WebCodecs / H265 libavcodec WASM streaming',
    );

    try {
      const codec = await this.moqPlayer.play(url);
      const useWebCodecs = /^avc3/i.test(codec);
      this.ui.showMoqOutput(useWebCodecs, !useWebCodecs);
      this.ui.setStatus(
        useWebCodecs
          ? 'Live MoQ H264 — WebCodecs'
          : 'Live MoQ H265 — libavcodec WASM → OffscreenCanvas/WebGL2',
        'ok',
      );
      while (!this.state.stopped && !this.moqPlayer.getError()) {
        await this.sleep(100);
      }
      const error = this.moqPlayer.getError();
      if (error && !this.state.stopped) throw error;
      this.moqPlayer.stop();
      this.cleanup();
    } catch (error) {
      this.moqPlayer.stop();
      this.ui.log('Lỗi MoQ: ' + error.message, 'error');
      this.cleanup('Lỗi phát MoQ', 'error');
    }
  }

  // URLs with a .mp4/.m3u8 extension are trusted from the string alone. For an
  // extensionless URL (e.g. .../replay?type=h264) we HEAD-probe the Content-Type
  // so a direct MP4 is routed to the native <video> path instead of being
  // mis-parsed as an HLS playlist. On any probe failure we keep the old guess.
  async resolveSourceType(url) {
    if (isMoqUrl(url)) return 'moq';
    if (isWebRtcUrl(url)) return 'webrtc';
    if (this.utils.hasExplicitMediaExtension(url)) {
      return this.utils.detectSourceType(url);
    }
    try {
      // 1-byte ranged GET, not HEAD: some servers reject HEAD (405) but still
      // return the Content-Type on a ranged GET.
      const response = await this.fetchWithUrlCredentials(url, {
        cache: 'no-store',
        headers: { Range: 'bytes=0-0' },
      });
      const probed = this.utils.sourceTypeFromContentType(
        response.headers?.get?.('Content-Type'),
      );
      if (probed) {
        this.ui.log('Nguồn nhận diện qua Content-Type: ' + probed);
        return probed;
      }
    } catch (error) {
      this.ui.log('Không probe được Content-Type: ' + error.message, 'warn');
      try {
        const proxyUrl = this.browserMediaUrl(url);
        if (proxyUrl !== url) {
          const response = await this.fetch(proxyUrl, {
            cache: 'no-store',
            headers: { Range: 'bytes=0-0' },
          });
          const probed = this.utils.sourceTypeFromContentType(
            response.headers?.get?.('Content-Type'),
          );
          if (probed) {
            this.ui.log('Nguồn nhận diện qua media proxy: ' + probed);
            return probed;
          }
        }
      } catch (proxyError) {
        this.ui.log(
          'Media proxy không probe được Content-Type: ' + proxyError.message,
          'warn',
        );
      }
    }
    return this.utils.detectSourceType(url);
  }

  hasUrlCredentials(value) {
    try {
      const url = new URL(value);
      return Boolean(url.username || url.password);
    } catch (_) {
      return false;
    }
  }

  browserMediaUrl(value) {
    if (!globalThis.location?.origin) {
      return value;
    }
    let url;
    try {
      url = new URL(value);
    } catch (_) {
      return value;
    }
    const privateHost = /^(?:localhost|127(?:\.\d+){3}|10(?:\.\d+){3}|192\.168(?:\.\d+){2})$/i
      .test(url.hostname) ||
      /^172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2}$/.test(url.hostname);
    if (!this.hasUrlCredentials(value) && !privateHost) return value;
    return globalThis.location.origin +
      '/api/media-proxy?url=' + encodeURIComponent(value);
  }

  fetchWithUrlCredentials(value, options = {}) {
    const url = new URL(value);
    if (!url.username) return this.fetch(value, options);
    const headers = new Headers(options.headers || {});
    const credentials = decodeURIComponent(url.username) + ':' +
      decodeURIComponent(url.password);
    headers.set('Authorization', 'Basic ' + btoa(credentials));
    url.username = '';
    url.password = '';
    return this.fetch(url.href, { ...options, headers });
  }

  createSource(sourceType) {
    const dependencies = {
      fetchImpl: this.fetch,
      decoder: this.decoder,
      ui: this.ui,
      utils: this.utils,
      config: this.config,
      sleep: this.sleep,
      isStopped: () => this.state.stopped,
      isPaused: () => this.state.paused,
    };
    if (this.sourceFactory) return this.sourceFactory(sourceType, dependencies);
    return sourceType === 'mp4'
      ? new Mp4Source(dependencies)
      : new HlsSource(dependencies);
  }

  async playDecodedSegment(decoded) {
    const frameInterval = 1000 / this.config.targetFps;
    const startedAt = performance.now();

    for (let frameIndex = 0; frameIndex < decoded.frameCount; frameIndex++) {
      if (this.state.stopped) return frameIndex;
      const waitMs = startedAt + frameIndex * frameInterval - performance.now();
      if (waitMs > 0) await this.sleep(waitMs);
      this.renderer.renderFrame(
        decoded.raw,
        decoded.sourceSize.width,
        decoded.sourceSize.height,
        frameIndex,
      );
    }
    return decoded.frameCount;
  }

  cleanup(text = 'Đã dừng', state = '') {
    this.state.running = false;
    this.state.stopped = false;
    this.state.paused = false;
    this.state.activeSourceType = null;
    this.state.activeUrl = null;
    this.state.activeEngine = null;
    this.ui.setPlaybackControls(false);
    this.ui.setStatus(text, state);
    this.ui.log('Stream dừng.');
  }
}
