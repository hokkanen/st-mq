# Shared UI conventions

This is the owning contract for shared presentation and interaction policies.

## Wording, readings and action receipts

Do not use the project name **ST-MQ** in user-facing labels, descriptions,
popovers, statuses or errors. Use natural wording such as “the controller” or
“this application”; actual file paths and protocol identifiers remain accurate.
In UI and current documentation, describe devices by role, such as “protection
sender”, “heat-pump controller” and “Bluetooth gateway”. Name hardware/firmware
as tested examples or in device-specific instructions, describe required
capabilities, and distinguish tested installations from unverified candidates.

Use **master** and **slave** when naming computer roles in the UI and current
documentation. Do not introduce competing role names such as “primary”, “replica”
or “standby”. Descriptions such as “read-only viewer” and natural references such
as “this computer” are welcome when the role is clear. These names do not replace
distinct concepts such as database replicas, provider standby or certificate
ownership.

### One term per concept

Use the left column everywhere in the UI and in new texts. Names in code,
configuration keys, MQTT topics, event codes and formula symbols keep their own
spelling.

| Use | For | Instead of |
| --- | --- | --- |
| Normal heating, Preheat, Reduced heating, Recovery | The four heating phases and manual modes. Lower-case “reduction” is fine for its length and end | Reduction, Reduce heating, Preheating |
| Tariff reduction | Only the relay signal and the heat-pump setting of that name | Reduced heating |
| electric heater | The heat pump's resistance heater; AUX stays in formulas and H66 reading names | auxiliary, AUX |
| hot water; hot-water circulation | Tank water and its circulation; DHW and DHWR stay in formulas | DHW, domestic hot water, DHWR, recirculation |
| Indoor average | The weighted indoor temperature | Average indoor |
| Normal reference | The learned indoor average with Normal heating | comfort reference, normal temperature |
| temperature deviation penalty | The planner's cost of leaving the Normal reference | discomfort |
| trial allowance; extra cost | Money available to learning trials; what one trial is expected to cost | budget, cost exposure |
| approved cycle | A cycle an admin approved in the plan window | one-cycle scenario, reviewed cycle |
| Freeze protection | Garage pipe protection and native protection against freezing | frost protection, rescue |
| Heating control | The Home control and its card heading | Heat control, Price control |
| benefit | The estimated result of a heating cycle | profit |
| master computer; computer | Where changes are made: “Make changes on the master computer.” | controlling computer, active master, instance |
| Charge now; Automatic charging is on/off | The charging controls | Charge Now, Automatic off |
| Pause requested; Paused until unplugging | A pause before and after the charger confirms it | Paused here, Pause unconfirmed |
| One extra day | “Allow one extra day” and “Cancel extra day” | flexibility, one more day |
| Battery level; Starting charge; Target charge | Reported by the vehicle; assumed by the plan; what to reach | Battery percentage, charge reference |
| connection | The time a vehicle is plugged in; only “Session settings” and “Session report” say session | session |
| Database check; Full database check; Learning check | The checks of the stored history and of the learned model | verification |
| Using backup; Partly available | Provider feeds | In use, Partial coverage |
| fullscreen | The enlarged chart | chart view |
| end time | When a timed output or override ends | lease |
| device confirmation; reported value | A confirmed command; a reading | readback, outside diagnostics |
| Easee cloud | The remote Easee service | Easee Cloud |

A chart series has the same name in its legend and in **All series**; the shared
catalogue `src/domain/history-series.js` owns the names of recorded signals.
Heating reasons have one list, `src/domain/heating-reasons.js`. UI texts use US spelling,
except “cancelled/cancelling” and “metre” for lengths.

