import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueueFullError, Semaphore } from './semaphore';

const neverAborted = new AbortController().signal;

test('hands a released permit to the longest waiter', async () => {
  const semaphore = new Semaphore(1, 2);
  const order: string[] = [];
  await semaphore.acquire(neverAborted);
  const first = semaphore.acquire(neverAborted).then(() => order.push('first'));
  const second = semaphore
    .acquire(neverAborted)
    .then(() => order.push('second'));
  semaphore.release();
  await first;
  semaphore.release();
  await second;
  assert.deepEqual(order, ['first', 'second']);
  semaphore.release();
  assert.equal(semaphore.getAvailablePermits(), 1);
});

test('refuses a waiter beyond the queue limit', async () => {
  const semaphore = new Semaphore(1, 1);
  await semaphore.acquire(neverAborted);
  void semaphore.acquire(neverAborted);
  await assert.rejects(semaphore.acquire(neverAborted), QueueFullError);
});

test('an aborted waiter leaves the queue and never takes a permit', async () => {
  const semaphore = new Semaphore(1, 1);
  await semaphore.acquire(neverAborted);
  const controller = new AbortController();
  const abandoned = semaphore.acquire(controller.signal);
  controller.abort(new Error('gone'));
  await assert.rejects(abandoned, /gone/);
  assert.equal(semaphore.getQueueLength(), 0);
  semaphore.release();
  assert.equal(semaphore.getAvailablePermits(), 1);
});
