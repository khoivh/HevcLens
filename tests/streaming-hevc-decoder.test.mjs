import test from 'node:test';
import assert from 'node:assert/strict';

import {
  StreamingHevcDecoder,
  avccToAnnexB,
  mp4SampleToAvcc,
} from '../js/streaming-hevc-decoder.mjs';

function avcc(...nalus) {
  const output = new Uint8Array(
    nalus.reduce((length, nalu) => length + 4 + nalu.length, 0),
  );
  let offset = 0;
  for (const nalu of nalus) {
    output.set([0, 0, 0, nalu.length], offset);
    offset += 4;
    output.set(nalu, offset);
    offset += nalu.length;
  }
  return output;
}

class FakeWorker {
  constructor(url) {
    this.url = url;
    this.messages = [];
    FakeWorker.instance = this;
  }

  postMessage(message) {
    this.messages.push(message);
    if (message.type === 'init') {
      queueMicrotask(() => this.onmessage({ data: { type: 'ready' } }));
    }
  }

  terminate() {
    this.terminated = true;
  }
}

test('converts every AVCC NAL unit to Annex-B', () => {
  const output = avccToAnnexB(avcc(
    new Uint8Array([0x40, 1]),
    new Uint8Array([0x26, 2, 3]),
  ));
  assert.deepEqual(Array.from(output), [
    0, 0, 0, 1, 0x40, 1,
    0, 0, 0, 1, 0x26, 2, 3,
  ]);
});

test('normalizes MP4 length fields and prepends hvcC parameter sets on keyframes', () => {
  const hvcC = {
    lengthSizeMinusOne: 1,
    nalu_arrays: [[{ data: new Uint8Array([0x40, 1]) }]],
  };
  const output = mp4SampleToAvcc({
    is_sync: true,
    description: { hvcC },
    data: new Uint8Array([0, 3, 0x26, 2, 3]),
  });
  assert.deepEqual(Array.from(output), [
    0, 0, 0, 2, 0x40, 1,
    0, 0, 0, 3, 0x26, 2, 3,
  ]);
});

test('loads a worker and feeds access units without waiting for a GOP', async () => {
  const decoder = new StreamingHevcDecoder({
    WorkerClass: FakeWorker,
    workerUrl: '/worker.js',
    wasmBinaryUrl: '/decoder.wasm',
    onFrame() {},
    onError(error) { throw error; },
  });
  await decoder.load();
  assert.equal(decoder.feedAvcc(avcc(new Uint8Array([0x26, 1]))), true);
  const feed = FakeWorker.instance.messages.find(message => message.type === 'feed');
  assert.ok(feed);
  assert.deepEqual(Array.from(new Uint8Array(feed.data)), [0, 0, 0, 1, 0x26, 1]);
});

test('passes the requested decoder thread count to the worker', async () => {
  const decoder = new StreamingHevcDecoder({
    WorkerClass: FakeWorker,
    workerUrl: '/worker.js',
    wasmBinaryUrl: '/decoder.wasm',
    onFrame() {},
    onError(error) { throw error; },
    threads: 1,
  });
  await decoder.load();

  const init = FakeWorker.instance.messages.find(message => message.type === 'init');
  assert.equal(init.threads, 1);
});

test('applies bounded backpressure to the streaming worker', async () => {
  const decoder = new StreamingHevcDecoder({
    WorkerClass: FakeWorker,
    workerUrl: '/worker.js',
    wasmBinaryUrl: '/decoder.wasm',
    onFrame() {},
    onError(error) { throw error; },
    maxPending: 1,
  });
  await decoder.load();
  const sample = avcc(new Uint8Array([0x26, 1]));
  assert.equal(decoder.feedAvcc(sample), true);
  assert.equal(decoder.feedAvcc(sample), false);
  decoder.handleMessage({ type: 'fed', sequence: 0, generation: 0 });
  assert.equal(decoder.feedAvcc(sample), true);
});

test('restarts at a keyframe with a new generation after overload', async () => {
  const decoder = new StreamingHevcDecoder({
    WorkerClass: FakeWorker,
    workerUrl: '/worker.js',
    wasmBinaryUrl: '/decoder.wasm',
    onFrame() {},
    onError(error) { throw error; },
  });
  await decoder.load();
  const sample = avcc(new Uint8Array([0x26, 1]));
  assert.equal(decoder.restartWithAvcc(sample), true);
  const messages = FakeWorker.instance.messages;
  assert.deepEqual(
    messages.slice(-2).map(message => message.type),
    ['reset', 'feed'],
  );
  assert.equal(messages.at(-1).generation, 1);
});
