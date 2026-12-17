import { test, expect, type Page } from '@playwright/test';
import { mockState, openAgent, openApp } from '../helpers/app';

// Things that only go wrong in pixels: boxes a hair too small for what they
// hold, controls cut by a scroller, panes squeezed past use. Playwright hides
// scrollbars by default, which is how a permanent one on the composer got by.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const composer = (page: Page) => page.locator('.composer textarea').first();
const over = (page: Page) => composer(page).evaluate((t) => t.scrollHeight - t.clientHeight);
const overflowY = (page: Page) => composer(page).evaluate((t) => getComputedStyle(t).overflowY);

test.describe('composer height', () => {
  for (const theme of ['default', 'cyber']) {
    test(`fits its text with no scrollbar until the cap (${theme})`, async ({ page, baseURL }) => {
      await page.context().addCookies([{ name: 'herdr.theme', value: theme, url: baseURL! }]);
      await openAgent(page, 'w1:p1');
      for (const text of ['hello', 'one\ntwo\nthree', '']) {
        await composer(page).fill(text);
        expect(await over(page)).toBeLessThanOrEqual(0);
        expect(await overflowY(page)).toBe('hidden');
      }
      await composer(page).fill(Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n'));
      expect(await over(page)).toBeGreaterThan(50);
      expect(await overflowY(page)).toBe('auto');
      // and back: a sent or cleared draft gives the room back
      await page.getByRole('button', { name: 'clear draft' }).click();
      await expect.poll(() => overflowY(page)).toBe('hidden');
    });
  }

  test('a restored draft opens at its full height', async ({ page }) => {
    await openApp(page, { hash: '/agent/w1%3Ap1', storage: { 'herdr.textDraft.w1:p1': 'a\nb\nc\nd' } });
    await expect(composer(page)).toHaveValue('a\nb\nc\nd');
    expect(await over(page)).toBeLessThanOrEqual(0);
  });

  test('refits when the column changes width', async ({ page }) => {
    await openAgent(page, 'w1:p1');
    await composer(page).fill('a sentence long enough to wrap once the window gets narrow');
    const { height } = page.viewportSize()!;
    await page.setViewportSize({ width: 340, height });
    await expect.poll(() => composer(page).evaluate((t) => t.offsetHeight)).toBeGreaterThan(80);
    expect(await over(page)).toBeLessThanOrEqual(0);
  });
});

test('an attached picture keeps the whole of its × button', async ({ page }) => {
  await openAgent(page, 'w1:p1');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: png });
  const x = (await page.locator('.att-x').first().boundingBox())!;
  const row = (await page.locator('.attrow').boundingBox())!;
  expect(x.y).toBeGreaterThanOrEqual(row.y);
});

test('the plan feedback field is as wide as the card', async ({ page }) => {
  await openAgent(page, 'w2:p1');
  await mockState({
    blocked: { 'w2:p1': { kind: 'plan', dialect: 'grok', plan: '# Plan', question: 'ok?', options: [{ n: 1, label: 'Approve', selected: false }] } },
  });
  await page.reload();
  const field = (await page.locator('.plan-fb').boundingBox())!;
  const option = (await page.locator('.blocked-card .option').first().boundingBox())!;
  expect(Math.abs(field.width - option.width)).toBeLessThan(2);
});

test('a file opened without room for two panes covers the page', async ({ page, viewport }) => {
  test.skip(!viewport || viewport.width < 721, 'wide layout only');
  const hash = `/agent/${encodeURIComponent('w1:p1')}/file/${encodeURIComponent('/home/armen/src/app/README.md')}`;
  await openApp(page, { hash });
  await expect(page.locator('.file-viewer.docked')).toBeVisible();
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(page.locator('.file-viewer:not(.docked)')).toBeVisible();
  expect((await page.locator('.file-viewer').boundingBox())!.width).toBe(800);
});
