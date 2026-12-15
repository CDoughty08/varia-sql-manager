# Settings

<!-- Generated from src/shared/settings/. Regenerate with: npx vitest run tests/settings-catalog.test.ts -u -->

Settings are edited in Tools › Options. Every setting is declared once in `src/shared/settings/` (pages in `pages.ts`, one file per area,
aggregated by `catalog.ts`); defaults, bounds and the zod schemas main and the renderer validate with are built from
those declarations.

## Pages

- Environment
  - General (`environment.general`)
  - AutoRecover (`environment.autoRecover`)
  - Documents (`environment.documents`)
  - Fonts and Colors (`environment.fontsAndColors`)
  - Shortcuts (`environment.shortcuts`)
  - Product Updates (`environment.productUpdates`)
  - Live Data (`environment.liveData`)
  - Object Explorer (`environment.objectExplorer`)
  - Network (`environment.network`)
  - Connections (`environment.connections`)
  - Query History (`environment.queryHistory`)
- Text Editor
  - General (`textEditor.general`)
  - Editor Tab and Status Bar (`textEditor.editorTabAndStatusBar`)
  - Transact-SQL
    - General (`textEditor.transactSql.general`)
    - IntelliSense (`textEditor.transactSql.intelliSense`)
    - Tabs (`textEditor.transactSql.tabs`)
  - GoogleSQL
    - General (`textEditor.googleSql.general`)
  - Monaco Advanced (`textEditor.monacoAdvanced`)
  - SQL Formatting (`textEditor.sqlFormatting`)
  - Query Hints
    - General (`textEditor.queryHints.general`)
    - Inline (`textEditor.queryHints.inline`)
    - Statements (`textEditor.queryHints.statement`)
    - Tracing (`textEditor.queryHints.trace`)
    - Appearance (`textEditor.queryHints.appearance`)
    - SQL Server overrides (`textEditor.queryHints.sqlserver`)
    - BigQuery overrides (`textEditor.queryHints.bigquery`)
- Query Execution
  - General (`queryExecution.general`)
  - SQL Server
    - General (`queryExecution.sqlServer.general`)
    - Advanced (`queryExecution.sqlServer.advanced`)
  - BigQuery
    - Cost (`queryExecution.bigQuery.cost`)
    - Sessions (`queryExecution.bigQuery.sessions`)
  - Safety & Guardrails (`queryExecution.safety`)
- Query Results
  - SQL Server
    - Results to Grid (`queryResults.sqlServer.grid`)
  - BigQuery
    - Results (`queryResults.bigQuery.results`)
- SQL Server Object Explorer
  - Commands (`objectExplorer.commands`)
  - Scripting (`objectExplorer.scripting`)
- Activity Monitor (`activityMonitor`)
- SQL Server Integration Services
  - General (`integrationServices.general`)
  - Remote Execution Host (`integrationServices.remoteHost`)

A node without a page id is a category: selecting it shows its first page. Drag the navigation splitter (or resize with keyboard arrows) to adjust the rail width. The search box (Ctrl+E, ⌘E on macOS) searches across every page into grouped **Search Results** with match highlighting, and **Modified** filters to the edits not saved yet (values saved earlier, in Options or elsewhere, are not counted), each with a **Revert** button that puts back its saved value; elsewhere a row whose value differs from its default shows a dot and a button that resets it to the default. Use **Apply** to save without closing, **OK** to save and close, or **Reset Page** to restore the active page's defaults; closing with unsaved changes asks before discarding.

## Settings

### Environment › General

Includes Color theme mode cards (Dark, Light, Follow System) and the active palette selector, with live preview (stored in `appearance.json`), and the **Create Custom Theme…** and **Open Themes Folder** buttons (docs/themes/README.md).

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `environment.reduceMotionWithSystem` | Reduce motion when the system asks | Boolean | False | All | At once | Follows the operating system's reduced-motion preference: while the system asks for reduced motion, menus, dialogs and hover fills appear at once, and spinners and the live dot stop. Off, every animation plays whatever the system asks. |
| `environment.layout.panelTabs` | Show panel tabs | Boolean | False | All | At once | Window › Panel Tabs: a panel that is alone in its dock group shows its tab, which can be dragged to dock the panel elsewhere. Without it such a panel shows no tab and moves through its ⋯ menu. Panels that share a group always show their tabs. Not shown in Options. |
| `environment.statusBar.memoryNerdMetrics` | Show nerd metrics in the Memory panel | Boolean | False | All | At once | Whether the status bar's Memory panel opens its Nerd metrics section: what results hold as read and in memory, the largest results, the page codec's counters, the managed heap and what the Search Objects index holds. The section's heading opens and closes it, and Varia remembers the choice. Not shown in Options. |
| `environment.recentFiles.count` | Items shown in recently used file lists | Integer 1–24 | 10 | All | At once | How many files File › Recent Files lists. Varia SQL Manager remembers up to 50, so a larger number shows older files again. |

### Environment › AutoRecover

Copies of queries with unsaved changes, offered after Varia SQL Manager closes unexpectedly.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `environment.autoRecover.enabled` | Save AutoRecover information | Boolean | True | All | At once | Keeps a copy of each query with unsaved changes in Varia SQL Manager's profile folder, readable only by you, so a crash, a forced close or a power loss loses at most the last few minutes. The next start offers the copies in Recover Unsaved Queries. Turning it off deletes this window's copies; copies left by earlier runs are still offered. |
| `environment.autoRecover.intervalMinutes` | Save AutoRecover information every | Integer 1–60 minutes | 5 minutes | All | At once | How often AutoRecover saves the queries whose text changed since it last saved them. Greyed while `environment.autoRecover.enabled` is False. |
| `environment.autoRecover.keepDays` | Keep AutoRecover information for | Integer 1–90 days | 7 days | All | At once | How long a copy that was not recovered is kept. Older copies are deleted when Varia SQL Manager starts. Greyed while `environment.autoRecover.enabled` is False. |

### Environment › Documents

Sections: **Startup**, **Files changed outside Varia**, **Saving**.

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Startup | `environment.documents.hotExit` | Restore open queries on startup | Boolean | True | All | At once | Closing Varia SQL Manager keeps open queries, including unsaved text, tab names, tab order, exact connection targets and each query's database, in your profile folder. The next start reopens them disconnected before eligible targets reconnect. While it is False, only pinned tabs reopen, and closing asks about unsaved changes in unpinned queries. Results, live SQL sessions and unremembered passwords are never kept. |
| Files changed outside Varia | `environment.documents.detectExternalChanges` | Detect when file is changed outside the environment | Boolean | True | All | At once | When the window gets focus, checks whether another program changed or deleted an open file, and asks whether to reload a changed one. Save also asks before replacing such changes. |
| Files changed outside Varia | `environment.documents.autoReload` | Reload modified files unless there are unsaved changes | Boolean | False | All | At once | Reloads a file changed outside Varia SQL Manager without asking when its query has no unsaved changes. A query with unsaved changes still asks. Greyed while `environment.documents.detectExternalChanges` is False. |
| Saving | `environment.documents.saveWithSpecificEncoding` | Save files with a specific encoding | Boolean | False | All | At once | Saves every file in Save encoding, converting files read in another encoding. While it is False, a file keeps the encoding it was opened in, and a new query is saved as UTF-8 without a byte order mark. |
| Saving | `environment.documents.saveEncoding` | Save encoding | One of `utf8bom` (Unicode (UTF-8 with signature)), `utf8` (Unicode (UTF-8 without signature)), `utf16le` (Unicode), `utf16be` (Unicode (Big-Endian)) | Unicode (UTF-8 with signature) | All | At once | The encoding every file is saved in while Save files with a specific encoding is True. Unicode is UTF-16 little-endian. Greyed while `environment.documents.saveWithSpecificEncoding` is False. |

### Environment › Fonts and Colors

Colors come from the color theme (View › Theme).

Sections: **Text Editor**.

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Text Editor | `environment.fonts.editorFontSize` | Size | Integer 8–72 px | 13 px | All | At once | The query editor's font size, in CSS pixels. |

### Environment › Shortcuts

Keyboard and mouse shortcuts: the defaults, your changes, and the scope each works in. Changes apply when you choose OK. Copy on a row copies its columns as shown. Not settings: a table of the shortcuts of every command above an inspector, with mouse gestures beside them. They are stored in `shortcuts.json`, not `settings.json` (docs/commands.md lists the defaults).

_No settings yet._

### Environment › Product Updates

How Varia SQL Manager finds, downloads and installs new releases.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `environment.updates.checkAutomatically` | Automatically check for updates | Boolean | True | All | At once | Checks Varia SQL Manager's releases on GitHub shortly after start-up and every four hours while it runs. Help › Check for Updates checks at any time. The check reads one small file from github.com through the Update checks route of Environment › Network and sends nothing about you or your servers. |
| `environment.updates.downloadAutomatically` | Automatically download updates | Boolean | True | All | At once | Downloads a new release in the background as soon as a check finds it, and verifies it against the release's checksum; the status bar shows its progress. Nothing installs until you choose Restart to Update. While it is False, the status bar offers the update and Help › Download Update downloads it. macOS builds do not download updates (they are not code signed): there a check only says that a release exists, whatever this is set to. Greyed while `environment.updates.checkAutomatically` is False. |

### Environment › Live Data

Live views, such as the Activity Monitor and Fleet Job Activity: when they pause while hidden, how much chart history they keep, and Fleet polling bounds.

Sections: **Hidden views** (Live views in tabs that are not shown, or in a minimized window), **Object Explorer**, **Charts**, **Fleet Job Activity** (Live-subscription cap and polling interval for Fleet Job Activity Monitor).

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Hidden views | `liveData.pauseWhenHidden` | Pause live views that are hidden | Boolean | True | All | At once | Pauses queries for tabs hidden by another tab or a maximized group, and for minimized windows. Turn this off to keep those views running. Switching to SSIS Studio alone keeps selected docked views refreshing every 30 seconds or less often, even past the stop delay. |
| Hidden views | `liveData.pauseAfterSeconds` | Pause after hidden for | Integer 1–60 seconds | 2 seconds | All | At once | How long a live view stays hidden before its queries stop, so switching tabs for a moment loses no samples. Greyed while `liveData.pauseWhenHidden` is False. |
| Hidden views | `liveData.stopAfterHiddenMinutes` | Stop after hidden for | Integer 1–60 minutes | 5 minutes | All | At once | How long a paused, hidden live view keeps its subscription before it ends it and frees what the backend holds for it. Showing the view again starts a new subscription; its history is kept. Greyed while `liveData.pauseWhenHidden` is False. |
| Object Explorer | `liveData.explorerStatus` | Show live status in Object Explorer | Boolean | True | All | At once | While Object Explorer shows, reads each connected server's database states, restore progress, running SQL Server Agent jobs and availability group health every few seconds, on one session of its own per server, and each BigQuery connection's running jobs (a free job listing, never a query), and shows them as chips on the nodes. It pauses while Object Explorer or the window is hidden, and never reloads the tree. While it is False, nodes show only what their list said when it loaded. |
| Charts | `liveData.historyMinutes` | Keep chart history for | Integer 5–120 minutes | 60 minutes | All | At once | How far back each live view's charts reach. History is kept in memory only (at most 7,200 samples a chart, 4 MiB a view and 32 MiB in all; the newest samples are kept), never on disk, and is lost when the window reloads. |
| Fleet Job Activity | `liveData.fleetMaxServers` | Max active servers | Integer 1–24 servers | 16 servers | All | At once | Maximum number of connected Agent-capable SQL Servers that Fleet Job Activity Monitor subscribes to at once (1 to 24, default 16). Additional eligible servers wait as overflow so the live-stream budget stays protected. |
| Fleet Job Activity | `liveData.fleetPollIntervalSeconds` | Poll interval | Integer 15–300 seconds | 15 seconds | All | At once | How often Fleet Job Activity Monitor samples each active server's jobs (15 to 300 seconds, default 15 seconds). The Agent service probe polls at 30 seconds or slower. |

### Environment › Object Explorer

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `objectExplorer.followActiveQuery` | Follow active query | Boolean | True | All | At once | When switching query tabs, bring the server into view if its header is off-screen. |
| `objectExplorer.autoExpandSingleChild` | Auto-expand single children | Boolean | True | All | At once | When you expand a node whose only child can expand too, keep expanding down to the first node with more than one child, and select it. Each level loads as it goes; selecting another row stops it. |
| `objectExplorer.pinnedServerHeadersTop` | Pinned server headers at top | Integer 0–10 | 2 | All | At once | Maximum number of off-screen server headers to show at the top of the tree. Choose 0 to hide this edge. A short pane may fit fewer headers. |
| `objectExplorer.pinnedServerHeadersBottom` | Pinned server headers at bottom | Integer 0–10 | 2 | All | At once | Maximum number of off-screen server headers to show at the bottom of the tree. Choose 0 to hide this edge. A short pane may fit fewer headers. |
| `objectExplorer.groupConnectionsByFolder` | Group connections by folder | Boolean | False | All | At once | Group connected and remembered servers under their Connection Folders in Object Explorer. Connections without a folder stay at the top level. |

### Environment › Network

How Varia SQL Manager reaches BigQuery, Microsoft Entra sign-in and its update checks through a proxy. New requests use a change at once; open connections keep theirs until they close.

Sections: **Default route** (What every kind of traffic uses unless Per use says otherwise), **Per use** (Each kind of traffic can take its own route).

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Default route | `environment.network.proxy` | Proxy | One of `automatic` (Automatic (system settings)), `none` (None (connect directly)), `manual` (Proxy server below) | Automatic (system settings) | All | At once | How BigQuery, Microsoft Entra sign-in and update checks reach the internet. Automatic follows the operating system's proxy settings, including a proxy auto-configuration (PAC) script; on Linux, the desktop's settings or the HTTPS_PROXY and NO_PROXY variables. None connects directly. Proxy server below uses the Proxy server and Bypass settings. Instance metadata and this computer are always reached directly. SQL Server connections never use a proxy. |
| Default route | `environment.network.proxyServer` | Proxy server | Text, at most 512 characters | (empty) | All | At once | The proxy that Proxy server below uses: http://, https:// (TLS to the proxy), socks4:// or socks5://, a host and a port, such as http://proxy.example.com:8080. Without a scheme it is http. A proxy that asks for a user name and password signs in with Proxy sign-in below. While it is empty, Proxy server below behaves as Automatic. |
| Default route | `environment.network.proxyBypass` | Bypass proxy for | Text, at most 2,048 characters | (empty) | All | At once | Hosts Proxy server below reaches directly, separated by semicolons: a host name, *.domain or .domain for a domain and its subdomains, an address, or &lt;local> for names without a dot. Automatic uses the system's own exceptions instead. |
| Default route | `environment.network.proxyIntegratedSignIn` | Sign in to the proxy as the signed-in user | Boolean | True | All | At once | When a proxy asks who you are, answers as the user signed in to the computer (Windows sign-in, or a Kerberos ticket on macOS and Linux) for BigQuery and Microsoft Entra sign-in. It answers only Negotiate, Kerberos and NTLM challenges, never sending a password. A Proxy sign-in below is used instead for the proxies the routes name. Update checks always answer such challenges as Chromium does. |
| Per use | `environment.network.bigQuery` | BigQuery | One of `default` (Use the Proxy setting), `automatic` (Automatic (system settings)), `none` (None (connect directly)), `manual` (Proxy server below) | Use the Proxy setting | All | At once | How Varia reaches the network for BigQuery (its API, and Google sign-in and token requests). Use the Proxy setting follows Proxy above; the other choices override it for BigQuery (its API, and Google sign-in and token requests) alone. Proxy server below uses the Proxy server and Bypass settings. |
| Per use | `environment.network.bigQueryStorage` | BigQuery Storage Read | One of `default` (Use the Proxy setting), `automatic` (Automatic (system settings)), `none` (None (connect directly)), `manual` (Proxy server below) | Use the Proxy setting | All | At once | How Varia reaches the network for BigQuery Storage Read (the fast gRPC result reader over HTTP/2). Use the Proxy setting follows Proxy above; the other choices override it for BigQuery Storage Read (the fast gRPC result reader over HTTP/2) alone. Proxy server below uses the Proxy server and Bypass settings. |
| Per use | `environment.network.entra` | Microsoft Entra sign-in | One of `default` (Use the Proxy setting), `automatic` (Automatic (system settings)), `none` (None (connect directly)), `manual` (Proxy server below) | Use the Proxy setting | All | At once | How Varia reaches the network for Microsoft Entra sign-in. Use the Proxy setting follows Proxy above; the other choices override it for Microsoft Entra sign-in alone. Proxy server below uses the Proxy server and Bypass settings. |
| Per use | `environment.network.updates` | Update checks | One of `default` (Use the Proxy setting), `automatic` (Automatic (system settings)), `none` (None (connect directly)), `manual` (Proxy server below) | Use the Proxy setting | All | At once | How Varia reaches the network for update checks and downloads. Use the Proxy setting follows Proxy above; the other choices override it for update checks and downloads alone. Proxy server below uses the Proxy server and Bypass settings. |

