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
    setPlayPauseState() {},
    hideOverlay() {},
    showNativeOutput() { this.outputs.push('native'); },
    showCanvasOutput() { this.outputs.push('canvas'); },
  };
}

function createApp({
  source,
  nativePlayer,
  config = {},
  now = () => performance.now(),
  fetchImpl = async () => {},
}) {
  const ui = createUi();
  const app = new ViewerApp({
    ui,
    decoder: { load: async () => {}, latestDiagnostic: null },
    renderer: {},
    nativePlayer,
    utils: viewerUtils,
    config: { targetFps: 25, maxQueueSegments: 1, ...config },
    fetchImpl,
    sleep: async () => {},
    sourceFactory: () => source,
    now,
  });
  return { app, ui };
}

test('resolveSourceType trusts an explicit .mp4/.m3u8 URL without probing', async () => {
  let probeCalls = 0;
  const fetchImpl = async () => { probeCalls++; return { headers: { get: () => 'video/mp4' } }; };
  const { app } = createApp({ source: {}, nativePlayer: {}, fetchImpl });

  assert.equal(await app.resolveSourceType('http://c/video.mp4'), 'mp4');
  assert.equal(await app.resolveSourceType('http://c/live/index.m3u8'), 'hls');
  assert.equal(probeCalls, 0, 'explicit extensions must not trigger a probe');
});

test('resolveSourceType probes an extensionless URL with a ranged GET (not HEAD)', async () => {
  const fetchImpl = async (url, options) => {
    assert.notEqual(options.method, 'HEAD', 'must not use HEAD');
    assert.equal(options.headers.Range, 'bytes=0-0');
    return { headers: { get: name => name === 'Content-Type' ? 'video/mp4' : null } };
  };
  const { app } = createApp({ source: {}, nativePlayer: {}, fetchImpl });

  assert.equal(
    await app.resolveSourceType('http://c/events/abc/replay?type=h264'),
    'mp4',
  );
});

test('resolveSourceType falls back to the URL guess when the probe fails', async () => {
  const fetchImpl = async () => { throw new Error('network down'); };
  const { app } = createApp({ source: {}, nativePlayer: {}, fetchImpl });

  // detectSourceType defaults an extensionless URL to hls; the failed probe
  // must not change that.
  assert.equal(await app.resolveSourceType('http://c/events/abc/replay'), 'hls');
});

test('recognizes a MediaMTX port 8889 URL as WebRTC without probing', async () => {
  let probeCalls = 0;
  const fetchImpl = async () => { probeCalls++; };
  const { app } = createApp({ source: {}, nativePlayer: {}, fetchImpl });

  assert.equal(
    await app.resolveSourceType('http://user:pass@camera:8889/live/'),
    'webrtc',
  );
  assert.equal(probeCalls, 0);
});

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

test('probes the codec once and reuses it across seeks of the same MP4', async () => {
  let probeCount = 0;
  const source = {
    probeCodec: async () => { probeCount++; return 'hvc1.1.6.L120'; },
    produce: async (url, queue, stats) => { stats.completed = true; },
  };
  const nativePlayer = { stop() {} };
  const { app } = createApp({ source, nativePlayer });

  // First open probes the codec.
  await app.run('https://camera/video.mp4', 0);
  assert.equal(probeCount, 1);

  // A seek restarts run() with the same file; the cached codec must be reused.
  await app.run('https://camera/video.mp4', 20);
  assert.equal(probeCount, 1, 'seek must not re-probe the codec');
});

test('re-probes the codec when a different file is loaded', async () => {
  let probeCount = 0;
  const source = {
    probeCodec: async () => { probeCount++; return 'hvc1.1.6.L120'; },
    produce: async (url, queue, stats) => { stats.completed = true; },
  };
  const nativePlayer = { stop() {} };
  const { app } = createApp({ source, nativePlayer });

  await app.run('https://camera/first.mp4', 0);
  assert.equal(probeCount, 1);

  // load() targets a possibly different file, so the cached codec is cleared.
  app.load('https://camera/second.mp4');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(probeCount, 2, 'a fresh load must re-probe');
});

