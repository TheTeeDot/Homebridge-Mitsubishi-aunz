import { PlatformConfig } from 'homebridge';

export interface PluginConfig {
  user: string;
  password: string;
  pollInterval: number;
  localControl: boolean;
  swing: boolean;
  horizontalSwing: boolean;
  vanePositions: boolean;
  dryModeSwitch: boolean;
  fanModeSwitch: boolean;
  autoFanSwitch: boolean;
  outdoorTemperature: boolean;
  zones: boolean;
  excludeUnits: string[];
  ignoreBuildings: string[];
  matter: boolean;
  wifiSignal: boolean;
  outdoorAccessory: boolean;
  roomTemperatureAccessory: boolean;
  shortCycleGuard: boolean;
  eveEnergy: boolean;
  minOffMinutes: number;
  minRunMinutes: number;
  wifiLowPercent: number;
  defrostSensor: boolean;
  faultSensor: boolean;
  matterAutoMode: boolean;
  energy: boolean;
}

const bool = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);

/** Minutes from 1 to 30, or the default (Mitsubishi's usual 3 off / 5 run). */
function minutes(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.min(30, Math.max(1, n)) : fallback;
}

export function readConfig(config: PlatformConfig): PluginConfig {
  const poll = Number(config.pollInterval ?? 30);
  return {
    user: typeof config.user === 'string' ? config.user.trim() : '',
    password: typeof config.password === 'string' ? config.password : '',
    pollInterval: Number.isFinite(poll) ? Math.min(600, Math.max(10, Math.round(poll))) : 30,
    localControl: bool(config.localControl, true),
    swing: bool(config.swing, true),
    horizontalSwing: bool(config.horizontalSwing, false),
    vanePositions: bool(config.vanePositions, false),
    dryModeSwitch: bool(config.dryModeSwitch, false),
    fanModeSwitch: bool(config.fanModeSwitch, false),
    autoFanSwitch: bool(config.autoFanSwitch, false),
    outdoorTemperature: bool(config.outdoorTemperature, false),
    zones: bool(config.zones, true),
    excludeUnits: Array.isArray(config.excludeUnits)
      ? config.excludeUnits.filter((u): u is string => typeof u === 'string').map(u => u.trim())
      : [],
    ignoreBuildings: Array.isArray(config.ignoreBuildings)
      ? config.ignoreBuildings.filter((b): b is string => typeof b === 'string').map(b => b.trim()).filter(b => b !== '')
      : [],
    matter: bool(config.matter, false),
    wifiSignal: bool(config.wifiSignal, false),
    outdoorAccessory: bool(config.outdoorAccessory, false),
    roomTemperatureAccessory: bool(config.roomTemperatureAccessory, false),
    shortCycleGuard: bool(config.shortCycleGuard, false),
    eveEnergy: bool(config.eveEnergy, false),
    minOffMinutes: minutes(config.minOffMinutes, 3),
    minRunMinutes: minutes(config.minRunMinutes, 5),
    wifiLowPercent: Number.isFinite(Number(config.wifiLowPercent)) ? Math.min(100, Math.max(0, Number(config.wifiLowPercent))) : 30,
    defrostSensor: bool(config.defrostSensor, false),
    faultSensor: bool(config.faultSensor, false),
    matterAutoMode: bool(config.matterAutoMode, false),
    energy: bool(config.energy, true),
  };
}
