import { VIEWER_CONFIG } from './config.mjs?v=viewer-20260716-1';
import { NativeMediaPlayer } from './native-media-player.mjs?v=viewer-20260724-libavcodec-3';
import { ViewerUI } from './ui.mjs?v=viewer-20260716-1';
import { ViewerApp } from './viewer-app.mjs?v=viewer-20260724-libavcodec-6';
import { WebRtcPlayer } from './webrtc-player.mjs?v=viewer-20260724-1';
import { MoqPlayer } from './moq-player.mjs?v=viewer-20260724-libavcodec-3';
import { StreamingHevcDecoder } from './streaming-hevc-decoder.mjs?v=viewer-20260724-libavcodec-3';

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
  if (!utils) return;
  let moqPlayer = null;
  const streamingHevcDecoder = new StreamingHevcDecoder({
    WorkerClass: globalThis.Worker,
    canvas: ui.streamCanvas,
    workerUrl: '/static/hevc-stream/hevc-stream-worker.js?v=libavcodec-5.1.4-8t-simd-1',
    wasmBinaryUrl:
      window.location.origin +
      '/static/libavcodec/libavcodec.wasm?v=5.1.4-8t-simd-1',
    onFrame: () => {},
    onError: error => {
      ui.showCanvasOutput();
      moqPlayer?.handleStreamingError(error);
    },
  });
  const decoder = streamingHevcDecoder;
  moqPlayer = new MoqPlayer({
    canvas: ui.moqCanvas,
    decoder: null,
    renderer: null,
    fetchImpl: window.fetch.bind(window),
    WebTransportClass: globalThis.WebTransport,
    VideoDecoderClass: globalThis.VideoDecoder,
    streamingHevcDecoder,
    sleep,
    targetFps: VIEWER_CONFIG.targetFps,
    log: (message, level) => ui.log(message, level),
  });

  const app = new ViewerApp({
    ui,
    decoder,
    renderer: null,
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
    moqPlayer,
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
    ui.log('Lỗi init libavcodec WASM: ' + error.message, 'error');
    ui.setStatus('Lỗi load wasm', 'error');
    ui.setWasmError();
  });
});
