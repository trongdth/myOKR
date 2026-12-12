import { test, expect, type Route } from '@playwright/test';
import * as Automerge from '@automerge/automerge';

// Regression: syncWithDropbox merges the remote doc into the live doc BEFORE it
// uploads. When the upload then failed, nothing fired myokr-data-synced
// (App.tsx and SyncApp fire it only on success), so open views kept showing
// pre-merge data — and could write that stale view back over the merged edits.

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-expose-headers': 'dropbox-api-result',
};

function preflight(route: Route): Promise<void> | null {
  return route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: CORS }) : null;
}

test('a sync whose upload fails after merging still tells views to reload', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
  });
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  // The remote copy shares this device's history and adds one habit.
  const base = await page.evaluate(async () => {
    const store = await import('/src/lib/automerge-storage.ts');
    return Array.from(await store.getAutomergeBinary());
  });
  let remote = Automerge.load<{ habits?: Array<Record<string, unknown>> }>(new Uint8Array(base));
  remote = Automerge.change(remote, d => {
    if (!Array.isArray(d.habits)) d.habits = [];
    d.habits.push({
      id: 'h-phone', name: 'Stretch', status: 'want_to_form', ticks: [],
      createdAt: '2026-05-20T00:00:00.000Z', updatedAt: '2026-05-20T00:00:00.000Z',
    });
  });
  const remoteBody = Buffer.from(Automerge.save(remote));

  await page.route('https://api.dropboxapi.com/**', route => preflight(route) ?? route.fulfill({
    status: 200,
    headers: { ...CORS, 'content-type': 'application/json' },
    body: JSON.stringify({ access_token: 'test-token', token_type: 'bearer', expires_in: 14400 }),
  }));
  await page.route('https://content.dropboxapi.com/2/files/download', route => preflight(route) ?? route.fulfill({
    status: 200,
    headers: {
      ...CORS,
      'content-type': 'application/octet-stream',
      'dropbox-api-result': JSON.stringify({ name: 'myokr-data.automerge' }),
    },
    body: remoteBody,
  }));
  await page.route('https://content.dropboxapi.com/2/files/upload', route => preflight(route) ?? route.fulfill({
    status: 500,
    headers: { ...CORS, 'content-type': 'text/plain' },
    body: 'upload failed',
  }));

  const result = await page.evaluate(async () => {
    let events = 0;
    window.addEventListener('myokr-data-synced', () => { events++; });
    const sync = await import('/src/lib/dropbox-service.ts');
    const habit = await import('/src/lib/habit-storage.ts');
    let rejected = false;
    try {
      await sync.syncWithDropbox('test-client', 'test-refresh');
    } catch {
      rejected = true;
    }
    return { rejected, events, habits: (await habit.loadHabits()).map(h => h.name) };
  });

  expect(result.rejected).toBe(true); // the failure still reaches the caller
  expect(result.habits).toContain('Stretch'); // the merge happened
  expect(result.events).toBeGreaterThan(0); // and open views are told to reload
});
