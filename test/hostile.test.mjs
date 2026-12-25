/** Malformed or hostile Melview replies: Homebridge keeps running and accessories are kept. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { MelviewPlatform } from '../dist/platform.js';
import { MelviewClient } from '../dist/melview/client.js';
import { cleanUnitReply, logText } from '../dist/melview/validate.js';
import { FakeMelview, capturingLog, quietLog, sleep } from './helpers.mjs';

async function start(fake, cached = [], config = {}) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  const api = new HomebridgeAPI();
  const removed = [];
  api.registerPlatformAccessories = () => {};
  api.updatePlatformAccessories = () => {};
  api.unregisterPlatformAccessories = (_p, _n, list) => removed.push(...list);
  const log = capturingLog();
  const platform = new MelviewPlatform(log, { user: 'a', password: 'b', ...config }, api);
  cached.forEach(a => platform.configureAccessory(a));
  api.emit('didFinishLaunching');
  await sleep(50);
  return { platform, log, removed, stop: () => { api.emit('shutdown'); globalThis.fetch = realFetch; } };
}

const hostile = {
  'zones not a list': f => { f.state.zones = {}; },
  'null zone': f => { f.state.zones = [null]; },
  'fault that cannot be text': f => { f.state.fault = { toString: 1, valueOf: 1 }; },
  'null capabilities': f => { f.caps = null; },
  'capabilities with odd nesting': f => { f.caps = { ...f.caps, max: { 1: null, 3: 'x' }, zones: 'x', fanstage: { toString: 1 } }; },
};
for (const [name, spoil] of Object.entries(hostile)) {
  test(`a command survives a malformed reply: ${name}`, async () => {
    const unhandled = [];
    const note = e => unhandled.push(e);
    process.on('unhandledRejection', note);
    const fake = new FakeMelview();
    fake.state.zones = [{ zoneid: 1, name: 'Bed', status: 1 }];
    const { platform, stop } = await start(fake);
    const unit = [...platform['handlers'].values()][0].unit;
    spoil(fake);
    await unit.refreshCapabilities().catch(() => {});
    await unit.send({ key: 'PW', text: 'PW0' }).catch(() => {});
    await unit.poll(true);
    await sleep(50);
    stop();
    process.off('unhandledRejection', note);
    assert.deepEqual(unhandled, []);
    assert.ok(unit.caps, 'capabilities are never null');
  });
}

test('a listener that throws does not escape the unit', async () => {
  const { platform, log, stop } = await start(new FakeMelview());
  const unit = [...platform['handlers'].values()][0].unit;
  unit.on('update', () => { throw new Error('listener broke'); });
  await unit.poll(true);
  stop();
  assert.ok(log.lines.some(l => l.includes('listener broke')));
});

for (const [name, list] of Object.entries({
  'no buildings': [], 'a building without units': [{ buildingid: '1', building: 'Home', units: [] }],
})) {
  test(`accessories are kept when Melview lists ${name}`, async () => {
    const first = await start(new FakeMelview());
    const cached = [...first.platform['cached'].values()];
    first.stop();
    assert.equal(cached.length, 1);
    const fake = new FakeMelview();
    const base = fake.fetch;
    fake.fetch = async (u, i) => (String(u).endsWith('rooms.aspx') ? fake.json(list) : base(u, i));
    const second = await start(fake, cached);
    second.stop();
    assert.deepEqual(second.removed, []);
    assert.ok(second.platform['retryTimer'], 'tries again');
    assert.ok(second.log.lines.some(l => l.includes('being kept')));
  });
}

test('ignoring every building still removes its accessories', async () => {
  const first = await start(new FakeMelview());
  const cached = [...first.platform['cached'].values()];
  first.stop();
  const second = await start(new FakeMelview(), cached, { ignoreBuildings: ['Home'] });
  second.stop();
  assert.equal(second.removed.length, 1);
});

test('text from Melview cannot add log lines or terminal codes', async () => {
  const fake = new FakeMelview();
  fake.caps.modelname = 'X\n[Homebridge] forged \x1b[2J\x9b2J';
  fake.caps.adaptortype = 'a\u2028b';
  fake.caps.fanstage = '3\nforged';
  fake.caps.error = 'bad\nforged';
  const { platform, log, stop } = await start(fake);
  const base = fake.fetch;
  const client = platform['client'];
  client.fetchFn = async (u, i) => (String(i?.body).includes('PW1') ? fake.json({ error: 'no\nforged' }) : base(u, i));
  await assert.rejects(client.command('123', 'PW1'), e => !e.message.includes('\n'));
  stop();
  for (const line of log.lines) {
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f\u2028]/);
  }
  assert.equal(logText('Café 21°'), 'Café 21°');
});

test('a compressed reply is cut off at the limit, not unpacked first', async () => {
  const bomb = zlib.gzipSync(Buffer.alloc(200 * 1024 * 1024, 32));
  const server = http.createServer((q, r) => {
    if (q.url.endsWith('login.aspx')) {
      r.setHeader('set-cookie', 'auth=x');
      return r.end('{}');
    }
    r.setHeader('content-encoding', 'gzip');
    r.end(bomb);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const local = `http://127.0.0.1:${server.address().port}`;
  const client = new MelviewClient({
    user: 'a', password: 'b', log: quietLog, fetch: (u, i) => fetch(String(u).replace('https://api.melview.net', local), i),
  });
  const before = process.memoryUsage().rss;
  await assert.rejects(client.buildings(), /oversized/);
  const grown = (process.memoryUsage().rss - before) / 1024 / 1024;
  server.closeAllConnections();
  server.close();
  assert.ok(grown < 100, `memory grew ${Math.round(grown)} MB`);
});

test('normal replies pass through the clean-up unchanged', () => {
  const reply = { power: 1, fault: '', id: null, zones: [{ zoneid: 1, name: 'Bed', status: 1 }], max: { 1: { min: 10, max: 31 } } };
  assert.deepEqual(cleanUnitReply(reply), reply);
  assert.equal(cleanUnitReply(null), undefined);
  assert.equal(cleanUnitReply([]), undefined);
});
