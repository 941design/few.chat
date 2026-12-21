# Backup & recovery

*Getting your account back on a new device: the seed phrase that recovers your identity,
the encrypted relay backup that restores your app state, and how direct-message history is
re-fetched — with an honest account of what comes back and what does not.*

---

## 1. Three separate things

Recovering an account is really three separate mechanisms, and it helps to keep them apart:

- **Your identity** is recovered from a **seed phrase** (§2) — words only you hold.
- **Your settings and profile** are
  recovered from an **encrypted backup you publish to relays** (§3–§4).
- **Your direct-message history** is neither of those — the half of each conversation that
  was sent *to you* is **re-fetched from relays** (§6); the half you *sent* is not
  recoverable.

Because they are separate, recovery is only ever as complete as the weakest of the three:
without the seed phrase there is no account at all; without a backup you keep your identity
but lose your saved state; and DM history returns only partially, and only as far as relays
still hold it.

---

## 2. Your identity and the seed phrase

When the app first generates your identity, it also gives you a **seed phrase** that stands in
for it — twelve words for a new identity (an older identity may have a longer, 24-word phrase;
either is accepted on restore). The phrase is **not** stored in the backup or sent anywhere;
it lives only on your device, where you can view it again whenever you need to write it down.

- Entering the seed phrase on a new device re-derives your **exact same identity** — the same
  public identity others know you by. Restoring the identity also fetches your existing display
  name so your profile is not blank, and does so **read-only** — it never re-broadcasts your
  profile. (Only the name is recovered this way, not the avatar.)
- **The seed phrase is the only way to recover your identity.** There is no email, no password
  reset, no support recovery. As long as one device survives you can read the phrase off it; but
  if you lose the phrase *and* every device, the account is **gone** — no one, including the
  app's makers, can restore it.

Recovering the identity brings back *who you are*, not your *state* — for that, the backup below
is restored on top.

---

## 3. The relay backup

The app keeps an **encrypted backup on your configured relays**.

The backup contains your theme, language, and own profile. Group membership, keys,
messages, member profiles, and invite links stay outside recovery. Invite links are
excluded together with everything that belongs to them: each link's private key, the
record of who made it and when it expires, and the remembered approvals, denials and
deletions of join requests. None of it is in the backup, so none of it is written to a
relay; an admin recovers it from the group's other admins instead (§5). If you recover
on a new device, ask for a fresh invitation to rejoin a group. Contacts, direct messages,
reachability, relay configuration, signer choice, cached media, and unread and
reaction state are also outside the backup.

**How it is protected:** the state itself is a **single blob encrypted to yourself** — only your
own key can decrypt it, and relays see only ciphertext with none of its *contents* labelled.
What relays (and anyone looking) *can* see is unavoidable: that this identity uses the app, that
a backup exists, how large it is, and when it was last updated. The privacy is of the contents,
not of the backup's existence.

**When it is saved:** automatically, when your profile changes, and when you
background the app — but **debounced**, so it publishes at most once every few minutes. Two
honest consequences follow: a change made and then immediately followed by closing the app,
inside that window, may **not** be captured at that moment; and a change to settings alone does
not trigger a save at the moment it is made — it is saved the next time the app is backgrounded
or with the next save that happens. Backgrounding the app saves only what is owed: a save
already waiting is sent right away, and otherwise a save happens only if your backed-up data, or the list of relays it is saved to,
differs from what was last confirmed from this device. A change to the relay list is therefore
also saved the next time the app is backgrounded. Switching away and back with nothing changed
neither publishes nor shows a waiting change.

**A change that has not been saved yet survives a reload.** The need for a backup is recorded on
the device the moment something changes, including
changes made while the app is still starting up and has not yet loaded your identity. The flag
is removed only after a backup was really published, not when a save fails or is paused for a
pending restore decision, and it is not removed if something changed again while that save was
running — including a change made in another tab of the same browser, since the flag is shared. When the app next starts it picks the flag up and saves; so closing or reloading the
app before the save ran delays the backup to the next start instead of losing the change. If
the browser refuses to store the flag, the change is still remembered for the current session
but a reload in that window loses it, as before. Only the *timing* of the already-described,
self-encrypted backup is affected; nothing new is published. A change made just before or during
identity recovery is saved under the recovered identity once the restore decision is made.

