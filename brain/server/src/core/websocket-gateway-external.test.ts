/**
 * External-peer registration (single-brain refactor): a BotComponent that dials
 * in on a transport other than /ws (the rover-r1 binary /sense ingest) rides
 * the same roster / claiming / binding / announce machinery.
 *
 *   npx tsx --test src/core/websocket-gateway-external.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import Database from 'better-sqlite3';
import { Bus, type BusMessage } from './bus.js';
import { WebSocketGateway } from './websocket-gateway.js';
import { BindingStore } from '../modules/bots/bindings.js';

async function makeRig() {
  const http = await new Promise<Server>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const bus = new Bus();
  const bindings = new BindingStore(new Database(':memory:'));
  const hub = new WebSocketGateway(http, bus, bindings);
  return {
    hub, bus, bindings,
    close: () => new Promise<void>((resolve) => { hub.close(); http.close(() => resolve()); }),
  };
}

test('external peer: attach → roster + peer-joined; wire compat untouched', async () => {
  const rig = await makeRig();
  const seen: BusMessage[] = [];
  rig.bus.on('station', (m) => seen.push(m));

  const entry = rig.hub.attachExternal({
    id: 'sense-aabbcc', kind: 'sense-node-poc', caps: ['camera', 'mic'], build: 3,
  });
  assert.equal(entry.bot, undefined, 'unclaimed until bound');

  const roster = rig.hub.roster();
  const me = roster.find((p) => p.id === 'sense-aabbcc');
  assert.ok(me, 'external peer appears on the roster');
  assert.equal(me?.kind, 'sense-node-poc');
  assert.deepEqual(me?.caps, ['camera', 'mic']);
  assert.equal(seen.filter((m) => m.kind === 'peer-joined').length, 1);

  await rig.close();
});

test('external peer: claim binds + derives component from kind; detach announces peer-left', async () => {
  const rig = await makeRig();
  const seen: BusMessage[] = [];
  rig.bus.on('station', (m) => seen.push(m));

  rig.hub.attachExternal({ id: 'sense-aabbcc', kind: 'sense-node-poc', caps: ['camera', 'mic'] });
  const res = rig.hub.claim('sense-aabbcc', 'rover-den');
  assert.deepEqual(res, { bot: 'rover-den', component: 'sense' });
  assert.equal(rig.bindings.lookup('sense-aabbcc'), 'rover-den', 'binding persisted');
  const live = rig.hub.roster().find((p) => p.id === 'sense-aabbcc');
  assert.equal(live?.bot, 'rover-den');
  assert.equal(live?.component, 'sense');

  // next attach (reconnect) resolves the persisted binding on its own
  rig.hub.detachExternal('sense-aabbcc');
  assert.ok(seen.some((m) => m.kind === 'peer-left'));
  const again = rig.hub.attachExternal({ id: 'sense-aabbcc', kind: 'sense-node-poc' });
  assert.equal(again.bot, 'rover-den', 'binding survives reconnect');
  assert.equal(again.component, 'sense');

  // unclaim re-parks it
  assert.equal(rig.hub.unclaim('sense-aabbcc'), true);
  assert.equal(rig.hub.roster().find((p) => p.id === 'sense-aabbcc')?.bot, undefined);

  await rig.close();
});
