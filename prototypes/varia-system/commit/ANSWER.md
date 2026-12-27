# Ask before committing

This part is about SQL Server and comes from S0-15. S0-16 adds PostgreSQL. S0-17 adds a failover and finishes the page.

## Question

Does [asking before committing](../../../docs/platform-recovery.md#ask-before-committing) keep every load from being doubled
or lost in silence on a real SQL Server, when workers, the coordinator and the lines between them die, stall or go quiet at
the worst moment?

## Answer

**Change.** Permission to commit does what the page says, on SQL Server 2022 and 2025. No worker got permission after its
attempt was closed, and in all 2,160 combinations of fault, point and choice no load was doubled or lost in silence. But a
closed attempt can still commit if its SQL does that by itself, without having been marked. So what has to change is the
part about [your own SQL](../../../docs/platform-recovery.md#your-own-sql) inside a transaction. As the page stands, two
kinds of SQL get past it:

- SQL that commits by itself and is not marked can double a load in silence, even after its attempt was closed. The page asks
  you to mark such SQL, but it does not say what happens if you forget.
- SQL that begins a transaction and never ends it loses the load in silence, and Rune calls it committed. One more look at
  a number that SQL Server already gives prevents that.

### Each sentence

Both versions gave the same answers.

| Sentence | Result |
| --- | --- |
| A closed attempt can never commit | **Holds with a condition.** 0 of 396 closed attempts in the combinations left a row. 600 questions that arrived just as the limit closed their attempt got either a yes or a closed attempt, never both. **It fails** for SQL that commits by itself and is not marked, see below |
| No answer never means yes, and a second question saves again | **Holds.** The worker kept its transaction open until an answer came |
| SQL Server shows an active transaction only with the right `VIEW SERVER PERFORMANCE STATE` | **Holds.** `VIEW SERVER STATE` includes it. `VIEW SERVER SECURITY STATE` and `VIEW DATABASE STATE` are not enough |
| Without the right the result is *cannot tell* | **Holds** |
| After a restart the old transaction cannot be seen | **Holds with a condition:** the start of the server must be read from `sys.dm_os_sys_info`. See [How to read the start](#how-to-read-the-start). The numbers do begin again: 317,336 before the restart and 2,747 after it |
| The marker blocks an old attempt | **Holds,** also for one that has not written its marker yet. While the old one still holds its marker, the check has to wait |
| SQL that ends the transaction itself gives Unknown | **Holds with a condition:** SQL that can fail, lose its worker or lose contact around its own `COMMIT` must be marked |
| A process that died before it noted that it was sending has sent nothing | **Holds.** 40 of 40, with permission given and no byte sent to the database |

## Numbers

The combinations are from the proof workflow, [run 52026549257](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52026549257). None of
them decides the answer except the zeros. A load is 100 rows in one transaction.

There are 10 faults: the worker dies, its machine stalls and comes back, the coordinator dies, the line to the database is
cut, held or drops what passes, and the line to the coordinator is cut, held, drops what passes or is down. There are 12
points, from *transaction open* to *result saved*. There are 9 ways to set up the step, which are the choices with and
without the right to see old transactions. That makes 1,080 combinations for each version.

| | 2022 | 2025 |
| --- | --- | --- |
| Loaded once | 998 | 997 |
| Left as Unknown for a person | 24 | 24 |
| Doubled by *Run it again* on a step that adds rows | 58 | 59 |
| Doubled or lost in silence | 0 | 0 |
| First attempt committed, failed, closed, Unknown | 423, 54, 198, 405 | the same |

- **The first attempt** ended in the state that the page says in all 2,160.
- **Run it again on a step that adds rows** ran 240 times for each version, and its first attempt was Unknown in 90. So about
  two of three Unknowns were doubled. That is the price of this choice. In 97 of the 117 cases the old worker came back and
  raised the alert. In the other 20 nobody would hear of it, so the warning beside the choice is needed. The number changes
  a little from run to run.
- **Run it again on a step that replaces its rows** never doubled.
- **The 24 left for a person** are all steps without the right, 12 with *Ask a person* and 12 with *My own check*. With the
  right, or with the marker, none was left.
- **Rules broken on purpose** were caught every time, 40 of 40 for each version: a check that looks too early (15), permission
  after the attempt was closed (10), a lost reply that counts as failed (10), and an answer before it is saved (5).
- **One permission** took 0.31 ms in the middle of 2,000, 2.59 ms at 99 % and 28.53 ms at the longest, with SQLite and one
  question after another.

## Machine and versions

- GitHub's `ubuntu-24.04` with 4 processors (AMD EPYC 9V45) and 15 GB of memory. The kind of disk is not known
- SQL Server 2022 (16.0.4335.5) and 2025 (17.0.5075.4), Developer edition, in containers on the same machine
- .NET 11, Microsoft.Data.SqlClient 7.1.2, Microsoft.Data.Sqlite.Core 11.0.0, SQLitePCLRaw.bundle_e_sqlite3 3.0.5
- SQLite with a write-ahead log and `synchronous = FULL`

## Run it again

`node prototypes/varia-system/run.mjs commit` on Linux with Docker. It takes about 20 minutes in the workflow. Nothing has to
be prepared. `COMMIT_LANES` sets how many loads run side by side.

For another database, write a class for `ITarget` and `ILoad` in `Target.cs` and name its kind in `ITarget.Of`. The coordinator,
the relays, the faults, the combinations, the checker and most sentences then work as they are. `Proof.RunAsync` still names
SQL Server and its port, and `Sentences.AllAsync` starts `SqlServerSentences`.

## Things the build has to know

- **Where the note goes.** The note that a commit is about to be sent must outlive the process that writes it. Here the
  worker writes it into the pipe to the process beside it, before it sends anything. That process reads the pipe to its end
  before it reports the death.
- **A late result.** If the old worker reports while an Unknown is still open, its report settles it. The page does not say
  so. Without this, more Unknowns would wait for a person.
- **A closed attempt can still hold locks.** The next attempt starts at once, but a stalled old one keeps its transaction,
  and `SqlBulkCopy` locks whole pages. So the next one may have to wait until the old connection is gone. The proof turned
  page locks off on its table, only so that its loads do not hold up each other.
- **An early look** found nothing in a database with `READ_COMMITTED_SNAPSHOT`, and waited for the old transaction without it.
  So a check that looks too early may seem fine on one database and double rows on another.
- **An error that says more.** If your SQL is sent with values, the driver uses `sp_executesql`, and SQL Server then reports
  error 266 when the number of open transactions has changed. Without values nothing is reported.
- **Over means visible.** In 1,000 commits, the rows could always be read as soon as the transaction was no longer listed.
- **The driver** must not reconnect or use a connection again: `ConnectRetryCount=0` and `Pooling=false` here.

### How to read the start

Every login can see when `tempdb` was made, which happens at each start. It looks like a way to read the start without a
right. It is wrong for a moment: a server that has just started accepts logins while it still shows the `tempdb` of the start
before. In one run on a PC, a restarted server was taken for the same one because of this, and a transaction that nobody
could know about counted as over. `sqlserver_start_time` in `sys.dm_os_sys_info` was right at once. It needs the same right
as the look itself, so a login without it loses nothing.

## Not tried

- PostgreSQL (S0-16), and a failover or a copy that is behind (S0-17)
- SQL Server before 2022, Azure SQL Database, and SQL Server on Windows
- The death of the database server as one of the faults in the combinations. It was killed at two points only: before the
  commit arrived, and after it with the reply on its way
- Two faults in one load, a fault in a second attempt, and every order of messages. S1-56 does that for the real code
- SQL without a transaction, a transaction over several servers, and SQL that starts a job
- A coordinator that is away for longer than the contact limit. The limit was 2 seconds here, not five minutes
- The process beside the worker as a process of its own. It lived in the test here
- A power cut under the coordinator's store. Its process was killed, which does not test the disk
- A real person. The test answered as someone would who looks for the rows and waits while the screen says that the old
  transaction may still be running

## What would change in the design

All in [platform-recovery.md](../../../docs/platform-recovery.md#your-own-sql). The first two are under *Your own SQL*:

1. *Before asking to commit, Rune checks that the transaction it opened is still open, and stops as Unknown if it is not.*
   Add: *It also checks that the SQL has left no transaction of its own open inside it. If it has, Rune rolls back and the
   step fails.*
2. *You must mark such SQL, so that the worker gets permission before it sends it.* This is the
   question for the owner. My suggestion, which has not been tried: *Rune marks a step by itself if its SQL contains `COMMIT`
   or `ROLLBACK` or calls a procedure, because it cannot see inside one. You can take the mark away. If such SQL is not
   marked, a closed attempt can still commit, and the load can be doubled without a warning.*
3. In the table of states, *Failed* includes a database that *answered your own SQL with an error*. Add: *unless the SQL was
   marked and the transaction is gone. Then the result is Unknown.*
4. [Wait until the old attempt is over](../../../docs/platform-recovery.md#wait-until-the-old-attempt-is-over-then-look): *when
   that database server last started* should say that this needs the same right as the look, and name
   `sys.dm_os_sys_info`.
5. [Ask before committing](../../../docs/platform-recovery.md#ask-before-committing): say that a result which arrives while an
   Unknown is still open settles it.

## Fails: SQL that is not marked and commits after the attempt was closed

The step's SQL is `WAITFOR DELAY '00:00:05'; COMMIT` in a transaction, and nobody marked it. While it runs, the worker's
machine loses the coordinator. Rune gave no permission, so it closes the attempt, and at that moment no row is there. A little
later the SQL commits, and 100 rows are there. The piece would have run again at once and loaded them a second
time. If the worker finds the coordinator again, an alert opens. Marked, the same SQL gives Unknown.

The sentence is *It can never commit afterwards, so its piece runs again at once*.

## Fails: SQL that is not marked, commits and then fails

The step's SQL is `COMMIT; THROW 50000, 'no', 1;` in a transaction, and nobody marked it. The rows are there. Rune sees an
error and no open transaction, which is also what every ordinary error looks like while *Stop at the first error* is on. So
the step counts as failed, and its next try would load the rows a second time. Marked, the same SQL gives Unknown.

The sentence is *Then a person always decides*. It is reached only if the SQL ends without an error.

## Fails: SQL that is not marked, commits and then loses its worker

The step's SQL is `COMMIT`, nobody marked it, and the worker dies before it can look at the transaction. Rune gave no
permission, so it closes the attempt and would run the piece again at once, which loads the rows a second time.
Marked, the same SQL gives Unknown.

The sentence is the same as in the first case.

## Fails: SQL that begins a transaction and leaves it open

The step's SQL is `BEGIN TRANSACTION`. The transaction that Rune opened is still open, so the check of the page is content.
But the commit then only ends the inner one. SQL Server answers it without an error, Rune says committed, and everything is
rolled back when the connection closes. The load is lost in silence.

`@@TRANCOUNT` is 2 instead of 1 at the moment of the check. With a look at it, the step fails and nothing is lost, which is
a case of its own that passes. The case that fails here leaves that look out on purpose.

## Fails: a trigger that commits

Cases added after the review. Their results are written here once the proof workflow has run them.

## Fails: marked SQL that goes on after its transaction

Cases added after the review. Their results are written here once the proof workflow has run them.
