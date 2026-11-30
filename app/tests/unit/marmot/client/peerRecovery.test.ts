import { afterEach, expect, it, vi } from 'vitest';
import { groupPeerRecovery } from '@/src/lib/marmot/client/peerRecovery';

afterEach(() => { vi.useRealTimers(); });

it('retries a missing peer and failed listener independently while ordinary group sync is stalled', async () => {
  vi.useFakeTimers();
  const stop = vi.fn();
  const respond = vi.fn().mockRejectedValueOnce(Error('connection refused')).mockResolvedValue(stop);
  const request = vi.fn().mockResolvedValueOnce({ timedOut: true, moreAvailable: false, recovered: 0 })
    .mockResolvedValue({ timedOut: false, moreAvailable: false, recovered: 1 });
  const report = vi.fn();
  const update = groupPeerRecovery({ respond, request }, { id: 'g', relays: ['bad://[', 'wss://group'] },
    ['wss://account'], true, () => true, report);
  update({ membership: 'member', writable: false, fence: { state: 'clear' }, sync: 'syncing' });
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledExactlyOnceWith({ groupId: 'g', relays: ['wss://group/', 'wss://account/'] });
  expect(report).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(respond).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(request).toHaveBeenCalledTimes(2);
  update();
  expect(stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('serializes requests across a reconnect and stops probing a quiet group', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const silent = { recovered: 0, timedOut: true, moreAvailable: false, requestId: 'probe' };
  const request = vi.fn().mockResolvedValue(silent).mockImplementationOnce(
    () => new Promise(resolve => { finish = () => resolve(silent); }),
  );
  const respond = vi.fn().mockResolvedValue(vi.fn());
  let reconnect!: () => void;
  const update = groupPeerRecovery({ respond, request }, { id: 'g', relays: ['wss://group'] },
    ['wss://alternate'], true, () => true, vi.fn(), (relays, listener) => {
      expect(relays).toContain('wss://alternate/');
      reconnect = listener;
    });
  const member = { membership: 'member', fence: { state: 'clear' } } as const;
  update({ ...member, writable: true, sync: 'synced' });
  await vi.advanceTimersByTimeAsync(0);
  update({ ...member, writable: false, sync: 'syncing' });
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
  // The new session gets an initial probe plus three retries.
  expect(request).toHaveBeenCalledTimes(5);
  expect(vi.getTimerCount()).toBe(0);
  reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(6);
  update();
});
