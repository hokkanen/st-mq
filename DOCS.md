# Home Assistant app setup

ST-MQ runs as a Home Assistant **app** (formerly called an add-on) on
**Home Assistant OS**, on `aarch64` including Raspberry Pi 5, or `amd64`.
Home Assistant Container has no app manager; run ST-MQ separately using the
[standalone instructions](docs/startup.md). ST-MQ is installed from
this repository, with installation slug `st-mq`. It is not installed through HACS
or as a Home Assistant Core integration.
See Home Assistant's [installation types](https://www.home-assistant.io/installation/#about-installation-types).

With fresh settings, the app starts with simulated devices and Home heating
paused. Review each feature's control settings when configuring live connections.
The initial preference for configured chargers is Automatic on. Charger
commissioning and live readiness are separate requirements.
See [learning and control](docs/learning-and-control.md)
for the algorithm, native-setting restoration and equipment testing limits.
[Automation and manual heating](docs/automation-and-manual-control.md) explains
the independent feature controls and Garage local temperature regulation.

1. Open **Settings → Apps → Install app → ⋮ → Repositories**, add
   `https://github.com/hokkanen/st-mq` and install **Home Energy** from that
   repository. The app store reads `main` by default. Select the default
   repository source when moving from a source configured with `#H66`.
   A Git tag or GitHub release does not change the branch installed by HA.
   Home Assistant builds the image locally; the host needs network access for
   the build and enough free storage. If the repository does not appear, refresh
   the app store and inspect **Settings → System → Logs → Supervisor**.
   See Home Assistant's [app repository instructions](https://www.home-assistant.io/common-tasks/os/apps/#adding-an-app-repository).
   For a local development installation, place the checkout in the local-app
   folder, `/local_apps/st-mq` in the current official Terminal & SSH app
   (`/addons/st-mq` in tools using the older mount), then choose **Check for
   updates** in the app store. It appears in **Local apps**.
2. Leave `controller.web_token` and `controller.web_family_token` empty to use
   Home Assistant ingress through your Home Assistant login. Every accepted
   ingress session has full ST-MQ admin access. Save settings on the app's **Configuration**
   tab. Set an admin password of at least 24 characters in `web_token`
   for optional [HTTPS setup](docs/https.md) under **Data & settings → Web access**. Optionally set a different family
   password of at least 24 characters in `web_family_token`. Leave
   `controller.input: simulated` for initial review. Home defaults to **Paused**
   and Garage control starts disabled.
3. Start ST-MQ and choose **Open Web UI** in Home Assistant. Ingress needs no
   separate application password or router port forwarding. **Start on boot**
   starts ST-MQ after a host restart. Turn on **Watchdog** before the app controls
   equipment: Home Assistant leaves it off for a new app, and an app that stops
   unexpectedly then stays stopped until someone starts it. **Show in sidebar**
   adds the app's sidebar entry and is optional.
   Use the configured admin or family password for direct HTTPS or an explicitly
   enabled LAN HTTP backup listener. The password determines the access role.
   The dashboard labels simulation.
   The header button switches between dark and light themes. The browser remembers
   the last choice across page loads, with green dark as the initial default.
4. The working database is under `/config/st-mq/`, in Home Assistant's public
   app folder. The official Terminal & SSH app exposes it under
   `/app_configs/<repository-id>_st-mq/st-mq/`; Advanced SSH & Web Terminal uses
   `/addon_configs` for the same relative folder. Private provider token caches stay
   in `/data/st-mq/`. Both are included in the app backup; `/share` remains
   available for imports/exports. See the path and backup instructions below.
5. Historical import is optional. The [CSV import guide](docs/csv-import.md)
   accepts only v0.7.5 `st-mq.csv` and `easee.csv`. With a shell inside the ST-MQ
   container, run `node scripts/history.js import --db /config/st-mq/st-mq.sqlite
   --file /share/st-mq/st-mq.csv --kind stmq`, then import `easee.csv` with
   `--kind easee`. Terminal & SSH is a separate container and does not contain
   ST-MQ's Node executable or history script. Alternatively prepare a fresh
   database from those CSVs with the same ST-MQ build on standalone Linux,
   close its writer, and copy it into the public app folder while ST-MQ is stopped. Source CSVs stay outside the image.
