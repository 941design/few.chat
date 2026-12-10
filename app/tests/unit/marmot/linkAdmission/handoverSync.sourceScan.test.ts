/**
 * Boundary and wiring rules of module `handover-sync` (S5; architecture.md Module Map, lead notes N-S2 / N-S4 / N-S11 / N-S12,
 * D-S1V). Source scans, by necessity: they pin import, logging, calling-context and wiring rules that no single behavioural
 * test can observe. Comments are stripped before matching. The behaviour behind every rule is pinned by the session tests.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../src');
const read = (file: string) => readFileSync(path.join(SRC, file), 'utf8');
const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:'"`])\/\/ .*$/gm, '$1');

const MODULE_FILES = [
  'lib/marmot/linkAdmission/handover.ts',
  'lib/marmot/linkAdmission/syncRequest.ts',
  'lib/marmot/linkAdmission/requestForwarding.ts',
  'lib/marmot/linkAdmission/ownDemotionDrop.ts',
  'lib/marmot/linkAdmission/handoverSync.ts',
] as const;
const code = Object.fromEntries(MODULE_FILES.map((file) => [file, strip(read(file))])) as Record<(typeof MODULE_FILES)[number], string>;
const membership = strip(read('lib/marmot/groupSessionMembership.ts'));
const importsOf = (source: string) => [...source.matchAll(/import\s+(type\s+)?([^;]*?)\s+from\s+'([^']+)'/g)].map((m) => ({ typeOnly: Boolean(m[1]), what: m[2], from: m[3] }));

/** The body of the first `{ ... }` that follows `start` in `source` (brace matched). */
function bodyAfter(source: string, start: RegExp): string {
  const found = start.exec(source);
  if (!found) return '';
  let i = source.indexOf('{', found.index + found[0].length - 1);
  const from = i;
  let depth = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') { depth -= 1; if (depth === 0) return source.slice(from, i + 1); }
  }
  return '';
}

describe('module boundaries', () => {
  it('finds every module file (the scan is not vacuous)', () => {
    for (const file of MODULE_FILES) expect(code[file].length, file).toBeGreaterThan(500);
  });

  it('imports only declared seams: the admin channel types and mapper, link records, the acceptance core types, tombstone types, S10 / S12 types', () => {
    const allowed = /^(@941design\/(marmot|nostr-events\/event)|nostr-tools\/pure|\.\/(adminChannel|adminChannelInbound|handover|linkAdmissionService|ownDemotionDrop|requestForwarding|syncRequest|tombstoneStore)|\.\.\/(inviteLinkStorage|joinRequestHandler|joinRequestStorage))$/;
    for (const file of MODULE_FILES) for (const imp of importsOf(code[file])) expect(imp.from, `${file}: ${imp.what}`).toMatch(allowed);
  });

  it('only the v1 transport touches gift-wrap or sendInboxRumor symbols (AC-CHAN-2)', () => {
    for (const file of MODULE_FILES) expect(code[file], file).not.toMatch(/sendInboxRumor|giftWrap|wrapEvent|unwrapAndOpen|createSeal|createWrap/);
  });

  it('never logs, never uses idb update(), never reads the raw listed admins, never names a link private key (D-S1V, N-S12)', () => {
    for (const file of MODULE_FILES) {
      expect(code[file], file).not.toMatch(/\bconsole\s*\./);
      expect(code[file], file).not.toMatch(/\bupdate\s*\(/);
      expect(code[file], file).not.toMatch(/\.admins\b/);
      expect(code[file], file).not.toMatch(/\bprivateKey\b|\bnsec\b|nsecEncode/);
    }
  });

  it('wire records are built only through the single mapper, after the replicability filter (N-S2)', () => {
    const handover = code['lib/marmot/linkAdmission/handover.ts'];
    expect(handover).toMatch(/isReplicableLink\(record, at\)/);
    expect(handover).toMatch(/toWireLinkRecord\(record\)/);
    expect(handover.indexOf('isReplicableLink(')).toBeLessThan(handover.indexOf('toWireLinkRecord('));
    // no hand-built wire record
    expect(handover).not.toMatch(/makerPubkey: record\.makerPubkey \?\? /);
  });

  it('the handover reads only the own account\'s records of the shared link store and sends approvals only when settled (N-S4)', () => {
    const handover = code['lib/marmot/linkAdmission/handover.ts'];
    expect(handover).toMatch(/record\.ownerPubkey\?\.toLowerCase\(\) === own/);
    expect(handover).toMatch(/tombstone\.kind === 'approved' && !deps\.isSettledApproval\(groupId, tombstone\.nonce, tombstone\.requester, tombstone\.addObserved === true\)/);
    // the tombstone's expiresAt is always carried
    expect((handover.match(/expiresAt: tombstone\.expiresAt/g) ?? []).length).toBe(2);
  });

  it('the demotion drop is scoped to the own account and keeps stubs and tombstones', () => {
    const drop = code['lib/marmot/linkAdmission/ownDemotionDrop.ts'];
    expect(drop).toMatch(/ownRecord\(record\)/);
    expect(drop).toMatch(/record\.expiredStub === true\) continue/);
    expect(drop).not.toMatch(/tombstone/i);
    // authority: only an explicit `false` from the active-admin check drops anything
    expect(drop).toMatch(/if \(admin === true\) return skipped\('still-admin'\)/);
    expect(drop).toMatch(/if \(admin === undefined\) return skipped\('group-unknown'\)/);
  });
});

