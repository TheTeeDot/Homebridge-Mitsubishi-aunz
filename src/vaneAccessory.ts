import { PlatformAccessory, Service } from 'homebridge';

import { canSwingVertical, VANE_V_AUTO, VANE_V_SWING, verticalSwingOffCode } from './melview/capabilities.js';
import * as cmd from './melview/commands.js';
import { MelviewUnit } from './melview/unit.js';
import type { MelviewPlatform } from './platform.js';

/**
 * Vane position switches for one unit, published as their own accessory so
 * they show as separate tiles in the Home app. They act like radio buttons
 * and follow the position the unit reports.
 */
export class VaneAccessory {
  private readonly switches: { service: Service; code: number }[] = [];
  private readonly onUpdate = () => this.pushState();

  constructor(
    private readonly platform: MelviewPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly unit: MelviewUnit,
  ) {
    const { Service: S, Characteristic: C } = platform;
    const caps = unit.caps;
    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'Mitsubishi Electric')
      .setCharacteristic(C.Model, 'Vane position')
      .setCharacteristic(C.SerialNumber, `${unit.id}-vane`);

    const positions: [string, string, number][] = [
      ...(caps.hasairauto === 1 ? [['vane-auto', 'Vane Auto', VANE_V_AUTO] as [string, string, number]] : []),
      ...[1, 2, 3, 4, 5].map(n => [`vane-${n}`, `Vane ${n}`, n] as [string, string, number]),
      ...(canSwingVertical(caps) ? [['vane-swing', 'Vane Swing', VANE_V_SWING] as [string, string, number]] : []),
    ];
    const wanted = new Set(positions.map(p => p[0]));
    for (const s of [...accessory.services]) {
      if (s.UUID === S.Switch.UUID && s.subtype && !wanted.has(s.subtype)) {
        accessory.removeService(s);
      }
    }
    for (const [subtype, label, code] of positions) {
      const name = `${unit.name} ${label}`;
      let service = accessory.getServiceById(S.Switch, subtype);
      if (!service) {
        service = accessory.addService(new S.Switch(name, subtype));
        service.addOptionalCharacteristic(C.ConfiguredName);
        service.setCharacteristic(C.ConfiguredName, name);
      }
      service.getCharacteristic(C.On)
        .onGet(() => {
          if (!this.unit.online) {
            throw this.notResponding();
          }
          return this.unit.state?.airdir === code;
        })
        .onSet(async v => {
          try {
            await this.set(code, !!v);
          } catch {
            throw this.notResponding();
          }
        });
      this.switches.push({ service, code });
    }
    unit.on('update', this.onUpdate);
    this.pushState();
  }

  private notResponding() {
    const hap = this.platform.api.hap;
    return new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  private set(code: number, on: boolean): Promise<void> {
    if (on) {
      return this.unit.send(cmd.vaneVertical(code));
    }
    // Turning off the active position goes back to Auto (or the middle when there's no Auto).
    const fallback = verticalSwingOffCode(this.unit.caps);
    if (this.unit.state?.airdir === code && fallback !== code) {
      return this.unit.send(cmd.vaneVertical(fallback));
    }
    setTimeout(() => this.pushState(), 100); // snap the switch back if nothing changes
    return Promise.resolve();
  }

  private pushState(): void {
    const C = this.platform.Characteristic;
    for (const { service, code } of this.switches) {
      if (this.unit.online) {
        service.updateCharacteristic(C.On, this.unit.state?.airdir === code);
      } else {
        service.updateCharacteristic(C.On, this.notResponding());
      }
    }
  }

  dispose(): void {
    this.unit.off('update', this.onUpdate);
  }
}
