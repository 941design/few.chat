import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { isDeviceWipeLockHeld, waitForDeviceWipeLockRelease, wipeRecoveryView, withDeviceWipeLock } from '@/src/lib/deviceWipeLock';

afterEach(() => vi.unstubAllGlobals());

it('serializes independent browser tabs without Web Locks and releases the turn after a failed clear', async () => {
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('navigator', {});
  const log: string[] = [];
  let release!: () => void;
  let entered!: () => void;
  const running = new Promise<void>(resolve => { entered = resolve; });
  const first = withDeviceWipeLock(async () => {
    log.push('first');
    entered();
    await new Promise<void>(resolve => { release = resolve; });
    throw new Error('clear failed');
  });
  await running;
  const second = withDeviceWipeLock(async () => { log.push('second'); });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(log).toEqual(['first']);
  release();
  await expect(first).rejects.toThrow('clear failed');
  await second;
  expect(log).toEqual(['first', 'second']);
});

/** Minimal Web Locks fake: exclusive, FIFO, supports ifAvailable. */
function fakeLocks() {
  let held = false;
  const waiters: Array<() => void> = [];
  const grant = async (cb: (l: unknown) => Promise<unknown>) => {
    held = true;
    try { return await cb({}); } finally {
      held = false;
      waiters.shift()?.();
    }
  };
  return {
    request: async (_n: string, a: unknown, b?: (l: unknown) => Promise<unknown>) => {
      const opts = typeof a === 'function' ? {} : (a as { ifAvailable?: boolean });
      const cb = (typeof a === 'function' ? a : b) as (l: unknown) => Promise<unknown>;
      if (held && opts.ifAvailable) return cb(null);
      if (held) await new Promise<void>(r => waiters.push(r));
      return grant(cb);
    },
  };
}

it('reports a running wipe in another context as lock held, and an idle lock as free', async () => {
  vi.stubGlobal('navigator', { locks: fakeLocks() });
  expect(await isDeviceWipeLockHeld()).toBe(false);
  let release!: () => void;
  let entered!: () => void;
  const running = new Promise<void>(r => { entered = r; });
  const wipe = withDeviceWipeLock(async () => {
    entered();
    await new Promise<void>(r => { release = r; });
  });
  await running;
  expect(await isDeviceWipeLockHeld()).toBe(true);
  let freed = false;
  const waited = waitForDeviceWipeLockRelease().then(() => { freed = true; });
  await new Promise(r => setTimeout(r, 10));
  expect(freed).toBe(false);
  release();
  await wipe;
  await waited;
  expect(freed).toBe(true);
  expect(await isDeviceWipeLockHeld()).toBe(false);
});

it('cannot probe without Web Locks and reports no wipe running', async () => {
  vi.stubGlobal('navigator', {});
  expect(await isDeviceWipeLockHeld()).toBe(false);
  await waitForDeviceWipeLockRelease();
});

it('decides what a tab with a wipe marker shows from lock and marker state', () => {
  expect(wipeRecoveryView({ probed: false, lockHeld: false, markerPresent: true })).toBe('none');
  expect(wipeRecoveryView({ probed: true, lockHeld: true, markerPresent: true })).toBe('progress');
  expect(wipeRecoveryView({ probed: true, lockHeld: true, markerPresent: false })).toBe('progress');
  expect(wipeRecoveryView({ probed: true, lockHeld: false, markerPresent: true })).toBe('recovery');
  expect(wipeRecoveryView({ probed: true, lockHeld: false, markerPresent: false })).toBe('reload');
});
