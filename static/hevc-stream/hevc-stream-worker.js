/* HEVC incremental worker adapter for the vendored FFmpeg libavcodec WASM. */
'use strict';

const gridRuntime = new URL(self.location.href).searchParams.has('grid');
const moduleBaseUrl = gridRuntime
  ? '/static/libavcodec-grid/'
  : '/static/libavcodec/';
importScripts(moduleBaseUrl + 'libavcodec.js?v=simd-2');

if (self.name !== 'em-pthread') {

let moduleInstance = null;
let decoder = 0;
let api = null;
let renderer = null;
let rendererWorker = null;
let lastCaptureAt = -Infinity;
const framePool = [];
const CAPTURE_INTERVAL_MS = 30;
const MAX_BUFFER_FRAMES = 7;

function copyPlane(pointer, width, height, strideBytes, bitDepth, reusable) {
  const ArrayType = bitDepth > 8 ? Uint16Array : Uint8Array;
  const requiredLength = width * height;
  let output = reusable;
  if (!(output instanceof ArrayType) || output.length !== requiredLength) {
    output = new ArrayType(requiredLength);
  }
  const source = bitDepth > 8
    ? moduleInstance.HEAPU16
    : moduleInstance.HEAPU8;
  const base = bitDepth > 8 ? pointer >> 1 : pointer;
  const stride = bitDepth > 8 ? strideBytes >> 1 : strideBytes;
  for (let row = 0; row < height; row++) {
    output.set(
      source.subarray(
        base + row * stride,
        base + row * stride + width,
      ),
      row * width,
    );
  }
  return output;
}

function readFrame(reusable = null) {
  const width = api.width(decoder, 0);
  const height = api.height(decoder, 0);
  const chromaWidth = api.width(decoder, 1);
  const chromaHeight = api.height(decoder, 1);
  const bitDepth = api.bitDepth(decoder, 0);
  const frame = {
    y: copyPlane(
      api.plane(decoder, 0),
      width,
      height,
      api.stride(decoder, 0),
      bitDepth,
      reusable?.y,
    ),
    u: copyPlane(
      api.plane(decoder, 1),
      chromaWidth,
      chromaHeight,
      api.stride(decoder, 1),
      bitDepth,
      reusable?.u,
    ),
    v: copyPlane(
      api.plane(decoder, 2),
      chromaWidth,
      chromaHeight,
      api.stride(decoder, 2),
      bitDepth,
      reusable?.v,
    ),
    width,
    height,
    chromaWidth,
    chromaHeight,
    bitDepth,
  };
  return frame;
}

function recycleFrame(frame) {
  if (frame && framePool.length < MAX_BUFFER_FRAMES + 1) framePool.push(frame);
}

function resetCapture() {
  lastCaptureAt = -Infinity;
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error('HEVC worker shader lỗi: ' + gl.getShaderInfoLog(shader));
  }
  return shader;
}

function createRenderer(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
  if (!gl) throw new Error('OffscreenCanvas không hỗ trợ WebGL2');
  const vertex = `#version 300 es
    in vec2 p;
    out vec2 uv;
    void main() {
      gl_Position = vec4(p, 0.0, 1.0);
      uv = vec2((p.x + 1.0) * 0.5, 1.0 - (p.y + 1.0) * 0.5);
    }
  `;
  const fragment = `#version 300 es
    precision highp float;
    precision highp usampler2D;
    in vec2 uv;
    uniform usampler2D ty;
    uniform usampler2D tu;
    uniform usampler2D tv;
    uniform float sampleMax;
    out vec4 color;
    void main() {
      float y = 1.1643 * (float(texture(ty, uv).r) / sampleMax - 0.062745);
      float u = float(texture(tu, uv).r) / sampleMax - 0.5;
      float v = float(texture(tv, uv).r) / sampleMax - 0.5;
      color = vec4(
        y + 1.7927 * v,
        y - 0.2132 * u - 0.5329 * v,
        y + 2.1124 * u,
        1.0
      );
    }
  `;
  const program = gl.createProgram();
  gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, vertex));
  gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, fragment));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error('HEVC worker WebGL program lỗi');
  }
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );
  const position = gl.getAttribLocation(program, 'p');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const textures = [gl.createTexture(), gl.createTexture(), gl.createTexture()];
  ['ty', 'tu', 'tv'].forEach((name, index) => {
    gl.uniform1i(gl.getUniformLocation(program, name), index);
    gl.activeTexture(gl.TEXTURE0 + index);
    gl.bindTexture(gl.TEXTURE_2D, textures[index]);
    // Integer textures are incomplete with LINEAR filtering in WebGL2. An
    // incomplete Y/U/V texture samples as zero, producing a solid green frame.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  });
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const sampleMax = gl.getUniformLocation(program, 'sampleMax');
  let textureLayout = '';

  return {
    render(frame) {
      if (canvas.width !== frame.width || canvas.height !== frame.height) {
        canvas.width = frame.width;
        canvas.height = frame.height;
      }
      gl.viewport(0, 0, frame.width, frame.height);
      gl.uniform1f(sampleMax, (1 << frame.bitDepth) - 1);
      const planes = [
        [frame.y, frame.width, frame.height],
        [frame.u, frame.chromaWidth, frame.chromaHeight],
        [frame.v, frame.chromaWidth, frame.chromaHeight],
      ];
      const layout = [
        frame.width,
        frame.height,
        frame.chromaWidth,
        frame.chromaHeight,
        frame.bitDepth,
      ].join(':');
      const allocate = layout !== textureLayout;
      const internalFormat = frame.bitDepth > 8 ? gl.R16UI : gl.R8UI;
      const type = frame.bitDepth > 8 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE;
      planes.forEach(([plane, width, height], index) => {
        gl.activeTexture(gl.TEXTURE0 + index);
        gl.bindTexture(gl.TEXTURE_2D, textures[index]);
        if (allocate) {
          gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            internalFormat,
            width,
            height,
            0,
            gl.RED_INTEGER,
            type,
            null,
          );
        }
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          width,
          height,
          gl.RED_INTEGER,
          type,
          plane,
        );
      });
      textureLayout = layout;
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    },
  };
}