### Environment › Connections

How remembered connection targets reconnect when the workspace opens.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `environment.connections.autoReconnect` | Automatically reconnect on startup | Boolean | True | All | At once | Makes one background attempt to reconnect remembered targets that were left connected. Each connection can use this default, turn automatic reconnect On, or turn it Off. Explicitly disconnected targets stay disconnected. Reconnect uses existing credentials or silent sign-in, never opens browser sign-in, and never runs query text. |

### Environment › Query History

Opt-in encrypted local history of executed SQL Server and BigQuery queries. When OS disk encryption is unavailable, history stays strictly in memory for the current session.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `environment.queryHistory.enabled` | Record executed queries | Boolean | False | All | At once | Records executed SQL Server and BigQuery queries in local encrypted history. Credential-bearing DDL literals are redacted before storage, and no connection passwords or result rows are stored. When OS disk encryption is unavailable, history stays strictly in memory for the current session. |
| `environment.queryHistory.maxEntries` | Maximum history entries | Integer 100–5,000 | 1,000 | All | At once | Maximum number of executed queries kept in local query history. Oldest unpinned entries are evicted first when the limit is reached. Greyed while `environment.queryHistory.enabled` is False. |
| `environment.queryHistory.maxPayloadMiB` | Maximum SQL payload size | Integer 16–256 MiB | 64 MiB | All | At once | Maximum total uncompressed SQL text kept across local query history entries. Oldest unpinned entries are evicted first when this budget is exceeded. Greyed while `environment.queryHistory.enabled` is False. |
| `environment.queryHistory.recordFailedQueries` | Record failed and cancelled queries | Boolean | True | All | At once | Includes queries that ended with an error or were cancelled in local query history alongside succeeded executions. Greyed while `environment.queryHistory.enabled` is False. |

### Text Editor › General

Sections: **Settings**, **Display**.

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Settings | `textEditor.dragAndDrop` | Enable mouse click to perform drag-and-drop text editing | Boolean | True | All | At once | Selected text can be dragged to move it, or copied with Ctrl held (Option on macOS). |
| Settings | `textEditor.multiCursorModifier` | Add a cursor with | One of `alt` (Alt+Click (Option on macOS)), `ctrlCmd` (Ctrl+Click (Command on macOS)) | Alt+Click (Option on macOS) | All | At once | The modifier that adds another cursor where you click in the query editor. The mouse gestures list shows it too. |
| Settings | `textEditor.delimiterHighlighting` | Automatic delimiter highlighting | Boolean | True | All | At once | Highlights the bracket or parenthesis that matches the one at the caret. Large values opened from the results never match brackets. |
| Display | `textEditor.highlightCurrentLine` | Highlight current line | Boolean | True | All | At once | Highlights the line that holds the caret. |

### Text Editor › Editor Tab and Status Bar

Active tab emphasis, query dialect icons, and the query window's status bar. A property grid: 1-click True/False switches, values that differ from their default in bold with per-row reset.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `textEditor.statusBar.executionTime` | Display execution time | One of `elapsed` (Elapsed), `end` (End), `none` (None) | Elapsed | All | At once | Select type of time display to include on the query window status bar: how long the query has run or ran (Elapsed), or the time its last execution ended (End). Without that bar the results head shows how long the query ran and when it ended. Greyed while `textEditor.statusBar.queryWindow` is False. |
| `textEditor.statusBar.showDatabase` | Include database name | Boolean | True | All | At once | Include the database name on the status bar. |
| `textEditor.statusBar.showLogin` | Include login name | Boolean | True | All | At once | Include login information on the status bar: the login and session id, `login (SPID)`, of the query's last execution. |
| `textEditor.statusBar.showRowCount` | Include row count | Boolean | True | All | At once | Include count of returned rows on the query window status bar. Without that bar the results head shows the rows. Greyed while `textEditor.statusBar.queryWindow` is False. |
| `textEditor.statusBar.showServer` | Include server name | Boolean | True | All | At once | Include server name on the status bar, with the server's major and minor version. |
| `textEditor.statusBar.queryWindow` | Show query window status bar | Boolean | False | All | At once | Shows the active query’s state, server, login, database, time and row count around the main editor area. When off, the window status bar shows connection details and the output toolbar shows the run summary. Separate query windows keep their own footer. |
| `textEditor.statusBar.location` | Status bar location | One of `bottom` (Bottom), `top` (Top) | Bottom | All | At once | Place the status bar above the main editor area or below it, including any visible output. Greyed while `textEditor.statusBar.queryWindow` is False. |
| `textEditor.editorTab.activeTabEmphasis` | Active tab emphasis | One of `abCombined` (Bottom Bar + Accent Wash), `bottomBar` (Bottom Bar), `accentWash` (Accent Wash + Frame), `floatingPill` (Floating Pill), `leftBar` (Left Accent Bar), `contrastSplit` (Top Focus / Bottom Connection), `baseline` (Classic Bold Only) | Bottom Bar + Accent Wash | All | At once | Visual emphasis applied to the active tab in each editor group. |
| `textEditor.editorTab.indicatorColorMode` | Focus indicator color | One of `themeAccent` (Theme Accent), `connectionColor` (Connection Color), `custom` (Custom) | Theme Accent | All | At once | Color used for the active tab focus indicator, wash, and frame. |
| `textEditor.editorTab.indicatorCustomColor` | Custom indicator color | Text, at most 7 characters | #5da9e9 | All | At once | Hex color (#rrggbb) used for the active tab indicator when Focus indicator color is set to Custom. |
| `textEditor.editorTab.indicatorThicknessPx` | Indicator thickness | One of `1.5` (1.5 px), `2` (2 px), `2.5` (2.5 px), `3` (3 px), `3.5` (3.5 px), `4` (4 px) | 2.5 px | All | At once | Thickness in pixels of the active tab focus indicator bar. |
| `textEditor.editorTab.activeWashOpacity` | Active tab wash opacity | Integer 0–30 % | 13 % | All | At once | Tint opacity blended onto the active tab background, capped at 30% to preserve text contrast. Shown after the field: max 30% for contrast. |
| `textEditor.editorTab.activeFrameOpacity` | Active frame opacity | Integer 0–80 % | 36 % | All | At once | Opacity of the active tab side hairlines or floating pill outline ring. |
| `textEditor.editorTab.inactiveTabOpacity` | Inactive tab opacity | Integer 45–100 % | 74 % | All | At once | Opacity of inactive editor tabs relative to the active tab. |
| `textEditor.editorTab.inactiveConnectionStripeOpacity` | Inactive connection stripe opacity | Integer 0–100 % | 32 % | All | At once | Opacity of the connection color stripe on inactive tabs. |
| `textEditor.editorTab.unfocusedSplitEmphasis` | Unfocused split group emphasis | One of `muted` (Muted), `minimal` (Minimal), `matchActive` (Match Active) | Muted | All | At once | How the active tab in an unfocused split editor group is emphasized relative to the focused group. |
| `textEditor.editorTab.showDialectIcons` | Show dialect icons on query tabs | Boolean | True | All | At once | Show distinct SQL Server, BigQuery, and Cross-Engine dialect icons on query tabs. |
| `textEditor.editorTab.dialectIconColoring` | Dialect icon coloring | One of `dialectTinted` (Dialect-tinted), `monochrome` (Monochrome) | Dialect-tinted | All | At once | Tint query tab dialect icons by SQL engine or render them in monochrome. |

### Text Editor › Transact-SQL › General

Sections: **Settings**, **Display**.

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Settings | `textEditor.sql.wordWrap` | Word wrap | Boolean | False | All | At once | Wraps long lines at the edge of the editor instead of scrolling. Edit › Advanced › Word Wrap changes it too (Alt+Z on Windows and Linux). |
| Display | `textEditor.sql.viewWhiteSpace` | View white space | Boolean | False | All | At once | Shows spaces as dots and tabs as arrows. Edit › Advanced › View White Space changes it; Options has no row for it. Not shown in Options. |
| Display | `textEditor.sql.lineNumbers` | Line numbers | Boolean | True | All | At once | Shows line numbers beside the query text. |

### Text Editor › Transact-SQL › IntelliSense

Sections: **IntelliSense**.

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| IntelliSense | `textEditor.sql.errorChecking` | Enable error checking | Boolean | True | All | At once | Checks query syntax and database object references while editing. Red underlines mark errors and yellow underlines mark warnings. Analysis does not execute the query. |

### Text Editor › Transact-SQL › Tabs

Sections: **Tab**.

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Tab | `textEditor.sql.tabSize` | Tab size | Integer 1–60 | 4 | All | At once | The number of columns a tab character takes. |
| Tab | `textEditor.sql.indentSize` | Indent size | Integer 1–60 | 4 | All | At once | The number of columns Tab and automatic indentation indent by. |
| Tab | `textEditor.sql.tabs` | Tab characters | One of `spaces` (Insert spaces), `tabs` (Keep tabs) | Keep tabs | All | At once | Whether Tab and indentation insert spaces or tab characters. The indentation already in a query is not detected. |

### Text Editor › GoogleSQL › General

BigQuery query tabs.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `textEditor.googleSql.dryRunDiagnostics` | Check queries with a dry run while editing | Boolean | True | All | At once | After a pause in typing, a free BigQuery dry run marks the query's error at its line and column and updates the estimate beside Execute. A dry run sends the query text to Google, as Execute does; it runs nothing and bills nothing. Off, Execute still dry-runs the query for its estimate. |
| `textEditor.googleSql.costHygieneHints` | Show free cost-hygiene hints while editing | Boolean | True | All | At once | Inspects GoogleSQL queries against Varia's indexed BigQuery metadata (0 bytes billed) to show calm editor hints for unfiltered partitioned tables, SELECT * on wide tables (with a one-click Expand SELECT * Quick Fix), and non-leading clustering column filters. |
| `textEditor.googleSql.jitHydrate` | Fetch schemas on demand for tables without indexed columns | Boolean | True | All | At once | When a query references a table or routine in an indexed project whose columns have not been read yet (still in Wave 3 or stopped at the RAM cap), IntelliSense fetches just that object's schema with a free tables.get or routines.get metadata call and caches it in memory. Nothing runs or bills in BigQuery. Unstarred external projects are never fetched automatically; they offer one-click Fetch schema (free) and Star project actions. |
| `textEditor.googleSql.bulkIndex` | Read the search index’s details with billed INFORMATION_SCHEMA queries | Boolean | False | All | At once | A full build of a BigQuery connection's Search Objects index reads columns, view text and routine bodies with three region-scoped INFORMATION_SCHEMA queries per location instead of one free call per object, which is faster for large projects. BigQuery bills each query at least 10 MiB per view it reads, never from cache, so every build first makes a free estimate and goes through the cost prompts as Execute does: it asks when the estimate is above the threshold or may be low, and the build's queries together never bill more than the estimate. Off, the index reads only free metadata calls. |

### Text Editor › Monaco Advanced

Fine-grained Monaco editor appearance, highlighting, guides, minimap, and editing behavior. Changes apply to all query editors immediately.

