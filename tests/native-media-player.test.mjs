import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeMediaPlayer } from '../js/native-media-player.mjs';

class FakeVideo {
  constructor() {
    this.listeners = new Map();
    this.src = '';
    this.currentTime = 0;
    this.paused = false;
    this.loadCount = 0;
    this.playCount = 0;
    this.ended = false;
  }

  addEventListener(event, listener) {
    const listeners = this.listeners.get(event) || [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
  }

  removeEventListener(event, listener) {
    this.listeners.set(
      event,
      (this.listeners.get(event) || []).filter(item => item !== listener),
    );
  }

  emit(event) {
    for (const listener of this.listeners.get(event) || []) listener();
  }

  canPlayType(type) {
    return type === 'application/vnd.apple.mpegurl' ? 'maybe' : '';
  }

  async play() {
    this.playCount++;
  }

  pause() {
    this.paused = true;
  }

  load() {
    this.loadCount++;
  }

  removeAttribute(name) {
    if (name === 'src') this.src = '';
  }
}

class FakeHls {
  static Events = {
    MEDIA_ATTACHED: 'mediaAttached',
    MANIFEST_PARSED: 'manifestParsed',
    ERROR: 'error',
  };

  static ErrorTypes = {
    NETWORK_ERROR: 'networkError',
    MEDIA_ERROR: 'mediaError',
  };

  static isSupported() {
    return true;
  }

  constructor(config = {}) {
    this.config = config;
    this.listeners = new Map();
    this.destroyed = false;
    this.startLoadCount = 0;
    this.recoverMediaErrorCount = 0;
    FakeHls.instance = this;
  }

  on(event, listener) {
    this.listeners.set(event, listener);
  }

  emit(event, data) {
    this.listeners.get(event)?.(event, data);
  }

  attachMedia(video) {
    this.video = video;
  }

  loadSource(url) {
    this.url = url;
  }

  startLoad() {
    this.startLoadCount++;
  }

  recoverMediaError() {
    this.recoverMediaErrorCount++;
  }

  destroy() {
    this.destroyed = true;
  }
}

test('plays direct media, seeks, and clears the element on stop', async () => {
  const video = new FakeVideo();
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });
  const started = player.playDirect('https://camera/video.mp4');

  assert.equal(video.src, 'https://camera/video.mp4');
  assert.equal(video.crossOrigin, 'anonymous');
  video.emit('loadedmetadata');
  await started;
  assert.equal(video.playCount, 1);

  player.seek(12.5);
  assert.equal(video.currentTime, 12.5);
  player.stop();
  assert.equal(video.paused, true);
  assert.equal(video.src, '');
  assert.equal(video.loadCount, 2);
});

test('rejects pending native startup when stopped', async () => {
  const video = new FakeVideo();
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });
  const started = player.playDirect('https://camera/video.mp4');

  player.stop();

  await assert.rejects(started, error => error.name === 'AbortError');
});

test('plays HLS through hls.js and destroys it on stop', async () => {
  const video = new FakeVideo();
  const hlsConfig = { enableWorker: true, maxBufferLength: 30 };
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls, hlsConfig });
  const started = player.playHls('https://camera/live.m3u8', 'hlsjs');

  FakeHls.instance.emit(FakeHls.Events.MEDIA_ATTACHED);
  assert.notEqual(FakeHls.instance.config, hlsConfig);
  assert.deepEqual(FakeHls.instance.config, hlsConfig);
  assert.equal(FakeHls.instance.url, 'https://camera/live.m3u8');
  FakeHls.instance.emit(FakeHls.Events.MANIFEST_PARSED);
  await started;
  assert.equal(video.playCount, 1);

  const hls = FakeHls.instance;
  player.stop();
  assert.equal(hls.destroyed, true);
});

test('moves URL credentials into the hls.js Authorization header', async () => {
  const video = new FakeVideo();
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });
  const started = player.playHls(
    'http://admin:1@camera:8888/live/index.m3u8',
    'hlsjs',
  );

  const headers = {};
  FakeHls.instance.config.xhrSetup({
    setRequestHeader(name, value) { headers[name] = value; },
  }, 'http://camera:8888/live/index.m3u8');
  FakeHls.instance.emit(FakeHls.Events.MEDIA_ATTACHED);

  assert.equal(FakeHls.instance.url, 'http://camera:8888/live/index.m3u8');
  assert.equal(headers.Authorization, 'Basic YWRtaW46MQ==');

  FakeHls.instance.emit(FakeHls.Events.MANIFEST_PARSED);
  await started;
});

