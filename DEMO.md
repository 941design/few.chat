# Mushroom Lovers • Dinner at seven

**Cue:** Type `demo` as a message to the project agent. The agent operates the phones, sends the lines below, and runs through the final hold without asking the audience to click, scan, or say “next.” Aim to reach the final hold within four minutes of the cue; continue the performance if it takes longer. This is a new performance each time.

Aspen and Brooke are already friends. Aspen opens with her profile ready. Brooke personalizes hers, and the two friends exchange a contact card before the first line. A private conversation gives them a reason to start a group. Coral has never used few.chat. Her first app screen is an invitation to their table.

## Set the stage

Run commands from the shared checkout. The default is **deployed few.chat with its production relay configuration**. A local performance is an explicit choice made before the cue.

| Deployment | VM app server | Mac gateway | Presenter origin |
| --- | --- | --- | --- |
| Production (default) | Already running | Already running | `https://few.chat` |
| Named local app, production relays | `make simulator-app-public` | `make lan LAN_HOSTNAME=few.local` | First line of `.lan-session` |
| Named local app, MacBook Pro relay | `make simulator-app-mac` | `make lan LAN_HOSTNAME=few.local` | First line of `.lan-session` |

For a local run, start the chosen VM server, then the gateway in a separate Mac terminal. Leave both running. Use the same Bonjour hostname throughout. The public configuration uses the app's production defaults. The Mac relay target uses `wss://markus-mbp4.fritz.box`; set `MACBOOK_RELAY` to override it. The VM must resolve and trust that WSS endpoint. The Mac gateway requires Lima, Caddy and mkcert; its setup and device trust instructions are in [LAN access](.agents/skills/present-local-app/references/lan-access.md). On a new VM, run `make playwright` from the checkout to install project dependencies and Chromium before starting the server or presenter.

**VM presenter.** For this show, use the four explicit starting URLs below. The ordinary three-phone launch opens the app on every phone and would create Coral's identity too early. Her opening URL here is a static PNG on the selected origin. This keeps her browser fresh while giving it the same LAN certificate pin and hostname mapping as the others.

```bash
# From the project root in the VM. Set DEMO_DEPLOYMENT=local for either local mode.
root=$PWD
origin=https://few.chat
unset PRESENT_ORIGIN_FILE PRESENT_EXPECT_HOST PRESENT_PROFILE
if [ "${DEMO_DEPLOYMENT:-production}" = local ]; then
  export PRESENT_ORIGIN_FILE="$root/.lan-session"
  export PRESENT_EXPECT_HOST="${LAN_HOSTNAME:-few.local}"
  origin=$(head -n 1 "$PRESENT_ORIGIN_FILE")
fi
cd "$root/app"
PRESENT_SESSION_FILE="$root/.present-session" \
  node "$root/.agents/skills/present-local-app/scripts/present.cjs" --multi-device \
  "$origin/" "$origin/" "$origin/" "$origin/favicon-32x32.png"
```

Leave this running in a long-lived terminal. Keep the printed **Control** socket path. On the Mac, run `make present` from the checkout after the presenter prints its viewer address. Leave that terminal open. For a live audience, prepare the opening frame below and open the viewer before typing the cue. On the cue, reuse that staged session. If none is staged, the agent starts a fresh presenter using the chosen configuration. A new presenter gets a new viewer address; the Mac viewer must be opened for that session. Keep any earlier performance and its identities intact.

**Opening frame.** Use the printed control socket. Aspen is page 1, Brooke is page 2 and Coral is page 3. Their left-to-right order in the viewer must be Aspen, Brooke, Coral. Page 0 is the desktop display. From staging through the dinner dialogue, keep the viewer in **Three mobiles**. Operate each phone directly through its page handle. Set the opening layout with:

```js
setLayout('1,2,3')
```

Before the cue, start with fresh browser profiles. On Aspen's phone, open **Profile**, enter **Aspen**, and leave the field to save. Choose an **Avocado** avatar variant and the **Forest** theme in Settings. Return to Profile and verify the saved name and portrait. Leave Brooke on the welcome screen and Coral on the static PNG. Check that the viewer shows all three together. A session from a previous performance needs a fresh launch and this same preparation.

## The running clock