test('routes HLS through hls.js when supported', async () => {
  const calls = [];
  const source = {
    resolveMediaPlaylist: async url => {
      calls.push(['resolve', url]);
      return url;
    },
    produce: async (url, queue, stats) => {
      calls.push(['produce', url]);
      stats.completed = true;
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

  // The media playlist is resolved once; the FFmpeg fallback reuses that
  // resolved URL instead of re-polling it, so first frame is not delayed.
  assert.deepEqual(calls, [
    ['resolve', 'https://camera/live.m3u8'],
    ['play', 'https://camera/live.m3u8', 'hlsjs'],
    ['produce', 'https://camera/live.m3u8'],
  ]);
});

test('resolves a MediaMTX stream page before native HLS playback', async () => {
  const calls = [];
  const source = {
    resolveMediaPlaylist: async url => {
      calls.push(['resolve', url]);
      return url.endsWith('.m3u8') ? url : url + '/index.m3u8';
    },
    produce: async (url, queue, stats) => {
      calls.push(['produce', url]);
      stats.completed = true;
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
    ['produce', 'https://camera/mystream/index.m3u8'],
  ]);
});

test('falls back once to libavcodec HLS after native startup failure', async () => {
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
  assert.ok(ui.logs.some(item => /fallback libavcodec/.test(item.message)));
});

test('togglePlayPause is a no-op when nothing is running', async () => {
  const nativePlayer = {
    pause: () => { throw new Error('must not pause'); },
    resume: () => { throw new Error('must not resume'); },
  };
  const { app } = createApp({ source: {}, nativePlayer });

  await app.togglePlayPause();
  assert.equal(app.state.paused, false);
});

test('native MP4 pause/resume keeps position (resume not to live edge)', async () => {
  const calls = [];
  const nativePlayer = {
    pause: () => calls.push('pause'),
    resume: toLiveEdge => { calls.push(['resume', toLiveEdge]); return Promise.resolve(); },
  };
  const { app } = createApp({ source: {}, nativePlayer });
  app.state.running = true;
  app.state.activeEngine = 'native';
  app.state.activeSourceType = 'mp4';

  await app.togglePlayPause();
  assert.equal(app.state.paused, true);
  await app.togglePlayPause();
  assert.equal(app.state.paused, false);

  assert.deepEqual(calls, ['pause', ['resume', false]]);
});

test('native HLS resume jumps to the live edge', async () => {
  const calls = [];
  const nativePlayer = {
    pause: () => calls.push('pause'),
    resume: toLiveEdge => { calls.push(['resume', toLiveEdge]); return Promise.resolve(); },
  };
  const { app } = createApp({ source: {}, nativePlayer });
  app.state.running = true;
  app.state.activeEngine = 'native';
  app.state.activeSourceType = 'hls';

  await app.togglePlayPause();
  await app.togglePlayPause();

  assert.deepEqual(calls, ['pause', ['resume', true]]);
});

test('falls back to libavcodec when native HLS produces no first frame', async () => {
  let produceCount = 0;
  let nowMs = 0;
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
    playHls: async () => {},
    isEnded: () => false,
    getError: () => null,
    getDecodedFrameCount: () => 0,
    stop() {},
  };
  const { app, ui } = createApp({
    source,
    nativePlayer,
    config: { hlsNativeFirstFrameTimeoutMs: 50 },
    now: () => nowMs,
  });
  app.sleep = async milliseconds => {
    nowMs += milliseconds;
  };

  await app.run('https://camera/live.m3u8', 0);

  assert.equal(produceCount, 1);
  assert.ok(ui.logs.some(item => /không có frame đầu tiên/.test(item.message)));
  assert.ok(ui.outputs.includes('canvas'));
});
