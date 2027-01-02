# BigQuery

Varia connects to Google BigQuery beside SQL Server. This page describes how it works now: the Connect dialog, saved
connections, sign-in, identity pins, connect and disconnect, the pre-connect methods, execution, Object Explorer, Job
History, errors, emulator mode, what Varia does not do yet and testing. Search Objects indexes BigQuery connections too
([Search Objects › BigQuery](object-search.md#bigquery)), docs/googlesql.md describes GoogleSQL editing, and
docs/language-services.md its [completion](language-services.md#completion-from-the-index),
[Go To Definition and Peek](language-services.md#go-to-definition) and [Move Commas](language-services.md#toggle-brackets-and-comma-placement). For running one query across multiple BigQuery projects or querying SQL Server and BigQuery side by side, see [Multi-server and Cross-Engine queries](multi-server-query.md).

Varia runs GoogleSQL only; legacy SQL is refused (`LEGACY_SQL`). SQL Server-only features are hidden for a BigQuery
connection rather than half-working, through the catalogues' `providers` and the method gate (docs/architecture.md,
Provider gating): Activity Monitor, Integration Services, SQL Server Agent, Table Designer, object actions other than
Properties, SQL Server execution plans (Estimated, Actual and Live), client statistics and Toggle Brackets. Object Explorer's live status chips
have a BigQuery chip of their own ([Object Explorer](#object-explorer), Running jobs). A BigQuery connection's icon is Varia's own (a magnifier over bars), not Google's logo.

## Editor hints

In a single GoogleSQL query, [query hints](language-services.md#query-hints) show known output types,
nullability and the columns referenced by numeric `ORDER BY` and `GROUP BY` positions. Use the BigQuery
overrides in Options to change visibility just for this dialect. A session default, temporary table or
incomplete field path can make a column uncertain. The editor skips those labels. Revealing a hint does
not submit a job, run a dry run or request additional schema data. A complete cached schema lets the editor
count top-level fields, including one for each record regardless of how many members it contains.
Choose **Peek** beside a table, view or routine to open its metadata. For example,
`JOIN sales.orders AS o` can show `Peek orders AS o` on the JOIN line.

After a script with several SELECTs, **Script · View BigQuery Job** opens the parent in My jobs.
**Include verified child jobs** under **View BigQuery Job** adds a link for each matching SELECT.
If BigQuery returns only the final page or omits a child or its source position, Varia skips the
per-statement links and combined row count. A script total **in BigQuery** requires a reported total
for every SELECT. If one is missing, Varia can still sum rows returned or retained locally when every
grid supplies the same kind of count. Other verified counts and grid links remain available.
See [query hints](language-services.md#query-hints) for result navigation and whole-run options.

## Connect dialog

**Server Type** (SQL Server or BigQuery) sits above the details tabs on the right pane. A new dialog opens on the type connected to
last (across both libraries; SQL Server when there is none). The arrow keys only move between the two types; Enter, Space or a
click picks one, because picking BigQuery checks the sign-in. Switching keeps each type's fields, and a note above the
footer offers **Undo** back to the previous type until the first edit, Reset, attempt or switch back. Choosing a history row switches to its type. BigQuery has no Connection String
tab, no Encrypt, TLS or SqlClient options and no Register server.

| Field | What it does |
| --- | --- |
| Account line | `bigquery.account` for the chosen sign-in, 250 ms after it changes; **Check again** retries. It names the account (and the impersonated service account) or why sign-in failed. |
| Authentication | gcloud credentials (ADC), Service account key file or Workload/workforce identity federation (below). Changing it forgets the picked file. |
| Key File or Configuration File | Service account key and federation only. **Browse…** opens main's file picker (`connections-pick-key-file`); the renderer gets an opaque reference and the file's name, never its path. |
| Project | Enter the billing project ID, such as `my-project-123`, or pick it from the list. The combo and **Browse** in the sources pane list up to 10 pages (10,000 projects) from `bigquery.projects`. If the ID is invalid, the field and the buttons explain how to correct it. |
| Location | Automatic (from the default dataset) or a BigQuery location. |
| Default Dataset | Typed or picked from the project's datasets (`connections.databases`, below), loaded when the box is focused or with its button; a dataset in another location is noted. |
| Advanced tab | Inline properties with a modified-count badge: Maximum Bytes Billed (MiB, GiB or TiB, binary), Impersonate Service Account, Ask before running a query over the cost threshold (cleared by "Don't ask again"), and **Prompt Above**, the connection's own threshold in whole GiB (empty, its placeholder naming Options' value, follows Options'; Cost, below). A value that cannot be used says why under its field, in the error color. |

**Maximum Bytes Billed** accepts fractional amounts and stores the limit in whole bytes. When you reopen the connection,
Advanced shows the largest whole unit that fits exactly, or fractional MiB. For example, a limit of 12,845,056 bytes
appears as 12.25 MiB. Hover over the amount to see the byte count. Saving without edits keeps that limit.

When BigQuery connections share a name, Object Explorer, Query Server, Cross-Engine targets and results,
and Job History tabs show differences in Maximum Bytes Billed,
location and impersonated account. Hover over a connection to see its limit even when the name is unique.
**Use Options** means the setting under Query Execution › BigQuery applies, which may allow queries of any size.

**Test Connection** loads the datasets with the dialog's options (it proves sign-in and the project without creating a
job); **Connect** opens the connection through main's connection owner like SQL Server's (receipts, reuse, the target's
principal pin), with Labels & custom properties (name, colour, environment) and Auto reconnect as for SQL Server. Password fields
and Remember password do not exist for BigQuery: Varia keeps no BigQuery secret. Typing a saved connection's project,
dataset and sign-in fills in its Location and Maximum Bytes Billed unless you set them in the form; settings that name no
other saved connection show the ones the form began with. Connect and Test Connection always use the values shown. Save from a
dialog opened for an existing connection keeps a saved Location or cap that connection lacks, and then shows it.

A federation configuration whose `credential_source` is a file: when it is picked, the dialog asks **Use
this token file?**, naming the token file; a file source main cannot show as one full local path is refused. **Use It** records the confirmation (`connections-confirm-source`); main
refuses the configuration's sign-in until then, and fails closed where it cannot ask (a background reconnect). A changed
token path asks again. gcloud credentials whose ADC file is such a configuration (`gcloud auth application-default login
--cred-file`, or the file `GOOGLE_APPLICATION_CREDENTIALS` names) ask the same question in a box from main the first time
a Connect, Test Connection, Browse or the Default dataset list (which loads when the field is focused) needs them; a background reconnect and main's own job cancels never ask, and refuse.

## Saved connections

BigQuery entries live in `WorkbenchProfile-v2/bigquery-connections.json` beside SQL Server's library: favourites, saved entries and the 30
most recent connects, each keyed by its settings, with environment labels, the cost-prompt choice (`costPrompt: false`) and the connection's own threshold (`costThreshold`,
whole GiB; [Cost](#cost)) per entry, written atomically and quarantined if unreadable. An entry with a key file keeps the file's path for main only; after a restart main reads the
saved connections when a reference is first needed (a reconnect at startup included) and maps it back to its file. An
entry pruned from the 30 most recent leaves its key file's path behind (`keptKeyFiles`, the newest 48, for main only; with the 200 saved entries that stays within main's 256 remembered key files), so a
connection still open from it reconnects after a restart without asking for the file again; a later connect from the
history or the dialog takes the path back into an entry. Removing an entry forgets its path, a kept copy included, so a target whose entry was removed asks for the key file again. The file also keeps the newest 64 confirmed federation token files and per-principal Starred Projects (up to 64 principals, 200 projects each; separate from connection identity, so starring projects never creates duplicate connections; legacy `extraProjects` from earlier files migrate into Starred Projects automatically). The dialog's history
lists both engines by recency: a BigQuery row shows the project where SQL Server shows the server, then `BigQuery`, the
default dataset and the sign-in (with the key file's name). Object Explorer, tabs, the query bar and the status bar show
the project where SQL Server shows the server; the query tab's **Dataset** box, and the palette's Change Database, list the
project's datasets with `<no default dataset>`, and the status bar shows Project, Account and Dataset. Saved BigQuery targets reconnect at
startup with their pinned account, like SQL Server's.

## Packages

The backend uses Google's REST client, `Google.Cloud.BigQuery.V2` 3.12.0, which brings `Google.Apis.Auth`,
`Google.Apis.Bigquery.v2`, `Google.Api.Gax.Rest` and `Newtonsoft.Json`. Every client and credential takes its HTTP
client from `BigQueryEnvironment.Http`, so requests take the BigQuery route of Tools › Options › Environment › Network
([Network and proxies](network.md)) and the certificate store, and the offline checks replace it with a fake. Storage
Read's channel takes its own route ([Storage Read](#storage-read)).

- **Licenses.** `backend/package-licenses.json` lists every package the backend resolves with the license its `.nuspec`
  declares (`node scripts/package-licenses.mjs` regenerates it after a restore). `tests/backend-licenses.test.ts` holds
  it to `packages.lock.json` and allows only MIT, Apache-2.0 and BSD-3-Clause, plus named exceptions (SqlClient's SNI, and SourceGear's `SQLite` native package, whose license file says SQLite is public domain).
  `THIRD-PARTY-NOTICES.txt` (`node scripts/third-party-notices.mjs`, held by `tests/license.test.ts`) carries their attributions and license texts into every package.
  Google's libraries are Apache-2.0 and BSD-3-Clause.
- **Size.** The win-x64 self-contained ReadyToRun backend grows by 4.6 MB (1.9 MB compressed) with the REST client.
  Adding the Storage Read API and Arrow (`Google.Cloud.BigQuery.Storage.V1` 3.20.0 with gRPC, `Apache.Arrow` 23.0.0, for
  Storage Read) adds 5.4 MB more (2.2 MB compressed); `Apache.Arrow.Compression` 23.0.0 (Zstandard through
  `ZstdSharp.Port`, which brings K4os's LZ4) adds about 0.6 MB of assemblies.

## Authentication

| Mode (`authentication`) | Credential material main sends (`credential.source`) | What the backend accepts |
| --- | --- | --- |
| `gcloud` (the default) | ADC's order: the file `GOOGLE_APPLICATION_CREDENTIALS` names (`adc`), else gcloud's `application_default_credentials.json` under `CLOUDSDK_CONFIG` or the platform's gcloud folder (`adc`), else `metadata` | `authorized_user`, `service_account`, `external_account`, `external_account_authorized_user` or `impersonated_service_account`; `metadata` asks the metadata server, and none answering within 3 s is `AUTH_EXPIRED` with how to sign in |
| `serviceAccountKey` | The picked file (`file`) | `service_account` only |
| `externalAccount` | The picked file (`file`) | `external_account` or `external_account_authorized_user` |

Any mode may add `impersonateServiceAccount`: the backend signs in as above, then asks IAM Credentials for the service
account's token. Google's library impersonates only from a service account, a user, the metadata server or a federation
configuration that impersonates nothing itself, so a workforce user or a credential that already impersonates fails
`AUTH_KEY_FILE`, as does an `impersonated_service_account` file built on one.

- **Main reads the files** (`src/main/bigquery-credentials.ts`), except a federation file source (below). The renderer
  names a key or configuration file only by an opaque reference (`BigQueryKeyFiles`: the token main's picker returned,
  which a saved entry keeps), never a path. A picked file must be a regular `.json` file on a local disk (never a UNC share or device path);
  any credential file is at most 64 KiB and valid UTF-8. Its content travels only in a sensitive
  request (zeroed once written), and no message names its path or content.
- **Typed loads.** The backend loads each type with its own `CredentialFactory.FromJson<T>`, never the generic
  `GoogleCredential.FromJson`, and builds an impersonated file's source credential itself.
- **URL pins for every type.** `universe_domain` must be `googleapis.com`. `token_uri` must be Google's token endpoint;
  `token_url`, `token_info_url` and `revoke_url` Google's STS endpoints; the impersonation URL IAM Credentials'
  `generateAccessToken` for one service account; an impersonated file's `source_credentials` are checked the same way
  and may not impersonate again. Any other URL field must be https on a Google host, and an object or array Varia does
  not read is refused. Every field name must be Google's lower-case spelling and appear once at every depth, since the
  library's loads match names case-insensitively and keep the last. A refusal is `AUTH_KEY_FILE` naming the field, never
  its value.
- **Federation sources.** `credential_source` may be a fully qualified `file`, AWS (metadata URLs on `169.254.169.254`
  at their documented paths, `environment_id` `aws1`, and the exact regional verification URL, which is signed, never
  called; the IPv6 host `fd00:ec2::254` is refused because Google's library cannot load it) or Azure (the instance
  metadata token URL with only `api-version`, `resource`, `client_id`, `object_id` and `msi_res_id`, and only the
  `Metadata: True` header). `executable` and `certificate` sources are refused. The subject token's `format` is `text`
  or `json` with its field. Instance metadata requests (plain http, answering with credentials) bypass the system proxy, never follow a redirect and are capped at 64 KiB. Google's universe and the metadata token URL are set explicitly, so `GOOGLE_CLOUD_UNIVERSE_DOMAIN` and `GCE_METADATA_HOST` cannot move a request or a token to another host.
- **The backend reads file sources itself, again on every token exchange**, so projected Kubernetes and OIDC tokens
  rotate; it is the one credential file main does not read. The path comes only from a configuration main read and must
  be a full local path: on Windows a drive-letter path on a fixed or removable drive (no UNC share, network drive,
  device or NT path, and no link on the way that leads to one); elsewhere a path under a single `/` outside automounted folders (`/net`, macOS's `/Network`, and every autofs mount point the mount table lists; a home folder on an automounted NFS share is refused like a network drive), with links read before they are followed. The rules are
  judged on the file's canonical path (links, junctions and short names resolved): a file under Varia's user data,
  gcloud's folder, `~/.ssh` or `~/.aws`, the ADC file itself, anything under `/proc`, `/sys` or `/dev`, anything but a
  regular file (a FIFO is opened without waiting and refused), a file over 64 KiB, or a Google credential file (with or
  without a byte order mark) is refused, so its content never reaches Google's STS. A read that does not finish in
  5 seconds fails the exchange. No message names the path or the content.
- **Tokens** stay in backend memory. Messages carry Google's text on one line with access, refresh and JSON Web Tokens
  redacted.

## Identity pins

Each connection pins the principal Google verified at connect, as `ConnectionInfo.principalId` (`bigquery:` and the pin):

| Credential | Pin |
| --- | --- |
| Service account key | `serviceAccount:` and the key's `client_email` |
| User (gcloud) | `user:` and the email tokeninfo names for the access token (its `sub` without one) |
| Metadata server | `computeEngine:` and the metadata server's service account email |
| Federation, file or Azure | `external:` the audience and the subject token's subject (a JWT's `sub`, a SAML assertion's NameID; a token with neither is refused) |
| Federation, AWS | `aws:` the audience and the instance role (or the access key id when AWS's environment variables supply keys) |
| Workforce user (`external_account_authorized_user`) | `externalUser:` the audience and the username STS introspection names |
| Any, impersonating | `impersonated:` the service account and the base pin |

A pin longer than 247 characters, or not one visible line, is replaced by its SHA-256 fingerprint. Whenever a
connection's token changes (a refresh), the backend resolves the principal again before the token signs anything; a
different pin fails `AUTH_IDENTITY`, naming kinds only. A file source's subject is checked on every read the same way.

## Connect and disconnect

`connections.connect` with `provider: 'bigquery'` takes the BigQuery options (`src/shared/connections.ts`) and main's
`credential`. The backend signs in and pins the principal, then probes with a dry run of `SELECT 1` in the billing
project (free; it proves `bigquery.jobs.create`), labelled `varia_client: varia` like every job Varia creates. With a
default dataset and no location, `datasets.get` gives the connection's location. Connect has 40 s (12 s for a background
reconnect) inside main's deadline. The answer is a `ConnectionInfo`: the project as `server`, the dataset as `database`,
`BigQuery` as `serverVersion`, the account as `login`, the pin as `principalId` and `providerId: 'bigquery'`.

Main opens a BigQuery connect through `ConnectionOpenService`, as for SQL Server: it adds the credential, refuses
Remember password and credential references, pins the verified principal to the target (another account on a pinned
target is `identity-changed`, and an answer without a verifiable principal is refused), records the connect in BigQuery's
history and registers the handle's provider so methods for the other engine are refused before they reach it.

The default dataset is a setting of the connection, not part of its identity: a connect that matches a live connection in
everything else (project, location, sign-in and account, key file, impersonation, maximum bytes billed) but names another
dataset, or none, changes that connection's dataset instead of opening a second Object Explorer root. Main sends
`bigquery.setDefaultDataset` (main only) to the live handle, which takes the dataset and, when its location is Automatic,
the dataset's location (`datasets.get`, free); main then moves the target's settings and pin and tells the renderer through
`varia:connection-bindings-changed`, and History records the connect under the new dataset. New query tabs and the status
bar follow it; open tabs keep their own dataset and session. A dataset BigQuery cannot find fails the connect and leaves the
connection's own. Only a connect for a new target changes a live connection's dataset: Reconnect, a startup reconnect or
a dialog opened for a remembered target keeps that target's own dataset and, when another root of the project is live on
another one, opens its own handle. A connection the renderer has not yet accepted refuses a change (busy). Once the backend
has changed the dataset, the change stands even if Stop cancelled the connect; History is not written then.

`connections.disconnect` releases the handle and its client. A windowed result stays open with the blocks it has cached
(still charged until it is closed); reading a block it lacks answers `NOT_CONNECTED`. A SQL Server method for a BigQuery handle answers
`UNSUPPORTED_PROVIDER` (docs/ipc.md#providers).

## Pre-connect methods

The dialog's account line and project picker run before a connection exists. Both are sensitive, on the control lane,
with 30 s; the renderer sends the mode, key file reference and impersonation target, and main adds `credential`.

- `bigquery.account` signs in and answers `{ kind, account, impersonated? }`, creating no job.
- `bigquery.projects` answers one page of BigQuery's `projects.list` (up to 1,000, with `nextPageToken`), dropping ids
  that are not valid project ids and control characters in friendly names.

## Datasets

`connections.databases` with BigQuery's options (and main's credential) lists the billing project's datasets for the
dialog; `databases.list` does the same for a connected handle (the query tab's Dataset box). Both read every page of
`datasets.list` (a free REST call, no job) up to 10,000 datasets, sorted by name, each with its location; names
BigQuery's rule refuses are dropped, and a location that is not a location id is left out.

## Execution

`query.execute` on a BigQuery handle runs the editor's text as one query job (`SqlService.BigQueryExecution.cs`). It
takes an optional `dataset` (the query's default dataset; the connection's when absent) or `noDefaultDataset: true`
(explicitly clears the connection's default dataset; mutually exclusive with `dataset` and refused on SQL Server) and
ignores `database`. SQL Server's options (stop on error, actual and live plans, client statistics) are refused with
`UNSUPPORTED_PROVIDER`, in main and in the backend, and `#legacySQL` is refused with `LEGACY_SQL` before any job. A
BigQuery query tab sends its dataset (or `noDefaultDataset: true` when the user cleared the connection's default) and
leaves out SQL Server's options whatever the tab and Tools › Options hold. Execute on a tab with no connection opens
Connect and, once the
connection is ready, runs the query as a SQL Server tab does, through the same estimate and cost prompt. A restored tab whose job has
not re-attached yet only attaches, so that job's session and results come back first; Execute then runs as usual.

- **One job, never two.** The backend sends `jobs.insert` with a client job id (`varia_` and 32 hex digits), GoogleSQL
  (`useLegacySql: false`), the default dataset, the connection's maximum bytes billed, the execution timeout as
  `jobTimeoutMs` (BigQuery stops the job itself) and the `varia_client` label. After a network failure or a 5xx it asks
  `jobs.get` for that id and sends the insert again, under the same id, only when no such job exists; a 409 means the
  job exists and is read instead.
- **Polling and paging.** `jobs.getQueryResults` long-polls until the job is complete; that answer carries the first
  page (500 rows), and later pages ask for about 250,000 cells (500 to 10,000 rows). Times come as epoch microseconds.
  Reads retry transport failures, 429 and 5xx with backoff. A page larger than 64 MiB is refused rather than buffered.
- **Rows in memory.** `BigQueryColumnPlan` decodes each REST row straight into the result store's pages, as SQL
  Server's reader does: the same row limit, result budget (each page is charged while its rows are decoded), cell caps
  (text 65,535 characters, documents 2 MiB, bytes 32,766) and truncation notes. Rows past a limit stay in BigQuery and
  are counted from its `totalRows`; a result too large for the budget may instead stay in BigQuery
  ([Residence](#residence)). More than 4,096 columns keeps the first 4,096 with a note. A value that cannot be read
  is NULL with the read-error flag and one message for its column. Discard results reads no rows.
- **Types.** INT64, FLOAT64 (shortest round-trip), NUMERIC and BIGNUMERIC (canonical decimal text), BOOL, STRING, BYTES
  (binary), DATE (`2026-11-15`), TIME and DATETIME (`2026-11-15T09:30:00.5`, the fraction without trailing zeros),
  INTERVAL in canonical form (`1-2 3 4:05:06.5`), TIMESTAMP as `2026-11-15 09:30:00.000000 UTC`,
  RANGE, GEOGRAPHY (WKT), and JSON, STRUCT and ARRAY as compact JSON documents. Column types read as GoogleSQL writes them
  (`ARRAY<STRUCT<a INT64>>`, `NUMERIC(10, 2)`), from REST's legacy names too, and each sorts by its kind. Timestamp sorting,
  grouping, profile distinct counts and profile minimum and maximum values use the UTC instant down to its microsecond.
- **Summary.** Messages name the job (`project:LOCATION.job_id`), the rows (`(N rows affected)`, DML's affected rows),
  a DDL statement's completion, and the job's statistics: bytes processed and billed with their price, slot time and
  cache hit. The summary's `job` carries those figures plus the finished job's destination table (an anonymous temporary
  result table in a `_`-prefixed dataset, or a named destination table; for multi-statement scripts, `childTables` maps
  each `SELECT` child's temporary table to its result set index and `#Name` label, including when results are discarded)
  and Console-parity metadata (user,
  creation/start/end timestamps, priority, maximum bytes billed, session flag, and labels) with no extra BigQuery API
  calls. In the Messages tab, finished BigQuery runs render a collapsible **Job Summary Card** with the status pill,
  copyable Job ID, **Show in Job History**, **Console Link** copy, an expandable **Job details** grid, and a
  destination/temporary table strip with an approximate 24-hour expiry pill and one-click actions: clicking the
  hyperlink or **Inspect Properties** opens Varia's own BigQuery Properties tab (a free `tables.get` read that never
  indexes `_`-prefixed anonymous datasets), **Copy SQL Ref** copies the backtick-quoted `` `project.dataset.table` ``
  path, **Query in New Tab** opens a pre-filled `SELECT * FROM … LIMIT 1000;` tab, and **Insert** inserts the table
  reference into the active query editor. Inside the Results pane's compact bottom Messages strip, the card degrades to
  lean inline Job ID and table-link rows. For the current run, the full log and the strip remember which
  job details and child tables you expanded. One job's card is whole even in a short pane, and open details take the
  pane's height but for a few lines of the log, unless you set the height with the splitter. Switching tabs also keeps the height of the jobs pane in
  the full log. The Results status shows the bytes processed beside the row count
  ("1.24 GiB processed · < $0.01"). Each job's start and end also go to the renderer as a `query.job` event
  (docs/ipc.md, Query events).
- **Error positions.** BigQuery's `[line:column]` positions are the submitted text's; the backend maps them to the
  editor's, using optional bounded `lineMap` segments (for Execute Current Statement / dry-run preview) or adding a
  selection's first line and, on that line, its first column (`startColumn`).
- **Stop and the timeout.** Stop ends the request with status `cancelled` and sends `jobs.cancel` (best-effort: BigQuery
  may still bill work done before the job stopped); the execution timeout does the same. The note that says so keeps the
  closed Messages line under results the script already returned. A tab runs one query at a time (`SESSION_BUSY`).

In-memory BOOL columns order false before true when they sort, filter between values, pivot (groups, Min and Max) and profile. Saving as JSON writes Boolean values; CSV and tab-delimited text keep the displayed words.

### Scripts

A Read-Only tab checks every pipe operator before sending the script, including pipes in later statements and
subqueries. You can pass rows to a table function with `|> CALL`. Standalone procedure calls, writes and
unrecognized pipe operators are blocked.

A multi-statement script runs as one parent job whose statements are child jobs. Between polls (every 2 s) the backend
lists the parent's new children (`jobs.list` with `parentJobId`, newest first, so paging stops at the first child it has
read) and reads each finished one in statement order. The listing uses `projection=full`: the minimal projection leaves
out `statistics.query`, so it names no statement type, rows affected or DDL target. Full jobs carry each statement's SQL,
so each page is read under 16 MiB: the final listing asks for 200 jobs a page and a poll for 20, a page that fits doubles
the next (up to 200, and to at most half a size that was too large) and a larger one is asked again with a quarter. Only
the statistics and `configuration.query.destinationTable` are decoded, and the SQL is never kept. A statement too large to read alone leaves the listing incomplete:
a poll's incomplete listing reads nothing and stops the early reads, so statements keep their order, and an incomplete
final listing says that earlier statements' results may be missing and leaves the transaction unknown. A SELECT's rows become the next result set, a DML statement's affected rows a `(N rows affected)` line, any other statement its completion sentence, and "The script completed." ends
it. Early results show while the script runs. A listing that fails between polls stops the early reads (`jobs.list`
needs `bigquery.jobs.list`, which the Job User role lacks); a final listing that fails shows only the last statement's
rows and says so. A failing statement names its editor position and how many statements before it ran and were billed.

### Named result sets

BigQuery queries and scripts support `#Name="…"` marker comments just before a query statement (`SELECT`, `WITH`, `FROM`
pipe syntax, or a parenthesized query) without altering the SQL sent to BigQuery
([Named result sets › BigQuery](named-result-sets-scope.md#bigquery-googlesql)). Markers work in `-- #Name="…"`,
`/* #Name="…" */`, `# #Name="…"` and bare `#Name="…"` comments (requiring `=` after `#Name`, so `#Names` and prose
comments like `#Name: orders` are ignored). Single queries keep their name whether in memory, read via Storage Read,
windowed in BigQuery, loaded into memory, re-run in place, or re-attached via `query.attach`. Multi-statement scripts
match child jobs using `statistics.scriptStatistics.stackFrames` (`startLine`/`startColumn`, without keeping child SQL
text), with a safe positional fallback when stack frames are absent and no control-flow or dynamic statement precedes the
query. Markers on or inside `IF`, `LOOP`, `WHILE`, `REPEAT`, `FOR`, `BEGIN … END`, `CASE`, `CALL` or `EXECUTE IMMEDIATE`,
on non-result statements, on oversized scripts (> 262,144 characters), or when child jobs cannot be listed leave the
result unnamed and emit bounded informational notes in Messages (up to 20 per run).

### Sessions

Each query tab has its own BigQuery session, so temp tables, variables and transactions carry from one Execute to the
next. The tab's first job creates it (`createSession`); later jobs carry its id (`session_id`), which never leaves the
backend. Emulator mode has no sessions. A session runs one job at a time: a job Varia stopped, or lost track of after a
network failure, must reach DONE before the next one runs, and Messages says the tab is waiting for it. A job BigQuery
refused, or whose request never left the machine, holds nothing; nor does one cut off in flight that jobs.get never finds.

- **Location.** A session lives in one location. A tab's first job runs in its dataset's location when the connection's
  location is Automatic (`datasets.get`, cached), else the connection's, where every session then stays. On an Automatic
  connection, choosing a dataset in another location (or the same one again) asks "Switch this tab to EU?": Switch ends the session (asking first about a running query and an open transaction, as a
  close does) and the next Execute starts one in the new location; Don't Switch keeps the dataset and session. A query
  sent with such a dataset anyway is refused with `LOCATION_MISMATCH`. Temp tables in a session are billed as storage
  until the session ends.
- **Session defaults.** A session's `SET @@dataset_project_id` and `SET @@dataset_id` last for the session. BigQuery then
  refuses any job whose default dataset is in another project than the session's, so a query sent with the tab's Dataset
  box goes without it while the session's project differs (Messages says so), as does a script that assigns
  `@@dataset_project_id` itself (as a SET target, or in the string an `EXECUTE IMMEDIATE` runs: its literal, or anywhere in
  the script, comments included, when it runs a variable or an expression; reading it in an expression does not count); the dry run follows the
  same rule. After a query whose text names either variable (outside strings and comments, or in an `EXECUTE IMMEDIATE`
  string as above), the run reads both back in the session (`SELECT @@dataset_project_id, @@dataset_id`,
  free) before it releases the session, and Messages says what changed. When that read fails, or the run stops before it
  (Stop after a SET ran), the next query in the session reads them first, and until then a project the run may have set
  counts as set, so no default dataset goes out and the query bar shows a session project Varia could not read; Reset
  ends that too. A job BigQuery refused or never created ran nothing, so it leaves them alone (a script BigQuery reports
  failed as it accepts it may have run statements first, so it counts as having run). A multi-server transaction target, in its own new session, goes
  without the default dataset when its script assigns `@@dataset_project_id`, and its estimate does too. The session's `@@dataset_id` takes precedence
  over the tab's Dataset box. Values read in an earlier session (expired or ended) are dropped with it.

  Every query result run in the session carries what the query bar shows (`BigQuerySessionInfo`): the default project
  and dataset as last read, the temp tables the session's statements created and did not drop (from `ddlTargetTable`,
  the first 64 named, 256 tracked) and the transaction. Completion in the tab suggests those temp tables by name where a
  table name goes, bare or after `_SESSION.`, until the session ends (names only: the index never reads their columns).
  While the session sets another project or a dataset, the Dataset box shows the effective default (`project.dataset`,
  or `<no default dataset>` when Varia sends none) with **Reset**, which runs `SET @@dataset_project_id = NULL` and
  `SET @@dataset_id = NULL` in the session and reads them back
  (`bigquery.resetSessionDefaults`; also BigQuery: Reset Session Default Project and Dataset in the palette); the status
  bar's Dataset segment follows. The **Session chip** beside the estimate counts, in place of its icon, what the session
  holds that a fresh run would not (another project, a dataset, each temp table, an open or unknown transaction); its
  popover lists them, holds the tab's mode and offers Reset whenever a session is open, since a procedure or a stopped
  run can set the defaults without Varia reading them. In a short window its list of temp tables scrolls, so the mode, Reset
  and Close stay in view. Reset after a stopped run first waits for the stopped job to
  finish, as the next Execute would.
- **Fresh each run.** A tab in this mode sends `noSession` with each Execute and Preview Rows: the job runs with no session id and creates
  none, so its SET, temp tables, variables and transaction last for that run only, as in the BigQuery console; its dry
  runs go without the session too. Switching a tab to it (the Session chip, or BigQuery: Toggle Session Mode) ends the
  tab's session first, asking as a location switch does about a running query, a held job or an open transaction
  (Don't Switch keeps both); a run waiting at the cost prompt takes the mode as it is when it is sent. Closing a Fresh tab
  whose job runs leaves the job running or cancels it, as answered. New tabs take `queryExecution.bigQuery.queryMode` (In a session by default) at their first run
  and keep it; a tab reopened after a restart takes the setting again, as it starts a new session anyway, unless it re-attaches to a
  job in its session, which pins it to Session mode.
- **Transactions.** The backend tracks the session's transaction from the statement types of its jobs, top-level and
  child: `BEGIN TRANSACTION` opens it, a successful `COMMIT` or `ROLLBACK` closes it, and a statement failing inside it
  makes it unknown (BigQuery names no reason, so message text is never read for this), as does a script whose children
  could not all be listed or a finished job's statements could not all be read. When the transaction state is unknown,
  the query bar and status bar show **TXN (?)**. Open the indicator or command palette to commit or roll back
  once the query stops. A Read-Only tab allows only a rollback.
  The idle warning still applies while the state is unknown. A successful new `BEGIN TRANSACTION` starts
  the displayed age and the warning interval over, even if the previous transaction was uncertain.
  `QueryResult` carries `{ tranCount, tranState, xactState, tranOpenedAt }` from `BigQueryTabSession.Transaction`, and `query.session.state` answers from this, with no request to BigQuery: open is
  `{ transactionCount: 1, checked: true }` (plus `xactState` when `inspectXactState: true`), unknown or a stopped job not yet DONE is `checked: false`, and a running query
  answers `SESSION_BUSY`. `query.transactionAction` runs `BigQuerySql.Commit` (`COMMIT TRANSACTION`) or `BigQuerySql.Rollback` (`ROLLBACK TRANSACTION`) serialized through `BigQueryTabSession.Queue` (guarded against `Active`, `HoldsJob`, and `Tail`, and rejecting nested `commitAll` with `INVALID_PARAMS`).
  If BigQuery reports that no transaction is active, choose **End Session** in **TXN (?)** to switch this tab
  to **Fresh each run**. Ending the session discards its temporary tables and variables. To open a new session
  on your next run, switch back to **In a session**.
- **Closing.** A locked Read-Only tab with an open or unchecked transaction offers Roll Back or Cancel.
  Cancel and unlock the tab if you intend to commit. For unlocked tabs, Close, Change Connection, Disconnect and quitting ask Commit or Roll Back for an open or unchecked
  transaction as they do for SQL Server, with BigQuery's own "not checked" note; a tab holding a job is asked about the
  job instead ([Re-attaching to jobs](#re-attaching-to-jobs)). Commit runs `COMMIT TRANSACTION` in the
  session; every close then ends the session with `CALL BQ.ABORT_SESSION(@session_id)` outside it, which rolls back
  what is still open. A close never aborts a session while one of its jobs runs or is left running: a commit or rollback
  answers `JOB_RUNNING` and the tab stays, and a plain close leaves the job and its session (the workbench cancels the
  job first when you choose Cancel the job). A job Varia stopped is waited for (20 s, 25 s for a commit) so the
  abort never races it.
- **Commit outcomes.** A commit BigQuery refuses keeps the tab on a session known to be in a transaction. On an unchecked
  session the refusal may only mean nothing was open, so the session is ended with the note `commitNotApplied`, except at
  quit, where the window stays open. A refusal BigQuery may lift (`backendError`, `rateLimitExceeded`) keeps the tab, and
  so does a commit whose request never left the machine (`CONNECTION_LOST`); closing again retries. A COMMIT job BigQuery
  stopped for its timeout is a refusal (`SQL_ERROR`); `TIMEOUT` is only main's deadline, whose outcome is unknown. A commit whose
  outcome is unknown (no answer within 25 s, or main's 60 s deadline) closes with `outcomeUnknown` and its job id: the
  session is aborted only once that COMMIT is DONE, or not found after 2 minutes, within 10 minutes and even after
  Disconnect; past that it is left to expire.
- **Notes.** A close answers a note when something needs saying: `commitNotApplied`, `committedBeforeCancel` (a stopped
  script had already committed), `outcomeUnknown`, `abortFailed` (the session could not be ended, so its transaction stays
  open until it expires and its temp tables are billed meanwhile; it outranks, and states, the note it would have carried)
  or `sessionExpired`. A note whose tab stays open, because it was edited during the close or a later tab stopped a quit,
  still shows in its Messages. It shows in the tab's Messages
  when the tab stays, else as a notification; quit stops for `outcomeUnknown`, `committedBeforeCancel` and
  `abortFailed` so they are read, and quitting again proceeds.
- **Expiry.** BigQuery ends a session after 24 hours idle or 7 days. A refusal counts as expiry only when its message names
  the session or opens with one, never an error about a column or table called session. A query refused for an expired session runs once more
  in a new one (the refused job ran nothing), and Messages says its temp tables, variables and any open transaction are
  gone. Closing an expired session succeeds at once, with `sessionExpired` when a transaction was tracked; a commit
  answers `SESSION_LOST`, saying nothing was committed.

### Re-attaching to jobs

**Open Results** and **Re-attach** in Job History take you to the query for the requested project and job.
When a query holds a detached job alongside a different result, Varia explains where the job is held and
keeps the current result in place. Automatic recovery and reconnect update the owning query quietly.
Use **Output Hidden** to check new messages and results. Cancelling a cost prompt leaves output as it was.

Stopping or restarting the backend never cancels a BigQuery job; only Stop and a close that asks to cancel the job do. A
Stop pressed while a restart waits for idle sessions to end reaches the backend being ended, if that backend holds the run. The backend and main:

- **Job keys and records.** A BigQuery request may carry its tab's `jobKey` (a uuid). Main records each request's
  top-level job from its `query.job` event in `WorkbenchProfile-v2/WorkbenchSession/jobs.json`: job id, project, location, state, whether it
  is left running (an auxiliary flag is reserved and always false), and the session's transaction state as it started. No SQL text and no secrets. The file
  has a strict schema, holds 64 records per key and 1,024 in all (the oldest finished go first; running jobs' records go
  only past 1,024 of them, newest first), is written atomically on every change and quarantined when unreadable, and
  records expire 24 hours after main first recorded their job. A finished job's records go once its summary reached the tab, and so do a stopped or timed-out request's; a job still running when the
  backend was lost, or left running, keeps its record. A job re-attached under another key moves to it. A re-attach its identity check refused (`AUTH_IDENTITY` before the job was reported) drops that
  job's record, which would otherwise come back at every restore.
- **`query.attach`** re-attaches a tab to a job by reference (`jobId`, `project`, `location?`), as a query: it first checks
  that the connection's principal created the job (`jobs.get`, then a free `jobs.list` over its creation time must name
  it; `AUTH_IDENTITY` otherwise, and the job is left alone; a VPC Service Controls refusal of either call is that
  `PERMISSION_DENIED` instead, which keeps the job to re-attach to). The listing needs `bigquery.jobs.list` (BigQuery User has
  it, Job User does not): without it a re-attach answers `PERMISSION_DENIED` naming the permission and leaves the job
  running, except to a job the tab's session inserted in this backend. A running job shows "Re-attached to BigQuery job … started N
  ago" and Stop cancels it (a Stop during the identity check cancels it once the check passes; when the check or the
  cancel fails, the run says the job may still be running, and so does the closing tab's note when the re-attach adopts
  the job's session; Leave it running during the check leaves the job alone); a finished one reads its result table (free) by the usual residence rule; a script's children
  are listed again. `adoptSession` takes over the session the job ran in, with the record's transaction state. Results
  gone answer `REMOTE_EXPIRED`. `detached` only holds the session's queue until the job is DONE and reads no results. One
  attachment per job: a second `query.attach` takes over and the first answers `superseded`.
- **Leave it running.** `query.cancel` with `detach` makes a running request answer `detached`; the job holds the tab's
  session, the backend polls it with backoff until DONE (`query.session.state` answers `job: 'running'` meanwhile), and the
  next Execute waits for it. A network failure mid-job holds the job the same way, as does any other failure of the run
  while its job still runs (a rate-limited poll, say): the tab keeps it, Messages says so, and closing the tab asks.
- **Idle sessions end with their connection.** A session holding no running or left-running job is ended
  (`ABORT_SESSION`) on Disconnect (`connections.disconnect` answers `failedAborts`) and before every backend stop main makes but
  one of a backend that is not responding (`bigquery.endIdleSessions`, 10 s), which leaves a kept tab's finished-job session with an open or unknown transaction
  (`keepJobKeys`). A session close or state read during that wait, and a Stop of a run it holds, still reach the old backend,
  which ends once the wait does (a close still waiting for its job then fails as the backend's loss). A failed abort on Disconnect is retried once the next time a handle reaches BigQuery; one before a stop or restart is not (that backend ends).
- **`bigquery.cancelJobs`** (main only) cancels a saved profile's jobs without a connection handle, waits for DONE, and ends
  their sessions, answering `committedBeforeCancel`, `outcomeUnknown` or `abortFailed` per job.
- The restart, reload and crash prompts say BigQuery jobs carry on and re-attach.

In the workbench:

- **Tabs keep their jobs.** A BigQuery tab gets a job key at its first run and keeps it through hot exit and
  AutoRecover. A restored or recovered tab gets its running and finished jobs back from the records. Once it is
  connected (reconnecting by itself, or connected to BigQuery with Connect or Change Connection, which then does not ask
  about its jobs) it re-attaches to the newest, adopting its session. Older finished jobs are dropped, and older running ones stay
  with the tab, which asks about them on close, without re-attaching (an attach would replace the newest's results).
  While it is not connected, Messages says the job carries on. A finished job's reference only waits for its results:
  the prompt does not ask about it. A job cut off by a lost backend or network stays with the tab and re-attaches on the
  next connection, as does a running job whose re-attach failed for a passing reason (quota, a timeout, an expired
  sign-in, a busy session, a permission) or that ran in another project (kept for a connection to that project); another
  principal's job, one Stop cancelled or one whose results are gone is dropped. Each job is tried once per connection.
- **The prompt.** Closing a tab, Change Connection, Disconnect, a location switch or quitting asks about a tab that
  holds a job it runs, follows or left running, naming how long it ran and its estimate (with dollars unless Show Cost As
  is Bytes only): Cancel the job, Leave it running, or Don't close (the default). Object Explorer's Disconnect asks about
  its query tabs first, and says there that this choice comes next, or what a remembered one does. It never
  asks about that tab's transaction: Cancel the job rolls it back, and Leave it running keeps it open in the session.
  When the tab's jobs run outside its session (restored ones not re-attached) and the session itself may hold a
  transaction, Leave it running is followed by the transaction prompt for that session, with Commit available only on an unlocked tab.
  "Remember my choice" sets `queryExecution.bigQuery.closeRunningJob` (Ask, Cancel the job, Leave it running), which
  then answers without asking, except at a quit. Beside other executing queries (SQL Server, or a BigQuery run without a
  job such as Preview Rows) the box keeps their buttons, and the BigQuery choice is its "Leave BigQuery jobs running"
  checkbox. Cancel the job waits for the job to stop, then ends the session; a commit before the cancel, an unknown
  outcome or a session that could not be ended is shown in the tab's Messages, or as a notification once the tab is
  gone. A tab not connected has its jobs cancelled through its saved connection's credentials
  (`session.cancelRestoredJobs`). Leave it running drops the tab's records and shows the job IDs with Copy job IDs.
  Close All and Disconnect All keep tabs that hold jobs open without asking.
- **Quitting Varia leaves jobs running.** Kept tabs that hold a job are not asked about, their records stay, and their
  sessions stay open while a transaction may be open. Tabs that will not be restored are always asked, even with a
  remembered choice, and the box lists their job ids (up to 8 per tab with a count of the rest, for the first 10 tabs, job tabs listed first).
- **Close Results while a job runs.** Use the command palette as soon as the job starts, even before the first
  result arrives. Your choice applies only to that run. Varia offers the same three choices (Don't Close is
  the default), or follows the remembered choice. Cancel the job stops it as Stop does. Leave it running sends
  `query.cancel` with `detach`: the results close, the job keeps the tab's session, the next Execute waits for it (Stop
  cancels it), and closing the tab asks about it again while it runs.
- **Jobs without a tab.** After a start whose tabs were restored (or with nothing to restore), running jobs whose tab is
  gone (a crash, or an AutoRecover copy discarded, then asked at the next start) are asked about once: Cancel Jobs, Show in
  Job History (filtered to them, [Job History](#job-history)) or Keep (the default). Jobs an AutoRecover copy may still reopen are left for it. Finished ones are dropped silently.
- **Deleting a saved connection.** One whose jobs still run asks first: Cancel Jobs and Delete, or Keep Connection (the
  default). Varia cannot cancel them once the connection is gone. Jobs that cannot be cancelled (broken credentials, a
  job that finished long ago) ask again, with Delete Anyway leaving them to BigQuery's job history; so does a connection
  whose job records cannot be read. Jobs in tabs still connected through it are left to those tabs (deleting it
  disconnects nothing), so their sessions stay as they are.
- **Idle sessions whose end failed.** They are shown as a notification after Disconnect, Reload or a backend restart.
  Only those from Disconnect are retried, the next time the connection reaches BigQuery; a Reload or restart ends the
  backend that held them.

Jobs that cannot be cancelled without a connection (one from an unsaved connection, or one whose saved connection was
deleted) are listed by id, to cancel in BigQuery's job history.

### Storage Read

A large result is read through the BigQuery Storage Read API (Arrow over gRPC) into the same result set, budget and
limits as REST's (`SqlService.BigQueryStorageRead.cs`, `ArrowColumnPlan`). REST and Arrow write identical text for every
type.

- **When.** After the first page: the rest of the rows remain, the job is a single SELECT (a script's rows come through
  REST) and the rows the row limit keeps are estimated at 20 MB or more (the destination table's bytes per row, else the
  first page's). The first page is then dropped and every row read from the job's temporary destination table. Reads
  of temporary tables are free (Google's pricing page), so there is no setting for it.
- **Streams.** The backend's own GoogleSQL scanner (`GoogleSqlScanner`, which skips comments, strings and nested
  queries) decides the order: a top-level `ORDER BY` (or pipe syntax's `GROUP BY k DESC`) reads one stream in order;
  anything else asks for up to four, appended as their batches come. When unsure it reads one stream, which is only
  slower. Each stream is read on its own task; each batch is charged to the query's budget (twice its size) before it
  is queued, and a compressed batch's decoded buffers are charged too while its rows are stored (a refusal stops the
  read at the budget), at most two batches are charged but not yet stored (so the budget holds as much as REST's; each other stream
  holds at most the one batch it received while it waits), and one reader
  appends rows, so the store keeps one writer. A stream that fails transiently is read again from its offset; one that
  fails for good fails the query at once, with REST's error (an expired sign-in is `AUTH_EXPIRED`).
- **Compression.** The session asks for Zstandard buffer compression: in the offline benchmark it sends a fifth to two
  fifths of the uncompressed bytes for 10 to 40% more decoding time, against LZ4's 55% for up to 20%
  (Throughput below). The reader also reads LZ4 and uncompressed batches, which an endpoint that ignores the option
  sends.
- **Fallback.** When a session cannot be opened, REST reads the result and the Messages tab says why once per
  connection, starting "Large results are read through the BigQuery API, which is slower:": the Storage API is disabled
  in the project or the credential lacks `bigquery.readsessions.create` (the connection stops asking), VPC Service
  Controls blocks the Storage API (asked again on the next query, which passes once back inside the perimeter), Google could not
  be reached (a proxy or firewall may block `bigquerystorage.googleapis.com` over HTTP/2; the connection reads through
  REST for ten minutes before trying again), or Google refused the session or sent columns that are not the result's
  (asked again on the next query). Any other failure while deciding also leaves the result to REST. A stream that fails after reading has begun
  fails the query with the error a REST page would give (for example `CONNECTION_LOST`, `AUTH_EXPIRED`, `REMOTE_EXPIRED`, `PERMISSION_DENIED`, including the VPC Service Controls refusal, or `BACKEND_ERROR`).
- **Proxy.** The gRPC channel takes the BigQuery Storage Read route ([Network and proxies](network.md)) with HTTP CONNECT
  (or SOCKS). An HTTP proxy must pass HTTP/2 through; where one does not, set BigQuery Storage Read to None or another
  proxy, or leave it and REST reads the results.

### Residence

A BigQuery result can be far larger than the memory budget, and its rows already sit in the job's destination table,
which is free to read. So a result is either **in memory**, as SQL Server's are, or **windowed in BigQuery**: the
backend keeps only the blocks the grid is showing, reads the rest as you scroll, and the caption says "windowed in
BigQuery" (`RemoteResult.cs`, `SqlService.BigQueryResidence.cs`; the protocol is docs/ipc.md's Remote results).

- **Setting.** Tools › Options › Query Results › BigQuery › Results: **Keep Results** (`queryResults.bigQuery.residence`):
  Automatically, by size (the default), Always in memory (the budget truncates) or Always windowed in
  BigQuery; and **Block Cache per Windowed Result** (`queryResults.bigQuery.windowCacheMiB`, 16 – 4,096 MiB, default 64), the blocks each
  windowed result keeps. Each query takes them as it starts; Preview Rows' 1,000 rows are always read into memory.
- **Deciding.** After the first page and before the grid opens: a result stays in memory when the rows arrived whole,
  under Always in memory, when its destination table cannot be read, or when its rows (the first page's measured cost
  per row, times the rows it will show within Maximum rows) fit half of what the query may still take from its budget and the global one. Otherwise it is windowed, and the
  first page seeds its first blocks. A windowed result counts at most 2,147,483,647 rows (the grid's 32-bit indexes);
  Messages says so when more than that would show.
- **Misestimate.** When the budget refuses an automatic in-memory result part way, it switches to windowed instead of
  truncating: its pages are freed, the grid keeps its place and drops its selection, and a screen reader hears that the
  result is now windowed. Low system memory is no misestimate: the query's read stops storing, as any query does (a Load into memory switches back, windowed), and a windowed
  result fetches no block while it lasts (its reads answer that the computer is low on memory, keeping the blocks cached).
- **Blocks.** About 4 MiB of measured rows each (256 – 16,384 rows, fewer for rows so wide that half the window cache,
  allowing the estimate's 25% margin, holds fewer), read with `tabledata.list` from the destination
  table, at most two at a time per result and four per connection, backing off on rate limits. The cache keeps the
  most recently used blocks within the window cache, reserving each block from the global result budget before it fetches
  (and any overrun after: a block too wide for the window cache answers that its rows are too wide; an overrun
  waits for the result's other fetches to settle; blocks a read waits for that do not fit together may pass the window
  cache, up to twice it, until the read is done; past that, the refusal says to raise it), and
  shows as Window cache in the Memory panel (and in the results row's figure of rows held). Each grid on the result reads one block ahead either side, and one more the
  way it is scrolling (fewer when the cache holds few blocks, the one ahead first); a jump drops reads the grid no longer needs. A read waits up to 20 s for its blocks (less near its
  deadline), then the grid shows the rows it has and asks again, waiting longer each time; rows that still do not come
  after a few tries show Retry (a screen reader hears their cells as not loaded); a block only read ahead stops where the cache is full, never evicting the rows on screen,
  and read-ahead counts blocks at the widest their rows have come out.
- **Load into memory.** A windowed result of a finished run offers Load into memory on its grid's strip and in the results
  toolbar's ⋯ menu (and in the palette; the menu lists it only for a query that can return BigQuery results) while its projection (the descriptor's `projectedBytes`, its
  measured row cost times its rows) fits the result memory free at that point; otherwise the strip says it is too large to
  load now, offers Load sample… (below) and says to close other results to make room. It runs `results.remoteQuery` kind `load`, which reads the whole
  table into memory under the budget (REST, or Storage Read when it qualifies; a script statement's rows always through
  REST, which keeps their order), so the in-memory features work on it. Under Maximum rows on an unordered query, Storage
  Read may load a different N-row subset than the windowed grid's block cache showed (Messages notes when this happens);
  add an `ORDER BY` to keep a fixed order. The strip's windowed and loading notes have the description color; the warning
  color means rows are missing. While it runs the strip counts the rows read and
  offers Stop, and the grid keeps the rows it showed and its place, drawing those not yet read as loading (a placeholder
  bar in each cell, after 300 ms). A refusal part
  way, a failure or Stop (a note in Messages, which stays closed) leaves the result windowed, whole, with an empty cache that reads its rows from BigQuery again
  (Messages says whether it did not fit or the computer was low on memory); a load after BigQuery's temporary
  result table expired fails with `REMOTE_EXPIRED`. A second load of a result already loading is refused, and so is a load while
  another result of the same query loads (they share its budget) or while its query still runs.
  Closing the result stops the load, which then says the result was closed. Reads under way when it starts answer with the rows they have, and the
  grid reads again from memory.
- **Copy.** Copy of a windowed result reads the selected rows through its block cache (blocks not cached are fetched,
  outside the grid's read-ahead) and writes them through `ResultTextWriter` within the usual Copy limit: a selection
  whose text passes it is refused, before anything reaches the clipboard, with a pointer to Save Results As; one whose
  separators alone pass it is refused before any read. A transposed Copy reads its rows the same way. A sort or filter run
  in BigQuery is a result of its own, which Copy reads as itself. Rows already cached copy after the table expired; others
  answer `REMOTE_EXPIRED`. A result that starts loading into memory under a Copy refuses it (try again once loaded), and
  one released under it says so.
- **Save.** Save Results As streams every row the query keeps (Maximum rows honoured) from BigQuery to the file, never
  through the block cache or the store: through Storage Read when it qualifies (each stream in turn, a transient stream
  fault resumed at its offset without repeating rows), else `tabledata.list` pages, each page reserved from the result
  budget while it is written. Under Maximum rows on an unordered query, Storage Read may export a different N-row subset
  than the windowed grid's block cache shows (and than Copy); add an `ORDER BY` to export a fixed order. It has the usual progress and Cancel, so the rows touch disk only in the file the user chose
  (written to a temporary file and renamed). A transposed Save reads its rows as Copy does, holding them in result memory (at most 128 MB). An expired table answers
  `REMOTE_EXPIRED` and leaves no file. Save reads the table itself, so it carries on through a load or Close Results. A sort or filter run in BigQuery saves as its own result.
- **Expiry.** A destination table lasts about 24 hours: once it has expired, a read answers with the cached rows from the
  start of its window, and one that starts on rows not cached answers `REMOTE_EXPIRED`. The grid keeps the rows it has, and
  its strip says BigQuery no longer keeps the result and offers Re-run…; so does a result whose Load into memory or Load
  sample BigQuery answered `REMOTE_EXPIRED`, and an expired result offers neither of those again. `results.remoteQuery` kind `rerun` runs the
  result's own statement again in BigQuery (read from its job with `jobs.get`, free, with the default dataset it ran
  with: a script statement's alone), after its estimate and the cost prompts, outside the tab's session, and the new
  result replaces the old one in place, keeping its number, column widths and place; its sort and filters are removed
  (the screen reader hears so). Until the cost prompt is answered the strip says that the query is being estimated, then
  that it runs; both offer Stop, which leaves the result as it was, and closing the result cancels it. Only a query's
  own result (or a re-run's) runs again: a view, value list or sample reads a table that may be gone, so its query is
  run again from the editor. A result whose job BigQuery names a script, or anything but one SELECT (a script whose
  statements were not listed; in emulator mode, which names no type, text that is not one query), is refused with
  `INVALID_PARAMS`, so a script never runs again whole, and a legacy SQL job with `LEGACY_SQL`. It runs outside the
  session, so a statement that reads the tab's temp tables or variables fails as BigQuery says, and session settings
  (`@@dataset_id`) and an open transaction's changes do not carry over: its rows may differ, and when the job ran in a
  session Messages says so. A cache hit's destination table is an older one, which may expire sooner, so a windowed
  cache hit's caption adds "cached result: may expire early".
- **What waits.** Search, in-memory `results.profile`, pivots, row identities and comparisons of a windowed result (its sorts, filters,
  value lists and opt-in push-down column profiling run in BigQuery, below) answer "This result is windowed in BigQuery" (`REMOTE_RESULT`) for now; a request whose result switches to
  windowed while it runs gets the same answer, and a grid's sort and filters are removed when its result switches (the
  screen reader hears so). The grid does not offer them where it can tell first: a transposed grid's strip does not
  suggest filtering, the Pivot builder says the result cannot be pivoted yet, the Compare popover leaves it out, Search
  skips it, and the Highlight commands are greyed. A result kept short by Rows kept per execution says where that limit
  is set (Query Results › SQL Server › Results to Grid, which BigQuery results follow too) and that the query ran in full.
  The limit counts over every result set of an execution, as SQL Server's does: a script's later SELECT keeps (or windows)
  only what its earlier ones left, and one with nothing left keeps no rows, in memory, its rows counted. A new query from
  such a result (Re-run, a BigQuery-side sort or filter) runs with the whole limit.

### Sort and filter in BigQuery

A windowed result's grid sorts and filters in BigQuery: each sort, filter or value list is a query over the result's
temporary table, so it is billed, and its answer is a result of its own that the grid shows in place of the source
(`SqlService.BigQueryViews.cs`, `BigQueryViewSql.cs`, `src/renderer/src/results/remote-views.ts`; the protocol is
`results.remoteQuery`'s `view` and `distinct` kinds in docs/ipc.md). The header's sort buttons and funnels say "in
BigQuery" in their tooltips.

- **Estimate first.** Before each one, `bigquery.dryRun` estimates it (free) and the cost prompts of Cost › Before Execute
  apply as they do to Execute: above the threshold, or an incomplete estimate. A declined prompt runs nothing and the
  grid keeps what it showed; the estimate reads a checklist's ticks without fixing them, and only the query fixes them; a failed estimate says why in a notification and runs nothing. The query's job, rows and cost
  go to Messages.
- **Sort.** Up to 16 keys, ascending with NULLs first and descending with NULLs last, as the in-memory sort orders them.
  BigQuery cannot order ARRAY, STRUCT, GEOGRAPHY, JSON, RANGE or INTERVAL columns: their sort button says so and refuses,
  and they have no funnel.
- **Value lists.** A funnel lists the column's values with BigQuery's `GROUP BY`, over the rows the grid's other filters keep,
  most frequent first, up to 100,000 values (past that the list is cut, and a checklist over it drops only the values it
  unticks). The list is a small result in memory, read whole, with the snapshot the checklist ticks; when the column has a filter of its own,
  each value starts ticked when the grid's filters keep it.
- **Filters.** A checklist, Equals, Not equals, Between, NULL and not NULL apply in BigQuery. The values a filter names
  are the value list's rows, read from its table in BigQuery (so the estimate includes that small scan, and no value is
  sent), and the filter keeps the list for as long as it applies; once the list's table expires, the filter says to open
  the column's filter again. A checklist keeps the ticked values when the list is whole and they are no more than the
  others, and otherwise drops the unticked ones, as in memory. In a FLOAT64 column NaN is one value, which a filter keeps
  or drops like any other. Between's bounds are values: the backend refuses a NULL row as one (`INVALID_PARAMS`).
  Filters that name the grid's rows rather than values (Filter by Selection, duplicates, Keep Selected Rows) say they need
  the rows in memory.
- **The view.** It is held under the source's budget, and windowed in its turn when it is large. It reads the whole result
  table, so under Maximum rows a sort or filter can show rows the grid had not held (its answer keeps Maximum rows), and a
  value list counts every row. A filter
  with no sort shows the rows in BigQuery's order, which need not be the query's own, and rows that tie on the sort keys
  come in any order; sort to fix one. A newer sort or filter
  replaces it (the old one is released once the grid shows the new one); Stop cancels the BigQuery job, even one pressed
  while `jobs.insert` is still on its way (once the insert settles, its job is cancelled, waiting up to 10 s for BigQuery to
  know it); closing the results or the tab releases both. BigQuery's resource errors on a large sort suggest filtering first.
- **An expired table.** Once the source's temporary table has expired, a sort or filter answers `REMOTE_EXPIRED`, and a
  value list that has expired answers the same when a filter names it. In emulator mode, where jobs run outside the
  tab's session, the estimate notices the table is gone and the original query runs again with the sort or filter
  around it, when the query has no parameters and nothing in it can change between runs; Messages says so.

### Load a sample

A windowed result too large to load offers **Load sample…** on its strip, and any windowed result of a finished run offers
it in the results toolbar's ⋯ menu (Load Sample… in the palette). Its dialog names the result and takes how many rows (a million by default,
fewer when the result has fewer or they would not fit half the result memory free; at most 10,000,000) and how to pick
them, and its note says what the sample costs and the result memory it needs (`LoadSampleDialog.tsx`, `sample.ts`,
`SqlService.BigQuerySample.cs`; the protocol is `results.remoteQuery`'s `sample` kind in docs/ipc.md).

- **First rows (free).** `tabledata.list` reads the first rows of the result table, as the grid's blocks are read: no job
  runs and nothing is billed, so there is no estimate or prompt, and the query's timeout does not apply (Stop does).
- **Random sample.** `SELECT * FROM` the result table `TABLESAMPLE SYSTEM (@percent PERCENT) LIMIT @rows`, the percent
  being the rows' share of the table with 10% to spare. BigQuery picks whole blocks of varying size, so a sample holds
  about that share, up to the rows asked, and Messages says when it holds fewer. A table under about 1 GB is usually one
  block, which TABLESAMPLE reads whole: its sample is the rows BigQuery returns first, not a random pick, and Messages
  says so. BigQuery bills only the blocks it reads and never caches a TABLESAMPLE query: the dialog shows the dry run's
  estimate as the rows or method change, and Load goes through Cost › Before Execute's prompts as a sort does. Its job
  runs outside the tab's session and its rows and cost go to Messages. TABLESAMPLE is in Preview at Google.
- **TABLESAMPLE's limitations** ([Google's list](https://cloud.google.com/bigquery/docs/table-sampling#limitations)).
  The statement's fixed shape names the table once and samples no view, subquery, table-valued function, `UNNEST` or
  `IN` subquery. `tables.get` (free) checks the result's table is a table, not a view or materialized view
  (`INVALID_PARAMS`), before the estimate and again before the job. A table with row-level security (only a re-attached
  job's own destination could have one) is refused by BigQuery at the estimate, so no job runs. A partitioned or
  clustered destination samples with more bias, as Google notes.
- **The result.** A new result in memory beside its source, named for what it holds ("Sample: 1,000,000 of 52,341,118
  rows"), held under the source's budget: a refusal part way keeps the rows read and says so, and never stops the
  source. The in-memory features work on it, and the name carries to what is built from it (a pivot, a comparison, a
  column profile). It reads the table, so it is refused with `REMOTE_EXPIRED` once the table has expired.
- **Auxiliary.** A sample, like a re-run, runs no job history record and is never left running: Stop on the source's
  strip or closing the source cancels it. The workbench runs one at a time per result, and the backend none while its query still runs or another
  result of the query loads (`BUSY`). A Load into memory started beside a running sample shares its budget, so it may
  stay windowed until the sample ends and it is loaded again.

### Cost

Bytes are written in binary units, as Google bills (`1.24 GiB`), and priced at the on-demand rate of $6.25 per TiB
beside them, "< $0.01" below a cent. The price is an estimate: projects with capacity reservations do not pay per byte.
`BigQueryCost` (C#) and `src/shared/bigquery/cost.ts` write the same text, pinned by `tests/fixtures/bigquery/cost.json`.
Query Execution › BigQuery › Cost's **Show Cost As: Bytes only** leaves the dollars out everywhere (`prices: false` for
Messages).

- **The estimate.** `bigquery.dryRun` (free) answers the bytes a query would process. A tab that holds a BigQuery session
  dry-runs in it (`sessionId`, the tab's id; the session's own id stays in the backend), so its temp tables and variables
  resolve and the estimate runs where the session does; a tab without one is never given one for an estimate, and a session
  BigQuery has ended is dropped from the dry run, which runs once more without it. A query tab shows it in a chip
  beside Execute ("≈ 1.24 GiB · < $0.01"): neutral, amber above the cost-prompt threshold (its tooltip says whether
  Execute asks on this connection), and after a run what the job processed and cost, unless the text changed while it
  ran. Its tooltip says the estimate is free and on demand, and why it may be low. While a new estimate is on its way the
  last figure stays, dimmed with a spinner. The Cost hygiene badge follows the figure. The pair share a fixed space
  so Session and Read-Only stay in place as the estimate changes.
- **Diagnostics.** After a 1 s pause in editing, a dry run (one in flight per tab; the latest text wins) marks the error
  BigQuery reports at its `[line:column]` (owner `varia.googlesql.dryRun`, so Alt+F8 reaches it) and updates the chip; the
  status bar reads "BigQuery: 1 error" or "BigQuery: no issues". A dry run carries no session id, so it never waits
  behind the tab's session. Executing a selection marks its error where the
  selection puts it in the document. Nothing dry-runs after a restore, a provider switch, a connection or dataset change,
  or once the setting is off, until the user edits or executes: an edit's dry run queued behind one in
  flight is dropped too, as is one Execute makes redundant. A table or dataset that does not exist is the query's
  error (`SQL_ERROR` with Google's text), a dataset in another location is `LOCATION_MISMATCH` as Execute says, a missing
  project stays `NOT_FOUND`, and a refused table keeps Google's text, since connecting already proved the account can
  create jobs. Text Editor › GoogleSQL › **Check queries with a dry run
  while editing** turns it off. A dry run sends the text to Google (docs/architecture.md).
- **Before Execute** the diagnostics estimate is reused when it is for the same text and dataset; otherwise Execute dry-runs
  first, and a pending diagnostics run is dropped. Varia asks in only two cases, each as a dialog with a
  **Cost settings…** link (where it shows and when it takes focus: [Where the prompt shows](#where-the-prompt-shows)):
  - **Above the threshold** (default 10 GiB): "This query will process 1.41 TiB (about $8.81 on demand), more than the
    10.00 GiB threshold.", with Run, Cancel and **Don't ask again** (Don't ask again in this tab, below). The threshold is
    the connection's own when its Advanced Properties › Cost › **Prompt Above** sets one (1 to 1,048,576 GiB, as Options'),
    else Options'; the chip's amber follows the same one (read from the saved entry when the tab connects and before each
    prompt, and at once after a Connect or Save that changes it). Like the choice below, it is a preference of the saved entry,
    not part of the connection's identity or target, so changing it never opens a second connection: entries with the
    same settings share it, a connect that names none (a live connection's settings never carry it) keeps it, and the
    dialog shows the saved one and names a value only when Prompt Above changes (emptied, it sends 0, which clears it and
    is never stored). A connect that reuses a live connection saves it through main; one that cannot be saved holds for the session.
    A read that finds the saved connections unreadable keeps the threshold last read. When the threshold is the
    connection's own, the prompt says so. That choice is
    kept on the saved entry as `costPrompt: false` (written through main's `varia:bigquery-cost-prompt`), so reconnects
    and restarts keep it; the connection's Advanced Properties › Cost › **Ask before running a query over the cost
    threshold** shows the saved choice and turns it back on. The Connect form names a choice only when that box is
    changed, so a remembered connection never undoes a later Don't ask again, and entries with the same settings share
    one choice (a connect that names one takes effect at once). If the choice cannot be saved, it holds for the session.
    It is a preference, not part of which entry the connection is or of its target.

    **Don't ask again in this tab.** On a query tab, Don't ask again has a scope dropdown beside it, which waits for the box:
    **in this tab** (the default) or **for *connection*** (the saved choice above, named after the connection; a
    multi-server or Cross-Engine prompt says **for these N projects** when several are over). The note under the row says how long the chosen scope
    lasts, and the next prompt's dropdown starts on the scope chosen last this session. In this tab is kept in memory
    only (`BigQueryCostService.tabSkips`): it covers that tab's connection, or every BigQuery target of a multi-server or
    Cross-Engine tab, on or off (not only the flagged ones; a target added later still asks), and ends when the tab closes, the app restarts, or the
    tab moves to another connection (or the target is removed); one with the same project and account counts as the
    same connection, as for the saved choice. A reconnect, a disconnect and connect again, or turning a target off and on
    keeps it, and so does turning the connection's own prompt off and on again in Advanced Properties.
    Other tabs keep asking. Over the threshold, a tab that does not ask (for either reason) shows a muted bell on its
    chip, whose tooltip says why. **Query › Ask Before Costly Queries in This Tab** (also in the palette) is ticked
    while the tab asks: unticking it is the same choice, made before the first costly run, and ticking it asks again.
    It is greyed out when Options or every connection the tab runs on already turns the prompt off; a tab can turn the
    prompt off for itself, never back on over its connection. Prompts that belong to no tab ([Where the prompt
    shows](#where-the-prompt-shows)) offer only the connection's choice.
  - **An incomplete estimate**, once per tab: a script (estimated only up to its first DDL or control statement),
    a 0-byte estimate for a query that reads tables (right for an empty table or skipped partitions, but external and
    row-level-security tables also report 0 bytes before they run), or an estimate BigQuery marks `LOWER_BOUND` or
    `UNKNOWN` (DDL that reads no table, such as DROP or TRUNCATE, never counts as 0-byte; DML and CREATE TABLE AS SELECT
    do). **Don't warn me about incomplete estimates
    again** clears `queryExecution.bigQuery.incompleteEstimateWarning`. The editor’s **Run** hint and **Run Preview**
    for a CTE omit that checkbox because a settings change would cancel the reviewed query. You can still change
    the warning in Options.

  Every billed path asks through these same prompts with the same threshold: Execute, Job History's Re-run, a windowed
  result's sort, filter, value list and sample, Script As › CREATE and the on-demand definitions of Peek and Properties,
  Compare With… for tables and external tables, and Search Objects' details and billed index build (`BigQueryCostService.prompts`).
  The one exception is opt-in push-down column profiling ([Windowed Push-Down Quick Profiling](#windowed-push-down-quick-profiling)),
  where the panel's free dry-run estimate and explicit **Run Profile** button serve as the approval instead of
  the connection's Prompt-above threshold.

  <a id="where-the-prompt-shows"></a>**Where the prompt shows.** A query tab's prompt (Execute, Job History's Re-run in the tab it opens, a
  windowed result's work, a multi-server run with one enabled target, a Cross-Engine run) is drawn over that query's
  editor and output, in whichever window holds the query: the main window or an OS query window
  ([Popout windows](popout-windows.md)). It always shows with its query, never in another window, and moves with it; it
  does not bring that window forward. It is a dialog named for its query ("SQLQuery1: Run this query?"), not a modal: the Query Bar (whose Cancel stops the run), other queries and
  other windows stay usable, Tab moves on from it, and the editor and output behind it wait, inert, until it is answered
  (`QueryCostPrompt` in `.query-split-host`). An editor command from the menu bar or the palette (Format, Quick Find,
  Make Uppercase, Undo, Redo, Toggle Bookmark, moving between bookmarks, from this query or onto it from another, a snippet
  picked after it appeared) and a
  Query Output command for it (Go to Result, Next Result, Choose Columns, Compare Results) or a Window menu pane command for it (Show
  Results Pane, Ctrl+R; Switch Between Query and Results, F6; Toggle Output Position; Results, Messages) go to the
  prompt instead. While a windowed result's sort, filter, value list or sample asks, Execute (F5 or the Query Bar),
  Execute Current Statement, Inspect Query Hints and Preview CTE at Caret also focus the prompt. This keeps a second run
  from waiting behind a question with the same title. Show in editor, Expand SELECT \* on the Query Bar and Query History's
  Insert at Caret leave the waiting query alone. Clear Bookmarks still applies to all queries. A popover the query's output opened (a column's filter, Compare Results, Pin as Baseline, Go to Result,
  Choose Columns, Output progress) or a hover its editor showed is hidden until the answer, then comes back as it was, whatever
  the user does elsewhere meanwhile, while the query stays in view (hiding its tab or moving it to another window closes
  its output's popovers, as at any time; a column's value list that was asking answers Cancel); a Peek card opened from
  its editor closes (or, while its own Load definition asks its cost, is set aside with it until this prompt is answered). A
  click on the dimmed query behind the prompt puts focus in the prompt (or leaves it there). Each query asks on its own, so queries in different editors or
  windows can each show their prompt at once; within one query a second prompt waits its turn (a windowed result's sort
  whose estimate arrives while Execute asks, say), and takes the first's place, announced, with focus on its Cancel
  if it was on the first. It takes focus (on Cancel) when focus is with that query (its editor,
  output or Query Bar, or a popover its output opened; of its group's tabs only its own, for a run started since the query came into view, so arrowing through them passes a waiting query by)
  or nowhere in its window, in a window the user is in, with its title and cost in view in a query shorter than it (it
  scrolls). When the user is in another
  window or application but that window's focus was with the query, focus moves to the prompt there, without bringing
  the window forward, so it is on the prompt when they come back (or on the editor, if the prompt closed meanwhile). Otherwise it waits without taking focus and is
  announced. One that opens out of sight (its tab not in view, its window not the one the user is
  in or is minimized, or the main window showing SSIS Studio) is told by a warning toast in the window the user is in,
  "*Query* is waiting for cost confirmation", whose **Show** goes to the query, restoring a minimized main window and,
  from SSIS Studio, putting focus on this prompt as SQL Workbench returns; the toast goes when the prompt is answered, or
  has focus in the window the user is in with its query in view (focus it took quietly in another window counts once the
  user comes to that window). The query's safety confirmation and Run Mode prompt ([Multi-server queries](multi-server-query.md)) show,
  take focus and are told the same way; the Run Mode prompt takes focus on its chosen mode. The prompt takes focus when something focuses the query (Ctrl+Tab, Go to Query, Show, the Query Bar's Output Hidden, a
  dialog or toast over it closing), also when its tab or window is only coming into view. While a query has a prompt, its tab shows a warning mark, "Waiting for cost confirmation", in place of the
  running spinner. Moving the query to another window while it asks keeps the prompt (except a column value list's, which answers
  Cancel as the list closes with the output), its Don't ask again choice and its focus. Turning the prompt off elsewhere (Query › Ask Before Costly Queries in This Tab, a connection's Advanced
  Properties, Tools › Options) closes the prompts on screen it made moot; a change that leaves one asking (a new
  threshold the estimate is still over) updates it in place, keeping its Don't ask again choice. A same-engine run against two or more
  targets confirms its cost in the Run Mode dialog, and prompts that belong to no tab (Script As, Peek and Properties
  definitions, Compare With…, Search Objects' details and billed index build) show over the main window as a modal alert dialog, one
  at a time.

  An answer always goes to the query it was shown for. A prompt that another prompt's Don't ask again made moot closes
  (or, waiting, is never shown); the incomplete-estimate warning it was hiding still asks.

  If the dry run fails due to a network or permission error, ordinary Execute runs the query and reports its own error.
  The editor’s **Run** hint and **Run Preview** for a CTE both require a verified estimate before submission. Cancel,
  closing the tab or disconnecting while the estimate is worked out or a prompt is open or waiting stops the run at once,
  closes the prompt and sends nothing; its Don't ask again is not kept. An edit with the diagnostics setting off clears
  the chip and the marker for the old text. Emulator mode's faked estimates never ask.
- **The cap** is the hard guard: Cost's **Maximum Bytes Billed per Query** (0, none, by default) goes out as the job's
  `maximumBytesBilled` when the connection's Advanced Properties set none; the connection's own cap wins. BigQuery fails a
  job past it at no charge (`COST_CAP`, which names the cap, in bytes alone under Bytes only). Varia's own session jobs
  (`COMMIT TRANSACTION` and `ABORT_SESSION`) bill nothing but still carry a 10 MiB cap, BigQuery's minimum for a billed query,
  so the cap never stands in the way of a commit.
- **Query parameters (`@param` and `?`).** When a BigQuery query contains `@named_param` references (ignoring
  `@@system_var`, strings, comments, backtick identifiers, and legacy `table@timestamp` snapshot decorators; GoogleSQL
  script `DECLARE` variables are referenced bare without `@`, so `@x` is always treated as a query parameter) or
  positional `?` placeholders, a **`Parameters (N)`** chip appears in the query bar (or open it from the Command Palette
  with **BigQuery: Open Query Parameters**). In narrow panes the Parameters and Session chips show icons to leave
  room for the estimate, project and dataset. Session and Parameters use a plain frame for routine information.
  A colored frame draws attention to a cost warning or a parameter error. Check the message inside for details.
  Use Parameters to bind any of the 12 BigQuery scalar types (`STRING`,
  `INT64`, `FLOAT64`, `NUMERIC`, `BIGNUMERIC`, `BOOL`, `DATE`, `DATETIME`, `TIME`, `TIMESTAMP`, `BYTES`, `JSON`),
  `ARRAY<T>` lists (requiring at least one item or an explicit **Empty Array**), an explicit **Empty String**
  (**Empty Bytes** for `BYTES`), or `NULL`; pressing either again takes it back. Auto-discovered parameters start **Unset** and must be given a value (or `NULL`/empty string/empty
  array) before running; the chip's tooltip says how many still are, and none is an error yet. If a value is missing or invalid, Execute opens the popover, marks the first field
  that blocks the selection, statement or full query being run in the error color, and scrolls to it. The other fields remain available for editing.
  For `BYTES`, paste hex copied from the grid or enter Base64. A value starting with `0x` followed by pairs of hex
  digits takes precedence over Base64. For example, `0xDEADBE` supplies three bytes. Enter `base64:0xDEADBE`
  to supply six bytes instead. The field shows the byte count and encoding for each value, including each
  `ARRAY<BYTES>` item. Dry runs and execution both send the bytes encoded as Base64.
  Mixing `@param` and `?` in the same query is blocked before any dry run or job is sent. Live
  background extraction pauses above 250,000 characters, while opening the popover or a blocked Execute extracts on
  demand. The popover shows up to 128 parameters at a time. If a selection needs a later parameter, the popover
  shows the range containing it. Choose **Previous** or **Next** to review and edit other ranges. The
  128-parameter limit applies to the query you run. Bound values
  stay strictly in memory for the current session—they survive reconnects to the same project, clear when switching to a
  different project or closing the tab, and are never written to Hot Exit, AutoRecover, Query History (failed
  parameterized runs also omit raw BigQuery error text from Query History), or disk. Both free dry-run estimates and
  query execution send your typed parameters, and re-running a re-attached parameterized result preserves its original
  parameters. SQL Server tabs reject BigQuery query parameters.
  With [Output type hints](language-services.md#query-hints) enabled, a direct parameter such as
  `SELECT @input AS example` can show its bound type. Changing a parameter’s type or value clears the cost
  chip, cached statement estimate and inline run links, even if you restore the original value. With dry runs enabled
  while editing, Varia checks the document after a pause once all required parameters are set.
  **Run This Statement** requires a fresh estimate using the same bindings as execution.
  If a binding changes during review, start again. Parameter-dependent hints cover up to 256 occurrences
  per query, counting repeated names. The usual execution limits still apply when hints are unavailable.
- **Free cost-hygiene hints.** With **Tools › Options › Text Editor › GoogleSQL › Show free cost-hygiene hints**
  (`textEditor.googleSql.costHygieneHints`, on by default), Varia checks your query against the cached Search Objects
  table metadata (partitioning, `require_partition_filter`, clustering, column count, and table size) at 0 bytes billed.
  Existing cached indexes saved prior to this update (and tables read only via the billed bulk `INFORMATION_SCHEMA` path
  without a table metadata refresh) require refreshing the dataset or rebuilding the index before `"requires a partition
  filter"` hints appear for those tables.
  Hints appear as editor markers and an adjacent summary badge beside the estimate chip, amber when a partition filter is
  missing and in the accent color for advice alone, for:
  1. **Unfiltered partitioned tables** (tables that require a partition filter, or partitioned tables `≥ 100 MiB` missing
     a filter on the partition column, `_PARTITIONDATE`, `_PARTITIONTIME`, or `_TABLE_SUFFIX` in `WHERE`, `JOIN ON`,
     `MERGE ON`/`WHEN`, or an outer `WHERE` over a CTE/subquery),
  2. **`SELECT *` on wide tables** (`≥ 15` columns and `≥ 50 MiB`, skipping `STRUCT` wildcards and paired with a 1-click
     **Expand `SELECT *`** action), and
  3. **Non-leading clustering column filters** (filtering a secondary clustering column without filtering the first
     clustering column).

  The check knows a table written without its project by the query's own project and dataset. A session can change what
  such a name means, so once a run in the query's session has set `@@dataset_id` or `@@dataset_project_id`, made a
  temporary table, or called a procedure or `EXECUTE IMMEDIATE`, only tables written as `project.dataset.table` are
  checked until the session ends. The same holds for a session taken over from a re-attached job, because Varia does not
  know what ran in it before, and while the query still has a job to follow. The badge then stays, also
  while later queries run, and its tooltip and popover say so.
- **Today's Spend Counter.** BigQuery query tabs show a clickable status-bar chip (`Today: 24.6 GiB · ~$0.15`, honoring
  **Show Cost As: Bytes only**; its icon alone in a narrow bar, with the amount in its
  tooltip) tracking billed bytes and on-demand estimates **since Varia started today (resets on
  reload)** (and resets automatically at local midnight, or via **Reset Today** in the popover / **BigQuery: Reset
  Today's Spend** in the Command Palette, available once something has been counted). It counts only top-level BigQuery jobs started by Varia since startup/reload
  across single-tab queries, multi-server BigQuery targets, remote grid sorts/filters/value lists/samples/reruns, and
  cancelled, timed-out, or detached jobs once BigQuery reports their final billed bytes—deduplicated by BigQuery job
  identity (`project`, `jobId`) and excluding script child jobs so multi-statement scripts are never double-counted.
  Background watchers for detached non-session jobs back off up to 30 s per poll (up to 60 s after transient errors),
  stop at the next poll after Disconnect (no request is sent after Disconnect), and are capped at 64 concurrent
  watchers. **Job History › Re-attach**, **Job History › Open Results**, Hot Exit / AutoRecover restored jobs from prior
  sessions, a job disconnected during a slow (>30 s) cancel, and background metadata or index queries are not counted
  (in-session recoveries after backend or connection loss for jobs started in this session are still counted once). The
  popover notes `"On-demand estimate ($0 on slot reservations)"`.

## Object Explorer

A BigQuery connection's tree loads through `explorer.children`, the method SQL Server's uses, from BigQuery's free REST
listers; nothing in it runs a job.

- **New Query.** With focus in Object Explorer, select a dataset or one of its objects and press **Ctrl+N**.
  The new tab uses that dataset if it belongs to the billing project. For other projects the tab keeps the
  connection's default dataset, which can be empty. Qualify those tables with their project and dataset.
- **Shape & Starred Projects.** The connection node lists the billing project (sublabel "billing project"), then the
  principal's **Starred projects** (persisted per verified Google principal in `bigquery-connections.json`, mirroring
  BigQuery Studio's explorer starring UX without altering connection identity), then **session-only (unstarred) projects**
  added when Search Objects' Reveal navigates to an unstarred project or when an open BigQuery query tab references another
  project; starred and session projects each list by name. Right-click a connection node (or use the palette's **BigQuery: Star a Project…**) to star any accessible
  project (`bigquery.connectionProjects`) or type any public/dataset-ACL project id such as `bigquery-public-data`
  (typed project ids are verified for existence and access via a free `datasets.list` check before starring). Click a
  non-billing project row's star button (or right-click **Star Project** / **Unstar Project**) to toggle persistence;
  unstarred session projects offer **Remove from Explorer** and clear on restart unless starred or referenced by an open
  query tab. A project lists its datasets (`datasets.list`, sublabel the location). A dataset has six folders: Tables, Views, Materialized Views,
  External Tables (`tables.list` filtered by type; a snapshot is a table with the snapshot icon, a clone is a table),
  Routines (`routines.list`, icon by routine type, sublabel a non-SQL language) and Models (`models.list`, sublabel the model
  type). A table-like object has Columns (`tables.get`'s schema, sublabel the type, `ARRAY<…>` for a repeated column and
  ", required" for a required one); a STRUCT column expands to its fields, up to BigQuery's 15 levels.
- **Paging and limits.** Lists page with BigQuery's own page tokens (carried in the cursor as base64url), Columns by offset;
  each listing has a 30 s budget, and a failure is the row's error, as SQL Server's are. Names a kind's rule refuses are
  dropped, so they never reach a menu or a script.
- **Rate limiter.** Every metadata read (listers, the Search Objects index, Preview Rows, Properties, Script As, Job History,
  dry runs for cost estimates) goes through one limiter per principal (`BigQueryRateLimiter`), set to BigQuery's API (core)
  system limits, which count the user across all connections and clients. Each REST method goes at most 100 requests a
  second (`projects.list` 10), evenly spaced with no burst on top, so no one-second window holds more while slots are free. At most 250 calls
  are in flight across all methods, leaving the rest of BigQuery's 300 for queries. A call waits for its method's turn
  first, then a slot, so a method running at its rate never holds slots another method needs. A call whose deadline ends
  while it waits for either gives its turn back. A rate-limit refusal (429, or 403 `rateLimitExceeded`) halves that
  method's rate, at most once a second (a burst of refusals from calls already in flight counts once), but never below
  a tenth of the full rate. The rate then climbs back by a tenth of the full rate each second. The call retries with
  jittered backoff until its deadline, holding no slot while it waits. For 5 s after any refusal the principal counts as
  rate limited, whichever method was refused, and the index's status says so. Other transient failures retry a few
  times; anything else answers at once. Query execution, result reads and Storage Read have their own
  backoff and do not go through this limiter.
- **Names in SQL.** BigQuery has no `QUOTENAME` and takes no identifier as a parameter, so a name reaches SQL text only through
  `BqNames` (C#): its kind's rule (the same as `src/shared/bigquery/names.ts`), then backticks with backslashes and backticks
  escaped. A name the rule refuses throws `INVALID_PARAMS` before any text is built. Values are always query parameters.
  The rules: a project is Google's project id (a domain-scoped `example.com:proj` included, at most 128 characters); a
  dataset, routine or model letters, digits and underscores (1,024, 256 and 1,024 characters); a table Unicode letters,
  marks, numbers, connectors, dashes and spaces (1,024 UTF-8 bytes); a column those and BigQuery's flexible-name
  punctuation (300 characters, STRUCT fields up to 15 deep). They hold on BigQuery's branches of the zod schemas and C#
  only; SQL Server's names keep their 128 characters.
- **Copy and drag.** A node inserts its backtick-quoted path (`` `project.dataset.table` ``; a column each part quoted).
- **Running jobs.** The connection node's status chip, "N jobs", counts the connection principal's own pending and
  running jobs in the billing project: jobs.list with `stateFilter` pending and running, without `allUsers`, projection
  minimal, top-level jobs only (a running script counts once), through the rate limiter above. It is a free API call, never a
  query. Jobs other principals run in the project, and jobs in starred or session projects, are not counted; Job History's All users
  shows those. It is the `explorer.bigquery` probe of the `bigquery.explorer` live source (docs/live.md), every 10 s, sampled
  only while Object Explorer shows and paused while it is hidden, like SQL Server's chips (docs/object-explorer.md, Live
  status); Options › Environment › Live data › Show live status in Object Explorer turns both off. It counts up to 10,000 ("10,000+" past that), shows
  nothing while nothing runs or when the listing is refused, and has no click action. Datasets have no chips.

### Preview Rows

Preview Rows (Object Explorer's context menu on a table, snapshot or clone) opens a new query tab whose text is the
`SELECT * … LIMIT 1000` it stands for, then fills its results from `tabledata.list`, which is free and runs no job, so no cost
prompt appears. It rides on `query.execute` with a `preview` target: the tab's earlier results are released, and Stop, Close
Results and tab close behave as for a query. It reads at most 1,000 rows through the query results' converter and budget; the
rows past them are counted, not read, which the line under the grid says; when the result budget or the computer's low memory stops it early, Messages says
which. Views, materialized views and external tables have no stored rows to list, so the menu
does not offer it (Script As › SELECT queries them, billed). A table with row access policies answers `ROW_ACCESS`, since
`tabledata.list` cannot apply them. A refusal names the table and the permission refused: `bigquery.tables.get` when the
table's metadata cannot be read, `bigquery.tables.getData` when its schema can but its rows cannot (`PERMISSION_DENIED`).
Execute on the tab runs its text as a normal, billed query.

### Script As

Script As serves BigQuery's tables, snapshots, views, materialized views, external tables and routines.

- SELECT, INSERT, UPDATE, DELETE and DROP are local templates from `tables.get` (a routine's DROP from `routines.get`, which
  uses DROP PROCEDURE for procedures, DROP TABLE FUNCTION for table functions and DROP FUNCTION for scalar and aggregate functions), free. SELECT lists the top-level columns, ends with
  `LIMIT 1000` and says that LIMIT does not lower the bytes billed. INSERT, UPDATE and DELETE are offered for tables only (a
  snapshot's rows cannot change) and use SSMS's `<name, type,>` placeholders.
- CREATE reads the object's own DDL from `INFORMATION_SCHEMA.TABLES` or `ROUTINES` (the `ddl` column), a query BigQuery
  bills. Varia first dry-runs it (`estimateOnly`, free), applies the same cost prompts as Execute (Cost, above), then runs it
  in the dataset's location under the connection's maximum bytes billed, else the one the prompts set. The object's name is a
  query parameter. No DDL ever runs.
- A new query window opens on the object's dataset when it is in the billing project.
- **Compare With…** (`explorer.compareWith`, from Object Explorer, Search Objects, or the Command Palette) reads BigQuery
  views, materialized views, and routines through free `bigquery.properties` metadata (`tables.get` / `routines.get`,
  0 bytes billed) and marks them with a **Free metadata** pill. For BigQuery tables and external tables, Compare With…
  runs a free `estimateOnly` dry run first and applies the same shared cost prompts and cap as Execute and Script As
  (Cost, above) before executing any billed `INFORMATION_SCHEMA` DDL query (both on initial open and on Refresh).

### Properties

Properties on a BigQuery table-like object (`bqTable`, `bqView`, `bqMaterializedView`, `bqExternalTable`), routine
(`bqRoutine`), or dataset (`bqDataset`) opens (or focuses, if already open) a read-only unified inspector document
(`ObjectInspectorFrame`, `BigQueryPropertiesTab.tsx`, `BigQueryPropertiesService.ts`) from one free metadata call
(`tables.get`, `routines.get`, or `datasets.get` via `bigquery.properties`), with `connection › project › dataset`
breadcrumbs (`connection › project` for datasets), a `BigQuery` engine tag and semantic status pills (Partitioned, Require
partition filter, Clustered, Snapshot, Clone, External, Materialized View, Language, Determinism, Location, CMEK, Physical
billing, Case-insensitive), `Refresh` and (for non-datasets) `Script As…` header actions, a Hero KPI strip (omitting metrics
that do not apply), and a collapsible, resizable right **Vitals** rail.

BigQuery objects also support the floating **Peek Card** (`Alt+F12`, `Space`, context menu **Peek**, or Ctrl+hover / ⌘+hover
in Object Explorer) using the same unified `ObjectInspectorFrame` (`surface="peek"`, persistent `1`–`9` tab badges, separate
`peek` Vitals rail, `Esc` to close, and Back stack for clickable Dataset / Base table links). Opening Peek runs zero billed
queries: metadata comes solely from free `bigquery.properties`, **Preview Rows** lazy-loads free `tabledata.list` only when
selected, and native table **Definition** stays on-demand with dry-run estimate and cost prompts. **Open as Tab**
(`Ctrl+Enter`, button, or `Ctrl+click`) promotes BigQuery Peek directly into the unified `BigQueryPropertiesTab` on the
matching canonical tab instead of opening a duplicate Peek tab.

In a BigQuery query, the same card opens from a name (`Alt+F12`, Ctrl+hover / ⌘+hover) and the tab from Ctrl+click,
on the **Definition** tab for a view, materialized view or routine; F12 opens that free definition in a new query
([Go To Definition](language-services.md#go-to-definition) has the rules). The name resolves through the connection's
Search Objects index, as completion does, so a name the index has not read yet finds nothing.

Sections appear in canonical order, omitting tabs that do not apply to the object. The ones its kind always has (Storage &
Layout for a native table, Columns for any table or view) and the figures' row are there while the metadata is read, and a
tab known only once it is read comes after them (Storage & Layout follows Columns on a view, materialized view or external
table, and Labels is last), so no tab moves as it arrives:

- **Overview** (`flow`): Identity & Lifecycle facts (`FactGrid` with click-to-copy, plus clickable Dataset and Base table
  jump-links in Peek), signal-first Capabilities & Flags (`CapabilityChips` with `Notable (n/m) ↔ All`), and Description.
  Routines show routine type, language, determinism, return type and signature; datasets show location, friendly name,
  default table and partition expirations, encryption/KMS key, default collation, case sensitivity, time travel window and
  storage billing model.
- **Definition** (`fill`, omitted for datasets): Views, materialized views and routines render their free `tables.get` /
  `routines.get` SQL immediately in a read-only Monaco GoogleSQL editor with **Copy** and **Open in New Query** (noting
  truncation if over 1,000,000 characters). For native, external, snapshot and clone tables and routines with no stored body
  (such as remote functions), choose **Show CREATE Statement**. Varia runs a free dry-run estimate of
  `INFORMATION_SCHEMA.TABLES` or `INFORMATION_SCHEMA.ROUTINES` and applies BigQuery's cost prompts before the billed read.
  Opening Definition alone never runs billed SQL. Refresh clears the loaded statement. Reconnecting or retrying a failed
  read keeps it unless the object was modified since its metadata was last read. When a refresh fails, the page keeps what
  it read before and a **Refresh failed** chip in the header has the error and Retry.
- **Storage & Layout** (`flow`, when storage, layout or snapshot/clone metadata is present): Active vs. Long-Term logical
  storage `RatioBar` and storage/layout facts (rows, logical, active, long-term, physical, compression ratio, partitioning,
  require partition filter, clustering, base table and snapshot time).
- **Columns** (`fill`, when schema is present): Filterable full-bleed `LocalGrid` from `schema` with `PART`, `CLUST` and
  `REP` badges, expandable/collapsible nested `STRUCT`/`RECORD` rows (double-click, Enter, or the toolbar controls; matching
  nested fields auto-expand while filtering), and a truncation note when `schemaTruncated` is set.
- **Parameters** (`fill`, routines with arguments): Filterable full-bleed `LocalGrid` showing each argument's name, type,
  mode and kind (up to 256 arguments, with a truncation notice when capped).
- **Preview Rows** (`fill`, native tables, snapshots and clones only): Lazy-loaded only when the tab is selected (never on
  open and never while arrowing past tabs), using the free `tabledata.list` preview path in `ResultsStack` with zero billed
  queries. A read that keeps no rows (a refused `bigquery.tables.getData`, row access policies, a timeout, full result memory) shows its error
  with Retry instead of an empty grid, and, since `tables.get` needs only `bigquery.tables.get`, **Show Columns** opens the
  schema from metadata on the Columns tab; a read that stopped after keeping rows shows them under a notice saying why it stopped, in place of the grid's own incomplete line.
  When the object's metadata has not been read at all, the inspector's banner shows that refusal at once with Retry, and
  Definition says only that the definition cannot be shown (its source chip reads **Metadata unavailable**).
- **Labels** (`flow`, last, when labels are present on tables or datasets): Key-value label chips with per-label copy and
  **Copy all**.

Alongside the formatted `groups` and Search Objects' flattened `columns` (`columnsCut`, up to 1,000 path rows),
`bigquery.properties` returns bounded structured fields from the single free metadata call (`src/shared/bigquery/objects.ts`,
`BigQueryService.Properties.cs`): identity and timestamps (`fullName`, `location`, `description`, `baseTable`, `createdUtc`,
`modifiedUtc`, `expiresUtc`, `snapshotTimeUtc`), `storage` (non-negative safe integers for rows, logical, long-term logical
and physical bytes), `layout` (`partitioning`, `requirePartitionFilter`, up to 16 `clustering` fields), `schema` (nested
`STRUCT` fields up to 7 levels deep to stay within protocol v2's 16-container MessagePack depth limit, at most 10,000 total
fields and a 6 MiB text budget, with `schemaTruncated` when capped), deterministically sorted `labels` (up to 64), `routine`
(`routineType`, `language`, `determinism`, `returnType`, `signature`, up to 256 `arguments` with `argumentsTruncated`),
`dataset` (`friendlyName`, `defaultTableExpirationMs`, `defaultPartitionExpirationMs`, `kmsKeyName`, `defaultCollation`,
`isCaseInsensitive`, `maxTimeTravelHours`, `storageBillingModel`), and free SQL `definition` for views, materialized views
and routines (`table.view.query`, `table.materializedView.query`, `routine.definitionBody`, up to 1,000,000 characters with
`definitionCut`/`definitionTruncated`; omitted for native, external, snapshot and clone tables so Properties and Peek never
run a billed query). Dataset and routine names are validated through `BqNames` in C# and `isBigQueryName` in zod. Empty
facts are left out and values are clipped at 2,000 characters without splitting surrogate pairs.

Refresh on a project or dataset node also re-reads it in the Search Objects index, on a node below a dataset that dataset,
and on the connection's node the whole index ([Search Objects › BigQuery](object-search.md#bigquery)). GoogleSQL IntelliSense
ranks indexed projects **Billing → ★ Starred → Recently Queried → Discovered**, supports cross-project fuzzy table jump on
`FROM` (2+ characters), auto-hydrates Wave-3-pending or memory-capped tables on demand via free `tables.get` / `routines.get`
(`textEditor.googleSql.jitHydrate`, on by default), and offers one-click **Fetch schema (free)** and **★ Star project** on
unstarred external projects ([Completion from the index](language-services.md#completion-from-the-index)).

## Job History

Job History shows what ran in the connection's billing project, what is still running and what it cost, and cancels jobs,
without going to BigQuery Studio. Everything comes from BigQuery's free REST calls (`jobs.list`, `jobs.get`,
`jobs.cancel`) through the principal's rate limiter, never a query and never the billed `INFORMATION_SCHEMA.JOBS` views.

- **Opening it.** One document per connection, opened again it is focused: Job History on the connection's or the billing
  project's Object Explorer menu (a non-billing project's is greyed: jobs belong to the billing project), the palette's
  "BigQuery: Job History" (the active document's connection, the one live BigQuery connection, or a pick), "Show in Job
  History" under a finished BigQuery tab's Messages (filtered to that job), and Show in Job History in the dialog about
  running jobs left without a tab (filtered to them, per project). A project the page is not connected to is connected
  with the saved connection that started its newest job, without the Connect dialog (interactively, so a sign-in it needs is
  still asked for), and Job History opens once that connection is live; a connect that fails says so. When no project can be
  shown (none connected, and the saved connections that started their jobs are gone), the dialog offers only Cancel and
  Keep and says why; one such project among others is named in a notification. The Messages link shows only while the tab is
  still on the job's project. A filtered document says so beside the filters, where × shows
  every job again.
- **From the editor.** Choose **View BigQuery Job** beside a completed statement to look up its verified job
  and open the details in My jobs. This [query hint](language-services.md#revisit-a-completed-statement)
  replaces the current Job History filters with that one job, including when the document previously showed
  All users. The lookup checks the project, location and job ID on the original live connection. It never
  reruns the query. A missing or mismatched reference leaves the document unchanged.
- **Scope.** My jobs (the default) lists the principal's jobs. All users lists the project's (`allUsers`): it needs
  `bigquery.jobs.list` (BigQuery User), and without `bigquery.jobs.listAll` BigQuery leaves out other users' configuration,
  so such a row says "Details hidden by BigQuery" in place of its SQL. A refused All users listing turns the toggle back
  to My jobs, says why in a notification, and keeps it off for the connection; a VPC Service Controls refusal is no missing permission and
  fails the listing with its own error, as it fails a pinned job's or a script's children's read instead of leaving them
  out. In All users a second, minimal listing without `allUsers`
  marks the principal's own jobs (never an email comparison).
- **Listing and refresh.** Every top-level job in the range, newest first, from `jobs.list` in pages of 1,000 with
  `projection=full`, cut into day slices (newest first) of which up to 4 are read at once once the first page has landed;
  each job's SQL is cut to a one-line, 200-character preview as its page is read. The view holds the range's jobs
  unfiltered, at most 35,000 (the newest; the status line then says the range holds more and to choose a shorter one, and
  older slices are not read, nor the rest of a refresh that reaches jobs older than those kept; a narrower range that leaves
  out every dropped job is whole again); the table stays within the live budget at real rows' width. A new sort is written from
  the jobs held, without listing. A refresh starts no page once 10 MiB of answers have landed (the up to 4 pages in flight
  then finish, each within what was left), and stays within its time budget (0.8 of the interval, at most 10 s; a quarter of it on a new range's first sample, so its first
  rows show soon), writes what it holds, and while the range is still loading asks for the next sample at once; the status
  line says "loading, back to <time> (N% of the range)" with a meter. Each page's token is kept as it lands, so a refresh
  the budget stops goes on from its page; it stops between pages at three quarters of the budget. Once the range is
  whole a refresh asks for jobs created since a minute before the newest job a whole listing read, and for the open jobs
  (`stateFilter` pending and running, from the oldest open job held) and, for each open job that left that answer, its
  final state (`jobs.get`, or one `stateFilter=done` listing over their creation window for other users' jobs when
  `jobs.get` on them is refused); an open job in a location the answer could not read stays open until it can. New jobs
  are read in full; the open jobs' listing and a finished job's `jobs.get` ask (`fields`) for everything but the SQL,
  since bytes and slot time change while a job runs, and the job keeps the SQL it was first read with. A DONE job never
  changes and is never read again. A new scope or range stops the sample under way and lists again at once; a wider live
  range of the same scope keeps what it holds and lists only the part it adds, and a range that slides or narrows drops
  the jobs it leaves. Three samples in a row that the time budget cuts before
  any answer lands (a stalled network) fail with `TIMEOUT`, as does each one
  after until an answer lands, so the retries back off; each such sample asks for a quarter of the jobs a page (down to one,
  doubling back once samples finish), so a page too slow for the budget still lands, as does a sample in which another
  listing answered but one sent in the budget's first quarter was cut before its first page. A sample whose time went to BigQuery's rate limit (429 or `rateLimitExceeded`, retried with backoff until the budget ran out) before any answer landed fails at once with `QUOTA`, keeping its page size; a failure retries from the asked interval, never the idle one. The
  open jobs' listing goes on from its page as the others do, ahead of the refresh listing while it is under way, and a job missing from it counts as finished once it is whole. The `bigquery.jobs` live source refreshes every 5 s while a job is running or
  pending and every 60 s otherwise (its `idleIntervalMs`, [docs/live.md](live.md)), and the load guard leaves it alone: its
  cost is network and quota waits, which a longer interval would not ease. Pinned jobs (a link, the dialog) are read by id
  and shown whatever the filters say (pinning clears the search); a hidden document pauses, and Refresh (F5) and
  Pause are in its header. The status line says "Reading jobs…" until a new scope or range has been read, and the list is
  called empty only then; paused before that, it says so and offers Resume, over the jobs read last if there are any. After that the line counts the jobs and open jobs, says how far a loading range has come and when
  the range holds more than the view keeps, and names locations BigQuery could not read. A failed refresh keeps the jobs
  shown and adds a **Jobs not read** chip with Retry to the header, whose buttons show only their icons in a narrower tab and take a row of their own in the narrowest; with no jobs yet, the list's own area says what failed.
- **Columns.** State (Running, Pending, Done, Failed, Canceled, with row tones: failed and canceled are DONE jobs with an
  error, cancelled when its reason is `stopped` and it did not time out), Job ID, Type, Statement, User, Created, Duration,
  Processed, Billed, Cost (on demand, from bytes billed; empty with Show Cost As Bytes only), Slot time, Cache, Location,
  Varia (jobs with the `varia_client` label), Destination, Error and SQL. Each row also carries the identity columns the
  actions read (the job's full reference, its parent script, whether it is the principal's, whether BigQuery hid its details
  and its children's count): hidden columns ([docs/live.md](live.md)), never shown, copied or saved, though Search still
  matches the job reference. What a job does not have, such as a load's statement, is an empty cell. A script shows ▸; "Show statements in grid" in the details pane lists up to
  1,000 of its statements (the newest, when it has more) under it in statement order (at most 4 scripts at once), read again only while it runs.
- **Filters.** State and Type chips (every chip on is no filter), Range (last hour, 24 hours, 7 days, 14 days, or Custom…
  with From and To in a popover, reopened with the pencil beside Range and shown in the status line; Tab walks each date's parts and past the last one closes it, a window of at most 14 days anywhere in BigQuery's 180-day retention; moving one end past 14 days
  moves the other with it), Statements (statement types such as
  `SELECT, MERGE`), Started from Varia, and Search over job id, user, destination and the SQL preview. Clear filters keeps
  the scope and the search. State, Type, Statements, Started from Varia and Search filter the jobs held, so a change is
  written at once (stopping the sample under way, or before any listing) and the refresh follows straight after; a
  narrower range drops what it leaves out at once too; only the scope and range are BigQuery's (`allUsers`,
  `minCreationTime` and `maxCreationTime`), since `jobs.list` filters on nothing else that Job History offers.
- **Details** (Enter, or the header's Details) reads the selected job with `bigquery.jobs.get`: its facts (times, bytes
  processed, bytes billed with their cost, slot time, cache hit, rows affected, default dataset, destination, maximum bytes billed, whether it ran
  in a session, labels), its error with its position, its whole SQL with GoogleSQL highlighting (up to 1,000,000
  characters), and a script's statements, each with its state, type, SQL and job ID. Dates and durations read as they do in the grid. Another user's job without `bigquery.jobs.get` is refused once, remembered for
  the connection, and shown as hidden from then on.
- **Actions** (the grid's context menu, the details pane, and Cancel Job in the header), each greyed with its reason where
  it does not apply. A menu opened on a row other than the active one (a right-click inside a multi-row selection, which
  keeps the selection), or on a row before its job was read, acts on the row pressed: every action is offered until the job is read, a moment later, and the open
  menu then grays those that do not apply. One chosen before that, or in a native menu, says why it does not apply.
  - **Open Results** on a finished query job of the principal's opens a query tab on the connection that re-attaches to the
    job ([Re-attaching to jobs](#re-attaching-to-jobs)) without taking over its session, which is free. The tab holds the
    job's SQL (from `jobs.get`, free, with its default dataset when it is in the billing project; empty when BigQuery hid or
    cut it), so when the result has expired, Messages says so and that Execute runs the SQL again, after its estimate and the
    cost prompts. **Re-attach** on a running one does the same and adopts its session, so Stop cancels it. A tab that
    already holds the job is focused instead. Both need the job's creator, who alone can read its result table.
  - **Open SQL in New Tab** and **Re-run** open the job's whole SQL in a new query tab on the connection, with the job's
    default dataset when it is in the billing project. When the job's default dataset lived in another project, the tab
    opens with no default dataset and a notice instead of executing, so unqualified table names never fall back to the
    connection's dataset; otherwise Re-run executes it with the usual cost prompts, unless the SQL was longer than Varia
    reads. Re-run asks first, naming the job, for anything but a SELECT (DML, DDL such as DROP TABLE
    or CREATE OR REPLACE TABLE, a script, or a statement BigQuery did not name) and when another user ran it (it runs as you); the cost prompts name the job too
    ("Re-run this job?"). Re-run and Cancel Job are not in the palette, where their words would outrank Execute and
    Cancel Executing Query.
  - **Cancel Job…** on a running or pending job asks first ("Cancel job …, started 12 minutes ago?", or who started another user's), beside the button pressed (Cancel Job in the header, or the details pane's More job actions, where Re-run asks too), then calls
    `bigquery.jobs.cancel`; a notification says what came of it. Canceling another user's job needs `bigquery.jobs.update`; a refusal grays it for the
    connection, with the reason.
  - **Copy Job ID** copies `project:LOCATION.job_id`, and **Copy Console Link** the job's address in the BigQuery console
    as text (Varia opens no browser; Google does not document the address, so a test pins the form the console uses).
- **Methods.** `bigquery.jobs.get` (metadata lane): one job's details and full SQL, and a script's children
  (`jobs.list?parentJobId` with `projection=full`, with `allUsers` for another user's script), whose refusal leaves the
  details and says why.
  `bigquery.jobs.cancel` (control lane): one job, answered at once with the state BigQuery reports. Both take a connection
  handle, a job id of at most 1,024 characters and a location of at most 64, and serve BigQuery alone. The session a job
  ran in is reported only as whether there was one; its id never leaves the backend.
- **Failures.** A refused or failed refresh is the view's error with its code (`AUTH_EXPIRED`, `PERMISSION_DENIED`,
  `QUOTA`, `API_DISABLED`, `NOT_FOUND`, `TIMEOUT`, `CONNECTION_LOST`, else `SQL_ERROR`) and Retry; the rows already shown
  stay, marked stale.

## Query Plan Stages & Slot Timeline

In the editor, choose **Check BigQuery Plan** beside a completed single statement to open its stages. If
another run hint kept the verified job, you can enable **View Execution Plan** in
[Query Hints](language-services.md#query-hints) after the run without repeating the query.
The link uses the live connection that ran the job and reads metadata only when you choose it. Varia
checks the returned project, location, job ID and statement type. It can reuse a plan tab for your own
job, even if you opened it from **All users**. Known cache hits, attached jobs and scripts have no
statement plan link. For scripts, use
**View Query Plan** in Job History and select a child. The editor link opens a snapshot. To refresh
it or recover a plan that has left the cache, choose **Check BigQuery Plan** again on the unchanged query.
Moving the caret, switching tabs, closing the plan tab or disconnecting while the plan loads cancels navigation.

- **On-demand plan fetch (`bigquery.jobs.plan`, metadata lane, free):** Reads a completed query job's `queryPlan` stages and `timeline` samples via `jobs.get` routed through `SendRawAsync` under the 8 MiB `BigQueryJobHistory.JobBytes` cap using the non-duplicated partial response mask `jobReference,status(state,errorResult),statistics(parentJobId,numChildJobs,query(statementType,queryPlan,timeline,totalSlotMs,totalBytesProcessed,totalBytesBilled,cacheHit))`. Enforces strict bounds (`maxStages: 1000`, `maxStepsPerStage: 64`, `maxSubstepsPerStep: 64`, `maxTimelineSamples: 2000`, `maxChildJobs: 200`). For multi-statement `SCRIPT` jobs whose top-level `queryPlan` is empty, lists bounded child jobs via `parentJobId` so you can pick any child statement's execution plan.
- **Pixi Stage DAG & Inspector:** Renders each stage left-to-right on Varia's shared `PixiCanvasHost` with stacked **Wait / Read / Compute / Write** phase bars, slot time, input/output row counts, shuffle bytes, and automatic **Skew** (`max/avg > 4×`), **Shuffle Spill** (`shuffleOutputBytesSpilled > 0`), and **Wait Contention** badges. A docked `ChartView` **Slot Timeline** plots active, pending, and completed units over elapsed time (the statistics carry each line's color) alongside a right-hand `steps[]` inspector showing each step's `kind`, `substeps[]`, phase timings, and clickable `inputStages` links.
- **Contrast themes.** While a Windows contrast theme or other forced colors are on, the stages show as a list instead of the graph, as they do where the graph cannot be drawn. The inspector and the timeline stay. The arrow keys select stages in the list as they do in the graph, and Home and End select the first and the last. Turning the theme on or off switches at once, keeps the selected stage and shows it.
- **Slot timeline.** Short panes start with the timeline collapsed. Expand it to see the chart. In short panes, scroll below the chart for the sample statistics. Tab into the chart and use Left and Right to step through samples, Home and End to jump to the first or last, and Escape to hide the crosshair. **Last sample** is the time of the last reported point, even when the chart axis extends farther. The graph fits available space until you zoom or pan. After that, resizing keeps the same zoom level and center point. Use **Fit to View** to resume automatic fitting.
- **Entry points** include the **Execution plan** output tab of a completed query, **View Query Plan** in BigQuery Job History and **Check BigQuery Plan** in the editor.

## Save Results to BigQuery Table (Zero-Requery Copy)

- **`bigquery.copyToTable` (metadata lane, free copy job):** Materializes an unexpired BigQuery query result directly into a permanent table using `jobs.insert` (`configuration.copy`) without re-running the query or billing query bytes. The renderer passes only an owned windowed result (`resultId` + `generation`, verified by main) or a completed `jobId` (including in-memory `SCRIPT` child results resolved from `childTables`, resolved authoritatively via `jobs.get`); arbitrary raw source table paths are never accepted. When the grid only kept a subset of rows (`MaxRows < TotalRows`), the dialog notes that the copy operates on the full query destination table.
- **Hard guards & polling:** Enforces the tab's Read-Only lock (`readOnly` → `READ_ONLY_VIOLATION`, so an explicitly unlocked tab on a default-Read-Only connection can still save), verifies the anonymous destination table has not expired (`REMOTE_EXPIRED`), rejects top-level multi-statement `SCRIPT` jobs lacking a single destination table, and verifies via `datasets.get` that the destination dataset's location matches the source result's location (`LOCATION_MISMATCH`) before inserting the copy job. Polls `jobs.get` with `fields=status,jobReference` and exponential backoff (`250 ms` up to `3 s`), stopping inside the request deadline margin without cancelling a slow copy job (returning `TIMEOUT` naming the copy `jobId` so the user can check Job History; ambiguous insert failures and `CopyInsertTimeout` likewise name `jobId`). Maps permission errors clearly to `bigquery.tables.create` and `bigquery.tables.updateData`.
- **Overwrite confirmation & notifications:** Choosing **Overwrite table** (`WRITE_TRUNCATE`) requires explicit destructive-overwrite confirmation bound to the exact destination (resetting if project, dataset, or table changes), with an extra Production banner requiring the qualified destination `project.dataset.table` on `Production`-tagged connections. Copy execution lives in `SaveToTableService`, so closing the dialog mid-copy with Cancel or Escape still delivers the final completion or error notification.

## Time Travel Helper (`FOR SYSTEM_TIME AS OF`)

- Right-click any BigQuery table in Object Explorer for **Query at Point in Time…** (`15 min ago`, `1 hr ago`, `24 hr ago`, or a custom UTC timestamp validated against BigQuery's time-travel window up to 7 days / dataset `max_time_travel_hours`, freezing each clicked preset timestamp to match the SQL preview verbatim while re-validating against the live clock on Open) or **Restore / Clone at Time…** (`CREATE TABLE <dest> CLONE <src> FOR SYSTEM_TIME AS OF TIMESTAMP '...'`). All identifiers are individually backtick-quoted via `quoteBigQuery`, generated `SELECT * ... LIMIT 1000` queries include a comment noting that `LIMIT` does not reduce bytes billed in BigQuery, and the SQL opens in a new BigQuery query tab connected to that project and dataset. The dialog keeps its top edge, a line for errors and a preview of fixed height that scrolls, so nothing moves while a time is typed.

## Windowed Push-Down Quick Profiling

The profile summary shows bytes scanned and, when reported, bytes billed for the profile job. Only billed bytes contribute to the displayed cost.

- **`bigquery.windowedProfile` (query lane, cancellable via `varia:bigquery-profile-cancel`):** Opening **Column profile** on a windowed BigQuery result (`residence === 'remote'`) replaces the in-memory `results.profile` scan with a two-step opt-in push-down flow over the full unexpired query destination table (disclosed when `MaxRows < TotalRows`):
  1. **Free `dryRun` estimate (`dryRun: true`, 30 s deadline):** Debounced by 350 ms and skips `tables.get` (missing/expired tables still map to `REMOTE_EXPIRED`). Reports estimated bytes processed (and cost when pricing is enabled), the column count (strictly capped at `limits.profile.maxColumns = 32`), and any complex columns whose stats are skipped.
  2. **Explicit billed execution (`dryRun: false`, no metadata deadline; honors `timeoutSeconds`):** Runs only after the user explicitly clicks **Run Profile** (the visible byte/cost estimate and explicit button act as opt-in cost approval; **Re-run** re-estimates first, so the connection's Prompt-above threshold does not apply). The billed query is pinned to `approvedMaxBytesBilled` (dry-run estimate + 5%, minimum 10 MiB) and capped by the connection or query `MaximumBytesBilled` limit (`min(policyCap, approvedMaxBytesBilled)`). Quotes all identifiers via `BqNames`, runs `COUNTIF(col IS NULL)` only (skipping `MIN`, `MAX`, and `APPROX_COUNT_DISTINCT`) on non-orderable / non-hashable BigQuery types (`ARRAY`, `STRUCT`, `RECORD`, `JSON`, `GEOGRAPHY`), supports **Stop** (and cancels automatically on result release, re-execute, or tab close), and survives pane switches both while running and once finished (caching the paid result across pane switches and narrowing column selections, reporting failures or cancellations via notifications when the pane is hidden or showing different columns, and showing an info notice if a billed run finishes while the panel is visible on wider or different columns). If a billed run fails after `jobs.insert` or with `BigQueryJobMayExist`, the backend dispatches a best-effort `jobs.cancel`, includes `(BigQuery job <id>)` in the error, and still records billed bytes in **Today's Spend** via `JobSettled` (completed runs record directly in **Today's Spend**).

## Errors

| Code | When | Text and recovery |
| --- | --- | --- |
| `AUTH_EXPIRED` | A refused refresh (`invalid_grant`) of a user sign-in, HTTP 401, or no credentials at all | "Your Google sign-in has expired." or "No Google credentials were found.", with `gcloud auth application-default login` |
| `AUTH_KEY_FILE` | A key or configuration file Varia cannot read or use, a refused shape, a deleted key (`invalid_grant` for a service account), a federated token Google's STS refuses (`invalid_grant` in federation mode), an unreadable subject token | Names the rule or field; choose the file again |
| `AUTH_IDENTITY` | The credential now signs in as another principal | Reconnect to use the new account |
| `PERMISSION_DENIED` | `accessDenied` or HTTP 403 | Names the missing permission (`bigquery.jobs.create` for connect, with BigQuery Job User; `bigquery.datasets.get` for Test Connection) and the project, then Google's own text (left out of Search Objects skips, which name no object). projects.list needs no single permission, so its refusal names none. Preview Rows says it once for the table instead ("Preview Rows cannot read …: the account lacks the … permission on it"), with no project advice and Google's text only when it words the refusal otherwise ([Preview Rows](#preview-rows)) |
| `PERMISSION_DENIED` (VPC Service Controls) | `accessDenied`, HTTP 403 or a Storage API `PermissionDenied` whose message opens "VPC Service Controls:" or "Request is prohibited by organization's policy", or whose details hold an `ErrorInfo` with reason `SECURITY_POLICY_VIOLATED` or a `PreconditionFailure` violation of type `VPC_SERVICE_CONTROLS` | "VPC Service Controls blocked this request…": connect from inside the perimeter or ask an administrator, with Google's identifier for the audit log (left out when longer than 128 characters), never a guessed permission and no project, since the blocked resource may be another's. Job History adds no permission advice to it, and an Object Explorer node it refused keeps Retry |
| `API_DISABLED` | `accessNotConfigured`, `SERVICE_DISABLED` | Enable the BigQuery API in the Google Cloud console |
| `BILLING_DISABLED` | `billingNotEnabled` | Explains the sandbox limits |
| `QUOTA` | `quotaExceeded`, `rateLimitExceeded`, HTTP 429 | Which kind, with Google's text |
| `LEGACY_SQL` | `#legacySQL` before any statement | "Varia runs GoogleSQL only." |
| `NOT_FOUND` | `notFound`, HTTP 404 | Google's text, and to check the project id |
| `BACKEND_ERROR` | HTTP 5xx, `backendError`, `internalError` | Try again |
| `CONNECTION_LOST` | Google cannot be reached | Check the network connection, then the BigQuery route, bypass list and proxy sign-in in **Environment › Network** |
| `TIMEOUT` | Connect's or a pre-connect method's budget passed, or a job BigQuery stopped at its timeout | Try again |
| `SQL_ERROR` | `invalidQuery`, or a job error with no other row | BigQuery's text, with its line and column |
| `LOCATION_MISMATCH` | A query's dataset or a `bigquery.copyToTable` destination dataset is in another location | Names both locations |
| `READ_ONLY_VIOLATION` | A write statement on a Read-Only tab, or `bigquery.copyToTable` invoked from a Read-Only locked query tab | Unlock Read-Only on the query tab to execute or save |
| `RESULT_TOO_LARGE` | `responseTooLarge` | Over BigQuery's 10 GB result limit: filter or aggregate |
| `COST_CAP` | `bytesBilledLimitExceeded` | Names the cap the job carried (the connection's own, else Options') and Google's figure, in bytes alone under Bytes only; raise the cap or read less |
| `CANCELLED` | `stopped` | The job was cancelled |
| `REMOTE_RESULT` | In-memory `results.profile`, search, pivots, row identities or comparisons of a windowed result (Column Profile instead offers opt-in push-down quick profiling via `bigquery.windowedProfile`) | "This result is windowed in BigQuery: its rows are not in memory, so this is not available for it yet." |
| `REMOTE_EXPIRED` | Rows of a windowed result not cached, a load into memory or a sample, once BigQuery's temporary result table expired (about 24 hours) | "BigQuery no longer has this result…": run the query again |
| `BUSY` | A load, sample or re-run (`results.remoteQuery`) while the query that made the result still runs, or while another result of that query loads | Refused until that query or load has finished |
| `ROW_ACCESS` | Preview Rows on a table with row access policies | Use Script As › SELECT to query it (billed) |

## Emulator mode

`VARIA_TEST_BIGQUERY_ENDPOINT` points the backend at a BigQuery emulator. Main passes it only to unpackaged backends
and only as a loopback http address with no path (`bigQueryEmulatorEndpoint`); the backend checks it again. In emulator
mode main sends only anonymous material, the backend signs nothing, skips the connect probe, and fakes estimates.

The emulator (`ghcr.io/goccy/bigquery-emulator` 0.8.1) differs from BigQuery in ways the checks rely on: it answers dry
runs with HTTP 500, names projects in `projects.list` only by `id`, gives datasets no location, answers `tabledata.list`
in one page whatever `maxResults` asks, finishes jobs synchronously, and reports `INT64` where BigQuery says `INTEGER`.
It also refuses `jobTimeoutMs` sent as a JSON number, answers a repeated job id with 400 rather than 409, reports query
errors (syntax errors included) as `jobInternalError`, and reports no bytes statistics.

Storage Read against the emulator needs its gRPC port: `VARIA_TEST_BIGQUERY_STORAGE_ENDPOINT` (a loopback http address,
honoured only with `VARIA_TEST_BIGQUERY_ENDPOINT`; main forwards it to unpackaged builds on the same terms, so the app
reads emulator results through Storage Read too).
The emulator serves one stream per session, sends each batch as a whole Arrow stream (schema first), fails on DATETIME
and TIME columns, writes BYTES base64-encoded twice and exits on ARRAY columns; the offline golden check covers those.

## Not yet

- Browser sign-in (OAuth) through a Varia-owned Google client, which needs Google's verification, with refresh tokens
  kept in `safeStorage`; and the external-account `executable` credential source behind an explicit opt-in.
- Results past BigQuery's 10 GB limit on anonymous result tables: a per-query destination table setting.
- Pivot and Compare on a windowed result (or its sorted or filtered view) without loading it first,
  pushed down to BigQuery as `GROUP BY` queries, and Search and row identities on it (What waits, above); and an instant first page for an ordered result read
  through Storage Read (keep the REST first page and read the rest from its end).
- Job History details for load, extract and copy jobs
  beyond their statistics, editing job labels, and opening another user's named destination table.
- Batch query priority, TIMESTAMP in local time, and a custom API endpoint in the UI.
- Table actions (delete, copy, expiration, labels), dataset creation and dataset actions (properties, default
  expiration, labels, description), and a BigQuery Table Designer (columns, types, modes, partitioning, clustering).
- Not yet scoped: a permissions page for datasets, tables and views from the IAM policy, with grant and revoke; an
  authorized views manager, shown from both sides; row access policies (list, script, drop, and saying when they
  filtered a result); `UNDROP` / undelete of dropped tables and datasets; loading a local CSV or JSON file into
  a table, and exporting a table to Cloud Storage.
- Deleting the 0.9.0 profile files the startup migration leaves as a frozen snapshot (docs/architecture.md, Profile
  files and the 0.9.0 migration).

## Testing

- **Offline.** `BigQueryChecks` and `BigQueryCredentialChecks` (in the offline .NET run; alone with
  `-- --bigquery-checks`) drive connect, disconnect and the pre-connect methods through `SqlService.DispatchAsync`
  against `BigQueryFake`, an HTTP handler injected through `BigQueryEnvironment.Http` that answers Google's endpoints
  from `backend/Varia.Backend.Tests/Fixtures/BigQuery` (hand-written from Google's documented shapes) and fails any
  request no route answers. Like BigQuery, it applies `fields`, `selectedFields` and `jobs.list`'s projection: unless
  `projection=full`, listed jobs lose their configuration, `statistics.query` and `statistics.parentJobId` (the Job
  History smoke fake does the same). They cover every mode's sign-in and pin, every error row, the accepted and refused
  credential shapes, emulator mode and the dataset lists. `BigQueryExecutionChecks` drives `query.execute` against a
  scripted BigQuery: the insert's body and job id, polling, paging, every type, the row limit, budget and cell caps, read
  errors, each error row, the lookup after a network failure and the 409 path, statistics and cost text. Its Storage
  Read part runs `BigQueryStorageFake` (Arrow batches through an in-process `IBigQueryStorageRead`): a golden of every
  type read through REST and Arrow to identical cells, the scanner, the session's request and thresholds, each fallback,
  the row limit and budget, resume from an offset, failures, Stop, and a local proxy that must receive the channel's
  CONNECT. Its Residence part covers the decision and both settings, the block cache (sizes, LRU, budget, lanes,
  read-ahead per viewer, a jump, waits, expiry, rate limits), every reader's `REMOTE_RESULT`, the switch to windowed on
  a misestimate through REST and Arrow, Load into memory with its refusal and Stop, Load sample (first rows through
  `tabledata.list` with no job, a random sample's SQL and estimate, a short sample's note) and Re-run (a statement, a script
  statement's and a re-attached job's text, a script's job refused, cancel on close), and Copy and Save (the Copy limit,
  transposed rows across blocks, expiry, release, Save through Storage Read and REST with Maximum rows and a resumed stream). `tests/bigquery-remote-results.test.ts`,
  `tests/results-port.test.ts` and `tests/result-client.test.ts` cover main's and the renderer's side.
  `tests/bigquery-credentials.test.ts`, `tests/bigquery-connection-store.test.ts` and
  `tests/bigquery-connection-open.test.ts` cover main's side; `tests/bigquery-connect-form.test.ts`,
  `tests/bigquery-connect-dialog.test.ts` and `tests/bigquery-workbench.test.ts` the dialog and the workbench;
  `tests/bigquery-execute.test.ts` and `tests/bigquery-cost.test.ts` execution's contracts and cost text. The dry-run
  checks in `BigQueryChecks` cover `bigquery.dryRun` (the body, each incomplete reason, a refused query's `[line:column]`,
  the limits); `tests/bigquery-dry-run.test.ts` the cost rules, the prompts, the chip and the diagnostics loop, and
  `tests/queries.test.ts` Execute's cost gate. The emulator does not dry-run, so no live check covers it.
  `BigQueryExplorerChecks` covers Object Explorer: every name rule against hostile names, the Script As templates, the
  listers, cursors and STRUCT fields against the REST fixtures, the rate limiter and its retry, Preview Rows (no job,
  `tabledata.list`'s request, a refused view, `ROW_ACCESS`), Script As › CREATE's dry run, and Properties' facts and
  structured metadata (storage bounds, nested schema depth and field/byte caps, labels, free view/materialized-view SQL,
  and protocol v2 wire round-trip);
  `tests/bigquery-explorer.test.ts` the shared rules and schemas, `tests/bigquery-properties.test.ts` the Properties
  inspector's formatters, nested schema tree, on-demand DDL cost gate, lazy free Preview Rows, and UI tabs,
  `tests/scripting-service.test.ts` CREATE's cost gate, and `tests/queries.test.ts` Preview Rows' path.
  `BigQueryJobHistoryChecks` covers Job History: reading `jobs.list` and `jobs.get` JSON (states, previews, hidden details,
  bounds), the source's args, the sampler's first listing, refreshes, finished-job reads and idle state, All users and
  its refusal, pinned and expanded jobs, each refresh error code, `bigquery.jobs.get` and `bigquery.jobs.cancel`, and the
  live scope's provider gate, on the `jobs-*.json` and `job-script.json` fixtures; `tests/bigquery-job-history.test.ts` the
  shared rules, the bounds both sides hold, and the document's service and commands. `scripts/bigquery-jobs-smoke.mjs` drives
  the document end to end with the real backend in emulator mode against a loopback fake of the jobs API: opening it from
  Object Explorer, rows and tones, Cancel Job, details and statements, a refused All users and closing. `MultiQueryBigQueryChecks` covers multi-project BigQuery execution, pre-flight dry runs, DDL/session guards, and Cross-Engine `statementType == "SELECT"` enforcement (`docs/multi-server-query.md`).
- **Emulator.** `-- --bigquery-emulator-live` with `VARIA_TEST_BIGQUERY_ENDPOINT` runs emulator mode end to end and the
  REST calls later lanes build on (client job ids, result and table paging, scripts, parameters, cancel, metadata), and
  `query.execute` end to end (every type, paging, the row limit, a script on the default dataset, DML, a failure).
  With `VARIA_TEST_BIGQUERY_STORAGE_ENDPOINT` (the emulator's port 9060) it also reads results through Storage Read and
  compares them with REST's. CI runs it in live group 1 with both ports (docs/ci.md). `scripts/connections-smoke.mjs` drives the Connect dialog's BigQuery path
  against it when the variable is set (CI's Linux smoke shards set it; elsewhere that phase skips). Locally, start the emulator with Docker or Podman:

  ```bash
  docker run -d --name varia-bigquery -p 9050:9050 ghcr.io/goccy/bigquery-emulator@sha256:f4e428d265a93dc5ce36c294e1c584c7c9b384117d47ab8ddbb63d8d50b7f393 --project=varia-emulator --dataset=varia_fixture
  ```

  Add `-p 9060:9060` for Storage Read. On Windows use `http://127.0.0.1:9050` (`localhost` may resolve to IPv6 first).
- **Smoke.** `scripts/bigquery-results-smoke.mjs` runs the Release backend against a loopback REST fake
  (`scripts/fixtures/bigquery-rest.mjs`, set as `VARIA_TEST_BIGQUERY_ENDPOINT`, so emulator mode with no Google project): a
  windowed result's Load Sample… of its first rows (no job) and at random (a `TABLESAMPLE` job), its table expiring and
  Re-run replacing it in place; then, on the re-run result, a jump to its end reading that block with `tabledata.list`,
  Copy of a whole column across blocks, Save Results As streaming every row, Load into memory in place, and Automatically,
  by size keeping the same small result in memory. `scripts/bigquery-explorer-smoke.mjs` drives Object Explorer against the
  same fake with `objects` (a table, a view, a routine and a model): the folders and objects, Columns with a STRUCT's
  fields, Preview Rows with no job, a view's menu without Preview Rows, Script View as › SELECT To and Properties; then, after a
  backend restart, a search finds the saved index's objects while the dataset's `tables.list` is held, with no
  object's details read again (docs/object-search.md, Reloading a BigQuery index).
- **Throughput.** `-- --bigquery-read-bench [--rows N] [--runs N]` times `query.execute` reading the same rows through
  REST and through Storage Read (four streams and one; uncompressed, LZ4 and Zstandard) against the offline fakes, so
  it measures decoding and storing, not the network or the fakes (the REST fake serializes each page once, and the
  forced collection one case's release schedules runs before the next case is timed), and prints the Arrow bytes each sent. It is run by hand, prints
  medians and has no floors. On a 2026 desktop, 500,000 rows:

  | Table | REST | Arrow | Arrow, LZ4 | Arrow, Zstandard |
  | --- | --- | --- | --- | --- |
  | numbers (INT64 counter, short strings) | 2.9 M rows/s | 9.2 M rows/s, 11.0 MB | 7.7 M, 6.1 MB | 6.6 M, 2.2 MB |
  | mixed (ids, amounts, countries, emails, text, flags) | 1.0 M rows/s | 2.5 M rows/s, 45.7 MB | 2.5 M, 26.1 MB | 2.3 M, 17.5 MB |

  Downloading and decoding overlap, so a read takes about the longer of the two: at 100 Mbit/s the mixed table takes
  about 3.7 s uncompressed and 1.4 s with Zstandard; at 1 Gbit/s about 0.4 s uncompressed and 0.2 s with Zstandard, where
  decoding bounds it.
- **A real project only by hand.** No check in `npm run check`, CI or the smoke suites contacts Google Cloud. What only a
  real project can prove (tokeninfo answers, bytes billed, a 409 on a repeated job id, whether a script's cap applies per
  statement, a script's children, which fields `jobs.list` leaves out of other users' jobs) is the opt-in, billed
  `-- --bigquery-real-project` group, with its spending guard ([Testing › Real BigQuery project](testing.md#environment));
  until the owner runs it, those answers rest on the hand-written fixtures. STS and federation answers and Google's
  exact error bodies stay on the fixtures.
