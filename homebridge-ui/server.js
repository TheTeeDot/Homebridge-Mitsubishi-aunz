// Settings-page helper: lists the account's buildings and units so they can be
// picked in the plugin settings instead of typing IDs.
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';

import { MelviewAuthError, MelviewClient } from '../dist/melview/client.js';
import { isSafeId, logText } from '../dist/melview/validate.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

class UiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.onRequest('/units', payload => this.units(payload));
    this.ready();
  }

  async units(payload) {
    const user = typeof payload?.user === 'string' ? payload.user.trim() : '';
    const password = typeof payload?.password === 'string' ? payload.password : '';
    if (!user || !password) {
      throw new RequestError('Enter your Wi-Fi Control email and password first, then save.', { status: 400 });
    }
    const client = new MelviewClient({ user, password, log: quiet });
    try {
      const buildings = await client.buildings();
      return buildings.map(b => ({
        id: logText(b.buildingid, 20),
        name: logText(b.building),
        units: (b.units ?? [])
          .filter(u => isSafeId(u.unitid))
          .map(u => ({ id: String(u.unitid), name: logText(u.room) })),
      }));
    } catch (e) {
      const message = e instanceof MelviewAuthError
        ? 'Melview rejected the email or password.'
        : 'Could not reach Melview. Try again in a minute.';
      throw new RequestError(message, { status: 502 });
    }
  }
}

(() => new UiServer())();
