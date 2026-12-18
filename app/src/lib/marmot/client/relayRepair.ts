import type { GroupAvailability, MarmotGroup } from '@941design/marmot';

export type RecoveryPolicy = (current: readonly string[]) => readonly string[];

type RepairGroup = Pick<MarmotGroup, 'relays' | 'activeAdmins' | 'expandRelays'>;

/**
 * Wait for a complete history pass and give the elected admin a head start.
 * The durable SDK operation rechecks authority, route and pending work on its group queue.
 * A later admin can take over without needing presence information about the first one.
 */
export function scheduleRelayRepair(
  group: RepairGroup, account: string, policy: RecoveryPolicy,
  active: () => boolean, report: (error: unknown) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writable = false;
  let running = false;
  let failures = 0;
  function eligible() {
    return writable && active() && policy(group.relays).length > 0;
  }
  function schedule() {
    if (running || timer !== undefined || !eligible()) return;
    const rank = [...group.activeAdmins()].sort().indexOf(account);
    if (rank < 0) return;
    const delay = failures ? Math.min(900_000, 30_000 * 2 ** Math.min(failures, 5))
      : 10_000 + Math.min(rank, 10) * 30_000;
    timer = setTimeout(() => { void attempt().catch(report); }, delay);
  }
  async function attempt() {
    timer = undefined;
    if (!eligible() || !group.activeAdmins().includes(account)) return;
    running = true;
    try {
      await group.expandRelays();
    } catch (error) {
      if (writable && active()) report(error);
    } finally {
      running = false;
      failures++;
      schedule();
    }
  }
  function observe(availability?: GroupAvailability) {
    writable = !!availability?.writable && availability.fence.state === 'clear' &&
      availability.membership === 'member' && availability.sync === 'synced';
    if (!writable) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    schedule();
  }
  return { observe, changed: schedule };
}
