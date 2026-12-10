// Bambu printers: the print you walked away from, as a job row with a bar,
// an ETA, and a ✋ the moment it pauses. Each printer runs its own MQTT
// broker (TLS :8883, user bblp, password = LAN access code); we hold one
// client per printer, keep a merged shadow of its `print` report, and
// run() just serialises the shadow. H2-series send a full report every
// second; P1/A1 send diffs after the first pushall, so we pushall on a
// timer and merge.
//
// A printer is its serial, not its address: DHCP moves them. Before every
// connect we ask the host for its TLS cert (CN = serial); if the printer is
// not there (gone, or the address now belongs to something else) we sweep the
// LAN for :8883 and take whichever host presents that serial. So the access
// code only ever goes to the printer it belongs to, and `ip` in the config is
// a first guess. The last address that worked is kept in
// <state>/bambu-hosts.json.
//
// Config (signals.json → "bambu"): { printers: [{ name, host, serial, code }],
//   file (TOML with [name] serial/code and an optional host/ip, default
//   ~/.config/gaffer/bambu.toml, used when `printers` is absent),
//   scan (CIDRs to sweep for a printer that moved; default: this host's own
//   LAN ranges, /20 or smaller),
//   hmsAlarm (HMS severity ≤ this bumps the row to alarm; 1 = fatal only) }
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import mqtt from 'mqtt';

const PUSHALL_MS = 5 * 60_000;
const STALE_MS = 90_000; // no report for this long on a connected client = suspect
const RETRY_MS = 15_000; // between connect attempts
const SWEEP_MIN_MS = 60_000, SWEEP_MAX_MS = 30 * 60_000; // LAN sweeps back off while a printer stays missing (it may just be off)
const PORT = 8883;

// stg_cur → what the printer is doing right now (Bambu's stage table)
const STAGES = {
  0: null, 1: 'bed leveling', 2: 'heating bed', 3: 'sweeping xy', 4: 'changing filament', 5: 'M400 pause',
  6: 'paused: filament runout', 7: 'heating hotend', 8: 'calibrating extrusion', 9: 'scanning bed', 10: 'inspecting first layer',
  11: 'identifying plate', 12: 'calibrating lidar', 13: 'homing', 14: 'cleaning nozzle', 15: 'checking extruder temp',
  16: 'paused by user', 17: 'paused: front cover', 18: 'calibrating lidar', 19: 'calibrating flow', 20: 'paused: nozzle temp',
  21: 'paused: bed temp', 22: 'unloading filament', 23: 'paused: skip step', 24: 'loading filament', 25: 'motor noise cal',
  26: 'paused: AMS lost', 27: 'paused: heatbreak fan', 28: 'paused: chamber temp', 29: 'cooling chamber', 30: 'paused: user gcode',
  31: 'motor noise showoff', 32: 'paused: nozzle covered', 33: 'paused: cutter error', 34: 'paused: first layer error', 35: 'paused: nozzle clog',
};

const hex4 = (n) => (n >>> 0).toString(16).toUpperCase().padStart(4, '0');
/** HMS {attr, code} → "0500_0600_0002_0005" + severity (1 fatal … 4 info) */
export function hmsCode({ attr = 0, code = 0 }) {
  return { code: `${hex4(attr >>> 16)}_${hex4(attr & 0xffff)}_${hex4(code >>> 16)}_${hex4(code & 0xffff)}`, severity: (code >>> 16) & 0xffff };
}
export const hmsHref = (code) => `https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/${code}`;

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const col = (hex) => (hex && hex !== '00000000' ? `#${String(hex).slice(0, 6)}` : null);

/** the tray feeding the (active) extruder: H2 packs ams<<8|slot on device.extruder; others use ams.tray_now */
export function feedingTray(p) {
  const ams = p.ams?.ams ?? [];
  const ext = p.device?.extruder?.info;
  let unit = null, slot = null;
  if (Array.isArray(ext) && ext.length) {
    // H2: `temp` is target<<16 | current; the extruder whose current matches
    // nozzle_temper is the one printing. `snow` = ams<<8 | slot (0xFF = none).
    const nz = num(p.nozzle_temper);
    const slotOf = (e) => { const v = num(e?.snow); return v != null && (v & 0xff) !== 0xff ? v : null; };
    const active = ext.find((e) => nz != null && Math.abs((num(e.temp) & 0xffff) - nz) <= 1 && slotOf(e) != null)
      ?? ext.find((e) => slotOf(e) != null);
    const snow = slotOf(active);
    if (snow != null) { unit = snow >> 8; slot = snow & 0xff; }
  } else {
    const now = num(p.ams?.tray_now);
    if (now != null && now !== 255) {
      if (now >= 128) { unit = now; slot = 0; } else { unit = now >> 2; slot = now & 3; }
    }
  }
  if (unit == null) return null;
  const u = ams.find((a) => num(a.id) === unit) ?? ams[unit];
  const t = u?.tray?.find((x) => num(x.id) === slot);
  return t ? { unit: num(u.id), slot, type: t.tray_type, color: col(t.tray_color), remain: num(t.remain) } : null;
}

