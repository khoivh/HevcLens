// DOM for a single grid cell: a canvas (libavcodec path), a <video> (native
// path), and a status/stats overlay. Only one of canvas/video is visible.

export class TileView {
  constructor({ document, index }) {
    this.index = index;
    this.logLines = [];

    this.root = document.createElement('div');
    this.root.className = 'tile';

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'tile-surface';

    // Keep the libavcodec canvas context-free: transferControlToOffscreen()
    // throws once getContext() has ever been called on the element.
    this.nativeCanvas = document.createElement('canvas');
    this.nativeCanvas.className = 'tile-surface';
    this.nativeCanvas.hidden = true;
    this.context2d = this.nativeCanvas.getContext('2d');

    this.video = document.createElement('video');
    this.video.className = 'tile-surface';
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.preload = 'auto';
    this.video.disablePictureInPicture = true;
    this.video.disableRemotePlayback = true;
    this.video.hidden = true;

    this.badge = document.createElement('div');
    this.badge.className = 'tile-badge';
    this.badge.textContent = 'CAM ' + (index + 1);

    this.engineBadge = document.createElement('span');
    this.engineBadge.className = 'tile-engine';

    this.status = document.createElement('div');
    this.status.className = 'tile-status';

    this.statsLine = document.createElement('div');
    this.statsLine.className = 'tile-stats';

    this.badge.appendChild(this.engineBadge);
    this.root.append(
      this.canvas,
      this.nativeCanvas,
      this.video,
      this.badge,
      this.status,
      this.statsLine,
    );
    this.setState('idle', 'Trống');
  }

  setZoomable(zoomable) {
    this.root.classList.toggle('zoomable', zoomable);
    this.root.title = zoomable ? 'Nhấp đúp để phóng to (luồng chính)' : '';
  }

  showCanvas() {
    this.canvas.hidden = false;
    this.nativeCanvas.hidden = true;
    this.video.hidden = true;
    this.video.classList.remove('tile-video-decoder');
  }

  showVideo() {
    this.canvas.hidden = true;
    this.nativeCanvas.hidden = true;
    this.video.hidden = false;
    this.video.classList.remove('tile-video-decoder');
  }

  showCanvasWithDecodeVideo() {
    this.canvas.hidden = true;
    this.nativeCanvas.hidden = false;
    this.video.hidden = false;
    this.video.classList.add('tile-video-decoder');
  }

  setState(state, text) {
    this.root.dataset.state = state;
    this.status.textContent = text;
    this.status.hidden = state === 'ok';
  }

  setEngine(engine) {
    this.engineBadge.textContent = engine === 'native' ? 'NATIVE' : 'WASM';
    this.engineBadge.dataset.engine = engine;
  }

  setCodec(codec) {
    this.badge.title = codec;
  }

  setStats(stats) {
    if (!stats.resolution) {
      this.statsLine.textContent = '';
      return;
    }
    const parts = [stats.resolution, stats.fps + ' fps'];
    if (stats.decodeMs) parts.push(stats.decodeMs + 'ms');
    if (stats.dropped) parts.push('drop ' + stats.dropped);
    this.statsLine.textContent = parts.join(' · ');
  }

  log(message) {
    this.logLines.push(message);
    if (this.logLines.length > 40) this.logLines.shift();
    if (/^Lỗi|error|failed|invalid/i.test(message)) {
      this.setState('error', message);
    }
  }
}
