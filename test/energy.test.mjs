import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EnergyLedger } from '../dist/melview/energy.js';
import { MelviewClient } from '../dist/melview/client.js';
import { FakeMelview, quietLog } from './helpers.mjs';

const hour = (d, h, used) => ({ date: `2026-12-${String(d).padStart(2, '0')} ${String(h).padStart(2, '0')}:00:00`, used });

test('ledger sums hours and never goes backwards', () => {
  const l = new EnergyLedger();
  assert.equal(l.add([hour(20, 1, 300), hour(20, 2, 500)]), true);
  assert.equal(l.totalWh, 800);
  assert.equal(l.add([hour(20, 1, 200)]), false, 'a lower revision is ignored');
  assert.equal(l.add([hour(20, 2, 600)]), true, 'a higher revision raises the total');
  assert.equal(l.totalWh, 900);
  assert.equal(l.add([hour(20, 1, 300), hour(20, 2, 600)]), false, 'repeating a report changes nothing');
});

test('old hours fold into the settled total and survive a save', () => {
  const l = new EnergyLedger();
  l.add([hour(10, 0, 1000), hour(20, 0, 100)]);
  const saved = JSON.parse(JSON.stringify(l.toJSON()));
  assert.equal(saved.settledWh, 1000);
  assert.deepEqual(Object.keys(saved.open), ['2026-12-20 00:00:00']);
  const restored = new EnergyLedger(saved);
  assert.equal(restored.totalWh, 1100);
  assert.equal(restored.add([hour(10, 0, 5000)]), false, 'settled hours are not counted again');
});

test('energy report is requested hourly and bad rows are skipped', async () => {
  const fake = new FakeMelview();
  fake.energy = [hour(20, 1, 400), { date: 'bad' }, { date: '2026-12-20 02:00:00', used: 'x' }, hour(20, 3, 0)];
  const client = new MelviewClient({ user: 'a', password: 'b', log: quietLog, fetch: fake.fetch });
  const rows = await client.energyReport('123', '2026-12-20', 48);
  assert.deepEqual(rows, [{ date: '2026-12-20 01:00:00', used: 400 }, { date: '2026-12-20 03:00:00', used: 0 }]);
  const call = fake.calls.find(c => c.url.endsWith('energyreport.aspx'));
  assert.deepEqual(call.body, { unitid: '123', period: 'D', startdate: '2026-12-20', rows: 48, v: 5 });
});

test('a tampered or corrupt saved ledger is cleaned on load, and absurd hours are ignored', () => {
  const ledger = new EnergyLedger({
    settledWh: 'lots',
    open: { '2026-12-20 01:00:00': '400', 'not a date': 5, '2026-12-20 02:00:00': -3, '2026-12-20 03:00:00': 1e12 },
  });
  assert.equal(ledger.totalWh, 400);
  ledger.add([{ date: '2026-12-20 04:00:00', used: 900_000 }]);
  assert.equal(ledger.totalWh, 400);
});
