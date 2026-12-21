import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('../homebridge-ui/server.js', import.meta.url));
const stub = fileURLToPath(new URL('./ui-fetch-stub.mjs', import.meta.url));

function ask(body, env = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(server, [], { execArgv: ['--import', stub], env: { ...process.env, ...env }, stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, 10_000);
    child.on('message', m => {
      if (m.action === 'ready') {
        child.send({ action: 'request', requestId: 'r1', path: '/units', body });
      } else if (m.action === 'response') {
        clearTimeout(timer);
        child.kill();
        resolve(m.payload);
      }
    });
  });
}

test('settings page lists buildings and units, cleaned up', async () => {
  const reply = await ask({ user: 'a@b.c', password: 'pw' });
  assert.equal(reply.success, true);
  assert.deepEqual(reply.data, [
    { id: '1', name: 'Home', units: [{ id: '123', name: 'Lounge' }] },
    { id: '77', name: 'Beach House', units: [{ id: '456', name: 'Deck' }] },
  ]);
});

test('settings page asks for a login first', async () => {
  const reply = await ask({ user: '', password: '' });
  assert.equal(reply.success, false);
  assert.match(reply.data.message, /email and password/);
});

test('settings page reports a rejected login without detail', async () => {
  const reply = await ask({ user: 'a@b.c', password: 'wrong' }, { UI_BAD_LOGIN: '1' });
  assert.equal(reply.success, false);
  assert.match(reply.data.message, /rejected/);
});
