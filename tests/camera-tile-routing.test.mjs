import assert from 'node:assert/strict';
import test from 'node:test';

import { CameraTile } from '../js/grid/camera-tile.mjs';

// A tile that records which playback path it took, without touching the network.
function createTile({
  sourceType,
  mp4Codec,
  hlsJsSupported = true,
  nativeHlsSupported = false,
  fetchImpl = async () => { throw new Error('fetch không được gọi trong test'); },
}) {
  const calls = [];

  const tile = new CameraTile({
    index: 0,
    view: {
      video: {},
      context2d: {},
      setState: () => {},
      setEngine: () => {},
      setCodec: () => {},
      setStats: () => {},
      showVideo: () => {},
      showCanvas: () => {},
      log: () => {},
    },
    renderer: { drawTo: () => {} },
    nativePlayer: {
      supportsHlsJs: () => hlsJsSupported,
      supportsNativeHls: () => nativeHlsSupported,
      stop: () => {},
      isEnded: () => true,
      getError: () => null,
    },
    utils: {
      detectSourceType: () => sourceType,
      hasExplicitMediaExtension: url => /\.(?:mp4|m3u8)$/i.test(new URL(url).pathname),
      sourceTypeFromContentType: contentType =>
        String(contentType || '').toLowerCase().includes('mp4') ? 'mp4' : null,
    },
    config: { targetFps: 25 },
    fetchImpl,
    sleep: async () => {},
  });

  // Stub the two playback paths so the test observes routing, not playback.
  tile.runNative = async (type, url) => {
    calls.push({ path: 'native', engine: tile.engine, type, url });
  };
  tile.runLibavcodec = async (type, url) => {
    calls.push({ path: 'libavcodec', engine: tile.engine, type, url });
  };
  // MP4 routing probes the codec; HLS routing warms up the playlist first.
  tile.createSource = sourceType === 'mp4'
    ? () => ({ probeCodec: async () => mp4Codec })
    : () => ({ resolveMediaPlaylist: async url => url });

  return { tile, calls };
}

test('extensionless replay URL is probed and routed as MP4', async () => {
  const fetchCalls = [];
  const { tile, calls } = createTile({
    sourceType: 'hls',
    mp4Codec: 'hvc1.1.6.L120.90',
    fetchImpl: async (url, options) => {
      fetchCalls.push({ url, options });
      return { headers: new Headers({ 'Content-Type': 'video/mp4' }) };
    },
  });
  tile.createSource = () => ({
    probeCodec: async () => 'hvc1.1.6.L120.90',
  });

  const url = 'https://192.168.105.18/gateway/events/id/replay';
  await tile.start(url);

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].options.headers.Range, 'bytes=0-0');
  assert.deepEqual(calls[0], {
    path: 'libavcodec',
    engine: 'libavcodec',
    type: 'mp4',
    url,
  });
});

test('HLS with hls.js support takes the browser path, not libavcodec', async () => {
  // Regression: selectHlsPlaybackEngine returns 'hlsjs', not 'native'. Routing
  // on `engine === 'native'` sent every HLS camera straight to libavcodec, which
  // then fetched the playlist itself and failed on cross-origin cameras.
  const { tile, calls } = createTile({
    sourceType: 'hls',
    hlsJsSupported: true,
    nativeHlsSupported: false,
  });

  await tile.start('http://camera/index.m3u8');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, 'native');
  assert.equal(calls[0].engine, 'hlsjs');
});

test('MediaMTX MoQ URL takes the WebTransport path instead of HLS fetch', async () => {
  const { tile, calls } = createTile({
    sourceType: 'hls',
    hlsJsSupported: true,
  });
  tile.runMoq = async url => {
    calls.push({ path: 'moq', url });
  };
  const url = 'https://camera.local:8892/live/';

  await tile.start(url);

  assert.deepEqual(calls, [{ path: 'moq', url }]);
});

test('HLS prefers hls.js over native HLS when both are available', async () => {
  const { tile, calls } = createTile({
    sourceType: 'hls',
    hlsJsSupported: true,
    nativeHlsSupported: true,
  });

  await tile.start('http://camera/index.m3u8');

  assert.equal(calls[0].path, 'native');
  assert.equal(calls[0].engine, 'hlsjs');
});

test('HLS uses libavcodec when the browser supports neither HLS engine', async () => {
  const { tile, calls } = createTile({
    sourceType: 'hls',
    hlsJsSupported: false,
    nativeHlsSupported: false,
  });

  await tile.start('http://camera/index.m3u8');

  assert.equal(calls[0].path, 'libavcodec');
  assert.equal(calls[0].engine, 'libavcodec');
});

