import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { API, Characteristic, Logging, Service, WithUUID } from 'homebridge';

import { MelviewClient } from './melview/client.js';
import { EnergyLedger, localDate } from './melview/energy.js';
import { MelviewUnit } from './melview/unit.js';

const ENERGY_POLL_MS = 15 * 60_000;
const EVE_CONSUMPTION = 'E863F10D-079E-48FF-8F27-9C2605A29F52';
const EVE_TOTAL_CONSUMPTION = 'E863F10C-079E-48FF-8F27-9C2605A29F52';

type CharacteristicClass = WithUUID<new () => Characteristic>;
const classes = new WeakMap<object, { consumption: CharacteristicClass; total: CharacteristicClass }>();

/** Eve's power (W) and total energy (kWh) characteristics, made once per HAP instance. */
function eveCharacteristics(api: API) {
  let found = classes.get(api.hap);
  if (!found) {
    const { Characteristic: C, Formats, Perms } = api.hap;
    const make = (name: string, uuid: string, unit: string) => {
      const Eve = class extends C {
        static readonly UUID = uuid;
        constructor() {
          super(name, uuid, {
            format: Formats.FLOAT, unit, minValue: 0, maxValue: 1_000_000, minStep: 0.01,
            perms: [Perms.PAIRED_READ, Perms.NOTIFY],
          });
          this.value = this.getDefaultValue();
        }
      };
      return Eve as unknown as CharacteristicClass;
    };
    found = {
      consumption: make('Consumption', EVE_CONSUMPTION, 'W'),
      total: make('Total Consumption', EVE_TOTAL_CONSUMPTION, 'kWh'),
    };
    classes.set(api.hap, found);
  }
  return found;
}

/**
 * Energy for HomeKit mode, shown in the Eve app (Apple Home doesn't show it):
 * total kWh from Melview's hourly energy report, and the average watts over
 * the latest reported hour. Only for units with Mitsubishi energy monitoring.
 */
export class EveEnergy {
  private ledger?: EnergyLedger;
  private timer?: NodeJS.Timeout;
  private disposed = false;
  private readonly consumption: Characteristic;
  private readonly total: Characteristic;

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    private readonly client: MelviewClient,
    private readonly unit: MelviewUnit,
    service: Service,
  ) {
    const { consumption, total } = eveCharacteristics(api);
    if (!service.testCharacteristic(consumption.UUID)) {
      service.addOptionalCharacteristic(consumption);
    }
    if (!service.testCharacteristic(total.UUID)) {
      service.addOptionalCharacteristic(total);
    }
    this.consumption = service.getCharacteristic(consumption);
    this.total = service.getCharacteristic(total);
  }

  /** Remove the Eve characteristics from a service when the setting is turned off. */
  static remove(api: API, service: Service): void {
    const { consumption, total } = eveCharacteristics(api);
    for (const type of [consumption, total]) {
      const existing = service.characteristics.find(c => c.UUID === type.UUID);
      if (existing) {
        service.removeCharacteristic(existing);
      }
    }
  }

  private get ledgerFile(): string {
    const safeId = this.unit.id.replace(/[^A-Za-z0-9_-]/g, '_');
    return path.join(this.api.user.storagePath(), 'mitsubishi-aunz', `energy-${safeId}.json`);
  }

  async start(): Promise<void> {
    try {
      this.ledger = new EnergyLedger(JSON.parse(await fs.readFile(this.ledgerFile, 'utf8')));
    } catch {
      this.ledger = new EnergyLedger();
    }
    this.push();
    await this.poll();
  }

  async poll(): Promise<void> {
    if (!this.ledger || this.disposed) {
      return;
    }
    try {
      const yesterday = new Date(Date.now() - 24 * 3600_000);
      const buckets = await this.client.energyReport(this.unit.id, localDate(yesterday), 48);
      if (this.ledger.add(buckets)) {
        await this.save();
        this.push();
        this.log.debug(`${this.unit.name}: energy total ${(this.ledger.totalWh / 1000).toFixed(1)} kWh`);
      }
    } catch (e) {
      this.log.debug(`${this.unit.name}: energy report unavailable: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (!this.disposed) {
        this.timer = setTimeout(() => void this.poll(), ENERGY_POLL_MS);
        this.timer.unref?.();
      }
    }
  }

  private push(): void {
    if (!this.ledger) {
      return;
    }
    this.total.updateValue(Math.round(this.ledger.totalWh / 10) / 100); // kWh, 2 decimals
    this.consumption.updateValue(Math.round(this.ledger.latestHourWh)); // Wh in one hour = average W
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.ledgerFile), { recursive: true });
    const tmp = this.ledgerFile + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(this.ledger!.toJSON()));
    await fs.rename(tmp, this.ledgerFile);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
