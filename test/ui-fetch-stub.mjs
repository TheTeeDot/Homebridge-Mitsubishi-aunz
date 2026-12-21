// Preloaded into the settings-page server in tests: answers Melview calls locally.
import { FakeMelview } from './helpers.mjs';
const fake = new FakeMelview();
fake.extraBuildings = [{ buildingid: '77', building: 'Beach\nHouse', units: [{ unitid: '456', room: 'Deck' }, { unitid: '1;Z', room: 'Bad' }] }];
if (process.env.UI_BAD_LOGIN) {
  fake.cookie = '';
}
globalThis.fetch = fake.fetch;
