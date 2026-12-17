import { test, expect, type Page } from '@playwright/test';
import { mockState, openAgent } from '../helpers/app';

// a picture opened off its thumbnail pages through the CHAT's pictures (in
// reading order, across cards), not through the file's folder

async function seeded(page: Page, events: unknown[]) {
  await openAgent(page, 'w1:p1');
  await mockState({ appendEvents: { 'w1:p1': events } });
  await page.reload();
}

const send = (id: string, files: string[], caption: string, sec: number) => [
  {
    kind: 'tool_use',
    name: 'SendUserFile',
    id,
    text: '',
    input: { files, caption, status: 'normal' },
    ts: `2024-06-01T12:00:${String(sec).padStart(2, '0')}.000Z`,
  },
  { kind: 'tool_result', id, text: 'delivered', ts: `2024-06-01T12:00:${String(sec + 1).padStart(2, '0')}.000Z` },
];

const events = [
  { kind: 'user', text: 'render the gallery', ts: '2024-06-01T12:00:01.000Z' },
  ...send('s1', ['/srv/gallery/a.png', '/tmp/sp/notes.csv', '/tmp/sp/one.png'], 'first pass', 5),
  { kind: 'user', text: 'now the wide crop', ts: '2024-06-01T12:00:10.000Z' },
  { kind: 'assistant', text: 'Here is the wide crop.\nMore detail below.', ts: '2024-06-01T12:00:12.000Z' },
  ...send('s2', ['/tmp/sp/two.png'], '', 14),
];

test('a thumbnail opens the viewer on the chat’s pictures; arrows walk them', async ({ page }) => {
  await seeded(page, events);
  const thumbs = page.locator('.sent-thumb');
  await expect(thumbs).toHaveCount(3);
  await thumbs.nth(1).click();
  const viewer = page.locator('.file-viewer').first();
  const path = viewer.locator('.file-path');
  await expect(path).toHaveValue('/tmp/sp/one.png');
  await expect(viewer.locator('.media-count')).toHaveText(/2 \/ 3/);
  await expect(viewer.locator('.media-scope')).toHaveText(/chat/);
  await expect(thumbs.nth(1)).toHaveClass(/cur/);

  // across the card boundary, into the next turn
  await page.keyboard.press('ArrowRight');
  await expect(path).toHaveValue('/tmp/sp/two.png');
  await expect(viewer.locator('.media-count')).toHaveText(/3 \/ 3/);
  await expect(thumbs.nth(2)).toHaveClass(/cur/);
  await expect(thumbs.nth(1)).not.toHaveClass(/cur/);
  await expect(viewer.getByRole('button', { name: 'next' })).toBeDisabled();

  // full window: what the chat was doing rides along
  await viewer.getByRole('button', { name: 'full window' }).click();
  const lb = page.getByRole('dialog', { name: 'full window' });
  await expect(lb.locator('.ctx-prompt')).toHaveText('› now the wide crop');
  await expect(lb.locator('.ctx-note')).toHaveText('Here is the wide crop.');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(lb.locator('.lb-name')).toHaveText('a.png · 1 / 3');
  await expect(lb.locator('.ctx-prompt')).toHaveText('› render the gallery');
  await expect(lb.locator('.ctx-note')).toHaveText('first pass');
  await lb.locator('.media-ctx').click(); // "show it in the chat"
  await expect(lb).toBeHidden();
  await expect(thumbs.nth(0)).toHaveClass(/cur/);

  // the same picture also has a folder: the scope flips, and back
  await viewer.locator('.media-scope').click();
  await expect(viewer.locator('.media-scope')).toHaveText(/folder/);
  await expect(viewer.locator('.media-count')).toHaveText(/1 \/ 3/);
  await expect(page.locator('.sent-thumb.cur')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(path).toHaveValue('/srv/gallery/b.jpg'); // the folder's next, not the chat's
  await expect(viewer.locator('.media-scope')).toHaveCount(0); // b.jpg was never in the chat

  // steps replaced the route: one back closes the viewer, and the mark goes
  await page.goBack();
  await expect(page.locator('.file-viewer')).toHaveCount(0);
  await expect(page.locator('.sent-thumb.cur')).toHaveCount(0);
});
