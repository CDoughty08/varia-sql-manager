# Varia SQL Manager

A fast, cross-platform desktop workbench for Microsoft SQL Server and Google BigQuery: a SQL editor, query results, execution plans and
database management tools in one app, with SSMS's features and keys and a modern look.

[![CI](https://github.com/CDoughty08/varia-sql-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/CDoughty08/varia-sql-manager/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/CDoughty08/varia-sql-manager?include_prereleases)](https://github.com/CDoughty08/varia-sql-manager/releases)

![Varia with Object Explorer and two side-by-side SQL editors, each showing its own results grid](docs/images/query-tabs-workbench.png)

> Varia is under active development. See the [changelog](CHANGELOG.md) for what is new.

## Highlights

- **Query editor**: T-SQL editor with IntelliSense, Go To Definition (F12) and Peek (Alt+F12), `GO` batches, formatting,
  and a separate session per query tab. [Query hints](docs/language-services.md#query-hints) show types, row counts and
  links to results beside the SQL.
- **Results** stay with each query. Sort, filter, search, highlight, transpose, pivot, profile and compare them without
  running the query again, [name them](docs/named-result-sets-scope.md) from the SQL, and export to CSV, tab-delimited
  text, JSON or Excel.
- **Execution plans**: estimated, actual and live plans, plan history, side-by-side comparison and Client Statistics.
- **Object Explorer**: Search Objects, View Dependencies, Script As, Table Designer, object properties and actions, and
  Restore Database.
- **Monitoring**: [Activity Monitor](docs/activity-monitor.md), [Query Store](docs/query-store.md),
  [deadlock graphs](docs/deadlock-viewer.md) and the
  [Integration Services catalog](docs/integration-services.md), with live data that refreshes on its own.
- **[SQL Server Agent](docs/sql-server-agent.md)**: jobs, schedules, alerts, operators, proxies, history and error logs,
  edited in document tabs that refuse to overwrite someone else's change.
- **[SSIS Studio](docs/ssis-studio.md)**: open, design, script, build, compare, deploy and run Integration Services
  solutions without Visual Studio.
- **[Google BigQuery](docs/bigquery.md)**: GoogleSQL with IntelliSense, sessions per tab, cost estimates beside Execute,
  large results read on demand from BigQuery, and Job History, using the Google credentials you already have.
- **[Multi-server and Cross-Engine queries](docs/multi-server-query.md)**: run one query on several SQL Servers or BigQuery
  projects, or run read-only SELECTs across both engines side by side.
- **Workbench**: command palette (F1), editor groups, popout windows, hot exit, remappable shortcuts and mouse gestures, and
  Dark, Light or System themes you can customize.
- **Authentication**: SQL Server, Windows (Kerberos on Linux and macOS) and Microsoft Entra ID.

Varia supports SQL Server 2016 through 2025 and runs on Windows, Linux and macOS.

## Install

Download a build from [GitHub Releases](https://github.com/CDoughty08/varia-sql-manager/releases). Builds include the
.NET backend; no SDK is needed.

| Platform | Packages |
| --- | --- |
| Windows x64 | Setup (per-user or all users; `--silent` for unattended installs) or Portable `.exe` |
| Linux x64 | `.deb` (Debian/Ubuntu: installs desktop entry, icon, `.sql`/`.sqlplan` MIME associations, and an AppArmor `userns` profile for Ubuntu 23.10+/24.04+) or AppImage (needs FUSE, or set `APPIMAGE_EXTRACT_AND_RUN=1` to run without FUSE; needs a system keyring to remember passwords or encrypt saved search indexes); saving the search index needs glibc 2.34 or later (RHEL/AlmaLinux 8 run without it) |
| macOS (Apple Silicon) | DMG or ZIP; Intel Macs are not supported |

On Ubuntu 23.10+ / 24.04+, AppArmor restricts the unprivileged user namespaces Electron's sandbox needs (Varia refuses `--no-sandbox`): install the `.deb` package (which installs `/etc/apparmor.d/varia-sql-manager` automatically without a setuid-root helper), or add an AppArmor profile granting `userns` for the AppImage. On Linux window managers that Chromium does not auto-detect (such as sway, i3 or Hyprland), pass `--password-store=gnome-libsecret` or `--password-store=kwallet6` to use GNOME Keyring or KWallet.

Builds are not yet code-signed, and macOS builds are not notarized, so your OS may warn before opening them. Varia
checks GitHub for updates and installs them on restart (macOS and Linux `.deb` installs open the release page instead); see
[updates](docs/updates.md) for proxy requirements and how to turn this off.

## Quick start

1. Click **Connect**, enter a server, and pick an authentication method.
2. Open a new query (**Ctrl+N**), write T-SQL and press **F5**. If text is selected, only the selection runs.
3. Explore the query's results and messages. Press **F6** to switch focus between the editor and its output.

Press **F1** for the command palette, and see **Help › Getting Started** for offline guides. The
[command reference](docs/commands.md) lists every command and shortcut.

Certificate validation is on by default; enable **Trust server certificate** only for a trusted server with a
self-signed certificate. Windows authentication on Linux and macOS needs the system Kerberos library, a ticket from
`kinit` and a server name or SPN registered for Kerberos; Entra Integrated authentication is Windows-only. Remembered passwords are encrypted with the OS credential store.

## Not yet available

- SQLCMD mode, Results to Text and Results to File (you can [export grid results](docs/results-tools.md))
- Table data editing (Edit Top 200 Rows), Import/Export Data and the Generate Scripts wizard
- Backup, and database user and role dialogs (logins are supported)
- A few SQL Server Agent pages, such as multi-server targets and managing job categories
  ([parity with SSMS](docs/sql-server-agent.md#parity-with-ssms))

## Build from source

Prerequisites: Node.js 24+ and the .NET 11 SDK (version pinned in `global.json`).

```sh
npm ci
npm run dev        # build the backend and start Electron with hot reload
```

Each checkout gets its own `npm run dev` profile under `Varia-dev/<checkout hash>` in local application data
(`%LOCALAPPDATA%` on Windows, `~/Library/Application Support` on macOS, `$XDG_DATA_HOME` or `~/.local/share` on Linux).
It holds settings, connections, saved password ciphertext, query recovery files, browser storage and the search
index. Keep it private. The development server uses a fixed port per checkout. If the port is busy, free it
before restarting. The installed app and `npm start` use the regular profile.

```sh
npm run build && npm start   # production build, no dev server
```

To build an installer, see [packaging locally](docs/ci.md#packaging-locally).

On Ubuntu 24.04+, AppArmor may block the user namespaces Electron's sandbox needs; allow them if Electron will not start.

## Development

```sh
npm run check          # typecheck, .NET checks, vitest and production build
npm run test:smoke     # Electron smoke suites (after check)
npm run bench          # IPC benchmarks (after check)
```

The default checks need no database. Live SQL checks run when `VARIA_TEST_SQL_SERVER` is set; use a disposable
server. [docs/testing.md](docs/testing.md) lists the test variables, and [CLAUDE.md](CLAUDE.md) has the contributor and
architecture rules.

electron-vite bundles every npm package, so all of them are listed under devDependencies, but those devDependencies ship
in the app (zod, React, Monaco with DOMPurify, Dockview, PixiJS): audit without `--omit=dev` and treat their advisories
as production ones.

Releases are cut by pushing a `v<version>` tag after updating `package.json` and `package-lock.json` and adding the
release record; see [cutting a release](docs/release-notes.md#cutting-a-release).

## Architecture

An Electron + React + Monaco + Dockview front end talks to a .NET sidecar (Microsoft.Data.SqlClient and SMO) over a
length-prefixed MessagePack protocol on stdio. The renderer is sandboxed and untrusted; it reaches the system only
through a small preload API that main verifies, and query results stay in backend memory under a budget with explicit truncation, never on disk (a windowed BigQuery result keeps only a budgeted block cache and reads the rest from BigQuery).

## Documentation

| Area | Docs |
| --- | --- |
| Editor | [Language services](docs/language-services.md), [GoogleSQL](docs/googlesql.md), [commands](docs/commands.md), [gestures](docs/gestures.md), [editor groups](docs/editor-groups.md), [query history](docs/query-history.md), [hot exit](docs/hot-exit.md), [popout windows](docs/popout-windows.md), [multi-server and Cross-Engine queries](docs/multi-server-query.md) |
| Results | [Result grid tools](docs/results-tools.md), [named results](docs/named-result-sets-scope.md), [operation progress](docs/result-operation-progress.md), [execution plans](docs/execution-plans.md) |
| Connections and objects | [Connections](docs/connections-explorer.md), [network and proxies](docs/network.md), [BigQuery](docs/bigquery.md), [Object Explorer](docs/object-explorer.md), [Search Objects](docs/object-search.md), [object actions](docs/object-actions.md), [scripting](docs/scripting.md), [Table Designer](docs/table-designer.md) |
| Monitoring | [Activity Monitor](docs/activity-monitor.md), [Query Store](docs/query-store.md), [Deadlock Graph Viewer](docs/deadlock-viewer.md), [SQL Server Agent](docs/sql-server-agent.md) |
| Integration Services | [Catalog](docs/integration-services.md), [SSIS Studio](docs/ssis-studio.md), [remote SSIS host](docs/remote-ssis-host.md) |
| App | [Getting Started](docs/getting-started.md), [settings](docs/settings.md), [themes](docs/themes/README.md), [status bar and memory](docs/status-bar-memory.md), [updates](docs/updates.md), [release notes](docs/release-notes.md), [About](docs/about.md) |
| Internals | [Architecture](docs/architecture.md), [IPC protocol](docs/ipc.md), [connection ownership](docs/connection-ownership.md), [live data](docs/live.md), [search index](docs/search-index.md), [page compression](docs/page-compression-findings.md), [pivot performance](docs/pivot-performance-findings.md), [icons](docs/icons.md) |
| Contributing | [Testing](docs/testing.md), [CI](docs/ci.md), [writing help guides](docs/help-authoring.md) |
| Plans, not built yet | [Result comparison, next round](docs/result-comparison-next-plan.md), [universal popout windows](docs/universal-popout-windows-plan.md) |

## License

Varia SQL Manager is open source under the [MIT License](LICENSE). The third-party components a packaged copy includes,
and their licenses, are listed in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt); both files ship in every package.
