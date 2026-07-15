// A pool of independent FfmpegDecoder workers shared by all HEVC tiles.
//
// Benchmark (bench/RESULTS.md): four cameras on ONE shared ffmpeg.wasm produced
// 35.8 fps total — the same as a single camera — because a single-thread worker
// serialises every exec(). Four INDEPENDENT workers produced 107 fps. So the
// pool hands each decode to a free worker rather than sharing one instance.
//
// Worker count is deliberately below the tile count: at substream resolution a
// worker sustains far more than one camera's 25 fps, and each worker costs a
// full WASM heap.

export class DecoderPool {
  constructor({ createDecoder, size }) {
    this.workers = Array.from({ length: size }, () => ({
      decoder: createDecoder(),
      busy: false,
      loaded: false,
      loadPromise: null,
    }));
    this.waiters = [];
    this.loadingChain = Promise.resolve();
  }

  get size() {
    return this.workers.length;
  }

  async load() {
    for (const worker of this.workers) {
      await this.loadWorker(worker);
    }
  }

  async warmup() {
    if (this.workers[0]) await this.loadWorker(this.workers[0]);
  }

  // Runs `task` against a free decoder, queueing if all are busy.
  async withDecoder(task) {
    const worker = await this.acquire();
    try {
      await this.loadWorker(worker);
      return await task(worker.decoder);
    } finally {
      this.release(worker);
    }
  }

  async loadWorker(worker) {
    if (worker.loaded) return;
    if (!worker.loadPromise) {
      const previousLoad = this.loadingChain;
      worker.loadPromise = previousLoad
        .then(() => worker.decoder.load())
        .then(() => {
          worker.loaded = true;
        })
        .finally(() => {
          worker.loadPromise = null;
        });
      this.loadingChain = worker.loadPromise.catch(() => {});
    }
    await worker.loadPromise;
  }

  acquire() {
    const free = this.workers.find(worker => !worker.busy);
    if (free) {
      free.busy = true;
      return Promise.resolve(free);
    }
    return new Promise(resolve => this.waiters.push(resolve));
  }

  release(worker) {
    const next = this.waiters.shift();
    if (next) {
      // Stays busy — ownership passes straight to the next waiter.
      next(worker);
      return;
    }
    worker.busy = false;
  }

  get busyCount() {
    return this.workers.filter(worker => worker.busy).length;
  }

  get queueLength() {
    return this.waiters.length;
  }
}
