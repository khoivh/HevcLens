import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCameraLine, parseCameraLines } from '../js/grid/camera-source.mjs';

test('a single URL becomes a camera with no substream', () => {
  const camera = parseCameraLine('http://cam/main.m3u8');

  assert.deepEqual(camera, {
    gridUrl: 'http://cam/main.m3u8',
    zoomUrl: 'http://cam/main.m3u8',
    hasSubstream: false,
  });
});

test('a paired line uses the first URL for the grid and the second for zoom', () => {
  const camera = parseCameraLine('http://cam/sub.m3u8 | http://cam/main.m3u8');

  assert.equal(camera.gridUrl, 'http://cam/sub.m3u8');
  assert.equal(camera.zoomUrl, 'http://cam/main.m3u8');
  assert.equal(camera.hasSubstream, true);
});

test('surrounding whitespace around the separator is trimmed', () => {
  const camera = parseCameraLine('  http://cam/sub.m3u8   |   http://cam/main.m3u8  ');

  assert.equal(camera.gridUrl, 'http://cam/sub.m3u8');
  assert.equal(camera.zoomUrl, 'http://cam/main.m3u8');
});

test('an empty line yields no camera', () => {
  assert.equal(parseCameraLine('   '), null);
  assert.equal(parseCameraLine('|'), null);
});

test('parseCameraLines skips blank lines and keeps order', () => {
  const cameras = parseCameraLines(
    'http://a/sub.m3u8 | http://a/main.m3u8\n' +
    '\n' +
    'http://b/main.m3u8\n' +
    '   \n',
  );

  assert.equal(cameras.length, 2);
  assert.equal(cameras[0].gridUrl, 'http://a/sub.m3u8');
  assert.equal(cameras[0].hasSubstream, true);
  assert.equal(cameras[1].gridUrl, 'http://b/main.m3u8');
  assert.equal(cameras[1].hasSubstream, false);
});
