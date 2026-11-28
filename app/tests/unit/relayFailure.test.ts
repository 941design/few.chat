// @vitest-environment node
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type NDK from '@nostr-dev-kit/ndk';
import { fetchEventsWithTimeout } from '@/src/lib/ndkClient';
import { classifyRelayReason, describeRelayFailure } from '@/src/lib/relayFailure';
import { getCopy } from '@/src/lib/i18n';

it('displays only the relay host and localized diagnostic', () => {
  const issue = classifyRelayReason('error: relay needs serviceUrl to be configured before AUTH can work');
  const relay = 'wss://name:password@relay.test:8443/private-token?secret=yes';
  const message = describeRelayFailure(getCopy('de'), { issue, relay });
  expect(message).toContain('relay.test:8443');
  expect(message).toContain('fehlende Service-URL');
  for (const secret of ['name', 'password', 'private-token', 'secret']) expect(message).not.toContain(secret);
  expect(classifyRelayReason('restricted: unsupported event kind')).toBe('unsupported');
  expect(classifyRelayReason('error: AUTH signature verification failed')).not.toBe('serviceUrl');
});

function inbox(targets = ['wss://a.example', 'wss://b.example']) {
  const sub = Object.assign(new EventEmitter(), {
    stop: vi.fn(),
    eosesSeen: new Set<{ url: string }>(),
    relayFilters: new Map(targets.map(url => [url, []])),
  });
  const ndk = { subscribe: () => sub } as unknown as NDK;
  return { sub, result: fetchEventsWithTimeout(ndk, { kinds: [1059] }) };
}

it('reports the missing relay alongside available events on aggregate EOSE', async () => {
  const { sub, result } = inbox();
  const event = { id: 'stored' };
  sub.emit('event', event);
  sub.eosesSeen.add({ url: 'wss://a.example/' });
  sub.emit('eose');
  await expect(result).resolves.toMatchObject({
    failure: { issue: 'unavailable', relay: 'wss://b.example' }, events: new Set([event]),
  });
});

it('requires a real, matching EOSE to clear a recoverable auth refusal', async () => {
  const { sub, result } = inbox(['wss://a.example']);
  const relay = { url: 'wss://a.example/' };
  sub.emit('closed', relay, 'ERROR: auth-required: authenticate');
  sub.eosesSeen.add(relay);
  sub.emit('eose');
  await expect(result).resolves.toEqual({ events: new Set(), timedOut: false });

  const unconfirmed = inbox(['wss://a.example']);
  unconfirmed.sub.emit('eose');
  await expect(unconfirmed.result).resolves.toMatchObject({ failure: { issue: 'unavailable' } });
});
