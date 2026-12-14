import { test, expect, type Page } from '@playwright/test';
import { mockLog, mockState, openApp } from '../helpers/app';

// w1:t1 holds two claudes. Give the tab herdr's layout for a left|right split
// and the web shows both chats; the route still names one, the active column.
const ROW = [
  { tabId: 'w1:t1', workspaceId: 'w1', number: 1, label: '1', focused: true, paneCount: 2, status: 'working',
    panes: [{ paneId: 'w1:p1', x: 0, y: 0, w: 77, h: 52 }, { paneId: 'w1:p2', x: 77, y: 0, w: 77, h: 52 }] },
  { tabId: 'w2:t1', workspaceId: 'w2', number: 1, label: '1', focused: true, paneCount: 1, status: 'blocked' },
  { tabId: 'w3:t1', workspaceId: 'w3', number: 1, label: '1', focused: true, paneCount: 1, status: 'unknown' },
];
const STACKED = [
  { ...ROW[0], panes: [{ paneId: 'w1:p1', x: 0, y: 0, w: 154, h: 26 }, { paneId: 'w1:p2', x: 0, y: 26, w: 154, h: 26 }] },
  ROW[1], ROW[2],
];

async function openRow(page: Page, hash = '/agent/w1:p1', tabs: unknown[] = ROW, storage: Record<string, string> = {}) {
  await openApp(page, { hash, storage });
  await mockState({ roster: { tabs } });
}
const MOCK = process.env.MOCK_URL || `http://127.0.0.1:${process.env.MOCK_PORT || 7684}`;
const col = (page: Page, pane: string) => page.locator(`.col[data-pane="${pane}"]`);
const activePane = (page: Page) => page.evaluate(() => document.activeElement?.closest<HTMLElement>('.col')?.dataset.pane ?? null);