6. Choose `controller.input: offline` to view imported history without device
   connections. Choose `providers` (**Live integrations**) for configured devices,
   temperatures and prices.
   Keep Home on **Paused** while reviewing plans. Configure the
   current direct equipment relay route in [equipment setup](docs/mqtt-equipment.md)
   and verify its device identity, command acceptance and fresh state readback, or
   commission H66 native control as described below. Then enable Home **Automatic** if desired. Configure Garage manual control separately.
   Retire any old `heat/action` automation before enabling Home control.
   Configure indoor temperature topics in `equipment.devices` and the broker
   connection under `mqtt`. See [temperature configuration](docs/temperature-sensors.md)
   for room assignments and reporting requirements.
7. Follow [H66 MQTT setup](docs/h66-mqtt.md) to connect the gateway and set
   `controller.h66_device` to its exact MQTT prefix. Verify C60 telemetry, native
   settings and restoration before enabling automatic H66 control.
   **Home** opens **Heating control** with current settings;
   **Home → Sensors & equipment → Ground-source heat pump** contains parameter
   controls and all readbacks. **Home → Home heat model** contains model evidence.

   Existing coordinates and market country enable FMI, Open-Meteo and Elering
   without new keys. ENTSO-E is primary for prices and Elering is the backup.
   Temperature and global radiation forecasts use FMI first, then Open-Meteo
   ICON Seamless. Missing FMI radiation can use Open-Meteo while retaining FMI
   temperature. Radiation includes cloud effects and uses W/m². Current outdoor
   temperature uses FMI station observations, then an Open-Meteo model estimate;
   H66 outdoor readings are excluded from the model's outdoor observation feed. Device
   temperatures arrive through MQTT, Easee collection runs every 15 seconds,
   outdoor weather every five minutes, forecasts every 30 minutes, prices hourly
   and H66 snapshot requests every minute.
8. Configure `electricity` in app options. Every monetary field explicitly
   **excludes VAT**; `vat_percent` applies VAT once to spot, margin, tax and transfer.
   Defaults are margin **0.33 c/kWh ex VAT**, tax **2.325 c/kWh ex VAT**, and
   **25.5% VAT**. These produce 0.41415 and 2.917875 c/kWh including VAT.
   Transfer defaults are stored excluding VAT and yield day/night **3.34/1.96**,
   seasonal winter daytime/other **4.17/2.07 c/kWh including VAT**. Day/night stays
   selected. All four amounts and the tariff are configurable.
9. Set the occupied maximum drop with `controller.max_drop_c` (default **0.5°C**).
   Cycles use this budget only where the saving outweighs the temperature deviation
   penalty, so most reductions stay well inside it. It does not constrain away cooling. Permanent settings are reported in the UI;
   change them in options, then use **Data & settings → Connections & configuration
   → Configuration → Check & review configuration**, inspect the diff, then choose
   **Apply reviewed configuration** (admin only).
   Browser-saved values cannot override these settings. Unknown or retired
   options prevent normal operation; use configuration recovery to correct them.

**Check & review configuration** reads freshly saved Home Assistant options from
Supervisor and validates them without changing the runtime or saving imports.
The admin-only diff conceals credentials and private values. Choose **Apply reviewed
configuration** to reconnect providers after reviewing the changes. A changed source
or a review older than five minutes requires another check; restart-only changes
disable application. Save options in Home Assistant before checking. This workflow
does not rely on `/data/options.json`, which Supervisor exports
when starting the app. **Applies without restart** lists price-control mode,
comfort limits, learning settings, electricity rates, recording interval, storage
budget and the direct-access token. With live input, provider connections,
location, sensor topics, polling intervals, H66 device selection and its
verification file are included. **Requires restart** lists input mode, web
address/port, data and database locations, and environment variables. Changed
startup settings reject the entire application of settings; use a restart for
those changes. Wait for ongoing heating operations and native setting tests to
finish. Existing equipment overrides are restored before reconnecting; pending
restoration blocks the update until equipment is available. An in-progress
automatic heating cycle ends, while Away and pause choices and learning history
remain. Startup environment overrides still apply.