Sections: **Highlights & Selection** (Matching text highlights, bracket pairs, and active line styling), **Cursor & Caret** (Caret shape, blink animation, scrolling margin, and multi-cursor behavior), **Display & Typography** (Line spacing, ligatures, whitespace, control characters, and vertical ruler), **Guides, Folding & Sticky Scroll** (Indent guides, bracket guides, code folding, and sticky scope headers), **Minimap & Scrolling** (Script overview minimap and smooth or fast scroll behavior), **Line Numbers & Word Wrap** (Gutter numbering modes and line-wrapping behavior), **Editing, Auto-Closing & Find** (Auto-closing delimiters, line clipboard, IntelliSense triggers, and Find behavior).

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Highlights & Selection | `textEditor.monaco.selectionHighlight` | Highlight matching selections | Boolean | True | All | At once | Highlights other occurrences of the currently selected text across the open file and marks their positions on the scrollbar overview ruler. |
| Highlights & Selection | `textEditor.monaco.selectedTextMatchMode` | Selection highlight & match mode | One of `caseInsensitive` (Case-insensitive), `caseSensitive` (Case-sensitive), `findOptions` (Follow Find) | Case-insensitive | All | At once | Controls how matching selections and Add Selection To Next Find Match compare text. Case-insensitive is the default so SQL identifiers match regardless of casing. |
| Highlights & Selection | `textEditor.monaco.selectionHighlightMultiline` | Highlight multi-line selections | Boolean | False | All | At once | Also highlights matching occurrences when the current selection spans multiple lines. Greyed while `textEditor.monaco.selectionHighlight` is False. |
| Highlights & Selection | `textEditor.monaco.occurrencesHighlight` | Highlight symbol at cursor | One of `off` (Off), `singleFile` (Single file) | Off | All | At once | Highlights other occurrences of the word at the caret even when nothing is selected. |
| Highlights & Selection | `textEditor.monaco.bracketPairColorization` | Colorize bracket pairs | Boolean | True | All | At once | Colors matching parentheses and square brackets by nesting depth using the active theme's bracket colors. Large values opened from results stay uncolored. |
| Highlights & Selection | `textEditor.monaco.matchBracketsMode` | Bracket matching trigger | One of `always` (Always), `near` (Near bracket) | Always | All | At once | When Text Editor › General › Automatic delimiter highlighting is on, highlights matching brackets anywhere inside them (Always) or only when the caret is beside a bracket (Near bracket). |
| Highlights & Selection | `textEditor.monaco.lineHighlightStyle` | Current line highlight scope | One of `line` (Line), `gutter` (Gutter), `all` (Line + Gutter), `none` (None) | Line | All | At once | Controls where the current-line highlight appears while Text Editor › General › Highlight current line is enabled. |
| Highlights & Selection | `textEditor.monaco.roundedSelection` | Rounded selection corners | Boolean | True | All | At once | Draws text selections with softly rounded corners. |
| Cursor & Caret | `textEditor.monaco.cursorStyle` | Cursor style | One of `line` (Line), `line-thin` (Line (thin)), `block` (Block), `block-outline` (Block (outline)), `underline` (Underline), `underline-thin` (Underline (thin)) | Line | All | At once | Shape of the editor caret in Insert mode. Overtype mode continues to use a block caret. |
| Cursor & Caret | `textEditor.monaco.cursorBlinking` | Cursor blinking | One of `blink` (Blink), `smooth` (Smooth), `phase` (Phase), `expand` (Expand), `solid` (Solid) | Blink | All | At once | Animation style of the editor caret. |
| Cursor & Caret | `textEditor.monaco.cursorSmoothCaretAnimation` | Smooth caret animation | One of `off` (Off), `explicit` (Explicit), `on` (On) | Off | All | At once | Animates the caret smoothly when moving between positions in the editor. |
| Cursor & Caret | `textEditor.monaco.cursorWidth` | Cursor line width | Integer 0–8 px | 0 px | All | At once | Width of the line caret in pixels when Cursor style is Line. Set to 0 to use Monaco's default width. Shown after the field: 0 = default. |
| Cursor & Caret | `textEditor.monaco.cursorSurroundingLines` | Cursor surrounding lines | Integer 0–20 lines | 0 lines | All | At once | Minimum number of leading and trailing lines kept visible around the caret while scrolling. |
| Cursor & Caret | `textEditor.monaco.multiCursorPaste` | Multi-cursor paste mode | One of `spread` (Spread), `full` (Full) | Spread | All | At once | When pasting text whose line count matches the number of cursors, Spread inserts one line per cursor and Full pastes the entire clipboard at every cursor. |
| Display & Typography | `textEditor.monaco.lineHeight` | Line height | Integer 0–48 px | 0 px | All | At once | Fixed line height in pixels for the query editor (8–48 px; positive values below 8 clamp to 8 px). Set to 0 to compute automatically from the editor font size. Shown after the field: 0 = auto (8–48 px). |
| Display & Typography | `textEditor.monaco.letterSpacing` | Letter spacing | Integer -2–10 px | 0 px | All | At once | Extra horizontal spacing between characters in pixels. |
| Display & Typography | `textEditor.monaco.fontLigatures` | Enable font ligatures | Boolean | False | All | At once | Combines multi-character SQL operators such as &lt;=, >=, &lt;> and != into single glyphs when the editor font supports them. |
| Display & Typography | `textEditor.monaco.mouseWheelZoom` | Zoom font with wheel | Boolean | True | All | At once | Hold Ctrl (Command on macOS) and turn the scroll wheel to zoom the editor font size. |
| Display & Typography | `textEditor.monaco.renderWhitespace` | Render whitespace | One of `none` (None), `boundary` (Boundary), `selection` (Selection), `trailing` (Trailing), `all` (All) | None | All | At once | Controls when spaces (dots) and tabs (arrows) are drawn. Edit › Advanced › View White Space overrides this to All while checked. |
| Display & Typography | `textEditor.monaco.renderControlCharacters` | Render control characters | Boolean | False | All | At once | Displays hidden non-printable control characters in query text. |
| Display & Typography | `textEditor.monaco.rulerColumn` | Vertical ruler column | Integer 0–240 cols | 0 cols | All | At once | Draws a vertical guide line at the given character column (for example 80 or 120). Set to 0 to hide. Shown after the field: 0 = off. |
| Guides, Folding & Sticky Scroll | `textEditor.monaco.indentGuides` | Show indentation guides | Boolean | True | All | At once | Draws subtle vertical lines at each indentation level. |
| Guides, Folding & Sticky Scroll | `textEditor.monaco.highlightActiveIndentGuide` | Highlight active indent guide | Boolean | True | All | At once | Emphasizes the indentation guide for the block holding the caret. Greyed while `textEditor.monaco.indentGuides` is False. |
| Guides, Folding & Sticky Scroll | `textEditor.monaco.bracketPairGuides` | Bracket pair guides | One of `off` (Off), `active` (Active), `all` (All) | Off | All | At once | Draws guides connecting matching bracket pairs across indented blocks and subqueries. |
| Guides, Folding & Sticky Scroll | `textEditor.monaco.folding` | Enable code folding | Boolean | True | All | At once | Allows collapsing and expanding indented blocks and multi-line regions from the editor gutter. |
| Guides, Folding & Sticky Scroll | `textEditor.monaco.showFoldingControls` | Show folding controls | One of `mouseover` (On hover), `always` (Always), `never` (Never) | On hover | All | At once | Controls when fold chevrons appear in the editor gutter. Greyed while `textEditor.monaco.folding` is False. |
| Guides, Folding & Sticky Scroll | `textEditor.monaco.stickyScroll` | Enable sticky scroll | Boolean | False | All | At once | Pins enclosing indented blocks and scope headers at the top of the editor while scrolling long scripts. |
| Guides, Folding & Sticky Scroll | `textEditor.monaco.stickyScrollMaxLines` | Sticky scroll maximum lines | Integer 1–10 lines | 5 lines | All | At once | Maximum number of pinned scope header lines shown at the top of the editor. Greyed while `textEditor.monaco.stickyScroll` is False. |
| Minimap & Scrolling | `textEditor.monaco.minimapEnabled` | Show minimap | Boolean | False | All | At once | Shows a miniature overview of the script beside the vertical scrollbar. |
| Minimap & Scrolling | `textEditor.monaco.minimapSide` | Minimap side | One of `right` (Right), `left` (Left) | Right | All | At once | Which side of the query editor displays the minimap. Greyed while `textEditor.monaco.minimapEnabled` is False. |
| Minimap & Scrolling | `textEditor.monaco.minimapRenderCharacters` | Render characters in minimap | Boolean | True | All | At once | Draws tiny characters instead of solid color blocks in the minimap. Greyed while `textEditor.monaco.minimapEnabled` is False. |
| Minimap & Scrolling | `textEditor.monaco.minimapShowSlider` | Minimap viewport slider | One of `mouseover` (On hover), `always` (Always) | On hover | All | At once | Controls whether the minimap viewport slider shows only on hover or always. Greyed while `textEditor.monaco.minimapEnabled` is False. |
| Minimap & Scrolling | `textEditor.monaco.smoothScrolling` | Smooth scrolling | Boolean | False | All | At once | Animates scrolling smoothly instead of stepping line by line. |
| Minimap & Scrolling | `textEditor.monaco.scrollBeyondLastLine` | Scroll beyond last line | Boolean | False | All | At once | Allows scrolling past the final line of a script so the bottom lines can sit near the top of the viewport. |
| Minimap & Scrolling | `textEditor.monaco.fastScrollSensitivity` | Fast scroll multiplier | Integer 1–10 | 5 | All | At once | Scrolling speed multiplier when holding Alt (Option on macOS) while turning the scroll wheel. Shown after the field: Alt / Option + wheel. |
| Line Numbers & Word Wrap | `textEditor.monaco.lineNumbersStyle` | Line number style | One of `on` (Absolute), `relative` (Relative), `interval` (Interval) | Absolute | All | At once | How line numbers are formatted when Line numbers is on (Text Editor › Transact-SQL › General). Relative shows distance from the current line; Interval numbers every tenth line. |
| Line Numbers & Word Wrap | `textEditor.monaco.wordWrapMode` | Word wrap mode | One of `on` (Viewport edge), `wordWrapColumn` (At wrap column), `bounded` (Bounded (min of both)) | Viewport edge | All | At once | How long lines wrap when Word wrap is enabled (Text Editor › Transact-SQL › General, or Alt+Z on Windows and Linux). |
| Line Numbers & Word Wrap | `textEditor.monaco.wordWrapColumn` | Word wrap column | Integer 40–240 chars | 80 chars | All | At once | Column at which lines wrap when Word wrap mode is At wrap column or Bounded. |
| Line Numbers & Word Wrap | `textEditor.monaco.wrappingIndent` | Wrapped line indentation | One of `none` (None), `same` (Same), `indent` (Indent), `deepIndent` (Deep) | Same | All | At once | Indentation applied to soft-wrapped continuation lines. |
| Editing, Auto-Closing & Find | `textEditor.monaco.autoClosingBrackets` | Auto-closing brackets | One of `languageDefined` (Language defined), `always` (Always), `beforeWhitespace` (Before whitespace), `never` (Never) | Language defined | All | At once | Controls whether typing an opening bracket automatically inserts its matching closing bracket. |
| Editing, Auto-Closing & Find | `textEditor.monaco.autoClosingQuotes` | Auto-closing quotes | One of `languageDefined` (Language defined), `always` (Always), `beforeWhitespace` (Before whitespace), `never` (Never) | Language defined | All | At once | Controls whether typing an opening quote automatically inserts its matching closing quote. |
| Editing, Auto-Closing & Find | `textEditor.monaco.autoSurround` | Auto-surround selection | One of `languageDefined` (Language defined), `quotes` (Quotes only), `brackets` (Brackets only), `never` (Never) | Language defined | All | At once | Controls whether typing a quote or bracket while text is selected wraps the selection instead of replacing it. |
| Editing, Auto-Closing & Find | `textEditor.monaco.autoIndent` | Auto-indent | One of `none` (None), `keep` (Keep), `brackets` (Brackets), `advanced` (Advanced), `full` (Full) | Advanced | All | At once | Controls how Monaco adjusts indentation automatically as you type, paste, or move lines. |
| Editing, Auto-Closing & Find | `textEditor.monaco.emptySelectionClipboard` | Copy/cut current line when nothing is selected | Boolean | True | All | At once | Pressing Ctrl+C or Ctrl+X (Command+C or Command+X on macOS) with nothing selected copies or cuts the entire current line. |
| Editing, Auto-Closing & Find | `textEditor.monaco.acceptSuggestionOnEnter` | Accept IntelliSense suggestion on Enter | One of `off` (Off), `smart` (Smart), `on` (On) | Smart | All | At once | Whether pressing Enter accepts the highlighted IntelliSense suggestion (Tab always accepts). Smart accepts it unless the list opened as you typed and accepting would only keep what you typed: the suggestion is your word with different case or brackets, or your word may be a new name (such as the o in FROM dbo.Orders o) and you have not moved through the list. Enter then starts a new line. A list you open yourself (Trigger Suggest) always accepts. On always accepts; Off leaves Enter for new lines. |
| Editing, Auto-Closing & Find | `textEditor.monaco.wordBasedSuggestions` | Document word suggestions | One of `off` (Off), `currentDocument` (Current query), `matchingDocuments` (Open queries) | Off | All | At once | Suggests plain words from your script alongside SQL IntelliSense. Off by default to keep SQL completions focused. |
| Editing, Auto-Closing & Find | `textEditor.monaco.findLoop` | Wrap Find around document ends | Boolean | True | All | At once | Wraps Find Next and Find Previous automatically when reaching the start or end of the file. |
| Editing, Auto-Closing & Find | `textEditor.monaco.autoFindInSelection` | Auto-scope Find to selection | One of `never` (Never), `multiline` (Multi-line), `always` (Always) | Multi-line | All | At once | Automatically turns on Find in Selection when opening Find while text is selected. |

### Text Editor › SQL Formatting

Configure all-dialect SQL formatting profiles, dialect-split rules, live preview, folder trust, and engine behavior for SQL Server and BigQuery.

Sections: **Engine behavior** (Safety verification, lint mode, rewrite confirmation, and automatic formatting triggers kept outside profiles).

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Engine behavior | `textEditor.sqlFormatting.parseFailurePolicy` | Parse failure policy | One of `skipStatement` (Skip failing statement), `casingOnly` (Casing only), `abort` (Abort formatting) | Skip failing statement | All | At once | How the formatter handles a statement with syntax errors: skip only that statement, apply safe token-level casing only, or abort the entire format. Named "SQL formatting parse failure policy" outside its section. |
| Engine behavior | `textEditor.sqlFormatting.verifyFormattingOutput` | Verify formatting output | Boolean | True | All | At once | Run full dialect-aware token verification and 2nd-pass idempotence checks before applying formatted SQL; aborts safely and keeps source text unchanged on any mismatch. Named "Verify SQL formatting output" outside its section. |
| Engine behavior | `textEditor.sqlFormatting.lintOnlyMode` | Lint-only mode (report without editing) | Boolean | False | All | At once | Inspect and report formatting differences, conflicts, and diagnostics without modifying editor text. Named "SQL formatting lint-only mode" outside its section. |
| Engine behavior | `textEditor.sqlFormatting.confirmRewriteDiff` | Confirm before applying Rewrite rules | Boolean | False | All | At once | Ask for confirmation whenever a format run applies Rewrite-class changes such as WHERE anchors, column qualification, or identifier casing. Named "Confirm SQL formatting Rewrite rules" outside its section. |
| Engine behavior | `textEditor.sqlFormatting.formatOnSave` | Format on save | Boolean | False | All | At once | Automatically format already-saved SQL query files before writing to disk on Save, Save All, or close-prompt Save using the tab's resolved formatting profile. Skips untitled first saves and Save As, and reverts the format edit if a save prompt is cancelled. Named "Format SQL on save" outside its section. |
| Engine behavior | `textEditor.sqlFormatting.formatOnPaste` | Format on paste | Boolean | False | All | At once | Automatically format pasted SQL text in query editors using the tab's resolved formatting profile. Named "Format SQL on paste" outside its section. |
| Engine behavior | `textEditor.sqlFormatting.formatOnExecute` | Format on execute | Boolean | False | All | At once | Automatically format the active query document before executing it. Named "Format SQL on execute" outside its section. |
| Engine behavior | `textEditor.sqlFormatting.trimTrailingWhitespace` | Trim trailing whitespace | Boolean | True | All | At once | Remove trailing spaces and tabs from lines when formatting SQL. Named "Trim trailing whitespace when formatting SQL" outside its section. |
| Engine behavior | `textEditor.sqlFormatting.insertFinalNewline` | Insert final newline | Boolean | True | All | At once | Ensure formatted SQL documents end with a trailing newline. Named "Insert final newline when formatting SQL" outside its section. |
| Engine behavior | `textEditor.sqlFormatting.lineEndings` | Line endings | One of `preserve` (Preserve), `lf` (LF (\n)), `crlf` (CRLF (\r\n)) | Preserve | All | At once | Preserve the document's existing line endings or normalize formatted output to LF or CRLF. Named "SQL formatting line endings" outside its section. |

### Text Editor › Query Hints › General

