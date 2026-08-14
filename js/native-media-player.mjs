const HLS_MIME_TYPE = 'application/vnd.apple.mpegurl';
const DEFAULT_HLS_STARTUP_NETWORK_RETRIES = 3;
const DEFAULT_HLS_STARTUP_MEDIA_RETRIES = 1;
const DEFAULT_HLS_STARTUP_RETRY_DELAY_MS = 300;

export class NativeMediaPlayer {
  constructor({ video, HlsClass, hlsConfig = {} }) {
    this.video = video;
    this.HlsClass = HlsClass;
    this.hlsConfig = hlsConfig;
    this.hls = null;
    this.mediaListeners = [];
    this.playbackError = null;
    this.pendingReject = null;
  }

  supportsHlsJs() {
    return Boolean(this.HlsClass?.isSupported?.());
  }

  supportsNativeHls() {
    return Boolean(this.video.canPlayType(HLS_MIME_TYPE));
  }

  async playDirect(url) {
    this.stop();
    this.playbackError = null;
    // The viewer runs under COEP=require-corp for threaded WASM. Cross-origin
    // media must therefore be fetched in CORS mode instead of the default
    // no-cors mode used by a video element without this attribute.
    this.video.crossOrigin = 'anonymous';

    await new Promise((resolve, reject) => {
      this.pendingReject = reject;
      const onReady = async () => {
        this.clearMediaListeners();
        this.addMediaListener('error', () => {
          this.playbackError = this.createMediaError();
        });
        try {
          await this.video.play();
          this.pendingReject = null;
          resolve();
        } catch (error) {
          this.pendingReject = null;
          reject(error);
        }
      };
      const onError = () => {
        this.playbackError = this.createMediaError();
        this.clearMediaListeners();
        this.pendingReject = null;
        reject(this.playbackError);
      };

      this.addMediaListener('loadedmetadata', onReady);
      this.addMediaListener('error', onError);
      this.video.src = url;
      this.video.load();
    });
  }

  createMediaError() {
    const mediaError = this.video.error;
    if (!mediaError) return new Error('Trình duyệt không phát được nguồn media');
    const detail = mediaError.message ? ': ' + mediaError.message : '';
    return new Error(
      'Trình duyệt không phát được nguồn media (MediaError ' +
      mediaError.code + detail + ')',
    );
  }

