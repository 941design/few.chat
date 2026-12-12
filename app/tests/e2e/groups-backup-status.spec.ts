import { expect, test } from '@playwright/test';
import { suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { queryRelayForEvents } from './helpers/relay-query';
import { RELAY_URL } from './helpers/relay-gate';

test('Settings keeps a refused backup pending until a manual retry is acknowledged', async ({ context, page }) => {
  await suppressErrorOverlay(context);
  let allowPublish = false;
  let refusals = 0;
  let acceptedId: string | undefined;
  let deliverAck: (() => void) | undefined;

  // Refuse only the account backup. Identity, profile, and group traffic continue through strfry.
  await context.routeWebSocket(url => url.href === new URL(RELAY_URL).href, socket => {
    const upstream = socket.connectToServer();
    const backups = new Set<string>();
    socket.onMessage(raw => {
      const [command, event] = JSON.parse(raw.toString());
      if (command === 'EVENT' && event.kind === 30078 && event.tags.some(([t, v]: string[]) => t === 'd' && v === 'few')) {
        backups.add(event.id);
        if (!allowPublish) {
          refusals++;
          socket.send(JSON.stringify(['OK', event.id, false, 'blocked: test refusal']));
          return;
        }
      }
      upstream.send(raw);
    });
    upstream.onMessage(raw => {
      const [command, id, ok] = JSON.parse(raw.toString());
      if (command === 'OK' && backups.has(id) && ok === true && !deliverAck) {
        acceptedId = id;
        deliverAck = () => socket.send(raw);
        return;
      }
      socket.send(raw);
    });
  });
  await page.clock.install();
  await page.goto('/settings/');
  const status = page.getByTestId('relay-backup-status');
  const lastAccepted = page.getByTestId('relay-backup-last-accepted');
  const retry = page.getByTestId('relay-backup-retry');
  await expect(status).toBeVisible();
  await expect.poll(() => refusals, { timeout: 30_000 }).toBeGreaterThan(0);
  await expect(status).toHaveAttribute('data-phase', 'retrying');
  await expect(lastAccepted).toHaveCount(0);

  // Advance the actual scheduler through its backoff. Each jump lets a pending timer fire once.
  await expect.poll(async () => {
    if (await status.getAttribute('data-phase') !== 'exhausted') await page.clock.fastForward('10:01');
    return status.getAttribute('data-phase');
  }, { timeout: 45_000, intervals: [300] }).toBe('exhausted');
  await expect(retry).toBeEnabled();
  await expect(lastAccepted).toHaveCount(0);
  await page.reload();
  await expect(status).toHaveAttribute('data-phase', 'exhausted');
  await expect(retry).toBeEnabled();
  await page.clock.setSystemTime(new Date()); // strfry validates the timestamp on the signed retry
  allowPublish = true;
  await retry.click();
  await expect.poll(() => !!deliverAck).toBe(true);
  await expect(lastAccepted).toHaveCount(0);
  deliverAck!();
  await expect(lastAccepted).toHaveAttribute('datetime', /^\d{4}-/);
  const acceptedTime = await lastAccepted.getAttribute('datetime');
  await expect(status).toHaveAttribute('data-phase', 'idle');
  await expect(retry).toHaveCount(0);
  const stored = await queryRelayForEvents(page, { ids: [acceptedId!] });
  expect(stored.map(event => event.id)).toContain(acceptedId);
  await page.reload();
  await expect(lastAccepted).toHaveAttribute('datetime', acceptedTime!);
});