**Wiping or switching away stops saving.** From the moment this tab begins wiping the local
data, or reloads because another tab of the same browser wiped it or switched to a different
account, nothing more is saved as the old account's backup until the page is loaded again — so
closing the app right afterwards cannot replace your old backup on the relays with an empty or
foreign one. When the identity is replaced in this tab (for example by recovering with a seed
phrase), a save already running for the previous identity is stopped from that moment: it is
checked once more immediately before it would be sent to the relays and dropped if the identity
has changed or saving was stopped, and the new identity is backed up normally. Once a save has
actually been handed to the relays it cannot be recalled. Other tabs and devices are not
coordinated.

A device wipe also removes group handoff tickets and temporary viewing approvals for
all accounts in this browser profile, including entries left behind by closed tabs.

**Messages arriving during a wipe are discarded.** From the moment device cleanup begins until
the page reloads, this tab ignores incoming direct messages, the contact they would add and
their read marks, and stops listening for new direct messages. Settings, contact,
relay and call-setup changes made in that window are not saved either, so nothing reappears after
the wipe. A message delivered in that window is not stored; it remains on the relays.

**If a device wipe is interrupted.** Once device cleanup begins, Few remembers
which storage still needs clearing. If a clear fails, open Few again on the same
browser and choose **Finish device wipe** on the recovery screen. Opening a conversation or
Settings in another tab also shows recovery while cleanup is pending — but while
another tab of the same browser is still actively wiping, that tab shows only a neutral
"Clearing local data…" message (no failure text, no button) and switches to the recovery
screen only if the wipe then ends without finishing. Browsers without Web Locks cannot tell
the two apart and show recovery straight away. You can
start using the app again after the remaining data has been cleared.

**When saving fails:** if no relay accepts the backup (or the app is not yet connected), it is
retried in the background — after about half a minute, then two minutes, then every ten minutes,
up to five times; changes made meanwhile are included in the next retry, and a change after the
last retry starts a fresh round. Right after the app starts the relays may still be connecting, so
the first failure before any backup has succeeded in this session is retried once early, after
about five seconds, ahead of that round. Each retry uses the currently configured relays.
In Settings, **Automatic relay backup** shows whether changes are waiting, a retry is underway,
or automatic retries have stopped. After retries stop, **Retry backup** starts a fresh attempt.
If the relays could not be reached during a restore check, a retry checks for the existing backup
before it can save. A found backup stays protected until you choose whether to restore it.
The last relay confirmation shows when at least one configured relay accepted this account's
backup from this device. A later pending or failed save keeps the previous confirmation visible.
A device with no recorded confirmation says so. When the browser refuses local storage writes,
the page can still show the latest status and confirmation for this session. Reloading can lose
those updates. The seed phrase has its own separate backup controls.

**Only with the app's own key:** automatic backups are made only when the app holds your key
itself. If you sign in with an **external signer** (a browser extension or a remote signer), no
relay backup is saved. Settings shows that automatic backup is off while that signer is
selected, including while its connection is unavailable.

---

## 4. Restoring app state

After recovering your identity, the app looks for your **latest** backup and offers to restore
it; you can also **decline** and keep an identity-only recovery. Restoring decrypts the backup
with your recovered key and **adds it on top of** the device's current state:

- Restore applies the settings and own profile included in the backup. Existing
  groups, direct messages, contacts and relay settings stay on the device. Older
  backups may contain group sections. Recovery ignores those sections.
- If several backups exist, the **most recent** is used. A backup written by a **newer,
  incompatible** version of the app — or one that cannot be read — is refused as a whole before
  anything is written, rather than applied wrongly or in part.

**When there is nothing to restore, you are told why.** Alongside the identity-recovered
confirmation, the app says which of these happened:

- **No backup was found** — only your identity came back.
- **The relays could not be reached** — the app offers to **check again**, which repeats only the
  backup lookup (your identity stays recovered).