test('grid config can force HLS cameras through libavcodec', async () => {
  const { tile, calls } = createTile({
    sourceType: 'hls',
    hlsJsSupported: true,
    nativeHlsSupported: true,
  });
  tile.config.hlsEngine = 'libavcodec';

  await tile.start('http://camera/index.m3u8');

  assert.equal(calls[0].path, 'libavcodec');
  assert.equal(calls[0].engine, 'libavcodec');
});

test('HLS falls back to libavcodec when native playback fails after startup', async () => {
  const calls = [];
  const tile = new CameraTile({
    index: 0,
    view: {
      video: {},
      context2d: {},
      setState: () => {},
      setEngine: engine => calls.push({ type: 'engine', engine }),
      setCodec: () => {},
      setStats: () => {},
      showVideo: () => calls.push({ type: 'surface', surface: 'video' }),
      showCanvas: () => calls.push({ type: 'surface', surface: 'canvas' }),
      log: message => calls.push({ type: 'log', message }),
    },
    renderer: { drawTo: () => {} },
    nativePlayer: {
      supportsHlsJs: () => true,
      supportsNativeHls: () => false,
      playHls: async () => {},
      stop: () => calls.push({ type: 'stop' }),
      isEnded: () => false,
      getError: () => new Error('bufferCodecError'),
    },
    utils: { detectSourceType: () => 'hls' },
    config: { targetFps: 25, hlsLibavcodecFallback: 'codec-error' },
    fetchImpl: async () => { throw new Error('fetch không được gọi trong test'); },
    sleep: async () => {},
  });
  tile.createSource = () => ({ resolveMediaPlaylist: async url => url });
  tile.runLibavcodec = async (type, url) => {
    calls.push({ type: 'libavcodec', sourceType: type, url });
  };

  await tile.start('http://camera/index.m3u8');

  assert.ok(calls.some(call => call.type === 'log' && /libavcodec/.test(call.message)));
  assert.deepEqual(calls.at(-1), {
    type: 'libavcodec',
    sourceType: 'hls',
    url: 'http://camera/index.m3u8',
  });
});

test('HLS native buffer errors surface instead of switching H264 to libavcodec', async () => {
  const states = [];
  const tile = new CameraTile({
    index: 0,
    view: {
      video: {},
      context2d: {},
      setState: (state, text) => states.push({ state, text }),
      setEngine: () => {},
      setCodec: () => {},
      setStats: () => {},
      showVideo: () => {},
      showCanvas: () => {},
      log: () => {},
    },
    renderer: { drawTo: () => {} },
    nativePlayer: {
      supportsHlsJs: () => true,
      supportsNativeHls: () => false,
      playHls: async () => {},
      stop: () => {},
      isEnded: () => false,
      getError: () => new Error('bufferStalledError'),
    },
    utils: { detectSourceType: () => 'hls' },
    config: { targetFps: 25, hlsLibavcodecFallback: 'codec-error' },
    fetchImpl: async () => { throw new Error('fetch không được gọi trong test'); },
    sleep: async () => {},
  });
  tile.createSource = () => ({ resolveMediaPlaylist: async url => url });
  let libavcodecCalled = false;
  tile.runLibavcodec = async () => {
    libavcodecCalled = true;
  };

  await tile.start('http://camera/index.m3u8');

  assert.equal(libavcodecCalled, false);
  assert.equal(states.at(-1).state, 'error');
  assert.match(states.at(-1).text, /bufferStalledError/);
});

test('HLS HEVC unsupported errors fall back to libavcodec in the grid', async () => {
  const calls = [];
  const tile = new CameraTile({
    index: 0,
    view: {
      video: {},
      context2d: {},
      setState: () => {},
      setEngine: () => {},
      setCodec: () => {},
      setStats: () => {},
      showVideo: () => {},
      showCanvas: () => {},
      log: message => calls.push({ type: 'log', message }),
    },
    renderer: { drawTo: () => {} },
    nativePlayer: {
      supportsHlsJs: () => true,
      supportsNativeHls: () => false,
      playHls: async () => {
        throw new Error('hls.js: unsupported hvc1 codec');
      },
      stop: () => {},
      isEnded: () => false,
      getError: () => null,
    },
    utils: { detectSourceType: () => 'hls' },
    config: { targetFps: 25, hlsLibavcodecFallback: 'codec-error' },
    fetchImpl: async () => { throw new Error('fetch không được gọi trong test'); },
    sleep: async () => {},
  });
  tile.createSource = () => ({ resolveMediaPlaylist: async url => url });
  tile.runLibavcodec = async (type, url) => {
    calls.push({ type: 'libavcodec', sourceType: type, url });
  };

  await tile.start('http://camera/index.m3u8');

  assert.deepEqual(calls.at(-1), {
    type: 'libavcodec',
    sourceType: 'hls',
    url: 'http://camera/index.m3u8',
  });
});

