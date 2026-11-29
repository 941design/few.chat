import { randomUUID } from 'node:crypto';
import type { BrowserContext, WebSocketRoute } from '@playwright/test';
import { verifyEvent, type Filter } from 'nostr-tools';

/** Add NIP-42 inbox access control in front of the isolated test relay, per socket. */
export async function requireInboxAuthentication(context: BrowserContext, relayUrl: string, recipient: string) {
  const sockets = new Set<WebSocketRoute>();
  let online = true;
  const trace = {
    publishedWraps: 0, identifiedPublishSockets: new Set<WebSocketRoute>(), denied: 0, authenticated: 0, retried: 0, giftWrapHistory: 0,
    setOnline(value: boolean) {
      online = value;
      if (!value) for (const socket of sockets) socket.close({ code: 1001, reason: 'Relay offline' });
    },
  };
  await context.routeWebSocket(url => url.href === new URL(relayUrl).href, client => {
    if (!online) { client.close({ code: 1001, reason: 'Relay offline' }); return; }
    sockets.add(client);
    const upstream = client.connectToServer();
    client.onClose((code, reason) => { sockets.delete(client); upstream.close({ code, reason }); });
    const challenge = randomUUID();
    const rejected = new Set<string>();
    let authenticated = false;
    let publishedWrap = false;
    client.onMessage(message => {
      const [cmd, id, ...filters] = JSON.parse(message.toString());
      if (cmd === 'AUTH') {
        authenticated = id.kind === 22242 && id.pubkey === recipient && verifyEvent(id)
          && id.tags.some(([tag, value]: string[]) => tag === 'challenge' && value === challenge)
          && id.tags.some(([tag, value]: string[]) => tag === 'relay' && new URL(value).href === new URL(relayUrl).href);
        if (authenticated) {
          trace.authenticated++;
          if (publishedWrap) trace.identifiedPublishSockets.add(client);
        }
        client.send(JSON.stringify(['OK', id.id, authenticated, authenticated ? '' : 'invalid: auth']));
        return;
      }
      if (cmd === 'EVENT' && id.kind === 1059) {
        publishedWrap = true;
        trace.publishedWraps++;
        if (authenticated) trace.identifiedPublishSockets.add(client);
      }
      const protectedRequest = cmd === 'REQ' && filters.some((filter: Filter) =>
        (filter.kinds?.some(k => k === 4 || k === 1059 || k === 21059) && filter['#p']?.includes(recipient))
        || (filter.kinds?.includes(4) && filter.authors?.includes(recipient)));
      if (protectedRequest && !authenticated) {
        trace.denied++;
        rejected.add(JSON.stringify(filters));
        client.send(JSON.stringify(['CLOSED', id, 'ERROR: auth-required: authenticate to read inbox']));
        client.send(JSON.stringify(['AUTH', challenge]));
        return;
      }
      if (protectedRequest && rejected.delete(JSON.stringify(filters))) trace.retried++;
      if (authenticated && protectedRequest && filters.some((filter: Filter) =>
        filter.kinds?.length === 1 && filter.kinds[0] === 1059 && (filter.limit ?? 0) > 0)) trace.giftWrapHistory++;
      upstream.send(message);
    });
  });
  return trace;
}
