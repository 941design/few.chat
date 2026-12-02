/**
 * The decision logic of the invite dialog's creation effect, pulled out of the React component so it is
 * unit-testable without a DOM. The effect only reads refs and state, asks `decideLinkCreation` what to do and
 * does it.
 *
 * Why it matters: the effect re-runs whenever its dependencies change identity (session object, group name,
 * ...), and a second run for the same nonce would publish a SECOND link-key 10050 (AC-KEY-5: the first
 * acknowledged 10050 is never replaced). The per-nonce single-attempt guard (`startedNonce === nonce`) is the
 * only thing preventing that, so it lives here, under test.
 *
 * No URL is produced here or before the first relay ack: this function only decides whether an attempt starts.
 * The URL comes out of `createMakerLink`, after the ack and the persist.
 */

interface LinkCreationInputs {
  isOpen: boolean;
  /** The dialog's nonce for this opening ('' while closed). */
  nonce: string;
  /** The nonce an attempt was already started for (the single-attempt guard). */
  startedNonce: string;
  /** The signed-in account's npub (empty/undefined while identity is not ready). */
  npub?: string | null;
  /** The account pubkey the link is created for. */
  ownerPubkey?: string;
  sessionReady: boolean;
}

type LinkCreationDecision =
  /** Not startable now, or already started for this nonce: do nothing, mark nothing. */
  | { action: 'skip' }
  /** Start exactly one attempt for this nonce (the session action reads the relay set and refuses an empty one). */
  | { action: 'start' };

export function decideLinkCreation(inputs: LinkCreationInputs): LinkCreationDecision {
  const { isOpen, nonce, startedNonce, npub, ownerPubkey, sessionReady } = inputs;
  if (!isOpen || !nonce || !npub || !ownerPubkey || !sessionReady) return { action: 'skip' };
  if (startedNonce === nonce) return { action: 'skip' };
  return { action: 'start' };
}

/**
 * The `allowed()` predicate bound into the insert: the record is stored only while the dialog is still open
 * on THIS nonce, still mounted, the session is still ready and the account is still the one that started the creation.
 * A dialog closed (or reopened, which changes the nonce) while the publish was retrying yields `false`, and
 * `createMakerLink` then requests deletion of the orphan 10050.
 */
export function isLinkCreationStillAllowed(state: {
  sessionReady: boolean;
  /** False once the dialog component unmounted (navigation away): an unseen link must not be stored. */
  mounted: boolean;
  /** The account currently bound to the dialog. */
  ownerPubkey?: string;
  /** The nonce the dialog is currently open on ('' once closed). */
  currentNonce: string;
}, attempt: { nonce: string; candidateOwnerPubkey?: string }): boolean {
  return state.sessionReady
    && state.mounted
    && state.currentNonce === attempt.nonce
    && attempt.candidateOwnerPubkey?.toLowerCase() === state.ownerPubkey?.toLowerCase();
}
