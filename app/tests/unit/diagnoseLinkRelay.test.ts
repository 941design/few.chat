import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { diagnose } from '../../scripts/diagnose-link-relay.mjs';

const key = generateSecretKey();
const pubkey = getPublicKey(key);
const privateText = 'private fixture value';
const servers: WebSocketServer[] = [];

function signed(kind: number, recipient = pubkey) {
  return finalizeEvent({ kind, tags: [['p', recipient]], created_at: 300, content: privateText }, key);
}

async function relay(reply: (socket: WebSocket, req: [string, string, unknown]) => void) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  servers.push(server);
  server.on('connection', socket => socket.on('message', data => reply(socket, JSON.parse(data.toString()))));
  await once(server, 'listening');
  return 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

describe('read-only invitation relay diagnostic', () => {
  it.each([10050, 1059])('requests just the expected id and verifies kind %d', async kind => {
    const event = signed(kind);
    const requests: unknown[] = [];
    const url = await relay((socket, req) => {
      requests.push(req);
      socket.send(JSON.stringify(['EOSE', 'unrelated']));
      socket.send(JSON.stringify(['EVENT', req[1], event]));
    });
    const report = await diagnose([url, String(kind), event.id, pubkey]);
    expect(requests).toEqual([['REQ', expect.any(String), { ids: [event.id], limit: 1 }]]);
    expect(report).toEqual({ stage: kind === 10050 ? 'invite-publication' : 'request-publication', result: 'verified' });
  });

  it.each([
    ['invalid-event', 1059, { ...signed(1059), sig: 'aa'.repeat(64) }, pubkey],
    ['invalid-event', 1059, { ...signed(1059), content: 'changed' }, pubkey],
    ['wrong-kind', 10050, signed(1), pubkey],
    ['wrong-link-key', 10050, signed(10050), 'bb'.repeat(32)],
    ['wrong-link-key', 1059, signed(1059, 'bb'.repeat(32)), pubkey],
  ] as const)('reports %s on a mismatched reply', async (result, kind, event, publicKey) => {
    const url = await relay((socket, req) => socket.send(JSON.stringify(['EVENT', req[1], event])));
    expect((await diagnose([url, String(kind), event.id, publicKey])).result).toBe(result);
  });

  it.each([
    ['EOSE', 'absent'], ['CLOSED', 'subscription-closed'],
    ['EVENT', 'unexpected-event'],
  ])('handles %s without disclosing relay text', async (verb, result) => {
    const url = await relay((socket, req) => socket.send(JSON.stringify([verb, req[1], privateText])));
    const report = await diagnose([url, '1059', 'aa'.repeat(32), pubkey]);
    expect(report).toEqual({ stage: 'request-publication', result });
  });

  it.each([
    ['EVENT', 'verified'], ['EOSE', 'absent'], ['CLOSED', 'authentication-required'], ['silent', 'timeout'],
  ])('continues a public read after an unsolicited AUTH until %s', async (verb, result) => {
    const event = signed(1059);
    const url = await relay((socket, req) => {
      socket.send(JSON.stringify(['AUTH', privateText]));
      socket.send(JSON.stringify(['CLOSED', 'another-subscription', 'auth-required: private details']));
      if (verb === 'EVENT') socket.send(JSON.stringify(['EVENT', req[1], event]));
      if (verb === 'EOSE') socket.send(JSON.stringify(['EOSE', req[1]]));
      if (verb === 'CLOSED') socket.send(JSON.stringify(['CLOSED', req[1], 'auth-required: private details']));
    });
    const report = await diagnose([url, '1059', event.id, pubkey], verb === 'silent' ? 100 : 8000);
    expect(report).toEqual({ stage: 'request-publication', result });
  });

  it('times out a silent relay and reports malformed frames without echoing them', async () => {
    const silent = await relay(() => {});
    const malformed = await relay(socket => socket.send(privateText));
    const args = ['1059', 'aa'.repeat(32), pubkey];
    expect((await diagnose([silent, ...args], 50)).result).toBe('timeout');
    expect((await diagnose([malformed, ...args])).result).toBe('invalid-response');
  });

  it.each([
    ['https://example.com', '1059', pubkey, pubkey], ['wss://user:pass@example.com', '1059', pubkey, pubkey],
    ['wss://example.com?token=secret', '1059', pubkey, pubkey], ['wss://example.com/#fragment', '1059', pubkey, pubkey],
    ['wss://example.com', '1059', 'short', pubkey], ['wss://example.com', '1059', pubkey, 'nsec1secret'],
    ['wss://example.com', '0', pubkey, pubkey],
  ])('rejects invalid input without echoing it', async (...args) => {
    expect(await diagnose(args)).toEqual({ stage: 'input', result: 'invalid-arguments' });
  });

  it('reports the verified stage through the documented Node command', async () => {
    const event = signed(1059);
    const url = await relay((socket, req) => socket.send(JSON.stringify(['EVENT', req[1], event])));
    const child = spawn(process.execPath, ['app/scripts/diagnose-link-relay.mjs', url, '1059', event.id, pubkey],
      { cwd: new URL('../../../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    expect((await once(child, 'close'))[0]).toBe(0);
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toEqual({ stage: 'request-publication', result: 'verified' });
  });
});
