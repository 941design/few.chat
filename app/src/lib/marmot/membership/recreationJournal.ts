import type { GroupStoreTx, WritableStores } from '@941design/marmot/storage';

export type RecreationLink = { sourceId: string; waiting: readonly string[]; members: readonly string[] };

const EXTENSION = 'few.group-recreation';
const PENDING = 'pending';

/** Local metadata, committed with the new MLS state before its handle can be listed. */
export function writeRecreationIntent(tx: GroupStoreTx, link: RecreationLink): Promise<void> {
  return tx.extension(EXTENSION).put(PENDING, { sourceId: link.sourceId, waiting: [...link.waiting], members: [...link.members] });
}

export function createRecreationJournal(groupFactory: WritableStores['groupFactory']) {
  return {
    async load(groupId: string): Promise<RecreationLink | undefined> {
      const value = await groupFactory(groupId).extension(EXTENSION).get(PENDING);
      if (!value || typeof value !== 'object' || !('sourceId' in value) || typeof value.sourceId !== 'string') return;
      if (!('waiting' in value) || !Array.isArray(value.waiting) || !value.waiting.every((key): key is string => typeof key === 'string')) return;
      if (!('members' in value) || !Array.isArray(value.members) || !value.members.every((key): key is string => typeof key === 'string')) return;
      return { sourceId: value.sourceId, waiting: value.waiting, members: value.members };
    },
    remove: (groupId: string): Promise<void> => groupFactory(groupId).extension(EXTENSION).delete(PENDING),
  };
}
