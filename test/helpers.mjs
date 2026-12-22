/** A fake Melview cloud for tests. */
export const quietLog = { debug() {}, info() {}, warn() {}, error() {}, success() {}, log() {} };

export function capturingLog() {
  const lines = [];
  const add = level => (...args) => lines.push(`${level}: ${args.join(' ')}`);
  return { lines, debug: add('debug'), info: add('info'), warn: add('warn'), error: add('error'), success: add('info'), log: add('log') };
}

export const CAPS = {
  id: '123', unitname: 'Lounge', modelname: 'MSZ-AP50', adaptortype: 'mac577', localip: '192.168.1.50',
  halfdeg: 1, fanstage: 3, hasautofan: 1, hasautomode: 1, hascoolonly: 0, hasdrymode: 1,
  hasswing: 1, hasairdir: 1, hasairauto: 1, hasairdirh: 0, hasoutdoortemp: 1,
  max: { 1: { min: 10, max: 31 }, 3: { min: 16, max: 31 }, 8: { min: 16, max: 31 } },
  error: 'ok', fault: '',
};

export const STATE = {
  id: '123', power: 1, standby: 0, setmode: 1, automode: 0, setfan: 3, settemp: '21', roomtemp: '18.5',
  outdoortemp: '9', airdir: 0, airdirh: 0, fault: '', error: 'ok',
};

export class FakeMelview {
  constructor() {
    this.calls = [];
    this.state = { ...STATE };
    this.caps = { ...CAPS };
    this.cookie = 'auth=goodcookie; expires=Wed, 01 Jan 2031 00:00:00 GMT; path=/';
    this.sessionDead = false;
    this.failCommands = false;
    this.localReachable = true;
    this.wifi = '2';
    this.extraBuildings = [];
    this.fetch = this.fetch.bind(this);
  }

  json(body, status = 200, headers = {}) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  }

  async fetch(url, init = {}) {
    const body = init.body && !String(url).endsWith('/smart') ? JSON.parse(init.body) : init.body;
    this.calls.push({ url: String(url), body, headers: init.headers });
    const u = String(url);
    if (this.down) {
      throw new TypeError('fetch failed');
    }
    if (u.endsWith('/smart')) {
      if (!this.localReachable || !u.includes(this.caps.localip)) {
        throw new TypeError('fetch failed');
      }
      return new Response('<ok/>', { status: 200 });
    }
    const endpoint = u.split('/').pop();
    if (endpoint === 'login.aspx') {
      this.sessionDead = false;
      return this.json({ id: 1, userunits: 1 }, 200, { 'set-cookie': this.cookie });
    }
    if (this.sessionDead) {
      return new Response('', { status: 503 });
    }
    switch (endpoint) {
      case 'energyreport.aspx':
        return this.json({ energy: this.energy ?? [], timezone: 'New Zealand Standard Time', offset: 720 });
      case 'rooms.aspx':
        return this.json([{ buildingid: '1', building: 'Home', units: [{ unitid: '123', room: 'Lounge', wifi: this.wifi }] }, ...this.extraBuildings]);
      case 'unitcapabilities.aspx':
        if (this.failCapsFor?.has(String(body.unitid))) {
          return this.json({ error: 'boom' }, 500);
        }
        return this.json(this.caps);
      case 'unitcommand.aspx':
        if (body.commands) {
          if (this.failCommands) {
            return new Response('', { status: 500 });
          }
          for (const c of body.commands.split(',')) {
            const m = /^([A-Z]+)(.*)$/.exec(c);
            const v = Number(m[2]);
            if (m[1] === 'PW') this.state.power = v;
            if (m[1] === 'MD') this.state.setmode = v;
            if (m[1] === 'TS') this.state.settemp = String(v);
            if (m[1] === 'FS') this.state.setfan = v;
            if (m[1] === 'AV') this.state.airdir = v;
            if (m[1] === 'AH') this.state.airdirh = v;
          }
          return this.json({ ...this.state, lc: 'ENCRYPTEDKEY' });
        }
        return this.json(this.state);
      default:
        return new Response('', { status: 404 });
    }
  }

  commands() {
    return this.calls.filter(c => c.body && c.body.commands).map(c => c.body.commands);
  }
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