You can also import private settings through the same check, review and apply
workflow. The UI shows the Advanced SSH & Web Terminal path, such as
`/addon_configs/<actual-app-slug>/secrets.json`. In the official Terminal & SSH
app, use `/app_configs/<actual-app-slug>/secrets.json` instead. Both refer to
ST-MQ's `/config/secrets.json`. Use the complete filename `secrets.json`.
This is next to the `st-mq/` database folder, not inside it.
If startup configuration is invalid, **Open Web UI** opens configuration recovery
instead of the dashboard; see [startup and troubleshooting](#startup-and-troubleshooting).
Use a **plain JSON options object without an outer `options` wrapper**. Keep the
file private while transferring it. For example, a sparse settings import can be:

```json
{
  "controller": { "max_drop_c": 0.8 },
  "electricity": { "margin_ct_per_kwh_ex_vat": 0.4 }
}
```

Only provided fields override saved options. Nested objects merge recursively;
arrays replace saved arrays; explicit empty values clear fields where an empty
value is valid. Before saving an import, ST-MQ fills missing schema-required
object/list containers with empty objects/lists, such as equipment `mqtt: {}`,
`readings: []` and `temperature_control: {}`. This only completes the Supervisor
configuration shape; it does not create device wiring or control permission.
Omitted fields preserve saved values. Invalid JSON or settings reject the import. Apply merges the upload over freshly saved Supervisor options,
saves the imported result in Home Assistant, then applies supported settings.
The uploaded file is deleted only after successful import and application. If
import or application fails, it stays for correction. If only file removal fails,
the UI reports successful application and asks you to delete the upload. Imported
values persist in Home Assistant after the file is removed. Existing `!secret`
references in untouched saved fields remain references; runtime values are
resolved through Supervisor. The import must contain actual values, not new
`!secret` references. Providing a value replaces that field's saved reference.

The **Configuration** section also reports live access status. Setting a valid
`controller.web_token` enables password authentication for the local recovery
entrance and permits explicit HTTPS setup in **Web access**. It does not open a
network listener by itself.
`controller.web_family_token` optionally enables family access with a different
password. Family can browse the operational dashboard and use Home heating,
circulation, firewood (removal within 15 minutes), Garage Normal/Away, garage
doors and everyday charging controls. Native heat-pump settings, equipment
tests, exports and configuration require admin access. See
[web access](docs/configuration.md#admin-and-family-web-access).

Changing a password applies immediately. Affected direct-access tabs must use
the new password. With optional LAN HTTP backup disabled, clearing both passwords
and applying disables direct access. To clear passwords while that listener is
configured, turn it off in the saved options and restart with the new settings.
Home Assistant ingress remains available as admin. Direct login includes password
visibility and **Log out** under **Configuration**. Logging out clears that tab's
login and revokes its remembered login when present, without interrupting requested
device operations. Optional remembered HTTPS logins retain their original expiry;
see [remembered access](docs/configuration.md#admin-and-family-web-access). Ingress logout belongs
to Home Assistant. If `STMQ_API_TOKEN` or `STMQ_FAMILY_API_TOKEN` overrides an
option, change that environment override and restart to change it. Edit Supervisor-owned options through Home
Assistant or the import above; do not edit its exported `/data/options.json`
inside the running container.

The optional `electricity.effective_date` schedules rates at Finnish midnight.
Without a date, first-use rates start today; later rate changes start when loaded.
Changed rates whose date has already passed also start when loaded; earlier days
keep the previous rates.
Previous rate periods retain their VAT and transfer values. Future periods can be
corrected before they start. Present-day defaults do not manufacture historical
rate coverage. Day/night applies 07:00–22:00 versus other times; seasonal winter
daytime applies November–March, Monday–Saturday 07:00–22:00.

The main chart defaults to today's complete Finnish calendar day. Choose a start
date to view one day; the second date extends the inclusive range. The shortcuts
and outer arrows change that selection in Finnish calendar time. The top-right
selection button opens **Views** for named comparisons or **All series** for
individual measurements and supported calculations. The adjacent chart button
opens the fullscreen-capable inspection view with zoom and gesture navigation.
See [chart exploration](docs/recording.md#chart-exploration-and-fullscreen) for
current controls, legend behavior and activity rows, and
[chart evidence](docs/recording.md#chart-curves-and-popup-meanings) for original
clocks, gaps and estimates.

Average indoor uses the fixed configured membership and weights: with the three
default rooms, Bedroom contributes 50%, Upstairs 25% and Downstairs 25%. Missing
contributing readings leave gaps rather than redistributing weights. Original
learning inputs keep their historical interpretation. For a sensor replacement,
move or calibration, open **Home → Home heat model → Model inputs → Average indoor
→ Sensor changes**. Its **Reason** describes the saved history without changing
the learning effect. See the [temperature policy](docs/temperature-sensors.md).

The chart's [Energy cost comparisons](docs/recording.md#energy-cost-comparisons)
fold contains **Heating**, **Charging** and **Fireplace**. Heating starts on
**Home** and **Model estimate**, unless a previous **Timing cost** choice was
saved. It offers **Home**, **Garage** and **Total** scopes and can switch between
**Model estimate** and **Timing cost**. Charging offers **Charger 1**, **Charger
2** and **Total**, each compared with the **Average price** or a fixed **Midnight
start**. The cards appear side by side with matching comparison indicators; narrow
screens stack the results. Fireplace uses a separate model reference and is not
added to either comparison. Shared guidance is in the **How these comparisons
work** fold. Timing and completed-cycle details show the cost operands behind the
difference, with included kWh where applicable. Underlined labels open
explanations on hover, keyboard focus or tap. Escape or an outside tap closes the
explanation.

Heating's **Model estimate** sums supported, saved assessments of completed cycles,
using each cycle's frozen model and including recovery. Domestic hot water is
excluded. Full cycles count on their Finnish completion date, even if they began
before the selection; active, incomplete and unsupported cycles do not contribute.
Assessment counts describe this scope, not elapsed-time coverage. Home's execution
electricity uses a temperature-dependent heat-pump source estimate, not a separate
meter. Garage has no model estimate. Its electrical timing comparison uses
qualified dedicated measurements without claiming automatic-control savings.
These totals differ from the Learning view's rolling €/cycle mean and charger
session cost estimates.

Heating's **Timing cost** holds the included daily energy fixed and compares its
cost at the recorded times with each full Finnish day's duration-weighted average
all-in price. Charging uses nights instead of calendar days, as described below.
Each timing comparison identifies its energy basis. Home heat-pump electricity,
including domestic hot water, is estimated from recorded compressor activity and
auxiliary output using dated nominal compressor, circulation and auxiliary power
assumptions. It therefore differs from the Home cycle electricity estimate even
before scope and dates differ. Garage timing requires qualified dedicated
electrical intervals. Charger electricity uses recorded phase or total energy
intervals, with historical per-phase voltage estimates for older current-only
history. The pre-estimate CSV fallback is an explicit retrospective assumption.
Simulation is identified separately. The included-time mix is duration-weighted,
not a percentage of samples, energy or accuracy. Auxiliary consumption remains a
nominal estimate even when its output is observed. Historical calculations use
saved equipment readings and assumptions; missing inputs or dated power
assumptions leave gaps, and current sensors or model predictions never fill them.
Source details report the contributing input times; these are not a claim of
continuous observations between those times.

Both Charging comparisons use the same nights, electricity and recorded cost; only
the baseline changes. A night runs from noon to noon, Finnish time, and belongs to
the date it ends on: 15 December covers 14 December 12:00 to 15 December 12:00.
Charging after noon on the last selected date belongs to the next date.

- **Average price** uses the duration-weighted average all-in price of that night.
- **Midnight start** prices the night's electricity as if charging had started at
  00:00 and continued without pauses at that night's typical charging power.

Positive means cheaper than the baseline; negative means dearer. Midnight hours are
often cheaper than the average, so savings against a midnight start are usually
smaller. They are larger when the midnight hours cost more than the night's average.
Charging around noon is split between two nights. The car may not have been connected
at midnight, and the two chargers' midnight starts are not checked against the
property's capacity. A night needs complete prices from its first noon to the end of
its date; otherwise both comparisons leave it out.

In timing views, **Time included** is the fraction of selected elapsed time used
in the comparison. Heating Total uses combined Home and Garage system-time;
Charging Total uses charger-time, so simultaneous use counts for each charger.
Heating includes valid zero-power intervals; charging includes only recorded
periods above 100 W with the prices its comparison needs, keeping idle periods
separate from missing readings. For today the elapsed selection ends at the
calculation time, not the following midnight; Charging's last night ends at noon.
The details distinguish time without power inputs from power inputs excluded
because the prices needed for that day or night are incomplete. The result is
never extrapolated to excluded time. Recorded energy retains its explicit interval
bounds, and reconstructed heat-pump intervals are bounded by source freshness and
availability. Older charger snapshots are held for at most 30 minutes; these holds
are not new measurements. Calculations use the underlying intervals independently
of chart point reduction and the selected left axis. An unfinished day or night is
identified separately from incomplete historical coverage.

Missing historical contract periods use the nearest known rates with historical
spot prices and the historical Finnish tariff hour. With only today's rates
recorded, earlier entries use those rates. **Assumed rates** explains which
included periods depend on that assumption, including the average
or midnight-start price it is compared with.
This price-assumption share is separate from the energy evidence mix and does
not imply a statistical confidence level.

Historical scalar spot readings supply their containing 15-minute price slot,
allowing for small logging delays. Missing slots stay missing, and every compared
day or night still requires its complete spot prices. Missing energy
periods are excluded. Imported CSV phase currents can provide older charger
energy estimates, but those files lack the H66 equipment readings needed to
reconstruct heat-pump consumption. These timing comparisons are distinct from
the learning metrics' modelled full-cycle profit.
Missing AUX routing, solar forecasts or complete recovery evidence stays unknown.
Learning values are stored as learned; new forecasts and models do not rewrite
earlier learning chart samples.

## Using the application

Home Assistant ingress remains available through Home Assistant login with full
application admin access. Port 1234 is local loopback recovery; on Home Assistant
it requires application credentials. Optional HTTPS and LAN HTTP backup are
disabled initially; see [secure web access](docs/https.md). Saved app options own
permanent settings. See the
[configuration guide](docs/configuration.md) for reviewed changes, password
roles, electricity rates and the controls that retain independent intent.

Home uses Automatic/Paused and scoped manual heating; Garage uses persistent
Normal/Away targets with independent freeze protection. Each charging
integration and Caravan Automatic power has its own permission. Opening a
connection or selecting live input does not enable all controls.

- [Home heating and restoration](docs/automation-and-manual-control.md)
- [Heating plan explorer](docs/heating-plan-explorer.md)
- [Garage targets, equipment and protection](docs/garage.md)
- [Charging overview, controls, policies and integration guides](docs/charging.md)
- [Charts, recording and unknown data](docs/recording.md)
- [MQTT equipment setup](docs/mqtt-equipment.md)

Current outdoor temperature uses FMI station observations, with an Open-Meteo
model estimate as backup. H66 outdoor measurements do not supply outdoor
control, learning or new recorded temperature history. Provider details retain
source ages, unknown states and backup/retry information; refreshing the page
or reconnecting does not make cached observations fresh.

The controller distinguishes broker delivery, native readback and physical heat
production. H66 restoration needs a reachable application and gateway; there is
no documented device-local expiry. Compressor-only reduction can skip the
native 14-day high-temperature water cycle under the current control design.
Read the [learning and control limits](docs/learning-and-control.md) before live
commissioning. The [floor controller](docs/floor-preheat.md) supports the custom
Sonoff lease firmware. Its commissioning and enablement flags default to false;
activation requires the configured identity, fresh feedback and installation-specific
physical checks. GPIO readback does not establish valve movement or heat delivery.

Normal tests are offline. The separately invoked [live diagnostics](docs/live-testing.md)
check configured APIs without starting the controller or connecting to MQTT;
API access does not commission physical equipment. The Dockerfile uses an
explicit Node 26 LTS Alpine base, a finite frontend build and `npm ci`, with no
`BUILD_FROM` argument or retired `build.yaml`. See
[development validation](docs/development-validation.md) for the independent
browser, container and Supervisor boundaries.

## SSH database access and backups

The folder arrangement follows Home Assistant's [public app configuration
support](https://contributors.home-assistant.io/apps/reference/configuration/#folders).
This `/config` is ST-MQ's own app folder, not Home Assistant Core's configuration
folder. It is included when the `st-mq` app is selected for backup; `/share` is a separate
backup selection.

| Purpose | Inside ST-MQ | In official Terminal & SSH |
| --- | --- | --- |
| Active household database | `/config/st-mq/st-mq.sqlite` | `/app_configs/<repository-id>_st-mq/st-mq/st-mq.sqlite` |
| Simulation database | `/config/st-mq/simulation.sqlite` | Same public folder, `simulation.sqlite` |
| Options and provider tokens | `/data/options.json`, `/data/st-mq/` | Private to ST-MQ |
| Temporary settings import | `/config/secrets.json` | `/app_configs/<actual-app-slug>/secrets.json` |
| CSV imports and exported backups | `/share/st-mq/` | `/share/st-mq/` |

The official Terminal & SSH app uses `/app_configs`; Advanced SSH & Web Terminal
uses `/addon_configs`. These are tool-specific mounts of the same public app
folders. The UI's reference paths use the Advanced SSH mount. Find ST-MQ with
`ls -d /app_configs/*_st-mq` in the official app or
`ls -d /addon_configs/*_st-mq` in Advanced SSH. The reviewed manifests are
[Terminal & SSH](https://github.com/home-assistant/apps/blob/209fedd843238f8a1ac40586d7fe2498f077dc7f/ssh/config.yaml)
and [Advanced SSH & Web Terminal](https://github.com/hassio-addons/app-ssh/blob/e3203f61779f6ea500ad914886ecf7d3647b414b/ssh/config.yaml).
Locally installed apps use `local_st-mq`;
a Git repository uses its repository identifier. The configuration screen
supplies ST-MQ's actual slug in the upload path. `/share` is the shared
import/export mount. The `st-mq` slug preserves installation identity.
Keep private subdirectories at mode `0700` and files at `0600`; use an
appropriately privileged file tool instead of making the database world-readable.

ST-MQ opens only the explicitly selected current database path. It does not
discover or relocate development databases. An incompatible or malformed
database is rejected unchanged. For a clean development start, select a fresh
path and re-import the supported v0.7.5 CSV files if needed. Current-schema
backup/restore remains available; restoration never overwrites an existing file.

Use **Settings → System → Backups** and include the `st-mq` app for ordinary recovery.
The manifest requests **cold backup**, so Supervisor stops a running ST-MQ while
capturing its database and starts it again afterward. Acquisition and ST-MQ
control are unavailable during that stop; independent device protection remains
with the devices. Include **Share** separately if its imports/exports also need
backing up. Restore ST-MQ together with its options and private data. Database
exports alone do not include provider tokens or Supervisor options.

For a browser download, use **Recording details → Backups → Export database → Download
database**. For **Save local copy**, configure `recording.backup_directory` as
`/config/st-mq/backups` (included with the app) or `/share/st-mq/backups` (separate
Share backup). The empty shared default already selects `/config/st-mq/backups`.
Changing the folder requires restart; existing files remain in their original
locations. Manual copies, reset bundles and pinned paired exports share this root.

These commands run **inside the ST-MQ container**, where Node and the history
administration script are installed:

```sh
node scripts/history.js summary
node scripts/history.js backup --output /share/st-mq/manual-backup.sqlite
node scripts/history.js export --output /share/st-mq/indoor.csv --signal indoor_temperature
```

The backup command uses SQLite's online backup API and requires a new destination.
From Terminal & SSH, a SQLite client can also inspect the public database or create
a consistent backup with its `.backup` command. Do not copy just the active `.sqlite`
file while ST-MQ is running: recent committed data may be in its `-wal` file.

For manual edits or raw file copies, stop ST-MQ through Home Assistant first and
make a backup. Work on a copy, run `PRAGMA quick_check;`, and retain the original
until the edited copy is verified. Restoring the complete HA app backup is the
usual route; the history CLI can restore a snapshot to a new database path.
Options are owned by Supervisor: edit and save them through app configuration,
or upload the sparse import described above, then choose **Apply reviewed configuration**.
The temporary upload is not a permanent settings file; Supervisor retains the
successfully imported values.

## Moving from an earlier version

Before a manual update, back up the installed app, saved options and any original
CSV exports. Published `v0.9.5` uses SQLite schema 36. This source uses schema 37
and rejects a schema-36 database before mutation, including when a private build
still displays version `0.9.5`. See the
[installation transition](docs/startup.md#moving-from-an-earlier-version).

Use a 64-bit `amd64` or `aarch64` system. Where no compatible backup exists,
choose a fresh database explicitly and keep the old installation files. Start
from current options and optionally import the supported original
[0.7.5 CSV files](docs/csv-import.md). Use the backup workflow above for a
compatible current-format database. For two computers, follow the
[paired fresh-start procedure](docs/pairing.md#deliberate-fresh-start-after-a-development-schema-change)
if both need new storage.

Review outstanding equipment changes and restoration duties before replacing a
live controller. Keep one command owner, begin evaluation with simulated input,
and commission live integrations and each feature's control permission
separately. Changing an application version does not verify installed equipment
or grant new control authority.

## Home Assistant files and permissions

The [current app format](https://contributors.home-assistant.io/apps/reference/configuration/)
still supports `config.json` and `translations/en.yaml`; renaming them is not
required by the change from “add-ons” to “apps”.

| File or directory | Current purpose |
| --- | --- |
| `config.json` | App identity, architectures, startup, ingress, mounts, capabilities, shared defaults and Supervisor option schema. |
| `translations/en.yaml` | English names and descriptions for the app's Configuration form; `configuration` keys follow the schema. There is no `network` section because host networking has no remappable ports. It does not translate the ST-MQ dashboard. |
| `repository.yaml` | Repository name, URL and maintainer shown in the app store. |
| `Dockerfile`, `.dockerignore` | Reproducible application image and build context. Startup runs `node src/main.js`; no `run.sh` is required. |
| `README.md`, `DOCS.md`, `CHANGELOG.md`, `icon.png`, `logo.png` | App store presentation, setup guidance, release history and branding. |
| `integrations/homeassistant/` | Optional MQTT automation generators, and the former Tuya Local dehumidifier adapter that ST-MQ no longer uses. Install only the integrations you use; installing ST-MQ does not install them into Core. |
| `scripts/test-addon-container.sh`, `test/browser/ingress-smoke.js`, `test/extended/supervisor/` | Isolated deployment, ingress and upstream Supervisor configuration checks. |

The manifest maps writable `app_config` explicitly to ST-MQ's `/config` and
`share:rw` to `/share`.
Current [Supervisor mount handling](https://github.com/home-assistant/supervisor/blob/64ea3be4322537fd5dcfbf620c4dc25490c1f56d/supervisor/docker/app.py)
uses `app_config`; the older `addon_config` name is deprecated. ST-MQ's own
`/config` and stored app directory stay the same. The official Terminal & SSH
mounts other apps' folders at `/app_configs`; Advanced SSH & Web Terminal mounts
them at `/addon_configs`. Use the path for the selected file tool. ST-MQ does not mount
Home Assistant Core's configuration. The historical
`HASS_files/` folder is not part of the installation.

Host networking and `NET_ADMIN` / `NET_RAW` support the optional paired-host
virtual MQTT address; see [pairing](docs/pairing.md#mqtt-address-management).
Home Assistant port remapping does not change listeners in host-network mode.
Local recovery listens on loopback port 1234 by default. The optional LAN HTTP
backup listener defaults to port 1236 when enabled. Supervisor assigns a separate
ingress port because the manifest declares `ingress_port: 0`. ST-MQ reads that
assignment before opening listeners. The ingress listener accepts only the
Supervisor proxy.

Home Assistant shows the application's sidebar entry to administrators, but
`panel_admin` controls visibility only. Every accepted ingress session has full
ST-MQ admin access, including sessions obtained by authenticated Home Assistant
nonadministrators. Family restrictions apply only to direct access with the
family password; ingress does not apply that role. This follows the current
[Core ingress API permissions](https://github.com/home-assistant/core/blob/2026.9.4/homeassistant/components/hassio/websocket_api.py)
and [Supervisor session handling](https://github.com/home-assistant/supervisor/blob/2026.09.3/supervisor/api/ingress.py).

Leave protection mode enabled; neither Docker API access nor unrestricted
host access is needed. Reading and saving ST-MQ's own options uses Supervisor's
self endpoints with its default app role, without management access to other
apps or a Home Assistant Core API token.

## MQTT and optional Home Assistant integrations

For MQTT devices under `providers` input (Live integrations), configure
`mqtt.address`, `mqtt.user` and `mqtt.pw` in ST-MQ's saved options. The default `mqtt://core-mosquitto` targets Home Assistant's
Mosquitto broker app; supply a login allowed by that broker. ST-MQ does not copy
credentials from Home Assistant's MQTT integration. A separate broker needs its
own reachable address. `simulated` and `offline` modes need no broker.

The optional [BMW CarData feed](docs/charging/integrations/bmw.md) requires Home
Assistant Core's MQTT integration connected to the same broker. Source entities
and generated household automations remain private. This feed is separate from
the ST-MQ app and from its English configuration descriptions.

The [Caravan dehumidifier](docs/caravan-dehumidifier.md#connecting-the-appliance)
needs no Home Assistant integration. Enter its address, device ID and local key
in the saved options.

## Startup and troubleshooting

Use ST-MQ's **Logs** tab or **Settings → System → Logs** to inspect startup errors.
Restart or stop the installed `st-mq` app under **Settings → Apps**; restarting Home Assistant
Core alone does not restart ST-MQ. With **Watchdog** off, an app that stopped
unexpectedly needs **Start**. If a host port is occupied, resolve the existing
listener before retrying; see [startup](docs/startup.md). A database-format error
requires an explicit fresh path or compatible backup, never deletion by startup.

An invalid configuration leaves **Open Web UI** available through Home Assistant
ingress with only configuration recovery displayed. No recording database,
provider connection or equipment controller starts. Correct saved app options
and check them again, or upload a valid current `secrets.json` to the path shown
on the recovery page. To remove incompatible saved options, explicitly review
and save a replacement from that upload: omitted settings return to public
defaults. The previous options are backed up privately before replacement.
Ordinary merging preserves omitted saved fields, so it cannot clear them.
Restart the `st-mq` app after validation and saving succeed. Invalid uploads
remain for correction, and no old configuration or database is converted.

After saving options, use the review/apply workflow above for supported live
changes, or restart for input/topology and other startup-only settings. If ingress
reports the app is unavailable, first confirm ST-MQ is running and inspect its
startup log. An unavailable Supervisor or invalid ingress assignment blocks
startup; ST-MQ does not guess a fixed port. Port 1234 remains loopback recovery
and cannot replace ingress bootstrap when application passwords are empty.
Use **Open Web UI** through ingress. Configuration recovery always uses ingress
on Home Assistant, regardless of application passwords.

## Reproducing deployment checks

```sh
docker build -t st-mq:development .
scripts/test-addon-container.sh st-mq:development
```

The check uses temporary `/data`, `/config` and `/share` mounts, synthetic options,
the actual image startup command, authentication, current-schema persistence, restart and
backup/restore. A separate container verifies direct database access from the
public folder. Networking is disabled. Release validation passed the extended CI
workflow's native AMD64 and ARM64 container jobs. Raspberry Pi hardware and
installed-platform checks remain separate; see
[validation scope](docs/development-validation.md#release-validation-and-known-limits).

Run `bash scripts/test-homeassistant-supervisor.sh` to validate the current
manifest, translations and saved-options behavior against pinned released
Supervisor **2026.09.3**, without starting Supervisor. This check also runs on
pushes and pull requests. See [development validation](docs/development-validation.md#home-assistant-supervisor-contract)
for prerequisites and scope. Neither these fixtures nor
an ordinary Docker run establish a real Supervisor installation, protection
policy, backup/restore, or physical Raspberry Pi operation. A disposable Home
Assistant OS installation is the remaining acceptance environment for those
checks. Running these isolated validators does not install or restart an
existing app.
