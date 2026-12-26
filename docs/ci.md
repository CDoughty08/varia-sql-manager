# CI cost and speed

How CI and `npm run check` spend their time, the mechanisms that keep them lean, what is left to cut, and the rules.
Re-measure with `node scripts/ci-timings.mjs` (`--steps` for per-step times) before and after any CI change, and replace
the Measurements below with the new baseline.

## Layout

`tests/ci-workflow.test.ts` holds this layout.

- **Triggers.** CI (`.github/workflows/ci.yml`) runs on every PR, drafts included (any base branch, so stacked PRs are
  tested), every push to main and manual runs. Newer PR and main pushes cancel their earlier runs; manual runs always
  finish (tags run release.yml, not CI). The repository is public, so minutes cost nothing, but GitHub runs only 20 of its jobs at once (5 on
  macOS).
- **Jobs.** A scope job classifies the complete change, then the validation jobs start together (11 on a PR,
  12 on main), and a final `CI result` job checks their outcomes. Each validation job builds what it needs, so one failure hides nothing and the
  run takes as long as its longest job:
  - `npm run check` on Linux and Windows, plus macOS on main pushes and full manual runs. PRs leave macOS out for now:
    GitHub cancels a macOS job no runner picks up in 15 minutes, which failed the required check without running anything.
    The release gate needs a passing `CI result` on the tagged commit, so the main push is the macOS check before a
    release ([release-notes.md](release-notes.md)). To bring macOS back to PRs, delete the matrix's `exclude`.
  - The live .NET checks on Linux in two jobs (`slot: [1, 2]`): slot 1 runs `--live-group 1/3`, `tests/*-live.test.ts`,
    the SQL language service live suite against the container, Kerberos, and BigQuery against its emulator
    (`--bigquery-emulator-live`, the image pinned by digest: about 2 s of checks after the pull on a developer machine).
    Slot 2 starts two SQL Server containers (ports 1433 and 1434, 3 GB memory cap each) and runs groups `2/3` and `3/3`
    concurrently after one Release build (`scripts/ci-live-pair.mjs`), skipping `setup-node` and `npm ci`.
  - The smoke suites in three shards on Linux (sandboxed, under xvfb, with SQL Server and `VARIA_REQUIRE_LIVE_SQL=1` so
    missing SQL configuration fails loudly instead of silently skipping live slices; the pinned BigQuery emulator is
    started only in the shard that owns `connections-smoke.mjs`) and three on Windows (`scripts/smoke-shards.mjs`, which
    splits `test:smoke` by each platform's times in its `suiteSeconds`). The other BigQuery suites (results, Explorer,
    Job History) need no emulator: they run against loopback REST fakes on both platforms. macOS has no smoke
    shards, to save its few runner slots; a compact macOS UI smoke check runs inside macOS packaging (`package.yml`).
  - Nothing in CI contacts a real BigQuery project: the real-project checks are local and opt-in (docs/testing.md).
  - The Linux benchmarks (`bench`, `bench:e2e -- --live`, `bench:grid -- --live`, and `bench:startup` under xvfb, with floors enforced).
- **Report-only work stays off PRs.** Linux's 1024x768 repeats of the scripting and results suites (Windows runners'
  own display is 1024x768) run on main pushes; the Windows and macOS benchmarks run daily and by hand
  (`bench-desktop.yml`).
- **Release builds** (`release.yml`, through `package.yml`, held by `tests/release-workflow.test.ts`) package every main
  push, tags and manual runs, and a pull request only when it changes what packaging reads (its `paths`). macOS packages for Apple silicon only; Intel Macs are not supported. `package.yml` caches NuGet (`packages.lock.json`) and prepares the app, backend and update helper concurrently (`scripts/package-prepare.mjs`). On non-tag main and PR pushes, Windows uses `--config.compression=store` (still building and smoke-testing Setup, Portable, ZIP and the updater) and macOS uses `--mac dir` (still smoke-testing the full `.app` with fuses and asar integrity while skipping unused DMG/ZIP and hdiutil). Tags and manual runs build full compressed release artifacts. Installers upload only for tags and manual runs; a typecheck runs only for
  tags. GitHub reads only a pull request's first 3,000 changed files for `paths`, so a larger pull request may skip
  Release builds: run them by hand then. The Windows package also publishes the update helper (NativeAOT), builds the
  archive installed copies stage from, and its installer smoke stages and swaps that archive into the installation it
  made. Linux packaging builds both `AppImage` and `.deb`, inspects the `.deb` (`scripts/deb-check.mjs`), installs and
  smoke-tests it sandboxed under Ubuntu 24.04's `userns` restriction with `/etc/apparmor.d/varia-sql-manager`, and
  verifies clean removal. macOS packaging also runs a compact UI smoke check (`scripts/macos-ui-smoke.mjs`) verifying
  `Menu.getApplicationMenu()`, `Meta` shortcuts (New Query, Command Palette), and a fake-backend query/grid render
  without adding another macOS job to PRs. Every workflow a pull request triggers cancels its superseded runs.