- **A backup was found but this app version can't use it** — updating the app and recovering
  again is the way forward.

If applying a found backup fails, the app reports that it could not apply the backup.

**Your old backup is protected until you decide.** From the moment you recover your identity until
you restore or skip the backup found on relays, the app does not save a new backup over it. If you
leave before deciding — or the relays could not be reached — the question comes back the next time
you open Settings, and automatic backups stay paused until then. Closing the dialog without choosing
counts as leaving, not as skipping. A backup written by a newer app version is never overwritten by
an older one. **Known limit:** the open question is raised only in Settings — someone who never
opens Settings again can leave automatic backups paused. Settings displays the pause and offers the restore choices in §4.

The "relays could not be reached" message is inferred from the relays not answering in time. When
only some of your relays are down, the app may report that no backup was found even though a relay
that did not answer holds one.

---

## 5. What comes back, and what does not

| Recovered by | What returns |
|---|---|
| **The seed phrase** | Your identity (keys / npub) |
| **The relay backup** | Settings and your own profile |
| **Re-fetching from relays** | The **inbound** half of your direct messages (§6); contacts and reachability rebuilt from groups you join and DM partners whose messages re-appear |

**What does *not* come back:**

- **Your own sent direct messages.** Only messages that were addressed *to you* can be
  re-fetched (§6). The messages *you* sent were sealed to the other person and kept only on this
  device, so on a new device your side of every conversation is missing — you see the other
  person's messages but not your own replies.
