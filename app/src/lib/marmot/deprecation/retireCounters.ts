/**
 * A group that becomes deprecated raises no counter (AC-VIEW-6), and the counters it already holds go with it so the
 * nav total never keeps a stale count. The last-read mark is KEPT (a revived group must not show its history as unread). Pure over its ports; returns the new set of deprecated ids so the caller can
 * pass it back as `previous` (only an id that BECOMES deprecated is retired, once).
 */
import { clearJoinRequestGroup, dropUnreadCount } from '../../unreadStore';

interface CounterPorts {
  clearUnread: (groupId: string) => void;
  clearJoinRequests: (groupId: string) => void;
}

const defaultPorts: CounterPorts = { clearUnread: dropUnreadCount, clearJoinRequests: clearJoinRequestGroup };

export function retireDeprecatedCounters(
  rows: readonly { id: string; deprecated?: unknown }[],
  previous: ReadonlySet<string>,
  ports: CounterPorts = defaultPorts,
): ReadonlySet<string> {
  const next = new Set(rows.filter((row) => row.deprecated).map((row) => row.id));
  for (const id of next) {
    if (previous.has(id)) continue;
    ports.clearUnread(id);
    ports.clearJoinRequests(id);
  }
  return next;
}