/** one report → the signal record (pure; the test drives this with captured JSON) */
export function toSignal(name, p, meta = {}, cfg = {}, now = Date.now()) {
  const gs = p.gcode_state ?? 'UNKNOWN';
  const stage = STAGES[num(p.stg_cur) ?? 0] ?? null;
  const pct = num(p.mc_percent);
  const remainMin = num(p.mc_remaining_time);
  const layer = num(p.layer_num), layers = num(p.total_layer_num);
  const nz = num(p.nozzle_temper), nzT = num(p.nozzle_target_temper);
  const bed = num(p.bed_temper), bedT = num(p.bed_target_temper);
  const printErr = num(p.print_error) || 0;
  const hms = (p.hms ?? []).map(hmsCode);
  const fatal = hms.filter((h) => h.severity > 0 && h.severity <= (cfg.hmsAlarm ?? 1));
  const feed = feedingTray(p);
  const task = taskOf(p);

  let state;
  if (!meta.connected) state = 'down';
  else if (printErr || gs === 'FAILED' || fatal.length) state = 'alarm';
  else if (gs === 'PAUSE' || /^paused/.test(stage ?? '')) state = 'needs-you';
  else if (gs === 'RUNNING' || gs === 'PREPARE' || gs === 'SLICING') state = 'busy';
  else if (gs === 'FINISH') state = 'ok';
  else state = 'idle';

  const temp = nz != null ? `${Math.round(nz)}°${nzT ? `/${Math.round(nzT)}` : ''}` : '';
  const bedS = bed != null ? `bed ${Math.round(bed)}°` : '';
  const fil = feed ? `${feed.type ?? '?'}${feed.remain != null && feed.remain >= 0 ? ` ${feed.remain}%` : ''}` : '';
  let detail;
  if (!meta.connected) detail = meta.error ? `mqtt: ${meta.error}` : 'mqtt down';
  else if (state === 'alarm') detail = printErr ? `error ${hex4(printErr >>> 16)}_${hex4(printErr & 0xffff)}` : fatal.length ? `HMS ${fatal[0].code}` : 'failed';
  else if (state === 'needs-you') detail = stage ?? 'paused';
  else if (state === 'busy') detail = [stage, layer != null && layers ? `layer ${layer}/${layers}` : null, temp, bedS, fil].filter(Boolean).join(' · ');
  else if (gs === 'FINISH') detail = `done${task ? ` · ${task}` : ''}`;
  else detail = ['idle', temp ? `nozzle ${temp}` : null].filter(Boolean).join(' · ');

  const items = [];
  for (const u of p.ams?.ams ?? []) {
    const uid = num(u.id);
    const label = uid != null && uid >= 128 ? 'AMS HT' : `AMS ${(uid ?? 0) + 1}`;
    for (const t of u.tray ?? []) {
      if (!t.tray_type) continue;
      const sid = num(t.id);
      const here = feed && feed.unit === uid && feed.slot === sid;
      items.push({
        id: `ams:${uid}:${sid}`,
        label: `${label}·${(sid ?? 0) + 1} ${t.tray_type}`,
        sub: [t.tray_sub_brands || null, num(t.remain) != null && t.remain >= 0 ? `${t.remain}% left` : null, here ? 'feeding' : null].filter(Boolean).join(' · '),
        color: col(t.tray_color),
        state: here ? 'busy' : 'ok',
      });
    }
  }
  const vt = p.vt_tray ?? p.vir_slot?.[0];
  if (vt?.tray_type) items.push({ id: 'ext', label: `ext ${vt.tray_type}`, sub: vt.tray_sub_brands || '', color: col(vt.tray_color), state: 'ok' });
  for (const h of hms) {
    items.push({ id: `hms:${h.code}`, label: `HMS ${h.code}`, sub: ['fatal', 'serious', 'common', 'info'][h.severity - 1] ?? '', href: hmsHref(h.code), state: h.severity <= 1 ? 'alarm' : h.severity === 2 ? 'warn' : 'ok' });
  }

  const actions = gs === 'RUNNING' ? ['pause'] : gs === 'PAUSE' ? ['resume'] : [];
  return {
    key: `bambu:${name}`,
    kind: 'job',
    title: name,
    sub: task || null,
    host: '',
    state,
    value: pct,
    unit: '%',
    pct: state === 'busy' || state === 'needs-you' ? pct : null,
    eta: state === 'busy' && remainMin != null ? remainMin * 60 : null,
    phase: stage,
    detail,
    temps: { nozzle: nz, nozzleTarget: nzT, bed, bedTarget: bedT, chamber: num(p.chamber_temper) },
    layer: layer != null && layers ? { n: layer, of: layers } : null,
    feeding: feed,
    startedAt: meta.startedAt ?? null,
    finishedAt: gs === 'FINISH' || gs === 'FAILED' ? meta.finishedAt ?? null : null,
    seenAt: meta.seenAt ?? now,
    wifi: p.wifi_signal ?? null,
    items,
    // what an ack silences: this print's failure / this pause / being offline.
    // A new print, error code or HMS is a different episode and is loud again.
    episode: state === 'alarm' ? `alarm:${task}:${printErr}:${fatal.map((h) => h.code).join(',')}`
      : state === 'needs-you' ? `pause:${task}:${stage ?? ''}`
      : state,
    actions,
    actionHelp: { pause: 'pause the print (printer keeps heat)', resume: 'resume the paused print' },
  };
}

