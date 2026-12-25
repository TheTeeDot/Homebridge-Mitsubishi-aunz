import {
  API, Characteristic, DynamicPlatformPlugin, Logging, MatterAccessory, PlatformAccessory, PlatformConfig, Service,
} from 'homebridge';

import { MelviewAccessory } from './accessory.js';
import { PluginConfig, readConfig } from './config.js';
import { parseTemperature } from './melview/capabilities.js';
import { TemperatureAccessory, TemperatureKind, temperatureAccessoryName, temperatureField } from './temperatureAccessory.js';
import { VaneAccessory } from './vaneAccessory.js';
import { MelviewMatterAccessory } from './matterAccessory.js';
import { MelviewAuthError, MelviewClient, MelviewError } from './melview/client.js';
import { MelviewUnit, PowerGuard } from './melview/unit.js';
import { cleanUnitReply, homeKitName, isSafeId, logText } from './melview/validate.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

const DISCOVERY_RETRY_MIN_MS = 30_000;
const DISCOVERY_RETRY_MAX_MS = 15 * 60_000;
const CAPABILITY_REFRESH_MS = 6 * 60 * 60_000;
/** How often to re-read the unit list, which carries each unit's Wi-Fi signal. */
const ROOMS_REFRESH_MS = 10 * 60_000;

interface UnitHandler {
  readonly unit: MelviewUnit;
  dispose(): void;
}

export class MelviewPlatform implements DynamicPlatformPlugin {
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;
  readonly settings: PluginConfig;
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly handlers = new Map<string, UnitHandler>();
  private readonly cachedMatter = new Map<string, MatterAccessory>();
  private matterMode = false;
  private readonly vanes = new Map<string, VaneAccessory>();
  private readonly vaneUuids = new Set<string>();
  private readonly outdoors = new Map<string, TemperatureAccessory>();
  private readonly outdoorUuids = new Set<string>();
  private readonly outdoorWaiters = new Map<string, { unit: MelviewUnit; listener: () => void }>();
  private client?: MelviewClient;
  private pollTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private retryDelay = DISCOVERY_RETRY_MIN_MS;
  private lastCapabilityRefresh = 0;
  private lastRoomsRefresh = 0;
  private readonly wifiByUnit = new Map<string, unknown>();
  private stopped = false;

