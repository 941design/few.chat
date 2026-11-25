/**
 * Disposes a session after its expiry drain. Every part is disposed even when the drain or an earlier part rejects:
 * a membership left undisposed could still sync a stale row live after the incompatible wipe and revive a
 * deprecated group (the session's `disposed` flag is what refuses that late write). The first rejection is still
 * reported to the caller, after all parts were attempted.
 */
export async function disposeSessionParts(
  drain: () => Promise<void>,
  parts: ReadonlyArray<() => Promise<void> | void>,
): Promise<void> {
  const failures: unknown[] = [];
  const attempt = async (step: () => Promise<void> | void) => {
    try { await step(); } catch (error) { failures.push(error); }
  };
  await attempt(drain);
  for (const part of parts) await attempt(part);
  if (failures.length) throw failures[0];
}
