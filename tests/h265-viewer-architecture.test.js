const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = relativePath => fs.readFileSync(path.join(root, relativePath), 'utf8');

test('HTML loads compatibility libraries and one application module', () => {
  const html = read('h265-camera-viewer.html');

  assert.match(html, /<script src="\/h265-viewer-utils\.js\?v=20260621-4"><\/script>/);
  assert.match(html, /<script src="\/h265-yuv-webgl\.js\?v=20260621-4"><\/script>/);
  assert.match(html, /<script src="\/static\/ffmpeg\/ffmpeg\.js"><\/script>/);
  assert.match(html, /<script src="\/static\/hls\/hls\.min\.js"><\/script>/);
  assert.match(html, /<script type="module" src="\/js\/main\.mjs\?v=viewer-20260724-1"><\/script>/);
  assert.match(html, /<video id="nativeVideo"/);
  assert.match(html, /H264\/HEVC Camera Viewer/);
  assert.equal(html.includes('async function runLiveLoop'), false);
});

test('vendors hls.js and its license locally', () => {
  assert.equal(fs.statSync(path.join(root, 'static/hls/hls.min.js')).size > 500000, true);
  assert.match(read('static/hls/LICENSE'), /Apache License/);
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
  assert.match(config, /maxFfmpegGops:\s*100/);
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

test('isolates FFmpeg lifecycle and both decode paths', () => {
  const decoder = read('js/ffmpeg-decoder.mjs');
  const config = read('js/config.mjs');
  const execCalls = decoder.match(/\.exec\(/g) || [];

  assert.equal(execCalls.length, 1);
  assert.match(config, /\/static\/ffmpeg-st\//);
  assert.match(decoder, /\.terminate\(\)/);
  assert.match(decoder, /buildDecodeArgs/);
  assert.match(decoder, /buildHevcDecodeArgs/);
  assert.match(decoder, /shouldRotateFfmpeg/);
  assert.match(decoder, /isFfmpegMemoryError/);
  assert.equal(decoder.includes('probeResolution'), false);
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
  assert.match(html, /<video id="nativeVideo" playsinline>/);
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