Show information alongside SQL without changing the query. Hints use local analysis and available metadata.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `textEditor.queryHints.enabled` | Enable query hints | Boolean | True | All | At once | Turn query hints on or off for all editors. Turning them off keeps your preferences. |
| `textEditor.queryHints.defaultMode` | Default visibility | One of `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Smart | All | At once | Smart picks useful sites for each hint. On demand waits for Show hints now or the hold gesture. |
| `textEditor.queryHints.typingPause` | Typing pause | Integer 100–5,000 ms | 500 ms | All | At once | Wait this long after typing before refreshing hints. |
| `textEditor.queryHints.hold` | Hold to reveal | One of `none` (Use the command only), `altShift` (Alt + Shift), `ctrlAlt` (Ctrl + Alt) | Use the command only | All | At once | Temporarily reveal eligible hints while holding these keys. Show hints now also works without a gesture. |
| `textEditor.queryHints.maxItems` | Maximum items to display | Integer 100–2,000 | 2,000 | All | At once | Hide hints when the local analysis contains more items than this limit. Also cap the number of visible labels. |
| `textEditor.queryHints.localInference` | Use local type inference | Boolean | True | All | At once | Infer types locally from the SQL and metadata already available to the editor. |

### Text Editor › Query Hints › Inline

Choose what to show beside each expression. Complex expressions can have unknown types and receive no label.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `textEditor.queryHints.outputType.mode` | Output type · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show [tinyint]. |
| `textEditor.queryHints.outputType.scope` | Output type · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show [tinyint]. |
| `textEditor.queryHints.outputType.detail` | Output type · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show [tinyint]. |
| `textEditor.queryHints.outputType.priority` | Output type · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show [tinyint]. |
| `textEditor.queryHints.outputType.direct` | Output type · Direct columns | Boolean | True | All | At once | Include direct column references where the type is known. The editor can show [tinyint]. |
| `textEditor.queryHints.outputType.casts` | Output type · Explicit casts | Boolean | True | All | At once | Include explicit casts with a known target type. The editor can show [tinyint]. |
| `textEditor.queryHints.outputType.literals` | Output type · Literals | Boolean | True | All | At once | Include literals where the dialect determines their type. The editor can show [tinyint]. |
| `textEditor.queryHints.outputType.ctes` | Output type · CTE outputs | Boolean | True | All | At once | Output type · CTE outputs in the query editor. The editor can show [tinyint]. |
| `textEditor.queryHints.outputType.numericFacets` | Output type · Show precision and scale | Boolean | True | All | At once | Show numeric precision and scale when known. The editor can show [tinyint]. |
| `textEditor.queryHints.outputType.length` | Output type · Show length | Boolean | True | All | At once | Include known lengths, such as varchar(64). The editor can show [tinyint]. |
| `textEditor.queryHints.outputType.casing` | Output type · Type casing | One of `dialect` (Dialect default), `upper` (Uppercase), `lower` (Lowercase) | Dialect default | All | At once | Use the dialect’s type names or force uppercase or lowercase. The editor can show [tinyint]. |
| `textEditor.queryHints.nullability.mode` | Nullability · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show [nullable]. |
| `textEditor.queryHints.nullability.scope` | Nullability · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show [nullable]. |
| `textEditor.queryHints.nullability.detail` | Nullability · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show [nullable]. |
| `textEditor.queryHints.nullability.priority` | Nullability · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show [nullable]. |
| `textEditor.queryHints.nullability.states` | Nullability · Which states to show | One of `nullable` (All nullable), `both` (Both states) | All nullable | All | At once | Choose Both states to include known non-nullable results. The editor can show [nullable]. |
| `textEditor.queryHints.nullability.style` | Nullability · Label style | One of `words` (Words), `symbol` (Compact symbol) | Words | All | At once | Use words or a compact symbol to indicate nullability. The editor can show [nullable]. |
| `textEditor.queryHints.ordinal.mode` | Ordinal column references · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show [Revenue]. |
| `textEditor.queryHints.ordinal.scope` | Ordinal column references · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show [Revenue]. |
| `textEditor.queryHints.ordinal.detail` | Ordinal column references · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show [Revenue]. |
| `textEditor.queryHints.ordinal.priority` | Ordinal column references · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show [Revenue]. |
| `textEditor.queryHints.ordinal.orderBy` | Ordinal column references · ORDER BY | Boolean | True | All | At once | Identify the projected column referenced by a position in ORDER BY. The editor can show [Revenue]. |
| `textEditor.queryHints.ordinal.groupBy` | Ordinal column references · GoogleSQL GROUP BY | Boolean | True | All | At once | Identify positional references in GoogleSQL GROUP BY. SQL Server does not use these positions. The editor can show [Revenue]. |
| `textEditor.queryHints.ordinal.expression` | Ordinal column references · Display | One of `alias` (Prefer alias), `expression` (Source expression) | Prefer alias | All | At once | Choose the source expression or prefer its alias when available. The editor can show [Revenue]. |
| `textEditor.queryHints.ordinal.maxLength` | Ordinal column references · Maximum expression length | Integer 8–256 | 48 | All | At once | Limit how much of the source expression appears in a label. The editor can show [Revenue]. |
| `textEditor.queryHints.insertTarget.mode` | INSERT destination · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show [→ FirstName]. |
| `textEditor.queryHints.insertTarget.scope` | INSERT destination · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show [→ FirstName]. |
| `textEditor.queryHints.insertTarget.detail` | INSERT destination · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show [→ FirstName]. |
| `textEditor.queryHints.insertTarget.priority` | INSERT destination · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show [→ FirstName]. |
| `textEditor.queryHints.insertTarget.rows` | INSERT destination · VALUES rows | One of `first` (First row), `all` (All rows) | First row | All | At once | INSERT destination · VALUES rows in the query editor. The editor can show [→ FirstName]. |
| `textEditor.queryHints.insertTarget.qualification` | INSERT destination · Name qualification | One of `short` (Column), `alias` (Table and column), `full` (Full target path) | Column | All | At once | INSERT destination · Name qualification in the query editor. The editor can show [→ FirstName]. |
| `textEditor.queryHints.insertTarget.skipIdentical` | INSERT destination · Hide matching names | Boolean | False | All | At once | INSERT destination · Hide matching names in the query editor. The editor can show [→ FirstName]. |
| `textEditor.queryHints.insertTarget.ordinal` | INSERT destination · Show target number | Boolean | False | All | At once | INSERT destination · Show target number in the query editor. The editor can show [→ FirstName]. |
| `textEditor.queryHints.setMapping.mode` | Set operation mapping · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.scope` | Set operation mapping · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.detail` | Set operation mapping · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.priority` | Set operation mapping · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.first` | Set operation mapping · First branch | Boolean | False | All | At once | Set operation mapping · First branch in the query editor. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.later` | Set operation mapping · Later branches | Boolean | True | All | At once | Set operation mapping · Later branches in the query editor. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.positions` | Set operation mapping · Positional mapping | Boolean | True | All | At once | Set operation mapping · Positional mapping in the query editor. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.byName` | Set operation mapping · Name-based mapping | Boolean | True | All | At once | Set operation mapping · Name-based mapping in the query editor. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.mismatchesOnly` | Set operation mapping · Only mismatches | Boolean | False | All | At once | Set operation mapping · Only mismatches in the query editor. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.union` | Set operation mapping · UNION | Boolean | True | All | At once | Set operation mapping · UNION in the query editor. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.intersect` | Set operation mapping · INTERSECT | Boolean | True | All | At once | Set operation mapping · INTERSECT in the query editor. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.setMapping.except` | Set operation mapping · EXCEPT | Boolean | True | All | At once | Set operation mapping · EXCEPT in the query editor. The editor can show [→ CustomerId]. |
| `textEditor.queryHints.lineage.mode` | Column source · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show [← Orders.Total]. |
| `textEditor.queryHints.lineage.scope` | Column source · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show [← Orders.Total]. |
| `textEditor.queryHints.lineage.detail` | Column source · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show [← Orders.Total]. |
| `textEditor.queryHints.lineage.priority` | Column source · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show [← Orders.Total]. |
| `textEditor.queryHints.lineage.source` | Column source · Source level | One of `nearest` (Nearest), `base` (Base) | Base | All | At once | Column source · Source level in the query editor. The editor can show [← Orders.Total]. |
| `textEditor.queryHints.lineage.qualification` | Column source · Name qualification | One of `short` (Short), `alias` (Include alias), `full` (Fully qualified) | Short | All | At once | Column source · Name qualification in the query editor. The editor can show [← Orders.Total]. |
| `textEditor.queryHints.lineage.aliasesOnly` | Column source · Only for aliases | Boolean | False | All | At once | Column source · Only for aliases in the query editor. The editor can show [← Orders.Total]. |
| `textEditor.queryHints.lineage.maxHops` | Column source · Maximum hops | Integer 1–16 | 5 | All | At once | Column source · Maximum hops in the query editor. The editor can show [← Orders.Total]. |
| `textEditor.queryHints.lineage.maxSources` | Column source · Maximum sources | Integer 1–32 | 3 | All | At once | Column source · Maximum sources in the query editor. The editor can show [← Orders.Total]. |
| `textEditor.queryHints.lineage.summarize` | Column source · Summarize multiple sources | Boolean | True | All | At once | Column source · Summarize multiple sources in the query editor. The editor can show [← Orders.Total]. |

### Text Editor › Query Hints › Statements

Inspect local declarations and indexed objects. A reference list opens at the original source range.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `textEditor.queryHints.cteColumns.mode` | CTE column count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show 4 columns. |
| `textEditor.queryHints.cteColumns.scope` | CTE column count · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show 4 columns. |
| `textEditor.queryHints.cteColumns.detail` | CTE column count · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show 4 columns. |
| `textEditor.queryHints.cteColumns.priority` | CTE column count · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show 4 columns. |
| `textEditor.queryHints.cteColumns.countDetail` | CTE column count · Include details | Boolean | True | All | At once | Include available names or explain which items were counted when inspecting a hint. The editor can show 4 columns. |
| `textEditor.queryHints.cteReferences.mode` | CTE references · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show 2 references. |
| `textEditor.queryHints.cteReferences.scope` | CTE references · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show 2 references. |
| `textEditor.queryHints.cteReferences.detail` | CTE references · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show 2 references. |
| `textEditor.queryHints.cteReferences.priority` | CTE references · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show 2 references. |
| `textEditor.queryHints.cteReferences.list` | CTE references · Offer reference list | Boolean | True | All | At once | CTE references · Offer reference list in the query editor. The editor can show 2 references. |
| `textEditor.queryHints.cteSchema.mode` | CTE schema · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show View CTE schema. |
| `textEditor.queryHints.cteSchema.scope` | CTE schema · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show View CTE schema. |
| `textEditor.queryHints.cteSchema.detail` | CTE schema · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show View CTE schema. |
| `textEditor.queryHints.cteSchema.priority` | CTE schema · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show View CTE schema. |
| `textEditor.queryHints.cteSchema.typeDetail` | CTE schema · Show types | Boolean | True | All | At once | CTE schema · Show types in the query editor. The editor can show View CTE schema. |
| `textEditor.queryHints.tempColumns.mode` | Temporary table column count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show 3 columns. |
| `textEditor.queryHints.tempColumns.scope` | Temporary table column count · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show 3 columns. |
| `textEditor.queryHints.tempColumns.detail` | Temporary table column count · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show 3 columns. |
| `textEditor.queryHints.tempColumns.priority` | Temporary table column count · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show 3 columns. |
| `textEditor.queryHints.tempColumns.tableVariables` | Temporary table column count · Include SQL Server table variables | Boolean | True | All | At once | Temporary table column count · Include SQL Server table variables in the query editor. The editor can show 3 columns. |
| `textEditor.queryHints.tempColumns.atUses` | Temporary table column count · Show at uses | Boolean | False | All | At once | Temporary table column count · Show at uses in the query editor. The editor can show 3 columns. |
| `textEditor.queryHints.tempColumns.atDeclaration` | Temporary table column count · Show at declaration | Boolean | True | All | At once | Temporary table column count · Show at declaration in the query editor. The editor can show 3 columns. |
| `textEditor.queryHints.tempColumns.countDetail` | Temporary table column count · Include details | Boolean | True | All | At once | Include available names or explain which items were counted when inspecting a hint. The editor can show 3 columns. |
| `textEditor.queryHints.tempReads.mode` | Temporary table reads · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show 3 reads. |
| `textEditor.queryHints.tempReads.scope` | Temporary table reads · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show 3 reads. |
| `textEditor.queryHints.tempReads.detail` | Temporary table reads · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show 3 reads. |
| `textEditor.queryHints.tempReads.priority` | Temporary table reads · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show 3 reads. |
| `textEditor.queryHints.tempReads.tableVariables` | Temporary table reads · Include SQL Server table variables | Boolean | True | All | At once | Temporary table reads · Include SQL Server table variables in the query editor. The editor can show 3 reads. |
| `textEditor.queryHints.tempReads.atUses` | Temporary table reads · Show at uses | Boolean | False | All | At once | Temporary table reads · Show at uses in the query editor. The editor can show 3 reads. |
| `textEditor.queryHints.tempReads.atDeclaration` | Temporary table reads · Show at declaration | Boolean | True | All | At once | Temporary table reads · Show at declaration in the query editor. The editor can show 3 reads. |
| `textEditor.queryHints.tempReads.countBy` | Temporary table reads · Count by | One of `statement` (Statements), `reference` (References) | Statements | All | At once | Count distinct statements or individual references. The list always includes each original reference. The editor can show 3 reads. |
| `textEditor.queryHints.tempWrites.mode` | Temporary table writes · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show 1 write. |
| `textEditor.queryHints.tempWrites.scope` | Temporary table writes · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show 1 write. |
| `textEditor.queryHints.tempWrites.detail` | Temporary table writes · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show 1 write. |
| `textEditor.queryHints.tempWrites.priority` | Temporary table writes · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show 1 write. |
| `textEditor.queryHints.tempWrites.tableVariables` | Temporary table writes · Include SQL Server table variables | Boolean | True | All | At once | Temporary table writes · Include SQL Server table variables in the query editor. The editor can show 1 write. |
| `textEditor.queryHints.tempWrites.atUses` | Temporary table writes · Show at uses | Boolean | False | All | At once | Temporary table writes · Show at uses in the query editor. The editor can show 1 write. |
| `textEditor.queryHints.tempWrites.atDeclaration` | Temporary table writes · Show at declaration | Boolean | True | All | At once | Temporary table writes · Show at declaration in the query editor. The editor can show 1 write. |
| `textEditor.queryHints.tempWrites.countBy` | Temporary table writes · Count by | One of `statement` (Statements), `reference` (References) | Statements | All | At once | Count distinct statements or individual references. The list always includes each original reference. The editor can show 1 write. |
| `textEditor.queryHints.tempSchema.mode` | Temporary table schema · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show View table schema. |
| `textEditor.queryHints.tempSchema.scope` | Temporary table schema · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show View table schema. |
| `textEditor.queryHints.tempSchema.detail` | Temporary table schema · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show View table schema. |
| `textEditor.queryHints.tempSchema.priority` | Temporary table schema · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show View table schema. |
| `textEditor.queryHints.tempSchema.tableVariables` | Temporary table schema · Include SQL Server table variables | Boolean | True | All | At once | Temporary table schema · Include SQL Server table variables in the query editor. The editor can show View table schema. |
| `textEditor.queryHints.tempSchema.atUses` | Temporary table schema · Show at uses | Boolean | False | All | At once | Temporary table schema · Show at uses in the query editor. The editor can show View table schema. |
| `textEditor.queryHints.tempSchema.atDeclaration` | Temporary table schema · Show at declaration | Boolean | True | All | At once | Temporary table schema · Show at declaration in the query editor. The editor can show View table schema. |
| `textEditor.queryHints.tempSchema.typeDetail` | Temporary table schema · Show types | Boolean | True | All | At once | Temporary table schema · Show types in the query editor. The editor can show View table schema. |
| `textEditor.queryHints.objectKind.mode` | Object kind · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show Table. |
| `textEditor.queryHints.objectKind.scope` | Object kind · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show Table. |
| `textEditor.queryHints.objectKind.detail` | Object kind · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show Table. |
| `textEditor.queryHints.objectKind.priority` | Object kind · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show Table. |
| `textEditor.queryHints.objectKind.qualification` | Object kind · Name qualification | One of `short` (Short), `alias` (Include alias), `full` (Fully qualified) | Short | All | At once | Object kind · Name qualification in the query editor. The editor can show Table. |
| `textEditor.queryHints.objectKind.firstOnly` | Object kind · First occurrence only | Boolean | True | All | At once | Show only the first eligible mention of each object in a statement. The editor can show Table. |
| `textEditor.queryHints.objectKind.tables` | Object kind · Tables | Boolean | True | All | At once | Object kind · Tables in the query editor. The editor can show Table. |
| `textEditor.queryHints.objectKind.views` | Object kind · Views | Boolean | True | All | At once | Object kind · Views in the query editor. The editor can show Table. |
| `textEditor.queryHints.objectKind.routines` | Object kind · Routines | Boolean | True | All | At once | Object kind · Routines in the query editor. The editor can show Table. |
| `textEditor.queryHints.objectColumns.mode` | Object column count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show 8 columns. |
| `textEditor.queryHints.objectColumns.scope` | Object column count · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show 8 columns. |
| `textEditor.queryHints.objectColumns.detail` | Object column count · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show 8 columns. |
| `textEditor.queryHints.objectColumns.priority` | Object column count · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show 8 columns. |
| `textEditor.queryHints.objectColumns.qualification` | Object column count · Name qualification | One of `short` (Short), `alias` (Include alias), `full` (Fully qualified) | Short | All | At once | Object column count · Name qualification in the query editor. The editor can show 8 columns. |
| `textEditor.queryHints.objectColumns.firstOnly` | Object column count · First occurrence only | Boolean | True | All | At once | Show only the first eligible mention of each object in a statement. The editor can show 8 columns. |
| `textEditor.queryHints.objectColumns.tables` | Object column count · Tables | Boolean | True | All | At once | Object column count · Tables in the query editor. The editor can show 8 columns. |
| `textEditor.queryHints.objectColumns.views` | Object column count · Views | Boolean | True | All | At once | Object column count · Views in the query editor. The editor can show 8 columns. |
| `textEditor.queryHints.objectColumns.routines` | Object column count · Routines | Boolean | True | All | At once | Object column count · Routines in the query editor. The editor can show 8 columns. |
| `textEditor.queryHints.objectColumns.countDetail` | Object column count · Include details | Boolean | True | All | At once | Include available names or explain which items were counted when inspecting a hint. The editor can show 8 columns. |
| `textEditor.queryHints.objectIndexes.mode` | Object index count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show 2 indexes. |
| `textEditor.queryHints.objectIndexes.scope` | Object index count · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show 2 indexes. |
| `textEditor.queryHints.objectIndexes.detail` | Object index count · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show 2 indexes. |
| `textEditor.queryHints.objectIndexes.priority` | Object index count · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show 2 indexes. |
| `textEditor.queryHints.objectIndexes.qualification` | Object index count · Name qualification | One of `short` (Short), `alias` (Include alias), `full` (Fully qualified) | Short | All | At once | Object index count · Name qualification in the query editor. The editor can show 2 indexes. |
| `textEditor.queryHints.objectIndexes.firstOnly` | Object index count · First occurrence only | Boolean | True | All | At once | Show only the first eligible mention of each object in a statement. The editor can show 2 indexes. |
| `textEditor.queryHints.objectIndexes.tables` | Object index count · Tables | Boolean | True | All | At once | Object index count · Tables in the query editor. The editor can show 2 indexes. |
| `textEditor.queryHints.objectIndexes.views` | Object index count · Views | Boolean | True | All | At once | Object index count · Views in the query editor. The editor can show 2 indexes. |
| `textEditor.queryHints.objectIndexes.countDetail` | Object index count · Include details | Boolean | True | All | At once | Include available names or explain which items were counted when inspecting a hint. The editor can show 2 indexes. |
| `textEditor.queryHints.objectPeek.mode` | Peek at object · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show Peek at Orders. |
| `textEditor.queryHints.objectPeek.scope` | Peek at object · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show Peek at Orders. |
| `textEditor.queryHints.objectPeek.detail` | Peek at object · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show Peek at Orders. |
| `textEditor.queryHints.objectPeek.priority` | Peek at object · Display priority | Integer 0–100 | 50 | All | At once | Higher values take precedence when labels compete for space. The editor can show Peek at Orders. |
| `textEditor.queryHints.objectPeek.qualification` | Peek at object · Name qualification | One of `short` (Short), `alias` (Include alias), `full` (Fully qualified) | Short | All | At once | Peek at object · Name qualification in the query editor. The editor can show Peek at Orders. |
| `textEditor.queryHints.objectPeek.firstOnly` | Peek at object · First occurrence only | Boolean | True | All | At once | Show only the first eligible mention of each object in a statement. The editor can show Peek at Orders. |
| `textEditor.queryHints.objectPeek.tables` | Peek at object · Tables | Boolean | True | All | At once | Peek at object · Tables in the query editor. The editor can show Peek at Orders. |
| `textEditor.queryHints.objectPeek.views` | Peek at object · Views | Boolean | True | All | At once | Peek at object · Views in the query editor. The editor can show Peek at Orders. |
| `textEditor.queryHints.objectPeek.routines` | Peek at object · Routines | Boolean | True | All | At once | Peek at object · Routines in the query editor. The editor can show Peek at Orders. |

