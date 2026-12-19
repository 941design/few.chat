import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatTimestamp } from '@/src/components/chat/formatTimestamp';

const sent = new Date(2025, 11, 29, 14, 35).getTime();
const week = 7 * 24 * 60 * 60 * 1000;

afterEach(() => { vi.useRealTimers(); });

describe.each(['de', 'en'])('chat timestamps (%s)', (locale) => {
  function atAge(age: number) {
    vi.useFakeTimers();
    vi.setSystemTime(sent + age);
    return formatTimestamp(sent, locale, 'now', (n) => String(n));
  }

  it('keeps the weekday and time at exactly seven days', () => {
    expect(atAge(week)).toBe(locale === 'de' ? 'Mo 14:35' : 'Mon 14:35');
  });

  it('adds the localized calendar date past seven days, including the original year', () => {
    expect(atAge(week + 1)).toBe(locale === 'de' ? 'Mo., 29. Dez. 2025 14:35' : 'Mon, Dec 29, 2025 14:35');
  });
});
