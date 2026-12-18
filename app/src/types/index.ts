// ============================
// Language / Theme Types
// ============================

export const SUPPORTED_LANGUAGES = ['en', 'de'] as const;

export type LanguageCode = typeof SUPPORTED_LANGUAGES[number];
// AppThemeName is derived from the theme registry (app/src/themes/registry.generated.ts),
// not hardcoded here, so the folder-name set stays the single source of truth
// (architecture.md Boundary Rules: "types -> registry.generated (AppThemeName type)").
// Imported (not just re-exported) so it can also be used below in this file.
import type { AppThemeName } from '@/src/themes/registry.generated';
export type { AppThemeName };

// ============================
// User Data / localStorage Types
// ============================

export type Settings = {
  theme: AppThemeName;
  mood?: AppThemeName;
  language: LanguageCode;
};

export type ProfileAvatar = {
  imageUrl: string;
};

export type UserProfile = {
  nickname: string;
  avatar: ProfileAvatar | null;
};

// ============================
// Storage Keys
// ============================

export const STORAGE_KEYS = {
  settings: 'lp_settings_v1',
  userProfile: 'lp_userProfile_v1',
  nostrIdentity: 'lp_nostrIdentity_v1',
  nostrBackedUp: 'lp_nostrIdentityBackedUp_v1',
  contactCache: 'lp_contactCache_v1',
  contacts: 'lp_contacts_v1',
  knownPeers: 'lp_knownPeers_v1',
  knownPeersMigrated: 'lp_knownPeersMigrated_v2',
  relays: 'lp_relays_v1',
  signerMode: 'lp_signerMode_v1',
  nip46Session: 'lp_nip46Session_v1',
  nip46Permissions: 'lp_nip46Permissions_v1',
  nip46Account: 'lp_nip46Account_v1',
  nip07Account: 'lp_nip07Account_v1',
  // MIP-00 KeyPackage addressable slot (`d` tag) identifier, minted once via
  // generateKeyPackageSlot() and reused across launches/rotations. See
  // storage.ts's readOrCreateKeyPackageSlot().
  // Pubkey of a recovered identity whose relay backup the user has not yet
  // restored or skipped; scheduled backups must not overwrite it meanwhile.
  backupRestorePending: 'lp_backupRestorePending_v1',
  // Unsent backup dirty mark ('immediate' | 'debounced'); survives a reload so a
  // change marked before the scheduler existed (or before a publish succeeded)
  // is still backed up. Carries no profile or identity data.
  backupDirty: 'few-backup-dirty',
} as const;

// ============================
// Nostr / Groups Types
// ============================

/** Default public relay URLs for Nostr connections */
const ENV_RELAYS = typeof process !== 'undefined' && process.env.NEXT_PUBLIC_RELAYS
  ? process.env.NEXT_PUBLIC_RELAYS.split(',').map(r => r.trim()).filter(Boolean)
  : null;

const lanRelay = process.env.NEXT_PUBLIC_LAN_RELAY_PROXY === '1' && typeof document !== 'undefined'
  ? document.querySelector<HTMLMetaElement>('meta[name="simulator-relay"]')?.content
  : undefined;

// Keep the historical public pair distinct from deployment and personal overrides.
export const ORIGINAL_PUBLIC_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol'] as const;
export const PUBLIC_RECOVERY_RELAYS = ['wss://relay.primal.net', 'wss://relay.ditto.pub'] as const;
export const PUBLIC_RELAYS = [...PUBLIC_RECOVERY_RELAYS, ...ORIGINAL_PUBLIC_RELAYS] as const;
// Group maintenance only. Never add the standby to personal defaults or KeyPackage publication.
export const PUBLIC_GROUP_OPERATORS_V1 = [...PUBLIC_RELAYS, 'wss://relay.nostr.net'] as const;
export const DEFAULT_RELAYS: readonly string[] = lanRelay ? [lanRelay] : ENV_RELAYS ?? PUBLIC_RELAYS;

export type NostrIdentity = {
  pubkeyHex: string;
  npub: string;
  /** Whether the identity has been backed up via seed phrase */
  backedUp: boolean;
};

