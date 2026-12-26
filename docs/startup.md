# Standalone startup and troubleshooting

For Home Assistant installation and saved app options, see [the setup guide](../DOCS.md).
For an installed Linux service, use the [setup wizard](linux-deployment.md):

```sh
bash scripts/setup-linux.sh
```

It installs prerequisites, accepts `secrets.json` as one file, configures
standalone or paired operation, and verifies startup. The foreground commands
below are for development and manually managed operation. In Home Assistant, start,
stop and restart the installed `st-mq` app under **Settings → Apps** and read its **Logs**
tab. Restarting Home Assistant Core alone does not restart the ST-MQ app.

## Runtime logs

The HA app **Logs** tab and Linux service journal show concise JSON summaries.
Each application record has an ISO UTC `time` (log emission time) and `level`.
Startup, completed runtime shutdown and paired role changes include readiness or
control availability; they do not establish a physical device outcome. Retained
operational history remains in the dashboard [event log](event-log.md) and charging
reports. Debug output is not a second evidence archive.

`controller.log_level` defaults to `info` on both targets. Choose `debug` under
**Log detail** for the bounded OCPP startup phases. Save and apply reviewed
configuration on the master; restart a read-only instance to load its saved
setting. Linux may override it with `STMQ_LOG_LEVEL=info|debug` (restart required).
Return to `info` after troubleshooting. Native runtime warnings may also appear.

Repeated application warnings/errors with the same event, reason and operation
are limited to one per minute. The next occurrence reports `suppressedRepeats`;
shutdown or bucket eviction flushes any remainder as `repeatSummary: true`.
These are omitted log calls, not a count of physical failures. Producer-specific
limits, including replica-read and MQTT event limits, remain separate. Buckets
and counters are bounded; counts beyond 65,535 set `suppressedRepeatsClipped`.
Source/receipt/commit fields retain their original clocks independently of `time`.
A failed controller update also names its cause: `errorCategory` and, when known,
the `location` in the ST-MQ source, never the error text. The event log stores
the same cause at most once an hour, with `omittedRepeats` counting the others.
Credentials, raw frames and installation identities are excluded from these
application summaries. Logging failure cannot change controller decisions.

## Starting after a power cut

Startup waits up to two minutes for each of these: the network interface of a
pair, a saved master's local MQTT broker, Home Assistant Supervisor, and a clock
that is behind the last recorded control state, as on a computer without a clock
battery (`startup-clock-behind` in the log).

## Run locally

Use Node.js 26.13 or newer within major 26 (LTS). Ubuntu setup and Home
Assistant images default to 26.13.0. Node 22.19 or newer within major 22 is
deprecated but maintained in Ubuntu and HA compatibility tests. Node 24 is
unsupported. SQLite is built into Node. From the repository root:

```sh
npm ci
npm run build
npm start
```

Open `http://127.0.0.1:1234`. Without an explicit input selection, startup uses
simulated devices with Home heating paused. Simulation and offline input do not
connect to providers. Live acquisition uses `STMQ_INPUT=providers`; choosing an
input does not grant automation permission. Configure each integration and
feature's authority separately before operating equipment.

For UI development, run `npm start` and `npm run dev` in separate terminals.
Vite proxies `/api` to the backend; `npm run preview` alone does not provide it.
The normal server serves the completed UI build.

## Moving from an earlier version

