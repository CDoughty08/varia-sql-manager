# Connection roots in Object Explorer

In Connect, a single click or Space selects a saved connection for editing; Enter or a double-click connects. Object
Explorer's recovery rows offer **Retry** after a failed load, **Continue loading** after a stopped or paused one, and
**Filter** on a folder that reached its item cap.

When you narrow Object Explorer, the panel menu stays beside the title and the toolbar moves to its own row.

If connections share a name, check the server, login or database in **Query Targets**, **Compare With** and
the disconnect question. The query status bar and page headings use the same labels. Table Designer shows
the server, database and schema above the grid. When you disconnect and keep the designer open, its tab marks
the lost connection until you reconnect.

## Switching between Varia versions

On first launch, 0.12 copies your saved connections, encrypted SQL passwords, settings, open queries, BigQuery job
records and AutoRecover files into `WorkbenchProfile-v2` in your user data folder. Older versions still use their
own files. This keeps Read-Only defaults from making an older version reject your connections or session.

If you go back to 0.11.2, it shows the connections and open queries it last saved. Later changes stay in the
version that made them. Save query text to a file to carry it between versions. To forget a remembered SQL
password in both versions, remove it in each one. Treat both copies as private when backing up the folder.

## Disconnect, reconnect and remove

- Disconnect keeps the server at its position, collapsed and marked Disconnected; its metadata (pending loads included)
  is discarded, and Reconnect reads it afresh. Completed query results stay. Each query keeps its own SQL session, so
  reconnecting starts a fresh session without the old temporary tables, transactions or SET state. The query's next run
  says so in Messages, with what ended the old session: your Disconnect or a backend restart.
- Connected roots offer Disconnect and Disconnect and Remove from Explorer; offline roots offer Reconnect and Remove from
  Explorer (toolbar, server menu and palette alike). Removing Explorer membership does not delete profiles, saved
  credentials or query text; a target a query references can stay hidden until explicitly reconnected.
- Choose **Reconnect** to connect directly with the same account. If sign-in needs your input or the attempt fails,
  Varia opens the Connect dialog with the server details filled in.
- After a restart, you can also use **Connect** for a SQL login whose password you did not save. Enter the same
  server, login, initial database and connection settings. Server names match regardless of letter case. Choose
  **Update Credentials and Reconnect** after typing the password, or **Connect** if you saved it later. Either can
  reconnect a server you disconnected with **Keep Tabs**. Varia verifies the original account before attaching
  the query tabs. Each keeps its own database. A query disconnected individually stays disconnected.
  For duplicate entries, Connect prefers the matching saved credential, then a server marked to reconnect, one
  with open tabs and a more recently used History entry. To choose a specific server, use **Reconnect** on it.
- Choose **Reconnect All** (command palette, Object Explorer toolbar/context menu, File menu, or the post-restart
  banner) to restore lost connections and those active when you last closed Varia, two at a time.
  Open pages of those servers (Activity Monitor, Query Store, Properties and the like) come back
  with them, as after **Reconnect**; comparisons of two objects or two jobs, and SSIS candidate tabs, need opening again. Servers that were explicitly disconnected, stopped, removed, or require interactive
  sign-in are skipped and wait for an explicit **Reconnect**. If no server can reconnect automatically, the command
  palette names up to three that need sign-in. Choose **Reconnect** on one of them. When only your password is
  missing, Connect puts the cursor in **Password**.
- A server scrolled out of view keeps its full context menu on its pinned shortcut above or below the tree, and in **More
  servers**. Commands act on the server right-clicked, not the selected row or active query. Only server roots are
  pinned, not databases.

## Pinned objects

- Right-click an object in Object Explorer and choose **Pin Object**. The **Pinned** folder appears under the server
  with a pin icon and the item count on the right. You can pin databases, tables, views, stored procedures, functions,
  triggers, sequences, synonyms, external tables, datasets, BigQuery routines, Agent jobs and more.
- Each server keeps up to **64** pins across disconnects, reconnects and app restarts. Open, expand or drag a pinned
  object into the editor as usual. Drag within **Pinned** to change the order.
- Click the pin on a row or choose **Unpin Object** from its menu. Choose **Clear Pinned Objects** on the folder to
  remove all pins for that server. Searching the command palette for **Server Favorites** finds both pin and unpin.
