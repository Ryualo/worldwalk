import type { Page } from '@playwright/test';
import { expect, start, test } from './fixtures';

const openParis = (page: Page) =>
  page.evaluate(async () => window.worldwalk.openSample((await window.worldwalk.samples()).find((s) => s.id === 'paris-vosges')!));
const ground = (page: Page) => page.evaluate(() => window.worldwalk.state.ground?.kind ?? null);

test('an aerial photo covers the ground and roofs where a country publishes one, with credit', async ({ page, network: _ }) => {
  await start(page);
  const picture = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    c.getContext('2d')!.fillRect(0, 0, 256, 256);
    return c.toDataURL('image/jpeg').split(',')[1];
  });
  // Added last, so it answers before the rule that refuses everything.
  await page.route(/data\.geopf\.fr/, (route) => route.fulfill({ contentType: 'image/jpeg', headers: { 'access-control-allow-origin': '*' }, body: Buffer.from(picture, 'base64') }));
  await openParis(page);
  await expect.poll(() => ground(page), { timeout: 40_000 }).toBe('photo');
  await expect(page.locator('.scene-credit')).toHaveText(/IGN France.*also on roofs/);

  await page.evaluate(() => window.worldwalk.updateSettings({ ground: 'plain' }));
  await expect.poll(() => ground(page)).toBeNull();
  await expect(page.locator('.scene-credit')).toHaveCount(0);
});

test('without any map data the plain ground stays', async ({ page, network: _ }) => {
  await start(page);
  await openParis(page);
  await expect(page.locator('[data-testid=scene-stage][data-state=ready]')).toBeVisible();
  await page.waitForTimeout(2500);
  expect(await ground(page)).toBeNull();
});
