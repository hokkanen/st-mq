# Learning model design and limits

This design covers recording → committed evidence → thermal learning → equipment
response → planning → execution → cycle assessment → UI. The objective is useful
tariff control with honest evidence and reproducible learning, not the largest
possible number of fitted inputs. Synthetic tests establish software behavior;
they do not prove optimal settings or savings for the actual house.

## Design rationale

| Risk | Design response |
| --- | --- |
| Separate compressor/AUX responses could be indistinguishable during correlated operation. | Convert source input to estimated thermal kWh and fit one downstream hydronic response; preserve source uncertainty and independent electricity accounting. |
| Restricted valves make ROOM-only evidence a poor guide to slab charging. | Record actual override mode and treatment identity; fixed slab states preserve stored heat through relay changes. |
| A controller crash could leave a remote floor override active. | Require a verified device-local lease before enabling floor control. The Sonoff adapter uses a bounded device-local lease; activation requires physical commissioning and fresh correlated GPIO readback. |
| A 15-minute window could inherit the controller's current phase even when a transition happened near its end. | Persist causal control-context events and split input windows at their actual boundaries. Never backfill unknown history from current settings. |
| Separately averaging compressor and reversing-valve state discarded mixed heating/DHW windows. | Intersect timelines first, then integrate total and destination-specific compressor/AUX activity. |
| Extending a coverage span could change the earlier sample reconstructed from it; delayed receipt could retrospectively fill an outage. | Read stable span prefixes and require continuity of source validity and receipt availability. Keep real communication gaps. |
| Endpoint error concealed large excursions that returned to the starting temperature. Missing data discarded preceding errors. | Score complete trajectories in °C, including short complete episodes and usable fragments before barriers. |
| Sample counts could qualify coefficients whose effect was absent or confounded. | Test observed-input sensitivity and independent variation before fitting. Keep unsupported coefficients fixed. |
| Reduction imposed an artificial compressor-capacity ceiling. Preheat received extra heat merely because it was requested. | Separate observed thermal input from estimated equipment response. A reduction can run the compressor fully. No direct preheat heat credit. |
| The slow state could not charge before the room warmed. | Put hydronic heat into a slow node with conservation-weighted exchange; keep the unobserved topology/memory constants explicit priors. |
| A thermal fit could authorize a long economic action without tested control response. | Keep separate conditional thermal, equipment-response and frozen advance-cycle accuracy checks; initial estimates support bounded operation before those checks pass; preheat uses one configured ROOM increase, default +5 °C, above the saved normal setting. |
| Sparse cycles could pin the training cutoff and keep new Normal observations out of fitting. | Roll the house validation split with recent observations and keep the chronological embargo. Preserve complete episode samples with causal warm-up for independent treatment checks. |
| A queued plan could start using stale benefit calculations. | Re-evaluate the promised schedule against current evidence, settings, prices and weather before dispatch. |
| Multiplying every reduction by every preheat duration/boost could block the control loop for seconds. | Evaluate the reduction grid first, then expand a bounded set of promising preheat choices while retaining trial opportunities. This remains an approximate search. |
| Trial admission and continuation used different safety criteria; coupled pulses and acknowledgement latency could prevent useful trial exposure. | Reuse the bounded trial stress check while active; keep fixed ROOM/floor deadlines independent of normal DHWR, and use actual observed exposure when growing support. |
| Completed interval power was charged into the following interval and price. | Integrate the current completed sample, split on price/action/input boundaries, and start the cycle at acknowledged execution time. |
| DHW compressor/AUX costs contaminated space-heating calibration and profit. | Keep attributed space-heating energy and recovery AUX separate; show covered total costs independently. Whole-cycle profit remains unavailable without a DHW service model. |
| A newer model's reserve could make an older cycle appear recovered. | Maintain an observer with the frozen cycle model. For short equipment gaps, carry stored-heat bounds and require their lower end to support recovery. |
| Failed attempts disappeared from completed-only benefit means. | Show all-attempt outcomes, incomplete counts, covered costs and missing hours alongside the completed subset. |
| Unbounded recovery restrictions can delay hot-water service; releasing all restrictions when rooms are cold can redirect capacity. | Use one 60-minute AUX/DHW/DHWR hold. A latched cold-average fallback releases AUX only; normal DHW settings and scheduled circulation resume at the original deadline, independently of thermal assessment completion. |
| Ending the valve override could prematurely reduce the floor uncertainty allowance. | Keep the explicit slab allowance at 0.15√h °C in every valve mode because stored heat and its uncertainty persist. |
| A plausible but corrupted checkpoint could be trusted merely because its cursor existed. | Check a state/configuration digest and journal-prefix identity, otherwise replay. This detects accidental corruption, not malicious alteration. |

