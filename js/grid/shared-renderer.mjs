// One WebGL context shared by every tile.
//
// Browsers silently reclaim the oldest WebGL context once a page holds too many
// (measured: the first context is already dead by the 40th `getContext`, with no
// `webglcontextlost` event). Sixteen tiles each owning a context would therefore
// blank out the earliest tiles. Instead a single offscreen WebGL canvas does the
// YUV→RGB conversion and each tile blits the result into its own 2D canvas,
// which carries no such limit.
//
// The tile canvas is sized to how large the tile actually renders on screen, not
// to the source resolution. A 640x360 stream in a ~370px-wide cell would
// otherwise rasterise and blit ~3x the pixels the display can show — and a
// 1080p main stream far more than that.

// Below this, rounding the backing store to the CSS box costs more quality than
// it saves work.
const MIN_TILE_WIDTH = 160;

export class SharedYuvRenderer {
  constructor({
    YuvWebGLRenderer,
    document,
    devicePixelRatio = 1,
    maxDevicePixelRatio = devicePixelRatio,
  }) {
    this.offscreen = document.createElement('canvas');
    this.renderer = new YuvWebGLRenderer(this.offscreen);
    this.devicePixelRatio = Math.min(devicePixelRatio, maxDevicePixelRatio);
  }

  // Converts one YUV420p frame and blits it into the tile's 2D context, scaled
  // to the tile's on-screen size.
  drawTo(context2d, yuv, width, height, frameIndex) {
    this.renderer.renderFrame(yuv, width, height, frameIndex);

    const canvas = context2d.canvas;
    const target = this.targetSize(canvas, width, height);
    if (canvas.width !== target.width || canvas.height !== target.height) {
      canvas.width = target.width;
      canvas.height = target.height;
    }

    context2d.drawImage(
      this.offscreen,
      0, 0, width, height,
      0, 0, target.width, target.height,
    );
  }

  drawVideoTo(context2d, video) {
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) return false;

    const canvas = context2d.canvas;
    const target = this.targetSize(canvas, width, height);
    if (canvas.width !== target.width || canvas.height !== target.height) {
      canvas.width = target.width;
      canvas.height = target.height;
    }

    context2d.drawImage(
      video,
      0, 0, width, height,
      0, 0, target.width, target.height,
    );
    return true;
  }

  // The CSS box, in device pixels — capped at the source size so we never
  // upscale into a bigger buffer than the decoder produced.
  targetSize(canvas, sourceWidth, sourceHeight) {
    const cssWidth = canvas.clientWidth;
    if (!cssWidth || cssWidth * this.devicePixelRatio < MIN_TILE_WIDTH) {
      return { width: sourceWidth, height: sourceHeight };
    }

    const scale = Math.min(
      1,
      (cssWidth * this.devicePixelRatio) / sourceWidth,
    );
    return {
      width: Math.max(2, Math.round(sourceWidth * scale)),
      height: Math.max(2, Math.round(sourceHeight * scale)),
    };
  }
}
