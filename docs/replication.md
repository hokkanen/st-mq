# Read-only database mirror

In mirror mode, the master sends committed SQLite changes to a second Linux
computer. The slave serves recorded history and charts, but cannot record
measurements, change replicated controller choices, advance live learning,
connect to acquisition providers, or command equipment. Its role is
machine-local configuration; copied master settings cannot activate a controller.
Both computers select `controller.topology: "mirror"`; their local
`mirror.role` is `master` or `slave`. This is one-way mirroring. There is no
role-change workflow, automatic control takeover or reverse database recovery.
Use [pair mode](pairing.md) when the second computer must take control manually.

The slave keeps the dashboard cards visible with recorded values and explicit
snapshot age. Cards describe the home
[as of the snapshot](pairing.md#protected-history-and-manual-recovery). Main-database edits, controller-choice changes and device commands are disabled
in both the dashboard and API. History navigation and downloading a verified
database copy remain available. Saving a new database copy on the server is a
write action and requires the active master. Missing live device state is shown
as unavailable, and any local configuration defaults are labeled separately
from settings recorded by the master. Local [web access setup](https.md) and the
optional [saved-learning verification](reconstruction-and-versioning.md#coefficient-history-and-local-verification)
retain their separate per-computer ownership; neither changes the replicated
model or grants equipment authority.

Use the same ST-MQ build on both computers. The slave checks the database
schema without migrating it. If a new snapshot cannot be opened, an already
running slave keeps its previous readable generation and reports the problem.
The SSH prepare/ready handshake uses version 3 and the exact current physical
database schema. The receiver refuses another contract before directory
initialization, recovery or publication work; the sender refuses an incompatible
ready reply before journal enrollment or snapshot work. An older runtime or
database is not a supported replication peer. Historical
version 0.7.5 data enters through the supported [read-only CSV import](csv-import.md)
on the master, which records it in the current schema before replication.

Each read request pins and checks its selected publication checkpoint before
serving rows. A database that has advanced before its manifest is published can
temporarily refuse a request; the slave never serves a mismatched boundary.
If a checkpoint read or validation fails after the request transaction opens,
that transaction is rolled back before rejecting the request. Cleanup preserves
the original failure and does not grant authority to malformed saved data.

For an admitted checkpoint mismatch, `GET /api/status` and
`GET /api/recording-health` return HTTP 503 with the diagnostic code
`replica_checkpoint_mismatch`. The explanation says that the read-only snapshot
no longer matches its database checkpoint and asks the reader to wait for verified
synchronization before refreshing. The same refusal applies to a pair's slave.
The code identifies the checkpoint comparison that failed; it does not establish
that a publication is currently in progress or explain earlier generic 503s.
Other routes retain their existing error handling; unknown or native HTTP 503 read
failures retain their generic private-error response. This diagnostic does not
change synchronization, retries, read fencing, configuration, database state or
control authority.

## Set up two standalone Linux computers

Install ST-MQ and build its UI on both computers using the normal installation
instructions. Both use Node.js 26.13+ within major 26 (LTS); Node 22.19+ within major 22
remains deprecated compatibility coverage. The master needs an SSH client;
the slave needs an SSH server and an account that can run Node.js and write its
dedicated snapshot directory. Neither the slave viewer nor synchronization needs
MQTT or provider credentials.

Install `sqlite3_rsync` on both computers. This is a SQLite tool, distinct from
ordinary `rsync`. To build the pinned official version used by the container and
CI, install a C compiler, curl, tar and unzip, then run:

```sh
node scripts/build-sqlite-rsync.js --output "$HOME/.local/bin/sqlite3_rsync"
```

The builder verifies official source archive checksums before compilation. Make
the binary available on each computer's PATH, including noninteractive SSH
sessions, or configure its absolute path below. The app image includes the
tool and SSH client already.

On the slave, choose a **dedicated, initially empty directory** for received
snapshots, such as `/srv/st-mq-mirror`, accessible to the receiver and viewer.
Run the receiver and viewer as the same Unix user (or run the viewer as root);
private directory and file permissions intentionally do not grant group access.
Start the slave with:

```sh
STMQ_TOPOLOGY=mirror STMQ_MIRROR_ROLE=slave STMQ_MIRROR_DIR=/srv/st-mq-mirror npm start
```

Alternatively set `controller.topology` to `mirror`, `mirror.role` to
`slave` and `mirror.directory` in that machine's private configuration.
A mirror slave does not need outgoing SSH settings. Until the first verified
snapshot arrives, the UI reports that it is waiting. Use the existing web-token
and binding settings for authenticated LAN access; no token is needed for the
slave’s default loopback-only web access.

On the master, configure an SSH host alias for the slave, including its user,
identity file and verified host key. The service uses unattended authentication
and strict host-key checking. Keep SSH keys and configuration outside the checkout.
Use a persistent SSH configuration/key location when running in a container.
Set `mirror.ssh_config` to its absolute path; this is honored by both SSH
channels. An SSH config can specify `IdentityFile` and `UserKnownHostsFile` paths
inside that persistent directory. For the Home Assistant app, `/config/mirror-ssh/config`
and its private directory survive container replacement. Provision the key and
known host entry there before selecting mirror topology.

Select `mirror` topology and `master` role, and add a `mirror` section to the
master's private settings. This invented example assumes the slave checkout is
`/opt/st-mq` and its host alias is `stmq-mirror`:

```json
{
  "controller": {
    "topology": "mirror"
  },
  "mirror": {
    "role": "master",
    "ssh_host": "stmq-mirror",
    "ssh_config": "/etc/st-mq/ssh/config",
    "remote_directory": "/srv/st-mq-mirror",
    "receiver_path": "/opt/st-mq/scripts/replica-receiver.js",
    "node_path": "node",
    "rsync_path": "sqlite3_rsync",
    "remote_rsync_path": "sqlite3_rsync",
    "interval_seconds": 60,
    "timeout_seconds": 3600
  }
}
```

`remote_directory` must match the slave's local directory. The executable
`rsync_path` runs on the master; `node_path`, `receiver_path` and
`remote_rsync_path` run on the slave. Use absolute paths if those executables
are not available through the noninteractive SSH PATH. Restart ST-MQ after
changing role or mirror settings. Existing acquisition and control settings
on the master remain in effect.

Remote paths and executable names accept letters, numbers, dots, underscores,
slashes and hyphens; spaces and parent-directory traversal are rejected. This
keeps the SSH command interface unambiguous.

For a manually managed mirror service, give its account access to the configured
SSH identity, known-host file, `sqlite3_rsync` executable and writable mirror
directory. If its systemd hardening hides home directories, use a private
`/etc/st-mq/ssh` directory and an executable under `/usr/local/bin` instead.
Keep installation paths and environment settings explicit in that service.
The repository's [Linux deployment tools](linux-deployment.md) manage paired
slaves; they do not install or update independent SSH mirrors.

## Outages and large catch-ups

The master attempts synchronization automatically while it runs, with one
attempt at a time. An unavailable receiver or failed transfer is reported without
stopping home control. Once the first full seed exists, synchronization transfers
consolidated changed rows after the configured receiver's durable anchor.
Repeated updates retain one baseline and the current value; deletions retain a
tombstone. This map survives short transaction-journal compaction. Offline duration
alone never requires a full copy, including for a 500 GB retained database.
Normal catch-up does not run `sqlite3_rsync`, create a full backup, clone the
receiver or hash historical pages.

The receiver stages bounded 256 KiB transport frames, checks expected prior rows
and the complete target content fingerprint, then publishes the changed rows and
checkpoint in one SQLite transaction. A durable pending receipt distinguishes a
crash before that commit from one after it but before acknowledgement. The source
keeps an immutable pending delivery, so a lost reply retries the same target even
while recording continues. That delivery also retains the source clocks from the
same pinned read; its publication never borrows the time of an earlier head query
or a later retry. Static seeds retain their original snapshot clocks. The one
current consolidated delivery format is version 2; finish and acknowledge earlier
pending deliveries with matching software before updating both computers together.
Unsupported pending deliveries are preserved and rejected, without inferred
timestamps or database conversion. See [the delivery contract](sqlite-journal.md#offline-peers-and-divergent-history).
Acknowledgement rebases bounded batches, yielding to
admitted controller writes. Partial transfers leave the last complete checkpoint
readable. Read-only viewers pin coherent snapshots; they cannot control equipment
or write application state. Receiver ownership remains an operating-system-backed
SQLite lock.

A missing base needs one fully verified initial snapshot; an unrelated or damaged
base requires explicit exceptional repair. Preserve the old receiver directory,
deliberately configure a new empty dedicated receiver directory on both computers,
and restart the receiver/viewer with that directory to receive a new verified
seed. The original directory remains inactive evidence. Never delete the only
copy of unmatched history to clear an error. Corruption never silently authorizes
replacement of unreviewed local history.

Routine disk and network work depends on distinct changed records, including
SQLite's WAL/index work, rather than total retained history. Keep capacity for the
peer baselines, transaction tail, private changed-row staging and WAL. Source
staging uses a pinned read snapshot without holding its writer lock. A full initial
seed, independent backup or optional full verification still performs work
proportional to database size.
The configured timeout covers the entire attempt, and failed attempts back off.
See [the transaction journal contract](sqlite-journal.md).

There is no zero-loss guarantee: the slave contains only the successfully applied
master checkpoint. A permanently lost master disk can lose changes newer than
that checkpoint, and no computer records provider history while the master is
stopped. Ordinary retained backups remain useful because mirroring also copies
intentional deletions and application mistakes.

## What identity verification means

A normal publication verifies the acknowledged base and target checkpoints,
matching database identity, each expected old row and the resulting committed
content fingerprint. The target checkpoint is durable with the applied changes.
It does not reconstruct discarded intermediate transactions or scan unrelated
history for dormant corruption.

The optional reusable verifier performs SQLite integrity checks, verifies the
retained transaction journal and canonically hashes current application contents in a pinned
read transaction. Peer comparisons require equal transaction checkpoints; a
source that has advanced is not falsely compared against an older receiver.
Manual checks are available under **Recording details → History tools → Check database** and
scheduled checks use `recording.full_verification_interval_hours` (`0` disables
them). For manual handover or promotion, pairing offers **Full history check**.

Initial full seeds additionally match byte length and the `sha256-sqlite-pages-v1`
transport digest. That digest excludes only SQLite header counters that can change
during a faithful backup. Full exports and verification are independent facilities,
not a prerequisite for every normal synchronization.

The header shows **Mirror · Master** on the source and **Mirror · Slave** on
the viewer. The **Database mirroring** section shows synchronization status.
The slave shows the master checkpoint time and last successful synchronization.
The synchronization verification time confirms journal continuity; optional full
verification has its own result and completion time. The checkpoint timestamp
describes when the source read was pinned, not when a long transfer finished.
Chart observation extensions stop at that time. Clocks should be synchronized on
both computers.

Charging cards retain one complete master assessment between their 30-second
saves, with important control/session changes saved earlier. Their `snapshotAt`
is the saved view's own `recordedAt`, independently of the newer publication
checkpoint. A missing view date remains unknown. Newer durable ownership or
plan fragments do not overwrite portions of an older displayed assessment.
Session reports retain their separate report/publication dates; neither copied
cards nor reports grant live control authority. Optional recording statistics
include only committed batches and can lag the master's live diagnostic totals.

To check a saved snapshot again without writing to it:

```sh
node scripts/replica-verify.js --directory /srv/st-mq-mirror
```

The publication manifest and receiver bookkeeping stay outside the mirrored
database. Snapshots and metadata use private file permissions (`0600`) in a
private directory (`0700`). SSH authenticates and encrypts the transfer; the
digest detects content mismatch and is not a substitute for authentication.

## Configuration reference

| Private setting | Environment override | Default |
| --- | --- | --- |
| `controller.topology` | `STMQ_TOPOLOGY` | `standalone`; choose `mirror` on both computers |
| `mirror.role` | `STMQ_MIRROR_ROLE` | `master`; choose `slave` on the receiving computer |
| `mirror.directory` | `STMQ_MIRROR_DIR` | `<database directory>/mirror` |
| `mirror.ssh_host` | `STMQ_MIRROR_SSH_HOST` | Required when sending; SSH alias |
| `mirror.ssh_config` | `STMQ_MIRROR_SSH_CONFIG` | Empty: normal SSH configuration; otherwise absolute local path passed with `-F` |
| `mirror.remote_directory` | `STMQ_MIRROR_REMOTE_DIR` | Required when sending; absolute path |
| `mirror.receiver_path` | `STMQ_MIRROR_RECEIVER` | Required when sending; absolute path |
| `mirror.node_path` | `STMQ_MIRROR_NODE` | `node` on receiver |
| `mirror.rsync_path` | `STMQ_MIRROR_RSYNC` | `sqlite3_rsync` on master |
| `mirror.remote_rsync_path` | `STMQ_MIRROR_REMOTE_RSYNC` | `sqlite3_rsync` on receiver |
| `mirror.interval_seconds` | `STMQ_MIRROR_INTERVAL_SECONDS` | `60`; range 10–86400 |
| `mirror.timeout_seconds` | `STMQ_MIRROR_TIMEOUT_SECONDS` | `3600`; range 30–86400 |
| `mirror.stale_seconds` | `STMQ_MIRROR_STALE_SECONDS` | `180`; adjust for longer sync intervals |
| — | `STMQ_MIRROR_WORK_DIR` | `<data directory>/mirror-work` on master |

The default topology is `standalone`, which does not synchronize databases.
`mirror` has no `enabled` flag: selecting the topology starts the appropriate
master or slave runtime. No remote computer is configured by installation.
The app can send to a Linux slave; a Home Assistant app slave also works when its
configured snapshot directory is populated by a receiver with access to that
directory. The slave itself does not start an SSH server.

Implementation references: [SQLite remote-copy tool](https://sqlite.org/rsync.html),
[SQLite online backup API](https://sqlite.org/backup.html), and the unchanged
[model reconstruction contract](reconstruction-and-versioning.md).
