import type { GroupAvailability, MarmotClient, MarmotGroup } from '@941design/marmot';

import type { RecoveryPolicy } from './relayRepair';
import type { ClientTransport } from './transport';
import { canonicalRelayUrl } from './relayUrl';

const INITIAL_RETRY_MS = 60_000;
const MAX_REQUEST_RETRIES = 3;
const MAX_RETRY_MS = 15 * 60_000;

export function groupPeerRecovery(
  recovery: MarmotClient['recovery'],
  group: Pick<MarmotGroup, 'id' | 'relays'>,
  accountRelays: readonly string[],
  restored: boolean,
  leaseHeld: () => boolean,
  report: (error: unknown) => void,
  onReconnect?: ClientTransport['onPublicRelayRecovered'],
  recoveryRelays?: RecoveryPolicy,
) {
  let stopSession: (() => void) | undefined;
  let previousSync: GroupAvailability['sync'] | undefined;
  let needsRequest = restored;
  let previousRelays: string[] = [];
  // The SDK has no per-request abort. A replacement session must wait for the
  // previous request's deadline or reply before asking from its new local tip.
  let inFlight: ReturnType<MarmotClient['recovery']['request']> | undefined;

  return (availability?: GroupAvailability) => {
    if (!availability || availability.fence.state !== 'clear' || availability.membership !== 'member' || !leaseHeld()) {
      stopSession?.();
      stopSession = undefined;
      return;
    }
    // A personal relay is not authorization to expose a private group's recovery tag.
    // The fallback for groups with no explicit routing matches the SDK's delivery policy.
    const canonical = (urls: readonly string[]) =>
      [...new Set(urls.map(canonicalRelayUrl).filter((url): url is string => url !== undefined))];
    const groupRelays = canonical(group.relays);
    const approved = canonical(recoveryRelays?.(group.relays) ?? []);
    const routes = group.relays.length ? groupRelays : canonical(accountRelays);
    const relays = [...new Set([...routes.slice(0, 8), ...approved, ...routes])].slice(0, 16);
    const gap = previousSync === 'synced' && availability.sync === 'syncing';
    previousSync = availability.sync;
    if (stopSession && !gap && relays.length === previousRelays.length &&
        relays.every((relay, index) => relay === previousRelays[index])) return;
    stopSession?.();
    previousRelays = relays;
    const options = { groupId: group.id, relays };
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && leaseHeld();
    let stopResponder: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = INITIAL_RETRY_MS;
    let retries = 0;
    let running = false;
    let request = needsRequest;
    needsRequest = true;
    stopSession = () => {
      controller.abort();
      clearTimeout(timer);
      stopResponder?.();
    };

    async function run() {
      if (!active() || !relays.length || running) return;
      running = true;
      if (!stopResponder) {
        try {
          const stop = await recovery.respond(options);
          if (!active()) { stop(); return; }
          stopResponder = stop;
        } catch (error) {
          if (active()) report(error);
        }
      }
      try {
        if (request && inFlight) await inFlight.catch(() => undefined);
        while (active() && request) {
          inFlight = recovery.request(options);
          const result = await inFlight.finally(() => { inFlight = undefined; });
          // A timeout can mean a qualified peer is still offline. Probe again
          // with backoff. A verified complete reply needs no further request.
          if (result.timedOut || result.recovered === 0) break;
          retries = 0;
          request = result.moreAvailable;
        }
      } catch (error) {
        if (active()) report(error);
      }
      // A fully caught-up peer deliberately sends no reply. Limit probes on a
      // quiet group, while keeping its responder available to other members.
      running = false;
      if (request) {
        if (retries >= MAX_REQUEST_RETRIES) request = false;
        else retries++;
      }
      if (active() && (request || !stopResponder)) {
        timer = setTimeout(() => { void run(); }, delay);
        delay = Math.min(delay * 2, MAX_RETRY_MS);
      }
    }
    onReconnect?.(relays, () => {
      if (!active()) return;
      clearTimeout(timer);
      request = true;
      retries = 0;
      delay = INITIAL_RETRY_MS;
      void Promise.resolve().then(run);
    }, controller.signal);
    // The SDK delivers the first availability snapshot in a reentrancy guard.
    void Promise.resolve().then(run);
  };
}
