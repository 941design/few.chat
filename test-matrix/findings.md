# Findings from the project sweep

## Invite expiry rows are isolated from the application

The buildInviteExpiryRows helper had 11 of 11 mutants killed. The application has no call sites for it. Its unit suite proves a parity model of its own, while the live invariant is implemented by the invite-expiry sweep and notification totals. The direct helper and tests were kept. Review whether to connect the parity check to the live slice before retiring the reference helper.

## Group-member length guard has a missing direction

The member comparison suite covers a longer current list. That case also introduces a new identity, so membership comparison alone catches it. A shorter current list that is a proper subset would exercise the distinct lengths contract independently. See the group-member comparison report.

## Several browser boundaries have limited Vitest attribution

The update-checker matrix leaves the hook's timer and focus/visibility orchestration outside its unit attribution. Tests copied from the fetch flow exercised their scaffolding rather than the hook. The dynamic-banner matrix similarly leaves 69 of 103 generated mutants without unit coverage. The runtime behavior at these boundaries needs browser evidence.