### Text Editor › Query Hints › Tracing

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `textEditor.queryHints.trace.mode` | Trace column references · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Inherit uses the general visibility setting unless a provider overrides it. The editor can show Orders.Total → Revenue. |
| `textEditor.queryHints.trace.scope` | Trace column references · Limit to | One of `all` (All eligible sites), `statement` (Current statement), `selection` (Selection) | All eligible sites | All | At once | Narrow the eligible sites. Selection shows nothing when there is no selection. The editor can show Orders.Total → Revenue. |
| `textEditor.queryHints.trace.detail` | Trace column references · Label detail | One of `brief` (Brief), `detailed` (Detailed) | Brief | All | At once | Choose a brief or detailed label. The editor can show Orders.Total → Revenue. |
| `textEditor.queryHints.trace.trigger` | Trace column references · Activation | One of `caret` (Caret), `selection` (Selection), `command` (Command) | Caret | All | At once | Trace column references · Activation in the query editor. The editor can show Orders.Total → Revenue. |
| `textEditor.queryHints.trace.direction` | Trace column references · Direction | One of `both` (Both), `inputs` (Inputs), `outputs` (Outputs) | Both | All | At once | Trace column references · Direction in the query editor. The editor can show Orders.Total → Revenue. |
| `textEditor.queryHints.trace.maxHops` | Trace column references · Maximum hops | Integer 1–16 | 5 | All | At once | Trace column references · Maximum hops in the query editor. The editor can show Orders.Total → Revenue. |
| `textEditor.queryHints.trace.siblings` | Trace column references · Include sibling branches | Boolean | True | All | At once | Trace column references · Include sibling branches in the query editor. The editor can show Orders.Total → Revenue. |
| `textEditor.queryHints.trace.style` | Trace column references · Highlight | One of `background` (Background), `outline` (Outline), `underline` (Underline) | Background | All | At once | Trace column references · Highlight in the query editor. The editor can show Orders.Total → Revenue. |
| `textEditor.queryHints.trace.pin` | Trace column references · Pin until edit | Boolean | False | All | At once | Trace column references · Pin until edit in the query editor. The editor can show Orders.Total → Revenue. |
| `textEditor.queryHints.trace.navigation` | Trace column references · Offer next and previous hop | Boolean | True | All | At once | Trace column references · Offer next and previous hop in the query editor. The editor can show Orders.Total → Revenue. |

### Text Editor › Query Hints › Appearance

Adjust label spacing, readability and visibility while you work.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `textEditor.queryHints.appearance.inlineDensity` | Inline density | One of `compact` (Compact), `full` (Full) | Compact | All | At once | Choose how much space inline labels use. |
| `textEditor.queryHints.appearance.statementDensity` | Statement density | One of `compact` (Compact), `full` (Full) | Compact | All | At once | Use compact rows or include more context in statement labels. |
| `textEditor.queryHints.appearance.compactNames` | Use short names | Boolean | True | All | At once | Shorten names in labels where possible. |
| `textEditor.queryHints.appearance.brackets` | Show brackets | Boolean | True | All | At once | Enclose labels in square brackets, such as [tinyint]. |
| `textEditor.queryHints.appearance.align` | Align consecutive projections | Boolean | False | All | At once | Line up labels on consecutive projections where space allows. |
| `textEditor.queryHints.appearance.maxGap` | Maximum alignment gap | Integer 1–80 columns | 20 columns | All | At once | Skip alignment when the gap would be wider than this many columns. |
| `textEditor.queryHints.appearance.labels` | Maximum labels per line | Integer 1–12 | 3 | All | At once | Show the highest priority labels first. Additional labels are available through overflow. |
| `textEditor.queryHints.appearance.maxWidth` | Maximum hint width | Integer 40–800 px | 280 px | All | At once | Limit the width of each label in pixels. |
| `textEditor.queryHints.appearance.fontSize` | Hint font size | Integer 11–32 px | 11 px | All | At once | Choose the size of inline labels independently of the SQL text. |
| `textEditor.queryHints.appearance.opacity` | Text opacity | Integer 70–100 % | 85 % | All | At once | Adjust label opacity while preserving readable contrast. |
| `textEditor.queryHints.appearance.hover` | Show details on hover | Boolean | True | All | At once | Show details when the pointer rests on a hint. |
| `textEditor.queryHints.appearance.hideCaret` | Hide on the caret line | Boolean | False | All | At once | Keep the line containing the text cursor clear of hints. |
| `textEditor.queryHints.appearance.icons` | Show action icons | Boolean | True | All | At once | Add an icon to actions on statement rows. |
| `textEditor.queryHints.appearance.actionCap` | Actions per statement row | Integer 1–12 | 4 | All | At once | Move excess labels to the statement row’s overflow menu. |
| `textEditor.queryHints.appearance.objectSite` | Object information | One of `statement` (Statement row), `source` (FROM or JOIN line) | Statement row | All | At once | Place indexed object facts on the statement’s first line or the line containing each reference. |

### Text Editor › Query Hints › SQL Server overrides

Override visibility for SQL Server. Inherit follows each hint setting, then the general default.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `textEditor.queryHints.outputType.sqlserver.mode` | Output type · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show [tinyint]. Named "SQL Server overrides · Output type · Visibility" outside its section. |
| `textEditor.queryHints.nullability.sqlserver.mode` | Nullability · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show [nullable]. Named "SQL Server overrides · Nullability · Visibility" outside its section. |
| `textEditor.queryHints.ordinal.sqlserver.mode` | Ordinal column references · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show [Revenue]. Named "SQL Server overrides · Ordinal column references · Visibility" outside its section. |
| `textEditor.queryHints.insertTarget.sqlserver.mode` | INSERT destination · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show [→ FirstName]. Named "SQL Server overrides · INSERT destination · Visibility" outside its section. |
| `textEditor.queryHints.setMapping.sqlserver.mode` | Set operation mapping · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show [→ CustomerId]. Named "SQL Server overrides · Set operation mapping · Visibility" outside its section. |
| `textEditor.queryHints.trace.sqlserver.mode` | Trace column references · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show Orders.Total → Revenue. Named "SQL Server overrides · Trace column references · Visibility" outside its section. |
| `textEditor.queryHints.lineage.sqlserver.mode` | Column source · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show [← Orders.Total]. Named "SQL Server overrides · Column source · Visibility" outside its section. |
| `textEditor.queryHints.cteColumns.sqlserver.mode` | CTE column count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show 4 columns. Named "SQL Server overrides · CTE column count · Visibility" outside its section. |
| `textEditor.queryHints.cteReferences.sqlserver.mode` | CTE references · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show 2 references. Named "SQL Server overrides · CTE references · Visibility" outside its section. |
| `textEditor.queryHints.cteSchema.sqlserver.mode` | CTE schema · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show View CTE schema. Named "SQL Server overrides · CTE schema · Visibility" outside its section. |
| `textEditor.queryHints.tempColumns.sqlserver.mode` | Temporary table column count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show 3 columns. Named "SQL Server overrides · Temporary table column count · Visibility" outside its section. |
| `textEditor.queryHints.tempReads.sqlserver.mode` | Temporary table reads · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show 3 reads. Named "SQL Server overrides · Temporary table reads · Visibility" outside its section. |
| `textEditor.queryHints.tempWrites.sqlserver.mode` | Temporary table writes · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show 1 write. Named "SQL Server overrides · Temporary table writes · Visibility" outside its section. |
| `textEditor.queryHints.tempSchema.sqlserver.mode` | Temporary table schema · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show View table schema. Named "SQL Server overrides · Temporary table schema · Visibility" outside its section. |
| `textEditor.queryHints.objectKind.sqlserver.mode` | Object kind · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show Table. Named "SQL Server overrides · Object kind · Visibility" outside its section. |
| `textEditor.queryHints.objectColumns.sqlserver.mode` | Object column count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show 8 columns. Named "SQL Server overrides · Object column count · Visibility" outside its section. |
| `textEditor.queryHints.objectIndexes.sqlserver.mode` | Object index count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show 2 indexes. Named "SQL Server overrides · Object index count · Visibility" outside its section. |
| `textEditor.queryHints.objectPeek.sqlserver.mode` | Peek at object · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for SQL Server. Inherit follows each hint setting, then the general default. The editor can show Peek at Orders. Named "SQL Server overrides · Peek at object · Visibility" outside its section. |

### Text Editor › Query Hints › BigQuery overrides

