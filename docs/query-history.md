# Local Query Execution History

Varia SQL Manager records executed SQL Server (Transact-SQL) and BigQuery (GoogleSQL) queries locally in an opt-in, OS-encrypted history store so you can search, inspect, reuse, or compare past runs without re-querying the server.

## Opening Query History

Open the **Query History** tab from:

- **View › Query History**
- Command Palette (`F1` / `Ctrl+Shift+P` / `⇧⌘P`) → **View: Query History**
- Keyboard shortcut: **`Alt+Shift+H`** on Windows and Linux, **`Ctrl+Shift+H`** on macOS

## Filtering, preview, and actions

- **Search:** Matches server names, databases/datasets, environment tags, error summaries, and full SQL text (loading individual encrypted payloads lazily on demand).
- **Filters:** Narrow entries by engine (**SQL Server**, **BigQuery**), execution outcome (**Succeeded**, **Failed**, **Cancelled**), **Pinned** favorites, server, and environment tag.
- **Date grouping:** Entries are grouped into **Today**, **Yesterday**, **This Week**, and **Older**.
- **Actions on a selected entry:**
  - **Open in New Tab:** Opens the full SQL in a new query tab with the matching dialect and connection target.
  - **Insert at Caret:** Inserts the SQL into the active query editor at the current caret or selection as one undoable edit.
  - **Copy SQL:** Copies the full SQL text to the clipboard.
  - **Diff with Active Tab:** Compares the selected history entry against the active SQL query tab in a read-only Monaco diff editor (side-by-side or inline).
  - **Pin / Unpin:** Protects important queries from ring-buffer eviction.
  - **Delete** and **Clear History** (with optional **Keep Pinned**).
- **Pause / Resume Recording:** Temporarily pauses or resumes automatic capture without losing existing entries.

## Security, encryption, and retention

- **Dedicated OS-protected key:** History uses its own 32-byte AES-256 key stored as Electron `safeStorage` ciphertext in `<userData>/query-history-key.json` (`0600` on POSIX, independent of the Search Objects index key).
- **Zero plaintext on disk:** Both the metadata index (`<userData>/query-history/index.bin`) and per-entry payload files (`<userData>/query-history/entries/<id>.bin`) are gzip-compressed and encrypted with AES-256-GCM using a fresh 12-byte random IV per write and AAD binding `(version, id)`. Decompression enforces strict output bounds.
- **In-memory-only fallback:** When OS disk encryption is unavailable or locked (for example, Linux without a reachable Secret Service or KWallet keyring, or an isolated smoke profile), Varia never writes plaintext history to disk. History stays strictly in memory for the current session under the same limits, and the panel displays a **Session only (no OS encryption)** badge.
- **Credential-bearing DDL redaction:** Before storing an entry or building its preview snippet, Varia scans the SQL with a dialect-aware lexer and redacts string literals following credential keywords (`PASSWORD`, `OLD_PASSWORD`, `SECRET`, `MASTER KEY`, `SYMMETRIC KEY`, `CERTIFICATE`, `CREDENTIAL`, `DECRYPTION BY`, `ENCRYPTION BY`, `IDENTIFIED BY`) to `'***REDACTED***'`. Connection passwords, connection strings, and query result rows are never stored.
- **Bounds and ring-buffer eviction:**
  - Single-entry SQL length matches the execution limit (`1,000,000` characters) so recorded scripts are never truncated into broken SQL.
  - Configure retention in **Tools › Options › Environment › Query History**:
    - **Record executed queries** (`environment.queryHistory.enabled`, default `true`)
    - **Maximum history entries** (`environment.queryHistory.maxEntries`, `100`–`5,000`, default `1,000`)
    - **Maximum SQL payload size** (`environment.queryHistory.maxPayloadMiB`, `16`–`256` MiB, default `64` MiB)
    - **Record failed and cancelled queries** (`environment.queryHistory.recordFailedQueries`, default `true`)
  - Whenever either bound is reached, the oldest **unpinned** entries and their `.bin` files are evicted automatically.
