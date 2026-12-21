import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateIPv4, isLocalKey, isSafeId, isZoneId, homeKitName } from '../dist/melview/validate.js';
import { MelviewClient } from '../dist/melview/client.js';
import { FakeMelview, quietLog } from './helpers.mjs';

test('only private IPv4 addresses are used for the LAN hop', () => {
  for (const ok of ['192.168.1.5', '10.0.0.2', '172.16.4.4', '172.31.255.1', '169.254.1.1']) assert.ok(isPrivateIPv4(ok), ok);
  for (const bad of ['8.8.8.8', '127.0.0.1', '172.32.0.1', 'evil.com', '192.168.1.5/x', '192.168.1.5:80', '999.1.1.1', '', undefined]) {
    assert.equal(isPrivateIPv4(bad), false, String(bad));
  }
});

test('ids and keys that could inject commands or paths are rejected', () => {
  assert.ok(isLocalKey('QUJD+/='));
  assert.equal(isLocalKey('abc</ESV><x>'), false);
  assert.ok(isSafeId('123456') && isSafeId(42));
  assert.equal(isSafeId('../../etc'), false);
  assert.equal(isSafeId('1,PW0'), false);
  assert.ok(isZoneId(3) && isZoneId('12'));
  assert.equal(isZoneId('1,PW0'), false);
});

test('names are made safe for HomeKit', () => {
  assert.equal(homeKitName("Kid's Room"), "Kid's Room");
  assert.equal(homeKitName('  🔥Lounge (main)! '), 'Lounge main');
  assert.equal(homeKitName('***'), 'Air conditioner');
});

test('a LAN hop to a public address is never made', async () => {
  const fake = new FakeMelview();
  const client = new MelviewClient({ user: 'a', password: 'b', log: quietLog, fetch: fake.fetch });
  assert.equal(await client.sendLocal('203.0.113.9', 'QUJD'), true);
  assert.equal(fake.calls.length, 0);
});

test('oversized replies are refused', async () => {
  const fake = new FakeMelview();
  const big = async (u, i) => (String(u).endsWith('unitcommand.aspx')
    ? new Response('x'.repeat(2 * 1024 * 1024), { status: 200 })
    : fake.fetch(u, i));
  const client = new MelviewClient({ user: 'a', password: 'b', log: quietLog, fetch: big });
  await assert.rejects(client.status('123'), /oversized/);
});
