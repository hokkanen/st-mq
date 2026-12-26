# Changelog

Release notes describe changes relevant to users. Detailed implementation and
validation history is available in Git; unfinished work belongs in GitHub issues.
Versions follow Semantic Versioning.

## Unreleased

Version 1.0.0 is the first production baseline for the tested
[upgrade policy](docs/pairing.md#software-upgrades). This section covers the
changes from published 0.9.5.

### Home heating

- Home learning keeps all learned progress when settings or equipment change.
  Editing the auxiliary heater rating or stage table, the heat-pump model, floor
  settings, indoor sensor weights or the native ROOM setting no longer discards
  coefficients, validation, accepted updates or learned equipment responses;
  later evidence updates them. Changed indoor weights only prevent a temperature
  interval from spanning the change.
- When the heat-pump gateway stalls and later applies several held writes, ST-MQ
  returns each delayed temporary value to the native setting. A second equal
  write could previously be taken for the owner's own choice.
- A recovery lasting more than two hours after its reduction keeps using current
  prices and weather instead of reporting retained estimates for unavailable feeds.
- Home starts with calibrated thermal defaults and initial estimates of how the
  equipment responds. It can plan preheat, reduction and recovery while it
  learns from local observations. The planner shows which estimates have local
  support, the current normal indoor reference, the occupied limits and the
  alternatives it evaluated.
- Admins can approve one reviewed cycle while automatic Home heating is paused
  or disabled. The approval belongs to that cycle and equipment. Configured
  comfort limits apply from startup. Native protection, independent manual
  holds and restoration requirements still apply.
- The last approved cycle's outcome comes from the cycle the approval started.
  It now appears after recovery, even when the approval was cancelled or
  rejected earlier. A missing outcome now says whether the cycle never started,
  is still recovering, or ended incomplete, and why.
- Automatic learning trials follow heating demand and a complete-cycle cost
  allowance. The Finnish-day limit counts attempts, including interrupted
  trials, with a default maximum of four. A further automatic trial requires
  one continuous observed Normal hour after the preceding cycle. Supported
  temperature-only gaps of up to 30 minutes can retain cycle evidence.
- Planned savings cycles are searched again as prices, weather and the house
  change, and move to a better time until they start. A running reduction's end
  can also move within the configured maximum length. Planning uses every
  published price; it no longer stops at midnight. One or two missing
  room sensors no longer shorten, block or move a cycle; the remaining rooms
  supply the estimate, for up to two weeks while they carry at least half of the
  configured weight. Learning trials and approved
  cycles keep their window. The planner's explanations describe this.
- The Plan & possibilities window opens several times faster and no longer times
  out when prices for the next day are known. The estimates are unchanged.
- Plans no longer assume electric-heater use during recovery unless recorded cycles
  or the heat pump's own readings show it. The assumption shortened reductions and
  let tiny temperature differences move their start by hours. When the compressor
  already runs almost all the time, plans charge the repayment of a reduction as
  electric heating, so reductions stop paying in severe cold.
- Forecasts no longer assume that the heat pump reacts to the room like a
  thermostat. It follows the outdoor temperature, so a cooler or warmer house
  drifts back over days. Reductions use a cooler or warmer start more realistically,
  and learned progress is kept.
- A planned preheat runs on the compressor only. A manual preheat leaves the
  electric heater to the heat pump.
- Recovery no longer allows the electric heater early because of one-minute
  temperature sensor steps; it uses the change over at least 30 minutes.
- A slightly cool house can still use a shorter safe reduction when the longer ones
  would exceed the comfort limit.
- A long Away period plans reductions that ordinary heating can repay before the
  declared return, also when the return lies beyond the known prices. Repeated
  daily reductions could previously leave the house several degrees cold on return
  in severe weather.
- A cycle must be expected to save at least 5 cents, after the comfort penalty, before
  it starts. Cycles expected to earn less often lost money and could spoil a better
  one soon after. `controller.minimum_home_benefit_cents` sets the amount.
- A planned cycle no longer changes back and forth when one small sensor step moves its
  worst-case temperature just past a comfort limit.
- Hot water and its circulation follow one schedule. Outside 05:45–19:45 the
  reduced hot-water settings apply during automatic control, also while the house
  recovers from a reduction. They still apply in the daytime when a clearly cheaper
  period is coming.
- Heat still missing when recovery ends is priced when it is bought. Savings
  already recorded for finished cycles are not recalculated.
- Accepted cycles survive restart, missing inputs and model reconstruction. When
  already delivered heat reaches the predicted preheat limit, the planner can end
  preheat and retain the planned reduction. Cheaper continuation or early exit
  must account for settings restoration, recovery and remaining heat debt.
- H66 reduction and its recovery hold cap the native hot-water start setting
  at 45 °C or the saved normal setting if lower. Floor control reports renewal
  and release outcomes separately from current GPIO feedback. Sonoff status
  reads and releases allow ten seconds for replies, with a separate 1.8-second
  activation window.
- Planning tests each phase against the comfort limit it pushes towards. Hard
  limits apply to the predicted temperature; the
  live delivered-heat stop re-predicts from fresh measurements, so model error no
  longer blocks reductions the stop would keep within limits. Preheat compares a
  +2 °C ROOM increase with the configured maximum.
- Default comfort limits are tighter: an occupied drop of at most 0.5 °C
  (`controller.max_drop_c`), a preheat rise of at most 1.0 °C
  (`controller.max_rise_c`) and occupied reductions of at most 8 hours
  (`controller.max_reduction_hours`). Long reductions left a concrete floor
  noticeably cool even when the air stayed within its limit; saved installation
  values still override these defaults. Temperature deviation is priced at 5 cents
  per °C²h by default
  (`controller.home_discomfort_cents_per_degree_squared_hour`). The planner and the
  continuation exit maximize the conservative saving net of this price, so a
  cycle uses the permitted drop only where the saving outweighs it.
- Recovery starts heating at once. After a reduction the heat pump's
  degree-minute integral sits at its cap and the compressor could wait about
  40 minutes before starting. Automatic recovery now raises ROOM briefly (1–5 °C)
  so the native fast-start rule applies, and restores it as soon as the
  compressor runs for space heating, or after 15 minutes. It needs the configured
  compressor and AUX hysteresis, never approaches the AUX start threshold and is
  logged as its own learning treatment. Plans without this start model the wait.
- A heat-pump setting write that reaches the pump after its confirmation deadline
  is restored as ST-MQ's own delayed write. It no longer becomes the native
  setting, the normal ROOM reference or an external change that cancels the
  cycle; a delayed recovery-start boost previously left ROOM raised for hours.
- ROOM and the operating mode stay editable during the timed hot-water
  hold, which owns only the two DHW thresholds. Previously any controller
  obligation, including this frequent hold, blocked every native setting.
- Admins can record a dated AUX stage power correction for a past interval
  (`POST /api/heat-pump/power-corrections`). Charts and energy totals use it;
  recorded values stay unchanged and the chart names the correction. Inside a
  corrected interval the auxiliary line is rebuilt from the recorded H66 output
  readings, so a stage change without its own estimate record is shown too.
- Corrections of recorded history follow one documented standard method: dated
  correction events for read-time interpretation and the existing replayed
  correction paths for learning, never record edits, tables or repair passes.
- Controller AUX estimate records keep the stage, rating and stage table they
  were derived from; the recorder previously dropped them.
- Heat-pump power is drawn in the compressor's yellow and auxiliary heat in a
  darker red, distinct from property power in both themes. The auxiliary colour
  now means the AUX heater only; alarms, overrides and similar states keep their
  previous light red as a separate attention colour, and the Preheat phase uses
  the same colour as in the heating explorer.
- `controller.auxiliary_stage_kw` sets the measured electrical power of the three
  auxiliary-heater stages. Without it, every H66 stage counted a third of the
  rating, so a heater whose stages differ showed more Heat pump power than the
  whole property used.
- **Adjust heat-pump parameters** works while a restored cycle is still being
  assessed; only pending restoration blocks an edit. A changed native setting
  makes active plans reassess from the new value.
- A reduction ends early for cost reasons only after complete comparisons have
  found stopping cheaper for 15 minutes; one passing result no longer ends it.
  Pending and withdrawn stops appear in the event log. The comfort and preheat
  limits still act immediately.
- Home learning learns cumulatively: each update adds new
  observations to the evidence already gathered instead of refitting one recent
  window, so it keeps improving as data arrives and a fire-heavy week cannot
  undo it. It scores six-hour forecasts, the horizon plans use, and can learn a
  house that differs from its starting estimates by a factor of two either way.
  An update is accepted when it predicts later temperatures no worse than the
  model in use, within the existing absolute error limits. Fire release up to
  0.2 kg/hour is a known input, a fire's first hours until its release peak are
  never evidence, and a fireplace update that fails its check no longer holds
  back the house terms. On recorded installation data, 12-hour
  forecasts are about 24% more accurate than with the starting estimates. A fit
  takes a fraction of the previous time.
- Learning history replays about a hundred times faster: an update no longer
  copies and re-hashes the whole retained history.
- Plans no longer rely on an equipment response seen in fewer than three cycles.
  A single cycle with no recovery heating had made recovery after any preheat
  look free, so a 15-minute preheat at the day's peak price could win; recovery
  now uses the best-evidenced response.
- Recovery in plans now only repays heat the cycle withheld. It had been
  simulated at full output whatever the deficit, so even a zero-length reduction
  looked worth about 30 cents and plans favoured token cycles.
- A heating cycle with equipment-reading gaps of at most ten minutes now
  reports its saving as a range (no input to full plant input during the gap)
  instead of leaving it unassessed. Longer gaps are unchanged.
- A computer that starts before its network interface is up, as after a power
  cut, waits up to two minutes for it instead of locking itself into protected
  recovery. A master also waits up to two minutes for its local MQTT broker, and
  then checks the other computer before it resumes control.
- The Home Assistant app waits up to two minutes for a Supervisor that is not
  answering yet, instead of staying in configuration recovery without control.
- A computer whose clock is behind its last records at startup waits up to two
  minutes for the right time instead of giving up.
- A heating update that was still calculating when a command was confirmed now
  starts again with current data. It could fail and delay the next heating
  decision by about a minute.
- A dashboard request or backup upload that ST-MQ refuses partway, for example
  because the disk is full, no longer stops the application.
- The price-timed hot-water hold no longer flaps. A heat-pump report that
  arrived while a control update was running made the pump look not ready, so
  the hold was restored and reapplied every few minutes.
- Recovery confirmation compares the room with the Normal reference, so a room
  cooling towards Normal after a fire no longer delays completion. After 12
  hours an unsettled stored-heat estimate no longer holds a recovered cycle
  open; that cycle remains unassessed.
- During automatic Normal operation, the reduced hot-water thresholds can apply
  while a published price at least 3 cents/kWh cheaper begins within 12 hours
  (`controller.dhw_price_hold`, default on). The tank still starts heating at the
  active start threshold; threshold values are unchanged.
- Heating plan searches and firewood comparisons check the learned model once
  per simulation instead of every 15-minute step; a 48-hour plan with preheat
  is about 40 % faster. Checks that use manual sensor changes read that history
  once instead of three times. Results are unchanged.

### EV charging

- Charger 2's energy history no longer breaks when two meter reports in a row are
  missed. The reports span 31 seconds, just over the earlier 30-second limit, so
  the energy between them was left out and a source warning appeared briefly.
- The Finnish price forecast now comes from the open-source Nordpool Predict FI
  feed (MIT licence) instead of Energy Price Forecast EU, which stalled
  repeatedly and was less accurate. Predictions expire 12 hours after
  publication. Their uncertainty allowance grows with the predicted price and on
  spike-risk hours, up to 10 c/kWh, because the feed underestimates expensive hours.
- Charging edits now go through guarded schedule adoption, including ready-by
  changes that leave the cheapest periods unchanged. If a replacement is
  unconfirmed, the dashboard keeps the last accepted schedule with an explanation.
  One-day allowance details identify each charger's cost effect and retain the
  previous estimate when refresh fails, also after a restart or role change.
- ST-MQ no longer queries the Shelly charger while the MQTT broker reports it offline.
  The event log no longer lists replies that a disconnected charger could not send
  after a handover, and control can resume soon after the charger reconnects.
- An automatic Easee start is no longer lost when the charger sends a message, or a
  meter report becomes current, while the start is being saved. Previously the car
  could stay uncharged until Charge now, Identify or a replug.
- Easee local OCPP uses scoped automatic Start authorization and preserves an
  independent Start while economic scheduling updates. Bounded startup and
  session diagnostics show where connection and authorization are waiting.
- Shelly EVSE recovery reconciles a confirmed same-device reboot with saved
  session intent under the documented conditions. Session reports retain
  correlated timeouts, late replies and reboot evidence. Native reads and
  commands allow ten seconds for replies. Current-sharing and status displays
  distinguish permission holds, electrical headroom and binding allocation.
- Expiring or deleting a large session report no longer blocks charging state,
  recording or Home control. The report disappears at once and its stored
  details are removed afterwards in small background steps.
- The charging chart shows per-charger highest-phase current and clearer
  allowance lines. Property energy checks disclose likely thousandfold Equalizer
  unit conversions and show the original meter increase alongside the comparison.
- **Energy cost comparisons** can compare charging with a fixed midnight start as
  well as the average price. Both cover the same noon-to-noon nights and
  electricity, and work for existing history.

### Garage and operation

- The Caravan dehumidifier connects directly to ST-MQ on the local network. It
  no longer needs Home Assistant, Tuya Local or its patch, so Home Assistant
  updates and restarts do not interrupt it. Enter its address, device ID and
  local key in the private `tuya` section of each computer; only the master
  connects. Its MQTT messages are unchanged but now use the primary broker.
  Remove `bridge_availability_topic` from an overridden equipment list. The
  first start repeats the power check and needs the target humidity and
  Automatic power choices once more. See
  [connecting the appliance](docs/caravan-dehumidifier.md#connecting-the-appliance).
- The dashboard no longer shows a source warning for the brief moment ST-MQ waits
  when the Caravan meter's or dehumidifier's clock runs slightly ahead. The short
  gap is still recorded, and a real outage still warns.
- When the Caravan dehumidifier closes its connection and accepts a new one within
  five seconds, its readings and recording now continue. Such a one-second drop
  previously caused a gap of about a minute. The log also tells how a connection
  ended.
- Chart activity rows end together at an orderly restart. H66 and garage
  heat-pump readings and garage door contacts record the stop as unavailable
  instead of staying covered until their freshness deadline, and the requested
  controller phase ends at the stop instead of at its 30-minute expiry. A cycle
  that continues while the model rebuilds after a restart is recorded as a
  requested phase instead of leaving that row blank.
- Meross MSG200 doors support signed local contact reports and Open/Close over
  MQTT. A pair can provide a shared TLS MQTT endpoint. Fresh contacts confirm
  the resulting open or closed state, and a missed state query gets one bounded
  read retry. Movement is estimated from reports.
- Garage heating shows current native confirmation independently of an earlier
  command receipt. Its equipment fold keeps the scroll position on phones.
- Garage status judges the outdoor weather reading by the shared 30-minute
  outdoor freshness, so a normal 10-minute-old reading is no longer shown as stale.
- The dashboard uses one name for each thing, in cards, charts, messages and help:
  for example Reduced heating, electric heater, hot-water circulation, Normal
  reference, Freeze protection and master computer. The heating status and the
  plan window explain every reason in words instead of internal codes. Outdated
  explanations were corrected, for example the shortest charging pause, what
  happens after the recovery hold, and estimates for missing room sensors.
- Every first-level Home Assistant option has a readable name and a short help text.
- The slave dashboard shows the home as of its snapshot, with that time on the
  overview, and one notice when the copy is out of date. The garage building
  shows the last recorded door positions in neutral colours instead of unknown,
  without movement or operating actions. Recorded heat-pump, floor, tariff,
  vehicle and charging-report values now appear in the summaries as well as in
  the details, missing settings are no longer shown as zero, and charging times
  use dates when the copy is from another day.
- Paired dashboards use master and slave consistently. Event history resumes
  after browser suspension, and late chart warming results cannot restore
  the status of an earlier configuration.
- Web access no longer keeps showing a failed check after a handover or restart.
  The computer that receives its certificate from the other one tries again after
  a minute, and a successful check clears the message without **Recheck**.
- A short connection loss, such as remote access pausing while the HTTPS
  certificate owner restarts, now shows “Reconnecting…” instead of a red network
  error. After 45 seconds the page explains the loss without suggesting that
  the master has stopped, and it resumes as soon as the computer answers.
- Runtime logs show timestamped startup and role summaries and summarize
  repeated failures. Optional debug detail includes bounded OCPP startup phases.
- ENTSO-E price requests wait up to 60 seconds. Its API normally takes 30–50
  seconds to answer, so the shared 10-second deadline always failed and Elering
  was used instead.
- Learning updates reuse the checkpoint digest computed by the learning worker
  and serialize a large checkpoint once, so the next update no longer re-hashes
  every retained sample (about 1.5 s on a large history).
- Full database verification checks each prepared learning sample once and
  compares recovery references in one pass: a 3 GB history verifies in about
  200 s instead of 270 s with the same result. Backups no longer run two
  integrity checks that their full verification repeats.
- Energy checks for older dates stop at the last later interval that can still
  overlap the selected period instead of reading every later interval (a
  35-day-old date: 7.5 s to 2.8 s). Long charts keep their energy intervals
  compactly for later drawing passes instead of reading them again (a 22-day
  chart: 19 s to 14 s), and the household reference reads voltage changes
  only within each imported day (44 s to 33 s). Results are unchanged.
- Restore reviews check recovered energy intervals against recorded history with
  one pass per stream instead of one full-history query per interval, so a
  review of thousands of intervals takes seconds instead of minutes.
- Pair recovery compares each record the master lacks with nearby history
  instead of all earlier history of its stream. On a five-day split, energy
  intervals take about 9 ms instead of 345 ms each, readings 0.5 ms instead of
  28 ms and recording spans 0.5 ms instead of 87 ms, so the comparison that grew
  with the database takes minutes instead of hours. Results are unchanged.
- Energy checks for older dates and older-period charts bound their energy reads
  by the longest recorded energy interval, so they no longer read all later or
  earlier history; a 38-day-old check takes 1.2 s instead of 2.9 s and repeating
  it reads no later history again. The household reference finds its earliest
  saved interval directly instead of reading every charging interval (1.5 s to
  under 1 ms). Results are unchanged.
- The firewood comparison keeps daily instead of weekly resume points, so a
  one-day view replays less history (2.7 s to 1.7 s). Its disposable cache is
  rebuilt once in the background after upgrading. Learning fits reuse
  unchanged derivative columns (a fresh fit is about 14 % faster). Results are
  unchanged.
- History exports and API pages over long periods page by record order instead
  of sorting the whole period again for every page (two days of history: 3.6 s
  to 0.8 s; longer periods previously slowed down with every page).
- Saving a learning cache or publishing a recovery no longer hashes the stored
  model a second time while the database writer is held.
- An empty learning restart cache with a full fitting window, as after an
  installation conversion, now saves its samples in bounded steps. It previously
  exceeded the database transaction limit and failed on every attempt, leaving
  restart to replay the whole learning history.

### Installation and compatibility

- Changed electricity rates whose `electricity.effective_date` has already passed
  no longer stop the controller from starting. They apply from when they are
  loaded; earlier days keep the previous rates. The configuration review and the
  event log say so.
- Ubuntu setup and the HA container default to Node 26.13 LTS. Node 22.19+
  within major 22 remains deprecated with maintained compatibility checks.
- Linux setup honors `--dry-run` before attempting to install Node, including
  when `--connection` comes first.
- Select Live integrations with `controller.input: providers` for configured
  MQTT devices, H66 and other providers. The retired `mqtt` input value is
  rejected. MQTT broker and equipment configuration remain supported.
- Published 0.9.5 uses SQLite schema 36 and 1.0.0 uses schema 37 with an updated
  learning algorithm. Review the [installation transition](docs/startup.md#moving-from-an-earlier-version)
  before replacing a controller. Keep original backups and select a fresh
  database only if needed. The supported 0.7.5 CSV import remains available.
- Home Assistant marks 1.0.0 as a breaking update; automatic updates do not cross
  the incompatible 0.9.5 database boundary.
- The Mosquitto guide covers the AppArmor allowance that Ubuntu 26.04 needs for the
  Garage opener's broker files.

### Known limits

These depend on native equipment or storage and remain open in the issue tracker.

- A Stop sent to a Shelly charger outside ST-MQ while it is already paused can leave
  no native trace, so a later scheduled period can start charging. Use **Pause
  charging** in ST-MQ instead ([#2](https://github.com/hokkanen/st-mq/issues/2)).
- A Shelly charger can switch its own charging permission off after a Start, briefly
  ([#1](https://github.com/hokkanen/st-mq/issues/1)) or until another Start
  ([#12](https://github.com/hokkanen/st-mq/issues/12)). ST-MQ reconciles the first
  and retries the second a limited number of times; the native cause is unknown.
- Database saves on SD-card storage can occasionally take several seconds and delay
  later saves and commands ([#11](https://github.com/hokkanen/st-mq/issues/11)).
- The Caravan dehumidifier can stay On after an accepted Off request. ST-MQ keeps the
  request unconfirmed and does not repeat it automatically
  ([#18](https://github.com/hokkanen/st-mq/issues/18)).

## 0.9.5 — 2026-10-29

This release expands the MQTT electricity-price signalling and Easee CSV
monitoring in 0.7.5 into an integrated household energy controller. The changes
below describe the complete transition from 0.7.5 to 0.9.5.

### Installation and access

- A unified Node.js application replaces the separately scheduled monitoring,
  MQTT and chart-server scripts on standalone Ubuntu and Home Assistant OS. It
  serves the dashboard and runs monitoring, recording and authorized control. Home
  Assistant supports amd64 and aarch64; Node.js 22.19 or newer is required.
- The Ubuntu setup wizard installs a managed systemd runtime, imports private
  configuration and verifies startup. Deployment tools update committed source
  with explicit lifecycle, synchronization and verification checks.
- Shared defaults and sparse installation overrides replace editing private
  settings in the checkout. Home Assistant saved options own its configuration;
  standalone private configuration stays outside Git with private permissions.
- Startup uses simulated input with Home heating paused. Live acquisition,
  Home, Garage, charging and Caravan control each have separate permissions.
- Direct access supports admin/family roles, HTTPS and optional remembered
  logins with revocation. Home Assistant ingress uses the host login and grants
  application admin access. Optional LAN HTTP backup is a separate choice.
- Invalid configuration opens an authenticated recovery screen before recording
  or equipment runtime starts. Imports support review, private backup and explicit
  replacement of incompatible saved options without translating retired fields.

### Heating and equipment

- Home learns a thermal model from retained observations and plans preheating,
  reduction and recovery using electricity prices, weather, comfort and model
  uncertainty. Cost assessments cover complete cycles and distinguish estimates
  from measured outcomes; cheap timing alone does not establish savings.
- Home uses one learned occupied reference and fixed indoor sensor weights.
  Away, scheduled return, Pause and timed manual overrides have explicit scopes.
  H66 native-setting control retains independent instructions and durable
  restoration duties across restart, failure and model changes.
- Home equipment includes commissioned floor preheating through the separate
  SONOFF firmware, tariff control and native Shelly hot-water circulation.
  Timed controls require current identity, readiness and supported capabilities;
  GPIO or native readback does not prove water flow or heat delivery.
- Garage has persistent Normal/Away targets, native heat-pump controls and
  independent device-local freeze protection through the CN105 controller and
  protection sender. Garage uses local regulation rather than a learned economic
  scheduler. Door controls distinguish reported state from travel estimates.
- Caravan monitoring and supported native dehumidifier controls use a Home
  Assistant MQTT bridge. Automatic power has independent permission and
  temperature thresholds; native shutdown and restart timing remain protected.
  ST-MQ keeps the last target humidity selected in it and sets a different
  native target back, including after changes on the appliance or in another app.
  The pinned Tuya Local adapter preserves observation clocks, and an optional
  update guard restores reviewed compatible updates and the custom device profile.

### EV charging

- Coordinated Easee and supported Shelly EVSE charging replaces consumption-only
  monitoring. Easee supports cloud scheduling or local OCPP; Shelly uses its
  supported EVSE profile and capability checks rather than a generic relay path.
- Planning combines requested energy, ready-by times, priorities, electricity
  prices and shared property capacity. Shelly current adjustment is independent
  of Automatic scheduling and remains subject to native limits and feed health.
- Charge now, Pause, scheduling, vehicle identification and explicit automatic
  handover retain their own session scopes. Later external instructions,
  device-native protection and uncertain command outcomes retain precedence.
- BMW CarData and TeslaMate provide vehicle and battery evidence. Identity checks
  preserve connection boundaries and distinguish measured matches, assumptions
  and missing or contradictory evidence.
- Recorded session reports retain plans, instructions, acknowledgements, native
  readback and measured delivery as distinct evidence. Recent and saved reports
  have bounded browsing, dated findings and independent energy-history retention.
- Restart and pair handover preserve local OCPP configuration and outstanding
  restrictions. New-session authorization can depend on the controller during an
  outage; native pause expiry alone does not restore cloud control.

### Recording, learning and recovery

- SQLite replaces the CSV runtime store. Recording retains source identity,
  original measurement and receipt clocks, units, quality and explicit gaps.
  Valid zero and false remain valid; unknown values do not become zero or Off.
- Adaptive recording, background workers and bounded queues keep history and
  model work separate from responsive ingestion, controls and dashboard reads.
  Storage health distinguishes writer availability, delays and retained incidents.
- Home learning reconstructs from the committed journal, seed, configuration and
  correction revisions. Checkpoints are replaceable caches. Corrections preserve
  original evidence and publish complete caught-up models atomically; failure
  retains the previous model.
- Energy accounting uses recorded intervals and explicit coverage. Forecasts,
  retrospective estimates and measured consumption remain separate, including
  voltage/current reconstruction, charger allowances and cost comparisons.
- Dashboard exports, CLI backups and pairing archives support self-contained
  SQLite backups with exporter metadata. History recovery can compare and merge
  compatible backups or protected peer history, with reversible corrections,
  explicit confirmation and retained original sources.
- Read-only import of the original 0.7.5 `st-mq.csv` and `easee.csv` files preserves
  provenance, duplicate handling and interrupted-import recovery.

### Pairing and dashboard

- Standalone operation, a read-only SSH mirror and a manually managed Linux–HA
  pair share core behavior and data semantics. Only the explicitly authorized
  master commands equipment; a slave or timeout never grants control authority.
- Pairing provides verified synchronization, explicit handover, protected-history
  recovery and archived reset choices. Native device readiness and MQTT/OCPP
  continuity remain separate from a completed role transfer.
- The master detects when a LAN outage removes the shared address, reports it and
  takes it back when the connection returns. Previously devices could stay
  disconnected until a handover or restart.
- The CSV chart page becomes a dashboard with Home, Garage and charging controls,
  equipment setup, history recovery and role-aware actions. It retains date
  selection and light/dark themes alongside keyboard navigation and layouts for
  narrow screens.
- SQLite-backed charts add quantity-specific views, recorded model-coefficient
  histories and source/coverage details. Background chart work and bounded
  history reads preserve responsiveness and source gaps.
- Electricity source details say when Easee reports the Equalizer offline. A meter
  that was already silent before a restart stays in the attention list.
- Source health separates current feed availability from primary/backup provider
  readiness for outdoor temperature, weather and electricity prices. Cached
  readings and reconnects do not create fresh evidence.
- A new event log presents recorded instructions and outcomes with filters,
  pagination, refresh and stable reading position.

### Compatibility and operating limits

- Home Assistant marks 0.9.5 as a breaking update; automatic updates do not cross
  this boundary. Review compatibility and update manually.
- Home Assistant builds support only 64-bit amd64 and aarch64 systems. The armhf,
  armv7 and i386 builds offered by 0.7.5 are no longer provided.
- **0.7.5 requires a fresh current configuration and database.** Preserve its
  installation settings, backups and original CSV exports before replacement,
  then optionally import the two supported CSV formats. The old MQTT heating
  action protocol and runtime configuration are retired.
- **The current database schema is 36.** Unsupported or malformed databases and
  unknown or retired settings are rejected before mutation. There is no automatic
  migration, history rescaling or database reset. Current-format restart,
  backup/restore and reconstruction remain supported. See the
  [Home Assistant](DOCS.md#moving-from-an-earlier-version) and
  [standalone](docs/startup.md#moving-from-an-earlier-version) installation guidance.
- Keep one equipment command owner, review outstanding restoration duties and
  commission each live integration separately. Installing or updating software
  does not establish device capability, physical protection or cost savings.
- Automated qualification covers Node 22/24, routine and extended recovery tests,
  browser fixtures, amd64 and emulated arm64 containers, and pinned Supervisor
  contracts. Native Raspberry Pi storage performance, real Home Assistant OS
  installation/update, AppArmor/network enforcement, host backup/restore and
  physical equipment behavior remain installation-specific acceptance work. See
  [development validation](docs/development-validation.md).
- Caravan control requires fresh native appliance and meter evidence; unavailable
  observations cannot establish readiness. A repeated native Shelly Stop while
  already automatically paused may be unobservable; see the maintained
  [charging limitations](docs/charging/integrations/shelly.md) and
  [Caravan guidance](docs/caravan-dehumidifier.md).

## 0.7.5

- MQTT electricity-price signalling for heating using configured outdoor
  temperature-to-hours rules, ENTSO-E prices and an Elering backup.
- Temperature and price recording in `st-mq.csv`, Easee charger and property-current
  recording in `easee.csv`, and browser charts for those files.
- Standalone scripts and Home Assistant packaging with SmartThings-oriented
  setup guidance. The 0.7.5 runtime is no longer maintained; its two supported CSV
  exports remain available for explicit read-only import into 0.9.5.
