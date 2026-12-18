import { expect, it } from 'vitest';
import { checkRecoveryTime, RecoveryClockError } from '@/src/lib/marmot/deviceRecovery';

it('allows five minutes of device skew while bounding approval by the admin clock', () => {
  const start = 1_000_999;
  expect(() => checkRecoveryTime(start, 700, start + 900_000)).not.toThrow();
  expect(() => checkRecoveryTime(start, 1300, start)).not.toThrow();
  expect(() => checkRecoveryTime(start, 699, start)).toThrow(RecoveryClockError);
  expect(() => checkRecoveryTime(start, 1301, start)).toThrow(RecoveryClockError);
  expect(() => checkRecoveryTime(start, 1000, start - 1)).toThrow(RecoveryClockError);
  expect(() => checkRecoveryTime(start, 1000, start + 900_001)).toThrow('expired');
});
