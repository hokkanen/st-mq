# Configuration guide

[F3: configuration and UI ownership](../AGENTS.md#f3) is the governing policy;
this guide specifies its settings and persistence rules. Apply the
[conflicting-request process](../AGENTS.md#conflicting-requests) before changing
that ownership boundary.

ST-MQ uses shared defaults and sparse installation overrides. The JSON field
paths are the same in both files; nested objects merge without copying their
other fields. There is no separate file to maintain for each feature.

Hot-water circulation is configured under `equipment.devices` as the direct
Shelly Gen3 `dhwr` switch, using native prefix `stmq/home/dhwr` and component 0.
`controller.dhwr_duration_minutes` owns its timed run duration. Native identity,
relay readback and power feedback remain distinct from that configured duration.
The retired `mqtt.dhwr_topic` field and generic MQTT circulation route are rejected.
See [circulation setup](dhwr-mqtt.md) for device configuration and restoration.

`controller.circulation_kw` (default 0.08 kW) is the nominal circulation-pump
electrical power used with `controller.heat_pump_compressor_kw` in historical
Heat pump charts. Each interval uses its recorded configuration and observed
compressor operation. Home planning and committed learning instead use the
manufacturer source map, whose electrical boundary already includes circulation
pumps; they add zero extra circulation power. These are separately labeled
estimates, not metered quantities to add together.
`controller.dhwr_kw` (default 0.025 kW) is the separate hot-water recirculation
pump assumption, included in recorded electrical estimates during recorded DHWR
operation. It contributes no modeled room heat or space-heating savings credit.
**Home heat model** discloses the pump assumptions retained in the selected model;
these values do not replace historical configuration revisions.

`controller.auxiliary_rated_kw` (default 9 kW) is the electrical rating of the
inline auxiliary heater. H66 output thirds (34, 66 and 100 %) are its three
stages, estimated by default at thirds of the rating. When the installed stages
differ, set `controller.auxiliary_stage_kw` to their measured electrical power,
for example `[3, 3, 6]`: three non-decreasing kW values within the rating.
The default empty list keeps nominal thirds. Measure each stage from the
property meter with other large loads steady; a stage that adds no draw over the
previous one has the same power. Other output percentages interpolate between
stages, and the highest stage is the auxiliary capacity used for planning.

The stage table applies to auxiliary power estimates, Heat pump charts, planning
and committed learning from the configuration revision that sets it; it is
recorded with the dated power assumptions and does not reinterpret earlier
recorded estimates; to correct a past interval, record an
[auxiliary heater power correction](#auxiliary-heater-power-corrections). Changing the rating or the stage table keeps all
learned Home evidence; later intervals use the new power.

Home indoor weights belong to `controller.indoor_sensor_weights`. The default
empty map selects configured indoor membership with relative weights Upstairs 1,
Downstairs 1 and Bedroom 2, giving 25% / 25% / 50% when all three are configured.
An explicit nonempty map sets the selected sensors and their nonnegative relative
weights; omitted or zero-weight sensors do not contribute. Membership never
changes when a configured sensor goes offline. The one learned reference, thermal
model and comfort limits use this same average. See the
[temperature policy](temperature-sensors.md).

## Auxiliary heater power corrections

When a past interval ran with different stage power than was assumed, for
example before a heater fault was found or after its repair, an admin can record
a [dated correction](reconstruction-and-versioning.md#recording-a-correction) on the master:
`POST /api/heat-pump/power-corrections` with
`{"from":…,"to":…,"auxStageKw":[3,3,6],"reason":"…"}` (epoch milliseconds; the
interval must have ended; `auxStageKw: null` means nominal thirds of the
recorded rating). Heat pump and auxiliary power charts and their energy totals
then use the corrected stage power for that interval, and the chart names the
correction. Inside a corrected interval the auxiliary line is rebuilt from the
recorded H66 output readings and the rating recorded with the dated power
assumptions, because a stage change that kept the same estimated kW has no
estimate record of its own. A later correction supersedes an earlier one where they overlap.
Recorded assumptions, controller estimates and learning journal entries are not
rewritten, and learning replay keeps the configuration recorded at the time.
A recorded estimate without a recorded stage becomes unknown in a corrected
interval rather than guessed. The correction is replicated with the master's
events and appears in the event log as **Auxiliary heater power corrected**.

## Chart memory

`charts.cache_days` selects 0–14 recent days in RAM (default 7), plus the current
calendar day and the reader's bounded context. Zero disables the resident window.
All chart views share these committed inputs; no navigation prediction or companion
prefetch runs. New committed observations update the window incrementally. Source
and receipt cutoffs, completed imports and the selected recovery history still
apply. Older and longer selections read SQLite through an independent archive
worker without evicting recent history.

`charts.cache_memory_mib` is the aggregate estimated retained-cache budget, 64–2048 MiB
(default 1024). Recent source inputs, reusable energy reconstruction and prepared
responses have separate bounded shares. This is not a process RSS cap: requested
working data, SQLite, worker runtimes and browser memory are additional. Dense
recording can shorten the resident window; increase the budget for a longer or
denser window when the host has room. The cache never changes database retention.
No ordinary chart summaries or extra observations are persisted. Coefficient
change history is recorded with committed learning in the main database and is
not controlled by the chart RAM budget.

Apply the reviewed configuration through the existing settings workflow to resize, disable or
reenable the cache without restarting the application. Existing configuration
application and device reconnection behavior is unchanged. Background warming
reads short batches at the lowest storage priority; it may wait indefinitely for
important work and never delays startup readiness. Each batch releases its SQLite
snapshot. Requested charts remain available while warming and fall back to the
ordinary reader whenever the resident head is not current.

### Local learning verification

**Recording details → History tools → Check saved learning** starts an
optional full check of the complete saved Home model and its four coefficient
histories. The action is local to this computer and works for administrators on a
master or slave. Viewers can inspect progress and results. There is no continuous
reconstruction preference, coefficient-history enablement or chart preparation
setting: normal committed learning always records the coefficient history in the
main database, which backups and mirroring preserve.

Verification progress and results use disposable files below
`<data directory>/temporary-model-verification/`, separately from the main database.
The tool supports pause, resume, cancel and discard. Interrupted running jobs can
resume after restart; explicitly paused jobs remain paused. The temporary files
are not essential backups or replication inputs. See
[the reconstruction contract](reconstruction-and-versioning.md#coefficient-history-and-local-verification)
for fixed verification boundaries, source supersession and deletion behavior.

## Where a setting belongs

| Location | Purpose |
| --- | --- |
| `config.json.options` | Shared defaults, standard MQTT topics, equipment definitions and engineering defaults. Changes here affect installations that have no override. |
| Standalone `secrets.json` | Credentials, private locations/device identifiers and only the installation choices you want to supply or override. Non-secret overrides are allowed. |
| Saved Home Assistant app options | The authoritative installation settings in the app. An uploaded sparse `secrets.json` is an import into these settings. |
| Environment variables | Explicit process/deployment overrides, taking precedence over file settings. |
| Dashboard controls | Temporary session/deadline overrides, labeled native-device actions and the explicitly documented persistent device-bound choices below. Controller defaults remain configuration-owned. |
| Local history-tool work | Temporary per-computer verification progress, action receipts and results outside the main replicated database. It grants no device-control authority and is not a controller configuration default. |
| `config.json.schema` and manifest metadata | Software configuration: accepted fields, types, ranges and Home Assistant packaging. These are not installation overrides. |

Controller defaults belong exclusively to configuration. Dashboard edits do not
rewrite them or create durable database preferences that replace them; reload and
restart derive defaults from current configuration. Temporary overrides require
an explicit physical session, expiry or the documented Home Pause scope. Their
scope is displayed, only its remaining validity survives restart, and configured
behavior returns when it ends. Validate equipment/session identity: a new physical
connection inherits no old session override. Native observations, commissioning,
pairing, historical records and restoration duties keep their separate ownership.
Home, Garage, charging and Caravan permissions are independent; there is no global
operating mode.

Any supported option can be overridden. Validation checks JSON syntax, field names,
types, ranges and supported combinations; it cannot establish whether installation
assumptions are physically true.
Approval and commissioning flags must describe the installation, rather than
being switched on simply to remove a blocked status. Algorithm versions and fixed
code constants follow the software's versioning contract.

For Charger 2, configure MQTT device identity and topic, then enable the
integration. Start/stop readiness is discovered automatically; native app settings
retain authority. Optional current limiting requires separate installation
phase/fuse settings and compatible live numeric capabilities. The manual
`verified`, model/firmware pins, connection-state lists and current minimum/step
fields are retired and rejected. Charger 2 records native lifetime-meter
increments directly; there is no session-energy comparison setting. See
[Shelly EVSE capabilities](charging/integrations/shelly.md).

Public defaults leave credentials, precise location, account identifiers and
private installation endpoints empty. The MQTT broker name `core-mosquitto` is Home
Assistant's standard service name; equipment IDs and topics are generic logical
names. TeslaMate's car `1` and `Home` geofence are conventional setup defaults,
not a VIN or a household address. Floor slab, copper pipe, heat-transfer and
equipment capacity assumptions are intentional public engineering defaults.
`test/public-config-privacy.test.js` guards these boundaries without printing
values on failure; it does not replace review of newly added settings.

`controller.input` accepts `simulated` (synthetic data), `offline` (recorded history)
and `providers` (Live integrations: configured devices, MQTT, prices and weather).
H66 uses the configured MQTT connection and device prefix under `providers`.
`mqtt` is not a valid input value; MQTT remains a connection/integration setting.
Input selection does not grant equipment-control permission. Saved history and
state namespaces are not renamed or merged when validating configuration.

## Keep the private file small

Garage manual control can be enabled with this sparse installation override:

```json
{"garage":{"enabled":true}}
```

It inherits public adapter topics and the Away preset. Sender MQTT topics default to `heatpump/garage/sender/state` and
`heatpump/garage/sender/command`. Configure the sender with that prefix, or set
`garage.sender.stateTopic` and `commandTopic` to its actual topics. Review and
set installation approval and protection parameters under `garage.protection`,
then use **Apply reviewed configuration** in **Data & settings** or restart. The
**Garage → Freeze protection → Pipe model & settings** section is read-only: it
compares the loaded configuration with actual sender readback. Configured approval
is not evidence that the sender accepted it or that protection is available.
See [Garage heating](garage.md).

The current Garage configuration contains manual-control enablement, the
Away preset, temperature evidence freshness, door visualization timing, local
protection parameters and the pump/sender connections. `maxSensorAgeMs` limits
displayed air-temperature evidence; source-specific deadlines can expire it
sooner. Each connection's
`maxAgeMs` limits its own reported status. `adapter.electricalSource` selects
native counter or power evidence for qualified Garage electricity intervals;
`none` disables interval derivation while native telemetry remains diagnostic.
There are no configured Normal targets, learned building coefficients or
economic scheduling settings for Garage. Those retired fields are rejected.

`garage.door_travel_seconds` is the full opening and closing time used for both
doors' linear visual movement. Its shared default is 18 seconds; accepted values
are 1–300 seconds, including fractions. For example,
`{"garage":{"door_travel_seconds":20}}` overrides the shared duration without
changing the equipment inventory. Use **Apply reviewed configuration** after
editing it. This is a visualization assumption, not measured door position or
confirmation that a command completed. It does not change door commands,
timeouts or recorded contact states.

Only write the leaves you need to change. Leave default topics, timing values,
equipment lists and empty credential placeholders out of the private file.
Keep any explicit value you intend to pin even if it currently equals a shared
default. Removing such a value lets future shared defaults take effect.

Objects merge recursively; arrays replace the complete array. In particular,
`equipment.devices` is a complete inventory when overridden, not a patch to one
device. Prefer the public inventory for common equipment definitions. In Home
Assistant's Configuration YAML editor, every equipment entry needs the schema's
object/list containers: use `mqtt: {}`, `readings: []` and
`temperature_control: {}` when that entry has no corresponding setup. An empty
temperature-control binding does not enable appliance automation. Sparse JSON
imports through ST-MQ fill missing required containers before saving to Supervisor;
when editing Home Assistant's YAML directly, supply those containers yourself.
An empty object does not clear an inherited object. Explicit `false`, zero and
permitted empty strings override defaults. Standalone supports `null` only for optional
fields; Home Assistant rejects `null`. Do not add JSON comments or invented
section headings as fields: the configuration validator rejects unknown keys.

On standalone installations the permanent file is
`$XDG_CONFIG_HOME/st-mq/secrets.json`, normally `~/.config/st-mq/secrets.json`;
`STMQ_CONFIG` can select another file. Start or **Apply reviewed configuration** rereads
and merges it without expanding or rewriting it. Removing an override restores
the shared default on the next application. Keep the directory at mode `0700`
and the file at `0600`.

In Home Assistant, select the installed `st-mq` app under **Settings → Apps** and
save options on its **Configuration** tab, then use **Check & review configuration**
and **Apply reviewed configuration**
in ST-MQ. The English form labels/descriptions come from `translations/en.yaml`;
the YAML editor uses the exact option keys in `config.json.schema`. These files
are still supported by the current Home Assistant app format.
An uploaded private file merges into those saved options and is removed after
successful import and application. Omitting a key from a later import preserves
its saved value, including an existing `!secret` reference. Supervisor resolves
those references for runtime use while the saved options retain them. An import
must use actual values; an explicit value replaces that field's saved reference.
See [Home Assistant setup](../DOCS.md) for import paths and
[standalone startup](startup.md) for environment overrides.

### Copying Ubuntu configuration to HA for pair mode

The HA Configuration form describes the fields below. In ST-MQ's
**Data & settings → Connections & configuration → Configuration**, expand
**Copying Ubuntu configuration to HA for pair mode?** for the same checklist.
This guidance is available before enabling pair mode and does not rewrite
configuration. Review the destination settings before importing the file.

| Field | Review for Home Assistant |
| --- | --- |
| `mqtt.address`, `mqtt.user`, `mqtt.pw` | Use `mqtt://core-mosquitto` for HA's Mosquitto app and credentials accepted by that broker. Each controller uses its own local primary broker; devices use the shared VIP. |
| `mqtt.ha.address`, `mqtt.ha.user`, `mqtt.ha.pw` | When primary already uses HA Mosquitto, explicitly set all three to `""` to share the primary connection. Ubuntu may need a separate HA connection; see [MQTT routing](#primary-mqtt-and-ha-hosted-integrations). |
| `pair.peer_url` | Point to Ubuntu's fixed HTTP address and peer port, normally `1244`. The copied Ubuntu value points the other way. Do not use HA's own address or the VIP. |
| `pair.listen_host` | Use `"0.0.0.0"` or HA's own fixed address for a specific local binding. Do not retain an Ubuntu-specific address. |
| `pair.vip_interface` | Use HA's actual LAN interface name. It may differ from Ubuntu's; the helper does not discover it. |
| `pair.vip_socket` | Set `""` to use HA's bundled helper. Do not import Ubuntu's `/run/st-mq-vip/socket`. |
| `pair.directory`, `pair.snapshot_directory` and other explicit local paths | Preserve HA's existing storage locations and review any copied file paths. For a new installation, empty pair paths select HA defaults. Changing established storage can select different authority or history. |

Keep `controller.topology: "pair"`, the intended live input, shared pair ID,
private pairing token, VIP address/prefix and integration identities consistent
on both computers. Pair roles are saved runtime state; there is no `pair.role`
setting. Copying configuration never promotes a computer. Pair settings require
a restart; use the [pair setup and handover instructions](pairing.md).

Normal imports merge recursively: omitting `mqtt.ha`, importing `"ha": {}`,
or omitting `pair.vip_socket` preserves the corresponding saved values. Use
explicit empty strings to clear those fields; do not use JSON comments or
`null`. Clear all three `mqtt.ha` fields together, because credentials without
an address are invalid. Recovery's explicit **Replace saved settings** option
has different semantics: omitted settings use current defaults. Include HA's
existing local paths and every installation setting you intend to preserve
when making that replacement.

### Schema and default changes in Home Assistant

[Development deployment](ha-deployment.md) refreshes Supervisor's schema and
shared defaults to the deployed commit while preserving saved installation
overrides and leaving the app stopped. Schema/defaults, saved overrides and
effective settings are separate: a changed default affects only fields without
a saved override. Deployment does not require re-uploading existing credentials.

| Change | Result when loading the new configuration |
| --- | --- |
| New field with a default, absent from saved settings | The current default supplies its value. |
| Changed default for a field with a saved override | The saved override remains authoritative. |
| Optional field absent from both defaults and saved settings | The documented unset behavior applies. |
| Saved field has been removed from the schema | Application validation fails and configuration recovery is required; saved settings are not automatically deleted or translated. |
| Required setting remains missing or a value is malformed | Validation fails. If Supervisor prevents the container from starting, correct the app's settings in Home Assistant's Configuration editor first. |

Supervisor's schema must match the application before correcting saved options.
A metadata mismatch is a deployment problem: deleting valid settings or repeatedly
uploading a private file does not repair it.

## Configuration recovery

If startup cannot load valid configuration, the application serves only a
configuration recovery screen. It does not open the recording database, connect
to equipment or start control. The screen explains the failure, identifies the
configuration source and lets you check corrected settings before restarting.
Database and other runtime failures are not configuration recovery cases.
A Home Assistant Supervisor that does not answer yet, as after a power cut, is
retried for up to two minutes before recovery opens.

In Home Assistant, start the app explicitly after deployment and open
the installed `st-mq` app's **Open Web UI** action. Recovery accepts only Home
Assistant ingress; direct access stays closed. Unknown removed fields normally permit the container
to start into application recovery. If Supervisor rejects missing required
settings or malformed values before starting the container, correct those in
Home Assistant's Configuration editor first; the recovery page cannot run until
the container starts. For incompatible saved settings, use either route:

- Correct the app's saved options in Home Assistant's Configuration editor. Remove
  the retired field or supply the missing setting, save, then check the corrected
  configuration in the recovery page and restart explicitly.
- Copy a current `secrets.json` to the upload path shown by the screen and select
  **Replace saved settings from the uploaded file**. Include every installation
  setting and credential you want to keep. Choose **Check & review configuration**,
  review the full replacement, then **Save reviewed configuration** and restart
  explicitly. The application privately backs up the previous saved options
  before replacement. Only the uploaded overrides are retained; omitted settings
  use current public defaults, including empty connection/credential defaults.

A normal import still merges and cannot remove an omitted incompatible field.
Uploading or checking a file does not save a replacement. A failed check leaves
saved settings unchanged and keeps recovery available.

On standalone Linux, recovery listens only on `127.0.0.1`, using a valid
`STMQ_PORT` or port `1234`. The startup log identifies a temporary private access-key
file, readable only by the account running the application. Read that file locally
and enter its key in the recovery page. The key changes for each process; do not
share it or include it in diagnostic output. For a remote machine, use an SSH
tunnel as described in [standalone startup](startup.md#configuration-recovery).
Correct the permanent file at the path displayed by the screen. Environment
errors require correcting the launch environment and restarting.

Checking and reviewing do not authorize equipment control. Saving a reviewed
Home Assistant replacement also leaves the application in recovery; restart it
explicitly after the configuration is ready. Failed imports remain available for
correction. Recovery does not translate retired settings, migrate or reset a
database, or remove existing equipment restoration obligations.

## Check and review before applying

In **Data & settings → Connections & configuration → Configuration**, admins
choose **Check & review configuration** after saving their changes. This reads
the same source and runs the same configuration checks as application, without
saving imports, reconnecting providers or sending device commands. Errors leave
the loaded configuration in place. Correct the source and check again.

The review compares changed fields with the loaded configuration and shows
current/proposed values. Credentials, coordinates, account/device identifiers,
connection addresses, topics and free text remain hidden, including in the API
response. Engineering values and supported choices remain readable. Environment
overrides still take precedence; `effective` rows show the resulting runtime
values when they differ from the source. Restart-only changes are listed and disable
application of the entire review.

Choose **Apply reviewed configuration** to continue or **Cancel** to discard the
review. An unchanged configuration can still be applied to reconnect providers
and retry configured setup. Applying rechecks the source and loaded configuration; a changed or
expired review must be repeated. Reviews expire after five minutes and are held
only in memory. This prevents applying changes made after review. Family access
cannot see or request a review or apply settings. Read-only instances cannot use
this workflow. Existing equipment restoration and authority checks still apply.

The admin API uses `POST /api/settings/preview` with `{}`, then
`POST /api/settings/reload` with the returned `{"reviewId":"…"}`. The reload
endpoint rejects an empty request or an unreviewed configuration.

## Applying changes and restarting

**Check & review configuration** reports whether the proposed settings can be
applied while running. Heating strategy, comfort and learning settings,
electricity rates, recording policy and direct-access passwords can be applied
without restarting. With live input this includes provider connections,
location, sensor topics, polling intervals, H66 selection and its verification
file. Existing environment overrides continue to take precedence.

Input mode, topology and role, pair and mirror settings, web listeners,
data/database locations and process environment need a restart. A review
containing a restart-only change cannot be partly applied.
Finish equipment tests first. Owned temporary settings must be restored before
reconnecting; unresolved restoration blocks the change until equipment is
available. An active heating cycle ends, while Away/Pause intent and learning
history remain. Password changes take effect immediately; direct-access tabs
may need the new password. Home Assistant ingress continues to use HA login.

## Admin and family web access

`controller.web_token` is the admin password for direct access.
`controller.web_family_token` is an optional family password, empty by default.
Set both in the existing private configuration or saved app options; family
access requires a nonempty admin password and the two must differ. On network
listeners each configured password must have at least 24 characters. Environment
variables `STMQ_API_TOKEN` and `STMQ_FAMILY_API_TOKEN` override their respective
fields, including explicit empty values.

Choose **Apply reviewed configuration** as admin to rotate or clear passwords without
restarting. Clearing the family password disables family login; clearing both
withholds authenticated network access; standalone bootstrap remains local and
Home Assistant bootstrap continues through ingress.
An enabled LAN HTTP backup requires network credentials. To clear its admin
password, disable that listener and restart with the new settings.
Every accepted Home Assistant ingress session has
full ST-MQ admin access, independently of these passwords or the Home Assistant
user's administrator flag. The administrator-only sidebar entry controls
visibility, not ingress authorization. The family role applies only to direct
access with the family password; see [Home Assistant access details](../DOCS.md#home-assistant-files-and-permissions).

Family can browse the operational dashboard and calculate read-only heating-plan
comparisons. Family can record firewood, remove entries within 15 minutes, and
use DHWR, Away/Pause, manual heating, Home Automatic/Paused, Garage Normal/Away,
garage doors and everyday EV controls. These include viewing and refreshing **One extra day**
comparisons, allowing one extra day and canceling an active allowance. Every other
write, export and download requires admin. These permissions do not change
equipment authority, restoration or freeze protection. The role is not configurable. Native pump
parameters, equipment tests, heating-plan one-cycle approvals, pairing,
configuration, integration setup and electrical limits remain admin-only.

Standalone loopback recovery permits an empty admin password when family access
is disabled. Home Assistant recovery requires application credentials; ingress
provides initial bootstrap. Network HTTPS and the explicit LAN HTTP
backup require the passwords described above. **Data & settings → Connections & configuration → Web access**
owns HTTPS setup, certificates and helper update policy; it downloads the private
Tailscale helper only after administrator setup. The `web` section owns listener
wiring and the explicit HTTP opt-in, independently of those installation choices.
`web.https_directory` optionally selects private HTTPS state without relocating
controller data or the database. Empty uses persistent `/data/st-mq/https` on
Home Assistant; standalone uses an external installation-specific state path.
See [secure web access](https.md) for DNS, backup, pairing and recovery instructions.
Credentials are concealed in API responses. Ordinary direct-access sign-in keeps
the entered password in session storage for that tab. On HTTPS, the optional,
initially unchecked **Keep me signed in for 360 days** choice instead uses a
protected browser cookie containing a random token. Only its hash, credential
binding, role and original timestamps enter committed, replicated application
state. Its fixed expiry is 360 days after successful password sign-in; activity,
restart and paired handover never renew it. The server enforces that same expiry.
HTTP access cannot issue or authenticate this cookie, including through forwarded
HTTPS headers. The choice is hidden on HTTP and Home Assistant ingress.
**Log out** revokes that remembered login and clears the cookie;
it returns to the password prompt without stopping requested operations. Changing
the corresponding password invalidates its remembered logins. Admins on HTTPS
may choose **Sign out remembered browsers** to revoke all remembered logins,
including their own. Browser data removal can require an earlier sign-in.
Remembered access on a slave uses the master over the authenticated,
encrypted pair channel; an unavailable peer does not authorize from stale copied
state. Ordinary password access remains available to diagnose the slave. Token
creation and revocation use the active writer and existing database journal.
For ingress, use Home Assistant to log out.

## Recording budget and database exports

`recording.full_verification_interval_hours` configures optional background full
database checks. The shared default is `0` (disabled); a positive interval up to
8760 hours schedules a check after startup and after the previous check finishes.
**Recording details → History tools → Check database** starts the same check manually. It pins a
read-only SQLite transaction and checks database integrity, the retained transaction
chain and all current application contents in a separate worker. Compacted
transactions are no longer available to recheck; their removal does not exclude
older retained records from the content check. Recording continues. Results identify
the checked transaction; later changes are outside that result. A full check reads
all history and may temporarily retain WAL pages while it runs, so its I/O and
duration grow with database size. It is independent of routine replication and
does not repair or replace any database.

Pairing offers **Full history check** for handover and promotion. History recovery
offers **Also verify full snapshot**. Both menus default to **Standard checks**.
Recovery sources with different histories are checked individually. Comparing full
contents is permitted only when both read snapshots
have the same database identity, transaction sequence and commit hash; different
heads require catch-up before comparison. Full database exports remain available
independently of these checks.

`recording.annual_budget_gb` defaults to 10 decimal GB per year for estimated
adaptive measurement additions. Exact records, learning history, imports and
SQLite overhead are additional; this is neither a whole-database cap nor a
retention limit. **Recording details → Storage & growth** separates current
size, adaptive and total growth projections, retained adaptive history and
prospective adaptive additions. The upper Recording, Storage health, Storage & growth and Backups
folds open their own dated evidence. The on-demand inventory supplies the
retained adaptive estimate without repeating storage figures in the data folds. See
[recording and storage](recording.md#recording-optimizer-and-storage) for the
measurement basis and limits. Low disk space never authorizes automatic deletion.

### Database backup folder

`recording.backup_directory` owns the local managed-database backup root. Its shared
empty default selects `<database directory>/backups`; Home Assistant therefore uses
`/config/st-mq/backups`, a persistent app-configuration mount included in app backups.
In **Recording details → Backups**, **Folder** shows the host-accessible location
using the same Advanced SSH & Web Terminal mapping as Configuration. For this
default it is `/addon_configs/<app slug>/st-mq/backups`; the official Terminal &
SSH app uses `/app_configs/<app slug>/st-mq/backups`. **Inside app** remains
`/config/st-mq/backups`. The app slug is discovered, never hardcoded. If that
mapping is unavailable, or a custom directory lies outside the known `/config`
mount, the host location is marked unavailable and the actual inside-app path
remains visible. Standalone Linux shows the configured filesystem folder directly.
Manual **Save local copy**, complete reset archive bundles under `reset-archives`,
and the immutable paired export repository under `pair-exports` use that root.
Only pinned protected exports are listed as retained backups; routine replication
exports and pending master/slave transfer pins keep their owning protocol lifetime.
Browser downloads, inactive working
WAL databases and private configuration backups retain their separate owners.

Merge an override such as
`"recording": { "backup_directory": "/invented/persistent/database-copies" }`
into configuration, review it and restart to apply the new location. Accepted values
are the empty default, an absolute path, `"~"`, or a path beginning with `"~/"`.
Other relative paths and `~user` are rejected. The server account needs write access.
The empty default follows the configured database directory, never a rotating
replica snapshot or a service account's container home. A home-relative override
inside a container is not automatically a persistent mount; `/share/st-mq/backups`
is another Home Assistant choice if Share is backed up separately.

The retired `recording.export_directory` is rejected, without translation.
Existing backups, reset bundles and protocol exports are never relocated. Select
supported external files explicitly for history review. An unfinished reset or
protected preservation operation must resolve its captured paths; changing the
root does not authorize bypassing those obligations.

**Recording details → Backups** lists copies with their purpose, size, snapshot or
file-modification date and dated verification evidence. **Verify** rechecks a selected
file in the bounded full-verification queue; **Download** transfers it to the browser;
**Review history** opens source assessment before recovery. **Export database**
inside this fold offers **Save local copy** and **Download database**. Neither the
folder setting nor this inventory schedules backups or deletes retained history.
A listed file or browser transfer is not proof of a tested independent backup.
See [database exports](recording.md#single-file-database-export).

## Heating automation and manual controls

The [Heating plan explorer](heating-plan-explorer.md) compares hypothetical
settings without editing these defaults. Its admin-only one-cycle action stores
an expiring, equipment-bound approval for the reviewed opportunity. Explicit
temporary preferences are restored to configured behavior when their scope ends;
equipment protection and outstanding restoration duties remain active. Family
access permits simulation but cannot approve or cancel this one-cycle scope.

Home has a durable **Automatic / Paused** choice, bound to the equipment
identity and initially Pause without an end time. An optional resume time
returns to Automatic; clearing the time keeps Pause. Normal/Reduced manual
choices follow the pause duration, while Preheat always ends at its lease
deadline. Garage instead has persistent manual Normal/Away selections with no
expiry. Configuration owns its Away preset; the normal target is an explicit
device-bound choice. The heat-pump controller retains the requested target and
regulates locally. Changing a Garage mode does not replay native power/mode
edits.

The environment is Live, Simulation or History viewer. Read-only views cannot
change controls. Home automation, charging and Caravan power permissions remain
independent. `POST /api/automation` accepts Home only; Garage mode controls use
`POST /api/garage/heating`. Garage enablement and sender wiring are installation
configuration; fresh adapter evidence is still needed to send a request.

**Garage → Freeze protection**, below **Normal temperature**, displays the live
rear/front readings and explains protection behavior. Its **Pipe model & settings**
compares configured and reported parameters and explains the pipe calculation,
including its fixed safety factor of 2. That factor is a model assumption, not a
configurable or independently reported parameter. The live fold links to
**Connections & configuration → Garage freeze protection**, below **Home floor
preheating**, for installation and setup; that section links back to Garage.
Installation approval, margin, pipe geometry and heat transfer come only from
`garage.protection`;
there is no dashboard override or settings-write endpoint. With Garage enabled
and local write authority, the controller applies loaded configuration through
the sender's fresh MQTT command route. Confirmation requires matching device
readback. Network loss does not expire the sender's protection or the
heat-pump controller's selected target. The BLU H&T test source has no
two-probe protection. See [Garage heating](garage.md).

## Home floor controller

`controller.floor_preheat` configures the device identity, commissioning,
pooled enablement and bounded lease timings. Keep `device_mac` in private
configuration; the current board profile uses fixed MQTT lease topics on the
shared broker. The public flags remain disabled and uncommissioned. An identity
permits observation; commissioned wiring and fresh GPIO feedback are required
for individual timed controls, with `enabled` additionally permitting pooled
Home preheat. Neither a configuration flag nor GPIO readback proves valve movement
or water flow.

**Home → Sensors & equipment** provides administrator controls for each circuit.
A manual treatment lasts at most 15 minutes; adding a circuit preserves the
existing board deadline. Those commands never rewrite configuration or raise
ROOM. Current readiness, output feedback and release obligations stay in Home.
**Home floor preheating** in Connections & configuration describes the hardware,
installation and separate firmware repository, with a link back to Home. See the
[floor contract](floor-preheat.md) for ownership, restoration and commissioning.

## Charging defaults and dashboard overrides

`easee.local_ocpp.server_url` is an optional connection override. When omitted or
empty, standalone setup detects the computer's LAN IPv4 address and uses
`ws://<detected address>:<local_ocpp.port>/ocpp` (port 9001 by default). A specific
usable local IPv4 listener host takes precedence over default-route selection.
Detection runs on startup and **Apply reviewed configuration**; it does not rewrite the
configuration file. Supply `server_url` explicitly if detection is ambiguous or
the charger needs a different reachable address or proxy. Paired operation uses
the shared virtual IP; an explicit URL must exactly match that shared endpoint.
The live **Local OCPP connection** under **Data & settings → Connections & configuration → Charging → Charger 1 · Connection & capabilities** shows the
effective base URL and its source. See [Easee endpoint setup](charging/integrations/easee.md#endpoint-and-pairing) for
detection limits, stable addressing and proxy requirements.

`charging.defaults` supplies both charging points whenever the vehicle is
unidentified: `readyBy: "06:00"`, `manualSoc: 20`, `minimumSoc: 80`, and
`capacityKwh: 74`. `charging.vehicles.bmw.defaults` and
`charging.vehicles.tesla.defaults` override only the leaves supplied for the
identified vehicle. Their public capacity defaults are 74 kWh and 57 kWh;
other values inherit the shared defaults. Capacity and starting charge are
planning assumptions when no applicable live reading exists.

Automatic charging and shared charger priority are persistent dashboard
choices. Automatic charging starts ON for both chargers and priority starts
Balanced when charging state is first initialized, including a fresh database.
Existing charging state in any input environment prevents this initial ON default.
They survive restart and unplugging for the same equipment; a saved OFF remains
OFF. Missing controls within existing state and changed equipment identity default
to OFF, and unreadable or invalid state is rejected. These are not
configuration fields. Charger 2's configured `enabled` field controls its
physical integration and does not grant scheduling or commissioning permission.

`charging.chargers.charger2.limiterEnabled` defaults to `true`: current follows
property load and shared charger priority during ordinary charging and Charge
now, independently of Automatic scheduling. An explicit `false` opts into basic
native-current start/stop. With current adjustment enabled, a current setting
carried into a new physical connection does not become a permanent cap. A later
external current choice lasts for that connection or until **Use automatic**;
the scheduling switch does not clear it. Configure `maximumCurrentA` (normally
16), per-phase
`mainFuseA` and `marginA`; these are installation settings, not inferred values.
The effective phase budget is `mainFuseA - marginA`. Positive margins leave
headroom; negative margins intentionally increase the budget for user
calibration. `marginA` accepts -200 to 200 A per phase, including decimals, and
each effective phase budget must remain positive. The shared default is 0 A per phase.
Usable load feeds permit 0 or 6–16 A. `fallbackCurrentA`, initially 12 A, applies
when those feeds are unusable and remains subject to known tighter limits. It is
neither a minimum current nor a permanent ceiling on forecast delivery. With
Charger 2 priority, Shelly excludes Charger 1's draw from its available headroom,
and Charger 1's Equalizer must yield.

| Charger 2 setting | Ownership and current default |
| --- | --- |
| `mainFuseA`, `marginA` | Declared fuse ratings and signed calibration margins; effective phase budget is their difference |
| `maxAgeMs` | 15000 ms bound for Shelly command readiness and current native readback; unchanged measurement clocks alone do not expire held values |
| `dwellMs`, `rampA` | 30000 ms and 2 A for current increases and resumption; reductions do not wait for increase dwell |
| `phaseMap` | Recorded phase-energy association; the limiter's conservative common-current calculation needs no Shelly-to-Easee phase map |

The [current-allocation contract](charging/current-allocation.md) owns the exact
headroom calculation, held-feed admission, independent measurement clocks, shared priority and fallback
rules. Equalizer supplies property consumption; its reported allowance and native
budget are not prerequisites for Shelly load balancing. Shelly's allocation does
not chase Charger 1's draw or take over while Equalizer could remove an excess.
Retired `agreementToleranceA`, `additiveCurrentVerified` and `maxSkewMs` fields
are rejected rather than translated. Integration identity,
capability discovery and native setup are described in the
[Shelly guide](charging/integrations/shelly.md#installation-and-capability-readiness).

For example, merge only these intentional choices into your configuration:

```json
{
  "charging": {
    "defaults": { "readyBy": "07:00" },
    "vehicles": { "tesla": { "defaults": { "minimumSoc": 90 } } }
  }
}
```

**Save for this connection** cannot change these defaults. Its scope ends with the
physical connection; restart preserves only the same ongoing session. **Charge
now** releases automatic scheduling for the current connection even with
Automatic charging OFF. It can explicitly supersede the displayed external Stop
and supported native schedule; current ceilings, protection and device readiness
remain binding. **Pause charging** is a durable current-connection dashboard
instruction, not a configuration default. It clears Charge now and preserves
Automatic until explicitly resumed or confirmed unplug ends its scope.
Guided charging inputs are assessment-only assumptions. Battery level,
vehicle target, capacity and schedules entered there never change these defaults,
ordinary session overrides, production planning inputs or vehicle identification.
Verifying a car target that differs from telemetry records an assessment-only
acknowledgement; it never replaces the reported value or the controller's target.

`charging.report_retention_days` controls automatic expiry of completed session
reports: 30 days by default, accepting whole numbers from 1 to 3650. Age is measured
from session end. Active reports and reports explicitly saved in the dashboard
are protected. Saved status belongs to the individual historical report and
survives restart; it does not replace this configuration default. Removing saved
status returns a completed report to this policy and may immediately expire it.

See [charging](charging.md).

Heat-pump parameter edits remain in effect until deliberately changed. Native
readback is authoritative; readable pump settings are not controller defaults.
Garage reads the heat-pump controller’s confirmed real target separately from
native 17°C. Normal/Away selection has no expiry. Local external-temperature
activation needs fresh Bluetooth evidence; sensor failure has an explicit
native 16°C fallback that preserves power. The sender’s independent frost
rescue may select HEAT/ON. Home Heating control actions Normal, Reduced and
Preheat retain their separate temporary behavior. The H66 assumptions
`compressor_integral_a1`, `aux_integral_a2`, `compressor_hysteresis_c`,
`aux_hysteresis_c` and `a2_basis` remain in configuration because the
integration cannot read those settings. Caravan dehumidifier Automatic power
and its OFF/ON thresholds are durable application choices bound to the
configured appliance and Shelly BLU connection. Their initial values are
enabled, 1°C OFF and 2°C ON; configuration owns only the sensor/actuator
wiring. Disabling Automatic power exposes manual native power without
disabling the independent native On/Off power test. The last
[target humidity](caravan-dehumidifier.md#saved-target-humidity) selected in ST-MQ
is another durable choice; it has no configured default. Dehumidifier state
recording requires the Caravan meter to show a corresponding rise and fall;
humidity is not required. The test temporarily owns native power and durably
restores its previous setting before ordinary control resumes. A failed or
inconclusive check keeps recording paused until the next appliance or meter
connection is tested. The existing enabled `caravan` device in the same area
supplies the power evidence; the test adds no configuration threshold
defaults. Native heat-pump and dehumidifier controls directly change the
device's settings; local charger setup explicitly configures the device
connection. Those actions are labeled separately and do not change controller
configuration defaults.

## Heating strategies and limits

Home `controller.savings_strategy` selects Gentle, Balanced or More savings;
More savings is the default. Each admitted cycle is valued by its conservative
saving minus its temperature deviation and duration penalties. These choices retain
at least 60%, 80% or 100% of the best positive net value, respectively. Among those
choices, the planner prefers the lowest temperature deviation penalty, then the
shortest combined preheat and reduction duration. Strategy never changes monetary settings. These are
decision rules, not annual savings predictions.
Optional nonnegative overrides make each monetary policy explicit:
`controller.minimum_home_benefit_cents`,
`controller.home_discomfort_cents_per_degree_squared_hour`,
`controller.cycle_start_cost_cents`, `controller.cycle_hour_cost_cents` and
`controller.economic_uncertainty_floor_cents`. The shared default temperature
deviation penalty is **5 c/°C²h**: deeper and longer deviation from the normal
reference costs progressively more, so a cycle uses the permitted drop only where
the saving still outweighs it. The shared default minimum saving is **5 c**: in
recorded-weather comparisons, cycles expected to earn only a few cents lost money
about as often as not, and could leave the house too cool for a better one soon
after. Omitted values use a zero minimum saving, temperature
deviation penalty, cycle start and duration penalties, and configured minimum
uncertainty deduction, independently of strategy. Zero removes the
corresponding penalty or configured minimum deduction; it does not
remove configured temperature bounds, physical stress cases or restoration.
These are preferences and engineering margins, not measured electricity charges.
The duration penalty counts extra preheat and reduction hours; recovery
electricity remains included in full-cycle energy cost. The uncertainty setting
is a minimum deduction from nominal savings: the greater of this setting and the
paired physical-stress deduction applies, rather than adding the setting twice.
The manual planner can override them for one explicitly reviewed cycle, including
a negative minimum benefit when deliberately accepting estimated extra cost.
Its separate Learning trials box inherits automatic trial permission, the
per-cycle limit and the captured remaining daily allowance. Changing trial
permission or learning priority grants no extra allowance; only an explicit
budget change supplies a separate reviewed one-cycle allowance. These edits do
not change saved automatic settings.
Home's Heating strategy & comfort panel explains the effective policy and independent limits.
Shared reduction ceilings default to 8 hours occupied and 24 hours away; explicit
installation overrides retain their values. These are maxima, not requested
durations. Without fresh heat-pump settings, or when changing them is disabled, an additional default ceiling of 0.5 hours
applies; the shorter of this ceiling and the occupied or away ceiling governs.
Garage has no savings strategy or economic temperature changes.

`controller.learning_trials` enables bounded learning experiments.
`controller.learning_trial_target_per_day` sets a hard limit of 1–4 automatic trial attempts
(default 4), using Finnish calendar days. At cheap prices, informative admitted trials can take priority within the
allowance, including foregone estimated economic benefit. At higher prices,
profitable operation takes priority. `controller.learning_priority_price_cents`
(default 15 cents/kWh all-in) controls this priority, not experiment eligibility. Current evidence, comfort,
equipment readiness, forecast coverage and completed recovery still govern each
attempt. Trial duration follows recorded space-heating cycles and forecast demand
within the configured reduction ceiling; increasing the ceiling does not force
a longer trial. Interrupted attempts count toward the limit, and incomplete validation never bypasses it. Another automatic trial requires one continuous hour of observed Normal operation after the preceding Home cycle completes; recovery does not count. An explicitly edited reviewed one-cycle budget remains separate from automatic trial pacing.

`controller.trial_budget_cents_per_day` and `controller.max_trial_cost_cents`
bound screened incremental exposure, not total electricity used during recovery
or predicted spending. Shared defaults are 300 cents/day and 150 cents/trial;
these are exposure allowances, not guaranteed bill limits. Adjust them in either
direction through installation
overrides through the normal configuration workflow. Changing these planning
preferences does not change equipment assumptions or reset the learned reference.

For example, a sparse installation override for that allowance is:

```json
{
  "controller": {
    "learning_trials": true,
    "learning_trial_target_per_day": 2,
    "trial_budget_cents_per_day": 300,
    "max_trial_cost_cents": 150
  }
}
```

`controller.dhw_price_hold` (default `true`) lets automatic Home control apply
the existing reduced DHW thresholds outside the hot-water hours of 05:45–19:45,
and within them while a cheaper published period follows within 12 hours.
Threshold values are unchanged; see
[timed hot water](learning-and-control.md#timed-hot-water).

Home's shared `controller.max_drop_c` and `controller.max_rise_c` apply to the
configured indoor average around its single learned normal-temperature reference.
The strategy changes selection within these bounds; it never widens them.
Individual rooms have no separate reference or comfort limit. The thermal model,
reference learner and planner use the same fixed weights. These configured
allowances determine control policy, independently of thermal-model learning.

The retired numeric fields `controller.savings_aggressiveness` and
`garage.aggressiveness`, and the ineffective `garage.frontRequired` flag, are
rejected. There are no aliases or automatic conversions. Both Garage protection
locations have always been required by the current protection algorithm.
Remove retired configuration fields from the installation's settings, then check
and review the corrected source. A configuration error alone does not require a
database reset. Independently incompatible saved database state needs an intact
current-format backup or a deliberate fresh database. Loading or applying
configuration never translates retired settings or resets a database.

## Log detail

`controller.log_level` selects `info` (default) or `debug` for application runtime
output on HA and Linux. Debug includes bounded OCPP startup phases. This changes
output detail, not recording, control permission or retained event/report history.
See [runtime logs](startup.md#runtime-logs) for timestamps, repeated-failure
summaries and the Linux environment override.

## Topology and role

Use one `controller.topology` choice. Both computers in a mirror or pair use the
same topology. Only mirror mode has a configured master/slave role, `mirror.role`.

| Topology | Role ownership | Settings read and behavior |
| --- | --- | --- |
| `standalone` (default) | Local runtime is master; no role setting | Local controller/provider settings; no synchronization. The UI shows **Standalone**. |
| `mirror` | `mirror.role: "master"` (default) | Local controller settings and `mirror` SSH destination/transfer settings; controls locally and sends snapshots. **Mirror · Master**. |
| `mirror` | `mirror.role: "slave"` | `mirror.directory` and `mirror.stale_seconds`; displays verified snapshots without device connections or control. Outgoing SSH settings are unnecessary. **Mirror · Slave**. |
| `pair` | Saved pair authority; fresh empty installations start as slaves | Local future-controller settings and `pair` connection, storage and virtual-IP settings; explicit promotion establishes the first master. **Pair · Master** or **Pair · Slave** reflects the actual runtime role. |

`STMQ_TOPOLOGY` overrides topology. `STMQ_MIRROR_ROLE` overrides `mirror.role`.
Pair and standalone topologies have no configured role. Master authority alone
does not enable automatic control: each feature has its own dashboard permission.
`controller.mode` and `STMQ_MODE` are retired and rejected, including during
Home Assistant bootstrap; remove them from private configuration before startup.

[Mirror mode](replication.md) uses SSH and fixed local roles. [Pair mode](pairing.md)
uses the encrypted HTTP peer protocol and manual role changes. Fresh pair installations without local history
start as slaves; after setup, manually promote exactly one computer to establish
the first master. Existing unclassified local history starts protected.
Persisted authority survives handover and restart. Handover
and promotion write pair state, never the configuration file. Copied database
contents cannot grant authority or replace local credentials.

The sections are `mirror` and `pair`, with no `enabled` fields. Pair owns
`pair.snapshot_directory` and `pair.stale_seconds`; it does not read the mirror
section. Connection environment settings use `STMQ_MIRROR_*` and `STMQ_PAIR_*`.
The former `replication`/`pairing` sections, `controller.role`, any `pair.role`,
`primary`/`replica` role values, `STMQ_ROLE`, `STMQ_REPLICATION_*`,
`STMQ_REPLICA_*` and `STMQ_PAIR_ENABLED` are rejected with actionable errors.
There are no aliases or automatic configuration/state conversions. Incompatible
saved state is reported before mutation; it is not silently reset, overwritten
or migrated. This includes saved pair authority and standalone controller
identity. Follow the reported guidance for a deliberate new setup with a fresh
state directory; preserve the rejected files.

## Electricity rates and historical interpretation

All monetary options under `electricity` are **c/kWh excluding VAT**. VAT is entered
as a percentage and applied once to spot, margin, tax and transfer. These are
application defaults, not a statement of current taxes or an installation's
electricity contract. Verify the rates and their effective dates for the installation:

| Option | Excluding VAT | Including 25.5% VAT |
| --- | ---: | ---: |
| `margin_ct_per_kwh_ex_vat` | 0.33 | 0.41415 |
| `tax_ct_per_kwh_ex_vat` | 2.325 | 2.917875 |
| `day_transfer_ct_per_kwh_ex_vat` | 2.66 | 3.3383 |
| `night_transfer_ct_per_kwh_ex_vat` | 1.56 | 1.9578 |
| `winter_day_transfer_ct_per_kwh_ex_vat` | 3.32 | 4.1666 |
| `other_transfer_ct_per_kwh_ex_vat` | 1.65 | 2.07075 |

The numeric VAT-exclusive defaults are in `config.json`. `vat_percent` defaults
to `25.5`; `transfer_tariff` defaults to `day-night`. Daytime is 07:00–22:00 Finnish time. Seasonal winter daytime is
November–March, Monday–Saturday 07:00–22:00; Sundays and all other times use the
lower seasonal rate. Seasonal is available but is not activated automatically.

The optional `electricity.effective_date` is a Finnish calendar date. First-use
rates begin today if no date is supplied; subsequent changes begin when loaded.
Changed rates whose date has already passed also begin when loaded: saved prices
and costs are never rewritten, so earlier days keep the previous rates. The
configuration review says so before applying, and the event log records it once.
A date left in the options after its rates started has no further effect. Use the
same `electricity` options on both computers of a pair; otherwise each handover
starts a new period with the new master's own rates.
Rates, transfer amounts and VAT are saved per period with an explicit tax basis
so future changes preserve historical calculations. Missing tax basis is not
interpreted as an older native representation. Explicit dated VAT-inclusive
tariff facts remain valid. Unstarted scheduled changes can be revised in options.
For chart history and timing comparisons, missing historical contract periods
use the nearest known rates while preserving historical spot prices. If only
today's rates are known, those rates apply to earlier readings. The historical
local time determines the day/night or seasonal transfer rate. These price
assumptions are labelled in the interface; known dated rates remain unchanged.
Simulation prices remain labelled synthetic and independent of the household
contract.

### Optional electricity-price forecast

`electricity.forecast_enabled` defaults to `true` and fetches hourly predictions
for the Finnish market in a private, non-commercial installation, for up to
48 hours from the current request. Set it to `false` to disable the feed; apply
the reviewed configuration or restart. Acquisition and the forward price chart
work independently of plugged-in vehicles. Normal and extra-day charging plans
both use fresh forecasts alongside published prices, with the same all-in tariff
and a separate [uncertainty allowance](electricity-forecast.md). Published prices
take precedence. The setting does not change heating inputs, historical prices, recorded costs,
ready-by deadlines or charging permissions.
See [forecast acquisition, provider conditions and storage boundaries](electricity-forecast.md).

## Primary MQTT and HA-hosted integrations

`mqtt.address`, `mqtt.user` and `mqtt.pw` own the primary broker connection.
One optional `mqtt.ha` object supplies a separate Home Assistant broker. It has
its own `address`, `user` and `pw`; credentials never inherit from primary.
Leave it absent or empty to use primary for every integration. Supplying
credentials without an address is invalid. Broker addresses cannot contain
credentials; keep those in the separate private fields.

When `mqtt.ha.address` is configured, these integrations use it automatically:

| Integration | Routing basis |
| --- | --- |
| TeslaMate | TeslaMate integration |
| BMW CarData | BMW CarData vehicle provider |
| Garage doors | Garage door contacts and controls published by Home Assistant |

Reports, availability, read-only queries, commands and replies use the same
selected connection. There are no per-device broker selectors and no guesses
from a device's display name or topic. Other equipment and generic vehicle MQTT
feeds remain on primary, including native Meross doors, the Caravan dehumidifier,
H66, direct Shelly devices, the Garage pump adapter and probe sender. The optional
HA garage-air publisher is not part of these HA-hosted integrations; the default
garage temperature source is direct Shelly MQTT.

A configured HA connection that is offline never falls back to primary. Its
integrations become unavailable while independent primary equipment continues
under its own evidence and protection rules. Neither reconnection nor retained
messages renew measurement clocks or grant new control authority. Commands are
not queued for later execution through an unavailable broker.

For an Ubuntu master alongside Home Assistant, this invented sparse override
keeps primary local and routes the HA-hosted groups to HA's fixed address:

```json
{
  "mqtt": {
    "address": "mqtt://127.0.0.1",
    "ha": {
      "address": "mqtt://ha-broker.example.invalid:1885",
      "user": "example-ha-mqtt-user",
      "pw": "replace-with-private-ha-mqtt-password"
    }
  }
}
```

On HA, keep primary `mqtt://core-mosquitto` and leave `mqtt.ha` empty. All
integrations then share one connection. HA apps and Core keep their fixed broker
connection during handover; independent devices use the VIP. The broker port
and listener requirements are part of [paired MQTT setup](pairing.md#mqtt-address-management).
The separate HA broker is allowed to be remote; pair mode's local-broker rule
continues to apply to primary. Configuration reviews show these field names but
conceal addresses and credentials.

## Section map

The public `options` and `schema` use the same section order. Settings stay with
the feature that owns them; whitespace separates related groups within the
larger sections without adding another configuration format.

| Sections, in file order | Settings they own |
| --- | --- |
| `controller`, `web`, `garage`, `charging`, `electricity` | Topology, Home operation/heating and web access passwords; independent HTTPS/HTTP listener wiring, private HTTPS storage and LAN resolver; Garage presets, local-protection sender and pump adapter, charger/vehicle sources, permanent charging defaults and report retention, electricity tariffs and optional private Finnish price-forecast acquisition. |
| `geoloc`, `mqtt`, `entsoe`, `easee`, `teslamate` | Location, primary broker access, optional `mqtt.ha` access for HA-hosted vehicle and garage door feeds, and provider connections. `easee.local_ocpp` contains the authenticated local charger listener and explicit authorization tags; see [Easee setup](charging/integrations/easee.md#direct-local-ocpp-telemetry-firmware-344-or-later). |
| `tuya` | Private address, device ID and local key of the [Caravan dehumidifier](caravan-dehumidifier.md#connecting-the-appliance). |
| `equipment` | The current MQTT/Shelly equipment inventory and device mappings. |
| `acquisition`, `recording` | Provider polling/freshness and recording/storage settings. |
| `pair`, `mirror` | Pair peer connection, snapshots, manual handover and recovery; mirror role, SSH connection and snapshots. `controller.topology` selects which is used. |

Equipment mappings use `equipment.devices`. Retired role-based Shelly and
individual MQTT temperature-topic fields are rejected. The heat-pump adapter
belongs to `garage.adapter`; physical Charger 2 belongs to `charging.chargers.charger2`.

## Adding a feature or changing a default

Add a field beside related fields in the owning section and in the matching
schema position. Give a new top-level section a clear owner and place it beside
related sections. Update this map when adding a section. Do not append unrelated
settings at the end of a file or duplicate defaults into private examples.
Before v1.0.0, update field paths and all current callers together when the design changes. Reject retired paths; do not add development configuration migrations.

Feature tests should configure the synthetic devices and integrations their
scenario needs. Tests specifically about public defaults should read the public
manifest. This keeps startup/reconnect tests independent of unrelated equipment
changes while retaining coverage for fresh-installation defaults and sparse
installation overrides. The shared Garage default remains disabled and
unapproved; a separate override test verifies that an owner's explicit choices
work while inheriting public topics and protection parameters.

## Initial Home model

`controller.home_model` supplies the shared starting coefficients. The defaults
are fitted using data from a real installation and adapt to each installation
as new observations arrive. Sparse overrides adjust the initial model in either
direction. The profile accepts
`loss_per_hour`, `hydronic_c_per_kwh`, `solar_c_per_hour_per_kwm2`,
`memory_exchange_per_hour`, `reserve_time_hours`, `internal_c_per_hour`,
`duty_per_degree`, `balance_temperature_c`, `reduction_ratio`, `preheat_ratio` and
`trajectory_error_c`. Values are finite bounded estimates, not observations.
`internal_c_per_hour` is constant background warming in °C/h, default zero;
local fitting does not adjust it. The weather-demand slope and balance point
also remain configured priors. Covered treatment episodes can replace the
initial response ratios, and later checked trajectories can replace the initial
uncertainty base. Home heat model lists these assumptions with their current
model values, units and calculations, alongside the learnable responses.
`calibration_id` names the initial coefficient set. Optional `training_sha256`
and integer `training_samples` must be supplied together when recording private
training provenance. Optional `training_through` is a canonical UTC timestamp
after all observations used to fit or select a supplied profile. Independent
checks use observations after that cutoff; planning and trials remain available
from the initial estimates. Corrections can still revoke an earlier qualification.
These provenance fields do not grant thermal, equipment-response or
advance-forecast validation. Raw training data and installation-specific
provenance belong outside Git. An omitted or empty profile uses the shared
calibrated defaults.

The profile initializes a fresh model and is included in resolved journal
configuration for deterministic reconstruction. Restart resumes saved learning;
changing a configuration profile does not silently overwrite fitted parameters.
Native capability, automation permission, source freshness and restoration remain
independent of the seed. Current observation, source-map and phase assumptions
remain explicit. Initial thermal coefficients do not establish a learned occupied
Normal reference or measured heat-pump COP.
