import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NsfwStore } from '../lib/nsfw.js';

const tmp = async () => path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'nsfw-')), 'nsfw.json');

test('a marked session stays marked across a restart', async () => {
  const file = await tmp();
  const a = new NsfwStore(file);
  assert.equal(a.paneFlag('w1:p1', 's1'), false);
  await a.set('w1:p1', 's1', null, true);
  assert.equal(a.paneFlag('w1:p1', 's1'), true);
  const b = await new NsfwStore(file).load();
  assert.equal(b.paneFlag('w9:p9', 's1'), true); // by session, whatever pane shows it
  assert.equal(b.paneFlag('w9:p8', 's2'), false);
});

test('the pane carries the blur to its next session (/clear, /resume)', async () => {
  const s = new NsfwStore(await tmp());
  await s.set('w1:p1', 's1', null, true);
  assert.equal(s.paneFlag('w1:p1', 's1'), true);
  assert.equal(s.paneFlag('w1:p1', null), true); // fresh session, no file yet
  assert.equal(s.paneFlag('w1:p1', 's2'), true); // …and the one that appears
  await s.writing;
  assert.equal(s.sessions.has('s2'), true);
  // turned off on s2: stays off, s1 is not consulted again
  await s.set('w1:p1', 's2', null, false);
  assert.equal(s.paneFlag('w1:p1', 's2'), false);
  assert.equal(s.paneFlag('w1:p1', 's3'), false);
});

test('a parked claude keeps the flag of the session it was parked from; off clears both', async () => {
  const s = new NsfwStore(await tmp());
  await s.set('w1:p1', 's1', null, true);
  assert.equal(s.paneFlag('w2:p1', 's1b', 's1'), true);
  await s.set('w2:p1', 's1b', 's1', false);
  assert.equal(s.paneFlag('w2:p1', 's1b', 's1'), false);
});

test('marking a pane with no session yet lands on the session that appears', async () => {
  const s = new NsfwStore(await tmp());
  await s.set('w1:p1', null, null, true);
  assert.equal(s.paneFlag('w1:p1', null), true);
  assert.equal(s.paneFlag('w1:p1', 's1'), true);
  s.forgetPane('w1:p1');
  assert.equal(s.paneFlag('w1:p1', 's7'), false); // a closed pane's id reused: clean
  assert.equal(s.paneFlag('w3:p1', 's1'), true);
});
