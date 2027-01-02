# Architecture invariants

The full rules behind CLAUDE.md's summary: one bullet per area, naming what enforces it. User-facing behaviour lives in
each area's own page in docs/; protocol detail in docs/ipc.md. Update the bullet here when a rule changes, and CLAUDE.md
only when a summary line stops being true.

## Security boundary

- **Renderer and windows.** The renderer is untrusted: context isolation, sandbox, no Node integration, CSP, blocked
  navigation and popups. It reaches the system only through `window.varia` (`src/preload/index.ts`); never expose
  generic IPC or shell APIs, and never disable the Chromium sandbox. Main verifies every IPC sender (`trusted()` in
  `src/main/index.ts`, which accepts only `app://varia/index.html` in built apps). Built pages load only from
  `app://varia/` (`src/main/app-protocol.ts`: files under `out/renderer` only, traversal refused), never `file:`, whose
  origin reaches every local file. Packaged builds set the fuses in `build/fuses.cjs` (flipped in afterPack, read back by
  `scripts/packaged-smoke.mjs`): no `file:` privileges, RunAsNode, `NODE_OPTIONS` or `--inspect`; asar only, integrity
  checked.
  The only windows the page may open are popouts and dialog windows (`src/main/popout-windows.ts`, docs/popout-windows.md):
  same-origin `about:blank` children named `varia-popout-<uuid>` (workspace panels), `varia-editor-<uuid>` (OS query
  popout windows) or `varia-dialog-<kind>-<uuid>` (Connect, Options, About, and SSIS Studio editors, Expression Editor,
  Connection Manager, New Project, Vault, Unlock, Build & Deploy, Import, Remote Execution Hosts, Remote Extension Editor,
  Remote WinForms, and Plugins — resizable/maximizable per `dialogWindowKinds`
  in `src/shared/popouts.ts`, with `toggleDialogMaximize` preserving normal bounds), exact bounds on a display, no preload,
  sandboxed, isolated, no popups or navigation of its own, closed with the page. Their content is the page's DOM through
  React portals, so they send no IPC, and `trusted()` still accepts only the main window's main frame.
- **Backend methods.** Add one in all five places: `RpcMethods` (`src/shared/contracts.ts`), a strict zod schema in
  `requestSchemas` (`src/main/validation.ts`), a `methodPolicies` entry (`src/shared/ipc/methods.ts`), a preload method,
  and a `SqlService.DispatchAsync` case with its `MethodNames` entry and record in `backend/Varia.Backend/Contracts.cs`.
  Unknown methods and members are rejected on both sides; main refuses a backend whose HELLO lacks a method.
- **Providers.** One `ProviderId` (`src/shared/providers.ts`: `sqlserver`, `bigquery`) names the engine everywhere. A
  `methodPolicies` entry serves SQL Server only unless its `providers` says otherwise, and a request for another engine is
  refused with `UNSUPPORTED_PROVIDER` by main and again by `SqlService.DispatchAsync` (docs/ipc.md#providers).
- **Logs and secrets.** Backend stdout carries protocol v2 frames only (`Console.Out` goes to stderr). Never log SQL text,
  names, values, credentials or connection strings. Passwords never reach disk in clear: not `mssql-connections.json`, process arguments, the
  environment, logs, traces or previews.
  - **In-memory diagnostics.** Main keeps a bounded in-memory ring (`MainDiagnostics`, `src/main/diagnostics.ts`, 64 entries) of fixed-format `unhandledRejection` (sanitized error name/code/stack only, never messages), `render-process-gone`, unexpected backend-loss, and unexpected backend / `Varia.SsisHost` RPC failure events (method name, error code, and sanitized .NET exception type chain only); the renderer keeps a matching 64-entry ring of `onUnexpectedError` error names and sanitized stack frames (`src/renderer/src/core/errors.ts`, `src/shared/diagnostics.ts`). Nothing is written to disk, and **Help › Copy Diagnostics** copies a bounded plain-text summary (alongside backend status and stderr) through `varia:diagnostics-get` and `writeClipboardText`.
  - A remembered password is only Electron `safeStorage` ciphertext (async API only, `src/main/secret-cipher.ts`) in
    `mssql-saved-passwords.json` (atomic, 0600, quarantined if unreadable), keyed by its history entry's id and bound to its
    server, login and TLS settings by a hash beside it and a check inside the ciphertext. Only main reads or decrypts it;
    the renderer learns only which entries have one (and which saved entries are marked rejected), and main injects it
    into `connections.connect`/`.databases`/`.changePassword` only for a matching binding. Save remembers a typed password only when a `connections.databases` check with `remember`
    just signed in with it: main keeps a keyed hash of that password per binding for a minute (never the password), and
    Save without a match saves nothing. Remember password is disabled where safeStorage is unavailable, Linux's backend is
    `basic_text`/`unknown`, or its keyring is unreachable: only tags `v11`/`v12` count (`v10` is Electron's fallback key; the tags are not yet confirmed on a Linux desktop).
  - Entra tokens stay in backend memory for its lifetime (MSAL and Azure.Identity through Varia's
    `SqlAuthenticationProvider`, `backend/Varia.Backend/Entra/`): never on disk, in logs or messages, never sent to main
    or the renderer. Only connect and Load databases open a browser sign-in, under the request's token (Stop); sign-in
    hosts and token resources the server names are allowlisted.
  - BigQuery credentials (docs/bigquery.md): main finds and reads the key, federation configuration or ADC file (by
    opaque reference, at most 64 KiB) and sends its content only in a sensitive request; the backend loads it only through
    typed loads with every URL pinned to Google's endpoints, and keeps tokens in memory. Each connection pins the
    verified principal, and a refresh that signs in as another one fails `AUTH_IDENTITY`. The one exception to main
    reading credential files: a federation configuration's `credential_source.file` rotates, so the backend reads it
    itself on every token exchange, only at the path a configuration main read names, and only a regular local file of
    at most 64 KiB outside Varia's user data and the known credential folders (judged by its canonical path; UNC shares,
    device and NT paths, network drives and `/proc`, `/sys`, `/dev` are refused), and only once the user confirmed that
    path in the Connect dialog (kept in `bigquery-connections.json`; main fails closed without it). The renderer names a
    key file only by the reference main's picker returned and sees only its file name. BigQuery connects go through
    `ConnectionOpenService` like SQL Server's, with the same target pins. `VARIA_TEST_BIGQUERY_ENDPOINT`
    (a loopback emulator) reaches only unpackaged backends and uses anonymous credentials.
  - The saved Search Objects index (docs/object-search.md, Saved index). Its key is 32 random bytes main makes on first
    use and keeps only as `safeStorage` ciphertext in `search-index-key.json` (atomic, 0600; a file that does not parse,
    or a ciphertext the key store no longer opens, is quarantined and a new key made: `src/main/search-index-key.ts`).
    Only main holds the key. Each backend gets it in memory, in the sensitive main-only `explorer.indexStore.configure`
    (`IndexStoreConfig`, `src/main/backend/index-store.ts`), with the store's folder (`SearchIndex` under the
    per-machine OS cache root when using the default user-data directory — `%LOCALAPPDATA%\Varia\SearchIndex` on
    Windows, `~/Library/Caches/Varia/SearchIndex` on macOS, `$XDG_CACHE_HOME/varia/SearchIndex` or
    `~/.cache/varia/SearchIndex` on Linux — or directly under the user-data directory whenever `userData` is overridden;
    the backend refuses a folder of any other name, while `search-index-key.json` stays in `userData` and any unlocked
    legacy `userData/SearchIndex` is cleaned up on first run) and its disk limit. No renderer sees the key,
    its ciphertext or the folder: the page learns only the store's mode and figures (`explorer.index.memory`'s `store`),
    whether a key store exists, and a clear's three counts, each through a strict schema. No usable key store (judged as
    for Remember password) means no key and nothing saved, unless `objectExplorer.search.saveUnencrypted` opts in to
    clear text; a second value kept in clear (`names`) then only keys the hashes that name units. On disk there is one
    SQLite database (`index-<n>.db`, `IndexDb`) under `store.lock`, one row per unit with id and scope HMACs under a
    key derived from the data key, never a server's, database's, project's, dataset's, login's or principal's name.
    `IndexStoreKeys` derives the names, header, blocks, filters and key-check subkeys; every header and block is
    AES-256-GCM under a per-generation salt's keys with a fixed-width nonce and associated data binding store, unit,
    generation, section, block and length (clear text: a SHA-256 of the same). A key or mode that doesn't match `meta`
    starts the store over in the next number. The store only opens, deletes or moves aside regular files directly in
    its own folder under its own names (`IndexDbFiles`): a link or reparse point is neither followed nor deleted, the
    folder itself must be a real directory, and a file that cannot be deleted is left to the next open as a value.
    Nothing logs a name, a path or the key.
  - The proxy sign-in (docs/network.md). Only main reads it: `safeStorage` ciphertext with a sealed check in
    `proxy-credentials.json` (atomic, 0600; `src/main/proxy-credentials.ts`), or memory alone without a key store. It
    reaches the backend only in the sensitive main-only `network.configure`, with the proxy it was saved for, which the
    backend answers alone (`NetworkRoutes.CredentialFor`); main holds it back while a route on Proxy server below
    names another proxy (`signInApplies`), and moving it to another proxy needs the password again, so a page cannot send it elsewhere. The
    page learns the user name, where it is kept and its proxy, never the password. Connections that go over a route wait
    for the routes first (`usesNetworkRoutes`, `NetworkProxy.ensure`).
  - New Login's password lives only in `ObjectDialogService`'s secret slot (`setSecret`, never the snapshot), travels
    only in the sensitive `actions.execute`, reaches SQL only as one parameter in a constant batch, and is scrubbed from
    replies; Script writes `<password>`. A lost connection clears the slot and the fields: a dialog that resumes on the
    new connection keeps the rest of its draft and asks for the password again.
  - **Local Query Execution History** ([query-history.md](query-history.md)). Main owns a dedicated 32-byte key in
    `query-history-key.json` (`src/main/query-history-key.ts`, atomic, `0600`, reusing `SecretCipher`'s fail-closed
    availability checks without sharing `search-index-key.ts`'s quarantine/reset lifecycle, and honoring
    `profilePathsRefused(smokeProfile)`). When OS disk encryption is unavailable or locked, `QueryHistoryStore`
    (`src/main/query-history-store.ts`) never writes plaintext to disk and runs strictly in memory (`memory-only`).
    On disk, `<userData>/query-history/index.bin`, the encrypted append-only journal `<userData>/query-history/journal.bin`
    (length-prefixed frames with AAD `(1, 'journal')`, compacted into `index.bin` every 128 writes and on shutdown), and
    per-entry `<userData>/query-history/entries/<id>.bin` (`0700` dirs, `0600` files, atomic writes) are `node:zlib`
    gzip-compressed (async off-thread, bounded `maxOutputLength` on read) and AES-256-GCM encrypted with a fresh 12-byte
    random IV per write and AAD binding `(version, id)`. Before storing
    `sqlText` or deriving previews, `redactCredentialDdl` (`src/shared/query-history.ts`) redacts sensitive string
    literals in credential-bearing DDL to `'***REDACTED***'`. Retention enforces both `maxEntries` (`100`–`5,000`)
    and `maxPayloadBytes` (`16`–`256` MiB) by evicting oldest unpinned entries and removing orphaned `.bin` files;
    strict UUID `entryId` validation prevents path traversal.
- **Drag-and-drop boundary.** Preload reads dropped paths from trusted drop events (`varia:files-dropped`, never on
  `window.varia`), and main validates each dropped path (`validateDroppedPath`, `src/main/launch-files.ts`) before
  opening: on Windows only local drive paths without UNC, device/NT prefixes, drive-relative paths or NTFS alternate
  data streams are accepted; only `.sql`, `.sqlplan`, `.xml`, `.txt`, `.ddl`, and `.tsql` (case-insensitive) are
  accepted; dotfiles are refused on both the dropped name and its canonical `realpath`; and canonical paths inside
  `userData` or standard credential folders (`.ssh`, `.aws`, `.azure`, `.config/gcloud`, `.gnupg`, `CLOUDSDK_CONFIG`,
  `%APPDATA%\gcloud`, `%APPDATA%\gnupg`) are refused with a clean error naming only the rule. File › Open and
  command-line launch remain unrestricted.
- **Clipboard and permissions.** The page reads the clipboard only through the Paste role, which main runs only within
  1 s of a click, key press or tap in the focused window (`UserActivation`, `src/main/window-roles.ts`); main cannot tell
  which input chose Paste, so a page script can read it while the user types or clicks. The session's only granted permission is a sanitized clipboard write from the main window's
  main frame; the request and check handlers answer alike (`src/main/permissions.ts`), since Electron's default check
  grants everything. On Linux, Chromium pastes the PRIMARY selection on middle-click with no role or gate, so in each
  window the page cancels every middle-button release (pointerup and mouseup, since a cancelled pointerdown leaves no mouseup) and middle-button pointermove, and hides any
  `paste` from other listeners while the middle button is held or in a release's task (`blockPrimaryPaste`,
  `src/renderer/src/core/primary-selection.ts`). Monaco's `selectionClipboard` is off only so a middle-drag selects a
  column as elsewhere: standalone Monaco has no selection clipboard.
- **Bounds.** 4 MiB request and 16 MiB response bodies, 1M-character scripts, 256 pending requests per backend
  generation, a deadline per method (`methodPolicies`), stream credit (16 MiB per stream, 64 MiB per port), explicit
  truncation of results and messages. New string inputs need max lengths in both zod and C#. A request is written to at
  most one backend generation and never re-sent. UI result caches are 256 windows and 16 Mi units; the worker cache is
  64 MiB.
- **Failures are values.** IPC returns `{ ok: false, error }`, and the UI stays responsive.
- **Development profile.** The unpackaged development launcher hashes the checkout's real path to select
  [private local storage](../README.md#build-from-source) for Electron user and session data, including the
  search index and Chromium caches, before creating stores or taking the instance lock. The same hash pins
  Vite's loopback port so renderer storage and pending upgrades keep one origin. Startup stops on a port
  conflict, unexpected origin or failed isolation. The renderer server serves source and dependency directories
  only. Smoke runs supply their own profiles.
- **Preferences files** (`settings.json`, `appearance.json`, `mssql-connections.json`, `workspace-layouts-v4.json`, `inspector-vitals.json`, `agent-suspend-snapshots.json`, `sql-formatting-profiles.json`, `sql-format-trust.json`, `ssis-execute-presets.json`, `mssql-saved-passwords.json` (0600), `search-index-key.json` (0600), `shortcuts.json`, `window-state.json`) are written atomically (`src/main/json-file.ts`); unreadable files are
  quarantined, never overwritten. `src/main/shortcut-store.ts` re-reads before every write, refuses a stale save with
  `STALE` by revision, salvages damaged entries and keeps unknown records verbatim. `src/main/sql-formatting-profiles.ts`
  serializes all reads/writes, enforces strict Zod bounds (`512 KiB`, `64` custom profiles, `256` scoped connection defaults),
  honors `profilePathsRefused`, and pairs with `src/main/sql-format-trust.ts` + `src/main/varia-format-config.ts` to expose
  ten main-only channels (`formatting:listState`, `formatting:saveProfile`, `formatting:deleteProfile`,
  `formatting:setScopedDefault`, `formatting:resolveFolderConfig`, `formatting:trustFolder`,
  `formatting:listTrustedFolders`, `formatting:revokeFolderTrust`, `formatting:exportProfile`, `formatting:importProfile`).

## Connections

docs/connection-ownership.md describes main's authentication, receipt, checkpoint and pruning contracts.

- **Versioned workbench profile.** Under the single-instance lock, before Settings or any other affected store reads,
  `src/main/workbench-profile.ts` seeds `<userData>/WorkbenchProfile-v2/` once from the 0.11 files listed below,
  `settings.json`, `scripting-options.json` and `profile-migration.json`. Session files include `previous.json`
  and `jobs.json`. Copying bytes preserves credential bindings and workspace seals. Recovery timestamps retain their
  original age. An atomic directory rename publishes the entire set, even for an empty profile. If preparation
  fails, startup stops and the next launch retries. The directory itself records completion. Session and library
  deletions cannot trigger another import. The SQL layout upgrade uses the same versioned marker. Layout files,
  appearance, shortcuts, `sql-formatting-profiles.json` (portable formatting profiles with their own `baseVersion`
  pinning and no credentials or downgrade-unsafe safety settings), search index keys and SSIS stores remain in their
  original `<userData>` locations.
- **SQL layout compatibility.** `src/shared/legacy-sql-layouts.ts` owns the SQL v1–3 pane catalogue, validation and
  conversion used by the v4 reader. SQL docks only Object Explorer and the editor. `SqlLayoutStore` writes
  `workspace-layouts-v4.json` and leaves `workspace-layouts.json` for earlier versions. Import converts older layouts.
  Keep seed and report acknowledgements independent through autosave and crash recovery. A preserved v4
  file or completed marker prevents a later import of stale state. `results/output-split.ts`
  keeps each query's position and fractions in memory. Only the last position and last completed Below and Right
  fractions use `varia.split.queryOutput.*` in page storage. A pending Below seed needs a valid saved fraction
  before acknowledgement. Failed reads or writes leave the seed pending for retry.
- **Profile files and the 0.9.0 migration.** The current names are `mssql-connections.json`,
  `bigquery-connections.json`, `mssql-saved-passwords.json`, `WorkbenchSession/` and `WorkbenchAutoRecover/`
  (`profileFiles` in `src/main/profile-migration.ts`). Before the affected stores read, startup resumes any unfinished
  steps from the original 0.9.0 paths, validates the records and writes them atomically into the versioned profile.
  A 0.10.0 file a store wrote after a failed attempt
  is merged into, never replaced: connections it lacks by id and key are added with their 0.9.0 ids, passwords are keyed
  to the matching entry unless the file has one for the same credentials, AutoRecover records join within its caps, and a
  session folder 0.10.0 made (even empty) keeps what it holds while 0.9.0's unsaved tabs are offered through AutoRecover.
  Finished steps, and the records already copied, are recorded in `profile-migration.json`, so a store's own file neither
  hides 0.9.0's nor brings back what the user discarded (so what 0.9.0 changes after a downgrade is not carried forward
  on the next upgrade); a failed or partial step retries at the next start, and saved
  passwords wait for the connections, whose library their store reconciles against. Reserve room in the marker
  before copying session or recovery records. If an existing marker cannot be read or validated, skip all four
  steps and keep it in place. A newer or oversized marker stays untouched. After the SQL v4 layout is durable,
  a corrupt marker can be backed up and replaced atomically with the old steps complete. Append `editorOutput`
  only when those four steps are complete. An unreadable 0.9.0 file is quarantined. Logs carry only the step and an error code. A 0.9.0 workspace seal still verifies over the old `sqlServer` spelling (`connection-workspace-seal.ts`). Principals and targets carry `provider` (0.9.0's `sqlServer` reads as `sqlserver`); session
  files are version 5 and AutoRecover records version 3, each with `provider`, BigQuery's 1,024-character datasets and multi-target metadata (`docs/multi-server-query.md`).
  Version 3 also holds the nonsecret connection target of a kept Agent document or Table Designer draft and can
  compare a single query's target UUID to the restored tab's association (docs/ipc.md, AutoRecover). SessionStore
  updates the previous session on restored tab saves, reloads and closures using only main-reserved IDs.
- **Targets.** `src/shared/connection-targets.ts`: target ID, saved-profile hint and backend handle are distinct. Persist
  only the strict nonsecret target/workspace shapes, never lifecycle, handles, operation epochs or main-only comparison
  keys. `ConnectionIdentityRegistry` (`src/main/connection-identity.ts`) compares only authenticated live handles by
  actual credentials and trusted resolved-account evidence; a saved-profile key or equal server names prove nothing.
  The renderer's registry (`src/renderer/src/services/connection-targets.ts`, Workbench's one `connectionTargets`,
  projected by ConnectionService for handle consumers) returns stale successful handles for the backend owner to close
  and keeps intentional disconnect apart from loss, and Explorer membership apart from document references. Session v2
  stores the strict workspace and exact query association, database and attachment intent; v1 server names are display
  hints only. Reload capture shares hot exit's eligibility and pin validation. Main's `connection-open.ts` owns
  validation, credential resolution, live/pending reuse and receipt acceptance; cancelling releases only that request's
  ownership, never a transport another accepted caller uses. The renderer adopts only verified receipts, acknowledged
  through bounded main-only IPC. Replacement pages reconcile obsolete pins against their trusted saved workspace without
  touching live, pending or delivered owners (late credential settlement too). A disk restore pins Windows/Entra
  accounts only when `connection-workspace-seal.ts`'s OS-key HMAC proves main wrote them; an unproven silent target
  never reconnects in the background.
- **Account identity** is evidence from successful authentication, never a display name or group mapping: SQL and
  Windows targets pin the login's SID, Entra targets the token's tenant/object GUIDs.
  - Native connections validate the pinned principal before caller SQL. Initial SQL, Windows/Kerberos and Entra
    authentication uses a fresh physical session; later guarded opens keep the requested pooling. Identity-bound
    connections disable idle connection recovery. A failed check closes the physical connection and invalidates language
    context; only missing or different proof is AUTH_IDENTITY (a SID probe keeps transient and session-lost SQL errors).
    Failed or cancelled guarded opens dispose their connection; only rejected identity retires a pool. Known password
    rotation retires affected pools before publishing its binding.
  - Entra pools use target-private token-callback keys (submitted Application Name kept). Token acquisition needs an
    explicit request scope: Connect/database discovery may establish an account, later opens carry the pinned
    principal, and unscoped driver replenishment cannot acquire a token or seed a pool.
  - An unapproved library reopen fences that connection's commands (the SqlClient diagnostic listener, synchronous
    single-instance initialization) before scheduling cleanup, since closing inside SqlClient's Open callback can wait on
    the unfinished Open. On a driver upgrade, real-driver regressions must still prove refusal before command send.
  - A missing registration/profile fails closed at factory ownership and Open admission, during Disconnect too; metadata
    fallback keeps fatal connection errors and their authentication details. No token, raw password or secret-derived key enters a
    workspace snapshot or renderer receipt.
- **Background connect** is noninteractive: it needs a pinned prior principal and, for passwords, the exact opaque
  credential revision, independent of Remember Password. Each attempt is bounded even with an unlimited stored timeout,
  and interaction-required never opens a browser. A login refusal quarantines that saved revision without deleting
  ciphertext (persisting a nonsecret `rejected` flag on SQL saved passwords across restarts) until fresh typed
  authentication, a password update, or exact stored-secret verification; keyring, network, certificate and database
  failures keep it. The startup/reload pass starts only after session restoration, loaded settings and backend
  readiness, runs at most two attempts at once, never retries on timers, and does not rerun after an unexpected backend
  restart in the same window. An explicit user-triggered **Reconnect All** (`connection.reconnectAll`, available in the
  palette, Object Explorer, and post-restart banner when eligible servers exist) runs the same bounded two-at-a-time
  noninteractive pass on demand for Explorer targets with resume intent while keeping the no-auto-rerun-after-restart
  invariant. Disconnect, Stop and removal clear resume intent. Only exact query targets with attachment
  intent attach on the automatic pass, never custom-document sampling; a pass the user asked for (Reconnect, Reconnect All,
  Connect Folder) also attaches the custom documents bound to that exact target. Document tasks pause admission and defer adoption/attachment without
  spending eligibility. Manual Connect preempts unaccepted work (others resume after) and supersedes its target even if
  it fails; accepted targets finish attachment unless cancelled. Every capture/checkpoint includes the target workspace
  (target-only sessions too) and revalidates it after async writes before final close/reload; main's
  `ConnectionSessionCheckpoint` checks the authentication pins' revision around the write and final close, credential
  settlement drains before approval, and no admission races an approved close. A renderer-only checkpoint comparison
  cannot prove that main's saved credential revision stayed current.
