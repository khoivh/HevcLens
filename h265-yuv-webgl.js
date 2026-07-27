(function (root, factory) {
  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.H265YuvWebGL = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERTEX_SHADER = `
    attribute vec2 a_position;
    varying vec2 v_texCoord;

    void main() {
      gl_Position = vec4(a_position, 0.0, 1.0);
      v_texCoord = vec2((a_position.x + 1.0) * 0.5, 1.0 - (a_position.y + 1.0) * 0.5);
    }
  `;

  const FRAGMENT_SHADER = `
    precision mediump float;
    varying vec2 v_texCoord;
    uniform sampler2D u_textureY;
    uniform sampler2D u_textureU;
    uniform sampler2D u_textureV;

    void main() {
      float y = 1.1643 * (texture2D(u_textureY, v_texCoord).r - 0.062745);
      float u = texture2D(u_textureU, v_texCoord).r - 0.5;
      float v = texture2D(u_textureV, v_texCoord).r - 0.5;
      float r = y + 1.7927 * v;
      float g = y - 0.2132 * u - 0.5329 * v;
      float b = y + 2.1124 * u;
      gl_FragColor = vec4(r, g, b, 1.0);
    }
  `;

  function yuv420FrameSize(width, height) {
    return width * height * 3 / 2;
  }

  function compileShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error('WebGL shader error: ' + gl.getShaderInfoLog(shader));
    }
    return shader;
  }

  function createProgram(gl) {
    const program = gl.createProgram();
    gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error('WebGL program error: ' + gl.getProgramInfoLog(program));
    }
    return program;
  }

  class YuvWebGLRenderer {
    constructor(canvas) {
      const gl = canvas.getContext('webgl', { alpha: false, antialias: false });
      if (!gl) throw new Error('Trình duyệt không hỗ trợ WebGL');

      this.canvas = canvas;
      this.gl = gl;
      this.program = createProgram(gl);
      this.textures = [gl.createTexture(), gl.createTexture(), gl.createTexture()];
      this.textureSizes = [null, null, null];
      this.streamingPlanes = [null, null, null];

      gl.useProgram(this.program);
      const buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW,
      );
      const position = gl.getAttribLocation(this.program, 'a_position');
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

      ['u_textureY', 'u_textureU', 'u_textureV'].forEach((name, index) => {
        gl.uniform1i(gl.getUniformLocation(this.program, name), index);
        gl.activeTexture(gl.TEXTURE0 + index);
        gl.bindTexture(gl.TEXTURE_2D, this.textures[index]);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      });
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    }

    renderFrame(yuv, width, height, frameIndex) {
      const frameSize = yuv420FrameSize(width, height);
      const frameOffset = frameIndex * frameSize;
      if (frameOffset + frameSize > yuv.length) {
        throw new Error('YUV frame vượt quá buffer');
      }

      const ySize = width * height;
      const chromaSize = ySize >> 2;
      const yPlane = yuv.subarray(frameOffset, frameOffset + ySize);
      const uPlane = yuv.subarray(frameOffset + ySize, frameOffset + ySize + chromaSize);
      const vPlane = yuv.subarray(frameOffset + ySize + chromaSize, frameOffset + frameSize);

      if (this.canvas.width !== width || this.canvas.height !== height) {
        this.canvas.width = width;
        this.canvas.height = height;
      }

      const gl = this.gl;
      gl.viewport(0, 0, width, height);
      this.uploadPlane(0, width, height, yPlane);
      this.uploadPlane(1, width >> 1, height >> 1, uPlane);
      this.uploadPlane(2, width >> 1, height >> 1, vPlane);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    renderPlanes(y, u, v, width, height, bitDepth = 8) {
      const planes = [y, u, v];
      const sizes = [width * height, (width * height) >> 2, (width * height) >> 2];
      const shift = Math.max(0, bitDepth - 8);
      const upload = planes.map((plane, index) => {
        if (plane instanceof Uint8Array && shift === 0) return plane;
        if (!this.streamingPlanes[index] ||
            this.streamingPlanes[index].length !== sizes[index]) {
          this.streamingPlanes[index] = new Uint8Array(sizes[index]);
        }
        const output = this.streamingPlanes[index];
        for (let position = 0; position < output.length; position++) {
          output[position] = plane[position] >> shift;
        }
        return output;
      });

      if (this.canvas.width !== width || this.canvas.height !== height) {
        this.canvas.width = width;
        this.canvas.height = height;
      }
      const gl = this.gl;
      gl.viewport(0, 0, width, height);
      this.uploadPlane(0, width, height, upload[0]);
      this.uploadPlane(1, width >> 1, height >> 1, upload[1]);
      this.uploadPlane(2, width >> 1, height >> 1, upload[2]);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    uploadPlane(textureIndex, width, height, plane) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + textureIndex);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[textureIndex]);
      const sizeKey = width + 'x' + height;
      if (this.textureSizes[textureIndex] !== sizeKey) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.LUMINANCE,
          width,
          height,
          0,
          gl.LUMINANCE,
          gl.UNSIGNED_BYTE,
          plane,
        );
        this.textureSizes[textureIndex] = sizeKey;
      } else {
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          width,
          height,
          gl.LUMINANCE,
          gl.UNSIGNED_BYTE,
          plane,
        );
      }
    }
  }

  return {
    FRAGMENT_SHADER,
    VERTEX_SHADER,
    YuvWebGLRenderer,
    yuv420FrameSize,
  };
}));
