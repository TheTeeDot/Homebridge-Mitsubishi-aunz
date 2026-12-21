import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { deviceTypes, deviceRequirements, clusters } from '../node_modules/homebridge/dist/matter/types.js';
import { MatterStatus } from '../node_modules/homebridge/dist/matter/errors.js';
import { User } from '../node_modules/homebridge/dist/user.js';
import { MelviewPlatform } from '../dist/platform.js';
import { FakeMelview, capturingLog, sleep } from './helpers.mjs';

let fake, api, realFetch, matter;
User.setStoragePath(mkdtempSync(path.join(tmpdir(), 'hb-')));

beforeEach(() => {
  fake = new FakeMelview();
  realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  api = new HomebridgeAPI();
  api.registerPlatformAccessories = () => {};
  api.unregisterPlatformAccessories = () => {};
  api.updatePlatformAccessories = () => {};
  matter = {
    registered: [], updates: [], unregistered: [],
    uuid: api.hap.uuid, deviceTypes, deviceRequirements, clusters, types: clusters, status: MatterStatus,
    registerPlatformAccessories: async (_p, _n, list) => { matter.registered.push(...list); },
    unregisterPlatformAccessories: async (_p, _n, list) => { matter.unregistered.push(...list); },
    updatePlatformAccessories: async () => {},
    updateAccessoryState: async (uuid, cluster, attrs, partId) => { matter.updates.push({ uuid, cluster, attrs, partId }); },
    getAccessoryState: async () => undefined,
  };
  Object.defineProperty(api, 'matter', { value: matter, configurable: true });
});

afterEach(() => {
  api.emit('shutdown');
  globalThis.fetch = realFetch;
});

async function launch(config = {}) {
  const log = capturingLog();
  const platform = new MelviewPlatform(log, { user: 'a@b.c', password: 'pw', matter: true, ...config }, api);
  api.emit('didFinishLaunching');
  for (let i = 0; i < 100 && matter.registered.length === 0; i++) {
    await sleep(10);
  }
  await sleep(30);
  return { platform, log, acc: matter.registered[0] };
}

const lastUpdate = cluster => [...matter.updates].reverse().find(u => u.cluster === cluster)?.attrs;

test('publishes a Room Air Conditioner with thermostat and fan', async () => {
  const { acc } = await launch();
  assert.ok(acc, 'registered');
  assert.equal(acc.deviceType.deviceType, deviceTypes.RoomAirConditioner.deviceType);
  assert.ok(acc.deviceType.behaviors.thermostat, 'thermostat composed');
  assert.ok(acc.deviceType.behaviors.fanControl, 'fan composed');
  assert.equal(acc.clusters.thermostat.systemMode, 4, 'heating');
  assert.equal(acc.clusters.thermostat.occupiedHeatingSetpoint, 2100);
  assert.equal(acc.clusters.thermostat.localTemperature, 1850);
  assert.equal(acc.clusters.fanControl.fanModeSequence, 2);
  assert.equal(acc.clusters.electricalEnergyMeasurement, undefined, 'no energy without hasenergy');
  assert.equal(acc.model, 'MSZ-AP50');
});

test('Matter commands become Melview commands', async () => {
  const { acc } = await launch();
  const h = acc.handlers;
  await h.thermostat.systemModeChange({ systemMode: 3, oldSystemMode: 4 });
  await h.thermostat.occupiedCoolingSetpointChange({ occupiedCoolingSetpoint: 2350, oldOccupiedCoolingSetpoint: 2100 });
  await h.fanControl.percentSettingChange({ percentSetting: 100, oldPercentSetting: 67 });
  await h.fanControl.fanModeChange({ fanMode: 5, oldFanMode: 2 });
  await h.onOff.off();
  assert.deepEqual(fake.commands(), ['PW1,MD3', 'TS23.5', 'FS5', 'FS0', 'PW0']);
});

test('Auto is refused unless Matter Auto mode is on', async () => {
  const { acc } = await launch();
  await assert.rejects(acc.handlers.thermostat.systemModeChange({ systemMode: 1, oldSystemMode: 4 }), e => e instanceof MatterStatus.ConstraintError);
  assert.deepEqual(fake.commands(), []);
});

test('Auto from the remote shows as Heat or Cool without Matter Auto mode', async () => {
  fake.state.setmode = 8;
  fake.state.roomtemp = '25';
  const { acc } = await launch();
  assert.equal(acc.clusters.thermostat.systemMode, 3);
});

test('Matter Auto mode adds AutoMode with no dead band', async () => {
  const { acc } = await launch({ matterAutoMode: true });
  assert.equal(acc.clusters.thermostat.minSetpointDeadBand, 0);
  await acc.handlers.thermostat.systemModeChange({ systemMode: 1, oldSystemMode: 4 });
  assert.deepEqual(fake.commands(), ['PW1,MD8']);
});