## Inputs and fitted complexity

The current model has **four learnable thermal responses**: heat loss, combined
hydronic heat response, solar response and fireplace response. The usual first
eligible pair is heat loss and hydronic response. Exchange and memory are fixed
structural priors. Optional slab capacity, allocation, exchange and ground boundary
are also explicit fixed priors. There is no automatically fitted storage parameter.

The configured `home_model.internal_c_per_hour` is a fixed background-warming
term, default zero. It enters indoor warming directly, is subtracted from
heat-balance demand and participates in initial reserve estimation. Local fitting
does not adjust it or infer it from household electricity. The Home heat model
lists this term alongside the fixed initial weather-demand slope and balance
temperature, fallback reduction/preheat response ratios and initial trajectory
error scale, with values, units and calculations. These additional assumptions
are separate from the six thermal parameters counted by Coefficient evidence.
Observed treatment response can replace a fallback ratio, and checked trajectory
errors can replace the initial uncertainty base; those changes do not make the
configured fallback values independently validated.

The fixed DHP-H 10 performance map converts observed routed compressor duty to
estimated thermal kW; estimated space-heating AUX kW is then added. One
`hydronicCPerKwh` coefficient acts on that sum. Electrical costing remains separate.
The two manufacturer B0/W35 and B0/W45 points support water-temperature
interpolation, not a brine correction or a metered-heat claim. Extrapolation,
missing operating temperatures and an unconfirmed installed model add uncertainty.
The shared calibrated `controller.home_model.hydronic_c_per_kwh` supplies the
starting gain; it does not carry over independently validated compressor/AUX evidence.
[Equations and limitations](learning-and-control.md#what-learns) also appear in the
combined parameter's UI fold.

Indoor temperature remains the observed output. Outdoor and solar inputs, original
compressor/AUX inputs, derived hydronic heat, valve mode, requested phase, ROOM
boost and comfort target are retained as distinct chart views. Firewood additions
and modeled delayed release remain separate. The number of chart choices is not
the number of fitted parameters. A sent valve command is not confirmed open flow.

Requested-mode compressor-response ratios are separate estimates. Initial ratios
are engineering assumptions; covered treatment episodes replace them using equal
episode weights rather than quarter-hour row counts. Independent response checks
remain separate from these prompt updates. Planning applies a treatment's ratio
for a phase only from three training episodes; reduction and recovery otherwise
use the best-evidenced ratio for that phase (recovery within the same start
policy), and preheat the initial ratio. A recovery ratio applies only within its
training span; later recovery is at least Normal operation.
Electrical ratings, recovery multiplier, auxiliary-risk allowance and native
integral/hysteresis settings are also separate from thermal coefficients. Current
integral and supply shortfall inform only the observed mode and near-term forecast.
Electricity price determines the objective and action timing; it is not a thermal
regression input.

The removed `reducedHeatCPerHour` and `preheatCPerHourPerDegree` were poor thermal
degrees of freedom: observed duty already explains delivered compressor activity,
and simultaneous ROOM/DHWR requests cannot independently identify an extra heat
source. Their removal is a substantive simplification, not a renaming.

## Recording priorities and channel diagnostics

Recording retains equal normalized priorities. No model feedback or default-off
priority switch was added: useful automatic weighting would require a stable
definition of downstream error, uncertainty and competing recording uses. Garage
and diagnostic channels remain valuable recordings even when the thermal model
does not fit them. The recorder does not import the learner or its coefficients.

The model exposes coefficient eligibility, observed variation and perturbation
sensitivity. These answer whether current evidence can distinguish effects; they
are **not** channel-value percentages or promised accuracy improvements. A credible
channel-value score needs repeated chronological ablations with refitting. A
recording-precision benefit score additionally needs paired replay under actual
channel error bounds, assessed on temperature, runtime, recovery and cost. A local
derivative alone cannot estimate how much a better sensor or more storage would
improve decisions. Those unvalidated payoff scores are deliberately deferred.

## Reconstruction and original constraints

Reconstructing the model from the database remains a requirement. The immutable
learning journal records causal input segments, configuration snapshots, archived
forecast identity, context, episodes and an explicit seed where needed. The current
algorithm replays the same ordered operations after a restart or corrupt checkpoint.
The original recordings and context also remain available for future re-training.
Replay requires the saved configuration and matching algorithm version. Development
databases can be recreated for model changes; imported CSV formats, timestamps,
units, duplicate handling and provenance remain unchanged.

The four fitted-coefficient chart choices read indexed, selected coefficient
history from the main database. Ordered committed learning records intermediate
changes with their quality, evidence and provenance; backups and mirroring retain
them. Selecting a chart never starts reconstruction or updates the controller
checkpoint. Source corrections and recovery publish the matching model and
coefficient timeline atomically. Initial estimates remain visibly distinct from
fitted and retained values, and genuine gaps remain gaps. The optional
[Check saved learning audit](reconstruction-and-versioning.md#coefficient-history-and-local-verification)
replays the complete saved model and all four histories at a fixed durable boundary.

Reconstruction itself does not reduce the best achievable model quality. Lossy
recording can: discarded excursions, source timing and unobserved equipment states
cannot be recovered by replay. The interval/joint-attribution fixes preserve useful
information already available in the database without changing channel priorities.
Old CSV files do not contain compressor destination, AUX or solar measurements;
the new code does not invent them to pass validation.

The earliest implementation fitted three coarse thermal terms and did not model
the present range of states and actuators. Its smaller search space was an advantage
under sparse data, but it lacked important mechanisms and could not establish
equipment response from requested tariff states. Later versions added eight thermal
terms; reducing unsupported freedom restores some of that discipline while keeping
separate compressor/AUX observations, a shared thermal response and explicit slow memory. Reconstruction, limited evidence and separation of thermal response from
electrical accounting remain design constraints. Additional model freedom needs
independent evidence of improved predictive performance.

## Remaining practical limits

The slow-state topology and constants still need house-specific validation.
Comfort checks use only the same fixed indoor average as the model, with one
continuously learned normal reference. There are no fitted room models or individual
room vetoes. A control estimate for missing rooms follows remaining-room movement from a
complete baseline with extra uncertainty; it cannot supply training or measured
validation outcomes. A separate runtime heat-reserve state can advance during
that estimate only through continuously covered actual equipment inputs; after an
input gap with no cycle running it restarts from the stored heat that ordinary
heating implies. A cycle with missing measured indoor outcomes remains
unassessed even if its control recovery finishes. Automatic preheat requires observed and projected
source-map supply inside the provisional 30–50 °C range; B0 reference data do not
make a missing live brine reading known. The fixed future-supply assumption is
3 °C per degree of ROOM increase. Named savings strategies select among
admitted cycle choices; they do not predict or guarantee annual savings. Weighted indoor-average
limits default to a 0.5 °C drop and a 1.0 °C rise. The common 60-minute recovery hold is a provisional
engineering setting, not a measured optimum. The model assigns zero room heat to
DHW tank, use and recirculation losses; whole-home savings and matched tank service
remain outside its claims.
Internal gains, open windows, changing emitter behavior, DHW demand, defrost and
weather forecast error can cause residual errors. Manufacturer source estimates and nominal electrical input are not
heat metering or observed COP. Correlated observations and repeated holdout use mean empirical
error envelopes are not statistical confidence probabilities. Frozen advance
checks help, but observational counterfactual references cannot prove causal savings.

The next model expansion should be driven by retained residuals and prospective
cycle evidence. Examples are a better identifiable slow-state model, measured
electrical/thermal calibration, and a DHW service model. It should first beat the
current simpler model on independent completed episodes, including bad outcomes,
before gaining control authority.

Thermal coefficients learn cumulatively. The model carries its coefficients
with the information gathered so far: the shared calibration's starting
uncertainty plus everything observed since. Each update adds only observations
newer than that evidence, so nothing is learned twice, and scores six-hour
forecasts from measured starting temperatures, the horizon over which plans use
the model. House loss and heating response are learned as logarithms of their
ratio to the current values, because a house can differ from the calibration by
about a factor of two either way; solar and fireplace responses, which may
honestly be zero, are learned linearly. Damped Gauss-Newton steps follow the
strong loss/heat correlation of a house held near its target. Each run's
stored-heat start is chosen at the current coefficients and held while they are
refined, so a switch between starts never appears as a coefficient effect.

Errors along one forecast, and on one day, are correlated. Each update's
evidence is therefore discounted by a day-clustered estimate, never weighing
more than one independent observation per row, and carried information fades
back towards the starting uncertainty with a 120-day time constant so a lasting
change can still be learned. A coefficient is identified once this house's
observations have halved its starting uncertainty and at least one learning
window showed its input varying independently of the other heat inputs. That
status means the house, not the shared calibration, determines the coefficient;
planning margins come from measured later prediction errors.

House terms use fire-free intervals; a modelled release up to 0.2 kg/h counts as
a known input. The fireplace response is updated afterwards with the house held
fixed. A fire's onset, from lighting to the release peak, and fire without a
logged rate are never evidence. A fireplace update that fails its checks never
holds back the house: the house terms are then updated alone and the fireplace
keeps its current response. A fit is accepted when its later trajectory error
stays within the absolute limits (0.35 °C mean, 0.75 °C maximum) and is no worse
than the model planning would otherwise keep. Holding the starting temperature
is reported for comparison but is not a planning alternative, so it does not
decide acceptance. A rejected update leaves the carried evidence unchanged; its
observations are offered again with newer ones. A checked action response is a
ratio to the normal duty predicted by the house terms it was checked with.
Without fresh clean episodes it stays valid while that predicted duty changes by
less than 10%. Settings and equipment changes never discard learned evidence;
newer observations and the rolling cycle window update it.

The regression suite checks trajectory fitting, evidence gates, learned-state
retention across configuration changes and deterministic replay using synthetic plants. These establish software
behavior; no synthetic error score establishes accuracy or economic savings for
the installed house after its hydraulic configuration changes.

Complete schedule search runs in a bounded worker and fresh control inputs are
checked again before adoption. File-backed live learning uses an admitted
read-only worker after ordered learning inputs are committed, without holding the
writer reservation during calculation. Simulation and in-memory fixtures retain
the same synchronous ordered learning function. Model and coefficient-history
publication keep their source/control fences; see the
[reconstruction contract](reconstruction-and-versioning.md). Native Raspberry Pi
latency, prospective device response and the unobserved storage topology still
need installation-specific validation.

## Initial operation and continuous evidence

Shared calibrated estimates support useful price-aware operation without
post-installation training episodes. The defaults are fitted using data from a
real installation and adapt to each installation as new observations arrive.
Sparse `controller.home_model` overrides adjust the initial coefficients; an
omitted or empty profile inherits the shared defaults. Learned coefficients and
actual validation retain separate status.
The current observed Normal average supplies a provisional planning reference
until the ordinary comfort learner establishes its own reference.

A causal six-hour observation prefix estimates the initial reserve from bounded
hypotheses. Scored targets begin after that prefix. A fresh reading in one room
can update the aggregate, with evidence weight limited to that room's configured
contribution. Held components earn no independent target. Full required room-report
coverage remains necessary for a scored interval. A bounded interruption can
carry the preceding heat state through to later observations. It contributes no
room target or warm-up time of its own.

Manual treatments, paused periods and automatic operation share thermal evidence.
Closed manual interventions additionally supply response-only episodes. They can
improve conditional duty response without fabricating an unissued forecast,
complete recovery or assessed savings. Explicit cycle assessments keep their own
stronger evidence requirements. Learning has no terminal completed state.
