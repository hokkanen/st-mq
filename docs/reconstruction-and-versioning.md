# Model reconstruction, corrections and software versions

This contract details [F1: current formats](../AGENTS.md#f1) and
[F2: reconstruction](../AGENTS.md#f2), under the repository's
[foundation authority](../AGENTS.md#authority-and-scope). It covers reproducible
learning, not a general archive of every historical control choice.

## What can be reconstructed

Given an intact committed learning journal, its saved configuration and initial
seed, the selected fireplace and sensor-correction revisions, and the matching
learning algorithm and software, replay must produce the same model checkpoint
at the same committed journal boundary. This includes learned coefficients,
estimated building and slab state, comfort references and learning evidence.
Live learning and reconstruction must use the same ordered entry function.
Checkpoints are replaceable caches with integrity digests and journal cursors;
they are not the only source of model history.

Retain the committed inputs, source context and configuration history needed for
corrected reconstruction from the supported seed. Telemetry CSV or fitted
coefficients alone are insufficient; a retention change that narrows the guarantee
needs an explicit owner scope decision. The deliberate
[Start fresh reset](pairing.md#reset-pairing) affects only intentionally discarded
local history. Reconstruction promises neither missing physical outcomes nor
receipt of attempted commands.

The persisted checkpoint is a compact manifest over shared, content-addressed
prepared fitting samples. Hydration restores the exact working checkpoint,
including invalid barriers, historical normalization and episode membership,
before applying the existing digest and journal-boundary checks. Numerical learning
and the supported algorithm do not change. Sparse recovery checkpoints use the
same representation and retain their source revisions and selection boundaries.
Prepared cache bodies do not replace the immutable journal, configuration, seeds
or recovery contribution/decision ledger. Reverting or restoring a recovery still
selects preserved source history and rebuilds only genuinely affected learning.

The slave dashboard reads a compact recorded-model display, not a working
checkpoint. At the pinned publication boundary it validates the current storage
manifest and resolves every fitting/episode reference through the digest index,
then returns only the displayed model, references, evidence and configuration.
It does not fetch or hydrate prepared sample bodies. Displaying those saved
values is not a body-integrity or reconstruction check: complete hydration still
validates every referenced body's digest and normalized contents, and explicit
full verification retains its complete checks. No history is removed or replaced.

In memory, the Engine owns a detached recursively immutable checkpoint. Its
canonical digest can be reused only for that exact owned graph; loaded, foreign
or mutable checkpoints still receive complete validation. New journal input or
source interpretation produces a new complete checkpoint, and transaction
rollback restores the previous owned graph. This does not alter the numerical
algorithm, stored representation, journal checks or reconstruction guarantee.

File-backed live controller updates commit ordered learning inputs in short stages.
A read-only worker constructs canonical samples and applies the same ordered
learning function without retaining the writer reservation while it computes.
Later ordinary journal entries do not invalidate an intact computed prefix;
source selection, sensor boundaries, native instructions and dashboard changes
fence the next control stage. A delayed update takes fresh control inputs before
dispatch. Simulation and in-memory stores retain the same synchronous ordered function.
No physical command depends on an uncommitted input or control stage. A failed
later stage leaves earlier committed inputs available for exact replay.

Ordinary controller updates retain one final model cache for their ordered
learning work. Small caches can commit with the final stage; larger caches are saved
in a worker only after the immutable learning inputs and control intent commit.
The worker preserves the complete current checkpoint, validates its journal
boundary and source selection, and never rewinds a valid cache of the same
interpretation. A correct cache may lag the current journal head; restart replays that tail.
Initial reconstruction has a separate, committed dashboard readiness boundary:
actual observations, saved choices and independently qualified safe controls do
not wait for the model. The published learned model stays absent until the full
controller view commits. Safe manual edits do not invalidate an intact canonical
learning prefix; source selection, corrections, measurement boundaries and epoch
changes still do. The subsequent control turn checks all current instructions
and native evidence. Existing restoration duties and fixed deadlines progress independently of replay.
An accepted cycle can continue from its complete saved planning basis while the
new canonical model remains unpublished; this does not seed or substitute for
the reconstructed learner. New-cycle automatic economics waits for the model.
One active save and one replacement candidate bound pending work. A failed cache
save retains the previous cache and all committed inputs, reports reduced restart
acceleration, and does not roll back an already committed controller update.
Correction and recovery publication keep their separate exact-head and atomic
source-selection checks.

Final correction and recovery publication runs in a storage worker, including
sparse checkpoint capture and the complete source-selection transaction. The
application reserves one writer-admission turn through commit and synchronous
adoption of the result in memory. It holds no main-thread SQLite transaction
while awaiting the worker. Reconstruction and catch-up continue alongside live
learning; only this final publication turn queues subsequent writes. Timers and
read-only requests remain available, but write-dependent work waits for storage.
Committed replay-ready notifications schedule publication between controller
updates, so catch-up does not depend on a later update having no new learning.
Ready correction admission and reconciliation, and final correction, recovery
and revision publication, use the queue's bounded control priority. Ordinary
queued observations cannot repeatedly age a verified restoration proof beyond
its bounded suffix before admission. Progress notifications and ordinary cache
saves retain normal priority. Queue fairness can still interleave a learning update, so the
exact-head fence and catch-up retry remain mandatory before publication.
A single latest publication receipt per input commits with the model. The owner
joins worker exit and checks that receipt before releasing queued updates, so a
lost reply or cancellation after commit still adopts the complete saved result.
If cancellation prevents the commit, the previous selection remains intact. A
completed commit is adopted even if cancellation arrives before acknowledgement.
Shutdown revokes the worker immediately and joins publication before closing storage.

A failed source-correction publication reports failure without retrying the same
candidate on each controller update. Restart or an explicit correction retry can
resume it. Successful inline saves, correction publication and an already-current
validated cache can clear an earlier cache warning. Stale results, rollback and
older saves cannot clear a newer unresolved failure or resurrect a superseded one.
These changes preserve the learning algorithm, source evidence, charging control
state and restoration duties; they add no schema migration or older-format reader.

Preserve a consistent backup of the full SQLite database and the corresponding
software version. The journal contains resolved learning inputs, configuration and
seed information; fireplace and sensor-correction events preserve the selected
interpretation. A temperature or telemetry CSV export alone does not contain this
complete record and cannot guarantee exact reconstruction. Imported CSV provenance
and interpretation remain unchanged. Original discarded polls cannot be recovered,
but are not required once their resolved learning inputs have been committed.

Replaying the same correction revisions reproduces the same interpretation.
Selecting a later correction intentionally reconstructs a corrected model, which
can differ from the model used at the time. The source events preserve earlier
revisions without rewriting the original measurements.

This guarantee is conditional on retaining those inputs and the corresponding
software. Corrupt or lost source history cannot always be repaired by replay, and
size limits or deliberate history removal can limit the recoverable interval.
Checksums detect accidental changes; they neither authenticate data nor replace
backups. A SQLite transaction prevents a partial checkpoint publication, but cannot
guarantee survival of every hardware or storage failure.

Existing control plans, observations, command attempts and available acknowledgements
remain useful evidence. Exact replay of every past choice is outside this contract:
we do not capture every transient provider response, scheduler state or complete
runtime snapshot. A recorded command attempt is not proof that the heat pump received
or applied it. Recorded observations, forecasts and outcomes remain evidence in
their own right; model replay does not recreate missing physical outcomes or turn
estimated savings into measured savings. Readback and measured behavior must remain
distinct from intent.

Heating-plan exploration keeps hypothetical snapshots only in bounded memory.
An explicit admin one-cycle approval is retained with the actual cycle's frozen
plan; qualifying completed episodes also carry that approval context in the
learning journal. Simulated alternatives do not add journal entries, consume
learning allowance or validate a duration. Actual observations use the existing
ordered learning updates and completion gates. This adds provenance without a
second learning algorithm or a comprehensive archive of hypothetical decisions.

## Coefficient history and local verification

The main database stores compact changes for all four model coefficients,
including their initial/fitted/retained quality, evidence and source meaning.
Ordered learning captures intermediate changes during each committed batch; it
must not flatten them to the final model or replay the whole journal merely to
record chart output. Database backups, exports and mirroring carry this history.
The read-only live worker returns at most 128 new coefficient changes inline.
Larger new tails stage one unselected generation through acknowledged bounded
pages, with final selection inside the Engine's existing source/control fence.
Reconstructing only a model cache skips a matching already-recorded coefficient
prefix. A local durable owner marker permits cleanup of an interrupted live
stage; it does not authorize selecting an unfinished generation.
The current tables `coefficient_generations`, `coefficient_selection`,
`coefficient_events` and `coefficient_segments` are journaled application data.
There is no sidecar chart history, build/rebuild action, continuous-upkeep setting
or coefficient-history storage budget.

Coefficient charts use indexed reads of the selected main-database history.
Selecting a view, series or date range never starts reconstruction or requires a
verification run. Unsupported inputs, genuine gaps and source provenance remain
visible; current values cannot fill earlier unknown history. A source correction,
history recovery, revert or restore stages the matching coefficient timeline
alongside its complete model checkpoint. Publication atomically selects both.
Pending, failed or abandoned staging leaves the previous model and history in use.
Reuse of an unchanged prefix still requires the current recovery/correction
proofs; delayed work cannot cross source epochs or override newer selections.

**History tools → Check saved learning** is an independent optional
read-only audit. It fixes a durable saved model and exact committed journal
boundary, replays from the supported seed, compares the complete checkpoint and
compares every recorded coefficient change and its quality/evidence semantics
through that same boundary. The target may lag the journal head or live in-memory
model. Results identify the checked journal entry and time, completion time and
source snapshot age, with model and coefficient-history agreement reported
separately. Result applicability is reported independently: a retained matching
transaction proof confirms the selected interpretation, a known source change
makes the earlier result outdated, and a pruned proof leaves applicability
unconfirmed. Compaction alone does not establish a changed interpretation.
Status reads use source metadata and retained checkpoint lookups, not full replay
or history hashing. A match proves reproducibility under the supported inputs and
algorithm, not physical accuracy. A mismatch never repairs the saved model or
recorded timeline automatically. Cold full verification remains proportional to
retained learning history, outside ordinary chart requests and control work.

Model agreement uses the exact canonical checkpoint comparison; it has no
numeric tolerance or additional field exclusions. A mismatch can retain matching
coefficient history while another part of the complete model differs. Per-stream
diagnostics report difference counts, finite maximum numeric deltas and at most
eight schema paths, with dynamic field names redacted. They do not publish saved
or reconstructed household values. Results also identify the replay's Node/V8
versions, platform and CPU architecture. CPU or runtime math differences can be
revealed by exact replay, but this does not establish the cause of a mismatch,
make it successful or exempt it from the F2 reconstruction requirement. Preserve
the source model and journal while investigating; verification never silently
repairs them. The local disposable verification database may retain a complete
comparison checkpoint and must receive the same privacy protection as source data.
Minor numeric-only differences may be classified as consistent with rounding.
This is diagnostic wording, not proof of the cause: the exact full-model result
remains a mismatch. Coefficient-history agreement is reported independently.

Only one verification job runs per instance. Administrators can start, pause,
resume, cancel or discard local verification work on a master or slave;
authenticated chart viewers can inspect status and results. Accepted work outlives
an open page. Requests retain their unique identities across uncertain replies
and are rechecked rather than silently duplicated. The strict action API accepts
only `action` and `requestId`; no chart-preparation or enablement fields exist.

Disposable verification progress, checkpoints, receipts and results live under
`<data directory>/temporary-model-verification/temporary-verification.sqlite`,
with an explanatory README in that owned directory. They live outside `/tmp`,
remain private, and are not essential backups or mirroring inputs. Complete
rolling progress is saved every five minutes of computation and on orderly
pause/shutdown; retain the two latest progress points. A single expensive ordered
entry may exceed this save interval. Restart may resume an interrupted running
job, while explicit pause remains paused. A new verification starts from the seed;
rolling points only resume that same identified run.

Every resumable run binds database identity, input stream, supported algorithm,
learning epoch, selected history, correction revisions and verified journal
prefix, together with its exact Node/V8 versions, platform and CPU architecture.
A runtime change requires discarding the disposable progress and starting a new
seed replay; saved prefixes cannot mix numerical environments. Source correction publication, recovery, revert, restore, divergent source
history or replica replacement that cannot preserve this exact interpretation
supersedes the run; it cannot silently switch to another target. Ordinary forward
learning outside an intact fixed target is not itself a changed interpretation.
Slave verification reads verified local publications in bounded leases and never
retains a main-database read transaction for the whole calculation. No verifier
write changes the source database or confers controller authority.

**Cancel verification** stops the job while retaining its temporary progress and
results for inspection. **Discard temporary verification data** is available only
when its worker is stopped, including a paused worker; it closes remaining handles
before removing the owned temporary data. The main journal, recorded coefficient
history, current model and backups remain intact. Corrupt or incompatible temporary
state is not migrated or trusted. Failures and superseded jobs remain terminal
until an explicit new action; there is no automatic retry loop.

The original coefficient-history change retained journaled layout 30 and the
numerical learning algorithm. The current append-only cycle-evidence format uses layout
32 as described below; numerical learning is unchanged. Incompatible development databases are rejected
before mutation; the runtime adds no upgrade ladder, permanent historical backfill
or old-format reader. Any specifically owner-approved, data-preserving preparation
of an existing installation is an external controlled operation under the exact
foundation exception, not a startup conversion or new supported historical format.

## Recording a correction

This is the standard method for correcting what recorded history means. Use it
whenever a past interval was recorded or interpreted wrongly, for example a
wrong equipment assumption, a mislabelled source or a known faulty reading.
Reuse an existing correction kind when one fits; otherwise add a new kind with
this method. Do not invent another mechanism.

Never do any of the following to correct history:

- edit, delete or re-insert recorded observations, journal entries or events;
- add a table, column or schema version for a correction (under [F1](../AGENTS.md#f1)
  that would make every existing database unsupported);
- add a startup repair pass, backfill, migration or one-off database script;
- change a current setting so that it reinterprets the past.

First decide what the correction affects:

| Affects | Method |
| --- | --- |
| Charts, energy totals, reports or other read-time interpretation only | A **dated correction event**, described below |
| Learning inputs, fitted coefficients or cycle assessments | The existing learning correction paths: [manual source corrections](#manual-source-corrections), sensor changes or [recovery corrections](#recovery-source-corrections), which replay and publish atomically under [F2](../AGENTS.md#f2) |

A correction that affects both uses the learning path, and read-time consumers
read its published revision. Committed learning entries keep the configuration
recorded with them; a read-time correction never alters learning replay.

### Dated correction events

A dated correction is one append-only row in the existing `events` table: a
dedicated event type and a JSON payload. The
[heat-pump power correction](configuration.md#auxiliary-heater-power-corrections)
(`heat-pump-power-correction`, implemented in `src/app/chart-heat-pump.js`) is
the reference implementation. A new kind provides all of the following:

1. **Payload.** Use a strictly validated, versioned payload with exactly these
   fields: `version`, `scope`, `from`, `to`, the corrected value or table and a
   human-readable `reason`. Reject unknown or missing fields. The interval uses
   epoch milliseconds and must already have ended; corrections never describe
   the future. `scope` separates physical inputs from simulation.
2. **Owner.** Record through one engine method behind an admin-only `POST`
   route on the master, using the server's ordinary mutation path (new routes
   get no family authority by default). The pair copies the event to the slave
   with the other events; no separate replication is needed.
3. **Precedence.** For overlapping intervals the newest correction wins. Undo a
   correction by recording a newer one that restores the earlier meaning (for
   example a nominal value); never delete an event.
4. **Reader.** Apply the correction when the data is read, in the owner of the
   affected interpretation, at the correction's boundaries, including when a
   boundary falls in the middle of a state. Rebuild from original source readings
   where a recorded derived value cannot express the corrected meaning. Unknown
   stays unknown: a correction fills no gap and never guesses a missing input.
5. **Disclosure.** Corrected output names the correction (a chart warning or
   point metadata) and keeps the original provenance. Add an event-log entry in
   `src/app/event-log-presentation.js`.
6. **Caches.** Include the newest correction event ID in every affected cache key.
7. **Tests.** Cover validation, refusal of unfinished intervals, precedence,
   boundaries, cached results, and unchanged original rows.
8. **Documentation.** Document the route and its meaning in the owning guide,
   link it from this section, and add a changelog line.

Current dated correction kinds:

| Event type | Corrects | Guide |
| --- | --- | --- |
| `heat-pump-power-correction` | AUX stage power behind heat-pump and auxiliary power charts and their energy totals | [Configuration](configuration.md#auxiliary-heater-power-corrections) |

## Manual source corrections

`fireplace_events` stores a load once and a removal once, with server timestamps,
input source and retry identifiers. The original load remains after removal, even
for an immediate mistake. This small uniform log avoids ambiguous deletion races.
A revision is the last included event ID for that source. A removed load contributes
no heat anywhere in that revision's corrected history; selecting an older revision
recovers the earlier interpretation. Raw observations and learning journal payloads
are never rewritten by the fireplace interface.

Learning derives fireplace inputs in memory from the event revision. Corrected
replay can change fitted parameters, reserve estimates and comfort/evidence state.
Affected cycle assessments lose their savings/recovery claims; their actual
observations, command history and original frozen forecasts remain recorded.
Coefficient charts read the recorded timeline reconstructed and atomically
published with the current corrected fireplace revision and the configuration
recorded with each journal entry. They describe reconstructed model history, not
a complete account of every model instance used by past decisions.

If no subsequent learning window consumed a load, removal needs no coefficient
rebuild. Otherwise a worker replays the corrected history while the existing model
continues serving control. Planning uses the corrected fireplace source immediately;
the temporary reserve observer is recalculated using the active coefficients.
The worker catches up new journal entries and must match both source revision and
journal head before the engine atomically publishes its complete checkpoint and
completion status. Newer corrections supersede stale workers. Pending work survives
restart. A failed worker retains the previous model and reports failure; restarting
the service or recording another correction retries it.

## Recovery source corrections

Current-format history recovery uses the same gap merge and ordered model replay
for paired computers and SQLite backups. Each operation records immutable
contribution ownership and source fingerprints. Records that were already local
are not owned by the recovery, and retrying a donor does not duplicate its evidence.
The recovery list includes interrupted operations with accepted contributions.

The recorder can extend a fresh source span without saving another observation.
A frozen donor continuation of the exact same original observation and span
start is additional evidence when its source clock, availability endpoint and report
count advance consistently over every overlapping local prefix. Recovery keeps
the complete donor span as a separately owned contribution; it neither rewrites
the original prefix nor divides an overlapping interval. Positive fresh report
spans are distinct from zero-sample admission boundaries, unavailable transitions
and contradictory observations, which retain the existing conflict rules. Retained
or cached reports and acquisition-only or audit-only inputs cannot establish this
positive fresh continuation.
Required journal references may then resolve to that admitted continuation, so
an intact usable donor window can replace a missing local window.

Coverage readers order actual source intervals by their starts, retaining ID
precedence for contrary transitions at the same start. Equivalent fresh spans
of the same original observation contribute one continuous evidence stream;
the most complete genuine source/availability continuation remains usable even if
its branch has fewer reports. Original report counts are never summed or
rewritten. A later local continuation or post-gap recording retains its original
ownership and cannot be masked by a higher-ID historical recovery row.
Original receipt and deferred-admission clocks remain separate. As-of readers
retain their current endpoint admission rules: a later compact endpoint cannot
hide an independently preserved known endpoint or renew an earlier source clock.

This corrects current evidence capture and recovery reference admission. Existing
committed numerical inputs and the ordered learning update are unchanged; replay
does not re-query these mutable coverage spans to reinterpret saved inputs.
The current algorithm identifier, journal/schema and same-version checkpoints
remain unchanged. No prior algorithm or payload decoder is introduced.

Revert and restore are explicit, reviewed source-selection revisions. Revert
excludes an operation's contributions and dependent learning; it never deletes
original observations, events or journal payloads. Later local recordings and
other accepted recoveries remain selected. Restore reapplies the retained source
where current evidence permits; local evidence acquired in the meantime wins
conflicts. Rejected fingerprints prevent a different snapshot from silently
reintroducing the same source. Logical provenance remains stable across local
record IDs and compact journal projections.

A worker stages exclusions and the affected journal suffix. It reuses a validated
sparse checkpoint and immutable prefix before the earliest affected input, then
replays the current algorithm over the suffix and catches up new learning. These
caches survive transaction compaction; recovery and reversal do not copy the
database or revisit unrelated older measurements. Cache reuse proves that source
selection and corrections leave the prefix unchanged. An early correction or a
missing usable cache can require replay from the supported seed; all required
inputs remain retained. See [SQLite learning recovery](sqlite-journal.md#learning-recovery-and-reversal).
Publication checks
the source selection, fireplace and sensor revisions, authority and journal head,
then atomically selects the new history, epoch, checkpoint and immutable decision.
A concurrent local observation that changes restoration conflicts requires a new
review. Until publication, control and charts retain the prior selection; a failed
revision leaves that selection intact. Published prior epochs and decisions remain
available as evidence. Abandoned unpublished projections may be discarded.

Accepted saves may finish after the restoration worker verifies its snapshot.
Inside the publication transaction, a bounded check can refresh that proof only
across changes which the same verification rules establish cannot change older
conflicts. It checks at most 64 appended observations and 64 coverage rows,
128 stream or cursor entries per set, and 256 KiB each for the proof and current
evidence. It retains original clocks and checks pending receipts becoming eligible
with time. Unknown, relevant or larger changes return to background checking;
they are never truncated or accepted from an unchecked version token. Full
conflict scans remain outside the final writer transaction.

Physical observations can be shared by multiple saved input histories. A revision
is refused if another input's selected journal depends on evidence it would
exclude; changing only the current model would leave that other history incorrect.
Keep the recovery active or use separate databases for those input histories.
Recovery does not silently translate or repair another input's saved journal.

Derived cycle savings and recovery-error claims become unknown when their inputs
or frozen model could depend on rejected learning. Original outcomes, observations
and frozen forecasts remain recorded. Recovery corrections never replay equipment
commands, revert configuration, grant control authority or erase restoration duties.
They correct the retained interpretation, not the physical actions already taken.

## Current formats and installation exceptions

Before the first actual production release, v1.0.0, [F1](../AGENTS.md#f1) permits
one current internal schema, algorithm, persisted-state, configuration and API
contract. A package-version edit alone is not a production release. Development
databases/checkpoints are disposable; an intentional owner database reset is an
operational action, not a reset-on-startup subsystem. Fresh databases initialize
directly with the final current schema.
Reject incompatible, malformed or nonempty unversioned databases before mutation,
with actionable fresh-start guidance; never delete, truncate, recreate, migrate
or overwrite them automatically.

Obsolete development representations have no compatibility promise: schema-upgrade
ladders, development backfills/repair passes, old-path migrations, old payload
decoders or algorithm interpreters, settings translators, renamed-field aliases,
mixed-version bridges, old runtime entrypoints and historical development-data
presentation. Current callers and unsupported-input rejection follow the current
contract; tests requiring an obsolete design do not preserve it. Unknown/retired
fields and payload versions fail closed at their boundary. Documented defaults
for genuinely absent optional current fields or new state do not recognize an old
shape. Old slots, associations, ownership or permissions cannot authorize a newly
configured actuator.

The sole historical format support is read-only import of v0.7.5 `easee.csv` and
`st-mq.csv`. Preserve source bytes/files, timestamp/unit meanings, missing/invalid
quality, row/file provenance, duplicate/idempotency handling and supported
interruption recovery. Normalize at this boundary into the current schema and
model-input contract. No v0.7.5 runtime, native database reader, configuration/API,
model engine, CSV live recording or second historical chart application is
supported. Unverified dialects and filename variants add no support promise. Use
synthetic supported-header fixtures; never rewrite owner source files. Re-import
permitted CSV rather than an old development database.

Current-version restart, same-schema backup/restore, deterministic reconstruction,
transactional publication, current-format correction/recovery, replica fencing,
supported external protocols/hardware, privacy, provenance and unknown states
remain supported. An earlier event in a current session is not an old software
format. Actively written `legacyOutstanding` restoration duties and standalone
SSH replication remain current capabilities regardless of naming. Semantic changes
may require a new current schema/algorithm and deliberate fresh start; they do not
require old interpreters, translated checkpoints, old fitted seeds or archives of
every development interpretation. Current corrections still require provenance
and atomic replay. F1 ends only at actual production v1.0.0, when the owner-approved
2026-10-07 [release upgrade policy](pairing.md#software-upgrades) applies; evidence,
database-preservation and authority safeguards remain.

Physical SQLite schema 37 and journaled layout 32 have separate identifiers.
They retain compact independent-evidence recording coverage and indexed
selected-period counter, completed/active cycle, temperature-receipt,
voltage-availability and per-signal energy-start reads, plus indexed manual
firewood, coefficient history, chronological coverage and bounded journal/recovery
reads. Fresh databases use this one current layout and matching genesis/hash
interpretation. Startup rejects incompatible physical schemas before mutation;
there is no older-schema branch, alternate journal decoder or automatic reset.
A pair cannot mirror or hand over between incompatible physical schemas.

The current Direct OCPP transaction state is version 6. Its bounded consumed
automatic Start contexts belong to one physical connection and survive restart.
Each transaction retains whether its original reply used automatic authorization,
so replacement of current attempt keys cannot change a historical reply's expiry;
an older or malformed transaction state is rejected before database mutation,
including during read-only inspection and full verification. This state contract
does not change physical schema 37 or journaled layout 32.
Native commissioning state uses its current version 1 codec at the same
pre-mutation boundary, including intrinsic scope validation; malformed setup
cannot pass database inspection simply because its adapter is inactive.

Home cycle storage separates one immutable frozen definition, immutable sample
provenance groups and ordered interval evidence from a compact mutable execution
header. The active-cycle state holds only its identifier. Ordinary updates append
new evidence and update bounded totals and replaceable predictor state; they never
rewrite an earlier observation tape. Recovery checks advance the same thermal
predictor incrementally. Final assessment and cache reconstruction stream bounded
pages in an admitted read-only worker during live operation. Original forecasts,
source clocks, gaps and journal replay inputs retain their meaning. A recovery
timeout starts at the executed reduction end, independent of reduction length.

### Approved installation-only schema changes

These closed, task-specific owner approvals under [F1](../AGENTS.md#f1) apply only
to the existing paired installation. They do not authorize conversions of other
databases, runtime migrations, generic backfills, old-format readers, mixed-version
bridges or a startup conversion ladder. Conversions approved from 2026-10-21 onward
use disposable tools outside the repository and Git. Verified backups and rollback
remain required.

- **2026-10-15 — chronological chart-coverage index.** One controlled,
  data-preserving physical-schema upgrade, retaining exact journal/history parity,
  unchanged table rows, original database/checkpoint identities and journal hashes.
  Full current validation precedes coordinated code/database adoption. This
  exception permits neither journal rehashing nor conversion to a later schema.
- **2026-10-21 — coefficient chart history.** One offline physical-schema conversion
  and historical population using an external disposable script. Preserve all
  existing source/learning history and transaction identities; verify backups and
  retain rollback before the paired installation adopts the schema.
- **2026-10-22 — bounded manual-firewood reads, schema 33 → 34.** Add only the four
  firewood indexes. Stop both applications; verify exact source/journal identity
  parity and preserve each node's own history, checkpoint, transaction identities
  and authority. Refresh only the replica's physical-file accounting through
  current publication helpers, preserving its accepted checkpoint and pairing.
  Fully validate the candidates with rollback retained. Journaled layout 30 and
  the learning algorithm remain unchanged.
- **2026-10-24 — compact Caravan recording evidence, schema 34/layout 30 →
  schema 35/layout 31.** Preserve all non-dehumidifier source and learning history,
  dashboard choices, electrical association/restoration duties and pairing
  identity/authority. Only incompatible dehumidifier state history and its recorder
  metadata may be removed; Caravan air and energy history remain intact. The
  operational replication journal may be reanchored with its original history in
  verified backups; the committed learning journal remains intact. Rehearse forward
  conversion and rollback, including newly admitted non-dehumidifier observations
  and control intent, before stopping both applications for activation.
- **2026-10-26 — bounded selected-period Energy checks and Home savings reads,
  schema 35 → 36.** Add only the counter-time, three cycle-selection, sparse voltage
  availability, signal-scoped energy-start, three sparse temperature-receipt,
  saved charging-report history and scoped equipment-time indexes. Preserve exact
  source/learning and journal row identities, unchanged checkpoints, dashboard
  choices, restoration duties and pairing identity/authority. Rehearse forward
  conversion and rollback, including new observations and control intent, before
  stopping both applications for coordinated activation. Refresh only replica
  physical-file accounting through current publication helpers; preserve its
  accepted checkpoint. Journaled layout 31 and numerical learning remain unchanged.

- **2026-11-04 — initialized Home model and continuous learning, algorithm 17 → 18.**
  One external offline adoption of the existing paired installation, with rollback
  rehearsal and verified backups before coordinated activation. SQLite schema 36
  and journaled layout 31 stay unchanged. Preserve observations, original learning
  values, forecasts, source clocks, database/pair identity and control intent.
  Resolved learning configurations may adopt the explicit historical starting
  profile; old derived checkpoints and coefficient projections are rebuilt under
  the new algorithm. The operational replication journal may be reanchored with
  its original chain retained in verified backups. This grants no runtime
  converter, mixed-version reader or lasting historical-format support.
  The owner subsequently approved the algorithm 18 → 19 equipment/sensor-epoch
  correction, then authorized further algorithm revisions needed to complete this
  same audit and rollout without repeated approval. Algorithm 20 includes
  unclipped observed response, free trials within a zero spending budget and
  treatment-scoped forecast checks. Algorithm 21 bounds native demand projection
  to its original observation span and phase, including AUX demand in the Normal
  counterfactual. Original algorithm-20 forecasts retain their label and cannot
  validate or calibrate the new predictor. The same backup, preservation, replay,
  rollback and coordinated-activation requirements apply. This remains a closed
  installation-only exception; ordinary startup rejects earlier algorithms.

- **2026-11-05 night — append-only Home cycle evidence, schema 36/layout 31 →
  schema 37/layout 32.** The owner explicitly approved external installation-only
  conversion and any further required schema conversion during this overnight
  audit. No conversion tool or historical decoder enters the repository. Preserve
  original cycle evidence, forecasts, all other household history, the committed
  learning journal, dashboard intent, equipment/session identity, restoration and
  pairing authority. Rehearse conversion, integrity, replay and rollback before
  coordinated activation; retain verified original backups. Operational replication
  history remains retained in the original backups when the new row layout is
  anchored. This grants no automatic migration or future upgrade ladder.
  The same overnight approval covers external conversion of Direct OCPP
  transaction state version 4 to version 5. Preserve original transaction
  evidence and every evidenced consumed recovery context without inventing
  attempts or connection boundaries. Keep verified originals and rehearse the
  current-state, unchanged-history and rollback checks before paired activation.
  There is no runtime older-state decoder or repository conversion tool.
  The same overnight approval covers external version 5 to version 6 adoption.
  Preserve every transaction, consumed context and original reply. Classify the
  original automatic-tag replies only from verified installation evidence;
  unknown historical classifications block adoption. After a derived-code
  transaction, rollback must retain the version 6 codec and original replies,
  rather than removing its marker or discarding newly recorded history.

- **2026-12-08 — Home fitting that can learn this house, algorithm 22 → 23.**
  The owner approved the installation-only conversion for the heating audit.
  Algorithm 23 learns the thermal coefficients cumulatively: each update adds only
  observations newer than the carried evidence, scores six-hour forecasts, learns
  house loss and heat response in log units and identifies a coefficient once this
  house's observations halve its starting uncertainty. It accepts an update that is
  no worse than the model planning would otherwise keep (within the unchanged
  absolute error limits), treats a modelled fire release up to 0.2 kg/h as a known
  input, never uses a fire's onset as evidence and never lets a failed fireplace
  update hold back the house terms. The algorithm was refined before any database
  ran it, so the approval covers this final form. SQLite schema
  37 and journaled layout 32 stay unchanged. Preserve observations, learning
  values and configuration, forecasts with their original algorithm labels,
  source clocks, database and pair identity, restoration duties and control
  intent. Derived checkpoints and coefficient histories are rebuilt and the
  operational replication journal is re-anchored, with the original chain kept
  in verified backups. The slave receives a fresh verified snapshot. This grants
  no runtime converter or mixed-version reader.

- **2026-12-13 — learning that never resets, algorithm 23 → 24.**
  The owner approved the installation-only conversion and its paired deployment.
  Algorithm 24 keeps every learned coefficient, its carried information,
  validation, action response, energy calibration, counter and comfort reference
  across equipment, treatment, source-model, slab-prior and indoor-weight changes
  and native ROOM edits; only configured, unlearned inputs follow the settings,
  and an indoor-weight change is a measurement boundary. Recorded ROOM-change
  context entries remain in the journal without changing learned state; new
  ones are rejected. SQLite
  schema 37 and journaled layout 32 stay unchanged. The same preservation,
  rebuild, re-anchoring, verified-backup and fresh-snapshot terms as algorithm 23
  apply. This grants no runtime converter or mixed-version reader.

- **2026-12-24 — Normal demand that follows the weather, algorithm 24 → 25.**
  The owner approved the installation-only conversion and its paired deployment
  for the heating audit. Algorithm 25 lowers the assumed response of Normal
  compressor demand to the room from about 1 to 0.15 of full output per °C and removes
  its response to modelled stored heat, because the heat pump controls its water
  temperature from the outdoor temperature. Learned house coefficients, action
  responses, energy calibration, counters and the comfort reference are rebuilt from
  the unchanged journal; responses learned as a ratio to Normal demand adopt the
  corrected denominator. SQLite schema 37 and journaled layout 32 stay unchanged.
  The same preservation, rebuild, re-anchoring, verified-backup and fresh-snapshot
  terms as algorithm 23 apply. This grants no runtime converter or mixed-version
  reader.

## Version discipline

[F9](../AGENTS.md#f9) and [production upgrades](pairing.md#software-upgrades)
define release-owned continuity from the actual v1.0.0 production baseline.
Original observations, frozen forecasts and correction provenance keep their
historical meaning; learning changes explicitly identify retained evidence,
supported rebuilds or a new learning epoch.

The 1.0.0 Home learning algorithm is `committed-house-v25-weather-following-demand`,
with thermal model version 4. A fresh database uses the explicit initial seed.
An intact database from a private build with the same schema and algorithm can
carry its existing history into 1.0.0. Incompatible development databases remain
outside the production upgrade path.

The journal saves the resolved learning configuration, including the relative
ROOM preheat increase, shared recovery-hold duration, source assumptions and
selected-slab priors. The actual ROOM increase respects the native setting limit;
recorded heat delivery remains separate from the requested action. Action evidence
is matched to the hydraulic treatment used throughout charging, reduction and
recovery. Configuration and equipment changes never discard learned evidence.

One hydronic coefficient acts on routed space-heating compressor heat plus AUX
heat. Compressor thermal and electrical estimates remain separate. Domestic
hot-water production contributes zero to the space-heating thermal input by
explicit simplifying assumption. The optional slab has a persistent latent
state, fixed material capacity, room exchange and ground exchange. Configuring it
allocates selected material from the seeded reserve unless a separate remaining
capacity is supplied. Ending the override does not reset stored heat or remove its
forecast uncertainty. No slab coefficient is fitted automatically.

Fitting requires independent input evidence. Genuine temperature endpoints,
complete source-report coverage and causal thermal warmup are preserved in replay.
Repeated held readings do not add independent fitting targets; the original heat
input windows continue to integrate between reports. The initial reserve is estimated over a preceding six-hour prefix using bounded
reserve hypotheses and the recorded heat inputs. That prefix is excluded from
fitting and validation scores. Initial state selection never uses the endpoint
it is predicting or any later observation. The bounded episode cache retains the
prefix. A new aggregate endpoint requires a genuine source update; partial room
updates receive only their newly observed weight, while all-held values earn no
independent target. Complete retained heat segments can span a sparse genuine
endpoint interval up to 24 hours (at most 2,048 segments); raw acquisition/reporting
gaps remain unscored. Up to ten continuous minutes of missing equipment inputs
can carry bounding thermal states across a gap with covered outdoor input.
Reported indoor-only interruptions up to 30 minutes can preserve causal state
with their original heat-input windows. Neither interruption supplies a fitted
endpoint. Unsupported inputs or measurement-epoch changes remain barriers.
The chronological training split rolls with recent samples, with a 12-hour
embargo before validation. Earlier archived cycles cannot hold that split back.
The recent sample cache and retained episode count remain bounded, with up to two
additional hours of input windows for a delayed genuine endpoint. These are
checkpoint fitting caches, not duplicate source journals.

Configured sensor membership and weights do not change when a reading is missing.
Held values retain their genuine source and receipt clocks, lineage and recorded
report-coverage contract. Required reporting gaps and acquisition failures exclude
those intervals even if telemetry later recovers. A reconnection can end a
transport-only gap only when the genuine reading remains valid and its saved route
matches; it never creates a new temperature observation. Configuration and
reporting-policy changes are recorded at their effective time. Room estimates
are control-only: no inferred temperature enters the learning journal as an observed
endpoint, trains the thermal/reference learner or supplies validation outcomes.
Journal admission and both learners check explicit estimate provenance as well
as quality flags. An incomplete contributing-room report remains a thermal
barrier even when a numeric endpoint survives beside that coverage failure.
The comfort checkpoint contains one aggregate reference and its bounded continuous
learning state, including supported duration, latest evidence and intervention
settling. Ordered updates preserve the same result across restart and replay.

Sensor changes and reversals are compact immutable journal events. A sensor change
masks only the changed sensor during its settling period and prevents thermal
intervals crossing the boundary. Existing coefficients, validation, completed
episodes and comfort references remain available for gradual recalibration.
Outdoor changes keep unrelated indoor measurements. Current live and committed
outdoor selection uses FMI with Open-Meteo fallback, excluding noisy H66 reports. These source and continuous-reference semantics form the current algorithm;
old development learning checkpoints require a deliberate fresh start, not an
old-algorithm interpreter or automatic migration. Corrected replay uses the same pure
eligibility projection as live learning. It may recover preserved measurements
behind a reversed settling period, but cannot erase actual reporting gaps or
replace original frozen forecasts. Rebuilds pin correction revisions and the
journal head, catch up in the background, and atomically publish a verified
checkpoint while control remains available. Pending rebuilds survive restart.

Changes to numerical interpretation, training selection, corrections, seeds or
fitting rules require an explicit learning algorithm identifier change and replay
tests. Configuration changes are recorded with their digest and snapshot. SQLite
schema versioning is separate from learning algorithm versioning. A journal whose
algorithm is unsupported must be reported as such, never silently reinterpreted.
Historical CSV imports retain their source meaning and timestamps.

Learning never resets. Equipment power, treatment, source-model and thermal-prior
changes keep the learned coefficients, their carried information, validation,
action responses, energy calibration, counters and the occupied temperature
reference; new observations continue to update them. Only configured, unlearned
inputs follow the new settings: the source performance map and the optional slab
geometry. These changes do not imply a replaced temperature sensor or start
sensor settling. A changed indoor weighting definition is a measurement boundary
that no thermal interval crosses; actual sensor corrections keep their recorded
boundaries. Wrong historical settings are fixed with dated corrections and
replay, not by discarding learning.

Source events are stored once, input projections are derived and rolling state
remains bounded. Do not add repeated full histories, per-minute model snapshots or
comprehensive decision-input archives without an agreed scope and storage budget.
Retrospective firewood benefit remains a read-only estimate under the corrected
model; it is separate from a forecast saved before execution or measured savings.

## Garage control and original history

Garage has no learned heat model or automatic savings planner. Its manual
mode, normal target and warm-up advisory are current device-bound state. The
heat-pump controller and protection sender retain their local
target/protection state independently. Neither a model reset nor a copied
database authorizes commands or manufactures protection reserve. Original
measurements and generic historical journal/events remain unchanged; there is
no old Garage algorithm interpreter or coefficient replay. Home's
reconstruction guarantee above is unchanged.
