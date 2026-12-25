import { cleanUnitReply, isLocalKey, isPrivateIPv4, logText } from './validate.js';
import { MelviewAccount, MelviewBuilding, MelviewCapabilities, MelviewEnergyBucket, MelviewState } from './types.js';

const BASE_URL = 'https://api.melview.net/api/';
/** App and API versions sent by the current Wi-Fi Control app. */
export const APP_VERSION = '6.5.2090';
export const API_VERSION = 3;
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15';

const API_TIMEOUT_MS = 15_000;
/** Largest reply accepted from Melview. Real replies are a few KB. */
const MAX_REPLY_BYTES = 1024 * 1024;
const LOCAL_TIMEOUT_MS = 5_000;
/** Log in again this long before the cookie's stated expiry. */
const EXPIRY_MARGIN_MS = 5 * 60_000;
/** After Melview rejects the password, wait this long before trying again so the account isn't locked. */
const AUTH_REJECTED_BACKOFF_MS = 10 * 60_000;

export class MelviewError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'MelviewError';
  }
}

/** Melview rejected the email or password. */
export class MelviewAuthError extends MelviewError {
  constructor(message: string) {
    super(message);
    this.name = 'MelviewAuthError';
  }
}

export interface MelviewLogger {
  debug(message: string, ...params: unknown[]): void;
  info(message: string, ...params: unknown[]): void;
  warn(message: string, ...params: unknown[]): void;
}

export interface MelviewClientOptions {
  user: string;
  password: string;
  log: MelviewLogger;
  /** Override for tests. */
  fetch?: typeof fetch;
  /** Override for tests. */
  now?: () => number;
}

interface AuthCookie {
  value: string;
  expires?: number;
}

/** Parse the `auth` cookie out of a login response's Set-Cookie headers. */
export function parseAuthCookie(setCookies: string[]): AuthCookie | undefined {
  for (const header of setCookies) {
    const parts = header.split(';').map(p => p.trim());
    const [name, ...rest] = parts[0].split('=');
    if (name.trim().toLowerCase() !== 'auth') {
      continue;
    }
    const value = rest.join('=').trim();
    let expires: number | undefined;
    for (const attr of parts.slice(1)) {
      const [k, ...v] = attr.split('=');
      const key = k.trim().toLowerCase();
      if (key === 'expires') {
        const t = Date.parse(v.join('='));
        if (Number.isFinite(t)) {
          expires = t;
        }
      } else if (key === 'max-age') {
        const s = Number(v.join('='));
        if (Number.isFinite(s)) {
          expires = Date.now() + s * 1000;
        }
      }
    }
    return { value, expires };
  }
  return undefined;
}

function checkState(reply: unknown): MelviewState {
  const state = cleanUnitReply(reply);
  if (!state || !('power' in state) || !('setmode' in state)) {
    throw new MelviewError('Melview sent unit data without power or mode');
  }
  return state as unknown as MelviewState;
}

/** Read a reply as text, giving up as soon as it passes the limit (counted after decompression). */
async function readLimited(response: Response, limit: number): Promise<string | undefined> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Client for the AU/NZ Melview cloud. One instance is shared by every unit on
 * the account, so there is only ever one login in flight.
 */
