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

test('moves MP4 URL credentials into a Basic Authorization header', async () => {
  const requests = [];
  const source = new Mp4Source({
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return {
        status: 206,
        headers: { get: () => 'bytes 0-0/10' },
      };
    },
    decoder: {},
    ui: { log() {} },
    utils: { parseContentRangeTotal: () => 10 },
    config: {},
    sleep: async () => {},
    isStopped: () => false,
  });

  await source.fetchSize(
    'http://mediamtx:for-your-eyes-only@192.168.105.18:7005/video.mp4',
  );

  assert.equal(
    requests[0].url,
    'http://192.168.105.18:7005/video.mp4',
  );
  assert.equal(
    requests[0].options.headers.get('Authorization'),
    'Basic ' + btoa('mediamtx:for-your-eyes-only'),
  );
  assert.equal(requests[0].options.headers.get('Range'), 'bytes=0-0');
});

test('probes an AVC track without rejecting it as non-HEVC', async () => {
  assert.equal(
    await createSource('avc1.640028').probeCodec('https://camera/video.mp4'),
    'avc1.640028',
  );
});

test('still probes an HEVC track for the libavcodec route', async () => {
  assert.equal(
    await createSource('hvc1.1.6.L120').probeCodec('https://camera/video.mp4'),
    'hvc1.1.6.L120',
  );
});

test('feeds extracted HEVC MP4 samples directly to libavcodec', async () => {
  const fed = [];
  const sample = {
    number: 0,
    is_sync: true,
    data: new Uint8Array([0, 0, 0, 1, 0x26]),
  };
  let started = false;
  const mp4box = {
    appendBuffer() {
      this.onReady({
        duration: 1,
        timescale: 1,
        tracks: [{
          id: 1,
          codec: 'hvc1.1.6.L120',
          video: { width: 2, height: 2 },
          nb_samples: 1,
          duration: 1,
          timescale: 1,
        }],
      });
      if (started) this.onSamples(1, null, [sample]);
      return 1;
    },
    getTrackById: () => ({ samples: [sample] }),
    setExtractionOptions() {},
    start() { started = true; },
    releaseUsedSamples() {},
    flush() {},
  };
  const source = new Mp4Source({
    fetchImpl: async () => ({
      status: 206,
      headers: { get: () => 'bytes 0-0/1' },
      arrayBuffer: async () => new ArrayBuffer(1),
    }),
    decoder: {
      feedMp4SampleAsync: async value => {
        fed.push(Array.from(value.data));
        return true;
      },
    },
    ui: { log() {} },
    utils: {
      parseContentRangeTotal: () => 1,
      chooseNextRangeOffset: () => 1,
      calculateGopSampleCount: () => 1,
      splitSamplesAtKeyframes: (carry, samples) => ({
        groups: samples.length ? [samples] : [],
        carry: [],
      }),
    },
    config: {
      targetFps: 25,
      mp4RangeBytes: 1,
      mp4SegmentSeconds: 1,
      mp4boxModuleUrl: '/mp4box.js',
    },
    sleep: async () => {},
    isStopped: () => false,
    loadMp4Box: async () => ({ createFile: () => mp4box }),
  });
  const stats = {};

  await source.produce('https://camera/video.mp4', [], stats, 0);

  assert.deepEqual(fed, [[0, 0, 0, 1, 0x26]]);
  assert.equal(stats.renderedFrames, 1);
});

test('rejects unsupported direct MP4 video codecs', async () => {
  await assert.rejects(
    createSource('vp09.00.40.08').probeCodec('https://camera/video.mp4'),
    /H264\/AVC hoặc H265\/HEVC/,
  );
});
