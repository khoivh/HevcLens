import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasPlayableMediaPlaylist,
  HlsSource,
  codecFromPlaylist,
  isLikelyHlsPageUrl,
  normalizeHlsPlaylistUrl,
  parseMasterPlaylist,
  parseMediaPlaylist,
  segmentExtension,
  segmentKey,
} from '../js/hls-source.mjs';

test('reads AVC and HEVC codecs from HLS master playlists', () => {
  assert.equal(
    codecFromPlaylist('#EXT-X-STREAM-INF:CODECS="avc1.640028",BANDWIDTH=1'),
    'avc1.640028',
  );
  assert.equal(
    codecFromPlaylist('#EXT-X-STREAM-INF:CODECS="hvc1.1.6.L150.0",BANDWIDTH=1'),
    'hvc1.1.6.L150.0',
  );
});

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

test('normalizes MediaMTX stream page URLs to HLS playlists', () => {
  assert.equal(
    normalizeHlsPlaylistUrl('http://localhost:8888/mystream'),
    'http://localhost:8888/mystream/index.m3u8',
  );
  assert.equal(
    normalizeHlsPlaylistUrl('http://localhost:8888/mystream/?token=abc'),
    'http://localhost:8888/mystream/index.m3u8?token=abc',
  );
  assert.equal(
    normalizeHlsPlaylistUrl('/mystream'),
    '/mystream/index.m3u8',
  );
  assert.equal(
    normalizeHlsPlaylistUrl('mystream'),
    'mystream/index.m3u8',
  );
});

test('detects MediaMTX stream page URLs without treating playlists as pages', () => {
  assert.equal(isLikelyHlsPageUrl('http://localhost:8888/mystream'), true);
  assert.equal(isLikelyHlsPageUrl('/mystream'), true);
  assert.equal(isLikelyHlsPageUrl('http://localhost:8888/mystream/index.m3u8'), false);
  assert.equal(isLikelyHlsPageUrl('http://localhost:8888/archive/video.mp4'), false);
});

test('does not rewrite explicit playlist, MP4, or extension-like URLs', () => {
  assert.equal(
    normalizeHlsPlaylistUrl('http://localhost:8888/mystream/index.m3u8'),
    'http://localhost:8888/mystream/index.m3u8',
  );
  assert.equal(
    normalizeHlsPlaylistUrl('http://localhost:8888/archive/video.mp4'),
    'http://localhost:8888/archive/video.mp4',
  );
  assert.equal(
    normalizeHlsPlaylistUrl('http://localhost:8888/api/live.json'),
    'http://localhost:8888/api/live.json',
  );
});

test('waits until a MediaMTX playlist is a playable HLS playlist', async () => {
  const fetched = [];
  const source = new HlsSource({
    fetchImpl: async url => {
      fetched.push(url);
      return {
        ok: true,
        text: async () => fetched.length === 1
          ? '<html>not ready</html>'
          : '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg0.ts\n#EXTINF:2,\nseg1.ts\n',
      };
    },
    decoder: {},
    ui: { log: () => {} },
    config: {
      hlsPlaylistReadyRetries: 2,
      hlsPlaylistReadyRetryDelayMs: 1,
    },
    sleep: async () => {},
    isStopped: () => false,
  });

  assert.equal(
    await source.resolveMediaPlaylist('http://localhost:8888/mystream'),
    'http://localhost:8888/mystream/index.m3u8',
  );
  assert.deepEqual(fetched, [
    'http://localhost:8888/mystream/index.m3u8',
    'http://localhost:8888/mystream/index.m3u8',
  ]);
});

