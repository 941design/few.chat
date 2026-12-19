import { describe, expect, it, vi } from 'vitest';
import { PENDING_PAINT_ATTRIBUTE, PENDING_PAINT_TIMEOUT_MS, pendingPaintCss, pendingPaintScript } from '@/src/lib/pendingPaint';
import { normalizeLanguage } from '@/src/lib/i18n';
import { DEFAULT_THEME_NAME } from '@/src/themes';
import { STORAGE_KEYS } from '@/src/types';

// Runs the document-head script against stand-ins for the browser globals.
function run({ stored, language = 'en-US', throws = false }: { stored?: string | null; language?: string; throws?: boolean }) {
  const attributes = new Set<string>();
  const timers: Array<{ callback: () => void; delay: number }> = [];
  const getItem = vi.fn((key: string) => {
    if (throws) throw new Error('storage unavailable');
    return key === STORAGE_KEYS.settings ? stored ?? null : null;
  });
  new Function('localStorage', 'navigator', 'document', 'setTimeout', pendingPaintScript(STORAGE_KEYS.settings, DEFAULT_THEME_NAME))(
    { getItem },
    { language },
    { documentElement: { setAttribute: (name: string) => attributes.add(name), removeAttribute: (name: string) => attributes.delete(name) } },
    (callback: () => void, delay: number) => timers.push({ callback, delay }),
  );
  return { held: attributes.has(PENDING_PAINT_ATTRIBUTE), attributes, timers };
}

describe('pendingPaintScript', () => {
  it.each([
    { name: 'first visit in English', stored: null, language: 'en-US', held: false },
    { name: 'saved defaults', stored: JSON.stringify({ theme: DEFAULT_THEME_NAME, language: 'en' }), language: 'en-US', held: false },
    { name: 'saved English overrides a German browser', stored: JSON.stringify({ theme: DEFAULT_THEME_NAME, language: 'en' }), language: 'de-DE', held: false },
    { name: 'saved theme', stored: JSON.stringify({ theme: 'lagoon', language: 'en' }), language: 'en-US', held: true },
    { name: 'legacy mood key', stored: JSON.stringify({ mood: 'lagoon', language: 'en' }), language: 'en-US', held: true },
    { name: 'saved German', stored: JSON.stringify({ theme: DEFAULT_THEME_NAME, language: 'de' }), language: 'en-US', held: true },
    { name: 'first visit with a German browser', stored: null, language: 'de-AT', held: true },
    { name: 'first visit with an undetectable language', stored: null, language: '', held: true },
    { name: 'theme saved without a language, German browser', stored: JSON.stringify({ theme: DEFAULT_THEME_NAME }), language: 'DE', held: true },
    { name: 'damaged settings', stored: '{', language: 'en-US', held: false },
    { name: 'stored null', stored: 'null', language: 'en-US', held: false },
  ])('$name', ({ stored, language, held }) => {
    expect(run({ stored, language }).held).toBe(held);
  });

  it('agrees with the app about which browser languages are not English', () => {
    for (const language of ['', 'de', 'de-CH', 'DE-de', 'en', 'en-GB', 'fr', 'nl-NL']) {
      expect(run({ language }).held, language).toBe(normalizeLanguage(language) !== 'en');
    }
  });

  it('never holds the page when storage is unavailable', () => {
    expect(run({ throws: true, language: 'de-DE' }).held).toBe(false);
  });

  it('reveals the page by itself after the timeout', () => {
    const { attributes, timers } = run({ language: 'de-DE' });
    expect(timers.map(timer => timer.delay)).toEqual([PENDING_PAINT_TIMEOUT_MS]);
    timers[0].callback();
    expect(attributes.has(PENDING_PAINT_ATTRIBUTE)).toBe(false);
  });

  it('schedules nothing for a page that is not held', () => {
    expect(run({}).timers).toEqual([]);
  });

  it('hides the page only while marked', () => {
    expect(pendingPaintCss).toBe(`html[${PENDING_PAINT_ATTRIBUTE}] body{visibility:hidden}`);
  });
});
