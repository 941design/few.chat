import { ChakraProvider } from '@chakra-ui/react';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import RelayBackupStatus from '@/src/components/RelayBackupStatus';
import { useRelayBackupStatus } from '@/src/context/BackupContext';
import { getCopy } from '@/src/lib/i18n';
import type { LanguageCode } from '@/src/types';

let language: LanguageCode = 'en';
vi.mock('@/src/context/LanguageContext', () => ({
  useLanguage: () => ({ language }),
  useCopy: () => getCopy(language),
}));
vi.mock('@/src/context/BackupContext', () => ({
  useRelayBackupStatus: vi.fn(),
  retryRelayBackup: vi.fn(),
}));

const owner = 'a'.repeat(64);
function render(phase: ReturnType<typeof useRelayBackupStatus>['phase'], lastAcceptedAt: number | null) {
  vi.mocked(useRelayBackupStatus).mockReturnValue({ phase, lastAcceptedAt });
  return renderToStaticMarkup(React.createElement(ChakraProvider, null, React.createElement(RelayBackupStatus, { pubkeyHex: owner })));
}

describe.each(['en', 'de'] as const)('relay backup status in %s', locale => {
  it.each(['idle', 'pending', 'retrying', 'paused', 'exhausted'] as const)('announces %s and offers retry only after exhaustion', phase => {
    language = locale;
    const timestamp = Date.UTC(2026, 6, 2, 15, 7);
    const html = render(phase, timestamp);
    const copy = getCopy(locale).identity.relayBackup;
    expect(useRelayBackupStatus).toHaveBeenLastCalledWith(owner);
    expect(html).toContain('role="status"');
    expect(html).toContain(copy[phase]);
    expect(html).toContain(new Date(timestamp).toISOString());
    expect(html).toContain(new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp));
    expect(html.includes('data-testid="relay-backup-retry"')).toBe(phase === 'exhausted');
    if (phase === 'exhausted') expect(html).toContain(copy.retry);
  });

  it('distinguishes an account with no recorded confirmation', () => {
    language = locale;
    const html = render('pending', null);
    expect(html).toContain(getCopy(locale).identity.relayBackup.noConfirmation);
    expect(html).not.toContain('data-testid="relay-backup-last-accepted"');
  });
});