- **Groups and group history.** Recovery does not restore groups, keys, messages,
  member profiles, or invite links. **Group recovery and device replacement are disabled by default.**
  When `GROUP_DEVICE_RECOVERY_ENABLED` is enabled and the account has one enrolled device, another
  current admin can open **Members → Replace a member’s device**. Restore the same
  account on a fresh device and open **Groups → Recover a group**. Exchange the code
  and reply privately through an independent channel. The admin checks the member
  and reply and confirms within 15 minutes. Keep both windows open until the codes
  have been exchanged. Check both device clocks if verification fails.
  One update removes the previous device and admits the new one. Accept the new
  invitation to receive future messages. Admin rights require a separate grant.
  If replacement is unavailable, an admin may need to remove the old membership
  before sending a fresh invitation. A recovered account that was the sole admin cannot
  administer that group from the recovered device. An admin who is still in a group
  with other admins gets its invite links, their keys and the remembered join-request
  decisions back **by asking the other admins**: on first use after a restore or fresh
  install the app sends them an automatic, rate-limited request and any admin answers.
  Only links that have not yet expired come back; a link's undecided requests that
  expired with it do not (see
  [Groups](groups.md#46-how-admins-share-links-and-decisions)). If no other admin is
  online, the links return when one is. Deprecated groups (groups this device
  can no longer run, kept read-only with their history; see
  [Groups](groups.md#9-groups-this-device-can-no-longer-run-deprecated-groups)) are
  device-local too: they are not in the backup and do not appear on a recovered device.
- **Contacts and reachability exactly as they were.** These are **rebuilt** — from your current
  group membership and from DM partners whose messages re-appear — rather than carried in the
  backup. Someone you knew only through a 1:1 contact, with no messages the relays still hold,
  is not automatically restored.
- **Device-local state:** relay configuration, which external signer you used, unread counts,
  reactions, and cached media. These are re-derived or simply start fresh.

---

## 6. Direct-message history

Direct messages are **not** in the relay backup, but the **incoming** half is recoverable, because
a message sent to you is sealed and stays on relays addressed to you. On a new device with
your recovered identity, the app **re-fetches** those messages and decrypts them, rebuilding the
other person's side of each conversation.

Two limits are important and honest:

- **Your own sent messages do not come back.** A message you send is sealed to the *recipient*,
  not to yourself, and no self-addressed copy is kept on relays — your outgoing side lives only
  in this device's local storage, which the backup does not include. A restored conversation
  therefore shows the other person's messages but not your replies.
- **Recovery is bounded by what relays kept.** Relays are not obliged to store events forever, so
  even the inbound half returns only as far back as relay retention allows; anything relays have
  discarded is unrecoverable.

The app reads these re-fetched messages leniently (older and malformed formats included) and
repairs damaged entries as it loads them.

---

## 7. Encryption and privacy

- **The backup's contents are readable only by you.** They are encrypted to your own key; relays
  and any other party see only ciphertext, and the individual categories inside are not labelled.
  (That a backup exists for your identity, and its size and update times, are visible — see §3.)
- **Restoring never makes your profile public.** Fetching your name during recovery is read-only;
  the app never re-broadcasts it (consistent with the never-public rule in the Profiles document).

---

## 8. Edge cases and how they resolve

**You lose the seed phrase and every device.** The account is unrecoverable — there is no other
path back (§2). While any device survives, the phrase can be read from it.

**You restore onto a device that already has state.** Restore updates the saved settings
and own profile present in the backup. Other device data remains in place (§4).

**Several backups exist.** The most recent one is used.

**The backup was written by a newer app version, or is damaged.** It is refused as a whole and you
are told the backup can't be used by this app version (§4).

**Relays are unreachable during restore.** Your identity is still recovered; you are told the
relays could not be reached and can check again (§4).

**Relays are unreachable when a backup is due.** The backup is retried in the background a few
times. Once retries stop, Settings offers **Retry backup**. A new profile change or putting the app in the background can also start a fresh round (§3).

**A new device restores, but relays have aged out old messages.** The inbound half of DM
history returns only as far as relays still hold it (§6).

**Your sent messages after a device loss.** Not recoverable — only messages sent *to* you are on
relays for you to re-fetch (§6).

---

## 9. Deliberately out of scope

- **Recovering an account without its seed phrase** — there is no reset or support-side recovery.
- **Backing up direct messages** — the inbound half is recovered by re-fetching from relays
  (bounded by retention); the sent half is not backed up and is not recoverable.
- **Backing up cached media files** — media is not part of the backup.
- **Live multi-device sync** — the backup restores or tops up a device; it is not a mechanism for
  keeping two active devices continuously in step (contacts, reachability, unread, and reactions
  are per-device).

---

## Sources

Reconciled across product specifications, acceptance criteria, the shipped implementation, and the
automated test suite:

- `specs/epic-marmot-library-adoption/acceptance-criteria.md` — AC-BKP and AC-REL-3
  cover settings and own profile, legacy group sections, encryption, and configured relays.
- `specs/epic-backup-restore-reliability/` — restore outcomes and retry.
- `specs/dm-message-recovery.md` and `specs/epic-dm-message-recovery/` — recovering the inbound
  half of direct-message history by re-fetching from relays, with lenient parsing and self-heal.
- `specs/spec.md` / `specs/user-stories.md` — seed-phrase identity recovery.
  (`specs/peer-backup.md` describes a complementary peer-stored layer that is **not shipped**; the
  mechanism documented here is the relay backup.)
- Implementation under `app/src/lib/backup/relayBackup.ts` (assembly, self-encryption, publish, and
  settings/profile restore), `app/src/lib/nostrKeys.ts` with the seed/mnemonic
  handling (identity recovery), and the direct-message historical re-fetch and self-heal in the
  chat-persistence and DM-subscription code.
- The `groups-seed-phrase`, `groups-seed-recovery`, `dm-historical-recovery`, and
  `groups-backup-restore-outcomes` end-to-end specs, and the unit tests for backup assembly, lookup
  outcomes, validation, restore, scheduling/retry, and the seed mnemonic — including the assertion that the profile is never broadcast on restore.
- `specs/epic-cross-admin-admission/` (AC-CHAN-6, AC-HAND-2) — link records, link keys
  and decision records are excluded from the backup and recovered by an automatic sync
  request to the group's other admins; `app/src/lib/marmot/linkAdmission/` and its suites.
- `specs/epic-marmot-migration-robustness/` (deprecated groups are local overlay rows) together
  with the adoption epic's AC-BKP criteria (backups carry no group sections).
