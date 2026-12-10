import { test, expect } from '@playwright/test';
import { mockLog, openAgent } from '../helpers/app';

// keyboard focus rules (web/src/focus.ts): mouse-and-keyboard machines only
test.describe('focus', () => {
  test.skip(({ isMobile }) => !!isMobile, 'touch devices are left alone');

  const active = (page: import('@playwright/test').Page) =>
    page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return '';
      if (el.closest('.composer') && el.tagName === 'TEXTAREA') return 'composer';
      if (el.classList.contains('blocked-card')) return 'card';
      if (el.closest('.blocked-card')) return 'card-option';
      if (el.closest('.sidebar')) return 'sidebar';
      return el.tagName.toLowerCase();
    });

  test('opening a chat focuses the composer; clicking another chat does too', async ({ page }) => {
    await openAgent(page, 'w1:p1');
    await expect.poll(() => active(page)).toBe('composer');
    await page.locator('.sidebar .session').nth(1).click();
    await expect.poll(() => active(page)).toMatch(/composer|card/);
  });

  test('typing with focus elsewhere lands in the composer', async ({ page }) => {
    await openAgent(page, 'w1:p1');
    await expect.poll(() => active(page)).toBe('composer');
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.keyboard.type('hello');
    await expect(page.locator('.composer textarea')).toHaveValue('hello');
  });

  test('a blocked chat focuses the card, and its digit answers', async ({ page }) => {
    await openAgent(page, 'w2:p1');
    await expect(page.getByText(/wants to run/i)).toBeVisible();
    await expect.poll(() => active(page)).toBe('card');
    await page.keyboard.press('1');
    await expect.poll(async () => (await mockLog()).answers.length).toBeGreaterThan(0);
  });

  test('a card does not take focus from a half-typed prompt', async ({ page }) => {
    await openAgent(page, 'w2:p1');
    await expect.poll(() => active(page)).toBe('card');
    await page.keyboard.type('wait');   // letters go to the composer
    await expect(page.locator('.composer textarea')).toHaveValue('wait');
    await page.locator('.bar').first().click({ position: { x: 5, y: 5 } }).catch(() => {});
    await expect.poll(() => active(page)).toBe('composer');
    await page.keyboard.type(' 1');
    expect((await mockLog()).answers.length).toBe(0);
  });

  test('Tab steps between regions, not through every control', async ({ page }) => {
    await openAgent(page, 'w1:p1');
    await expect.poll(() => active(page)).toBe('composer');
    await page.keyboard.press('Tab');
    expect(await active(page)).toBe('sidebar');
    await page.keyboard.press('ArrowDown');
    expect(await active(page)).toBe('sidebar');
    await page.keyboard.press('Tab');
    expect(await active(page)).toBe('composer');
  });
});