export class MelviewClient {
  private auth?: AuthCookie;
  private loginInFlight?: Promise<MelviewAccount>;
  private authRejectedAt?: number;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: MelviewClientOptions) {
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
  }

  private get log() {
    return this.options.log;
  }

  /** Log in, or join the login that's already running. */
  login(): Promise<MelviewAccount> {
    if (!this.loginInFlight) {
      this.loginInFlight = this.doLogin().finally(() => {
        this.loginInFlight = undefined;
      });
    }
    return this.loginInFlight;
  }

  private async doLogin(): Promise<MelviewAccount> {
    if (this.authRejectedAt !== undefined && this.now() - this.authRejectedAt < AUTH_REJECTED_BACKOFF_MS) {
      throw new MelviewAuthError('Melview rejected the email or password recently; waiting before trying again');
    }
    this.auth = undefined;
    this.log.debug('Logging in to Melview');
    const response = await this.request(BASE_URL + 'login.aspx', {
      user: this.options.user,
      pass: this.options.password,
      appversion: APP_VERSION,
    }, false);
    if (response.status !== 200) {
      throw new MelviewError(`Melview login failed (HTTP ${response.status})`, response.status);
    }
    const cookie = parseAuthCookie(response.headers.getSetCookie());
    const body = await this.parseJson<MelviewAccount>(response, 'login');
    // Rejected credentials still answer 200, with an empty, already-expired auth cookie.
    if (!cookie?.value || (cookie.expires !== undefined && cookie.expires <= this.now())) {
      this.authRejectedAt = this.now();
      throw new MelviewAuthError('Melview rejected the email or password. Check them in the Wi-Fi Control app.');
    }
    this.authRejectedAt = undefined;
    this.auth = cookie;
    this.log.debug('Logged in to Melview');
    return body;
  }

  private sessionValid(): boolean {
    if (!this.auth?.value) {
      return false;
    }
    return this.auth.expires === undefined || this.auth.expires - EXPIRY_MARGIN_MS > this.now();
  }

  private async request(url: string, payload: unknown, withAuth: boolean): Promise<Response> {
    const headers: Record<string, string> = {
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    };
    if (withAuth && this.auth) {
      headers.Cookie = 'auth=' + this.auth.value;
    }
    try {
      return await this.fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch (e) {
      const reason = e instanceof Error && e.name === 'TimeoutError' ? `timed out after ${API_TIMEOUT_MS / 1000}s` : String(e);
      throw new MelviewError(`Could not reach Melview: ${reason}`);
    }
  }

  private async parseJson<T>(response: Response, context: string): Promise<T> {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_REPLY_BYTES) {
      await response.body?.cancel();
      throw new MelviewError(`Melview sent an oversized ${context} reply`);
    }
    let text: string | undefined;
    try {
      text = await readLimited(response, MAX_REPLY_BYTES);
    } catch (e) {
      throw new MelviewError(`Melview's ${context} reply was cut off: ${logText(e, 100)}`);
    }
    if (text === undefined) {
      throw new MelviewError(`Melview sent an oversized ${context} reply`);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new MelviewError(`Melview sent an unreadable ${context} reply`);
    }
  }

  /**
   * POST to an API endpoint. Logs in first if needed, and once more if Melview
   * answers 401 or 503 (Melview answers 503 when it has ended the session).
   */
  async post<T>(endpoint: string, payload: unknown): Promise<T> {
    if (!this.sessionValid()) {
      await this.login();
    }
    let response = await this.request(BASE_URL + endpoint, payload, true);
    if (response.status === 401 || response.status === 503) {
      this.log.debug(`${endpoint} answered ${response.status}; logging in again`);
      await response.body?.cancel();
      this.auth = undefined;
      await this.login();
      response = await this.request(BASE_URL + endpoint, payload, true);
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new MelviewError(`${endpoint} failed (HTTP ${response.status})`, response.status);
    }
    return this.parseJson<T>(response, endpoint);
  }

  async buildings(): Promise<MelviewBuilding[]> {
    const reply = await this.post<MelviewBuilding[]>('rooms.aspx', { unitid: 0 });
    const isObject = (v: unknown) => typeof v === 'object' && v !== null;
    const unitsOk = (units: unknown) => units === undefined || units === null || (Array.isArray(units) && units.every(isObject));
    if (!Array.isArray(reply) || !reply.every(b => isObject(b) && unitsOk(b.units))) {
      throw new MelviewError('Melview sent an unexpected unit list');
    }
    return reply;
  }

  async capabilities(unitId: string): Promise<MelviewCapabilities> {
    const caps = cleanUnitReply(await this.post<unknown>('unitcapabilities.aspx', { unitid: unitId, v: API_VERSION }));
    if (!caps) {
      throw new MelviewError('Melview sent unexpected unit capabilities');
    }
    return caps as MelviewCapabilities;
  }

  async status(unitId: string): Promise<MelviewState> {
    return checkState(await this.post<unknown>('unitcommand.aspx', { unitid: unitId, v: API_VERSION }));
  }

  /** Send a comma-separated command string. The reply carries the new state and the local key `lc`. */
  async command(unitId: string, commands: string): Promise<Partial<MelviewState>> {
    const state = cleanUnitReply(await this.post<unknown>('unitcommand.aspx', {
      unitid: unitId,
      v: API_VERSION,
      commands,
      lc: 1,
    })) as Partial<MelviewState> | undefined;
    if (!state) {
      throw new MelviewError(`Melview sent an unexpected reply to command ${commands}`);
    }
    if (state.error && state.error !== 'ok') {
      throw new MelviewError(`Melview rejected command ${commands}: ${logText(state.error)}`);
    }
    return state;
  }

  /**
   * Hourly energy use (Wh) from the undocumented report the Wi-Fi Control app
   * uses. Only units with `hasenergy` return data, and Mitsubishi labels the
   * figures as estimates. `startDate` is the unit's local date, yyyy-MM-dd.
   */
  async energyReport(unitId: string, startDate: string, rows: number): Promise<MelviewEnergyBucket[]> {
    const reply = await this.post<{ energy?: unknown }>('energyreport.aspx', {
      unitid: unitId,
      period: 'D',
      startdate: startDate,
      rows,
      v: 5,
    });
    if (!reply || !Array.isArray(reply.energy)) {
      throw new MelviewError('Melview sent an unexpected energy report');
    }
    return reply.energy.flatMap(b => {
      const date = typeof b?.date === 'string' ? b.date : undefined;
      const used = Number(b?.used);
      return date && Number.isFinite(used) && used >= 0 ? [{ date, used }] : [];
    });
  }

  /**
   * Hand a command Melview has accepted straight to the adapter on the LAN.
   * Returns false if the adapter couldn't be reached. The adapter collects the
   * command from Melview at its next check-in either way.
   */
  async sendLocal(ip: string, key: string): Promise<boolean> {
    if (!isPrivateIPv4(ip) || !isLocalKey(key)) {
      this.log.debug('Skipping local command: Melview sent an unexpected adapter address or key');
      return true; // not a reachability problem, so don't go looking for a new address
    }
    try {
      const response = await this.fetchFn(`http://${ip}/smart`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: `<?xml version="1.0" encoding="UTF-8"?>\n<ESV>${key}</ESV>`,
        redirect: 'error',
        signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.status !== 200) {
        this.log.debug(`Adapter answered HTTP ${response.status} to a local command`);
      }
      return true;
    } catch (e) {
      this.log.debug(`Local command not delivered: ${String(e)}`);
      return false;
    }
  }
}
