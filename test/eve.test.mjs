import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { User } from '../node_modules/homebridge/dist/user.js';
import { MelviewPlatform } from '../dist/platform.js';
import { FakeMelview, capturingLog, sleep } from './helpers.mjs';

User.setStoragePath(mkdtempSync(path.join(tmpdir(), 'hb-eve-')));

const CONSUMPTION = 'E863F10D-079E-48FF-8F27-9C2605A29F52';
const TOTAL = 'E863F10C-079E-48FF-8F27-9C2605A29F52';

let fake;
let api;
let realFetch;

beforeEach(() => {
  fake = new FakeMelview();
  realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  api = new HomebridgeAPI();
  api.registered = [];
  api.registerPlatformAccessories = (_p, _n, list) => api.registered.push(...list);
  api.unregisterPlatformAccessories = () => {};
  api.updatePlatformAccessories = () => {};
});

afterEach(() => {
  api.emit('shutdown');
  globalThis.fetch = realFetch;
});

async function launch(config, cached = []) {
  const log = capturingLog();
  const platform = new MelviewPlatform(log, { platform: 'MitsubishiAUNZMelview', user: 'a@b.c', password: 'pw', ...config }, api);
  cached.forEach(a => platform.configureAccessory(a));
  api.emit('didFinishLaunching');
  for (let i = 0; i < 50 && api.registered.length === 0 && cached.length === 0; i++) {
    await sleep(10);
  }
  await sleep(50);
  return { log, accessory: api.registered[0] ?? cached[0] };
}

const eveValue = (accessory, uuid) =>
  accessory.getService(api.hap.Service.HeaterCooler).characteristics.find(c => c.UUID === uuid)?.value;

test('Eve shows total kWh and the latest hour as watts', async () => {
  fake.caps.hasenergy = 1;
  fake.energy = [{ date: '2026-12-20 01:00:00', used: 400 }, { date: '2026-12-20 02:00:00', used: 650 }];
  const { accessory } = await launch({ eveEnergy: true });
  assert.equal(eveValue(accessory, TOTAL), 1.05);
  assert.equal(eveValue(accessory, CONSUMPTION), 650);
  const file = path.join(api.user.storagePath(), 'mitsubishi-aunz', 'energy-123.json');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).open['2026-12-20 02:00:00'], 650);
});

test('no Eve energy without the setting or without energy monitoring', async () => {
  fake.caps.hasenergy = 1;
  const off = await launch({});
  assert.equal(eveValue(off.accessory, TOTAL), undefined);
  api.emit('shutdown');
  api = new HomebridgeAPI();
  api.registered = [];
  api.registerPlatformAccessories = (_p, _n, list) => api.registered.push(...list);
  api.updatePlatformAccessories = () => {};
  fake.caps.hasenergy = 0;
  const { accessory, log } = await launch({ eveEnergy: true });
  assert.equal(eveValue(accessory, TOTAL), undefined);
  assert.ok(log.lines.some(l => /no Mitsubishi energy monitoring/.test(l)));
});
