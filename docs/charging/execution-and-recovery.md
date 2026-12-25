# Control execution and recovery

[Charging overview](../charging.md) · [Code map](architecture.md)

This contract owns session authority, native instruction precedence, interruption and restart. Backend-specific command protocols live in the [Easee](integrations/easee.md) and [Shelly](integrations/shelly.md) integration guides. Temporary identification obligations are specified in the [identification contract](identification.md).

## Session requests and readiness

A session edit requires the current physical association, session ID and request
revision. A stale browser or cable swap cannot apply it to a replacement
connection. Restart retains only the same valid scope. Configured defaults,
explicit session edits and observed vehicle fields remain separate.

Vehicle-feed loss does not suspend ordinary scheduling from valid session/default
inputs; proposed periods remain visible. Active identification actions retain
their own progress and recovery status. An OCPP connection awaiting a transaction
can also show proposed periods alongside pending approval, without claiming a
profile was accepted. Plug-and-charge approval requires the price plan or a
permitted charging action to call for charging.

An explicit Identify retry can supply a new once-only recovery context for our
own refused automatic Start. Passive identification still waits for the ordinary
charging program; the retry itself does not override its periods or independent
native instructions. Consent becomes usable only after the Identify action
commits and expires when that attempt ends, its adapter changes or the process
restarts. All consumed contexts remain recorded for that physical connection,
including uncertain dispatch, so ending a retry cannot rearm an older attempt.
The bounded history fails closed when full; only a confirmed newer physical
connection can replace it. Ordinary authority, fresh evidence, native protection
and dispatch-time checks remain required.

A newly selected, current-session identification current preparation or probe
can interrupt an older native controller wait for an economic plan, just like
its due Stop or return. Current preparation alone grants no Start permission.
Only the planning wait is interrupted; an active native RPC retains its owner.
The attempt keeps its original deadline and energy allowance, and native
readiness, session scope, instruction precedence and authority are rechecked.

Received vehicle reports waiting for database admission do not end an existing
scoped identification probe or minimum-current test. The attempt keeps its
original elapsed-time and energy accounting while those reports remain
unavailable for matching. Native identification work rechecks the queued input
before another Start or current-setting command. An original due Stop or
restoration remains actionable. Failed admission, actual feed loss, an admitted
departure or changed scope/instruction retain their normal effects; no pending
report can create a new probe or identity. Independent Charge now permission
does not depend on identification evidence.

An already approved OCPP Start keeps its original scoped permission and expiry
while a received report waits for admission. Its incoming automatic Authorize
or StartTransaction waits outside the database writer for at most the original
permission or native request budget, then rechecks current authority, connection
and instructions. Pending input cannot renew that budget. A recorded transaction
reply remains immutable. If startup exhausts its budget, its failure remains
visible after identification ends or the service restarts; a future economic
period is not evidence that the failed Start is still awaiting approval.

