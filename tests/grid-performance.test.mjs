import assert from 'node:assert/strict';
import test from 'node:test';

import { CameraTile } from '../js/grid/camera-tile.mjs';
import { SharedYuvRenderer } from '../js/grid/shared-renderer.mjs';

function createPlaybackTile({ maxCatchupFrames = 1, dropLateFrames = true } = {}) {
  let callback = null;
  const drawn = [];
  const tile = new CameraTile({
    index: 0,
    view: {
      video: {},
      context2d: {},
      setState: () => {},
      setEngine: () => {},
      setCodec: () => {},
      setStats: () => {},
      showVideo: () => {},
      showCanvas: () => {},
      log: () => {},
    },
    pool: { withDecoder: async task => task({}) },
    renderer: {
      drawTo: (...args) => {
        drawn.push(args[args.length - 1]);
      },
    },
    scheduler: {
      add: cb => {
        callback = cb;
        return () => {};
      },
    },
    nativePlayer: { stop: () => {} },
    utils: {},
    config: { targetFps: 10, maxCatchupFrames, dropLateFrames },
    fetchImpl: async () => {},
    sleep: async () => {},
    now: () => 0,
  });
  tile.stopped = false;

  return { tile, drawn, tick: nowMs => callback(nowMs) };
}

test('grid playback skips stale frames instead of rendering the whole backlog', async () => {
  const { tile, drawn, tick } = createPlaybackTile({ maxCatchupFrames: 1 });
  const playback = tile.playSegment({
    raw: new Uint8Array(0),
    sourceSize: { width: 2, height: 2 },
    frameCount: 10,
  });

  tick(1000);
  await playback;

  assert.deepEqual(drawn, [9]);
  assert.equal(tile.stats.renderedFrames, 1);
  assert.equal(tile.stats.dropped, 9);
});

test('shared renderer caps grid backing-store pixel ratio', () => {
  const renderer = new SharedYuvRenderer({
    YuvWebGLRenderer: class {
      renderFrame() {}
    },
    document: {
      createElement: () => ({}),
    },
    devicePixelRatio: 2,
    maxDevicePixelRatio: 1,
  });

  const target = renderer.targetSize(
    { clientWidth: 320 },
    640,
    360,
  );

  assert.deepEqual(target, { width: 320, height: 180 });
});

test('shared renderer blits native video through the tile canvas', () => {
  const drawCalls = [];
  const renderer = new SharedYuvRenderer({
    YuvWebGLRenderer: class {
      renderFrame() {}
    },
    document: {
      createElement: () => ({}),
    },
    devicePixelRatio: 2,
    maxDevicePixelRatio: 1,
  });
  const canvas = { clientWidth: 352, width: 0, height: 0 };
  const context2d = {
    canvas,
    drawImage: (...args) => drawCalls.push(args),
  };
  const video = { videoWidth: 704, videoHeight: 576 };

  assert.equal(renderer.drawVideoTo(context2d, video), true);
  assert.equal(canvas.width, 352);
  assert.equal(canvas.height, 288);
  assert.deepEqual(drawCalls[0].slice(1), [0, 0, 704, 576, 0, 0, 352, 288]);
});
