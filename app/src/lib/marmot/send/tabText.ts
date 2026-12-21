import { createStore, del, delMany, get, getMany, keys, set } from 'idb-keyval';
import { isDeviceWipeFenced } from '../../deviceWipeLock';
import type { Group } from '@/src/types';

export const remoteTextEnabled = process.env.NEXT_PUBLIC_GROUP_REMOTE_TEXT === '1';
export const tabTextPrefix = 'few:tab-text:';
const lifetime = 10_000;
type TextOutcome = 'confirmed' | 'refused' | 'unknown';
type Request = {
  groupId: string; createdAt: number; session: string; expires: number;
  content?: string; rumorId?: string; operationRef?: string; outcome?: TextOutcome; published?: boolean;
};
export type ExecuteText = (intent: Request & { content: string },
  bind: (prepared: { rumorId: string; operationRef?: string }) => Promise<void>) => Promise<TextOutcome>;

// Same database as the default idb-keyval helpers. Observe the transaction
// before reading so even an abort before the first result settles the caller.
let mailboxStore: ReturnType<typeof createStore> | undefined;
function modifyRequest(key: string, change: (row: Request | undefined) => Request): Promise<void> {
  mailboxStore ??= createStore('keyval-store', 'keyval');
  return mailboxStore('readwrite', store => new Promise<void>((resolve, reject) => {
    const tx = store.transaction;
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Text request transaction aborted'));
    const read = store.get(key);
    read.onsuccess = () => {
      try {
        store.put(change(read.result), key);
      } catch (error) {
        reject(error);
        tx.abort();
      }
    };
  }));
}

const retention = 86_400_000;
async function expired(account: string, before: number) {
  const prefix = tabTextPrefix + account + ':';
  return (await keys()).filter((key): key is string => typeof key === 'string' && key.startsWith(prefix)
    && Number(key.slice(prefix.length).split(':')[0]) <= before);
}

// Unclaimed text expires within one sweep. Only ambiguous operation metadata
// is retained for a day, so the warning can survive reload and ownership loss.
export async function clearTabTexts(account: string, before = Infinity) {
  const ids = await expired(account, before);
  if (!ids.length) return;
  if (before === Infinity) return delMany(ids);
  const rows = await getMany<Request>(ids);
  await Promise.all(ids.map(async (key, i) => {
    if (!rows[i]?.content || rows[i].expires + retention < before) return;
    await modifyRequest(key, row => {
      if (!row?.content || row.expires > Date.now()) throw new Error('Already claimed');
      return { ...row, content: undefined, outcome: 'unknown' };
    }).catch(() => {});
  }));
  const stale = ids.filter((_, i) => {
    const row = rows[i];
    return row && (((row.outcome === 'confirmed' || row.outcome === 'refused') && row.expires + lifetime < before) || row.expires + retention < before);
  });
  if (stale.length) await delMany(stale);
}

export async function uncertainTexts(account: string, groupId: string, createdAt: number,
  stored?: (groupId: string, id: string, sender: string) => Promise<boolean>) {
  const ids = await expired(account, Date.now() + lifetime);
  if (!ids.length) return [];
  const rows = await getMany<Request>(ids);
  if (stored) {
    for (const row of rows) {
      if (row?.groupId === groupId && row.createdAt === createdAt && row.published && row.rumorId &&
          await stored(groupId, row.rumorId, account)) row.outcome = 'confirmed';
    }
  }
  return ids.filter((_, i) => {
    const row = rows[i];
    return row && row.groupId === groupId && row.createdAt === createdAt && !row.content &&
      (row.outcome === 'unknown' || (!row.outcome && row.expires + lifetime <= Date.now()));
  });
}