export type Group = {
  /** hex-encoded MLS group ID */
  id: string;
  /** Account that wrote this local overlay. Absent on pre-adoption rows. */
  accountPubkey?: string;
  name: string;
  /** Unix timestamp of creation/join */
  createdAt: number;
  /** hex pubkeys of members known to the local client */
  memberPubkeys: string[];
  /** Relay URLs this group uses */
  relays: string[];
  disbanded?: { actor?: string; at: number };
  /** Live Marmot availability, added to the view by the leased session. */
  fenced?: boolean;
  unloadable?: boolean;
  /**
   * Overlay-only deprecation marker for a group whose cryptographic state cannot
   * be carried over. History stays in place; only `reviveGroup` removes it.
   */
  deprecated?: { reason: 'legacy' | 'incompatible'; at: number };
  /**
   * Last known non-empty active-admin list of the library (lowercase hex, sorted),
   * refreshed on each sync. An empty current list never overwrites it; absence
   * means the admins were never known. It is never an empty array. Via
   * `saveGroup` it can be changed but not removed (writing `undefined` = "not given").
   */
  adminPubkeys?: string[];
  /** Where the deprecated group continues, once the user was invited to a successor. Removed only by `reviveStoredGroup`. A link that no longer resolves is inert (the view shows no link and offers plain "Recreate group"); a newer eligible link replaces it. */
  successor?: { groupId: string; inviter: string };
  /** Id of the deprecated group this group recreates. Via `saveGroup` it can be changed, never removed (`undefined` = "not given"). */
  recreatedFrom?: string;
  /** Id of the successor group created from this deprecated group. Via `saveGroup` it can be changed, never removed (`undefined` = "not given"). */
  recreatedTo?: string;
  /** Members still to be invited to the recreated group (lowercase hex). Via `saveGroup` it can be changed, never removed (`undefined` = "not given"); write [] to empty it. */
  waitingMemberPubkeys?: string[];
  /**
   * The members (lowercase hex) of the deprecated group this group recreates, as of the recreation: written in the new
   * group's first overlay write. Decides who may be told `legacyGroupId` (AC-REC-6), so the answer survives the deletion
   * of the deprecated row. Via `saveGroup` it can be changed, never removed (`undefined` = "not given").
   */
  recreatedFromMembers?: string[];
};

export type GroupMember = {
  pubkeyHex: string;
  npub: string;
  nickname: string;
};

/**
 * Signed Nostr kind:0 envelope embedded inside a profile rumor's content.
 * Authenticates the original profile author independently of the MLS relayer,
 * enabling relay-on-behalf for offline members.
 */
export type SignedProfileEvent = {
  id: string;
  pubkey: string;
  created_at: number;
  kind: 0;
  tags: string[][];
  content: string;
  sig: string;
};

export type MemberProfile = {
  pubkeyHex: string;
  nickname: string;
  avatar: ProfileAvatar | null;
  /** ISO timestamp for LWW resolution */
  updatedAt: string;
  /** Verified signed envelope when the profile arrived via a sig-bearing rumor. Absent for legacy peers. */
  signedEvent?: SignedProfileEvent;
  /**
   * Provisional name seeded locally from a self-asserted source (e.g. the
   * name carried in a join request, persisted when the admin approves it) —
   * NOT a signed in-group profile the member has actually sent. Provisional
   * entries fill the member-list name so it isn't a raw npub, but do NOT count
   * as "confirmed membership": the "Pending" badge stays until the member's
   * real signed profile arrives and supersedes this entry via LWW. Seeded with
   * an epoch-0 `updatedAt` so any real profile always wins the merge and the
   * member is still treated as stale by the profile-request sweep.
   */
  provisional?: boolean;
};

// ============================
// Voice / Video Call Types (AC-WebRTC, kinds 25050–25055)
// ============================

/**
 * Nostr event kinds used for call signaling (Amethyst AC-WebRTC wire format).
 * Events are ephemeral (kind range 20000–29999); they travel inside kind-21059
 * gift wraps and are never published in cleartext.
 */
export type CallKind = 25050 | 25051 | 25052 | 25053 | 25054 | 25055;

/**
 * Parsed representation of a received (decrypted, verified) call signaling event.
 * Callers receive this from `subscribeCallSignaling` and never see the raw wire bytes.
 */
export interface IncomingCallEvent {
  /** Which type of signaling message this is. */
  kind: CallKind;
  /** Stable call-session UUID shared by all events of one call. */
  callId: string;
  /** Hex pubkey of the real (inner-event-signed) sender. */
  senderPubkey: string;
  /** Present on kind 25050 (Offer) only. */
  callType?: 'voice' | 'video';
  /** Raw SDP string; present on kinds 25050, 25051, 25055. */
  sdp?: string;
  /** Parsed ICE candidate; present on kind 25052. Defaults: sdpMid→"0", sdpMLineIndex→0. */
  iceCandidate?: RTCIceCandidateInit;
  /** Plaintext reason; present on kinds 25053 and 25054. May be "busy" or "". */
  reason?: string;
  /** All `p`-tagged pubkeys from the inner event (full roster for offers/answers). */
  recipientPubkeys: string[];
  /** The inner event's `id` — used for deduplication. */
  innerEventId: string;
}

/**
 * Parameters for `subscribeCallSignaling`.
 * `groupsRef` is intentionally absent from this pure-lib type — the roster gate is
 * implemented via the injected `isAuthorized` callback, which the caller (e.g.
 * IncomingCallWatcher) closes over its own group state.
 */
export interface CallSignalingParams {
  /** Local user's hex pubkey — used as the `#p` subscription filter value. */
  pubkeyHex: string;
  /** Local user's hex private key — used to NIP-44 decrypt incoming gift wraps. */
  privateKeyHex: string;
  /**
   * Authorization gate called after signature verification.
   * Returns true when the sender is authorised to signal this call (e.g. is a
   * current MLS group member or the expected 1:1 peer).
   */
  isAuthorized: (senderPubkey: string, callId: string) => Promise<boolean>;
  /** Called for each valid, authorized, non-duplicate, fresh signaling event. */
  onEvent: (evt: IncomingCallEvent) => void;
}
