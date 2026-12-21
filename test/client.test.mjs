import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MelviewClient, MelviewAuthError, MelviewError, parseAuthCookie, APP_VERSION } from '../dist/melview/client.js';
import { FakeMelview, quietLog } from './helpers.mjs';

const make = (fake, extra = {}) => new MelviewClient({ user: 'a@b.c', password: 'pw', log: quietLog, fetch: fake.fetch, ...extra });

test('parses the auth cookie and its expiry', () => {
  const c = parseAuthCookie(['other=1', 'auth=xyz=; expires=Wed, 01 Jan 2031 00:00:00 GMT; path=/']);
  assert.equal(c.value, 'xyz=');
  assert.equal(c.expires, Date.parse('2031-01-01T00:00:00Z'));
});

test('logs in once, sends JSON with the current app version, and reuses the cookie', async () => {
  const fake = new FakeMelview();
  const client = make(fake);
  await Promise.all([client.status('123'), client.status('123'), client.capabilities('123')]);
  const logins = fake.calls.filter(c => c.url.endsWith('login.aspx'));
  assert.equal(logins.length, 1, 'parallel calls share one login');
  assert.equal(logins[0].body.appversion, APP_VERSION);
  assert.equal(logins[0].headers['Content-Type'], 'application/json');
  const status = fake.calls.find(c => c.url.endsWith('unitcommand.aspx'));
  assert.equal(status.headers.Cookie, 'auth=goodcookie');
  assert.equal(status.body.v, 3);
});

test('logs in again when Melview ends the session with 503', async () => {
  const fake = new FakeMelview();
  const client = make(fake);
  await client.status('123');
  fake.sessionDead = true;
  const s = await client.status('123');
  assert.equal(s.power, 1);
  assert.equal(fake.calls.filter(c => c.url.endsWith('login.aspx')).length, 2);
});

test('rejected password raises an auth error and backs off', async () => {
  const fake = new FakeMelview();
  fake.cookie = 'auth=; expires=Fri, 01 Jan 1999 00:00:00 GMT; path=/';
  const client = make(fake);
  await assert.rejects(client.status('123'), MelviewAuthError);
  await assert.rejects(client.status('123'), MelviewAuthError);
  assert.equal(fake.calls.filter(c => c.url.endsWith('login.aspx')).length, 1, 'no second login during back-off');
});

test('network failure and bad JSON become MelviewError, not crashes', async () => {
  const client = make({ fetch: async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; } });
  await assert.rejects(client.status('123'), /timed out/);
  const fake = new FakeMelview();
  const orig = fake.fetch;
  const c2 = make({ fetch: async (u, i) => (String(u).endsWith('unitcommand.aspx') ? new Response('<html>', { status: 200 }) : orig(u, i)) });
  await assert.rejects(c2.status('123'), MelviewError);
});

test('every cloud request has a timeout and refuses redirects', async () => {
  const fake = new FakeMelview();
  const seen = [];
  const client = make({ fetch: (u, i) => { seen.push(i); return fake.fetch(u, i); } });
  await client.status('123');
  for (const init of seen) {
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.redirect, 'error');
  }
});