  async playHls(url, engine) {
    if (engine === 'native') return this.playDirect(url);
    if (engine !== 'hlsjs' || !this.supportsHlsJs()) {
      throw new Error('Trình duyệt không hỗ trợ HLS native hoặc hls.js');
    }

    this.stop();
    this.playbackError = null;
    const source = new URL(url, globalThis.location?.href || 'http://localhost/');
    const hlsRuntimeConfig = { ...this.hlsConfig };
    if (source.username) {
      const credentials = decodeURIComponent(source.username) + ':' +
        decodeURIComponent(source.password);
      const authorization = 'Basic ' + btoa(credentials);
      const configuredSetup = hlsRuntimeConfig.xhrSetup;
      hlsRuntimeConfig.xhrSetup = (xhr, requestUrl) => {
        configuredSetup?.(xhr, requestUrl);
        xhr.setRequestHeader('Authorization', authorization);
      };
      source.username = '';
      source.password = '';
    }
    const sourceUrl = source.href;
    const hls = new this.HlsClass(hlsRuntimeConfig);
    this.hls = hls;

    await new Promise((resolve, reject) => {
      let settled = false;
      let networkRecoveries = 0;
      let mediaRecoveries = 0;
      let retryTimer = null;
      const startupNetworkRetries = this.hlsConfig.startupNetworkRetries ??
        DEFAULT_HLS_STARTUP_NETWORK_RETRIES;
      const startupMediaRetries = this.hlsConfig.startupMediaRetries ??
        DEFAULT_HLS_STARTUP_MEDIA_RETRIES;
      const startupRetryDelayMs = this.hlsConfig.startupRetryDelayMs ??
        DEFAULT_HLS_STARTUP_RETRY_DELAY_MS;

      const clearRetryTimer = () => {
        if (retryTimer === null) return;
        clearTimeout(retryTimer);
        retryTimer = null;
      };

      const destroyHls = () => {
        if (this.hls !== hls) return;
        clearRetryTimer();
        hls.destroy();
        this.hls = null;
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        clearRetryTimer();
        this.pendingReject = null;
        resolve();
      };

      const fail = error => {
        this.playbackError = error;
        if (!settled) {
          settled = true;
          this.pendingReject = null;
          destroyHls();
          reject(error);
          return;
        }
        destroyHls();
      };

      const retryNetworkLoad = () => {
        networkRecoveries++;
        clearRetryTimer();
        const restartLoad = () => {
          if (this.hls !== hls) return;
          if (typeof hls.startLoad === 'function') {
            hls.startLoad();
          } else {
            hls.loadSource(sourceUrl);
          }
        };

        if (settled) {
          restartLoad();
          return;
        }

        retryTimer = setTimeout(() => {
          retryTimer = null;
          restartLoad();
        }, startupRetryDelayMs);
      };

      const recoverMediaError = () => {
        mediaRecoveries++;
        if (typeof hls.recoverMediaError === 'function') {
          hls.recoverMediaError();
          return true;
        }
        return false;
      };

      this.pendingReject = reject;
      hls.on(this.HlsClass.Events.MEDIA_ATTACHED, () => hls.loadSource(sourceUrl));
      hls.on(this.HlsClass.Events.MANIFEST_PARSED, async () => {
        try {
          await this.video.play();
          finish();
        } catch (error) {
          fail(error);
        }
      });
      hls.on(this.HlsClass.Events.ERROR, (event, data) => {
        if (!data?.fatal) return;
        const message = data.details || data.type || 'lỗi HLS không xác định';
        const error = new Error('hls.js: ' + message);

        if (isHlsNetworkError(this.HlsClass, data) &&
            networkRecoveries < startupNetworkRetries) {
          retryNetworkLoad();
          return;
        }

        if (isHlsMediaError(this.HlsClass, data) &&
            mediaRecoveries < startupMediaRetries &&
            recoverMediaError()) {
          return;
        }

        fail(error);
      });
      hls.attachMedia(this.video);
    });
  }

  seek(seconds) {
    this.video.currentTime = seconds;
  }

  pause() {
    this.video.pause();
  }

  // Resume playback. For live streams pass toLiveEdge=true so the video jumps
  // to the newest buffered frame instead of resuming from the stale paused
  // position; VOD/playback resumes from the current position (next frame).
  resume(toLiveEdge = false) {
    if (toLiveEdge) this.seekToLiveEdge();
    return this.video.play();
  }

  seekToLiveEdge() {
    const seekable = this.video.seekable;
    if (seekable && seekable.length > 0) {
      this.video.currentTime = seekable.end(seekable.length - 1);
      return;
    }
    const buffered = this.video.buffered;
    if (buffered && buffered.length > 0) {
      this.video.currentTime = buffered.end(buffered.length - 1);
    }
  }

  isEnded() {
    return this.video.ended;
  }

  getError() {
    return this.playbackError;
  }

  getDecodedFrameCount() {
    return this.video.getVideoPlaybackQuality?.().totalVideoFrames ?? null;
  }

  stop() {
    if (this.pendingReject) {
      const reject = this.pendingReject;
      this.pendingReject = null;
      const error = new Error('Đã dừng phát media');
      error.name = 'AbortError';
      reject(error);
    }
    this.clearMediaListeners();
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }
    if (!this.video.src) return;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
  }

  addMediaListener(event, listener) {
    this.video.addEventListener(event, listener);
    this.mediaListeners.push({ event, listener });
  }

  clearMediaListeners() {
    for (const { event, listener } of this.mediaListeners) {
      this.video.removeEventListener(event, listener);
    }
    this.mediaListeners = [];
  }
}

function isHlsNetworkError(HlsClass, data) {
  const networkType = HlsClass.ErrorTypes?.NETWORK_ERROR || 'networkError';
  const type = String(data?.type || '');
  const details = String(data?.details || '');
  return type === networkType || /manifest|level|frag|key/i.test(details);
}

function isHlsMediaError(HlsClass, data) {
  const mediaType = HlsClass.ErrorTypes?.MEDIA_ERROR || 'mediaError';
  const type = String(data?.type || '');
  const details = String(data?.details || '');
  return type === mediaType || /buffer|media|remux|demux/i.test(details);
}
