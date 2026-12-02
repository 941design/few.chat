/**
 * In-memory `TombstoneIdbPort` for unit tests that need a real `createTombstoneStore` without IndexedDB.
 * `mutate` is serialized per group like the production transaction.
 */
import type { Tombstone, TombstoneIdbPort } from '@/src/lib/marmot/linkAdmission/tombstoneIdbPort';
import { createTombstoneStore, type TombstoneStore } from '@/src/lib/marmot/linkAdmission/tombstoneStore';

export function createMemoryTombstonePort(): TombstoneIdbPort {
  const docs = new Map<string, Tombstone[]>();
  return {
    async read(groupId) { return [...(docs.get(groupId) ?? [])]; },
    async groups() { return [...docs.keys()]; },
    async mutate(groupId, fn) {
      const { next, result } = fn([...(docs.get(groupId) ?? [])]);
      if (next !== null) {
        if (next.length === 0) docs.delete(groupId);
        else docs.set(groupId, next);
      }
      return result;
    },
    async pruneAll() { return 0; },
  };
}

/** A real tombstone store over the in-memory port; stubs are not consulted (no link records). */
export function createMemoryTombstoneStore(now: () => number = Date.now): TombstoneStore {
  return createTombstoneStore({
    port: createMemoryTombstonePort(),
    stubs: { list: async () => [], remove: async () => false, pruneExpired: async () => 0 },
    now,
  });
}
