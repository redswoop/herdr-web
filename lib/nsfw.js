// Sessions whose pictures stay blurred until tapped. The flag lives on the
// host, not the device: you mark a session at the desk so the phone on the
// train blurs it too. It follows the PANE forward: a pane that moves to a new
// session (/clear, /resume, a park) keeps the blur until someone turns it off
// — the safe way to be wrong here is blurred.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const STATE_DIR = process.env.HERDR_WEB_STATE
  ?? path.join(os.homedir(), '.local', 'state', 'herdr-web');
const MAX = 500;

export class NsfwStore {
  constructor(file = path.join(STATE_DIR, 'nsfw.json')) {
    this.file = file;
    this.sessions = new Map(); // sessionId -> marked at (ms)
    this.panes = new Map(); // paneId -> {sid, on}: what the pane last showed
    this.writing = Promise.resolve();
  }

  async load() {
    try {
      const j = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      for (const [id, at] of Object.entries(j?.sessions ?? {})) {
        if (typeof id === 'string' && id.length <= 200) this.sessions.set(id, Number(at) || 0);
      }
    } catch { /* never marked anything */ }
    return this;
  }

  save() {
    // newest MAX: sessions are never unmarked by dying, only by growing old
    const keep = [...this.sessions].sort((a, b) => b[1] - a[1]).slice(0, MAX);
    this.sessions = new Map(keep);
    const body = JSON.stringify({ sessions: Object.fromEntries(keep) }, null, 2);
    this.writing = this.writing.then(async () => {
      await fsp.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, body, { mode: 0o600 });
      await fsp.rename(tmp, this.file);
    }).catch(() => {});
    return this.writing;
  }

  /** the roster's answer for a pane, given the session it is on now (null
   *  while a fresh one has no file yet) and the one it was parked from */
  paneFlag(paneId, sid, from = null) {
    const prev = this.panes.get(paneId);
    if (!sid) return !!prev?.on;
    let on = this.sessions.has(sid) || (!!from && this.sessions.has(from));
    if (!on && prev?.on && prev.sid !== sid) {
      this.sessions.set(sid, Date.now());
      void this.save();
      on = true;
    }
    this.panes.set(paneId, { sid, on });
    return on;
  }

  set(paneId, sid, from, on) {
    for (const id of [sid, from]) {
      if (!id) continue;
      if (on) this.sessions.set(id, Date.now());
      else this.sessions.delete(id);
    }
    this.panes.set(paneId, { sid: sid ?? null, on: !!on });
    return this.save();
  }

  forgetPane(paneId) {
    this.panes.delete(paneId);
  }
}