Start a single elapsed-time clock at the cue. Aim to finish at **3:45**, leaving 15 seconds for relay or navigation delays. The times below are cumulative targets. Type dialogue at **35 ms per character**. After entering text, leave it visible for at least **three seconds** before submitting it. Hold each new screen, dialog, selection, and meaningful result visible for at least **three seconds** before the next action, except for Coral's avatar and theme setup below; let each delivered line sit for at least **three seconds** before the next speaker starts typing. Keep the previous bubble visible during typing. Wait on visible results inside each scene, and preserve these reading holds when batching controls. Avoid unnecessary delay beyond the holds.

| By | Scene | Action |
| --- | --- | --- |
| 0:25 | Meet the friends | Leave Aspen's finished profile visible while Brooke sets her name. Open the avatar chooser and hold it for three seconds; select Blueberry, hold the variants for three seconds, then choose one and hold the resulting profile for three seconds. Open Settings, apply Deep Sea, and hold the result for three seconds. |
| 0:50 | Exchange contacts | Aspen opens **Share contact card**. Show the QR for at least three seconds and open its signed URL on Brooke. Complete the add action if prompted. Aspen closes the QR, opens **Contacts**, confirms Brooke if pending, and opens her thread. Show the friend's name above each conversation. |
| 1:25 | Private conversation | Send the four private lines below in order. Verify each on the receiving phone. |
| 2:05 | A table for two | Aspen opens **Groups → Create Group**, names it **Mushroom Lovers**, opens it and uses **Invite Member** to invite Brooke. Brooke opens Groups, accepts and opens Mushroom Lovers. Once both phones show two members, Aspen selects **Make Admin** on Brooke’s member row and confirms. Verify Brooke’s **Admin** badge on her own phone. Perform the two-member exchange below while Coral is still on the PNG. |
| 2:25 | Invite Coral | Aspen opens **Invite Link**. Show the QR for at least three seconds, read its URL and close the dialog to save the invitation. Open that URL on Coral. Show her first-visit welcome naming **Mushroom Lovers**, enter **Coral** and press **Request to Join**. |
| 2:50 | Three at the table | Aspen approves Coral in the pending request row. Coral opens **Go to group** or the Mushroom Lovers entry in Groups. Show three members. Coral chooses her **Cherry** avatar and **Rose** theme, then returns to the group. During Coral's avatar and theme setup, hold each screen, selection, and visible result for at least two seconds before the next action. Bring all three chat composers into view, and scroll each phone so Polls is out of the visible area and the composer is fully visible above the fixed bottom navigation. Measure the navigation’s top edge rather than the viewport bottom, and adjust the scroll as messages arrive. |
| 3:35 | Dinner plans | Perform the dinner dialogue and emoji cues below in order. Verify each message on both other phones. |
| 3:45 | End frame | After all three phones show Aspen’s invitation line, leave it visible on Aspen and Coral. On Brooke’s phone (page 2), open **Invite Link** in Mushroom Lovers. Wait for the QR to render and verify that its nonce is saved as described below. Put that same QR on page 0, close Brooke’s dialog, and switch to **Desktop + mobile** with `setLayout('0,2')`. Hold the desktop QR for five seconds while Brooke’s group remains visible on mobile. Continue with the live audience as described below. |

Keep waits and retries bounded, and aim to reserve ten seconds for Brooke to open the invite and hold the desktop QR code. If the four-minute target passes, continue the performance and preserve the reading holds. If a handoff fails, report the last confirmed cue and continue when it can be recovered. The viewer can stay open after the performance.

### Private conversation • Aspen and Brooke

| Speaker | Send this line |
| --- | --- |
| Aspen | I went to the market for parsley and came home with a paper bag full of mushrooms. Dinner at mine? |
| Brooke | Seven? I can bring tortillas. And that jar of pickled onions you keep asking about. |
| Aspen | Yes, please. Is Coral free? Last time she made those mushrooms with the crispy edges and wouldn't tell me how. |
| Brooke | Let's ask her. Make a group for the three of us so I don't have to RELAY your mushroom negotiations. |

Emphasize **RELAY** by typing it in uppercase exactly as shown.

### Mushroom Lovers • Before Coral joins

| Speaker | Send this line |
| --- | --- |
| Brooke | Aspen, did you invite Coral yet? |

After the question has been delivered and held, Aspen opens the invitation link dialog.

### Mushroom Lovers • Dinner plans

