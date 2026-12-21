import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../dist/melview/capabilities.js';
import { wifiPercent } from '../dist/melview/capabilities.js';
import { joinCommands, power, mode, temperature, fanSpeed, zone } from '../dist/melview/commands.js';

test('fan codes follow the unit fanstage', () => {
  assert.deepEqual(c.fanSpeedCodes({ fanstage: 3 }), [2, 3, 5]);
  assert.deepEqual(c.fanSpeedCodes({ fanstage: 4 }), [2, 3, 5, 6]);
  assert.deepEqual(c.fanSpeedCodes({ fanstage: 5 }), [1, 2, 3, 5, 6]);
  assert.deepEqual(c.fanSpeedCodes({ fanstage: 0 }), []);
  assert.deepEqual(c.fanSpeedCodes({ fanstage: 9 }), [2, 3, 5]);
});

test('percent maps onto the unit speeds and 0% sends nothing', () => {
  const caps = { fanstage: 3 };
  assert.equal(c.percentToFanCode(caps, 0), undefined);
  assert.equal(c.percentToFanCode(caps, 1), 2);
  assert.equal(c.percentToFanCode(caps, 33), 2);
  assert.equal(c.percentToFanCode(caps, 34), 3);
  assert.equal(c.percentToFanCode(caps, 100), 5);
  assert.equal(c.fanCodeToPercent(caps, 5), 100);
  assert.equal(c.fanCodeToPercent(caps, 0), undefined, 'auto is not a slider position');
  assert.equal(c.fanCodeToPercent(caps, 1), undefined, 'code 1 is invalid on a 3-speed unit');
  assert.equal(c.rotationStep({ fanstage: 5 }), 20);
  assert.equal(c.rotationStep({ fanstage: 3 }), 1);
  const five = { fanstage: 5 };
  for (const code of c.fanSpeedCodes(five)) {
    assert.equal(c.percentToFanCode(five, c.fanCodeToPercent(five, code)), code);
  }
});

test('modes come from capabilities', () => {
  assert.deepEqual(c.supportedModes({ hascoolonly: 1 }), { heat: false, cool: true, auto: false, dry: true, fan: true });
  assert.equal(c.supportedModes({ hasautomode: 0 }).auto, false);
  assert.equal(c.supportedModes({}).auto, true);
});

test('temperature step and range honour halfdeg and max', () => {
  const caps = { halfdeg: 0, max: { 1: { min: 10, max: 28 } } };
  assert.equal(c.temperatureStep(caps), 1);
  assert.equal(c.normaliseTemperature(caps, 1, 21.5), 22);
  assert.equal(c.normaliseTemperature(caps, 1, 35), 28);
  assert.equal(c.normaliseTemperature({ halfdeg: 1 }, 3, 21.4), 21.5);
  assert.deepEqual(c.temperatureRange({}, 3), { min: 16, max: 31 });
});

test('activity uses standby and room vs target', () => {
  const base = { power: 1, setmode: 1, settemp: '21', roomtemp: '18', fault: '', error: 'ok', setfan: 0 };
  assert.equal(c.currentActivity(base), 'heating');
  assert.equal(c.currentActivity({ ...base, standby: 1 }), 'idle');
  assert.equal(c.currentActivity({ ...base, roomtemp: '22' }), 'idle');
  assert.equal(c.currentActivity({ ...base, power: 0 }), 'inactive');
  assert.equal(c.currentActivity({ ...base, setmode: 3, roomtemp: '25' }), 'cooling');
  assert.equal(c.currentActivity({ ...base, setmode: 8, roomtemp: '25' }), 'cooling');
});

test('temperatures that are not numbers are ignored', () => {
  assert.equal(c.parseTemperature(''), undefined);
  assert.equal(c.parseTemperature('--'), undefined);
  assert.equal(c.parseTemperature('21.5'), 21.5);
});

test('commands merge per key with power first', () => {
  assert.equal(joinCommands([temperature(20), mode(1), temperature(21.5), power(true)]), 'PW1,MD1,TS21.5');
  assert.equal(joinCommands([fanSpeed(3), zone(2, true), zone(3, false)]), 'FS3,Z21,Z30');
});

test('Wi-Fi signal maps dBm to a percentage', () => {
  assert.equal(wifiPercent('-30'), 100);
  assert.equal(wifiPercent(-90), 0);
  assert.equal(wifiPercent('-60'), 50);
  assert.equal(wifiPercent(-120), 0);
  assert.equal(wifiPercent(-10), 100);
  assert.equal(wifiPercent('75'), 75);
  assert.equal(wifiPercent('3'), 75, 'Melview reports bars');
  assert.equal(wifiPercent('4'), 100);
  assert.equal(wifiPercent('5'), 100);
  assert.equal(wifiPercent('1'), 25);
  assert.equal(wifiPercent('0'), 0);
  assert.equal(wifiPercent('250'), undefined);
  assert.equal(wifiPercent(''), undefined);
  assert.equal(wifiPercent(undefined), undefined);
  assert.equal(wifiPercent({}), undefined);
});
