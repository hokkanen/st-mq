# Automation and manual heating

The header identifies Live, Simulation or History viewer. It does not grant
control. History viewers and slaves cannot send equipment commands.

## Independent choices

| Feature | Dashboard choice | Scope |
| --- | --- | --- |
| Home heating | Automatic / Paused | Home heating plan and automatic circulation |
| Garage heating | Normal / Away | Permanent real room target; no automatic schedule |
| Charging | Automatic charging Off / On | Each charger's scheduling permission |
| Caravan | Automatic power Off / On | Independent dehumidifier control |

Home starts paused without a resume time. This single durable choice is bound to
the current equipment. Selecting Paused requests restoration of automatic
heating changes. Subsequent manual choices use the pause scope. Selecting
Automatic clears the pause and requests restoration of owned manual changes
before reassessing the plan.
An explicitly approved manual-planner cycle has its own permission and cancellation;
changing Automatic / Paused and restarting the application preserve that
independent cycle within its original window. Accepted automatic cycles also
survive restart. A savings cycle can still move to a better time as prices and
conditions change. Missing planning feeds retain the schedule and last valid
estimates; blocked execution is reported separately from cancellation. See
[accepted schedules](learning-and-control.md#accepted-schedules-and-continuation).
`POST /api/automation` accepts Home only (`enabled: true` for Automatic, `false`
for indefinite Pause). `POST /api/temporary` sets an optional `pauseUntil` or
`pauseUntilLocal`; clearing it keeps Pause without an end. A scheduled deadline
resumes Automatic for the same equipment. There is no separate plan-only mode or
`/api/override` endpoint. Configuration defaults remain separate.

## Home manual heating

The folded **Manual heating override** requests Normal, Reduced or Preheat using
the same immediate equipment actions as the corresponding automatic phase.
Normal restores owned native settings and tariff control. Reduced requests tariff
reduction, applies available native hot-water/auxiliary restrictions and suppresses
automatic circulation. A hot-water circulation run already in progress finishes
before reduction starts, for both manual and automatic requests. These actions bypass savings/forecast selection, while
retaining device readiness, native limits and restoration checks. Automatic phase
selection is situation dependent; a phase's equipment actions share one path.

In Automatic, Normal and Reduced are reassessed on the next controller update.
Each explicit new selection gets its own one-minute reassessment window rather
than inheriting the preceding button's deadline. Native readiness is checked
against the current time after any awaited restoration.
During Pause, they remain until another selection, Automatic, or the scheduled
resume time. An indefinite Pause gives them no application end time. Native
parameter edits remain separate persistent device commands.

Manual Preheat raises ROOM for one fixed deadline, using
`controller.floor_preheat.lease_seconds` (900 seconds by default), including when
floor control is disabled. A configured, enabled and commissioned floor adapter
adds the pooled four-output treatment; otherwise Preheat is ROOM-only.
Polling does not renew the deadline. Normal or Reduced can end it sooner. At the
deadline the controller requests ROOM restoration independently of floor feedback.
See [floor capability and commissioning requirements](floor-preheat.md).

With the commissioned floor adapter enabled, the same action requests all four
outputs for that original lease and checks whether device-local expiry reported
GPIO OFF. Commissioning must separately verify the native thermostat path;
GPIO feedback cannot measure contact continuity or valve movement. Missing or failed
restoration triggers the controller fallback and remains unresolved until fresh
readback confirms it. A report distinguishes device-local expiry, controller fallback
and missing evidence; software cannot prove restoration through a broken link.

An automatic controller update waits while an expiry or restoration operation
already owns the heating executor. This does not record a command failure or
cancel a running learning cycle. The next update evaluates current conditions
and owner choices; it does not replay a deferred command. Explicit manual
requests still require the current heating operation to finish first.

Action receipts, including Garage and equipment controls, remain visible for
24 hours unless replaced by a newer action on the same control. Device feedback
updates pending messages; completed receipts describe past actions, not active
ownership. Ongoing faults/restoration are visible until resolved regardless of age.
Manual heating and circulation keep separate reports across page reloads and
application restarts. A request rejected before dispatch stays failed even if a
later device report matches it; that current report is shown separately.
Circulation Stop is restored from its saved OFF instruction after reload. A newer
Start replaces that report; OFF feedback ends a run without undoing its earlier
confirmation.

## Garage manual heating

Normal selects the saved normal target; Away selects the configured preset.
Neither expires. `POST /api/garage/heating` accepts the mode and optional normal
target. Raising the effective requested target shows a condensation advisory:
avoid wet or snowy cars and substantial added moisture for roughly 24 hours,
and longer while surfaces and stored contents remain cold.

The heat-pump controller stores the real target and external-control enable,
without mode labels. It uses native BTHome temperature components for its
local loop. With fresh input in HEAT it confirms native 17°C and feeds
measured temperature + 17°C - effective target. It preserves OFF. Other native
modes suspend the override; returning to HEAT with fresh evidence resumes it.
A sensor timeout clears external sensing and selects native 16°C in HEAT while
preserving power.

Power, mode, fan and vane edits are explicit one-shot commands with readback.
They have no automatic replay or expiry. Independent local frost protection can
request HEAT/ON and a higher minimum target. The sender owns the pipe estimates;
MQTT carries its configuration-owned settings/status, while Bluetooth carries
local protection. Installation approval and protection parameters are edited only
under `garage.protection` in configuration; the dashboard displays configured and
reported values without a competing durable override.
The BLU H&T test feed supplies temperature only. Missing protection is displayed
as unavailable. Neither receipt of a command nor a model estimate proves heating.

See [Home control](learning-and-control.md), [Garage control](garage.md),
[adapter contract](garage-adapter.md), [charging](charging.md), and
[equipment controls](mqtt-equipment.md).
