import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Directory } from './directory.js';
import type { RosterEntry } from '../../core/websocket-gateway.js';

function peer(p: Partial<RosterEntry> & { bot: string; component: string }): RosterEntry {
  return {
    role: 'device', id: `${p.bot}-${p.component}`, lastSeen: Date.now(),
    connectedAt: Date.now(), topics: [], ...p,
  } as RosterEntry;
}

function tmpFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'bots-')), 'bots.json');
}

test('task peers are not learned as bot components', () => {
  const roster: RosterEntry[] = [
    peer({ bot: 'anne-bot', component: 'phone' }),
    peer({ bot: 'anne-bot', component: 'task:t-1234', role: 'task' }),
  ];
  const dir = new Directory(() => roster, tmpFile());
  for (const p of roster) dir.noteSeen(p);

  const info = dir.botInfo('anne-bot');
  const slots = info.components.map((c) => c.component);
  assert.deepEqual(slots, ['phone'], 'task:* peer must not appear as a bot slot');
  assert.ok(!info.manifest.includes('task:t-1234'), 'task:* never enters the manifest');
});

test('load() prunes already-persisted task:* cruft', () => {
  const file = tmpFile();
  writeFileSync(file, JSON.stringify({
    'anne-bot': {
      manifest: ['phone', 'task:t-aaaa'],
      lastKnown: {
        phone: { component: 'phone', id: 'p', lastSeen: Date.now() },
        'task:t-aaaa': { component: 'task:t-aaaa', id: 't', lastSeen: Date.now() },
      },
    },
  }));
  const dir = new Directory(() => [], file);
  const info = dir.botInfo('anne-bot');
  assert.deepEqual(info.components.map((c) => c.component), ['phone']);
  // and the cleanup was persisted back to disk
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(onDisk['anne-bot'].manifest, ['phone']);
  assert.ok(!('task:t-aaaa' in onDisk['anne-bot'].lastKnown));
});

test('ephemeral peers (loopback, no build) are never persisted', () => {
  const dir = new Directory(() => [], tmpFile());
  // a real LAN phone with a build → persisted
  assert.equal(dir.noteSeen(peer({ bot: 'anne-bot', component: 'phone', ip: '192.168.1.90', build: 3 })), true);
  // a test/web phone from loopback with no build → not persisted
  assert.equal(dir.noteSeen(peer({ bot: 'web-test', component: 'phone', ip: '127.0.0.1' })), false);
  assert.deepEqual(dir.bots().map((d) => d.name), ['anne-bot']);
});

test('a live ephemeral bot still shows while connected, vanishes when its peer is gone', () => {
  let roster: RosterEntry[] = [peer({ bot: 'web-test', component: 'phone', ip: '127.0.0.1' })];
  const dir = new Directory(() => roster, tmpFile());
  dir.noteSeen(roster[0]!); // not persisted, but live
  assert.ok(dir.bots().some((d) => d.name === 'web-test'), 'shows while the peer is live');
  assert.equal(dir.botExists('web-test'), true);
  roster = []; // peer disconnects
  assert.equal(dir.botExists('web-test'), false, 'gone once the only peer leaves');
  assert.ok(!dir.bots().some((d) => d.name === 'web-test'));
});

test('forgetComponentEverywhere reaps a device from old bots, keeps exceptBot + siblings', () => {
  const file = tmpFile();
  writeFileSync(file, JSON.stringify({
    // device X haunts two old bots as an offline phone ghost…
    'old-a':   { manifest: ['phone'], lastKnown: { phone: { component: 'phone', id: 'X', ip: '192.168.1.9', build: 3 } } },
    'old-b':   { manifest: ['phone'], lastKnown: { phone: { component: 'phone', id: 'X', ip: '192.168.1.9', build: 3 } } },
    // …and 'keep' has BOTH X's stale phone AND a real body that must survive.
    'keep':    { manifest: ['phone', 'body'], lastKnown: {
      phone: { component: 'phone', id: 'X', ip: '192.168.1.9', build: 3 },
      body:  { component: 'body',  id: 'B', ip: '192.168.1.5', build: 5 },
    } },
    // X's CURRENT bot (it's live here now) — must be left untouched.
    'new-x':   { manifest: ['phone'], lastKnown: { phone: { component: 'phone', id: 'X', ip: '192.168.1.9', build: 3 } } },
  }));
  const dir = new Directory(() => [], file);

  const touched = dir.forgetComponentEverywhere('X', 'new-x').sort();
  assert.deepEqual(touched, ['keep', 'old-a', 'old-b'], 'reaped from every bot except new-x');

  const names = dir.bots().map((d) => d.name).sort();
  assert.ok(!names.includes('old-a'), 'old-a emptied → dropped');
  assert.ok(!names.includes('old-b'), 'old-b emptied → dropped');
  assert.ok(names.includes('new-x'), 'current bot untouched');
  // 'keep' loses the phone ghost but keeps its real body
  const keep = dir.botInfo('keep');
  assert.deepEqual(keep.components.map((c) => c.component), ['body'], 'phone ghost reaped, body kept');

  // persisted to disk
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(!('old-a' in onDisk) && !('old-b' in onDisk), 'emptied bots removed on disk');
  assert.ok(!('phone' in onDisk['keep'].lastKnown), 'keep.phone ghost gone on disk');
  assert.equal(onDisk['new-x'].lastKnown.phone.id, 'X', 'exceptBot preserved on disk');
});