- **Disconnect** lives in `services/disconnect.ts` behind `DisconnectHost` (`disconnect-workbench.ts` adapts services
  and owns no connection state; App mounts one prompt service and coordinator for Explorer, palette and popouts).
  Several targets (`disconnectMany`) are one review: every question is asked once for all of them, and none disconnects
  before the last answer. Save and transaction choices finish before cancellation, session completion or teardown;
  revisions, associations, management blockers and generations are revalidated until the last answer. From then on only
  a new execution, a blocker or a changed connection stops it, since a session that ended cannot come back; a query
  edited since keeps its server's tabs open instead of closing them (what its own canceled run leaves in it, a database
  or a session notice, is no edit). Connects still running (a target's own, Connect Folder's) are canceled inside the
  document task, before the first teardown: one that has answered is adopted as soon as the task ends. A failed save,
  cancel, commit or disconnect closes no tab, and completed session changes are reported, not called undone. Close Query
  Tabs closes only after successful teardown, through normal close events; Keep Tabs keeps output and immutable
  `QueryState.provenance`. Custom providers bind through `CustomDocumentTargets`, accept only explicit `canFollowTarget`
  identity, reject replies from replaced handles, and keep drafts with dependent operations disabled. A failed native
  disconnect restores the prior resume preference. New work needs a connected lifecycle; a disconnecting handle may be
  inspected for transaction teardown, and cached database lists stay for rollback without new metadata reads.

## Query editor and language services

- Attach and dispose Monaco diff editors only through `ownDiffEditor` so pending comparisons are canceled before their text models are released. A diff shows the layout its switch names at any width (`useInlineViewWhenSpaceIsLimited: false`), follows its host's height (`observeResize` with a `layout` given the host's size; `automaticLayout` only in a document that stays in the main window, since its observer never fires in a popout), and hides the overview's slider while everything fits (`markWhenItFits`). Its layout is switched only through `updateDiffLayout`, because Monaco leaves the old text unwrapped after an inline view; `tests/diff-editor-lint.test.ts` holds every diff editor to this.
- **Language features** belong to each Monaco model, never the globally active editor. The engine-neutral broker routes
  to provider adapters; SQL Server authentication, metadata readiness and dialect rules stay in its adapter. Only typed
  language operations cross IPC. SQL Server completion, hover, diagnostics, and cache refresh (`TsqlLanguageService`) run
  100% in-process using `ScriptDom` (`TSql180Parser` on three lazy 32 MB reserved-stack parse worker threads—foreground for
  completion, hover, and Go To Definition, background for diagnostics, and a dedicated format worker for T-SQL `language.formatSql`
  via `TsqlFormatter`—with bounded-syntax guards) and Search Objects' `IndexLookup`, while BigQuery `language.formatSql`
  (`BigQueryFormatter` over `GoogleSqlParser`) formats inline on the `lookup` lane with an execution-stack guard, across SQL Login, Windows, Microsoft Entra ID, and
  disconnected tabs, with zero external language-server child processes. Stale responses are discarded, management
  actions pause language requests and mark Search Objects stale, and analysis never executes the buffer.
  - Query hints share the model's language document lifetime. A request selects local fact families and may
    use short-lived index leases. It cannot run queries, request hydration or initiate a remote refresh. Main
    limits concurrent requests to two across windows. The backend separately holds two reservations at most
    until the actual workers finish, even when cancellation releases a caller first. Validate responses against
    the originating text and binding. A missing dialect binder yields incomplete analysis with no fabricated facts.
  - After a budget limit, explicit inspection can request one statement from the same document. Keep the
    original result and charge both responses to the cache. Only the requesting editor sees the focused
    result. If a trace command adds a fact family, a capped refresh can restore the previously inspected
    statement once for that command. Never combine graph IDs from different responses.
    A missing Run or Preview action can supplement
    an existing statement only when the document, provider, metadata and statement span still match. Apply
    execution and preview rules against the script context before limiting the response to the focus span.
  - A local source links to its declaration scope by ID. Only a proven earlier temporary definition can
    contribute across statement boundaries. Keep source paths segmented until presentation. Publish operand
    links atomically per expression so unknown inputs cannot masquerade as a single base column. Bound
    traversal depth and total work, and follow name-based set edges separately from ordinal matches.
  - Visible wildcard sites use `resolveHotStars` with exact parser spans and complete local projections. Keep
    passive analysis off the foreground lookup path. `WildcardHints` drops results on scroll or owner changes.
    Both action surfaces use the same Expand * resolver, confirmation and single undoable edit. Bind hint
    commands to single-use object identity and revalidate the editor before and after asynchronous work.
  - `DescribeOutputService` captures a single SQL Server editor before consent and verifies that owner at
    every step. `language.describeOutput` has its own request limits, restricted batch grammar and metadata
    SQL. Pass the approved text only as a parameter to `sys.sp_describe_first_result_set`. Fail closed on
    unsupported source shapes, metadata permission, context or evidence. Never fall back to execution.
    `mergeOutputSchema` verifies every ordinal, span and known name without mutating local analysis. Charge
    descriptions, BigQuery estimates, execution observations, wildcard mappings and local graphs to one `HintCacheBudget`.
    Reserve the estimated size of the retained label text, hover text and measured positions once per editor.
    A layout can use free space without evicting its own evidence. Release its reservation when the view retires.
    Discard a description on a target index rebuild or binding change. Keep SQL Server’s backend binding
    revision distinct from main’s event sequence.
  - `BigQueryParameterService` verifies effective SQL against the full model and maps each positional occurrence
    to its original ordinal. Hint identities use a monotonic parameter revision. Only verified type, array flag,
    ordinal and source spans can reach local type hints. Never retain raw bindings or wire signatures in hints.
    A parameterized Run action uses a single typed payload for preflight and submission. Any intervening
    binding edit invalidates approval, estimates and run links even if the SQL and final value are unchanged.
  - Editor-only BigQuery estimates can opt into bounded evidence on an existing dry run. The cost service
    owns live request identity, model revision, connection, session and parameter eligibility. Keep evidence
    out of the execution approval cache, drop it on invalidation and share the in-memory limit with local
    hint analysis. Render only validated fields from the exact source span. The visible labels, inspector and
    accessibility text share per-kind filters. Provider errors and raw chip tooltips never supply hint text.
  - CTE review is a transient, read-only SQL view. Generate only from a bounded set of dependency spans for
    the exact source revision. Keep inspection independent of query dispatch and remote estimates. An
    explicit Run preview must independently prove the regenerated outer limit and closed read, then run under
    the source tab's verified session, standard safety and cost gates, forced Read-Only and ordinary result
    lifecycle. Route line references into the generated SQL. Never attach preview observations to the source.
  - `TsqlQueryHints` uses guarded ScriptDom parsing to keep source spans and ordered projection slots. Resolve
    literals, explicit casts and batch-local declarations without a connection. Bind direct columns only against
    verified hot metadata. `TsqlQueryHintCatalog` groups lookups by database and bounds fallback work if the index
    cannot admit a lookup array. For `database..object`, use the known home default schema or a unique
    indexed `dbo` object under the same hot lease and visit limits. After the grouped lookup, `TsqlQueryHintInference` evaluates supported
    expressions with explicit limits on depth and work. Only conversion requests collect directional
    conversion facts. An unknown-width wildcard stops ordinal assignment for later columns.
  - Conversion hints use the binder's exact operand span. A write or set conversion needs a matching
    assignment or branch edge. Keep implicit conversion visibility independent of narrowing filters.
    For a wildcard, use structured types aligned to the complete source projection or a declaration's
    exact output slots. Charge the structured array against the metadata limit. Only compare after
    every branch maps successfully. Keep this evidence in the budgeted renderer graph and never
    reconstruct an operand from preview labels, generated SQL or the first arm of a mixed set.
    Compare only like units and distinguish source type capacity from a measured literal length. A
    GoogleSQL write to a narrower parameterized type can reject a value. Omit the literal text and
    numeric value from evidence.
  - An INSERT owns its target slots. Each VALUES row and positional set branch owns a separate
    projection scope. Publish `assigns` and `branch` edges only for fully proven widths. Later branches point
    to their first counterpart. `query-hint-mappings.ts` uses `setType` from the first output for the
    combined result and `type` from the target for the destination. Both are independent of the input
    expression's own type label.
    `query-hint-trace.ts` walks upstream and downstream separately so unrelated outputs with a shared input
    stay distinct. Its editor-owned highlights and keyboard navigation expire with the analysis.
    Omitted target lists require positive proof of column order and write eligibility. Their shared table
    span is not a trace location. A callable needs an exact positional signature or curated built-in
    roles. Key labels compare only direct conjunctive column equalities with ordered catalog pairs.
    A partial match never implies uniqueness. BigQuery constraints are always unenforced.
  - Diagnostics carry their model version and a dedicated marker owner; edits, context changes and backend loss clear
    obsolete markers at once. Diagnostics never block waiting for an index build (running syntax-only immediately while
    building, and re-running automatically when `indexStateStore` signals completion/refresh), and never wait in the
    index admission queue (taking a non-blocking budget check and falling back to `TableLookup` scans when refused).
    Foreground completion, hover and `language.lookup` run on the slotless `Lookup` lane (`language.diagnostics` and `language.hydrate` stay on `Metadata`). `LanguageServiceBroker` runs `TsqlLanguageService.PrepassAsync` outside `binding.Serial`, `document.Serial`, and `binding.Foreground` (parsing once with `TsqlScopeReader`, waiting for any initial build and warming cold tiers + `TableLookup.BytesFor` in one reservation without holding leases or blocking background diagnostics; registered in `binding.PrepassTokens`/`Prepass` and `document.Pending` so `CloseAsync`, `RefreshAsync`, `Reset`, `Suspend`, `ForgetConnectionAsync`, and `MaxDocuments` reclaim handle waiting pre-passes cleanly and map cancellations to `STALE` or `BUSY`, never `TIMEOUT`). Leases are acquired only inside `Serial` after the version check; gap-evicted tiers never load under lock (queueing a non-blocking single-flight load outside `Serial`/leases and answering incomplete or loading text). `ResourceCatalog` reserves resource definitions before `ResourceCatalog.gate` (retaining released sets for 10 min when saving is off, or reloading from `IndexStore` when saving is on). Search Objects lock order is strictly
    `State.Gate` → `ConnectionIndex.gate` → `DatabaseIndex.gate` → `ResourceCatalog.gate` → `StringPool.gate` →
    `IndexAdmissionQueue.gate` (with `IndexStore.gate` → per-unit `UnitCoord.Lock`, `IndexLedger.gate`, and `pendingDetailsGate` independent leaves). Readers (`IndexSearch`, `IndexLookup`, `BigQueryLookup`, `EditorLookup`, `IndexStore` writes) take `IndexTierLease`s and always dispose them outside `IndexStore.gate`; eviction swaps tiers out in place under `DatabaseIndex.gate` (never through `Put`), off-request-path `Apply` runs under the per-unit write turn (`UnitCoord.Turn`) after reserving room, whole-project BigQuery DDL marks keep stored rows and cold parts while spreading into `State.Relist`, and store mark/disk-gone/clear/commit notices run off both `State.Gate` and `IndexStore.gate`. Foreground requests
    preempt a document's background diagnostics, which resume once they settle.
- **Go To Definition** (`language.definition`, `DefinitionService`) runs in-process with ScriptDom and catalog views;
  docs/language-services.md has the user-facing rules.
  - ScriptDom finds the name under the caret (white space and comments allowed around dots) in the caret's batch or, when the batch does
    not parse, the widest parsing run of statements around it (statements starting after a semicolon or at a statement keyword), and `DefinitionNames` yields at most 8 candidates, scoped as SQL Server
    does: a level's tables are its own FROM and DML target, never a subquery's; an alias hides a same-named object only
    in a column qualifier, while a table reference's own name is always the object it names; CTEs, derived tables, table variables, PIVOT, trigger pseudo-tables and declared columns name
    no object; a TVF's alias stands for the function, MERGE's target alias for its target, OUTPUT's inserted and deleted for the DML
    target; a column in an INSERT, OUTPUT INTO, index, key or foreign key list (or ALTER TABLE's DEFAULT FOR, ALTER
    COLUMN, DROP COLUMN and PERIOD FOR SYSTEM_TIME) belongs to that table; an INSERT's or OUTPUT INTO's table is never a
    source of the statement's columns; a correlated subquery's or APPLY's bare column may be an outer table's (offered
    after its own, with the column checked), a derived table's or CTE's may not; a method on a column is its table's
    column and a qualified star's qualifier (o.*) is its table; an earlier USE (never USE HINT) sets the database.
  - Constant `DefinitionSql.Lookup` resolves on the Object Explorer pool (names as parameters, other databases through
    `QUOTENAME(@db)`; default schema, then dbo, then sys; server-level objects in the login's default database) within
    10 s. Not found or unavailable is `null` (a status-bar notice, never an error banner); an unreachable server or login
    is an error. A newer F12 supersedes one waiting; a query with no connection says so.
  - F12, Alt+F12, Ctrl+hover and Ctrl+click are Varia's (`edit.goToDefinition`, `edit.peekDefinition`, gestures
    `editor.peekHover` and `editor.goToDefinition`, through `EditorPeekService`); `KeybindingService` takes the keys before
    Monaco's gotoSymbol actions, and each editor drops Monaco's Ctrl+hover link (`create-editor.ts`), which would query the
    backend for every word crossed. F12 scripts CREATE to a new query through Script As; Alt+F12 and Ctrl+hover open
    Object Explorer's Peek card (`PeekService.peekAt`, one card for both, drawn beside its `PeekAnchor` by the workbench's
    `PeekCard placement="editor"`); Ctrl+click opens a Peek tab (`edit.openPeekTab`). A hover waits on Peek's own hover
    timer (`hoverAt`), skips reserved keywords and the name already shown, and never reports a miss. The keys run on
    `editorTextFocus || peekEditorFocus` with no query-tab precondition; Peek's own editors take no hover.
  - A `googlesql` model never reaches `language.definition`: `IndexCompletionService.definition` resolves the name through
    the Search Objects index with completion's dialect (`shared/completion/definition.ts`, `language.lookup` only). F12 opens
    only `bigquery.properties`' free definition (`indexDefinitionOpener`, views, materialized views and routines), never
    Script As' billed CREATE; Peek opens on that Definition tab (`peekAt`'s and `PeekTabService.open`'s `tab`).
  - Query hint labels belong to one editor, model, version and binding. The selective Monaco bundle has no native
    inlay or CodeLens contribution. `editor/query-hint-renderer.ts` uses an editor-owned decoration collection
    for injected text and an overlay for end-of-line actions and overflow. Neither changes the SQL or adds a view
    zone. Limit drawing to visible lines and at most 100 rows. Recheck ownership before navigating from the keyboard
    inspector. Retire on edit, rebind, composition or disposal, including any open picker. While the SQL and its target
    are unchanged (a run, its evidence, an index refresh), retire only the actions and the inspector: the injected text
    rests in place and is swapped once, when the new facts and wildcards are in, or dropped if none will come. A running
    BigQuery job keeps its session from answering the analysis, so incomplete facts wait for the end of the run,
    and actions drawn from them wait for it even while its checks and prompts are open. Types
    known from an earlier run or estimate last until the run ends. Tagged hits bypass
    definition gestures. The unpackaged smoke hook supplies positions and labels without a language request.
  - Resolve label appearance by hint ID in `shared/theme/query-hints.ts`. Inline text and statement actions
    inherit style, size and opacity independently. A blank colour uses the live `editorHint.<id>` theme token.
    Only validated six-digit hex overrides, bounded numbers and registered styles may affect rendering. Options
    previews use the built-in themes. Measure the styled text at its fitted size before clipping or moving it to
    overflow. Keep all marks and spacing in the view and preserve plain labels for keyboard inspection.
- **Query languages.** A query document's `provider` (absent for SQL Server) picks its Monaco language (`queryLanguages`:
  Monaco's `sql`, or Varia's `googlesql` from `languages/googlesql.ts`); the document kind stays `sql`, so
  `isQueryDocument` is unchanged. `DocumentService` sets it from the connection a query opens on or moves to, switches
  the model's language (`switchModelLanguage` clears every marker owner first) and keeps it on disconnect, in Reopen
  Closed Query, hot exit and AutoRecover. Nothing runs or is sent on a switch or restore. SQL Server's language services
  serve only `sql` models; GoogleSQL's tokens use the `.sql` colour scopes, and its signature help reads the generated
  catalogue (`src/shared/googlesql/catalog.ts`) through `shared/googlesql/lexer.ts`. docs/googlesql.md has the behaviour.
- **GoogleSQL query hints.** Bind projection expressions to exact source spans. Local literals, casts and
  declarations need no data access. Verify session defaults before using an unqualified path. Preserve case
  in dataset and table lookups and suppress unproved facts for repeated or nested fields, temporary shadows,
  incomplete metadata and ambiguous names. Use only hot, complete raw field paths to resolve parent modes,
  repeated elements and routine signatures. Keep declared parameters on targets and literal coercions on
  the original operand. Preserve the input type separately from a proven common set type. Nested labels
  contain only ordered field types, without names. Fall back to the outer kind if any field is unknown or
  the shape exceeds eight levels, 48 nodes or 192 characters. Never initiate a dry run to resolve an inline label.
- **GoogleSQL CST/AST parser (`GoogleSqlParser`).** `backend/Varia.Backend/BigQuery/GoogleSqlParser.cs` and
  `GoogleSqlAst.cs` provide an in-memory, zero-dependency, trivia-preserving, fail-closed recursive-descent GoogleSQL
  CST/AST parser bounded at `1,000,000` characters (`DefaultMaxInputLength`), nesting depth `128`
  (`DefaultMaxNestingDepth`), and a linear-time speculative recovery budget. Diagnostics carry only structured codes,
  positions, and token category descriptions — never raw SQL text, identifiers, or literal values. It complements
  `GoogleSqlScanner` (which remains the execution-path scanner for safety guardrails, read-only inspection, `#Name`
  markers, and `ORDER BY` ordering), and `GoogleSqlParser` and `GoogleSqlScanner` are held to shared lexical golden
  checks in `GoogleSqlParserChecks`, while `src/shared/googlesql/lexer.ts` remains the renderer lexer.
- **SQL text transforms** (Toggle Brackets, Move Commas to Front/End: `editor/sql-transforms.ts`) work on tokens from
  `shared/sql/lexer.ts`, never regular expressions over the text, so strings, comments, variables and quoted names never
  change. They return offset edits applied as one undo step with selections mapped through them, refuse a model over
  `textOpLimits.characters`, and are tested in `tests/sql-transforms.test.ts`. Toggle Brackets is SQL Server only, with a
  handler `when` on the bound model's language too, since a command target (an Explorer node) could supply SQL Server's
  context while the editor shows a GoogleSQL query. The comma commands serve both: the bound model's language picks
  `lexSql` or `googleSqlTransformTokens` (`shared/googlesql/lexer.ts`'s tokens in the same shape) and the dialect's
  `go` (whether a GO line ends a statement).
- **Peek's language service** serves query documents and Peek's read-only definition models (`peekModelContext`:
  connection, database and the model's UUID as document id), nothing else. A Peek model gets hover and Go To Definition
  only, never completion or diagnostics, from its first request; its `onWillDispose` ends it as closing a query does
  (epoch bump, context and listener dropped, `language.close` if used). In-flight requests are capped per kind
  (`pendingLimits`): Peek 2, query documents 8. On the backend Peek shares the metadata slots
  (`ProtocolHost.MetadataSlots`) with query tabs, Script As, `actions.describe` and `connections.connect`, so stalled
  Peek hovers can hold two until their deadline.
- **Peek editor.** Peek's definition is the query editor itself (`createQueryEditor` with `peekEditorUse`,
  `explorer/peek-editor.ts`): read-only, one per card or tab, a model per definition disposed as the view moves on. Its
  focus key is `peekEditorFocus`, never `editorFocus`, and its Monaco context key `variaPeekEditor` keeps bridge chords
  off it, so no query command acts on it except Go To and Peek Definition.
- **Environment-aware safety guardrails & Read-Only mode.** `language.classifySafety` runs statically in the backend on
  the slotless `Lookup` lane (`StatementSafetyClassifier` using `TSql180Parser` + `ReadOnlySqlValidator.InspectSubtree` for
  T-SQL and `GoogleSqlScanner.ClassifySafety` for BigQuery) and classifies every statement (including inside `IF`,
  `BEGIN ... END`, `WHILE`, `TRY ... CATCH`, labeled BigQuery blocks, tautological `WHERE` predicates, `OUTPUT INTO`, and
  `SELECT ... INTO`) with `#temp` / `@table` exemptions (`##globalTemp` stays guarded) and fail-closed `unparsed` results.
  `SafetyGuardService` and `multiExecute` evaluate per-target connection environments before dispatching `query.execute` or
  `query.executeMulti`, asking through `SafetyPromptService`: a query tab's confirmation shows over its own editor
  (`QuerySafetyPrompt`), focusing `Cancel` on `Production`, and keeps the typed-name confirmation when the query moves to
  another window (`SafetyGuardDialog` is the main-window modal for a tab that cannot show it). When a tab is locked Read-Only
  (`ReadOnlyLockChip` or connection `readOnly` default), `query.execute` and `query.executeMulti` also enforce
  `readOnly?: boolean` inside the backend (`READ_ONLY_VIOLATION` via `StatementSafetyClassifier` on SQL Server and
  `GoogleSqlScanner.InspectReadOnlyScript` + free `dryRun` + child-job audit on BigQuery), while `QueryBar` surfaces
  zero-shift feedback via a floating `.state-chip-popover` and Monaco markers.

## Results

- **Rows stay in the backend** (never on disk) under the result budget. Main forwards DATA pages undecoded as exact-size
  ArrayBuffers (`toExactArrayBuffer`); only the results worker decodes them (`decodePage`). Results-port messages from
  the renderer are validated with `portRequestSchema`, ownership and the current generation. Peek's Preview Rows are no
  exception: Select Top Rows' script with N = 10 through `query.execute`, in Peek's own session and results entry
  (`PeekService`), released when its card or tab closes, moves on or refreshes, and on backend loss.
- **A windowed BigQuery result keeps its rows in BigQuery** (docs/bigquery.md, Residence): its set holds no pages, only a
  per-result block cache (`Results/RemoteResult.cs`) charged to the global budget and read from the job's destination
  table with `tabledata.list` (Preview Rows' own `tabledata.list` reads a stored table's first rows into memory under the
  budget instead, and never a windowed result's). The residence is decided once, after the first page (`SqlService.DecideResidenceAsync`);
  a switch between memory and windowed (a misestimate, Load into memory) goes only through `ResultStore.Demote` and
  `ResultSetBuffer.Promote`, bumps the descriptor's `revision` and sends `resultSet.residence`, after which the renderer
  drops every page and window of the older revision. Only `results.read`, `results.rowBytes` (cache only), and Copy and
  Save read a windowed result, and only `results.remoteQuery` loads it; every other reader of stored pages finds its set through
  `SqlService.Stored`, which answers `REMOTE_RESULT` before any work, while Copy and Save (`ResultJobs`, whose `Lease` holds
  either kind) read a windowed set's rows through `RemoteResult.ReadPagesAsync` and its `IRemoteRows` export, never its pages; a
  switch after that check is refused where the hold is taken (`SealedSnapshot`, `AddView`, `AddSnapshot`,
  `Released`); `Demote` marks the set windowed before it drops views and snapshots, so a hold finished meanwhile is refused
  or dropped, and searches and operations stop on any revision change, even one loaded back
  (`tests/result-page-access.test.ts`). The cache reserves each block's estimate before it fetches and any overrun after,
  within its own limit (past it, up to twice the limit, only for blocks reads wait for, trimmed back after), always
  through the global budget, never forcing a charge, and never builds a block past that limit
  (`tests/working-memory-lint.test.ts`).
- **Column types are classified once.** A result column's `sortKind` is set by one factory (`ColumnTypes.SortKindOf`,
  mirrored by `sortKindOf` in `src/shared/results/sort-kind.ts`); sort, filter, pivot, profiles, row identity, Copy and
  Save, highlights and length sorts read `sortKind`, never type-name lists. SQL Server-only refinements the kinds lack
  (uniqueidentifier order, money scale, text and ntext as keys) live beside the factory; `SortKindChecks` and
  `tests/sort-kind.test.ts` pin each consumer's kinds for every SQL Server type.
- **float and real cells keep their exact value apart from their text.** A page holds SSMS's display text (15 and 7
  significant digits), so Copy, Save and the grid are unchanged; a cell whose text reads back as another value
  (`PageBuilder.AppendFloat`/`AppendReal`) keeps its exact value in the page's lengths sidecar (`PageExacts`,
  sparse entries or dense columns with presence bits, charged with it, never sent to main). Stored pages' readers attach the sidecar (`PageView.With`), and every value
  operation (sort keys, filters, distinct values, duplicates, profiles, Pivot, row identity and comparisons) reads
  `PageView.TryExact` before parsing the text, only for columns that may hold one (`ColumnTypes.HoldsExact`: float
  and real; a sql_variant sorts and groups by its text). A new reader of stored pages attaches it too, and a result built from another (Pivot, comparison)
  carries a copied cell's exact value with `KeepExact` when its own column holds exact values.
