import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { toSignal, hmsCode, feedingTray, cidrHosts, lanHosts, sweep, resolveHost } from '../lib/probes/bambu.js';

const load = (n) => JSON.parse(fs.readFileSync(new URL(`./fixtures/bambu-${n}.json`, import.meta.url), 'utf8')).print;
const live = { connected: true, seenAt: 1, startedAt: 0, finishedAt: null, error: null };

test('bambu: H2C mid-print → busy job with layer, temps, feeding tray from the extruder word', () => {
  const p = load('h2c');
  const s = toSignal('h2c', p, live);
  assert.equal(s.state, 'busy');
  assert.equal(s.pct, 56);
  assert.equal(s.eta, 49 * 60);
  assert.equal(s.sub, 'Card Shuffler V2');
  assert.deepEqual(s.layer, { n: 25, of: 206 });
  assert.equal(s.temps.nozzle, 220);
  // extruder 0: snow=256 → AMS 2 (id 1) slot 0 → purple PLA
  assert.deepEqual(feedingTray(p), { unit: 1, slot: 0, type: 'PLA', color: '#5E43B7', remain: 21 });
  assert.match(s.detail, /layer 25\/206 · 220°\/220 · bed 40° · PLA 21%/);
  assert.deepEqual(s.actions, ['pause']);
  // 8 loaded trays + external + 6 HMS, feeding one flagged
  const trays = s.items.filter((i) => i.id.startsWith('ams:'));
  assert.equal(trays.length, 7);
  assert.equal(trays.find((i) => i.state === 'busy').id, 'ams:1:0');
  assert.ok(s.items.some((i) => i.id === 'ext' && i.label === 'ext PLA-S'));
  assert.equal(s.items.filter((i) => i.id.startsWith('hms:')).length, 6);
});

test('bambu: P1S diff-style report → tray_now 128 is the AMS HT, chamber junk ignored', () => {
  const p = load('p1s');
  const s = toSignal('p1s', p, live);
  assert.equal(s.state, 'busy');
  assert.deepEqual(feedingTray(p), { unit: 128, slot: 0, type: 'PLA', color: '#000000', remain: 11 });
  assert.ok(s.items.some((i) => i.label === 'AMS HT·1 PLA' && i.state === 'busy'));
  assert.equal(s.temps.chamber, 5);
});

test('bambu: pause → needs-you with the stage as the detail; FINISH → ok; error → alarm; no link → down', () => {
  const p = load('p1s');
  let s = toSignal('p1s', { ...p, gcode_state: 'PAUSE', stg_cur: 6 }, live);
  assert.equal(s.state, 'needs-you');
  assert.equal(s.detail, 'paused: filament runout');
  assert.deepEqual(s.actions, ['resume']);
  s = toSignal('p1s', { ...p, gcode_state: 'FINISH' }, { ...live, finishedAt: 42 });
  assert.equal(s.state, 'ok');
  assert.equal(s.detail, 'done · Card Shuffler V2');
  assert.equal(s.finishedAt, 42);
  assert.equal(s.pct, null, 'no bar on a finished print');
  s = toSignal('p1s', { ...p, print_error: 0x0300400c }, live);
  assert.equal(s.state, 'alarm');
  assert.equal(s.detail, 'error 0300_400C');
  s = toSignal('p1s', p, { ...live, connected: false, error: 'ECONNREFUSED' });
  assert.equal(s.state, 'down');
  assert.equal(s.detail, 'mqtt: ECONNREFUSED');
});

test('bambu: HMS attr/code → wiki code + severity; only fatal bumps the row', () => {
  assert.deepEqual(hmsCode({ attr: 83887616, code: 131077 }), { code: '0500_0600_0002_0005', severity: 2 });
  const p = load('h2c');
  assert.equal(toSignal('h2c', p, live).state, 'busy', 'serious/common HMS do not alarm');
  const fatal = { ...p, hms: [{ attr: 83887616, code: 0x00010001 }] };
  assert.equal(toSignal('h2c', fatal, live).state, 'alarm');
  assert.equal(toSignal('h2c', fatal, live).detail, 'HMS 0500_0600_0001_0001');
});

