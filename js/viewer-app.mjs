import { HlsSource } from './hls-source.mjs?v=viewer-20260715-13';
import { Mp4Source } from './mp4-source.mjs?v=viewer-20260716-1';
import {
  selectHlsPlaybackEngine,
  selectMp4PlaybackEngine,
} from './playback-routing.mjs?v=viewer-20260715-14';
import { isWebRtcUrl } from './webrtc-player.mjs?v=viewer-20260724-1';

export class ViewerApp {
  constructor({
    ui,
    decoder,
    renderer,
    nativePlayer,
    webRtcPlayer = null,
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
    this.ui.log('Loading ffmpeg-core.wasm single-thread (~31MB, lần đầu sẽ lâu)…');
    this.ui.setStatus('Đang load ffmpeg-core.wasm…', 'loading');
    await this.decoder.load();
    this.ui.log('ffmpeg.wasm sẵn sàng.');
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
    if (this.state.activeEngine === 'webrtc') this.webRtcPlayer?.stop();
    else if (this.state.activeEngine === 'native') this.nativePlayer.stop();
    this.ui.setStatus('Đang dừng…', 'loading');
  }

  // Live (HLS) vs playback (MP4) is decided by the active source type: HLS is a
  // live stream, MP4 is on-demand playback.
  isLiveSource() {
    return ['hls', 'webrtc'].includes(this.state.activeSourceType);
  }

  togglePlayPause() {
    if (!this.state.running) return;
    return this.state.paused ? this.resumePlayback() : this.pausePlayback();
  }

  pausePlayback() {
    if (this.state.paused) return;
    this.state.paused = true;
    this.ui.setPlayPauseState(true);
    if (this.state.activeEngine === 'webrtc') this.webRtcPlayer?.pause();
    else if (this.state.activeEngine === 'native') this.nativePlayer.pause();
    // FFmpeg path: the render loop reads state.paused and stops consuming the
    // decoded queue; producers self-throttle once the queue fills.
    this.ui.setStatus('Đã tạm dừng', 'ok');
  }

  async resumePlayback() {
    if (!this.state.paused) return;
    this.state.paused = false;
    this.ui.setPlayPauseState(false);

    if (this.state.activeEngine === 'webrtc') {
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
    this.ui.log('Bắt đầu stream: ' + masterUrl);

    const sourceType = await this.resolveSourceType(masterUrl);
    const seekSeconds = sourceType === 'mp4' ? (startSeconds || 0) : 0;
    this.state.activeSourceType = sourceType;
    this.state.activeUrl = masterUrl;
    this.ui.setPlaybackControls(true, sourceType);

    if (sourceType === 'webrtc') {
      await this.runWebRtcPlayback(masterUrl);
      return;
    }

    let sourceUrl = masterUrl;
    const source = this.createSource(sourceType);

    if (sourceType === 'mp4') {
      try {
        // Reuse the codec probed on the first open: seeking restarts run() with
        // the same file, and probeCodec() downloads/parses several MB (measured
        // 1.2–3.5s) just to read a codec string that never changes.
        let codec = this.state.activeCodec;
        if (!codec) {
          codec = await source.probeCodec(masterUrl);
          this.state.activeCodec = codec;
        }
        const engine = selectMp4PlaybackEngine(codec);
        if (engine === 'native') {
          await this.runNativePlayback(masterUrl, sourceType, 'native', 'H264 ' + codec);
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
        hlsJsSupported: this.nativePlayer?.supportsHlsJs() || false,
        nativeHlsSupported: this.nativePlayer?.supportsNativeHls() || false,
      });
      if (hlsEngine !== 'ffmpeg') {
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
            'Native HLS lỗi: ' + error.message + ' — fallback FFmpeg',
            'warn',
          );
          this.ui.showCanvasOutput();
          this.state.stopped = false;
        }
      }
    }

    this.state.activeEngine = 'ffmpeg';
    this.ui.showCanvasOutput();
    // `sourceUrl` is already the resolved media playlist for HLS (resolved once
    // above, before the native attempt). Resolving again here just re-polls the
    // same playlist and delays first frame, so the FFmpeg path reuses it as-is.

    const decodedQueue = [];
    const stats = { droppedSegments: 0, completed: false, error: null };
    this.ui.log(
      'Pipeline ' + sourceType.toUpperCase() +
      ': FFmpeg → YUV420p → WebGL | ' + this.config.targetFps + ' fps',
    );

    // TIMING: measure time-to-first-renderable-frame for the FFmpeg path.
    const ffmpegStart = this.now();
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

    let wasPaused = false;
    while (!this.state.stopped && (!stats.completed || decodedQueue.length > 0)) {
      if (stats.error) break;

      if (this.state.paused) {
        // Idle while paused. Producers keep the queue capped: MP4 blocks (so we
        // resume on the next unshown frame), HLS drops the oldest (so the queue
        // trails the live edge).
        wasPaused = true;
        await this.sleep(50);
        continue;
      }
      if (wasPaused) {
        wasPaused = false;
        // Live resume → skip everything buffered while paused and show the
        // newest decoded segment. Playback resume keeps the queue untouched so
        // it continues from the next frame.
        if (this.isLiveSource() && decodedQueue.length > 1) {
          const dropped = decodedQueue.length - 1;
          decodedQueue.splice(0, dropped);
          stats.droppedSegments += dropped;
        }
      }

      if (decodedQueue.length === 0) {
        await this.sleep(20);
        continue;
      }

      const decoded = decodedQueue.shift();
      if (!firstFrameLogged) {
        firstFrameLogged = true;
        this.ui.log('⏱ ' + sourceType.toUpperCase() +
          ' time-to-first-frame: ' + Math.round(this.now() - ffmpegStart) + 'ms');
      }
      const renderedFrames = await this.playDecodedSegment(decoded);
      this.ui.setStatus(
        'Live H265 — ' + decoded.sourceSize.width + 'x' + decoded.sourceSize.height +
        ' @ ' + this.config.targetFps + ' fps | ' + renderedFrames +
        ' frames | decode ' + decoded.decodeMs + 'ms | drop ' + stats.droppedSegments,
        'ok',
      );
      this.ui.hideOverlay();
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

  // URLs with a .mp4/.m3u8 extension are trusted from the string alone. For an
  // extensionless URL (e.g. .../replay?type=h264) we HEAD-probe the Content-Type
  // so a direct MP4 is routed to the native <video> path instead of being
  // mis-parsed as an HLS playlist. On any probe failure we keep the old guess.
  async resolveSourceType(url) {
    if (isWebRtcUrl(url)) return 'webrtc';
    if (this.utils.hasExplicitMediaExtension(url)) {
      return this.utils.detectSourceType(url);
    }
    try {
      // 1-byte ranged GET, not HEAD: some servers reject HEAD (405) but still
      // return the Content-Type on a ranged GET.
      const response = await this.fetch(url, {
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
    }
    return this.utils.detectSourceType(url);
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
