import { PlatformAccessory, Service } from 'homebridge';

import { parseTemperature } from './melview/capabilities.js';
import { MelviewUnit } from './melview/unit.js';
import type { MelviewPlatform } from './platform.js';

/**
 * The unit's outdoor temperature as its own accessory, so it can sit in a
 * different room (such as Outdoors) from the air conditioner.
 */
export class OutdoorAccessory {
  private readonly sensor: Service;
  private lastReading?: number;
  private readonly onUpdate = () => this.pushState();

  constructor(
    private readonly platform: MelviewPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly unit: MelviewUnit,
  ) {
    const { Service: S, Characteristic: C } = platform;
    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'Mitsubishi Electric')
      .setCharacteristic(C.Model, 'Outdoor temperature')
      .setCharacteristic(C.SerialNumber, `${unit.id}-outdoor`);

    const name = `${unit.name} Outdoor`;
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
    return parseTemperature(this.unit.state?.outdoortemp);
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