// Only corroborated evidence can resolve a missing reply. A local optimistic
// row by itself is insufficient, and reconciliation never submits a new send.
export async function reconcileTabTexts(account: string, groupId: string,
  evidence: { echo: string } | { confirmed: Set<string> },
  stored: (groupId: string, id: string, sender: string) => Promise<boolean>) {
  const ids = await expired(account, Date.now() + lifetime);
  if (!ids.length) return;
  const rows = await getMany<Request>(ids);
  await Promise.all(ids.map(async (key, index) => {
    const row = rows[index];
    if (!row?.rumorId || !row.operationRef || row.groupId !== groupId || row.outcome === 'confirmed') return;
    if ('echo' in evidence ? row.rumorId !== evidence.echo : !evidence.confirmed.has(row.operationRef)) return;
    const persisted = await stored(groupId, row.rumorId, account);
    await modifyRequest(key, current => {
      if (!current || current.operationRef !== row.operationRef) throw new Error('Request removed');
      return { ...current, published: true, outcome: persisted ? 'confirmed' : current.outcome };
    });
  }));
}

export function textMailbox(account: string, valid: () => boolean, post: (message: object) => void, execute: ExecuteText) {
  const prefix = tabTextPrefix + account + ':';
  const waiting = new Map<string, (outcome: TextOutcome) => void>();
  let target = '';

  async function accept(id: string, session: string) {
    const key = prefix + id;
    const row = await get<Request>(key);
    if (!row?.content || row.session !== session || !valid()) return;

    await modifyRequest(key, current => {
      if (!current || current.session !== session || current.content !== row.content || current.expires <= Date.now()
          || !valid()) throw new Error('Inactive text request');

      return { ...current, content: undefined };
    });

    let bound = false;
    let outcome: TextOutcome = 'refused';
    try {
      if (!valid() || row.expires <= Date.now()) return;
      outcome = await execute({ ...row, content: row.content }, async ({ rumorId, operationRef }) => {
        await modifyRequest(key, current => {
          if (!current || current.session !== session || current.rumorId || !operationRef || !valid()
              || current.expires <= Date.now()) throw new Error('Cannot bind the text request');
          return { ...current, rumorId, operationRef };
        });
        bound = true;
      });
    } catch { outcome = bound ? 'unknown' : 'refused'; }
    finally {
      await modifyRequest(key, current => {
        if (!current || current.session !== session || !valid()) throw new Error('Request expired');
        return current.outcome === 'confirmed' ? current : { ...current, outcome };
      });
      post({ type: 'result', id, session });
    }
  }
  return {
    receive(data: Record<string, unknown>, session: string) {
      if (data.type === 'hello' && session) post({ type: 'owner', session });
      if (data.type === 'owner' && !session && typeof data.session === 'string') target = data.session;
      const id = data.id;
      if (typeof id !== 'string' || !/^\d{13}:[a-f0-9-]{36}$/.test(id)) return;
      if (session && data.type === 'text' && session === data.session) void accept(id, session).catch(() => {});
      if (data.type === 'result' && waiting.has(id)) {
        void get<Request>(prefix + id).then(row => {
          if (row?.outcome && row.session === data.session) waiting.get(id)?.(row.outcome);
        }).catch(() => {});
      }
    },
    close() { for (const finish of waiting.values()) finish('unknown'); },
    async send(group: Group, content: string): Promise<TextOutcome> {
      if (!target || !valid() || group.accountPubkey !== account || !content.trim()) return 'refused';
      const expires = Date.now() + lifetime;
      const id = expires + ':' + crypto.randomUUID();
      const session = target;
      let keep = false;
      try {
        if (isDeviceWipeFenced()) return 'refused';
        await set(prefix + id, { session, expires, groupId: group.id, createdAt: group.createdAt, content });
        if (!valid() || session !== target) return 'refused';
        return await new Promise<TextOutcome>(resolve => {
          const timer = setTimeout(() => {
            void get<Request>(prefix + id).then(row => finish(row?.outcome ?? 'unknown'), () => finish('unknown'));
          }, 20_000);
          const finish = (outcome: TextOutcome) => {
            if (!waiting.has(id)) return;
            keep = outcome === 'unknown';
            clearTimeout(timer);
            waiting.delete(id);
            resolve(outcome);
          };
          waiting.set(id, finish);
          post({ type: 'text', id, session });
        });
      } catch { return 'refused'; }
      finally { if (!keep) await del(prefix + id).catch(() => {}); }
    },
  };
}