Override visibility for BigQuery. Inherit follows each hint setting, then the general default.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `textEditor.queryHints.outputType.bigquery.mode` | Output type · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show [tinyint]. Named "BigQuery overrides · Output type · Visibility" outside its section. |
| `textEditor.queryHints.nullability.bigquery.mode` | Nullability · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show [nullable]. Named "BigQuery overrides · Nullability · Visibility" outside its section. |
| `textEditor.queryHints.ordinal.bigquery.mode` | Ordinal column references · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show [Revenue]. Named "BigQuery overrides · Ordinal column references · Visibility" outside its section. |
| `textEditor.queryHints.insertTarget.bigquery.mode` | INSERT destination · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show [→ FirstName]. Named "BigQuery overrides · INSERT destination · Visibility" outside its section. |
| `textEditor.queryHints.setMapping.bigquery.mode` | Set operation mapping · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show [→ CustomerId]. Named "BigQuery overrides · Set operation mapping · Visibility" outside its section. |
| `textEditor.queryHints.trace.bigquery.mode` | Trace column references · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show Orders.Total → Revenue. Named "BigQuery overrides · Trace column references · Visibility" outside its section. |
| `textEditor.queryHints.lineage.bigquery.mode` | Column source · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show [← Orders.Total]. Named "BigQuery overrides · Column source · Visibility" outside its section. |
| `textEditor.queryHints.cteColumns.bigquery.mode` | CTE column count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show 4 columns. Named "BigQuery overrides · CTE column count · Visibility" outside its section. |
| `textEditor.queryHints.cteReferences.bigquery.mode` | CTE references · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show 2 references. Named "BigQuery overrides · CTE references · Visibility" outside its section. |
| `textEditor.queryHints.cteSchema.bigquery.mode` | CTE schema · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show View CTE schema. Named "BigQuery overrides · CTE schema · Visibility" outside its section. |
| `textEditor.queryHints.tempColumns.bigquery.mode` | Temporary table column count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show 3 columns. Named "BigQuery overrides · Temporary table column count · Visibility" outside its section. |
| `textEditor.queryHints.tempReads.bigquery.mode` | Temporary table reads · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show 3 reads. Named "BigQuery overrides · Temporary table reads · Visibility" outside its section. |
| `textEditor.queryHints.tempWrites.bigquery.mode` | Temporary table writes · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show 1 write. Named "BigQuery overrides · Temporary table writes · Visibility" outside its section. |
| `textEditor.queryHints.tempSchema.bigquery.mode` | Temporary table schema · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show View table schema. Named "BigQuery overrides · Temporary table schema · Visibility" outside its section. |
| `textEditor.queryHints.objectKind.bigquery.mode` | Object kind · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show Table. Named "BigQuery overrides · Object kind · Visibility" outside its section. |
| `textEditor.queryHints.objectColumns.bigquery.mode` | Object column count · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show 8 columns. Named "BigQuery overrides · Object column count · Visibility" outside its section. |
| `textEditor.queryHints.objectPeek.bigquery.mode` | Peek at object · Visibility | One of `inherit` (Inherit), `off` (Off), `onDemand` (On demand), `smart` (Smart), `statement` (Current statement), `always` (Always) | Inherit | All | At once | Override visibility for BigQuery. Inherit follows each hint setting, then the general default. The editor can show Peek at Orders. Named "BigQuery overrides · Peek at object · Visibility" outside its section. |

### Query Execution › General

Statement-at-caret execution options shared by SQL Server and BigQuery.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `queryExecution.statementAtCaret.withSelection` | Execute Current Statement when text is selected | One of `runSelection` (Run selection), `expandToStatement` (Expand to enclosing statement) | Run selection | All | At once | Controls what Execute Current Statement runs when the editor has a nonempty selection: run only the selected text (default), or expand to the full enclosing statement and its in-scope preamble. |
| `queryExecution.statementAtCaret.includeBatchSetPreamble` | Include preceding USE and session SET options with current statement | Boolean | True | All | At once | Automatically prepends preceding top-level USE and safe session SET options from the same batch (or session SET @@... options on BigQuery) when executing the statement at the caret. |

### Query Execution › SQL Server › General

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `queryExecution.executionTimeout` | Execution time-out | Integer 0–86,400 seconds | 0 seconds | All | Next execution | The number of seconds to wait before cancelling a query. 0 waits indefinitely. A connection whose Advanced properties set a command timeout uses that instead. |
| `queryExecution.sqlServer.openTransactionWarningMinutes` | Warn when an open transaction stays idle for | Integer 0–240 minutes | 10 minutes | All | At once | Shows an advisory notification when a query tab holds an open transaction idle for this many minutes. Set to 0 to disable open-transaction reminders. Shown after the field: 0 = off. |

### Query Execution › SQL Server › Advanced

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `queryExecution.stopOnError` | Stop the script at the first batch that raises an error | Boolean | False | All | Next execution | Skips the remaining batches of a script after a batch fails. Otherwise every batch runs. |
| `queryExecution.sqlServer.openTransactionFallbackProbe` | Probe @@TRANCOUNT on the query session when DMV access is denied | Boolean | False | All | Next execution | When SQL Server denies permission for the out-of-band DMV observer, reads SELECT @@TRANCOUNT, XACT_STATE() directly on the tab session after each run. Off by default because running a post-batch probe resets @@ROWCOUNT and @@ERROR on the session. |

### Query Execution › BigQuery › Cost

Estimates come from a free dry run before Execute. Prices are on-demand estimates: projects that use reserved capacity are not billed per byte.

Sections: **Prompt** (Execute asks before running only in these cases), **Limit** (The hard guard: BigQuery fails a job past it, at no charge), **Estimates**.

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Prompt | `queryExecution.bigQuery.costPrompt` | Ask before running a query that processes more than the threshold | Boolean | True | All | Next execution | Execute dry-runs a BigQuery query first (free) and asks before running one estimated to process more than the threshold. A connection where you chose "Don't ask again" in the prompt never asks; its Advanced Properties turn the prompt back on. |
| Prompt | `queryExecution.bigQuery.costThreshold` | Threshold | Integer 1–1,048,576 GiB | 10 GiB | All | Next execution | Queries estimated to process more than this ask before running. The estimate beside Execute turns amber above it. A connection's own threshold (Advanced Properties › Prompt above) wins over this one. Greyed while `queryExecution.bigQuery.costPrompt` is False. |
| Prompt | `queryExecution.bigQuery.incompleteEstimateWarning` | Warn when an estimate may be low | Boolean | True | All | Next execution | Asks once per query tab before running a query whose estimate may be low: a script (estimated only up to its first DDL or control statement), external or row-level-security tables (0 bytes before they run), or an estimate BigQuery marks as a lower bound or could not make accurate. |
| Limit | `queryExecution.bigQuery.maximumBytesBilled` | Maximum bytes billed per query | Integer 0–1,048,576 GiB | 0 GiB | All | Next execution | Every BigQuery job carries this limit, so BigQuery fails a query that would bill more, at no charge. A connection's own limit (Advanced Properties) wins over this one. Shown after the field: 0 = no limit. |
| Estimates | `queryExecution.bigQuery.showCost` | Show cost as | One of `onDemand` (On-demand US rate ($6.25 per TiB)), `bytes` (Bytes only) | On-demand US rate ($6.25 per TiB) | All | At once | Dollars beside every byte figure (the estimate, the Results status, Messages and the prompts), at the US on-demand rate. Projects that use reserved capacity are not billed per byte; Bytes only leaves the dollars out. |

### Query Execution › BigQuery › Sessions

Each BigQuery query tab runs in its own BigQuery session, created by its first execution at no charge, so temporary tables, variables and transactions carry across executions. Temporary tables are billed as storage until the session ends: when the tab closes or disconnects (unless a job in it is left running), or after 24 hours idle (7 days at most).

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `queryExecution.bigQuery.queryMode` | New query tabs run | One of `session` (In a session), `fresh` (Fresh each run) | In a session | All | At once | In a session keeps a BigQuery query tab's temp tables, SET system variables (such as @@dataset_project_id) and transaction from one Execute to the next, until the tab closes. Fresh each run starts every Execute clean, as the BigQuery console does: nothing one run creates or sets is there for the next. The Session chip in the query bar switches one tab; a tab reopened after a restart takes this setting, unless it re-attaches to a job running in its session. |
| `queryExecution.bigQuery.closeRunningJob` | When a closing query holds a running job | One of `ask` (Ask), `cancel` (Cancel the job), `leave` (Leave it running) | Ask | All | At once | What closing, Change Connection, disconnecting, switching location or Close Results does with a BigQuery query's running job. Ask offers Cancel the job, Leave it running or Don't close, and "Remember my choice" in that prompt sets this. Quitting always asks about tabs that will not be restored, listing the job ids; tabs hot exit keeps leave their jobs running. A job left running finishes in BigQuery, where its job history lists it. A prompt that also lists other executing queries asks anyway, with "Leave BigQuery jobs running" checked when this is Leave it running. |

### Query Execution › Safety & Guardrails

Configure environment-aware execution confirmation prompts and Read-Only tab enforcement for SQL Server and BigQuery.

