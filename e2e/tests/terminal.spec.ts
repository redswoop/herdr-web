import { test, expect, type Page } from '@playwright/test';
import { mockLog, mockState, openApp } from '../helpers/app';

// A pane as its terminal: the mock's /api/term/<pane> is a fake program that
// echoes; what matters here is the client: split, attach, keys, the HTML/TUI
// switch and its automatic half, and who holds the terminal.
const col = (page: Page, pane: string) => page.locator(`.col[data-pane="${pane}"]`);
const term = (page: Page, pane: string) => col(page, pane).locator('.term-screen');
const termOps = async (pane: string, op: string) => (await mockLog()).term.filter((t) => t.paneId === pane && t.op === op);
const typed = async (pane: string) => (await termOps(pane, 'input')).map((t) => t.text).join('');
const hashPane = (page: Page) => page.evaluate(() => decodeURIComponent(location.hash.split('/')[2] ?? ''));

async function split(page: Page, from = 'w3:p1', label = 'split right') {
  await openApp(page, { hash: `/agent/${from}` });
  await col(page, from).getByRole('button', { name: label }).click();
  const made = 'w3:p91';
  await expect(term(page, made)).toHaveAttribute('data-phase', 'open');
  return made;
}

test.describe('terminals', () => {
  test('phone: the pane tools stay away', async ({ page, viewport }) => {
    test.skip(!viewport || viewport.width >= 721, 'phone only');
    await openApp(page, { hash: '/agent/w1:p1' });
    await expect(page.locator('.view .bar').first()).toBeVisible();
    await expect(page.locator('.pane-tools')).toBeHidden();
  });

  test.describe('wide', () => {
    test.skip(({ viewport }) => !viewport || viewport.width < 721, 'wide layout only');

    test('split right: a terminal beside the chat, attached at its own size, with the keyboard', async ({ page }) => {
      const made = await split(page);
      await expect(page.locator('.col')).toHaveCount(2);
      expect(await hashPane(page)).toBe(made);
      const a = (await col(page, 'w3:p1').boundingBox())!;
      const b = (await col(page, made).boundingBox())!;
      expect(a.x).toBeLessThan(b.x);
      expect((await mockLog()).manage).toContainEqual({ paneId: 'w3:p1', action: 'split', direction: 'right' });
      // attached once, no takeover, at a size measured from the element
      const attaches = await termOps(made, 'attach');
      expect(attaches).toHaveLength(1);
      expect(attaches[0].takeover).toBe(false);
      const [cols, rows] = String((attaches[0] as { size?: string }).size).split('x').map(Number);
      expect(cols).toBeGreaterThan(30);
      expect(rows).toBeGreaterThan(10);
      // the keys go to the program, raw
      await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('.col.active .term-screen'))).toBe(true);
      await page.keyboard.type('ls -la');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Control+c');
      await page.keyboard.press('Shift+Enter');
      await expect.poll(() => typed(made)).toBe('ls -la\r\x03\x1b\r');
      // its pill sits in the same group on the strip, marked as a terminal
      const strip = page.getByRole('tablist');
      await expect(strip.locator('.pill-group .pill')).toHaveCount(2);
      await expect(strip.locator('.pill.is-term')).toHaveAttribute('aria-selected', 'true');
    });

    test('split down stacks it under the chat', async ({ page }) => {
      const made = await split(page, 'w3:p1', 'split down');
      const a = (await col(page, 'w3:p1').boundingBox())!;
      const b = (await col(page, made).boundingBox())!;
      expect(Math.abs(a.x - b.x)).toBeLessThan(2);
      expect(a.y).toBeLessThan(b.y);
    });

    test('the mouse stays the page\'s: the wheel asks for scrollback, a click types nothing', async ({ page }) => {
      const made = await split(page);
      const box = (await term(page, made).boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -300);
      await expect.poll(async () => (await termOps(made, 'wheel')).reduce((n, t) => n + (t.n ?? 0), 0)).toBeGreaterThan(3);
      // the mock asked for mouse reports like herdr does; none may come back
      await page.mouse.click(box.x + 80, box.y + 60);
      await page.waitForTimeout(150);
      expect(await typed(made)).toBe('');
    });

    test('Ctrl+Shift+arrows step out of the terminal to the next pane and back', async ({ page }) => {
      const made = await split(page);
      await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('.col.active .term-screen'))).toBe(true);
      await page.keyboard.press('Control+Shift+ArrowLeft');
      await expect.poll(() => hashPane(page)).toBe('w3:p1');
      await expect(col(page, 'w3:p1').locator('.composer textarea')).toBeFocused();
      expect(await typed(made)).toBe('');
    });

    test('an agent pane has both faces: HTML | TUI', async ({ page }) => {
      await openApp(page, { hash: '/agent/w1:p1' });
      const c = col(page, 'w1:p1');
      const seg = c.getByRole('group', { name: /how this pane is shown/ });
      await expect(seg.getByRole('button', { name: 'HTML' })).toHaveAttribute('aria-pressed', 'true');
      await expect(c.locator('.composer textarea')).toBeVisible();
      await seg.getByRole('button', { name: 'TUI' }).click();
      await expect(term(page, 'w1:p1')).toHaveAttribute('data-phase', 'open');
      await expect(c.locator('.composer')).toHaveCount(0);
      // an agent's terminal has no close of its own (the strip closes agents)
      await expect(c.getByRole('button', { name: 'close terminal' })).toHaveCount(0);
      // the pick survives a reload of the page
      await page.reload();
      await expect(term(page, 'w1:p1')).toHaveAttribute('data-phase', 'open');
      await c.getByRole('group', { name: /how this pane is shown/ }).getByRole('button', { name: 'HTML' }).click();
      await expect(c.locator('.composer textarea')).toBeVisible();
      await expect.poll(async () => (await termOps('w1:p1', 'detach')).length).toBeGreaterThan(0);
    });

    test('an agent started in a web terminal turns into its chat once it is up', async ({ page }) => {
      const made = await split(page);
      const state = (await (await page.request.get('/api/roster')).json()) as { agents: Record<string, unknown>[]; terminals: Record<string, unknown>[] };
      const asAgent = (status: string) => ({
        ...state.agents.find((a) => a.paneId === 'w3:p1'),
        paneId: made, label: null, title: 'Claude Code', status, hasTranscript: false, chat: true, sessionId: null,
      });
      // claude is coming up (its trust prompt is a TUI thing): still the terminal, now with the switch
      await mockState({ roster: { agents: [...state.agents, asAgent('unknown')], terminals: [] } });
      const c = col(page, made);
      await expect(c.getByRole('group', { name: /how this pane is shown/ }).getByRole('button', { name: 'TUI' })).toHaveAttribute('aria-pressed', 'true');
      await expect(term(page, made)).toHaveAttribute('data-phase', 'open');
      // up and waiting: the chat, with the keyboard in its composer
      await mockState({ roster: { agents: [...state.agents, asAgent('idle')], terminals: [] } });
      await expect(c.locator('.composer textarea')).toBeFocused();
      await expect(c.locator('.term-screen')).toHaveCount(0);
      // the agent ends: a terminal again
      await mockState({ roster: { agents: state.agents, terminals: state.terminals } });
      await expect(term(page, made)).toHaveAttribute('data-phase', 'open');
    });

    test('an agent kind the web cannot chat with stays a terminal', async ({ page }) => {
      await openApp(page, { hash: '/agent/w3:p1' });
      const state = (await (await page.request.get('/api/roster')).json()) as { agents: Record<string, unknown>[] };
      await mockState({ roster: { agents: state.agents.map((a) => (a.paneId === 'w3:p1' ? { ...a, agent: 'aider', chat: false } : a)) } });
      await expect(term(page, 'w3:p1')).toHaveAttribute('data-phase', 'open');
      await expect(col(page, 'w3:p1').locator('.view-seg')).toHaveCount(0);
    });

    test('one holder at a time: a held terminal asks before taking, and says when it was taken', async ({ page }) => {
      await openApp(page, { hash: '/agent/w1:p1' });
      await mockState({ termBusy: ['w1:p1'] });
      const c = col(page, 'w1:p1');
      await c.getByRole('button', { name: 'TUI' }).click();
      const t = term(page, 'w1:p1');
      await expect(t).toHaveAttribute('data-phase', 'busy');
      // it tried twice (our own old socket may have been letting go), never with takeover
      expect((await termOps('w1:p1', 'attach')).every((a) => a.takeover === false)).toBe(true);
      await t.getByRole('button', { name: 'use it here' }).click();
      await expect(t).toHaveAttribute('data-phase', 'open');
      expect((await termOps('w1:p1', 'attach')).at(-1)!.takeover).toBe(true);
      // displaced by another window: no tug of war, a button
      const before = (await termOps('w1:p1', 'attach')).length;
      await mockState({ termEnd: { 'w1:p1': 'taken' } });
      await expect(t).toHaveAttribute('data-phase', 'taken');
      await page.waitForTimeout(1200);
      expect((await termOps('w1:p1', 'attach')).length).toBe(before);
      await t.getByRole('button', { name: 'take it back' }).click();
      await expect(t).toHaveAttribute('data-phase', 'open');
    });

    test('closing a terminal: × asks, closes the pane, and the chat beside it takes over', async ({ page }) => {
      const made = await split(page);
      page.once('dialog', (d) => d.accept());
      await col(page, made).getByRole('button', { name: 'close terminal' }).click();
      await expect(col(page, made)).toHaveCount(0);
      await expect.poll(() => hashPane(page)).toBe('w3:p1');
      expect((await mockLog()).manage).toContainEqual({ paneId: made, action: 'close' });
      await expect(page.locator('.pill.is-term')).toHaveCount(0);
    });

    test('the program exits: the pane goes, the chat beside it takes over', async ({ page }) => {
      const made = await split(page);
      const state = (await (await page.request.get('/api/roster')).json()) as { tabs: Record<string, unknown>[] };
      await mockState({ termEnd: { [made]: 'exited' }, roster: { terminals: [], tabs: state.tabs.map((t) => (t.tabId === 'w3:t1' ? { ...t, panes: undefined } : t)) } });
      await expect.poll(() => hashPane(page)).toBe('w3:p1');
      await expect(col(page, made)).toHaveCount(0);
    });
  });
});
