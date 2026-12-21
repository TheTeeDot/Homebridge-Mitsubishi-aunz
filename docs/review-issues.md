# Issues found in the original plugin, and where they stand

Original: [aurc/melview-mitsubishi-au-nz](https://github.com/aurc/melview-mitsubishi-au-nz) (last real change 2021).
v2: [homebridge-airconditioner-mitsubishi-au-nz-v2](https://www.npmjs.com/package/homebridge-airconditioner-mitsubishi-au-nz-v2) 1.4.9 (Nov 2026).

| # | Issue | v2 | This plugin |
| --- | --- | --- | --- |
| 1 | Setters don't wait for cloud commands, so a failure is an unhandled rejection that can stop Homebridge | Fixed (try/catch everywhere) | Fixed: every set is awaited, and failures become HomeKit "No Response" |
| 2a | Login started but not awaited; every poll can log in at once | Partly: awaited, but parallel calls still each log in | Fixed: a single shared login |
| 2b | Cookie read by JSON-stringifying the Set-Cookie array | Fixed (tough-cookie) | Fixed (`getSetCookie`, no dependency) |
| 2c | No re-login on 401/503, so it stays broken after Melview ends the session | **Not fixed** | Fixed: logs in again and retries once |
| 2d | Rejected login (empty cookie, 1999 expiry) not detected | Partly: empty value caught, expiry not | Fixed, plus a 10-minute back-off to avoid locking the account |
| 3 | "Dry mode" setting never read | Fixed | Fixed (Dry mode switch) |
| 4 | Polling never pushes changes to HomeKit | Fixed | Fixed |
| 5a | 5 s polling (~17k requests per unit per day) | Fixed (30 s default, jitter) | Fixed (30 s default, units polled in turn, quiet period after commands) |
| 5b | No timeouts; JSON parsed without status check | Partly: status checked, **no timeout on cloud calls** | Fixed: 15 s cloud and 5 s LAN timeouts |
| 5c | Timers never cleared | Partly: cleared on rediscovery, not on shutdown | Fixed: cleared on shutdown |
| 6a | Fixed 5-speed table ignores `fanstage` | **Not fixed** | Fixed: speeds per `fanstage` (3-speed units get 2/3/5) |
| 6b | Slider at 0 sends FS0 (Auto) | **Not fixed** | Fixed: 0% sends nothing (HomeKit sends power off) |
| 6c | Auto reads back as 20% | Changed to 0% (shows as off) | Fixed: shows the last manual speed; optional Auto fan switch |
| 7a | Heat mode always shows "Heating" | **Not fixed** | Fixed: idle during `standby` (pre-heat/defrost) or when at temperature |
| 7b | `setCharacteristic` on read-only `CurrentHeaterCoolerState` | **Not fixed** | Fixed: `updateCharacteristic` only |
| 7c | Modes not limited by `hasautomode` / `hascoolonly` | **Not fixed** | Fixed |
| 7d | 0.5° step even when `halfdeg=0` | **Not fixed** | Fixed |
| 8 | Local IP never refreshed after DHCP change | Partly: refreshed at startup only | Fixed: refreshed when a local send fails, and every 6 h |
| 9a | Discovery never retried | **Not fixed** | Fixed: retries with back-off |
| 9b | Removed units never unregistered | Fixed | Fixed |
| 9c | Login sent JSON as form-urlencoded | Fixed | Fixed |
| 9d | `CurrentTemperature` can be NaN | **Not fixed** (main tile) | Fixed: keeps the last good value |
| S1 | Vulnerable node-fetch, form-data, tough-cookie | Fixed (built-in fetch; tough-cookie 4.1.4) | Fixed: no runtime dependencies |
| S2 | Password shown in plain text in the UI | **Not fixed** | Fixed |
| P | Packaging: Node 10, Homebridge 1.3, `hap-nodejs` import, old tsconfig | Fixed | Fixed |
| A1 | Old app version 5.3.1348 / API v2 / 2017 user agent | **Not fixed** | Fixed: 6.5.2090, v3, current UA |
| A2 | No swing / vane control | Added, but sends `AD`; other Melview clients use `AV` (swing = 7) | `AV7` / `AH12` |
| A3 | No fan-only mode | Added | Added (switch) |
| A4 | No zone control | Not added | Added (`Z<id>1/0`) |

## Problems found in v2 that weren't in the original

- It **rewrites your Homebridge `config.json`** at every startup to add per-unit entries. Plugins shouldn't write that file. It can clash with the Homebridge UI and lose formatting.
- It ignores HomeKit fan-speed writes for the first 5 seconds after startup.
- The vertical swing command is `AD`, which isn't what other Melview clients use, so swing probably does nothing.

## Not included

- The `PT<minutes>` sleep timer. It's undocumented, the current ha-melview client doesn't use it, and HomeKit has no matching control.