Sections: **Environment guardrails** (Choose which statement categories ask for confirmation before running on connections with an Environment tag), **Confirmation options** (Additional confirmation safeguards and local temporary object exemptions), **Read-Only mode** (Backend-enforced Read-Only tab restrictions).

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Environment guardrails | `queryExecution.safety.enabled` | Confirm risky statements before executing based on connection environment | Boolean | True | All | Next execution | Before executing a query on a connected server or BigQuery project, classifies every statement and asks for confirmation when a statement matches the active environment's safety policy. |
| Environment guardrails | `queryExecution.safety.productionPrompt` | Production connections | One of `preset` (Recommended (Unscoped DML, Destructive DDL, Dynamic SQL, Unparsed)), `destructiveOnly` (Destructive DDL and unparsed only), `allWrites` (Every write statement), `off` (Off) | Recommended (Unscoped DML, Destructive DDL, Dynamic SQL, Unparsed) | All | Next execution | Which statement classes ask for confirmation before executing on connections tagged Production. Greyed while `queryExecution.safety.enabled` is False. |
| Environment guardrails | `queryExecution.safety.stagingPrompt` | Staging connections | One of `preset` (Destructive DDL only (Default)), `productionLike` (Unscoped DML, Destructive DDL, Dynamic SQL, Unparsed), `allWrites` (Every write statement), `off` (Off) | Destructive DDL only (Default) | All | Next execution | Which statement classes ask for confirmation before executing on connections tagged Staging. Greyed while `queryExecution.safety.enabled` is False. |
| Environment guardrails | `queryExecution.safety.nonProdPrompt` | Test, Development, and untagged connections | One of `off` (Off (Default)), `destructiveOnly` (Destructive DDL and unparsed only), `productionLike` (Unscoped DML, Destructive DDL, Dynamic SQL, Unparsed), `allWrites` (Every write statement) | Off (Default) | All | Next execution | Which statement classes ask for confirmation on connections tagged Test, Development, or with no environment label. Greyed while `queryExecution.safety.enabled` is False. |
| Environment guardrails | `queryExecution.safety.customEnvironmentRules` | Custom rules by environment tag | Text, at most 2,048 characters | (empty) | All | Next execution | Optional semicolon-separated overrides per environment tag (for example QA=destructiveDdl,dmlUnscoped; Sandbox=off). Supported categories: dmlScoped, dmlUnscoped, destructiveDdl, dynamicSql, otherWrite, unparsed, or presets allWrites, preset, off. Greyed while `queryExecution.safety.enabled` is False. |
| Confirmation options | `queryExecution.safety.exemptTempObjects` | Exempt local temporary tables (#temp) and table variables (@table) | Boolean | True | All | Next execution | Skips confirmation prompts for unscoped DML or DROP/TRUNCATE targeting only session-local #temp tables or @table variables. Global ##temp tables remain guarded, and Read-Only tab lock always blocks all writes. Greyed while `queryExecution.safety.enabled` is False. |
| Confirmation options | `queryExecution.safety.confirmDatabaseNameOnProd` | Require typing database or project name for DROP DATABASE or TRUNCATE on Production | Boolean | False | All | Next execution | When turned on, executing DROP DATABASE or TRUNCATE on a Production connection requires typing the active database or BigQuery project name to enable Run Anyway. Greyed while `queryExecution.safety.enabled` is False. |
| Read-Only mode | `queryExecution.safety.allowDeclareInReadOnly` | Allow local DECLARE variables in Read-Only mode | Boolean | False | All | Next execution | Allows DECLARE and local @variable assignments (SQL Server) or DECLARE script variables (BigQuery) when executing in a Read-Only locked tab. Off by default for strict SELECT and safe session SET enforcement. |

### Query Results › SQL Server › Results to Grid

Sections: **Grid display** (How results look in the grid), **Copy and save**, **Limits and memory** (Rows past a limit are still read and counted, but not kept), **Execution plan** (The panes beside a graphical execution plan), **Comparisons** (How Compare shows the differences between two results).

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Grid display | `queryResults.grid.layout` | Show results | One of `stacked` (Stacked), `tabs` (As tabs) | As tabs | All | At once | Stacked shows every result of a run one under another, each Pivot under its result, comparisons last. As tabs, the default, shows one at a time: a row of tabs for the results and comparisons, the selected result's Table and Pivot as view tabs beneath, and one grid; when the tabs do not fit, a button at the end of the row opens a list of every result, view and comparison (Go to Result…). Switching keeps each grid's scroll, column widths, selection, sort and filters. The results toolbar changes this too. |
| Grid display | `queryResults.grid.sortText` | Sort text columns by | One of `value` (Value), `chars` (Length in characters), `bytes` (Length in bytes) | Value | All | At once | How a sorted results grid orders its text and binary columns. Value sorts as ORDER BY would, by the column's collation, with NULL first ascending. Length in characters counts every character, spaces included; length in bytes sorts by DATALENGTH. Other columns always sort by value. The results toolbar changes this too, and sorted grids sort again. |
| Grid display | `queryResults.grid.whitespace` | Show white space in results | One of `none` (Off), `spaces` (Spaces and tabs), `all` (All white space) | Off | All | At once | Spaces show as a raised dot (·) and tabs as an arrow (→) in the results grid. All white space also names line breaks (CR, LF, CRLF) and the invisible characters that make values look alike: no-break and zero-width spaces, BOM and the other Unicode spaces. The marks are only drawn: Copy and Save Results As write the values as they are. The results toolbar changes this too. |
| Grid display | `queryResults.grid.showColumnTypes` | Show column data types in the column headers | Boolean | True | All | At once | Each column header shows the column's SQL type after its name, in smaller text: int, nvarchar(50), decimal(18,2). The header's tooltip names the type either way. Column widths already set are kept when this changes. |
| Grid display | `queryResults.grid.rowSize` | Show row size behind row numbers | Boolean | True | All | At once | A bar behind each row number shows the row's size, the sum of DATALENGTH over its columns, scaled to the largest row of the result (or of its filtered rows); large outliers (over half the largest and at least 4 KiB or 2.5× the mean) stand out. Hover a row number for the exact bytes. The results toolbar changes this too. |
| Grid display | `queryResults.grid.cellPreview` | Show the cell preview panel | Boolean | False | All | At once | A panel beside the results shows the active cell's full contents (strings, JSON, XML, BigQuery structs and arrays) in a read-only Monaco editor. Clicking a JSON, XML, struct or array cell or double-clicking any cell opens it. The results toolbar changes this too. |
| Grid display | `queryResults.grid.cellPreviewPosition` | Cell preview position | One of `right` (Right), `left` (Left) | Right | All | At once | Which side of the results the cell preview panel docks on. When Cell Preview and Column Profile share a side, Column Profile stays closest to the grid. The Move button in the panel's head, its right-click menu, More results tools (Cell Preview on Left) and the command palette change this too. |
| Grid display | `queryResults.grid.cellPreviewWidth` | Cell preview width | Integer 220–900 px | 380 px | All | At once | Preferred width of the cell preview panel, on either side. Drag the edge facing the grid to change it, or double-click the edge to go back to 380 px. The panel takes at most 60 % of the room left beside Column Profile and Pivot so the grid keeps room. |
| Grid display | `queryResults.grid.columnProfile` | Show the column profile panel | Boolean | False | All | At once | A panel beside the results describes each column of the result set that last had focus: its NULLs, distinct values (by the column's collation), lowest and highest values, lengths in characters and bytes, and a histogram. It describes the rows as the grid shows them, sorted or filtered, and is computed in the SQL backend. The results toolbar changes this too. |
| Grid display | `queryResults.grid.columnProfilePosition` | Column profile position | One of `right` (Right), `left` (Left) | Right | All | At once | Which side of the results the column profile panel docks on. The Move button in the panel's head, its right-click menu, the results toolbar's More results tools menu (Column Profile on Left) and the command palette change this too. Pivot stays on the right. |
| Grid display | `queryResults.grid.columnProfileWidth` | Column profile width | Integer 200–800 px | 300 px | All | At once | Preferred width of the column profile panel, on either side. Drag the edge between the panel and the grid to change it, or double-click the edge to go back to 300 px. The panel takes at most half the room the results leave beside Pivot, and at least 200 px where the results have room for it, so the grid keeps room. |
| Grid display | `queryResults.grid.columnProfileSelectedOnly` | Show only the selected columns in the column profile | Boolean | False | All | At once | The column profile panel lists only the columns the grid's selection covers, following it as it changes, instead of every column. Either way the cards of the selected columns are highlighted, and holding Ctrl (⌘ on macOS) with the pointer over the panel shows the other list for as long as it is held. The panel's Selected Columns Only button changes this too. |
| Grid display | `queryResults.grid.filterPopupWidth` | Column filter width | Integer 340–900 px | 440 px | All | At once | The width of the column filter that a header's funnel or Filter Column Values opens. Dragging the filter's corner grip sets it. The filter shrinks to fit a small window. Named "Column filter popup width" outside its section. |
| Grid display | `queryResults.grid.filterPopupHeight` | Column filter height | Integer 0–1,200 px | 0 px | All | At once | The height of the column filter that a header's funnel or Filter Column Values opens; a taller filter shows more values. 0 fits it to its contents. Dragging the filter's corner grip sets it, at least 240 px. The filter shrinks to fit a small window. Shown after the field: 0 = fit to contents. Named "Column filter popup height" outside its section. |
| Copy and save | `queryResults.grid.copyColumnHeaders` | Include column headers when copying the results | Boolean | False | All | At once | Copy starts with a row of column names, in the results grid and in every other grid that copies its rows. Copy with Headers always includes them. |
| Copy and save | `queryResults.grid.copyMultiline` | Line breaks and tabs when copying multiple cells | One of `flatten` (Replace with spaces), `quote` (Quote for spreadsheets), `raw` (Retain verbatim (Raw)) | Replace with spaces | All | At once | How Copy handles line breaks and tabs when more than one cell is selected without headers. Replace with spaces keeps unquoted tab-separated rows intact. Quote for spreadsheets wraps multiline cells in double quotes so Excel and Google Sheets keep them in one cell. Retain verbatim copies every character as stored. A single cell copied without headers always copies raw; Copy with Headers always replaces line breaks and tabs with spaces. |
| Copy and save | `queryResults.grid.saveColumnHeaders` | Include column headers when saving the results | Boolean | True | All | At once | Save Results As (CSV and tab-delimited text) starts with a row of column names, from the results grid and from every other grid that saves its rows. JSON always names its keys. |
| Limits and memory | `queryResults.grid.discardResults` | Discard results after execution | Boolean | False | All | Next execution | Every query, in every query tab, runs and has its rows read from the server, but none is kept or shown: the Messages tab says how many result sets and rows were read. Execution plans and client statistics are still collected. For timing a large query without spending memory on its rows; turn it off again to see results. |
| Limits and memory | `queryResults.grid.maxResultSets` | Result sets kept per execution | Integer 1–1,000 | 1,000 | All | Next execution | Result sets after this many still run and are counted, but their rows are not kept; the Messages tab says so. Named "Maximum result sets kept per execution" outside its section. |
| Limits and memory | `queryResults.grid.maxRows` | Rows kept per execution | Integer 0–2,147,483,647 | 0 | All | Next execution | Rows after this many, counted over every result set of one execution, are still read and counted, but not kept; the grid says how many of how many it shows. The query itself is not changed, so the server still returns every row. Shown after the field: 0 = no limit. Named "Maximum rows kept per execution" outside its section. |
| Limits and memory | `queryResults.grid.maxTextChars` | Maximum characters retrieved (non-XML data) | Integer 1–2,097,152 chars | 65,535 chars | All | Next execution | Maximum characters kept per non-XML text cell (char, varchar, nchar, nvarchar, text, ntext, sql_variant, vector). Longer values are truncated at this limit and still count toward the result memory limit and the 8 MiB per-row limit. Named "Maximum non-XML characters retrieved per cell" outside its section. |
| Limits and memory | `queryResults.grid.maxDocumentChars` | Maximum characters retrieved (XML and JSON data) | Integer 1–4,194,304 chars | 2,097,152 chars | All | Next execution | Maximum characters kept per XML or JSON cell (xml, json, FOR XML, FOR JSON, and BigQuery JSON, STRUCT, ARRAY and GEOGRAPHY). Longer values are truncated at this limit and still count toward the result memory limit and the 8 MiB per-row limit. Execution plan XML keeps at least 2,097,152 characters. Named "Maximum XML and JSON characters retrieved per cell" outside its section. |
| Limits and memory | `queryResults.grid.maxBinaryBytes` | Maximum bytes retrieved (binary data) | Integer 1–4,194,304 bytes | 32,766 bytes | All | Next execution | Maximum raw bytes kept per binary cell (binary, varbinary, image, CLR UDT, and BigQuery BYTES). Longer values are truncated at this limit and still count toward the result memory limit and the 8 MiB per-row limit. Named "Maximum binary bytes retrieved per cell" outside its section. |
| Limits and memory | `queryResults.grid.memoryLimitGiB` | Result memory limit | Integer 0–1,024 GiB | 0 GiB | All | At once | How much memory all query results may hold together; one query may use half of it. Automatic is a quarter of the computer's memory, at least 256 MiB and at most 16 GiB. A limit set here is used as it is, up to three quarters of the computer's memory. Rows past the limit are still read and counted, but not kept. A change applies at once: lowering the limit below what results hold keeps them, and stores nothing more until enough are closed. Sorting, filtering, pivoting or profiling a result takes its working memory from the same limit, so a result that fills its share leaves no room for them. Closing results may keep the memory they used for new results instead of giving it back to the computer: Varia gives memory back after a close, once more than 64 MiB has been closed, or the last results are, and what remains is no more than has been closed since it last gave memory back, and no more than 8 GiB unless memory runs short, because giving memory back pauses Varia while it moves what stays, about a second for every 8 GiB that stays; with a limit over 8 GiB, results that stay stored past 8 GiB can keep the memory of closed results until enough of them are closed. Shown after the field: 0 = automatic. |
| Execution plan | `queryResults.plan.outline` | Show outline | Boolean | True | All | At once | Show the searchable, keyboard accessible operator outline. Named "Show execution plan outline" outside its section. |
| Execution plan | `queryResults.plan.properties` | Show properties | Boolean | True | All | At once | Show properties for the selected statement or operator. Named "Show execution plan properties" outside its section. |
| Execution plan | `queryResults.plan.minimap` | Show minimap | Boolean | True | All | At once | Show a bounded overview of the plan and its viewport. Named "Show execution plan minimap" outside its section. |
| Execution plan | `queryResults.plan.rowFlow` | Show row flow | Boolean | True | All | At once | Label edges with actual, estimated, unavailable or partial live rows. Named "Show execution plan row flow" outside its section. |
| Execution plan | `queryResults.plan.outlineWidth` | Outline width | Integer 120–600 px | 220 px | All | At once | Preferred outline width in pixels. The pane shrinks to fit a small window. Named "Execution plan outline width" outside its section. |
| Execution plan | `queryResults.plan.propertiesWidth` | Properties width | Integer 140–600 px | 260 px | All | At once | Preferred properties width in pixels. The pane shrinks to fit a small window. Named "Execution plan properties width" outside its section. |
| Comparisons | `queryResults.compare.layout` | Show a comparison as | One of `entry` (One row per entry), `unified` (Two rows (−/+)) | One row per entry | All | At once | How a new comparison draws its rows. One row per entry, the default, shows a changed row once, each changed value as old → new. Two rows shows a changed row as its old row (−) and its new row (+), with the changed values coloured. A comparison too wide for one row per entry (more than 2,046 compared columns) shows two rows. The Layout button in a comparison toolbar changes that comparison only. Named "Comparison layout" outside its section. |
| Comparisons | `queryResults.compare.rows` | Rows of a comparison | One of `all` (All rows), `changes` (Changes only) | All rows | All | At once | Which rows a new comparison keeps. All rows, the default, keeps unchanged rows too, uncoloured. Changes only keeps the changed, added and removed rows, with a dashed rule where unchanged rows were left out. The Rows button in a comparison toolbar changes that comparison only. Named "Comparison rows" outside its section. |

### Query Results › BigQuery › Results

Where the rows of a BigQuery result live: in memory, as with SQL Server, or windowed in the result table BigQuery keeps and read as the grid scrolls, which costs nothing.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `queryResults.bigQuery.residence` | Keep results | One of `automatic` (Automatically, by size), `memory` (Always in memory), `windowed` (Always windowed in BigQuery) | Automatically, by size | All | Next execution | Automatically keeps a result in memory when it fits in half of the room the query may still take, and leaves a larger one windowed in BigQuery: its rows are read in blocks as you scroll, free, and expire with the result table BigQuery keeps for about 24 hours. Always in memory truncates at the result memory budget instead. |
| `queryResults.bigQuery.windowCacheMiB` | Block cache per windowed result | Integer 16–4,096 MiB | 64 MiB | All | Next execution | The rows of a windowed result kept in memory as you scroll, part of the result memory budget (Window cache in the Memory panel). The least recently read blocks go first. |

### SQL Server Object Explorer › Commands

A property grid: 1-click True/False switches, values that differ from their default in bold with per-row reset.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `objectExplorer.selectTopRows` | Value for Select Top &lt;n> Rows command | Integer 1–2,147,483,647 | 1,000 | All | At once | How many rows Select Top Rows reads, and the number its menu item shows. |
| `objectExplorer.groupBySchema` | Group by Schema | Boolean | False | All | At once | Lists each database's schemas after its own folders, with the Tables, Views, Synonyms and Programmability folders of each schema below it; Database Triggers, Assemblies and Plan Guides stay in the database's Programmability folder. A filter below a schema applies to that schema's folder only. The Object Explorer toolbar's Group by Schema button turns it on and off. |
| `objectExplorer.search.indexOnConnect` | Index objects when a server connects | Boolean | True | All | At once | Reads the names of every object Object Explorer lists that you may see, from logins and databases down to columns and parameters, two databases at a time on a session of their own, so Search Objects finds them whether or not Object Explorer has loaded them. The index is held in memory and dropped when the server disconnects (Save index between sessions keeps a copy on disk). While it is False, a server is indexed only when you ask: Build index in Search Objects, or Rebuild Search Index. |
| `objectExplorer.search.definitions` | Index module definitions | Boolean | True | All | At once | Also keeps the text of procedures, functions, views and triggers you may VIEW DEFINITION of, so Search Objects can find text inside them (up to 1,000,000 characters of each). When saving is on, definitions stay on disk and are searched there when evicted from memory; otherwise they stay within the index memory limit. Applies to the next build. |
| `objectExplorer.search.memoryLimitMiB` | Index memory limit | Integer 512–16,384 MiB | 512 MiB | All | At once | The most memory the Search Objects indexes of all connections hold together. Applies at once to the backend. With saving on, memory works as a hot cache while the rest stays on disk: object names stay hot up to half the limit, and columns, details, definitions and listings load on demand and evict least recently used; lowering the limit evicts at once. With saving off or no key store, memory holds the whole index (definitions stop being kept once less than a quarter is free, and BigQuery leaves room for SQL Server’s definitions), and lowering it drops nothing until a server disconnects. |
| `objectExplorer.search.saveIndex` | Save index between sessions | Boolean | True | All | At once | Saves each Search Objects index (databases, a server’s own objects, BigQuery datasets) into an encrypted SQLite database in your Varia profile, keyed from the operating system’s key store, so the disk holds the complete index and restarts skip re-reading unchanged units. Turning it off deletes the store and rebuilds units that had parts on disk from the server under memory-only rules. Clear Saved Search Indexes deletes it at any time. |
| `objectExplorer.search.diskLimitMiB` | Saved index disk limit | Integer 64–262,144 MiB | 2,048 MiB | All | At once | Bounds the SQLite pages in use by the saved Search Objects index (its -wal file sits outside the limit and truncates when idle). When a save needs space, Varia removes unheld units unused for 30 days, then least recently used unheld units, then held units idle for 10 minutes. A save is refused—staying in memory, evictable, with the index line suggesting raising this limit—only when everything on disk was used in the last 10 minutes or one unit exceeds the limit. Clear Saved Search Indexes frees the space at any time. Greyed while `objectExplorer.search.saveIndex` is False. |
| `objectExplorer.search.saveUnencrypted` | Save index unencrypted when there is no key store | Boolean | False | All | At once | Only matters on a system with no key store to hold the index’s key (for example Linux without GNOME Keyring or KWallet), where nothing is saved by default. True saves the index there unencrypted: the names of your servers’ objects and the text of their procedures, functions and views are then readable by any program or person that can read your files. Passwords and connection details are never part of the index. False deletes an index saved that way. While it is True, an encrypted index found when the key store does not answer is deleted and saved again unencrypted, so a key store that answers only on some launches means a rebuild at each change; while it is False, that encrypted index is kept for when the key store is back. Greyed while `objectExplorer.search.saveIndex` is False. |
| `objectExplorer.search.bigQueryAccessibleProjects` | Index all accessible BigQuery projects | Boolean | True | All | At once | A BigQuery connection’s Search Objects index discovers and indexes every accessible BigQuery project (up to the configured project limit, including tables, views, routines, models, columns and definitions) in addition to the billing project and starred projects. When False, only the billing project and starred projects are indexed. Applies to the next build. |
| `objectExplorer.search.bigQueryMaxProjects` | Maximum accessible BigQuery projects | Integer 1–5,000 | 500 | All | At once | The maximum number of accessible BigQuery projects discovered via projects.list during a Search Objects index build. Starred projects and the billing project are always indexed even when this cap is reached. Applies to the next build. Greyed while `objectExplorer.search.bigQueryAccessibleProjects` is False. |

### SQL Server Object Explorer › Scripting

A property grid: 1-click True/False switches, values that differ from their default in bold with per-row reset.

| Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- |
| `objectExplorer.scripting.delimitStatements` | Delimit individual statements | Boolean | True | All | At once | Separates the statements of the script with the batch separator, GO. |
| `objectExplorer.scripting.includeHeaders` | Include descriptive headers | Boolean | True | All | At once | Adds a comment before each object's script that names the object and the date the script was generated. |
| `objectExplorer.scripting.includeVarDecimal` | Include enabling vardecimal compression | Boolean | False | All | At once | Includes the statements that enable the vardecimal storage format on tables that use it. |
| `objectExplorer.scripting.scriptChangeTracking` | Script change tracking | Boolean | False | All | At once | Includes the change tracking settings of tables and databases that use change tracking. |
| `objectExplorer.scripting.scriptFullTextCatalogs` | Script full-text catalogs | Boolean | False | All | At once | Includes full-text catalogs. |
| `objectExplorer.scripting.scriptUseDatabase` | Script USE &lt;database> | Boolean | True | All | At once | Starts the script with a USE statement, so it runs in the object's database. Turn it off for a script meant for another database. |
| `objectExplorer.scripting.checkExistence` | Check for object existence | Boolean | False | All | At once | Runs each statement only when the object exists (for DROP and ALTER) or does not exist yet (for CREATE). |
| `objectExplorer.scripting.generateDependentObjects` | Generate script for dependent objects | Boolean | False | All | At once | Also scripts the objects that must exist before the selected object's script can run. |
| `objectExplorer.scripting.schemaQualify` | Schema qualify object names | Boolean | True | All | At once | Prefixes object names with their schema. |
| `objectExplorer.scripting.scriptDataCompression` | Script data compression options | Boolean | False | All | At once | Includes the data compression and XML compression settings of tables and indexes. |
| `objectExplorer.scripting.scriptExtendedProperties` | Script extended properties | Boolean | True | All | At once | Includes the object's extended properties. |
| `objectExplorer.scripting.scriptOwner` | Script owner | Boolean | False | All | At once | Includes the object's owner. |
| `objectExplorer.scripting.scriptPermissions` | Script permissions | Boolean | False | All | At once | Includes the permissions granted or denied on the object. |
| `objectExplorer.scripting.convertUserDefinedDataTypes` | Convert user-defined data types to base types | Boolean | False | All | At once | Replaces user-defined data types with the base types they are built on. |
| `objectExplorer.scripting.generateAnsiPadding` | Generate SET ANSI PADDING commands | Boolean | True | All | At once | Surrounds CREATE TABLE statements with SET ANSI_PADDING statements. |
| `objectExplorer.scripting.includeCollation` | Include collation | Boolean | False | All | At once | Includes each column's collation. |
| `objectExplorer.scripting.includeIdentity` | Include IDENTITY property | Boolean | True | All | At once | Includes the IDENTITY property, with its seed and increment. |
| `objectExplorer.scripting.schemaQualifyForeignKeys` | Schema qualify foreign key references | Boolean | True | All | At once | Prefixes the table a foreign key references with its schema. |
| `objectExplorer.scripting.scriptBindings` | Script bound defaults and rules | Boolean | True | All | At once | Includes the sp_bindefault and sp_bindrule statements of defaults and rules bound to columns. |
| `objectExplorer.scripting.scriptCheckConstraints` | Script CHECK constraints | Boolean | True | All | At once | Includes CHECK constraints. |
| `objectExplorer.scripting.scriptDefaults` | Script defaults | Boolean | True | All | At once | Includes column default constraints. |
| `objectExplorer.scripting.scriptFileGroups` | Script file groups | Boolean | True | All | At once | Includes the ON &lt;filegroup> clause of tables and indexes. |
| `objectExplorer.scripting.scriptForeignKeys` | Script foreign keys | Boolean | True | All | At once | Includes foreign keys. |
| `objectExplorer.scripting.scriptFullTextIndexes` | Script full-text indexes | Boolean | False | All | At once | Includes full-text indexes. |
| `objectExplorer.scripting.scriptIndexes` | Script indexes | Boolean | True | All | At once | Includes clustered, nonclustered, XML, spatial and columnstore indexes. |
| `objectExplorer.scripting.scriptPartitionSchemes` | Script partition schemes | Boolean | False | All | At once | Includes the partition scheme clause of partitioned tables and indexes. |
| `objectExplorer.scripting.scriptPrimaryKeys` | Script primary keys | Boolean | True | All | At once | Includes primary keys. |
| `objectExplorer.scripting.scriptStatistics` | Script statistics | Boolean | False | All | At once | Includes statistics, without their histograms. |
| `objectExplorer.scripting.scriptTriggers` | Script triggers | Boolean | False | All | At once | Includes the DML triggers of tables and views. |
| `objectExplorer.scripting.scriptUniqueKeys` | Script unique keys | Boolean | True | All | At once | Includes unique keys. |
| `objectExplorer.scripting.scriptViewColumns` | Script view columns | Boolean | False | All | At once | Lists a view's column names in its CREATE VIEW header. |
| `objectExplorer.scripting.includeDriSystemNames` | Include DRI system names | Boolean | False | All | At once | Includes the names of constraints whose names SQL Server generated. |
| `objectExplorer.scripting.matchSourceSettings` | Match script settings to source | Boolean | True | All | At once | Scripts for the version, edition and engine type of the object's server. Turn it off to choose them below. |
| `objectExplorer.scripting.targetEngineEdition` | Script for database engine edition | One of `personal` (Microsoft SQL Server Personal Edition), `standard` (Microsoft SQL Server Standard Edition), `enterprise` (Microsoft SQL Server Enterprise Edition), `express` (Microsoft SQL Server Express Edition) | Microsoft SQL Server Enterprise Edition | All | At once | The database engine edition the script is for. Used when Match script settings to source is False. Greyed while `objectExplorer.scripting.matchSourceSettings` is True. |
| `objectExplorer.scripting.targetEngineType` | Script for database engine type | One of `standalone` (Stand-alone instance) | Stand-alone instance | All | At once | The database engine type the script is for. Used when Match script settings to source is False. Greyed while `objectExplorer.scripting.matchSourceSettings` is True. |
| `objectExplorer.scripting.targetServerVersion` | Script for server version | One of `130` (SQL Server 2016), `140` (SQL Server 2017), `150` (SQL Server 2019), `160` (SQL Server 2022), `170` (SQL Server 2025) | SQL Server 2022 | All | At once | The SQL Server version the script is for; features it lacks cannot be scripted. Used when Match script settings to source is False. Greyed while `objectExplorer.scripting.matchSourceSettings` is True. |

### Activity Monitor

What a new Activity Monitor starts with, and when its tiles warn.

Sections: **New monitors**, **Thresholds** (When the overview tiles warn).

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| New monitors | `activityMonitor.refreshIntervalSeconds` | Refresh interval | One of `1` (1 second), `2` (2 seconds), `3` (3 seconds), `5` (5 seconds), `10` (10 seconds), `15` (15 seconds), `30` (30 seconds), `60` (60 seconds) | 2 seconds | All | At once | How often a new Activity Monitor samples the server. Resource waits and file I/O are read every 5 seconds at most, and the header changes an open monitor's interval. |
| New monitors | `activityMonitor.queriesIntervalSeconds` | Query statistics interval | Integer 15–60 seconds | 30 seconds | All | At once | How often a new Activity Monitor reads the plan cache for Recent Expensive Queries, and the window its rates span. Reading the plan cache costs more than the other samples, so it has its own, longer interval; it runs only while that pane is shown. |
| New monitors | `activityMonitor.chartWindowMinutes` | Chart window | One of `1` (1 minute), `5` (5 minutes), `15` (15 minutes), `60` (60 minutes) | 15 minutes | All | At once | How much time a new Activity Monitor's tiles and charts show. Charts reach back only as far as Environment › Live Data keeps history. |
| New monitors | `activityMonitor.primaryPane` | First pane | One of `processes` (Sessions), `blocking` (Blocking), `waits` (Resource Waits), `fileIo` (Data File I/O), `recentQueries` (Recent Expensive Queries), `activeQueries` (Active Expensive Queries), `tempdbMemory` (TempDB & Memory) | Sessions | All | At once | The pane a new Activity Monitor shows first (on the left, or on top in a narrow window). |
| New monitors | `activityMonitor.secondaryPane` | Second pane | One of `processes` (Sessions), `blocking` (Blocking), `waits` (Resource Waits), `fileIo` (Data File I/O), `recentQueries` (Recent Expensive Queries), `activeQueries` (Active Expensive Queries), `tempdbMemory` (TempDB & Memory), `none` (None (no split view)) | Resource Waits | All | At once | The pane a new Activity Monitor shows beside the first in split view. None opens it with one pane; Split View shows a second one again. |
| Thresholds | `activityMonitor.cpuWarningPercent` | Processor time warning | Integer 50–100 percent | 80 percent | All | At once | The % Processor Time tile is outlined as a warning from this much SQL Server CPU, and as an error from 95 %. |
| Thresholds | `activityMonitor.blockedWarningSeconds` | Blocking warning after | Integer 1–3,600 seconds | 5 seconds | All | At once | The Blocked Sessions tile is outlined as a warning once a session has waited on another this long. |
| Thresholds | `activityMonitor.blockedErrorSeconds` | Blocking error after | Integer 1–3,600 seconds | 30 seconds | All | At once | The Blocked Sessions tile is outlined as an error once a session has waited on another this long. |
| Thresholds | `activityMonitor.fileLatencyWarningMs` | I/O latency warning | Integer 1–10,000 ms | 20 ms | All | At once | The Database I/O tile is outlined as a warning, and Data File I/O tones a file as a warning, when reads or writes take this long on average over the interval. |
| Thresholds | `activityMonitor.fileLatencyErrorMs` | I/O latency error | Integer 1–10,000 ms | 50 ms | All | At once | The Database I/O tile is outlined as an error, and Data File I/O tones a file as an error, when reads or writes take this long on average over the interval. Below the warning threshold it acts as the warning one. |

### SQL Server Integration Services › General

How Varia follows the SSIS Catalog (SSISDB) as it changes, and SSIS Studio workspace options.

Sections: **Object Explorer**, **Operations** (The Operations view of the SSIS Catalog), **Run history** (The run history chart on a package's runs and on a run's page), **SSIS Studio** (Authoring, scripting, and packaging Integration Services projects inside Varia).

| Section | Setting key | Label | Type and bounds | Default | Platforms | Applies | What it changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Object Explorer | `integrationServices.treeLive` | Update the SSIS Catalog in Object Explorer as it changes | Boolean | True | All | At once | While a connection's SSISDB node is open in Object Explorer, Varia checks the catalog for changes made elsewhere, such as a deployment or a new folder, project or environment, and updates only the folders that changed, keeping what is expanded and selected. The check is one small query that pauses while Object Explorer is hidden. While it is False, the tree changes only on Refresh (F5) and after Varia's own changes. |
| Object Explorer | `integrationServices.treeRefreshSeconds` | Check the catalog for changes every | Integer 10–300 seconds | 30 seconds | All | At once | How often an open SSISDB node checks the catalog for changes. Each check reads every catalog folder, project, package, environment, variable, reference and parameter the login may see, so a large catalog on a busy server may want a longer interval. Greyed while `integrationServices.treeLive` is False. |
| Operations | `integrationServices.operationsRefreshSeconds` | Update Operations every | Integer 1–60 seconds | 2 seconds | All | At once | How often an open Integration Services Operations document reads the catalog for new operations and the open ones' status. It pauses while the document is hidden. A busy catalog on a busy server may want a longer interval. |
| Operations | `integrationServices.operationsWindowHours` | Show operations created in the last | Integer 1–8,760 hours | 24 hours | All | At once | The window a new Operations document opens on. Its Window filter changes it for that document only. The catalog keeps operations for its own retention period (365 days by default), so a longer window shows nothing older than that. |
| Operations | `integrationServices.operationsLimit` | Show at most | Integer 100–10,000 operations | 1,000 operations | All | At once | The most operations an Operations document holds: the newest ones of its window that pass its filters, open ones first. Open documents read their window again with the new limit. The tiles count every operation the login may see, whatever this limit and the filters are. |
| Operations | `integrationServices.confirmStop` | Ask before Stop Operation | Boolean | True | All | At once | Asks before Stop Operation ends a running package or validation. The package stops after its current work; the catalog then lists it as Stopping, and Canceled once it has ended. While it is False, Stop Operation stops at once. |
| Run history | `integrationServices.runHistoryRuns` | Runs a package's run history shows | One of `20` (20), `50` (50), `100` (100), `all` (All) | 50 | All | At once | How many of a package's newest runs its run history chart and tiles cover. All is every run the package page lists (at most 1,000). The chart's Runs control changes it too. A run's page always compares the run with the package's 29 runs before it. |
| Run history | `integrationServices.runHistoryExpanded` | Expand the run history on a run's page | Boolean | True | All | At once | Whether a run's page shows the run history chart, or folds it to one line with the run's outcome against the median. Its chevron changes it for every run page. |
| Run history | `integrationServices.runTasksExpanded` | Expand the tasks on a run's page | Boolean | True | All | At once | Whether a run's page shows the task timeline, or folds it to one line with where the run failed. Its chevron changes it for every run page. |
| SSIS Studio | `ssisStudio.enabled` | Enable SSIS Studio workspace | Boolean | True | All | At once | Shows the SQL Workbench and SSIS Studio workspace switcher in the title bar so you can design, script, build, and deploy Integration Services solutions alongside live SQL connections. |

### SQL Server Integration Services › Remote Execution Host

Opt-in Windows TLS 1.3 + mTLS host (Varia.SsisRemoteHost) that lets paired macOS, Linux, and remote Windows Varia clients execute, validate, and inspect packages with this machine's native SSIS runtime.

_No settings yet._

## Storage

- `<userData>/WorkbenchProfile-v2/settings.json` holds `{ "version": 1, "values": { ... } }`: only the values that differ from their
  defaults, sorted by key. Keys this version does not know (a newer version's) are kept verbatim, up to
  128, when they hold a boolean, a finite number or a string of at most 512 characters.
- Only main reads and writes it (`SettingsStore`). Every change is a patch of changed keys (`null` resets one), validated
  strictly; main reads the file again before each write, merges, and writes atomically. A change that changes nothing
  writes nothing.
- An invalid file (too large, not UTF-8, not JSON, or not that shape) is renamed to
  `settings.json.invalid-<uuid>.json` and an empty file replaces it, so the defaults apply, with a warning. A file with
  values this version does not support is salvaged: the original is kept the same way, the other values are written
  back, and the warning names the reset settings. When that write fails, the values stay in memory and the next change
  writes them. A file that cannot be read (permissions, a folder at the path) is never replaced: Options does not
  open, and changes are refused.
- Migration: when `settings.json` does not exist, a `scripting-options.json` from an earlier version is imported into
  the `objectExplorer.scripting.*` keys and left untouched; it is not read again once `settings.json` exists or was
  reset. When the import cannot be written, its values apply for the session and the next start imports again.
- Renamed settings: a key an earlier version stored under its old name carries its value to each new key the file does
  not set, and the next write drops the old name. A value the new key cannot hold is dropped without a warning.
  `queryResults.grid.includeColumnHeaders` became `queryResults.grid.copyColumnHeaders` and `queryResults.grid.saveColumnHeaders`.
- The color theme stays in `appearance.json` (View › Theme); connection profiles keep their own Advanced properties.

## Limits

| Limit | Value | What it bounds |
| --- | --- | --- |
| `fileBytes` | 131,072 | Bytes in `settings.json`, read and written |
| `unknownKeys` | 128 | Unknown keys kept from a newer version |
| `keyChars` | 96 | Characters in a setting key |
| `unknownStringChars` | 512 | Characters in a kept unknown string value |
| `searchChars` | 256 | Characters in the Options search box |
| `warningLabels` | 3 | Setting labels a salvage warning names before "and N more" |

A patch holds at most one entry per setting (457 today).
