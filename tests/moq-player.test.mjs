import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MoqPlayer,
  collectHevcParameters,
  encodeNamespaceForTest,
  encodeVarint,
  hevcNaluType,
  isHevcRandomAccess,
  isMoqUrl,
  makeAvcC,
  parseMoqUrl,
  splitAvcc,
} from '../js/moq-player.mjs';

function avcc(...nalus) {
  const length = nalus.reduce((total, nalu) => total + 4 + nalu.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const nalu of nalus) {
    const size = nalu.length;
    output.set([
      (size >>> 24) & 0xff,
      (size >>> 16) & 0xff,
      (size >>> 8) & 0xff,
      size & 0xff,
    ], offset);
    offset += 4;
    output.set(nalu, offset);
    offset += size;
  }
  return output;
}

test('recognizes MediaMTX MoQ page URLs and removes URL credentials', () => {
  const input = 'https://admin:p%40ss@camera.local:8892/live_0/';
  assert.equal(isMoqUrl(input), true);
  const parsed = parseMoqUrl(input);
  assert.equal(parsed.user, 'admin');
  assert.equal(parsed.pass, 'p@ss');
  assert.equal(parsed.pageUrl.href, 'https://camera.local:8892/live_0/');
  assert.equal(parsed.fingerprintUrl.href, 'https://camera.local:8892/live_0/fingerprint');
  assert.equal(parsed.transportUrl.href, 'https://camera.local:8892/live_0/moq');
});

test('does not route HLS and MP4 on port 8892 as MoQ', () => {
  assert.equal(isMoqUrl('https://camera.local:8892/live/index.m3u8'), false);
  assert.equal(isMoqUrl('https://camera.local:8892/archive.mp4'), false);
});

test('encodes the MOQT varint widths used by MediaMTX control messages', () => {
  assert.deepEqual(Array.from(encodeVarint(10)), [10]);
  assert.deepEqual(Array.from(encodeVarint(128)), [0x80, 0x80]);
  assert.deepEqual(Array.from(encodeVarint(16384)), [0xc0, 0x40, 0x00]);
});

test('encodes MediaMTX string namespace without requiring an array', () => {
  const encoded = encodeNamespaceForTest('stream');
  assert.equal(encoded[0], 6);
  assert.deepEqual(Array.from(encoded.slice(1)), [
    1, 0x73,
    1, 0x74,
    1, 0x72,
    1, 0x65,
    1, 0x61,
    1, 0x6d,
  ]);
});

test('splits AVCC and identifies HEVC parameter and random-access NAL units', () => {
  const vps = new Uint8Array([32 << 1, 1, 2]);
  const sps = new Uint8Array([33 << 1, 1, 3]);
  const pps = new Uint8Array([34 << 1, 1, 4]);
  const idr = new Uint8Array([19 << 1, 1, 5]);
  const data = avcc(vps, sps, pps, idr);

  assert.equal(splitAvcc(data).length, 4);
  assert.equal(hevcNaluType(idr), 19);
  assert.equal(isHevcRandomAccess(data), true);
  const params = collectHevcParameters(data);
  assert.deepEqual(params.vps, vps);
  assert.deepEqual(params.sps, sps);
  assert.deepEqual(params.pps, pps);
});

test('builds an AVCDecoderConfigurationRecord from in-band SPS/PPS', () => {
  const sps = new Uint8Array([0x67, 0x64, 0, 0x1f]);
  const pps = new Uint8Array([0x68, 0xee]);
  const avcC = makeAvcC(sps, pps);
  assert.equal(avcC[0], 1);
  assert.deepEqual(Array.from(avcC.slice(6, 8)), [0, sps.length]);
  assert.equal(avcC.at(-1), pps.at(-1));
});

test('waits for HEVC decoder capacity instead of dropping a busy GOP', async () => {
  const feeds = [];
  const player = new MoqPlayer({
    canvas: null,
    decoder: null,
    renderer: null,
    fetchImpl: null,
    WebTransportClass: class {},
    VideoDecoderClass: null,
    streamingHevcDecoder: {
      async feedAvccAsync(data, options) {
        feeds.push({ data, options });
        return true;
      },
    },
    sleep: async () => {},
  });
  player.stopped = false;
  const idr = avcc(new Uint8Array([19 << 1, 1]));
  const delta = avcc(new Uint8Array([1 << 1, 1]));

  await player.queueHevc(idr);
  await player.queueHevc(delta);

  assert.equal(feeds.length, 2);
  assert.equal(feeds[1].data, delta);
  assert.equal(feeds[1].options.isStopped(), false);
});
