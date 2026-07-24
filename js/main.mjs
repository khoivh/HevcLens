import { VIEWER_CONFIG } from './config.mjs?v=viewer-20260716-1';
import { FfmpegDecoder } from './ffmpeg-decoder.mjs?v=viewer-20260716-1';
import { NativeMediaPlayer } from './native-media-player.mjs?v=viewer-20260716-1';
import { ViewerUI } from './ui.mjs?v=viewer-20260716-1';
import { ViewerApp } from './viewer-app.mjs?v=viewer-20260716-1';
import { WebRtcPlayer } from './webrtc-player.mjs?v=viewer-20260724-1';

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function requireDependency(value, ui, message, status) {
  if (value !== undefined) return value;
  ui.log(message, 'error');
  ui.setStatus(status, 'error');
  return null;
}

window.addEventListener('load', () => {
  const ui = new ViewerUI(document);
  window.addEventListener('error', event => {
    ui.log('JS error: ' + event.message, 'error');
  });

  const utils = requireDependency(
    globalThis.H265ViewerUtils,
    ui,
    'h265-viewer-utils.js không load được',
    'Không load được viewer utils',
  );
  const webgl = requireDependency(
    globalThis.H265YuvWebGL,
    ui,
    'h265-yuv-webgl.js không load được',
    'Không load được WebGL renderer',
  );
  const ffmpegWasm = requireDependency(
    globalThis.FFmpegWASM,
    ui,
    'ffmpeg.js không load được — kiểm tra /static/ffmpeg/ffmpeg.js',
    'Không load được ffmpeg.js',
  );
  if (!ffmpegWasm) ui.setWasmMissing();
  if (!utils || !webgl || !ffmpegWasm) return;

  let renderer;
  try {
    renderer = new webgl.YuvWebGLRenderer(ui.canvas);
  } catch (error) {
    ui.log('Lỗi WebGL: ' + error.message, 'error');
    ui.setStatus('Không khởi tạo được WebGL', 'error');
    return;
  }

  const decoder = new FfmpegDecoder({
    FFmpegClass: ffmpegWasm.FFmpeg,
    utils,
    frameSize: webgl.yuv420FrameSize,
    config: VIEWER_CONFIG,
    log: (message, level) => ui.log(message, level),
    origin: window.location.origin,
  });
  const app = new ViewerApp({
    ui,
    decoder,
    renderer,
    nativePlayer: new NativeMediaPlayer({
      video: ui.nativeVideo,
      HlsClass: globalThis.Hls,
      hlsConfig: VIEWER_CONFIG.hlsConfig,
    }),
    webRtcPlayer: new WebRtcPlayer({
      video: ui.nativeVideo,
      fetchImpl: window.fetch.bind(window),
      RTCPeerConnectionClass: globalThis.RTCPeerConnection,
      RTCSessionDescriptionClass: globalThis.RTCSessionDescription,
      connectTimeoutMs: VIEWER_CONFIG.webRtcConnectTimeoutMs,
    }),
    utils,
    config: VIEWER_CONFIG,
    fetchImpl: window.fetch.bind(window),
    sleep,
  });

  ui.bindLoad(url => app.load(url));
  ui.bindStop(() => app.stop());
  ui.bindPlayPause(() => app.togglePlayPause());
  ui.bindSeek(value => app.seek(value));

  app.initialize().catch(error => {
    ui.log('Lỗi init ffmpeg.wasm: ' + error.message, 'error');
    ui.setStatus('Lỗi load wasm', 'error');
    ui.setWasmError();
  });
});
