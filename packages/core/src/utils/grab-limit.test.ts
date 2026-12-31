import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { limitGrab } from './grab-limit.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('limitGrab', () => {
  test('runs one grab at a time per indexer, in order', async () => {
    const order: string[] = [];
    const first = deferred();
    const a = limitGrab('https://geek.example/api?t=get&id=1', async () => {
      order.push('a start');
      await first.promise;
      order.push('a end');
    });
    const b = limitGrab('https://geek.example/api?t=get&id=2', async () => {
      order.push('b');
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, ['a start']);
    first.resolve();
    await Promise.all([a, b]);
    assert.deepEqual(order, ['a start', 'a end', 'b']);
  });

  test('does not hold back other indexers', async () => {
    const held = deferred();
    const a = limitGrab('https://one.example/api?id=1', () => held.promise);
    let ran = false;
    await limitGrab('https://two.example/api?id=1', async () => {
      ran = true;
    });
    assert.equal(ran, true);
    held.resolve();
    await a;
  });

  test('frees the slot when a grab fails', async () => {
    await assert.rejects(
      limitGrab('https://fail.example/api?id=1', async () => {
        throw new Error('429');
      })
    );
    assert.equal(
      await limitGrab('https://fail.example/api?id=2', async () => 'ok'),
      'ok'
    );
  });

  test('drops a waiting grab whose signal aborts', async () => {
    const held = deferred();
    const a = limitGrab('https://abort.example/api?id=1', () => held.promise);
    const controller = new AbortController();
    let ran = false;
    const b = limitGrab(
      'https://abort.example/api?id=2',
      async () => {
        ran = true;
      },
      controller.signal
    );
    controller.abort();
    await assert.rejects(b);
    held.resolve();
    await a;
    assert.equal(ran, false);
    assert.equal(
      await limitGrab('https://abort.example/api?id=3', async () => 'ok'),
      'ok'
    );
  });
});
