import { EventEmitter } from 'node:events';

import { MelviewClient, MelviewLogger } from './client.js';
import { Command, joinCommands, power } from './commands.js';
import { hasFault } from './capabilities.js';
import { MelviewCapabilities, MelviewState } from './types.js';
import { logText } from './validate.js';

/** Wait this long for more changes (e.g. a temperature slider drag) before sending. */
const COALESCE_MS = 400;
/** Ignore polls this soon after a command, so a stale reply doesn't flip HomeKit back. */
const POLL_QUIET_MS = 10_000;
/** Consecutive failed polls before HomeKit shows the unit as not responding. */
const OFFLINE_AFTER_FAILURES = 2;

const STATE_KEYS: (keyof MelviewState)[] = [
  'power', 'standby', 'setmode', 'automode', 'setfan', 'settemp', 'roomtemp', 'outdoortemp',
  'airdir', 'airdirh', 'fault', 'error', 'zones',
];

/** Short-cycle guard: minimum times between compressor starts and stops. */
export interface PowerGuard {
  minOffMs: number;
  minRunMs: number;
}

interface Waiter {
  resolve: () => void;
  reject: (e: unknown) => void;
}

/**
 * One Melview unit: its capabilities, last known state and a command queue.
 * Emits 'update' whenever the state (or its online status) changes.
 */
export class MelviewUnit extends EventEmitter {
  caps: MelviewCapabilities = {};
  online = false;
  private raw?: MelviewState;
  /** Power change held back by the short-cycle guard; HomeKit shows it straight away. */
  private held?: { on: boolean; timer: NodeJS.Timeout };
  private guard?: PowerGuard;
  /** When the unit last turned on or off (0 if not seen yet). */
  private powerChangedAt = 0;
  private lastPower?: boolean;
  /** Fault code last logged, so each change is logged once. */
  private lastFault = '';
  /** Raw `wifi` value from Melview's unit list. */
  wifi?: unknown;
  private pending: Command[] = [];
  private waiters: Waiter[] = [];
  private timer?: NodeJS.Timeout;
  private chain: Promise<void> = Promise.resolve();
  private lastCommandAt = 0;
  private failures = 0;
  private disposed = false;

  constructor(
    private readonly client: MelviewClient,
    readonly id: string,
    public name: string,
    private readonly log: MelviewLogger,
    private readonly localControl: boolean,
    private readonly now: () => number = Date.now,
  ) {
    super();
  }

  /**
   * Tell listeners the state changed. A listener that throws is logged here:
   * most callers run from timers, where an uncaught error would stop Homebridge.
   */
  private notify(): void {
    try {
      this.emit('update');
    } catch (e) {
      this.log.warn(`${this.name}: could not update HomeKit: ${logText(e instanceof Error ? e.message : e, 200)}`);
    }
  }

  /** The unit's state, with any power change the guard is holding shown as done. */
  get state(): MelviewState | undefined {
    if (!this.raw || !this.held) {
      return this.raw;
    }
    return { ...this.raw, power: this.held.on ? 1 : 0 };
  }

  set state(value: MelviewState | undefined) {
    this.raw = value;
    this.notePower();
    this.noteFault();
  }

  /**
   * Log fault codes as they appear and clear, since HomeKit only shows a warning
   * triangle. A COMM fault (adapter offline) is logged by poll().
   */
  private noteFault(): void {
    const fault = hasFault(this.raw) ? logText(this.raw?.fault, 30) : '';
    if (fault === this.lastFault) {
      return;
    }
    if (fault && fault.toUpperCase() !== 'COMM') {
      this.log.warn(`${this.name}: the unit reports fault code "${fault}". HomeKit shows this as a warning on the tile. ` +
        'The Wi-Fi Control app or the wall controller may show more detail.');
    } else if (!fault && this.lastFault && this.lastFault.toUpperCase() !== 'COMM') {
      this.log.info(`${this.name}: fault "${this.lastFault}" has cleared`);
    }
    this.lastFault = fault;
  }

  /** Turn the short-cycle guard on (with its minimum times) or off. */
  setPowerGuard(guard: PowerGuard | undefined): void {
    this.guard = guard && (guard.minOffMs > 0 || guard.minRunMs > 0) ? guard : undefined;
  }

  /** Track power changes from any source: HomeKit, the remote or the app. */
  private notePower(): void {
    if (!this.raw) {
      return;
    }
    const on = !!this.raw.power;
    if (this.lastPower !== undefined && on !== this.lastPower) {
      this.powerChangedAt = this.now();
    }
    this.lastPower = on;
    if (this.held && this.held.on === on) {
      this.clearHeld(); // it got there anyway (remote, app or wall controller)
    }
  }

  private clearHeld(): void {
    if (this.held) {
      clearTimeout(this.held.timer);
      this.held = undefined;
    }
  }

  /**
   * How long the guard wants a power change to wait, in ms (0 = send now).
   * Changes from the remote or the app are never held; only this plugin's.
   */
  private guardDelay(on: boolean): number {
    if (!this.guard || !this.raw || this.powerChangedAt === 0 || on === !!this.raw.power) {
      return 0;
    }
    const since = this.now() - this.powerChangedAt;
    const minimum = on ? this.guard.minOffMs : this.guard.minRunMs;
    return Math.max(0, minimum - since);
  }

  async refreshCapabilities(): Promise<void> {
    this.caps = await this.client.capabilities(this.id);
    if (this.caps.error && this.caps.error !== 'ok') {
      this.log.warn(`${this.name}: Melview reported capabilities error "${logText(this.caps.error)}"; continuing`);
    }
  }

