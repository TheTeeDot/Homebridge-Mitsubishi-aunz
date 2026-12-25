import { Characteristic, PlatformAccessory, Service, WithUUID } from 'homebridge';

import {
  canSwingHorizontal, canSwingVertical, currentActivity, isDefrosting, FAN_AUTO, fanCodeToPercent, fanSpeedCodes, hasAutoFan, hasFault,
  wifiPercent,
  normaliseTemperature, parseTemperature, percentToFanCode, rotationStep, supportedModes, temperatureRange, temperatureStep,
  VANE_H_MIDDLE, VANE_H_SWING, VANE_V_SWING, verticalSwingOffCode,
} from './melview/capabilities.js';
import * as cmd from './melview/commands.js';
import { Mode } from './melview/types.js';
import { EveEnergy } from './eveEnergy.js';
import { MelviewUnit } from './melview/unit.js';
import { homeKitName, modelName, isZoneId, logText } from './melview/validate.js';
import type { MelviewPlatform } from './platform.js';

type HvacMode = Mode.HEAT | Mode.COOL | Mode.AUTO;
const isHvac = (m: number | undefined): m is HvacMode => m === Mode.HEAT || m === Mode.COOL || m === Mode.AUTO;

/**
 * HomeKit side of one Melview unit: a Heater Cooler tile, plus optional
 * switches and an outdoor temperature sensor.
 */
export class MelviewAccessory {
  private readonly heaterCooler: Service;
  private readonly switches = new Map<string, { service: Service; get: () => boolean }>();
  private outdoor?: Service;
  /** Last outdoor reading Melview gave; kept when a poll comes back without one. */
  private lastOutdoor?: number;
  private lastOutdoorRaw?: unknown = null;
  private wifiService?: Service;
  private eve?: EveEnergy;
  private readonly alerts = new Map<string, { service: Service; get: () => boolean }>();
  /** Mode HomeKit last asked for, so a threshold sent in the same tap is checked against it. */
  private targetMode?: HvacMode;
  /** Last heat/cool/auto mode, restored when the tile is turned on from Dry or Fan mode. */
  private lastHvacMode: HvacMode;
  private lastManualFan?: number;
  private lastRoomTemp?: number;
  private readonly onUpdate = () => this.pushState();

  constructor(
    private readonly platform: MelviewPlatform,
    private readonly accessory: PlatformAccessory,
    readonly unit: MelviewUnit,
  ) {
    const { Service: S, Characteristic: C } = platform;
    const caps = unit.caps;
    const modes = supportedModes(caps);
    const settings = platform.settings;

    this.lastHvacMode = isHvac(unit.state?.setmode)
      ? unit.state!.setmode as HvacMode
      : (accessory.context.lastHvacMode as HvacMode | undefined) ?? (modes.heat ? Mode.HEAT : Mode.COOL);
    if (fanSpeedCodes(caps).includes(unit.state?.setfan ?? -1)) {
      this.lastManualFan = unit.state!.setfan;
    }

    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'Mitsubishi Electric')
      .setCharacteristic(C.Model, modelName(caps))
      .setCharacteristic(C.SerialNumber, unit.id);

    // ---- Heater Cooler ----
    const hc = this.heaterCooler = this.service(S.HeaterCooler, undefined, unit.name);
    hc.setPrimaryService(true);

    hc.getCharacteristic(C.Active)
      .onGet(this.whenOnline(() => this.isHvacActive() ? C.Active.ACTIVE : C.Active.INACTIVE))
      .onSet(v => this.run(this.setActive(v === C.Active.ACTIVE || v === true)));

    hc.getCharacteristic(C.CurrentHeaterCoolerState)
      .onGet(this.whenOnline(() => this.currentHeaterCoolerState()));

    const validTargets = [
      ...(modes.auto ? [C.TargetHeaterCoolerState.AUTO] : []),
      ...(modes.heat ? [C.TargetHeaterCoolerState.HEAT] : []),
      C.TargetHeaterCoolerState.COOL,
    ];
    hc.getCharacteristic(C.TargetHeaterCoolerState)
      .setProps({ validValues: validTargets })
      .onGet(this.whenOnline(() => this.toHomeKitMode(this.currentHvacMode())))
      .onSet(v => this.run(this.setTargetMode(Number(v))));

