# Optional LAN access

Use this when someone on the Mac’s LAN needs to **operate the actual app**, including joining a session from a QR code. The Mac publishes an HTTPS address. Open the app at that exact origin in the VM browsers too, so a link generated from the browser location carries the scheme, hostname and port the phone can reach.

## Prepare a project

Reuse the project’s gateway and targets if they provide this behavior. Otherwise add the missing targets from [the LAN Make recipes](../assets/lan.mk), preserving the project’s default goal. The recipes call the [Mac gateway](../scripts/lan-on-mac.sh) and [VM presenter](../scripts/present.cjs) from the copied skill. Add the targets to the project’s help listing and ignore `.lan-session`, `.lan-session.*`, `.present-session` and `.present-session.*` in Git.

Configure the Mac-side target for the project:

- Set `LAN_APP_PORT` to the VM app’s HTTP port (default 3000) and `LAN_ENTRY_PATH` to a working route (default `/`).
- Set `LIMA_INSTANCE` when the shared checkout lacks a clauded config with `vm.name`. Set `LAN_IP` when the Mac’s default route uses a VPN or another interface instead of the phone’s LAN.
- For Nostrena, start the VM preview with a relay URL both browsers can reach directly. The HTTPS LAN page requires a trusted `wss://` endpoint. Verify a Nostr REQ receives EOSE from that endpoint. Run `make lan` on the Mac and `make simulator-lan` in the VM.
- Customize the VM target’s startup paths and layout. For example, use `--multi-device` followed by the desktop URL and optional phone URLs. The presenter replaces their shared app origin with the published LAN origin and preserves paths, queries and fragments.

## Open and verify

1. **VM:** Start the project’s dev server. **Mac:** From the shared checkout, run `make lan` and leave it running. The helper needs Lima, Caddy, mkcert and OpenSSL. For first-time Mac setup with Homebrew, run `brew install caddy mkcert` and `mkcert -install`.
2. **Phone:** Connect to the same LAN and install and trust the public `rootCA.pem` printed by the helper. Keep the CA private key on the Mac. Open the printed HTTPS URL. The gateway selects ephemeral ports and prints the HTTPS URL. Set LAN_HOSTNAME to a name such as nht.local to advertise the Mac LAN address with Bonjour. The IP URL also works.
3. **VM:** Run the project’s LAN simulator target (`make simulator-lan` in Nostrena, `make present-vm` in the template). The gateway publishes `.lan-session` after its HTTPS check succeeds. Line one is the full origin. Line two is the base64 SHA-256 public-key pin for its development certificate. Line three is the Mac LAN IP, which lets the VM browser resolve the advertised name. `PRESENT_ORIGIN_FILE` tells the presenter to use both. **Mac:** Run `make present` to watch the VM-controlled browsers.
4. Compare `await page.evaluate(() => location.origin)` with the origin printed by `make lan`. Generate the invitation in that session. Verify that the displayed URL and QR payload use the same origin, then check the physical device can join and reach the backend. An older poll can retain its original absolute invite. Preserve its invitation path and token when moving it to the LAN origin.
5. Ctrl-C in the Mac gateway terminal ends LAN access. A gateway restart generates a fresh certificate. Relaunch the VM presenter to read the new pin and reconnect the viewer with `make present`. A changed LAN IP also changes the origin and browser storage scope.
