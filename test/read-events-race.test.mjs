import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { adapterFor, readEventsCached } from '../lib/adapters.js';

test('readEventsCached: overlapping calls on a grown file do not duplicate events', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rec-'));
  const file = path.join(dir, 's.jsonl');
  const line = (t) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: t }, uuid: t, timestamp: new Date().toISOString() })}\n`;
  await fs.writeFile(file, line('one'));
  const adapter = adapterFor('claude');
  const first = await readEventsCached(adapter, file);
  await fs.appendFile(file, line('two'));
  const [a, b] = await Promise.all([readEventsCached(adapter, file), readEventsCached(adapter, file)]);
  assert.equal(a.events.length, first.events.length + 1);
  assert.equal(b.events.length, a.events.length);
});
