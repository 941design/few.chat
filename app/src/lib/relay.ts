import { DEFAULT_RELAYS, PUBLIC_GROUP_OPERATORS_V1, STORAGE_KEYS, ORIGINAL_PUBLIC_RELAYS, PUBLIC_RECOVERY_RELAYS, PUBLIC_RELAYS } from '../types'
import { fencedSetItem } from './deviceWipeLock'

export function getEffectiveRelays(): string[] {
  if (typeof localStorage === 'undefined') return DEFAULT_RELAYS as string[]
  const stored = localStorage.getItem(STORAGE_KEYS.relays)
  if (!stored) return DEFAULT_RELAYS as string[]
  try {
    const parsed = JSON.parse(stored)
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : DEFAULT_RELAYS as string[]
  } catch {
    return DEFAULT_RELAYS as string[]
  }
}

export function saveRelays(urls: string[]): void {
  fencedSetItem(STORAGE_KEYS.relays, JSON.stringify(urls))
}

/**
 * Returns true if the given URL is a valid, non-empty WebSocket relay URL
 * (wss:// or ws://).
 */
export function isValidRelayUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false
  const trimmed = url.trim()
  if (!trimmed.startsWith('wss://') && !trimmed.startsWith('ws://')) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.hostname.length > 0
  } catch {
    return false
  }
}

/**
 * Routing belongs to the group, independent of subsequent edits to personal settings.
 * Only the original two bare public origins qualify. Never follow hints or extend
 * a private group to public relays. Deployment overrides keep their own policy.
 */
export function groupRecoverySettings(account: readonly string[]) {
  if (DEFAULT_RELAYS !== PUBLIC_RELAYS || process.env.NEXT_PUBLIC_LAN_RELAY_PROXY === '1') return undefined
  return {
    // Implicit new defaults should not expose unrelated groups to new recovery operators.
    peerRelays: account === PUBLIC_RELAYS ? ORIGINAL_PUBLIC_RELAYS : account,
    rotationRelays(current: readonly string[]): readonly string[] {
      if (current.length !== PUBLIC_RELAYS.length) return []
      const origins = new Set(current.map(url => url.endsWith('/') ? url.slice(0, -1) : url))
      const spare = PUBLIC_GROUP_OPERATORS_V1.filter(url => !origins.has(url))
      return origins.size === current.length && spare.length === 1 ? spare : []
    },
    recoveryRelays(current: readonly string[]): readonly string[] {
      if (current.length !== ORIGINAL_PUBLIC_RELAYS.length ||
          !ORIGINAL_PUBLIC_RELAYS.every(origin => current.includes(origin) || current.includes(origin + '/'))) return []
      return PUBLIC_RECOVERY_RELAYS
    },
  }
}
