import { randomUUID } from 'node:crypto';
import type { BrowserContext } from '@playwright/test';
import { verifyEvent, type Filter } from 'nostr-tools';

/** Add NIP-42 inbox access control in front of the isolated test relay, per socket. */
export async function requireInboxAuthentication(context: BrowserContext, relayUrl: string, recipient: string) {
  const trace = { denied: 0, authenticated: 0, retried: 0 };
  await context.routeWebSocket(url => url.href === new URL(relayUrl).href, client => {
    const upstream = client.connectToServer();
    const challenge = randomUUID();
    const rejected = new Set<string>();
    let authenticated = false;
    client.onMessage(message => {
      const [cmd, id, ...filters] = JSON.parse(message.toString());
      if (cmd === 'AUTH') {
        authenticated = id.kind === 22242 && id.pubkey === recipient && verifyEvent(id)
          && id.tags.some(([tag, value]: string[]) => tag === 'challenge' && value === challenge)
          && id.tags.some(([tag, value]: string[]) => tag === 'relay' && new URL(value).href === new URL(relayUrl).href);
        if (authenticated) trace.authenticated++;
        client.send(JSON.stringify(['OK', id.id, authenticated, authenticated ? '' : 'invalid: auth']));
        return;
      }
      const protectedRequest = cmd === 'REQ' && filters.some((filter: Filter) =>
        filter.kinds?.some(k => k === 4 || k === 1059) && filter['#p']?.includes(recipient));
      if (protectedRequest && !authenticated) {
        trace.denied++;
        rejected.add(JSON.stringify(filters));
        client.send(JSON.stringify(['CLOSED', id, 'ERROR: auth-required: authenticate to read inbox']));
        client.send(JSON.stringify(['AUTH', challenge]));
        return;
      }
      if (protectedRequest && rejected.delete(JSON.stringify(filters))) trace.retried++;
      upstream.send(message);
    });
  });
  return trace;
}
