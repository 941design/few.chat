import type { Copy } from './i18n';

export type RelayIssue = 'serviceUrl' | 'auth' | 'unsupported' | 'refused' | 'unavailable' | 'noInbox' | 'lookup' | 'incomplete';

export interface RelayFailure {
  issue: RelayIssue;
  relay?: string;
}

/** Relay messages can contain untrusted text, event data or credentials. Display only recognized diagnostics. */
export function classifyRelayReason(reason: string): RelayIssue {
  if (/service[\s_-]*url/i.test(reason) && /missing|not (?:set|configured|defined|provided)|unset|needs?|must (?:be|set)|required/i.test(reason)) return 'serviceUrl';
  if (/auth-(?:required|failed)|authentication|^auth:|restricted:.*auth/i.test(reason)) return 'auth';
  if (/not supported|unsupported|not implemented/i.test(reason)) return 'unsupported';
  if (/timed.out|timeout|unreachable|disconnected|connection failed/i.test(reason)) return 'unavailable';
  return 'refused';
}

export function describeRelayFailure(copy: Copy, failure: RelayFailure): string {
  let endpoint = '';
  if (failure.relay) {
    try {
      const url = new URL(failure.relay);
      if (url.protocol === 'ws:' || url.protocol === 'wss:') endpoint = url.host;
    } catch { /* The diagnostic still applies without a displayable relay address. */ }
  }
  const reason = copy.relayErrors[failure.issue];
  return endpoint ? `${endpoint} — ${reason}` : reason;
}
