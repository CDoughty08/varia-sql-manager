# Local Query Execution History

Varia SQL Manager records executed SQL Server (Transact-SQL) and BigQuery (GoogleSQL) queries locally in an opt-in, OS-encrypted history store so you can search, inspect, reuse, or compare past runs without re-querying the server.

## Opening Query History

Open the **Query History** tab from:

- **View › Query History**
- Command Palette (`F1` / `Ctrl+Shift+P` / `⇧⌘P`) → **View: Query History**
- Keyboard shortcut: **`Alt+Shift+H`** on Windows and Linux, **`Ctrl+Shift+H`** on macOS

When recording is on, the [View query history hint](language-services.md#query-hints) can open a successful
SQL Server or BigQuery run directly from its editor. Choose **View in Query History** to show just the saved entry.
**Show All Entries** returns to the full list. Pausing recording removes the links. If history is temporarily
unavailable, you can retry the link. Varia checks the ID without searching SQL text and removes the link
if the entry has expired or been deleted.
Switching tabs while the entry loads cancels navigation, even if you return to the original tab.

The header shows the entry count, storage use, encryption status and pinned count. In a narrow pane, the counts move
below the title. Use the arrows beside them to see more. The recording, refresh and clear buttons stay in view.

## Filtering, preview, and actions

The selected status has a check mark. Turn on **Pinned** to show only pinned entries with that status. Its pin changes to a check mark.
In a narrow pane, use the arrows at either end of the filter, action or details row to see the remaining items.

Use Up and Down to select an entry. Press Enter or double-click the entry to open its SQL in a new tab.
Press Delete in the list to remove that entry from history. Opening an entry does not run its SQL.

- **Search:** Matches server names, databases/datasets, environment tags, error summaries, and full SQL text (loading individual encrypted payloads lazily on demand).
- **Filters:** Narrow entries by engine (the **All engines** list: **SQL Server**, **BigQuery**), execution outcome (**Succeeded**, **Failed**, **Canceled**, **Left running**), **Pinned** favorites, server, and environment tag. A long server name is shortened in its list and in the details row; its tooltip has the whole name.
- **Date grouping:** Entries are grouped into **Today**, **Yesterday**, **This Week**, and **Older**.
- **Actions on a selected entry:**
  - **Open in New Tab:** Opens the full SQL in a new tab using its original dialect. Varia reconnects the tab only to the original live target with the same engine, endpoint and verified account. If that target is unavailable or ambiguous, choose a connection before running. Older entries without a verified target and entries covering multiple targets open disconnected.
  - SQL Server scripts reopen in the database used at the start of execution. If SQL Server reports a different final database, **Ended in** shows its name. Search matches both names. Older entries still show the single database they recorded.
  - **Insert at Caret:** Inserts the SQL into the most recently active query at its caret or selection as one undoable edit. Switching tabs or dialect panes, editing the query or closing it while the history entry loads cancels the insert. If no query is open and none opens while you wait, Varia creates a new query even if you switch between tools. Repeated clicks for the same entry and destination while an insert is pending make a single edit. If you choose another query and request the entry again, the latest request wins. A BigQuery query waiting at its cost prompt is left as it is, and the prompt takes the focus ([Where the prompt shows](bigquery.md#where-the-prompt-shows)).
  - **Copy SQL:** Copies the full SQL text to the clipboard.
  - **Diff with Active Tab:** Compares the selected history entry against the active SQL query tab in a read-only Monaco diff editor, in the layout you choose beside its title (**Side by Side** or **Inline**) at any width.
  - **Pin / Unpin:** Protects important queries from ring-buffer eviction.
  - **Delete** and **Clear History** (with optional **Keep Pinned**).
- **Pause / Resume Recording** stops or resumes automatic capture without losing existing entries. The notification shows only the latest state.

## Security, encryption, and retention

- **Dedicated OS-protected key:** History uses its own 32-byte AES-256 key stored as Electron `safeStorage` ciphertext in `<userData>/query-history-key.json` (`0600` on POSIX, independent of the Search Objects index key).
- **Zero plaintext on disk:** The metadata index (`<userData>/query-history/index.bin`), the encrypted append-only write journal (`<userData>/query-history/journal.bin`, AAD `(1, 'journal')`, compacted into `index.bin` every 128 writes and on shutdown), and per-entry payload files (`<userData>/query-history/entries/<id>.bin`) are gzip-compressed and encrypted with AES-256-GCM using a fresh 12-byte random IV per write and AAD binding `(version, id)`. Decompression enforces strict output bounds.
- **In-memory-only fallback:** When OS disk encryption is unavailable or locked (for example, Linux without a reachable Secret Service or KWallet keyring, or an isolated smoke profile), Varia never writes plaintext history to disk. History stays strictly in memory for the current session under the same limits, and the panel displays a **Session only (no OS encryption)** badge.
- **Credential-bearing DDL redaction:** Before storing an entry or building its preview snippet, Varia scans the SQL with a dialect-aware lexer and redacts string/hex literals carrying credentials to `'***REDACTED***'`. This covers direct secret keywords and parameters (`PASSWORD`, `OLD_PASSWORD`, `PASSWD`, `NEWPWD`, `OLDPWD`, `RMTPASSWORD`, `MEDIAPASSWORD`, `SECRET`, `CLIENT_SECRET`, `ACCESS_KEY`, `PRIVATE_KEY`, `PASS_PHRASE`, `PASSPHRASE`, `KEY_SOURCE`, `IDENTITY_VALUE`, `API_KEY`, `AUTH_TOKEN`, `ACCESS_TOKEN`), `IDENTIFIED BY` / `ENCRYPTION BY` / `DECRYPTION BY` clauses, passphrase/password functions (`ENCRYPTBYPASSPHRASE`, `DECRYPTBYPASSPHRASE`, `PWDENCRYPT`, `PWDCOMPARE`), legacy credential stored procedures (`sp_password`, `sp_addlogin`, `sp_addlinkedsrvlogin`, `sp_setapprole`, `sp_addapprole`, `sp_approlepassword`, `sp_change_users_login`), connection strings (`OPENROWSET` including the positional `'server'; 'user'; 'password'` form, `OPENDATASOURCE`, `@provstr`, `CONNECTION_OPTIONS`), and nested dynamic SQL string literals passed to `EXEC(...)`, `EXECUTE(...)`, and `sp_executesql` (bounded recursion). Connection passwords and query result rows are never stored.
- **Bounds and ring-buffer eviction:**
  - Single-entry SQL length matches the execution limit (`1,000,000` characters) so recorded scripts are never truncated into broken SQL.
  - Configure retention in **Tools › Options › Environment › Query History**:
    - **Record executed queries** (`environment.queryHistory.enabled`, default `false`)
    - **Maximum History Entries** (`environment.queryHistory.maxEntries`, `100`–`5,000`, default `1,000`)
    - **Maximum SQL Payload Size** (`environment.queryHistory.maxPayloadMiB`, `16`–`256` MiB, default `64` MiB)
    - **Record failed and canceled queries** (`environment.queryHistory.recordFailedQueries`, default `true`)
  - Whenever either bound is reached, the oldest **unpinned** entries and their `.bin` files are evicted automatically.
