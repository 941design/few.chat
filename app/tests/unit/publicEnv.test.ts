import { afterEach, describe, expect, it, vi } from 'vitest';

describe('publicEnv', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('reads the public blossom base url directly from process.env', async () => {
    vi.stubEnv('NEXT_PUBLIC_BLOSSOM_BASE_URL', 'https://upload.example.test');
    const { getNextPublicBlossomBaseUrl } = await import('@/src/lib/publicEnv');

    expect(getNextPublicBlossomBaseUrl()).toBe('https://upload.example.test');
  });

  it('reads the public blossom trusted hosts directly from process.env', async () => {
    vi.stubEnv('NEXT_PUBLIC_BLOSSOM_TRUSTED_HOSTS', 'https://a.example.test,https://b.example.test');
    const { getNextPublicBlossomTrustedHosts } = await import('@/src/lib/publicEnv');

    expect(getNextPublicBlossomTrustedHosts()).toBe('https://a.example.test,https://b.example.test');
  });

  it('reads the public log level directly from process.env', async () => {
    vi.stubEnv('NEXT_PUBLIC_LOG_LEVEL', 'debug');
    const { getNextPublicLogLevel } = await import('@/src/lib/publicEnv');

    expect(getNextPublicLogLevel()).toBe('debug');
  });
});