// ---------- finding a printer ----------

const ip2n = (ip) => ip.split('.').reduce((a, o) => ((a << 8) | Number(o)) >>> 0, 0);
const n2ip = (n) => [24, 16, 8, 0].map((sh) => (n >>> sh) & 255).join('.');

/** every host address in a CIDR; nothing for ranges too big to sweep (> /20) or with no hosts */
export function cidrHosts(cidr) {
  const [addr, bitsS] = String(cidr).split('/');
  const bits = Number(bitsS);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(addr) || !(bits >= 20 && bits <= 30)) return [];
  const size = 2 ** (32 - bits);
  const base = (ip2n(addr) & ((~0 << (32 - bits)) >>> 0)) >>> 0;
  const out = [];
  for (let i = 1; i < size - 1; i++) out.push(n2ip(base + i));
  return out;
}

/** where to look: the configured CIDRs, else this host's own IPv4 nets (tailscale /32s and docker /16s fall out by size) */
export function lanHosts(cidrs, ifaces = os.networkInterfaces()) {
  const nets = Array.isArray(cidrs) && cidrs.length
    ? cidrs
    : Object.values(ifaces).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.cidr);
  return [...new Set(nets.flatMap(cidrHosts))];
}

const tcpOpen = (host, timeout = 1000) => new Promise((resolve) => {
  const s = net.connect({ host, port: PORT, timeout });
  const done = (v) => { s.destroy(); resolve(v); };
  s.once('connect', () => done(true)); s.once('timeout', () => done(false)); s.once('error', () => done(false));
});

/** who is at host:8883? A Bambu printer's TLS cert has its serial as the CN. null = nobody, or not TLS. */
export function certSerial(host, timeout = 2500) {
  return new Promise((resolve) => {
    const s = tls.connect({ host, port: PORT, rejectUnauthorized: false, timeout });
    const done = (v) => { s.destroy(); resolve(v); };
    s.once('secureConnect', () => done(s.getPeerCertificate()?.subject?.CN ?? null));
    s.once('timeout', () => done(null)); s.once('error', () => done(null));
  });
}

/** knock on :8883 across hosts, ask each one that answers who it is → Map(serial → host) */
export async function sweep(hosts, { concurrency = 128, isOpen = tcpOpen, identify = certSerial } = {}) {
  const found = new Map();
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, async () => {
    while (i < hosts.length) {
      const h = hosts[i++];
      if (!(await isOpen(h))) continue;
      const cn = await identify(h);
      if (cn) found.set(cn, h);
    }
  }));
  return found;
}

/**
 * The address to connect to: the first candidate that proves it is this
 * serial, else wherever locate() finds it, else null. Never an address that
 * answers as something else.
 */
export async function resolveHost(serial, candidates, { identify = certSerial, locate = async () => null } = {}) {
  for (const h of new Set(candidates.filter(Boolean))) if ((await identify(h)) === serial) return h;
  return (await locate(serial)) ?? null;
}

