# Heliostat

An opinionated EVCC alternative with a simpler, more cohesive UI and configuration

Notable features that EVCC (comparing with 0.321.0) does not have:
- setting the charge limit of the car
- charging schedules (useful for weekly 100% charges for LFP batteries)
- statistics for average car SOC and days since last 100% charge
- reading the last known content on the page if the server is offline 
- control of regular consumers like a Shelly Plug (turn ON when above X home battery SOC)
- notifications (using ntfy)
- a system payoff statistic: an approximation when the solar income breaks even with the costs of installation

At the moment only the following externals are supported: 
- **GoodWe ET hybrid inverter** (GW12K-ET-20 G2) with home battery, via Modbus TCP
- **Tesla** controlled locally over Bluetooth via [TeslaBleHttpProxy](https://github.com/wimaha/TeslaBleHttpProxy) (≥ 2.5.0)
- **Shelly plugs** (Plug M Gen3 / Gen2+ RPC, Gen1 Plug S auto-detected), e.g. for a heating rod

![Landing Page](/landing-page.png)

## Features

- **Overview** – where the power comes from and where it goes, home battery (SoC, kWh, capacity), car status and
  charging control, smart plugs, today's totals.
- **Statistics** – complete timeline: consumption (house/car), self-produced, grid import/export with cost and
  feed-in revenue, car energy, average car SoC, last 100 % charge of the car (useful for LFP batteries), plugs, home
  battery SoC history, energy per day, and when the system pays off. Every chart has a table
  view.
- **Notifications** on the phone via a self-hosted [ntfy](https://ntfy.sh) – schedule started, charging target reached, command not accepted by the car.
- **Log viewer** – logs since the last start (earlier runs on request), filter by level/source, full-text search, live tail.
- **Settings** – prices, devices, timing; **import from evcc** (history + settings).
- Works on phone and desktop; light/dark theme follows the device or is chosen per device in the header. Without a server connection the last known data is shown with a warning.
- Everybody on the network can read; everything that changes something requires the admin password.

## Running

```bash
cp .env.example .env          # set HELIOSTAT_ADMIN_PASSWORD
docker compose up -d --build
```

Data (SQLite, embedded – no database server needed) lives in `./data`. The container fixes the ownership of that
directory on start and then runs as the unprivileged `node` user (uid 1000). Then open the UI, log in, and either configure the devices under *Settings* or use
*Settings → Import from evcc* (URL + evcc password; tick "Settings" to take over devices and prices).

| Environment     | Default         | Meaning                                              |
| --------------- | --------------- | ---------------------------------------------------- |
| `ADMIN_PASSWORD`| –               | Required for changes. Without it Heliostat is read-only. |
| `DATA_DIR`      | `/data`         | SQLite database location                              |
| `PORT`          | `8080`          |                                                      |
| `TZ`            | `Europe/Berlin` | Schedules and daily statistics use local time        |
| `LOG_LEVEL`     | `info`          | Console output only; the log viewer always has all levels (debug kept 7 days) |

### Migrating from evcc

- Only **one** Modbus client should poll the GoodWe WiFi dongle – disable the GoodWe meters in evcc (or stop evcc)
  before starting Heliostat.
- The import is idempotent: run it again any time, data recorded by Heliostat itself is never overwritten.
  CLI alternative: `EVCC_PASSWORD=… npm run import:evcc -- --url http://evcc.local` (server stopped).

## How charging control works

Four independent mechanisms; when several want to charge, the highest current wins.

| Mechanism | When | Current |
| --- | --- | --- |
| **Charge now** | chosen when changing the charge limit of a sleeping car; until the limit is reached, the car is unplugged or charging is stopped in the car, or 12 h passed | max |
| **Minimum SoC** | car SoC below the minimum, plugged in and **awake** (never wakes the car) | max |
| **Schedule** | from the start time until the target SoC is reached, the car is unplugged, or 12 h passed | schedule's |
| **Solar charging** (toggle) | surplus ≥ minimum charging power for the start delay | follows the surplus |

Solar charging details:

- Surplus = car power − grid power − battery power (i.e. what the car could use without grid import).
- *Home battery charges first below X %*: below that SoC, power flowing into the home battery is not counted as surplus.
- *Home battery may bridge cloudy phases while above Y %*: once charging, the car keeps charging at minimum current
  instead of stopping, as long as the home battery is above Y %. Below Y % the normal stop delay applies.
- Current changes at most every 30 s; start/stop use the configured delays (default 60 s / 180 s).
- Inverter offline: the current charging continues at minimum current for 5 minutes, then solar charging pauses.

With solar charging **off** and no schedule/min-SoC demand, Heliostat does not interfere (e.g. the car charges on its
own when plugged in). Charging Heliostat started itself is stopped when the demand ends – except for minimum SoC: once
that is reached, the car continues to its charge limit. With solar charging **on**, it waits for surplus instead.

**Charge limit**: the car's own limit is the single source of truth. Changing it in Heliostat changes it in the car –
immediately if the car is awake. If it is asleep, Heliostat asks whether to wake it: then the limit is set and the car
charges to it right away with full power (**charge now**, also from the grid and with solar charging on). Otherwise the
limit is set when the car wakes up next.
A **schedule** whose target SoC is above the car's limit raises the limit to the target while it runs. Once the
schedule is over and the car has stopped charging, the previous limit is set again (when the car is awake next – it
is not woken for that). A limit chosen in Heliostat meanwhile becomes the one restored afterwards; a limit changed in
the Tesla app meanwhile is kept as it is. If the car refuses the new limit, the schedule charges up to the car's
current limit.

### Sleep behaviour (Tesla)

Based on the proxy source and measurements on current Model 3 firmware:

- `body_controller_state` (security controller) works while the car sleeps and neither wakes it nor keeps it awake.
  Heliostat polls it every 15 s to know *asleep/awake*. Its charge port state is **not** a plug-in signal: the Model 3
  reports the port "closed" with the cable inserted. Neither is the charge port latch ("Engaged" without a cable).
  "Plugged in" therefore always comes from the charging state in the last charge data;
  plugging in or out wakes the car, so that data is refreshed then.
- Charge data (`vehicle_data`) is only read when the car is awake **and** needed: right after it woke up or the charge
  port changed, every 30 s while charging, and before acting. Otherwise no reads – the car falls asleep about 1–2 minutes
  after the last read. Regular reads every ≤ 1 min would keep it awake forever.
- Every command wakes the car, so commands are only sent to an awake car (sleep state re-checked right before a start).
- The car is **only woken** when
  1. a schedule starts (once; a second attempt only if the first wake produced no data) – not if the car is already at
     the target SoC, and
  2. the solar charging threshold is reached (after the start delay) – only if the car was last seen plugged in and the
     SoC is below the limit; at most once per 15 minutes, and
  3. you confirm it when changing the charge limit (up to three attempts).

### Unreliable devices

- **Inverter**: one persistent Modbus connection, serialized requests, tolerant to the dongle's protocol quirks,
  exponential back-off up to 60 s. Values older than 20 s (or two poll intervals + 5 s, if longer) count as offline; the UI shows the last values with a warning.
  Energy for the time the inverter was offline is filled in from its lifetime counters (up to 48 h).
- **Shelly**: polled every 10 s (30 s while offline). The desired state is re-applied as soon as the plug is back.
  Plug rule: on while the home battery SoC ≥ threshold, off below it, back on at threshold + 3 % (hysteresis).
  If the battery SoC is unknown, the plug keeps its current state.
- **Car/proxy**: BLE errors and "not in range" are detected and backed off (2 min when out of range); all states are logged.
- **Unstable connection** (setting per inverter, car and plug): disconnects and reconnects are logged only as debug
  messages instead of warning/info. An outage longer than 1 hour is still reported once as a warning.

## System payoff

Enter the costs under *Settings → System payoff* to see on the statistics page when the system breaks even.

- Saved = electricity that did not have to be bought (consumption − grid import) + feed-in revenue. Recorded days count
  with the prices of that time, the projection uses the current prices. Loans, maintenance, price changes and ageing of
  the panels are not considered.
- The projection uses the average of each calendar month in the last 12 months. Months without data yet are based on a
  typical Central European solar year; the estimate is then marked as rough. It needs at least 30 fully recorded days.
- With *In operation since*, the savings of days before the first recorded one are estimated as well.

## Notifications

Heliostat sends a message to an [ntfy](https://ntfy.sh) server when a schedule starts, when the charging target is
reached, and when the car does not accept a command sent from Heliostat. The ntfy app shows them on the phone. With an
own server and an Android phone, no internet service is involved; the phone has to be able to reach the server.

```yaml
services:
  ntfy:
    image: binwiederhier/ntfy:v2.39.0
    container_name: ntfy
    restart: unless-stopped
    command: serve
    environment:
      NTFY_BASE_URL: http://ntfy.example   # address used by the phone
      NTFY_BEHIND_PROXY: "true"            # remove without a reverse proxy, and publish port 80 instead
      TZ: Europe/Berlin
```

1. In Heliostat under *Settings → Notifications*: enter the server as reachable from Heliostat (`http://ntfy` in the same
   Docker network) and a topic, save, and use *Send test*.
2. In the ntfy app: add a subscription with that topic, choose *Use another server* and enter the address for the phone.

Missed messages are kept for 12 hours (in memory) and delivered when the phone reconnects. This setup has no access
control: like Heliostat itself, it is meant for a trusted network. Commands that fail later (e.g. a queued charge limit)
are also shown on open Heliostat pages, even without ntfy.

## Development

```bash
npm install
npm run dev:server   # API on :8080 (DATA_DIR defaults to ./data)
npm run dev:web      # Vite on :5173, proxies /api
npm test             # vitest – all device access is faked, nothing touches real hardware
npm run typecheck
```

Stack: Node ≥ 24 (runs the TypeScript server directly, built-in `node:sqlite`), Fastify, Lit, uPlot, Vite, Vitest, zod.

```
server/
  devices/    goodwe.ts, modbus.ts, shelly.ts, tesla.ts   – protocol clients
  control/    smart.ts, schedule.ts, decide.ts            – pure control logic (unit tested)
  services/   inverter.ts, plugs.ts, car.ts, ntfy.ts      – polling, state, actions, notifications
  energy/     accumulator.ts, stats.ts                    – 15-minute energy slots, statistics
  import/     evcc.ts, cli.ts
  http/       server.ts, auth.ts                          – REST + Server-Sent Events
shared/types.ts                                           – API types used by server and UI
web/                                                      – Lit UI
```

### Offline view (HTTPS)

The UI keeps the last received data in the browser. To also *open* the page while Heliostat is down, the browser
needs the service worker, which only runs over HTTPS with a certificate the browser trusts.

## Security

Heliostat is meant for a **trusted local network** (optionally behind a reverse proxy) – do not expose it to the internet.
By design everybody who can reach it can read all data (including device addresses and the car's VIN); changes
require the admin password, which is sent in plain text unless the reverse proxy terminates TLS. The device APIs it
talks to (Modbus, Shelly, TeslaBleHttpProxy) are unauthenticated as well.

## Known limitations

- Shelly devices with authentication enabled are not supported yet.
- No forecasts, no dynamic tariffs (by design for now). Statistics always cover the complete timeline.

## License

[Mozilla Public License 2.0](LICENSE)