function drain() {
  for (;;) {
    let result;
    try {
      result = api.decodeNext(decoder);
    } catch (error) {
      throw new Error('libavcodec decodeNext WASM: ' + error.message);
    }
    if (result === 0) return;
    if (result < 0) throw new Error('libavcodec decode lỗi ' + result);
    try {
      const now = performance.now();
      if (now - lastCaptureAt < CAPTURE_INTERVAL_MS) continue;
      const frame = readFrame(framePool.pop());
      if (rendererWorker) {
        rendererWorker.postMessage(
          { type: 'frame', frame },
          [frame.y.buffer, frame.u.buffer, frame.v.buffer],
        );
      } else {
        self.postMessage(
          { type: 'frame', frame },
          [frame.y.buffer, frame.u.buffer, frame.v.buffer],
        );
      }
      lastCaptureAt = now;
    } finally {
      api.release(decoder);
    }
  }
}

async function initialize(wasmBinaryUrl, canvas, threads = 8) {
  moduleInstance = await self.createLibavcodecModule({
    locateFile: path => path.endsWith('.wasm')
      ? wasmBinaryUrl
      : moduleBaseUrl + path,
    mainScriptUrlOrBlob: moduleBaseUrl + 'libavcodec.js?v=simd-2',
    pthreadPoolSize: threads,
  });
  api = {
    create: moduleInstance.cwrap('stream_decoder_create', 'number', ['number']),
    destroy: moduleInstance.cwrap('stream_decoder_destroy', null, ['number']),
    reset: moduleInstance.cwrap('stream_decoder_reset', null, ['number']),
    push: moduleInstance.cwrap(
      'stream_decoder_push',
      'number',
      ['number', 'number', 'number', 'number'],
    ),
    decodeNext: moduleInstance.cwrap(
      'stream_decoder_decode_next',
      'number',
      ['number'],
    ),
    plane: moduleInstance.cwrap(
      'stream_decoder_plane',
      'number',
      ['number', 'number'],
    ),
    stride: moduleInstance.cwrap('stream_decoder_stride', 'number', ['number', 'number']),
    width: moduleInstance.cwrap('stream_decoder_width', 'number', ['number', 'number']),
    height: moduleInstance.cwrap('stream_decoder_height', 'number', ['number', 'number']),
    bitDepth: moduleInstance.cwrap(
      'stream_decoder_bit_depth',
      'number',
      ['number', 'number'],
    ),
    release: moduleInstance.cwrap('stream_decoder_release', null, ['number']),
  };
  decoder = api.create(threads);
  if (!decoder) throw new Error('Không tạo được HEVC streaming decoder');
  if (canvas) {
    rendererWorker = new Worker('/static/hevc-stream/hevc-render-worker.js?v=3');
    rendererWorker.onmessage = event => {
      const message = event.data;
      if (message.type === 'presented') {
        self.postMessage({
          type: 'frame',
          frame: message.frame,
        });
      } else if (message.type === 'recycle') {
        recycleFrame(message.frame);
      } else if (message.type === 'error') {
        self.postMessage(message);
      }
    };
    rendererWorker.postMessage({ type: 'init', canvas }, [canvas]);
  }
}

self.onmessage = async event => {
  const message = event.data;
  try {
    if (message.type === 'init') {
      await initialize(message.wasmBinaryUrl, message.canvas, message.threads);
      self.postMessage({ type: 'ready' });
      return;
    }
    if (message.type === 'reset') {
      if (decoder) api.reset(decoder);
      resetCapture();
      rendererWorker?.postMessage({ type: 'reset' });
      self.postMessage({ type: 'ready' });
      return;
    }
    if (message.type === 'feed') {
      if (!decoder) throw new Error('HEVC streaming decoder chưa khởi tạo');
      const data = new Uint8Array(message.data);
      const pointer = moduleInstance._malloc(data.length);
      try {
        moduleInstance.HEAPU8.set(data, pointer);
        const result = api.push(decoder, pointer, data.length, message.sequence);
        if (result !== 0) throw new Error('libavcodec push thất bại, code ' + result);
      } finally {
        moduleInstance._free(pointer);
      }
      drain();
      self.postMessage({
        type: 'fed',
        sequence: message.sequence,
        generation: message.generation,
      });
      return;
    }
    if (message.type === 'destroy') {
      rendererWorker?.postMessage({ type: 'destroy' });
      rendererWorker?.terminate();
      resetCapture();
      if (decoder) api.destroy(decoder);
      decoder = 0;
      self.close();
    }
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error?.message || String(error),
    });
  }
};

}
