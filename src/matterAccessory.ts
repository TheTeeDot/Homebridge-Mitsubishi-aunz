import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { API, Logging, MatterAccessory } from 'homebridge';

import {
  currentActivity, FAN_AUTO, hasFault, isDefrosting, fanCodeToPercent, fanSpeedCodes, hasAutoFan, normaliseTemperature, parseTemperature,
  percentToFanCode, supportedModes, temperatureRange,
} from './melview/capabilities.js';
import { MelviewClient } from './melview/client.js';
import * as cmd from './melview/commands.js';
import { EnergyLedger, localDate } from './melview/energy.js';
import { Mode } from './melview/types.js';
import { MelviewUnit } from './melview/unit.js';
import { homeKitName, modelName, isZoneId } from './melview/validate.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/** Matter Thermostat SystemMode values. */
export const SystemMode = { OFF: 0, AUTO: 1, COOL: 3, HEAT: 4, FAN_ONLY: 7, DRY: 8 } as const;
/** Matter FanControl FanMode values. */
export const FanMode = { OFF: 0, LOW: 1, MEDIUM: 2, HIGH: 3, ON: 4, AUTO: 5 } as const;

const ENERGY_POLL_MS = 15 * 60_000;

export interface MatterOptions {
  autoMode: boolean;
  energy: boolean;
  outdoorTemperature: boolean;
  zones: boolean;
  defrostSensor: boolean;
  faultSensor: boolean;
}

const toMatterTemp = (c: number) => Math.round(c * 100);

/**
 * Publishes one Melview unit as a Matter Room Air Conditioner, with optional
 * fan control and a cumulative energy reading for the Apple Home Energy view.
 */
