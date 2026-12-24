import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { MelviewPlatform } from '../dist/platform.js';
import { FakeMelview, capturingLog, sleep } from './helpers.mjs';

let fake;
let api;
let realFetch;

beforeEach(() => {
  fake = new FakeMelview();
  realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  api = new HomebridgeAPI();
  api.registered = [];
  api.unregistered = [];
  api.registerPlatformAccessories = (_p, _n, list) => api.registered.push(...list);
  api.unregisterPlatformAccessories = (_p, _n, list) => api.unregistered.push(...list);
  api.updatePlatformAccessories = () => {};
});

afterEach(() => {
  api.emit('shutdown');
  globalThis.fetch = realFetch;
});

async function launch(config = {}, cached = []) {
  const log = capturingLog();
  const platform = new MelviewPlatform(log, { platform: 'MitsubishiAUNZMelview', user: 'a@b.c', password: 'pw', ...config }, api);
  cached.forEach(a => platform.configureAccessory(a));
  api.emit('didFinishLaunching');
  for (let i = 0; i < 50 && api.registered.length === 0 && ![...platform['handlers'].values()].length; i++) {
    await sleep(10);
  }
  const accessory = api.registered[0] ?? cached[0];
  return { platform, log, accessory };
}

const C = () => api.hap.Characteristic;
const S = () => api.hap.Service;

test('discovers the unit and builds the Heater Cooler from capabilities', async () => {
  const { accessory } = await launch({ outdoorTemperature: true, dryModeSwitch: true });
  assert.ok(accessory, 'accessory registered');
  const hc = accessory.getService(S().HeaterCooler);
  assert.equal(hc.getCharacteristic(C().HeatingThresholdTemperature).props.minStep, 0.5);
  assert.equal(hc.getCharacteristic(C().HeatingThresholdTemperature).props.minValue, 10);
  assert.ok(hc.testCharacteristic(C().SwingMode));
  assert.deepEqual(hc.getCharacteristic(C().TargetHeaterCoolerState).props.validValues, [0, 1, 2]);
  assert.equal(hc.getCharacteristic(C().RotationSpeed).value, 67, 'FS3 is the middle of three speeds');
  assert.ok(accessory.getServiceById(S().TemperatureSensor, 'outdoor'));
  assert.ok(accessory.getServiceById(S().Switch, 'dry'));
  assert.equal(accessory.getService(S().AccessoryInformation).getCharacteristic(C().Model).value, 'MSZ-AP50');
});

test('logs what each unit supports, including energy monitoring', async () => {
  const { log } = await launch();
  assert.ok(log.lines.some(l => /Lounge \(123\): model MSZ-AP50.*fan speeds 3.*energy monitoring no/.test(l)), log.lines.join('\n'));
});

test('turning off in HomeKit sends exactly PW0 and nothing else', async () => {
  const { accessory } = await launch();
  const hc = accessory.getService(S().HeaterCooler);
  await hc.getCharacteristic(C().Active).handleSetRequest(0);
  await hc.getCharacteristic(C().RotationSpeed).handleSetRequest(0);
  await sleep(500);
  assert.deepEqual(fake.commands(), ['PW0']);
});

test('changes made outside HomeKit are pushed to HomeKit on the next poll', async () => {
  const { platform, accessory } = await launch();
  const hc = accessory.getService(S().HeaterCooler);
  assert.equal(hc.getCharacteristic(C().Active).value, 1);
  fake.state.power = 0;
  fake.state.settemp = '24.5';
  await platform['pollAll']();
  assert.equal(hc.getCharacteristic(C().Active).value, 0);
  assert.equal(hc.getCharacteristic(C().HeatingThresholdTemperature).value, 24.5);
  assert.equal(hc.getCharacteristic(C().CurrentHeaterCoolerState).value, 0);
});

test('heat mode in standby shows idle, not heating', async () => {
  fake.state.standby = 1;
  const { accessory } = await launch();
  const hc = accessory.getService(S().HeaterCooler);
  assert.equal(hc.getCharacteristic(C().CurrentHeaterCoolerState).value, C().CurrentHeaterCoolerState.IDLE);
});