test('waits for media playlist segments behind a master playlist', async () => {
  const fetched = [];
  const source = new HlsSource({
    fetchImpl: async url => {
      fetched.push(url);
      return {
        ok: true,
        text: async () => {
          if (url.endsWith('/index.m3u8')) {
            return '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nmedia.m3u8\n';
          }
          return fetched.filter(item => item.endsWith('/media.m3u8')).length === 1
            ? '#EXTM3U\n#EXT-X-TARGETDURATION:2\n'
            : '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg0.ts\n#EXTINF:2,\nseg1.ts\n';
        },
      };
    },
    decoder: {},
    ui: { log: () => {} },
    config: {
      hlsPlaylistReadyRetries: 2,
      hlsPlaylistReadyRetryDelayMs: 1,
      hlsPlaylistReadyMinSegments: 2,
    },
    sleep: async () => {},
    isStopped: () => false,
  });

  assert.equal(
    await source.resolveMediaPlaylist('http://localhost:8888/mystream/index.m3u8'),
    'http://localhost:8888/mystream/media.m3u8',
  );
  assert.deepEqual(fetched, [
    'http://localhost:8888/mystream/index.m3u8',
    'http://localhost:8888/mystream/media.m3u8',
    'http://localhost:8888/mystream/index.m3u8',
    'http://localhost:8888/mystream/media.m3u8',
  ]);
});

test('detects whether a media playlist has playable segments', () => {
  assert.equal(hasPlayableMediaPlaylist('<html></html>', 'http://cam/index.m3u8'), false);
  assert.equal(hasPlayableMediaPlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:2\n', 'http://cam/index.m3u8'), false);
  assert.equal(
    hasPlayableMediaPlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n', 'http://cam/index.m3u8'),
    true,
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

test('detects segment extension without query string', () => {
  assert.equal(segmentExtension('http://camera/live/seg001.ts?token=abc'), 'ts');
  assert.equal(segmentExtension('http://camera/live/seg001.m4s'), 'm4s');
  assert.equal(segmentExtension('http://camera/live/seg001'), 'ts');
});

test('decodes HLS segments directly when the playlist has no fMP4 init map', async () => {
  const calls = [];
  const source = new HlsSource({
    fetchImpl: async url => ({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    }),
    decoder: {
      decodeHlsSegment: async (bytes, index, extension) => {
        calls.push({ bytes: Array.from(bytes), index, extension });
        return {
          raw: new Uint8Array(6),
          sourceSize: { width: 2, height: 2 },
          frameCount: 1,
        };
      },
    },
    ui: { log: () => {} },
    config: { maxQueueSegments: 1 },
    sleep: async () => {},
    isStopped: () => false,
  });
  const queue = [];
  const stats = { droppedSegments: 0 };

  await source.decodeSegment('http://camera/live/seg001.ts?x=1', null, 7, queue, stats);

  assert.deepEqual(calls, [{ bytes: [1, 2, 3], index: 7, extension: 'ts' }]);
  assert.equal(queue.length, 1);
});

test('demuxes fMP4 HLS samples with MP4Box and feeds libavcodec incrementally', async () => {
  const fed = [];
  let appendCount = 0;
  const fakeMp4Box = {
    setExtractionOptions() {},
    start() {},
    releaseUsedSamples() {},
    appendBuffer() {
      appendCount++;
      if (appendCount === 1) {
        this.onReady({
          tracks: [{ id: 7, video: { width: 2, height: 2 }, codec: 'hvc1.1.6.L93' }],
        });
      } else {
        this.onSamples(7, null, [
          { number: 1, data: new Uint8Array([0, 0, 0, 1, 0x26]) },
        ]);
      }
    },
  };
  const source = new HlsSource({
    fetchImpl: async () => ({ ok: true }),
    decoder: {
      feedMp4SampleAsync: async value => {
        fed.push(Array.from(value.data));
        return true;
      },
    },
    ui: { log: () => {} },
    config: {
      targetFps: 25,
      mp4boxModuleUrl: '/mp4box.mjs',
    },
    sleep: async () => {},
    isStopped: () => false,
    loadMp4Box: async () => ({ createFile: () => fakeMp4Box }),
  });
  const stats = { renderedFrames: 0 };

  await source.decodeFmp4Segment(
    new Uint8Array([1, 2]),
    new Uint8Array([3, 4]),
    stats,
  );

  assert.deepEqual(fed, [[0, 0, 0, 1, 0x26]]);
  assert.equal(stats.renderedFrames, 1);
});