export class MelviewMatterAccessory {
  readonly uuid: string;
  private readonly withEnergy: boolean;
  private readonly withFan: boolean;
  private readonly autoMode: boolean;
  private readonly options: MatterOptions;
  private ledger?: EnergyLedger;
  private energyTimer?: NodeJS.Timeout;
  private lastHvacMode: Mode.HEAT | Mode.COOL | Mode.AUTO;
  private lastManualFan?: number;
  private readonly onUpdate = () => void this.pushState();
  private reachable = true;
  private disposed = false;

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    private readonly client: MelviewClient,
    readonly unit: MelviewUnit,
    options: MatterOptions,
  ) {
    const caps = unit.caps;
    const modes = supportedModes(caps);
    this.uuid = api.hap.uuid.generate(`melview-matter:${unit.id}`);
    this.options = options;
    this.autoMode = options.autoMode && modes.auto;
    this.withFan = fanSpeedCodes(caps).length > 0;
    this.withEnergy = options.energy && caps.hasenergy === 1;
    this.lastHvacMode = modes.heat ? Mode.HEAT : Mode.COOL;
  }

  private get matter() {
    return this.api.matter!;
  }

  /** Build the accessory to register. Matter needs it registered again on every start. */
  build(cachedContext?: Record<string, unknown>): MatterAccessory {
    const caps = this.unit.caps;
    const modes = supportedModes(caps);
    const reqs = this.matter.deviceRequirements.RoomAirConditioner;
    const features = [...(modes.heat ? ['Heating'] : []), 'Cooling', ...(this.autoMode ? ['AutoMode'] : [])];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const behaviors: any[] = [(reqs.ThermostatServer as any).with(...features)];
    if (this.withFan) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      behaviors.push((reqs.FanControlServer as any).with(...(hasAutoFan(caps) ? ['Auto'] : [])));
    }
    const deviceType = this.matter.deviceTypes.RoomAirConditioner.with(...behaviors);

    const heat = temperatureRange(caps, Mode.HEAT);
    const cool = temperatureRange(caps, Mode.COOL);
    const thermostat: Record<string, unknown> = {
      controlSequenceOfOperation: modes.heat ? 4 : 0,
      systemMode: this.systemMode(),
      localTemperature: this.localTemperature(),
      absMinCoolSetpointLimit: toMatterTemp(cool.min),
      absMaxCoolSetpointLimit: toMatterTemp(cool.max),
      minCoolSetpointLimit: toMatterTemp(cool.min),
      maxCoolSetpointLimit: toMatterTemp(cool.max),
      occupiedCoolingSetpoint: this.setpoint(Mode.COOL),
    };
    if (modes.heat) {
      Object.assign(thermostat, {
        absMinHeatSetpointLimit: toMatterTemp(heat.min),
        absMaxHeatSetpointLimit: toMatterTemp(heat.max),
        minHeatSetpointLimit: toMatterTemp(heat.min),
        maxHeatSetpointLimit: toMatterTemp(heat.max),
        occupiedHeatingSetpoint: this.setpoint(Mode.HEAT),
      });
    }
    if (caps.hasoutdoortemp === 1) {
      thermostat.outdoorTemperature = this.outdoorTemperature();
    }
    thermostat.thermostatRunningState = this.runningState();
    if (this.autoMode) {
      // Melview has one setpoint, so both Matter setpoints track it with no dead band.
      thermostat.minSetpointDeadBand = 0;
    }

    const clusters: Record<string, Record<string, unknown>> = {
      onOff: { onOff: !!this.unit.state?.power },
      thermostat,
    };
    if (this.withFan) {
      clusters.fanControl = {
        fanModeSequence: hasAutoFan(caps) ? 2 : 0,
        fanMode: this.fanMode(),
        percentSetting: this.fanPercent(),
        percentCurrent: this.fanPercent(),
      };
    }
    if (this.withEnergy) {
      clusters.electricalEnergyMeasurement = { cumulativeEnergyImported: null };
    }

    return {
      UUID: this.uuid,
      displayName: this.unit.name,
      deviceType,
      parts: this.buildParts(),
      manufacturer: 'Mitsubishi Electric',
      model: modelName(caps),
      serialNumber: this.unit.id,
      context: { ...(cachedContext ?? {}), unitId: this.unit.id },
      clusters,
      handlers: {
        onOff: {
          on: () => this.unit.send(cmd.power(true)),
          off: () => this.unit.send(cmd.power(false)),
        },
        thermostat: {
          systemModeChange: ({ systemMode }: { systemMode: number }) => this.setSystemMode(systemMode),
          occupiedHeatingSetpointChange: ({ occupiedHeatingSetpoint }: { occupiedHeatingSetpoint: number }) =>
            this.setSetpoint(Mode.HEAT, occupiedHeatingSetpoint),
          occupiedCoolingSetpointChange: ({ occupiedCoolingSetpoint }: { occupiedCoolingSetpoint: number }) =>
            this.setSetpoint(Mode.COOL, occupiedCoolingSetpoint),
        },
        ...(this.withFan ? {
          fanControl: {
            fanModeChange: ({ fanMode }: { fanMode: number }) => this.setFanMode(fanMode),
            percentSettingChange: ({ percentSetting }: { percentSetting: number | null }) => this.setFanPercent(percentSetting),
          },
        } : {}),
      },
    } as MatterAccessory;
  }

  /** Extra endpoints: outdoor temperature, alert sensors and ducted zones. */
  private buildParts(): NonNullable<MatterAccessory['parts']> {
    const m = this.matter;
    const caps = this.unit.caps;
    const parts: NonNullable<MatterAccessory['parts']> = [];
    if (this.options.outdoorTemperature && caps.hasoutdoortemp === 1) {
      parts.push({
        id: 'outdoor',
        displayName: `${this.unit.name} outdoor`,
        deviceType: m.deviceTypes.TemperatureSensor,
        clusters: { temperatureMeasurement: { measuredValue: this.outdoorTemperature() } },
      });
    }
    // Contact sensors: closed (stateValue true) normally, open while the condition is happening.
    const sensor = (id: string, label: string, active: boolean) => parts.push({
      id,
      displayName: `${this.unit.name} ${label}`,
      deviceType: m.deviceTypes.ContactSensor,
      clusters: { booleanState: { stateValue: !active } },
    });
    if (this.options.defrostSensor && supportedModes(caps).heat) {
      sensor('defrost', 'Defrost', isDefrosting(this.unit.state));
    }
    if (this.options.faultSensor) {
      sensor('fault', 'Fault', this.faulted());
    }
    for (const zone of this.visibleZones()) {
      const id = String(zone.zoneid);
      parts.push({
        id: `zone-${id}`,
        displayName: `${homeKitName(zone.name, `Zone ${id}`)} zone`,
        deviceType: m.deviceTypes.OnOffOutlet,
        clusters: { onOff: { onOff: zone.status === 1 } },
        handlers: {
          onOff: {
            on: () => this.unit.send(cmd.zone(id, true)),
            off: () => this.unit.send(cmd.zone(id, false)),
          },
        },
      });
    }
    return parts;
  }

  private visibleZones() {
    if (!this.options.zones) {
      return [];
    }
    const hidden = new Set((this.unit.caps.zones ?? []).filter(z => z.display === 0).map(z => String(z.zoneid)));
    return (this.unit.state?.zones ?? []).filter(z => isZoneId(z.zoneid) && !hidden.has(String(z.zoneid)));
  }

  private faulted(): boolean {
    return !this.unit.online || hasFault(this.unit.state);
  }

  private outdoorTemperature(): number | null {
    const t = parseTemperature(this.unit.state?.outdoortemp);
    return t === undefined ? null : toMatterTemp(t);
  }

  /** Thermostat running state: heating or cooling only while the unit is actually doing it (not in defrost). */
  private runningState(): Record<string, boolean> {
    const s = this.unit.state;
    const activity = s ? currentActivity(s) : 'inactive';
    return {
      heat: activity === 'heating',
      cool: activity === 'cooling',
      fan: !!s?.power && s.setmode === Mode.FAN,
    };
  }

  async register(cachedContext?: Record<string, unknown>): Promise<void> {
    const accessory = this.build(cachedContext);
    this.registeredParts = new Set((accessory.parts ?? []).map(p => p.id));
    await this.matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.unit.on('update', this.onUpdate);
    await this.pushState();
    if (this.withEnergy) {
      await this.startEnergy();
    }
  }

  // ---------- state: Melview -> Matter ----------

  /** Part ids registered for this accessory. */
  private registeredParts = new Set<string>();

  private buildPartsIndex(): Set<string> {
    return this.registeredParts;
  }

  private systemMode(): number {
    const s = this.unit.state;
    if (!s?.power) {
      return SystemMode.OFF;
    }
    switch (s.setmode) {
      case Mode.HEAT: return SystemMode.HEAT;
      case Mode.COOL: return SystemMode.COOL;
      case Mode.DRY: return SystemMode.DRY;
      case Mode.FAN: return SystemMode.FAN_ONLY;
      case Mode.AUTO: {
        if (this.autoMode) {
          return SystemMode.AUTO;
        }
        // Without Matter Auto, show what the unit is doing now (or would do).
        const activity = currentActivity(s);
        if (activity === 'heating' || (activity === 'idle' && s.automode === Mode.HEAT)) {
          return supportedModes(this.unit.caps).heat ? SystemMode.HEAT : SystemMode.COOL;
        }
        if (activity === 'cooling' || s.automode === Mode.COOL) {
          return SystemMode.COOL;
        }
        const room = parseTemperature(s.roomtemp);
        const target = parseTemperature(s.settemp);
        return room !== undefined && target !== undefined && room > target ? SystemMode.COOL : SystemMode.HEAT;
      }
      default: return SystemMode.OFF;
    }
  }

  private localTemperature(): number | null {
    const t = parseTemperature(this.unit.state?.roomtemp);
    return t === undefined ? null : toMatterTemp(t);
  }

  private setpoint(mode: Mode.HEAT | Mode.COOL): number {
    const range = temperatureRange(this.unit.caps, mode);
    const t = parseTemperature(this.unit.state?.settemp) ?? range.min;
    return toMatterTemp(Math.min(range.max, Math.max(range.min, t)));
  }

  private fanMode(): number {
    const code = this.unit.state?.setfan;
    if (code === FAN_AUTO && hasAutoFan(this.unit.caps)) {
      return FanMode.AUTO;
    }
    const pct = code === undefined ? undefined : fanCodeToPercent(this.unit.caps, code);
    if (pct === undefined) {
      return FanMode.MEDIUM;
    }
    return pct <= 34 ? FanMode.LOW : pct <= 67 ? FanMode.MEDIUM : FanMode.HIGH;
  }

  private fanPercent(): number {
    const code = this.unit.state?.setfan;
    const pct = code === undefined ? undefined : fanCodeToPercent(this.unit.caps, code);
    return pct ?? (this.lastManualFan !== undefined ? fanCodeToPercent(this.unit.caps, this.lastManualFan) ?? 50 : 50);
  }

  private async pushState(): Promise<void> {
    const s = this.unit.state;
    if (!s || !this.api.matter) {
      return;
    }
    if (s.setmode === Mode.HEAT || s.setmode === Mode.COOL || s.setmode === Mode.AUTO) {
      this.lastHvacMode = s.setmode;
    }
    if (fanSpeedCodes(this.unit.caps).includes(s.setfan)) {
      this.lastManualFan = s.setfan;
    }
    const m = this.matter;
    if (this.unit.online !== this.reachable) {
      // Bridged devices carry a "reachable" flag; Apple Home shows "No Response" while it is false.
      this.reachable = this.unit.online;
      await m.updateAccessoryState(this.uuid, 'bridgedDeviceBasicInformation', { reachable: this.reachable });
    }
    await m.updateAccessoryState(this.uuid, 'onOff', { onOff: !!s.power });
    const thermostat: Record<string, unknown> = {
      systemMode: this.systemMode(),
      localTemperature: this.localTemperature(),
      occupiedCoolingSetpoint: this.setpoint(Mode.COOL),
    };
    if (supportedModes(this.unit.caps).heat) {
      thermostat.occupiedHeatingSetpoint = this.setpoint(Mode.HEAT);
    }
    if (this.unit.caps.hasoutdoortemp === 1) {
      thermostat.outdoorTemperature = this.outdoorTemperature();
    }
    thermostat.thermostatRunningState = this.runningState();
    await m.updateAccessoryState(this.uuid, 'thermostat', thermostat);
    const parts = this.buildPartsIndex();
    if (parts.has('outdoor')) {
      await m.updateAccessoryState(this.uuid, 'temperatureMeasurement', { measuredValue: this.outdoorTemperature() }, 'outdoor');
    }
    if (parts.has('defrost')) {
      await m.updateAccessoryState(this.uuid, 'booleanState', { stateValue: !isDefrosting(s) }, 'defrost');
    }
    if (parts.has('fault')) {
      await m.updateAccessoryState(this.uuid, 'booleanState', { stateValue: !this.faulted() }, 'fault');
    }
    for (const zone of s.zones ?? []) {
      const id = `zone-${zone.zoneid}`;
      if (parts.has(id)) {
        await m.updateAccessoryState(this.uuid, 'onOff', { onOff: zone.status === 1 }, id);
      }
    }
    if (this.withFan) {
      const pct = this.fanPercent();
      await m.updateAccessoryState(this.uuid, 'fanControl', { fanMode: this.fanMode(), percentSetting: pct, percentCurrent: pct });
    }
  }

  // ---------- commands: Matter -> Melview ----------

  private setSystemMode(mode: number): Promise<void> {
    const modes = supportedModes(this.unit.caps);
    switch (mode) {
      case SystemMode.OFF: return this.unit.send(cmd.power(false));
      case SystemMode.HEAT: return modes.heat ? this.unit.send(cmd.power(true), cmd.mode(Mode.HEAT)) : this.refuse('Heat');
      case SystemMode.COOL: return this.unit.send(cmd.power(true), cmd.mode(Mode.COOL));
      case SystemMode.AUTO: return this.autoMode ? this.unit.send(cmd.power(true), cmd.mode(Mode.AUTO)) : this.refuse('Auto');
      case SystemMode.DRY: return modes.dry ? this.unit.send(cmd.power(true), cmd.mode(Mode.DRY)) : this.refuse('Dry');
      case SystemMode.FAN_ONLY: return this.unit.send(cmd.power(true), cmd.mode(Mode.FAN));
      default: return this.refuse(`mode ${mode}`);
    }
  }

  private refuse(what: string): Promise<void> {
    return Promise.reject(new this.matter.status.ConstraintError(`${this.unit.name} does not support ${what}`));
  }

  private setSetpoint(which: Mode.HEAT | Mode.COOL, value: number): Promise<void> {
    const mode = this.unit.state?.setmode;
    // One Melview setpoint: in Heat follow the heating setpoint, in Cool the cooling one, in Auto either.
    if ((mode === Mode.HEAT && which === Mode.COOL) || (mode === Mode.COOL && which === Mode.HEAT)) {
      return Promise.resolve();
    }
    const t = normaliseTemperature(this.unit.caps, mode === Mode.AUTO ? Mode.AUTO : which, value / 100);
    return this.unit.send(cmd.temperature(t));
  }

  private setFanMode(mode: number): Promise<void> {
    const codes = fanSpeedCodes(this.unit.caps);
    switch (mode) {
      case FanMode.AUTO: return hasAutoFan(this.unit.caps) ? this.unit.send(cmd.fanSpeed(FAN_AUTO)) : this.refuse('Auto fan');
      case FanMode.LOW: return this.unit.send(cmd.fanSpeed(codes[0]));
      case FanMode.MEDIUM: return this.unit.send(cmd.fanSpeed(codes[Math.floor((codes.length - 1) / 2)]));
      case FanMode.HIGH: return this.unit.send(cmd.fanSpeed(codes[codes.length - 1]));
      case FanMode.ON: return this.unit.send(cmd.fanSpeed(this.lastManualFan ?? codes[codes.length - 1]));
      default: return Promise.resolve(); // Off: the unit's fan can't be off while it runs; power is separate.
    }
  }

  private setFanPercent(percent: number | null): Promise<void> {
    const code = percent === null ? undefined : percentToFanCode(this.unit.caps, percent);
    return code === undefined ? Promise.resolve() : this.unit.send(cmd.fanSpeed(code));
  }

  // ---------- energy ----------

  private get ledgerFile(): string {
    const safeId = this.unit.id.replace(/[^A-Za-z0-9_-]/g, '_');
    return path.join(this.api.user.storagePath(), 'mitsubishi-aunz', `energy-${safeId}.json`);
  }

  private async startEnergy(): Promise<void> {
    try {
      this.ledger = new EnergyLedger(JSON.parse(await fs.readFile(this.ledgerFile, 'utf8')));
    } catch {
      this.ledger = new EnergyLedger();
    }
    if (this.ledger.totalWh > 0) {
      await this.pushEnergy();
    }
    await this.pollEnergy();
  }

  /** Ask for yesterday and today, hourly, so late revisions to yesterday are picked up. */
  async pollEnergy(): Promise<void> {
    if (!this.ledger) {
      return;
    }
    try {
      const yesterday = new Date(Date.now() - 24 * 3600_000);
      const buckets = await this.client.energyReport(this.unit.id, localDate(yesterday), 48);
      if (this.ledger.add(buckets)) {
        await this.saveLedger();
        await this.pushEnergy();
        this.log.debug(`${this.unit.name}: energy total ${(this.ledger.totalWh / 1000).toFixed(1)} kWh`);
      }
    } catch (e) {
      this.log.debug(`${this.unit.name}: energy report unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!this.disposed) {
      this.energyTimer = setTimeout(() => void this.pollEnergy(), ENERGY_POLL_MS);
    }
  }

  private async pushEnergy(): Promise<void> {
    await this.matter.updateAccessoryState(this.uuid, 'electricalEnergyMeasurement', {
      cumulativeEnergyImported: { energy: Math.round(this.ledger!.totalWh * 1000) }, // mWh
    });
  }

  private async saveLedger(): Promise<void> {
    await fs.mkdir(path.dirname(this.ledgerFile), { recursive: true });
    const tmp = this.ledgerFile + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(this.ledger!.toJSON()));
    await fs.rename(tmp, this.ledgerFile);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.energyTimer);
    this.energyTimer = undefined;
    this.unit.off('update', this.onUpdate);
    this.unit.dispose();
  }
}
