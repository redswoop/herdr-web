// Demo jail: HERDR_WEB_DEMO_ROOTS=dir:dir:… turns this server into a
// clean-room instance for showing to other people. An ALLOWLIST, so it fails
// closed: anything whose path is not under a root does not exist — agents,
// transcripts, the file viewer, the launcher index, resume history. A new
// workspace opened mid-demo is invisible until its root is listed.
//
// Unset → everything here is a no-op and the server behaves as always.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const untilde = (p) => p.replace(/^~(?=\/|$)/, os.homedir());

// realpath, so a symlink inside a root can't lead out of it. A path that
// doesn't exist yet resolves through its nearest existing ancestor.
function real(p) {
  let cur = path.resolve(untilde(p));
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...tail); } catch {}
    const up = path.dirname(cur);
    if (up === cur) return path.join(cur, ...tail);
    tail.unshift(path.basename(cur));
    cur = up;
  }
}

export const DEMO_ROOTS = (process.env.HERDR_WEB_DEMO_ROOTS ?? '')
  .split(':').map((s) => s.trim()).filter(Boolean).map(real);

export const DEMO = DEMO_ROOTS.length > 0;

// Probes a demo deck may run (HERDR_WEB_DEMO_PROBES=a,b to change). The rest
// read host-global state (gaffer board, service list, downloads) no path
// allowlist can vet.
export const DEMO_PROBES = new Set(
  (process.env.HERDR_WEB_DEMO_PROBES ?? 'sys,disk,gpu,herd').split(',').map((s) => s.trim()).filter(Boolean),
);

// Names that stay shut even inside a root: untracked local notes and agent
// config are the usual home of private context in an otherwise public repo.
export const DEMO_HIDE = new Set(
  (process.env.HERDR_WEB_DEMO_HIDE ?? 'CLAUDE.local.md:.claude:.env:.env.local').split(':').map((s) => s.trim()).filter(Boolean),
);

const extra = new Set(); // server-owned dirs (uploads) that stay reachable
export function demoAllowDir(dir) { extra.add(real(dir)); }

/** True when the jail is off, or `p` is one of the roots or inside one. */
export function demoAllowed(p) {
  if (!DEMO) return true;
  if (!p || typeof p !== 'string') return false;
  const r = real(p);
  for (const root of extra) {
    if (r === root || r.startsWith(root + path.sep)) return true;
  }
  for (const root of DEMO_ROOTS) {
    if (r === root) return true;
    if (r.startsWith(root + path.sep)) return !r.slice(root.length + 1).split(path.sep).some((seg) => DEMO_HIDE.has(seg));
  }
  return false;
}