test('passes a mutable hls.js config copy even when the app config is frozen', async () => {
  const video = new FakeVideo();
  const hlsConfig = Object.freeze({ enableWorker: true });
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls, hlsConfig });
  const started = player.playHls('https://camera/live.m3u8', 'hlsjs');

  FakeHls.instance.config.manifestLoadPolicy = { default: true };
  FakeHls.instance.emit(FakeHls.Events.MEDIA_ATTACHED);
  FakeHls.instance.emit(FakeHls.Events.MANIFEST_PARSED);
  await started;

  assert.deepEqual(hlsConfig, { enableWorker: true });
  assert.deepEqual(FakeHls.instance.config.manifestLoadPolicy, { default: true });
});

test('recovers a fatal hls.js network error during startup', async () => {
  const video = new FakeVideo();
  const player = new NativeMediaPlayer({
    video,
    HlsClass: FakeHls,
    hlsConfig: {
      startupRetryDelayMs: 1,
    },
  });
  const started = player.playHls('https://camera/live.m3u8', 'hlsjs');

  FakeHls.instance.emit(FakeHls.Events.MEDIA_ATTACHED);
  FakeHls.instance.emit(FakeHls.Events.ERROR, {
    fatal: true,
    type: FakeHls.ErrorTypes.NETWORK_ERROR,
    details: 'manifestLoadError',
  });

  assert.equal(FakeHls.instance.startLoadCount, 0);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(FakeHls.instance.startLoadCount, 1);

  FakeHls.instance.emit(FakeHls.Events.MANIFEST_PARSED);
  await started;
  assert.equal(video.playCount, 1);
});

test('rejects a repeated fatal hls.js startup error', async () => {
  const video = new FakeVideo();
  const player = new NativeMediaPlayer({
    video,
    HlsClass: FakeHls,
    hlsConfig: {
      startupNetworkRetries: 1,
      startupRetryDelayMs: 1,
    },
  });
  const started = player.playHls('https://camera/live.m3u8', 'hlsjs');

  FakeHls.instance.emit(FakeHls.Events.MEDIA_ATTACHED);
  FakeHls.instance.emit(FakeHls.Events.ERROR, {
    fatal: true,
    type: FakeHls.ErrorTypes.NETWORK_ERROR,
    details: 'manifestLoadError',
  });
  FakeHls.instance.emit(FakeHls.Events.ERROR, {
    fatal: true,
    type: FakeHls.ErrorTypes.NETWORK_ERROR,
    details: 'manifestLoadError',
  });

  await assert.rejects(started, /manifestLoadError/);
});

test('exposes a fatal hls.js error after startup', async () => {
  const video = new FakeVideo();
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });
  const started = player.playHls('https://camera/live.m3u8', 'hlsjs');

  FakeHls.instance.emit(FakeHls.Events.MEDIA_ATTACHED);
  FakeHls.instance.emit(FakeHls.Events.MANIFEST_PARSED);
  await started;
  FakeHls.instance.emit(FakeHls.Events.ERROR, {
    fatal: true,
    details: 'internalException',
  });

  assert.match(player.getError().message, /internalException/);
});

test('recovers a fatal hls.js network error after startup', async () => {
  const video = new FakeVideo();
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });
  const started = player.playHls('https://camera/live.m3u8', 'hlsjs');

  FakeHls.instance.emit(FakeHls.Events.MEDIA_ATTACHED);
  FakeHls.instance.emit(FakeHls.Events.MANIFEST_PARSED);
  await started;

  FakeHls.instance.emit(FakeHls.Events.ERROR, {
    fatal: true,
    type: FakeHls.ErrorTypes.NETWORK_ERROR,
    details: 'fragLoadError',
  });

  assert.equal(FakeHls.instance.startLoadCount, 1);
  assert.equal(player.getError(), null);
});

test('pauses without touching position, resumes playback in place for VOD', async () => {
  const video = new FakeVideo();
  video.currentTime = 8;
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });

  player.pause();
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 8);

  await player.resume(false);
  assert.equal(video.currentTime, 8);
  assert.equal(video.playCount, 1);
});

test('resume to live edge jumps to the newest seekable range', async () => {
  const video = new FakeVideo();
  video.currentTime = 2;
  video.seekable = { length: 1, end: () => 42 };
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });

  await player.resume(true);
  assert.equal(video.currentTime, 42);
  assert.equal(video.playCount, 1);
});

test('resume to live edge falls back to the buffered range', async () => {
  const video = new FakeVideo();
  video.currentTime = 2;
  video.seekable = { length: 0, end: () => 0 };
  video.buffered = { length: 1, end: () => 30 };
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });

  player.seekToLiveEdge();
  assert.equal(video.currentTime, 30);
});

test('reports hls.js and native HLS capabilities', () => {
  const player = new NativeMediaPlayer({
    video: new FakeVideo(),
    HlsClass: FakeHls,
  });

  assert.equal(player.supportsHlsJs(), true);
  assert.equal(player.supportsNativeHls(), true);
  assert.equal(player.isEnded(), false);
});
