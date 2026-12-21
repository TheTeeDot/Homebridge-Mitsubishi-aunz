/**
 * Feeds the plugin random, malformed and hostile Melview replies and checks
 * that nothing escapes: no thrown errors outside the plugin, no unhandled
 * rejections, no commands built from injected values, no LAN calls to odd hosts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { MelviewPlatform } from '../dist/platform.js';
import { FakeMelview, capturingLog, sleep, CAPS, STATE } from './helpers.mjs';

/** Set FUZZ_ROUNDS for a longer run; 60 keeps the normal test run quick. */
const ROUNDS = Number(process.env.FUZZ_ROUNDS) || 60;
let seed = Number(process.env.FUZZ_SEED) || 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = a => a[Math.floor(rand() * a.length)];
const junk = () => pick([
  null, undefined, '', 0, -1, 1e308, NaN, 'NaN', '--', '999999', true, [], {}, '__proto__',
  { __proto__: { polluted: 1 } }, '1,PW0', '../../etc/passwd', '<ESV>x</ESV>', 'x'.repeat(5000), '203.0.113.5', 'evil.com/x?',
]);
const mutate = obj => {
  const o = JSON.parse(JSON.stringify(obj));
  for (const k of Object.keys(o)) {
    if (rand() < 0.4) o[k] = junk();
  }
  if (rand() < 0.2) o.zones = [{ zoneid: junk(), name: junk(), status: junk(), display: junk() }];
  return o;
};

let unhandled = [];
const onUnhandled = e => unhandled.push(e);
before(() => process.on('unhandledRejection', onUnhandled));
after(() => process.off('unhandledRejection', onUnhandled));

test('hostile replies never escape the plugin', async () => {
  const realFetch = globalThis.fetch;
  for (let round = 0; round < ROUNDS; round++) {
    const fake = new FakeMelview();
    const smartHosts = [];
    const base = fake.fetch;
    fake.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/smart')) {
        smartHosts.push(new URL(u).hostname);
        return new Response('ok');
      }
      const ep = u.split('/').pop();
      const r = rand();
      if (r < 0.08) return new Response('<html>oops', { status: 200 });
      if (r < 0.12) return new Response('', { status: pick([401, 500, 503, 302]) });
      if (r < 0.15) throw new TypeError('network');
      if (ep === 'unitcapabilities.aspx' && r < 0.6) return fake.json(mutate(CAPS));
      if (ep === 'unitcommand.aspx' && r < 0.6) return fake.json({ ...mutate(STATE), lc: junk() });
      if (ep === 'rooms.aspx' && r < 0.3) return fake.json(pick([{}, [{ units: junk() }], [{ units: [{ unitid: junk(), room: junk() }] }]]));
      if (ep === 'energyreport.aspx' && r < 0.6) return fake.json({ energy: [{ date: junk(), used: junk() }] });
      return base(url, init);
    };
    globalThis.fetch = fake.fetch;
    const api = new HomebridgeAPI();
    api.registerPlatformAccessories = () => {};
    api.unregisterPlatformAccessories = () => {};
    api.updatePlatformAccessories = () => {};
    const config = { user: 'a', password: 'b', dryModeSwitch: true, fanModeSwitch: true, autoFanSwitch: true, horizontalSwing: true,
      outdoorTemperature: true, defrostSensor: true, faultSensor: true, vanePositions: true };
    const platform = new MelviewPlatform(capturingLog(), config, api);
    api.emit('didFinishLaunching');
    await sleep(5);
    for (const h of platform['handlers'].values()) {
      await h.unit.poll(true);
      // Poke a few HomeKit writes; failures must come back as HAP errors, not crashes.
      await h.unit.send({ key: 'PW', text: 'PW1' }).catch(() => {});
    }
    await sleep(450);
    for (const cmd of fake.commands()) {
      assert.match(cmd, /^(PW[01]|MD\d|TS-?[\d.]+|FS\d|AV\d+|AH\d+|Z\d{1,3}[01])(,(PW[01]|MD\d|TS-?[\d.]+|FS\d|AV\d+|AH\d+|Z\d{1,3}[01]))*$/,
        `round ${round}: unexpected command ${cmd}`);
    }
    for (const host of smartHosts) {
      assert.match(host, /^(10|172|192|169)\./, `round ${round}: LAN call to ${host}`);
    }
    api.emit('shutdown');
  }
  globalThis.fetch = realFetch;
  assert.equal(({}).polluted, undefined, 'no prototype pollution');
  assert.deepEqual(unhandled, []);
});
