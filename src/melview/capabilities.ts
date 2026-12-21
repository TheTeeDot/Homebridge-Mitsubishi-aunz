import { MelviewCapabilities, MelviewRange, MelviewState, Mode } from './types.js';

/**
 * Fan speed codes (the `FS` command) for each `fanstage` a unit reports,
 * slowest first. Code 0 is Auto and is only valid when `hasautofan` is 1.
 * Matches the tables used by the Wi-Fi Control app and other Melview clients:
 * a 3-speed unit takes 2/3/5, not 1/2/3.
 */
const FAN_STAGE_CODES: Record<number, number[]> = {
  1: [5],
  2: [2, 5],
  3: [2, 3, 5],
  4: [2, 3, 5, 6],
  5: [1, 2, 3, 5, 6],
};

export const FAN_AUTO = 0;

/** Vertical vane (`AV`) and horizontal vane (`AH`) codes. */
export const VANE_V_AUTO = 0;
export const VANE_V_MIDDLE = 3;
export const VANE_V_SWING = 7;
export const VANE_H_MIDDLE = 3;
export const VANE_H_SWING = 12;

const DEFAULT_RANGE: MelviewRange = { min: 16, max: 31 };

export function fanSpeedCodes(caps: MelviewCapabilities): number[] {
  const stage = Number(caps.fanstage ?? 3);
  if (stage === 0) {
    return [];
  }
  return FAN_STAGE_CODES[stage] ?? FAN_STAGE_CODES[3];
}

export function hasAutoFan(caps: MelviewCapabilities): boolean {
  return caps.hasautofan === 1;
}

/** HomeKit RotationSpeed step for the unit, or 1 when the speeds don't divide 100 evenly. */
export function rotationStep(caps: MelviewCapabilities): number {
  const n = fanSpeedCodes(caps).length;
  return n > 0 && 100 % n === 0 ? 100 / n : 1;
}

/** HomeKit percentage for a fan code. Auto and unknown codes return undefined. */
export function fanCodeToPercent(caps: MelviewCapabilities, code: number): number | undefined {
  const codes = fanSpeedCodes(caps);
  const index = codes.indexOf(code);
  if (index < 0) {
    return undefined;
  }
  return Math.round(((index + 1) * 100) / codes.length);
}

/**
 * Fan code for a HomeKit percentage. 0% returns undefined: HomeKit uses 0%
 * to mean "off" and sends Active=0 alongside it, so no fan command is sent.
 */
export function percentToFanCode(caps: MelviewCapabilities, percent: number): number | undefined {
  const codes = fanSpeedCodes(caps);
  if (codes.length === 0 || !Number.isFinite(percent) || percent <= 0) {
    return undefined;
  }
  const band = 100 / codes.length;
  const index = Math.min(codes.length - 1, Math.max(0, Math.ceil(percent / band - 1e-9) - 1));
  return codes[index];
}

export interface SupportedModes {
  heat: boolean;
  cool: boolean;
  auto: boolean;
  dry: boolean;
  fan: boolean;
}

/** Leave a mode out only when the unit says it doesn't have it. */
export function supportedModes(caps: MelviewCapabilities): SupportedModes {
  const coolOnly = caps.hascoolonly === 1;
  return {
    heat: !coolOnly,
    cool: true,
    auto: !coolOnly && caps.hasautomode !== 0,
    dry: caps.hasdrymode !== 0,
    fan: true,
  };
}

export function temperatureStep(caps: MelviewCapabilities): number {
  return caps.halfdeg === 1 ? 0.5 : 1;
}

export function temperatureRange(caps: MelviewCapabilities, mode: Mode): MelviewRange {
  const range = caps.max?.[String(mode)];
  const min = Number(range?.min);
  const max = Number(range?.max);
  // Ignore ranges that are missing, back to front or not plausible for an air conditioner.
  if (Number.isFinite(min) && Number.isFinite(max) && min < max && min >= 0 && max <= 40) {
    return { min, max };
  }
  return DEFAULT_RANGE;
}

