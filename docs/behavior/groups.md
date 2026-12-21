# Groups

*The full lifecycle of a group: creating one, the admin and member roles, bringing
people in (by identity, by link, by join request), joining one, renaming, leaving,
membership removal, and groups this device can no longer run (deprecation and
re-creation) — with the reasoning and failure modes the product deliberately accepts.*

---

## Opening the group list

While the account starts, Few shows the group names and member counts last
saved for that account on this device. These can be out of date. Opening a
saved card takes you to the group, where chat and management wait for the
session to be ready. Read-only history remains available during startup.

The list updates as the session reconciles membership. With no saved cards,
Few shows a loading message until it can show groups, invitations, outstanding
requests, an empty list or a startup problem.

## Public relay defaults and recovery

Saved personal relay lists stay in place. Accounts without a saved list use Primal,
Ditto, Damus and nos.lol on the public deployment. Those defaults also affect
KeyPackage publication and inbox relay lists managed by Few.

A synced admin can automatically expand a group using exactly Damus and nos.lol
to include Primal and Ditto. For groups on exactly four of those operators and
relay.nostr.net, the fifth serves as a standby. Clients query the standby on
connection and fifteen minutes after a completed scan. That operator sees the
group filter identifier and connection metadata. Custom routes outside this
policy and LAN deployments do not participate.

An admin can replace one route automatically after at least a day of repeated
connection failures and verified readback on the standby. Missing history alone
does not qualify. Recent encrypted chats can be repaired on shared original
routes. A new operator receives the available encrypted transition chain and
no earlier chats through this process.

If delivery is uncertain, a warning on this device offers **Check relay update**.
Chat can continue, but membership and settings changes may remain blocked on
this device until the relay serves the signed update or later group changes put
its parent beyond the rewind window. Other admins can manage the group.
Keep local data and try a different network. See [Group relay recovery](../group-relay-recovery.md).

## One active tab per account

