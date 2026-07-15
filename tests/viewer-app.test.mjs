import test from 'node:test';
import assert from 'node:assert/strict';
import viewerUtils from '../h265-viewer-utils.js';
import { ViewerApp } from '../js/viewer-app.mjs';

function createUi() {
  return {
    logs: [],
    outputs: [],
    seekButton: { disabled: false },
    log(message, level) { this.logs.push({ message, level }); },
    setStatus() {},
    setReady() {},
    setPlaybackControls() {},
    hideOverlay() {},
    showNativeOutput() { this.outputs.push('native'); },
    showCanvasOutput() { this.outputs.push('canvas'); },
  };
}

function createApp({ source, nativePlayer }) {
  const ui = createUi();
  const app = new ViewerApp({
    ui,
    decoder: { load: async () => {}, latestDiagnostic: null },
    renderer: {},
    nativePlayer,
    utils: viewerUtils,
    config: { targetFps: 25, maxQueueSegments: 1 },
    fetchImpl: async () => {},
    sleep: async () => {},
    sourceFactory: () => source,
  });
  return { app, ui };
}

test('routes AVC MP4 to the native media player', async () => {
  const calls = [];
  const source = { probeCodec: async () => 'avc1.640028' };
  const nativePlayer = {
    playDirect: async url => calls.push(['direct', url]),
    isEnded: () => true,
    stop: () => calls.push(['stop']),
  };
  const { app, ui } = createApp({ source, nativePlayer });

  await app.run('https://camera/video.mp4', 0);

  assert.deepEqual(calls[0], ['direct', 'https://camera/video.mp4']);
  assert.equal(ui.outputs[0], 'native');
});

test('routes HLS through hls.js when supported', async () => {
  const calls = [];
  const source = {
    resolveMediaPlaylist: async url => {
      calls.push(['resolve', url]);
      return url;
    },
  };
  const nativePlayer = {
    supportsHlsJs: () => true,
    supportsNativeHls: () => false,
    playHls: async (url, engine) => calls.push(['play', url, engine]),
    isEnded: () => true,
    stop: () => {},
  };
  const { app } = createApp({ source, nativePlayer });

  await app.run('https://camera/live.m3u8', 0);

  assert.deepEqual(calls, [
    ['resolve', 'https://camera/live.m3u8'],
    ['play', 'https://camera/live.m3u8', 'hlsjs'],
  ]);
});

test('resolves a MediaMTX stream page before native HLS playback', async () => {
  const calls = [];
  const source = {
    resolveMediaPlaylist: async url => {
      calls.push(['resolve', url]);
      return url + '/index.m3u8';
    },
  };
  const nativePlayer = {
    supportsHlsJs: () => true,
    supportsNativeHls: () => false,
    playHls: async (url, engine) => calls.push(['play', url, engine]),
    isEnded: () => true,
    stop: () => {},
  };
  const { app } = createApp({ source, nativePlayer });

  await app.run('https://camera/mystream', 0);

  assert.deepEqual(calls, [
    ['resolve', 'https://camera/mystream'],
    ['play', 'https://camera/mystream/index.m3u8', 'hlsjs'],
  ]);
});

test('falls back once to the FFmpeg HLS source after native startup failure', async () => {
  let produceCount = 0;
  const source = {
    resolveMediaPlaylist: async url => url,
    produce: async (url, queue, stats) => {
      produceCount++;
      stats.completed = true;
    },
  };
  const nativePlayer = {
    supportsHlsJs: () => true,
    supportsNativeHls: () => false,
    playHls: async () => { throw new Error('manifestLoadError'); },
    stop() {},
  };
  const { app, ui } = createApp({ source, nativePlayer });

  await app.run('https://camera/live.m3u8', 0);

  assert.equal(produceCount, 1);
  assert.ok(ui.outputs.includes('canvas'));
  assert.ok(ui.logs.some(item => /fallback FFmpeg/.test(item.message)));
});