/** Round a temperature to the unit's step and clamp it to the mode's range. */
export function normaliseTemperature(caps: MelviewCapabilities, mode: Mode, value: number): number {
  const step = temperatureStep(caps);
  const range = temperatureRange(caps, mode);
  const rounded = Math.round(value / step) * step;
  return Math.min(range.max, Math.max(range.min, rounded));
}

export function canSwingVertical(caps: MelviewCapabilities): boolean {
  return caps.hasswing === 1;
}

export function canSwingHorizontal(caps: MelviewCapabilities): boolean {
  return caps.hasairdirh === 1;
}

/** Vertical vane position to restore when swing is turned off. */
export function verticalSwingOffCode(caps: MelviewCapabilities): number {
  return caps.hasairauto === 1 ? VANE_V_AUTO : VANE_V_MIDDLE;
}

export function parseTemperature(value: string | number | undefined): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const n = typeof value === 'number' ? value : parseFloat(value);
  // Readings outside -50..100 °C are sensor faults or junk, not temperatures.
  return Number.isFinite(n) && n >= -50 && n <= 100 ? n : undefined;
}

export type Activity = 'inactive' | 'idle' | 'heating' | 'cooling';

/**
 * What the unit is doing right now. Melview doesn't report compressor
 * activity, so this compares room and target temperature, and treats
 * `standby` (pre-heat or defrost) as idle.
 */
export function currentActivity(state: MelviewState): Activity {
  if (!state.power) {
    return 'inactive';
  }
  const room = parseTemperature(state.roomtemp);
  const target = parseTemperature(state.settemp);
  const wantsHeat = room !== undefined && target !== undefined && room < target;
  const wantsCool = room !== undefined && target !== undefined && room > target;
  switch (state.setmode) {
    case Mode.HEAT:
      return state.standby || !wantsHeat ? 'idle' : 'heating';
    case Mode.COOL:
      return wantsCool ? 'cooling' : 'idle';
    case Mode.AUTO:
      if (state.standby) {
        return 'idle';
      }
      if (state.automode === Mode.HEAT) {
        return 'heating';
      }
      if (state.automode === Mode.COOL) {
        return 'cooling';
      }
      return wantsHeat ? 'heating' : wantsCool ? 'cooling' : 'idle';
    default:
      return 'idle';
  }
}

/** True when Melview reports a real fault code for the unit. */
export function hasFault(state: MelviewState | undefined): boolean {
  const fault = String(state?.fault ?? '').trim().toLowerCase();
  return fault !== '' && fault !== '0' && fault !== 'ok' && fault !== 'none';
}

/** Pre-heat or defrost: the unit is in a heating mode but holding off while it warms up or defrosts. */
export function isDefrosting(state: MelviewState | undefined): boolean {
  return !!state?.power && !!state.standby && (state.setmode === Mode.HEAT || state.setmode === Mode.AUTO);
}

/** Signal bars at which the adapter counts as full strength. */
const WIFI_FULL_BARS = 4;

/**
 * Wi-Fi signal as a percentage. Melview's unit list reports it in its `wifi`
 * field as signal bars, for example "3" (the Wi-Fi Control app shows bars).
 * Small whole numbers (0-5) are read as bars out of 4, negative numbers as dBm
 * (-90 is 0%, -30 is 100%), and anything else up to 100 as a percentage already.
 */
export function wifiPercent(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : parseFloat(String(raw ?? ''));
  if (!Number.isFinite(n)) {
    return undefined;
  }
  if (n < 0) {
    const dbm = Math.min(-30, Math.max(-90, n));
    return Math.round(((dbm + 90) / 60) * 100);
  }
  if (Number.isInteger(n) && n <= 5) {
    return Math.round((Math.min(n, WIFI_FULL_BARS) / WIFI_FULL_BARS) * 100);
  }
  return n <= 100 ? Math.round(n) : undefined;
}
