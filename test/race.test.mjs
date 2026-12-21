import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MelviewClient } from '../dist/melview/client.js';
import { MelviewUnit } from '../dist/melview/unit.js';
import * as cmd from '../dist/melview/commands.js';
import { FakeMelview, quietLog, sleep } from './helpers.mjs';

async function setup(delayMs = 0) {
  const fake = new FakeMelview();
  const base = fake.fetch;
  fake.fetch = async (u, i) => { if (delayMs) await sleep(delayMs); return base(u, i); };
  const client = new MelviewClient({ user: 'a', password: 'b', log: quietLog, fetch: (u, i) => fake.fetch(u, i) });
  const unit = new MelviewUnit(client, '123', 'Lounge', quietLog, false);
  await unit.refreshCapabilities();
  await unit.poll(true);
  return { fake, client, unit };
}

test('a slow poll that started before a command cannot undo it', async () => {
  const { fake, unit } = await setup(50);
  const stale = { ...fake.state };
  const base = fake.fetch;
  let first = true;
  fake.fetch = async (u, i) => {
    const body = JSON.parse(i.body);
    if (String(u).endsWith('unitcommand.aspx') && !body.commands && first) {
      first = false;
      await sleep(600);
      return fake.json(stale); // reply from before the command
    }
    return base(u, i);
  };
  const poll = unit.poll();
  await unit.send(cmd.power(false));
  await poll;
  assert.equal(unit.state.power, 0, 'the stale poll was discarded');
});

test('commands are sent one at a time, in order', async () => {
  const { fake, unit } = await setup(30);
  let inFlight = 0, maxInFlight = 0;
  const base = fake.fetch;
  fake.fetch = async (u, i) => {
    const isCmd = String(u).endsWith('unitcommand.aspx') && JSON.parse(i.body).commands;
    if (isCmd) { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); }
    try { return await base(u, i); } finally { if (isCmd) inFlight--; }
  };
  const a = unit.send(cmd.temperature(20));
  await sleep(450);
  const b = unit.send(cmd.temperature(21));
  await sleep(450);
  const c = unit.send(cmd.temperature(22));
  await Promise.all([a, b, c]);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(fake.commands(), ['TS20', 'TS21', 'TS22']);
  assert.equal(unit.state.settemp, '22');
});

test('20 parallel requests during a session expiry log in exactly once more', async () => {
  const { fake, client } = await setup(5);
  fake.sessionDead = true;
  await Promise.all(Array.from({ length: 20 }, () => client.status('123')));
  assert.equal(fake.calls.filter(c => c.url.endsWith('login.aspx')).length, 2, 'initial login + one re-login');
});

test('shutdown while a command is queued rejects it and sends nothing', async () => {
  const { fake, unit } = await setup();
  const p = unit.send(cmd.power(false));
  unit.dispose();
  await assert.rejects(p);
  await sleep(500);
  assert.deepEqual(fake.commands(), []);
  await assert.rejects(unit.send(cmd.power(true)));
});
