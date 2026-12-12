# Three-phone simulator

Run the VM commands from the project checkout. In each mode, run `make present` in the shared checkout on the Mac to open the viewer.

| App and relay configuration | VM app server | Mac HTTPS gateway | VM presenter |
| --- | --- | --- | --- |
| Deployed few.chat and its production relays | Already deployed | Already deployed | `make simulator` |
| Named local checkout and the production relays | `make simulator-app-public` | `make lan LAN_HOSTNAME=few.local` | `make simulator-lan LAN_HOSTNAME=few.local` |
| Named local checkout and the MacBook Pro relay | `make simulator-app-mac` | `make lan LAN_HOSTNAME=few.local` | `make simulator-lan LAN_HOSTNAME=few.local` |

For local runs, start the app server first, leave it running, then start the gateway and wait for its HTTPS address before starting the presenter. Use the same single-label Bonjour hostname ending in `.local` for the gateway and presenter. The gateway chooses the port. Invitations use the exact address opened by the presenter, including that port.

The public-relay server target uses the defaults in `app/src/types/index.ts`. The Mac relay target uses `wss://markus-mbp4.fritz.box`; set `MACBOOK_RELAY=wss://your-relay-host` to override it. The phone and VM need to resolve the relay hostname and trust its certificate. Restart the local app server with the corresponding target when switching relay sets. Start a fresh simulator session for a new test. Existing groups retain their saved relay lists.

For a physical phone joining a local deployment, connect to the Mac's LAN and trust the public CA certificate printed by the gateway. See [LAN access](../.agents/skills/present-local-app/references/lan-access.md) for the Mac prerequisites. To investigate a request that stays pending on a handset, follow the [physical-phone join request trace](physical-phone-join-request.md).