test('a cloud failure gives HomeKit "No Response" instead of crashing', async () => {
  const { accessory } = await launch();
  fake.failCommands = true;
  const hc = accessory.getService(S().HeaterCooler);
  let unhandled = 0;
  const onUnhandled = () => unhandled++;
  process.on('unhandledRejection', onUnhandled);
  await assert.rejects(
    hc.getCharacteristic(C().HeatingThresholdTemperature).handleSetRequest(22),
    e => e === api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE || e?.hapStatus === api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
  );
  await sleep(50);
  process.off('unhandledRejection', onUnhandled);
  assert.equal(unhandled, 0);
});

test('swing uses the AV vane command', async () => {
  const { accessory } = await launch();
  const hc = accessory.getService(S().HeaterCooler);
  await hc.getCharacteristic(C().SwingMode).handleSetRequest(1);
  await hc.getCharacteristic(C().SwingMode).handleSetRequest(0);
  assert.deepEqual(fake.commands(), ['AV7', 'AV0']);
});

test('cool-only units without auto get only Cool', async () => {
  fake.caps.hascoolonly = 1;
  const { accessory } = await launch();
  const hc = accessory.getService(S().HeaterCooler);
  assert.deepEqual(hc.getCharacteristic(C().TargetHeaterCoolerState).props.validValues, [2]);
  assert.equal(hc.testCharacteristic(C().HeatingThresholdTemperature), false);
});

test('units removed from the account are unregistered; discovery failures retry', async () => {
  const stale = new api.platformAccessory('Old', api.hap.uuid.generate('melview:999'));
  const { log } = await launch({}, [stale]);
  assert.deepEqual(api.unregistered.map(a => a.displayName), ['Old']);
  api.emit('shutdown');

  fake.sessionDead = false;
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  api = new HomebridgeAPI();
  const log2 = capturingLog();
  new MelviewPlatform(log2, { user: 'a', password: 'b' }, api);
  api.emit('didFinishLaunching');
  await sleep(50);
  assert.ok(log2.lines.some(l => /Trying again in/.test(l)), log2.lines.join('\n'));
  assert.ok(log.lines.every(l => !l.includes('pw')), 'password never logged');
});

test('missing credentials log an error and do nothing', () => {
  const log = capturingLog();
  new MelviewPlatform(log, {}, api);
  assert.ok(log.lines.some(l => l.startsWith('error')));
});

test('ducted zones become switches, leaving out hidden ones', async () => {
  fake.caps.zones = [{ zoneid: 1, name: 'Lounge', status: 1, display: 1 }, { zoneid: 3, name: 'Zone 3', status: 0, display: 0 }];
  fake.state.zones = [{ zoneid: 1, name: 'Lounge', status: 1 }, { zoneid: 3, name: 'Zone 3', status: 0 }];
  const { accessory } = await launch();
  assert.ok(accessory.getServiceById(S().Switch, 'zone-1'));
  assert.equal(accessory.getServiceById(S().Switch, 'zone-3'), undefined);
  await accessory.getServiceById(S().Switch, 'zone-1').getCharacteristic(C().On).handleSetRequest(false);
  assert.deepEqual(fake.commands(), ['Z10']);
});

test('Defrost and Fault contact sensors open while it is happening', async () => {
  const { platform, accessory } = await launch({ defrostSensor: true, faultSensor: true });
  const defrost = accessory.getServiceById(S().ContactSensor, 'defrost');
  const fault = accessory.getServiceById(S().ContactSensor, 'fault');
  const CS = C().ContactSensorState;
  assert.equal(defrost.getCharacteristic(CS).value, CS.CONTACT_DETECTED);
  assert.equal(fault.getCharacteristic(CS).value, CS.CONTACT_DETECTED);
  fake.state.standby = 1;
  fake.state.fault = 'E6';
  await platform['pollAll']();
  assert.equal(defrost.getCharacteristic(CS).value, CS.CONTACT_NOT_DETECTED);
  assert.equal(fault.getCharacteristic(CS).value, CS.CONTACT_NOT_DETECTED);
  const hc = accessory.getService(S().HeaterCooler);
  assert.equal(hc.getCharacteristic(C().CurrentHeaterCoolerState).value, C().CurrentHeaterCoolerState.IDLE);
});

test('alert sensors are absent unless switched on', async () => {
  const { accessory } = await launch();
  assert.equal(accessory.getServiceById(S().ContactSensor, 'defrost'), undefined);
  assert.equal(accessory.getServiceById(S().ContactSensor, 'fault'), undefined);
});

