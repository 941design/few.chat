import { pathToFileURL } from 'node:url';
import { verifyEvent } from 'nostr-tools/pure';
import WebSocket from 'ws';

const stages = new Map([['10050', 'invite-publication'], ['1059', 'request-publication']]);
const isHexKey = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const subscription = 'link-relay-check';

function parseArgs(args) {
  const [relay, kind, eventId, publicKey] = args;
  if (args.length !== 4 || !stages.has(kind) || !isHexKey(eventId) || !isHexKey(publicKey)) return;
  let url;
  try { url = new URL(relay); } catch { return; }
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
  return { url, kind: Number(kind), stage: stages.get(kind), eventId: eventId.toLowerCase(), publicKey: publicKey.toLowerCase() };
}

function inspectEvent(event, expected) {
  if (event?.id !== expected.eventId) return 'unexpected-event';
  try {
    if (!verifyEvent(event)) return 'invalid-event';
  } catch { return 'invalid-event'; }
  if (event.kind !== expected.kind) return 'wrong-kind';
  const addressed = event.kind === 10050 ? event.pubkey === expected.publicKey
    : event.tags.some(tag => tag[0] === 'p' && tag[1] === expected.publicKey);
  return addressed ? 'verified' : 'wrong-link-key';
}

// The socket accepts at most one bounded historical query. Authentication challenges
// and arbitrary relay notices are never forwarded or echoed.
export async function diagnose(args, timeoutMs = 8000) {
  const expected = parseArgs(args);
  if (!expected) return { stage: 'input', result: 'invalid-arguments' };
  const result = await new Promise(resolve => {
    const socket = new WebSocket(expected.url, { maxPayload: 256 * 1024, perMessageDeflate: false });
    let done = false;
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.terminate();
      resolve(value);
    }
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    socket.on('error', () => finish('connection-error'));
    socket.on('close', () => finish('connection-closed'));
    socket.on('open', () => socket.send(JSON.stringify(['REQ', subscription, { ids: [expected.eventId], limit: 1 }])));
    socket.on('message', (data, binary) => {
      if (binary) return finish('invalid-response');
      let frame;
      try { frame = JSON.parse(data.toString()); } catch { return finish('invalid-response'); }
      if (!Array.isArray(frame)) return finish('invalid-response');
      if (frame[1] !== subscription) return;
      if (frame[0] === 'EOSE') return finish('absent');
      if (frame[0] === 'CLOSED') {
        const requiresAuth = typeof frame[2] === 'string' && frame[2].startsWith('auth-required:');
        return finish(requiresAuth ? 'authentication-required' : 'subscription-closed');
      }
      if (frame[0] === 'EVENT') finish(inspectEvent(frame[2], expected));
    });
  }).catch(() => 'connection-error');
  return { stage: expected.stage, result };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await diagnose(process.argv.slice(2));
  console.log(JSON.stringify(report));
  process.exitCode = report.stage === 'input' ? 2 : Number(report.result !== 'verified');
}