test('bambu: a printer is its serial: sweep ranges come from the LAN, never tailscale or docker', () => {
  assert.deepEqual(cidrHosts('192.168.4.246/30'), ['192.168.4.245', '192.168.4.246']);
  const lan = cidrHosts('192.168.4.246/22');
  assert.equal(lan.length, 1022);
  assert.equal(lan[0], '192.168.4.1');
  assert.equal(lan.at(-1), '192.168.7.254');
  assert.deepEqual(cidrHosts('100.64.0.9/32'), [], 'a tailscale /32 has nothing to sweep');
  assert.deepEqual(cidrHosts('172.17.0.1/16'), [], 'a /16 is too big to sweep');
  const ifaces = {
    lo: [{ family: 'IPv4', internal: true, cidr: '127.0.0.1/8' }],
    eth: [{ family: 'IPv4', internal: false, cidr: '10.0.0.5/30' }, { family: 'IPv6', internal: false, cidr: 'fe80::1/64' }],
    ts: [{ family: 'IPv4', internal: false, cidr: '100.64.0.9/32' }],
    docker0: [{ family: 'IPv4', internal: false, cidr: '172.17.0.1/16' }],
  };
  assert.deepEqual(lanHosts(undefined, ifaces), ['10.0.0.5', '10.0.0.6']);
  assert.deepEqual(lanHosts(['10.9.9.0/30'], ifaces), ['10.9.9.1', '10.9.9.2'], 'configured ranges win');
});

test('bambu: sweep asks every host with the port open who it is', async () => {
  const lan = { '10.0.0.7': 'SERIAL-A', '10.0.0.9': 'SERIAL-B', '10.0.0.3': null /* open, not a printer */ };
  const asked = [];
  const found = await sweep(cidrHosts('10.0.0.0/28'), {
    isOpen: async (h) => h in lan,
    identify: async (h) => { asked.push(h); return lan[h]; },
  });
  assert.deepEqual(Object.fromEntries(found), { 'SERIAL-A': '10.0.0.7', 'SERIAL-B': '10.0.0.9' });
  assert.deepEqual(asked.sort(), ['10.0.0.3', '10.0.0.7', '10.0.0.9'], 'closed hosts are never asked');
});

test('bambu: the address must prove the serial; a moved printer is found, a stranger is never used', async () => {
  const at = { '10.0.0.7': 'SERIAL-A', '10.0.0.8': 'SOMEBODY-ELSE' };
  const identify = async (h) => at[h] ?? null;
  const located = [];
  const locate = async (s) => { located.push(s); return s === 'SERIAL-A' ? '10.0.0.7' : null; };
  assert.equal(await resolveHost('SERIAL-A', ['10.0.0.7'], { identify, locate }), '10.0.0.7');
  assert.deepEqual(located, [], 'still where it was: no sweep');
  assert.equal(await resolveHost('SERIAL-A', ['10.0.0.20', '10.0.0.7'], { identify, locate }), '10.0.0.7', 'second candidate (the config) proves itself');
  assert.equal(await resolveHost('SERIAL-A', ['10.0.0.20'], { identify, locate }), '10.0.0.7', 'gone from its address: located');
  assert.equal(await resolveHost('SERIAL-A', ['10.0.0.8'], { identify, locate }), '10.0.0.7', 'address reused by another device: located');
  assert.equal(await resolveHost('SERIAL-A', [undefined], { identify, locate }), '10.0.0.7', 'no address configured: located');
  assert.equal(await resolveHost('SERIAL-Z', ['10.0.0.8'], { identify, locate }), null, 'not on the LAN: nothing, and not the stranger');
});
