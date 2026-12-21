import { DIRECT_MESSAGE_KIND, GIFT_WRAP_KIND } from './directMessages';
import { HistoryPrefetch } from './historyPrefetch';
import { connectInboxNdk, fetchEventsWithTimeout, type FetchResult, type InboxReader } from './ndkClient';

const inboxes = new WeakMap<Pick<InboxReader, 'subscribe'>, HistoryPrefetch<FetchResult>>();
const legacyLimit = 200;

// A wrap arriving after the list query may carry a reaction or removal.
// Include it in the next ordered history pass, even if it writes no chat row.
export function invalidateGiftHistory(inbox: Pick<InboxReader, 'subscribe'>, owner: string) {
  inboxes.get(inbox)?.invalidate(owner);
}

function queries(inbox: InboxReader, owner: string) {
  const cache = inboxes.get(inbox) ?? new HistoryPrefetch<FetchResult>();
  inboxes.set(inbox, cache);
  const incoming = (peer?: string) => fetchEventsWithTimeout(inbox, {
    kinds: [DIRECT_MESSAGE_KIND], '#p': [owner], ...(peer && { authors: [peer] }), limit: legacyLimit,
  }, { groupable: false });
  const outgoing = (peer?: string) => fetchEventsWithTimeout(inbox, {
    kinds: [DIRECT_MESSAGE_KIND], authors: [owner], ...(peer && { '#p': [peer] }), limit: legacyLimit,
  }, { groupable: false });
  const wraps = () => fetchEventsWithTimeout(inbox, {
    kinds: [GIFT_WRAP_KIND], '#p': [owner], limit: 500,
  }, { groupable: false });
  return { cache, incoming, outgoing, wraps };
}

// Do not disclose the contact list to relays. A full account-wide legacy
// batch may omit a peer's history, so fall back to the scoped query on open.
export function prefetchDmHistory(privateKey: string, owner: string) {
  let cancelled = false;
  void connectInboxNdk(privateKey).then(inbox => {
    if (cancelled) return;
    const { cache, incoming, outgoing, wraps } = queries(inbox, owner);
    const complete = (result: FetchResult) => !result.failure && !result.timedOut;
    const untruncated = (result: FetchResult) => complete(result) && result.events.size < legacyLimit;
    void cache.warm(owner + ':in', incoming, untruncated);
    void cache.warm(owner + ':out', outgoing, untruncated);
    void cache.warm(owner, wraps, complete);
  }).catch(() => {}); // Opening a conversation retries connection failures.
  return () => { cancelled = true; };
}

export async function fetchDmHistory(inbox: InboxReader, owner: string, peer: string, retry: boolean) {
  const { cache, incoming, outgoing, wraps } = queries(inbox, owner);
  const read = (key: string, query: () => Promise<FetchResult>) => retry ? query() : cache.open(key, query);
  const [received, sent, gifts] = await Promise.all([
    read(owner + ':in', () => incoming(peer)),
    read(owner + ':out', () => outgoing(peer)),
    read(owner, wraps),
  ]);
  return [
    { ...received, events: new Set([...received.events].filter(event => event.pubkey === peer)) },
    { ...sent, events: new Set([...sent.events].filter(event => event.tags.some(tag => tag[0] === 'p' && tag[1] === peer))) },
    gifts,
  ];
}