For an already commissioned Easee Direct OCPP connection, authenticated local
readiness and valid saved equipment/session authority are sufficient for normal
operation without an Easee cloud reply. This includes scheduled charging,
Charge now, permitted identification, new connections and restart recovery.
Missing or expired supplementary cloud data does not itself deny approval and
is never relabeled as fresh evidence that no native instruction exists. Local
faults, authorization requirements, observed later external instructions and
unresolved restoration remain separate restrictions. See
[Easee cloud outages](integrations/easee.md#easee-cloud-outages).

## Automatic takeover and native instructions

**Charge now** clears a dashboard Pause and releases the controller's scheduling
delay for the current connection without changing the Automatic preference. An
observed external Stop or supported native schedule requires the displayed native
instruction token and confirmed takeover; it is explicitly superseded, including
an earlier Shelly SYS permission hold. Fresh Charge now requests are independent
of the scheduler's retry budget. Current
ceilings, faults, authorization and vehicle restrictions remain binding. It works with
Automatic off. Turning Charge now off returns to Automatic and enables it if
needed in one committed, connection-and-request-scoped action. A confirmed native
refusal or exhausted Charge now startup recovery uses this same OFF transition;
no separate failure mode, retry button or scheduler budget reset is added.
Temporary current shortage and uncertain command results retain the immediate
request with their reason visible. A stale browser
cannot cancel a newer request or a replacement connection. Unplugging ends the
override. A newer positively observed external Stop also ends that request.
Confirmed control readiness remains required.

Charge now and Automatic OFF reach the selected charger without waiting for an
economic calculation. Returning to Automatic still waits for the current plan
and the selected charger's native result. These actions queue joint-allocation
updates for the peer, but their completion does not wait for the peer's native
work. Each charger retains its own authority, connection and instruction checks.

A confirmed Shelly program's finite period end remains an owned Stop while a
replacement economic calculation is pending. Only that controller's planning
wait may be interrupted; an active native operation keeps its owner. Fresh native
readback, current session and intent, manual instructions, schedules, pending
uncertainty and command guards still apply. The accepted gap supplies no new
Start permission. After confirmed Stop and fresh noncharging evidence, the
accepted program continues to govern while replacement planning returns no
result; an absent plan cannot release its gap. After that Stop, the
existing idle-current rule may apply the configured fallback within tighter
limits without waiting for the same calculation. If physical idle is confirmed
on a later read, only the exact acknowledged same-session Stop and its unchanged
native instruction retain this fallback path; false permission alone does not.
An unrelated reply still awaiting admission uses the adapter's existing bounded
input wait before another setting can be dispatched; it does not abandon the
return or bypass fresh instruction, session and native-limit checks.
The shortcut ends once the legal idle setting is confirmed, or no positive
current return is required, so ordinary replacement planning can resume.
A later display proposal does
not replace the accepted execution; a newer instruction or accepted replacement
retains its normal priority.

The Automatic switch saves the scheduling preference. It stays **ON** while
manual control has priority. With Automatic enabled, a new confirmed physical
connection takes automatic control and supersedes earlier charger instructions
and native charging schedules, including recurring schedules. A genuinely missing
saved session follows that policy after fresh connection evidence; unreadable or
invalid saved state cannot authorize takeover. Restart and network reconnection
preserve a known session's automatic or manual ownership. A later external change
has priority for that connection; unplugging ends that manual scope. Changing the
Automatic preference alone does not take over an already established session.
Cloud unavailability neither creates such a later instruction nor erases one
already observed. A returning cloud observation retains its original source time
and session association; receiving it again does not make it a new instruction.
For Direct OCPP, an actual `StopTransaction` reporting `Remote`, `Local` or
`DeAuthorized` also preserves a stop restriction across same-connection restart
and blocks replacement Start. An owned profile pause, missing stop reason or
generic suspension does not supply that evidence or identify who acted.

For an owned OCPP pause, a later generic Charging status alone cannot establish
a release. Current guarded composite readback must also show that the effective
zero interval no longer applies, followed by unchanged native connection,
transaction and instruction evidence. Contradictory status while zero remains
effective withdraws physical confirmation without clearing the profile. Pending
own writes and failed or obsolete readback retain uncertainty; independently
observed source-timed Stop and schedule changes keep their normal priority.

**Use automatic** is a separate, explicit new
instruction: enable Automatic, end Charge now and dashboard Pause, supersede the observed manual
Start/Stop, supersede Shelly's adjustable session current choice when its limiter
is enabled, and disable supported native charging schedules. Those earlier
instructions are not restored after the session, unplugging or restart; a new
external instruction takes priority again. Returning to the price plan may keep
charging paused until a cheaper period. The action is available only for the current connection and control authority.
Pending, blocked and unconfirmed outcomes remain distinct; success requires
charger readback.

An acknowledged Start or Stop retains its command correlation after the pending
write completes. A fresh, verified `Sys.GetStatus` observation from the same boot
bounds the command interval in native time using its whole-second precision and
original request/reply clocks. The command retains that evidence across restart.
This avoids requiring device and application clocks to land in the same second.
Command publication and acknowledgement use their actual transport timestamps;
queueing or writer delays never move the acknowledgement or widen that interval.
Matching still requires the same value, physical session and boot, plus correlated
readback requested after both acknowledgement and notification receipt. SYS off/on
recovery can retain an earlier acknowledged Start without labelling it an external
Enable. Current-limit confirmation and identification duties use the same evidence.
A takeover that prepares identification current also joins delayed input and
rechecks that exact acknowledged current command before continuing. A later
native current or permission instruction still blocks the remaining Start.
Without the clock observation, strict same-second checks remain. A notification publication clock is distinct from its setting update clock; late
publication alone is not another instruction. Missing acknowledgement, another
boot, an opposite value or a later independent instruction
retains ordinary restrictions. Original source and receipt clocks remain unchanged;
there is no fixed clock-skew grace period. A temporarily unavailable clock check
retains a possible own echo for confirmation instead of inventing a manual
instruction; an independent Stop still proceeds through normal priority.

### Dashboard Pause

The owner approved this lasting Pause policy and the scoped Charge now takeover
of an earlier external Stop, supported native schedule or Shelly SYS permission
hold on 2026-10-15.

**Pause charging** records a current-connection instruction before native dispatch.
It clears Charge now, preserves Automatic and session battery/deadline choices,
and stops both scheduled charging and immediate charging. Its own source and
request clock remain distinct from observed external Stop evidence. Admin and
family users share the same scoped action. A stale browser, changed equipment or
replacement physical connection cannot receive the request.

A Shelly reply waiting for storage or bounded source-clock admission does not
withdraw Pause eligibility while its committed connection observations remain
fresh and healthy. This admits only the scoped dashboard instruction. Native
dispatch still waits for input admission and rechecks the session, authority,
readiness and newer instructions; failed admission or actual evidence loss does
not acquire command permission.

The hold survives restart, transport reconnect, transaction rollover and ready-by
expiry. Changing the Automatic preference does not release it. Confirmed unplug
ends the scope; reconnection follows that equipment's saved Automatic preference.
Use automatic returns to price scheduling; Charge now returns to an immediate
request. A later positively evidenced external Start/Resume supersedes the hold
and yields to external control. A generic charging status, authorization retry,
schedule expiry, poll or Shelly system permission transition is insufficient.
An external tap that supplies no distinguishable evidence cannot release the hold.

Pause bypasses economic calculation waits and blocks identification Starts while
preserving owed current restoration and uncertain native commands. Joint planning
withdraws promised service for the paused request; actual load remains accounted
for until native and physical evidence establish stopping. The UI distinguishes
Pause requested, and Paused until unplugging. Acknowledgement
alone proves neither stopping nor release. Returning to a waiting automatic plan
must establish its restriction before removing the user hold.

The native implementation uses an owned Shelly permission-off command, Easee's
session Pause command, or a non-expiring OCPP transaction zero profile. Only the
OCPP session-pause purpose has no timer: economic and identification restrictions
retain their existing expiries. The runtime hold survives transaction rollover
and withholds new Start permission until properly superseded. All native cleanup
remains scoped to the owned instruction. No equipment-wide disable or far-future
economic deadline stands in for the user instruction.

A received Shelly observation that is awaiting persistence or its source time
may settle within the existing native command timeout. The action then checks
the original displayed connection and instruction again. A timeout, failed save,
newer instruction or changed connection does not become permission to dispatch.
Waiting and the native reply share the original command budget.

Ordinary local OCPP refreshes preserve an unchanged authorized start and an
established confirmation while their original evidence remains valid. They do
not renew evidence clocks. Changed control intent, contrary native readback,
expired evidence or a lost connection withdraws that permission or confirmation.
Changes only to displayed cost estimates do not revoke an otherwise valid start.

Persisted ownership and runtime vehicle evidence use the same current validators
at database startup and controller construction. Unknown fields, malformed
restriction objects, incomplete manual scope and unordered physical evidence
reject before the database is changed or an equipment connection starts. Missing
manual deadlines and retired schedule fingerprints are not repaired or translated
into current control permission. Valid same-version restart, pending native
instruction recovery and known later external instructions remain supported.

Easee cloud economic scheduling checks the 10-minute minimum before
preparing a different future delay. A closer proposal can retain only an
unchanged same-connection owned program within current limits; otherwise it
remains unadopted. The adapter's immediate pre-request refusal may establish that
one exact prepared install was not dispatched and permit its cleanup plus one
fresh read. Request or readback failure never supplies that proof. Original
execution, release times, missed pauses and native instruction priority remain
separate from the rejected proposal.

A confirmed unplug clears an unchanged application-owned cloud delay through
the same guarded native readback even when its scheduled start has passed.
Elapsed time does not prove that the native schedule disappeared. Lost command
authority, a native Stop and an uncertain cleanup preserve the remaining duty
across same-version restart; a different external schedule remains untouched.
This cleanup neither starts charging nor grants authority to a new connection.

Shelly current adjustment has independent permission through `limiterEnabled`.
It remains active with Automatic scheduling off. A current setting carried into
a new confirmed physical connection supplies initial device readback, not a
permanent external ceiling. An external current choice made during the current
connection retains precedence across restart and transport reconnection until
unplugging or explicit **Use automatic**. Ordinary polling, the Automatic switch
and Charge now cannot clear it. Confirmed controller current writes are owned
commands, not new external instructions. Clearing a session choice permits the
normal limiter to calculate its next setting; it does not start the vehicle or
override hardware, configured electrical or vehicle restrictions.

For local OCPP, a handover that needs an economic wait must first install and
confirm its zero-current pause before clearing the existing native stop. A failed
step keeps the handover blocked. Its message identifies the failed operation and
distinguishes a timeout, cancelled command and protocol failure. Session reports
retain the supported error code and operation for later diagnosis; older generic
failures cannot establish which of those causes occurred.
An ordinary local handover with no observed contrary restriction does not need a
cloud preflight or a fabricated native schedule readback. Locally supported
recovery uses local command confirmation. A positively identified native
dynamic-current zero Pause is separate: its cloud Resume recovery may remain
unavailable during a cloud outage, and zero power alone never authorizes that
operation. It is not the OCPP profile used by ST-MQ's economic scheduler.

Automatic and explicit handover are bound to the current equipment, connection, request/control
revisions and observed native instruction. A newer observed instruction fences
it. Charger APIs do not supply an atomic cross-client lock: a concurrent external
edit must still be detected through source clocks, schedule revisions and
readback. Observed stop/enable changes do not prove which app or person caused
them. Shelly's native command-source evidence distinguishes same-value `sys`
refreshes from newer external instructions. A system refresh preserves existing
ownership only when no intervening permission change was observed; a Stop followed
by Enable cannot disappear because one poll sees the same final value.
The owner-approved [system permission exception](#shelly-system-permission-changes)
classifies fresh `sys` changes separately while preserving the observed edges,
physical permission and their provenance. Other observed external instructions
retain priority. Detecting a repeated
selection of the same value requires newer native instruction evidence. If a
repeated Shelly Stop leaves the value `false`, source `rpc` and update timestamp
unchanged, the status API cannot distinguish that command from the existing
automatic pause. Polling freshness cannot supply the missing instruction. This
is an unresolved detection limitation; genuinely observed native Stop still
prevents automatic resumption. Missing provenance is not attributed to the application.
Vehicle timers and targets, faults, electrical limits and authorization
remain authoritative. Unsupported native charging schedule shapes stay visible as
blocked rather than being silently removed. Shelly jobs require a direct call to
the discovered Start permission to establish a charging schedule; unknown or
maintenance jobs alone grant no charging priority and remain untouched.
See the [Easee takeover constraints](integrations/easee.md#ownership-and-manual-controls)
and [Shelly command contract](integrations/shelly.md#mqtt-and-commands).

## Shelly system permission changes

The Top AC Portable profile has produced `sys` false-to-true start-permission
sequences after confirmed application Starts, including ordinary charging long
after connection with native Auto charge disabled. On 2026-10-04 the owner
explicitly broadened the earlier first-start exception: fresh supported `sys`
permission changes are device transitions at any connection age and current,
including repeated cycles and changes outside identification. There is no plug,
first-Start or ten-second eligibility window.

Classification and physical permission remain separate. A genuine device Stop
blocks ordinary replacement Start while permission is false or unknown. A fresh
explicit **Charge now** takeover may supersede an earlier witnessed hold after
fresh readiness, zero draw and current preparation; a newer transition still
fences dispatch. The bounded startup recovery below is the only unattended
exception. Fresh true permission can clear only that device hold; it does
not supply automatic authority, clear a separate native Stop, or itself request
another Start. A false-only hold outside eligible startup recovery has no retry
timer. Restart preserves the
restriction until fresh device evidence resolves it; a restored record cannot
manufacture a new physical connection, observation or control permission.
Explicit **Use automatic** also supersedes the reviewed hold when adopting its
current false permission into an economic wait. This does not claim a native
Enable or measured charging; a later SYS interruption retains its restriction.
An initially observed false setting on a new connection, with no intervening
device Stop, is not such a hold. Normal connection authority can still start a
charger whose native Auto charge is disabled.

A known device permission hold takes precedence over allocation and vehicle-start
restrictions in charging status; the current limiter keeps its separate reason.
Uncertain commands and outstanding current-restoration duties remain visible.
The dashboard distinguishes a known charger Stop from missing command confirmation
and can show evidenced target attainment without clearing the hold.

A same-value `sys` refresh of an uninterrupted, application-owned Stop preserves
that pause and its original resume deadline. A true edge interrupts its physical
confirmation, even if a later false edge arrives in the same batch before polling.
That sequence cannot furnish continuous application-owned stop evidence or a new
BMW identification witness. Valid earlier historical evidence stays unchanged.
Effective command source follows the native partial-notification contract; omitted
unchanged attributes do not create new provenance. Retained, stale, unknown or
invalidated readings cannot release a hold or supply new control evidence.
Events admitted and saved while fresh retain their historical meaning after an
outage: a recorded interruption still invalidates the earlier continuous pause,
and a held Stop still needs a fresh correlated query before release.

Identification may continue through a device permission cycle only within its
existing attempt, current-test/probe deadlines and energy allowance. The cycle
does not renew a deadline, create another attempt or authorize an extra Start.
Original expiry and current-restoration obligations still apply. Fresh physical
zero remains necessary before raising current while stopped.

### Startup retry recovery

For the identity-checked supported EVSE profile, a fresh SYS false within 60 seconds
of an acknowledged ordinary scheduled/Charge now Start can arm recovery. Probe,
identification and restoration Starts never arm it. An independently requested
Charge now Start remains ordinary charging while a minimum-current comparison
observes it. Its bounded startup recovery does not renew the comparison deadline
or override an owned identification pause or restoration duty.
Three retries wait 10, 30 and
60 seconds after successive confirmed failures; the incident expires after five
minutes. Repeated false refreshes do not renew a timer. At most six scheduled
retries may be sent in one physical connection. Each explicit Charge now ON has
its own three-retry budget and neither consumes nor resets scheduled retries.
Counters, scope, deadlines and admitted incident events are durable across process
restart, transport reconnection and paired handover. Only confirmed unplug or
changed physical identity ends their connection scope.

A retry uses the normal controller/current preparation and command path. Its
budget is durably reserved before publication. A recorded attempt alone does not
prove dispatch, acceptance or physical charging. Fresh native false, physical zero,
live authority/readiness and an actual open requested period are required.
Dashboard Pause, a later external instruction, schedule closure or scope change
cancels recovery. Electrical/native/vehicle restrictions and uncertain command
outcomes retain their usual fences. Capacity shortage defers dispatch; it is not
itself a native refusal. Native self-recovery avoids unnecessary retries. Recovery
success requires true permission plus native charging and independently fresh
positive measured power for sixty seconds; an ACK alone is insufficient.

On exhaustion the incident remains visible. Charge now turns OFF through exactly
the normal return-to-Automatic transition. An open scheduled period may then use
its own remaining retry budget; no special post-failure cooldown or hold is added.
A fresh explicit Charge now always permits a new scoped attempt, independent of
the automatic budgets, while normal protection and command-confirmation apply.
The source `sys` cannot distinguish every intentional native Stop from the
observed startup failures; the owner accepted that bounded ambiguity on 2026-10-22.
See [modularity and removal](shelly-compatibility.md).

Other native instructions, current reductions, schedules, faults, authorization,
vehicle restrictions and electrical limits retain their existing authority.
Unknown command outcomes remain fenced until the
[check of an unanswered command](#unanswered-shelly-commands); a system event cannot retroactively
acknowledge an uncertain application write. Queue and persistence failures retain
their conservative command gates.
An already acknowledged Start can be reconciled by fresh, matching native
permission from a correlated query after acknowledgement, with the existing
native timestamp checks, even when the device now reports `sys`. A later
confirmed SYS Stop supersedes that acknowledged Start and retains its device
hold, including when an earlier application-owned pause has not yet been cleared.
Neither case repeats Start or renews identification. Resolving the command lets
the original probe stop and current-restoration duties proceed; restoration
remains bounded by available capacity, including the configured fallback.

The exposed source is not a reliable actor identity. An independent native action
reported as `sys` can receive the same classification; the owner accepted this
ambiguity when widening the exception. No firmware cause or firmware fix is
claimed. The separate limitation detecting a repeated native Stop while permission
is already false remains as described above.

## Confirmed charging and pauses

A matching, physically confirmed local session Pause is shown as paused even
while its compact witness save finishes. That presentation does not complete
the save or grant a command lease. Pending native commands, errors and expired
evidence retain their independent confirmation gates. Command authority remains
separate from observed stopping; public status does not invoke its callback.

An open charging period can show **Charging is allowed** while the connected
vehicle draws no power. A later planned period does not mean the current one
has paused. **Paused between periods** requires the controller to confirm the
pause; a pending transition is shown as unconfirmed, with the next planned
period kept separate from that confirmation. **Reported allowance** is the
Equalizer's current allowance, not actual draw or proof that a scheduling pause
has taken effect. Vehicle timers, limits and other native restrictions still
apply during an open period.

Both native expiring pauses and application-managed pauses use the same confirmed
pause wording. An application-managed pause needs current session ownership,
confirmed disabled start permission and fresh physical noncharging evidence.
Its next charging period still requires the application to resume the charger.
Shelly permission/schedule confirmation is independent from current-setting
confirmation and physical current response. A routine pilot adjustment does not
erase an accepted schedule or confirmed permission. Unresolved current writes
remain separately visible and block further commands until reconciled; a lost
connection, changed permission, uncertain Start/Stop or changed physical session
still invalidates the affected instruction. Physical pause confirmation keeps
its own zero-power evidence and cannot be supplied by a current-setting reply.
The [idle current policy](current-allocation.md#current-steps-dwell-and-dispatch)
keeps stopped-charger settings stable without removing current allocation or
restoration responsibilities.

An ordinary OCPP pause installed while already suspended can use fresh zero power
measured during that suspension together with the current confirmed zero-current
profile. Replanning does not require the stopped charger to report another stop
transition. A command dispatched while charging and every identification pause
still require power evidence after the command; an existing stop cannot establish
a causal vehicle response.

Easee planning excludes new cloud and OCPP pauses that cannot meet the
ten-minute dispatch minimum. Both transports recheck that minimum before a
write. A replacement that becomes too short leaves the accepted program and
its original release time in place when fresh native evidence still supports
the installed pause. A pending replacement, changed session or contrary
readback cannot borrow the previous confirmation.

## Missing feeds and controller outages

Charging does not require vehicle identification: editable current charge,
target, usable capacity and ready-by remain available. Within the same identified
physical connection, feed loss preserves the last charge anchor plus recorded
energy, labeled as last known vehicle charge. An explicit **Current charge** edit
replaces it. A new or ambiguous connection cannot borrow that estimate.

The BMW publisher sends a live report every five minutes. Ten minutes without
a valid live report withdraws its automatic values even if the broker remains
connected; source measurement clocks do not advance with these reports. Retained
replay alone does not restore live-feed availability. TeslaMate uses its separate
live logger-health reports. Physical charger metering remains independent.

After a master-host failure, the promoted computer needs its own working broker,
device connections and credentials; see [paired operation](../pairing.md). Cached
data is not fresh device evidence. Reachable chargers can continue with manual
inputs. Missing shared prices or usable property-capacity forecasts select
provisional release only when no existing adopted instruction needs preserving.
For the same confirmed physical connection, an adopted schedule retains its
original pauses and release times while these inputs recover, including after
restart. Missing evidence does not authorize an early start or renew a pause.
A modeled deadline shortfall remains a separate release decision. A scoped
revision of the current accepted program may remove its avoidable economic
pause even if continuous charging cannot fully recover ready-by. Such an
infeasible replacement must be a single immediate open release, with the same
equipment, physical session, request and admitted deadline checks as an ordinary
revision. A shortfall assessment preserves the applicable accepted periods
and their hold in the session report until the periods end or a replacement is confirmed.
The release grants no permission over a native instruction, user Pause,
readiness failure or electrical limit. Missing planning evidence cannot use this
exception. Keep provisional release and its remaining target risk separate from
a confirmed feasible program. An unknown charger current alone uses the
[planning assumption](planning.md#maximum-available-current-assumption).
An unreachable charger cannot receive a release, and an unavailable OCPP
authorization server can block new charging. Shelly EVSE controller-loss behavior
remains unverified; software cannot promise an autonomous hardware fallback.

The ready-by time becomes one concrete occurrence when the physical connection starts. Midnight, identification, progress updates, priority changes and restart do not roll it forward. A deliberate session ready-by edit may change it. Late identification replaces default-derived vehicle inputs without splitting the physical session or resetting its costs.

## Restart and compatibility

### Shelly RPC reply diagnostics

All Shelly RPC reads and commands use a ten-second reply budget, shared with any
input-admission wait. Intent persistence retains its separate lifetime; this is
not a deadline for the whole action or proof of charging. Polling, native evidence
freshness and reboot-confirmation timings are unchanged. After a reply timeout,
a passive recorder keeps at most 64 expired request
references for two minutes, measured on the process's monotonic clock. Matching
non-retained replies from the configured charger may then be recorded as late
success or error responses. They never resolve the expired request, admit native
readback, change ownership or authorize a retry. Reconnects and confirmed reboots
do not renew this window. Adapter shutdown/replacement, including handover or a
process restart, ends it; unmatched, duplicate and expired replies are ignored.
Normal and late replies require exactly one supported success or numeric-code
error outcome. Malformed outcomes neither complete a request nor cancel its
reply deadline, enter normal-reply statistics or consume a late reference.
Reference eviction and expiry counts are exposed in
`snapshot.rpcDiagnostics`, alongside bounded recording-pending/failure/drop counts.

Timeout and late-reply entries go into the original retained session report's
**Evidence** timeline, including replies received after unplugging or replacement
by another session. They also appear in the Charging event log. If that report
does not exist or has been deleted/expired, the operational event log retains the
diagnostic without recreating the report. Report assessments, physical outcomes
and session end times are not changed by these entries. Recording failure cannot
change command readiness or a transport result; its failure count remains visible.

Each entry keeps request, timeout and reply receipt clocks as applicable,
monotonic elapsed time, the actual remaining reply budget, operation/role and the
requested Start/Stop/current or schedule-disable value where applicable,
request-time model/firmware and original session/boot context. Late errors keep
their numeric code, never arbitrary native text or reply payloads. Request IDs
remain only in the bounded in-memory references. Timing is request-start to local
transport receipt, including MQTT publication/delivery delays; it is not device
execution time or proof of physical charging. Wall-clock steps do not change the
monotonic elapsed duration.

Normal reply statistics retain at most 64 operation/role/observed-firmware series
for the current process, with an explicit capacity-overflow indicator. Counts,
minimum/maximum/total elapsed time and latency buckets
are available in the snapshot; incident entries retain the corresponding timing
summary and statistics start time. Normal polls create no per-reply history rows.
These diagnostics are transport evidence, not another firmware compatibility policy.

### Shelly charger reboots

The owner approved this lasting, Shelly-specific continuity exception on
2026-10-31: after a confirmed reboot of the same charger, preserve the saved
connected session when the charger returns connected without contrary evidence.
This explicitly accepts that the available API may miss an unreported cable swap
or native action during the reboot gap. Observed unplug, replacement equipment,
independent instructions, restrictions and unknown commands retain precedence.
Reboot alone creates neither a plug boundary nor a new charging request.

The adapter reads `Sys.GetStatus` on the normal five-second poll. Uptime samples
retain request/receipt times and corroborating device time. Whole-second uptime
and round-trip intervals bound boot time. Reboot proof requires a request-to-receipt
interval of at most five seconds; a reply can meet the ten-second RPC budget
while remaining too uncertain to establish a reboot. A live process compares progression
against a monotonic clock. A second read at least five seconds later must agree
with the candidate boot. A new process revalidates the saved anchor; without a
comparable monotonic reference, lower uptime and a later boot interval are
required. With no earlier anchor, bootstrap requires boot entirely after a saved
successful work-state read. Uncertain clocks establish no reboot. MQTT reconnect,
SYS origin and backward setting timestamps alone are insufficient. Optional
system-read failure does not revoke otherwise valid ordinary charging.

Confirmed reboot closes command admission and requires new discovery and two
complete stable native read rounds at least five seconds apart, bracketed by
consistent system reads. The narrowly scoped compatibility policy can establish
current SYS startup settings whose original update clocks precede boot. Those
clocks remain unchanged and separate from current readback receipts. Native
evidence is scoped to its boot epoch; late earlier-boot replies cannot confirm a
current command. Unknown origins, unresolved ordering, faults, permissions and
native schedules keep their ordinary authority. Publication is atomic; failed
persistence retains the previous committed evidence.

The same confirmed-boot, two-round policy also accepts the observed uninitialized
Boolean off default: `value=false`, empty source and `last_update_ts=0`. It records
`measuredAt=null` and the original `nativeUpdatedAt=0`, plus the correlated
request/receipt times and boot epoch. This confirms current off permission only;
it supplies no native update time, actor, command acknowledgement or physical
outcome. Ordinary polling may refresh that exact verified baseline, including
after process restart. A true value, another source, missing/malformed clock,
new independent event or another boot cannot borrow this exception. Pending
commands and restoration duties retain their existing confirmation requirements.
Reports count this under reboot-state reconciliation and display the unreported
update time explicitly, rather than a 1970 or fabricated current timestamp.

The normal serialized controller then re-evaluates current intent and allocation:
Automatic may charge or wait, Pause remains a hold, Charge now retains its request,
and Automatic OFF grants no new Start. Native current choices remain bounded by
present hardware/installation/vehicle limits. An already-off startup baseline may
satisfy a retained hold without inventing a Stop or ACK; physical zero is assessed
separately. A reboot does not renew identification budgets, deadlines or SYS retry
allowances, erase restoration duties, or prove an uncertain command succeeded.
The first post-reboot native counter starts a new integration baseline and keeps
unproven coverage as a gap.

The [compatibility module](shelly-compatibility.md) owns the exceptional
interpretation, and [session reports](evidence-and-reporting.md#session-reports)
retain separate boot, baseline, control-reconciliation and physical evidence.

### Unanswered Shelly commands

Under the owner-approved change of 2026-12-25, a Shelly Start, Stop or current
command without a reply no longer waits for a person. Nothing is sent for at
least five minutes. This is far beyond the ten-second reply deadline and beyond
the time in which a silent MQTT connection is dropped, so the old command cannot
arrive afterwards. The decision then uses only a fresh reading requested after
the wait, in the same car session and in one confirmed charger boot:

- The setting has not changed since the command: it was not carried out. The
  unresolved command is cleared and charging is planned again from current
  prices, limits, permissions and deadline. That can give the same command,
  another one or none. The old command itself is never resent.
- The setting has the commanded value and changed inside the command's own reply
  deadline, through a command, with no other instruction after it: it was
  carried out and only the reply was lost. It counts as our own command, so our
  Stop is not a manual stop and our limit is not a charger limit. The missing
  acknowledgement stays missing in the saved record.
- The setting changed later, or through the charger's own system: the later
  change keeps its usual priority. A person's Stop therefore stays a manual stop.
  The same applies to a repeated selection of the same value two seconds or more
  after the first, and to a command that the charger carried out only after its
  reply deadline: neither can be told apart from a person's action.
- The charger does not answer, or its clock cannot be checked: nothing is sent
  and the command stays unresolved until a usable reading arrives.

A charger restart during the wait ends it with the verified settings of the new
boot. Commands that keep failing are checked after 5, 10 and then every
30 minutes, without a final limit while the car is connected. A confirmed command
or a new car session returns the wait to five minutes. The unresolved command is
saved, so the wait survives an application restart and a handover; only the
growth of the interval starts again. Each decision is one event in the session
report. A command that the charger refused is answered and is not repeated by this
rule. Unplugging, a person's action, an explicit takeover, native protection and
faults keep their priority. The temporary identification current follows the same
rule for its command and its restoration.

### Saved scope

Current-format sessions, requests, assignments, costs and uncertain commands recover only within the same physical/source association. Device, MQTT broker/root, integration profile/service or phase association changes cannot borrow old ownership. A potentially dispatched command is reconciled with native readback before another intention; it is never blindly replayed. [Unanswered Shelly commands](#unanswered-shelly-commands) are planned again after a wait.

Cloud-to-native setup validates the existing native ownership slot against its
actual target scope before releasing a cloud instruction. A positively known
saved native boundary that differs from the current cloud boundary blocks that
cleanup, preserving both namespaces. Such disagreement is evidence of different
saved or observed backend boundaries, not proof of a physical replug. Present
but unresolved scoped references also withhold cleanup; an unscoped initial
manual-fallback charge estimate is not a prior connection. Preparation waits
must retain the same current source and reference context. Neither matching
boundaries nor missing native state establish complete backend-switch continuity
or copy a cloud execution into native authority.

Native-to-cloud deactivation applies the same protection before releasing a
local profile or applying `OcppOff`. With current admitted connected native
references, the separate current cloud ownership slot must already describe
the same observed session boundary. An absent, disconnected or different cloud
boundary cannot acquire those references by receiving its first online reply.
Unavailable or inconsistent references, a newer native Stop, unconsumed stream
disconnect or pending source admission withhold cleanup. Preparation rechecks
the original source, reference, controller-generation and control-authority
context after waits. A refusal retains the listener, setup obligation, original
references and exact native pending/profile duties; explicit deactivation stays
pending until its evidence permits completion.

A positively admitted native disconnect can retire the live scope while keeping
historical charge evidence. It permits existing exact owned-profile cleanup
before `OcppOff`; an unknown or missing socket cannot substitute for that
disconnect or turn retained manual/pending duties into empty initialization. A
newer admitted disconnect can retire an old session's manual instruction through
the existing native controller. Genuinely empty commissioning and a separately admitted matching
cloud boundary remain supported. Completed earlier cloud disconnect descriptors
retain their original source, receipt, admission and reconnect clocks; malformed
or unfinished descriptors cannot supply continuity. These checks prevent a
future false backend boundary. They neither repair an existing disagreement nor
prove accepted-period or restart continuity across a complete backend switch.

An acknowledged Shelly current write can have its partial notification arrive
after the acknowledgement. When a fresh query after both observations confirms
the requested value in the write's native whole second, that notification belongs
to the confirmed change; its event clock alone cannot create an external current
ceiling. Keep both original clocks. Later native value clocks, different values
and separately evidenced current choices retain their session precedence. A
same-value selection without distinguishable native evidence cannot identify a
new instruction. This correlation applies only to current settings, not Starts
or Stops.

Shelly command confirmation requires its acknowledged setting and fresh native
readback within the same adapter generation and physical connection. An unrelated
connected work-state update does not erase that confirmation. Pending observations
still withhold readiness for further commands, and physical charging or stopping
requires its own fresh measurement.
Temporary input-storage admission can likewise block new commands without
preventing read-only confirmation of an acknowledged setting. That confirmation
still requires current authority and the same equipment and physical connection;
it neither replays the write nor renews its original source clock.

Pre-1.0 native state is not migrated. The current charging state uses version 7
within the [current database format](../reconstruction-and-versioning.md#current-formats-and-installation-exceptions);
the physical adapter uses its own explicitly scoped
current state. First initialization with no saved charging runtime state in any
current input environment defaults
to Automatic ON for both chargers and Balanced priority, bound to the configured
equipment. Existing OFF choices survive restart. Missing controls inside existing
state, equipment reassociation and switching to an input environment with no
saved choices default to OFF/Balanced. A present empty/null
record or an orphan fragment is invalid, never first initialization. Invalid state is rejected, and
recorded presentation never supplies control permission. Initial Automatic still
requires live authority, fresh connection evidence, commissioning and native
readiness before any command. Retired configuration switches for automatic charging and
priority, dashboard overrides of permanent battery defaults, old pseudo-C2
settings, charger-bound vehicle topics, efficiency overrides, unscoped verdicts
and aliases are rejected. Incompatible development databases, including those
with the earlier Shelly power-unit interpretation, are rejected before mutation
and require an intentional fresh start; no conversion or repair is attempted.
Only the v0.7.5 `easee.csv` and
`st-mq.csv` import paths are supported historical boundaries. Imported
C1/property history retains its provenance and does not become a Shelly observation.
