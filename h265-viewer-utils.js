(function (root, factory) {
  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.H265ViewerUtils = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function toEven(value) {
    return Math.max(2, Math.floor(value / 2) * 2);
  }

  function detectSourceType(url) {
    const pathname = new URL(url, 'http://localhost').pathname.toLowerCase();
    return pathname.endsWith('.mp4') ? 'mp4' : 'hls';
  }

  // True only when the URL path clearly names a media container, so the type can
  // be trusted from the URL alone. Otherwise (e.g. .../replay?type=h264) the
  // caller should probe the Content-Type instead of assuming HLS.
  function hasExplicitMediaExtension(url) {
    const pathname = new URL(url, 'http://localhost').pathname.toLowerCase();
    return pathname.endsWith('.mp4') || pathname.endsWith('.m3u8');
  }

  // Maps a response Content-Type to a source type, or null when it says nothing
  // useful (so the caller keeps its existing fallback).
  function sourceTypeFromContentType(contentType) {
    const value = String(contentType || '').toLowerCase();
    if (!value) return null;
    if (value.includes('mpegurl')) return 'hls';
    if (value.includes('mp4')) return 'mp4';
    return null;
  }

  function getErrorMessage(error, fallback) {
    if (error && typeof error.message === 'string' && error.message) {
      return error.message;
    }
    if (typeof error === 'string' && error) return error;
    if (fallback) return fallback;
    return 'Không có chi tiết lỗi';
  }

  function isFfmpegMemoryError(error, diagnostic) {
    return /memory access out of bounds|out of memory/i.test(
      getErrorMessage(error, diagnostic)
    );
  }

  function shouldRotateFfmpeg(successfulGops, maximumGops) {
    return maximumGops > 0 && successfulGops >= maximumGops;
  }

  function parseContentRangeTotal(contentRange) {
    const match = contentRange && contentRange.match(/^bytes \d+-\d+\/(\d+)$/i);
    if (!match) throw new Error('Thiếu hoặc sai header Content-Range');
    return parseInt(match[1], 10);
  }

  function parseSeekSeconds(value) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new Error('Giây seek phải là số không âm');
    }
    return seconds;
  }

  function selectMp4InitBuffer(result, trackId) {
    if (Array.isArray(result)) {
      const track = result.find(item => item.id === trackId);
      return track && track.buffer;
    }
    if (result && result.buffer && result.tracks?.some(track => track.id === trackId)) {
      return result.buffer;
    }
    return null;
  }

  function calculateRenderSize(sourceWidth, sourceHeight, maxWidth, maxHeight) {
    const scale = Math.min(
      1,
      maxWidth / sourceWidth,
      maxHeight / sourceHeight,
    );

    return {
      width: toEven(sourceWidth * scale),
      height: toEven(sourceHeight * scale),
    };
  }

  function calculateGopSampleCount(samples, fallback) {
    const syncIndexes = [];
    for (let index = 0; index < samples.length && syncIndexes.length < 2; index++) {
      if (samples[index].is_sync) syncIndexes.push(index);
    }
    return syncIndexes.length === 2 ? syncIndexes[1] - syncIndexes[0] : fallback;
  }

  // Regroups a flat sample stream into GOP-complete decode units that each start
  // at a keyframe (is_sync). mp4box extracts fixed-size batches that can split a
  // GOP mid-way; decoding such a batch starts on a P/B frame and fails with
  // "Could not find ref". By accumulating a carry buffer and only cutting at
  // keyframes, every emitted group is self-contained.
  //
  // Returns { groups, carry }: `groups` are ready to decode; `carry` holds the
  // still-open final GOP to prepend to the next batch. When `isFinal` is true,
  // the carry is flushed as the last group.
  function splitSamplesAtKeyframes(carry, incoming, isFinal) {
    const all = carry.length ? carry.concat(incoming) : incoming.slice();
    const groups = [];
    let start = 0;

    // Walk from the second sample: each keyframe (after the first) closes the
    // previous GOP.
    for (let index = 1; index < all.length; index++) {
      if (all[index].is_sync) {
        groups.push(all.slice(start, index));
        start = index;
      }
    }

    const remaining = all.slice(start);
    if (isFinal) {
      if (remaining.length) groups.push(remaining);
      return { groups, carry: [] };
    }
    return { groups, carry: remaining };
  }

  function chooseNextRangeOffset(currentOffset, rangeEnd, nextOffset) {
    return typeof nextOffset === 'number' && nextOffset > currentOffset
      ? nextOffset
      : rangeEnd + 1;
  }

  function buildDecodeArgs(inputName, outputName, fps) {
    return [
      '-i', inputName,
      '-an',
      '-vf', 'setpts=PTS-STARTPTS,fps=' + fps,
      '-pix_fmt', 'yuv420p',
      '-f', 'rawvideo',
      outputName,
    ];
  }

  // `sourceFps` declares the input rate of the raw Annex-B stream, which carries
  // no container timing.
  //
  // Deliberately does NOT thin frames with `-vf fps=`. Measured: adding it made
  // throughput *worse* (1081 → 715 fps total at 12fps, a 34% loss). Inter-frame
  // prediction means HEVC must decode every frame regardless, so the filter only
  // adds work on top of a decode that already happened.
  function buildHevcDecodeArgs(inputName, outputName, sourceFps) {
    return [
      '-framerate', String(sourceFps),
      '-i', inputName,
      '-an',
      '-pix_fmt', 'yuv420p',
      '-f', 'rawvideo',
      outputName,
    ];
  }

  function samplesToAnnexB(samples) {
    if (!samples.length) return new Uint8Array(0);
    const hvcC = samples[0].description?.hvcC;
    if (!hvcC) throw new Error('MP4 sample thiếu cấu hình hvcC');

    const startCode = new Uint8Array([0, 0, 0, 1]);
    const chunks = [];
    let totalLength = 0;
    const appendNal = data => {
      const nal = data instanceof Uint8Array ? data : new Uint8Array(data);
      chunks.push(startCode, nal);
      totalLength += startCode.length + nal.length;
    };

    for (const naluArray of hvcC.nalu_arrays || []) {
      for (const nalu of Array.from(naluArray)) appendNal(nalu.data);
    }

    const lengthSize = hvcC.lengthSizeMinusOne + 1;
    for (const sample of samples) {
      const data = sample.data instanceof Uint8Array
        ? sample.data
        : new Uint8Array(sample.data);
      let offset = 0;
      while (offset + lengthSize <= data.length) {
        let nalSize = 0;
        for (let index = 0; index < lengthSize; index++) {
          nalSize = nalSize * 256 + data[offset + index];
        }
        offset += lengthSize;
        if (nalSize <= 0 || offset + nalSize > data.length) {
          throw new Error('NAL H265 không hợp lệ trong MP4 sample');
        }
        appendNal(data.subarray(offset, offset + nalSize));
        offset += nalSize;
      }
    }

    const output = new Uint8Array(totalLength);
    let outputOffset = 0;
    for (const chunk of chunks) {
      output.set(chunk, outputOffset);
      outputOffset += chunk.length;
    }
    return output;
  }

  function shouldLogFfmpegMessage(message) {
    // Added HEVC decode-error terms (ref/conceal/decode) to surface reference
    // loss that produces block corruption without a non-zero exit code.
    return /error|invalid|failed|warning|corrupt|not found|cannot|memory|conceal|ref|decode|missing|SEI/i.test(message);
  }

  function clampByte(value) {
    return Math.max(0, Math.min(255, Math.round(value)));
  }

  function yuv420pToRgba(yuv, width, height) {
    const ySize = width * height;
    const chromaWidth = width >> 1;
    const chromaSize = chromaWidth * (height >> 1);
    const expectedSize = ySize + chromaSize * 2;
    if (yuv.length < expectedSize) {
      throw new Error('YUV buffer too small: ' + yuv.length + ' < ' + expectedSize);
    }

    const rgba = new Uint8ClampedArray(ySize * 4);
    const uOffset = ySize;
    const vOffset = ySize + chromaSize;

    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const yIndex = row * width + column;
        const chromaIndex = (row >> 1) * chromaWidth + (column >> 1);
        const luminance = yuv[yIndex] - 16;
        const blueDelta = yuv[uOffset + chromaIndex] - 128;
        const redDelta = yuv[vOffset + chromaIndex] - 128;
        const rgbaIndex = yIndex * 4;

        rgba[rgbaIndex] = clampByte(1.164 * luminance + 1.793 * redDelta);
        rgba[rgbaIndex + 1] = clampByte(1.164 * luminance - 0.213 * blueDelta - 0.533 * redDelta);
        rgba[rgbaIndex + 2] = clampByte(1.164 * luminance + 2.112 * blueDelta);
        rgba[rgbaIndex + 3] = 255;
      }
    }

    return rgba;
  }

  return {
    buildDecodeArgs,
    buildHevcDecodeArgs,
    calculateGopSampleCount,
    calculateRenderSize,
    chooseNextRangeOffset,
    detectSourceType,
    getErrorMessage,
    hasExplicitMediaExtension,
    sourceTypeFromContentType,
    isFfmpegMemoryError,
    parseContentRangeTotal,
    parseSeekSeconds,
    selectMp4InitBuffer,
    samplesToAnnexB,
    shouldLogFfmpegMessage,
    shouldRotateFfmpeg,
    splitSamplesAtKeyframes,
    yuv420pToRgba,
  };
}));