// one sweep serves every missing printer; a printer that stays missing is probably off, so back off
const sweeper = { at: 0, wait: SWEEP_MIN_MS, running: null };
async function locate(serial, cfg) {
  if (!sweeper.running) {
    if (Date.now() - sweeper.at < sweeper.wait) return null;
    sweeper.at = Date.now();
    sweeper.running = sweep(lanHosts(cfg.scan)).catch(() => new Map()).then((found) => {
      const missing = [...clients.values()].some((r) => !r.client && !found.has(r.printer.serial));
      sweeper.wait = missing ? Math.min(sweeper.wait * 2, SWEEP_MAX_MS) : SWEEP_MIN_MS;
      sweeper.running = null;
      return found;
    });
  }
  return (await sweeper.running).get(serial) ?? null;
}

// serial → the last address that worked, across restarts
let known = null, knownFile = null;
async function loadKnown(dir) {
  if (known) return known;
  knownFile = dir ? path.join(dir, 'bambu-hosts.json') : null;
  try { known = JSON.parse(await fsp.readFile(knownFile, 'utf8')) ?? {}; } catch { known = {}; }
  return known;
}
// serial → { gs, task, at }: when a print ended, so a restart of ours doesn't
// make a days-old failure look like it just happened
let ends = null, endsFile = null;
async function loadEnds(dir) {
  if (ends) return ends;
  endsFile = dir ? path.join(dir, 'bambu-ends.json') : null;
  try { ends = JSON.parse(await fsp.readFile(endsFile, 'utf8')) ?? {}; } catch { ends = {}; }
  return ends;
}
function endedAt(serial, gs, task, recall) {
  const e = ends?.[serial];
  if (recall && e && e.gs === gs && e.task === task && Number.isFinite(e.at)) return e.at;
  const at = Date.now();
  if (ends) {
    ends[serial] = { gs, task, at };
    if (endsFile) fsp.writeFile(endsFile, `${JSON.stringify(ends, null, 2)}\n`).catch(() => {});
  }
  return at;
}
const taskOf = (p) => p.subtask_name || (p.gcode_file ? path.basename(p.gcode_file).replace(/\.(gcode|3mf)$/i, '') : '') || '';

function remember(serial, host) {
  if (!known || known[serial] === host) return;
  known[serial] = host;
  if (knownFile) fsp.writeFile(knownFile, `${JSON.stringify(known, null, 2)}\n`).catch(() => {});
}

// ---------- the live side ----------

const clients = new Map(); // name -> { printer, host, client, shadow, meta, timer, retry }

function merge(into, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && into[k] && typeof into[k] === 'object' && !Array.isArray(into[k])) merge(into[k], v);
    else into[k] = v;
  }
}

function watch(printer, ctx) {
  const rec = {
    printer, host: known?.[printer.serial] ?? printer.host, client: null, shadow: {}, timer: null, retry: null, gone: false, said: null,
    meta: { connected: false, startedAt: null, finishedAt: null, seenAt: null, error: null },
  };
  attempt(rec, ctx);
  return rec;
}

// the journal gets each distinct complaint once, not every 15 s
function say(rec, ctx, msg, level = 'warn') {
  if (rec.said === msg) return;
  rec.said = msg;
  ctx.log[level](`bambu ${rec.printer.name}: ${msg}`);
}

