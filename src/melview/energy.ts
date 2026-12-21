import { MelviewEnergyBucket } from './types.js';

/** Hours that Melview may still revise. Older hours are folded into the settled total. */
const OPEN_HOURS = 72;

export interface EnergyLedgerData {
  /** Wh from hours that can no longer change. */
  settledWh: number;
  /** Latest hour folded into settledWh ("yyyy-MM-dd HH:mm:ss"). */
  settledThrough?: string;
  /** Recent hours by their date string, in Wh. */
  open: Record<string, number>;
}

/** Hour keys sort correctly as strings; parse them as UTC only to measure distance between them. */
const hourValue = (key: string) => Date.parse(key.replace(' ', 'T') + 'Z');

/**
 * Turns Melview's hourly usage into the ever-increasing total that Matter's
 * cumulative energy reading needs. A revised hour can only raise the total,
 * so the reading never goes backwards.
 */
export class EnergyLedger {
  private data: EnergyLedgerData;

  constructor(data?: Partial<EnergyLedgerData>) {
    this.data = {
      settledWh: Number(data?.settledWh) || 0,
      settledThrough: data?.settledThrough,
      // A prototype-less object, so a hostile key can't reach Object.prototype.
      open: Object.assign(Object.create(null) as Record<string, number>, data?.open ?? {}),
    };
  }

  /** Merge a report. Returns true if the total changed. */
  add(buckets: MelviewEnergyBucket[]): boolean {
    const before = this.totalWh;
    for (const { date, used } of buckets) {
      if (!Number.isFinite(hourValue(date))) {
        continue;
      }
      if (this.data.settledThrough && date <= this.data.settledThrough) {
        continue;
      }
      if (used > (this.data.open[date] ?? 0)) {
        this.data.open[date] = used;
      }
    }
    this.fold();
    return this.totalWh !== before;
  }

  private fold(): void {
    const keys = Object.keys(this.data.open).sort();
    if (keys.length === 0) {
      return;
    }
    const newest = hourValue(keys[keys.length - 1]);
    for (const key of keys) {
      if (newest - hourValue(key) < OPEN_HOURS * 3600_000) {
        break;
      }
      this.data.settledWh += this.data.open[key];
      this.data.settledThrough = key;
      delete this.data.open[key];
    }
  }

  get totalWh(): number {
    return this.data.settledWh + Object.values(this.data.open).reduce((a, b) => a + b, 0);
  }

  /** Wh in the most recent reported hour (0 when there is none). */
  get latestHourWh(): number {
    const keys = Object.keys(this.data.open).sort();
    return keys.length > 0 ? this.data.open[keys[keys.length - 1]] : 0;
  }

  toJSON(): EnergyLedgerData {
    return { ...this.data, open: { ...this.data.open } };
  }
}

/** yyyy-MM-dd for a date in a given UTC offset (minutes). Defaults to NZ/AU-friendly local time of the host. */
export function localDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
