# Notifications & unread

*What the app draws your attention to — new messages, join requests, expiring invite
links — and, just as importantly, what it deliberately stays quiet about. Plus how unread
counts are kept honest across reloads.*

---

## 1. What this covers

The app keeps an **in-app notification indicator** and **unread counts** so you can see, at
a glance, where there is something new. All of it is **derived locally** from activity your
device has already received over the encrypted channels — nothing about your notifications
or read state is ever published to anyone.

Notifications reuse the **same gates as messaging** (the walled garden, blocking, pending
contacts): the indicator can never surface something the app would not have let you receive
or see in the first place. The same checks apply whether or not the conversation is open.

---

## 2. Chat unread and pending activity

A new chat message in a conversation you have not opened raises its unread count.
A message in the open conversation updates it in place and is marked read. Pending
join requests and invitations track decisions that remain outstanding.

---

## 3. What raises a notification

The app counts group and contact activity in their respective areas:

- **A new group message** — raises the unread count for that group, unless you currently have
  that group open. Your own messages appear once and become confirmed when the group
  accepts them, without raising unread or an alert.
- **A new direct message** — raises the unread count for that conversation, unless you have it
  open. This is subject to the full set of gates in §4 (a stranger's, a blocked person's, or
  a still-pending contact's message does not raise anything). Only actual chat messages count
  — a reaction or other background signal does not.
- **A pending group join request** — counts on **every admin** that holds the request
  (not only the one who made the link) until it is approved, declined or cleared, and
  each admin's count drops as soon as that admin sees the decision. A duplicate of a
  pending request does not count again. An admin who stops being an admin loses its
  pending requests and their count at once.
- **A received group invitation** — counts in Groups while it is pending. Its sponsor
  context can update the label without adding a count.
- **A contact awaiting your confirmation** — counts in Contacts as a pending decision.
  Their messages do not add unread until you confirm them.
- **One of your invite links expiring** — raises a count for the group the link belonged to,
  once per link, noticed by a periodic check. Only the admin who made the link is told;
  co-admins that received a copy of it are not.

Group activity is processed by the active group tab. DM and contact counts can still
update while another tab is active for groups.

---

## 4. What never raises a notification

The following are deliberately silent — several of them the same rules that govern messaging
itself:

- **Your own messages** — you are never notified about what you sent.
- **The conversation you have open** — new chat in the open group or DM updates in place and is marked
  read (§2).
- **A message from a stranger** — someone outside the walled garden (neither a current
  group co-member nor an ever-known peer) is dropped before it is stored or counted; they
  cannot get your attention at all. (See the Contacts document for the reachability model.)
- **A message from a blocked person** — vetoed at the same gate; blocking silences them
  everywhere, including the indicator.
- **A message from a still-pending contact** — a contact you have not yet confirmed is held
  quietly: their messages are received and kept but raise nothing while they are pending.
  Nothing is lost — once you confirm the contact, those messages count as unread (below).
- **A join request that gets dropped** — a request through a deleted or expired invite link,
  from someone already a member, or one that fails its authenticity check is silently
  discarded and never raises anything (see the Groups document).
- **Background signals and non-message activity** — profile updates, pairing
  acknowledgements, sponsor context, reactions, edits, deletes, and polls do not raise
  chat unread. A roster change by itself raises no chat alert. A departure announcement
  delivered as a chat message follows the group-message rule.

These gates are evaluated on **every** incoming message against the *current* state, so a
person you block mid-conversation stops raising notifications from their very next message.

---

## 5. Unread counts, kept honest

Unread counts are designed so they neither miss activity nor invent it:

- **Marking a conversation read** records how far you have read (a per-conversation "last
  read" point), so older messages are never re-counted and re-opening a conversation you have
  caught up on shows nothing new.
- **Counts are reconstructed on startup** from your stored history, so a reload does not lose
  or double-count unread activity — and this reconstruction never clobbers a live message
  that arrives while it is running, nor lets a count regress below what is genuinely unread.
  (One narrow exception: a direct message that raised a count for a conversation you never
  opened leaves no stored copy, so after a reload that particular unread is recovered only if
  the network re-delivers the message, not from local history.)
- **Some counts also go down as you act on the items** — approving or declining a group join
  request lowers that group's pending-request count, one at a time.
- **A group history withdrawal recalculates unread.** If a competing branch loses,
  unread reflects the messages that remain. Withdrawal adds no alert and does not
  recall one that already fired. Retrying your own withdrawn message does not raise
  unread. See [Groups](groups.md#fork-withdrawal-and-send-retry).
- **Some counts are cleared entirely** (rather than marked read) when the underlying
  relationship ends: blocking a contact removes their unread count along with the wiped
  conversation, and leaving a group or being removed clears that group’s counts. A group
  that becomes deprecated (no longer runnable on this device) has its unread and
  join-request counts cleared, except items another local account's copy of the same group
  still uses, and never raises anything again unless it becomes live
  again (see [Groups](groups.md#9-groups-this-device-can-no-longer-run-deprecated-groups)).
- **A blocked contact never counts.** The startup reconstruction skips blocked contacts and
  drops any count one still holds — this covers contacts that were hidden before blocking
  existed and kept their history. Only the count goes; their stored conversation is untouched.

The net effect: the indicator reflects genuinely-unseen activity, and stays stable across
closing and reopening the app.

---

## 6. Edge cases and how they resolve

**You block someone mid-conversation.** Their **next** message — and every one after —
raises nothing; the gate is re-checked per message against the live block state.

**A contact is both pending and blocked.** Blocked wins — silent either way.

**A pending contact you then confirm.** The messages that arrived while they were pending
now count as unread for that conversation, as if they had just arrived. A message that
arrives at the very moment you confirm is counted too, exactly once. Opening the
conversation marks them read as usual.

**A message arrives for a conversation you have open.** No notification; the view updates and
the conversation stays marked read (§2).

**A stranger becomes unreachable and is cleaned up.** Their unread count is removed along with
their conversation. (A *blocked* peer's count is instead removed at the moment you block them
— a different trigger, §5.)

**An invite link expires.** Noticed within a short interval by a periodic check and counted
once; it is not re-counted on later checks, and the count survives a reload because it is
derived from stored state.

**A link expires while you have its group open.** It is consumed silently at that moment —
and because each link is only ever counted once, it will not resurface as a notification
later either.

**An expiry for a group not in your groups list.** Leaving a group clears its expiry count.
Expired links of a group you are no longer in do not count:
once your groups list has loaded, expiry counts are kept only for groups in it, so the
indicator never shows an expiry with no group to clear it from. Nothing is pruned while the
list is still loading, and the links themselves are left as stored.

**A reload while counts are being rebuilt.** A message that arrives mid-rebuild is still
counted, once, and a rebuild never lowers a count below what is actually unread; a
conversation read during the rebuild stays read.

---

## 7. Deliberately out of scope

- **Publishing anything about your notifications or read state** — all of it is local; nothing
  is sent to anyone.
- **Notifying for activity you could not receive anyway** — strangers and blocked peers are
  silenced by the same gates that stop their messages.
- **Per-message or per-conversation muting** — beyond blocking a contact and the
  open-conversation suppression, there is no selective mute.
- **System/OS-level push notifications** — this document describes the in-app indicator and
  unread counts; delivery of alerts outside the app is not part of this behaviour.

---

## Sources

Reconciled across product specifications, acceptance criteria, architecture decisions, the
shipped implementation, and the automated test suite:

- `specs/epic-notification-domain-invariants/` — the two core invariants (off-domain raises,
  on-domain updates in place) and the "must never notify" rules.
- `specs/epic-dm-walled-garden/`, `specs/epic-block-contact/`, and
  `specs/epic-pending-contact-confirmation/` — the reachability, block, and pending gates the
  notification path reuses; `specs/epic-group-invite-links/` and
  `specs/epic-invite-link-lifecycle/` — join-request and expiry notifications.
- `docs/adr/ADR-002-mutual-contact-graph-and-pull-only-invitations.md` / `ADR-005` (reachability) and `ADR-008` (block as a deny layer AND-ed at
  every peer channel, the notification path included).
- `specs/epic-marmot-library-adoption/acceptance-criteria.md` — AC-OWN, AC-WDR,
  AC-INBOX and AC-MT cover confirmation, withdrawal, inbox routing, and the active tab.
- Implementation under `app/src/lib/unreadStore.ts` (the four counter slices, last-read
  timestamps, startup reconstruction, purge), `app/src/lib/directMessageNotifications.ts` and
  `DirectMessageNotificationsWatcher.tsx` (DM gating), the group-message and join-request
  counters in `app/src/lib/marmot/groupSessionHistory.ts` and
  `app/src/lib/marmot/groupSessionMembership.ts`, and `app/src/lib/marmot/inviteExpirySweep.ts` (expiry).
- The `groups-notification-domain-invariants` end-to-end spec and the unit tests for the
  counter increment/clear, last-read, active-view suppression, and pending/blocked/stranger
  gates.
- `specs/epic-marmot-migration-robustness/` AC-VIEW-6 and `app/src/lib/marmot/deprecation/retireCounters.ts`
  — deprecated groups clear and never raise counts.
