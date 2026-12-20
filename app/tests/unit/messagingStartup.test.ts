import { expect, it, vi } from 'vitest';
import { markMessagingStartup } from '@/src/lib/messagingStartup';

it('records each startup milestone once without account metadata', () => {
  const name = 'few:messaging:identity';
  performance.clearMarks(name);
  markMessagingStartup('identity');
  markMessagingStartup('identity');
  expect(performance.getEntriesByName(name, 'mark')).toHaveLength(1);
  performance.clearMarks(name);
});

it('tolerates unavailable timing APIs', () => {
  vi.stubGlobal('performance', undefined);
  try {
    expect(() => markMessagingStartup('identity')).not.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});
