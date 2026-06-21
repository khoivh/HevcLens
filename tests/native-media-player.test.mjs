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

  static isSupported() {
    return true;
  }

  constructor() {
    this.listeners = new Map();
    this.destroyed = false;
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

  destroy() {
    this.destroyed = true;
  }
}

test('plays direct media, seeks, and clears the element on stop', async () => {
  const video = new FakeVideo();
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });
  const started = player.playDirect('https://camera/video.mp4');

  assert.equal(video.src, 'https://camera/video.mp4');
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
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });
  const started = player.playHls('https://camera/live.m3u8', 'hlsjs');

  FakeHls.instance.emit(FakeHls.Events.MEDIA_ATTACHED);
  assert.equal(FakeHls.instance.url, 'https://camera/live.m3u8');
  FakeHls.instance.emit(FakeHls.Events.MANIFEST_PARSED);
  await started;
  assert.equal(video.playCount, 1);

  const hls = FakeHls.instance;
  player.stop();
  assert.equal(hls.destroyed, true);
});

test('rejects a fatal hls.js startup error', async () => {
  const video = new FakeVideo();
  const player = new NativeMediaPlayer({ video, HlsClass: FakeHls });
  const started = player.playHls('https://camera/live.m3u8', 'hlsjs');

  FakeHls.instance.emit(FakeHls.Events.ERROR, {
    fatal: true,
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
    details: 'bufferStalledError',
  });

  assert.match(player.getError().message, /bufferStalledError/);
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
