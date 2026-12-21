import { PlatformAccessory, Service } from 'homebridge';

import { parseTemperature } from './melview/capabilities.js';
import { MelviewUnit } from './melview/unit.js';
import type { MelviewPlatform } from './platform.js';

export type TemperatureKind = 'outdoor' | 'room';

const KINDS: Record<TemperatureKind, { label: string; model: string; field: 'outdoortemp' | 'roomtemp' }> = {
  outdoor: { label: 'Outdoor', model: 'Outdoor temperature', field: 'outdoortemp' },
  room: { label: 'Temperature', model: 'Room temperature', field: 'roomtemp' },
};

export function temperatureAccessoryName(unitName: string, kind: TemperatureKind): string {
  return `${unitName} ${KINDS[kind].label}`;
}

export function temperatureField(kind: TemperatureKind): 'outdoortemp' | 'roomtemp' {
  return KINDS[kind].field;
}

/**
 * One of the unit's temperature readings as its own accessory, so it can sit
 * in a different room from the air conditioner: the outdoor reading (for an
 * Outdoors room) or the room reading the unit measures.
 */
export class TemperatureAccessory {
  private readonly sensor: Service;
  private lastReading?: number;
  private readonly onUpdate = () => this.pushState();

  constructor(
    private readonly platform: MelviewPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly unit: MelviewUnit,
    private readonly kind: TemperatureKind,
  ) {
    const { Service: S, Characteristic: C } = platform;
    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'Mitsubishi Electric')
      .setCharacteristic(C.Model, KINDS[kind].model)
      .setCharacteristic(C.SerialNumber, `${unit.id}-${kind}`);

    const name = temperatureAccessoryName(unit.name, kind);
    let sensor = accessory.getService(S.TemperatureSensor);
    if (!sensor) {
      sensor = accessory.addService(new S.TemperatureSensor(name));
      sensor.addOptionalCharacteristic(C.ConfiguredName);
      sensor.setCharacteristic(C.ConfiguredName, name);
    }
    this.sensor = sensor;
    sensor.addOptionalCharacteristic(C.StatusActive);
    sensor.getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 100, minStep: 0.1 })
      .onGet(() => this.reading() ?? this.lastReading ?? 0);
    unit.on('update', this.onUpdate);
    this.pushState();
  }

  private reading(): number | undefined {
    return parseTemperature(this.unit.state?.[KINDS[this.kind].field]);
  }

  private pushState(): void {
    const C = this.platform.Characteristic;
    const reading = this.reading();
    if (reading !== undefined) {
      this.lastReading = reading;
      this.sensor.updateCharacteristic(C.CurrentTemperature, reading);
    }
    this.sensor.updateCharacteristic(C.StatusActive, this.unit.online && reading !== undefined);
  }

  dispose(): void {
    this.unit.off('update', this.onUpdate);
  }
}
