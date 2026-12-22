import { expect, type Page } from '@playwright/test';
import { verifyEvent } from 'nostr-tools/pure';
import type { MemberProfile } from '../../../src/types';
import { USER_A, USER_B, USER_C } from './auth-helpers';
import { inviteAndJoin, waitForKeyPackages } from './cross-admin';
import { openGroupSettings } from './group-settings';
import { readIdbRecord } from './idb-record';

// A missing group profile can still render a name from the contact cache.
export async function expectSignedProfiles(page: Page, groupId: string, expected: Record<string, string>) {
  await expect.poll(async () => {
    const rows = await readIdbRecord<MemberProfile[]>(page, 'few-member-profiles', 'profiles', `group:${groupId}`);
    const names: Record<string, string> = {};
    for (const { pubkeyHex, nickname, provisional, signedEvent } of rows ?? []) {
      if (provisional || !signedEvent || signedEvent.pubkey !== pubkeyHex) continue;
      if (verifyEvent(signedEvent) && JSON.parse(signedEvent.content).nickname === nickname) {
        names[pubkeyHex] = nickname;
      }
    }
    return names;
  }, { timeout: 45_000, message: 'Waiting for signed group profiles' }).toMatchObject(expected);
}

export async function inviteBobAndWaitForProfile(alice: Page, bob: Page, groupName: string) {
  const id = new URL(alice.url()).searchParams.get('id');
  if (!id) throw new Error('Expected Alice to have the group open');
  await waitForKeyPackages(alice, USER_B);
  await inviteAndJoin(alice, bob, USER_B, groupName);
  await expectSignedProfiles(alice, id, { [USER_B.pubkeyHex]: 'Bob' });
  return id;
}

export async function inviteCarolAndCheckProfiles(alice: Page, carol: Page, groupName: string, aliceName: string) {
  await waitForKeyPackages(alice, USER_C);
  await inviteAndJoin(alice, carol, USER_C, groupName);

  // Entering the group triggers the new member's requests for missing profiles.
  await carol.locator('[data-testid^="group-card-"]', { hasText: groupName }).click();
  await openGroupSettings(carol);
  const id = new URL(carol.url()).searchParams.get('id');
  if (!id) throw new Error('Expected Carol to have the group open');
  const peers = { [USER_A.pubkeyHex]: aliceName, [USER_B.pubkeyHex]: 'Bob' };
  await expectSignedProfiles(carol, id, peers);
  for (const [key, name] of Object.entries({ ...peers, [USER_C.pubkeyHex]: 'Carol' })) {
    const label = carol.getByTestId(`member-name-${key.slice(0, 8)}`);
    await expect(label).toBeVisible();
    await expect(label).toHaveText(name);
  }
}