test('poll updates are pushed to Matter', async () => {
  const { platform, acc } = await launch();
  fake.state.power = 0;
  await platform['pollAll']();
  assert.equal(lastUpdate('onOff').onOff, false);
  assert.equal(lastUpdate('thermostat').systemMode, 0);
  assert.ok(matter.updates.every(u => u.uuid === acc.UUID));
  assert.equal(lastUpdate('onOff').onOff, false);
});

test('energy reports become a cumulative mWh reading and are saved', async () => {
  fake.caps.hasenergy = 1;
  fake.energy = [{ date: '2026-12-20 01:00:00', used: 400 }, { date: '2026-12-20 02:00:00', used: 600 }];
  const { acc, log } = await launch();
  assert.ok('cumulativeEnergyImported' in acc.clusters.electricalEnergyMeasurement);
  assert.deepEqual(lastUpdate('electricalEnergyMeasurement'), { cumulativeEnergyImported: { energy: 1_000_000 } });
  const file = path.join(api.user.storagePath(), 'mitsubishi-aunz', 'energy-123.json');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).open['2026-12-20 02:00:00'], 600);
  assert.ok(log.lines.some(l => /with energy reporting/.test(l)));
});

test('falls back to HomeKit when Matter is not enabled on the bridge', async () => {
  Object.defineProperty(api, 'matter', { value: undefined });
  const log = capturingLog();
  const registered = [];
  api.registerPlatformAccessories = (_p, _n, list) => registered.push(...list);
  new MelviewPlatform(log, { user: 'a', password: 'b', matter: true }, api);
  api.emit('didFinishLaunching');
  for (let i = 0; i < 100 && registered.length === 0; i++) await sleep(10);
  assert.equal(registered.length, 1);
  assert.ok(log.lines.some(l => /Matter is not enabled/.test(l)));
});

test('the HomeKit tile is removed when the unit moves to Matter', async () => {
  const unregistered = [];
  api.unregisterPlatformAccessories = (_p, _n, list) => unregistered.push(...list);
  const old = new api.platformAccessory('Lounge', api.hap.uuid.generate('melview:123'));
  const log = capturingLog();
  const p = new MelviewPlatform(log, { user: 'a', password: 'b', matter: true }, api);
  p.configureAccessory(old);
  api.emit('didFinishLaunching');
  for (let i = 0; i < 100 && unregistered.length === 0; i++) await sleep(10);
  assert.deepEqual(unregistered.map(a => a.UUID), [old.UUID]);
});

test('Matter parts: outdoor temperature, defrost and fault contact sensors, zones', async () => {
  fake.caps.zones = [{ zoneid: 1, name: 'Lounge', status: 1, display: 1 }, { zoneid: 3, name: 'Zone 3', status: 0, display: 0 }];
  fake.state.zones = [{ zoneid: 1, name: 'Lounge', status: 1 }, { zoneid: 3, name: 'Zone 3', status: 0 }];
  const { platform, acc } = await launch({ outdoorTemperature: true, defrostSensor: true, faultSensor: true });
  const ids = acc.parts.map(p => p.id);
  assert.deepEqual(ids, ['outdoor', 'defrost', 'fault', 'zone-1']);
  assert.equal(acc.clusters.thermostat.outdoorTemperature, 900);
  assert.equal(acc.parts[0].clusters.temperatureMeasurement.measuredValue, 900);
  assert.equal(acc.parts[1].deviceType, deviceTypes.ContactSensor);
  assert.equal(acc.parts[1].clusters.booleanState.stateValue, true, 'closed when not defrosting');
  assert.deepEqual(acc.clusters.thermostat.thermostatRunningState, { heat: true, cool: false, fan: false });

  await acc.parts[3].handlers.onOff.off();
  assert.deepEqual(fake.commands(), ['Z10']);

  fake.state.standby = 1;
  fake.state.fault = 'E6';
  fake.state.zones = [{ zoneid: 1, name: 'Lounge', status: 0 }];
  await sleep(50);
  matter.updates.length = 0;
  for (const h of platform['handlers'].values()) await h.unit.poll(true);
  await sleep(20);
  const part = id => matter.updates.filter(u => u.partId === id).map(u => u.attrs);
  assert.deepEqual(part('defrost').at(-1), { stateValue: false });
  assert.deepEqual(part('fault').at(-1), { stateValue: false });
  assert.deepEqual(part('zone-1').at(-1), { onOff: false });
  assert.deepEqual(lastUpdate('thermostat').thermostatRunningState, { heat: false, cool: false, fan: false }, 'idle in defrost');
});

test('Matter marks the unit unreachable when it loses its connection', async () => {
  const { platform } = await launch();
  fake.state.fault = 'COMM';
  await [...platform['handlers'].values()][0].unit.poll(true);
  await sleep(20);
  assert.deepEqual(lastUpdate('bridgedDeviceBasicInformation'), { reachable: false });
  fake.state.fault = '';
  await [...platform['handlers'].values()][0].unit.poll(true);
  await sleep(20);
  assert.deepEqual(lastUpdate('bridgedDeviceBasicInformation'), { reachable: true });
});