  /** Fetch the unit's state. Never throws; failures mark the unit offline. */
  async poll(force = false): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (!force && this.now() - this.lastCommandAt < POLL_QUIET_MS) {
      return;
    }
    try {
      const state = await this.client.status(this.id);
      if (!force && this.now() - this.lastCommandAt < POLL_QUIET_MS) {
        return; // a command went out while we were waiting
      }
      const wasOnline = this.online;
      this.state = state;
      this.failures = 0;
      this.online = String(state.fault).toUpperCase() !== 'COMM';
      if (!this.online && wasOnline) {
        this.log.warn(`${this.name}: the unit is not talking to Melview (COMM fault). Check the Wi-Fi adapter.`);
      } else if (this.online && !wasOnline) {
        this.log.info(`${this.name}: connected`);
      }
    } catch (e) {
      this.failures++;
      // One failed poll is often a blip; mark the unit unreachable on the second in a row.
      if (this.online && this.failures >= OFFLINE_AFTER_FAILURES) {
        this.log.warn(`${this.name}: not responding: ${e instanceof Error ? e.message : String(e)}`);
        this.online = false;
      } else {
        this.log.debug(`${this.name}: could not read status: ${String(e)}`);
        if (!this.state) {
          this.online = false;
        }
      }
    }
    this.notify();
  }

  /**
   * Queue commands for the unit. Commands queued within a short window go out
   * together as one request; the promise settles when Melview has answered.
   */
  send(...commands: Command[]): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error('Shutting down'));
    }
    this.pending.push(...commands);
    this.lastCommandAt = this.now();
    const done = new Promise<void>((resolve, reject) => this.waiters.push({ resolve, reject }));
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => this.flush(), COALESCE_MS);
    return done;
  }

  private flush(): void {
    this.timer = undefined;
    let commands = this.pending;
    const waiters = this.waiters;
    this.pending = [];
    this.waiters = [];
    const powerCommand = [...commands].reverse().find(c => c.key === 'PW');
    if (powerCommand) {
      // The newest power request replaces one the guard is holding.
      const wasHeld = !!this.held;
      this.clearHeld();
      const on = powerCommand.text === 'PW1';
      const delay = this.guardDelay(on);
      if (delay > 0) {
        this.holdPower(on, delay);
        commands = commands.filter(c => c.key !== 'PW');
      } else if (wasHeld && this.raw && !!this.raw.power === on) {
        commands = commands.filter(c => c.key !== 'PW'); // already there: the held change is simply dropped
        this.notify();
      }
    }
    if (commands.length === 0) {
      waiters.forEach(w => w.resolve());
      return;
    }
    this.chain = this.chain.then(async () => {
      const text = joinCommands(commands);
      this.log.info(`${this.name}: sending ${text}`);
      try {
        const reply = await this.client.command(this.id, text);
        this.lastCommandAt = this.now();
        this.applyReply(reply);
        waiters.forEach(w => w.resolve());
        if (this.localControl && reply.lc) {
          await this.sendLocal(reply.lc);
        }
      } catch (e) {
        this.log.warn(`${this.name}: command ${text} failed: ${e instanceof Error ? e.message : String(e)}`);
        waiters.forEach(w => w.reject(e));
        this.lastCommandAt = 0;
        void this.poll(true);
      }
    });
  }

  private holdPower(on: boolean, delay: number): void {
    const seconds = Math.ceil(delay / 1000);
    const wait = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
    this.log.info(`${this.name}: holding ${on ? 'PW1' : 'PW0'} for ${wait} ` +
      `(short-cycle guard: minimum ${on ? 'off' : 'run'} time)`);
    const timer = setTimeout(() => {
      this.held = undefined;
      if (!this.disposed && this.raw && !!this.raw.power !== on) {
        this.send(power(on)).catch(() => undefined); // failures are logged by flush
      }
    }, delay);
    timer.unref?.();
    this.held = { on, timer };
    this.notify();
  }

  private applyReply(reply: Partial<MelviewState>): void {
    if (!this.raw) {
      return;
    }
    const next = { ...this.raw } as unknown as Record<string, unknown>;
    for (const key of STATE_KEYS) {
      if (reply[key] !== undefined) {
        next[key] = reply[key];
      }
    }
    this.state = next as unknown as MelviewState;
    this.online = true;
    this.notify();
  }

  /** Push the command over the LAN; if the adapter moved address, look it up again and retry once. */
  private async sendLocal(key: string): Promise<void> {
    const ip = this.caps.localip?.trim();
    if (!ip) {
      return;
    }
    if (await this.client.sendLocal(ip, key)) {
      return;
    }
    try {
      const caps = await this.client.capabilities(this.id);
      const newIp = caps.localip?.trim();
      if (newIp && newIp !== ip) {
        this.log.info(`${this.name}: Wi-Fi adapter moved to a new local address`);
        this.caps = caps;
        await this.client.sendLocal(newIp, key);
        return;
      }
    } catch (e) {
      this.log.debug(`${this.name}: could not re-check local address: ${String(e)}`);
    }
    this.log.debug(`${this.name}: adapter not reachable on the LAN; it will collect the command from Melview`);
  }

  /** Update the Wi-Fi reading from the unit list. */
  setWifi(raw: unknown): void {
    if (raw !== this.wifi) {
      this.wifi = raw;
      this.notify();
    }
  }

  /** Cancel queued work on shutdown. */
  dispose(): void {
    this.disposed = true;
    this.clearHeld();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.waiters.forEach(w => w.reject(new Error('Shutting down')));
    this.waiters = [];
    this.pending = [];
    this.removeAllListeners();
  }
}