test.describe('side by side', () => {
  test.describe('wide', () => {
    test.skip(({ viewport }) => !viewport || viewport.width < 721, 'wide layout only');

    test('a herdr tab with two agents in a row shows both chats, left to right', async ({ page }) => {
      await openRow(page);
      await expect(page.locator('.col')).toHaveCount(2);
      await expect(page.locator('.col').first()).toHaveAttribute('data-pane', 'w1:p1');
      await expect(col(page, 'w1:p1')).toHaveClass(/active/);
      await expect(col(page, 'w1:p2')).not.toHaveClass(/active/);
      // each has its own transcript and its own composer
      await expect(page.locator('.col .composer textarea')).toHaveCount(2);
      const a = await col(page, 'w1:p1').boundingBox();
      const b = await col(page, 'w1:p2').boundingBox();
      expect(a!.x).toBeLessThan(b!.x);
      expect(Math.abs(a!.width - b!.width)).toBeLessThan(4);
      // the strip: one joined group, numbered once, lit as a pair
      const strip = page.getByRole('tablist');
      await expect(strip.locator('.pill-group.beside .pill')).toHaveCount(2);
      await expect(strip.locator('.pill-group .pill-n')).toHaveCount(1);
      await expect(strip.getByRole('tab', { name: /fix-auth/i })).toHaveAttribute('aria-selected', 'true');
    });

    test('without layout it stays one chat at a time', async ({ page }) => {
      await openApp(page, { hash: '/agent/w1:p1' });
      await expect(page.getByRole('tablist').getByRole('tab')).toHaveCount(2);
      await expect(page.locator('.col')).toHaveCount(1);
      await expect(page.locator('.pill-group')).toHaveCount(0);
    });

    test('a top and bottom split stacks the chats', async ({ page }) => {
      await openRow(page, '/agent/w1:p1', STACKED);
      await expect(page.locator('.col')).toHaveCount(2);
      const a = (await col(page, 'w1:p1').boundingBox())!;
      const b = (await col(page, 'w1:p2').boundingBox())!;
      expect(Math.abs(a.x - b.x)).toBeLessThan(2);
      expect(Math.abs(a.width - b.width)).toBeLessThan(2);
      expect(b.y).toBeGreaterThan(a.y + a.height - 2);
      await expect(page.locator('.col-handle.h')).toHaveCount(1);
      // the lower one takes the keys when you click into it
      await col(page, 'w1:p2').locator('.composer textarea').click();
      await expect(col(page, 'w1:p2')).toHaveClass(/active/);
      await expect(page.locator('.pill-group.beside .pill')).toHaveCount(2);
    });

    test('a column split again nests: one chat beside a stack, and nothing remounts', async ({ page }) => {
      await openRow(page);
      await expect(page.locator('.col')).toHaveCount(2);
      await page.evaluate(() => document.querySelectorAll('.col').forEach((c) => ((c as HTMLElement).dataset.mark = 'kept')));
      // herdr splits the right pane down: a third agent under fix-ui
      await mockState({ roster: {
        agents: [...(await (await fetch(`${MOCK}/api/roster`)).json()).agents,
          { paneId: 'w1:p3', workspaceId: 'w1', tabId: 'w1:t1', agent: 'pi', displayAgent: 'pi', label: 'third', title: 'third', status: 'idle', cwd: '/home/armen/src/app', repoRoot: '/home/armen/src/app', focused: false, launchPending: false, stateLabels: {}, revision: 1, hasTranscript: false, sessionId: null }],
        tabs: [{ ...ROW[0], paneCount: 3, panes: [
          { paneId: 'w1:p1', x: 0, y: 0, w: 77, h: 52 },
          { paneId: 'w1:p2', x: 77, y: 0, w: 77, h: 26 },
          { paneId: 'w1:p3', x: 77, y: 26, w: 77, h: 26 },
        ] }, ROW[1], ROW[2]],
      } });
      await expect(page.locator('.col')).toHaveCount(3);
      await expect(page.locator('.col[data-mark="kept"]')).toHaveCount(2);
      const a = (await col(page, 'w1:p1').boundingBox())!;
      const b = (await col(page, 'w1:p2').boundingBox())!;
      const c = (await col(page, 'w1:p3').boundingBox())!;
      expect(Math.abs(a.height - (b.height + c.height))).toBeLessThan(3); // left is full height
      expect(Math.abs(b.x - c.x)).toBeLessThan(2);
      expect(b.x).toBeGreaterThan(a.x + a.width - 2);
      expect(c.y).toBeGreaterThan(b.y + b.height - 2);
      await expect(page.locator('.col-handle.v')).toHaveCount(1);
      await expect(page.locator('.col-handle.h')).toHaveCount(1);
      await expect(page.getByRole('tablist').locator('.pill-group .pill')).toHaveCount(3);
    });

    test('too short for a stack: one chat', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 520 });
      await openRow(page, '/agent/w1:p1', STACKED);
      await expect(page.getByRole('tablist').locator('.pill-group')).toHaveCount(1);
      await expect(page.locator('.col')).toHaveCount(1);
    });

    test('clicking into the other chat makes it the active one, and typing goes there', async ({ page }) => {
      await openRow(page);
      await expect(page.locator('.col')).toHaveCount(2);
      await expect.poll(() => activePane(page)).toBe('w1:p1');
      const before = await page.evaluate(() => history.length);
      await col(page, 'w1:p2').locator('.bar').click({ position: { x: 5, y: 5 } });
      await expect(page).toHaveURL(/#\/agent\/w1(:|%3A)p2$/);
      await expect(col(page, 'w1:p2')).toHaveClass(/active/);
      await expect.poll(() => activePane(page)).toBe('w1:p2');
      // stepping between columns is not a page of history
      expect(await page.evaluate(() => history.length)).toBe(before);
      await page.keyboard.type('to the right one');
      await expect(col(page, 'w1:p2').locator('.composer textarea')).toHaveValue('to the right one');
      await expect(col(page, 'w1:p1').locator('.composer textarea')).toHaveValue('');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await mockLog()).prompts.length).toBe(1);
      expect(JSON.stringify((await mockLog()).prompts[0])).toContain('w1:p2');
    });

    test('a draft in one column survives a trip to the other', async ({ page }) => {
      await openRow(page);
      await expect(page.locator('.col')).toHaveCount(2);
      await col(page, 'w1:p1').locator('.composer textarea').fill('half a thought');
      await col(page, 'w1:p2').locator('.composer textarea').click();
      await expect(col(page, 'w1:p2')).toHaveClass(/active/);
      await page.keyboard.type('other');
      await expect(col(page, 'w1:p1').locator('.composer textarea')).toHaveValue('half a thought');
      await expect(col(page, 'w1:p2').locator('.composer textarea')).toHaveValue('other');
    });

    test('Tab walks composer to composer, then on to the list', async ({ page }) => {
      await openRow(page);
      await expect(page.locator('.col')).toHaveCount(2);
      await expect.poll(() => activePane(page)).toBe('w1:p1');
      await page.keyboard.press('Tab');
      await expect.poll(() => activePane(page)).toBe('w1:p2');
      await expect(col(page, 'w1:p2')).toHaveClass(/active/);
      await page.keyboard.press('Tab');
      await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('.sidebar'))).toBe(true);
      await page.keyboard.press('Shift+Tab');
      await expect.poll(() => activePane(page)).toBe('w1:p2');
      await page.keyboard.press('Shift+Tab');
      await expect.poll(() => activePane(page)).toBe('w1:p1');
    });

    test('a pill moves the active column without remounting either chat', async ({ page }) => {
      await openRow(page);
      await expect(page.locator('.col')).toHaveCount(2);
      await page.evaluate(() => document.querySelectorAll('.col').forEach((c) => ((c as HTMLElement).dataset.mark = 'kept')));
      await page.getByRole('tablist').getByRole('tab', { name: /fix-ui/i }).click();
      await expect(col(page, 'w1:p2')).toHaveClass(/active/);
      await expect(page.locator('.col[data-mark="kept"]')).toHaveCount(2);
      await expect.poll(() => activePane(page)).toBe('w1:p2');
    });

    test('the switch on the strip goes back to one chat at a time, and remembers', async ({ page }) => {
      await openRow(page);
      await expect(page.locator('.col')).toHaveCount(2);
      const sw = page.getByRole('button', { name: 'side by side' });
      await expect(sw).toHaveAttribute('aria-pressed', 'true');
      await sw.click();
      await expect(page.locator('.col')).toHaveCount(1);
      await expect(page.locator('.col')).toHaveAttribute('data-pane', 'w1:p1');
      expect(await page.evaluate(() => localStorage.getItem('herdr.sideBySide'))).toBe('0');
      // still one group on the strip, and the pills flip between its chats
      await expect(page.locator('.pill-group .pill')).toHaveCount(2);
      await sw.click();
      await expect(page.locator('.col')).toHaveCount(2);
    });

    test('an open file takes the neighbour\'s room and gives it back', async ({ page }) => {
      await openRow(page, '/agent/w1:p1/file/README.md');
      await expect(page.locator('.file-viewer')).toBeVisible();
      await expect(col(page, 'w1:p1')).toBeVisible();
      await expect(col(page, 'w1:p2')).toBeHidden();
      // hidden, not gone: it is still mounted behind the viewer
      await expect(page.locator('.col')).toHaveCount(2);
      await page.goto('/#/agent/w1:p1');
      await expect(col(page, 'w1:p2')).toBeVisible();
    });

    test('a window too narrow for two columns shows one', async ({ page }) => {
      await page.setViewportSize({ width: 900, height: 800 });
      await openRow(page);
      await expect(page.getByRole('tablist').locator('.pill-group')).toHaveCount(1);
      await expect(page.locator('.col')).toHaveCount(1);
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(page.locator('.col')).toHaveCount(2);
    });

    test('the divider resizes the columns', async ({ page }) => {
      await openRow(page);
      const handle = page.locator('.col-handle');
      await expect(handle).toHaveCount(1);
      const before = (await col(page, 'w1:p1').boundingBox())!.width;
      const h = (await handle.boundingBox())!;
      await page.mouse.move(h.x + h.width / 2, h.y + 200);
      await page.mouse.down();
      await page.mouse.move(h.x + h.width / 2 + 80, h.y + 200, { steps: 4 });
      await page.mouse.up();
      const after = (await col(page, 'w1:p1').boundingBox())!.width;
      expect(after - before).toBeGreaterThan(60);
      expect(await page.evaluate(() => localStorage.getItem('herdr.cols.r(pp)'))).not.toBeNull();
      await handle.dblclick();
      await expect.poll(async () => Math.abs((await col(page, 'w1:p1').boundingBox())!.width - before)).toBeLessThan(4);
    });
  });

  test('the phone keeps one chat, whatever herdr has side by side', async ({ page, viewport }) => {
    test.skip(!viewport || viewport.width >= 721, 'phone layout only');
    await openRow(page);
    await expect(page.locator('.col')).toHaveCount(1);
    await expect(page.locator('.col .composer textarea')).toHaveCount(1);
  });
});
