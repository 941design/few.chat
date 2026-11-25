/**
 * `readLegacyAdmins(groupId)` — admin pubkeys of a group the deployed legacy
 * build (9eef568) created or joined, read from the serialized client state in
 * IndexedDB `few-groups-state` / object store `state` (key = MLS group id hex).
 *
 * Contract (seam LegacyAdminReader):
 *  - resolves to the group-data admin pubkeys (lowercase hex; never an empty array);
 *  - `'unknown'` is DEFINITIVE: there is nothing decodable to find (no database, no state store, no row, not a
 *    decodable legacy state, or a decodable state whose admin list is empty). Consumers treat it as "any former
 *    member is eligible";
 *  - `'unavailable'` is TRANSIENT: the read itself failed (timeout, open or transaction error, a version change
 *    of another connection), so the answer is not known yet and the consumer should retry later;
 *  - never throws, never hangs (bounded by READ_TIMEOUT_MS) and never writes: a single
 *    readonly transaction, and an open of a database that does not exist is aborted so
 *    it is not created as a side effect.
 */
import { decodeLegacyAdmins } from './decodeLegacyState';

const LEGACY_STATE_DB = 'few-groups-state';
const LEGACY_STATE_STORE = 'state';

/** The reader's answer: admins, a definitive `'unknown'`, or a transient `'unavailable'` (see the contract above). */
type LegacyAdmins = string[] | 'unknown' | 'unavailable';

/** Upper bound for the whole read; a stuck open/transaction settles as 'unavailable'. */
export const READ_TIMEOUT_MS = 5000;

/**
 * Raw bytes or `{ bytes }`, as an IndexedDB row of the legacy store may hold them. The rows of the 9eef568 capture
 * are raw bytes; the `{ bytes }` branch is defensive only: no captured row has that shape, and it is covered by a
 * test that re-wraps the captured raw bytes (`readLegacyAdmins.fixture.test.ts`).
 */
function stateBytes(value: unknown): Uint8Array | undefined {
  const direct = asBytes(value);
  if (direct) return direct;
  if (typeof value === 'object' && value !== null) return asBytes((value as { bytes?: unknown }).bytes);
  return undefined;
}

function asBytes(value: unknown): Uint8Array | undefined {
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return undefined;
}

function readRow(groupId: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // No IndexedDB at all: nothing can ever be read here, which is a definitive absence, not a failed read.
    if (typeof indexedDB === 'undefined') return resolve(undefined);
    let db: IDBDatabase | undefined;
    let tx: IDBTransaction | undefined;
    let settled = false;
    let missing = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Abort the pending transaction before closing: close() alone waits for it to
      // finish, so a stalled get would keep blocking another connection's upgrade.
      try {
        tx?.abort();
      } catch {
        // already finished or aborted
      }
      try {
        db?.close();
      } catch {
        // already closed
      }
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error('read timed out'))), READ_TIMEOUT_MS);
    let open: IDBOpenDBRequest;
    try {
      open = indexedDB.open(LEGACY_STATE_DB);
    } catch (e) {
      // A synchronous throw (e.g. a SecurityError): settle through finish() so the timer is cleared.
      return finish(() => reject(e));
    }
    open.onupgradeneeded = () => {
      // The database does not exist: do not create it. The abort surfaces as an open error below, which is the
      // definitive "nothing stored" answer, not a failed read.
      missing = true;
      open.transaction?.abort();
    };
    open.onerror = () => finish(missing ? () => resolve(undefined) : () => reject(open.error ?? new Error('open failed')));
    // No onblocked handler: `blocked` only fires for a version change against other open
    // connections, and this versionless open never requests one (a missing database is
    // created at v1 with no other connection, then aborted above).
    open.onsuccess = () => {
      if (settled) {
        // The timeout already settled: finish() is a no-op now, so close the
        // late connection here or it would stay open and block later version changes.
        try {
          open.result.close();
        } catch {
          // already closed or unavailable
        }
        return;
      }
      db = open.result;
      // Another connection (a newer app build) wants to upgrade: step aside at once.
      db.onversionchange = () => finish(() => reject(new Error('version change requested')));
      try {
        tx = db.transaction(LEGACY_STATE_STORE, 'readonly');
        const t = tx;
        t.onabort = () => finish(() => reject(t.error ?? new Error('transaction aborted')));
        t.onerror = () => finish(() => reject(t.error ?? new Error('transaction failed')));
        const req = t.objectStore(LEGACY_STATE_STORE).get(groupId);
        req.onsuccess = () => finish(() => resolve(req.result));
        req.onerror = () => finish(() => reject(req.error ?? new Error('read failed')));
      } catch (e) {
        // A database without the state store holds no legacy state; anything else is a failed read.
        finish((e as { name?: string })?.name === 'NotFoundError' ? () => resolve(undefined) : () => reject(e));
      }
    };
  });
}

export async function readLegacyAdmins(groupId: string): Promise<LegacyAdmins> {
  if (typeof groupId !== 'string' || groupId.length === 0) return 'unknown';
  let row: unknown;
  try {
    row = await readRow(groupId);
  } catch {
    return 'unavailable';
  }
  try {
    const bytes = stateBytes(row);
    if (!bytes) return 'unknown';
    return decodeLegacyAdmins(bytes, groupId) ?? 'unknown';
  } catch {
    return 'unknown';
  }
}