describe('calling context (N-S12, N-S2): no inbound port awaits work it enqueued; nothing sends inside the frame', () => {
  const sync = code['lib/marmot/linkAdmission/handoverSync.ts'];

  it('onSyncRequest is synchronous: no async, no await, the answer goes through defer + launch', () => {
    const body = bodyAfter(sync, /onSyncRequest\(request: AdminInboundSyncRequest\): void \{/);
    expect(body.length).toBeGreaterThan(100);
    expect(body).not.toMatch(/\bawait\b|\basync function\b/);
    expect(body).toMatch(/deps\.defer\(async \(\) => \{ launch\(\(\) => sender\.send\(request\.groupId, request\.requester\)\); \}\)/);
  });

  it('the forwarded-request receiver never enqueues or defers anything (it awaits storage and the acceptance core only)', () => {
    const receiver = code['lib/marmot/linkAdmission/requestForwarding.ts'];
    const body = receiver.slice(receiver.indexOf('export function createForwardedRequestReceiver'));
    expect(body).not.toMatch(/defer|enqueue|setTimeout|channel\./);
  });

  it('the legacy forwarder starts its send only through defer, never inline in the handler', () => {
    const forwarding = code['lib/marmot/linkAdmission/requestForwarding.ts'];
    const wrapBody = bodyAfter(forwarding, /wrap\(inner: InboxRumorHandler\): InboxRumorHandler \{/);
    expect(wrapBody).toMatch(/deps\.defer\(async \(\) => \{/);
    expect(wrapBody).not.toMatch(/channel\.send/);
  });

  it('the promotion handover, the answers and the sync requests are launched (tracked, not awaited by the hook)', () => {
    expect(sync).toMatch(/launch\(\(\) => sender\.send\(change\.groupId, promoted\)\)/);
    expect(code['lib/marmot/linkAdmission/syncRequest.ts']).toMatch(/deps\.defer\(async \(\) => \{ await track\(request\(groupId, 'promotion-timeout'\)\); \}\)/);
  });

  it('the sync limiter is consulted for the session-start / reconnect reasons before anything is sent', () => {
    const body = code['lib/marmot/linkAdmission/syncRequest.ts'];
    const request = body.slice(body.indexOf('const request = async'));
    expect(request.indexOf("reason === 'session-start' || reason === 'relay-reconnect'")).toBeGreaterThan(-1);
    expect(request.indexOf('at - last < minIntervalMs')).toBeLessThan(request.indexOf('deps.channel.send('));
  });
});

describe('composition wiring (groupSessionMembership.ts)', () => {
  it('the inbound ports are the real ones: no placeholder is left', () => {
    expect(membership).not.toMatch(/onSyncRequest: \(\) => undefined/);
    expect(membership).not.toMatch(/onRequestForwarded: \(\) => undefined/);
    expect(membership).toMatch(/onSyncRequest: \(request\) => handoverSync\.onSyncRequest\(request\)/);
    expect(membership).toMatch(/onRequestForwarded: \(forwarded\) => handoverSync\.onRequestForwarded\(forwarded\)/);
    expect(membership).toMatch(/onHandoverMerged: \(groupId\) => handoverSync\.onHandoverMerged\(groupId\)/);
  });

  it('the hooks are registered AFTER the link-key receive hooks (subscriptions stop before keys and rows are dropped)', () => {
    const s3 = membership.indexOf('linkAdmission.registerHooks(linkKeyReceive.hooks)');
    const s5 = membership.indexOf('linkAdmission.registerHooks(handoverSync.hooks)');
    expect(s3).toBeGreaterThan(-1);
    expect(s5).toBeGreaterThan(s3);
  });

  it('the forwarded entry is the session\'s ONE acceptance core, and the drop and the answers use the inbound chain and the same lock', () => {
    const [call] = [bodyAfter(membership, /const handoverSync = createHandoverSync\(/)];
    expect(call).toMatch(/acceptance: joinRequestAcceptance,/);
    expect(call).toMatch(/inbound: adminInbound,/);
    expect(call).toMatch(/joinRequestAcceptance\.runExclusive\(groupId, async \(\) => \{/);
    expect(call).toMatch(/outcomes\.consumeRowLocked\(row\)/);
    expect(call).toMatch(/isSettledApproval: \(groupId, nonce, requester, addObserved\) => outcomes\.isSettledApproval\(groupId, nonce, requester, addObserved\)/);
    expect(call).toMatch(/forgetJoinRequestRumorsSeen/);
    expect(call).toMatch(/defer: \(job\) => \{ enqueue\(job\); \}/);
    expect(call).toMatch(/allowed: sessionWritable,/);
    expect(call).toMatch(/group\.activeAdmins\(\)/);
    expect(call).not.toMatch(/group\.admins\b|\.admins\./);
  });

  it('the legacy join-request inbox handler is wrapped (AC-COMPAT-2) and the link store removal is the lease-guarded one', () => {
    expect(membership).toMatch(/joinRequest: handoverSync\.forwardLegacyRequests\(joinRequestAcceptance\.inboxHandler\)/);
    expect(membership).toMatch(/links: \{ loadGroup: \(groupId\) => loadInviteLinks\(groupId, pubkey\), get: sessionLinks\.get, remove: sessionLinks\.remove \}/);
    expect(membership).toMatch(/const accountLinks = createAdminInboundLinkPort\(pubkey\)/);
    expect(membership).toMatch(/remove: guarded\(accountLinks\.remove\)/);
  });

  it('the relay-recovery signal is subscribed with an abort signal that dispose aborts, and reaches the service', () => {
    expect(membership).toMatch(/deps\.onRelayRecovered\?\.\(\(\) => \{ if \(!disposed && handle\.leaseHeld\(\)\) linkAdmission\.onRelayReconnect\(\); \}, relayRecovery\.signal\)/);
    expect(membership).toMatch(/relayRecovery\.abort\(\);/);
    const client = strip(read('lib/marmot/client/createClient.ts'));
    expect(client).toMatch(/openedTransport\.onPublicRelayRecovered\?\.\(input\.relays, listener, signal\)/);
    expect(strip(read('context/MarmotContext.tsx'))).toMatch(/onAccountOpened\(handle, transport, attachGroup, onRelayRecovered, /);
    expect(strip(read('context/MarmotContext.tsx'))).toMatch(/attachGroup, onRelayRecovered,/);
  });
});
