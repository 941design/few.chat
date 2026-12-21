import { fencedSetItem } from '@/src/lib/deviceWipeLock';
// One key per message: overlapping sends must never overwrite each other's recovery record.
// The write is synchronous because the tab can close immediately after the click handler.
export const INTERRUPTED_TEXT_PREFIX = 'few:group-send:';
const prefix = (account: string, groupId: string) => `${INTERRUPTED_TEXT_PREFIX}${account}:${groupId}:`;

export function rememberText(account: string, groupId: string, id: string, content: string, createdAt: number, operationRef?: string, retry?: true, remote = false) {
  try {
    return fencedSetItem(prefix(account, groupId) + id, JSON.stringify({ content, createdAt, operationRef, retry, remote: remote || undefined }));
  } catch {
    // The SDK can still send and persist its intent when browser storage is full or denied.
    return false;
  }
}

export function forgetText(account: string, groupId: string, id: string, operationRef?: string) {
  try {
    const key = prefix(account, groupId) + id;
    // A late settlement of the previous attempt must leave the explicit retry's marker intact.
    if (operationRef && JSON.parse(localStorage.getItem(key) ?? 'null')?.operationRef !== operationRef) return true;
    localStorage.removeItem(key);
    return true;
  } catch {
    // Recovery retains the matching SDK outcome until the marker can be removed.
    return false;
  }
}

function textKeys(start: string, strict = false): string[] {
  const keys: string[] = [];
  try {
    if (typeof localStorage === 'undefined') return keys;
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(start)) keys.push(key);
    }
  } catch (error) {
    if (strict) throw error;
  }
  return keys;
}

export function forgetGroupTexts(account: string, groupId: string) {
  for (const key of textKeys(prefix(account, groupId), true)) localStorage.removeItem(key);
}

/** An explicit wipe must remain retryable if the browser refuses removal. */
export function forgetAccountTexts(account: string) {
  for (const key of textKeys(`${INTERRUPTED_TEXT_PREFIX}${account}:`, true)) localStorage.removeItem(key);
}

export function interruptedTexts(account: string, groupId: string, strict = false) {
  const entries: { id: string; content: string; createdAt: number; operationRef?: string; retry?: true; remote?: true }[] = [];
  const start = prefix(account, groupId);
  for (const key of textKeys(start, strict)) {
    const id = key.slice(start.length);
    try {
      const entry = JSON.parse(localStorage.getItem(key) ?? 'null');
      if (typeof entry?.content === 'string' && Number.isSafeInteger(entry.createdAt) && entry.createdAt >= 0) {
        entries.push({ id, content: entry.content, createdAt: entry.createdAt, operationRef: typeof entry.operationRef === 'string' ? entry.operationRef : undefined, ...(entry.remote === true ? { remote: true } : {}), ...(entry.retry === true ? { retry: true } : {}) });
      }
    } catch (error) {
      if (strict && !(error instanceof SyntaxError)) throw error;
      // A malformed entry must not block recovery of other messages.
    }
  }
  return entries.sort((a, b) => a.createdAt - b.createdAt);
}
