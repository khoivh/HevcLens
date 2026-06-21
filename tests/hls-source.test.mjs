import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMasterPlaylist,
  parseMediaPlaylist,
  segmentKey,
} from '../js/hls-source.mjs';

test('resolves the first media playlist from an HLS master playlist', () => {
  const playlist = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nvideo/main.m3u8\n';

  assert.equal(
    parseMasterPlaylist(playlist, 'http://camera/live/index.m3u8'),
    'http://camera/live/video/main.m3u8',
  );
});

test('preserves the original string-concatenation behavior for relative paths', () => {
  const playlist = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n../video.m3u8\n';

  assert.equal(
    parseMasterPlaylist(playlist, 'http://camera/live/index.m3u8'),
    'http://camera/live/../video.m3u8',
  );
});

test('preserves direct media playlist URLs', () => {
  assert.equal(
    parseMasterPlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:2', 'http://camera/live.m3u8'),
    null,
  );
});

test('parses fMP4 init and skips HLS gap segments', () => {
  const playlist = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:2,',
    'one.m4s',
    '#EXT-X-GAP',
    '#EXTINF:2,',
    'missing.m4s',
    '#EXTINF:2,',
    'three.m4s',
  ].join('\n');

  assert.deepEqual(parseMediaPlaylist(playlist, 'http://camera/live/'), {
    initUrl: 'http://camera/live/init.mp4',
    segments: [
      'http://camera/live/one.m4s',
      'http://camera/live/three.m4s',
    ],
  });
});

test('uses path without query as live segment identity', () => {
  assert.equal(segmentKey('http://camera/seg.m4s?t=2'), 'http://camera/seg.m4s');
});
