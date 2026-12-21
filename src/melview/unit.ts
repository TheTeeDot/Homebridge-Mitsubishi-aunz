import { EventEmitter } from 'node:events';

import { MelviewClient, MelviewLogger } from './client.js';
import { Command, joinCommands } from './commands.js';
import { MelviewCapabilities, MelviewState } from './types.js';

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
  state?: MelviewState;
  online = false;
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

  async refreshCapabilities(): Promise<void> {
    this.caps = await this.client.capabilities(this.id);
    if (this.caps.error && this.caps.error !== 'ok') {
      this.log.warn(`${this.name}: Melview reported capabilities error "${this.caps.error}"; continuing`);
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
    this.emit('update');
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
    const commands = this.pending;
    const waiters = this.waiters;
    this.pending = [];
    this.waiters = [];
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

  private applyReply(reply: Partial<MelviewState>): void {
    if (!this.state) {
      return;
    }
    const next = { ...this.state } as unknown as Record<string, unknown>;
    for (const key of STATE_KEYS) {
      if (reply[key] !== undefined) {
        next[key] = reply[key];
      }
    }
    this.state = next as unknown as MelviewState;
    this.online = true;
    this.emit('update');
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
      this.emit('update');
    }
  }

  /** Cancel queued work on shutdown. */
  dispose(): void {
    this.disposed = true;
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
