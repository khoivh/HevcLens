import { HlsSource } from './hls-source.mjs';
import { Mp4Source } from './mp4-source.mjs';

export class ViewerApp {
  constructor({ ui, decoder, renderer, utils, config, fetchImpl, sleep }) {
    this.ui = ui;
    this.decoder = decoder;
    this.renderer = renderer;
    this.utils = utils;
    this.config = config;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    this.state = {
      running: false,
      stopped: false,
      activeSourceType: null,
      activeUrl: null,
      restartRequest: null,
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
    this.run(url, 0);
  }

  stop() {
    this.state.restartRequest = null;
    this.state.stopped = true;
    this.ui.setStatus('Đang dừng…', 'loading');
  }

  seek(value) {
    if (!this.state.running || this.state.activeSourceType !== 'mp4') return;

    try {
      const seconds = this.utils.parseSeekSeconds(value);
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

    const sourceType = this.utils.detectSourceType(masterUrl);
    const seekSeconds = sourceType === 'mp4' ? (startSeconds || 0) : 0;
    this.state.activeSourceType = sourceType;
    this.state.activeUrl = masterUrl;
    this.ui.setPlaybackControls(true, sourceType);

    let sourceUrl = masterUrl;
    const source = this.createSource(sourceType);
    if (sourceType === 'hls') {
      try {
        sourceUrl = await source.resolveMediaPlaylist(masterUrl);
      } catch (error) {
        this.ui.log('Lỗi playlist: ' + error.message, 'error');
        this.cleanup('Lỗi playlist', 'error');
        return;
      }
    }

    const decodedQueue = [];
    const stats = { droppedSegments: 0, completed: false, error: null };
    this.ui.log(
      'Pipeline ' + sourceType.toUpperCase() +
      ': H265 → fMP4 → YUV420p → WebGL | ' + this.config.targetFps + ' fps',
    );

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

    while (!this.state.stopped && (!stats.completed || decodedQueue.length > 0)) {
      if (stats.error) break;
      if (decodedQueue.length === 0) {
        await this.sleep(20);
        continue;
      }

      const decoded = decodedQueue.shift();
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
    this.state.activeSourceType = null;
    this.state.activeUrl = null;
    this.ui.setPlaybackControls(false);
    this.ui.setStatus(text, state);
    this.ui.log('Stream dừng.');
  }
}