    hc.getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 100, minStep: 0.1 })
      .onGet(this.whenOnline(() => this.roomTemperature()));

    const step = temperatureStep(caps);
    const heat = temperatureRange(caps, Mode.HEAT);
    const cool = temperatureRange(caps, Mode.COOL);
    if (modes.heat) {
      this.setRange(hc.getCharacteristic(C.HeatingThresholdTemperature), heat, step)
        .onGet(this.whenOnline(() => this.setpoint(Mode.HEAT)))
        .onSet(v => this.run(this.setThreshold(Mode.HEAT, Number(v))));
    } else {
      this.removeCharacteristic(hc, C.HeatingThresholdTemperature);
    }
    this.setRange(hc.getCharacteristic(C.CoolingThresholdTemperature), cool, step)
      .onGet(this.whenOnline(() => this.setpoint(Mode.COOL)))
      .onSet(v => this.run(this.setThreshold(Mode.COOL, Number(v))));

    hc.getCharacteristic(C.TemperatureDisplayUnits)
      .setProps({ validValues: [C.TemperatureDisplayUnits.CELSIUS] })
      .onGet(() => C.TemperatureDisplayUnits.CELSIUS);

    if (fanSpeedCodes(caps).length > 0) {
      hc.getCharacteristic(C.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: rotationStep(caps) })
        .onGet(this.whenOnline(() => this.rotationSpeed()))
        .onSet(v => this.run(this.setRotationSpeed(Number(v))));
    } else {
      this.removeCharacteristic(hc, C.RotationSpeed);
    }

    if (settings.swing && canSwingVertical(caps)) {
      hc.getCharacteristic(C.SwingMode)
        .onGet(this.whenOnline(() => this.unit.state?.airdir === VANE_V_SWING ? C.SwingMode.SWING_ENABLED : C.SwingMode.SWING_DISABLED))
        .onSet(v => this.run(this.unit.send(cmd.vaneVertical(
          v === C.SwingMode.SWING_ENABLED ? VANE_V_SWING : verticalSwingOffCode(this.unit.caps)))));
    } else {
      this.removeCharacteristic(hc, C.SwingMode);
    }

    if (!hc.testCharacteristic(C.StatusFault)) {
      hc.addOptionalCharacteristic(C.StatusFault);
    }
    hc.getCharacteristic(C.StatusFault)
      .onGet(() => this.faulted() ? C.StatusFault.GENERAL_FAULT : C.StatusFault.NO_FAULT);

    // ---- Optional switches ----
    this.optionalSwitch('dry', 'Dry mode', settings.dryModeSwitch && modes.dry,
      () => !!this.unit.state?.power && this.unit.state.setmode === Mode.DRY,
      on => on ? this.unit.send(cmd.power(true), cmd.mode(Mode.DRY)) : this.offIfMode(Mode.DRY));

    this.optionalSwitch('fan', 'Fan only', settings.fanModeSwitch && modes.fan,
      () => !!this.unit.state?.power && this.unit.state.setmode === Mode.FAN,
      on => on ? this.unit.send(cmd.power(true), cmd.mode(Mode.FAN)) : this.offIfMode(Mode.FAN));

    this.optionalSwitch('autofan', 'Auto fan', settings.autoFanSwitch && hasAutoFan(caps) && fanSpeedCodes(caps).length > 0,
      () => this.unit.state?.setfan === FAN_AUTO,
      on => this.unit.send(cmd.fanSpeed(on ? FAN_AUTO : this.manualFanCode())));

    this.optionalSwitch('hswing', 'Horizontal swing', settings.horizontalSwing && canSwingHorizontal(caps),
      () => this.unit.state?.airdirh === VANE_H_SWING,
      on => this.unit.send(cmd.vaneHorizontal(on ? VANE_H_SWING : VANE_H_MIDDLE)));

    const hidden = new Set((caps.zones ?? []).filter(z => z.display === 0).map(z => String(z.zoneid)));
    const zones = settings.zones ? (this.unit.state?.zones ?? []).filter(z => isZoneId(z.zoneid) && !hidden.has(String(z.zoneid))) : [];
    for (const z of zones) {
      const id = String(z.zoneid);
      this.optionalSwitch(`zone-${id}`, `${homeKitName(z.name, `Zone ${id}`)} zone`, true,
        () => this.unit.state?.zones?.find(x => String(x.zoneid) === id)?.status === 1,
        on => this.unit.send(cmd.zone(id, on)));
    }
    // Remove switches from earlier runs that are now off in config or gone from the unit.
    for (const s of [...accessory.services]) {
      if (s.UUID === S.Switch.UUID && s.subtype && !this.switches.has(s.subtype)) {
        accessory.removeService(s);
      }
    }

    // ---- Alert sensors: contact sensors that read "Open" while the condition is happening, so HomeKit can notify ----
    this.alertSensor('defrost', 'Defrost', settings.defrostSensor && supportedModes(caps).heat, () => isDefrosting(this.unit.state));
    this.alertSensor('fault', 'Fault', settings.faultSensor, () => this.faulted());

    // ---- Energy in the Eve app (Apple Home doesn't show energy for HomeKit accessories) ----
    if (settings.eveEnergy && caps.hasenergy === 1 && platform.melview) {
      this.eve = new EveEnergy(platform.api, platform.log, platform.melview, unit, this.heaterCooler);
      void this.eve.start();
    } else {
      if (settings.eveEnergy) {
        platform.log.info(`${unit.name}: no Mitsubishi energy monitoring reported, so no energy in Eve`);
      }
      EveEnergy.remove(platform.api, this.heaterCooler);
    }

    // ---- Wi-Fi signal, shown as a battery level since HomeKit has no signal characteristic ----
    if (settings.wifiSignal) {
      const b = this.wifiService = this.service(S.Battery, 'wifi', `${unit.name} Wi-Fi`);
      b.getCharacteristic(C.ChargingState).updateValue(C.ChargingState.NOT_CHARGEABLE);
      b.getCharacteristic(C.BatteryLevel).updateValue(wifiPercent(this.unit.wifi) ?? 100);
      // An unknown signal reads as full rather than empty, so it never raises a false alert.
      b.getCharacteristic(C.BatteryLevel).onGet(() => wifiPercent(this.unit.wifi) ?? 100);
      b.getCharacteristic(C.StatusLowBattery).onGet(() => this.wifiLow());
      // Not linked to the air conditioner: the Mac's Home app shows the whole tile as
      // No Response when a battery is linked to a Heater Cooler (iPhone and iPad don't mind).
      // Versions 0.2.1 to 0.4.2 linked it, so undo that on cached accessories.
      if (this.heaterCooler.linkedServices.includes(b)) {
        this.heaterCooler.removeLinkedService(b);
      }
    } else {
      const old = this.accessory.getServiceById(S.Battery, 'wifi');
      if (old) {
        this.heaterCooler.removeLinkedService(old);
      }
      this.removeService(S.Battery, 'wifi');
    }

    // ---- Outdoor temperature ----
    // Added only once Melview sends a real reading, so a unit that never reports one
    // doesn't get a sensor stuck at 0°.
    // With outdoorAccessory on, the platform publishes it as its own accessory instead.
    if (settings.outdoorTemperature && !settings.outdoorAccessory && caps.hasoutdoortemp === 1) {
      if (this.outdoorReading() !== undefined) {
        this.addOutdoorSensor();
      } else {
        this.removeService(S.TemperatureSensor, 'outdoor');
        this.platform.log.info(`${unit.name}: Melview hasn't sent an outdoor temperature yet; ` +
          'the outdoor sensor will appear once it does');
      }
    } else {
      this.removeService(S.TemperatureSensor, 'outdoor');
    }

    unit.on('update', this.onUpdate);
    this.pushState();
  }

  // ---------- helpers ----------

  private service(type: WithUUID<typeof Service>, subtype: string | undefined, name: string): Service {
    const { Characteristic: C } = this.platform;
    let service = subtype ? this.accessory.getServiceById(type, subtype) : this.accessory.getService(type);
    if (!service) {
      const Ctor = type as unknown as new (displayName: string, subtype?: string) => Service;
      service = this.accessory.addService(new Ctor(name, subtype));
      service.addOptionalCharacteristic(C.ConfiguredName);
      service.setCharacteristic(C.ConfiguredName, name);
    }
    return service;
  }

  private removeService(type: WithUUID<typeof Service>, subtype: string): void {
    const s = this.accessory.getServiceById(type, subtype);
    if (s) {
      this.accessory.removeService(s);
    }
  }

  private removeCharacteristic(service: Service, type: WithUUID<typeof Characteristic>): void {
    const existing = service.characteristics.find(c => c.UUID === type.UUID);
    if (existing) {
      service.removeCharacteristic(existing);
    }
  }

  private optionalSwitch(subtype: string, label: string, enabled: boolean, get: () => boolean, set: (on: boolean) => Promise<void>) {
    if (!enabled) {
      return;
    }
    const { Service: S, Characteristic: C } = this.platform;
    const service = this.service(S.Switch, subtype, `${this.unit.name} ${label}`);
    service.getCharacteristic(C.On)
      .onGet(this.whenOnline(() => get()))
      .onSet(v => this.run(set(!!v)));
    this.switches.set(subtype, { service, get });
  }

  private addOutdoorSensor(): void {
    const { Service: S, Characteristic: C } = this.platform;
    this.outdoor = this.service(S.TemperatureSensor, 'outdoor', `${this.unit.name} outdoor`);
    this.outdoor.getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 100, minStep: 0.1 })
      .onGet(() => this.outdoorReading() ?? this.lastOutdoor ?? 0);
    this.outdoor.addOptionalCharacteristic(C.StatusActive);
    const reading = this.outdoorReading();
    if (reading !== undefined) {
      this.lastOutdoor = reading;
      this.outdoor.updateCharacteristic(C.CurrentTemperature, reading);
    }
    this.outdoor.updateCharacteristic(C.StatusActive, reading !== undefined);
  }

  private outdoorReading(): number | undefined {
    return parseTemperature(this.unit.state?.outdoortemp);
  }

  private wifiLow(): number {
    const C = this.platform.Characteristic;
    const pct = wifiPercent(this.unit.wifi);
    return pct !== undefined && pct < this.platform.settings.wifiLowPercent
      ? C.StatusLowBattery.BATTERY_LEVEL_LOW
      : C.StatusLowBattery.BATTERY_LEVEL_NORMAL;
  }

  private alertSensor(subtype: string, label: string, enabled: boolean, get: () => boolean) {
    const { Service: S, Characteristic: C } = this.platform;
    if (!enabled) {
      this.removeService(S.ContactSensor, subtype);
      return;
    }
    const service = this.service(S.ContactSensor, subtype, `${this.unit.name} ${label}`);
    const state = () => get() ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED;
    service.getCharacteristic(C.ContactSensorState).onGet(state);
    this.alerts.set(subtype, { service, get });
  }

  private notResponding() {
    const hap = this.platform.api.hap;
    return new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  /** Reads fail while the unit is unreachable, so the Home app shows "No Response". */
  private whenOnline<T>(read: () => T): () => T {
    return () => {
      if (!this.unit.online) {
        throw this.notResponding();
      }
      return read();
    };
  }

  /** Await a command; turn failures into a HomeKit "No Response" instead of an unhandled rejection. */
  private async run(p: Promise<void>): Promise<void> {
    try {
      await p;
    } catch {
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  private isHvacActive(): boolean {
    const s = this.unit.state;
    return !!s?.power && isHvac(s.setmode);
  }

  private faulted(): boolean {
    return !this.unit.online || hasFault(this.unit.state);
  }

  private currentHvacMode(): HvacMode {
    const mode = this.unit.state?.setmode;
    return isHvac(mode) ? mode : this.lastHvacMode;
  }

  private toHomeKitMode(mode: HvacMode): number {
    const T = this.platform.Characteristic.TargetHeaterCoolerState;
    return mode === Mode.HEAT ? T.HEAT : mode === Mode.COOL ? T.COOL : T.AUTO;
  }

  private currentHeaterCoolerState(): number {
    const C = this.platform.Characteristic.CurrentHeaterCoolerState;
    if (!this.unit.state || !this.isHvacActive()) {
      return C.INACTIVE;
    }
    switch (currentActivity(this.unit.state)) {
      case 'heating': return C.HEATING;
      case 'cooling': return C.COOLING;
      case 'idle': return C.IDLE;
      default: return C.INACTIVE;
    }
  }

  private roomTemperature(): number {
    const t = parseTemperature(this.unit.state?.roomtemp);
    if (t !== undefined) {
      this.lastRoomTemp = t;
    }
    return this.lastRoomTemp ?? 0;
  }

  /**
   * Give a threshold the unit's range without HAP warning that the current
   * value is outside it: widen, set an in-range value, then narrow.
   */
  private setRange(c: Characteristic, range: { min: number; max: number }, step: number): Characteristic {
    const current = Number(c.value);
    const value = this.clampedSetpoint(range);
    c.setProps({
      minValue: Math.min(range.min, Number.isFinite(current) ? current : range.min, c.props.minValue ?? range.min),
      maxValue: Math.max(range.max, Number.isFinite(current) ? current : range.max, c.props.maxValue ?? range.max),
    });
    c.updateValue(value);
    return c.setProps({ minValue: range.min, maxValue: range.max, minStep: step });
  }

  private clampedSetpoint(range: { min: number; max: number }): number {
    const t = parseTemperature(this.unit.state?.settemp) ?? range.min;
    return Math.min(range.max, Math.max(range.min, t));
  }

  private setpoint(mode: Mode.HEAT | Mode.COOL): number {
    // Clamp to the range HomeKit was given, which stays fixed even if Melview's reported range changes later.
    const C = this.platform.Characteristic;
    const type = mode === Mode.HEAT ? C.HeatingThresholdTemperature : C.CoolingThresholdTemperature;
    const props = this.heaterCooler?.getCharacteristic(type).props;
    const range = temperatureRange(this.unit.caps, mode);
    const min = props?.minValue ?? range.min;
    const max = props?.maxValue ?? range.max;
    const t = parseTemperature(this.unit.state?.settemp) ?? min;
    return Math.min(max, Math.max(min, t));
  }

  private rotationSpeed(): number {
    const caps = this.unit.caps;
    const code = this.unit.state?.setfan;
    const pct = code === undefined ? undefined : fanCodeToPercent(caps, code);
    // Auto has no slider position; show the last manual speed (or the middle) instead.
    return pct ?? fanCodeToPercent(caps, this.manualFanCode()) ?? 0;
  }

  private manualFanCode(): number {
    const codes = fanSpeedCodes(this.unit.caps);
    return this.lastManualFan ?? codes[Math.floor((codes.length - 1) / 2)] ?? 3;
  }

  // ---------- setters ----------

  private setActive(on: boolean): Promise<void> {
    if (!on) {
      return this.unit.send(cmd.power(false));
    }
    const mode = this.unit.state?.setmode;
    if (isHvac(mode)) {
      return this.unit.send(cmd.power(true));
    }
    // Coming from Dry or Fan mode: go back to the last heat/cool/auto mode.
    return this.unit.send(cmd.power(true), cmd.mode(this.targetMode ?? this.lastHvacMode));
  }

  private setTargetMode(value: number): Promise<void> {
    const T = this.platform.Characteristic.TargetHeaterCoolerState;
    const mode: HvacMode = value === T.HEAT ? Mode.HEAT : value === T.COOL ? Mode.COOL : Mode.AUTO;
    this.targetMode = mode;
    return this.unit.send(cmd.mode(mode));
  }

  private setThreshold(which: Mode.HEAT | Mode.COOL, value: number): Promise<void> {
    // Melview has one setpoint. In Heat mode only the heating threshold drives it, in Cool only cooling.
    const mode = this.targetMode ?? (isHvac(this.unit.state?.setmode) ? this.unit.state!.setmode as HvacMode : this.lastHvacMode);
    if ((mode === Mode.HEAT && which === Mode.COOL) || (mode === Mode.COOL && which === Mode.HEAT)) {
      return Promise.resolve();
    }
    const t = normaliseTemperature(this.unit.caps, mode === Mode.AUTO ? Mode.AUTO : which, value);
    return this.unit.send(cmd.temperature(t));
  }

  private setRotationSpeed(percent: number): Promise<void> {
    const code = percentToFanCode(this.unit.caps, percent);
    if (code === undefined) {
      return Promise.resolve(); // 0% means "off"; HomeKit sends Active=0 for that.
    }
    this.lastManualFan = code;
    return this.unit.send(cmd.fanSpeed(code));
  }

  private offIfMode(mode: Mode): Promise<void> {
    return this.unit.state?.setmode === mode ? this.unit.send(cmd.power(false)) : Promise.resolve();
  }

  // ---------- state push ----------

  private pushState(): void {
    const C = this.platform.Characteristic;
    const s = this.unit.state;
    const hc = this.heaterCooler;
    hc.updateCharacteristic(C.StatusFault, this.faulted() ? C.StatusFault.GENERAL_FAULT : C.StatusFault.NO_FAULT);
    if (this.wifiService) {
      const pct = wifiPercent(this.unit.wifi);
      if (pct !== undefined) {
        this.wifiService.updateCharacteristic(C.BatteryLevel, pct);
      }
      this.wifiService.updateCharacteristic(C.StatusLowBattery, this.wifiLow());
    }
    for (const { service, get } of this.alerts.values()) {
      service.updateCharacteristic(C.ContactSensorState,
        get() ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED);
    }
    if (!s) {
      return;
    }
    if (!this.unit.online) {
      // Push an error so the Home app shows "No Response" straight away, not on its next read.
      const err = this.notResponding();
      hc.updateCharacteristic(C.Active, err);
      hc.updateCharacteristic(C.CurrentHeaterCoolerState, err);
      hc.updateCharacteristic(C.CurrentTemperature, err);
      for (const { service } of this.switches.values()) {
        service.updateCharacteristic(C.On, err);
      }
      return;
    }
    if (isHvac(s.setmode)) {
      this.lastHvacMode = s.setmode as HvacMode;
      this.accessory.context.lastHvacMode = this.lastHvacMode;
      this.targetMode = undefined;
    }
    if (fanSpeedCodes(this.unit.caps).includes(s.setfan)) {
      this.lastManualFan = s.setfan;
    }
    hc.updateCharacteristic(C.Active, this.isHvacActive() ? C.Active.ACTIVE : C.Active.INACTIVE);
    hc.updateCharacteristic(C.CurrentHeaterCoolerState, this.currentHeaterCoolerState());
    hc.updateCharacteristic(C.TargetHeaterCoolerState, this.toHomeKitMode(this.lastHvacMode));
    hc.updateCharacteristic(C.CurrentTemperature, this.roomTemperature());
    if (hc.testCharacteristic(C.HeatingThresholdTemperature)) {
      hc.updateCharacteristic(C.HeatingThresholdTemperature, this.setpoint(Mode.HEAT));
    }
    hc.updateCharacteristic(C.CoolingThresholdTemperature, this.setpoint(Mode.COOL));
    if (hc.testCharacteristic(C.RotationSpeed)) {
      hc.updateCharacteristic(C.RotationSpeed, this.rotationSpeed());
    }
    if (hc.testCharacteristic(C.SwingMode)) {
      hc.updateCharacteristic(C.SwingMode, s.airdir === VANE_V_SWING ? C.SwingMode.SWING_ENABLED : C.SwingMode.SWING_DISABLED);
    }
    for (const { service, get } of this.switches.values()) {
      service.updateCharacteristic(C.On, get());
    }
    const { settings } = this.platform;
    if (!this.outdoor && settings.outdoorTemperature && !settings.outdoorAccessory && this.unit.caps.hasoutdoortemp === 1 &&
      this.outdoorReading() !== undefined) {
      this.addOutdoorSensor();
      this.platform.log.info(`${this.unit.name}: outdoor temperature received; adding the outdoor sensor`);
      this.platform.api.updatePlatformAccessories([this.accessory]);
    }
    if (this.outdoor) {
      if (s.outdoortemp !== this.lastOutdoorRaw) {
        this.lastOutdoorRaw = s.outdoortemp;
        this.platform.log.debug(`${this.unit.name}: outdoor temperature from Melview: ${logText(JSON.stringify(s.outdoortemp ?? null))}`);
      }
      const outdoor = this.outdoorReading();
      if (outdoor !== undefined) {
        this.lastOutdoor = outdoor;
        this.outdoor.updateCharacteristic(C.CurrentTemperature, outdoor);
      }
      this.outdoor.updateCharacteristic(C.StatusActive, this.unit.online && outdoor !== undefined);
    }
  }

  dispose(): void {
    this.eve?.dispose();
    this.unit.off('update', this.onUpdate);
    this.unit.dispose();
  }
}
