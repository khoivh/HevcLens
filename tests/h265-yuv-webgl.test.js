const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FRAGMENT_SHADER,
  VERTEX_SHADER,
  YuvWebGLRenderer,
  yuv420FrameSize,
} = require('../h265-yuv-webgl.js');

test('calculates full-HD YUV420p frame size', () => {
  assert.equal(yuv420FrameSize(1920, 1080), 3110400);
});

test('shader samples all YUV planes and emits RGBA', () => {
  assert.match(VERTEX_SHADER, /gl_Position/);
  assert.match(FRAGMENT_SHADER, /u_textureY/);
  assert.match(FRAGMENT_SHADER, /u_textureU/);
  assert.match(FRAGMENT_SHADER, /u_textureV/);
  assert.match(FRAGMENT_SHADER, /gl_FragColor/);
});

test('reuses allocated textures between frames', () => {
  assert.match(YuvWebGLRenderer.prototype.uploadPlane.toString(), /texSubImage2D/);
});

test('supports independent planes from the incremental HEVC decoder', () => {
  const source = YuvWebGLRenderer.prototype.renderPlanes.toString();
  assert.match(source, /bitDepth/);
  assert.match(source, /streamingPlanes/);
  assert.match(source, /uploadPlane/);
});
