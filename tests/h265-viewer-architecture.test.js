const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = relativePath => fs.readFileSync(path.join(root, relativePath), 'utf8');

test('HTML loads compatibility libraries and one application module', () => {
  const html = read('h265-camera-viewer.html');

  assert.match(html, /<script src="\/h265-viewer-utils\.js\?v=20260621-4"><\/script>/);
  assert.match(html, /<script src="\/static\/hls\/hls\.min\.js"><\/script>/);
  assert.match(html, /<script type="module" src="\/js\/main\.mjs\?v=viewer-20260729-no-drop-1"><\/script>/);
  assert.equal(html.includes('/static/ffmpeg/ffmpeg.js'), false);
  assert.match(html, /<video id="nativeVideo"/);
  assert.match(html, /H264\/HEVC Camera Viewer/);
  assert.equal(html.includes('async function runLiveLoop'), false);
});

test('vendors hls.js and its license locally', () => {
  assert.equal(fs.statSync(path.join(root, 'static/hls/hls.min.js')).size > 500000, true);
  assert.match(read('static/hls/LICENSE'), /Apache License/);
});

test('vendors the incremental libavcodec HEVC WASM decoder and worker', () => {
  assert.equal(
    fs.statSync(path.join(root, 'static/libavcodec/libavcodec.wasm')).size > 700000,
    true,
  );
  assert.match(read('static/libavcodec/LICENSE'), /GNU LESSER GENERAL PUBLIC LICENSE/);
  const decodeWorker = read('static/hevc-stream/hevc-stream-worker.js');
  const renderWorker = read('static/hevc-stream/hevc-render-worker.js');
  assert.match(decodeWorker, /libavcodec/);
  assert.match(decodeWorker, /hevc-render-worker/);
  assert.match(renderWorker, /setTimeout\(/);
  assert.match(renderWorker, /INTERVAL_MS = 40/);
  assert.equal(renderWorker.includes('queue.shift());\n      queue.push'), false);
  assert.equal(decodeWorker.includes('CAPTURE_INTERVAL_MS'), false);
  assert.match(read('js/streaming-hevc-decoder.mjs'), /feedAvcc/);
});

test('switches between native video and canvas output', () => {
  const ui = read('js/ui.mjs');

  assert.match(ui, /showNativeOutput\(\)/);
  assert.match(ui, /showCanvasOutput\(\)/);
});

test('keeps playback constants unchanged in one config module', () => {
  const config = read('js/config.mjs');

  assert.match(config, /targetFps:\s*25/);
  assert.match(config, /maxQueueSegments:\s*1/);
  assert.match(config, /hlsConfig:\s*HLS_CONFIG/);
  assert.match(config, /mp4RangeBytes:\s*1 \* 1024 \* 1024/);
  assert.match(config, /mp4SegmentSeconds:\s*1/);
  assert.equal(config.includes('ffmpegCorePath'), false);
});

test('passes hls.js tuning into the single native player', () => {
  const main = read('js/main.mjs');

  assert.match(main, /hlsConfig:\s*VIEWER_CONFIG\.hlsConfig/);
});

test('keeps WHEP signaling in a dedicated WebRTC player', () => {
  const main = read('js/main.mjs');
  const app = read('js/viewer-app.mjs');
  const webrtc = read('js/webrtc-player.mjs');

  assert.match(main, /new WebRtcPlayer/);
  assert.match(app, /runWebRtcPlayback/);
  assert.match(webrtc, /application\/sdp/);
  assert.match(webrtc, /addTransceiver\('video'/);
  assert.match(webrtc, /method:\s*'DELETE'/);
});

test('single viewer has no ffmpeg.wasm runtime dependency', () => {
  const main = read('js/main.mjs');
  const app = read('js/viewer-app.mjs');
  const html = read('h265-camera-viewer.html');

  assert.equal(main.includes('FfmpegDecoder'), false);
  assert.equal(main.includes('FFmpegWASM'), false);
  assert.equal(app.includes('ffmpeg.exec'), false);
  assert.equal(html.includes('ffmpeg-core.wasm'), false);
});

test('grid viewer uses libavcodec without ffmpeg.wasm assets', () => {
  const html = read('h265-grid-viewer.html');
  const main = read('js/grid/main-grid.mjs');

  assert.equal(html.includes('static/ffmpeg'), false);
  assert.equal(main.includes('FfmpegDecoder'), false);
  assert.match(main, /StreamingHevcDecoder/);
  assert.match(main, /static\/libavcodec-grid\/libavcodec\.wasm/);
  assert.equal(
    fs.existsSync(path.join(root, 'static/libavcodec-grid/libavcodec.worker.js')),
    true,
  );
  assert.equal(fs.existsSync(path.join(root, 'static/ffmpeg-st/ffmpeg-core.wasm')), false);
  assert.match(read('js/config.mjs'), /nativeRenderMode:\s*'video'/);
  assert.match(read('js/config.mjs'), /maxBufferLength:\s*4/);
  assert.match(read('js/config.mjs'), /maxMaxBufferLength:\s*8/);
  assert.match(read('js/config.mjs'), /startStaggerMs:\s*80/);
  assert.match(read('js/config.mjs'), /capLevelToPlayerSize:\s*true/);
  const gridRuntime = read('static/libavcodec-grid/libavcodec.js');
  assert.match(gridRuntime, /INITIAL_MEMORY=(?:Module\["INITIAL_MEMORY"\]\|\|)?67108864/);
  assert.match(gridRuntime, /pthreadPoolSize=Module\["pthreadPoolSize"\]\|\|1/);
});

test('keeps HLS and direct MP4 producers separate', () => {
  const hls = read('js/hls-source.mjs');
  const mp4 = read('js/mp4-source.mjs');
  const config = read('js/config.mjs');

  assert.match(hls, /export class HlsSource/);
  assert.match(mp4, /export class Mp4Source/);
  assert.match(mp4, /rapAlignement:\s*false/);
  assert.match(mp4, /mp4box\.seek\(startSeconds, true\)/);
  assert.match(config, /\/static\/mp4box\/mp4box\.all\.js\?v=2\.3\.0/);
});

test('wires a custom play/pause control with live vs playback behavior', () => {
  const html = read('h265-camera-viewer.html');
  const ui = read('js/ui.mjs');
  const main = read('js/main.mjs');
  const app = read('js/viewer-app.mjs');
  const native = read('js/native-media-player.mjs');

  // Native controls stay off; the app supplies its own play/pause.
  assert.match(html, /<video id="nativeVideo" playsinline muted autoplay>/);
  assert.match(html, /id="playPauseBtn"/);
  assert.match(ui, /bindPlayPause/);
  assert.match(ui, /setPlayPauseState/);
  assert.match(main, /app\.togglePlayPause\(\)/);

  // Live resume jumps to the newest frame; native live seeks to the live edge.
  assert.match(app, /togglePlayPause/);
  assert.match(app, /isLiveSource/);
  assert.match(native, /seekToLiveEdge/);
  assert.match(native, /resume\(toLiveEdge = false\)/);
});

test('keeps MP4-only seek and source routing in the application', () => {
  const html = read('h265-camera-viewer.html');
  const app = read('js/viewer-app.mjs');

  assert.match(html, /id="seekInput"/);
  assert.match(html, /id="seekBtn"/);
  assert.match(app, /detectSourceType/);
  assert.match(app, /parseSeekSeconds/);
  assert.match(app, /sourceType === 'mp4'/);
});
