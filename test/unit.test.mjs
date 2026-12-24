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

test('short-cycle guard holds a turn-on that comes too soon after a stop, and shows it at once', async () => {
  const { fake, unit } = await setup();
  unit.setPowerGuard({ minOffMs: 600, minRunMs: 0 });
  await unit.send(cmd.power(false)); // unit stops now
  fake.calls.length = 0;
  await unit.send(cmd.power(true), cmd.temperature(22));
  assert.deepEqual(fake.commands(), ['TS22'], 'only the temperature goes now');
  assert.equal(unit.state.power, 1, 'HomeKit sees it as on straight away');
  await sleep(1200);
  assert.deepEqual(fake.commands(), ['TS22', 'PW1'], 'power follows once the minimum off time is up');
  assert.equal(fake.state.power, 1);
});

test('short-cycle guard: the newest request wins and cancels a held one', async () => {
  const { fake, unit } = await setup(); // starts on
  unit.setPowerGuard({ minOffMs: 0, minRunMs: 5_000 });
  await unit.send(cmd.power(false));
  await unit.send(cmd.power(true)); // turned on just now
  fake.calls.length = 0;
  await unit.send(cmd.power(false)); // too soon: held
  assert.equal(unit.state.power, 0);
  await unit.send(cmd.power(true)); // changed mind: nothing to do
  assert.equal(unit['held'], undefined);
  await sleep(200);
  assert.deepEqual(fake.commands(), [], 'nothing was sent');
  assert.equal(fake.state.power, 1);
});

test('short-cycle guard never holds changes made at the remote or app', async () => {
  const { fake, unit } = await setup();
  unit.setPowerGuard({ minOffMs: 0, minRunMs: 60_000 });
  await unit.send(cmd.power(false));
  await unit.send(cmd.power(true));
  fake.calls.length = 0;
  await unit.send(cmd.power(false)); // held for a minute
  fake.state.power = 0; // someone turns it off at the wall
  await unit.poll(true);
  assert.equal(unit.state.power, 0);
  assert.equal(unit['held'], undefined, 'the held request is dropped once the unit is there');
});

test('without the guard, power goes out straight away', async () => {
  const { fake, unit } = await setup();
  await unit.send(cmd.power(false));
  await unit.send(cmd.power(true));
  assert.deepEqual(fake.commands(), ['PW0', 'PW1']);
});

test('fault codes are logged when they appear and when they clear', async () => {
  const fake = new FakeMelview();
  const lines = [];
  const log = { debug() {}, info: m => lines.push(m), warn: m => lines.push(m), error: m => lines.push(m) };
  const client = new MelviewClient({ user: 'a', password: 'b', log: quietLog, fetch: fake.fetch });
  const unit = new MelviewUnit(client, '123', 'Lounge', log, true);
  await unit.refreshCapabilities();
  await unit.poll(true);
  fake.state.fault = 'E6';
  await unit.poll(true);
  await unit.poll(true);
  assert.equal(lines.filter(l => /reports fault code "E6"/.test(l)).length, 1, 'logged once');
  fake.state.fault = '';
  await unit.poll(true);
  assert.ok(lines.some(l => /fault "E6" has cleared/.test(l)));
});
