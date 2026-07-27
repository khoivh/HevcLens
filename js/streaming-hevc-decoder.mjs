const START_CODE = new Uint8Array([0, 0, 0, 1]);

export function avccToAnnexB(data) {
  const chunks = [];
  let total = 0;
  let offset = 0;
  while (offset + 4 <= data.length) {
    const length =
      data[offset] * 0x1000000 +
      (data[offset + 1] << 16) +
      (data[offset + 2] << 8) +
      data[offset + 3];
    offset += 4;
    if (length <= 0 || offset + length > data.length) {
      throw new Error('Access unit HEVC AVCC không hợp lệ');
    }
    const nalu = data.slice(offset, offset + length);
    chunks.push(START_CODE, nalu);
    total += START_CODE.length + nalu.length;
    offset += length;
  }
  if (offset !== data.length) throw new Error('Access unit HEVC còn byte thừa');
  const output = new Uint8Array(total);
  let outputOffset = 0;
  for (const chunk of chunks) {
    output.set(chunk, outputOffset);
    outputOffset += chunk.length;
  }
  return output;
}

export function mp4SampleToAvcc(sample) {
  const data = sample.data instanceof Uint8Array
    ? sample.data
    : new Uint8Array(sample.data);
  const hvcC = sample.description?.hvcC;
  const lengthSize = hvcC ? hvcC.lengthSizeMinusOne + 1 : 4;
  const nalus = [];

  if (sample.is_sync && hvcC) {
    for (const naluArray of hvcC.nalu_arrays || []) {
      for (const nalu of Array.from(naluArray)) {
        nalus.push(nalu.data instanceof Uint8Array
          ? nalu.data
          : new Uint8Array(nalu.data));
      }
    }
  }

  let offset = 0;
  while (offset + lengthSize <= data.length) {
    let length = 0;
    for (let index = 0; index < lengthSize; index++) {
      length = length * 256 + data[offset + index];
    }
    offset += lengthSize;
    if (length <= 0 || offset + length > data.length) {
      throw new Error('NAL H265 không hợp lệ trong MP4 sample');
    }
    nalus.push(data.slice(offset, offset + length));
    offset += length;
  }
  if (offset !== data.length) throw new Error('MP4 sample còn byte thừa');

  const output = new Uint8Array(
    nalus.reduce((total, nalu) => total + 4 + nalu.length, 0),
  );
  offset = 0;
  for (const nalu of nalus) {
    const length = nalu.length;
    output[offset] = length >>> 24;
    output[offset + 1] = length >>> 16;
    output[offset + 2] = length >>> 8;
    output[offset + 3] = length;
    output.set(nalu, offset + 4);
    offset += 4 + length;
  }
  return output;
}

export class StreamingHevcDecoder {
  constructor({
    WorkerClass,
    canvas = null,
    workerUrl,
    wasmBinaryUrl,
    onFrame,
    onError,
    maxPending = 24,
    threads = 8,
  }) {
    this.WorkerClass = WorkerClass;
    this.canvas = canvas;
    this.workerUrl = workerUrl;
    this.wasmBinaryUrl = wasmBinaryUrl;
    this.onFrame = onFrame;
    this.onError = onError;
    this.maxPending = maxPending;
    this.threads = threads;
    this.worker = null;
    this.pending = 0;
    this.sequence = 0;
    this.generation = 0;
    this.readyPromise = null;
    this.resolveReady = null;
    this.rejectReady = null;
    this.offscreenCanvas = null;
    this.lastError = null;
  }

  async load() {
    this.lastError = null;
    if (this.worker) {
      this.pending = 0;
      this.readyPromise = new Promise((resolve, reject) => {
        this.resolveReady = resolve;
        this.rejectReady = reject;
      });
      this.worker.postMessage({ type: 'reset' });
      await this.readyPromise;
      return;
    }

    this.worker = new this.WorkerClass(this.workerUrl);
    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.worker.onmessage = event => this.handleMessage(event.data);
    this.worker.onerror = event => {
      const error = new Error(event.message || 'HEVC streaming worker lỗi');
      this.lastError = error;
      this.rejectReady?.(error);
      this.onError(error);
    };
    const message = {
      type: 'init',
      wasmBinaryUrl: this.wasmBinaryUrl,
      threads: this.threads,
    };
    const transfers = [];
    if (this.canvas?.transferControlToOffscreen) {
      this.offscreenCanvas = this.canvas.transferControlToOffscreen();
      message.canvas = this.offscreenCanvas;
      transfers.push(this.offscreenCanvas);
    }
    this.worker.postMessage(message, transfers);
    await this.readyPromise;
  }

  handleMessage(message) {
    if (message.type === 'ready') {
      this.resolveReady?.();
    } else if (message.type === 'frame') {
      this.onFrame(message.frame);
    } else if (
      message.type === 'fed' &&
      message.generation === this.generation
    ) {
      this.pending = Math.max(0, this.pending - 1);
    } else if (message.type === 'error') {
      const error = new Error(message.message);
      this.lastError = error;
      this.rejectReady?.(error);
      this.onError(error);
    }
  }

  feedAvcc(data) {
    if (!this.worker || this.pending >= this.maxPending) return false;
    const annexB = avccToAnnexB(data);
    this.pending++;
    this.worker.postMessage({
      type: 'feed',
      sequence: this.sequence++,
      generation: this.generation,
      data: annexB.buffer,
    }, [annexB.buffer]);
    return true;
  }

  async feedAvccAsync(
    data,
    {
      sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
      isStopped = () => false,
    } = {},
  ) {
    while (this.worker && this.pending >= this.maxPending && !isStopped()) {
      if (this.lastError) throw this.lastError;
      await sleep(4);
    }
    if (this.lastError) throw this.lastError;
    if (isStopped()) return false;
    return this.feedAvcc(data);
  }

  feedMp4SampleAsync(sample, options) {
    return this.feedAvccAsync(mp4SampleToAvcc(sample), options);
  }

  destroy() {
    if (this.worker) {
      try { this.worker.postMessage({ type: 'destroy' }); } catch (_) {}
      this.worker.terminate();
    }
    this.worker = null;
    this.pending = 0;
    this.readyPromise = null;
    this.resolveReady = null;
    this.rejectReady = null;
    this.lastError = null;
  }

  getError() {
    return this.lastError;
  }

  reset() {
    if (!this.worker) return;
    this.generation++;
    this.pending = 0;
    this.worker.postMessage({ type: 'reset' });
  }

  restartWithAvcc(data) {
    if (!this.worker) return false;
    this.generation++;
    this.pending = 0;
    this.worker.postMessage({ type: 'reset' });
    return this.feedAvcc(data);
  }
}