- **Named result sets** (`backend/Varia.Backend/ResultNames.cs`, docs/named-result-sets-scope.md): a `#Name="…"` comment
  names the next top-level statement's first result set in its batch. The SQL is sent unchanged; markers are found by
  `SqlScript.Parse`'s masking (not in strings, quoted names or nested comments). Only a batch with a well-formed marker
  is parsed, once however often `GO n` repeats it, by ScriptDom on its own large-stack thread within
  `ResultNames.MaxParseChars` and `MaxParenDepth` (ScriptDom's recursion can end the process).
  - Binding is conservative (docs/named-result-sets-scope.md has the rules): statements are None, One or Unknown, and a
    name binds by position (sets with columns, plans excluded) only where every earlier statement is known, an
    Unknown's only when nothing after it can return a set; a batch that sets NOEXEC,
    PARSEONLY or FMTONLY anywhere, or names SQL Server's plan column, gets none. At run time `ResultNameBinder` stops at
    the first error, a column-count mismatch, SHOWPLAN or STATISTICS PROFILE text, a plan set where a `*` statement
    stood, or a full budget.
  - A name not applied (including one a cancel, timeout or ended script never reached, in a later batch or `GO n`
    repetition too; a repetition's notes name it) is an informational Messages line quoting the
    name and line, never an error or logged, at most `ResultNames.MaxNotes` per run. The descriptor's optional `name`
    carries it; a result's identity stays its ordinal.
- **Visibility** reaches the backend only through `results.visibility`, sent by `ResultVisibilityService` from the grids
  `ResultGrid` registers. Each window with grids shares one ResizeObserver. Dock, workspace and editor group changes
  trigger a check in the current task and one on the next frame of each visible window with grids. A minimized main
  window cannot hold up a popout. Moving the last grid out of a window releases its observer and cancels its frame.
  The service sends the whole set on change, backend ready or results-port generation change, ordered by
  `{ source, seq }`. Once main has reported a state it sends only while main and the port agree on the generation
  (until then the backend is taken as ready). The backend keeps it in `ResultVisibility`,
  outside page code, as a hint: it never releases, pins or changes a result by itself.
- **Budget figures** change through `ResultStore.Resize` (`results.setMemoryLimit`, sent by main alone when the
  Options limit changes, as each generation becomes ready and after each successful settings read,
  `SettingsStore.onDidLoad`). They are replaced whole, each reservation reads them once, and a change never drops stored
  results or undoes a query's stop (docs/ipc.md, Result store and memory budget). The one other change is a replace's
  allowance (`ResultStore.Allow`, `results.diff`'s `replaces`): it raises one query's limit by the replaced comparison's
  whole charge until that comparison's bytes go back or nothing holds it. The limit is read only through
  `ResultStore.QueryLimit`, so every reservation of the query (rows, working memory on any thread, rooms, waits for room,
  spare memory) sees it; the query's other operations may use the raised limit meanwhile, and the global budget and the
  memory-load check are never raised. Every whole-result operation reserves
  its working memory before it builds (search reserves only its rooms for a packed result, and through a sorted view
  of one the view's inverse, 4 bytes a row of the result, and keeps a narrowing memo of two bits a position as spare
  memory, one a result, freed with it and given back to the search's own reservations when they would be refused: docs/ipc.md, Search in results); small steps go through `WorkSteps`, which asks the memory load once per 64 MiB held.
  `tests/working-memory-lint.test.ts` pins each operation's reservations in `SqlService`.
- **Multi-server and Cross-Engine queries** (`docs/multi-server-query.md`): `query.executeMulti` shares the per-`sessionId` active-run gate with `query.execute`, opens unpooled ephemeral SQL Server connections (capped globally at 8 concurrent runs and 64 ephemeral connections) or ephemeral BigQuery sessions in `transaction` mode (sessionless jobs for `fireAndForget` and `crossEngineReadOnly`; `Detachable = false`, `AbandonBigQueryOnShutdown = hasBigQuery`), and coordinates a two-stage barrier (`MultiQueryCoordinator`, `SqlServerMultiRunner`, `BigQueryMultiRunner`, `CrossEngineRunner`).
  Cross-Engine `crossEngineReadOnly` checks both scripts in live diagnostics (`varia-cross-engine-guard`),
  before execution and in the backend. The `TSql180Parser` AST allowlist permits `SelectStatement` and
  scalar `DeclareVariableStatement` with at least one `SELECT` per batch. For GoogleSQL, keep
  `checkBigQueryReadOnly` and `GoogleSqlScanner.InspectReadOnlySelect` in sync. They allow one `SELECT` or
  read-only `FROM` pipe query, optionally preceded by `DECLARE` statements and `WITH`. A leading `FROM` requires
  a `|>` stage on the main query. Check operators at every depth, including in declaration defaults. Allow
  `SET` and `DROP` only as pipe column transformations and `|> CALL` only for table functions. Reject standalone
  `CALL`, writes and unknown pipe operators. Apply the same operator check to each statement on a Read-Only tab.
  The BigQuery dry run still requires `statementType == "SELECT"` or `"SCRIPT"` with a verified `DECLARE`
  prefix. Audit top-level and child jobs for `READ_ONLY_VIOLATION`. Exclude `EXPRESSION` children only
  when counting and processing results.
  `ResultCombiner` (`results.combine` on `ResultsPortHost`, and post-Phase-2 `autoCombine`) combines in-memory sets under the same `QueryBudget` with trusted `_server` metadata, whole-buffer rollback on budget refusal, and safe cross-dialect widening (unzoned `date`/`datetime`/`time` + zoned `timestamp` widen to `text`).
- **Rows are compared only in the backend.** Row identities (`Results/RowIdentity.cs`, `results.identify`,
  `results.findRows`) hash collation-normalized values; the renderer gets positions and ids, never rows. `GridView` draws
  highlights from sorted positions by binary search per painted row, theme colours only. A cell's own colour (a diff's
  tint, NULL's) is its `background-color`; the row's highlight, a search match and the selection lie over it in that order
  as translucent `background-image` layers set through `--rg-hl`, `--rg-hit` and `--rg-sel`, so none replaces another, and
  no other cell rule sets an image or the `background` shorthand outside forced colours (`tests/results-diff.test.ts`).
  Diffs (`Results/ResultDiff.cs`, `results.diff`) store the unified diff as a derived result under the initiating query's
  owning budget (`owner` / `targetBudget`, never `BaselineBudget`), reading inputs from the same query, another open tab,
  or a pinned baseline (pinned in canonical ascending `resultId` order; same-budget diffs open under `right`'s index,
  batch, and iteration, while cross-budget diffs use `owner`'s). When a packed baseline or foreign-budget left side is
  read far out of page order (`!Local`), its packed pages are unpacked into temporary bodies charged to `targetBudget`
  and released when the diff ends, never mutating the baseline or foreign set. Its columns are its data columns, then a
  hidden suffix
  (roles `mark`, `leftRow`, `rightRow`, `tone`) that the grid draws as a gutter in the row header and colours from; the
  one-row layout (`layout: 'entry'`) adds a previous-value column a pair after the data (role `old`, `of` its pair, the
  first result's type), holding the old value in each changed cell, at most 2,046 pairs. Hidden columns are one set, tested only by `isHiddenColumn`
  (`grid/hidden-columns.ts`) and `ResultTextWriter.Hidden`: never drawn, copied, searched, sorted, filtered or profiled,
  and the backend's sort keys, filters, distinct values, profiles, pivots and identify's column refuse them
  (`INVALID_PARAMS`), while search and Copy skip them and window reads serve them (the gutter reads them so); only Save
  of a diff writes `Change`, `Old row`, `New row` first and each data column's previous values after it as `<name> (old)`
  (`ResultJobs.SavedColumns`, from the kind; which cells changed from the tone or, for a cut row, the change index). `tests/result-hidden-columns.test.ts` lints `role === 'tone'`
  to the tone reader and the live readers. A diff's row identity is per entry (`RowIdentity.Entries`: its (input, row)
  pairs, ordered by input result id from `ResultSetBuffer.DiffInputs`), so both halves share it and a swap keeps it.
  Rows match by `results.diff`'s `match` (`ResultDiffer.Compare`: auto, position, whole rows, or a composite key over
  chosen pairs hashed with `CellHasher`, which reads `sortKind`, never type names); repeated keys and look-alikes are
  marks, never kinds: the tone is `<kind> [flag…] [cell…]` (kinds `same`, `changed`, `added`, `removed`, `changedOld`,
  `changedNew`; flags `dup`, `poss=<row>`, `gap=<n>`), kept within 500 characters, and readers ignore unknown flags.
  The look-alike search is bounded (1,000 rows a side, 4,000,000 comparisons) and skipped, not slowed, past its bounds.
  A diff keeps a change index (`Results/DiffIndex.cs`) beside its rows, charged with them and refused with them: each
  stored row's kind, marks, change units and look-alike partner, a cut one-row entry's changed-pair bitset (found
  through a sorted list of cut rows), with running totals per 4,096 rows that each view of the diff keeps over its own
  order. A refusal of what grows with the rows stored, for All rows, is `DIFF_ROWS_TOO_LARGE` (`SqlService.DiffRefusal`);
  every other refusal of a diff stays `TOO_LARGE`. The `kind` view filter, `results.diffSeek` and the answer's `overview` and `units`
  read only this index (a seek reads one tone, of the row it lands on), never the tone column's text row by row.
  Pivots (`Results/ResultPivot.cs`, `results.pivot`) store a derived set (`ResultStore.Open(derived: true)`).
- **Derived sets** (diffs, pivots) take working memory from the query's budget, are stored whole or not at all (a pivot
  past its bounds is refused, not shown in part), and main owns one only once it has the answer (one not sent is released
  at once). Their own refusals (a row refused, or a page sealed under low system memory) fail only that set
  (`TOO_LARGE`) and never stop the query's budget; only a query's own sets stop it (query or global budget full, or low
  system memory at a page seal; never a row limit). While a query still reads, a derived build counts against its
  budget. A derived set asked of a stopped query is refused before work with `BUDGET_STOPPED` and the reason; one cut
  short because its query stopped or its source was released answers `BUDGET_STOPPED` or `RESULT_RELEASED`, not
  `TOO_LARGE`. Once written whole, a source closed meanwhile still leaves it.
- **Grid.** Cells render only through `GridView` pools and text only through `nodeValue` (`tests/grid-lint.test.ts`
  forbids HTML sinks under `grid/`, `results/`, `designer/` and `live/`); no React per row or cell; frames stay
  O(visible cells).
  - The query's Tabs layout (`ResultsTabs`) mounts only the focused entry's `ResultGrid`. Switching
    unmounts the other (its `GridShell` returns pool and registration, state stays in `GridViewState`) and releases
    nothing in the backend.
  - Each query reports its own visibility. A minimized owner hides its Results even when the main window
    is visible. `OutputPane` keeps Results mounted under another selected view, inert and at the same size.
    Hiding output or covering its tab can detach the grids. Hidden grids suspend frames, automatic reads,
    selection summaries and sort preparation. A hidden sort can swap immediately and release the old view. On reveal,
    read the latest state even when the size is unchanged. Keep explicit jobs and streaming independent.
    Keep the profiled entry per query and the value statistics choice per comparison in grid view state.
  - Each Results view has a Cell Preview drawer. The workbench-wide `PreviewPool` can serve several
    hosts and allows two outstanding `getCell` promises. Aborting a request can settle the promise while
    worker formatting finishes. Hold a sorted view only during a read. Reserve raw and formatted text plus
    the larger possible Monaco model before display. The allowance fits one maximum binary value in hex
    with its prefix and model. Hiding the drawer cancels fills and releases visible text. Only pins in
    `CellPreviews` may keep hidden text under a separate `uiCacheUnits` limit.
  - Large values fill Monaco a chunk a frame, in Cell Preview and in a document (`DocumentService.fill`).
    Reserve the gutter for the whole value's last line number (`lineNumbersMinChars`) before the chunks
    arrive: under Word Wrap a gutter that gains a digit makes Monaco wrap every line again in one task.
  - `GridView` works in drawn rows and columns for geometry, pools and scrolling, and meets the result's rows and columns
    at named seams (`selection`/`select`, `sourceRange`, a cell's lookup in `paintCell`, `targetOf`, `buttonColumn`, Open
    Value and Fit), each the identity in a table; saved state, marks and callbacks are always in result coordinates.
    Columns are placed through `ColumnAxis` (`grid/layout.ts`); tiles have a `TileShape` (`grid/tiles.ts`). A menu's row
    and column come from the grid (`gridTarget`, `grid/anchor.ts`); an ARIA index is read only where no `GridView` is
    registered. `tests/grid-view.test.ts` holds the seams.
  - **Transposed** is an orientation, not a stored result: `GridView`'s `transposed` option swaps rows and columns at
    every seam and nowhere else (`rotateSelection`, its own inverse; tiles 32 rows by 128 columns), so nothing outside
    the grid converts coordinates and nothing turns them twice. It draws the first `limits.transpose.maxRows` rows as
    columns through `UniformLayout` (`grid/uniform-layout.ts`: one shared width of at most 240 px plus at most 256 own
    widths, cleared by a new sort or filter, so streaming rebuilds nothing), with the columns as rows named in a frozen
    first column holding the sort buttons and funnels. Highlights tint drawn columns through pooled bands; a search match
    past the cap is reported (`onBeyondCap`), never scrolled to. Orientation, header column and transposed offsets and
    widths are per view in `GridViewState`; the option is fixed for a view's life. `ResultsService.setOrientation` is
    the only writer (`contributions/transpose.ts` calls it); `ResultGrid` reads `orientation()`, its `turned` store feeds
    `resultsGridTransposed` and the toolbar, and a grid's menu reads orientation from its target (`argsFor`), so Peek
    cards toggle too. Fit Column fits the target's row (`fitDrawn`). A result with hidden columns (comparison, toned live
    table) is never transposed (`transposedView` in `ResultsService.ts`, the one rule for grid, `orientation()`, Copy and
    Save), and only `turnableKinds` (by descriptor kind) offer it; the backend refuses a transposed Save of a diff.
    `results.transpose` answers `METHOD_NOT_FOUND` (`tests/results-transpose.test.ts`). `tests/grid-orientation.test.ts`,
    `tests/results-orientation.test.ts` and `tests/results-toolbar-transpose.test.ts` hold this.
  - A transposed grid copies and saves as drawn, storing nothing: the request says `transposed` (and the header column),
    parts stay in result coordinates (`transposedCopyPlan`), and `ResultTextWriter`'s column-major mode writes a line per
    column for the rows drawn, counting the rest in `capped` (docs/ipc.md, Copy and Save Results As).
  - A grid sizes its columns once, from the first rows it can read (a stopped view's are gone, so the next result's). Only a live list's grow
    after that, for wider values, and never shrink (`growColumns`). A list whose later rows are longer declares its longest texts
    (`widest`, by column, for `LiveGridPane` and `LocalGrid`), and a catalog list read again under one kept state is a `GrownGrid` (`grid/LocalGrid.tsx`),
    which a filter, in memory or by reading again (`part`), never widens or narrows.
    A column of long names before the one that matters declares the most its first width takes, which growing keeps to (`startMost`),
    and the room it leaves that one in a narrower grid.
  - Live tables show through `LiveGrid` (`src/renderer/src/live/`), which swaps each revision into its `GridView`; the
    row tone column (catalogue `role: 'tone'`, last) is hidden and left out of Copy and Save (`ResultJobs`).
  - **Local tables** show through `LocalGrid` (`grid/LocalGrid.tsx`): a small read-only table the renderer already holds (a
    Peek list, a Properties table), never a backend result. `GridView` reads any `GridSource` (the six read members of a
    `ResultHandle`); `LocalSource` (`grid/local-source.ts`) serves the table from memory, and a sort is a new source the
    grid swaps in. A new table object is a new grid, unless its owner keeps the view state (`state`) and the columns are the
    same: then it is swapped into the same view (a live chart's table re-sampled each tick), so a drag or resize under way goes on. `boundTable` (`src/shared/results/local-table.ts`) holds a table to `localTableLimits`. The table is
    built from the text shown, so a masked value copies and saves masked. Its menu and keys are Query Output's, as a grid
    with its own source (view `live`, `LiveOutput`); a `card` has no Save, and a `fit` page (a list in a scrolling column) is
    sized to its rows as a card is but keeps Save. A kept view state's selection is held to a new table's rows and columns. Its strip says what the bounds left out (rows
    past the first, columns past the first, cells cut). A copy formats a page at a time, stops past the clipboard's bound,
    and stops once a later copy of any grid begins or the page writes other text through main (`grid/copy-generation.ts`; a native copy, such as the editor's, does not stop it, as it does not stop a results copy job). A save is refused before its file is built when it could pass `saveBytes` in the format
    chosen (`localSaveBytes`), is formatted in main a page at a time, and never recreates a deleted folder (docs/ipc.md). `LocalGrid` disposes the view it
    mounts (GridShell leaves that to its owner). Loading, error and Retry stay the surface's own notes; an empty table says
    so in the surface's words (`empty`) over the header. `tests/local-grid.test.ts` and results-smoke's local grid step hold this.
    A read-only list of rows a user may want to copy is a `LocalGrid`. These stay as they are: editable grids (Table
    Designer, New Database, Restore, object dialog pages, Shortcut Mapping, Extended properties), trees (Object Explorer,
    the plan outline, View Dependencies, server files), listboxes whose rows are actions (Search Objects hits, pickers,
    Peek Dependencies), Messages (a log), fact lists (`<dl>`: Peek Properties, plan properties), the column profile's
    cards, and prose. Where such a list copies, it still formats through the TypeScript writer (`localTableCopyText`):
    the plan outline's Copy (its row with a header line per the copy setting) and plan properties' Copy and Copy Value
    (`plans/plan-copy.ts`). An editable grid copies its selected rows on the copy event (Ctrl+C, Edit › Copy) through
    `grid/row-copy.ts`: Table Designer, User Mapping and Securables (whose rows are virtualized) from their models, the others from the row as shown (`domCopyRows`, a cell's
    `data-copy` overriding its text), unless the copy is of selected text.
    Table and Database Properties' lists are `fit` pages (`PropertiesGrid`), and SSIS Properties' lists (`SsisList`) are
    `fit` pages too, each table memoized on the model so editing a draft keeps a grid's selection. Fitted grids in
    scrolling columns render at natural height (`maxRows={Infinity}`) so the outer column is the sole vertical scroller
    (zero scroll-within-a-scroll), while `GridView` (`outerScroll`) virtualizes painted rows against the nearest scrolling
    ancestor so capped lists keep bounded DOM pools.
- **Copy and Save** text is formatted only by `ResultTextWriter` and, for local tables, its TypeScript twin
  (`src/shared/results/text-writer.ts`, which the fake backend uses too), held byte for byte to the same goldens
  (`tests/fixtures/results-text/cases.json`: `TextChecks.cs`, `tests/results-text.test.ts`). A local table copies in the
  renderer and saves in main (`varia:results-save-local`, `ResultsJobHost.saveLocal`). Export paths come only from main's
  save dialog and never leave main except to the backend.
- **Operations busy state.** Whole-result operations (sort or filter building a view, profile, pivot, comparison) have
  one busy state, `ResultsService.operations` (`results/operations.ts`), read by every result control. A sort or filter
  blocks that grid's sorting, filtering, funnels and Save, and the query's Sort Text By. A blocked command
  pulses the operation without queuing work. Cancel (toolbar strip, Escape in the grid) keeps the previous view. Progress comes
  only from the backend's droppable `op.progress` EVENTs (`OperationProgress.cs`, relayed by main and the worker to the
  request's listener); the renderer's only timers are one-shot (shown after 300 ms, kept 500 ms, a notice for 8 s) plus
  the elapsed-time display clock. `OperationStrip` draws it with its live region, `GridShell` the bar, `GridView` the
  ring on the sort button (text by `nodeValue`). `tests/result-operations.test.ts` and `tests/results-service.test.ts`
  hold this.
- **Release, pins and leases.** Results are released on re-execute, tab close, Close Results, closing one result and
  backend loss, except pinned baselines (`BaselineBudget`, session id `baseline:<id>`), which outlive source re-execution
  and tab close by design and are released on `results.unpinBaseline`, `results.close`, `Unsent`/`Dropped` cleanup,
  workbench disposal, or backend loss/restart; jobs lease results. Every backend reader of stored pages (results.read, view pages, sort, filter, distinct
  values, profile, search, row identity, diff, pivot, Copy and Save, plan pairing) reads bytes only through
  `StoredPage.Body()` (`ResultSetBuffer.Body`) and pins its result while reading (`ResultSetBuffer.Pin`, a count beside
  the leases): a release ends reads at their next check but frees pages and budget only when the last pin and lease end.
  No pin outlasts the reading: whole-result operations run through `SqlService.UntilReleased`, which the release cancels
  (`ResultSetBuffer.Released`, `RESULT_RELEASED`), and results.read pins only to take or build a page, never across its
  wait for credit. Copy and Save lease, so a release never cuts them short. Nothing else touches `StoredPage.Stored`
  (`tests/result-page-access.test.ts`), and the .NET checks refuse reads of an unpinned, unleased set
  (`ResultSetBuffer.RequirePins`).
- **Page packing.** The store may keep a page packed (`PackedPage`: Zstandard level 2, one-page window, `PageCodec`),
  over the page's lengths form (each column's offsets as cell lengths) with typed columns (a column whose every cell is
  the exact text of one number, date, time or GUID shape kept as values in a frame of their own, `PageCodec.Typed.cs`);
  unpacking always returns the page as sealed, byte for byte.
  Packing is an internal switch (`ResultStore.Packing`), not a setting; the policy is `ResultPacker` (docs/ipc.md's
  "Result store and memory budget", measurements in docs/page-compression-findings.md).
  - Find filters: packing a page of 32 KiB or more also builds its n-gram filter (`PageFilter`), which lets Find pass the
    page over unread; it is charged with the packed page (at most an eighth of it, and the page with it still saves a
    tenth), dropped on unpack and never stored apart from it (docs/ipc.md's "Search in results").
  - When: stage 1 packs a complete result of 1 MiB or more hidden in every window for 5 s (`ResultVisibility`); stage 2
    a shown one idle for 30 s (no pin or lease begun or ended, not completed or shown again; `ResultSetBuffer.Activity`
    on `ResultStore.Clock`), the wait doubling per operation that unpacked it whole, up to `MaxBackoff` (3) times, 4 minutes at most. An
    operation's unpack clears the packed mark and counts as a use.
  - At seal: once a query's own set holds 1 MiB (`ResultPacker.FloorBytes`), each page is packed as it seals, the
    earlier pages with the one that crosses it, on a thread-pool worker (one a set, never the reading thread or the workers' gate;
    `ResultStore.PackAtSeal`, `ResultSetBuffer.PackSealed`; a failure drops the queue and leaves the pages raw), so a result larger than its query's half raw is not truncated
    while it waits for the policy. Never a live table or a derived set; never while a pin or lease is held (the page stays
    queued and the hold's end restarts the worker); a release, or a complete result an operation unpacked whole, drops
    what is queued. Only the service running the policy turns it on (`packHidden`).
  - The policy never packs a live table, a result still storing rows, or one pinned or leased (`ResultSetBuffer.Pack`,
    page by page; a page saving under a tenth stays raw). An open view (a sorted or filtered grid) does not prevent packing, nor does an open
    distinct snapshot: their sorts and screens read the packed pages, and a view never unpacks a result whole
    (`node.packedSort.budgetGrowthMb`, `node.viewTile.packedP99Ms`).
  - Idle packing (both stages) runs on its own thread, not the workers' gate: it compresses at the lowest priority (honoured on Windows) and takes locks or
    allocates only at normal priority, so a starved packer never holds a lock a read or query waits on. It wakes only on
    a deadline, a completed result of 1 MiB or more, a visibility change, the end of a pin or lease that stopped it or
    of an operation that unpacked it (signalled through `ResultStore.Settled`), never on a poll, and stops between pages when the result is shown (stage 1), touched (stage 2),
    held, released or the service disposed.
  - Charges: a packed page costs its packed length plus `PageOverhead` plus its sidecar; the saving returns to the budgets
    at once and counts toward `CollectNow`'s next collection, never a compacting one.
  - Packing for room: a query row its own half or the global budget refuses (never a live table's or derived set's)
    waits outside every lock (`TryCommitRow`'s `mayWait`, `ResultStore.CanMakeRoom`, `WaitForRoomAsync`,
    `SqlService.WaitAndCommitAsync`; bounded by `RoomWaitMs`, `SqlService.MaxRoomWaits` and `MaxRoomWaitMs`; rows committed before the waiting row
    are sealed only once it ends) while the
    policy packs at normal priority on the workers' gate the complete, unheld results of 1 MiB or more that could make
    room, never one an operation unpacked and still uses
    (`ForRoom`, `MakeRoom`, `PackForRoom`; any query's for the global budget,
    only its own for its own half; hidden first, then largest, until `StillWaited` is false), then commits the row again.
    The query's own pages queued for packing at seal make room too unless a lease holds them
    (`QueryBudget.SealCanPack`; a pin ends with its read, Find or profile and its end restarts the worker, within the
    wait's bounds): the row waits for them as for
    the policy. With nothing to pack the row is refused at once. A stop is never undone: stored rows are
    a prefix of rows read.
  - Reads: a packed page unpacks into a six-page per-result cache (`CachePages`) only while the budget has spare room
    (`TryReserveSpare`), else for that read alone. A view read unpacks its base pages 64 at a time on the workers
    (`BodiesTogether`, reserved working memory, one at a time when refused) into rooms rented from the store's pool.
  - Room pool (`RoomPool`, `ResultStore.Rooms`): view reads and `PageRooms` rent their rooms from it and give them back
    once nothing reads them (a grid's view read before it hands over a page, Copy and Save through a view when they drop
    the group; `PageRooms` at its end, only rooms their readers gave back), so reading again allocates no large arrays. A
    rented room is at least the page's length (read its first `StoredPage.Length` bytes; the shortest idle room that fits,
    so it may be longer) and its reader is charged the page's length. Idle rooms are uncharged, capped at `RoomPool.IdleBytes`
    (a tile's 64 rooms and one a worker), never kept twice or past `LargestRoom`, and let go after `IdleMs` without a
    rental (the memory timer's `Trim`).
  - Fused reads leave the result packed. Sort, filter, profile and pivot use `ViewSorter.PageSource` and `PageRooms`;
    distinct lists, row identities, diffs and search use `PageRooms.Over` with a `RoomReader` per worker. Each reader
    unpacks the page it reads into a room (one page of the largest packed length, working memory reserved when made,
    returned at the end; `ResultSetBuffer.Read`, never the cache). Rooms are worker state (`WorkerGate` disposes an
    `IDisposable` state) and ask the memory load once per `WorkCheckBytes`. A refusal answers `TOO_LARGE` with the
    operation's sentence and nothing held, except: a profile retries on one thread; a pivot's output (`RowAccess.Hold`) unpacks in place. A key that reads cells (`Key.ReadsCells`) has its column extracted once after the key is built
    (`PageSource.Extract`), so no comparison unpacks a page; refused, the result is unpacked in place
    (`PageSource.Rehydrate`), and only if that is refused does it answer `TOO_LARGE`. Sampled reads use `ForRows`; a
    pivot's in-order pass (`InOrder`) and a diff's writer (`PageAhead`, spare budget only, returned at `HasSpare`'s
    eighth) unpack ahead in two batches of rooms. A diff keeps `ResultDiffer.LeftSlots`/`RightSlots` and past
    `UnpacksPerPage` (counted by `ResultDiffer.Local`) unpacks the first result in place (`TryUnpackAll`). A distinct
    snapshot keeps pages, not bytes (`KeptPages`), reading in row order through one `ReadRoom`. A search through a far
    (sorted) view (`ResultSearcher.Local`) reads in page order instead, each row placed at its view position through the
    view's inverse, and keeps per run only the rows the answer may take (`ResultSearcher.ByPages`); it never unpacks.
  - A transposed Copy or Save holds the pages its rows lie on (`BodiesTogether`, `TOO_LARGE` when refused); a plain one
    reads through one `ReadRoom` (refused, through the accessor and cache). A scattered sorted-view Copy or Save over a
    packed result (`ViewPages.IsScattered`) tries `TryUnpackAll` when the selection is large enough and the budget
    permits, and otherwise falls back to a bounded-memory block-reordered base-page gather (`ViewPages.BlockGather`,
    up to 16 MiB reserved working memory stepping down to 1 MiB, unpacking each touched base page once per block through
    one `ReadRoom` and emitting rows in exact view order).
  - The Memory panel's state is `partial` while some pages are packed and no whole pass has ended since the last unpack
    (`ResultSetBuffer.Memory`'s `Whole`); `ResultStore.PackingSnapshot` feeds `results.memory`, so its figures are the
    budget's. The checks' stores leave packing off unless a check turns it on (`SqlService`'s `packHidden`).
- **Runs, groups and slots.** A run's results are groups (`TabResults.groups`): each original result owns its Table
  slot and at most one Pivot slot; a comparison is its own slot with frozen references to its inputs
  (`TabResults.comparisons`). `sets` is the one flat list in drawn order (a group's Table, its Pivot, the next group,
  comparisons last). `ResultsService.addSet` is the only way a derived result joins a run: a pivot comes only from a
  group's Table of rows (the backend's `results.pivot` refuses anything but `rows`) and replaces the group's Pivot in
  place (`replaceSet`: same entry key, next `revision`, new provenance in `ResultSlot.pivot`, then the old one is
  released, never earlier); a bare run (Peek's, `begin`'s `bare`) takes neither pivot nor diff. A slot's identity is its
  entry key; add no second key for a view, and Transposed is not a view. The pivot builder belongs to one group and
  follows the focused grid (`ResultsService.focusEntry`, `PivotService`); no source picker. Commands tell grids apart by
  `pivotGroup`, `slotOf` and `groupOf`, and Peek grids by their target's `bare` (`outputGridBare`).
- **Pivot follow.** A Pivot follows its Table's filters only through `PivotService.followGroup`, checked in a microtask
  after a results publish, a layout change (`PivotFollowHost`) or a build's end, never on a timer, over the published run
  only (it waits while the grid shows an unpublished view). It rebuilds through Update's path and never again over the
  filters it last built over (`tried`, the last set only; filters whose build it gave up itself may be tried again), so
  failures, refusals and cancels never loop. For each query, `pivotFollowHost` checks
  `output.onScreen(tabId, 'results')` even when its stack has no mounted grids.
  Automatic jobs recheck visibility before reading the source and before replacing the Pivot. Hidden Pivots drop
  queued and running work and may retry on reveal. Explicit builds continue. A `followed` rebuild never switches
  the output pane. `pivotShown` also checks the run, layout and collapsed entries, so every collapse change goes
  through `ResultsService.setCollapsed`, never `TabViewState.collapsed` directly. The threshold is `pivotFollow`.
- **Comparisons** read two group Tables of rows only (`comparableTable` in `CompareService`; the backend's `DiffAsync`
  refuses others). The Compare popover's pairing (`results/compare-pairing.ts`) copies `ResultDiffer.Pairs`, pinned by
  `tests/fixtures/compare-pairing/cases.json`, read by `DiffChecks.cs` and `tests/compare-pairing.test.ts`: change both
  and add a case. Names compare through one table, `src/shared/ordinal-casing.ts`, in the backend (`OrdinalNames`), the
  renderer and the fake backend, never ICU casing (its Unicode version differs by platform); `DiffChecks.OrdinalCasing`
  checks it against the runtime. All three pair by looking columns up under the name's key (`nameKey`,
  `OrdinalNames.KeyOf`) and wire, never by scanning the other side per column, so results of thousands of columns pair in
  linear time. Pivots and comparisons share the workbench's `DerivedJobs` (four at once, busy refusals
  retried), count each other's in-flight results against a run's 1,000 (`adding`; a change of a comparison is not
  counted). A run has one comparison per ordered pair (`pairId`, without Exact text); asked again with other options while
  its first run is in flight, the first run is given up. Its options (layout, Exact text, match, rows) are its state: a
  change goes only through `CompareService.replace`, which asks `results.diff` with `replaces` and shows the answer through
  `ResultsService.replaceComparison` (same entry key and number, widths carried by column name, old result released
  after), one change in flight per comparison (a newer one aborts it). Highlights carry by entry identity
  (`HighlightsService.carry`). Changes are refused while an input is closed (`closedReason`, the `comparisonInputsOpen`
  key). Source links come from frozen `ResultSlot.sources` and go only to an entry whose set key is still the one
  compared; otherwise they read closed.
  Moving between differences (`CompareService.navigate`, `goToPossibleMatch`) asks `results.diffSeek` in the grid's own
  view and steps between one row's units itself, from the tone `GridView` has read (`grid/diff-navigation.ts`); the
  grid lands and selects (`GridView.landDiff`), and reports its active row's tone (`onDiffRow`) for the
  `comparisonRowHasPartner` key. Moves run one after another (a few queue), each waiting for the row it starts on to have its
  tone (`GridView.toneWhenRead`), so a quick repeat steps within the row the last one landed on. The overview strip (`grid/overview.ts`) draws the
  answer's `overview` and shows only while the grid shows the stored rows in their order; nothing polls.
- **Dropping a result.** Every way a result leaves its run goes through `ResultsService.drop`: closing one view
  (`removeEntry`, caption or tab close buttons, Close Result on an ended run; a Table closes its group and Pivot), Close
  Results, a new run, the tab closing. It aborts the entry's sort or filter build, forgets held views, sort, distinct
  snapshots, grid controller and state and stack state, cancels a copy (an accepted save finishes under its lease), and
  releases stored results in one request after any retained-plan copy has read them. Add new per-entry state there, not
  in a caller. Followers give up work on a vanished entry (`PivotService` and `CompareService` abort, search re-searches
  only changed grids, highlights unbind), and `addSet` releases a derived result whose source has gone. A comparison
  outlives a closed input; a Pivot does not outlive its Table. Closing never changes the run's status, summary or row
  total (the query's own rows); closing the last entry sets `TabResults.emptied`, which keeps the Results view
  (`hasResultsView`, `output-view.ts`). A re-run holds the views its tab showed (`TabResults.heldViews`) until it ends, so
  the toolbar never unmounts at Execute, and its grids start at the widths and row count `drop` kept (`keepWidths`).
  Focus on a tool that the wait disables moves to More results tools at once (`useDisabledFocus`); when the run ends
  without a set, focus in the held tab or toolbar moves to the selected output tab (`useFocusLost`).
  `hasResults` (`ResultsService.context`) holds while the run keeps a set or a
  captured plan (Close Results stays); `hasResultSets` (`ResultsService.resultSets`) only while a grid shows a set (rows, a Pivot, a
  plan set or a comparison), and gates Find, Find Next/Previous and Save Results As.
- **Entry keys.** A result is an entry of its run, named everywhere by the opaque `EntryKey` `ResultsService` mints (the
  grid's `data-result-entry`), never by position: sorts, held views, grid state, stack weights, collapse, focus, search
  marks, highlights, panels, commands and menu targets follow the key. Grid and toolbar actions carry the query ID,
  entry key, generation and result ID. Grid menus also capture the handle drawing the rows. `contributions/output-target.ts`
  checks these against the current run before dispatch. Copy rechecks the handle, view and clipboard generation before
  reporting progress or announcing an outcome. Names come from the entry's number
  (`entryName`). List order is read only where order is the meaning: stack layout, Compare with Previous Result, search
  order.

## Live data

- **Subscriptions.** Periodic data (Activity Monitor, SSIS monitoring, Object Explorer status) flows only through the
  results port's `live.subscribe` and `live.update`: the backend schedules, the renderer never polls with timers, and at
  most one live EVENT per subscription is unacknowledged (`creditedEvents`; main counts it against stream credit). The
  results worker relays live events undecoded and grants bytes back only once the page applied the event and called
  the stream's `ack` (`ResultClient.live`), never more than the stream's events took. Job progress EVENTs (`results.export`, `actions.execute`, `explorer.index`)
  are droppable, per-request and not periodic data.
- **Catalogue and probes.** Sources and probes live only in `src/shared/live/catalog.ts` (regenerates `docs/live.md` and
  the embedded `Live/live-catalog.json`). Writes are never probes. Test-only sources (`debug.synthetic`) pass only main's
  test schemas (unpackaged smoke runs) and a backend with test hooks. Probe SQL is constant text per probe and band in
  `Live/LiveSql.cs`, or for Activity Monitor `Activity/ActivitySql.cs` run statement by statement through
  `ActivityReader` (a statement the login may not run fails alone). Each offline lint refuses metadata built-ins,
  temporary tables, writes, DDL, transactions, waits, dynamic SQL and TOP without ORDER BY. The only metadata exception in
  `LiveSql.Lint` permits `HAS_DBACCESS` in the exact SSISDB probe `UncommittedPrologue + CatalogAccess`. It also allows,
  after the prologue, only the statement kinds SELECT, WITH, DECLARE and IF/ELSE/BEGIN … END, and no number holding a
  letter but a hex literal (T-SQL reads `1DELETE` as 1 and DELETE, where a regex word boundary sees one word). It
  refuses a code or name character outside printable ASCII (SQL Server reads U+200B as whitespace, which .NET's `\s`
  does not), a four-part (linked-server) name, a locking or isolation table hint, MAXRECURSION, QUERYTRACEON and
  MIN_GRANT_PERCENT, functions that read the server's files, log or every page (`fn_xe_file_target_read_file`,
  `fn_dump_dblog`, `dm_db_index_physical_stats` and kin; a file path can be a UNC share on another host), and system
  functions that do a refused thing inside (`dm_exec_describe_first_result_set` compiles SQL from a literal,
  `fn_my_permissions` resolves names, `CERTPRIVATEKEY` reads a secret). Its name checks read bracketed and quoted names
  unwrapped (`l.[password_hash]` is still `password_hash`). Live Plan's `query.plan.operators`
  probe (source `query.plan`, run by `Plans/LivePlanSampler.cs` on the server pool) takes its SQL from
  `Plans/LivePlanSql.cs`: one text per permission scope (Azure SQL Database, SQL Server 2022 and later, older versions and
  Managed Instance), each with `LiveSql.UncommittedPrologue` and its permission check in the same batch, held to `LiveSql`'s
  lint except that `DB_NAME()` may appear once, in Azure's permission check. Probes run on their scope's
  own pool (" - Activity Monitor" for server DMVs, " - Integration Services" in the catalog's database) with its prologue
  (READ UNCOMMITTED, or READ COMMITTED for an SSISDB with RCSI; LOCK_TIMEOUT 1000, DEADLOCK_PRIORITY LOW), under the live
  gates and one budget per probe (shared by an `ActivityReader` probe's statements); failures are values that back off.
  The out-of-band open-transaction observer (`Plans/TxnObserverSql.cs`, run by `SqlService.TransactionObserver.cs`) mirrors `LivePlanSql`'s three permission scopes and `LiveSql` lint to query `sys.dm_exec_sessions`, `sys.dm_exec_connections`, and `sys.dm_tran_active_transactions` on a separate short-timeout pooled connection by `(@spid, @client)`.
- **Execution plan memory.** `PlanPreparationCache` limits concurrent assembly independently of XML reads.
  Its `MountedPlans` registry charges models held by the viewer even after cache eviction and reserves
  both sides of Compare together. A paused viewer retains navigation state and releases the graph.
  See [Execution plan limits](execution-plans.md#limits).
- **Live visibility.** Report the selected view, including group maximization and a child window's visibility.
  Let `LiveService` apply main-window hiding and the SSIS workspace throttle separately. A main-window plan
  selected behind SSIS still samples at the background interval, but its snapshot counts as off screen
  for eviction. Estimates replace the live view in the query's output. Plan History is a separate
  main-window document. Its service owns the frozen XML, parse scopes, navigation, pause state and
  failures. Hidden comparisons release their models and worker. Returning can rejoin submitted parses until
  the comparison ends or the inputs change. Closing the document leaves retained snapshots intact.
- **Views.** Views open live data only through `LiveService` (`src/renderer/src/live/`), which pauses hidden views, ends
  dormant ones and follows Reconnect; badges and summaries read `LiveService.peek` and never subscribe. Charts draw only
  through `ChartView` (`live/ChartView.ts`): a canvas from the probe's ring, at most one draw a frame and none off screen
  or hidden, at most two vertices a pixel column, colours only from the theme (`charts.*` and `chartSurfaces` in
  `src/shared/theme/charts.ts`) or system colours under forced colours. The SSIS run history (`ssis/RunHistory.tsx`) is
  not a live view and stays plain DOM: it draws a page's one read, polls nothing, and each bar is a focusable button that
  opens its run. Object Explorer status chips are `background` views (`ExplorerStatusService`, isolated by exact target, handle and generation, owned by the pane, sampling in
  master): at most 16 a window, in slots no other view wants (or lent by hidden, paused views), given up to views the user
  opens when slots run out or the backend refuses them `BUSY`; they never reload the tree. A view that waits or reads
  slower than asked says so (Object Explorer's footer, the live pill); none goes quiet without a word.

## SQL the backend runs

Every path: constant text, values as parameters, names only through server-side `QUOTENAME`, checked by its offline
lint, on its own pool or connection with a fixed prologue (the actual-plan collector has none, below). Never log names, SQL, values or messages.
The background reads' prologues and shared texts start with `OwnSql.Marker`, a constant comment by which Recent Expensive
Queries tells Varia's own statements; a new one starts with it too, and so does the text it passes to `sp_executesql`
(`OwnSql.Mark`). What the user asks to run (query tabs, object actions, Kill Process, scripts) never carries it.
- **Database switching (`DatabaseSwitch.UseAsync`, sole exception).** Microsoft.Data.SqlClient's `ChangeDatabaseAsync` delegates synchronously to `ChangeDatabase` (ignoring cancellation and hanging indefinitely when `ConnectTimeout` is 0), T-SQL `USE` cannot be parameterized, `EXEC(N'USE ' + QUOTENAME(@db))` does not persist database context after `EXEC` returns, and a session with `SET NOEXEC`/`PARSEONLY`/`SHOWPLAN` cannot run a pre-query `SELECT QUOTENAME(@db)`. Every SQL Server database switch therefore goes exclusively through `DatabaseSwitch.UseAsync` (`backend/Varia.Backend/DatabaseSwitch.cs`), which validates a non-blank, NUL-free `<= 128`-character `sysname`, bracket-escapes `]` to `]]` in `USE [...];`, attaches `SqlService.Attention`, and enforces a bounded 30-second fallback timeout when `ConnectTimeout == 0`. `tests/database-switch-lint.test.ts` forbids `ChangeDatabase`/`ChangeDatabaseAsync` everywhere in the backend and forbids client-constructed `USE [` SQL outside `DatabaseSwitch.cs`.
Metadata built-ins stay out of every read: they ignore READ UNCOMMITTED, so behind another session's uncommitted DDL they
wait out LOCK_TIMEOUT and fail with 1222, and `HAS_PERMS_BY_NAME` waits and then answers 0 without an error. The lints
check names as SQL Server resolves them (`CatalogSql.Uses` and `SecretUses`: bracketed or quoted names unwrapped, comments
and spaces before a parenthesis ignored, nothing outside printable ASCII), and a lint with a word list of writes also
refuses a word glued to a number (`CatalogSql.GluedNumbers`; T-SQL reads `1DELETE` as `1` and `DELETE`).

- **Object Explorer.** Structure lives only in `src/shared/explorer/catalog.ts` (folders, kinds, icons, filters,
  version gates, kinds with live status chips, whose words are in `status.ts`; regenerates `docs/object-explorer.md` and
  the embedded `Explorer/explorer-catalog.json`). SQL is constant per query, band and filter shape; no metadata
  built-ins; `READ UNCOMMITTED` and `LOCK_TIMEOUT 5000` on the explorer pool. The `CatalogSql` lint renders and checks
  every variant.
- **Peek definitions** are never cut. Text comes in pages of `peekLimits.definitionPageChars` UTF-16 code units, far
  under the 16 MiB response bound: `explorer.peek` carries the first page with the facts; a longer text
  (`definitionLength`, `definitionStamp` = `modify_date`) is read a page at a time with `explorer.peekDefinition`
  (constant `PeekSql.DefinitionPage`, `SUBSTRING` from `@offset` under a binary collation), each requested once the last
  is in, joined in the renderer (`PeekReads`). A page never ends inside a surrogate pair. A length or stamp that differs
  from the first page's means the module changed, and the part says so. Closing, replacing or refreshing cancels the
  page being read. The one bound is `peekLimits.definitionMaxChars` (2^27 code units, a renderer memory bound): a longer
  text is not read, never shown in part. Search Objects' details pane reads pages only up to its `shownChars`.
- **Peek lists** (`peekLists` in `src/shared/explorer/peek.ts`) come with the facts in `explorer.peek`'s batch, each
  `TOP (@take)` in a fixed order, and show through `PeekListGrid` (card or page preset). Columns' and Parameters'
  Definition is composed in C# (`PeekSql.ColumnRow`, `ParameterRow`) from names the batch quotes with `QUOTENAME`, since
  catalogue SQL holds no literals; a T-SQL parameter's default comes from its module's header (`ModuleHeader`), matched by its declared catalog spelling.
- **View Dependencies** (`src/shared/explorer/dependencies.ts`, `DependenciesService`, `dependency-tree.ts`) has no SQL
  of its own: a level is `explorer.dependencies`, Peek's lookup and one of the Dependencies tab's two listings
  (`PeekSql.Level`, joined by `PeekSql.Dependencies`), on Peek's slot and budget. A level is read only on expand, at most
  `dependencyLimits.perLevel` objects (`dependencyLevel`, mirrored in C#), the tree at most `dependencyLimits.nodes` and
  `.depth`, each cut marked. A node already above on its branch is a cycle leaf; another database's or a linked server's
  object is a leaf; neither is read. Closing the dialog or changing its choice cancels running reads (`explorerCancel`)
  and drops their answers.
- **Search Objects' index** (`backend/Varia.Backend/Search/`, docs/object-search.md) is held in backend memory, one per
  connection, dropped on disconnect; each read it holds is also saved to disk by the `IndexStore` (the end of this
  bullet), which a connection's first build reads back (a SQL Server database only once its fingerprint matches). Limits are `objectSearchLimits` (`src/shared/explorer/search.ts`, mirrored in C#,
  `tests/object-search.test.ts`); everything it holds (an `ObjectTable` per database with its editor metadata, `ObjectDetails`, and the lookup arrays the
  editor's in-process `IndexLookup` builds on first use, names, definitions, by
  `IndexMemory`'s estimates) is under one budget for all connections (`IndexBudget`; `objectExplorer.search.memoryLimitMiB`, 512–16,384 MiB, 512 MiB by default,
  sent immediately by main via `IndexMemoryLimit` / `explorer.index.setMemoryLimit` at backend start and on every change, and carried by `explorer.index`), with build admission coordinated by `IndexBuildCoordinator` (`IndexShares`: build allowance `min(limit / 4, 256 MiB)` minus 16 MiB pending-details hold-back, interactive reserve `min(32 MiB, limit / 8)`, cold-scan scratch `min(16 MiB, limit / 16)`, reader share lending, largest-reader outgrowing, one service-wide read-alone slot with reserved write-queue encoding scratch held until write completion, write-queue cap `(allowance − 16 MiB) / 2` shared with bounded 100-dataset BigQuery `pendingPass2` and batched pass-1 flushes via `IndexStore.SaveBatch`, cut-unit `NeededBytes` due-mark gating, `BigQueryBulkDataset` row charging, zero-copy listing saves, `IndexStore.LoadListing` + `SqlListingView` direct sorted merge before cold loads, and flat `DatabaseReader.Seed` CSR/id arrays), with names and definitions
  held once in a reference-counted `StringPool` (long definitions as zstd `PackedText` frames, equal by content). With saving on, memory works as a hot cache over the SQLite store (object names up to half the limit; columns, details, definitions and listings load on demand and evict strict-LRU, immediately when the limit is lowered, with `SqlService.ReportIndexMemory` walking and publishing shrinks immediately and `IndexMemoryDetail` reporting stubs, hot listings, leased evicted tiers, active scratch, pending writes, and SQLite's ~9 MiB pinned caches outside the budget); when store-less (saving off or no key store), definitions leave a quarter of the limit to names, and every BigQuery charge must leave a floor above that reserve free (`ObjectIndexLimits.BigQuery*FloorBytes`: discovered details, then billing and starred details, then names), so BigQuery always leaves SQL Server's definitions room (at least an eighth of the limit) in either build order (a new BigQuery charge path must take a floor). A BigQuery dataset that holds details is never swapped for a read without them: pass 1 carries its earlier details by name (a date-sharded group by its prefix) until pass 2 has read them again, the replaced read's share pays names and details apart, and `Hold` sends objects back to what was held of them (new ones, then those that grew, then the rest), or leaves the dataset as it was, rather than drop what it held. Definitions left out for memory are counted apart (`LeftOut`) and reported in the status. A rebuild takes its predecessor's share as credit only through `ConnectionIndex.GetAndPin` (`PinServer`, `PinAgent`), under the index's gate, and unpins it however the rebuild ends: a predecessor dropped meanwhile holds its share back for the rebuild, so its credit is not forced past the limit. Only two rebuilds credited from one predecessor can still force the second one's credit, which `IndexBudget.CreditForced` counts (the checks keep it 0 for one rebuild at a time). A read that was never held gives no credit: a reload's reader takes the loaded read's charge over as its own (`DatabaseReader.Adopt`). It reads on its own pool (" - Object Search", the explorer's prologue)
  from `ObjectSearchSql`'s constant batch, run per database only through `QUOTENAME(@db).sys.sp_executesql` (linted by
  `CatalogSql.Lint`), and server objects from `ObjectSearchSql.Server`. It indexes every kind Object Explorer lists but
  the SSIS Catalog's, Microsoft-shipped objects included; the resource database's are read once per build and shared by
  fingerprint in `ResourceCatalog`. Object Explorer's search box and the Search Objects tab are one search
  (`SearchPanel`, `ObjectSearchService`), and the header's Search (Ctrl+Q) lists objects only from it (`quickSearch`);
  the tree has no filter of loaded rows. Regex runs only `NonBacktracking` with a match timeout; an unreadable database is
  a skipped value. Never log names, definitions or search text. A BigQuery connection's index (`ObjectSearchService.BigQuery`,
  `BigQueryIndex.cs`) is the same per-connection index and budget, one read per dataset (`DatabaseIndex.Dataset`), built
  from free REST metadata calls (`IBigQueryIndexSource`, through the per-principal limiter); DDL marks datasets stale for
  the next `stale` build (`MarkStale`). Its only jobs are the opt-in billed bulk path (`BigQueryBulk.cs`,
  `BigQueryService.Bulk.cs`): a full build's `bulk` locations exist only after `bigquery.indexEstimate` and the renderer's
  cost prompts, and the rows must fill the same entries pass 2 would (`BigQueryIndexChecks.Bulk`).
  `ObjectTable.Builder.Build` lays every table out by tier ([Index layout](object-search.md#index-layout)): the Names
  entries first and the texts in their tiers' ranges, so whatever a reader keeps by entry or by name text id (an entry's, a type's, a fact's) before `Build`
  follows `BuiltAt` and `BuiltText` (BigQuery's facts, descriptions and shards do), a text both lower tiers name takes a pool
  reference for each slot, and `IndexTiers.Problem` is the check. Each provider's kinds stay within 64 (`IndexTiers.MaskBits`).
  `IndexUnitCodec` (its doc comment is the layout; `IndexFileUnit`'s accounting and `IndexFileLimits` are shared with it)
  encodes one unit of the index (a `DatabaseIndex`, or the shared resource set) into the store's sections and blocks
  (Names, Listing, Children's two ranges, Definitions as stored `PackedText` frames) and decodes it back; only the
  `IndexStore` calls it. BigQuery's `BigQueryFactSlot` keeps `sizeof(BigQueryFactSlot) == 64` (using a `ushort` flags
  field whose high byte carries flags such as `RequirePartitionFilter`); when any entry sets a high-byte fact flag,
  `IndexUnitCodec` sets `IndexUnitSummary.Flag.FactExtraFlags` and writes a trailing 1-byte-per-entry high-flags array
  immediately after the 61-byte fact slots (preserving legacy 61-byte units unchanged), and all three cold stub readers in
  `ColdStubNames.cs` (`InSlotStubNames.Parse`, `StubNamesStreamer`, `StubNamesScanFilter`) skip
  `namesCount * (FactExtraFlags ? 62 : 61)` bytes. Its rules: a stored block is untrusted, so every length is
  checked against `IndexFileLimits`, whatever a load keeps is charged to the budget before there is anywhere to keep it
  (what it does not charge is bounded by those limits alone), and every reference a search or a lookup follows is checked
  before a table exists (in clear text nothing else vouches for the content); a load takes texts from the `StringPool` and
  charges as the reader that made the unit charges (a new field must be charged the same way, BigQuery's under its
  floors; a BigQuery replacement holds the replaced share whole rather than in the read's two parts, since it charges by
  section rather than by entry, so it fits wherever the read fits); the writer refuses whatever the loader would; every
  failure is an `IndexFileProblem` value with everything taken given back; it logs nothing. `IndexFile` and its goldens
  remain only for the helpers the codec's checks share.
  The `IndexStore` (`IndexStore.cs`, `IndexStoreNames.cs`, `IndexStoreKeys.cs`, over `IndexDbHost`; the security
  boundary's bullet has the key, the folder and what may be deleted) is that one database, configured only by main's
  `explorer.indexStore.configure`. A save encodes, writes its blocks under a new generation from the counter in short
  `Blocks` items, then swaps the row in one statement guarded by `generation IS @expected`, and deletes the old
  generation's blocks later in batches; the in-memory epoch fences every item, so a Clear, key reset or mode change
  (which replace the file) abandons writes in flight. One coordinator slot per unit decides what a save may replace
  (its number against the slot's listing, `applied`, last mark and `droppedAt`; a refused save still moves the slot),
  and a save past the disk limit is refused with a hint row. Its rules:
  a connection's index tells its `Sink` of every read it holds and of every unit its source no longer has, under the
  index's own gate, so the store hears of a unit's reads in order: a read reaches the index only through
  `ConnectionIndex.Put`, `PutServer`, `PutAgent` or `PutResource`, and a drop says whether the source lost the unit
  (`Keep`, `KeepWhere(gone: true)`, which delete its row) or it only left what this connection indexes. Whose files a
  connection's are is its `IndexStoreScope`, made only from what the connection established about itself (the server's
  own name and the account's SID or Entra ids, with the connection's database where the catalog is one database's view;
  BigQuery's verified principal alone); a connection without one saves nothing. A read that failed part way, a read its
  builder marks (`SaveWhenHeld`: a BigQuery dataset DDL marked stale while it was being read) and a read the store itself
  loaded are not saved when held (a loaded read is saved only when announced, below); a read without children or without
  definitions is saved as such in its header; DDL that marks a
  BigQuery dataset stale replaces its row with a mark and, by the principal's own marks in the store (`IndexStore.MarkStale`,
  `DatabaseIndex.StaleSeen`), keeps every connection of the principal from saving a read begun before it. One thread
  writes, one unit at a time, below normal priority, one queue entry per unit, so a save never delays a build, a search or
  a disconnect (a shared set already saved is marked used by that thread too); a read its index drops, or a shared set its last
  connection releases (`IndexStore.ReleasedResource`), is withdrawn from the queue (`IndexStore.Released`), so the queue never holds memory the index budget has given back; a stop cancels the write, which
  the swap makes all or nothing. When a configuration starts the store saving (the first one, a new key, saving
  turned on again) or opens a file later (the lock taken after a wait, a damaged file's replacement),
  `IndexStore.Opened` has `ObjectSearchService.SaveHeld` announce what every index holds, so a read held before main
  configured the store is not lost until its next build. An announce (`IndexStoreSink.Announced`) also saves a read the
  store loaded, since the file it came from may be the one just replaced, so the new file gets back what the old one held;
  it changes nothing else: a read that failed part way or that its builder marks is still not saved, and the coordinator
  still refuses a read begun before a drop or mark. A Clear bumps the epoch, replaces the store file, drops units that had cold parts or were past the names cap while keeping and re-announcing fully hot units (Listing excluded) once when saving is on, and then publishes `explorer.index.changed` (`invalidated`) via `IndexChangedNotifier` (main validates in `onGlobalEvent`, gates on backend generation, and forwards on `varia:index-changed`, outside the results port and memory keep-latest replay) so the renderer clears completion/jump caches and rebuilds each connected source that had an index. What a builder will later compare with its source goes in
  `DatabaseIndex.Sync` (BigQuery's `BigQuerySync`; SQL Server's `SqlSync`, its fingerprint, empty when none was taken), which a listing
  of saved units reads from the sealed header rows alone. A SQL Server read keeps its fingerprint only when `HoldVerifiedAsync`'s
  post-read check matches: `ObjectSearchSql.Verify` counts with the batch's own `FROM` and `WHERE` (shared helpers, held
  by the lint), against the raw rows `DatabaseReader.Counts` saw before any filtering and its objects' summed hashes
  (`ObjectSums`). Any change to what the batch reads raises `SqlSync.Version` (`BatchShape` pins it). The index's
  `SearchPool` sessions are closed when they return past 15 minutes, since a session's Windows or Entra groups are fixed at sign-in, and a full build (on connect,
  Rebuild Search Index) and an explicit refresh clear them before they read, as does a check that finds a permissions
  change, once per check (`IObjectSearchHost.ClearSearchPools`). A BigQuery connection's first full build loads its principal's saved units
  (`ObjectSearchService.LoadSaved`) before any call, each through `IndexStore.Load` (charged as a read, under BigQuery's
  floors) and held only while `IndexStore.Settled` and the connection's own marks say nothing made it stale (no queued
  save or deletion of it, no DDL mark since it was listed); its listings then compare with each unit's facts and the
  sync's listing digest, and a dataset found unchanged keeps the loaded read and is only marked used
  (`ObjectSearchService.Unchanged`), never written again. Every load failure is a value that leaves the dataset to the
  usual read. The store treats disk space as a use-driven cache (`IndexStore.SweepPass`): search hits (`IndexSearch`),
  lookups (`IndexLookup`, `BigQueryLookup`), and loads batch `unit_use` upserts at most every 30 s and flush on
  shutdown; `ConnectionIndex` tracks held units in `IndexStore` so sweeps join held ids through `temp.sweep_held` (never
  SQL parameters), removing 30-day unheld rows with their `unit_use` rows, then pushing out unheld LRU and 10-minute-idle
  held units to hint rows under write turns (updating slots only after commit, under the lock that gives the turns back),
  with admission and the sweep sharing one test (`IndexStore.Fits`) over payload and
  `(page_count - freelist_count) * page_size` and admission deleting blocks already pending before it sweeps or refuses,
  running `PRAGMA incremental_vacuum(128)` on the background lane and idle
  `PRAGMA wal_checkpoint(TRUNCATE)` once freelist pages drain, and tracking `too_large` / `names_too_large` flags so
  `FreshnessLocked` counts flagged units as unverified and `DueOnUseLocked` skips them until `ForceSave` (`Ctrl+Shift+R`,
  Object Explorer's Refresh, or a DDL mark's one read; on BigQuery the request's `refresh`) or a clearing path runs.
  Freshness while connected (`ObjectSearchService.Freshness`, `.BigQueryRefresh`; docs/object-search.md, Freshness) is
  marks and checks, never timers in the window: DDL from Varia (`TsqlChanges` for query tabs, object actions, Table
  Designer) marks a SQL Server database (`MarkSqlStale`), a search marks units due by age (`DueOnUseLocked`, on the
  `UtcNow` seam), and each mark is one `stale` build: on SQL Server a check (`CheckSqlAsync`) that verifies the held read
  by its fingerprint and re-reads selectively from it, never replacing a running full build, keeping the held read and
  its mark when the fingerprint fails. BigQuery details read anyway are applied to the held read (`TableRead`,
  `RoutineRead`), and the backend's one background re-read per connection (`SweepAsync`) gets details through the same
  limited `IBigQueryIndexSource`, one at a time, paused while a build runs and stopped on `Forget`. A change to a held
  read goes through `ConnectionIndex.Put` like any read, so it is saved.
  `BigQueryMetadata` keeps structured field, relationship and routine evidence in Children. Its bounded,
  versioned frame affects the details digest, replacement credit, pending detail estimates and tier charges.
  `BigQueryLookup.HintMetadata` requires an active lease on an exact current read and never warms a cold tier.
  [Search index](search-index.md) describes completeness and saved-index compatibility.
- **Tiered startup reload, BigQuery pass-2 allowance sharing, and admission-based left-out recovery** (`IndexStore.List(..., tiered: true)`, `IndexStore.FetchNamesBlocks`, `IndexStore.ReReadRow`, `IndexStore.LoadNames`, `IndexStore.LoadStub`, `IndexUnitCodec.DecodeNames`, `ObjectSearchService.SqlReload`, `ObjectSearchService.BigQueryReload`, `ObjectSearchService.BigQuery`, `IndexBuildCoordinator`; [search-index.md](search-index.md), Startup). On connect (with eviction enabled), both SQL Server (`PrepareSqlStartupPlanAsync` -> `ReloadAsync`) and BigQuery (`LoadSavedTiered`) run the two-step startup protocol: fast-path scopes whose `PureNamesBytes` fit the Names cap's remaining room reserve startup room and unpack only `IndexSection.Names` (leaving `Children`, `Definitions`, and `Listing` cold on disk); over-cap scopes read sealed headers first, order units by priority (SQL Server: `LanguageServiceBroker.ActiveDatabases` / `IObjectSearchHost.PriorityDatabases` then `UsedAt` desc; BigQuery: billing -> starred -> discovered then `UsedAt` desc), fetch `unit_names` in batches of 256 only for the fitting prefix (re-reading the `units` row on mid-startup generation replacement), and hold past-cap units as `DatabaseIndex.FromStub` stubs (`IndexStub` carrying `KindMask`, counts, `NeededBytes`, and BigQuery `AllWhole`/`RoomGatedWhole` flags from `IndexUnitSummary`) without decrypting or unpacking blocks. BigQuery pass 2 (`DetailAsync`) warms cold parts strictly outside `IndexBuildCoordinator`, reserves a fair share above `BigQueryDetailsFloor`, and accounts transient fetched details (`BigQueryReader.DetailTransientBytes`) on its `IndexBuildLease` so concurrent readers lend share or outgrow to the single read-alone slot. SQL Server's re-read of saved databases and `ResourceCatalog` resource sets that left definitions out for memory evaluates `FreeRetryRoomBytes(Limits.NamesReserveBytes)` under the admission rule instead of raw `budget.Free`.
- **Cold search over evicted tiers** (`ColdSearchManager`, `ColdSearchPool`, `ColdSearchPreFilter`, `explorer.search.more`, `explorer.search.close`; [search-index.md](search-index.md), Searching cold parts). `explorer.search` accepts `surface` (`tab:<id>`, `quick`, `explorer`, ≤ 48 chars): non-tab surfaces never scan disk and return `onDisk` hints, while `tab:` surfaces drop hot leases at the end of the hot phase and register a generation-pinned live scan (at most 4 per connection, closing oldest; 30 s total budget; 10 s idle timer running only between `explorer.search.more` calls; cancelled immediately by `explorer.search.close` on the control lane, `invalidated`, or disconnect). At most 2 scans run concurrently across all connections in FIFO arrival order, each borrowing an 8 MiB scratch slot per ~100 ms / byte-budget slice (releasing reader, slot, and scratch between slices and calls). Whole blocks decrypt in place via `IndexStoreKeys.Generation.BlockOpener` into scratch, unframe via `IndexUnitCodec.TryUnframeInto`, and pass through a SIMD two-byte-anchor UTF-8 pre-filter (`ColdSearchPreFilter`) before UTF-16 transcoding (with `SearchMatcher.Prepare(..., scratch)` taking `boundedInput` from scan scratch). Large scopes without a scope chip scan `unit_child_names` sequentially via `IndexDbSql.SelectScopeChildNames` (`INDEXED BY unit_child_names_scope`). Stub-only units resolve Names into slice scratch (never pooling) across slices if needed, and hot/cold dedup guarantees no two rows share a `serverHitKey`, emitting in-place `patches` keyed by `(unit, stamp, entry)` only for actually-sent rows.
- **The saved index's SQLite store** (`IndexDb`, `IndexDbSql`, `IndexDbLock`, `IndexDbHost`, `IndexCounter`;
  [search-index.md](search-index.md), Storage: one SQLite database; the `IndexStore` above is its one caller). `IndexDbHost.Replace` closes the open file
  under the lock it keeps and deletes it, moves it aside as `damaged-index.db` (once a session; a second damaged file
  gives the store up), or keeps it, then opens the next number. Every statement is a constant of `IndexDbSql` with values only as `@name` parameters, checked by
  `IndexDbSql.Lint` (no literals, positional or `$`/`:` parameters, comments, `ATTACH`, extensions or several statements
  in one text); a query meant for the partial index `units_scope` repeats `generation IS NOT NULL` as text, and
  `IndexDbChecks` runs `EXPLAIN QUERY PLAN` on each. One backend writes it, under an exclusive OS lock on
  `SearchIndex/store.lock`; configure only tries the lock, a retry covers a restart, and `SqlService.BeginShutdown` lets
  go first (`IndexDb.Shutdown`: reader statements interrupted under their handle guards, the writer's transaction
  finished or interrupted past 250 ms, queued marks committed, connections closed with checkpoint on close off, a
  pending delete, then the lock, all within 1 s or the lock is kept). Fixed connections with `Pooling=False`: one writer
  thread whose queue runs counter reservations and swaps first, every transaction `BEGIN IMMEDIATE` with bounded busy
  retries, and three reader pools of two (scan, interactive, background), each read one synchronous slice in its own
  transaction so no snapshot outlives it. Every connection pins `cache_size` and `mmap_size = 0`; a new file gets
  `page_size` and `auto_vacuum` before WAL and its first table, read back after. Its files are numbered
  `index-<n>.db` over every sidecar, link-checked, and 0600 on Unix. `SQLitePCL.Batteries_V2.Init()` runs once at start
  (`IndexDbNative`), and `system.health` reports `sqlite3_libversion()`; a native that won't load (Linux older than
  glibc 2.34, which `build/backend-check.cjs` holds the bundled one to) leaves the backend store-less, never failing.
- **Script As.** Verbs, titles, URN types and preflight ids live only in `src/shared/scripting/catalog.ts`, options only in
  `options.ts` (regenerate `docs/scripting.md` and embedded `Scripting/scripting-catalog.json`). Its own pool
  (`READ COMMITTED`, `LOCK_TIMEOUT 10000`, database context restored before pooling); SMO only through `ScriptPipeline`
  with a fresh `Server` per job and prefetch limited to one object's children; `HeaderGuard` on every script with
  headers; SMO's comments for unresolved references left out (they hold names with unescaped line breaks, and since SMO
  181.38.1 a name with a comment delimiter as "?", so the warning names it) and any other comment batch a name breaks
  refused; credential `CREATE` and `DROP And CREATE` scripts emit `SmoScriptRunner.CredentialSecretWarning` because
  SQL Server catalog views omit secrets (keeping SQL text unchanged for SSMS parity); output capped at 4,000,000
  characters; never executes DDL; never logs scripts, names or options.
- **Object actions** (Select Top 1000 Rows, Rename, Delete, Properties, Restore Database, login Disable/Enable, folder
  actions such as Databases › Attach), their dialogs, pages and database options live only in
  `src/shared/actions/catalog.ts`, `database.ts` and `logins.ts`.
  - Object DDL runs only in `ActionService` (and `SsisActionService`, below; the actual-plan collector's event-session
    DDL is the only other DDL), on its own unpooled, never-retried connection
    (application name plus " - Object Actions"), never the explorer or scripting pool, after a preflight in the same
    connection.
  - Statements come only from linted constant templates and builders: `ActionSql`, `Actions/DatabaseAlter`,
    `Actions/TableAlter` (extended property procedures via `QUOTENAME(@db)`, `TableAlter.LintProcedure`) and
    `Designer/DesignerSql` under `ActionSql.LintExecutable`; `Actions/CreateDatabaseSql` (own `Lint`: file names and
    paths as server-quoted N'' literals under a binary collation, plus `Actions/JsonBuilderLint`'s OPENJSON rules: number or `nvarchar(max)` columns, text only inside
    `QUOTENAME`);
    `Actions/PermissionSql` (`PermissionSql.LintExecutable`); `Actions/AttachSql` (`AttachSql.Lint`, paths only in one server-quoted JSON parameter, `DBCC CHECKPRIMARYFILE (@mdf,
    n)`); `Actions/RestoreSql` for RESTORE and BACKUP, binding only variables (`RestoreSql.LintMedia`); `Actions/LoginSql`
    (`LoginSql.LintExecutable`, chained by `ActionSql.Lint`; the password only as `@password` behind a NULL guard through
    a binary-collation REPLACE, never a literal). Names (the batch's database included) go through server-side
    `QUOTENAME`, numbers through `CONVERT` of range-checked parameters, keywords only from the embedded catalogue,
    collations only as `sys.fn_helpcollations()` names them. Live checks prove the server builds what Script Action
    shows for hostile names, and that Database Properties' script equals SMO's capture of SSMS's sequence.
  - DDL waits for locks as SSMS does (`LOCK_TIMEOUT -1`), so every DDL path has a Stop (the dialog's, or the status bar's
    for rename and login Disable/Enable) whose reply waits for SQL Server and lists completed steps. Statements run
    through a reader (`ActionService.ReadAllAsync`, never `ExecuteNonQuery`, `tests/action-reader-lint.test.ts`); Stop
    reaches one only through `ActionService.StatementStop` (SqlClient's own cancel waits while info messages stream),
    cancelled off the frame loop. A `long` action takes the per-connection long gate and reports message 3211 as
    droppable `action.progress` EVENTs relayed only to the requesting window (`varia:actions-progress`); a closing
    backend stops it and waits for cleanup (`DrainCommitted`; main's `drainMs`, `actionDrainMs`).
  - Varia undoes only its own partial changes and drops only a RESTORING database its own restore created
    (`ActionSql.DropRestoring`, identity checked in the batch). A database Delete or Rename carrying a
    `DatabaseIdentityDto` binds each pre-drop/pre-rename statement on the database (`SetSingleUser`, `DropDatabase`,
    `RenameDatabase`, and pre-rename/drop access restore) through `PlannedStatement.Bound`, which first checks
    `database_id` and `create_date` (`ActionSql.CheckOf`); post-rename access restores (after `MODIFY NAME` updates
    `create_date`) bind by `database_id` alone (`ActionSql.RestoreIdCheck`), and a cancelled `MODIFY NAME`'s
    compensation resolves the database's current name by `database_id` (`ActionSql.DatabaseNameById`) so access is
    restored under whichever name owns it. Only those bound batches may read `@id` (and `@created`).
  - Script never runs anything. Describe and script reads use `LOCK_TIMEOUT 10000` (the advisory loginFacts describe
    under READ UNCOMMITTED). Every lint refuses `LOGINPROPERTY` (it locks at any isolation level) and any password hash
    read (`CatalogSql.SecretUses`). The test-only dry run is an internal C# method, never a request field.
- **Table Designer.** Types, properties, commands and limits live only in `src/shared/designer/catalog.ts` (regenerate
  `docs/table-designer.md` and embedded `Designer/designer-catalog.json`). DDL runs only through `actions.execute`'s
  `createTable`, in one transaction: the backend re-validates (`TableDesignValidator`) and sends the design as one JSON
  parameter; constant builder batches (`DesignerSql.Builder`, `ActionSql.LintExecutable`'s designer form) shred it with
  OPENJSON and compose statements from `QUOTENAME`d names, `CONVERT`ed numbers and type keywords from a table generated
  from the catalogue; a live dry run proves the server builds exactly `DesignerSql.Statements` for hostile names. The
  design lives in the renderer (`TableDesignerService`, a `CustomDocumentProvider` tab with no Monaco model), persists
  dirty drafts through hot exit and AutoRecover as bounded nonsecret JSON (`src/shared/designer/kept.ts`, reopening
  disconnected on its target and refreshing database metadata in place on reconnect), and saves outside the document
  task.
- **Activity Monitor.** Probes, panes, tables and columns, tiles, view chips, wait categories and limits live only in
  `src/shared/activity/catalog.ts` (regenerate `docs/activity-monitor.md` and embedded `Activity/activity-catalog.json`);
  its live probes are built from it, column ids unique within a probe (`liveColumnId`). SQL is constant per probe,
  statement, band and capability in `Activity/ActivitySql.cs` and `Activity/ActivityPlanSql.cs`: DMVs (joined to
  `sys.databases` and `sys.master_files` for names), sizes and caps from the catalogue, no metadata built-ins, temp
  tables, `sys.sysprocesses`, `dm_tran_locks`, `dm_os_buffer_descriptors` or `tempdb`, every TOP ordered (only the
  capability probe asks what the login may do). The one msdb read is the
  Agent job and step names for job-step sessions (`AgentJobs`, `AgentSteps`): after the sessions statement, with server
  state, at most `agentJobSlots` uniqueidentifier parameters, cached per connection (`AgentJobNames`), and a refusal
  (916, permission denied, not supported) is never asked again on that connection, so a row falls back to the decoded id. Filters run in backend
  memory over a sample (`ActivityFilter`, sent as the source's args), never in SQL. A session is one of Varia's pools (hidden by default) only when
  its id is one Varia's pooled or Object Actions connections were given (`ILiveHost.OwnSessions`), never by claimed
  process id, host or program alone; `VariaSessions.Protected` (ledger ids or those claims) is the wider set refusals
  use, since SqlClient's reconnect can move a pool connection to an unrecorded id.
  The lint admits five scoped exemptions, each held strictly to its own statement(s):
  1. `activity.details` (`Activity/SessionActions.cs`) reads `sys.dm_tran_locks` only on request, on the monitor's pool
     under the live gates.
  2. `activity.kill` (`Activity/SessionActions.cs`) runs on the object actions' connection, one guarded batch per session
     that checks identity (login time, host process id), refuses its own, system and this backend's pool sessions (every
     connection, any Application Name), then runs a server-built KILL from an int parameter.
  3. `activity.memory` (`Activity/ActivitySql.cs`) reads `tempdb.sys.dm_db_file_space_usage`,
     `tempdb.sys.dm_db_session_space_usage` and `tempdb.sys.dm_db_task_space_usage` explicitly from `tempdb.sys.*` (never
     unqualified `sys.*`, gated off on Azure SQL Database, paused whenever the pane is hidden or showing Buffer Pool).
  4. `activity.bufferPoolSnapshot` (`Activity/ActivitySql.cs`, `Activity/SessionActions.cs`) is the only statement allowed
     to read `sys.dm_os_buffer_descriptors`, must end with `OPTION (MAXDOP 1);`, is gated off on Azure SQL Database, and
     is never a live probe (manual one-shot after explicit user confirmation only).
  5. `activity.sessionPlan` (`Activity/ActivityPlanSql.cs`, `Activity/SessionActions.cs`) binds
     `(session_id, request_id, connection_id)` alongside `login_time` and `start_time` (matching physical and MARS logical
     connections via `LEFT JOIN sys.dm_exec_connections` and `parent_connection_id`) before reading
     `sys.dm_exec_query_statistics_xml`, `sys.dm_exec_query_plan` or `sys.dm_exec_text_query_plan`, streaming a single
     `CONVERT(nvarchar(max), ...)` sequentially in C# to stop past `sessionPlanMaxBytes` UTF-8 bytes.
  None of these actions logs session ids, logins, hosts or SQL.
- **Deadlock Graph Viewer (`DeadlockSql`, docs/deadlock-viewer.md).** `deadlocks.list` and `deadlocks.get`
  (`Activity/DeadlockReader.cs`) run constant, parameterized read-only SQL from `Activity/DeadlockSql.cs` on the
  monitor's connection pool (`MonitorConnection`) under the live gates with `DeadlockSql.Prologue`
  (`SET LOCK_TIMEOUT 2000; SET DEADLOCK_PRIORITY LOW; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;`) and
  `OPTION (MAXDOP 1);`. `RingBuffer` materializes `target_data` once into a local `@doc xml` variable via
  `TRY_CAST(@raw AS xml)` before `OUTER APPLY @doc.nodes(...)` (so SQL Server never re-casts or re-shreds the 4 MB XML
  per row), detecting both valid-XML `<RingBufferTarget truncated="1">` output capping (`output_truncated`) and
  invalid-XML NULL/9400 truncation (falling back to bounded linear raw-text salvage). `XelFileList`/`XelFileSingle`
  read only the single active rollover `.xel` file (never `*.xel` wildcards, never SQL 2017+ `timestamp_utc`) under a
  linked `.xel` time budget (preserving `ring_buffer` results if the `.xel` scan times out under load), and each
  `deadlocks.list` call enforces a 16 Mi-character per-refresh read budget (bounding peak allocation to ~16 Mi chars
  plus up to one in-flight row of at most 4 Mi chars per source). Offline `DeadlockSql.Lint` (`DeadlockChecks`)
  enforces read-only safety, prologue, `TRY_CAST`, materialized local XML variables before `.nodes()`, parameter
  hygiene, and `OPTION (MAXDOP 1);`. Azure SQL Database (`EngineEdition == 5`) and SQL Server < 2016 are gated off
  before opening a connection, and both C# (`DeadlockXmlParser`) and TS (`src/shared/deadlocks/parser.ts`) parsers
  prohibit DTD/XXE and enforce shared caps.
- **Actual-plan collector** (`ActualPlanSql`, docs/execution-plans.md) runs on the observer's own connection, never the
  query's. Its SQL is constant text per scope and version variant, rendered once; its event-session SQL is held to `ActualPlanSql.Lint` (a connection-id read in
  `ActualPlanCapture` is not):
  dynamic SQL only through `sys.sp_executesql` of text built from literals, `QUOTENAME(@name)` and server-side `CONVERT`s
  of typed parameters; only known variables; no DDL but event sessions'. All DDL values are parameters. It has no
  prologue: besides a permission check and a connection-id read it only creates, starts, reads and drops its event
  session, and drops abandoned Varia collectors it recovers.
- **Agent service control** (`AgentServiceControl`, docs/sql-server-agent.md). The Agent node's Start, Stop and Restart are
  the only object actions that run outside SQL Server: Windows' Service Control Manager, through the `IServiceControl` seam
  (offline checks use its fake), as the Windows user Varia runs as. The machine and service names come only from the
  server (`SERVERPROPERTY`) and pass strict patterns before any call; every call and wait is bounded by the Agent catalogue's
  limits, and refusals are values (`PERMISSION_DENIED`, `SERVICE_UNREACHABLE`, `NOT_FOUND`, `NOT_SUPPORTED` off Windows, on
  Linux, Managed Instance and clustered instances). `xp_servicecontrol` only reads the state; `AgentSql.LintExecutable`
  admits it nowhere. The job verbs' msdb batches pass the same lint and resolve the job by its tree identity first.
- **SSIS Catalog.** Code tables, `ssis.describe` views, `ssis.execute` verbs, Explorer verbs and commands, documents,
  error codes, features and limits live only in `src/shared/ssis/catalog.ts` (tree kinds and folders are Object
  Explorer's); it generates `docs/integration-services.md` below its marker line only.
  - Reads use the SSIS read pool (" - Integration Services", Initial Catalog the catalog's database, idle connections
    kept until disconnect) or a write's preflight, never the explorer pool, from `SsisSql` and the explorer's SSIS
    listings under `SsisSql.Lint` (no metadata built-ins, `datetime` conversions, dynamic SQL, writes or
    `SYNCHRONIZED`): listings and describes `READ UNCOMMITTED` (describes `READ COMMITTED` with RCSI) with
    `LOCK_TIMEOUT 5000`, the profile's role checks 1000. The `ssis.execution` verification read always uses
    `READ COMMITTED` with the five-second lock timeout. Only a committed start can resolve an unconfirmed launch.
  - Writes only in `SsisActionService` (`ssis.execute`, sensitive): own unpooled, never-retried connection
    (" - Integration Services Actions"), preflight in it (READ COMMITTED, `LOCK_TIMEOUT 10000`, 25 s), steps only from
    `SsisSql.WriteTemplates` calling only their verb's procedures (`SsisSql.LintWrite`), no outer transaction,
    `LOCK_TIMEOUT -1` until Stop, whose reply waits and lists completed steps (`AnswersStop`). A verb SSISDB refuses to
    SQL logins answers `WINDOWS_AUTH_REQUIRED` on a box server before connecting.
  - The catalog database name comes only from internal `SsisOptions.CatalogDatabase`, never a request; `executePackage` supports
    `@use32bitruntime` while omitting `SYNCHRONIZED` (kept only as a commented snippet in the T-SQL Script drawer).
  - Server verbs (Create Catalog) are the SSIS DDL path: same rules in `master`, commands only from
    `SsisCreateSql.ServerCommands(verb)` (`SsisCreateSql.Lint`: dynamic SQL only where SQL Server takes a literal, from
    `QUOTENAME` or `REPLACE(… COLLATE Latin1_General_BIN2, N'''', N'''''')`), database name from the catalogue or internal
    `SsisOptions.CreateScratch`. Stop cancels any statement but the restore; a Stop or failure after it removes exactly
    what the request made, waiting at most 30 s per lock.
- **SSIS Studio** (docs/ssis-studio.md). Runs as a second mounted Dockview root (`visibility: hidden; pointer-events: none`
  + `inert`, never `display: none`) on a dedicated `ssisStudio` request lane (`RequestLane.SsisStudio`), preserving SQL
  Workbench sessions and throttling hidden docked SQL live views.
  - **Opaque handles & dual-side path containment.** The renderer passes only opaque workspace/project/file/artifact IDs over
    main-only `varia:ssis-studio-*` IPC; path- and password-taking `Varia.Backend` RPCs live strictly in `mainOnlyMethods`
    (`tests/validation.test.ts`). Both `SsisWorkspaceRegistry` (`src/main/ssis-workspace-registry.ts`) and `SsisPathGuard`
    in `Varia.Ssis.Core` enforce canonical `realpath` containment, refusing `..` traversal, symlink/reparse escapes, UNC
    shares, NT device paths, ADS, Windows reserved device names, and `.git`. External sibling `.dtproj` paths require explicit
    user authorization and open Untrusted. `.ispac` unpacking enforces per-entry Zip-Slip containment, allowlisted extensions,
    `.git` refusal, and a 256 MiB streaming uncompressed cap.
  - **Saves never replace what could not be read.** A file encrypted as a whole parses as an empty document. A loader whose
    document may be written back passes the file through `SsisCiphertext.RequireReadable` once it is decrypted; code that only
    reads project parameters uses `LoadProjectParams`, and code that saves them `LoadProjectParamsForEditing`.
  - **Saves never replace outside changes unasked.** Every load of a package or `.conmgr` returns the file's SHA-256, the
    editor keeps it with the state it adopted, and every save sends it back as `baseSha256`. The backend compares inside the
    file lock and refuses with `SSIS_FILE_CHANGED`; `SsisFileRevisions` (fed by `SsisAtomicFile`) lets editors that are only
    behind Varia's own writes through. When a connection rename or scope change rewrites a package's Data Flow references,
    `RequireReload` breaks that chain so saving a stale canvas cannot silently restore the old references. Project renames
    and scope changes use `SsisProjectProtectionCascade` to lock and prepare the affected files together before writing.
    An editor takes over a newer version only together with the content read from it: a
    canvas that keeps its own model over a shared-script link keeps its version too (`packageChangedOutside` tells it
    whether another program changed the file). In the renderer every such save goes through `saveUnlessChanged`; a new
    editor of a package adds its version to `SsisDocumentService.checkExternalChanges` and reloads on
    `onDidReloadPackage`. An Overwrite answer covers only the versions editors held when it was given, so every load
    reports its version to `PackageChangeGuard.give`. The Windows SSIS editors, whose package main holds, save only
    through `savePackageXml` (`src/main/ssis-studio/package-xml-save.ts`), which asks the same question; the renderer
    opens them through `nativeEditor`, so their answers count for the package's other editors too. The check on focus
    leaves out a package whose save (or Windows SSIS editor) is still running and comes back to it when that ends.
  - **A shared-script link locks its package.** `PackageLinkLock` (`ssisStudio.packageLinks`) is the one owner of that state,
    from the link's first save until the canvas has the result. A new way to change a package asks `refuse` first, and work
    that reads or writes its file runs through `after`, or through `track` when the link itself needs it. Work given to
    `after` never asks about unsaved editors, as their save may start a link that waits for it. A close that asks about
    several documents calls `leaveDocument` after each Don't Save, which stops what that editor is linking or applying.
    It then waits for the links in the packages it is about, and closing Varia for all of them (`whenLinked`), in both
    cases also for a link that still waits for its turn (`whenNoneLeft`). Anything else that waits with `whenFree` asks
    `runs` or `isLocked` again before it goes on, as the next link may have begun. A refused
    change that is made after the link waits with `whenEditable`, so that a waiting save or close comes after it.
    A layout write waits too (`afterLink` in `PackageDesignerSessionStore`) and looks up what to write only then. A save or a
    read that is a step of the link leaves the layout it settled to that write and does not wait for it.
  - **A Data Flow card has its saved height before the save.** The canvas lists the columns of a card and of a path itself
    (`canvas/column-flow.ts`), as a twin of `DataFlowLineageEngine`; a difference would move components on save. Both are
    held to `tests/fixtures/ssis/column-flow.json` (`SsisLineageChecks.cs`, `tests/ssis-column-flow.test.ts`).
  - **An open SSIS editor follows its item.** State a task, constraint or component editor reads from its item goes through
    `useItemState` (`editors/editor-apply-context.ts`), so that an editor without changes of its own shows a change made
    elsewhere; its tab, filters and text not added yet stay in `useState`. Whatever opens an editor gives its target
    `current`, the item as it is now, and `onFollow`, which takes that item as the base of the next apply. A component
    editor also names columns of other components, so its `onFollow` takes the RefIds of the whole Data Flow too, and an
    apply renames from those to the present ones. A new editor joins the `forms` list in `tests/ssis-editor-follow.test.ts`.
  - **Exact-root Workspace Trust & `safeStorage` project vault.** `SsisWorkspaceTrustStore` (`ssis-workspace-trust.json`)
    keys trust strictly by exact canonical `realpath` (never inherited by parent or external sibling folders) and honors
    `profilePathsRefused(smokeProfile)`. Main asks before it trusts a folder (`askTrustFolder`) and trusts exactly the
    folder it named, so no renderer call or stray click trusts one alone. Newly opened workspaces default to Restricted
    Mode, blocking script builds, Test Connection, Metadata Refresh, `.ispac` build/deploy, local runs, and the
    Windows SSIS editor. `SsisProjectVault` (`ssis-project-passwords.json`, 0600, atomic, quarantined if corrupt) reuses
    `SecretCipher` (async `safeStorage`, honoring `VARIA_TEST_SAFE_STORAGE` and `smokeProfile` lock) with an
    authenticated SHA-256 `sealCheck` (`timingSafeEqual`) inside the ciphertext; decrypted `Project.params` / connection
    secrets never reach the renderer (write-only `ssisStudio.setSecret` and `SensitiveMethods` / `sensitiveResponse`
    wire-frame zeroing).
  - **SQL Folder Trust (`sql-format-trust.json`).** Kept explicitly separate from `SsisWorkspaceTrustStore`:
    `SqlFormatTrustStore` (`src/main/sql-format-trust.ts`) and `varia-format-config.ts` default every folder to untrusted
    (ignoring `.varia-format.json` only, never restricting user profiles or Rewrite rules). Main resolves script paths
    strictly via `SqlFileStore.sessionFile(fileId)?.path`, runs `validateRawPathSyntax` + `verifyNoUnsafeSymlinksBeforeRealpath`
    before `nativeRealpath`, refuses UNC/device/ADS and `/tmp`/`os.tmpdir()`, binds `formatting:trustFolder` to the
    displayed canonical `expectedConfigDir` (re-discovering and refusing if the nearest config changed or `ignoredReason !== 'untrusted'`),
    reads via `readRegularFile(..., 65_536, { followLinks: false, expect })`, forbids URL/path `extends` and all `[B]` Engine
    Behavior keys, and honors `profilePathsRefused(smokeProfile)`.
  - **Three co-located apphosts (`Varia.Backend`, `Varia.Ssis.ScriptLangHost`, `Varia.Ssis.Runner`).** `Varia.Backend`
    (ReadyToRun) holds SQL/Entra/BigQuery secrets and runs pure `Varia.Ssis.Core` XML/expression/portability/plugin-store/packaging/deploy
    logic (dedicated `SsisDeployService` with Error `27123` preflight and constant-SQL lint, never overloading renderer
    `ssis.execute`) — never Roslyn, MSBuild, COM, or build child processes. `Varia.Ssis.ScriptLangHost` (IL-only, lazy-spawned,
    own method-policy table in `src/shared/ssis-lang-host/methods.ts`, zero SQL/Entra/BigQuery credentials, zero `<ProjectReference>`s
    shared with `Varia.Backend`) hosts bounded Roslyn `AdhocWorkspace` diagnostics/completion/Go-To-Definition plus
    `ScriptTierMigrator` (`scriptLang.migrateTierB`, keeping `Varia.Ssis.Core` and `Varia.Backend` Roslyn-free).
    `Varia.Ssis.Runner` (`varia-ssis-run`, IL-only `PublishReadyToRun=false`, `src/main/ssis-runner/spawn-spec.ts`) runs both as a
    Protocol v2 `--rpc` sidecar for `LocalCrossPlatformExecutionProvider` and as a standalone zero-Electron CLI (`run <path>`).
    Both `scripts/check.mjs` and `scripts/package-prepare.mjs` build/publish `Varia.Ssis.Runner` sequentially after `Varia.Backend`
    (avoiding shared `Varia.Ssis.Core` `MSB3021`/`CS2012` races), merging all 3 apphosts via `mergeCoLocatedApphosts` into
    `artifacts/release-backend` with pairwise `.deps.json` version conflict checks and `osx-arm64` signature verification
    (`build/backend-check.cjs`). `ScriptBuildRunner` (`src/main/ssis-studio/script-build-runner.ts`) spawns `dotnet restore`/`build`
    solely from Electron Main with scrubbed environment, bounded output, MSBuild hardening, and unconditional `will-quit` cleanup.
  - **Private `dts-facade/` 6-shim isolation & hardened plugin store.** `Varia.Ssis.Engine.DtsFacade` implements clean-room
    `ManagedDTS` / `PipelineHost` / `ScriptTask` / `TxScript` types behind 6 `[assembly: TypeForwardedTo(...)]` shim projects
    (`Microsoft.SqlServer.ManagedDTS`, `PipelineHost`, `DTSPipelineWrap`, `DTSRuntimeWrap`, `ScriptTask`, `TxScript`) built with
    `ReferenceOutputAssembly="false"` / `Private="false"` strictly into a private `dts-facade/` subfolder (never root
    `artifacts/release-backend/` or `Varia.Ssis.Runner.deps.json`). `ManagedDtsFacadeHost`'s collectible `PluginAlc` loads those
    6 shims privately while delegating `Varia.Ssis.Engine.DtsFacade` to `AssemblyLoadContext.Default` to preserve host-side type
    identity. `PluginBundleStore`, `PluginSignatureVerifier` (optional Ed25519), and `ExternalToolProber` live in `Varia.Ssis.Core`
    (zero circular dependency on `Varia.Ssis.Engine`), enforcing slug validation, zip-slip/symlink refusal, decompression-bomb
    ceilings (`512` entries / `128 MiB` / `50x` ratio), `.varia/plugins.lock.json` SHA-256 pinning, and Workspace Trust gating.
  - **Standalone opt-in `Varia.SsisRemoteHost` architecture** (docs/remote-ssis-host.md). Uses
    `<TargetFramework>$(VariaNetTargetFramework)</TargetFramework>` (never `-windows`) with `[SupportedOSPlatform("windows")]`
    runtime guards so `Varia.SqlManager.slnx` restores and builds cross-OS under `dotnet restore --locked-mode`. Packaged strictly
    as a standalone Windows GitHub Release zip (`dist/varia-remote-host-<version>-win-x64.zip` bundling `ssis-host/Varia.SsisHost.exe`,
    verified by `build/remote-host-check.cjs`, never embedded in desktop installers or auto-updates). `MtlsHostServer` enforces
    TLS 1.3 + mandatory mTLS over HTTP/2 (`GET /v2/health`, `GET /v2/capabilities`, `POST /v2/renew`, `POST /v2/pair` with
    `/pair` & `/renew` compatibility aliases, and bidirectional binary streams `POST /v2/session`) via per-connection
    `ServerOptionsSelectionCallback` (rejecting `cert == null` when disarmed) plus fail-closed auth middleware on every
    non-`/v2/pair` route (`/v2/pair` `404` when disarmed), single-use 192-bit `varia-pair://` URIs (`15`-minute default TTL),
    CSR extension stripping (`CA=false`, `EKU=clientAuth`, `<= 180 d`), `/v2/renew`, and hot-reloaded revocation; hard-refuses
    `NT AUTHORITY\SYSTEM` at startup.
    `RemoteSessionBridge` performs frame-aware quota/payload enforcement (`<= 64 MiB`, `CryptographicOperations.ZeroMemory`) and
    binds 1 child `Varia.SsisHost.exe` to 1 `WindowsJobObject` per session, passing policy via trusted startup environment variables
    so `ConnectionTestHandler` enforces TOCTOU-free single-DNS IPv4-mapped SSRF blocking (`169.254.0.0/16`, `fe80::/10`,
    `fd00:ec2::254`, direct validated-IP `TcpClient`/`SslStream` HTTP `HEAD` probe) and canonical `allowedRoots` containment.
    Tier 1 (`ExtensionInspectHandler`: `ssisHost.extensions.inspect` / `applyAndValidate`, `IsSensitiveRequest` + `IsSensitiveResponse`)
    reflects runtime models headlessly; Tier 2A (`RemoteWinFormsStreamSession`, `sensitiveEvents: true`) streams `<= 192 KiB` GDI+
    PNG tiles after `OpenInputDesktop`/`WTSQuerySessionInformation` lock checks; Tier 2B (`RemoteAppSessionService`, verified Windows
    Server RDS / `TSAppAllowList` only) uses dedicated mTLS HTTP/2 `/v2/winforms/remoteapp/*` endpoints, an atomically single-use
    opaque `sessionId`, an ACL'd local Named Pipe verifying the exact paired-cert Windows user SID (`mappedUserSid` /
    `clientUserSidMap`), and sanitized `0700`/`0600` `.rdp` files with device redirection disabled.
  - **`ISsisExecutionProvider`, `SsisExecutionRouter` & `HybridExecutionCoordinator`.** `SsisHostConnection` operates over a
    transport-agnostic `ProtocolStreamTransport` (stdio for `Varia.SsisHost` and `Varia.Ssis.Runner --rpc`; HTTP/2
    `ClientHttp2Stream` for `RemoteWindowsExecutionProvider` with fail-closed `safeStorageCipher` client key storage and optional
    hardened OS-`ssh` loopback tunnel via `src/main/ssis-studio/ssh-tunnel.ts` — zero custom SSH server) with provider-scoped
    `requiredMethods`/`optionalMethods`. `SsisExecutionRouter` (`src/main/ssis-studio/execution-router.ts`) dispatches across
    `LocalWindowsExecutionProvider`, `LocalCrossPlatformExecutionProvider`, `RemoteWindowsExecutionProvider`, and
    `HybridExecutionCoordinator` (`src/main/ssis-studio/hybrid-coordinator.ts`) while `SsisPortabilityAnalyzer` +
    `IlPortabilityScanner` (`System.Reflection.Metadata.PEReader`, zero assembly loading) evaluate target capabilities
    (`PORT000`–`PORT017`, `ssisStudio.portability.analyze` in `ReadOnlySearchSafeMethods`). In Hybrid Split mode,
    `HybridTaskProxyExecutor` dispatches individual `windowsRequired` leaf tasks via `scope: 'container'` with `variableOverrides`/
    `parameterOverrides` and post-run non-sensitive `ReadWrite` variable sync (unconditionally excluding sensitive variables so
    `ssisHost.exec.run` preserves `IsSensitiveResponse => false`), while `HybridExecutionCoordinator` dynamically routes logs,
    `viewerControl`, `stopExecution`, and `[Remote: <host>]`-tagged Gantt spans.
  - **`Varia.Ssis.Engine` columnar pipeline & AES-256-GCM `SpillBuffer`.** `SsisEngineExecutor` runs Control Flow DAGs,
    containers, Event Handlers (`Propagate`), upgraded `SsisExpressionEvaluator` (`AllowSensitiveValues`, opt-in 2-token-lookahead
    `allowAssignment`, `#{LineageId}` lexer/parser, 29–38 digit `SqlDecimal`, `CodePagesEncodingProvider` `DT_STR` bytes),
    `TsqlParameterRewriter` (`TSql160Parser`), transparent SQL Server OLE DB → `Microsoft.Data.SqlClient`/`SqlBulkCopy` translation
    (explicit `PORT003`, zero translation on Windows/Remote), and in-process Tier B scripts in collectible ALCs delegating
    `Varia.Ssis.ScriptSdk` to `AssemblyLoadContext.Default`. `PipelineExecutor` flows typed columnar `PipelineBatch` arrays over
    bounded `Channel<PipelineBatch>` channels with native in-process `DataViewerChannelTap` and `ErrorDispositionEngine`, while
    `SortOperator` and `AggregateOperator` spill overflow strictly through `SpillBuffer` (ephemeral per-run AES-256-GCM encrypted
    files with `FileOptions.DeleteOnClose`, `0600`/user-only ACLs, and per-run disk quotas — zero plaintext PII on disk), verified
    against live Windows `DTExec` 15–17 by `SsisEngineParityLiveChecks` (`VARIA_TEST_SSIS_PARITY=1`).
  - **Zero-SSIS-ref Windows host (`Varia.SsisHost`).** Isolated Windows-only `.NET Framework 4.8` x64 sidecar
    (`Varia.SsisHost.slnx`, CPM opt-out, zero compile-time `Microsoft.SqlServer.*` references, own method-policy table in
    `src/shared/ssis-host/methods.ts`). Loads installed `15.0`/`16.0`/`17.0` GAC/DTS assemblies dynamically via
    `Assembly.Load` and emits `IDTSEvents`/`IServiceProvider` proxies via `Reflection.Emit.TypeBuilder`. Protocol v2 I/O and
    heartbeats run on non-STA threads separate from the per-session `[STAThread]` WinForms pumps (`StaDispatcher.AcquireSession`
    + `WinFormsModalTracker` allow one writable native editor per package concurrently across distinct packages while caching
    `probe()` per host generation); snapshots over 2 MiB transfer in memory via zeroed chunked staging (`ssisHost.stage.*`,
    256 MiB cap), and WinForms hosting uses a non-blocking floating status chip and session popover (never
    `BrowserWindow.setEnabled(false)` or `BrowserWindow.blur()`, granting focus cleanly via `AllowSetForegroundWindow` and
    restoring focus on close only when the dialog was foreground). `ComponentIconExtractor` reads registered component icons strictly at runtime
    in memory from installed assemblies and native DLL resources (never bundled into Varia), normalizing them to bounded PNG
    data URIs with instant fallback to Calm Pro icons.
    For Local Windows Run, the backend marks standalone XML and project streams that contain scripts, Execute Package
    tasks or whole packages protected by DPAPI. Main pins those runs to a disposable child supervisor from probe
    through staging, execution and cancellation. The parent stops outstanding children on reset and shutdown.
    This keeps ManagedDTS’s process-wide script cache and settings out of subsequent runs while preserving shared
    host reuse for inspected script-free snapshots.
  - **Linked Shared Scripts, Blueprints & Schema Propagation.** `VariaLayoutSidecar` keeps `schemaVersion = 1` with
    additive optional fields (`IsLinked`, binding maps, `BlueprintInstances`). `SharedScriptIndex` scans bounded
    `shared-scripts/` and `scripts/_shared/` folders and `.varia/*.varia.json` sidecars under `SsisPathGuard` containment;
    `ScriptContractScanner` (Roslyn-free in `Varia.Ssis.Core`) and `WrapperGenerator` synthesize ephemeral per-package
    `ContractAdapter.g.cs` glue (Tier A `ContractRow` marshaling and Tier B `[VariaGeneratedEntryPoint]` precedence) without
    writing `*.g.cs` into shared folders, while `ExternalizedScriptStore.DetachToLocalCopy` forks standalone copies and
    `SsisDeployCoordinator` compiles referenced scripts inside workspace-contained `.varia/build-staging` with memoized
    keys. `BlueprintStore`, `BlueprintExporter` (stripping credentials and `<EncryptedData>`), and `BlueprintInstantiator`
    expand `blueprints/<Name>/` templates into standard `.dtsx` XML with fresh `{GUID}` `DTSID`s, `RefId`s, dual
    connection bindings, integer and Format-8 `lineageId`s, and fresh `VSTAProjectName`s. `DataFlowSchemaPropagator` computes
    and applies downstream `lineageId` schema plans purely in memory so `DataFlowView` commits a single undoable
    `DataFlowHistory` snapshot without prematurely touching disk.
  - **Interactive Live Data Viewers (`DataViewerTapInjector` / `DataViewerTapRuntime` / `DataViewerSession`).** Splices
    zero-GAC in-memory XML taps into standalone `.dtsx` documents or in-memory `.ispac` zip streams before
    `LoadFromXml`/`OpenProject` (preserving `IsSorted` and downstream column mappings with zero `OnInputPathDetached`, failing
    closed on un-decrypted `<EncryptedData>`), emitting a dynamic `[DtsPipelineComponent]` subclass via `TypeBuilder` that
    resolves columns through `BufferManager.FindColumnByLineageID`. Pause/Resume/Step/Detach waits on
    `WaitHandle.WaitAny([resumeOrStep, detach, cancelToken])` so Stop or close never deadlocks. `execution.viewerBatch`
    events chunk under `192 KiB` serialized bytes and `MaxBatchRows` rows (main rejects a larger batch; the rows of a rejected
    or dropped one are counted into `viewerOmitted` and named under the grid) with dual-side `sensitive: true` wire zeroing (`RequestContext`/
    `ProtocolHost.SendEvent` and Main's `SsisHostConnection.sensitiveEventIds`), capped at 512 columns / 50,000 rows /
    32 MiB, exported through dedicated Main IPC (`varia:ssis-studio-viewer-export` using `src/shared/results/text-writer.ts`),
    and scrubbed on close, run start, solution close, and `resetRendererState`. A scrub of a package's viewers closes them for the
    whole run in main and in the renderer (`closedViewerRuns`, the one place that says so there), and `detachActiveDataViewers`
    first detaches each of them in the runner, so that none stays paused unseen; it never hides the run's status, log, Timeline
    or completion. Viewers closed while a start has no run id yet are closed once it has one. Only a run whose package is gone,
    or one stopped through `stopActiveExecutions` or `stopPackageRun`, is ignored (`tombstonedRunPackages`). A completion
    can still end a run that the package shows as active if SSIS Studio was turned off or a close failed. Without a completion
    the entry ends as canceled once main reports the run stopped or gone. The single-package Stop drains queued output first
    and leaves event delivery intact on failure so the user can retry.
    A viewer that a failure or Stop cuts short ends with a `released` status and its final counts, never `detached`, which is only the
    user's Detach; main compares those counts with the rows it delivered, and does so once more for every viewer as a run ends.
  - **Solution Search, Multi-Server Env Matrix & Offline Linter / On-Demand Validate.** `SsisSolutionSearchEngine` maintains
    a bounded cached per-session snapshot invalidated on mutations, enforces `RegexOptions.NonBacktracking` + `250 ms`
    timeouts, excludes all sensitive parameters, variables, encrypted properties, and secret connection-string keys, and
    integrates into `workbench.search` (`Ctrl+Q` on Windows) alongside `ssisOnlyWorkspace` `mod+shift+f`/`shift+f12`
    (preserving Linux `ctrl+q` quit). `SsisEnvMatrixService` (`SsisEnvMatrixSql.Lint`, `CASE WHEN sensitive = 1 THEN NULL`),
    `SsisEnvMatrixComparer`, and `SsisEnvSyncScriptGenerator` compare local parameters against multi-server `SSISDB`
    environments across all 13 legal `SSISDB` types, emit `DECLARE @v_N sql_variant = CAST(...)` T-SQL with sensitive
    `-- TODO` placeholders, and gate direct sync behind Workspace Trust, Error `27123` preflight, `SensitiveMethods`, and
    server-scoped `'ssis.envSync'` `LongRun`. `SsisPackageLinter` + `LinterConfig` (pre-read `<= 32 KiB`, `MaxDepth = 16`)
    run 13 deterministic offline rules (`SSIS001`–`SSIS013`) safely in Restricted Mode; explicit on-demand
    `ValidateHandler` (`ssisHost.exec.validate`, `kind: 'package' | 'project'`) consumes in-memory `IspacBuilder` streams
    from `buildValidationProjectStream` (`SensitiveResponseMethods`) into a non-droppable `ValidationEventsCollector`.
  - **Semantic SSIS Git Diff & Execution Performance Telemetry.** `GitDiffRunner` (`src/main/ssis-studio/git-diff-runner.ts`)
    runs `git`/`gh` exclusively in Electron Main (Workspace-Trust-gated, absolute executable resolved strictly outside
    `canonicalRoot`, `.git` `lstat`/`gitdir:` UNC refusal, scrubbed `GIT_CONFIG_NOSYSTEM`/`GIT_CONFIG_GLOBAL`/
    `GIT_CEILING_DIRECTORIES`, low-level `cat-file blob` plumbing only, remote-verified GitHub/GHE PR fetches with zero
    SSRF, and `killAll()` in both `resetRendererState` and `will-quit`), while offline Local File mode needs no Git or Trust.
    Large blobs (`> 1.5 MiB` combined) stream without plaintext temp files into `DiffBlobStageStore` (`<= 2 MiB` chunks,
    `32 MiB` cap, `SensitiveMethods`, `CryptographicOperations.ZeroMemory` on consume/abort/`CloseSession`/`Dispose`).
    `SsisSemanticDiffEngine` + `ComponentHintsConfig` (`<= 64 KiB` pre-read, `MaxDepth = 16`, exact/prefix matching only,
    additive-only `extraSensitiveProperties`) drive PixiJS diff overlays and Monaco Diff with unconditional secret redaction.
    `ExecutionHandler.BuildOutcome` returns coalesce-safe sub-50 ms spans and loop aggregates alongside terminal
    `startedAtMs`/`endedAtMs`, while `SsisPerfHistoryService` delegates directly to `SsisService.PackageRunsAsync`/
    `ExecutionAsync` for historical `SSISDB` Heat Maps and parallel container Gantt timelines.
  - **Bundled Tier B SDK, secured Named Pipe & single-source TFM.** `backend/Directory.Build.props` is the single source of
    truth for `<VariaNetTargetFramework>` and `<VariaScriptSdkTargetFramework>` (`net11.0`, pinned by `tests/backend-tfm.test.ts`
    and `build/backend-tfm.cjs`). Offline Tier B assets (`Varia.Ssis.ScriptSdk.nupkg` and zero-SSIS-ref `net472`
    `Varia.Ssis.ScriptProxyShim.dll`) package under `resources/ssis-sdk/` (`build/ssis-sdk-check.cjs`). Tier B execution uses
    a CSPRNG Named Pipe (passed via env/stdin), `TokenImpersonationLevel.None`, a protected `CurrentUser`-only `Allow` DACL
    (never `Deny Everyone`), a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), and 10,000-row `PipelineBuffer`
    batching.
  - **Scoped `LongRun` & unconditional shutdown.** `LongRun` carries `scope: 'server' | 'local'` and `serverTotal`:
    `ssis.deploy` and `ssis.envSync` (`scope: 'server'`) guard Restart SQL Backend, Disconnect, and window close, while
    `ssis.localRun` (`scope: 'local'`) guards window close/reload without blocking Restart SQL Backend. `will-quit`
    (`runWillQuitShutdown`) stops `Varia.Backend`, `Varia.SsisHost`, `Varia.Ssis.ScriptLangHost`, `Varia.Ssis.Runner`, active
    OS-`ssh` tunnels, active `ScriptBuildRunner` child trees, and `GitDiffRunner` child processes unconditionally before
    `Varia.Updater` swaps files.
- **Query Store (`QueryStoreSql`, `QueryStoreService`, [docs/query-store.md](query-store.md)).** Reads run strictly as constant, parameterized DMV batches on Query Store's own dedicated database-scoped pool (`" - Query Store"` in `SqlService.OwnSuffixes`, never Object Explorer's pool and never cross-database `USE`, supporting Azure SQL Database and contained users) under `QueryStoreSql.Prologue` (`SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 1000; SET DEADLOCK_PRIORITY LOW;`), capped at 2 per connection / 6 global concurrent reads with a 30 s budget and cancellable via preload `cancelQueryStore` → `varia:query-store-cancel` → `RendererRequests('Query Store')`. Ranked views aggregate strictly by `query_id`, evaluate `agg` (`TOP (@top)` <= 200) once (fetching plan counts and force flags via correlated `OUTER APPLY`, never joining `agg` twice) before joining query text or metadata, compute `ROW_NUMBER()` only for `last`, compute pooled execution-weighted `StdDev` for runtime metrics, measure windows from the server's clock (`QueryStoreSql.ServerTimeSql`, ending `EndSlack` past it, never this machine's clock), and compare Regressed Queries via strictly disjoint interval-overlap predicates against a separate longer baseline history within default 30-day retention (`5m`..`7d`, with `7d` vs `21d` = `28d` total; widened inside the same batch to at least `2 * interval_length_minutes` from `sys.database_query_store_options` so coarse intervals such as `1440` minutes still find completed history across the entire day). Wait Time exposes only `Total` and `Avg` (matching SSMS) and aggregates `sys.query_store_wait_stats` and `sys.query_store_runtime_stats` in a single-pass hint-free `UNION ALL` + `GROUP BY query_id` (zero joins between separate aggregates, zero query or join hints). Detail caps distinct intervals at 100, plans at 100, SQL text at 262,144 characters, and Showplan XML at `16 MiB - 64 KiB`, surfacing all truncation flags explicitly; the renderer enforces a hard 64 MiB cross-document UTF-8 byte budget across both its Showplan XML LRU cache (skipping plans > 4 MiB) and open Plan Comparison tabs (`comparePlans` refuses opening a new comparison tab with a notification when `comparisonXmlBytes + addedBytes > 64 MiB` until an open comparison tab is closed). `QueryStoreSql.Lint` enforces the prologue, zero secrets, zero glued numbers, zero `CatalogSql.Builtins`, zero `HAS_PERMS_BY_NAME`, zero DML/DDL/`USE`, zero chained `LEFT JOIN` window leaks, single-evaluation `agg`, `TOP` caps, and SQL Server 2016 wait-stats gating (`sys.query_store_wait_stats` and `wait_stats_capture_mode_desc` gated strictly to Major >= 14 or EngineEdition 5/8). Object Explorer derives the Query Store folder's database-level badge (`Enabled`, `Read-only database`, `Off`) from `sys.databases.is_query_store_on` and `is_read_only` inside the server-pool `DatabaseState` check (skipping system databases, never opening a database-scoped connection on expand; the dashboard reads the live `actual_state`). All plan writes (`sp_query_store_force_plan`, `sp_query_store_unforce_plan`, `sp_query_store_remove_plan`) route solely through `ActionService` (`QueryStoreActions.cs`, unpooled DB-scoped connection, zero `DATABASEPROPERTYEX`/`HAS_PERMS_BY_NAME`).
- **BigQuery** (`BigQueryService`, docs/bigquery.md) runs GoogleSQL through its REST client, never legacy SQL
  (`useLegacySql` false; `#legacySQL` is refused before a job exists). The connect probe dry-runs the constant
  `BigQueryService.ProbeSql`; every job carries `BigQueryService.Labels`. Its own session statements are the constants in
  `BigQuerySql` (`COMMIT TRANSACTION` and `ROLLBACK TRANSACTION` in the tab's session; `CALL BQ.ABORT_SESSION(@session_id)` outside it, the id a
  STRING parameter), held to constant text by `BigQuerySessionChecks`; a session id is kept only when `BigQuerySql.SessionId`
  accepts it, and never leaves the backend.
- **BigQuery names** (`BqNames`, docs/bigquery.md#object-explorer). BigQuery has no `QUOTENAME` and no identifier parameters,
  so an object's name reaches SQL text (Script As' templates, CREATE's `INFORMATION_SCHEMA` qualifier and the bulk index's
  region qualifier, `BqNames.RegionPath`) only through
  `BqNames`: its kind's rule, the same as `src/shared/bigquery/names.ts`, then backticks with backslashes and backticks
  escaped; a refused name throws `INVALID_PARAMS` first, and values stay parameters. `BigQueryExplorerChecks` renders every
  template with hostile names. Object Explorer, Preview Rows, Properties and Search Objects' details pane read only BigQuery's
  free REST metadata calls, through the per-principal limiter (`BigQueryRateLimiter`), and never run a job; Script As ›
  CREATE's billed query, the details pane's Show CREATE Statement and the bulk index go through the cost prompts first.
- **Dry runs send query text.** `bigquery.dryRun` sends a BigQuery tab's editor text to Google without running it. It is
  the one path that does so automatically, without a user action: after an editing pause, for diagnostics and the estimate
  beside Execute (`BigQueryCostService`). It runs only for a connected BigQuery tab, only after the user edits or executes
  (never by itself after a restore or a provider switch), and Text Editor › GoogleSQL turns the automatic one off; Execute
  still dry-runs what it is about to send.

## UI structure

- **Workspace of a button.** A component's commands are judged in the workspace it belongs to (`WorkspaceScope`), not in the
  active window's: `useCommandEnabled` and the other hooks of `useCommand.ts` do so, and a component that calls
  `commands.isEnabled` or `isToggled` itself while it draws passes `scoped(args, useWorkspaceScope())`
  (`tests/window-workspace-scope.test.ts`).
- **Document of a button.** A page's own buttons are judged by that page, not by the active document, so they stay as they
  are while a query in another group is in use: `CommandArgs.judgedBy` names the document whose context keys count.
  `useHeaderVerbs` sets it for every verb whose arguments name a `tabId`, and the Table Designer's toolbar sets it itself.
  Menus and keys leave it out: they act on the active document.
- **Provider gating.** Commands, submenus, Explorer kinds, object actions, live sources, settings pages and Script As
  kinds have `providers`, SQL Server only when absent. Commands (object and server actions' commands take their spec's)
  are gated at run time, and submenus in Object Explorer's menu: `CommandService.isEnabled` checks a command against `activeDocumentProvider`, or
  `explorerSelectionProvider` for an Object Explorer command or one run on an Object Explorer node or search result (whose
  arguments stand the object's engine in), and not at all for one that finds its own object (`providerContext`;
  `commandProviderKey`), and Object Explorer's menu leaves out items whose `providers` lack `explorerProvider`. The
  other catalogues' `providers` are read by the lint and by the lanes that add BigQuery's surfaces. What enforces the
  engine is the method gate (docs/ipc.md#providers). `tests/providers-catalog.test.ts` lints that an entry whose
  `when` names a provider declares it, and that one declaring `bigquery` names no method that serves SQL Server only (the
  methods a command lists in `methods`; the other catalogues name theirs).
- **Commands and keys.** Commands and keybindings are declared only in `src/shared/commands/catalog.ts`.
  `KeybindingService` (`src/renderer/src/core/keybindings.ts`) is the only key listener and routes keys to an open menu
  first; main handles no keys (`tests/keyboard-lint.test.ts`). Electron roles are commands (`role`): native menus show
  the role, custom menus and the palette run it through `varia:run-role`. Varia's two-part chords are `bridge`
  keybindings, registered with Monaco by `registerEditorBridge`. Outside editor text, `KeybindingService` handles the
  default Split Editor Down and Focus Next or Previous Editor Group chords in both workspaces. User-defined chords stay
  in the query editor. When a menu receives the prefix, the service runs the chord for the menu's tab if applicable.
  An unmatched or late second key keeps its ordinary binding. Monaco has two other rules.
  Enter starting a new line instead of accepting a suggestion while a SQL editor's `variaSuggestKeepsWord` key is set
  (`registerSuggestEnter`, `src/renderer/src/languages/suggest-enter.ts`; the key follows the suggest widget's focused
  item, read through Monaco internals that `tests/monaco-keybindings.test.ts` pins), and Escape closing Peek's card (`registerPeekCardEscape`), while a query editor's `variaPeekCard` key is set (never in Peek's
  own editor); an added rule outranks Monaco's defaults, so its clause steps aside for each Monaco widget that takes Escape
  (`monacoEscapeContextKeys`, pinned by `tests/monaco-keybindings.test.ts`). User shortcuts reach the
  renderer only through `ShortcutsService` (`src/renderer/src/core/ShortcutsService.ts`), which hands `effectiveRules`
  to `KeybindingService.setRules` and the file's gestures to `GestureService.setModifiers`. A new default whose key an older command already had in the same
  places goes in `olderDefaults` (`effective.ts`), so a shortcut the user saved on that key before still works. The Shortcuts page records
  keys only through `KeybindingService.capture`. Peek's Ctrl state, and the column profile's (`ProfilePeekService`), comes from
  `KeybindingService`'s `keyDown`, `keyUp` and `blur` hooks (`PeekService.keyDown`), never a listener of its own; its cursor is CSS (`data-peek-armed`). Monaco's defaults (the modules `start.tsx` imports, all platforms) are
  generated into `src/shared/commands/monaco-keys.generated.ts` by `tests/fixtures/monaco-runtime.ts`.
- **Output ownership.** Each SQL query's `DocumentPanel` puts its Query Bar and `QuerySplit` around the
  editor, including the two dialect editors in Cross-Engine. The query modifier and output slot clip overflow.
  The split excludes the sash from the percentage base. Right needs 481 px for two 240 px panes and a
  1 px divider whose 5 px drag target overlaps their edges. Reserve two toolbar rows when the output pane is narrower
  than 730 px and one otherwise. The run's status stays in the first row when the results tools use the second.
  An inactive tab reserves exactly the same bar, sash and shown output space
  for the first editor measure. Only the visible tab mounts viewers, and a tab shown again mounts its output
  in a task after the editor's (`useDeferredValue` in `QuerySplit`): closing or switching a tab must not do
  both in one. Code that needs the output's elements right after an activation waits for them, as
  `focusOutput` does. Reveal and Hide intentionally resize the editor. Progress, failure and Cancel controls
  must never change the reserved space.
  - `QueryOutputService` tracks selection, placement, visibility and unread content by document ID. The
    layout, selected tab, outer editor, current workspace and owning window determine visibility. Explicit
    navigation can activate a document and raise its owner. Execution and passive restore cannot. A restored
    job stays passive through completion. Job History identifies a requested attachment by project, job
    and tab, then follows the matching execution ID. Closing a query disposes its slot.
  - The slot keeps explicit choices across runs for result layout, white space, text sort mode, Row Size,
    Column Profile, Selected Columns Only, Cell Preview and both panel widths. Untouched choices follow
    Options. Resetting a panel width removes that override. Dock sides stay shared. It also keeps the height given to the
    open Messages strip (`stripHeight`), which has no default in Options. Clamp it only when drawing (`stripRoom`), so a
    short pane never replaces the choice, and never let it change when the strip opens or closes. While a narrow pane folds
    its side panels into buttons (`FoldedPanels`), the slot also holds which one is open over the grid (`folded`). Pressed
    buttons, menu checks and context keys for a side panel read `panelShown` or `usePanelShown`, never the setting alone: a
    folded panel that is on but not open is not shown. Resolve layout by query
    for navigation, Summary and Pivot follow. A text sort mode change re-sorts only affected in-memory
    grids. Never reissue a billed windowed BigQuery sort in response to a mode change.
  - An ordinary run reveals on start and finish, subject to Close Results. An estimate reveals only at
    start. Direct single-query notes reveal Messages. Passive updates change the hidden indicator only.
    **Output Hidden** is a command in the existing Query Bar allocation. The indicator's error state comes
    from the current log and estimate. The dot clears when the output is visible. Announce changes from
    each visible document's own host. Prefix background announcements with its name. Keep commands and
    portals with that document through focus changes, including a separate OS window.
- **Gestures** are declared only in `src/shared/commands/gestures.ts`; handlers read pointer modifiers only through
  `GestureService` (`src/renderer/src/core/gestures.ts`, `tests/gesture-lint.test.ts`). Every pointer command has a
  keyboard path, and tooltips naming a gesture take its words from the service.
- **Menus** are declared only in `src/shared/commands` (placements in `catalog.ts`, submenus in `menus.ts`) plus
  `src/shared/theme/menu.ts`. Windows/Linux render them in `src/renderer/src/menus`; macOS natively from ids. Main's
  application menu takes only command-id sets (`menuStateSchema`) and sends back a bare id; it is the macOS menu bar and
  hidden elsewhere, where it still serves role keys. macOS context menus (`src/main/context-menu.ts`) open only in the
  focused window or within 1 s of input there, and send back a token and an id. Menu targets
  (`src/renderer/src/menus/targets.ts`, `useMenuTarget`) never cross IPC. `MenuService` is the only `contextmenu`
  listener, and only `.menu-layer` reaches z-index 30000. The wheel outside an open menu closes it, and so does a scroll that
  moves what a context menu was opened on; a list that scrolls itself elsewhere leaves it open. A closed shortcut popover leaves its visible invoker as menu
  anchor and focus destination; deferred Connect focus yields to newer input recorded by `WindowRegistry` (popouts too). Pinned server shortcuts use the
  same canonical connection target as ordinary rows.
- **Settings** live only in `src/shared/settings/` (pages in `pages.ts`, definitions per area aggregated by `catalog.ts`;
  the Scripting page from `src/shared/scripting/options.ts`), with defaults, bounds, platforms and zod schemas built from
  the definitions. Only main reads and writes `settings.json` (`SettingsStore`: overrides only, read before every
  write, atomic, invalid files quarantined); the renderer gets validated values through `SettingsService` and changes
  them only with `updateSettings` patches. A guarded update sends the original saved values for exactly the changed
  keys, even on reset. A missing override uses the default. Main compares the values during the serialized read and merge. A mismatch rejects
  the entire patch and returns the conflicting keys. Session-only toggles never establish a saved base.
- **Colours** live only in `src/shared/theme/`; CSS and TSX use `var(--varia-*)` (`tests/theme-css.test.ts`). Theme files
  are untrusted: only main reads them, and the renderer applies only the validated map main sends.
- **Metrics.** Sizes, radii, shadows and motion are tokens in `src/shared/theme/metrics.ts`, mirrored on `:root` in
  `styles.css`. `tests/theme-metrics.test.ts` rejects literals outside them (renderer font sizes too), keeps text at
  11 px or more, lets only hover fills fade, and stops every animation under reduced motion (Monaco's codicon spinners
  included). Reduced motion is opt-in (Environment › General › Reduce motion when the system asks): only
  `services/reduced-motion.ts` reads `prefers-reduced-motion`, and it sets the root class `varia-reduced-motion` that
  every reduced-motion rule keys off and popouts copy (`tests/reduced-motion.test.ts`).
- **Icons** live only in `src/shared/icons.ts` (codicons and Varia's SVGs, by id); catalogues name icons by id and the
  renderer draws them only through `Icon.tsx`, or `codiconClass` where an element or Monaco takes a class
  (`tests/icons.test.ts` forbids other codicon classes, inline SVGs and text glyphs). Fonts are fixed in
  `src/renderer/src/fonts.ts`.
- **Object inspectors and properties.** Full inspectors (`TableProperties`, `BigQueryPropertiesTab`, `PeekCard`,
  `PeekTab`) share `ObjectInspectorFrame` (`src/renderer/src/kit/ObjectInspectorFrame.tsx`) with canonical tab order
  (`Overview`, `Definition`, `Storage & Layout` / `Usage Telemetry`, then data/relationship tabs), focus-scoped
  `Ctrl+1`–`9` (`objectInspectorFocus`), and a collapsible, resizable Vitals rail whose open state and width persist
  independently for `full` and `peek` surfaces (`src/main/json-file.ts`). Every inspector and secondary property surface
  (`DatabaseProperties`, `SsisProperties`, `SearchDetails`, `DependenciesDialog`) renders read-only metadata through
  `FactGrid` (click-to-copy via `window.varia.writeClipboardText` with polite status announcements) and proportion meters
  through `RatioBar`, upholding the zero scroll-within-a-scroll invariant: flow panes scroll as one page with
  natural-height `LocalGrid` tables (`maxRows={Infinity}`), while fill panes host one edge-to-edge scrolling grid or
  Monaco editor. Editable property sheets keep `FieldHintStrip` in a fixed-height place of its own between
  the content and the Script drawer, so a description never moves or covers a field; `<FieldHints resetKey={...}>` clears
  it on tab or section switch.
- **Getting Started** uses `src/shared/help/catalog.ts` and lazy JSX guide modules with matching stable IDs; references
  resolve through the live command, setting, effective shortcut and gesture catalogues. Lesson focus is explicit, so Help
  focus does not erase editor or results bindings. The singleton custom document has no text model, SQL session,
  recovery record or persisted progress; its frame and navigation stay mounted while only the section body loads or
  fails, and guide modules never refocus on load. Samples are bounded fictional illustrations with local state that
  never connect, execute SQL or duplicate result processing. docs/help-authoring.md owns the workflow.
- **Release notes** are reviewed, versioned plain-text records (`release-notes/*.json`) validated by
  `src/shared/releases/schema.ts` and explicitly bundled by its catalog. Their read-only document uses the normal custom
  provider and frame, with no SQL model or backend connection. Requested versions match exactly; missing notes never fall
  back silently or block the updater. `scripts/release-notes.mjs` also generates public release bodies and changelog
  sections. Manual downloads use the fixed main-owned releases URL.
- **Updates** live in `src/shared/updates.ts` (feed, manifest schema, states, failure words); docs/updates.md. Only main
  fetches (its own in-memory session, `net` through its Network route, docs/network.md, and the certificate store), verifies size and SHA-512
  against the release's `varia-update-v2.json` (written by `scripts/update-manifest.mjs`), and installs only after
  Restart to Update's quit has closed the windows and stopped the backend (`src/main/update-install.ts`). The page gets
  only `UpdateState` and asks with argument-free calls; it never names a URL or path. The release job keeps writing
  `varia-update.json` in its first shape: builds up to 0.7.0 refuse unknown kinds or fields, so new kinds go only in the
  current manifest. An installed Windows copy whose folder the user can write stages a release beside itself and swaps
  it in at restart through the update helper (`backend/Varia.Updater`, `src/main/update-staging.ts`): paths only from
  main, only in the one staging folder beside the installation and only when that folder is this user's alone (main
  trusts no marker there itself; it asks the helper), SHA-512 checked again before unpacking, no elevation. Anything it
  cannot do falls back to the installer, for that release in every later run too (`update-failed.json` in the profile,
  written before every swap starts). macOS builds do not update themselves until they are code signed.
- **Feedback and layout stability.** Conditional toolbars, warnings, errors, and status notices must never mount in flex
  flow above an interactive viewport (query editor, SSIS canvas, or results grid) and push content downward. All
  workbench feedback follows a 3-tier zero-shift architecture (enforced by `tests/layout-stability-lint.test.ts`):
  - **Tier 1 (Transient outcomes, one-shot errors & warnings):** Route through `NotificationService` (`src/renderer/src/core/notifications.ts`)
    into the floating `<Toasts />` overlay (`src/renderer/src/kit/Toasts.tsx`), styled with crisp 1 px semantic borders
    and mild soft outer glow (never thick left-edge accent stripes or `backdrop-filter: blur()`). Toasts are
    key-deduplicated, count an unkeyed repeat (same `group`, severity, sentence, details, `whole`, `priority` and `autoHide`; no actions, whose callbacks may
    act on different things, though a report's Copy details is not one; and no `onDismiss` or `onMount`) up on one toast (a count badge) in place, cut a long sentence on the card but keep it for the tooltip and Copy details (`notificationLimits`), or show it whole on a scrolling card (`whole`, a script's warnings), show a stack header with the count and Clear all once more than one is
    open (Clear All Notifications in the palette does the same), support `priority: 'high'` preemption and explicit
    `autoHide`, tuck into the persistent status-bar `NotificationBell`, lift automatically above any visible SSIS canvas minimap via `minimapVisibilityStore` and clear of a popover open above the status bar (`useToastClearance`, which every such popover calls, as does a question docked at a document's bottom edge, with `docked`; pressed, the stack stays put until the click; never
    mutating `document.documentElement.dataset`), render inline in the main window, and portal into an active popout
    window's `ownerDocument` while excluding `DialogWindow`s (`Connect`, `Options`, `About`).
    A sort, filter, highlight, comparison, Pivot update or Combined rebuild that failed is an error toast (`ResultsService.fail`), unless
    the Compare popover it was asked from still shows it. It replaces only a toast of the same work on the same result (for a
    comparison, the same two results). The results toolbar's 8 s notice (`ResultsService.notify`) says only what was done or
    canceled, or a limit reached.
    A dismissed toast gives the focus to the toast beside it, while a toast's action returns it to where it came from.
    SSIS Studio's shell errors are one keyed toast (`useSsisErrorToast`), except while the dialog that shows them is open.
    Its grid documents (Variables, `Project.params`, Env Matrix) say failures and outcomes through `useSsisDocumentToasts`; a
    failure goes with the next edit. When nothing could be read it is an `InlineError` in the grid instead. Its Retry reads
    again, so a failed save is never shown there: reading would drop the edits. `GridReadFailure` keeps the message and the
    focus on Retry while it reads. Then the focus goes to the first field of the grid's rows, or in Package Variables, a pane
    `PaneKeyboard` keeps, to the control the pane marks `data-pane-focus`, its filter box.
  - An `aria-modal` dialog rendered from inside a pane goes through `src/renderer/src/kit/ModalPortal.tsx`, which puts it in
    its window's `body`: Dockview panes are containing blocks, so a `position: fixed` backdrop left in one covers only that pane.
  - A dialog asks about unsaved changes in its footer (`DialogFooter`'s `confirm`), never in a banner above the form. Discard comes
    first, as a danger button, and Keep Editing last, filled and focused. Focus returns to where it was when the question is
    dismissed.
  - **Tier 2 (Persistent active states):** Surface as a compact semantic chip inside an already-mounted fixed-height bar
    (persistent fixed-slot `AppStatusBar`, `RunBar`, or `EditorStatus`) paired with `StateChipPopover`
    (`src/renderer/src/kit/StateChipPopover.tsx`) and the per-`ownerDocument` `state-popover-coordinator.ts`. Pinned
    states (`BackendBanner`, `ThemeNotice`, `AttachDebuggerBanner`) keep `dismissOnOutsideClick: false` and
    `dismissOnModal: false`, and are hidden, still open, while their document's tab or workspace is out of sight; transient states (`QuerySizeWarning`, SSIS `Restricted Mode`) close on outside pointer
    presses, modals, menus, and `CloseWatcher`, and when the other workspace covers their trigger (`watchCovered`,
    `src/renderer/src/core/windows.ts`; every menu, popover and card a workspace draws in the page's `body` uses it, or `StateChipPopover`, which watches both ways, or it would stay over the other one, and so does a native popover inside a workspace, which would be open again on return; those the status bar opens go with its segments, or serve both). A popover whose trigger is in a
    query's output carries that output's `data-output-owner`, so keys in it are the output's; what an SSIS document opens in the page's `body` carries `data-ssis-doc-owner`, so Ctrl+Tab from it takes the keyboard to the next document. A focus inside goes to the trigger, also on a
    press outside, since what is pressed may take none. A small question about one verb (Operations' Stop Operation) is the same
    popover on the verb's own button (`anchor`; Restore's two questions as well), as an `alertdialog` with the safe answer focused and Tab kept in it; unmounted with its
    document (another tab in front), it answers itself with the safe one, so it is never pending where nobody sees it.
    One asked while the other workspace covers its document (after a read) is drawn, and takes the focus, once the user is back.
    It stays over its own document beside another one, and leaves the focus to a menu that closes it.
    A document header never grows with its state (`agent/DocumentState.tsx`): a state that a read brings gets its usual width
    from the start (`room`), and at any width the heading of a document that says its state stays on one line.
  - **Tier 3 (Empty or unusable surfaces):** Render centered `InlineError` inside the empty surface until it recovers.
    Catalog Properties and Operations do it through `ssis/CatalogProblem.tsx`, which names a missing catalog and a refused login and
    offers Refresh for every failure but a missing catalog.
  - **A question one document must answer before its work goes on** (a query's safety confirmation, Run Mode prompt or
    BigQuery cost prompt: `QueryPrompts` in `query-prompts.tsx`): draw it in that document, absolutely over its editor and
    output (`SubDialog` `inline` or `MultiExecuteDialogModal` `inline`, `.document-prompt-layer` in `.query-split-host`),
    named for its document (`labelPrefix`), and make what it covers `inert`. Queue it per tab (`TabPromptQueue`,
    `CostPromptService`), so a run in one query never waits unseen behind another's prompt, and keep what the user entered
    while it is drawn again (`TabPromptQueue` drafts). Its focus, words and overlays follow one hook
    (`useQueryPromptFocus`). It goes with the document into any window and shifts nothing.
    It is never `aria-modal`, which would hold every window's keys (`modalOpen`), make the whole window inert
    (`guardModals`) and raise the main window (`watchModals` in `App.tsx`); it takes focus only when focus is with its
    document (of its tab strip only its own tab, for a run started since the query came into view) or nowhere in its window (in a window the user is not in, only focus that was with its
    document, without raising the window). Focus returns (`returnFocusTo`, after a closing modal's `inert` lifts; a dismissed toast's), output
    focus (`focusOutput`), editor commands (`focusedEditor`, `promptHolds`), Query Output, pane and run commands (`outputHeld`, the
    `CommandService`'s `held`), bookmarks (`BookmarkService`'s `waiting`) and the Query Bar's cost-hint actions
    (`promptHoldsTab`) aimed at what it covers go to it; its words
    go into its window's one live region (`promptStatusOf`); popovers
    the document opened outside it and its editor's overflow widgets (`overflowWidgetsWithin`) are set aside
    (`data-prompt-aside`) until it is answered, and an editor Peek card closes (set aside instead while its own Load definition asks, `PeekView.asking`); one that opens out of sight is told as a toast in the window the user is in (`watchPromptNotices`), whose Show restores a minimized main window (`raiseMainWindow`) and, from SSIS Studio, focuses the prompt as the SQL workspace returns (`WorkspaceService.switchTo`'s `focus`).
  - **The keyboard always has a place.** `startFocus` (`src/renderer/src/core/start-focus.ts`) gives it to the shown document
    once the start or restore is done, unless its editor panel is closed. A window a saved layout or session opened gets its
    place the same way (`firstFocus`) once the user comes to it: a panel window its shown panel, a query window its query. A dialog that is open then, such as the one the layout was loaded in, only puts
    it off until it has closed. An SSIS document's panel is drawn before its content
    and holds the focus only until something in it can (`data-focus-stand-in`, `handOnFocus` in
    `src/renderer/src/ssis-studio/document-focus.ts`), its visible canvas first. `DockShell` (`focusPane`, `focusRemaining`,
    `focusReturned`, `focusCovered`, `focusRelaid`, and `focusLeft` in a panel window) keeps the keyboard in a panel that shows as panels close, open and move and as a layout is reset or
    loaded, trying again for a few frames because a panel is drawn, or moves, after the call. A pane Varia brings up by itself
    (Column Lineage with a Data Flow) is revealed with `raiseInactive`, never `raise` or `focus`, which are for what the user
    asked for: it takes the keyboard only from a panel it covers, and then the shown document gets it. `PaneKeyboard` keeps it
    in Variables, Properties and Column Lineage as they turn to another package or the control that had it goes or is disabled,
    and is drawn again in a part of them that renders on its own; the package
    designer moves it between its own surfaces, and Next Query, Previous Query and Go to Query take it from one SSIS document to
    the next (`EditorGroupService.focusDocument`), for a document is hidden with what had it. `DockShell` yields to any press since,
    `firstFocus` to one in its own window, and neither brings a window forward over the one in use: the main window's editor then gets the focus
    when the user comes back.
  - **Bars around a query keep focus in it, and their controls in place.** Dividers and the blank parts of the status bar
    and the Query Bar leave focus where it is (`keepFocusOnChrome`, `src/renderer/src/core/keep-focus.ts`), as do the Query
    Bar's buttons. Such a press sends no `mousedown` and moves no focus by itself, so what closes at an outside press listens
    for `pointerdown`; what closes or commits on blur (the quick input, a menu, a text box) is blurred for it, and focus goes
    back to it or, once it closed, to the query. A menu or popover choice that takes the focus away with it returns it
    (`DocumentService.focusActive`), and a press on another group's bar or output divider moves it to that group's query. The
    Query Bar draws the widest faces of Execute and Cancel unseen behind the shown one (`RunButtonRoom`), so selecting and
    running move nothing. What a run looks like (Cancel's face, the running color of both status bars, the output's
    status line, the tab's mark, the workspace switcher's) waits `--varia-motion-delay` from when it was sent (`useRunLook`),
    while Cancel, the accessible name and the refusal of input take effect at once. Its checks show, quietly, once they have
    taken as long since it was asked for (`RunningQuery.requestedAt`), and a prompt at once; that quiet look then stays until
    the run is seen running, so an answered prompt goes straight to a quick query's outcome. Until then
    the status bars and the output's line keep what they said before, and a bar whose controls the run turned off carries
    `data-run-starting` (`useRunStarting`: the Query Bar, a cross-engine pane's targets; `useOutputStarting`: the results
    tools and the Messages line), which delays only their graying. A surface that shows a query running asks the same hook (the switcher, which speaks for every query, its
    `useLongEnough`), except what is built anew for each run:
    the grids, the messages, and the summary of a multi-server run, whose servers' phases are live from the start. The scope label has a room of one width (`.query-scope-room`), and the open transaction chip
    appears in it, so a transaction moves no button either. A bar without that room (700 px or less, or 860 px beside
    BigQuery's Parameters button) draws the chip after its buttons (`order`), at the cost of the lists: no rule sizes or
    hides a control by whether the chip is there, or Execute would change under the pointer that pressed it, and the arrow
    keys follow the order drawn. A label that does not fit beside the chip wraps out of sight, so it is whole or gone, and
    no rule may shrink the room below the chip: a BigQuery estimate gives way first, and where the chip comes after the
    buttons so does the estimate. The room is a container of its own, so a width rule for what is in it names the
    container it means (`query-bar`, `query-scope`). Wherever the scope label may be hidden, a ring on Execute
    (`data-selection`) says that only the selection runs, and every group's bar reads its own editor's selection
    (`EditorSelectionService`), not the active one's. In a status bar the transaction chip appears on the side of the
    facts that has room; its popover's actions hold their place while one runs and after it fails, and an action that
    ends with the session gone gives focus to the query. Select All never reaches Chromium's page-wide command, which
    highlights the window's labels (`KeybindingService.claimSelectAll` takes its key before a dialog or a query's prompt
    can stop it, except from the surfaces `handlesSelectAll` names, which have a handler for it): from a bar, or with
    nothing focused, it takes the active query (`focusOnChrome`), from a pane of read-only text (`readOnlyText`: release
    notes, a message) that text, and from any other pane that has none of its own, nothing. A refused run moves the
    caret to the statement it refused only while the user is still with that query (`QueryService.followUser`, asked as
    the run starts): in it, or idle since, wherever Execute left the focus. Until a run is sent, while it is checked or
    waits at a question, it shows no running color or time (`useUnsentRunWaiting`, from `RunningQuery.gated`); one
    update ends the gate and starts its time. What gives focus back after a wait (a commit) does so only in the window
    the user is in, or as they return to it, and raises none.
  - **Allowed in-flow exceptions:** Scrollable non-canvas overview and property pages (`SsisWorkspaceOverview` `TrustBanner`,
    `SolutionExplorer` compact `TrustBanner`, `DocumentFrame.banner` on read-only/property pages, and
    `ObjectInspectorFrame` property sheets) where no fixed-height interactive canvas, editor, or grid is displaced. A form
    with editable grids (New Database, Restore) says what it is doing in its header (`DocumentState`) and what an action said
    in `DocumentFrame.outcome`, the strip under its sections, once and without a toast; only Restore's Run panel is a banner.
- **A dock shell and the editor's slot clip; they never scroll.** The dock shells (`.workbench`,
  `.ssis-studio-shell`) and the editor's slot (`.editor-container`) use `overflow: clip`, not `hidden`: a box that only
  hides its overflow is still scrolled by the browser when it reveals the caret or a focused element, and nothing scrolls
  it back, so the dock slides up out of the window, or the editor up under its query bar. A dock shell has such overflow
  while a pane that has never been shown waits to be placed: `DockShell`'s panes use Dockview's `always` renderer, whose
  overlay gets its position only once the pane is shown and sits below the dock until then.
  `tests/layout-stability-lint.test.ts` pins the three rules, and `scripts/layout-smoke.mjs` checks that no box around
  the query editor is scrolled or can be (`editorScrollableAncestors`).
- **A shown tab's editor finds its slot at its final size.** A group's editor moves into the shown tab's slot
  (docs/editor-groups.md, Editors) and `SqlEditorHost.mount` measures it there. For a query tab or a plan's XML view, a
  panel's visibility event mounts before React has rendered the panel's chrome back, so a hidden query tab keeps its
  bar's space (an empty `.query-bar`, `tests/layout-stability-lint.test.ts`), never `visible && <QueryBar>`. Chrome whose
  height cannot be reserved gets another measure once it is there: `mount` measures every time it runs (a plan's tools
  row), and `CrossEngineEditor` lays out when a guard or parse strip comes or goes. Monaco's own size observer does not
  cover this: it stays silent when the slot ends the frame at the size it last reported. `scripts/editor-smoke.mjs`
  (query tabs) and `scripts/estimated-plans-smoke.mjs` (plan XML) check the editor against its slot after a tab switch
  (`editorSlotMismatches`).

## Generated documents

After changing a catalogue, regenerate with the command in CLAUDE.md's Generated files table: commands
(`docs/commands.md`), Monaco keys, gestures (`docs/gestures.md`), live (`docs/live.md`, `Live/live-catalog.json`),
explorer, scripting, actions, designer, activity, SSIS, GoogleSQL (`docs/googlesql.md`), settings (`docs/settings.md`), metrics
(`docs/themes/metrics.md`) and icons (`docs/icons.md`). Backend catalogues embed their generated JSON.

## Product direction (agreed with the owner)

CLAUDE.md has the summary. In addition:

- Core first (connections, databases, objects); SSIS, replication and credentials later.
- IPC v2: length-prefixed MessagePack frames (control and row pages), server push and streams with credit-based
  backpressure, MessagePort with transferable ArrayBuffers to the renderer.
- Menus: custom-rendered themed title bar and context menus on Windows/Linux; native global menu bar and context menus
  on macOS.
- Authentication: SQL, Integrated (Windows SSPI; Kerberos on Linux/macOS) and Microsoft Entra ID.
- Visuals: Compact density by default with Comfortable as an option. Dense Power's environment and status indicators
  are in (the red Production tag on connections, live Object Explorer status chips), showing only what a probe produces.
  Icons are codicons (bundled with Monaco) plus custom SVGs. Themes: Dark and Light (plus follow System), customizable
  through a standardized palette system like VS Code or opencode.
