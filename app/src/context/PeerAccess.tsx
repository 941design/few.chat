import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { loadKnownPeers } from '@/src/lib/knownPeers';
import { loadBlockedPeers } from '@/src/lib/blockedPeers';
import { useSessionSignals } from './MarmotContext';
import { useNostrIdentity } from './NostrIdentityContext';

type PeerRef = { readonly current: ReadonlySet<string> };
const PeerAccess = createContext<{ knownPeersRef: PeerRef; blockedPeersRef: PeerRef } | null>(null);
const empty: ReadonlySet<string> = new Set();

// Client-only. Refresh before passive watcher subscriptions run. Each callback
// reads the current sets without resubscribing when a contact changes.
export function PeerAccessProvider({ children }: { children: ReactNode }) {
  const { groups, knownPeersRevision, blockedPeersRevision } = useSessionSignals();
  const { pubkeyHex } = useNostrIdentity();
  const knownPeersRef = useRef(empty);
  const blockedPeersRef = useRef(empty);
  useLayoutEffect(() => {
    knownPeersRef.current = loadKnownPeers();
  }, [pubkeyHex, groups, knownPeersRevision]);
  useLayoutEffect(() => {
    blockedPeersRef.current = loadBlockedPeers();
  }, [pubkeyHex, groups, knownPeersRevision, blockedPeersRevision]);
  const refs = useMemo(() => ({ knownPeersRef, blockedPeersRef }), []);
  return <PeerAccess.Provider value={refs}>{children}</PeerAccess.Provider>;
}

export function usePeerAccess() {
  const refs = useContext(PeerAccess);
  if (!refs) throw new Error('Missing PeerAccessProvider');
  return refs;
}

// A relay reconnect can replace subscriptions without replacing their owner.
// Abort accepted asynchronous work only when its account scope unmounts.
export function useAccountLifetime() {
  const owner = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    owner.current = controller;
    return () => controller.abort();
  }, []);
  return owner;
}
