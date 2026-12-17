import { test, expect, type Page } from '@playwright/test';
import { mockLog, mockState, openAgent } from '../helpers/app';

const send = (files: string[]) => [
  { kind: 'tool_use', name: 'SendUserFile', id: 'suf1', text: '', input: { files, caption: 'renders', status: 'normal' }, ts: '2024-06-01T12:00:05.000Z' },
  { kind: 'tool_result', id: 'suf1', text: `${files.length} files delivered to user.`, ts: '2024-06-01T12:00:06.000Z' },
];

async function seeded(page: Page) {
  await openAgent(page, 'w1:p1');
  await mockState({ appendEvents: { 'w1:p1': send(['/tmp/sp/a.png', '/tmp/sp/b.png']) } });
  await page.reload();
  await expect(page.locator('.sent-thumb img')).toHaveCount(2);
}

const blurOf = (page: Page, sel: string) =>
  page.locator(sel).first().evaluate((el) => getComputedStyle(el).filter);

async function turnOn(page: Page) {
  await page.locator('.session-chip').click();
  await page.locator('.veil-row').click();
  await expect(page.locator('.view.nsfw')).toBeVisible();
}

test.describe('NSFW mode', () => {
  test('off by default: pictures are clear', async ({ page }) => {
    await seeded(page);
    expect(await blurOf(page, '.sent-thumb img')).toBe('none');
    await expect(page.locator('.status-line .veil-on')).toHaveCount(0);
  });

  test('on: thumbs blur; first click reveals one, second opens it clear', async ({ page }) => {
    await seeded(page);
    await turnOn(page);
    expect((await mockLog()).manage.at(-1)).toMatchObject({ op: 'nsfw', paneId: 'w1:p1', on: true });
    const thumbs = page.locator('.sent-thumb img');
    expect(await blurOf(page, '.sent-thumb img')).toContain('blur');

    await thumbs.first().click();
    // the reveal ate the click: no viewer yet, and only this picture is clear
    await expect(page.locator('.file-viewer')).toHaveCount(0);
    await expect(thumbs.first()).toHaveClass(/unveiled/);
    await expect(thumbs.nth(1)).not.toHaveClass(/unveiled/);
    expect(await thumbs.nth(1).evaluate((el) => getComputedStyle(el).filter)).toContain('blur');

    await thumbs.first().click();
    const img = page.locator('.file-viewer .file-img');
    await expect(img).toBeVisible();
    // revealed in the transcript → already clear in the viewer
    await expect(img).toHaveClass(/unveiled/);
  });

  test('a picture opened without a reveal is blurred in the viewer, and one click clears it', async ({ page }) => {
    await seeded(page);
    await turnOn(page);
    await page.locator('.sent-thumb').nth(1).focus();
    // keyboard: Enter reveals, Enter again opens — so go round it via the hash
    await page.evaluate(() => { location.hash = '#/agent/w1%3Ap1/file/' + encodeURIComponent('/tmp/sp/c.png'); });
    const img = page.locator('.file-viewer .file-img');
    await expect(img).toBeVisible();
    await expect(img).not.toHaveClass(/unveiled/);
    expect(await img.evaluate((el) => getComputedStyle(el).filter)).toContain('blur');
    await img.click();
    await expect(img).toHaveClass(/unveiled/);
    await expect(page.locator('.lightbox')).toHaveCount(0); // the click did not also zoom
  });

  test('sticky: survives a reload with no flash window, and turns off again', async ({ page }) => {
    await seeded(page);
    await turnOn(page);
    await expect(page.locator('.bar .veil-on').first()).toBeVisible();
    await page.reload();
    await expect(page.locator('.sent-thumb img')).toHaveCount(2);
    await expect(page.locator('.view.nsfw')).toBeVisible();
    await expect(page.locator('.sent-thumb img').first()).not.toHaveClass(/unveiled/);

    await page.locator('.session-chip').click();
    await page.locator('.veil-row').click();
    await expect(page.locator('.view.nsfw')).toHaveCount(0);
    expect(await blurOf(page, '.sent-thumb img')).toBe('none');
  });

  test('putting one back: Alt+click, the corner button, and the viewer bar', async ({ page }, info) => {
    await seeded(page);
    await turnOn(page);
    const first = page.locator('.sent-thumb img').first();

    await first.click();
    await expect(first).toHaveClass(/unveiled/);
    await first.click({ modifiers: ['Alt'] });
    await expect(first).not.toHaveClass(/unveiled/);
    await expect(page.locator('.file-viewer')).toHaveCount(0); // Alt+click did not open it

    if (info.project.name === 'wide') {
      // under the cyber skin, whose `body > *` rule once made the button
      // position:relative: in flow (a page-tall scrollbar) and under the lightbox
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'cyber'));
      await first.click();
      await first.hover();
      await expect(page.locator('.veil-btn')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBe(0);
      await page.locator('.veil-btn').click();
      await expect(first).not.toHaveClass(/unveiled/);
      await expect(page.locator('.veil-btn')).toBeHidden();
    }

    await first.click();
    await first.click(); // open it, clear
    const img = page.locator('.file-viewer .file-img');
    await expect(img).toHaveClass(/unveiled/);
    await page.locator('.file-bar .veil-again').click();
    await expect(img).not.toHaveClass(/unveiled/);
    // one file, everywhere: the thumb it came from (still mounted beside a docked viewer) too
    if (info.project.name === 'wide') await expect(first).not.toHaveClass(/unveiled/);
  });

  test('turning it on re-blurs what was revealed', async ({ page }) => {
    await seeded(page);
    await turnOn(page);
    const first = page.locator('.sent-thumb img').first();
    await first.click();
    await expect(first).toHaveClass(/unveiled/);
    await page.locator('.session-chip').click();
    await page.locator('.veil-row').click();
    await expect(page.locator('.view.nsfw')).toHaveCount(0);
    await turnOn(page);
    await expect(first).not.toHaveClass(/unveiled/);
  });
});
