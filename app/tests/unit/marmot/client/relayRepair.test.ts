import { afterEach, expect, it, vi } from 'vitest';
import { groupRecoverySettings } from '@/src/lib/relay';
import { maintainTransitionCopies, scheduleRelayRepair } from '@/src/lib/marmot/client/relayRepair';
import { groupPeerRecovery } from '@/src/lib/marmot/client/peerRecovery';
import { ORIGINAL_PUBLIC_RELAYS as old, PUBLIC_RECOVERY_RELAYS as added, PUBLIC_RELAYS } from '@/src/types';

const ready = { membership: 'member', writable: true, fence: { state: 'clear' }, sync: 'synced' } as const;
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('gives legacy and updated public accounts the same history routes, without changing saved settings', () => {
  for (const account of [old, added, PUBLIC_RELAYS]) {
    const policy = groupRecoverySettings(account)!.recoveryRelays;
    expect(policy([old[1] + '/', old[0]])).toEqual(added);
    for (const other of [[], [old[0]], [old[0], old[0]], [...old, 'wss://private'], PUBLIC_RELAYS,
      [old[0], old[1] + '/private'], [old[0], old[1] + '.example']]) expect(policy(other)).toEqual([]);
  }
  expect(groupRecoverySettings(['ws://localhost'])!.recoveryRelays(old)).toEqual(added);
  vi.stubEnv('NEXT_PUBLIC_LAN_RELAY_PROXY', '1');
  expect(groupRecoverySettings(old)).toBeUndefined();
});

it('includes the common recovery relays for requesting and responding before the group update', async () => {
  const request = vi.fn().mockResolvedValue({ timedOut: true });
  const respond = vi.fn().mockResolvedValue(vi.fn());
  const observe = groupPeerRecovery({ request, respond }, { id: 'group', relays: old }, old, true,
    () => true, vi.fn(), undefined, groupRecoverySettings(old)!.recoveryRelays);
  observe(ready);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  observe();
  for (const call of [request, respond]) expect(call.mock.calls[0][0].relays).toEqual([...old, ...added].map(url => url + '/'));
});

it('staggers admins, backs off after failure and stops when the route changes', async () => {
  vi.useFakeTimers();
  const report = vi.fn();
  const group = {
    relays: [...old] as string[], activeAdmins: () => ['b', 'a'],
    expandRelays: vi.fn().mockRejectedValueOnce(Error('busy')).mockImplementation(async () => { group.relays = [...PUBLIC_RELAYS]; }),
  };
  const { observe } = scheduleRelayRepair(group, 'b', groupRecoverySettings(old)!.recoveryRelays, () => true, report);
  observe(ready);
  observe(ready);
  await vi.advanceTimersByTimeAsync(39_999);
  expect(group.expandRelays).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(report).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(group.expandRelays).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['lease', 'demotion', 'ended', 'member', 'sync', 'other-admin'])('cancels repair on %s', async reason => {
  vi.useFakeTimers();
  let active = true;
  let admins = ['a'];
  const group = { relays: [...old] as string[], activeAdmins: () => admins, expandRelays: vi.fn() };
  const { observe } = scheduleRelayRepair(group, reason === 'member' ? 'b' : 'a', groupRecoverySettings(old)!.recoveryRelays, () => active, vi.fn());
  observe(ready);
  if (reason === 'lease') active = false;
  if (reason === 'demotion') admins = [];
  if (reason === 'ended') observe();
  if (reason === 'sync') observe({ ...ready, writable: false, sync: 'syncing' });
  if (reason === 'other-admin') group.relays = [...PUBLIC_RELAYS];
  await vi.advanceTimersByTimeAsync(120_000);
  expect(group.expandRelays).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('sends private group recovery traffic only to authenticated group relays', async () => {
  const request = vi.fn().mockResolvedValue({ timedOut: true });
  const respond = vi.fn().mockResolvedValue(vi.fn());
  const settings = groupRecoverySettings(PUBLIC_RELAYS)!;
  const observe = groupPeerRecovery({ request, respond }, { id: 'group', relays: ['wss://private.example'] },
    settings.peerRelays, true, () => true, vi.fn(), undefined, settings.recoveryRelays);
  observe(ready);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  observe();
  for (const fn of [request, respond]) expect(fn.mock.calls[0][0].relays).toEqual(['wss://private.example/']);
});

it('notices a promotion without an availability change', async () => {
  vi.useFakeTimers();
  const group = { relays: old, activeAdmins: vi.fn().mockReturnValue([]), expandRelays: vi.fn() };
  const repair = scheduleRelayRepair(group, 'a', groupRecoverySettings(old)!.recoveryRelays, () => true, vi.fn());
  repair.observe(ready);
  group.activeAdmins.mockReturnValue(['a']);
  repair.changed();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(group.expandRelays).toHaveBeenCalledOnce();
  repair.observe();
});

it('checks new epochs promptly, coalesces notifications and aborts a pending copy on teardown', async () => {
  vi.useFakeTimers();
  const copy = vi.fn().mockResolvedValue(old);
  const group = { epoch: BigInt(3), relays: old, activeAdmins: () => ['a'], repairTransitionCopies: copy };
  const repair = maintainTransitionCopies(group, 'a', () => true, vi.fn());
  repair.observe(ready);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(copy).toHaveBeenCalledOnce();
  repair.changed();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(copy).toHaveBeenCalledOnce();
  group.epoch++;
  repair.changed();
  repair.changed();
  copy.mockImplementationOnce((signal: AbortSignal) =>
    new Promise(resolve => signal.addEventListener('abort', () => resolve([]))));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(copy).toHaveBeenCalledTimes(2);
  repair.observe();
  expect(copy.mock.calls[1][0].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('rotates only exact distinct public group routes, never personal or private lists', () => {
  const policy = groupRecoverySettings(['wss://private.example'])!.rotationRelays;
  const spare = 'wss://relay.nostr.net';
  expect(policy([...PUBLIC_RELAYS].reverse().map(url => url + '/'))).toEqual([spare]);
  for (const removed of PUBLIC_RELAYS) {
    const current = [...PUBLIC_RELAYS.filter(url => url !== removed), spare];
    expect(policy(current)).toEqual([removed]);
  }
  for (const route of [old, [], [...PUBLIC_RELAYS, spare], [...old, ...old],
    [...old, added[0], added[1] + '/private'], [...old, added[0], 'wss://example.test']]) {
    expect(policy(route)).toEqual([]);
  }
});
