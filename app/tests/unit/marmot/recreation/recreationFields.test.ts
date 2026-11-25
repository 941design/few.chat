// @vitest-environment node
/** updateRecreationFields (overlay-state): owner row only, atomic, abortable; never a re-key of an unclaimed row. */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadGroup, loadOwnerRow, saveGroup, updateRecreationFields } from '@/src/lib/marmot/groupStorage';
import { hexKey, resetOverlay } from './recreateHelpers';

const OWN = hexKey(0xa1);
const PEER = hexKey(0xc1);

beforeEach(resetOverlay);

describe('updateRecreationFields', () => {
  it('is a no-op returning undefined for a missing row and creates nothing', async () => {
    expect(await updateRecreationFields('nope', OWN, () => ({ recreatedTo: 'x' }))).toBeUndefined();
    expect(await loadGroup('nope', OWN)).toBeUndefined();
  });

  it('is a no-op for an unclaimed bare (ownerless) row that names the account: it is not re-keyed or deleted', async () => {
    await saveGroup({ id: 'legacy', name: 'Legacy', createdAt: 1, relays: [], memberPubkeys: [OWN, PEER] });
    expect(await updateRecreationFields('legacy', OWN, () => ({ recreatedTo: 'x' }))).toBeUndefined();
    expect(await loadOwnerRow('legacy', OWN)).toBeUndefined();
    expect((await loadGroup('legacy'))?.recreatedTo).toBeUndefined();
    expect((await loadGroup('legacy'))?.accountPubkey).toBeUndefined();
  });

  it('writes only the recreation fields of the owner row and normalises the waiting list', async () => {
    await saveGroup({ id: 'g', name: 'G', createdAt: 1, relays: [], accountPubkey: OWN, memberPubkeys: [OWN], adminPubkeys: [OWN], deprecated: { reason: 'legacy', at: 1 } });
    const row = await updateRecreationFields('g', OWN, () => ({ waitingMemberPubkeys: [PEER.toUpperCase(), PEER, 'junk'], recreatedTo: 'n' }));
    expect(row).toMatchObject({ name: 'G', adminPubkeys: [OWN], deprecated: { reason: 'legacy', at: 1 }, recreatedTo: 'n', waitingMemberPubkeys: [PEER] });
  });

  it('shows the deprecation state to the callback and a throwing callback aborts the write', async () => {
    await saveGroup({ id: 'g', name: 'G', createdAt: 1, relays: [], accountPubkey: OWN, memberPubkeys: [OWN] });
    await expect(updateRecreationFields('g', OWN, (current) => {
      expect(current.deprecated).toBeUndefined();
      throw new Error('not deprecated');
    })).rejects.toThrow('not deprecated');
    expect((await loadGroup('g', OWN))?.recreatedTo).toBeUndefined();
  });
});
