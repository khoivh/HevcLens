import assert from 'node:assert/strict';
import test from 'node:test';

import { RenderScheduler } from '../js/grid/render-scheduler.mjs';

// A controllable frame source: frames fire only when tick() is called.
function createHarness() {
  let clock = 0;
  const queued = [];
  const scheduler = new RenderScheduler({
    requestFrame: cb => queued.push(cb),
    now: () => clock,
  });
  return {
    scheduler,
    advance(ms) { clock += ms; },
    // Fire the next queued frame callback, if any.
    frame() {
      const cb = queued.shift();
      if (cb) cb(clock);
    },
    pendingFrames: () => queued.length,
  };
}

test('a registered callback runs once per animation frame', () => {
  const h = createHarness();
  let calls = 0;
  h.scheduler.add(() => { calls++; });

  h.frame();
  h.frame();
  h.frame();

  assert.equal(calls, 3);
});

test('the callback receives the current time', () => {
  const h = createHarness();
  const seen = [];
  h.scheduler.add(now => seen.push(now));

  h.advance(16); h.frame();
  h.advance(16); h.frame();

  assert.deepEqual(seen, [16, 32]);
});

test('unregistering stops further callbacks', () => {
  const h = createHarness();
  let calls = 0;
  const remove = h.scheduler.add(() => { calls++; });

  h.frame();
  remove();
  h.frame();
  h.frame();

  assert.equal(calls, 1);
});

test('the loop stops requesting frames once empty and restarts on add', () => {
  const h = createHarness();
  const remove = h.scheduler.add(() => {});

  h.frame(); // reschedules
  assert.equal(h.pendingFrames(), 1);
  remove();
  h.frame(); // sees empty set, does not reschedule
  assert.equal(h.pendingFrames(), 0);

  // A fresh registration must restart the loop.
  h.scheduler.add(() => {});
  assert.equal(h.pendingFrames(), 1);
});

test('multiple tiles all run on the one loop', () => {
  const h = createHarness();
  const calls = [0, 0, 0];
  calls.forEach((_, i) => h.scheduler.add(() => { calls[i]++; }));

  h.frame();
  h.frame();

  assert.deepEqual(calls, [2, 2, 2]);
});

test('a throwing callback does not stop the others or the loop', () => {
  const h = createHarness();
  let good = 0;
  h.scheduler.add(() => { throw new Error('tile blew up'); });
  h.scheduler.add(() => { good++; });

  h.frame();
  h.frame();

  assert.equal(good, 2);
  assert.equal(h.pendingFrames(), 1); // loop kept going
});