test('pruneEphemeral drops persisted test/web cruft, keeps real + live-real bots', () => {
  const file = tmpFile();
  writeFileSync(file, JSON.stringify({
    'anne-bot':  { manifest: ['phone', 'body'], lastKnown: {
      phone: { component: 'phone', id: 'p', ip: '192.168.1.90', build: 3 },
      body:  { component: 'body',  id: 'b', ip: '192.168.1.5',  build: 5 },
    } },
    'web-test':  { manifest: ['phone'], lastKnown: { phone: { component: 'phone', id: 'p', ip: '127.0.0.1' } } },
    'smoke-task':{ manifest: ['phone'], lastKnown: { phone: { component: 'phone', id: 'p', ip: '127.0.0.1' } } },
    'live-real': { manifest: ['phone'], lastKnown: { phone: { component: 'phone', id: 'p', ip: '127.0.0.1' } } },
  }));
  // live-real has a REAL (LAN + build) peer connected right now → must be kept.
  const roster = [peer({ bot: 'live-real', component: 'body', ip: '10.0.0.4', build: 7 })];
  // pruneEphemeral runs inside the constructor (#load) too; call again is idempotent.
  const dir = new Directory(() => roster, file);
  const gone = dir.pruneEphemeral();
  assert.deepEqual(gone, []); // already pruned on load

  const names = dir.bots().map((d) => d.name).sort();
  assert.ok(names.includes('anne-bot'), 'real bot kept (offline ok)');
  assert.ok(names.includes('live-real'), 'bot with a real live peer kept');
  assert.ok(!names.includes('web-test'), 'web cruft dropped');
  assert.ok(!names.includes('smoke-task'), 'test cruft dropped');
});

test('resolveFunction routes by component-definition DECLARATIONS, not caps', () => {
  const roster: RosterEntry[] = [
    // real phone: known kind, EMPTY caps — declaration must still route to it.
    peer({ bot: 'den', component: 'phone', kind: 'dock-android-app', caps: [] }),
    // real body: known kind, caps deliberately wrong — declaration wins.
    peer({ bot: 'den', component: 'body', kind: 'dock-body-fw-c3', caps: ['camera'] }),
  ];
  const dir = new Directory(() => roster, tmpFile());
  assert.equal(dir.resolveFunction('den', 'voice')?.component, 'phone', 'speak surface → phone');
  assert.equal(dir.resolveFunction('den', 'face')?.component, 'phone', 'turn-status surface → phone');
  assert.equal(dir.resolveFunction('den', 'servo')?.component, 'body', 'motion surface → body');
  // 'camera': phone DECLARES the camera stream; body only *claims* the cap.
  assert.equal(dir.resolveFunction('den', 'camera')?.component, 'phone', 'declared stream beats claimed cap');
});

test('resolveFunction: caps fallback keeps definition-less sim/test peers routable', () => {
  const roster: RosterEntry[] = [
    peer({ bot: 'smoke', component: 'phone', caps: ['voice', 'face', 'camera'] }), // no kind
    peer({ bot: 'smoke', component: 'body', caps: ['servo'] }),
  ];
  const dir = new Directory(() => roster, tmpFile());
  assert.equal(dir.resolveFunction('smoke', 'voice')?.component, 'phone');
  assert.equal(dir.resolveFunction('smoke', 'servo')?.component, 'body');
});

test('resolveFunction resolves the rover via its legacy kind alias', () => {
  const roster: RosterEntry[] = [
    peer({ bot: 'rover-den', component: 'sense', kind: 'sense-node-poc', caps: [] }),
  ];
  const dir = new Directory(() => roster, tmpFile());
  assert.equal(dir.resolveFunction('rover-den', 'camera')?.component, 'sense');
  assert.equal(dir.resolveFunction('rover-den', 'mic')?.component, 'sense');
  assert.equal(dir.resolveFunction('rover-den', 'voice'), undefined, 'rover has no speak surface');
});
