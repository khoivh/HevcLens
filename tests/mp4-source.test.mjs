import test from 'node:test';
import assert from 'node:assert/strict';
import { Mp4Source } from '../js/mp4-source.mjs';

function createSource(codec) {
  const mp4box = {
    appendBuffer() {
      this.onReady({
        tracks: [{ id: 1, codec, video: { width: 1920, height: 1080 } }],
      });
      return 1;
    },
  };
  const fetchImpl = async (url, options = {}) => {
    // Ranged GET used both for the size probe (bytes=0-0) and byte ranges.
    return {
      status: 206,
      headers: { get: name => name === 'Content-Range' ? 'bytes 0-0/1' : null },
      arrayBuffer: async () => new ArrayBuffer(1),
    };
  };

  return new Mp4Source({
    fetchImpl,
    decoder: {},
    ui: { log() {} },
    utils: {
      chooseNextRangeOffset: () => 1,
      parseContentRangeTotal: value => parseInt(String(value).split('/')[1], 10),
    },
    config: { mp4RangeBytes: 1, mp4boxModuleUrl: '/mp4box.js' },
    sleep: async () => {},
    isStopped: () => false,
    loadMp4Box: async () => ({ createFile: () => mp4box }),
  });
}

test('fetchSize reads total size from a ranged GET when HEAD is unsupported', async () => {
  const requests = [];
  const source = new Mp4Source({
    fetchImpl: async (url, options = {}) => {
      requests.push(options);
      return {
        status: 206,
        headers: {
          get: name => name === 'Content-Range' ? 'bytes 0-0/6971777' : null,
        },
      };
    },
    decoder: {},
    ui: { log() {} },
    utils: { parseContentRangeTotal: value => parseInt(String(value).split('/')[1], 10) },
    config: {},
    sleep: async () => {},
    isStopped: () => false,
    loadMp4Box: async () => ({}),
  });

  const size = await source.fetchSize('http://c/api/video/download?x=1');
  assert.equal(size, 6971777);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, undefined, 'must not use HEAD');
  assert.equal(requests[0].headers.Range, 'bytes=0-0');
});

test('probes an AVC track without rejecting it as non-HEVC', async () => {
  assert.equal(
    await createSource('avc1.640028').probeCodec('https://camera/video.mp4'),
    'avc1.640028',
  );
});

test('still probes an HEVC track for the FFmpeg route', async () => {
  assert.equal(
    await createSource('hvc1.1.6.L120').probeCodec('https://camera/video.mp4'),
    'hvc1.1.6.L120',
  );
});

test('rejects unsupported direct MP4 video codecs', async () => {
  await assert.rejects(
    createSource('vp09.00.40.08').probeCodec('https://camera/video.mp4'),
    /H264\/AVC hoặc H265\/HEVC/,
  );
});
