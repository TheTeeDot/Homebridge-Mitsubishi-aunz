# homebridge-mitsubishi-melview-aunz

[![Build and test](https://github.com/TheTeeDot/Homebridge-Mitsubishi-melview-aunz/actions/workflows/build.yml/badge.svg)](https://github.com/TheTeeDot/Homebridge-Mitsubishi-melview-aunz/actions/workflows/build.yml)

Control Mitsubishi Electric air conditioners and heat pumps from Apple HomeKit through the **Australia / New Zealand Melview cloud** (the Mitsubishi Electric *Wi-Fi Control* app, `api.melview.net`).

This plugin is **not** for the European/US MELCloud or MELCloud Home services.

- Homebridge 1.8 or 2.x, Node.js 22.12+, 24 or 26 (Homebridge 2.6 itself needs Node 22.20+)
- One small runtime dependency (Homebridge's `@homebridge/plugin-ui-utils`, for the settings page); the plugin itself uses Node's built-in `fetch`

## What you get

| HomeKit | Melview |
| --- | --- |
| Heater Cooler tile: on/off, Heat / Cool / Auto | `PW`, `MD1` / `MD3` / `MD8` |
| Target temperature, in 0.5° steps where the unit supports it (`halfdeg`), limited to the unit's range per mode | `TS` |
| Fan speed slider with exactly as many steps as the unit has (`fanstage`) | `FS` |
| Oscillate (vertical swing) | `AV7` on, `AV0` (auto vane) or `AV3` off |
| Heating / Cooling / Idle status (idle during pre-heat and defrost) | `standby`, room vs target temperature |
| "No Response" on the tile when the unit loses its connection (two failed checks in a row, or a COMM fault), and a fault warning when the unit reports a fault code | `fault` |
| Optional Defrost and Fault contact sensors: Open while the unit is defrosting or pre-heating, or faulted, for notifications and automations | `standby`, `fault` |
| Optional switches: Dry mode, Fan only, Auto fan, Horizontal swing, ducted zones | `MD2`, `MD7`, `FS0`, `AH12`, `Z<id>1/0` |
| Optional outdoor temperature sensor | `outdoortemp` |

Modes the unit doesn't have (`hasautomode`, `hascoolonly`, `hasdrymode`) are left out of HomeKit.

## Configuration

Use the Homebridge UI, or add this to `config.json`:

```json
{
  "platform": "MitsubishiAUNZMelview",
  "user": "you@example.com",
  "password": "your Wi-Fi Control password"
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `pollInterval` | `30` | Seconds between status checks per account (10–600). Changes you make in HomeKit update instantly; this only affects how quickly changes from the remote or the app show up. |
| `localControl` | `true` | Also push each command to the adapter on your LAN for a faster response. |
| `swing` | `true` | Show Oscillate on units with `hasswing`. |
| `horizontalSwing` | `false` | Horizontal swing switch on units with `hasairdirh`. |
| `vanePositions` | `false` | On units with adjustable vanes (`hasairdir`): a separate accessory with switches for Vane Auto, Vane 1 (top) to Vane 5 (bottom) and Vane Swing. They act like radio buttons and follow the remote. HomeKit mode only. |
| `dryModeSwitch` / `fanModeSwitch` | `false` | Switches that put the unit in Dry or Fan-only mode. Turning the switch off turns the unit off. |
| `autoFanSwitch` | `false` | Switch for automatic fan speed on units with `hasautofan`. |
| `outdoorTemperature` | `false` | Outdoor temperature sensor on units with `hasoutdoortemp`. Melview only sends the reading once the outdoor temperature display is turned on for the unit in the Wi-Fi Control app. The sensor appears when the first reading arrives. |
| `outdoorAccessory` | `false` | Publish the outdoor temperature as its own accessory (`<Unit> Outdoor`) instead of inside the air conditioner, so it can go in a different room such as Outdoors. Needs `outdoorTemperature`. HomeKit mode only. |
| `roomTemperatureAccessory` | `false` | Publish the temperature the unit measures as its own temperature sensor (`<Unit> Temperature`), so it can go in any room and drive automations. The air conditioner still shows it too. HomeKit mode only. |
| `defrostSensor` | `false` | Contact sensor, Open during defrost or pre-heat. |
| `faultSensor` | `false` | Contact sensor, Open while the unit reports a fault or can't be reached. |
| `eveEnergy` | `false` | HomeKit mode, units with energy monitoring: total kWh and the latest hour's average watts in the **Eve app** (Apple Home doesn't show them). No history graph. For Apple Home's Energy view, use Matter mode. |
| `shortCycleGuard` | `false` | Protects the compressor from rapid on/off cycling caused by automations. A turn-on too soon after a stop, or a turn-off too soon after a start, is held and sent when the time is up (logged as `holding PW1 for 2m 10s`). Home shows the change at once; the newest request wins; the remote, wall controller and app are never held back. |
| `minOffMinutes` / `minRunMinutes` | `3` / `5` | The guard's minimum off and run times, in minutes (1–30). |
| `wifiSignal` | `false` | Shows the adapter's Wi-Fi signal as a battery level, as a percentage of full signal (Melview reports bars: 1 bar is 25%, 4 bars 100%), refreshed every 10 minutes. HomeKit mode only. |
| `wifiLowPercent` | `30` | Below this level Home shows a low-battery alert, so you hear about a weak signal. |
| `zones` | `true` | One switch per zone on ducted units. |
| *(settings page)* | | **Load from Melview** lists your buildings and units with tick boxes. Unticking one adds it to `ignoreBuildings` or `excludeUnits`. |
| `ignoreBuildings` | `[]` | Building IDs or names to leave out, for example `["12345", "Beach House"]`. Names ignore upper/lower case. Units already added from those buildings are removed. |
| `excludeUnits` | `[]` | Melview unit IDs to leave out. |

## Matter mode and energy in Apple Home

Set `"matter": true` to publish each unit as a **Matter air conditioner** instead of a HomeKit tile. The Matter version carries an energy reading for Apple Home's Energy view (iOS 27 or later).

- It needs Homebridge 2.3 or later, with Matter turned on for the bridge (a `matter` block in the bridge settings).
- Switching Matter mode on or off makes each unit a new device in Apple Home. You'll need to add it to its room again and redo its automations. The plugin removes the old tile, so you don't end up with two.
- **Energy** (`"energy": true`, the default) only works on units that report Mitsubishi energy monitoring (`energy monitoring yes` in the startup log). Figures come from Melview's hourly energy report. Mitsubishi labels them as estimates, and they lag by an hour or more. The running total is kept in `mitsubishi-aunz/energy-<unit>.json` in the Homebridge storage folder, and it never goes down.
- **Auto** is left out of Apple Home by default, because Apple Home has been reported to send Cool when Auto is chosen on a Matter air conditioner. A unit set to Auto from the remote keeps running in Auto and shows as Heat or Cool. Set `"matterAutoMode": true` to offer Auto anyway.
- Outdoor temperature, the Defrost and Fault contact sensors, and ducted zones (as outlets) appear as extra Matter endpoints. A lost connection shows as "No Response". The tile shows Idle during defrost.
- Swing, and Dry and Fan-only modes, aren't offered in Matter mode, because Apple Home doesn't show them for a Matter air conditioner.

| Option | Default | Meaning |
| --- | --- | --- |
| `matter` | `false` | Publish units over Matter. |
| `energy` | `true` | Energy reading in Matter mode. |
| `matterAutoMode` | `false` | Offer Auto in Matter mode. |

## How it talks to Melview

- One login is shared by all units, and it's renewed before the cookie expires. If Melview ends the session (it answers `401` or `503`), the plugin logs in again and retries once.
- If Melview rejects your password, the plugin waits 10 minutes before trying again, so your account doesn't get locked.
- Every request has a timeout (15 s cloud, 5 s LAN). Failures show as "No Response" in the Home app. They never stop Homebridge.
- Changes made within 0.4 s of each other (for example, dragging the temperature slider) are sent as one command.
- Units are polled one after another, every `pollInterval` seconds. Capabilities, including the adapter's LAN address, are refreshed every 6 hours. The LAN address is also refreshed straight away if a local send fails.
- Sends app version 6.5.2090 and API v3, matching the current Wi-Fi Control app.
- Every command is logged, for example `Lounge: sending PW0`.

## Installing

Search for **Mitsubishi Electric AU/NZ (Melview)** in the Homebridge UI's Plugins tab, or run:

```sh
npm install homebridge-mitsubishi-melview-aunz
```

Then add your Wi-Fi Control login in the plugin settings and restart Homebridge.

## Development

```sh
npm install
npm test      # builds, then runs the unit and Homebridge integration tests
npm run lint
FUZZ_ROUNDS=1000 node --test test/fuzz.test.mjs   # longer fuzz run against hostile Melview replies
```

The tests include race tests (polls vs commands, logins during session expiry, shutdown mid-command) and a fuzz test that feeds random and hostile cloud replies and checks that no unexpected command, LAN request or unhandled error gets through.

## Credits

Built from scratch for Homebridge 2. The Melview protocol details come from
[aurc/melview-mitsubishi-au-nz](https://github.com/aurc/melview-mitsubishi-au-nz),
[michaelmurfy/melview-mitsubishi-au-nz-2.0](https://github.com/michaelmurfy/melview-mitsubishi-au-nz-2.0),
[jz-v/ha-melview](https://github.com/jz-v/ha-melview) and
[lennyby93/node-mmcontrol](https://github.com/lennyby93/node-mmcontrol).

Licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). Not affiliated with Mitsubishi Electric.

## Releasing

1. Add a `## x.y.z (date)` section at the top of [CHANGELOG.md](CHANGELOG.md) and set the same version in `package.json`.
2. Push to `main`, then run **Actions → Publish to npm → Run workflow**.

The workflow stops if CHANGELOG.md has no notes for the version, or if the commit isn't on `main`. Tests and packaging run in jobs that can't publish; a separate job then publishes the finished package to npm with provenance, and another creates a GitHub release with those notes, which is what the Homebridge UI shows as release notes.
