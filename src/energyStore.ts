import { promises as fs } from 'node:fs';
import path from 'node:path';

import { EnergyLedger } from './melview/energy.js';

/** Where a unit's energy total is kept, under the Homebridge storage folder. */
export function ledgerPath(storagePath: string, unitId: string): string {
  const safeId = unitId.replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(storagePath, 'mitsubishi-aunz', `energy-${safeId}.json`);
}

/** Load a saved total, or start a new one if there is none (or it can't be read). */
export async function loadLedger(file: string): Promise<EnergyLedger> {
  try {
    return new EnergyLedger(JSON.parse(await fs.readFile(file, 'utf8')));
  } catch {
    return new EnergyLedger();
  }
}

/** Save atomically, so a crash mid-write can't leave a half-written file. */
export async function saveLedger(file: string, ledger: EnergyLedger): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(ledger.toJSON()));
  await fs.rename(tmp, file);
}