- If an object cannot be found, for example because its database is offline or metadata access is restricted,
  its pin stays in the list with a `(missing)` mark. Choose **Remove Missing Pin** to remove it.

## Connection folders

- In **Connect**, choose **+ Folder** in the Saved & Recent rail to organize saved connections into user-named folders.
  Folders support inline **Rename**, **Delete** (moving members back to ungrouped, with **Undo** beside the message that
  says so), collapse/expand, drag-to-reorder,
  dragging connections into or out of folders (or reordering within a folder), and assigning a folder from **Labels &
  Custom Properties** (applied on **Save** or **Connect**). Folder membership is keyed per connection profile
  (including database/dataset, TLS/advanced settings, and alias) so multiple profiles on the same server can belong to
  different folders.
- A connection dropped on a folder row's upper half goes above it and on its lower half below it; dropped on the folder's
  header or in the space under its last row it goes last in the folder. Dropped on Favorites, Saved, Recent Connections
  or the empty space under them, it leaves its folder. A folder dropped on another folder takes its place; dropped below
  the folders, it goes last.
- Turn on **Tools › Options › Environment › Object Explorer › Group connections by folder**
  (`objectExplorer.groupConnectionsByFolder`, or **Object Explorer: Group Connections by Folder** in the Command
  Palette) to group connected and offline server roots under their folder headers in Object Explorer.
- Folder headers show connected/total counts, where the total is every connection of the folder as Connect lists it, open
  or not (`1/6`, and `0/6` with none connected). They support drag-to-reorder (for folders and servers between folders), and
  expose **Connect Folder** (reconnecting offline roots and opening saved connections assigned to the folder) and
  **Disconnect Folder** in their context menu. While Connect Folder runs, one notice says how many servers it set out to
  connect; at the end it says how many of those connected and, for each server that did not, why; servers that were open already are
  not in its numbers. A server you connect yourself meanwhile counts as connected, and one you remove does not count. Connect
  Folder is off while everything in the folder is connected, connecting or waiting for its turn. Sticky server headers continue to pin the active server root while scrolling inside grouped
  folders.
- In grouped Object Explorer, a server dropped on a folder's header (which is outlined), or on the lower half of the
  folder's last row (its last server, or that server's last open row), goes last in that folder, even when that row is
  the tree's last. Dropped below the tree's last row, or on the lower half of that row when it belongs to an ungrouped
  server, it goes last among the ungrouped servers; when a folder ends the tree, a row of background stays below it for
  that drop, even in a tree that fills the pane. A drop line starts at the indent of the level the server lands at:
  indented inside a folder, full width among the ungrouped servers. A folder dropped on an open folder's header goes
  above it; on a collapsed or empty folder's header, above it from the upper half and below it from the lower half.
  Dropped below a folder's last row it goes after that folder, and among the ungrouped servers or below the tree's last
  row it goes last. A moved server stays selected and in view: a collapsed folder it is dropped on opens.

## Server order and expansion

