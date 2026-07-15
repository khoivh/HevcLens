// A single requestAnimationFrame loop that paces every tile's frames.
//
// The old design gave each tile its own setTimeout chain. With 16 tiles that is
// 16 independent timers competing for the main thread; browsers coalesce and
// throttle timers unevenly, so frame intervals jitter and playback stutters even
// when decode keeps up. One rAF loop aligns all tiles to the compositor's paint
// clock: each tile registers a callback that fires at most once per animation
// frame, and the tile decides from its own clock which frame index is due.

export class RenderScheduler {
  constructor({ requestFrame, now }) {
    this.requestFrame = requestFrame;
    this.now = now;
    this.callbacks = new Set();
    this.running = false;
  }

  // `callback(nowMs)` runs once per animation frame while registered. It should
  // paint whatever frame is due and return quickly.
  add(callback) {
    this.callbacks.add(callback);
    this.ensureRunning();
    return () => this.callbacks.delete(callback);
  }

  ensureRunning() {
    if (this.running) return;
    this.running = true;
    this.requestFrame(this.tick);
  }

  tick = () => {
    if (this.callbacks.size === 0) {
      this.running = false;
      return;
    }
    const nowMs = this.now();
    // Snapshot so a callback that unregisters mid-tick does not disturb iteration.
    for (const callback of [...this.callbacks]) {
      try {
        callback(nowMs);
      } catch (_) {
        // A failing tile must not kill the shared loop.
      }
    }
    this.requestFrame(this.tick);
  };
}
