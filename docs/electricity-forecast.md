# Finnish electricity-price predictions

`electricity.forecast_enabled` enables the free Nordpool Predict FI feed.
It defaults to `true`. To disable it, set it to `false` in the existing
configuration source and apply the reviewed configuration, or restart. It requires
the Finnish market, including
any explicit ENTSO-E bidding zone. The setting owns acquisition, display and
forecast availability for normal and extra-day charging plans; it does not grant
charger control permission or change configured ready-by times.

[Nordpool Predict FI](https://github.com/vividfog/nordpool-predict-fi) is an
open-source project under the MIT licence. It publishes its predictions as
static files on [Sähkövatkain](https://sahkovatkain.web.app/). Each active master
fetches them directly, without credentials; ST-MQ does not operate a shared
redistribution service. Availability and predicted savings are not guaranteed.
It replaced Energy Price Forecast EU on 2026-12-10, after that feed stalled
repeatedly and was less accurate over November–December 2026 (typical hourly
error about 3.1 against 3.95 c/kWh). There is one provider; the old feed has no
compatibility path.

## Acquisition and evidence

ST-MQ fetches `prediction.json` and `prediction_scaled.json` from the fixed
HTTPS host `sahkovatkain.web.app`. The format was checked on 2026-12-10: each file
is a JSON array of `[UTC epoch milliseconds, c/kWh]` pairs on whole UTC hours,
covering about seven days from the previous evening. Values are Finnish spot
prices **including 25.5 % VAT**. ST-MQ divides by 1.255 at the acquisition
boundary, so the household price calculation applies margin, tax, VAT and
transfer once. Genuine zero and negative prices remain valid.

Rows must be ordered, unique, hour-aligned and finite within −100…500 c/kWh;
any malformed row rejects the complete response. Gaps stay gaps. An unknown or
changed external format fails closed; there are no old-format decoders, database
migrations or price backfills. `prediction_scaled.json` holds spike-risk values
for hours the project's model flags, and `null` elsewhere. It only widens
uncertainty (below); if it is missing or malformed, the main forecast is still
used without it.

The horizon is 48 hours, measured from the request rather than the last official
price. ST-MQ keeps predicted hours that end after receipt and start before the
next whole UTC hour plus 48 hours, retaining each complete final hour. It never
extends a supplied interval. UTC native intervals preserve both occurrences of a
repeated Finnish autumn hour.

The service keeps one bounded snapshot in RAM. It fetches on live master startup
and every 30 minutes, even when both chargers are unplugged and Automatic is off.
Chart reads and charging-dialog openings never trigger provider requests.
Requests are single-flight, use the existing bounded HTTP transport and can be
canceled when acquisition stops. A failure retains the original clocks of the
previous snapshot. Retries start after 30 minutes, increase to at most six hours,
and honor a bounded `Retry-After` of up to 24 hours. Diagnostics retain only
approved error codes, never response bodies or arbitrary provider messages.

`fetchedAt` records receipt. The file's HTTP `Last-Modified` time is its
publication time, retained as `generatedAt` and `modelUpdatedAt`; a response
without it is rejected. The project normally publishes every few hours.
Availability ends 12 hours after publication, so a stalled model disappears
instead of being presented as current. This is a conservative local admission
limit, not a provider accuracy guarantee. Expired predictions disappear from the
forward chart and charging outlook; an outage does not invalidate an already
authorized session deadline.

## Price and storage boundaries

Only the forward price chart and charging price outlook receive this feed.
Published prices always replace predictions on overlap. The existing household
price calculation supplies dated retailer margin, electricity tax, VAT and
Finnish time-of-use transfer charges. An hourly forecast may be repeated in
quarter-hour planner slots, retaining the same native interval and source;
the four quarters are not independent model predictions.

Normal charging and both alternatives in **One extra day** use this same
charging outlook. No deadline extension is needed to schedule with a fresh
forecast. Both plans keep estimated all-in cash cost separate from a conservative
uncertainty allowance on predicted slots, including negative-price intervals.
The feed compresses price swings: over November–December 2026 its day-ahead
values followed about 0.49 × actual + 1.9 c, so cheap hours came out slightly high
and expensive hours 6–12 c too low. The allowance is therefore 2 c/kWh excluding
VAT, plus 0.75 c for each cent the predicted spot price exceeds 4 c. On hours with
a spike-risk value it is at least 2 c plus the gap up to that value. VAT is added
at the household rate and the total is capped at **10 c/kWh**. The allowance is a
decision penalty, not an invoiced charge or measured forecast error. Published slots have no uncertainty allowance. A comparison
changes only the selected charger's deadline; it does not unlock a new price
source. Its risk-adjusted benefit accounts for the uncertainty allowance in each
plan, so unchanged forecast exposure cancels out.

Predictions never enter canonical market snapshots, price history, recorded
energy/cost accounting, Home heating, hot water, Garage control or learning
journals. Ordinary polling does not write forecast rows or a forecast-health
journal. User-approved session deadline state has a separate durable lifetime;
it does not require persisting hourly provider values.

The master exposes safe feed metadata through `providers.electricityForecast`
and the current bounded RAM snapshot through the separate forecast API. The
slave has no acquisition service or transient peer forecast channel; it
reports the feed as unavailable on the read-only instance instead of deriving
current predictions from copied history. No prices are added to replication.
Promotion starts the ordinary master acquisition pathway and requests fresh
provider data. Restart likewise discards the transient cache.

## Chart and charger controls

The existing spot and all-in price lines continue into predicted intervals
with their usual colors and more widely spaced dots (`[1,8]`, compared with
published `[1,3]`). Existing price toggles control both portions. The chart adds
no date controls, presets or views: choose future dates with the existing date
selection. Predictions appear after the last published interval, even with no
vehicle connected. Gaps remain blank. Tooltips identify Forecast, the provider,
native hourly resolution and original download/model clocks. An optional feed
failure cannot delay loading recorded history.

**Electricity prices** separates **Prices** from **Price forecast**, with each
section's explanation below its heading. The **48-hour price forecast** has its
own availability and plain-text provider attribution. Forecast metadata shows
**Fetched** with the original acquisition time and age, plus **Published**
from the file's publication time. Weather forecasts use the same clock presentation, retaining
separate issue times and backup solar provenance. A status refresh never renews
these clocks. A forecast outage does not change published-price availability.
An enabled feed that is unavailable or out of date shows **Needs attention**,
including in the Electricity prices overview. Disabled feeds, a download in
progress and forecasts unavailable on a slave retain their neutral states.

Each eligible connected charger shares its existing footer with a compact
**One extra day** comparison button. Its two-line label shows the available
estimated saving immediately, including zero or an estimated extra cost, without
repeating the deadline. If current evidence cannot support a comparison, it shows
the limitation. A previous successful comparison for the same session and request
remains visible with its original calculation time during a failed refresh or
forecast outage; age alone does not erase it. Without such a retained comparison,
the estimate is unavailable. Green emphasis appears only when the joint comparison
supports a positive household saving after the uncertainty premium; other results stay
neutral. Opening the dialog changes no charging permission or selected plan.
The ordinary total-session estimate combines accrued published-price cost with
the current plan's estimated remaining all-in cost; it can include forecast
prices without changing the recorded bill. The comparison
shows remaining cost, estimated completion and modeled charging duration for
the current and next-day deadline. Charging duration includes only modeled
energy delivery, excluding pauses and waits for available capacity. The dialog
also explains both chargers' combined estimated impact and the separate
uncertainty allowance. Both alternatives use published and forecast prices on
the same basis. Their displayed costs include applicable transfer charges, tax,
margin and VAT; the uncertainty allowance guides selection and is not added to
the cash cost or saving. Already delivered energy is common to both choices.
Unavailable comparison data never becomes a zero cost or promised saving.
With an active allowance, the alternatives and planning allowances refer to the
earlier and approved deadlines. The uncertainty-adjusted result includes the
difference between allowances; the cash saving remains separate.

**Charging plan** within **Schedule & readings**, and **How charging works** in
**Help & setup**, explain that forecast periods
are estimates, that published prices replace them and that the schedule can
change when prices or capacity change. A forecast outage retains usable
published prices and the binding ready-by time; it cannot invent a future rate.

Prices need not reach the later ready-by time when both plans can deliver the
same required energy within the available priced horizon. The comparison labels
incomplete coverage and explains that later prices may change the saving.

**Allow one more day** is the separate affirmative action. It permits charging
at any economical time before the later deadline; it does not request a 24-hour
delay. The effective Ready by shows a red **+1 day** cue while the previous
deadline is still ahead. At that checkpoint the cue disappears and the approved
later deadline becomes the ordinary binding deadline. Only then can another
day be authorized through a new comparison and explicit action. Grants cannot
stack or renew automatically. **Cancel flexibility** before the checkpoint
restores the earlier deadline with best-effort charging if it is no longer
achievable. An explicit Ready by edit replaces the grant.

The shared dialog uses native keyboard/focus behavior, initially focuses Close
and returns focus to its opener. Admin and family-password users have the full
workflow: view and refresh, allow one more day and cancel an active allowance.
The same equipment, physical-session, request and control checks apply. Read-only
views can inspect available results but cannot approve or cancel an allowance.
The temporary cue clears on a local checkpoint timer and tab visibility change;
a new approval still requires current server session/revision validation.
The [charging planning contract](charging/planning.md) owns the durable
checkpoint, calendar-day, authority and outage behavior.
