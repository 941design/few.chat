/** Shared fixtures of the recreation tests: the legacy key-package event of the S2 fixture and storage reset. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { clear, createStore } from 'idb-keyval';
import type { NostrEvent } from '@941design/nostr-events/event';
import { loadAllGroups } from '@/src/lib/marmot/groupStorage';
import type { Group } from '@/src/types';

/** The kind-30443 key package published by the deployed legacy build 9eef568 (captured by S2). */
export const LEGACY_KEY_PACKAGE: NostrEvent = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../../fixtures/legacy-9eef568/keypackage-30443.json'), 'utf8'),
) as NostrEvent;

export const hexKey = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);

export async function resetOverlay(): Promise<void> {
  await clear(createStore('few-groups-meta', 'groups'));
}

export async function rowsOf(owner: string): Promise<Group[]> {
  return (await loadAllGroups()).filter((row) => row.accountPubkey === owner);
}
