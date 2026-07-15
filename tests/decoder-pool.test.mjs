import assert from 'node:assert/strict';
import test from 'node:test';

import { DecoderPool } from '../js/grid/decoder-pool.mjs';

function createPool(size) {
  const loaded = [];
  let nextId = 0;
  const pool = new DecoderPool({
    size,
    createDecoder: () => {
      const id = nextId++;
      return { id, load: async () => loaded.push(id) };
    },
  });
  return { pool, loaded };
}

const deferred = () => {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
};

const flushAsync = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

test('load() initializes every worker in the pool', async () => {
  const { pool, loaded } = createPool(3);

  await pool.load();

  assert.equal(pool.size, 3);
  assert.deepEqual(loaded.sort(), [0, 1, 2]);
});

test('warmup() initializes only the first worker', async () => {
  const { pool, loaded } = createPool(3);

  await pool.warmup();

  assert.deepEqual(loaded, [0]);
});

test('concurrent tasks run in parallel while free workers remain', async () => {
  const { pool } = createPool(2);
  await pool.load();
  const first = deferred();
  const second = deferred();
  const running = [];

  const taskA = pool.withDecoder(async () => {
    running.push('a');
    await first.promise;
    return 'a';
  });
  const taskB = pool.withDecoder(async () => {
    running.push('b');
    await second.promise;
    return 'b';
  });

  await flushAsync();
  // Both workers were free, so neither task had to wait.
  assert.deepEqual(running, ['a', 'b']);
  assert.equal(pool.busyCount, 2);
  assert.equal(pool.queueLength, 0);

  first.resolve();
  second.resolve();
  assert.deepEqual(await Promise.all([taskA, taskB]), ['a', 'b']);
});

test('a task queues when every worker is busy and runs once one frees', async () => {
  const { pool } = createPool(1);
  await pool.load();
  const blocker = deferred();
  const order = [];

  const held = pool.withDecoder(async () => {
    order.push('held');
    await blocker.promise;
  });

  const queued = pool.withDecoder(async () => {
    order.push('queued');
  });

  await flushAsync();
  assert.deepEqual(order, ['held']);
  assert.equal(pool.queueLength, 1);

  blocker.resolve();
  await held;
  await queued;

  assert.deepEqual(order, ['held', 'queued']);
  assert.equal(pool.queueLength, 0);
  assert.equal(pool.busyCount, 0);
});

test('a worker is released back to the pool when its task throws', async () => {
  const { pool } = createPool(1);
  await pool.load();

  await assert.rejects(
    pool.withDecoder(async () => { throw new Error('decode failed'); }),
    /decode failed/,
  );

  assert.equal(pool.busyCount, 0);
  // The pool must still be usable; a failed decode should not leak a worker.
  assert.equal(await pool.withDecoder(async decoder => decoder.id), 0);
});

test('each queued task receives a decoder rather than being dropped', async () => {
  const { pool } = createPool(2);
  await pool.load();
  const blockers = [deferred(), deferred()];

  const held = blockers.map(blocker =>
    pool.withDecoder(async () => { await blocker.promise; }),
  );
  const queued = [0, 1, 2].map(index =>
    pool.withDecoder(async decoder => 'task' + index + ':worker' + decoder.id),
  );

  await Promise.resolve();
  assert.equal(pool.queueLength, 3);

  blockers.forEach(blocker => blocker.resolve());
  await Promise.all(held);
  const results = await Promise.all(queued);

  assert.equal(results.length, 3);
  for (const result of results) assert.match(result, /^task\d:worker[01]$/);
  assert.equal(pool.busyCount, 0);
});

test('withDecoder lazily loads the pool once before running tasks', async () => {
  const loaded = [];
  let nextId = 0;
  const gate = deferred();
  const pool = new DecoderPool({
    size: 2,
    createDecoder: () => {
      const id = nextId++;
      return {
        id,
        load: async () => {
          loaded.push(id);
          await gate.promise;
        },
      };
    },
  });
  const ran = [];

  const first = pool.withDecoder(async decoder => {
    ran.push(decoder.id);
  });
  const second = pool.withDecoder(async decoder => {
    ran.push(decoder.id);
  });

  await flushAsync();
  assert.deepEqual(loaded, [0]);
  assert.deepEqual(ran, []);

  gate.resolve();
  await Promise.all([first, second]);

  assert.equal(loaded.length, 2);
  assert.deepEqual(loaded.sort(), [0, 1]);
  assert.equal(ran.length, 2);
});
