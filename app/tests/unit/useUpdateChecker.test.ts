import { describe, it, expect } from 'vitest';
import { shouldShowUpdate } from '@/src/hooks/useUpdateChecker';

describe('shouldShowUpdate — pure comparison-and-latch', () => {
  it('returns true when versions differ and latch is not set', () => {
    expect(shouldShowUpdate('abc', 'def', false)).toBe(true);
  });

  it('returns false when versions are the same (no latch)', () => {
    expect(shouldShowUpdate('abc', 'abc', false)).toBe(false);
  });

  it('returns false when already latched, even with a version mismatch', () => {
    expect(shouldShowUpdate('abc', 'def', true)).toBe(false);
  });

  it('treats empty string vs non-empty as a mismatch', () => {
    // If the baked version is empty (misconfigured build) the hook exits early
    // before calling shouldShowUpdate, so this case won't happen in practice.
    // But the pure function still returns true for safety coverage.
    expect(shouldShowUpdate('new-sha', '', false)).toBe(true);
  });
});
