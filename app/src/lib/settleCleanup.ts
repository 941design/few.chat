/** A failed clear must release its lock only after all sibling writes settle. */
export async function settleCleanup(tasks: readonly Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Multiple storage cleanup tasks failed');
}
