# Profiles & identity

*Who you are in the app (an auto-generated identity) and how you present yourself (a
name and avatar) — how a profile is set, where it is allowed to travel, and how you come
to see other people's profiles — governed by one hard rule: your profile is never made
public.*

---

## 1. The privacy invariant

**Your profile — your display name and avatar — is never posted publicly for anyone to
read.** It is disclosed only to an audience already entitled to it, and only in forms that
cannot be turned into a public posting of your profile. Concretely, it travels:

- **inside a group**, as a message encrypted to that group's members;
- **to a single contact**, as a sealed, single-recipient private message (a join request
  likewise carries your name privately to the one admin who receives it);
- **on a contact card you deliberately hand out**, which carries your name and your selected catalog avatar; and
- **inside your own backup**, encrypted so that only you can read it (see the backup
  document).

It is **never** written to a public relay for an unaddressed audience to read. This is a
product constraint the app enforces through its own send discipline — not a guarantee the
network makes. Encryption keeps relays from seeing your name or avatar on the wire; the
"nothing public" half additionally relies on the people who legitimately hold your in-group
profile not re-posting it (§5.1).

---

## 2. Your identity

The first time you use the app, it **generates an identity for you automatically** — a
cryptographic key pair — with no sign-up, email, or password. That identity is what makes
messages provably yours. Its public half has a shareable form (an **npub**) you can hand to others so
they can add you. Its private half normally **stays on your device** (and is what a backup
protects — see the backup document); alternatively the app can delegate signing to an
external signer — a browser extension or a remote signing service — in which case the private
key lives there instead of on the device. While an external signer is connected, the
messages, reactions and edits the app publishes are signed by it; disconnecting it returns
signing to a key on the device. Group features require a signer that supports
NIP-44 encryption and decryption. The app reports group access as unsupported when
the connected signer lacks that capability.

**When the identity is created.** The home page is public content and shows without an
identity. Every other page needs one and creates it on arrival. On a first visit that
lands on the home page, creation waits about half a second, or until you first interact
with the page, switch away from it, or navigate. A device that already holds an identity
starts its session at once on every page.

| | |
|---|---|
| What you gain | A first-time visitor sees the home page sooner, because setting up the account does not compete with showing it. |
| What you pay | For that moment a first-time visitor has no identity, and your name and avatar appear a moment after the page on every visit. |
| What you never pay | A returning user's messages are not delayed, and nothing is created or stored while a device wipe is pending. |

The home page appears in your saved appearance and language from its first moment. When
either differs from the built-in default (English, the default theme), the page stays
blank until your settings are applied instead of showing the default version first.

Being invitable to groups requires publishing small **cryptographic key packages** to
relays. These contain public cryptographic material and reveal nothing about your name
or avatar. The app tries to create a reusable package when group startup finds none.
Saving new relay settings rebuilds the group connection and attempts to rotate the
listed packages onto the new relays. Afterwards the app checks each relay in the new
set individually: a relay that does not accept the current packages (it refuses them
or does not answer) is reported as an incomplete relay update through the same warning
and retry path as any other failed step, and the save is not silently treated as done. When the rotation itself fails, that failure
is the reported problem; the per-relay check is then left to the retry or the next startup.

The device remembers locally which relays have acknowledged the current packages; this
record never leaves the device and is cleared with a device reset. Each time group
startup completes with this device holding the account, it compares the record with the
configured relays. A relay missing from the record (for example after a save that was
interrupted before the packages were sent) receives the existing packages again; no
new packages are created or rotated for this. When every configured relay is recorded
and the packages are unchanged, nothing is sent. A relay that still refuses is retried
at the next startup. Guarantee: coverage is recorded only from real acknowledgements,
so a relay can still lose a package later without the device noticing until the
packages next change.

The app advertises its configured inbox relays when it finds no inbox list or finds
one it owns. If another client owns your inbox list, the app uses those inbox relays
and preserves the list. The announcement carries relay addresses and no profile data.

---

## 3. Your profile

Your profile is two things you control: a **display name** and an **avatar**.

- The display name is capped at a modest length (32 bytes); beyond your choice of text
  there are no other constraints.
- An avatar is **always present** — if you never choose one, the app fills in a default. A
  name, by contrast, is optional: until you set one, you appear under a shortened form of
  your identity key rather than a chosen name.

Your profile lives **on your device**. Editing it updates immediately everywhere it is
shown to you, and marks your backup as needing to be re-saved. Editing does **not** post
anything publicly (§1); instead it *propagates* over the two private channels (§5).

---

## 4. Identity settings vs. profile

The app separates **personal presentation** from **technical identity**:

- Presentation — your name, avatar, and app preferences (theme, language) — is what you
  routinely edit.
