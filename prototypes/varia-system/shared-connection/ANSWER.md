# Share one connection between a Script and the connector

## Question

Can a Script and the SQL Server connector, each compiled and loaded separately, work in one open connection and its
transaction, with the real types of the driver? And can another extension use its own version of the driver in the same
process? This is the point *Shared connection* of [the gate of stage
0](../../../docs/platform-proposal.md#the-gate-of-stage-0), and step 5 of [how an extension is written, compiled and
deployed](../../../docs/platform-extensions.md#written-compiled-and-deployed-in-varia).

## Answer

**Keep.** It worked on Windows and on Linux, each with a real SQL Server.

- The connector opened a connection and a transaction, and handed them on as `DbConnection` and `DbTransaction`. The Script,
  which builds on the connector, cast them to `SqlConnection` and `SqlTransaction`. It then used `SqlBulkCopy` and an
  ordinary command. No reflection was needed.
- When the connector rolled back, the rows of both were gone. When it committed, both were there. Another connection
  counted them.
- The driver was loaded once for the two, in the load context of the connector.
- A third extension brought an older version of the driver, 7.0.5 beside 7.1.2. While the transaction of the connector
  was open, it wrote and committed 501 rows of its own. They stayed when the connector rolled back.
- That is a hard case: Microsoft gives both versions the same assembly version, 7.0.0.0, so .NET sees one name with two
  different files. Only the separate loading keeps them apart. On Windows each also loaded its own native file, although
  the two files have the same name.

Two mistakes were made on purpose, and the tests notice both:

- A Script that opens a connection of its own works without any error, but its rows are still there after the rollback.
  Nothing stops a Script from doing this.
- A Script that does not build on the connector, but brings a copy of the same driver version, fails at the first cast:
  `SqlConnection` cannot be cast to `SqlConnection`.

## Numbers

These decide the answer. Each is a number of rows: those of the bulk copy + that of the command.

| Case | In the open transaction | Afterwards, from another connection |
| --- | --- | --- |
| Rollback | 1000 + 1 | 0 + 0 |
| Commit | 1000 + 1 | 1000 + 1 |
| A Script with its own connection, rollback | not in this transaction | 1000 + 1 |
| Third extension, while the first transaction is rolled back | 500 + 1, in its own transaction | 500 + 1 |

They were the same on Windows and on Linux, and in every run of the finished tests: three on the Windows PC and two on GitHub's
Linux by the time this was written. Nothing was timed.

## Machine and versions

- Windows PC: Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300, .NET 11.0.0, with SQL Server 2025
  Developer (17.0.1000.7) on the same PC, reached through shared memory with Windows sign-in
- GitHub's `ubuntu-24.04` (Ubuntu 24.04.5, x64), .NET 11.0.1, with SQL Server 2022 Developer (16.00.4335) in a container on the
  same machine, reached through TCP with SQL Server sign-in
- GitHub's `windows-latest` (x64), .NET 11.0.1, without a SQL Server: only the loading of the driver and its native files
- Microsoft.Data.SqlClient 7.1.2, the version of the app, with its native file 7.1.2
- Microsoft.Data.SqlClient 7.0.5 for the third extension, with its native file 6.0.4. Only this proof uses it

## Run it again

`node prototypes/varia-system/run.mjs shared-connection` needs the .NET 11 SDK and nuget.org, and Docker on Linux for the
database. On Windows it runs only what needs no server.

For the database on Windows, set `VARIA_TEST_SQL_SERVER` and `VARIA_TEST_SQL_SCRATCH=1`, and for SQL Server sign-in also
`VARIA_TEST_SQL_USER` and `VARIA_TEST_SQL_PASSWORD`. Then add `--by-hand`. It makes a scratch database and drops it at the
end.

Windows cannot delete the loaded files while the program runs. So each run there leaves a folder
`varia-shared-connection-…` in the temporary folder.

## By hand: the transaction on Windows

All five cases of the command passed on the Windows PC in each of three runs, on 26 and 27 December 2026. The rows are in
[Numbers](#numbers). Windows had loaded `Microsoft.Data.SqlClient.SNI.dll` 7.1.2 of the connector and 6.0.4 of the third
extension, each from its own folder.

## Not tried

- TCP to SQL Server on Windows. The server on the PC did not accept it, so its cases went through shared memory. On GitHub's
  Windows both versions of the driver only tried a TCP port where nothing listens
- A Mac. The task names Windows and Linux
- Other versions of the driver together, such as 6.1 or a preview, and more than two at once
- Encryption with a checked certificate, and Entra sign-in
- An error inside the transaction, and a Script that ends the transaction itself
- Two extensions that share one driver without one building on the other. S0-08 found that the driver then has to be in an
  extension of its own
- Removing an extension with the driver from memory
- What two copies of the driver cost. Each has its own connection pool and its own memory

## What would change in the design

Nothing.
