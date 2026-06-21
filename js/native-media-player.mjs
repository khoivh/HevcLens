const HLS_MIME_TYPE = 'application/vnd.apple.mpegurl';

export class NativeMediaPlayer {
  constructor({ video, HlsClass }) {
    this.video = video;
    this.HlsClass = HlsClass;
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

    await new Promise((resolve, reject) => {
      this.pendingReject = reject;
      const onReady = async () => {
        this.clearMediaListeners();
        this.addMediaListener('error', () => {
          this.playbackError = new Error('Trình duyệt không phát được nguồn media');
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
        this.playbackError = new Error('Trình duyệt không phát được nguồn media');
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

  async playHls(url, engine) {
    if (engine === 'native') return this.playDirect(url);
    if (engine !== 'hlsjs' || !this.supportsHlsJs()) {
      throw new Error('Trình duyệt không hỗ trợ HLS native hoặc hls.js');
    }

    this.stop();
    this.playbackError = null;
    const hls = new this.HlsClass();
    this.hls = hls;

    await new Promise((resolve, reject) => {
      this.pendingReject = reject;
      hls.on(this.HlsClass.Events.MEDIA_ATTACHED, () => hls.loadSource(url));
      hls.on(this.HlsClass.Events.MANIFEST_PARSED, async () => {
        try {
          await this.video.play();
          this.pendingReject = null;
          resolve();
        } catch (error) {
          this.pendingReject = null;
          reject(error);
        }
      });
      hls.on(this.HlsClass.Events.ERROR, (event, data) => {
        if (!data?.fatal) return;
        const message = data.details || data.type || 'lỗi HLS không xác định';
        this.playbackError = new Error('hls.js: ' + message);
        this.pendingReject = null;
        this.stop();
        reject(this.playbackError);
      });
      hls.attachMedia(this.video);
    });
  }

  seek(seconds) {
    this.video.currentTime = seconds;
  }

  isEnded() {
    return this.video.ended;
  }

  getError() {
    return this.playbackError;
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
