# LAN private inbox reads and missing join requests

Observed on 2026-11-28 with the few.chat simulator and strfry behind the Mac HTTPS gateway.

## Missing join request

The physical phone showed an awaiting request for Simulatorrunde 2. A separate authenticated read of the admin's relay inbox returned a decryptable join request for the current invitation nonce and the expected requester. The admin's IndexedDB contained the matching unexpired, unmuted invite link, zero pending join requests, and the group screen had no Approve button. The failure boundary is between relay storage and the admin's local pending-request store. The user does not need to resend this request to establish relay delivery.

A direct WebSocket probe from the restored admin browser failed with Chromium's ERR_CERT_AUTHORITY_INVALID. That browser had been launched on the VM's HTTP loopback origin without the Mac gateway certificate pin. The successful diagnostic read used a separate connection. It establishes inbox contents, not TLS trust in the live admin browser.

## Authentication after TLS succeeds

In a separate disposable Chromium session with the gateway certificate pin, the app received an AUTH challenge. The relay closed subscriptions for kind 1059 and a combined kind 4/1059 filter with “ERROR: auth-required: requested filter requires authentication”. No signed AUTH frame was observed in the 14-second observation window. This observation was made during application startup; the disposable identity had no contact relationship with the selected peer.

The relay maintainers independently verified that a recipient-filtered inbox read succeeds after NIP-42 authentication and returns EOSE. EOSE alone does not establish that a particular message was present. Publishing and rendering the two simulator DMs on the recipient side was not confirmed.

## Client paths and regression scenarios

- DM history uses NDK in app/src/lib/ndkClient.ts. The singleton binds a signer, but its constructor does not configure an authentication policy. The history helper returns events and a timeout flag, without a relay rejection reason. ContactChat clears its loading flag in a finally block; ChatBox displays the empty state when there are no visible messages and loading is false. Previously, Mara's empty threads displayed this state after rejected reads.
- Group inbox handling uses a separate SimplePool transport in app/src/lib/marmot/client/transport.ts. Check its authentication and subscription retry independently of NDK. The installed pool's retry checks a reason starting with “auth-required: ”; the observed reason starts with “ERROR: auth-required: ”. Determine which retry path is reached using a wire trace.
- Exercise TLS trust failure, missing serviceUrl, successful signed AUTH followed by a repeated REQ on the same socket, and a successful empty read as distinct outcomes. Verify recipient-visible delivery for separate kind 4 and 1059 messages.
- With an already stored join request and a valid invite, reconnect the admin, observe the pending request, approve it, and verify membership on the requesting phone. Repeat the reconnect to check duplicate handling. Use disposable backed-up profiles for the test.

## Verified in disposable browser sessions

- DM inbox recovery (`15c2b52`): a relay rejected the initial recipient-filtered read. The recipient signed the challenge and repeated the read on the same WebSocket. The browser displayed both historical and live kind 4 and kind 1059 messages.
- Group inbox recovery (`e481af0`): the requester sent a join request during an admin relay outage. After reconnecting, the admin saw one pending row. A further reload still showed one. The admin approved it and the group appeared in the requester's browser.
- The tests use a disposable relay and isolated accounts. Physical phone delivery on the original LAN gateway has not been rechecked.
- With the installed nostr-tools version, a subscription internally replaced during authentication can stay open on the relay until its socket closes. The application releases its observer. The group recovery test checks user-visible deduplication.
- Relay diagnostics: the chat showed the reported missing service URL, unsupported inbox read and an unconfirmed read in turn. A successful retry with EOSE restored the empty state. A separate TLS test retained a previously committed message when Chromium rejected a self-signed relay certificate. Both first-time and returning invitees saw their relay's publication failure and could retry successfully.