To install a [published release](https://github.com/hokkanen/st-mq/releases) in
a separate checkout, replace `vVERSION` with its tag:

```sh
git clone --branch vVERSION https://github.com/hokkanen/st-mq.git st-mq-release
cd st-mq-release
npm ci
npm run build
```

Keep existing installation configuration, databases and original CSV exports
outside this checkout. For the 1.0.0 transition, published `v0.9.5` uses SQLite
schema 36 and 1.0.0 uses schema 37. SQLite schema and the recorded learning
algorithm determine compatibility independently of the version displayed by a
private build. Incompatible databases are rejected before mutation. Review the
[current configuration](configuration.md) and select a fresh database directory
explicitly if you have no compatible backup. The optional [CSV import](csv-import.md)
accepts the two original 0.7.5 export formats. For upgrades between production
releases beginning with 1.0.0, read the target release's
[upgrade procedure](pairing.md#software-upgrades).

Once a compatible database is running, **Recording details → History recovery → Review history** can inspect
current-format SQLite backups and recover missing history without restoring old
configuration or actuation permission. It cannot import incompatible development
schemas. Pairing reset archives preserve original files and, when their databases
are compatible and intact, also contain self-contained SQLite recovery copies.

Begin with simulated input and separate data/database paths when evaluating
alongside an existing installation, as shown in the isolated-start example below.
Before replacing a live controller, retain its backups and resolve outstanding
equipment changes and restoration duties. Stop the previous command owner and
commission the replacement's live integrations and feature permissions explicitly.

In paired mode, `paired-startup-failed` reports `database_schema_mismatch` when
the stored schema version differs, with numeric `actualSchema` and
`requiredSchema` fields. `database_schema_invalid` means the current version's
structure failed validation. The log retains a repository source
location without printing private paths, database rows or raw exception text.
These failures do not migrate, clear or replace the database. Restore an intact
current-schema backup, or follow the [coordinated paired fresh-start procedure](pairing.md#deliberate-fresh-start-after-a-development-schema-change)
for Home Assistant and Ubuntu. Deleting only `st-mq.sqlite` is insufficient when
saved pair authority points to a different active database.

An MQTT readiness failure may add bounded `acquisition` evidence to that same
`paired-startup-failed` log. `stage` separates initial primary subscriptions from
the charger's separate subscription wait. Current connection, delivered subscribe
callbacks, completed durable callbacks and pending write counts remain distinct.
For example, all callbacks can arrive while their storage admission is still
pending. These counts describe the failure snapshot, not its hardware or network
cause. Missing queue evidence stays null. Details contain no broker/device
identifiers, topics, raw errors or payloads; successful startup emits no extra log.
Primary subscription readiness allows twenty seconds for native callbacks and
their durable admission. Explicit admission failures fail promptly. The durable
gate and protected recovery remain unchanged. Resolve
the reported problem and review current roles before explicitly retrying promotion.

If normal dashboard status fails while the paired application is in protected
recovery, **Paired computers** loads through its separate authenticated management
read. An admin can still review **Reset pairing → Start fresh** and its archive
and restoration requirements. The failed status stays visible and equipment
controls remain disabled; opening management does not repair saved state.

The database gate also validates the current learning algorithm and saved charging
and heating state before runtime constructors can write configuration or recovery
state. Existing files are checked read-only first, including committed WAL pages;
an incompatible database keeps its original bytes and companions. The admitted
writable connection rechecks the current state under a transaction before setup.
Routine validation checks the indexed transaction checkpoint and current control
state, without scanning historical observations or all learning entries. Invalid
or externally unjournaled changes fail closed with `database_journal_invalid`;
malformed WAL headers retain the original files and report an integrity failure.

After those database and authority gates, a file-backed live runtime publishes
its first committed dashboard view independently of Home model reconstruction.
The view reports **Rebuilding the heating model**, with no provisional learned
model, until canonical replay and a complete controller update commit. Actual
measurements retain their original clocks. Recording, Garage and charging,
management, saved Automatic/Paused choices and independently qualified manual
controls remain available. Existing heating expiry and restoration duties continue
on the ordinary minute/deadline scheduler while replay runs; model-dependent
economic decisions and model exploration wait for reconstruction. A rebuild
failure remains visible without replacing measurements or manufacturing readiness.
A later controller service turn retries it. A valid saved checkpoint still loads
in the worker and replays only its committed tail. Losing that replaceable cache
can require a full journal replay, whose completion time grows with history.
Historical integrity and row-by-row continuity audits use the optional independent
[full verifier](sqlite-journal.md), which never grants control authority.
Charging runtime and snapshot verification share the same validators, so handover
can reject unsupported state before the current master stops. Diagnostics use
`database_algorithm_mismatch`, `database_state_incompatible` and
`database_integrity_failed` to distinguish those causes without exposing payloads.

A read-only checkpoint refusal can emit a bounded `replica-read-refused` log. It
records whether the original request was on its first or second verified read,
whether rollback completed, and whether the already checked manifest was
missing, unreadable or the same generation. `not-checked` means the existing
rules did not permit another manifest check. These are observed branches, not a
publication or hardware diagnosis. A synchronization batch becomes readable
shortly before its manifest is published; a read in that gap waits up to five
seconds for the new manifest and is then verified once. Otherwise the public 503
response follows. Each server attempts at most one log per 30 monotonic seconds;
its next record reports a capped suppressed count. Failed sinks are capped too,
so missing logs cannot prove no refusal occurred. `reportedAt` is the reporter's
original UTC wall-clock reading in Unix milliseconds; `monotonicMs` reuses the
reading that admitted that log attempt. A failed or unsafe wall reading is
`null`; an unsafe finite monotonic magnitude is also `null`, without changing
suppression. An unusable monotonic reading omits the diagnostic as before. These
sequential local readings belong to the failure log attempt after cleanup, not
request arrival, publication, COMMIT or device evidence. Monotonic values apply
only within the same application process lifetime. Wall-clock jumps and unknown
clock offsets remain possible; timestamps can narrow correlation but do not
identify a unique request or its cause. No identifiers, device source clocks,
raw errors, checkpoints or payloads enter the record.

## Environment and private configuration

Public defaults are in `config.json.options`; the sparse private file overrides
them. Keep private files outside the checkout, with file mode `0600` and directory
mode `0700`. See [configuration](configuration.md) for ownership, review/apply,
electricity rates and the admin/family access policy.

| Variable | Default / purpose |
| --- | --- |
| `STMQ_INPUT` | `simulated`; also `offline` or `providers` (Live integrations) |
| `STMQ_LOG_LEVEL` | `info` or `debug`; overrides `controller.log_level` |
| `STMQ_DATA_DIR` | `./var`, or `/data/st-mq` in the app |
| `STMQ_DATABASE_DIR` | Same as data directory on Linux; `/config/st-mq` in HA |
| `STMQ_PORT` | `1234` |
| `STMQ_HOST` | Loopback recovery only, default `127.0.0.1` on both platforms; use `web` for optional network listeners |
| `STMQ_API_TOKEN` | Admin password; overrides `controller.web_token`; at least 24 characters for direct network access |
| `STMQ_FAMILY_API_TOKEN` | Optional family password; overrides `controller.web_family_token`; distinct from admin and at least 24 characters for direct network access |
| `STMQ_CONFIG` | Standalone private override JSON; defaults to `$XDG_CONFIG_HOME/st-mq/secrets.json`, or `~/.config/st-mq/secrets.json`. In the app, overrides only the initial/fallback Supervisor export path. |
| `STMQ_MAX_DROP_C` | Occupied maximum drop; overrides `controller.max_drop_c` (default 0.5 °C) |
| `STMQ_H66_DEVICE` | Exact H66 topic prefix; enables H66 alongside a configured MQTT broker |
| `STMQ_H66_VERIFICATION` | Optional JSON path with verified register scaling/evidence |

For a persistent Linux installation, use the repository's
[Linux setup and deployment tools](linux-deployment.md). The wizard generates
private installation files, installs and starts the service, and enables boot
startup. It also prepares pairing and the restricted VIP helper when selected.
Deployment updates the managed runtime in standalone or paired mode.
Run only one application instance against each set of writable
state directories. Independent standalone development can use `npm start` with
its own configuration and state directories.

Optional [secure web access](https.md) is set up from **Data & settings → Web
access**. It downloads its private certificate helper only after administrator
setup, keeps ingress and loopback recovery independent, and supports an explicit
unencrypted LAN HTTP backup. Listener configuration changes require the ordinary
controlled restart; HTTPS setup, renewal and helper updates do not restart control.

## Configuration recovery

Invalid configuration opens a recovery page while recording, provider connections
and equipment control remain inactive. Open `http://127.0.0.1:1234`, or use the
valid `STMQ_PORT` shown in the startup log. Recovery always binds to loopback,
even if the failed configuration requested network access.

The log gives the path of a temporary access-key file with mode `0600` in a
private directory. Read it as the account running the application and enter the
key on the page; the key itself is never logged. Correct the permanent
configuration file identified by the page, then check and review it. Restart the
application after validation succeeds. If the problem is an environment override,
correct the service or shell environment before restarting.

The private key directory uses a writable `STMQ_DATA_DIR` when configured. If
that directory is unavailable, recovery falls back to temporary storage. A
custom service using private temporary storage then requires access through
its mount namespace.

For a remote Linux installation, forward its recovery port through SSH, for example:

```sh
ssh -N -L 1234:127.0.0.1:1234 "$USER@linux-host.example.invalid"
```

Then open `http://127.0.0.1:1234` on your own computer and use the key read through
your SSH session. Adjust ports to match the recovery listener and an available
local port. The normal configured access policy returns after successful restart.
See [configuration recovery](configuration.md#configuration-recovery) for Home
Assistant's separate ingress and replacement workflow. A database-format error
still requires a deliberate fresh path or compatible backup; recovery never
deletes or converts it.

## An occupied web port

`STMQ_INPUT=providers npm start` runs a new ST-MQ process. It does not replace an
instance already running in another terminal or as a service. The default web
address is `127.0.0.1:1234`; `STMQ_INPUT` selects data acquisition and does not
change that address.

If startup reports `EADDRINUSE`, another process already owns the requested
address and port. Inspect the owner before changing anything:

```sh
ss -ltnp 'sport = :1234'
```

If it is your existing ST-MQ instance, use its dashboard or stop it cleanly before
restarting. Use Ctrl-C in its original terminal. For a service, restart the unit
that owns that process. For an identified detached ST-MQ process, send `SIGTERM`
and wait for it to exit before starting again. Graceful shutdown closes MQTT and
reconciles temporary equipment restoration owned by the instance. Ordinary
stop/restart preserves native Easee OCPP configuration and outstanding charger
restrictions; only explicit integration changes request cloud handback. Avoid
`kill -9`.
Do not stop an unfamiliar process or a separate production installation.

ST-MQ checks its mandatory recovery and ingress listeners before constructing the controller, opening device
MQTT connections, starting provider requests or running the first control tick.
A failed bind exits with status 1 and identifies the address and configuration
setting. The existing process is left running. HTTP API requests return status 503 until
the new instance has completed startup. This port check does not replace the
controller authority protection used by instances on different hosts or ports.
Startup commits a complete first controller view after providers initialize.
MQTT subscription recovery may invalidate the earlier view; the ordered writer
rebuilds and commits its replacement before the app reports ready. A pending
save does not publish provisional status, and a failed commit or shutdown still
fails startup. This waits for the specific initial view, without requiring the
whole incoming-data queue to become idle.
Optional HTTPS and LAN HTTP backup failures are reported separately and do not
stop the controller or its mandatory recovery paths.

If a different application intentionally owns port 1234, set `STMQ_PORT` to an
available port for the single ST-MQ instance. For an additional isolated UI or
simulation, use simulated input and a separate storage directory as well:

```sh
STMQ_INPUT=simulated STMQ_PORT=1235 STMQ_DATA_DIR=/tmp/st-mq-demo \
  STMQ_DATABASE_DIR=/tmp/st-mq-demo npm start
```

Do not work around a duplicate live controller by changing only its port.

The Home Assistant app uses host networking, so its listeners share the host's
port space. The manifest declares `ingress_port: 0`; Supervisor assigns an
available port and ST-MQ retrieves it before binding. No manual ingress port
setup is needed. If Supervisor cannot provide a valid assignment, startup fails
with an actionable error instead of choosing a fixed port. `STMQ_INGRESS_PORT`
is an explicit override for isolated container fixtures and custom deployments.

Local loopback recovery uses host port 1234. Optional HTTPS uses 8443, and an
explicitly enabled LAN HTTP backup uses 1236. Host-network listeners cannot be
remapped through the app's Network settings. Resolve a conflicting recovery
listener before restarting ST-MQ. Startup also rejects an ingress assignment
that collides with another configured listener. See [secure web access](https.md)
for setup and the unsafe HTTP backup option.

The Node.js experimental SQLite warning is informational and is unrelated to
`EADDRINUSE`. The port conflict is the startup failure to resolve.
