'use strict';

let renderer = null;
let timer = 0;
let started = false;
let currentFrame = null;
const queue = [];
const INTERVAL_MS = 40;
const START_FRAMES = 3;
let nextPresentationAt = 0;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error('HEVC render shader lỗi: ' + gl.getShaderInfoLog(shader));
  }
  return shader;
}

function createRenderer(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
  if (!gl) throw new Error('OffscreenCanvas không hỗ trợ WebGL2');
  const vertex = `#version 300 es
    in vec2 p; out vec2 uv;
    void main(){gl_Position=vec4(p,0.,1.);uv=vec2((p.x+1.)*.5,1.-(p.y+1.)*.5);}
  `;
  const fragment = `#version 300 es
    precision highp float; precision highp usampler2D;
    in vec2 uv; uniform usampler2D ty; uniform usampler2D tu;
    uniform usampler2D tv; uniform float sampleMax; out vec4 color;
    void main(){
      float y=1.1643*(float(texture(ty,uv).r)/sampleMax-.062745);
      float u=float(texture(tu,uv).r)/sampleMax-.5;
      float v=float(texture(tv,uv).r)/sampleMax-.5;
      color=vec4(y+1.7927*v,y-.2132*u-.5329*v,y+2.1124*u,1.);
    }
  `;
  const program = gl.createProgram();
  gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, vertex));
  gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, fragment));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error('HEVC render program lỗi');
  }
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(
    [-1,-1,1,-1,-1,1,-1,1,1,-1,1,1],
  ), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'p');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const textures = [gl.createTexture(), gl.createTexture(), gl.createTexture()];
  ['ty','tu','tv'].forEach((name, index) => {
    gl.uniform1i(gl.getUniformLocation(program, name), index);
    gl.activeTexture(gl.TEXTURE0 + index);
    gl.bindTexture(gl.TEXTURE_2D, textures[index]);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  });
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const sampleMax = gl.getUniformLocation(program, 'sampleMax');
  let layout = '';
  return frame => {
    if (canvas.width !== frame.width || canvas.height !== frame.height) {
      canvas.width = frame.width; canvas.height = frame.height;
    }
    gl.viewport(0, 0, frame.width, frame.height);
    gl.uniform1f(sampleMax, (1 << frame.bitDepth) - 1);
    const nextLayout = [
      frame.width, frame.height, frame.chromaWidth,
      frame.chromaHeight, frame.bitDepth,
    ].join(':');
    const allocate = layout !== nextLayout;
    const format = frame.bitDepth > 8 ? gl.R16UI : gl.R8UI;
    const type = frame.bitDepth > 8 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE;
    [[frame.y,frame.width,frame.height],[frame.u,frame.chromaWidth,frame.chromaHeight],
      [frame.v,frame.chromaWidth,frame.chromaHeight]].forEach(
      ([plane,width,height], index) => {
        gl.activeTexture(gl.TEXTURE0 + index);
        gl.bindTexture(gl.TEXTURE_2D, textures[index]);
        if (allocate) gl.texImage2D(
          gl.TEXTURE_2D, 0, format, width, height, 0,
          gl.RED_INTEGER, type, null,
        );
        gl.texSubImage2D(
          gl.TEXTURE_2D, 0, 0, 0, width, height,
          gl.RED_INTEGER, type, plane,
        );
      },
    );
    layout = nextLayout;
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  };
}

function sendBack(type, frame) {
  self.postMessage({ type, frame }, [frame.y.buffer, frame.u.buffer, frame.v.buffer]);
}

function clearQueue() {
  while (queue.length) sendBack('recycle', queue.shift());
  if (currentFrame) sendBack('recycle', currentFrame);
  currentFrame = null;
  started = false;
}

function present() {
  if (!started) {
    if (queue.length < START_FRAMES) return;
    started = true;
  }
  const nextFrame = queue.shift();
  if (nextFrame) {
    if (currentFrame) sendBack('recycle', currentFrame);
    currentFrame = nextFrame;
  }
  if (!currentFrame) return;
  try {
    if (nextFrame) renderer(currentFrame);
    self.postMessage({
      type: 'presented',
      frame: {
        width: currentFrame.width,
        height: currentFrame.height,
        bitDepth: currentFrame.bitDepth,
        fresh: Boolean(nextFrame),
      },
    });
  } catch (error) {
    sendBack('recycle', currentFrame);
    currentFrame = null;
    self.postMessage({ type: 'error', message: error.message });
  }
}

function schedulePresentation() {
  const now = performance.now();
  if (!nextPresentationAt) nextPresentationAt = now;
  present();
  nextPresentationAt += INTERVAL_MS;
  // Compensate timer jitter instead of accumulating setInterval drift. If the
  // worker was suspended, rebase the clock without throwing queued frames away.
  if (nextPresentationAt < now - INTERVAL_MS) {
    nextPresentationAt = now + INTERVAL_MS;
  }
  timer = setTimeout(
    schedulePresentation,
    Math.max(0, nextPresentationAt - performance.now()),
  );
}

self.onmessage = event => {
  const message = event.data;
  try {
    if (message.type === 'init') {
      renderer = createRenderer(message.canvas);
      schedulePresentation();
    } else if (message.type === 'frame') {
      queue.push(message.frame);
    } else if (message.type === 'reset') {
      clearQueue();
      nextPresentationAt = 0;
    } else if (message.type === 'destroy') {
      clearTimeout(timer);
      clearQueue();
      self.close();
    }
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message });
  }
};
