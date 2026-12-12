import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { withDeviceWipeLock } from '@/src/lib/deviceWipeLock';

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