test('HLS aborts fall back to libavcodec unless the tile was stopped', async () => {
  const calls = [];
  const tile = new CameraTile({
    index: 0,
    view: {
      video: {},
      context2d: {},
      setState: (state, text) => calls.push({ type: 'state', state, text }),
      setEngine: () => {},
      setCodec: () => {},
      setStats: () => {},
      showVideo: () => {},
      showCanvas: () => {},
      log: message => calls.push({ type: 'log', message }),
    },
    renderer: { drawTo: () => {} },
    nativePlayer: {
      supportsHlsJs: () => true,
      supportsNativeHls: () => false,
      playHls: async () => {
        const error = new Error('Đã dừng phát media');
        error.name = 'AbortError';
        throw error;
      },
      stop: () => calls.push({ type: 'native-stop' }),
      isEnded: () => false,
      getError: () => null,
    },
    utils: { detectSourceType: () => 'hls' },
    config: { targetFps: 25, hlsLibavcodecFallback: 'codec-error' },
    fetchImpl: async () => { throw new Error('fetch không được gọi trong test'); },
    sleep: async () => {},
  });
  tile.createSource = () => ({ resolveMediaPlaylist: async url => url });
  tile.runLibavcodec = async (type, url) => {
    calls.push({ type: 'libavcodec', sourceType: type, url });
  };

  await tile.start('http://camera/index.m3u8');

  assert.equal(calls.some(call => call.text === 'Đã dừng'), false);
  assert.deepEqual(calls.at(-1), {
    type: 'libavcodec',
    sourceType: 'hls',
    url: 'http://camera/index.m3u8',
  });
});

test('H264 MP4 takes the native path', async () => {
  const { tile, calls } = createTile({ sourceType: 'mp4', mp4Codec: 'avc1.640028' });

  await tile.start('http://camera/cam.mp4');

  assert.equal(calls[0].path, 'native');
  assert.equal(calls[0].engine, 'native');
});

test('native H264 can render through canvas instead of a visible video layer', async () => {
  const calls = [];
  let frameCallback = null;
  const video = {
    videoWidth: 704,
    videoHeight: 576,
    ended: false,
    requestVideoFrameCallback: cb => {
      frameCallback = cb;
      return 1;
    },
    cancelVideoFrameCallback: id => calls.push({ type: 'cancel', id }),
    getVideoPlaybackQuality: () => ({
      droppedVideoFrames: 0,
    }),
  };
  const tile = new CameraTile({
    index: 0,
    view: {
      video,
      context2d: {},
      setState: () => {},
      setEngine: engine => calls.push({ type: 'engine', engine }),
      setCodec: () => {},
      setStats: stats => calls.push({ type: 'stats', fps: stats.fps }),
      showVideo: () => calls.push({ type: 'surface', surface: 'video' }),
      showCanvas: () => calls.push({ type: 'surface', surface: 'canvas' }),
      showCanvasWithDecodeVideo: () => calls.push({ type: 'surface', surface: 'canvas-video' }),
      log: () => {},
    },
    renderer: {
      drawVideoTo: () => {
        calls.push({ type: 'drawVideo' });
        return true;
      },
    },
    nativePlayer: {
      supportsHlsJs: () => false,
      supportsNativeHls: () => false,
      playDirect: async () => {},
      stop: () => calls.push({ type: 'stop' }),
      isEnded: () => video.ended,
      getError: () => null,
    },
    utils: { detectSourceType: () => 'mp4' },
    config: { targetFps: 25, nativeRenderMode: 'canvas' },
    fetchImpl: async () => {},
    sleep: async () => {
      if (frameCallback) frameCallback();
      video.ended = true;
    },
  });
  tile.createSource = () => ({ probeCodec: async () => 'avc1.640028' });

  await tile.start('http://camera/cam.mp4');

  assert.ok(calls.some(call => call.surface === 'canvas-video'));
  assert.ok(calls.some(call => call.type === 'drawVideo'));
  assert.ok(!calls.some(call => call.surface === 'video'));
});

test('HEVC MP4 takes the libavcodec path', async () => {
  const { tile, calls } = createTile({ sourceType: 'mp4', mp4Codec: 'hvc1.1.6.L120.90' });

  await tile.start('http://camera/cam.mp4');

  assert.equal(calls[0].path, 'libavcodec');
  assert.equal(calls[0].engine, 'libavcodec');
});

test('an unsupported MP4 codec surfaces an error instead of playing', async () => {
  const states = [];
  const { tile, calls } = createTile({ sourceType: 'mp4', mp4Codec: 'vp09.00.10.08' });
  tile.view.setState = (state, text) => states.push({ state, text });

  await tile.start('http://camera/cam.mp4');

  assert.equal(calls.length, 0);
  assert.equal(states.at(-1).state, 'error');
  assert.match(states.at(-1).text, /không hỗ trợ/i);
});
