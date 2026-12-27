# Ask before committing

This part is about SQL Server and comes from S0-15. S0-16 adds PostgreSQL. S0-17 adds a failover and finishes the page.

## Question

Does [asking before committing](../../../docs/platform-recovery.md#ask-before-committing) keep every load from being doubled
or lost in silence on a real SQL Server, when workers, the coordinator and the lines between them die, stall or go quiet at
the worst moment?

## Answer

**Change.** Permission to commit does what the page says, on SQL Server 2022 and 2025. No worker got permission after its
attempt was closed, and in all 2,160 combinations of fault, point and choice no load was doubled or lost in silence. But
those loads run no SQL of your own and fire no triggers. Four things get past the page:

- **SQL that commits by itself and is not marked** can double a load in silence, even after its attempt was closed. The page
  asks you to mark such SQL, but it does not say what happens if you forget.
- **A trigger that commits** does the same, without any `COMMIT` in your SQL. It also happens in a load without SQL of your
  own, and there is nothing to mark there.
- **Marked SQL that goes on after its transaction** can write its rows after somebody looked and found nothing. So the mark
  alone does not make a load safe either.
- **SQL that begins a transaction and never ends it** loses the load in silence, and Rune calls it committed. One more look
  at a number that SQL Server already gives prevents that.

What Rune should do about the first is a [question for the owner](#the-question-for-the-owner). The other three matter for
the answer.

### Each sentence

Both versions gave the same answers.

| Sentence | Result |
| --- | --- |
| A closed attempt can never commit | **Holds with a condition.** 0 of 396 closed attempts in the combinations left a row. 600 questions that arrived just as the limit closed their attempt got either a yes or a closed attempt, never both. **It fails** for SQL that commits by itself and is not marked, and for a trigger that commits, see below |
| No answer never means yes, and a second question saves again | **Holds.** The worker kept its transaction open until an answer came |
| SQL Server shows an active transaction only with the right `VIEW SERVER PERFORMANCE STATE` | **Holds.** `VIEW SERVER STATE` includes it. `VIEW SERVER SECURITY STATE` and `VIEW DATABASE STATE` are not enough |
| Without the right the result is *cannot tell* | **Holds** |
| After a restart the old transaction cannot be seen | **Holds with a condition:** the start of the server must be read from `sys.dm_os_sys_info`. See [How to read the start](#how-to-read-the-start). The numbers do begin again: 320,932 before the restart and 5,305 after it on 2022, 330,560 and 1,951 on 2025 |
| The marker blocks an old attempt | **Holds with a condition,** also for one that has not written its marker yet. While the old one still holds its marker, the check has to wait. **It fails** for marked SQL that goes on after its transaction |
| SQL that ends the transaction itself gives Unknown | **Holds with a condition:** SQL that can fail, lose its worker or lose contact around its own `COMMIT` must be marked. A trigger that commits in a load without SQL of your own gives Failed |
| A process that died before it noted that it was sending has sent nothing | **Holds.** 40 of 40, with permission given and no byte sent to the database |

## Numbers

All results and numbers on this page are from the proof workflow, [run
52038765691](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52038765691) on commit 1f36c609, unless a line says
otherwise: 117 cases passed and 22 failed as expected. The code has not changed since. None of the numbers decides the
answer except the zeros. A load is 100 rows in one transaction.

There are 10 faults: the worker dies, its machine stalls and comes back, the coordinator dies, the line to the database is
cut, held or drops what passes, and the line to the coordinator is cut, held, drops what passes or is down. There are 12
points, from *transaction open* to *result saved*. There are 9 ways to set up the step, which are the choices with and
without the right to see old transactions. That makes 1,080 combinations for each version.

| | 2022 | 2025 |
| --- | --- | --- |
| Loaded once | 998 | 998 |
| Left as Unknown for a person | 24 | 24 |
| Doubled by *Run it again* on a step that adds rows | 58 | 58 |
| Doubled or lost in silence | 0 | 0 |
| First attempt committed, failed, closed, Unknown | 423, 54, 198, 405 | the same |

- **The first attempt** ended in the state that the page says in all 2,160.
- **Run it again on a step that adds rows** ran 240 times for each version, and its first attempt was Unknown in 90. So about
  two of three Unknowns were doubled. That is the price of this choice. In 96 of the 116 cases the old worker came back and
  raised the alert. In the other 20 nobody would hear of it, so the warning beside the choice is needed. The number can
  change a little from run to run.
- **Run it again on a step that replaces its rows** never doubled.
- **The 24 left for a person** are all steps without the right, 12 with *Ask a person* and 12 with *My own check*. With the
  right, or with the marker, none was left.
- **Rules broken on purpose** were caught every time, 40 of 40 for each version: a check that looks too early (15), permission
  after the attempt was closed (10), a lost reply that counts as failed (10), and an answer before it is saved (5).
- **One permission** took 0.18 ms in the middle of 2,000, 0.98 ms at 99 % and 28.86 ms at the longest, with SQLite and one
  question after another.

## Machine and versions

- GitHub's `ubuntu-24.04` with 4 processors (Intel Xeon 6975P-C) and 15 GB of memory. The kind of disk is not known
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
- **A trigger's error says less than it seems.** Error 3609 says that a trigger ended the transaction, and it is the same
  whether the trigger committed or rolled back. So Rune cannot tell a harmless refusal from a load that is there.
- **A bulk copy that fires no triggers** needs the right to alter the target table if the table has any. In an earlier run
  of this proof every ordinary load failed because of that.
- **An error that says more.** If your SQL is sent with values, the driver uses `sp_executesql`, and SQL Server then reports
  error 266 when the number of open transactions has changed. Without values nothing is reported.
- **Over means visible.** In 1,000 commits, the rows could always be read as soon as the transaction was no longer listed.
- **The driver** must not reconnect or use a connection again: `ConnectRetryCount=0` and `Pooling=false` here.

### How to read the start

Every login can see when `tempdb` was made, which happens at each start. It looks like a way to read the start without a
right. It is wrong for a moment: a server that has just started accepts logins while it still shows the `tempdb` of the start
before. In 2 of the 4 restarts of this run it was still the old one in the first logins, 7 of 313 reads once and 1 of 71 the
other time. A server that is taken for the same one because of this makes a transaction that nobody can know about count as
over. `sqlserver_start_time` in `sys.dm_os_sys_info` was right at the first login in all 4. It needs the same right as the
look itself, so a login without it loses nothing.

## Not tried

- PostgreSQL (S0-16), and a failover or a copy that is behind (S0-17)
- SQL Server before 2022, Azure SQL Database, and SQL Server on Windows
- The death of the database server as one of the faults in the combinations. It was killed at two points only: before the
  commit arrived, and after it with the reply on its way
- Two faults in one load, a fault in a second attempt, and every order of messages. S1-56 does that for the real code
- A database with delayed durability. There SQL Server confirms a commit before it is on the disk, so a power cut can lose a
  load that Rune calls committed
- Triggers in the combinations. They ran in cases of their own
- SQL without a transaction, a transaction over several servers, and SQL that starts a job
- A coordinator that is away for longer than the contact limit. The limit was 2 seconds here, not five minutes
- The process beside the worker as a process of its own. It lived in the test here
- A power cut under the coordinator's store. Its process was killed, which does not test the disk
- A real person. The test answered as someone would who looks for the rows and waits while the screen says that the old
  transaction may still be running

## What would change in the design

All in [platform-recovery.md](../../../docs/platform-recovery.md#your-own-sql). The first two are under *Your own SQL*. The
new sentences are suggestions. Only the first and the sixth have been tried:

1. *Before asking to commit, Rune checks that the transaction it opened is still open, and stops as Unknown if it is not.*
   Add: *It also checks that the SQL has left no transaction of its own open inside it. If it has, Rune rolls back and the
   step fails.*
2. *You must mark such SQL, so that the worker gets permission before it sends it.* This waits for the
   [owner's answer](#the-question-for-the-owner).
3. In the table of states, three sentences are true only if nothing but Rune ends the transaction: *It can never commit
   afterwards*, *Failed: the target confirmed it did not happen, or the database itself answered your own SQL with an error*,
   and *A connection lost before permission was given counts as failed too, because nothing was committed*. For marked SQL,
   add: *If the transaction is gone after an error, the result is Unknown.* For a trigger that commits, the page has to say
   that Rune cannot protect the load.
4. [Wait until the old attempt is over](../../../docs/platform-recovery.md#wait-until-the-old-attempt-is-over-then-look):
   *when that database server last started* should say that this needs the same right as the look, and name
   `sys.dm_os_sys_info`.
5. The same part says *its "not loaded" counts only once the old transaction is over*. For marked SQL a transaction that is
   over proves nothing, because the SQL may still be running. Add: *For marked SQL it counts as "cannot tell" until the
   connection of the old attempt is gone.* The same goes for *If that works, the old attempt can never commit* under
   [Proof inside the target](../../../docs/platform-recovery.md#proof-inside-the-target-is-yours-to-build).
6. [Did it arrive](../../../docs/platform-recovery.md#did-it-arrive): *If the old worker later reports something else than
   was decided, an alert opens*. Say that this includes a late report that the SQL ended the transaction, after *not loaded*
   or *Run it again*. The proof does this now.
7. [Ask before committing](../../../docs/platform-recovery.md#ask-before-committing): say that a result which arrives while an
   Unknown is still open settles it.

## The question for the owner

What should Rune do about SQL in a transaction that may commit by itself and is not marked? None of the choices has been
tried, and the owner has not answered yet. The cases below show what each one would still miss.

| Choice | What it would still miss |
| --- | --- |
| (a) Leave it to the person, and say on the page and in the step that a load can then be doubled in silence | Everything below, but you have been told. The warning has to name triggers too |
| (b) Rune sets the mark by itself if the SQL contains `COMMIT` or `ROLLBACK` or calls a procedure, and you can take it away. More steps end as Unknown | A plain `INSERT`, `UPDATE`, `DELETE` or `MERGE` on a table with a trigger that commits (tried with `INSERT`). SQL that is put together at run time, unless every `EXEC` counts as calling a procedure |
| (c) Every SQL of your own in a transaction gets permission first. The most steps end as Unknown | Nothing in your own SQL is sent without permission any more |

Two gaps stay with every choice:

- A load into a table with a trigger that commits, without any SQL of your own. There is nothing to mark.
- Marked SQL that goes on after its transaction. (b) and (c) rest on the mark, so they need point 5 above as well.

## Fails: SQL that is not marked and commits after the attempt was closed

The step's SQL is `WAITFOR DELAY '00:00:05'; COMMIT` in a transaction, and nobody marked it. While it runs, the worker's
machine loses the coordinator. Rune gave no permission, so it closes the attempt, and at that moment no row is there. A little
later the SQL commits, and 100 rows are there. The piece would have run again at once and loaded them a second
time. If the worker finds the coordinator again, an alert opens, because the SQL ended without an error. If it
ends with an error instead, the late report is only *Failed*, and no alert opens, as with [the trigger
below](#fails-a-trigger-that-commits). Marked, the same SQL gives Unknown.

SQL that puts its `COMMIT` together at run time, `DECLARE @s varchar(20) = 'COM' + 'MIT'; ...; EXEC (@s)`, does the same,
and nobody can find the word in it.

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

It is also enough to lose the database. The step's SQL is `COMMIT; WAITFOR DELAY '00:00:05'`, and the line to the database is
cut while it waits. The step counts as failed and 100 rows are there. The sentence is *A connection lost before permission
was given counts as failed too, because nothing was committed*.

## Fails: SQL that begins a transaction and leaves it open

The step's SQL is `BEGIN TRANSACTION`. The transaction that Rune opened is still open, so the check of the page is content.
But the commit then only ends the inner one. SQL Server answers it without an error, Rune says committed, and everything is
rolled back when the connection closes. The load is lost in silence.

`@@TRANCOUNT` is 2 instead of 1 at the moment of the check. With a look at it, the step fails and nothing is lost, which is
a case of its own that passes. The case that fails here leaves that look out on purpose.

## Fails: a trigger that commits

The target has a table with a trigger that runs `COMMIT`. SQL Server ends the transaction there and answers with error 3609.

- The step's SQL is a plain `INSERT` into that table, not marked. The step counts as failed, and the 100 rows of the load are
  there. Its next try would load them a second time.
- The same with `WAITFOR DELAY '00:00:05'` before it, and contact is lost while it waits. The attempt is closed with 0 rows,
  and later 100 rows are there. The late report is *Failed*, so **no alert opens**.
- There is no SQL of your own, and the load itself fires such a trigger. That is the default of [the fastest correct
  path](../../../docs/platform-proposal.md#the-fastest-correct-path). The step counts as failed, and the first 50 rows stay.

Marked, the first two give Unknown. The third has nothing to mark. The sentences are *It can never commit afterwards* and
*the target confirmed it did not happen*.

## Fails: marked SQL that goes on after its transaction

The step's SQL is marked. It runs `ROLLBACK`, waits 8 seconds and inserts its 100 rows, each statement by itself. It has
permission, and contact is lost while it waits. The attempt is Unknown, as it should be. The old transaction is over and no
rows are there, so *My own check* says *not loaded* and the step runs again. Then the first attempt inserts its rows, and the
load is there twice.

The marker does not help. The `ROLLBACK` takes the marker away, the check can write *closed*, and the old attempt goes on.

When the old worker reports, an alert opens. Before the review the coordinator raised it only for a closed attempt, so this
was doubled in silence. If the old worker never reports, nobody hears of it.

The sentence is *So its "not loaded" counts only once the old transaction is over*.
