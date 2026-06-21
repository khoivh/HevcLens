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
    if (options.method === 'HEAD') {
      return {
        ok: true,
        headers: { get: name => name === 'Content-Length' ? '1' : null },
      };
    }
    return {
      status: 206,
      arrayBuffer: async () => new ArrayBuffer(1),
    };
  };

  return new Mp4Source({
    fetchImpl,
    decoder: {},
    ui: { log() {} },
    utils: { chooseNextRangeOffset: () => 1 },
    config: { mp4RangeBytes: 1, mp4boxModuleUrl: '/mp4box.js' },
    sleep: async () => {},
    isStopped: () => false,
    loadMp4Box: async () => ({ createFile: () => mp4box }),
  });
}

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
