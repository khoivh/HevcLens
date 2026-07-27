import test from 'node:test';
import assert from 'node:assert/strict';
import {
  selectHlsPlaybackEngine,
  selectMp4PlaybackEngine,
} from '../js/playback-routing.mjs';

test('routes AVC MP4 to native playback', () => {
  assert.equal(selectMp4PlaybackEngine('avc1.640028'), 'native');
  assert.equal(selectMp4PlaybackEngine('avc3.4d401f'), 'native');
});

test('keeps HEVC MP4 on the libavcodec pipeline', () => {
  assert.equal(selectMp4PlaybackEngine('hvc1.1.6.L120'), 'libavcodec');
  assert.equal(selectMp4PlaybackEngine('hev1.1.6.L120'), 'libavcodec');
});

test('rejects unsupported MP4 codecs', () => {
  assert.equal(selectMp4PlaybackEngine('vp09.00.40.08'), 'unsupported');
  assert.equal(selectMp4PlaybackEngine(undefined), 'unsupported');
});

test('prefers hls.js, then native HLS, then libavcodec', () => {
  assert.equal(selectHlsPlaybackEngine({
    hlsJsSupported: true,
    nativeHlsSupported: true,
  }), 'hlsjs');
  assert.equal(selectHlsPlaybackEngine({
    hlsJsSupported: true,
    nativeHlsSupported: false,
  }), 'hlsjs');
  assert.equal(selectHlsPlaybackEngine({
    hlsJsSupported: false,
    nativeHlsSupported: true,
  }), 'native');
  assert.equal(selectHlsPlaybackEngine({
    hlsJsSupported: false,
    nativeHlsSupported: false,
  }), 'libavcodec');
});
