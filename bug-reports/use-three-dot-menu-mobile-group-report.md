# Bug: Use a three-dot menu for mobile group member actions

Backlog slug: `use-three-dot-menu-mobile-group` (2026-12-06), anchor `app/src/components/groups/MemberList.tsx:490`.

## Symptom
In the live 412 px mobile simulator, the inline member actions (profile / direct-chat button, Make Admin, Remove)
on admin devices (Aspen, Brooke) take so much horizontal space that member names are hidden.

## Expected
On mobile, member names stay readable. Open Direct Chat, Make Admin and Remove Member appear only in one labelled
three-dot menu per joined-member row, and only where applicable; the row has no separate profile button.
Desktop keeps the inline actions.

## Scope (Fable scoping, 2026-12-06)
- In `MemberListItem` (MemberList.tsx) use Chakra responsive display props with the `md` breakpoint: the inline
  action cluster `display={{ base: 'none', md: 'flex' }}`, the menu trigger `display={{ base: 'inline-flex', md: 'none' }}`.
- Chakra `Menu` with `isLazy`; testids `member-menu-<prefix>`, `member-menu-chat-<prefix>`,
  `member-menu-make-admin-<prefix>`, `member-menu-remove-<prefix>` (prefix = same per-member id prefix the inline
  testids use).
- Open Direct Chat navigates to `/contacts?id=<pubkey>` (verify how the existing profile button routes and whether
  /contacts handles blocked / pending peers).
- Make Admin only when `showMakeAdmin`; Remove last, after a divider, in danger text; both keep their existing
  confirmation disclosures.
- Own row: no menu. Pending rows: unchanged.
- i18n: `memberActions(name)` as the trigger aria-label ("Actions for ${name}" / "Aktionen für ${name}"),
  `openDirectChat` ("Open Direct Chat" / "Direktchat öffnen").
- Check ThemeIcon has a three-dot glyph (else use the existing icon approach for icons).

## Reproduction
New groups-* e2e at a 412x915 viewport: an admin's member row shows the name fully visible (not clipped) and the
actions only via the menu; at desktop width the inline actions remain. Before the fix the name is clipped / the
menu is absent.
