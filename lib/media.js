// Pictures that live INSIDE a session file.
//
// pi writes an image a tool returned (an MCP `look`, a read of a png) or the
// user pasted as base64 in the jsonl record itself, and its TUI paints it
// inline. Nothing on disk to point the viewer at — so a translator hands the
// bytes over as a transient `media: [{ name, mime, data }]` on the event, and
// readEvents trades that here for `images: [path]`: one folder per session,
// names that sort in transcript order, so the file viewer pages through a
// session's pictures the way it pages through any folder.
//
// The folder is a cache of what the session file already holds: anything
// swept is written again the next time that transcript is parsed.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DEMO } from './demo.js';

// A demo instance gets its own folder: the jail has to allow this dir, and
// the real instance's pictures must not be sitting in it.
export const MEDIA_DIR = process.env.HERDR_WEB_MEDIA_DIR
  || path.join(os.tmpdir(), 'herdr-web', DEMO ? 'media-demo' : 'media');

// raster only: an svg out of a tool result is a document, not a picture
const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };
const MAX_B64 = 28_000_000; // ~20 MB decoded, the upload cap

const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 120);

/** the folder a session file's pictures land in */
export function mediaDirFor(file) {
  return path.join(MEDIA_DIR, safe(path.basename(file).replace(/\.jsonl?$/, '')) || 'session');
}

/**
 * Replace every event's `media` with `images` (absolute paths), writing the
 * files that aren't there yet. Mutates the events it is given; the base64
 * never outlives this call, so the parsed-events cache stays small.
 */
export async function materializeMedia(file, events) {
  let dir = null;
  for (const ev of events) {
    if (!ev || !Array.isArray(ev.media)) continue;
    const media = ev.media;
    delete ev.media;
    const images = [];
    for (const m of media) {
      const ext = EXT[m?.mime];
      if (!ext || typeof m.data !== 'string' || !m.data || m.data.length > MAX_B64 || !safe(m.name)) continue;
      if (!dir) {
        dir = mediaDirFor(file);
        try { await fsp.mkdir(dir, { recursive: true, mode: 0o700 }); } catch { return; }
      }
      const target = path.join(dir, safe(m.name) + ext);
      try {
        await fsp.access(target);
      } catch {
        // tmp + rename: the stream and a transcript load can parse the same
        // record at once, and neither may serve a half-written file
        const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
        try {
          await fsp.writeFile(tmp, Buffer.from(m.data, 'base64'), { mode: 0o600 });
          await fsp.rename(tmp, target);
        } catch {
          await fsp.unlink(tmp).catch(() => {});
          continue; // disk full, read-only tmp: the transcript still loads
        }
      }
      images.push(target);
    }
    if (images.length) ev.images = images;
  }
}

/** Drop session folders nothing was added to for `ttlMs`. True when any went
 *  (the caller forgets its parsed events, so they are extracted again). */
export async function sweepMedia(ttlMs = 7 * 24 * 60 * 60 * 1000) {
  let names;
  try { names = await fsp.readdir(MEDIA_DIR); } catch { return false; }
  const cutoff = Date.now() - ttlMs;
  let swept = false;
  for (const name of names) {
    const dir = path.join(MEDIA_DIR, name);
    try {
      if ((await fsp.stat(dir)).mtimeMs >= cutoff) continue;
      await fsp.rm(dir, { recursive: true, force: true });
      swept = true;
    } catch { /* raced another instance or vanished — fine */ }
  }
  return swept;
}
