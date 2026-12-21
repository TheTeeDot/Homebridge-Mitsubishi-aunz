import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MelviewClient } from '../dist/melview/client.js';
import { MelviewUnit } from '../dist/melview/unit.js';
import * as cmd from '../dist/melview/commands.js';
import { FakeMelview, quietLog, sleep } from './helpers.mjs';

async function setup(local = true) {
  const fake = new FakeMelview();
  const client = new MelviewClient({ user: 'a', password: 'b', log: quietLog, fetch: fake.fetch });
  const unit = new MelviewUnit(client, '123', 'Lounge', quietLog, local);
  await unit.refreshCapabilities();
  await unit.poll(true);
  return { fake, unit };
}

test('rapid changes go out as one command', async () => {
  const { fake, unit } = await setup();
  await Promise.all([
    unit.send(cmd.temperature(20)),
    unit.send(cmd.temperature(20.5)),
    unit.send(cmd.mode(3)),
    unit.send(cmd.power(true)),
  ]);
  assert.deepEqual(fake.commands(), ['PW1,MD3,TS20.5']);
  assert.equal(unit.state.setmode, 3);
});

test('the reply updates state and emits an update', async () => {
  const { unit } = await setup();
  let updates = 0;
  unit.on('update', () => updates++);
  await unit.send(cmd.power(false));
  assert.equal(unit.state.power, 0);
  assert.ok(updates >= 1);
});

test('failed command rejects without throwing elsewhere, and re-reads state', async () => {
  const { fake, unit } = await setup();
  fake.failCommands = true;
  await assert.rejects(unit.send(cmd.power(false)));
  await sleep(20);
  assert.equal(unit.state.power, 1);
});

test('local command retries at the new address after DHCP moves the adapter', async () => {
  const { fake, unit } = await setup();
  fake.caps.localip = '192.168.1.77';
  await unit.send(cmd.power(true));
  await sleep(20);
  const smart = fake.calls.filter(c => c.url.endsWith('/smart')).map(c => c.url);
  assert.deepEqual(smart, ['http://192.168.1.50/smart', 'http://192.168.1.77/smart']);
  assert.equal(unit.caps.localip, '192.168.1.77');
  const body = fake.calls.find(c => c.url.endsWith('/smart')).body;
  assert.match(body, /<ESV>ENCRYPTEDKEY<\/ESV>/);
});

test('local control off sends nothing on the LAN', async () => {
  const { fake, unit } = await setup(false);
  await unit.send(cmd.power(true));
  assert.equal(fake.calls.filter(c => c.url.endsWith('/smart')).length, 0);
});

test('COMM fault marks the unit offline', async () => {
  const { fake, unit } = await setup();
  fake.state.fault = 'COMM';
  await unit.poll(true);
  assert.equal(unit.online, false);
});