Slave cards show the home [as of the snapshot](pairing.md#protected-history-and-manual-recovery).
Evaluate their ages and schedules at that time, state it once per card in neutral
colours, and use dates instead of “today” or “tomorrow” when the reader's day
differs. Do not animate recorded states or show relative ages counted to the
snapshot. Keep warning colours for missing data and for a snapshot that is itself
out of date.

Mitsubishi readings show real reported fields, including valid zero/false values.
Omit never-observed or unsupported placeholders. During temporary loss, keep
previously observed fields visible as unavailable with source/quality details.
Readings have their own fold; compressor state stays in the summary. Missing
compressor activity is unknown, never an inferred idle state.

Action success/failure/confirmation receipts remain for 24 hours after the action
or until a newer action replaces them on that control. Fresh device evidence
updates pending text immediately; later stale readings cannot undo a confirmed
receipt. A past receipt does not establish current control ownership. Live faults
and unresolved restoration stay visible for their actual duration independently
of receipt expiry.

## Links, actions and explanations

Ordinary navigation links inherit their accent color, underline offset and
keyboard focus from `chart/monitor.css`. A link must not need a section-specific
stylesheet to look like the rest of the application. Footer attributions inherit
their footer color; status-card readings keep their card layout and reading
colors. Ordinary setup, documentation, evidence and recovery links all use the
shared navigation treatment. A different section is not a reason for another
link style.

Use the shared button styles and `secondary-button` for ordinary actions.
Keep size/layout differences tied to their actual role and available space.
A greyed-out button is natively `disabled` and does nothing: it has no hover
change and no pointer or busy cursor. Explain an unavailable action in nearby
text. A renderer that owns a lock-managed control sets its availability with
`setControlDisabled` from `chart/control-locks.js`, so releasing an access or
read-only lock restores the current state rather than one captured earlier.
Use `chart/status-details.js` for compact explanations and `chart/confirmation.js`
for ordinary confirmations. Reuse existing controls instead of adding another
interaction pattern for an equivalent action.

Reusable windows must ignore a queued native close event if they have already
reopened. Only an actual closed window releases its current draft and restores
focus. Nested selectors and calendars follow the same rule for their containing
window. One-use confirmation dialogs have no reopen lifecycle.

Ordinary API reads and chart reads share response decoding and failure wording
through `chart/network.js`. Malformed content and interrupted downloads remain
distinct; neither error prints raw response fragments. Cancellation and deadlines
keep their original meaning, and a failed follow-up read cannot establish that a
previously accepted action failed.

## Spacing and hierarchy

The dashboard separates outer card/window breathing room from nested indentation.
Two tokens in `chart/monitor.css` apply in both themes, across
standalone, paired, mirrored, protected and history views and both access roles.
The independent configuration-recovery page defines the same tokens because it
must work without the dashboard bundle.

| Viewport width | Outer padding (`--ui-surface-inset`) | Nested step (`--ui-inset`) |
| --- | --- | --- |
| Above 800 px | 24 px | 12 px |
| 481–800 px | 20 px | 10 px |
| Up to 480 px | 16 px | 8 px |

The small nested step must not replace outer padding. Conversely, increasing
outer padding must not enlarge the indentation at every lower fold level.

Each visible hierarchy level has one spacing owner:

- Plain nested disclosures use the small logical start margin, including those
  inside ordinary content wrappers.
- Outer panels, comparison cards, the pairing card and windows use the larger
  padding. Pairing and Recording status rows own it when their wrapper has none.
- Inner bordered folds, notices and compact surfaces keep the small content
  inset. A fold's summary and body align; do not also indent its outer wrapper
  for that same level. Peer rows share their container's alignment. Tables retain
  their cell alignment and may keep compact cell padding.
- Further actual nested content may add one step; a wrapper alone is not a level.
- Dialog headers, scrolling bodies and footers align to the outer padding. Sticky
  headers may offset their margin to paint across the window without moving text.

Horizontal hierarchy is separate from vertical rhythm, touch targets, page-edge
gutters, chart geometry, icon/checkbox space and list-marker gutters. Do not replace
those dimensions with the inset or remove a safety message to make a layout fit.
Role and access changes alter content and permissions, never the spacing token.
On narrow screens, Connections follows Garage visually but precedes it in DOM
order for the desktop columns. Exclude that reordered card from browser scroll
anchoring so opening Garage does not anchor to the card below it.

Preserve keyboard focus, disclosure state, scroll, native arrows and readable
wrapping during refreshes and role transitions.

`node test/browser/spacing-smoke.js` checks the full static disclosure catalogue,
card surfaces, warnings and window styles in both themes from 320 to 1440 px,
including both sides of the 480 and 800 px spacing breakpoints. It verifies that
small outer padding, large fold steps and doubled steps are rejected.
It also checks themed links and keyboard focus throughout that catalogue,
including an ordinary link with no feature-specific class.
Feature browser suites separately exercise real rendered data,
dynamic windows, role transitions, permissions and failure states. The shared
geometry check measures combined margin and padding so accidental double insets
fail validation. Synthetic browser coverage does not certify every installed
browser or physical device.

## Chart colours

Each physical quantity keeps one colour token in every chart, view, legend,
activity track and explorer, and a token keeps one meaning. Colours are named
tokens, not literal values: `chart/monitor.css` defines each token for both
themes, `paletteVariables` in `chart/history-chart.js` maps the tokens, and
`defaultPalette` in `chart/history-model.js` repeats the dark-theme values.
A new token needs all three, in both themes.

| Token | Means |
| --- | --- |
| `property` | Property electricity |
| `ev`, `ev2` | Charger 1 and Charger 2 |
| `compressorSpace` | Home compressor space heating, and heat-pump electrical power |
| `compressorDhw` | Hot-water operation |
| `auxiliary` | The AUX resistance heater only: its power, output, model input and Electric heater only mode |
| `alert` | Alarms, protection overrides and other states that need attention |
| `dhwr` | Hot-water recirculation |
| `firewood` | Firewood and the Preheat phase |

Lines drawn together must stay distinguishable: at least 3:1 contrast with the
card surface and an OKLab distance of at least 10 from each other in both
themes. `test/chart-series-style.test.js` enforces this for property power, heat
pump and auxiliary heat; extend it when adding a series to a shared view.