async function attempt(rec, ctx) {
  const { printer } = rec;
  const again = () => { if (!rec.gone) rec.retry = setTimeout(() => attempt(rec, ctx), RETRY_MS); };
  let host = null;
  try { host = await resolveHost(printer.serial, [rec.host, printer.host], { locate: (serial) => locate(serial, ctx.config) }); } catch {}
  if (rec.gone) return;
  if (!host) {
    const where = rec.host ? `not at ${rec.host}` : 'no address';
    rec.meta.error = `${where}, looking for it on the LAN`;
    say(rec, ctx, `${where}, and no host on the LAN presents serial ${printer.serial} yet`);
    return again();
  }
  if (host !== rec.host) say(rec, ctx, rec.host ? `moved ${rec.host} → ${host}` : `found at ${host}`, 'info');
  rec.host = host;

  const client = mqtt.connect(`mqtts://${host}:${PORT}`, {
    username: 'bblp', password: printer.code, rejectUnauthorized: false,
    // reconnects are ours (reconnectPeriod 0): each one re-checks who is at the address
    connectTimeout: 8000, reconnectPeriod: 0, keepalive: 30, clientId: `herdr-web-${os.hostname()}-${printer.name}`,
  });
  rec.client = client;
  const drop = () => {
    if (rec.client !== client) return;
    rec.client = null; rec.meta.connected = false; clearInterval(rec.timer);
    try { client.end(true); } catch {}
    again();
  };
  const pushall = () => client.publish(`device/${printer.serial}/request`, JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall' } }));
  client.on('connect', () => {
    rec.meta.connected = true; rec.meta.error = null;
    remember(printer.serial, host);
    say(rec, ctx, `connected at ${host}`, 'info');
    client.subscribe(`device/${printer.serial}/report`);
    pushall();
    clearInterval(rec.timer);
    rec.timer = setInterval(pushall, PUSHALL_MS);
  });
  client.on('message', (_t, buf) => {
    let j; try { j = JSON.parse(buf.toString()); } catch { return; }
    if (!j.print) return;
    const prev = rec.shadow.gcode_state;
    merge(rec.shadow, j.print);
    rec.meta.seenAt = Date.now();
    const gs = rec.shadow.gcode_state;
    if (gs !== prev) {
      if (gs === 'RUNNING' && prev !== 'PAUSE') { rec.meta.startedAt = Date.now(); rec.meta.finishedAt = null; }
      // prev undefined = first report since we connected: the print ended some
      // time ago, so ask the file when we first saw this ending, not the clock
      if (gs === 'FINISH' || gs === 'FAILED') rec.meta.finishedAt = endedAt(printer.serial, gs, taskOf(rec.shadow), prev === undefined);
    }
  });
  client.on('close', drop);
  client.on('error', (e) => { rec.meta.error = e.message; say(rec, ctx, `${host}: ${e.message}`); drop(); });
}

function unwatch(rec) {
  rec.gone = true;
  clearInterval(rec.timer); clearTimeout(rec.retry);
  try { rec.client?.end(true); } catch {}
  rec.client = null;
}

async function loadPrinters(cfg) {
  if (Array.isArray(cfg.printers) && cfg.printers.length) return cfg.printers;
  const file = (cfg.file ?? '~/.config/gaffer/bambu.toml').replace(/^~/, os.homedir());
  let text; try { text = await fsp.readFile(file, 'utf8'); } catch { return []; }
  const out = []; let cur = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) { cur = { name: sec[1].trim() }; out.push(cur); continue; }
    const kv = /^(\w+)\s*=\s*"?([^"]*)"?$/.exec(line);
    if (kv && cur) cur[kv[1] === 'ip' ? 'host' : kv[1]] = kv[2];
  }
  return out.filter((p) => p.serial && p.code); // no ip is fine: the serial finds it
}

export default {
  id: 'bambu',
  title: 'Printers',
  every: 5000,
  async run(ctx) {
    const printers = await loadPrinters(ctx.config);
    if (!printers.length) return [];
    await loadKnown(ctx.stateDir);
    await loadEnds(ctx.stateDir);
    // the config is re-read every run: an edited or removed printer is dropped and watched afresh
    for (const [name, rec] of clients) {
      const p = printers.find((x) => x.name === name);
      if (!p || p.serial !== rec.printer.serial || p.code !== rec.printer.code || p.host !== rec.printer.host) { unwatch(rec); clients.delete(name); }
    }
    for (const p of printers) if (!clients.has(p.name)) clients.set(p.name, watch(p, ctx));
    const now = Date.now();
    const out = [];
    let busy = false;
    for (const p of printers) {
      const rec = clients.get(p.name);
      const meta = { ...rec.meta };
      if (meta.connected && meta.seenAt && now - meta.seenAt > STALE_MS) { meta.connected = false; meta.error = 'no report'; }
      const sig = toSignal(p.name, rec.shadow, meta, ctx.config, now);
      if (sig.state === 'busy') busy = true;
      out.push(sig);
    }
    return { signals: out, nextIn: busy ? 3000 : 10_000 };
  },
  async act(ctx, sig, action) {
    if (!['pause', 'resume'].includes(action)) throw new Error('unknown action');
    const name = sig.key.replace(/^bambu:/, '').replace(/@.*$/, '');
    const rec = clients.get(name);
    if (!rec?.meta.connected || !rec.client) throw new Error(`${name}: not connected`);
    rec.client.publish(`device/${rec.printer.serial}/request`, JSON.stringify({ print: { command: action, sequence_id: '0', param: '' } }));
    return { ok: true };
  },
  stop() {
    for (const rec of clients.values()) unwatch(rec);
    clients.clear();
  },
};