- Technical identity — your shareable npub, your backup and restore controls, and relay
  configuration — is kept apart, so day-to-day profile editing never sits next to the
  levers that could disrupt your account.

The most destructive of those levers, **wiping the account**, requires an explicit typed
confirmation before it will proceed — it cannot be triggered by a single stray action.

---

## 5. How your profile reaches other people

A profile is only useful if others can see it, so the app propagates it — but only over
the two private channels of §1, and by two different mechanisms.

### 5.1 Inside a group

Within a group, your profile is a **signed** profile message sent as an encrypted group
message — visible only to members. You share it **proactively**: your app publishes your
signed profile to a group when you join, and re-sends it to every group you are in whenever
you edit your profile, so members normally have it without asking. A member who is still
missing someone's profile — or who holds one that has gone **stale** (more than about a week
old) — **requests** a fresh copy from the group, and the owner (or a relayer, below)
answers. Group profile requests and publication run in the active group tab. A pending
invitation can show a sponsor-supplied group name, with a generic label until it arrives.
The invitation preview carries no member profiles (see [Groups](groups.md#51-a-welcome-must-be-accepted-pull-only)).

The signature enables **relaying on someone's behalf**: if the person whose profile is
needed is offline, any *other* member who already holds their signed profile can relay it to
whoever is missing it. Because it is signed by its owner, a relaying member cannot tamper
with or forge it, and the relayed copy is always attributed to its true author, never to the
relayer — staying inside the group's encrypted channel throughout. When two sources could
answer, the **most recent** profile wins.

### 5.2 With a single contact

With a 1:1 contact, your profile travels as a sealed private message addressed to that one
person. This channel **heals itself**: when a contact is missing your name or avatar, their
app asks for it and yours answers. It retries on a slowing schedule, but **not forever** — it
gives up after about a month of unanswered attempts, and treats an answer that brings a name
but no avatar as complete enough to stop; a later sign that the contact is active can restart
it. Your app also **pushes** your profile proactively — to a new contact the moment a pairing
completes, and to all your active contacts whenever you edit — so contacts usually have your
latest details without asking. (A given asker is answered at most about once an hour, a limit
that resets when the app restarts.)

Two properties of this channel are deliberate:

- **The 1:1 profile message is unsigned** — unlike the in-group one. A *signed* profile
  handed to a single recipient would be a self-contained, publishable artifact they could
  re-post to a public relay as *your* public profile. Sending it unsigned removes that risk;
  its authenticity instead comes from the sealed envelope, which proves who sent it. The
  in-group profile (§5.1) *is* signed despite this — a deliberate, narrower trade: a
  signature there is the price of letting one member relay another's profile without being
  able to forge it, and the audience is the already-trusted group rather than a lone
  recipient. (This is **ADR-007**.)
- **Blocking a contact stops this exchange in both directions.** A blocked contact is sent
  no profile and their updates are not taken in — even though the underlying "ever-known"
  trust never forgets them (see the Contacts document). Profile disclosure is gated on the
  contact being *currently active*, not merely ever-known.

A newly shared pairing card can display its owner's catalog avatar even when the owner is
offline. The signature covers the catalog identifier. The recipient resolves it in their
bundled catalog. Older cards remain readable, and cards without a recognized catalog avatar
still provide a name. Adding a bare npub requests missing profile details privately. The
recipient's existing contact and block checks govern whether their client answers.

---

## 6. Seeing other people's profiles

- **In a group**, a newly added member first appears without a profile — recognisably
  present but not yet named — until their profile arrives by §5.1; then their name and
  avatar replace the placeholder. A member approved through a join request can carry the
  name they gave, so they are named immediately rather than waiting.
- **A contact's** name and avatar arrive over §5.2 and are cached locally, so you see them
  without re-fetching.
- **A stranger's** profile is never solicited or accepted: a profile request from someone
  you have no connection to is ignored, and an unsolicited profile message from a stranger
  is discarded — it creates no contact and caches nothing. Profile exchange rides on the
  same reachability gate as messaging (the walled garden).
- Where two versions of the same person's profile exist, the **more recently updated** one
  wins, so profiles converge rather than flip-flop.

---

## 7. Edge cases and how they resolve

**You recover your identity on a new device.** Your own profile can come back from
the encrypted backup. Group memberships and learned member profiles stay outside
recovery. You can exchange profiles again after rejoining.
[Backup & recovery](backup-and-recovery.md#5-what-comes-back-and-what-does-not)

**The account part of the app fails to load.** The home page still shows. Any other page
reports that it could not be loaded and offers a reload; no identity is created until the
reload succeeds.

**Your saved settings cannot be applied because the app does not start.** A page held back
for a saved appearance or language shows after four seconds in its default version rather
than staying blank.

**A member is offline when their profile is needed.** Another member who holds their signed
profile relays it on their behalf (§5.1); no one has to wait for the absent member to come
back.

**A profile message forged to look like someone else's.** Rejected before it is accepted —
in a group by the owner's signature, in a 1:1 by the sealed sender identity. A forged
profile never overwrites a real one.

**A profile arrives out of order or from a stale source.** The most-recently-updated
version wins, so a late-arriving old copy cannot clobber a newer one.

**A contact never answers a profile request.** The 1:1 heal loop backs off and, after about
a month of silence, gives up; a later sign the contact is active restarts it (§5.2).

**A contact you have blocked.** No profile flows to or from them, in either direction,
despite their permanence in the ever-known set (§5.2).

**You have not set a name yet.** Your app will not answer a *contact's* profile request
until you have a name to share. (Inside a group it still publishes whatever profile you
currently have.)

**A malformed or unsafe avatar reference.** Both channels apply the same rule: an avatar
reference is accepted only if it is a secure (`https://`) or scheme-relative (`//`) web
address of bounded length with no whitespace; anything else — an insecure address, an
embedded or script reference, an oversized value — is rejected on receipt. The same rule
is applied again whenever a stored group-member profile or cached contact is read, so an
unsafe reference saved before this check existed is never shown either; only the avatar is
dropped, the name is kept.
On the 1:1 channel the whole profile message
carrying it is rejected; *inside a group* only the avatar is dropped and the rest of the
profile (the name) is still accepted, so the member shows by name without a picture.

**Someone you share several groups with edits their profile.** The update lands in **every**
group you share with them, not just one.

**Wiping the account.** Only proceeds after an explicit typed confirmation; it clears the
identity and profile from the device. Any other tab of the app open on the same browser is
told and reloads, so none keeps showing — or acting on — the wiped account's cached data
(reactions, groups, chats); each comes up on whatever is stored now. The wipe finishes erasing the device's stored data
before the other tabs are told, so none can come back up on the old account's data; likewise,
recovering a different identity from its seed phrase in one tab reloads the other tabs. The notice is a bare
"the account changed" signal on the device: it carries no identity, profile or other data, and
nothing is published.

---

## 8. Deliberately out of scope

- **Any public profile.** There is no mode in which your name or avatar is posted to a
  public relay — the app has no public-profile surface at all.
- **Fetching a stranger's profile.** The app does not look up the profile of an arbitrary
  key you have no connection to.
- **Multi-device profile sync as a live service** — a profile is local to a device;
  carrying it to another device is the job of backup/restore (see the backup document), not
  a continuous sync.

---

## Sources

Reconciled across product specifications, acceptance criteria, architecture decisions, the
shipped implementation, and the automated test suite:

- `CLAUDE.md` — the profile privacy invariant (never broadcast profile metadata).
- `specs/epic-profile-settings-separation/` — separating presentation from technical
  identity.
- `specs/epic-member-profile-discovery-and-relay-on-behalf/` and
  `specs/profile-discovery-and-relay.md` — in-group profile discovery, signed profiles, and
  relaying on behalf.
- `specs/epic-direct-contact-profile-exchange/` and
  `specs/direct-contact-profile-exchange-spec-request.md` — the 1:1 self-healing profile
  channel.
- `docs/adr/ADR-007-adopt-gift-wrapped-1-1-direct-contact-profile-exchange.md` (gift-wrapped 1:1 profile exchange; the unsigned-announce and
  active-contact-disclosure reasoning), building on `ADR-002`/`ADR-005` (the reachability
  gate profile exchange rides on).
- `app/pages/_app.tsx`, `app/src/lib/pendingPaint.ts` and
  `app/tests/e2e/public-startup.spec.ts` — when the session starts and how the home page
  first appears.
- `specs/epic-marmot-library-adoption/acceptance-criteria.md` — AC-BOOT-2, AC-CTX,
  AC-MT, AC-REL, AC-SIGN and AC-BKP.
- Implementation under `app/src/lib/nostrKeys.ts`, `app/src/context/` (identity and
  profile), `app/src/lib/marmot/groupSessionProfile.ts` and
  `app/src/lib/marmot/handlers/profileHandler.ts` (group profiles and relay-on-behalf), `app/src/lib/dmProfile/` (1:1 exchange), `app/src/lib/avatar.ts`, and the profile/settings pages.
- The profile, avatar, member-profile, and `dm-profile-*` end-to-end specs — including the
  test asserting **zero** public kind-0 events are published — and the unit tests for
  profile serialization and LWW merge.