- `sql-matrix.yml` (weekly on main and by hand) repeats the .NET checks (with SQL Server Agent enabled) against SQL Server 2017, 2019, 2022 and 2025.
- `agent-service.yml` (held by `tests/agent-service-workflow.test.ts`) installs SQL Server 2022 Developer as the named
  instance `VARIA` on a Windows runner, runs the `Agent` and `AgentService` live suites (which stop, start and restart
  its real SQL Server Agent through the Service Control Manager; docs/sql-server-agent.md), and piggybacks `npm run
  build:smoke` plus a targeted Windows live-SQL Electron smoke slice (`backend-smoke.mjs`, `connections-smoke.mjs`,
  `results-smoke.mjs` with Windows Integrated authentication and `VARIA_REQUIRE_LIVE_SQL=1`) without adding PR shard
  bloat to `ci.yml`. It runs on pull requests that
  change its `paths` (the Agent backend, the job verbs, the actions dispatch, the backend's packages, its live checks and their grouping, the workflow), daily on main, and by hand, kept
  out of `ci.yml` so every other pull request's validation is unchanged. It is not a required check: a pull request on
  which it ran merges only when it is green. The install retries Chocolatey up to four times with backoff, since the
  community feed answers 503 now and then, and fails with a plain message when SQL Server never installed. Measured time: about 230 s wall (SQL Server install 158 s, the two live
  suites 37 s, setup 30 s).
- `varia-proofs.yml` (held by `tests/varia-proofs-workflow.test.ts`) runs the throwaway proofs of the Varia system
  ([prototypes/varia-system/README.md](../prototypes/varia-system/README.md)) and starts only for a pull request that
  changes `prototypes/varia-system/`, so it costs every other one nothing. A short Linux job finds the changed proofs and
  those that use them. Then come up to four phases in a row, with one job for each proof and system that a phase names,
  Macs included, each with the time limit from the proof's `proof.json` (30 minutes unless it says more, 300 at most). A
  change to the runner or to the shared build settings runs every proof. It is not a required check: a pull request on
  which it ran merges only when it is green. Such a pull request still takes the short documentation lane in `ci.yml`.
- **SQL language services** run 100% in-process in the .NET backend (ScriptDom + Search Objects `IndexLookup`) with
  zero external language-server runtime. Packaged smoke and AppImage inspection verify zero legacy `sqltools-service`
  files are bundled and exercise completion offline. Live group 1 tests schema completion, hover, and diagnostics
  against its container. Linux smoke shard 3 exercises real Monaco completion and hover in split editor groups
  against SQL Server 2022 with SQL Login (focus return from a panel's OS popout, targeted cache refresh, docking back),
  reusing that shard's server, build and display, with a five-minute deadline.
- **Suites that share a launch instead of adding a job.** The language widget suite also checks hover and suggestion
  placement in short panels and at viewport edges. `language-diagnostics-smoke.mjs` runs in the regular shards (rendered
  squiggles, messages, issue navigation, foreground scheduling with preserved markers, stale-result cleanup); the SQL
  language live suite validates real syntax and binding issues, qualified joined completions and diagnostic cache
  refresh against marked fixtures. `grouped-results-smoke.mjs` covers the results' Tabs layout, and the output each query
  keeps across groups and query windows, in its own launch because `results-smoke.mjs` is near the split guideline; the
  other results suites pin the Stacked layout by setting.
  `query-popout-smoke.mjs` covers OS query popout editing, Dockview splits, Cross-Engine auto-stacking, popped-out
  Results coordination, and each query's cost, safety and Run Mode prompts in its own window in one fast stubbed
  launch beside `popout-smoke.mjs` and `hot-exit-smoke.mjs`.
  `updates-smoke.mjs` also carries About (Help and palette opening, focus, clipboard, fixed browser destinations, update
  states, restart), the release reader (installed and history, section and scroll preservation, exact-version and
  unavailable, light and dark) and Getting Started (search, lazy routing and focus, fictional samples, live
  shortcut/gesture/settings changes, Options navigation, narrow layout under reduced motion, sample ordering under each
  text-sort mode, focus and section restoration after a tab switch). `bigquery-jobs-smoke.mjs` shares its loopback REST
  fake launch across Job History, View Query Plan, OutputPane Execution plan, Save Results to BigQuery Table, Windowed
  Push-Down Profile (including pane switch mid-run) and Time Travel (26–27 s in CI; weighted 26 s Linux / 27 s Windows in `smoke-shards.mjs`).
  Release-notes content checks use the publication
  loader; curated release-body compilation runs in the existing tag-publication job with a script-free install.
- **Downloads and hangs in packaging.** Smoke builds and packaging prepare Electron from its npm-pinned checksums,
  retrying transient download failures within three attempts and three minutes and seeding the shared archive cache so
  packaging verifies offline. Packaged smoke reports its phase, bounds application, window and CDP cleanup, and has a
  ten-minute runner-level timeout outside its five-minute body watchdog (which catches synchronous work before the
  watchdog starts).

## Packaging locally

`npm run build` makes only the development backend; an installer needs the self-contained backend published for its
target into `artifacts/release-backend`, as `package.yml` does. Package one target per run (each publishes to the same
folder), from PowerShell or cmd on Windows so `tar` is Windows's BSD tar:

```sh
node scripts/package-prepare.mjs --rid osx-arm64     # linux-x64, or win-x64 --updater
npx electron-builder --mac --arm64 --publish never   # --linux, or --win --x64
```

`beforePack` (`build/backend-check.cjs`, `build/updater-check.cjs`) refuses a missing publish, one for another target or
.NET version, or one that is not self-contained, since electron-builder only warns about a missing folder and the app
would fail at launch with "Could not start the SQL backend" (spawn ENOENT).

## Documentation-only changes

- `scripts/ci-scope.mjs` sends a PR whose changes are limited to `README.md`, `CHANGELOG.md`, `AGENTS.md`, `CLAUDE.md`
  and any file under `docs/` or `prototypes/` (Markdown, images, mockups, theme schema and examples) through a Linux
  documentation lane: `npm ci --ignore-scripts` (no Electron download), then source-only vitest, which keeps the
  generated-document (theme schema included), README and published-changelog assertions. Vitest runs in three shards
  (`--shard`), each a job of its own with 5 minutes: one run needs about 6 on a fast 4 vCPU runner and up to half as much
  again on a slow one, a shard an estimated 2 to 3. The lane skips .NET, typechecking,
  production builds, SQL services, smoke and benchmarks. Nothing builds, typechecks or packages those folders, and
  `tests/ci-scope.test.ts` fails if a build, typecheck, test or package config starts reading them. Anything else
  (`release-notes/*.json`, scripts, workflows, build resources, tests, dependencies) runs full CI.
- For PRs the scope job fetches full history but checks out only its classifier, and reads an untruncated,
  NUL-delimited diff from the merge-base to head (stacked PRs and earlier commits included; renames count both paths).
  Unknown or empty changes and missing history fall back to full CI. Git is used directly to avoid `paths`' 3,000-file
  limit. Scope and result jobs check out only their scripts and use the runner's bundled Node; test jobs select Node 24.
- Manual runs execute the selected `regression-suite`: `docs` runs the exact documentation lane on any branch, `none`
  runs full CI, the others run focused regressions through `ci-regressions.yml` (`dialogs`, `results`, `tail`, `all`:
  Electron suites; `activity`: live SQL checks). That workflow has manual entry points only and adds no automatic runs. Every manual run reports `Manual CI result`; only automatic
  runs report the required `CI result`, so a manual success cannot stand in for it. Never require `Manual CI result`.
- The main ruleset requires the single check `CI result`, not strict: a PR need not be up to date with main, so
  merge only when the head SHA's run is green. The result job runs with `always()` and fails if
  classification or any selected job fails, is cancelled, missing or unexpectedly skipped, and on failures in
  unselected jobs. CI has no workflow-level `paths-ignore`, so the required check always reports.
- Docs-only skipping applies to PRs only. Every main push runs full CI and packaging, so cancelling a superseded main
  run is safe: the surviving run repeats the complete workload (installers, packaged smoke, 1024x768 repeats). Tag
  publication requires all three packaging jobs to succeed, a completed successful `CI result` check run on the tagged
  commit (excluding `Manual CI result`), and—for stable tags without a prerelease suffix—that the tagged commit is an
  ancestor of `main` (`scripts/release-gate.mjs`).

## Changes that need only part of a full run

`partsForPaths` in `scripts/ci-scope.mjs` leaves a part of a PR's full run out when every changed path is on a list of paths
that cannot reach it. Documentation paths count as reaching neither part.

| Every changed path is | Left out | Still runs |
| --- | --- | --- |
| The app's TypeScript, vitest and smoke files, or their `.ts` and `.mjs` fixtures | The .NET checks: the offline suites in both `Check` jobs, the three live groups, the SQL language service and the BigQuery emulator | Everything else. The Release backend is still built, and vitest, the live vitest suites, Kerberos, smoke and the benchmarks start it |
| A `tests/*.test.ts` file or a .NET test project | The six smoke jobs | Both `Check` jobs, the live checks, and the benchmarks, several of which run `Varia.Backend.Tests` |

- The lists name what is safe to leave out, so a new or unknown path runs everything. So do `package.json`, workflows,
  scripts outside the smoke suites, and data files under `tests/fixtures/`, which both languages read.
- `tests/ci-scope.test.ts` fails when a .NET project includes or reads a TypeScript source the list calls safe, or a smoke
  suite loads a test file.
- Like the documentation lane, this applies to PRs only. Main pushes and manual full runs run everything, and a PR whose
  diff cannot be read does too. `CI result` accepts a skipped job only when the scope job said the change does not need it.

## Measurements

- **Queueing, not jobs, sets the wall time.** In the 2026-11-07 baseline (50 runs) a busy PR's CI took 25.4 min median
  while its longest job took 10; the median job waited 16 min for a runner (up to 50). Several agent sessions push at
  once, so every job and slot-minute a push adds delays every other run. **Removing whole jobs beats shaving steps.**
- Packaging runs only for PRs that touch it: packaging every PR had caught nothing CI missed in 232 runs.
- Baseline, 2026-12-24 (25 successful runs, `--workflow ci.yml`): 11.9 min wall, 67 Linux + 39 Windows + 9 macOS
  runner-minutes. PR jobs, p50/p90 min: Benchmarks 10.5/13.1, Smoke Windows 10.5/11.9 and Linux 9.7/11.2, Check Linux
  9.7/13.7 and Windows 8.1/9.5, Live 8.8/9.7 and 7.8/8.9. Packaging takes 14.1 min: 3 + 14 + 4 runner-minutes.
- One run's job times say little: the same job took 30% longer on one runner than on another the same day. To compare two
  `npm run check` layouts, run both at once on one Linux machine, each under `taskset` on 4 CPUs of its own with
  `CI=true`, then swap the CPUs. Starting vitest beside the .NET lanes rather than after tsc took 454 against 477 s and
  365 against 382 s that way.
- The benchmarks' setup (`build:smoke` and the ReadyToRun publish) takes about 2 min side by side, 3 one after the other.
- In `npm run check` on CI the critical path on Linux is vitest, which shares 4 vCPUs with the .NET chain; speeding up
  vitest under that contention is the next gain there. On macOS and Windows, which skip typechecking, the
  electron-vite build and the pure-managed suites, it is the .NET chain: the Release build, then the offline checks (134
  to 279 s with the current weights in December 2026).
- Most of an offline .NET run used to be waiting, not work (`VARIA_TEST_SLOW_MS=300` found about 64 s of 75.6 s in
  connect timeouts and budget waits), hence `Unreachable.Source` and the lanes below.

## Mechanisms in place

- `scripts/check.mjs` runs tsc, the electron-vite build, vitest, and the .NET build followed by the offline checks and the
  Release-backend vitest files as concurrent lanes: all at once with 8 or more CPUs, vitest beside one chain of the rest on
  CI's 3 and 4 vCPU runners (all at once starved macOS until time-bounded tests failed). On CI runners with fewer than 8 CPUs,
  `VITEST_MAX_WORKERS` is capped (`Math.ceil(cpus / 2)`, capped below `cpus`) so vitest and the .NET lanes do not
  oversubscribe the runner. The type check and the electron-vite build run after
  the .NET lanes, not before vitest, as vitest is the longest lane. Windows and macOS `Check`
  skip tsc and electron-vite build (`VARIA_CHECK_SKIP=typecheck,build`; `dotnet` leaves the offline .NET suites out) and run the OS-sensitive scope (`VARIA_CHECK_SCOPE=os`):
  all OS/main/FS/scripts/process/sidecar Vitest files (`scripts/vitest-scope.mjs`) and all OS/FS/ICU/process/crypto/network
  offline .NET suites (`OfflineSuites.PureManaged` + packed pass run on Linux and locally). Linux `Check` runs 100% of every
  Vitest file, offline .NET suite, packed pass, tsc and electron-vite build. A check stopped by the step timeout prints what
  its running lanes held.
- `vitest.config.ts` splits tests into a `stateless` project (`isolate: false`, pure Node tests verified by
  `tests/vitest-scope.test.ts` to have no DOM, mocks, fake timers, env/global mutation or `child_process`) and an `isolated`
  project (`isolate: true`), eliminating repeated module-graph imports across 300+ stateless files.
- `findConflicts(defaultRules(platform), platform)` memoizes its default-rule check per platform (returning a fresh copy)
  and `contextRecord` clones a precomputed platform base record, so every `KeybindingService` instantiated across vitest
  does not re-scan all rules and focus samples.
- `tests/fixtures/settle.ts` settles microtasks and I/O via `setImmediate` rather than `setTimeout(0)` loops (Windows
  rounds timers to 15.6 ms), and `tests/backend-sidecar.test.ts` shares one Release backend process across its stateless
  tests.
- On CI the Release .NET build compiles in its own processes (`-p:UseSharedCompilation=false`, `sharedCompilation()` in
  `scripts/check.mjs`). GitHub's Windows runner starts a job below normal priority, but the shared compiler server
  (VBCSCompiler) starts at normal priority and took every vCPU from vitest's workers for seconds at a time, timing out
  unrelated tests. Look for a process above the job's priority when a Windows test stalls with its worker using no CPU.
- The offline .NET suites run in six concurrent lanes (`OfflineSuites.cs`) with a raised `ThreadPool.SetMinThreads` floor
  so synchronous lanes do not starve async checks, after the few suites that change or measure process-wide state run
  alone. The SSIS audit also runs before those lanes so its wide-lineage measurement avoids parallel index
  builds. Its concurrent saves still overlap. The watchdog removes a suite when it finishes or fails so
  another lane can finish without obscuring the original failure. Each successful suite prints its time.
  `ResultStore.DefaultPacking` is `AsyncLocal`, so the packed-pass result suites share the same
  six-lane schedule without a mid-run barrier. `FusedWhole` (`Diffs`, `DistinctsSearch`, `MixedServices`, `Faults`) and
  `BigQueryExecution` (`Core`, `Residence`, `ViewsCopySave`, `Storage`) are split into four concurrent suites each, and
  BigQuery residence checks poll asynchronously instead of busy-spinning on `SpinWait`. `OfflineSuites` names any suite
  still running after 3 minutes and exits.
- Offline checks fail their connections on a malformed named-pipe address on Windows instead of `tcp:127.0.0.1,1`
  (`Unreachable.cs`).
- `scripts/fixtures/explorer-tree.mjs` (`findExplorerRow`) checks rendered rows synchronously and scans virtualized overflowed
  trees immediately instead of waiting 2 s before scrolling, saving over 5 runner-minutes per PR in `object-actions-smoke`
  and `explorer-smoke`.
- The .NET analyzers run in `Check` only. The live, smoke and benchmark jobs set `RunAnalyzers=false`, which MSBuild reads
  from the environment: each builds the same sources again only to run them.
- `bench-linux` publishes its ReadyToRun backend beside `build:smoke`, from a git worktree of its own, because two builds
  cannot share one tree's `obj` folders.
- `npm run build:smoke` prepares Electron in parallel with the Release backend and electron-vite builds
  (`scripts/check.mjs --build`).
- Linux jobs that need SQL Server (`live`, `smoke-linux`, `bench-linux`) start the Docker pull and container boot detached
  right after checkout via `scripts/ci-docker.mjs --detach` (retrying transient Docker pulls up to three times) and wait for
  readiness only before the first SQL step, hiding both image pull and container boot behind setup and builds. The BigQuery
  emulator uses the same detached pull-retry helper and starts only in live slot 1 and the Linux smoke shard that owns
  `connections-smoke.mjs` (`smoke-shards.mjs --has-suite`).
- Smoke suites race `close()` through `within()` (`scripts/fixtures/smoke.mjs`), which clears its timer
  (`tests/idle-waits.test.ts`). A close not finished in 45 s kills the app and fails the suite with its own error
  (`boundedClose`; on Linux it names the processes left in the app's process group), and `smoke-shards.mjs` kills a
  suite past four times its weight (at least 5 min), so the shard's later suites still run. Playwright's close also waits
  for the stdio pipes the backend inherits, so a close that hangs after main exited names the remaining holder in the
  process group. A process left behind after quit is a product bug.
- Live slot 2 skips `setup-node` and `npm ci` (running `scripts/ci-live-pair.mjs` with the runner's bundled Node);
  `npm ci --no-audit --no-fund` everywhere.
- `VARIA_TEST_SLOW_MS=<ms>` prints each offline or live .NET check reached later than that after the previous one
  (offline suites then run in one lane).
- `offline-stress.mjs` strips the SQL and Entra variables, so its copies never run live suites against a shared server.
  Each copy has 1,500 s (`--deadline`; five copies on three CPUs took 580 to about 1,000 s each in December 2026), and its suite
  watchdog waits half of that: contended five ways, a suite takes several times its CI time, and the CI watchdog's 3 minutes
  would stop it. Several sessions' stress runs at once pin the same CPUs, and the machine lock does not cover this script, so run one at a time.
- Tests pin package.yml's packaged checks against ref or event conditions, bench-desktop.yml's steps and timeouts, the
  check's wide and build layouts, ci.yml's stated job count, and the fixtures that start the Release backend.

## What is left, in order

Savings are estimates checked against CI logs. "Owner" marks changes that contradict a rule
in CLAUDE.md, which the owner decides.

1. **Consolidate tiny smoke suites** (S). Merging sibling 5–12 s suites removes ~3–5 s of Electron cold-start/close per
   merge.
2. **Split `ScriptingLiveChecks` (145 s) in Live group 1** (M). It is 66% of Live group 1; splitting it lets all three
   live groups drop under 200 s.
3. **Shorten the heaviest OS-scope suites** (S to M each). On macOS and Windows the offline checks are on Check's
   critical path, and their longest lane ends about 20 to 30% after an even split would (December 2026's runs). The heaviest
   on macOS: View 68 to 99 s, SearchNarrowing 52 to 92, IndexFile 75 to 85 (held back), Text 52 to 84, BigQueryIndex 38
   to 62, TsqlCompletion 44 to 52 (held back for Windows, where it takes 2 s) and Search 39 to 51. On Windows: IndexDb
   56 to 74, and Text 43 to 59 with IndexStore 37 to 62 on the longest lane. Host (18 to 28 s) spends most of its time in
   a `Thread.Sleep(1200)` and budget waits. BigQueryJobHistory (100 to 103 s, mostly waiting: 11 s of CPU in 72 s alone)
   and TsqlFormatter (57 to 77 s) run only on Linux, where they save Check time only once the vitest chain shrinks.
4. **Harden the timing checks `offline-stress.mjs` still fails** (S each). In December 2026, 1 to 4 of a run's 10
   copies failed on these, so until they are fixed a stress run counts only failures outside them. TsqlFormatter:
   R2-SF7, R2-SF10a, R2-SF10b, R3-SF5a, R3-SF5b, R3-Adv8, R3-MF6 and "PR1001 Perf3". TsqlCompletion: "20 ScriptDom +
   IndexLookup completions" and "200 repeated SELECT INTO #r statements stay bounded". StatementScope: "perf bq".
   IndexEditorLookup: T-3c. GoogleSqlParser: reading `.Span` on an 8k-term chain. IndexDb: a 20 s
   wait in `Replacing`. BigQueryJobHistory: its three listing-resumes-from-its-page checks
   and a "Sequence contains no elements" crash in `Status`. BigQuerySession: "a plain close while the tab's job runs
   leaves the job and its session". ActivityAction: "Too many live views". Earlier runs also failed BigQueryIndex's
   "Wave 2 indexes ready starred project before slow sibling finishes listing".

Considered and rejected (do not re-propose without new numbers):

- **A well-formed pipe address in `Unreachable.Source`.** The single backslash makes SqlClient refuse the address before
  any open (SNI error 25). A well-formed one sends every fake's open through the Named Pipes provider and SqlClient's
  throttle of non-pooled opens: under `offline-stress.mjs`, 5 to 7 of 15 copies crashed with "Timeout attempting to open
  the connection". The checks assert only that the failure is retryable, which both forms are.
- **One shard per OS.** Makes 12 to 13 min jobs and smoke the critical path; three shards per platform keep every shard
  within the 480-second shard budget (about 1,363 s on Linux, 1,349 s on Windows).
- **Build once and fan out artifacts.** Needs `needs:` and adds 1 to 3 min of serial wall time before the smoke shards,
  the critical path, to save about 2 runner-min.
- **Caching `node_modules` or the Electron download.** `npm ci` from the npm cache takes 4 to 8 s on Linux; the 637 MB tree
  restores slower than that on Windows, and Electron downloads in 0.6 to 3.4 s.
- **Skipping all checks for docs.** Generated docs, README and the published changelog have test assertions; the
  documentation lane keeps them.
- **Folding bench-linux into Check ubuntu.** `services:` cannot be conditional on a matrix that includes Windows and
  macOS, and the fold saves at most 1 runner-min.
- **Skipping smoke for changes to one side of the app.** Smoke starts the real app on the real backend, so any product
  change can reach it. Only test-only changes leave it out (above).
- **SQL Server 2017 and 2019 in the live job.** CI already runs every live suite on 2022, the low-privilege index checks
  included. Each further version is another job and SQL container on every push (setup plus about 23 s for the container,
  then the suites), past the 12-job budget, for SQL that changes in few PRs. They run weekly on main and by hand instead: on GitHub through
  `sql-matrix.yml`, or locally through `npm run test:live:matrix` ([testing.md](testing.md#version-matrix)), for such
  changes and before a release.

## Rules for keeping CI lean

- **Budget per push across all workflows.** A code-changing PR push starts at most 12 validation jobs, none of them macOS
  for now, plus the two short Linux scope and result jobs, which do not overlap their validation jobs (`tests/ci-workflow.test.ts`),
  plus at most 3 packaging jobs, only when it changes packaging (`tests/release-workflow.test.ts`). A PR over 3,000
  changed files may skip Release builds silently: run them by hand (`workflow_dispatch`) when it touches packaging.
- **Audit gate.** Dependency audits run in their own workflow (`audit.yml`: one job that audits npm's lockfile via
  `scripts/audit.mjs` without installing packages, and the backend's NuGet package graphs via `scripts/audit-nuget.mjs`),
  not in CI or tag builds, where an advisory-endpoint outage or a new transitive advisory failed every PR and release
  whatever it changed (`backend/Directory.Build.props` keeps `NU1900`–`NU1904` as non-fatal warnings while preserving
  `TreatWarningsAsErrors` in every `.csproj`). It runs on PRs and main pushes that change npm or NuGet dependency files
  (`package.json`, `package-lock.json`, `backend/**/*.csproj`, `backend/**/packages.lock.json`,
  `backend/Directory.Build.props`, `global.json`, the audit scripts or `.github/workflows/audit.yml`), and daily on main.
  Both scripts retry an endpoint that gives no report, then warn without failing. Its paths filter means it must never be
  a required check (a PR it skips would wait forever), so look at it before merging a dependency change. A high or critical
  advisory fails the job: upgrade, pin or override the package (updating `tests/dependency-floors.test.ts` for npm or
  `backend/Varia.Backend/packages.lock.json` for NuGet). Moderate and low ones only report (minimatch's
  GHSA-g3hv-75wg-m249 has no fix below 11.0.1, a major version under electron-builder, and its patterns come only from
  Varia's build configuration).
- **Cancel superseded PR and main runs.** Every workflow a PR triggers has a concurrency group keyed by `github.ref` with
  `cancel-in-progress`; CI, Release builds and Audit also cancel superseded main runs. Tags and manual runs keep unique groups.
- **Don't starve small runners.** CI's runners have 3 or 4 vCPUs; running every check lane at once there made tsc 13
  times slower and failed 1 to 3 s polls. Add work as a lane in a chain (`scripts/check.mjs`), say what it waits for, and
  never chain new phases with `&&` in `check`. Only the vitest files in its `needsBackend` list need the Release backend,
  and nothing reads `out/`.
- **Stress timing checks before pushing them.** The offline lanes share CI's vCPUs with vitest, and timers there fire
  300 ms to over 1 s late. `node scripts/offline-stress.mjs` runs five copies of the offline checks on three CPUs at once;
  a timing check that passes there survives CI. Give two racing timers about a second between them, and make a wait that returns early
  generous. A CancellationTokenSource timer cancels from the thread pool, which the lanes saturate: when the work it
  stops can finish first, cancel from a dedicated thread (SearchChecks.Deadline). Vitest's CPU-bound tests take
  `heavyTimeout` (`tests/fixtures/work-meter.ts`; `tests/idle-waits.test.ts` requires it for every test of 50,000 rows
  or more).
- **Offline .NET suites run in lanes.** Put a new suite in Program.cs's `offlineSuites` list with its measured seconds
  in `OfflineSuites.Weights` if 0.3 s or more (shorter suites count as 0.1 s), or in `OfflineSuites.Alone`, with no weight, if it touches process-wide state.
  Weights are Linux Check's `Offline suite <name>: <ms> ms` times; `OfflineSuites.OsScopeWeights` overrides a suite whose
  macOS and Windows time is more than 5 s from its Linux one, since those runners schedule only the OS scope. Suites in
  `OfflineSuites.HeldBack` take its low weights in both scopes and no entry in either table, so they queue behind the lanes'
  first suites; none may start a lane. Started early beside the heaviest suites, IndexFile (the most CPU of them, about
  67 s alone) took over 3 minutes on macOS, TsqlCompletion went from 3 to 82 s and IndexStore from 23 to 79 on Windows,
  and TsqlFormatter or IndexStore was still running when offline-stress.mjs's watchdog stopped 5 of 10 copies.
- **Fold work into an existing job before adding one.** Each job costs 40 to 70 s of setup (plus about 23 s with a SQL
  Server container) and a slot.
- **Never repeat on one commit what another job already proved.** Packaging does not re-run tsc or vitest. Report-only
  work (unenforced benchmarks, repeats of covered suites) runs on a schedule or by hand.
- **No idle timers.** Race a close or an exit only through `within()` or an unreferenced delay. In tests, settle on
  microtasks, `setImmediate` or a condition, never `setTimeout` loops. A fixed wait is allowed only for a negative check
  bounded by a product timer, and at most that timer plus 0.5 s.
- **Fail connections without waiting.** Offline checks use `Unreachable.Source`, never a real TCP address.
- **Look for waits before blaming the work.** `VARIA_TEST_SLOW_MS=500` for the .NET checks, `VARIA_SMOKE_PROFILE` for
  smoke. A check more than 10 s slower on Windows usually runs out a timeout.
- **Keep the tables current.** After adding or changing a smoke or live suite, copy its CI seconds (each shard's
  summary, each `Live suite name: n s` line) into `suiteSeconds` (Linux and Windows) or `LiveGroups.Suites`. Both budget
  checks trust those tables: each smoke shard has 480 s (`shardBudgetSeconds`) and each live group has 360 s
  (`LiveGroups.BudgetSeconds`), and the per-suite watchdog (four times the weight, at least 300 s) rises with a weight.
  When a run skipped a suite (no SQL endpoint), keep its existing weight.
- **Write down the numbers.** A CI change records before and after numbers from `scripts/ci-timings.mjs`
  (runner-minutes, job count, queue) in its PR, and replaces the baseline under Measurements.
