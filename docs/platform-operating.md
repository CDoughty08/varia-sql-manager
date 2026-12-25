# Running Varia Server day to day

Part of the [platform proposal](platform-proposal.md). Status: for discussion. The audit record is part of the core
server. A public API can wait, because the command line is enough for now.

## Command line

```text
rune ops start nightly-orders --on rune-prod/Production --set day=2026-12-20 --wait --timeout 2h
rune ops status 1234 --on rune-prod/Production --json
rune ops build finance/ --on rune-dev/Dev --to finance.bundle
rune ops deploy finance.bundle --on rune-test/Test --wait
```

There are also `wait`, `stop`, `retry`, `log`, `approve` and `secret`. `push` [sends a built
file](platform-builds.md#sending-one-in), and `export`, `import` and `compare` work on [jobs and
settings](platform-events.md#copies-in-git).

- **`start` returns the execution number at once.** With `--wait` it stays until the end. A start that must wait its turn
  has no execution yet, so it returns a number of its own, which `status`, `wait` and `stop` accept too.
- **If the job is busy,** nothing starts, unless you add `--if-busy wait` or `--if-busy cancel`. If a job that it needs is
  not done, only `--if-busy wait` helps. A script account cannot start a disabled job, or any job during maintenance.
- **If the connection drops,** it asks again with the same id, so the job cannot start twice.
- **On hosts,** `--targets "oslo, not web-03"` picks some of them, and `--preview` [only
  looks](platform-automation.md#preview-then-apply).
- **`build` gives the release [its number](platform-servers.md#one-number-everywhere).** It sends the project's sources
  and packages to a [builder](platform-servers.md#one-server-per-environment) and saves the signed bundle that comes back.
- **`deploy` submits a release.** Where a person must approve it, `--wait` waits for that.
- **`approve` answers a release, a changed connection or address, or a waiting step,** after a fresh sign-in in your
  browser. **`secret` saves a password.** It asks for it and never takes it as an argument.
- **`--json` is for scripts.** Within a main version, fields are only added.

Exit codes 0 to 6 are the same as in
[dtexec](https://learn.microsoft.com/en-us/sql/integration-services/packages/dtexec-utility), except 5:

| Code | Meaning |
| --- | --- |
| 0, 1, 3 | Succeeded, failed, stopped |
| 4 | Not found |
| 5 | Refused: a value is missing or you lack the right |
| 6 | Mistake in the command |
| 10 | Waiting for a person |
| 11 | `--timeout` ran out, but the execution carries on |
| 12 | Not started: the job was busy or disabled, a job it needs was not done, or maintenance is on |
| 13 | No answer from the server, outcome not known |

**On the server's host,** `rune server` has the commands `install`, `update`, `restore`, `stop` and `key change`.

**Signing in.** A script on a Windows domain uses the account it runs under. Any other script uses a **script account**,
with grants like a person's and a token that [expires](platform-servers.md#signing-in). The token is read from a file or
from the environment variable `RUNE_TOKEN`. A script account cannot approve a release, answer a waiting step or save a
secret.

## Step logs

Steps, tries, times, row counts and outcomes are always recorded. The level only decides which *messages* are kept:

| Level | What Varia writes by itself |
| --- | --- |
| **Error** | What failed, with the error number and text |
| **Warning** | Another try, a long wait for a limit |
| **Information** (suggested) | Server and database connected to, the SQL sent, files opened, the plan chosen |
| **Debug** | Every batch, wait and permission to commit |

Set it on the environment, the job or a single start.

- **Your own messages.** A graph has a **Write log** step, a Function a **Log** node and a Script `log`. Each takes a
  level, a text and named values. What a program prints is kept too.
- **The log screen** searches across executions by time, job, step, level and text. Without *See row data*, SQL, error texts
  and your own messages stay hidden.
- **Size and cleanup.** Lines are kept in PostgreSQL, one table per day. The suggested limits, which you [can
  change](platform-events.md#cleanup-and-size-limits), are 30 days and 10 MB per execution. Past that size only warnings
  and errors are kept, and one line says so.
- **Passwords.** The worker replaces every password it was given with `***` before a line leaves it. A Script that
  fetches its own calls `log.Hide(value)`. One that was cut in two or reshaped can still get through.

## Outside monitoring

Varia can send to tools that take OpenTelemetry, an open standard, once you enter an address. The free OpenTelemetry
Collector passes them on, for example to [Azure
Monitor](https://learn.microsoft.com/en-us/azure/azure-monitor/containers/opentelemetry-protocol-ingestion). Only the
server sends, from what it has already saved, so workers need no setup.

- **Sent:** a trace of each execution with its steps and tries. Numbers such as failures, run times, row counts, waiting
  starts and busy workers. Varia's own messages, without SQL or the text of database errors.
- **Never sent:** row data, parameter values, SQL text and secrets.
- **Your own log messages, and the text of errors,** each have a switch, off at first, because they may contain anything.
  Only someone with *See row data* can turn it on, and a changed address turns it off again.
- **One id goes all the way through:** event, server, worker, log lines and audit record. An HTTP step can pass it on in
  the standard `traceparent` header, if you tick that.

## Charts, late tables and being told

**Each job page has a chart.** One bar per execution shows its run time, colored by outcome, over a month or a year. A
step keeps its history when it is renamed, and the page says what it was called.

**Trends** shows the same for all jobs together. **Loads** lists every load step with its table, its last load and its row
counts. Both use only the history of executions, so there is no forecast, and no owner or description of a table. For a
table, the page says *Other programs may write here too. That is not known.* Each of these pages can be saved to a file.
Sending one by mail comes later. A view that you save stays on your own computer, and you can send somebody a link to it.

**A table that was not updated in time** needs only an ordinary graph on an hourly schedule, with one [Check
table](platform-checks.md#check-table) step with the rule `fresh ModifiedAt within="6h"`. If the check fails, the job
fails and opens an alert, which closes when a later check succeeds.

**Who is told, and when,** is a list on the job: on failure (suggested), on success, or on the first success after a
failure. A new job starts with the [address from setup](platform-events.md#alerts), on failure. If the job retries by
itself, the failure message and the alert wait until the last try has failed. They are sent at once if a planned try will
not run when it is due, for example because the next start replaced it or because it waits for another job. When a step or
release waits for approval, everyone who may answer gets a message with a link that opens it in Varia. It names the job
and step, not the question, which may hold data.

## The audit record

It covers what **people and scripts** did. What a schedule started is in the history.

- **Access and server:** sign-ins, refused attempts, roles, secrets saved (the name only), workers, backups
- **Releases, jobs and settings:** every release submitted, approved or rolled back, and every save, enable and disable
- **Executions:** start, stop, retry, steps marked done, approvals, Unknown results settled with the note, debugging, rows
  viewed, files saved with row data, such as a report with error texts

Each entry has the time, who, from where, what they did, the grant that allowed it and any reason they gave. It is saved
together with the change. If it cannot be saved, the change does not happen. Reading the record is a right of its own.

**How it is protected, and what that is worth:**

1. The server's PostgreSQL account may add and read entries, not change or delete them. Only the updater on the host
   uses the account that owns the table. That stops mistakes and a hacked server program, but not whoever controls the
   database: a table's owner [can always give the rights back](https://www.postgresql.org/docs/current/ddl-priv.html).
2. A copy outside the server shows whether entries were changed or removed later.
3. Neither proves that a hacked server wrote the truth.

**How long:** until an administrator removes entries older than a date, on the host. That is itself recorded.

**The copy** goes out as OpenTelemetry logs, to an address of its own. Monitoring data can be lost if the receiver is
down. For this copy, the server remembers what the receiver has confirmed, sends the rest later, and alerts if it falls
an hour behind.

## Install and update without internet

Each version has one download for a Windows server and one for a Linux server. Each holds everything:

- The server and PostgreSQL. On Linux these are container images in one file, for `docker load`.
- Workers for Windows and Linux, the command line, the [runner](platform-automation.md#how-it-works) for hosts, and Varia's
  own extensions.
- The desktop app for Windows, Linux and Mac (Apple Silicon). Varia brings its own OpenSSL for the Mac and for
  [older Windows and Linux](platform-secrets.md#windows-linux-and-mac), so a fix there is a new version of Varia.

**Is it the real file?** Today's releases have a SHA-512 for each file, but [no signature](updates.md#integrity). Whoever
can replace the files can replace that list too. From the first server on, Varia signs the list with its **release key**
(ML-DSA-87). Every Varia program contains the public half, and that of a spare key.

- **The private half is a GitHub secret** that only one job of the release workflow can read. That job signs the list and
  does nothing else, installs no npm packages, and starts only after a person approves it in GitHub.
- **The spare key stays off GitHub,** on a USB stick. If the first key leaks, the next version is signed with the spare,
  which existing installs accept. That version no longer accepts the leaked key, and brings a new spare.
- **What this does not stop:** someone who controls the project's GitHub account can still release a false version. Until
  an install has the version signed with the spare, it also accepts files signed with a leaked key.

How a download is checked:

- **Updates** are checked by the version you already have.
- **For the first install,** get the public key from the project's page on a computer with internet. You trust that page
  this one time. Then use OpenSSL 3.5, which Git for Windows can include:

```text
openssl pkeyutl -verify -pubin -inkey varia-release.pub -rawin -in files.sha512 -sigfile files.sha512.sig
sha512sum -c files.sha512
```

Windows and Mac still warn about an unknown publisher. On a Mac you [allow it
once](https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unknown-developer-mh40616/mac).

### Updating

The server never looks for a new version. Its page knows of one only from a desktop app that is newer.

1. **Server.** Copy the file to the host and run `rune server update <file>` there. An update never starts from a web
   page. The command checks the signature, refuses an older
   version and lists running loads. Then it stops the server, takes a backup, updates and tests. If a test fails, it goes
   back to that backup. Workers, desktops and webhooks can reach the server only after the test, so going back forgets
   nothing.
2. **Workers** fetch the new version from the server. A small updater on each machine checks the signature itself, so a
   hacked server cannot send another program. It also refuses a version older than the one it has, because an old signed
   version may have a known hole. Going back needs a command on that machine. A worker in a container needs the new image
   from you.
3. **Desktops.** Install the new app from the same download.
4. **Runners that you installed as a service.** Rune never updates these. The server page lists the ones that are too old,
   and you install the new version on those hosts.

**Going back later.** [Restore](#restoring-step-by-step) the backup that the update made.

### Building in a closed network

Running needs no packages, because a release contains all its parts. Building needs the NuGet packages your project uses.
Where there is internet, run:

```text
rune packages save finance/rune.project --to packages/
```

Carry the folder over and choose it as the package source. NuGet accepts a [plain
folder](https://learn.microsoft.com/en-us/nuget/hosting-packages/local-feeds).

## Backup and restore

| Part | In the backup | Why |
| --- | --- | --- |
| PostgreSQL: releases, jobs, history, logs, audit record, encrypted passwords | Yes | One `pg_dump`, a [consistent copy that blocks nobody](https://www.postgresql.org/docs/current/app-pgdump.html) |
| Files: event bodies, artifacts, stored results | Yes | The database points to them |
| Stages and captures | No | A restored server never continues old work, so nothing would read them |
| The [keys kept in files on the host](platform-secrets.md#every-store-and-link), such as a builder's signing key | No | Installing on a new host makes new ones. Give the builder's new public key to each server that trusts it |
| The [server key](platform-secrets.md#one-key) | No | With it, a stolen backup would open every password. Setup makes you save a copy of a key that Varia made. If you provide the key, keep a copy yourself |

**Database first, then files.** A file is always written before the row that points to it, and never changed afterwards.
No file and no daily log table is deleted while a backup runs. So the
backup has every file that its database names. A list with each file's hash is written last, and without it the backup
does not count.

**How often:** every night and before each update, to another machine or S3-compatible storage. You can make it every
hour. Backups older than 30 days are removed, unless you [change that](platform-events.md#cleanup-and-size-limits). An
alert opens if one is missed. It is encrypted with the server key, because logs and input values in it would otherwise be
readable.

**A test runs by itself every week.** It loads the newest backup into an empty database, checks every file, and
removes it again.

### Restoring, step by step

1. **Make sure the old server is off** and stays off.
2. Install the version that the backup names. Run `rune server restore` with the backup and the server key that was in use
   when it was made. With that key, workers recognize the server. If the keys were changed after this backup because
   someone may have copied them, change them again before you end maintenance.
3. The server starts in maintenance, with every session and token void. An administrator checks who has access and which
   workers, joining keys, installed runners, builders and extensions are accepted, because the backup may bring back
   someone who has left, or a worker that was removed. No worker gets a password before that.
4. Go through the list below, review jobs, lists of targets and access, and end maintenance. A job that was disabled or
   deleted since the backup is back and enabled. Where an environment asks for a second person, [that still
   applies](platform-servers.md#a-second-person).

| The list shows | What you do |
| --- | --- |
| **Executions unfinished in the backup.** They end as *Interrupted by a restore* | Start from the top, or leave. None picks up halfway, because the backup may lack a permission to commit. Their loads may have committed since, so look in the target first if the graph only adds rows |
| **Data windows loaded since the backup,** which the server has forgotten | Look in the target, then mark them loaded or run them. Jobs that work on windows stay held until then |
| **Release numbers given since the backup** | Sign in to your other servers before the first build, so that the [count](platform-servers.md#one-number-everywhere) goes on from the highest number they know |
| **Starts due since the backup, and everything else that the workers' own records say ran,** such as a **Run now**. Rune compares them by id, because a worker's clock may be wrong. Workers that are gone or do not answer are named, because their work may be missing here | Look in the target first if the graph adds rows. Then run or leave. None starts by itself |
| **Files and messages that look new** only because the server forgot them | Run or leave. Webhooks since the backup are gone, so ask the sender to repeat them |
| **Passwords changed since the backup.** The old ones are back. The audit copy names them, if you keep one | Type them again |
| **Failed executions,** whose Stages are gone | Retry from the top only. Look in the target first if the graph adds rows, because a retry since the backup may have loaded them |

Releases, and changes to jobs, lists of targets and settings, made since the backup must be made again. The audit copy
shows what they were.

How far a load got is not on the list, because your graph [saves that
itself](platform-executions.md#keeping-a-value-between-executions), for example in the target. Values kept on the Varia
Server, if we build that, do go back, and would be listed.

## Three more ways to recover

**Mark as done, or skip.** A retry runs a failed step again, unless you choose one of these for it:

| Choice | What happens |
| --- | --- |
| **Mark as done** | You fixed it by hand, and what follows runs. If a later step needs a value from it, or a variable that it sets, you type one. If it needs rows, this choice is off |
| **Skip** | The step counts as *not chosen*, so whatever depends only on it does not run either. Varia first lists what still runs. If that includes a step that saves how far a load got, the skipped rows are never read |

A Data Flow, or a Sequence marked [one transaction](platform-containers.md#one-transaction) or [keep one
connection](platform-containers.md#keep-one-connection), is one choice as a whole. In a loop you can choose it for one
item, and it then counts for the whole Data Flow of that item. Varia asks for a reason and records it.

**Wait between tries.** *Retries* is 0 until you change it. Beside it, type the waits: `1m, 5m, 15m`. The last one
repeats. In a graph, a wait holds no worker and no limit of the step. A limit on the job [stays
held](platform-events.md#one-at-a-time), except while the execution only waits for a person.

**Run part of it again.** Execution 1300 succeeded, but with the wrong exchange rates. Pick **Load rates** in it, and
choose *only this* or *this and everything after*. A new execution starts, with `rerunOfExecutionId` pointing to 1300. It
uses the same input values, and the other steps' results from 1300. If a picked step reads a Stage, which is deleted after
a success, you must also pick the step that fills it. The new execution takes its turn like any other of the job. But it
cancels no half-finished load, closes no alert of another execution, and is no new success for [jobs that need this
one](platform-events.md#jobs-that-need-other-jobs).

Rune first lists what will be written again. It warns where rows would double, where older rows would replace newer ones,
and where a step would set a saved value back.
