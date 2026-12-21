/**
 * Shapes of the AU/NZ Melview cloud API (api.melview.net), as used by the
 * Mitsubishi Electric "Wi-Fi Control" app. Fields are optional where some
 * units or adapters leave them out.
 */

export interface MelviewRange {
  min: number;
  max: number;
}

export interface MelviewRoomUnit {
  unitid: string;
  room: string;
  power?: string;
  wifi?: string;
  mode?: string;
  temp?: string;
  settemp?: string;
  status?: string;
}

export interface MelviewBuilding {
  buildingid: string;
  building: string;
  units: MelviewRoomUnit[];
}

export interface MelviewAccount {
  id?: number;
  userunits?: number;
  [key: string]: unknown;
}

export interface MelviewCapabilities {
  id?: string;
  unitname?: string;
  unittype?: string;
  modelname?: string;
  adaptortype?: string;
  localip?: string;
  fault?: string;
  error?: string;
  halfdeg?: number;
  fanstage?: number;
  hasautofan?: number;
  hasautomode?: number;
  hascoolonly?: number;
  hasdrymode?: number;
  hasairdir?: number;
  hasairdirh?: number;
  hasairauto?: number;
  hasswing?: number;
  hasoutdoortemp?: number;
  hasenergy?: number;
  max?: Record<string, MelviewRange>;
  /** Ducted units: zones with `display` 0 are hidden in the app. */
  zones?: (MelviewZone & { display?: number })[];
}

export interface MelviewZone {
  zoneid: number | string;
  name: string;
  status: number;
}

/** Unit state, returned by unitcommand.aspx both for a status read and after a command. */
export interface MelviewState {
  id?: string;
  power: number;
  standby?: number;
  setmode: number;
  automode?: number;
  setfan: number;
  settemp: string;
  roomtemp: string;
  outdoortemp?: string;
  airdir?: number;
  airdirh?: number;
  fault: string;
  error: string;
  lc?: string;
  zones?: MelviewZone[];
}

/** One hour of the energy report: `date` is the unit's local time ("yyyy-MM-dd HH:mm:ss"), `used` is Wh. */
export interface MelviewEnergyBucket {
  date: string;
  used: number;
}

/** Melview operating mode codes (the `MD` command and the `setmode` field). */
export enum Mode {
  HEAT = 1,
  DRY = 2,
  COOL = 3,
  FAN = 7,
  AUTO = 8,
}