  constructor(
    readonly log: Logging,
    readonly config: PlatformConfig,
    readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.settings = readConfig(config);

    if (!this.settings.user || !this.settings.password) {
      this.log.error('Enter the email and password you use in the Mitsubishi Wi-Fi Control app.');
      return;
    }

    this.client = new MelviewClient({ user: this.settings.user, password: this.settings.password, log: this.log });
    api.on('didFinishLaunching', () => void this.discover());
    api.on('shutdown', () => this.stop());
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  configureMatterAccessory(accessory: MatterAccessory): void {
    this.cachedMatter.set(accessory.UUID, accessory);
  }

  /** Matter mode needs both the setting and a bridge with Matter switched on. */
  private resolveMatterMode(): boolean {
    if (!this.settings.matter) {
      return false;
    }
    if (!this.api.matter) {
      this.log.error('Matter mode is on, but Matter is not enabled for this bridge. ' +
        'Turn on Matter for the bridge in Homebridge settings. Using HomeKit for now.');
      return false;
    }
    return true;
  }

  /** The shared Melview login, for accessories that read more than unit status. */
  get melview(): MelviewClient | undefined {
    return this.client;
  }

  private powerGuard(): PowerGuard | undefined {
    const { shortCycleGuard, minOffMinutes, minRunMinutes } = this.settings;
    return shortCycleGuard ? { minOffMs: minOffMinutes * 60_000, minRunMs: minRunMinutes * 60_000 } : undefined;
  }

  private isIgnoredBuilding(building: { buildingid: string; building: string }): boolean {
    const id = String(building.buildingid ?? '').trim();
    const name = String(building.building ?? '').trim().toLowerCase();
    return this.settings.ignoreBuildings.some(entry => entry === id || entry.toLowerCase() === name);
  }

  private async discover(): Promise<void> {
    if (!this.client || this.stopped) {
      return;
    }
    try {
      this.matterMode = this.resolveMatterMode();
      const buildings = await this.client.buildings();
      // An empty list is more likely a Melview fault than every unit being removed at once. Acting on it
      // would delete the accessories, and with them their rooms and automations, so try again instead.
      if (!buildings.some(b => b.units?.length) && this.cached.size + this.cachedMatter.size > 0) {
        throw new MelviewError('Melview listed no units, so the existing accessories are being kept. ' +
          'If you have removed every unit from your account, remove the accessories in the Homebridge UI');
      }
      const seen = new Set<string>();
      const seenMatter = new Set<string>();
      const ignored = new Set<string>();
      let failed = 0;
      for (const building of buildings) {
        const units = building.units ?? [];
        const label = `building "${logText(building.building)}" (${logText(building.buildingid, 20)})`;
        if (this.isIgnoredBuilding(building)) {
          this.log.info(`Skipping ${label} with ${units.length} unit(s): ignored in settings`);
          units.forEach(room => ignored.add(this.api.hap.uuid.generate(`melview:${room.unitid}`)));
          continue;
        }
        this.log.info(`Found ${label} with ${units.length} unit(s)`);
        for (const room of units) {
          this.wifiByUnit.set(String(room.unitid), room.wifi);
          if (!isSafeId(room.unitid)) {
            this.log.warn('Skipping a unit with an unexpected id from Melview');
            continue;
          }
          if (this.settings.excludeUnits.includes(String(room.unitid))) {
            this.log.info(`Skipping excluded unit ${logText(room.room)} (${room.unitid})`);
            continue;
          }
          const uuid = this.api.hap.uuid.generate(`melview:${room.unitid}`);
          const name = homeKitName(room.room);
          // One unit failing (for example, its capabilities not loading) mustn't hold up the others.
          // It keeps its cached accessory and is tried again shortly.
          try {
            if (this.matterMode) {
              seenMatter.add(await this.setUpMatterUnit(uuid, String(room.unitid), name));
            } else {
              seen.add(uuid);
              await this.setUpUnit(uuid, String(room.unitid), name);
            }
          } catch (e) {
            if (e instanceof MelviewAuthError) {
              throw e;
            }
            failed++;
            seenMatter.add(this.api.hap.uuid.generate(`melview-matter:${room.unitid}`));
            this.log.warn(`${name}: could not be set up yet: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }
      // Only prune once Melview has given us a full list.
      const stale = [...this.cached.values()]
        .filter(a => !seen.has(a.UUID) && !this.vaneUuids.has(a.UUID) && !this.outdoorUuids.has(a.UUID));
      if (stale.length > 0) {
        stale.forEach(a => {
          this.log.info(`Removing ${a.displayName}: ` +
            (ignored.has(a.UUID) ? 'its building is ignored in settings' : 'no longer on the Melview account'));
          this.handlers.get(a.UUID)?.dispose();
          this.handlers.delete(a.UUID);
          this.vanes.get(a.UUID)?.dispose();
          this.vanes.delete(a.UUID);
          this.outdoors.get(a.UUID)?.dispose();
          this.outdoors.delete(a.UUID);
          this.cached.delete(a.UUID);
        });
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      }
      const staleMatter = [...this.cachedMatter.values()].filter(a => !seenMatter.has(a.UUID));
      if (staleMatter.length > 0 && this.api.matter) {
        staleMatter.forEach(a => {
          this.log.info(`Removing Matter accessory ${a.displayName}`);
          this.cachedMatter.delete(a.UUID);
        });
        await this.api.matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, staleMatter);
      }
      this.lastCapabilityRefresh = Date.now();
      this.lastRoomsRefresh = Date.now();
      this.applyWifi();
      this.schedulePoll();
      if (failed > 0) {
        const delay = this.retryDelay;
        this.log.info(`Trying the ${failed} unit(s) that failed again in ${Math.round(delay / 60_000 * 10) / 10} min.`);
        this.retryDelay = Math.min(DISCOVERY_RETRY_MAX_MS, this.retryDelay * 2);
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => void this.discover(), delay);
      } else {
        this.retryDelay = DISCOVERY_RETRY_MIN_MS;
      }
    } catch (e) {
      const delay = e instanceof MelviewAuthError ? DISCOVERY_RETRY_MAX_MS : this.retryDelay;
      this.log.error(`Could not set up units: ${e instanceof Error ? e.message : String(e)}. ` +
        `Trying again in ${Math.round(delay / 60_000 * 10) / 10} min.`);
      this.retryDelay = Math.min(DISCOVERY_RETRY_MAX_MS, this.retryDelay * 2);
      this.retryTimer = setTimeout(() => void this.discover(), delay);
    }
  }

  private async setUpUnit(uuid: string, unitId: string, room: string): Promise<void> {
    if (this.handlers.has(uuid)) {
      return;
    }
    let accessory = this.cached.get(uuid);
    const unit = new MelviewUnit(this.client!, unitId, room, this.log, this.settings.localControl);
    unit.setPowerGuard(this.powerGuard());
    try {
      await unit.refreshCapabilities();
    } catch (e) {
      if (!accessory?.context.caps) {
        throw e;
      }
      this.log.warn(`${room}: could not refresh capabilities, using the saved ones: ${String(e)}`);
      unit.caps = cleanUnitReply(accessory.context.caps) ?? {};
    }
    await unit.poll(true);
    this.logCapabilities(unit);

    if (!accessory) {
      this.log.info(`Adding ${room} (${unitId})`);
      accessory = new this.api.platformAccessory(room, uuid, this.api.hap.Categories.AIR_CONDITIONER);
      accessory.context.unitId = unitId;
      accessory.context.caps = unit.caps;
      this.handlers.set(uuid, new MelviewAccessory(this, accessory, unit));
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.set(uuid, accessory);
    } else {
      this.log.info(`Restoring ${room} (${unitId})`);
      accessory.context.unitId = unitId;
      accessory.context.caps = unit.caps;
      this.handlers.set(uuid, new MelviewAccessory(this, accessory, unit));
      this.api.updatePlatformAccessories([accessory]);
    }
    this.setUpVanes(unit);
    this.setUpTemperature(unit, 'outdoor',
      this.settings.outdoorTemperature && this.settings.outdoorAccessory && unit.caps.hasoutdoortemp === 1);
    this.setUpTemperature(unit, 'room', this.settings.roomTemperatureAccessory);
  }

  /** Outdoor or room temperature as its own accessory, so it can go in a different room. */
  private setUpTemperature(unit: MelviewUnit, kind: TemperatureKind, wanted: boolean): void {
    const uuid = this.api.hap.uuid.generate(`melview-${kind}:${unit.id}`);
    if (!wanted) {
      return; // a cached accessory is pruned as stale after discovery
    }
    this.outdoorUuids.add(uuid);
    if (this.outdoors.has(uuid) || this.outdoorWaiters.has(uuid)) {
      return;
    }
    const cached = this.cached.get(uuid);
    const name = temperatureAccessoryName(unit.name, kind);
    const hasReading = () => parseTemperature(unit.state?.[temperatureField(kind)]) !== undefined;
    const publish = () => {
      const accessory = cached ?? new this.api.platformAccessory(name, uuid, this.api.hap.Categories.SENSOR);
      accessory.context.unitId = unit.id;
      this.outdoors.set(uuid, new TemperatureAccessory(this, accessory, unit, kind));
      if (cached) {
        this.api.updatePlatformAccessories([accessory]);
      } else {
        this.log.info(`Adding ${name} as its own accessory`);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.cached.set(uuid, accessory);
      }
    };
    if (cached || hasReading()) {
      publish();
      return;
    }
    // Wait for Melview's first reading rather than show 0°.
    this.log.info(`${unit.name}: Melview hasn't sent ${kind === 'outdoor' ? 'an outdoor' : 'a room'} temperature yet; ` +
      `${name} will appear once it does`);
    const listener = () => {
      if (!hasReading() || this.stopped) {
        return;
      }
      unit.off('update', listener);
      this.outdoorWaiters.delete(uuid);
      publish();
    };
    this.outdoorWaiters.set(uuid, { unit, listener });
    unit.on('update', listener);
  }

  /** Vane position switches live on their own accessory so they show as separate tiles. */
  private setUpVanes(unit: MelviewUnit): void {
    const uuid = this.api.hap.uuid.generate(`melview-vanes:${unit.id}`);
    const cached = this.cached.get(uuid);
    const wanted = this.settings.vanePositions && unit.caps.hasairdir === 1;
    if (this.settings.vanePositions && !wanted) {
      this.log.info(`${unit.name}: no adjustable vanes reported, so no vane switches`);
    }
    if (!wanted) {
      return; // a cached vane accessory is pruned as stale after discovery
    }
    this.vaneUuids.add(uuid);
    if (this.vanes.has(uuid)) {
      return;
    }
    const accessory = cached ?? new this.api.platformAccessory(`${unit.name} Vane`, uuid, this.api.hap.Categories.SWITCH);
    accessory.context.unitId = unit.id;
    this.vanes.set(uuid, new VaneAccessory(this, accessory, unit));
    if (cached) {
      this.api.updatePlatformAccessories([accessory]);
    } else {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.set(uuid, accessory);
    }
  }

  /** One line per unit so users can see what Melview says their unit supports. */
  private logCapabilities(unit: MelviewUnit): void {
    const c = unit.caps;
    const yes = (v: number | undefined) => (v === 1 ? 'yes' : 'no');
    const raw = (v: unknown) => logText(JSON.stringify(v ?? null), 20);
    this.log.info(`${unit.name} (${unit.id}): model ${logText(c.modelname || c.unittype || 'unknown')}, ` +
      `adapter ${logText(c.adaptortype || 'unknown')}, ` +
      `fan speeds ${logText(c.fanstage ?? '?', 20)}, auto fan ${yes(c.hasautofan)}, auto mode ${c.hasautomode === 0 ? 'no' : 'yes'}, ` +
      `dry ${c.hasdrymode === 0 ? 'no' : 'yes'}, cool only ${yes(c.hascoolonly)}, half degrees ${yes(c.halfdeg)}, ` +
      `swing ${yes(c.hasswing)}, horizontal vane ${yes(c.hasairdirh)}, outdoor temp ${yes(c.hasoutdoortemp)}, ` +
      `energy monitoring ${yes(c.hasenergy)}, zones ${unit.state?.zones?.length ?? 0}, ` +
      `outdoor reading ${raw(unit.state?.outdoortemp)}, ` +
      `fault ${raw(unit.state?.fault)}, ` +
      `Wi-Fi signal ${raw(this.wifiByUnit.get(unit.id))}`);
  }

  /** Matter mode: publish the unit as a Matter air conditioner. Returns its Matter UUID. */
  private async setUpMatterUnit(hapUuid: string, unitId: string, room: string): Promise<string> {
    const unit = new MelviewUnit(this.client!, unitId, room, this.log, this.settings.localControl);
    unit.setPowerGuard(this.powerGuard());
    await unit.refreshCapabilities();
    await unit.poll(true);
    this.logCapabilities(unit);
    const accessory = new MelviewMatterAccessory(this.api, this.log, this.client!, unit, {
      autoMode: this.settings.matterAutoMode,
      energy: this.settings.energy,
      outdoorTemperature: this.settings.outdoorTemperature,
      zones: this.settings.zones,
      defrostSensor: this.settings.defrostSensor,
      faultSensor: this.settings.faultSensor,
    });
    if (this.handlers.has(accessory.uuid)) {
      unit.dispose();
      return accessory.uuid;
    }
    const cached = this.cachedMatter.get(accessory.uuid);
    this.log.info(`${cached ? 'Restoring' : 'Adding'} ${room} (${unitId}) as a Matter air conditioner` +
      (unit.caps.hasenergy === 1 && this.settings.energy ? ' with energy reporting' : ''));
    try {
      await accessory.register(cached?.context as Record<string, unknown> | undefined);
    } catch (e) {
      accessory.dispose();
      throw new Error(`could not publish ${room} over Matter (${e instanceof Error ? e.message : String(e)})`, { cause: e });
    }
    this.handlers.set(accessory.uuid, accessory);
    this.cachedMatter.set(accessory.uuid, { UUID: accessory.uuid, displayName: room } as MatterAccessory);
    // The HomeKit tile would duplicate the Matter one.
    const hap = this.cached.get(hapUuid);
    if (hap) {
      this.log.info(`${room}: removing the HomeKit tile now that it's published over Matter`);
      this.handlers.get(hapUuid)?.dispose();
      this.handlers.delete(hapUuid);
      this.cached.delete(hapUuid);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [hap]);
    }
    return accessory.uuid;
  }

  private schedulePoll(): void {
    if (this.stopped) {
      return;
    }
    clearTimeout(this.pollTimer); // only ever one poll loop, even after a re-discovery
    this.pollTimer = setTimeout(() => void this.pollAll(), this.settings.pollInterval * 1000);
  }

  private applyWifi(): void {
    for (const handler of this.handlers.values()) {
      handler.unit.setWifi(this.wifiByUnit.get(handler.unit.id));
    }
  }

  private async refreshRooms(): Promise<void> {
    try {
      for (const building of await this.client!.buildings()) {
        for (const room of building.units ?? []) {
          this.wifiByUnit.set(String(room.unitid), room.wifi);
        }
      }
      this.applyWifi();
    } catch (e) {
      this.log.debug(`Could not refresh the unit list: ${String(e)}`);
    }
    this.lastRoomsRefresh = Date.now();
  }

  /** Poll units one after another, so a large account doesn't burst requests at Melview. */
  private async pollAll(): Promise<void> {
    try {
      if (this.settings.wifiSignal && Date.now() - this.lastRoomsRefresh > ROOMS_REFRESH_MS) {
        await this.refreshRooms();
      }
      const refreshCaps = Date.now() - this.lastCapabilityRefresh > CAPABILITY_REFRESH_MS;
      for (const handler of [...this.handlers.values()]) {
        if (this.stopped) {
          return;
        }
        if (refreshCaps) {
          await handler.unit.refreshCapabilities().catch(e => this.log.debug(`Capability refresh failed: ${String(e)}`));
        }
        await handler.unit.poll();
      }
      if (refreshCaps) {
        this.lastCapabilityRefresh = Date.now();
      }
    } catch (e) {
      this.log.warn(`Status check failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      // Polling carries on whatever happened above.
      this.schedulePoll();
    }
  }

  private stop(): void {
    this.stopped = true;
    clearTimeout(this.pollTimer);
    clearTimeout(this.retryTimer);
    this.vanes.forEach(v => v.dispose());
    this.outdoors.forEach(o => o.dispose());
    this.outdoorWaiters.forEach(({ unit, listener }) => unit.off('update', listener));
    this.outdoorWaiters.clear();
    this.handlers.forEach(h => h.dispose());
  }
}
