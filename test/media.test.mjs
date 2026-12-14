// Pictures a session record carries inline (pi) → files the viewer can open.
// Record shapes are from a pi 1.3 session of 2026-12-14: an MCP tool result
// interleaving "picture N: name" text blocks with base64 image blocks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// before the import: the dir is fixed at module load
const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'hw-media-'));
process.env.HERDR_WEB_MEDIA_DIR = root;
const { adapterFor, readEvents, readEventsCached } = await import('../lib/adapters.js');
const { MEDIA_DIR, mediaDirFor, materializeMedia, sweepMedia } = await import('../lib/media.js');
test.after(() => fsp.rm(root, { recursive: true, force: true }));

const pi = adapterFor('pi');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const look = (id, ts, n) => ({
  type: 'message',
  id,
  timestamp: ts,
  message: {
    role: 'toolResult',
    toolCallId: `tc-${id}`,
    toolName: 'mcp__desk__look',
    content: Array.from({ length: n }, (_, i) => [
      { type: 'text', text: `picture ${i + 1}: s${i}.png` },
      { type: 'image', data: PNG, mimeType: 'image/png' },
    ]).flat(),
    isError: false,
  },
});

test('pi translate: image blocks ride along as transient media, text keeps a placeholder', () => {
  const [r] = pi.translate(look('4a987962', '2026-12-14T00:44:20.450Z', 2));
  assert.equal(r.kind, 'tool_result');
  assert.equal(r.text, 'picture 1: s0.png\n[image]\npicture 2: s1.png\n[image]');
  assert.deepEqual(r.media.map((m) => [m.name, m.mime]), [
    ['20261214-004420-4a987962-1', 'image/png'],
    ['20261214-004420-4a987962-2', 'image/png'],
  ]);
  // a pasted picture in a prompt
  const [u] = pi.translate({
    type: 'message', id: 'u1', timestamp: '2026-12-14T00:40:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'like this' }, { type: 'image', data: PNG, mimeType: 'image/png' }] },
  });
  assert.equal(u.media.length, 1);
  // no pictures, no field
  const [plain] = pi.translate({
    type: 'message', id: 'p', timestamp: '2026-12-14T00:40:00.000Z',
    message: { role: 'toolResult', toolCallId: 'x', content: [{ type: 'text', text: 'ok' }] },
  });
  assert.equal('media' in plain, false);
});

// claude: a Read of a picture comes back as a base64 block in the tool_result
// (record shape from a 2.1.346 session); a paste rides beside the prompt text
test('claude translate: Read-of-an-image results and pasted pictures carry media', () => {
  const claude = adapterFor('claude');
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
  const [r] = claude.translate({
    type: 'user', uuid: '0c5e9d1a-7f43-4d0e-9a51-1b2c3d4e5f60', timestamp: '2026-12-13T22:10:05.120Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [img] }] },
  });
  assert.equal(r.kind, 'tool_result');
  assert.match(r.text, /^\[image image\/png, 1 KB\]$/);
  assert.deepEqual(r.media.map((m) => [m.name, m.mime]), [['20261213-221005-0c5e9d1a-1', 'image/png']]);
  // text-only results, and url-sourced images, have nothing to write out
  const [plain] = claude.translate({
    type: 'user', uuid: 'u2', timestamp: '2026-12-13T22:10:06.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: 'ok' }, { type: 'image', source: { type: 'url', url: 'https://x/y.png' } }] }] },
  });
  assert.equal('media' in plain, false);
  // a paste: the picture goes with the prompt's bubble, numbered across the record
  const [said] = claude.translate({
    type: 'user', uuid: 'abcdef0123', timestamp: '2026-12-13T22:11:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'what is this [Image #1]' }, img, img] },
  });
  assert.equal(said.kind, 'user');
  assert.deepEqual(said.media.map((m) => m.name), ['20261213-221100-abcdef01-1', '20261213-221100-abcdef01-2']);
  // injected (isMeta) and sidechain records stay out
  assert.deepEqual(claude.translate({ type: 'user', isMeta: true, uuid: 'm', timestamp: 't', message: { content: [{ type: 'text', text: '[Image: original 10x10]' }, img] } }), []);
  assert.deepEqual(claude.translate({ type: 'user', isSidechain: true, uuid: 's', timestamp: 't', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: [img] }] } }), []);
});

test('readEvents writes the pictures out once and hands back paths, never base64', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hw-media-sess-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, '2026-12-14T00-15-48-820Z_01a271e7.jsonl');
  await fsp.writeFile(file, [look('aa', '2026-12-14T00:44:20.450Z', 1), look('bb', '2026-12-14T00:44:25.656Z', 2)].map((o) => JSON.stringify(o)).join('\n') + '\n');

  const r = await readEvents(pi, file, 0);
  const paths = r.events.flatMap((e) => e.images ?? []);
  const sess = mediaDirFor(file);
  assert.equal(sess, path.join(MEDIA_DIR, '2026-12-14T00-15-48-820Z_01a271e7'));
  assert.deepEqual(paths, [
    path.join(sess, '20261214-004420-aa-1.png'),
    path.join(sess, '20261214-004425-bb-1.png'),
    path.join(sess, '20261214-004425-bb-2.png'),
  ]);
  assert.ok(r.events.every((e) => !('media' in e)));
  assert.ok(!JSON.stringify(r.events).includes(PNG));
  assert.deepEqual(await fsp.readFile(paths[0]), Buffer.from(PNG, 'base64'));
  // name order is transcript order: the viewer pages a folder by name
  assert.deepEqual((await fsp.readdir(sess)).sort(), paths.map((p) => path.basename(p)));

  // a second parse (the stream, a reload) leaves the files alone
  const before = (await fsp.stat(paths[0])).mtimeMs;
  await readEvents(pi, file, 0);
  assert.equal((await fsp.stat(paths[0])).mtimeMs, before);

  // swept (a cache): the next full parse writes them again
  assert.equal(await sweepMedia(-1), true);
  await assert.rejects(fsp.access(paths[0]));
  const again = await readEvents(pi, file, 0);
  assert.deepEqual(again.events.flatMap((e) => e.images ?? []), paths);
  await fsp.access(paths[0]);
  assert.equal(await sweepMedia(), false); // fresh folders stay

  // and the incremental cache appends a new record's pictures like any event
  const c1 = await readEventsCached(pi, file);
  await fsp.appendFile(file, JSON.stringify(look('cc', '2026-12-14T00:48:40.967Z', 1)) + '\n');
  const c2 = await readEventsCached(pi, file);
  assert.equal(c1.events.length + 1, c2.events.length);
  assert.deepEqual(c2.events.at(-1).images, [path.join(sess, '20261214-004840-cc-1.png')]);
});

test('materializeMedia: only raster types, hostile names stay inside the session folder', async () => {
  const file = '/x/sess-evil.jsonl';
  const events = [
    { kind: 'tool_result', text: '', media: [
      { name: '../../escape', mime: 'image/png', data: PNG },
      { name: 'vector', mime: 'image/svg+xml', data: PNG },
      { name: 'empty', mime: 'image/png', data: '' },
    ] },
    { kind: 'tool_result', text: 'none survive', media: [{ name: 'x', mime: 'text/html', data: PNG }] },
  ];
  await materializeMedia(file, events);
  assert.equal(events[0].images.length, 1);
  assert.equal(path.dirname(events[0].images[0]), mediaDirFor(file));
  assert.equal('images' in events[1], false);
  assert.equal('media' in events[1], false);
});
