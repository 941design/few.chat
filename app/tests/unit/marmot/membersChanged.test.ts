import { describe, it, expect } from 'vitest';
import { membersChanged } from '@/src/lib/marmot/memberGuard';

describe('membersChanged', () => {
  it('returns true when same-length arrays differ in identity (AC-TEST-1 / AC-BUG-1 / AC-BUG-2)', () => {
    expect(membersChanged(['alice', 'bob'], ['alice', 'carol'])).toBe(true);
  });

  it('returns false when the same members appear in either order (AC-TEST-2, AC-BUG-3)', () => {
    const stored = ['alice', 'bob'];
    expect(membersChanged(stored, ['alice', 'bob'])).toBe(false);
    expect(membersChanged(stored, ['bob', 'alice'])).toBe(false);
  });

  it('returns true when current is larger than stored', () => {
    expect(membersChanged(['alice'], ['alice', 'bob'])).toBe(true);
  });

  it('returns false for two empty arrays', () => {
    expect(membersChanged([], [])).toBe(false);
  });
});
