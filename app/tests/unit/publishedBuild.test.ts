// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchPublishedBuildId } from '@/src/lib/publishedBuild';
import { createPublishedBuildGuard } from '@/src/lib/marmot/client';

afterEach(() => vi.useRealTimers());

const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);
const returning = (response: () => Response | Promise<Response>) => vi.fn<typeof fetch>(async () => response());

describe('fetchPublishedBuildId', () => {
  it('an abort of the caller signal cancels a hanging fetch promptly and yields null', async () => {
    const external = new AbortController();
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as unknown as typeof fetch;
    const pending = fetchPublishedBuildId({ fetchImpl, signal: external.signal, timeoutMs: 60_000 });
    external.abort();
    expect(await pending).toBeNull();
  });

  it('returns the version string and requests our own origin uncached, without credentials', async () => {
    const fetchImpl = returning(() => json({ version: 'abc123' }));
    expect(await fetchPublishedBuildId({ fetchImpl })).toBe('abc123');
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toMatch(/^\/version\.json\?t=\d+$/);
    expect(init).toMatchObject({ cache: 'no-store', credentials: 'omit' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('is null on a network failure', async () => {
    expect(await fetchPublishedBuildId({ fetchImpl: vi.fn(async () => { throw new TypeError('offline'); }) })).toBeNull();
  });

  it('is null on a non-OK response and drains its body', async () => {
    const cancel = vi.fn(async () => {});
    const res = { ok: false, body: { cancel } } as unknown as Response;
    expect(await fetchPublishedBuildId({ fetchImpl: returning(() => res) })).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    for (const status of [404, 500]) {
      expect(await fetchPublishedBuildId({ fetchImpl: returning(() => new Response('x', { status })) })).toBeNull();
    }
  });

  it.each([
    ['not JSON', () => new Response('<html>')],
    ['a non-object', () => json('abc')],
    ['null', () => json(null)],
    ['no version', () => json({})],
    ['a numeric version', () => json({ version: 7 })],
    ['an empty version', () => json({ version: '' })],
  ])('is null on a malformed body: %s', async (_name, response) => {
    expect(await fetchPublishedBuildId({ fetchImpl: returning(response) })).toBeNull();
  });

  it('is null after the timeout, even when the fetch ignores the abort signal, and leaves no timer behind', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    const pending = fetchPublishedBuildId({ fetchImpl, timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeNull();
    expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears its timer after a normal answer', async () => {
    vi.useFakeTimers();
    expect(await fetchPublishedBuildId({ fetchImpl: returning(() => json({ version: 'v' })) })).toBe('v');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('createPublishedBuildGuard (AC-VER-2 verdicts)', () => {
  const guard = (fetched: string | null, over: Partial<Parameters<typeof createPublishedBuildGuard>[0]> = {}) => {
    const fetchPublishedBuildId = vi.fn(async () => fetched);
    return { fetchPublishedBuildId, guard: createPublishedBuildGuard({ production: true, bundledBuildId: 'N', fetchPublishedBuildId, ...over }) };
  };

  it('proceeds when the published id equals the bundled one', async () => {
    expect(await guard('N').guard.check()).toBe('proceed');
  });

  it('refuses a differing id as stale-build (never defaults to proceed)', async () => {
    expect(await guard('N+1').guard.check()).toBe('stale-build');
  });

  it('refuses as unverifiable when the id cannot be fetched', async () => {
    expect(await guard(null).guard.check()).toBe('unverifiable');
  });

  it('refuses as unverifiable, without fetching, when a production bundle carries no id', async () => {
    const g = guard('N', { bundledBuildId: '' });
    expect(await g.guard.check()).toBe('unverifiable');
    expect(g.fetchPublishedBuildId).not.toHaveBeenCalled();
  });

  it('skips the check outside production (no /version.json exists there)', async () => {
    const g = guard(null, { production: false });
    expect(await g.guard.check()).toBe('proceed');
    expect(g.fetchPublishedBuildId).not.toHaveBeenCalled();
  });
});