| Speaker | Send this line |
| --- | --- |
| Coral | Hello from the tram! Brooke says I've been summoned about a mushroom. |
| Brooke | 🍄 |
| Aspen | Several, actually. I was leaning toward lemon risotto, but Brooke's bringing tortillas. How do you get those crispy edges? |
| Coral | Hot pan, one layer, then leave them alone. Last time I made you set the table so you'd stop stirring. |
| Brooke | I remember. We had forks in exactly the right place and excellent mushrooms. Tacos tonight? |
| Aspen | Tacos it is. I've got a lime, Brooke has the onions, and Coral gets custody of the pan. |
| Coral | Deal. Seven o'clock. I'll ring the bell with my elbow because I'm bringing dessert too. |
| Aspen | Brooke, why don't you share the QR code so we can invite some more friends? |

Brooke sends 🍄 as its own message using the group composer. After Brooke asks “Tacos tonight?”, Aspen and Coral each react to Brooke’s message with ❤️. Verify both hearts on Brooke’s phone before Aspen answers.

## After the final hold

Keep **Desktop + mobile** (`0,2`) visible until the user says `stop`: page 0 displays the invitation QR and page 2 shows Brooke’s Mushroom Lovers group. The QR is a display-only copy of Brooke’s actual invitation; it is not a second logged-in Brooke session. Do not copy Brooke’s identity into a separate browser or run two active clients with the same identity.

1. On Brooke’s page, wait for `invite-link-qr-image` and `invite-link-url`. Read the image’s `src` and the URL. Verify the URL’s `join` nonce resolves to a saved record in Brooke’s `few-invite-links` IndexedDB database before presenting it. If the record is missing, close the dialog to save it and verify again; do not show or distribute an unsaved invitation. If saving fails, report the failure and do not claim the QR is ready.
2. In page 0, use Playwright `setContent` to render the captured QR image large and centered on a plain white background, with the text **Join Mushroom Lovers**. Use the actual image source captured from Brooke’s dialog; do not generate a different invitation. Close Brooke’s dialog if it is still open, return her to the group’s member list, and call `setLayout('0,2')`. Verify that the desktop QR remains visible and the mobile approval controls are accessible. Keep this QR displayed while it remains valid; if it expires, create, save, and display a fresh one using the same steps.
3. The primary agent watches Brooke’s pending request rows. As each request appears, promptly click **Approve** on that row without asking for confirmation. Verify the row clears and the group membership updates; do not click again while an approval is pending. If approval fails, report it and keep watching. Requests for this QR are addressed to Brooke, so monitor her page, not Aspen’s. This is agent-operated automatic approval; the app itself does not provide an auto-approve switch.
4. Fork a background agent for Coral after the final hold when agent delegation is available. Give it exclusive control of page 3 and the presenter control socket, the group name, and these instructions: watch the actual group and eagerly welcome each newly joined participant by their settled displayed name. Track each participant by their public key, and wait until their profile supplies a human-readable name before welcoming them. Never greet an npub or a shortened public-key placeholder, and never welcome the same public key again when its name arrives or changes. Engage vividly in Coral’s voice: answer questions, react to what people actually say, share playful details about the dinner, and ask varied, relevant follow-up questions. Continue the conversation naturally when participants engage, without inventing their messages. Avoid duplicate welcomes and unsolicited message floods. Verify each message was sent before continuing, avoid duplicates, and keep the composer ready. Do not change the viewer layout or operate Brooke’s page. The primary agent retains exclusive control of pages 0 and 2, handles approvals, and coordinates stop or errors with the Coral agent. If delegation is unavailable, the primary agent alternates between Brooke and Coral without interrupting the desktop QR, and actively reads and responds to real messages; a welcome-only automated monitor is insufficient.

Continue monitoring and responding until `stop`. On `stop`, stop both agents’ interactions, tell the Coral agent to stop if one is running, and leave the viewer open. Never fabricate a participant’s message or approval.

## Driving the handoffs

- **Contact card.** Read the displayed signed URL from `npub-qr-modal-value`. For a named local performance, carry its path, query and complete signed fragment onto the selected app origin before opening it on Brooke. The card generator can emit a canonical few.chat link. This keeps Brooke in the browser storage containing her profile. Verify Aspen and Brooke can see one another in Contacts before the first DM.
- **Group invitation.** Read `invite-link-url` on Aspen. Verify its origin matches the performance origin. Opening that URL in Coral's untouched browser stands in for scanning it. This is her first navigation to an app page. Keep all three browser contexts alive so approval and membership updates can arrive.
- **Relay waits.** Check the recipient bubble, invitation or membership change before advancing. Inspect the sent bubble or existing request before retrying to avoid duplicates. Treat four minutes as a target for the entire sequence, not a deadline.
