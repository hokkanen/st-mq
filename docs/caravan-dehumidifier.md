# Caravan dehumidifier

The **electriQ DESD8LW** appears below air and energy readings in
**Garage → Sensors & More equipment → Caravan**. ST-MQ connects to it directly on
the local network and carries its readings and commands over the
[MQTT messages below](#mqtt-contract). No Home Assistant integration or cloud
service takes part in operation. [Connecting the appliance](#connecting-the-appliance)
describes the setup. The connection uses the verified DESD8LW data points: 1 for
power, 2 for target humidity, 4 for fan speed and 6 for measured relative humidity.
Other models, including the DESD9LW, use different data-point types or settings.

The connection maps native power, 30–80% target humidity in increments of
five, and Low/Medium/High fan settings. Unsupported modes, Auto fan and louvre
settings are omitted. Controls use its advertised capabilities; missing
or unsupported options cannot be requested through either the UI or HTTP API.
Capabilities do not prove successful execution: confirmation requires a fresh
matching device report. Never use the Caravan energy plug as the appliance power
control; native shutdown allows its cooling cycle to finish.

The [manufacturer's DESD8LW manual](https://www.electriq.co.uk/files/pdf/DESD8LW%2020210901.pdf)
describes about three to four minutes of drying after native Off and requires
five minutes before restarting. For the configured Caravan native profile, every
application On path waits five minutes after actual admitted native Off: the
power check, Automatic, manual power and restoration all share the same fence.
The saved transition keeps its original appliance source, MQTT receipt and
writer admission clocks. Repeated healthy Off reports do not move that boundary.
The current process also requires five elapsed monotonic minutes from the native
MQTT receipt of that Off or first fresh connection confirmation. This receipt is
captured before queued writes, subscription buffering and deferred timestamp
admission. Small or repeated forward wall-clock corrections cannot shorten the
physical wait; time already spent waiting for admission still counts. The card's
not-before time projects the longer remaining restriction onto the current wall
clock without changing the saved transition. Missing or invalid local elapsed
evidence cannot authorize On. This process-local restriction is discarded after
restart or loss of native continuity, when the fresh confirmation rule below applies.
The application does not prevent an independent native On or infer who sent it.

Restart, connection loss and actual native-power freshness expiry leave an
unobserved interval. The first genuinely fresh admitted Off afterward starts a
separate conservative five-minute confirmation wait, once for that connection.
It does not invent an Off transition or renew the earlier transition's clocks.
A queued report already stale when admitted cannot establish this confirmation.
Clock rollback cannot shorten an existing saved wait. A different route or
physical appliance cannot inherit the earlier timing or On restoration.
Timing is a restriction, never On permission; current authority, identity,
fresh native feedback and all existing test/temperature checks still apply.

The card starts with reported power and the supported native humidity and fan
controls. **Automatic power** shows the saved enabled state and thresholds;
expand it to edit the switch and thresholds, then use **Save changes** or
**Discard**. Unsaved edits do not change the active policy. Recording status
stays visible, and **Power check** expands the observed rise/fall and test
criteria. The appliance's measured humidity appears beside its fan and report time;
the air sensor keeps its own reading above, without a duplicate in Power check.
Humidity readings remain optional live information. Native settings
and policy edits are locked while the test or its restoration is active. Family
and slave views keep their read-only restrictions.

## Connecting the appliance

1. Pair the appliance with the Tuya or Smart Life app. Reserve its IP address in
   the router and let every ST-MQ computer reach it on TCP port 6668.
2. Obtain its device ID and local key. A Tuya developer account linked to the
   app shows both; an existing local Home Assistant integration for the appliance
   also stores them.
3. Enter all three in the private `tuya` section of each computer: `secrets.json`
   on Linux, the saved app options on Home Assistant.

```json
{"tuya":{"address":"192.0.2.10","device_id":"inventeddevice000001","local_key":"invented-key-001"}}
```

Leave all three empty to disable the connection. The section requires exactly one
enabled dehumidifier in `equipment.devices`, with its standard topics and without
`bridge_availability_topic`. The key changes when the appliance is paired again in
the app. A changed address or key keeps the saved choices; a different device ID is
a different appliance and invalidates its earlier saved policy and location test.
Home Assistant's own local Tuya integration must not use this appliance at the
same time, because it accepts one local connection.

Only the controlling computer connects. A handover closes its connection before
the receiving computer opens one, so a slave shows replicated readings and never
contacts the appliance. ST-MQ asks for a complete reply every 30 seconds and
accepts the appliance's own change reports in between. A connection counts as
working only after a complete reply, because the appliance accepts and then closes
a second connection. A lost connection is retried after one second, extending to
30 seconds.

The appliance sometimes closes a working connection and accepts a new one at
once. After a working connection closes, the received values therefore stay for up
to five seconds, always with their original clocks. A complete reply on the new
connection continues the readings without a gap. Without one, every value is
withdrawn, and recording resumes only after the feeds have been stable again.
A command requested while no connection exists is not sent, then or later.
A connection that leaves two queries unanswered withdraws every value at once.

`identity` in the messages below is the lowercase SHA-256 digest of the device ID.
The device ID, address and key never appear in messages, logs or the dashboard.

The application log records each change as `dehumidifier-connection` with a reason:

| Reason | Meaning |
| --- | --- |
| `connected` | A complete reply arrived. |
| `connection-failed` | The address did not accept a connection. |
| `disconnected` | An open connection closed; `cause` tells how. Without an earlier `connected`, another client may hold the appliance's only connection. |
| `no-reply` | The appliance did not answer usably. Check the local key, which changes when it is paired again. |
| `subscription-failed` | The broker refused the command topics, so controls cannot work. Check the MQTT user's permissions. |

The `cause` of `disconnected` is `closed-by-appliance` for an orderly close,
`no-heartbeat-reply` when the connection was given up after an unanswered
heartbeat, or the network error code. `ECONNRESET` is an abrupt close from the
appliance's end of the connection.

## MQTT contract

The prefix is `stmq/garage/caravan_dehumidifier`, separate from the native
Caravan energy plug prefix `stmq/garage/caravan`. ST-MQ sends and receives these
messages through its [primary broker](configuration.md#primary-mqtt-and-ha-hosted-integrations).
Other clients may read them. Changes belong in ST-MQ, which otherwise sets a
different target humidity back and may replace a power setting.

| Suffix | Direction | Payload |
| --- | --- | --- |
| `/state` | Connection → controller | Full JSON snapshot shown below |
| `/availability` | Connection → controller | `online` or `offline` |
| `/get` | Controller → connection | `{}` requesting a read-only status snapshot |
| `/set` | Controller → connection | One setting, physical identity and request deadline |

Example full snapshot, with an illustrative timestamp:

```json
{
  "identity": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "power": "on",
  "targetHumidity": 55,
  "fanSpeed": "low",
  "temperature": null,
  "humidity": 52,
  "timestamp": 1789992000000,
  "fieldTimestamps": {
    "power": 1789992000000,
    "targetHumidity": 1789992000000,
    "fanSpeed": 1789992000000,
    "humidity": 1789992000000,
    "temperature": null
  },
  "capabilities": {
    "power": ["off", "on"],
    "targetHumidity": [30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80],
    "fanSpeed": ["low", "medium", "high"]
  },
  "available": true
}
```

Each `fieldTimestamps` value is the UTC epoch millisecond at which that datapoint
arrived from the appliance. This is a native-report receipt clock, not the
sensor's internal sampling clock or an MQTT publication time.
Partial native replies advance only the datapoints they contain. The aggregate
`timestamp` is their maximum and cannot renew an older field's evidence. This
model has no appliance temperature datapoint, so its value and clock are null.
`available` tells other clients whether power is known; ST-MQ uses `/availability`
and the field clocks instead.

Snapshots are published on every device report, every 30 seconds, on broker
reconnection and in response to `/get`. Queries and periodic publications
preserve the original clocks. Snapshots use QoS 1 with retention disabled and are
not queued for an unavailable broker. `offline` is published when the appliance
connection is unusable beyond the short reconnection above, and by the broker
when ST-MQ disappears; an `online` marker never extends measurement freshness. Every required field still expires
after the configured 180 seconds. Retained data alone cannot establish
availability, and connection loss clears the earlier device observations.

Advance a field's clock only when a new native reply contains that datapoint.
Conflicting values at the same field clock are rejected. Each snapshot replaces
the previous settings; omitted/invalid values are unknown,
not merged with older settings. Live power readiness is independent of the
recorded combined Off/Low/Medium/High state: Off requires native power; a running
level requires both native power and fan clocks. Each required field expires
independently. Recording retains the configured report policy and batches healthy
evidence renewals into compact coverage endpoints, normally within 30 seconds.
A supporting meter report cannot renew an appliance field, and real gaps remain
unknown. This changes no live command, qualification or native restart gate.

| Setting | Allowed values |
| --- | --- |
| `power` | `off`, `on` |
| `targetHumidity` | 30 through 80, in increments of 5 |
| `fanSpeed` | `low`, `medium`, `high` |

Only options listed in the current snapshot's `capabilities` can be sent.
These are the verified controls of the DESD8LW.

For example, a fan change sends
`{"fanSpeed":"medium","identity":"<the current 64-character identity>","requestedAt":1789992000000,"expiresAt":1789992010000}`
on `/set`. Commands are not retained and expire after ten seconds. The connection
rejects unknown or multiple setting fields, invalid values, future or expired
requests, mismatched device identities, replayed request times and requests
without live power evidence.
A successful publish or device acknowledgement is not confirmation: the controller
waits for a matching independently received datapoint clocked at or after the
request. It does not record
requested settings as actual observations or retry old commands after reconnect.
A [saved target humidity](#saved-target-humidity) is corrected with new requests.
Manual controls respect the existing master-control and read-only slave restrictions.
Brief observation-storage backlogs wait within the original command deadline.
Before dispatch, the controller checks current authority, appliance identity,
fresh feedback and the manual, automatic or test request again. Expired,
superseded or disconnected requests cannot be sent after storage recovers.
Only native reports received at or after actual dispatch can confirm a setting;
reports queued before dispatch cannot do so. Failed saves still block commands.
A request is sent once, on the current appliance connection. It is not repeated
or carried to a later connection after an interruption.

The action receipt distinguishes sending, sent but awaiting a device report, and
a matching device report. If confirmation fails, it identifies the known cause:
uncertain command delivery, lost feedback or no matching report before the
deadline. An unconfirmed result does not establish whether the setting changed;
check the current reported setting before trying again.

<a id="saved-target-humidity"></a>

## Saved target humidity

The DESD8LW can return to 30% on its own. ST-MQ therefore keeps the last target
humidity selected through its dashboard or API. The owner approved this on
2026-12-20 as an exception to preserving independent native choices: a different
target is set back whether the appliance, its panel, the Tuya app or another
MQTT client changed it. To use another target, select it in ST-MQ. Fan speed and
power are not held this way.

The selection is saved before its command is sent; if it cannot be saved, no
command is sent. It survives restart and paired handover, and belongs to one
appliance identity and connection, so a replacement appliance does not inherit it.
Until a target has been selected, ST-MQ sets nothing back.

The master compares each fresh native report with the saved target while the
appliance is On or Off. A different reported target is corrected at once. If it
does not hold, ST-MQ retries every minute up to five times and then every ten
minutes. Corrections wait for a pending command, the power check and its
restoration, and need the usual authority, identity and fresh reports. An
unknown target is not treated as a change, and nothing is sent while the
appliance is unavailable. A correction uses the normal humidity command and
its confirmation rules; it never replays an old request.

The card shows the saved target and whether the device reports it. The event log
records each selection and, once per observed change, the reported target and
power. It does not record retries or establish what changed the setting. Target
humidity remains a live setting, not a recorded data series.

## Automatic power and Caravan location check

The public equipment entry associates `temperature_control.sensor_device_id`
with `blu_ht`; configuration owns that wiring only. **Automatic power**, **Off
at** and **On at** are saved dashboard choices for this appliance and sensor
connection. They survive restart without changing configuration defaults. An
unrecognized/replaced connection starts with enabled, 1°C Off and 2°C On.
Thresholds accept −10 through 30°C in 0.1°C steps, with On at least 0.5°C above
Off. Authority is required to edit the policy; editing while the appliance is
unavailable grants no permission to command it. The first device identity must
be observed before saving choices; a previously bound identity permits edits
while offline.

With Automatic power enabled, fresh Caravan air temperature at or below **Off
at** requests native Off; at or above **On at** requests native On. Between the
thresholds the previous demand remains. Startup in the band uses Off demand.
Supported manual On/Off controls stay visible but disabled while Automatic power
is enabled, using the shared disabled-button styling with neither selected and
an adjacent explanation. The separate status still shows actual appliance state.
Turn off Automatic power and save to use manual controls; an unsaved draft does
not release automatic ownership.
Access, connection, power-check and restart restrictions still apply. Disabling
the policy does not disable the independent location test or recording gate.
The test owns native settings until it has restored the previous power setting;
ordinary supported native controls then become available again.

A necessary initial or renewed physical location check begins only after
30 seconds of stable, independently advancing appliance-power and Caravan-meter
reports. A successful association is retained for the same actual appliance,
meter and configured wiring across restart and normal paired handover; a process
start or brief communication loss alone does not repeat the power cycle.
The check establishes whether the Caravan meter responds to native power commands. It first establishes an
Off baseline, requesting native Off if necessary, then requests On followed by
Off. Independently advancing appliance reports must confirm the requested
settings, and independently advancing Caravan meter reports must show a power
rise with On and a fall with Off. Cached snapshots, retained publications,
command acknowledgements and elapsed time cannot provide this evidence.

The minimum detectable response is **3 W** in each direction. A modest fan load
can pass; full dehumidifying power is not required when humidity is already low.
Observed meter variation can raise that threshold. The fall must also be similar
to the rise and return close to the Off baseline. Each assessed power level needs
at least two independent meter reports spanning at least five seconds.
The test does not change the target humidity or fan speed to force a larger
load. It allows bounded time for native startup and shutdown before assessing
power. The Off baseline has an eight-minute bound covering the restart wait and
fresh baseline evidence; On has a three-minute bound and the final Off fall has
a five-minute bound covering native drying. The power check keeps collecting a
bounded fresh Off baseline while waiting, without consuming On intent or
renewing its phase deadline.
If the appliance draws no detectable extra power, the result is inconclusive
and recording stays paused. Humidity and agreement between air sensors are
not prerequisites.

Enabled Automatic power retains its cold-temperature protection during the
test. Fresh Caravan temperature at or below the Off threshold defers testing
or aborts an active test to native Off. Warmer temperature evidence allows a
new test. The dashboard explains this wait; humidity remains independent.
While fresh appliance, meter and authority evidence leaves this cold deferral as
the only reason the check cannot run, Recording health shows the state gap as an
expected pause rather than a source warning. The recorded gap, freshness and
timestamps are unchanged, and the state is not counted as usable. A measured
failure, restoration, active test, lost source or other missing state evidence
keeps its warning.

The test temporarily changes native power and durably saves the previous
setting before sending a command. It restores that setting and confirms fresh
device readback before normal temperature control resumes. The restoration
obligation survives restart and connection loss; a broken link cannot prove
restoration. Shutdown and reload attempt restoration within a bounded wait
before closing the command transport; unresolved obligations remain durable.
Restoration to On waits for the same native restart boundary without saving a
new attempted command or extending the original restoration dispatch clock.
A current-format restart retains the obligation and timing; a new connection's
uncertain interval may conservatively extend the remaining wait. Manual On
during the hold is refused with the remaining wait, and the card keeps On
unavailable until fresh timing and all ordinary command checks permit it.
If a connection change introduces that restriction just before a click, the
rejection explicitly says that On was not sent and identifies the required wait
or fresh native power evidence. Unknown delivery failures remain unconfirmed.
A fresh independent native power change aborts the test and supersedes its
captured setting, so restoration cannot overwrite that newer manual or native
choice. Commands always use the native appliance controls, never the
Caravan plug relay. The appliance's own protection and cooling cycle remain
in control of its physical operation.

The UI shows **Recording active/paused**, waiting for fresh reports, checking
power, restoring power, or a failed check. A pass is evidence that the Caravan
meter followed both switches; unrelated load changes can still confound that
inference. A measured failed or inconclusive check stays latched across restart
and brief flaps. Restore the previous native power first; a new physical check requires
an explicit **Recheck appliance location**, changed equipment/wiring, or a
sustained new outage followed by stable feeds. The configured, enabled `caravan`
meter in the same area supplies `caravan_power` in W or kW; no replacement-meter
preference is stored. Historical association does not establish current readings,
recordability, native power, command permission or completed restoration.

A controller shutdown during an unfinished check is an interruption rather than
a measured power-test failure. Restore its captured native power first, then
require 30 seconds of independently advancing fresh appliance and meter reports
before one new bounded check. Restart timing, cold protection, identity and
authority checks remain binding. A measured failure of that replacement check
stays latched; it cannot start another automatic retry.

While warm fresh evidence is present but recovery/retesting is pending or a check has
failed, keep the current native baseline; this sends no On command. Cold or
missing-air protection still uses current native evidence to request Off.
That same rule is checked after observation commit and immediately before
publication: newly admitted warm recovery evidence cancels a queued protective
Off without requesting On. A known-unsent cancellation does not delay a later
genuine cold or missing-air Off. An earlier dispatched command whose outcome is
still uncertain keeps its original receipt; cancelling unsent bytes cannot
establish what the appliance did.

The owner approved these exact boundaries on 2026-10-14:

- A real source loss withdraws current qualification and recording immediately.
  At **60,000 ms of continuous unavailable evidence**, the historical association
  is invalidated. Returning at 59,999 ms retains it; returning at 60,000 ms cannot
  resurrect it. Delayed detection uses the original required-field expiry, not
  the later controller tick. Queued return reports are assessed at actual writer
  admission and cannot backfill a gap or reverse an expired association.
- A genuine healthy return from both feeds ends that continuous loss. Stable
  recovery needs **30,000 ms** of elapsed healthy time and at least that much
  independent advancement of each original required source clock. At 29,999 ms
  the association remains unusable. Cache reads, retained messages, transport
  markers, future/quarantined or nonadvancing reports do not complete recovery.
  A subsequent flap resets recovery and starts its own continuous loss; distinct
  short losses are not accumulated into one outage.
- On restart or handover, unseen time conservatively starts at the last committed
  healthy checkpoint (or earlier recorded loss). This includes the checkpoint's
  age; it is not proof of the actual physical outage duration. New reports from
  this runtime must advance before recovery. Clock rollback and future saved
  evidence cannot shorten either interval.
- The strict current saved association keeps the original successful rise/fall
  proof, actual identity and full appliance/meter/sensor wiring signatures,
  failure latch and original loss/healthy/source boundaries. A checkpoint can
  advance at most once per 30 seconds, only after both admitted source clocks
  advance. Status reads and periodic cache publications do not write it. Pass,
  failure, loss, explicit physical-check and changed-wiring transitions are saved
  in their existing ordered transaction, with rollback restoring RAM and state.
- Changed equipment, broker/topic/channel, mapping/unit or selected temperature
  wiring invalidates the abandoned association durably, even on a quick A→B→A
  return. Its historical proof remains labelled history. Verified paired MQTT
  source context preserves the actual source through transport endpoint changes;
  an unverified broker edit does not. Original On restoration remains separate
  and is reconciled before any new association can be used.

**Recheck appliance location** is a physical action inside **Power check**, with
its switching/restoration effect shown beside it. The current API accepts only
`{deviceId, identity, signature, revision}` at
`POST /api/equipment/dehumidifier/location-check`. The full current signature and
revision are rechecked after writer admission; outstanding commands, tests or
restoration and duplicate/stale requests cannot start another check. Ordinary
**Recheck** and status reads remain read-only source refreshes.

A failed explicit rise/fall check is the supported contradictory coupling
witness. There is no general passive coupling monitor: zero power, low humidity,
missing fan telemetry, cached On or ordinary unrelated load variation do not
invalidate a pass by themselves. Retaining a pass through a short loss accepts
that relocation completed inside the grace may escape immediate retesting; no
probability guarantee is claimed. Initial absence of this new current state
requires a real pass; earlier ephemeral probe results are not adopted. Invalid,
retired or unknown saved fields fail closed before writable startup, without
translation, repair or deletion. Same-schema backup, replay and replication
preserve the original records. The DESD8LW is a desiccant appliance: its native
drying/cooling procedure and five-minute restart fence remain unchanged.

Qualification is never filled backwards into the test or an earlier reporting
gap. Device control authority is required for the
test and restoration; slaves cannot send these commands.

Native power timing uses one strict current optional state contract. A genuinely
absent new timing record is established by actual admitted reports; malformed
records, retired timing versions or mismatched saved key/identity/route fields
are rejected before writable database setup. There is no conversion, inferred
transition or automatic repair. Same-schema backup and paired state replication
retain the original timing and restoration records; copied state grants no
device authority.

A bounded wait for a slightly early required appliance or meter timestamp pauses
test advancement and recording without creating a new connection or restarting a failed check.
The original phase deadline continues to run. With previously fresh, qualified
evidence, automatic power holds its existing demand during this brief wait;
cold or missing air evidence still protects Off. Actual stale evidence,
connection loss and rejected required timestamps withdraw current qualification
and start the separately bounded association loss; an active test is aborted.
Writer congestion does not by itself reject a required report whose original
timestamp has already arrived when admission runs. The five-second monotonic
bound still expires a timestamp that remains ahead; required evidence must
remain fresh at actual admission, and all original clocks remain unchanged.
When an already recorded, qualified state survives only this bounded wait,
recording resumes as soon as the required report is admitted. The recorder saves
a separate availability event at that time, retaining the original appliance
measurement and receipt clocks. Coverage starts at recovery, so the brief wait
remains a gap. This does not renew an expired reading, carry qualification across
a real outage, or waive the first state report required after the power test.
New healthy meter reports also update the remaining recording deadline
prospectively; the original appliance power/fan clocks still cap its lifetime.

A partial native Shelly notification containing only the energy counter waits
for its timestamp independently. It does not pause recording or the power check
while previously admitted switch, power and current readings remain fresh.
Those readings keep their original clocks and expiry. A required custom reading
on the same switch component, a mixed/full report or a fault keeps the required
evidence gate; a later required notification cannot bypass the ordered queue.
Rejecting or expiring an ancillary counter supplies no new measurement and does
not invalidate independent fresh readings. Actual meter expiry or connection
loss withdraws current qualification and starts the continuous-loss boundary.

## Recording

### Recorded view on the slave

The read-only Caravan fold shows recorded air temperature and humidity, the
saved meter's daily total with its actual Finnish date and coverage, and average
power over the last recorded measured-energy interval. That average is not live
watts and is never extended past its original interval. Missing or invalid
evidence stays unavailable; a historical total is never relabeled as today's zero.

The appliance shows its recorded combined Off/Low/Medium/High setting and original
report time. Saved Automatic power, temperature thresholds and target humidity appear separately
as recorded dashboard choices, bound to the recorded appliance identity. They do
not establish current automatic activity, native readiness or recording qualification.
Native command controls and settings that were never recorded remain absent.
All slave readings remain unusable for control, for both admin and family users.

### Retained series

The single `caravan_dehumidifier_state` series uses stable numeric codes
with categorical labels in both Caravan charts, tooltips and the series explorer:

| Code | Label |
| --- | --- |
| 0 | Off |
| 1 | Low |
| 2 | Medium |
| 3 | High |
| null / gap | Unknown, unavailable or stale |

Off requires fresh reported power Off and does not depend on the fan setting.
Low, Medium and High require fresh reported power On plus the corresponding
fresh native fan report. Missing, stale or unsupported fan values while On leave
a gap; there is no Auto category. These states describe the appliance's power
and selected fan level, not measured airflow or proof of water removal. A humidity
target, full tank or shutdown cycle can affect physical operation.

The recorder retains only this combined state, appliance identity, required
power/fan receipt clocks and power-test qualification provenance. Separate fan
settings, mode, humidity target, louvre setting and the appliance's own
temperature/humidity remain live-only; commands do not generate history points.
There is no alias or conversion from either retired dehumidifier history series.
With the Caravan sensor association configured, every recorded state requires
a passed power test and fresh required appliance and Caravan meter evidence,
including when Automatic power is disabled. Unavailable evidence, testing and
unresolved restoration produce a gap instead of a claimed state. A missing
humidity report does not prevent recording.

A newly attached capture reports the qualification gap after its first fresh,
admitted usable appliance state, even before that capture has passed a power
test. Recording details distinguish that gap from a missing transport report.
Earlier recorded state and its original source time remain historical evidence;
the unavailable transition neither renews that measurement nor supplies a device
value. Repeated unqualified reports do not create repeated gap transitions.

Independently of the dehumidifier gate, the same Caravan fold records
`caravan_temperature` and `caravan_humidity` from the Shelly BLU H&T. Battery and
Bluetooth signal strength are live-only.
The Caravan plug records `caravan_energy` as measured interval kWh through the
shared adaptive recorder. It automatically balances recording frequency against
load changes, just like property and charging energy; instantaneous power, current
and plug state remain live-only. Daily totals still update on each meter report. None of these
Caravan series enters the Home heating learner.

The public `config.json` supplies all topics. If private configuration replaces
`equipment.devices`, copy the public caravan entries into that list as well;
private arrays replace defaults rather than merging by device ID.
