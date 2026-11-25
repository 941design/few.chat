// @vitest-environment node
/** The per-account Web Lock and in-process queue behind the claim (AC-DEP-12, VQ-S3-001, VQ-S3-006). */
import { describe, expect, it } from 'vitest';
import { serialByKey, withAccountLock } from '@/src/lib/marmot/deprecation/serial';

const ACCOUNT = 'AB'.repeat(32);

describe('withAccountLock', () => {
  it('requests an exclusive lock named by the lower-cased account, so accounts never share a lock', async () => {
    const names: string[] = [];
    const locks = { request: async <T,>(name: string, _options: unknown, cb: () => Promise<T>) => { names.push(name); return cb(); } };
    await withAccountLock(ACCOUNT, async () => 1, locks);
    await withAccountLock('cd'.repeat(32), async () => 2, locks);
    expect(names).toEqual([`few-legacy-claim:${'ab'.repeat(32)}`, `few-legacy-claim:${'cd'.repeat(32)}`]);
  });

  it('runs the task without a Web Lock manager (not a vacuous no-op) and returns its value', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: undefined, configurable: true });
    try {
      await expect(withAccountLock(ACCOUNT, async () => 'ran')).resolves.toBe('ran');
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original); else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  it('runs the task once when the lock request is refused before it started, and propagates a task failure once', async () => {
    let runs = 0;
    const refusing = { request: async () => { throw new DOMException('denied', 'SecurityError'); } };
    await expect(withAccountLock(ACCOUNT, async () => ++runs, refusing as never)).resolves.toBe(1);
    const failure = new Error('task');
    const locks = { request: async <T,>(_n: string, _o: unknown, cb: () => Promise<T>) => cb() };
    let attempts = 0;
    await expect(withAccountLock(ACCOUNT, async () => { attempts++; throw failure; }, locks)).rejects.toBe(failure);
    expect(attempts).toBe(1);
  });

  it('stops waiting for a lock another tab holds after the bound and runs the idempotent task itself, once', async () => {
    let runs = 0;
    // A lock that is never granted: it only settles when its wait is aborted.
    const held = {
      request: <T,>(_n: string, options: { signal?: AbortSignal }, _cb: () => Promise<T>) => new Promise<T>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')));
      }),
    };
    await expect(withAccountLock(ACCOUNT, async () => ++runs, held, 20)).resolves.toBe(1);
    expect(runs).toBe(1);
  });

  it('does not abort a granted lock when the bound passes while the task runs', async () => {
    const locks = { request: async <T,>(_n: string, _o: unknown, cb: () => Promise<T>) => cb() };
    await expect(withAccountLock(ACCOUNT, () => new Promise<string>((r) => setTimeout(() => r('late'), 60)), locks, 20)).resolves.toBe('late');
  });

  it('serialises overlapping runs of one account in order and lets a failing run release the queue', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = withAccountLock(ACCOUNT, async () => { order.push('first:start'); await gate; order.push('first:end'); });
    const second = withAccountLock(ACCOUNT, async () => { order.push('second'); throw new Error('boom'); });
    const third = withAccountLock(ACCOUNT, async () => { order.push('third'); });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['first:start']);
    release();
    await first;
    await expect(second).rejects.toThrow('boom');
    await third;
    expect(order).toEqual(['first:start', 'first:end', 'second', 'third']);
  });
});

describe('serialByKey', () => {
  it('runs different keys concurrently and one key in FIFO order', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const a1 = serialByKey('a', async () => { order.push('a1'); await gate; });
    const a2 = serialByKey('a', async () => { order.push('a2'); });
    const b = serialByKey('b', async () => { order.push('b'); });
    await b;
    expect(order).toEqual(['a1', 'b']);
    release();
    await Promise.all([a1, a2]);
    expect(order).toEqual(['a1', 'b', 'a2']);
  });
});