- Drag a server row onto another to move it above or below that server (onto an expanded server, above it; onto the
  lower half of the tree's last row or below it, to move it last; in grouped Object Explorer the lower half of a folder's
  last row drops in that folder instead), or use **Move Up** and **Move Down**
  (Alt+Up and Alt+Down, also on the server's context menu). Varia announces the new position. The order is the
  connection workspace's, so it survives restarts and reloads.
- The workspace also keeps which nodes each server had expanded, as connection-free keys (at most 128 per server, 1,024
  characters each, 256 KiB in all), and what a server showed when it was lost or disconnected. Its next connect expands
  just those, or nothing if it showed none. A server with no saved expansion (first connected this run, or never shown
  connected before) expands to its folders. After updating from a version without this, servers start collapsed.
  Collapsing a node, Collapse All or Stop while a restore is still loading ends it.
- Expanding a node yourself (a click on its chevron, a double-click, Right, Enter or Numpad +) scrolls down to show as
  many of its children as fit, as they arrive, without scrolling the node itself out of view. Scrolling or clicking in
  the tree, clicking, selecting or collapsing a row, or switching to another query tab (or away from one) stops it.
- With **Auto-expand single children** (Tools › Options › Environment › Object Explorer, on by default), an expanded
  node whose only child can expand keeps expanding, level by level as each loads, down to the first node with more than
  one child (or none, or a single leaf, or a listing that failed), which is then selected, so Down goes to its first
  child; if you scrolled or switched query tabs meanwhile, it is selected without scrolling back to it. It never opens a
  System folder: Views in a database without views stops at Views. Clicking, selecting or collapsing a row, Collapse
  All, Stop, Refresh or turning the setting off while a level loads stops it; scrolling, or clicking elsewhere in the
  tree, only keeps it from scrolling there. Restoring a server's expansion, `*` and Refresh never
  auto-expand.

## Moving a query by dragging a server

- Drag a connected server, or one of its databases, from Object Explorer onto a query's tab or onto its editor to move
  that query there. The drop runs Query › Change Connection…, so its session ends first (an open transaction asks Commit,
  Roll Back or Cancel, and Cancel leaves the query where it was) and the query opens on the server's default database;
  a database row then also changes the database. A database on the query's own server only changes the database.
- While dragging, query tabs show a dashed line underneath and other documents dim. Over a tab, a card says what the drop
  will do: the old and new server, the database, and the server's environment tag. Over the editor, the whole editor is
  the target, with the same details in the middle.
- Holding Ctrl (⌥ on macOS) over the editor inserts the name at the caret instead, as dragging a table does.
- Refused drops say why on the card: the query is executing (stop it first; it is never stopped for you), is being checked
  or waits for your answer to a safety, Run Mode or cost question, it is already on that server, or the document is not a
  query (Activity Monitor, Table Designer, Properties and the like keep the server they were opened for).
- Dropped on a tab strip's empty space, the server opens a new query in that editor group.
- Dragging a server that is part of Object Explorer's multi-selection drags the whole selection. On a single-server
  query it replaces the query's server with the selected ones, making it a multi-server query; on a tab strip's empty
  space it opens a new multi-server query; on a multi-server query it adds them ([Multi-server
  queries](multi-server-query.md#managing-targets-on-a-query-tab)).
- Holding Shift keeps a single-server query's own server and adds the dragged ones beside it instead, one server or
  several (Add Servers to Query in [Mouse gestures](gestures.md)). The card says which a drop will do, and changes as
  Shift is pressed.
- A query that becomes multi-server ends its session first, as Change Connection does, and its single-server results
  are closed (Messages says so); a multi-server run replaces them.
- On a drop, a chip with the server's name flies into the tab; once the query has moved, a wash in the server's color
  passes behind the tab while its details cross-fade, and its top edge takes the server's color. The animation is off
  only when motion is reduced.

## Sessions and authentication

- Connect retry settings apply to initial attempts. Once connected, idle-session recovery is off so a lost session cannot
  silently authenticate under another account; an explicit reconnect opens a fresh session.
- New physical connections authenticate without borrowing an idle pooled login (SQL authentication included). Equivalent
  connections can still reuse an accepted target and its query sessions.
- Entra authentication keeps the configured Application Name for server classifiers, logon triggers and auditing.

## Reusing a target

Connect opens in its own resizable OS window (`900 × 730` by default) showing History or Browse in a resizable rail
beside the form panes, and stacks when narrowed (`720 px` or less). Add favorite and Register server sit beside Server
type in the right-pane header, **Reset** sits at the top of the connections rail, **Labels & custom properties** remain
open on Connection Properties, newly typed passwords offer a show/hide toggle (saved passwords never leave main and show
an inline saved-password indicator instead), **Advanced** opens inline with filtering and a count badge, and **Connection
String** adds Copy and Parse & Fill Form. Removing a History entry offers inline **Undo** (restoring its recency, though
any remembered password was already removed and must be re-entered); the form stays as you left it, and is the entry's again if it showed that one. The footer keeps Test Connection beside Save,
Connect and Cancel. When SQL Server returns error `18487` (password expired) or `18488` (password must be changed at
first login), Connect opens an inline **Change Password** panel showing the current login and server, prompts for the
new password and confirmation (plus the current password when none is entered or saved), says in one line under the
fields what is still empty or does not match, and supports Enter to submit or Escape to dismiss (or Stop while running). Once SQL Server
accepts the new password, Varia updates the remembered password if **Remember password** is checked and connects
automatically, or keeps Connect open with a clear notice if the follow-up sign-in fails.

What the last action did shows above the footer, and goes when it no longer applies: an edit, Reset, choosing another
connection or changing a folder clears it. Loading databases clears only a canceled attempt's note, so "Saved to History."
stays. A progress icon appears next to the status during sign-in and connection tests. If sign-in fails,
**Copy details** and, when SQL Server returns diagnostics, **Error details** appear together below the message.
A password change clears the earlier login failure when it starts.

Opened from the toolbar, File menu or palette, Connect starts a new connection with the default settings (and the server
type used last); History holds earlier connections. Reconnect, and Execute on a tab that remembers its connection, open
with that server's settings filled in; Execute on a tab with no connection, and Activity Monitor, open a new connection of
the tab's engine (SQL Server for Activity Monitor). Connect already open keeps its form for them.

For SQL Server, enter **Server Name** before loading databases, testing, saving, connecting, adding a favorite or
registering a server. If the name is blank or contains only spaces, Connect returns you to **Server Name** and explains
what to enter. Moving through **Database Name** with Tab leaves focus there.

With SQL Server Authentication, the space above the buttons is reserved for sign-in guidance. Entering or clearing
**Login** keeps the fields in place. Scroll the form if larger text or extra messages need more room.

Equivalent connections share one root only after main verifies identity: account, credentials, submitted destination,
initial database, TLS, advanced settings and execution policy. A saved profile or similar server name is not enough.
While main checks a connect whose settings match a connected root, no second root appears; if main reuses that root,
Connect closes and selects it. A BigQuery connect that differs from a connected root only in its default dataset changes
that root's dataset ([BigQuery](bigquery.md#connect-and-disconnect)).
Name, color, environment and startup reconnect preference are presentation details; favorites belong only to saved
profiles.

**Save**, in Connect's footer, saves the form to History without connecting and applies its name, color, environment and
startup reconnect preference at once to every Explorer connection with the same server, database, login and settings
(Explorer, query tabs and both status bars), changing only the labels the save changed. When History aliases share those settings, only connections still showing
the saved entry's previous labels follow it. Add favorite and Register server save the same way. Save opens no session
and never reconnects.

In History, **Favorites** counts all matching favorites and names each folder that holds them,
even when it is collapsed. Open the folder to select the connection or remove its star. Favorites outside folders appear
directly in **Favorites**. Other ungrouped connections stay in **Saved** until they connect, then move to
**Recent Connections**. Saved entries do not count toward the 30 recent ones.

Varia keeps a password typed into the form only when Remember password is checked. Save first signs in with it
(as Load databases does, so a wrong password saves nothing and shows the failure at Connect), then remembers it, and the
field goes back to the saved-password dots. Object Explorer connections that used the old password keep their sessions
but need the new one entered when they next connect, as after Connect with a new password. Unchecking Remember password
and saving forgets the saved password, as Connect does. A remembered password belongs to its login settings: saving
others (authentication, login, Encrypt, Trust server certificate, Host name in certificate, or the Advanced server
certificate, failover partner or network protocol) forgets it, and Save says so. Without Remember password, Save keeps the settings and says the password was not kept. A line under
Remember password says which applies. That line, and the one under Database Name, keep room for the longest thing they can
say at the dialog's width, so typing a password or loading the databases moves no field; only the error of a list that
could not be loaded may take more lines. BigQuery's project and dataset lines do the same, and its account line keeps
room for a usual account name.

Moving into Database Name loads its list, except with Microsoft Entra MFA, where listing the databases needs a browser
sign-in: there only the button beside the field loads them, and it (or Escape) stops the wait.

Typing the settings of a saved connection fills in its labels too (Name, Color, Environment and Open tabs read-only by
default), as choosing it from the list does, so Connect and Cancel do not ask about labels you never changed. The labels
follow whichever saved connection the settings name, a chosen one whose database you edit included, and typing another
server takes them away. A label you set or cleared yourself is for the saved connection the settings named then, or the
first one they come to name on that server: it stays as you left it for that one and for settings not saved yet, while
another saved connection shows its own. One set before any server was typed is for the first saved one you type. Cancel
asks about it, and Connect saves it, as for one set after. Environment is the exception: one chosen before the server
gives way, without a question, to the saved connection's own (none included), so a server never shows a tag meant for
another. Save makes the labels that connection's, so nothing set before it follows you to another. Settings that are not in
History but are those of an open connection show that connection's labels.

An Advanced value out of range turns off Connect, Save, Test Connection, Add favorite and, for SQL Server, Register server,
Load databases and Copy on the Connection String tab. A line above the buttons says which value and what it may be, on every
tab (on BigQuery's Advanced tab it is under the field itself), and so does the tooltip of each button it turns off. Invalid values have an error icon beside the explanation. A folder name that cannot be used says why under its field.

**Test Connection**, beside Reset, signs in with the form as it is (a typed or remembered password included) through
the same path and limits as Load databases, so like Load databases it signs in to the login's default database first
(so a stale typed database does not break discovery) and falls back to Database Name when that sign-in fails with a
login or default-database error (such as for a contained database user); a Load databases still running finishes first. It saves nothing and opens no session or Explorer node. A pass reports the
server, the login and how many databases it sees, fills the Database Name list, and warns when the typed database is
not among them; a failure shows the same error, details and Copy details as a failed Connect, and its certificate fix trusts the
certificate and tests again rather than connecting. While it runs the
form is locked, the button reads Stop, and Escape or Cancel stops the test without closing the dialog. Cancel, Escape or the
close button asks **Save changes to *name*?** (Save, Don't Save, Cancel) when a saved entry has edits that were not saved.
Choosing another saved connection asks the same before it replaces the form of its server type; a double-click or Enter
connects after the answer. For a connection that is not saved yet, all of these ask **Save *name* to History?** (the server when it has no name) once
the user has changed the form (server, login, settings or labels), no saved entry already has its settings, and Save is
available (a server and authentication filled in); a Save that then fails (such as for a blank Custom environment label), or that saves but could not keep or forget a password as asked or left Object Explorer connections needing the new one, says so and keeps the dialog open. Removing the entry the form edits, or a typed password alone, does not ask.
Focus stays in the dialog: a press on its text focuses the dialog, and a button that saving disables or Remove takes
away gives focus back to the dialog (then to that button once it is enabled), so Escape and Tab always reach it.

Connect applies the labels the user changed in the dialog to a reused target without asking again (only those: a
connection-only environment set from the server menu stays) and saves them to History. Otherwise, choosing
different details for an existing target, such as a History entry whose labels differ from the target's, opens **Use
selected connection details?**, with Current and Selected columns of only the changed fields beside the common
destination, database and account.

| Choice | Effect |
| --- | --- |
| **Use Selected Details** | Changes the target's labels and future reconnect preference. |
| **Keep Current Details** | Selects the target unchanged. |
| **Cancel** | Returns to Connect. |

Neither reuse choice replaces an existing SQL session. If the connection or details change while the dialog is open,
choose again from its latest state.

## Attached queries

When queries are attached, Disconnect asks to keep their tabs, close query tabs or cancel. Multi-server and Cross-Engine
tabs that have the server among their targets are listed apart: they stay open whatever the answer.

- **Disconnect Folder** and **Disconnect Selected** ask once for all their connections, listing each with its query tabs
  (a folder's in the order the folder shows them). Every answer (unsaved changes and transactions too) comes before the
  first connection closes, so Cancel leaves all of them connected and a running Connect Folder connecting. Every Connect
  Folder still running ends once the folder disconnects. While one of them cannot disconnect, such as during a restore,
  none does and the reason names it. Should one fail to close, the others still disconnect and the error names it.
- Typing in a query, or opening one, after the last answer does not stop the disconnect. If a query about to close was
  edited by then, its server disconnects and that server's query tabs stay open.
- Closing asks about every unsaved query and transaction before disconnecting or removing any tab; explicit saves stay
  saved if a later choice is cancelled.
- Running queries need an explicit cancellation choice (completed statements may already have taken effect). A running
  BigQuery job can be left running instead ([The prompt](bigquery.md#re-attaching-to-jobs)). An
  active restore or document Apply must finish or be stopped first.
- **Keep Tabs** retains text, dirty state, database, remembered target and available completed results. **Close Query
  Tabs** leaves custom-document drafts open.
- A query disconnected through its own command keeps its target label but is not reattached by a later server reconnect.
  Query Change Connection chooses another target or clears it.

## Dependent documents

Database Properties, Table Designer, SSIS and other dependent documents keep their drafts when disconnected. They follow
only their exact target, never another login or other connection settings merely because the server name matches. A
legacy document without an exact target binding stays unavailable after its connection is replaced; reopen it
explicitly and keep the old draft for reference.

## Automatic reconnect

Tools > Options > Environment > Connections controls startup/reload reconnect. Each connection's Labels & Custom Properties can
inherit it or choose On/Off; saved profiles keep their own preference, which a selected profile supplies to Connect (the
details confirmation still decides whether an existing target adopts it). Reset returns to the global default.

- Only servers left connected resume; an intentional Disconnect is respected. Labels restore immediately and eligible
  targets connect in the background; failures stay available for explicit Reconnect.
- Missing credentials, unavailable OS secret storage, sign-in, network, certificate and database errors do not block other
  targets. Browser sign-in stays explicit; the OS keychain may still ask to unlock. Query buffers never run automatically.
- File operations can pause the work without losing queued servers. Manual Connect takes priority; interrupted targets
  continue afterward.
- A failed Disconnect keeps the previous resume preference when the connection stays open. Temporary identity-probe
  transport failures keep their ordinary error and recovery behaviour.
- Closing pauses automatic reconnects and settles in-progress work before keeping tabs and server associations. An
  unfinished manual Connect must be finished or cancelled before closing or reloading.
- A pending details review does not block a close: after the save prompts, the final check before the session is written
  cancels it as Cancel would, so a Windows shutdown never waits on it. If that write fails and the window stays open, the
  review stays cancelled; Connect again. With hot exit on, Reload keeps its tabs before asking, so it cancels the review
  as soon as chosen, even if its confirmation is cancelled.

## Credentials

- Saved credentials use the OS-protected vault. Connection snapshots hold nonsecret settings and opaque credential
  revision references; server, database and account metadata stay readable in local session JSON under the user's file
  permissions (the workspace is not encrypted). Account or destination changes cannot silently redirect existing query
  tabs or custom drafts. See [hot exit and query tabs](hot-exit.md#connections) for restoration and storage.
- If a saved SQL Server password is rejected on sign-in, Varia keeps its encrypted ciphertext intact and persists a
  nonsecret `rejected` flag on that revision in `mssql-saved-passwords.json`. Startup automatic reconnect skips rejected
  revisions across app restarts, and Connect shows a notice instead of the saved-password indicator. Entering the
  corrected password with fresh sign-in proof (or changing the password with Remember password checked) clears the flag
  and restores automatic reconnect eligibility; live-session reuse alone does not verify a rejected secret.
- Changing a login password through Varia updates the encrypted copy for connections that already remember it
  (unremembered ones stay unremembered); if storage fails, Varia warns and asks for credentials again. It also retires
  pooled sessions that could make the old password appear valid; existing query sessions stay.
- Database-management changes update the remembered initial database without moving other queries' databases or
  replacing SQL sessions.
- An uncertain or cancelled administrative outcome requires fresh authentication instead of reusing unverified settings.

## Comparing objects across servers

Right-click any scriptable object in Object Explorer or a Search Objects result and choose **Compare With…** (or run
`Object Explorer: Compare With…` from the Command Palette) to diff its DDL against another object in an in-workbench
Monaco Diff Editor tab. A SQL Server Agent job is compared with [**Compare Job…**](sql-server-agent.md) instead, on the
job in Object Explorer and in the job monitors:

- **Smart Quick-Picker:** Defaults to matching objects with the same name on other connected servers and databases using
  the Search Objects index (`language.lookup`), prioritizing other connected servers first. Type any name to search and
  compare against any other scriptable object across connected servers or databases.
- **Diff toolbar & headers:** Both sides display their server name, environment tag, database or project/dataset, and
  qualified object name. Toolbar actions offer **Swap Sides**, **Open Left in Query**, **Open Right in Query**,
  **Ignore Whitespace**, **Inline** (off, the two scripts are side by side), **Refresh**, and **Copy Diff** (unified diff to clipboard).
  Side by side, each heading covers its own script and follows the divider; inline, the two headings are one, a line for
  each side. The layout you choose stays at any width, and a narrow pane shows the toolbar as icons, with
  arrows at its ends when even those do not fit.
- **BigQuery cost protection:** BigQuery views, materialized views, and routines load definitions from free
  `bigquery.properties` metadata (`tables.get` / `routines.get`, 0 bytes billed) and display a **Free metadata** pill.
  BigQuery tables and external tables run a free dry-run estimate first and pass through Varia's shared BigQuery cost
  prompts and maximum bytes billed cap before executing any billed `INFORMATION_SCHEMA` DDL query (both on initial open
  and on Refresh).
