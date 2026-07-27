import assert from 'node:assert/strict';
import test from 'node:test';

import { SharedYuvRenderer } from '../js/grid/shared-renderer.mjs';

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