In the same browser, one tab at a time sends and processes group activity for an
account. Other tabs of the same browser say that Few is already open in another tab or
window and that closing it there makes groups usable here, and they show the locally
saved group list for reference. Groups, invitations and invite links cannot be used
in a waiting tab; an invite link opened there cannot send its join request until the
active tab releases access. Group changes do not live-sync into the waiting tab. It
uses the saved list for DM reachability.
When the active tab releases access, a waiting tab takes over automatically without a
reload; an invite link already open there then completes without reopening the link. A
waiting tab offers no way to take access over itself. See [Contacts & direct messages](contacts-and-direct-messages.md#7-direct-messages)
for the separate DM behaviour. Deprecated groups (§9) are listed read-only in every tab;
only the active tab can delete or recreate one.

When cross-tab text sending is enabled, the active tab claims each request once.
If local storage fails during a handoff, Few keeps an uncertain result distinct
from a confirmed send. Checking the result never sends the text again.

## Receiving messages after reopening

The app keeps accepted group events on this device before applying them to chat, polls,
reactions, profiles, and edits or deletes. If processing is interrupted, reopening the
app retries unfinished work in each group's saved order. Repeat delivery of a processed
event does not add another message or unread count. An event that repeatedly fails
recovery stops retrying after five failed recovery attempts so it cannot stall every
reopening.

### Fork withdrawal and send retry

When members make competing changes to a group, one branch of its history can lose.
The app withdraws events that are no longer part of the accepted history. Another
member's withdrawn message disappears, unread is recalculated from the remaining
messages, and reactions, poll results, and edits or deletes reflect the history that
remains, including when your own contributions are withdrawn. A message can return if its branch later wins.

Your own withdrawn chat message stays visible as failed and can be retried. An
unconfirmed send can also fail when the app can no longer send it, its send operation
fails, the group switches branches, or it stays unconfirmed for a minute after the
send finishes and the group has caught up. A message still queued for sending stays
pending. Only a manual retry resends a failed chat message. It uses the same message
identity, so confirmation updates the existing row. A late confirmation can also recover a failed row. See
[Notifications & unread](notifications-and-unread.md#5-unread-counts-kept-honest) for
what changes in unread and what happens to alerts already raised.

## 1. What a group is

A group is a shared, end-to-end-encrypted conversation whose membership is enforced
cryptographically: a person can read a group only while they hold its keys, and the
relays that carry the traffic cannot see who is in it or what is said. Membership is
the source of truth for everything else — only members converse, and (as the DM rules
elsewhere describe) sharing a group is what lets two people message each other
directly.

Within a group there are two roles: **admins** and **regular members**. Admin is the
authority to **change the group** — its membership and its name. Regular members do
everything that is about *participating*: read, send, react, vote in polls, share
content, and leave. The guiding split is: **conversation is open to all members;
control over the group is held by a few.**

---

## 2. Creating a group

Anyone can create a group by giving it a name. The creator becomes its **sole member
and sole admin**; the group starts with exactly one person and exactly one admin, and
can never begin with zero admins. Creating becomes available once the app has finished
starting up its group machinery; until then the create action is disabled rather than
offered and then failing. From that point, growing the group is an admin
action (§4), and the roles behave as in §3.

---

## 3. Roles: admins and members

On mobile, tap **Members** in the group detail to collapse or reopen the roster.
Chat stays available while the roster is collapsed. Join requests appear inside the roster.

### 3.1 Who is an admin

- **The creator** starts as the only admin (§2). When a trusted member has joined,
  the sole admin sees a reminder to use **Make Admin**. Confirming shares full
  admin rights. Nobody is promoted automatically. A second admin can help with
  [lost-device replacement](backup-and-recovery.md) if the first loses access.
- **Everyone who joins afterwards** — whether by a direct invitation or by an approved
  join request — joins as a **regular member**. Being admitted grants membership only;
  it never grants admin.
- **Older groups** predate admin roles and carry an arrangement in which every member
  is an admin. Admin is never removed, so those members keep it; but anyone invited
  into such a group *after* admin roles arrived joins as a regular member, so an old
  group that keeps growing becomes **mixed** rather than staying all-admin.

### 3.2 What admins can do that members cannot

These actions are **admin-only**; a regular member cannot perform them.

| Action | Admin | Regular member |
|---|---|---|
| Invite a member (by identity) | Yes | No |
| Create and delete invite links | Yes | No |
| Approve or decline a join request | Yes | No |
| Cancel a pending invitation | Yes | No |
| Remove another member | Yes | No |
| Rename the group | Yes | No |
| Grant admin to another member | Yes | No |
| Leave the group | Yes* | Yes |
| Read, send, react, poll, share | Yes | Yes |

*An admin can always leave **except** when they are the only admin *and other members
remain* — see §7. A sole admin who is also the last member can still leave, which
dissolves the group.

**Where "admin-only" is actually enforced.** For actions that change the group's
shared state — inviting, cancelling an invitation, removing a member, renaming,
and granting admin — the restriction is enforced in two independent places: the app
will not initiate the action for a non-admin, *and* the protocol itself rejects such a
change even from a modified client. Two actions are weaker: creating an invite link
and *declining* a join request are purely local decisions with no protocol
counterpart, so for those the app's own refusal is the only barrier. Deleting an
invite link is the same kind of act: it is announced to the other admins (§4.6), not
enforced by the protocol.

An admin can grant admin to and remove a confirmed member, each only after an explicit confirmation, on any device.

### 3.3 Granting admin

An admin may grant admin status to a **confirmed** member (one the group has already
registered by receiving their profile — not someone still mid-join). The grant takes
effect only after the acting admin **explicitly confirms** it, having been told it
cannot be undone. Once it propagates, the promoted member holds every admin authority,
including granting admin to others. It is never available for the acting admin
themselves, for existing admins, or for not-yet-confirmed members.

**Granting is one-way and permanent.** There is no demote or remove-admin operation
anywhere in the product. An admin who is still a member is never dropped; the only way
the admin list ever shrinks is when an admin themselves stops being a member (§7, §8).

**Why one-way, rather than a demote.** The underlying protocol offers no safe way to
remove an admin: a change to the admin list is a wholesale replacement with no
protocol-level protection for the existing set, and concurrent changes are resolved
last-writer-wins, so a losing change is silently dropped with no error. A demote built
on that foundation would be both dangerous — any admin, or a hostile client, could
strip the creator or a co-admin with nothing at the protocol level to stop it — and
unreliable, since it could be silently lost to a concurrent change. Restricting every
change to *additions only* is what makes the operation safe: concurrent grants merge
without ever removing anyone. Permanence is a consequence of the protocol's limits,
not an arbitrary rule. (This posture is recorded in **ADR-003**.)

**An honest caveat.** This add-only rule is enforced by the app, not by the protocol,
which would allow a wholesale rewrite of the admin list. The guarantee holds only as
long as everyone uses a conforming client; the product does not claim a cryptographic
guarantee of non-revocability.

**Concurrent grants.** If two admins each grant a *different* member at nearly the same
time, one grant can be lost — and neither admin is told, since both see success. The
only sign is that the intended member never gains admin authority; the remedy is to
grant again. Granting the *same* member twice is harmless: the second grant is a no-op.

---

## 4. Bringing people in (the admin side)

There are two ways an admin adds someone: inviting a known identity directly, or
issuing an invite link that turns into a join request the admin approves. Both are
admin-only, and both end in a **Welcome** that the recipient must accept (§5).

### 4.1 Inviting by identity

An admin invites someone **from their contacts** — only an existing contact can be
invited into a group. A stranger cannot be invited directly; they must be added as a
contact first. A contact who is already a member, blocked, or still pending
confirmation as a contact cannot be selected. A contact who has been invited but has
not yet accepted already counts as a member of the group, so they too cannot be
selected again; they are marked as **invitation pending** — distinct from a confirmed
member, who is marked as already in the group. There is no resend path while an
invitation is outstanding.

For an invitation to succeed, the invitee must have **published the identity keys**
that let others add them (this happens automatically when someone sets up their
identity). If they have not, the invitation fails with an explanation that the person
hasn't set up their identity yet. If delivery cannot be confirmed, the invitation can remain retryable.

**Where the invitee's keys are looked for.** The inviter searches its configured relays
and safe public relay addresses advertised in the invitee's inbox and write relay
lists. It tries up to six matching key packages, newest first, skipping packages that
cannot be used. An invitation can fail if the inviter cannot discover the invitee's
lists or keys from the relays it can reach. The Welcome is delivered through the
invitee's inbox relay routing (see [Contacts & direct messages](contacts-and-direct-messages.md#7-direct-messages)).

A successful invitation adds the person to the roster and sends them a Welcome; it
does **not** make them an admin (§3.1). Inviting from the contact's own profile
confirms success there even when that was the last group they could be invited to —
the confirmation does not disappear just because no group is left to offer.

### 4.2 Invite links

An invite link lets an admin admit people who are not yet contacts. A link carries an
**opaque identifier** and the link's own **public key**, not any group secret — it
cannot by itself add anyone. Opening a link produces a **join request** to the group's
admins (§4.3); it is permission to *ask*, not an open door.

- **Only an admin can create a link, and only from their own device.** Every link gets
  its own key pair. The link's private key is handed to every other admin of the group
  (§4.6), so the link and the join requests it produces are visible to **every current
  admin**, not only the one who created it. Any admin can delete any of the group's
  links at any time; the deletion reaches the other admins. The usage tally and the
  expiry notification stay with the admin who made the link.
- **Creating a link needs a relay to accept its public relay list.** If no relay
  acknowledges it, creation fails visibly instead of producing a link no one could
  answer.
- After creation, the share dialog shows a QR code and an abbreviated, single-line URL.
  The QR and the copy button both use the complete invitation link.
- A link records how many people have **joined through it** — an approval tally, not a
  count of who is currently a member (someone who joined and later left still counts).
- **A link cannot be recalled — only ignored.** Once shared, a link is out in the
  world — on a phone, in a chat history, on a printed page — and the app has no way to
  make the URL stop working. Everything that "stops" a link works the same way: by
  making the admin's app **silently ignore** any join request that presents it. There
  is no revocation of the link itself, only a standing decision to drop what it
  produces. A link stops admitting anyone in exactly two ways:
  - **An admin deletes it.** Deletion is immediate and **terminal** — a deleted link
    cannot be reactivated; to admit people again the admin creates a fresh one.
  - **It expires on its own.** Every link expires automatically **one day** after it
    is created, with no admin action, and an expired link admits no one. The one-day
    rule is enforced for every link, including ones already stored when it took effect.
- When one of an admin's links expires, the admin is **notified** — except for links
  that were already more than a day old when the one-day rule took effect, which are
  treated as long-expired and raise no notification. The person holding a link is never
  told it has died — their request simply never leads to admission.

### 4.3 Join requests

A join request is a private message to the group's admins — encrypted and addressed to
the link's own key, never a public post — and it carries the requester's chosen display
name inside that encrypted envelope (never broadcast). The request's sender is
cryptographically authenticated, so it cannot be forged to look like it came from
someone else.

- **A join request reaches every current admin of the group** — whoever made the link,
  and whenever the admin became one. The request is addressed to the link's key, which
  every admin holds, so any single admin who is online sees it; the link maker being
  offline or gone does not strand it. An admin promoted after the request was sent
  receives the link and sees the request without reloading (§4.6). Each admin that sees
  a request gets its own pending-request notification.
- **Every request requires an explicit admin decision** — approve or decline. There is
  no auto-approval. Any admin can decide any request; the first decision to reach the
  others settles it for all.
- A request is **silently discarded** (the requester is never told) when: the link is
  unknown, deleted, or expired; the requester is already a member; or the same person
  already has a request pending for that group (duplicates collapse to one).
- **Approving** admits the requester (exactly as inviting by identity does) and clears
  the request on every admin: each admin drops the row as soon as it sees the requester
  become a member, and the approving admin also tells the others. The requester joins
  automatically when approved by any admin (§5.2). **Declining** clears the request on
  every admin and sends nothing to the requester — a declined requester is never
  notified, deliberately, so there is no signal an outsider can use to probe the group.
  The cost is that a legitimately declined person may keep waiting without knowing.
- **Decisions are remembered.** Each admin keeps a record of every denial, approval and
  link deletion until the link's expiry plus two days (at most 500 per group; the
  oldest-expiring are dropped first). A remembered decision means a re-delivered or
  re-fetched request, or the same person asking again on the same link, does not bring
  the row back; a request on a different link appears normally. Approval wins over
  denial. A denial for someone who is already a member is ignored; a denial that
  arrives before the admission removes the row and the admission does not bring it
  back.
- Approving is always allowed regardless of the link's current state — the link's
  expiry/deletion only gates *incoming* requests, never an admin's decision on one
  already received. A request that was already on an admin's list when the link was
  deleted stays until decided; an approval already in flight when another admin deletes
  the link still completes. An approval after the link expired still admits the
  requester, but the approver no longer holds the link key and sends no proof, so the
  requester sees that Welcome as an ordinary manual invitation (§5.2).

### 4.4 Cancelling a pending invitation

An admin can cancel a pending direct invitation by removing the invitee from the
group and clearing the pending invitation. The action uses the same membership removal
as §4.5. Once the invitation is confirmed, removing the member is a separate admin action.

### 4.5 Removing a member

An admin can remove another member. As the membership change reaches each device,
the remaining members see the updated roster and use refreshed group keys. The removed
member's device clears its local copy when it learns of the removal (§8). An admin's
own exit is leaving (§7).

### 4.6 How admins share links and decisions

Links, join requests and decisions reach the other admins over a private **admin
channel**: one encrypted, addressed message per other admin, derived from the group's
admin list at the moment of sending. The channel is deliberately **not** a group
message, so regular members never receive it (a group message would reach every member,
and the product refuses to add an admin-only broadcast to the group, ADR-010).

- **What travels:** a new link with its key; a link deletion; a request decision
  (approved or denied); the group's links and decisions handed to a newly promoted
  admin; a request for such a handover; and a join request forwarded from an older app
  (below).
- **Delivery is best-effort per admin.** A send that fails for one admin is logged,
  never blocks the others and never undoes the sender's own change: the link stays
  usable by its maker, and a local approval, denial or deletion stays applied. An admin
  that missed a message catches up on its own: at every session start and relay
  reconnect (at most once per 10 minutes per group) it asks the other admins to resend
  the group's links and decisions, and any admin answers.
- **Two admins on one device each keep their own link records and pending lists.**
  Either admin can approve the request. The decision reaches the other account over
  the same admin channel used on separate devices.
- **A newly promoted admin receives everything live.** Every admin that sees the
  promotion sends the new admin the group's unexpired links (with keys) and the
  remembered decisions it can vouch for (deletions, denials, approvals whose admission this
  admin has seen — also after the person was removed — and approvals it received by
  handover); the new admin merges them and starts listening, so requests sent
  before the promotion appear without a reload. If no handover arrives within a minute
  of the promotion, the new admin asks for one. A handover that arrives before the
  new admin has itself seen its promotion is held (up to 24 hours) and applied once the
  admin list shows it.
- **Links that have already expired are not handed over.** An admin promoted after a
  link expired never sees its undecided requests; they stay only with admins who
  already had them. The same rule applies to a restored or fresh device.
- **A restored or fresh device recovers by asking.** Link records, keys and decisions
  are not part of the relay backup ([Backup &
  recovery](backup-and-recovery.md#3-the-relay-backup)); on first use after a restore
  or fresh install the admin asks the other admins to resend them.
- **An admin who stops being an admin drops its links.** On learning of its own
  removal or exit, an honest client discards the group's link keys, stops listening,
  and removes its pending requests and their notification at once, keeping only the
  decision records; later sends exclude it. Becoming admin again re-obtains the links
  by handover.
- **Only members can be heard.** An admin-channel message from someone who is not
  currently an admin is held (bounded, at most 24 hours) when the sender and receiver
  are both members and applied if the admin list changes in its favour; messages from
  non-members are dropped silently, and a flood of them cannot push out a member's
  held message.
- **Many links, bounded delay.** An admin listens live on at most 16 links at a time;
  further links are polled in rotation every three minutes, so their requests arrive
  with a short delay instead of live.
- **Older apps.** A co-admin on an older app version ignores the admin channel without
  error: it never sees links or requests it did not create, and nothing breaks for the
  others. A request that an older app sends to the link maker directly (the maker's
  identity is still in every link) is forwarded by the maker to the other admins; if
  the maker is offline, co-admins see it once the maker is back. Co-admins accept a
  forwarded request on the link maker's word, because the original signature is
  readable only by the maker. A link in the older format (no key) works as it did
  before: its requests reach only the link maker.
- **Relay discovery.** New invite links include a relay that acknowledged the link's
  publication. The requester uses it to find the link's signed relay list, so an
  admin can receive the request even when their configured relays are disjoint.
  The requester contacts relays already configured for them or the deployment,
  and public credential-free secure WebSocket relays. A missing or unusable
  signed list produces a send error for a keyed link. Existing keyed URLs
  without a relay hint use the requester's configured relays for discovery.
  For a request reported as pending on a phone, follow the [physical-phone delivery checks](../physical-phone-join-request.md).

**Who learns what (honest limits).** All traffic carrying names or keys is encrypted and
addressed; no profile information is published. What the design does expose or accept:

| Exposure or limit | Consequence |
|---|---|
| The link's public relay list is published in the clear | Reveals that a link exists and which relays the maker is configured with. It carries relay addresses only, never a name, avatar or description. Deleting the link asks relays to delete it; otherwise it lapses at expiry. |
| Relays see which accounts authenticate as a link's key | A relay can correlate the group's admins by their shared key authentication and count the requests addressed to a link. It cannot read them. |
| Anyone who holds a link's key can read its requests | After an admin is removed or leaves, a modified client that keeps the key can read requests on still-live links for up to 24 hours (a link's whole life). Honest clients drop the key at once. Keys are not rotated: that would cost every admin online coordination for a risk bounded by the link's one-day life. |
| Anyone who holds a link's key can redirect it | A key holder can replace or delete the link's relay list and divert or black-hole new requests for a live link. This is neither detected nor repaired. |
| A key holder cannot admit anyone | Admission is an ordinary group change and receiving members reject an addition made by someone who is not an admin. Holding the key grants reading, never admitting. |
| The approving admin chooses the group the requester lands in | The requester's app checks who approved and the group name, not the group's identity. An admin who approves (including a removed admin within 24 hours, using a modified client) can put the requester into a different group of the same name. Accepted, not mitigated: the requester has no way to verify the group's identity, and binding the link to the group would not stop an insider who clones the group's identifier. |
| Decisions protect against relays, replays and non-admins, not against a current admin | A current admin can flood the decision records to push honest ones out and bring a denied request back. Conversely, an approval received by handover is kept and passed on across restarts, so a current admin can suppress a person's repeat request on a link for the approval record's lifetime. This grants nothing beyond the admin's existing powers to add people and mint links. |
| Forwarded requests rest on the maker's word | See *Older apps*. |

---

## 5. Joining a group (the invitee side)

However an admin adds someone, the person receives a **Welcome**, the cryptographic
grant of membership. Receiving a Welcome does not, by itself, put them in the group.

### 5.1 A Welcome must be accepted (pull-only)

A Welcome waits for the recipient to accept or decline it, except for the join request
case in §5.2. Consent matters because joining gives group co-members DM reachability
(ADR-002). A blocked sponsor's invitation is silently dropped.

The recipient sees a generic group label until a matching sponsor supplies the group
name through the private inbox. The label can update in place regardless of arrival
order. The name is the sponsor's claim and is shown as plain text. After seven days,
the app discards the stored name and returns to the generic label. The preview omits
descriptions and admin lists.

A sponsor is trusted if they are you or an ever-known peer, including someone you
added as a contact. A stranger invitation expires after 14 days. Trusted invitations
do not age out under this rule. The app keeps up to eight invitations per sponsor,
preferring already shown invitations, then older ones. Of those, it keeps up to 256
overall, preferring trusted sponsors first, then already shown invitations, then older
ones. A trusted arrival can displace a stranger invitation. Excess and expired invitations
are silently declined.

An explicit decline removes the invitation and sends a private decline. For a tracked
direct invitation, the sponsor's app removes that invitation's membership after syncing
the group. The sponsor announces the decline only after Marmot confirms cleanup of
that specific admission. If the sponsor goes offline before receiving confirmation of
delivery, it may send the same notice again. Members see one decline for that sponsor
and invitation. Once the sponsor records the decline locally, cleanup can resume
when the app reopens. Ignoring a Welcome leaves
it pending within the rules above.

### 5.2 Accepting your own request automatically

A Welcome received after an unexpired join request can complete that request when
the same account sent it, the sponsor's group name matches the requested name, and one
of these holds:

- **The sponsor is the admin the request was addressed to** (a link in the older
  format).
- **The request went to a link's key and the sponsor is another admin who proves the
  approval.** On approving, the admin sends the requester an **admission proof** signed
  by the link's private key, binding the request, the requester, the approving admin and
  the group of the Welcome. The requester accepts the Welcome only if the proof verifies
  against the link key it asked, names this requester and this sponsor, and carries the
  Welcome's group. A stranger who knows the link cannot forge it. The proof and the
  Welcome may arrive in either order; a Welcome that arrives first stays pending and is
  accepted when the proof arrives.

The app binds the request to one invitation before joining and keeps that binding
across reloads. After an interrupted join, the app checks that exact Welcome. If the
membership was saved, it completes the request without accepting again. If the same
Welcome is still pending and the consent is still valid, it can retry the join.
If Marmot has already started joining, the app resumes that same operation.
Earlier requests without account ownership remain available for manual handling.

If the context has yet to arrive, the Welcome waits with its generic label and is
checked again when the context arrives. A different sponsor without a valid proof, a
name mismatch, or an expired request leaves the invitation for an explicit decision. A
proof that reaches the requester before its own request record has been saved is
dropped, and that Welcome then becomes a manual invitation.

**Two admins approve at once.** The requester receives one Welcome per approving admin
and ends up in the group exactly once, on one branch shared with both admins, with no
error shown. The first Welcome completes the request. For the second, a requester that
already holds the group accepts a competing Welcome from a **current active admin** of
that group, but only within seven days of its own join request, so the library settles
which of the two same-epoch branches wins by its usual rule and the requester cannot
stay split from both admins. This allowance never joins a group the requester does not
hold; a current admin on a modified client could use it to move the requester onto a
branch that admin controls without a click, which is no more than the admin's existing
power to remove and add members. (This behaviour is current; the owner's confirmation
is still pending.)

### 5.3 First visit and onboarding

Someone opening an invite link **without an identity yet** is set up automatically (a
new identity is generated and its keys published), and the join resumes on its own. A
first-time visitor is introduced to the app before continuing. To **send a join
request a person must provide a display name** — the request is held until they do; a
name is required so the admin sees who is asking rather than a bare key. Someone who
already has an identity and a name goes straight to confirming the request.

### 5.4 What joining changes

Accepting a Welcome makes the person a **regular member** (never an admin, §3.1). It
also permanently marks everyone then in the group as an **"ever-known" peer** of theirs
— which is what keeps those people able to message them directly even after the group
later disbands (the DM-reachability rules cover this in full).

---

## 6. Renaming a group

Renaming changes the group's shared name. **Only an admin may rename**, enforced by the
protocol, not merely the app. The constraints on the name itself are app-level: it must
be non-empty after trimming surrounding spaces and at most 64 characters; an invalid
name is refused and nothing changes. Renaming to the current name is a no-op. On a real
change, the shared name updates for every member as it propagates.

---

## 7. Leaving a group

- **Last member.** Confirming abandonment deletes the local group and its history.
  There is nobody else to notify.
- **Last admin with other members.** Leaving is blocked. Grant admin to another
  member first (§3.3).
- **Other members and admins.** Confirming hides the group immediately while the
  departure runs in the background. The app first tries to send a departure
  announcement. It proceeds with leaving if the announcement fails or is slow.
  Other members see the roster change as they sync, without waiting for an admin to
  approve the departure.

A successful leave clears this device's group keys, history, messages, polls, member
profiles, and invitation data. Other groups and established DM reachability are
preserved. If the leave fails or times out, the app reports the failure and shows the
group again. If you reload mid-leave, the group can reappear if the departure did
not complete.
A former member can rejoin with a fresh invitation.

---

## 8. When your membership is removed

When your device learns that an admin has removed you, the group disappears and its
local data is cleared, just as after leaving (§7). An offline device checks its
membership when it reopens, so it can clean up even if it missed the original removal.
Messages you sent remain in other members' histories. A fresh Welcome can let you
rejoin without bringing back the deleted local history.

---

## 9. Groups this device can no longer run (deprecated groups)

A group becomes **deprecated** when this device still knows it but can no longer take
part in it. A deprecated group keeps its name, its last known members and admins, and
its history. It is shown as unavailable and is read-only. Nothing about it is sent to
the other members.

### 9.1 When a group becomes deprecated

- **Groups from the previous app generation.** The group engine changed, and groups
  created or joined with the earlier build cannot be carried over: their encryption
  state is in a format the current engine cannot run. On the first start of the current
  build, each such group that names the signed-in account as a member becomes a
  deprecated group of that account.
- **Groups lost to an incompatible storage upgrade.** When an app update can no longer
  read the group engine's stored state, the app must discard that state to keep working.
  Before it does, every group of the affected account becomes deprecated, so the account
  keeps the names and history instead of losing them. Only that account is affected;
  other local accounts on the device keep their groups untouched.

**Why deprecate instead of delete.** Deleting these groups would erase the user's
conversations without notice and leave no way back. A deprecated group keeps what this
device still has and gives a way to start over (§9.4). Its history is removed only by
the user's explicit delete (§9.3) or by a full reset or wipe of the device's data, which
removes deprecated groups exactly like live ones.

**Which account an old group belongs to.** An old group is claimed by the local account
named among its members, on that account's first start of the current build. The first
such account to start keeps it. A second local account named in the same group gets no
copy of its own; the history stays on the device under the first account. *Why:* this
was an owner decision (2026-11-24, recorded in AC-DEP-1 of the migration-robustness epic);
the case of two local accounts in one old group is rare, and a single owner keeps
claiming simple and permanent without losing history. An old group
that names no local account stays stored but is shown to no one. Claiming is permanent,
and it works even when group features cannot start (for example with a signer that lacks
group-encryption support), so old groups are still listed. With a browser-extension
signer, the app waits until the extension reports which account is active before claiming
or listing any group, because the remembered account may be stale and a wrong claim could
not be undone. Until then the waiting state is shown. If the old group's stored state
cannot be read at that moment (a timeout or a storage error), the group is not claimed
yet and stays as it was; the next start tries again, so its admins are not recorded as
unknown because of a passing failure. This is bounded: after three such starts the group
is claimed anyway with its admins unknown, so a state that never becomes readable cannot
hide the group forever (*why:* an unbounded retry would also add the read's wait to every
start). Held invitation details of a group that has a pending invitation are kept when the
group is claimed. A state that is simply absent or undecodable is
claimed at once, with the admins unknown.

### 9.2 What a deprecated group is like

- It appears in the groups list marked as unavailable, with **one short notice** that
  the group is no longer available on this version. For an eligible recreator (§9.4) the
  notice adds that it can be recreated.
- Its **chat and poll history** stays readable: messages, closed polls with their
  results, and open polls without tallies. Images show only if this device still has them
  cached; others show as unavailable. Member names come from the profiles kept on the
  device. Reactions already stored are shown as read-only badges with their counts and
  reactor names; they cannot be added, removed or toggled.
- **Every group action is refused**: sending text or images, reacting, editing or
  deleting messages, voting, creating polls, inviting, approving join requests, removing
  members, renaming, granting admin, and leaving. The app's action layer refuses them, not
  only the interface, so no action on a deprecated group stores or publishes anything.
- Its pending invitations, join requests, invite links and held invitation details are
  cleared when it becomes deprecated, except items another local account's copy of the
  same group still uses, and never resurface as something to act on.
- It raises **no unread counts or notifications**. Counts it held before are cleared.
- It does not make its former members **reachable for direct messages** the way current
  co-members are. Former members stay reachable only as ever-known peers (see
  [Contacts & direct messages](contacts-and-direct-messages.md#82-ever-known-peers)). On the
  first start after a group becomes deprecated, its former members are recorded as
  ever-known peers before any stranger clean-up runs, so their existing direct-message
  threads are kept.
- It is not a live group for any other feature: calls, profile sharing, or inviting a
  contact into one of your groups.

### 9.3 Deleting a deprecated group

The user can delete a deprecated group from this device after an explicit confirmation
that the group and its history are removed from this device only and that other members
are not affected. Deleting publishes nothing. Only the tab that holds the account's group
access (see [One active tab per account](#one-active-tab-per-account)) can delete; other
tabs show the history without offering the delete. History that another local account's
copy of the same group still uses is kept.

*Why only the active tab:* deleting and recreating change the account's group records,
and only the tab holding the account's group access runs the group session that may
write them; a second tab writing at the same time could race the active tab's processing
of the same group (AC-VIEW-7 of the migration-robustness epic). Re-creation additionally
needs that session to create the new group and send the invitations.

### 9.4 Recreating a group

A deprecated group cannot be resumed on this device, but it can be **recreated**: a new
group with the same name, with the recreator as its sole admin, to which the former
members are invited.

**Who may recreate (eligible recreator).** An admin of the deprecated group, as last
recorded on this device. When the admins are unknown — the old group's state could not
be read, or no admin list was ever recorded — any former member may recreate it. The
account that counts is the one that owns the group on this device (with a remote or
browser-extension signer, the signer's account, not the device's own key). Only the
tab holding the account's group access can recreate.

**Why admins, with any member as the fallback.** Admins already decide who belongs to the
group, so letting them rebuild it changes nobody's authority. Where no admin is known,
refusing everyone would leave the group with no way back at all, so the rule falls back
to any former member. This rule is app-enforced: the new group is an ordinary group, and
any user can create a group of the same name and invite the same people.

**What recreating does.**

- It creates an ordinary new group and invites every former member, and every member the
  old group was itself still waiting for (when it was a recreation whose invitations were
  not all delivered), except the recreator and blocked peers (ADR-008), whether or not they are contacts; the contacts-only rule
  of §4.1 applies to the ordinary invite path, not to re-creation. Each invitation is a
  normal pending invitation that the member must accept (§5.1); nobody joins
  automatically.
- Each former member ends in one of three outcomes:
  - **Invited** — added to the new group, with the invitation delivered.
  - **Added, but the invitation was not delivered** — the member is in the new group's
    roster but the invitation could not be sent. The member is not waiting; the
    recreator is told, and it is handled like any outstanding invitation (§4.1, §4.4).
  - **Waiting for an update** — not added, because no usable keys were found right now:
    no published keys, keys only in the earlier generation's format, a key lookup that
    timed out, or an invitation that failed before adding them.
- The waiting list exists only on the device that recreated the group, and is shown to
  the recreator while they are an admin of the new group; other admins and other devices
  do not see it. The recreator invites a waiting member explicitly when they choose; each
  such invitation checks the member's keys again at that moment. A waiting member who
  joins by any route leaves the list.
- **Nothing is re-invited, retried or announced automatically.** There is no automatic
  retry for waiting members, no automatic re-creation, and no direct message telling
  former members about the change. *Why:* every invitation stays an explicit act of an
  admin (pull-only invitations, ADR-002), and an announcement would be an unrequested
  message to every former member.
- The deprecated group stays on the recreator's device, still deprecated, and links to
  the new group (§9.5). The link is stored before the first invitation is sent. For an
  interruption:
  - **before the link is stored**, at most one new group exists and no invitation has
    been sent; re-creation is offered again and continues that same group;
  - **after the link is stored**, nothing is resumed: members not yet invited stay
    waiting and are invited explicitly, and the only re-creation still offered is the
    repeated one below.

**A repeated re-creation, which needs confirmation.** Once a deprecated group links to a
successor, an eligible recreator can still recreate it, because the link alone does not
prove that the successor is the group they want. A repeated re-creation creates a further
group and invites every former member again, so it requires an explicit confirmation that
says so; a group created earlier stays in the list. If a repeated re-creation is itself
interrupted before any invitation, repeating it continues its own new group. The first
re-creation needs no confirmation.

### 9.5 The link between the old and the new group

- **On the recreator's device** the deprecated group links to the group it recreated
  (the newest one, after a repeated re-creation).
- **On a former member's device** a pending invitation to the new group links that
  member's deprecated copy to it, so the member sees where the group continues before
  accepting. Only invitations to former members of the old group name it, and only inside
  the invitation details sealed to that member. Nothing about the old group is published
  openly.
- A link is recorded only when the inviter is an eligible recreator of that deprecated
  group (§9.4). An invitation from anyone else, or one naming a group this device does
  not hold as deprecated, links nothing and stays an ordinary invitation. When the details
  arrive after the member has already joined, they link only if the sender is an admin of
  the joined group and an eligible recreator of the old one. *Why:* the old group's id is
  known to every former member, so without this rule any former member could point
  everyone's old group at a group of their choosing (owner decision 2026-11-24, AC-REC-7
  of the migration-robustness epic).
- A newer link from an eligible recreator replaces an older one.
- **A stale link is inert.** A link is shown only while its target exists on this device:
  the new group, or the pending invitation to it. If the invitation was declined or
  expired, or the new group is gone, no link is shown and plain re-creation is offered
  again; if the target reappears, so does the link. A group the account recreated itself
  keeps offering only the repeated re-creation.

**Known limitation.** If two eligible recreators recreate the same group at about the
same time, two new groups exist. Each former member's deprecated copy links to the newest
eligible invitation it received.

### 9.6 Revival

If a deprecated group is in fact still running — for example the account is invited back
into that same group — it becomes **live again** as soon as the group engine lists it:
the deprecation and any successor link are removed, its history is kept and shown, and
every group action is available again. A later sync never deprecates it on its own.

### 9.7 Upgrade guards

Only a tab running the currently published build handles an incompatible storage
upgrade. Before discarding anything, the tab compares its own build with the published
one:

| Situation | What the tab does |
|---|---|
| The tab is outdated (a different build is published) | Changes nothing and reports that this page is outdated, that the groups are untouched, and that the page must be reloaded to continue. It does not retry until reloaded. |
| The version cannot be checked (offline, no answer, malformed answer) | Changes nothing, reports that, and retries automatically with growing pauses. |
| The builds match | Deprecates the account's groups (§9.1), then discards the old state, at most once per page load. |

*Why:* without the check, a tab still running an older build could read state written by
a newer tab, treat it as incompatible and discard it, and the two builds could keep
discarding each other's state. Rolling the published build back is the deliberate
exception: a tab that matches the rolled-back build does deprecate the groups.

Deprecating comes before discarding, and an interrupted run resumes on the next start, so
a crash or closed tab at any point still ends with every affected group deprecated and its
history intact.

---

## 10. Message authenticity: who really sent a message

Group messages are attributed to the member authenticated by the group's
cryptographic state. The name or author claimed inside the message cannot confer
another member's identity or authority. Where a system announcement names an actor,
the app checks the claim against the authenticated sender and the group's current
membership or admin rules before applying it.

### Administrative history

Nobody can edit or delete a group notice about an invitation, acceptance,
decline, cancellation, admission, departure or rename. This includes the
person who posted it and every group admin. A later change, such as a second
rename, leaves the earlier notice in place. To correct a mistake, post a
follow-up message.

Updated clients ignore edits and deletions of these entries, even if a delete
arrives before the notice. This change does not recover previously deleted
entries or guarantee that every event was delivered. Normal local history
clearing and group removal still apply. Admins can still delete poll and call
notices. Ordinary messages, images and direct conversations keep their existing rules.

---

## 11. The central trade-off

- **What you gain:** membership and the group's name can only be changed by a small,
  trusted set of admins, not by anyone who happens to be a member.
- **What you pay:** if no admin is reachable, members cannot make changes that require
  admin authority. Existing members can still exchange messages or leave if eligible.

The one genuinely hard failure is narrow and is about **control, never conversation**:
if no admin is ever reachable again — the sole admin lost their key or abandoned the app
— the group can no longer change its membership, name, or admins, permanently, though
members can still talk indefinitely. The only defence is to grant admin to a few trusted
members early; there is no recovery after the fact.

---

## 12. Edge cases and how they resolve

**A group send is not confirmed.** The message stays in the conversation. If it fails,
you can retry the same message (see [Fork withdrawal and send retry](#fork-withdrawal-and-send-retry)).
Direct messages have their own send-failure behaviour in
[Contacts & direct messages](contacts-and-direct-messages.md#7-direct-messages).

**Inviting someone with no published identity keys.** The invitation is refused with an
explanation that the person hasn't set up their identity; it is not silently lost.

**Re-inviting a contact whose invitation is still outstanding.** Not possible: an
invited-but-not-accepted person already counts as a member, so they cannot be selected
again, and there is no resend path until they have actually been removed.

**A join request for an unknown, deleted, or expired link.** Silently discarded at the
admin's device; the requester sees no error and is never told.

**A join request from someone already a member, or a duplicate request.** Silently
discarded / collapsed to a single pending request.

**A forged or unsolicited Welcome.** Not auto-accepted, with the one exception below. Authentication only proves a
Welcome came from whoever signed it — an attacker signing with their *own* key passes
that check — so what actually protects the recipient is that the Welcome matches no
outstanding request of theirs and therefore waits in the pending list for an explicit
decision. A Welcome forged to appear to come from *someone else* fails authentication
outright. **One exception:** a requester that already holds a group accepts a competing
Welcome for that group from a current active admin of it, within seven days of the
account's own consumed link join request, so that two simultaneous approvals converge on
one branch (§5.2).

**A Welcome accepted too late.** If the group's cryptographic state has moved past the
Welcome, accepting fails with a "no longer valid" message and the entry is discarded.

**Re-inviting someone who left or was removed.** Once their previous membership is gone,
a fresh Welcome lets them rejoin with fresh history (§7–§8).

**An accept cut short by a reload or a closed tab.** After reopening, the app reads
the saved membership and the remaining pending invitations. If the join took effect,
the group appears. If the Welcome is still pending, it can be accepted again.

**The link's maker leaves or is offline.** Every other admin holds the link's key and
sees and decides its requests as usual (§4.3, §4.6). Only requests an older app sent to
the maker directly wait for the maker to come back.

**An admin is offline while a link is created and a request is sent.** On coming back
the admin asks the others to resend the group's links, receives the link, reads the
request from the relay and shows it (§4.6).

**An admin is promoted after a request was sent.** The handover brings the link and the
request appears without a reload, unless the link has already expired (§4.6).

**Two admins decide one request differently.** Approval wins over denial (§4.3). A
denial that reaches an admin once the person is already a member is ignored. A denial
that arrives while the admission is still pending removes the row; if the admission then
completes, it still stands, because the addition is an ordinary group change a denial
cannot undo.

**A request is approved, the person is removed, and an admin is promoted later.** The
later admin does not see the person's old request. Once an admin's device has seen the
approved person added to the group, it records that on the approval and keeps handing
the approval over after the person is removed and after a restart. An approval whose
admission was never seen on that device (for example, a restart before the person was
added) is not handed over by it.

**An approver restarts while the requester is not yet a member.** The approved row is
held hidden for 10 minutes while the admission arrives. The timer lives in memory only:
a restart inside that window deletes the approved-but-never-added row at the next
cleanup, and the approval record keeps the same person's repeat request on that link
suppressed until it lapses (at most two days after the link's expiry); a request on a
new link appears at once.

**Two admins granting admin at the same moment.** Last-writer-wins (§3.3); neither sees
an error, and a lost grant is re-issued once the privilege is seen not to have taken.
Granting the same member twice is a harmless no-op.

**A departing admin.** The departure removes their admin authority as the membership
change syncs. Remaining admins keep their authority and no successor is auto-promoted.

**The departure announcement fails.** The app still attempts the leave. The roster
change comes from membership state when others sync.

**The join-through-link tally counts approvals, not completed joins.** The count rises
when an admin approves a request, even if that person never accepts the resulting
Welcome, so it can exceed the number who actually joined.

**An approved join can go stale.** The automatic acceptance of your own request only
holds for about a week after you asked; if an admin approves later than that, the
Welcome arrives as an ordinary pending invitation you must accept explicitly.

**A declined join-requester can simply ask again.** Duplicate suppression looks only at
*pending* requests, so after a decline a fresh request through a still-valid link
reappears to the admin.

**Identity comparisons** throughout (who is an admin, who may be cancelled, who is
blocked from leaving) are case-insensitive, so letter-casing never changes the outcome.

**A "left the group" notice for a member whose name is unknown or blank.** The notice names the
leaver by the name they included in their departure announcement, else by the name you have
for them, else by a shortened form of their identity key — an empty or whitespace-only name
counts as no name at all, so the notice never reads " left the group" with the name missing.

**A system announcement naming a member by a malformed identity.** A "left", "invitation
cancelled", "invited/joined/declined" or "admitted" notice whose named member is not a
well-formed identity is not treated as an announcement at all — it shows as an ordinary
text message, and the conversation keeps rendering for everyone.

**A group you left or were removed from versus a deprecated group.** A group that is gone
because you left it or were removed is deleted with its history (§7–§8); it never becomes
deprecated. An interrupted leave's cleanup is completed at the next normal start. If that
start instead hits an incompatible storage upgrade, the leftover group is kept as
deprecated, and the user can delete it (§9.3). Only groups this device can no longer run
(§9.1) are kept as deprecated.

**An old-generation tab is still open after the update.** It can rewrite an old group's
record. The account still sees exactly one copy of that group, with its deprecation,
admins and links unchanged; the stray record is dropped at the next claim. A deleted old
group can come back as deprecated if such a tab rewrites it; this stops once no
old-generation tab is left.

**Two tabs of the same account start at once.** Claiming old groups is idempotent: each
group ends up as one deprecated copy that keeps the time it was first deprecated.

**An incompatible storage upgrade hits the same page twice.** The state is discarded at
most once per page load, and the groups deprecated by the first run keep their history.
Group features stay unavailable for that page load; the next start tries again.

**Preparing a group for discarding fails** (for example clearing its pending invitations
cannot be stored). The old state is not discarded, and group features stay unavailable,
rather than discarding state while a group is only half prepared. This holds for that page
load; the next start tries again.

**A re-creation is interrupted.** Before the deprecated group's link is stored, at most
one new group exists and no invitation has been sent; re-creation is offered again and
continues that same group. After the link is stored, nothing is resumed: members not yet
invited stay waiting and are invited only by the recreator's explicit action, and the only
re-creation offered is the repeated one, which needs confirmation and creates a further
group. If that repeated run is itself interrupted before any invitation, repeating it
continues its own group (§9.4).

**The deprecated group is deleted or revived while its re-creation runs.** If this happens
before the link is stored, the run stops with no invitation sent; the new group already
created stays as an ordinary group. Once the link is stored, the run completes.

**A re-creation invitation is added but not delivered.** The member is in the new group's
roster, so they are not on the waiting list. The recreator is told, and the invitation is
handled like any other outstanding invitation (§4.1, §4.4).

**A waiting member is invited explicitly but still has no usable keys.** The invitation is
refused and the member stays waiting; nothing is retried on its own.

---

## 13. Deliberately out of scope

- **Demoting or revoking an admin** — contradicts the add-only invariant (§3.3).
- **Retroactively demoting members of older all-admin groups** — forward-only; no
  migration.
- **Role tiers beyond admin / member** (e.g. moderators) — the model is binary.
- **An approval-gated exit ("request to leave")** — rejected; it would break the right
  to leave.
- **Recovering a group whose sole admin lost their key or walked away** — no mechanism
  exists; the only protection is proactive admin grants.
- **Reactivating a deleted or expired invite link** — deletion and expiry are terminal;
  the admin creates a fresh link.
- **Rotating a link's key when an admin is removed** — links live one day; the 24-hour
  read exposure is accepted (§4.6).
- **Showing admins promoted later the undecided requests of links that already
  expired** (§4.6).
- **Detecting or repairing a link's relay list replaced by a key holder** (§4.6).
- **Several devices of one account sharing links** — the admin channel addresses other
  accounts, not the sender's own devices.
- **Two local accounts on one device that are admins of the same group** — they share one
  store of links and pending requests, so only the first account to receive a link keeps
  it, and the other does not see that link's requests.
- **Telling a declined or ignored requester** anything — silence is deliberate.
- **Restoring an old group's encryption state, or moving its history into the recreated
  group** — the earlier state cannot run on the current engine; history stays with the
  deprecated group on this device.
- **Talking to people still on the earlier app generation inside a group** — the two
  generations' groups cannot interoperate.
- **Automatic re-invitation, invitation retry or re-creation, and any direct message
  about the change** — every invitation is an explicit admin act (§9.4).
- **Deleting deprecated groups automatically** — only the user deletes them (§9.3).
- **Explaining why group features are unavailable for a given signer** (for example a
  remote signer awaiting re-approval) — old groups are still listed (§9.1).

---

## Sources

Reconciled across product specifications, acceptance criteria, architecture decisions,
the shipped implementation, and the automated test suite:

- `specs/groups-feature-spec-request.md` — group creation and the invite model.
- `specs/epic-feature-request-admin-role-management-for-groups/` — the admin role,
  granting, admin-gated actions, and last-admin protection.
- `specs/epic-group-invite-links/`, `specs/invite-links.md`, and
  `specs/epic-invite-link-lifecycle/` — invite links and join requests; the lifecycle
  epic supersedes the original mute mechanism with one-day auto-expiry and terminal
  deletion.
- `specs/epic-group-invite-link-onboarding/` and `specs/epic-first-visit-invite-welcome/`
  — authenticated Welcomes, auto-accept correlation, the name gate, and onboarding.
- `specs/invite-group-member-from-contacts-spec-request.md`,
  `specs/epic-invite-group-member-from-contacts/`, and
  `specs/epic-invite-contact-picker-redesign/` — inviting from contacts.
- `specs/epic-walled-garden-v2/` — pull-only invitations and ever-known peers.
- `specs/epic-marmot-library-adoption/acceptance-criteria.md` — AC-MT, AC-LEAVE,
  AC-MEM, AC-HIST, AC-WDR, AC-KP, AC-CAP, AC-CTX and AC-AUTO.
- `specs/epic-cross-admin-admission/` (spec, acceptance criteria and in-run amendments)
  — per-link keys, the admin channel, cross-admin visibility and admission, decisions,
  handover and sync, the admission proof, and the concurrent-approval convergence.
- ADR-002, ADR-003 and ADR-010 under `docs/adr/` — consent, the add-only admin policy,
  and no admin-wide group broadcast.
- `app/src/context/MarmotContext.tsx` and `app/src/lib/marmot/client/` — active tab
  and group startup. `app/src/lib/marmot/membership/` and
  `app/src/lib/marmot/invitations/` — leaving, removal, and invitations.
- `app/src/lib/marmot/linkAdmission/`, `app/src/lib/marmot/joinRequest*.ts`,
  `app/src/lib/marmot/invitations/autoAccept.ts` and
  `app/src/lib/marmot/outboundJoinRequests.ts` — link keys, the admin channel and its
  inbound rules, link-key receive, decisions and parking, handover and sync, the
  admission proof and the requester's auto-accept; covered by the suites under
  `app/tests/unit/marmot/linkAdmission/` and `app/tests/unit/marmot/invitations/`,
  and end to end by the `groups-cross-admin-*` specs (admin visibility, offline
  co-admin, pre-promotion request, denial, simultaneous approval, approve-then-remove,
  and the authentication-enforcing relay with the relay-side privacy capture). The
  authentication path is validated against a test relay only; whether production relays
  accept authentication as a link key is an optimistic assumption, not a validated
  claim.
- `app/src/lib/marmot/history/`, `app/src/lib/marmot/handlers/` and
  `app/src/lib/marmot/send/` — history, withdrawal and
  send confirmation. See the history, send, membership and invitation suites under
  `app/tests/unit/marmot/`.
- `specs/epic-marmot-migration-robustness/` (spec amendments and AC-STATE, AC-DEP,
  AC-VIEW, AC-REC, AC-VER, AC-INV) — deprecated groups, claiming, deletion,
  re-creation, successor links, revival and the upgrade guards (§9). The adoption epic's
  AC-WIPE-1, AC-WIPE-2 and AC-CTX-1 are amended by it.
- `app/src/lib/marmot/deprecation/`, `app/src/lib/marmot/legacy/`,
  `app/src/lib/marmot/client/reconcile.ts`, `app/src/lib/marmot/client/lease.ts`,
  `app/src/lib/marmot/client/buildGuard.ts`, `app/src/lib/marmot/membership/recreateGroup.ts`,
  `app/src/lib/marmot/groupStorage.ts` and `app/src/components/groups/deprecatedGroupView.ts`,
  with the deprecation, overlay, legacy, recreation and stale-tab suites under
  `app/tests/unit/marmot/`. §9 is verified by unit and library-harness tests only so
  far: the two-profile end-to-end path (deprecate, recreate, link, accept; that epic's
  AC-INV-2) has no end-to-end spec yet.
