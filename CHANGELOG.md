# Changelog

## 0.4.4 (2026-12-25)

Security and reliability fixes from a code review. Nothing changes in how your units work.

- A malformed reply from Melview can no longer stop Homebridge. Replies are checked as they arrive, and anything in the wrong shape is dropped.
- If Melview sends an empty unit list, your accessories are kept (with their rooms and automations) and the plugin tries again. Before, they were removed.
- Text from Melview is cleaned before it's logged, so it can't add fake log lines.
- The 1 MB limit on Melview replies now applies while a reply is being read, so an oversized one can't use up memory.
- Releases are now built and tested separately from the step that can publish to npm.

## 0.4.3 (2026-12-24)

- Fix: with the Wi-Fi battery setting on, the Mac's Home app showed the air conditioner as No Response, while iPhone and iPad worked. The battery was linked to the air conditioner, which the Mac doesn't accept. It's no longer linked, and the link is removed from existing accessories. The battery level is still in the accessory's settings.

## 0.4.2 (2026-12-24)

- Fault codes from the unit are now logged when they appear and when they clear. Before, HomeKit showed a warning triangle on the tile with nothing in the log to explain it. The startup line also shows each unit's current fault field.

## 0.4.1 (2026-12-23)

- Fix: if one unit failed to set up at startup (for example, its capabilities didn't load), the other units weren't polled until a retry succeeded. Now the healthy units start straight away and only the failed unit is retried.
- Fix: an unexpected error during a status check could stop polling until Homebridge restarted. Polling now always carries on.
- The saved energy total is checked when it's loaded, and impossible hourly readings (over 50 kWh in an hour) from Melview are ignored.
- Tidy-up: the energy file code shared by Matter mode and Eve energy is now in one place.

## 0.4.0 (2026-12-22)

- New `roomTemperatureAccessory` setting: the temperature the unit measures can also be its own temperature sensor (`<Unit> Temperature`), so you can put it in any room and use it in automations. Off by default.
- The plugin settings page has a **Load from Melview** button that lists your buildings and units with tick boxes, so you can leave any out without typing IDs. This adds the plugin's first runtime dependency, Homebridge's own `@homebridge/plugin-ui-utils`.
- New compressor short-cycle guard (`shortCycleGuard`, off by default). When HomeKit turns the unit on too soon after it stopped, or off too soon after it started, the change is held and sent once the minimum time is up. Home shows the change straight away, the newest request wins, and the remote, wall controller and Wi-Fi Control app are never held back. The minimum off and run times are settings, in minutes (1 to 30, default 3 and 5).
- New `eveEnergy` setting (off by default): in HomeKit mode, units with Mitsubishi energy monitoring show total kWh and the latest hour's average watts in the Eve app. There's no history graph; Apple Home's Energy view still needs Matter mode.

## 0.3.0 (2026-12-22)

- New `outdoorAccessory` setting: the outdoor temperature can be its own accessory (`<Unit> Outdoor`), so it can go in a different room, such as Outdoors, from the air conditioner. Off by default. Turning it on moves the sensor out of the air conditioner; turning it off moves it back.
- Note: Melview only sends the outdoor temperature once the outdoor temperature display is turned on for the unit in Mitsubishi's Wi-Fi Control app. Turn that on first, or the outdoor sensor won't appear.

## 0.2.3 (2026-12-22)

- The outdoor temperature sensor is only added once Melview sends a real outdoor reading. Units that never report one no longer get a sensor stuck at 0°, and the log says so at startup.
- README: Melview only sends the outdoor temperature once its display is turned on for the unit in the Wi-Fi Control app.

## 0.2.2 (2026-12-22)

- Fix: the outdoor temperature sensor showed 0° when Melview sent no outdoor reading. It now keeps the last real reading and shows as inactive until one arrives.
- The startup log shows each unit's raw outdoor reading, and debug logging shows every change, to help diagnose units that don't report one.
- Releases now need notes in this changelog, and each one gets a GitHub release with those notes, which the Homebridge UI shows.

## 0.2.1 (2026-12-22)

- Fix: the Wi-Fi battery always showed low. Melview reports signal as bars (for example "3"), not dBm, so 3 bars read as 3%. Bars now map to a percentage out of 4 (3 bars = 75%).
- An unreadable Wi-Fi value now shows as full and never raises a low-battery alert.
- The Wi-Fi battery is linked to the air conditioner tile, so Home shows its level in the tile's details.

## 0.2.0 (2026-12-22)

- Logs each building it finds at startup, with its ID and number of units, before the units themselves.
- New `ignoreBuildings` setting: building IDs or names to leave out. Units already added from those buildings are removed.

## 0.1.0 (2026-12-22)

First version, written for Homebridge 2. Published on npm as `homebridge-mitsubishi-melview-aunz`.

- Heater Cooler tile with Heat / Cool / Auto, target temperature, fan speed per the unit's `fanstage`, vertical swing (`AV`) and a fault badge.
- Optional switches for Dry, Fan only, Auto fan, horizontal swing (`AH`) and ducted zones, plus an outdoor temperature sensor.
- One shared Melview login, with re-login on 401/503, timeouts on every request, and a back-off after a rejected password.
- Changes from the remote or the Wi-Fi Control app are pushed to HomeKit.
- Commands are also sent to the adapter on the LAN, and its address is looked up again if it moves.
- No runtime dependencies.
- Optional Matter mode: units published as Matter air conditioners, with an energy reading for Apple Home's Energy view.
- Logs each unit's capabilities at startup.
- Hidden ducted zones are left out.
- Optional vane position switches, grouped on their own accessory per unit.
- No Response on lost connection; optional Defrost and Fault contact sensors.
- Optional Wi-Fi signal shown as a battery level, with a low-battery alert below a set level.

See [docs/review-issues.md](docs/review-issues.md) for the issues this fixes compared with earlier Melview plugins.
