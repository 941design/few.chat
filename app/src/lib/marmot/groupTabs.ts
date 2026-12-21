import { clearTabTexts, remoteTextEnabled, textMailbox, type ExecuteText } from './send/tabText';
import { fencedSetItem, isDeviceWipeFenced } from '../deviceWipeLock';
import { GROUP_TAB_PREFIX, getDeviceResetGeneration } from '../storage';

export const mirrorGroups = process.env.NEXT_PUBLIC_GROUP_MIRROR !== '0';
const transfer = process.env.NEXT_PUBLIC_GROUP_TRANSFER !== '0';
const ttl = 8_000;

// One account lifecycle per document. Keep the synchronous admission check and
// the decision to yield in the same task so a command cannot slip between them.
let busy = 0;
export function holdGroupSession() {
  busy++;
  return () => { busy--; };
}

export function trackedActions<T extends Record<string, (...args: never[]) => Promise<unknown>>>(actions: T): T {
  return Object.fromEntries(Object.entries(actions).map(([name, action]) => [name, async (...args: never[]) => {
    const release = holdGroupSession();
    try { return await action(...args); } finally { release(); }
  }])) as T;
}

export type GroupTabs = ReturnType<typeof connectGroupTabs>;
export function connectGroupTabs(account: string, generation: string | null, refresh: () => void, execute: ExecuteText,
  chatChanged: (id: string) => void = refresh,
  read?: (id: string, createdAt: number, messageId: string) => Promise<void>,
  canView: (id: string, createdAt: number) => boolean = () => false) {
  // Preserve the JSON tuple used by tabs already open during an upgrade.
  const scope = GROUP_TAB_PREFIX + JSON.stringify([account, generation]).slice(1);
  let channel: BroadcastChannel;
  try {
    if (typeof window === 'undefined') return null;
    channel = new BroadcastChannel(scope);
  } catch { return null; }

  let session = '';
  let request = '';
  let deadline = 0;
  let candidate = '';
  let expires = 0;
  let closed = false;
  const valid = () => !closed && !isDeviceWipeFenced() && getDeviceResetGeneration() === generation;
  function post(message: object) {
    try { channel.postMessage(message); } catch { /* The lease retry loop remains available. */ }
  }
  function ticket() {
    try {
      const row = JSON.parse(localStorage.getItem(scope) ?? 'null');
      if (typeof row?.id === 'string' && Number.isSafeInteger(row.until) &&
          row.until > Date.now() && row.until <= Date.now() + ttl) return row.id as string;
    } catch { /* No preference when storage is unavailable. */ }
    return '';
  }
  // The message is only a wakeup. A matching live approval must have
  // been recorded by the owner after checking its in-memory visibility.
  const grantsKey = scope + ':views';
  const grants = new Map<string, string>();
  const checks = new Map<string, (allowed: boolean | undefined) => void>();
  const revoke = () => {
    if (!session) return;
    grants.clear();
    try { localStorage.removeItem(grantsKey); } catch { /* Readers fail closed. */ }
  };
  const sweep = () => { void clearTabTexts(account, Date.now()).catch(() => {}); };
  sweep();
  const cleanup = remoteTextEnabled ? setInterval(sweep, 30_000) : setTimeout(sweep, 30_000);
  const mailbox = remoteTextEnabled && mirrorGroups ? textMailbox(account, valid, post, execute) : null;
  channel.onmessage = ({ data }) => {
    if (!valid() || !data || typeof data !== 'object') return;
    mailbox?.receive(data, session);
    if (mirrorGroups && data.type === 'check' && session && typeof data.id === 'string' &&
        typeof data.nonce === 'string' && Number.isSafeInteger(data.createdAt)) {
      if (data.nonce.length !== 36 || data.id.length > 512) return;
      const allowed = canView(data.id, data.createdAt);
      if (allowed) {
        grants.set(data.nonce, JSON.stringify([data.id, data.createdAt]));
        if (grants.size > 64) grants.delete(grants.keys().next().value!);
        try { if (!fencedSetItem(grantsKey, JSON.stringify(Object.fromEntries(grants)))) return; } catch { return; }
      }
      post({ type: 'checked', nonce: data.nonce, allowed });
    }
    if (data.type === 'checked' && !session) checks.get(data.nonce)?.(data.allowed === true);
    if (data.type === 'seen' && mirrorGroups && session && typeof data.id === 'string' &&
        typeof data.messageId === 'string' && Number.isSafeInteger(data.createdAt)) {
      void read?.(data.id, data.createdAt, data.messageId).catch(() => {});
      return;
    }
    if (data.type === 'chat' && mirrorGroups && !session && typeof data.id === 'string') { chatChanged(data.id); return; }
    if (data.type === 'refresh' && !session) {
      // A third tab may have won an already queued SDK grant before it saw
      // the preference. Address the same unexpired request to the new owner.
      if (request && deadline > Date.now()) post({ type: 'ask', id: request });
      if (mirrorGroups) refresh();
      return;
    }
    if (!transfer || typeof data.id !== 'string' || !/^[a-f0-9-]{36}$/.test(data.id)) return;
    if (data.type === 'ask' && session) post({ type: 'offer', id: data.id, session });
    if (data.type === 'offer' && !session && data.id === request && deadline > Date.now()) {
      post({ type: 'claim', id: request, session: data.session, deadline });
    }
    if (data.type === 'claim' && session && data.session === session && Number.isSafeInteger(data.deadline)
        && data.deadline > Date.now() && data.deadline <= Date.now() + ttl && expires <= Date.now()) {
      candidate = data.id;
      expires = data.deadline;
    }
  };
  return {
    verifyView(id: string, createdAt: number): Promise<boolean | undefined> {
      if (!valid() || session) return Promise.resolve(false);
      return new Promise(resolve => {
        const nonce = crypto.randomUUID();
        const timer = setTimeout(() => finish(undefined), 5000);
        const finish = (allowed: boolean | undefined) => {
          if (allowed) {
            try {
              const records = JSON.parse(localStorage.getItem(grantsKey) ?? '{}');
              if (records[nonce] !== JSON.stringify([id, createdAt])) return;
            } catch { return; }
          }
          clearTimeout(timer);
          checks.delete(nonce);
          resolve(allowed && valid() && !session);
        };
        checks.set(nonce, finish);
        post({ type: 'check', id, createdAt, nonce });
      });
    },
    reportRead(id: string, createdAt: number, messageId: string) {
      if (!session && valid()) post({ type: 'seen', id, createdAt, messageId });
    },
    sendText: mailbox?.send,
    request: transfer ? () => {
      if (!valid() || session) return;
      request = crypto.randomUUID();
      deadline = Date.now() + ttl;
      post({ type: 'ask', id: request });
    } : undefined,
    setOwner(held: boolean) {
      revoke();
      session = held ? crypto.randomUUID() : '';
      if (mailbox) post(held ? { type: 'owner', session } : { type: 'hello' });
      candidate = '';
      expires = 0;
      if (held) {
        request = '';
        try { localStorage.removeItem(scope); } catch { /* preference expires */ }
      }
    },
    shouldYield() {
      if (!session || !candidate || busy || expires <= Date.now() || !valid()) return false;
      // A third tab may already be queued on the SDK lock. Publish a bounded
      // preference before release, and check it again after acquisition.
      try { return fencedSetItem(scope, JSON.stringify({ id: candidate, until: Date.now() + ttl })); }
      catch { return false; }
    },
    defer() {
      const target = transfer && ticket();
      return !!target && target !== request;
    },
    chatChanged(id: string) { if (session && mirrorGroups) post({ type: 'chat', id }); },
    changed() {
      if (!session || !mirrorGroups) return;
      revoke();
      post({ type: 'refresh' });
    },
    close() {
      revoke();
      closed = true;
      for (const finish of checks.values()) finish(false);
      clearInterval(cleanup);
      mailbox?.close();
      channel.close();
    },
  };
}