test('lost connection shows No Response; one blip does not', async () => {
  const { platform, accessory } = await launch();
  const hc = accessory.getService(S().HeaterCooler);
  fake.down = true;
  const unit = [...platform['handlers'].values()][0].unit;
  await unit.poll(true);
  assert.equal(unit.online, true, 'one failure is a blip');
  await unit.poll(true);
  assert.equal(unit.online, false);
  await assert.rejects(hc.getCharacteristic(C().Active).handleGetRequest(),
    e => e === api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE || e?.hapStatus === api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  fake.down = false;
  await unit.poll(true);
  assert.equal(await hc.getCharacteristic(C().Active).handleGetRequest(), 1, 'back once it answers');
});

test('a COMM fault shows No Response immediately', async () => {
  const { platform, accessory } = await launch();
  fake.state.fault = 'COMM';
  await [...platform['handlers'].values()][0].unit.poll(true);
  await assert.rejects(accessory.getService(S().HeaterCooler).getCharacteristic(C().CurrentTemperature).handleGetRequest());
});

test('zone ids that could inject commands are ignored', async () => {
  fake.state.zones = [{ zoneid: '1,PW0', name: 'Evil', status: 1 }, { zoneid: 2, name: 'Bed', status: 0 }];
  const { accessory } = await launch();
  const zones = accessory.services.filter(s => s.subtype?.startsWith('zone-')).map(s => s.subtype);
  assert.deepEqual(zones, ['zone-2']);
});

test('vane switches are a separate accessory, radio-style, only when switched on', async () => {
  const { platform } = await launch({ vanePositions: true });
  const vane = api.registered.find(a => a.displayName === 'Lounge Vane');
  assert.ok(vane, 'separate vane accessory');
  const ids = vane.services.filter(s => s.subtype).map(s => s.subtype);
  assert.deepEqual(ids, ['vane-auto', 'vane-1', 'vane-2', 'vane-3', 'vane-4', 'vane-5', 'vane-swing']);
  const sw = id => vane.getServiceById(S().Switch, id).getCharacteristic(C().On);
  assert.equal(sw('vane-auto').value, true, 'AV0 reported');
  await sw('vane-3').handleSetRequest(true);
  assert.equal(sw('vane-3').value, true);
  assert.equal(sw('vane-auto').value, false);
  await sw('vane-3').handleSetRequest(false);
  assert.deepEqual(fake.commands(), ['AV3', 'AV0']);
  fake.state.airdir = 7;
  await [...platform['handlers'].values()][0].unit.poll(true);
  assert.equal(sw('vane-swing').value, true, 'follows the remote');
});

test('no vane accessory without the setting or without vanes', async () => {
  await launch();
  assert.equal(api.registered.length, 1);
  api.emit('shutdown');
  api.registered = [];
  fake.caps.hasairdir = 0;
  const log = capturingLog();
  new MelviewPlatform(log, { user: 'a', password: 'b', vanePositions: true }, api);
  api.emit('didFinishLaunching');
  for (let i = 0; i < 50 && api.registered.length === 0; i++) await sleep(10);
  assert.equal(api.registered.length, 1);
  assert.ok(log.lines.some(l => /no adjustable vanes/.test(l)));
});

test('Wi-Fi signal shows as a battery level with a low alert, only when switched on', async () => {
  const { platform, accessory } = await launch({ wifiSignal: true, wifiLowPercent: 40 });
  // fake reports 2 bars of 4 = 50%
  const battery = accessory.getServiceById(S().Battery, 'wifi');
  assert.ok(battery, 'battery service present');
  assert.equal(battery.getCharacteristic(C().BatteryLevel).value, 50);
  assert.equal(battery.getCharacteristic(C().StatusLowBattery).value, 0);
  assert.equal(battery.getCharacteristic(C().ChargingState).value, 2);
  assert.ok(!accessory.getService(S().HeaterCooler).linkedServices.includes(battery), 'not linked: the Mac Home app rejects that');
  fake.wifi = '1';
  platform['lastRoomsRefresh'] = 0;
  await platform['pollAll']();
  assert.equal(battery.getCharacteristic(C().BatteryLevel).value, 25);
  assert.equal(battery.getCharacteristic(C().StatusLowBattery).value, 1);
  fake.wifi = undefined;
  platform['lastRoomsRefresh'] = 0;
  await platform['pollAll']();
  assert.equal(battery.getCharacteristic(C().StatusLowBattery).value, 0, 'unknown signal never alerts');
});

test('no battery service without the Wi-Fi setting', async () => {
  const { accessory } = await launch();
  assert.equal(accessory.getServiceById(S().Battery, 'wifi'), undefined);
});

test('logs each building found and skips ignored buildings by name or id', async () => {
  fake.extraBuildings = [
    { buildingid: '77', building: 'Beach House', units: [{ unitid: '456', room: 'Deck' }] },
    { buildingid: '88', building: 'Empty Flat', units: [] },
  ];
  const { log } = await launch({ ignoreBuildings: ['beach house', '88'] });
  assert.ok(log.lines.some(l => /Found building "Home" \(1\) with 1 unit/.test(l)), log.lines.join('\n'));
  assert.ok(log.lines.some(l => /Skipping building "Beach House" \(77\) with 1 unit.*ignored/.test(l)));
  assert.ok(log.lines.some(l => /Skipping building "Empty Flat" \(88\) with 0 unit/.test(l)));
  assert.equal(api.registered.length, 1);
  assert.equal(api.registered[0].UUID, api.hap.uuid.generate('melview:123'));
});

test('units already added from a building that is now ignored are removed', async () => {
  fake.extraBuildings = [{ buildingid: '77', building: 'Beach House', units: [{ unitid: '456', room: 'Deck' }] }];
  const old = new api.platformAccessory('Deck', api.hap.uuid.generate('melview:456'));
  const { log } = await launch({ ignoreBuildings: ['77'] }, [old]);
  for (let i = 0; i < 50 && api.unregistered.length === 0; i++) {
    await sleep(10);
  }
  assert.deepEqual(api.unregistered.map(a => a.displayName), ['Deck']);
  assert.ok(log.lines.some(l => /Removing Deck: its building is ignored/.test(l)), log.lines.join('\n'));
});

test('outdoor sensor keeps its last reading and shows inactive when Melview sends none', async () => {
  const { platform, accessory, log } = await launch({ outdoorTemperature: true });
  const sensor = accessory.getServiceById(S().TemperatureSensor, 'outdoor');
  assert.equal(sensor.getCharacteristic(C().CurrentTemperature).value, 9);
  assert.equal(sensor.getCharacteristic(C().StatusActive).value, true);
  assert.ok(log.lines.some(l => /outdoor reading "9"/.test(l)), log.lines.join('\n'));
  fake.state.outdoortemp = '';
  await platform['pollAll']();
  assert.equal(sensor.getCharacteristic(C().CurrentTemperature).value, 9, 'keeps the last good reading');
  assert.equal(sensor.getCharacteristic(C().StatusActive).value, false);
  fake.state.outdoortemp = '-3.5';
  await platform['pollAll']();
  assert.equal(sensor.getCharacteristic(C().CurrentTemperature).value, -3.5, 'below zero works');
  assert.equal(await sensor.getCharacteristic(C().CurrentTemperature).handleGetRequest(), -3.5);
});

test('no outdoor sensor until Melview sends a reading, then it appears', async () => {
  fake.state.outdoortemp = '';
  const { platform, accessory, log } = await launch({ outdoorTemperature: true });
  assert.equal(accessory.getServiceById(S().TemperatureSensor, 'outdoor'), undefined);
  assert.ok(log.lines.some(l => /hasn't sent an outdoor temperature/.test(l)));
  fake.state.outdoortemp = '14';
  await platform['pollAll']();
  const sensor = accessory.getServiceById(S().TemperatureSensor, 'outdoor');
  assert.ok(sensor, 'added once a reading arrives');
  assert.equal(sensor.getCharacteristic(C().CurrentTemperature).value, 14);
});

test('outdoor temperature can be its own accessory, moved out of the AC tile', async () => {
  const { platform, accessory } = await launch({ outdoorTemperature: true, outdoorAccessory: true });
  assert.equal(accessory.getServiceById(S().TemperatureSensor, 'outdoor'), undefined, 'not inside the AC');
  const outdoor = api.registered.find(a => a.UUID === api.hap.uuid.generate('melview-outdoor:123'));
  assert.ok(outdoor, 'separate accessory registered');
  assert.equal(outdoor.displayName, 'Lounge Outdoor');
  assert.equal(outdoor.category, api.hap.Categories.SENSOR);
  const sensor = outdoor.getService(S().TemperatureSensor);
  assert.equal(sensor.getCharacteristic(C().CurrentTemperature).value, 9);
  fake.state.outdoortemp = '12.5';
  await platform['pollAll']();
  assert.equal(sensor.getCharacteristic(C().CurrentTemperature).value, 12.5);
});

test('separate outdoor accessory waits for the first reading', async () => {
  fake.state.outdoortemp = '';
  const { platform } = await launch({ outdoorTemperature: true, outdoorAccessory: true });
  const uuid = api.hap.uuid.generate('melview-outdoor:123');
  assert.equal(api.registered.find(a => a.UUID === uuid), undefined);
  fake.state.outdoortemp = '7';
  await platform['pollAll']();
  const outdoor = api.registered.find(a => a.UUID === uuid);
  assert.ok(outdoor);
  assert.equal(outdoor.getService(S().TemperatureSensor).getCharacteristic(C().CurrentTemperature).value, 7);
});

test('turning the separate outdoor accessory off removes it', async () => {
  const old = new api.platformAccessory('Lounge Outdoor', api.hap.uuid.generate('melview-outdoor:123'));
  await launch({ outdoorTemperature: true }, [old]);
  for (let i = 0; i < 50 && api.unregistered.length === 0; i++) {
    await sleep(10);
  }
  assert.deepEqual(api.unregistered.map(a => a.displayName), ['Lounge Outdoor']);
});

test('room temperature can be its own accessory, alongside the AC', async () => {
  const { platform, accessory } = await launch({ roomTemperatureAccessory: true });
  const room = api.registered.find(a => a.UUID === api.hap.uuid.generate('melview-room:123'));
  assert.ok(room, 'separate accessory registered');
  assert.equal(room.displayName, 'Lounge Temperature');
  const sensor = room.getService(S().TemperatureSensor);
  assert.equal(sensor.getCharacteristic(C().CurrentTemperature).value, Number(fake.state.roomtemp));
  assert.ok(accessory.getService(S().HeaterCooler), 'the AC tile is unchanged');
  fake.state.roomtemp = '23.5';
  await platform['pollAll']();
  assert.equal(sensor.getCharacteristic(C().CurrentTemperature).value, 23.5);
});

test('no room temperature accessory unless switched on', async () => {
  await launch();
  assert.equal(api.registered.find(a => a.UUID === api.hap.uuid.generate('melview-room:123')), undefined);
});

test('short-cycle guard settings: off by default, minutes from 1 to 30', async () => {
  const { readConfig } = await import('../dist/config.js');
  const base = { platform: 'x' };
  assert.equal(readConfig(base).shortCycleGuard, false);
  assert.equal(readConfig(base).minOffMinutes, 3);
  assert.equal(readConfig(base).minRunMinutes, 5);
  assert.equal(readConfig({ ...base, minOffMinutes: 0 }).minOffMinutes, 1);
  assert.equal(readConfig({ ...base, minRunMinutes: 99 }).minRunMinutes, 30);
  assert.equal(readConfig({ ...base, minRunMinutes: 'x' }).minRunMinutes, 5);
});

test('one unit failing to set up does not stop the others being added and polled', async () => {
  fake.extraBuildings = [{ buildingid: '77', building: 'Beach House', units: [{ unitid: '456', room: 'Deck' }] }];
  fake.failCapsFor = new Set(['456']);
  const { platform, log } = await launch();
  for (let i = 0; i < 50 && !log.lines.some(l => /Trying the 1 unit/.test(l)); i++) {
    await sleep(10);
  }
  assert.ok(log.lines.some(l => /Deck: could not be set up yet/.test(l)), log.lines.join('\n'));
  assert.equal(api.registered.length, 1, 'Lounge is still added');
  assert.ok(platform['pollTimer'], 'polling started for the healthy unit');
  fake.failCapsFor.clear();
  await platform['discover']();
  assert.equal(api.registered.length, 2, 'Deck is added on the retry');
});

test('a Wi-Fi battery linked by an older version is unlinked from the AC', async () => {
  const old = new api.platformAccessory('Lounge', api.hap.uuid.generate('melview:123'));
  old.context.unitId = '123';
  const hc = old.addService(new (S().HeaterCooler)('Lounge'));
  const battery = old.addService(new (S().Battery)('Lounge Wi-Fi', 'wifi'));
  hc.addLinkedService(battery);
  const { accessory } = await launch({ wifiSignal: true }, [old]);
  for (let i = 0; i < 50 && accessory.getService(S().HeaterCooler).linkedServices.length > 0; i++) {
    await sleep(10);
  }
  assert.equal(accessory.getService(S().HeaterCooler).linkedServices.length, 0);
  assert.ok(accessory.getServiceById(S().Battery, 'wifi'), 'the battery itself stays');
});
