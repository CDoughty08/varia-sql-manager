# Ask before committing

This part is about SQL Server and comes from S0-15. S0-16 adds PostgreSQL. S0-17 adds a failover and finishes the page.

## Question

Does [asking before committing](../../../docs/platform-recovery.md#ask-before-committing) keep every load from being doubled
or lost in silence on a real SQL Server, when workers, the coordinator and the lines between them die, stall or go quiet at
the worst moment?

## Answer

**Change.** Permission to commit does what the page says, on SQL Server 2022 and 2025. No worker got permission after its
attempt was closed, and in all 2,160 combinations of fault, point and choice no load was doubled or lost in silence. But
those loads run no SQL of your own and fire no triggers. Five things got past the page:

| What | Now |
| --- | --- |
| **SQL that commits by itself and is not marked** doubles a load in silence, even after its attempt was closed | Solved, unless a person takes the mark away. The owner decided that [Rune marks it by itself](#what-rune-marks) |
| **SQL that catches the error of a trigger that rolled back** goes on without a transaction, and what it writes stays behind a *Failed* or *Closed* attempt | Solved in the same way: Rune marks every `TRY ... CATCH` |
| **SQL that begins a transaction and never ends it** loses the load, and Rune calls it committed | Solved. Rune looks for it before the commit, rolls back, and the step fails |
| **Marked SQL that goes on after its transaction** writes its rows after somebody looked and found nothing | Open. A proposal is tested. See [the question](#the-question-for-the-owner) |
| **A trigger that commits** does the same as the first, without any `COMMIT` in the step, also in a load without SQL of your own | Open. A proposal is tested. See [the question](#the-question-for-the-owner) |

### Each sentence

Both versions gave the same answers.

| Sentence | Result |
| --- | --- |
| A closed attempt can never commit | **Holds with a condition.** 0 of 396 closed attempts in the combinations left a row. 600 questions that arrived just as the limit closed their attempt got either a yes or a closed attempt, never both. SQL that commits by itself is marked by Rune and gives Unknown. **It fails** for a trigger that commits, and if a person takes the mark away, see below |
| No answer never means yes, and a second question saves again | **Holds.** The worker kept its transaction open until an answer came |
| SQL Server shows an active transaction only with the right `VIEW SERVER PERFORMANCE STATE` | **Holds.** `VIEW SERVER STATE` includes it. `VIEW SERVER SECURITY STATE` and `VIEW DATABASE STATE` are not enough |
| Without the right the result is *cannot tell* | **Holds** |
| After a restart the old transaction cannot be seen | **Holds with a condition:** the start of the server must be read from `sys.dm_os_sys_info`. See [How to read the start](#how-to-read-the-start). The numbers do begin again: 325,755 before the restart and 4,891 after it on 2022, 334,122 and 1,865 on 2025 |
| The marker blocks an old attempt | **Holds with a condition,** also for one that has not written its marker yet. While the old one still holds its marker, the check has to wait. **It fails** for marked SQL that goes on after its transaction |
| SQL that ends the transaction itself gives Unknown | **Holds with a condition:** the SQL is marked, which Rune does by itself. **It fails** for a trigger that commits, which gives Failed |
| A process that died before it noted that it was sending has sent nothing | **Holds.** 40 of 40, with permission given and no byte sent to the database |

## What Rune marks

`PlainSql.cs` reads the SQL with Microsoft's own parser, `Microsoft.SqlServer.TransactSql.ScriptDom`, in the version that
the app uses. It lists what is plain, not what is dangerous. So a statement, a source of rows or a kind of value that
is not in the list is marked, also one that nobody thought of.

**Plain** are only these, also inside each other:

- `SELECT`, also with `INTO`, `INSERT`, `UPDATE`, `DELETE` and `MERGE`
- `DECLARE` of a variable or a table variable, and `SET @variable`
- `IF`, `WHILE`, `BREAK`, `CONTINUE`, `RETURN` and `BEGIN ... END`
- `THROW`, `RAISERROR` and `PRINT`
- `WAITFOR DELAY` and `WAITFOR TIME`
- `SET NOCOUNT`

They stay plain only if they read and write tables, views, functions, JSON and variables of this server. `INSERT ... EXEC`,
a name with four parts, `OPENQUERY`, `OPENROWSET` and `OPENDATASOURCE` are marked. `TRUNCATE TABLE` and `CREATE TABLE` are
marked too. They cannot commit either, but the list is short on purpose. `AI_GENERATE_EMBEDDINGS` of SQL Server 2025 is
marked, because it calls the address of its model.

**`TRY ... CATCH` is marked,** although it cannot end the transaction. A trigger may refuse a row with `ROLLBACK`, which is
ordinary. The error stops plain SQL, but SQL that catches it goes on, and then each statement commits by itself. The test
ran a trigger that rolls back in nine forms of plain SQL. None went on. With `TRY ... CATCH` it did.

**What the test did.** 84 texts that try to fool it, such as a `COMMIT` in a comment, a string or a quoted name, right
behind a `SELECT 1` without a space, in a loop or put together at run time, a procedure call as the first statement, `GO`,
`WAITFOR (RECEIVE ...)` and another server inside an `EXISTS`. All 84 were read as expected. The server then ran the plain
ones and those that hide an end, and agreed with each. So it did for 127 unusual characters, such as those that look like
a space or the end of a line, at five places of a `COMMIT`. By hand on one PC, with SQL Server 2025, I did the same with
every character of 16 bits at 13 places, apart from the halves of pairs, of which I tried three. None hid a `COMMIT`.

**What it cannot see:**

- **a trigger that commits,** which the step says, or one that rolls back and then writes something itself
- **a view, function or synonym** that leads to a trigger, to another server or to code in .NET. The text has only its name
- **what a function does.** A function cannot commit, but one in .NET can do something outside the database
- **a function of the server that is new and looks like any other.** The parser knows those of today that call a model by
  their form. A later one could be read as an ordinary function

**What the mark costs.** A step whose worker is lost while marked SQL runs, or that loses contact, is Unknown and no
longer closed. And there is a second price: **a procedure that fails with an ordinary error is Unknown too,** if the error
ended the transaction, and *Stop at the first error* makes sure of that. Rune cannot see if the procedure had committed
before, or had rolled back and then written something. With `SET XACT_ABORT OFF` in the SQL, the same procedure left the
transaction open and gave Failed. SQL with `TRY ... CATCH` pays the same price, also if its `CATCH` has only a `THROW`.

## Numbers

All results and numbers on this page are from the proof workflow, [run
52058631901](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52058631901) on commit 895c3e22c, unless a line
says otherwise: 234 cases passed and 14 failed as expected. The code has not changed since. None of the numbers decides
the answer except the zeros. A load is 100 rows in one transaction.

There are 10 faults: the worker dies, its machine stalls and comes back, the coordinator dies, the line to the database is
cut, held or drops what passes, and the line to the coordinator is cut, held, drops what passes or is down. There are 12
points, from *transaction open* to *result saved*. There are 9 ways to set up the step, which are the choices with and
without the right to see old transactions. That makes 1,080 combinations for each version.

| | 2022 | 2025 |
| --- | --- | --- |
| Loaded once | 996 | 998 |
| Left as Unknown for a person | 24 | 24 |
| Doubled by *Run it again* on a step that adds rows | 60 | 58 |
| Doubled or lost in silence | 0 | 0 |
| First attempt committed, failed, closed, Unknown | 423, 54, 198, 405 | the same |

- **The first attempt** ended in the state that the page says in all 2,160.
- **Run it again on a step that adds rows** ran 240 times for each version, and its first attempt was Unknown in 90. So
  about two of three Unknowns were doubled. That is the price of this choice. In 98 of the 118 cases the old worker came
  back and raised the alert. In the other 20 nobody would hear of it, so the warning beside the choice is needed. The
  number can change a little from run to run.
- **Run it again on a step that replaces its rows** never doubled.
- **The 24 left for a person** are all steps without the right, 12 with *Ask a person* and 12 with *My own check*. With the
  right, or with the marker, none was left.
- **Rules broken on purpose** were caught every time, 40 of 40 for each version: a check that looks too early (15),
  permission after the attempt was closed (10), a lost reply that counts as failed (10), and an answer before it is saved
  (5).
- **One permission** took 0.43 ms in the middle of 2,000, 3.32 ms at 99 % and 38.57 ms at the longest, with SQLite and one
  question after another.

## Machine and versions

- GitHub's `ubuntu-24.04` with 4 processors (AMD EPYC 7763) and 15 GB of memory. The kind of disk is not known
- SQL Server 2022 (16.0.4335.5) and 2025 (17.0.5075.4), Developer edition, in containers on the same machine
- .NET 11, Microsoft.Data.SqlClient 7.1.2, Microsoft.SqlServer.TransactSql.ScriptDom 180.154.0, Microsoft.Data.Sqlite.Core
  11.0.0, SQLitePCLRaw.bundle_e_sqlite3 3.0.5
- SQLite with a write-ahead log and `synchronous = FULL`

## Run it again

`node prototypes/varia-system/run.mjs commit` on Linux with Docker. It takes 20 to 27 minutes in the workflow. Nothing has
to be prepared. Both versions run side by side, and the names of the cases begin with the container's. `COMMIT_LANES` sets
how many loads run at once for each.

For another database, write a class for `ITarget` and `ILoad` in `Target.cs` and name its kind in `ITarget.Of`. The
coordinator, the relays, the faults, the combinations, the checker and most sentences then work as they are. `WhyMarked`
may say that all SQL is marked if nothing can read it. `Proof.OneAsync` still names SQL Server and its port,
`Sentences.AllAsync` starts `SqlServerSentences`, and `OwnSql.cs` and `Proposals.cs` are about SQL Server only.

## Things the build has to know

- **Where the note goes.** The note that a commit is about to be sent must outlive the process that writes it. Here the
  worker writes it into the pipe to the process beside it, before it sends anything. That process reads the pipe to its end
  before it reports the death.
- **A late result.** If the old worker reports while an Unknown is still open, its report settles it. The page does not say
  so. Without this, more Unknowns would wait for a person.
- **A closed attempt can still hold locks.** The next attempt starts at once, but a stalled old one keeps its transaction,
  and `SqlBulkCopy` locks whole pages. So the next one may have to wait until the old connection is gone. The proof turned
  page locks off on its table, only so that its loads do not hold up each other.
- **An early look** found nothing in a database with `READ_COMMITTED_SNAPSHOT`, and waited for the old transaction without
  it. So a check that looks too early may seem fine on one database and double rows on another.
- **A trigger's error says less than it seems.** Error 3609 says that a trigger ended the transaction, and it is the same
  whether the trigger committed or rolled back.
- **The driver misses the end of a transaction during a bulk copy.** If a trigger ended it, the driver goes on as if it were
  open, and every later command gets error 3971. After a `Rollback()`, which gets that error too, the connection can be
  used again. If the trigger also began a new transaction, it cannot, with error 3989.
- **`SqlTransaction.Rollback()` can throw a `NullReferenceException`** when the line to the database was cut. It has to be
  caught like a lost line. In the two runs before this one, 2 and 3 workers broke there, and no case showed it, because
  the process beside them reported their death. Now every part of the proof counts the workers that broke.
- **The parser can take its process down.** SQL with 200 brackets or blocks inside each other was read, and with 2,000 the
  process ended with a stack overflow, which no code can catch. The build needs a limit before it parses.
- **Rune has to read each batch as it sends it.** The parser splits at `GO` by itself, but it cannot read `GO` with a count.
- **A bulk copy that fires no triggers** needs the right to alter the target table if the table has any. In an earlier run
  of this proof every ordinary load failed because of that.
- **An error that says more.** If your SQL is sent with values, the driver uses `sp_executesql`, and SQL Server then reports
  error 266 when the number of open transactions has changed. Without values nothing is reported, unless a procedure did it.
- **Over means visible.** In 1,000 commits, the rows could always be read as soon as the transaction was no longer listed.
- **The driver** must not reconnect or use a connection again: `ConnectRetryCount=0` and `Pooling=false` here.

### How to read the start

Every login can see when `tempdb` was made, which happens at each start. It looks like a way to read the start without a
right. It is wrong for a moment: a server that has just started accepts logins while it still shows the `tempdb` of the
start before. In 3 of the 4 restarts of this run some logins of the first 5 seconds still read the old one: 34 of 260, 2
of 56 and 2 of 56 reads. In earlier runs it was 1, 2 and 4 of 4. A server that is taken for the same one because of this
makes a transaction that nobody can know about count as over. `sqlserver_start_time` in `sys.dm_os_sys_info` was right at
the first login in all 4. It needs the same right as the look itself, so a login without it loses nothing.

## Not tried

- PostgreSQL (S0-16), and a failover or a copy that is behind (S0-17)
- SQL Server before 2022, Azure SQL Database, and SQL Server on Windows
- The death of the database server as one of the faults in the combinations. It was killed at two points only: before the
  commit arrived, and after it with the reply on its way
- Two faults in one load, a fault in a second attempt, and every order of messages. S1-56 does that for the real code
- A database with delayed durability. There SQL Server confirms a commit before it is on the disk, so a power cut can lose a
  load that Rune calls committed
- Triggers that commit, and your own SQL, in the combinations. They ran in cases of their own
- For the proposals: a computer that vanishes without closing its connection, SQL that started a job or called another
  server, and a login without the right in the 120 loads with a harmless trigger
- SQL without a transaction, a transaction over several servers, and SQL that starts a job
- A real call of `AI_GENERATE_EMBEDDINGS`. It was only read
- A coordinator that is away for longer than the contact limit. The limit was 2 seconds here, not five minutes
- The process beside the worker as a process of its own. It lived in the test here
- A power cut under the coordinator's store. Its process was killed, which does not test the disk
- A real person. The test answered as someone would who looks for the rows and waits while the screen says that the old
  transaction may still be running

## What would change in the design

All in [platform-recovery.md](../../../docs/platform-recovery.md). What the owner decided is in it, under *Your own SQL*.
The rest are suggestions:

1. In the table of states, three sentences are true only if nothing but Rune ends the transaction: *It can never commit
   afterwards*, *Failed: the target confirmed it did not happen, or the database itself answered your own SQL with an
   error*, and *A connection lost before permission was given counts as failed too, because nothing was committed*. For
   marked SQL, add: *If the transaction is gone after an error, the result is Unknown.* For triggers it depends on [the
   question](#the-question-for-the-owner).
2. *So its "not loaded" counts only once the old transaction is over* depends on the question too, and so does *If that
   works, the old attempt can never commit*.
3. [Wait until the old attempt is over](../../../docs/platform-recovery.md#wait-until-the-old-attempt-is-over-then-look):
   *when that database server last started* should say that this needs the same right as the look, and name
   `sys.dm_os_sys_info`.
4. [Did it arrive](../../../docs/platform-recovery.md#did-it-arrive): *If the old worker later reports something else than
   was decided, an alert opens*. Say that this includes a late report that the SQL ended the transaction, after *not loaded*
   or *Run it again*. The proof does this.
5. [Your own SQL](../../../docs/platform-recovery.md#your-own-sql): name `TRY ... CATCH` among what Rune marks. The rule
   covers it, but people will meet it often and wonder why.
6. [Ask before committing](../../../docs/platform-recovery.md#ask-before-committing): say that a result which arrives
   while an Unknown is still open settles it.

## The question for the owner

Two gaps are open, and no design page says anything about the proposals below. Both were tried on both versions, next to
the same case without them.

### Marked SQL that goes on

**Proposal.** For marked SQL, *not loaded* counts only once the **connection** of the old attempt is gone, not only its
transaction. Before it asks for permission, the worker also reads the number of its session and when that session began.

- **It works.** The case that doubles today is loaded once: *My own check* waits, and then finds the rows. If the old
  process dies, its SQL ends with the connection, and the step runs again safely. In 60 rounds for each version, SQL that
  wrote row after row lost its line. Once its connection was no longer listed, no more rows came. It was gone after 73 ms
  at the longest on 2022, and after 753 ms on 2025.
- **A session number that is used again** fools nobody. It came back at the next login, and the time of the login told the
  two apart.
- **The right** is the one the page already names, `VIEW SERVER PERFORMANCE STATE`, or `VIEW SERVER STATE`. A login
  without it sees its own session only, and gets no error. So the start of the server, which needs the same right, must be
  read in the same statement. Otherwise "I may not see it" would look like "it is gone". Without the right the answer is
  *cannot tell*, and a person decides.
- **After a restart** of the server the answer is *cannot tell*, as for the transaction.
- **The marker is no longer enough for marked SQL.** It speaks only for the transaction it was in, and SQL that rolled
  back can write its rows afterwards. So *the marker could be closed* counts as *cannot tell* there. A marker that is
  there still means loaded.

**What it costs.** Somebody waits for as long as the old connection lives. With a worker that hangs, that is until it is
ended.

**What it still misses.** Work that the SQL started elsewhere, such as a job, another server or a program. It goes on
without the connection. And marked SQL can leave half of its rows, so a check that only asks if there are any would call
that *loaded*.

### A trigger that commits

**Proposal, in two halves.**

**1. Rune notices.** After an error it finds out how the transaction ended. Before the load it makes a temporary table
that only its own connection has, and writes one row into it inside the transaction. If the row is there afterwards, the
transaction was committed, and the result is Unknown. If it is gone, the transaction was rolled back. Plain SQL stops
there, so the result is Failed as today. That is right unless the trigger itself went on, see below.

- **The error number is not enough.** Error 3609 is the same for a trigger that committed and one that rolled back. A
  trigger that commits and then fails by itself gives only its own error. The row was right in all of these cases.
- An ordinary error, and a trigger that refuses a row by rolling back, stay Failed. Without the row, every ordinary error
  would have to be Unknown.
- **The right:** none. **The cost:** one small table in `tempdb` for each load, which goes away with the connection.
- **It still misses a trigger that rolls back and then writes something itself.** With a line in a log, Failed is right for
  the load, and the next try writes the line again. But if the trigger writes rows of the load itself, they stay behind a
  Failed, and the next try doubles them in silence. The test shows it with one row. Only Unknown for every row that a
  trigger refuses would close this.
- **It also misses** everything where the worker cannot ask: it died, or its line was cut. That is the second half. For
  marked SQL it is not used, because such SQL can roll back and then write. If a person takes the mark away from SQL with
  `TRY ... CATCH`, it is used, and Failed can be wrong.

**2. Rune looks first.** Before the first row, and before plain SQL that writes, it looks for triggers on the tables. If
there is one, or if it cannot tell, permission comes first, as for marked SQL. The rule about the connection above then
holds too.

- **It works.** A trigger commits and the process dies, the line is cut or contact is lost: each gives Unknown. Today the
  first is closed with 50 rows there, and the piece would run again.
- **The right:** none more. A login that may write to a table sees the triggers on it.
- **What hides a trigger, and what Rune then does.** A view does not list the triggers of its tables. A synonym may lead
  elsewhere. A table in another database is not looked at. A login can be denied to see the table. A delete or an update
  can cascade to a table that the login cannot see, and then only the property `TableHasForeignRef` says that some table
  refers to this one. In all of these permission comes first. That includes a delete or an update that touches a table to
  which others refer without a cascade, because a login cannot know if it sees all of them.
- **What it costs.** A table with a harmless trigger, such as one that keeps a history, is treated the same. With every
  fault at every point, the first attempt was Unknown in 60 of 120 loads instead of 45. All 120 were loaded once in the
  end. A login without the right to see old transactions leaves more of them to a person. For a table without a trigger
  nothing changes.
- **It still misses** a trigger that somebody creates after the look, and a trigger of the database on `SELECT ... INTO`.
  SQL that a person unmarked is not looked at any differently: only its tables count, and they are seen only if Rune can
  read it.
- A load that a trigger cut in two leaves half of its rows, so the person or the check has to compare the number.

### What I ask

1. Should *not loaded* wait for the connection, for marked SQL?
2. Should Rune notice a trigger that committed, with a row in a temporary table of its own connection? It is a table that
   Rune makes on your server without being asked, in `tempdb` and only until the connection ends. It does not notice a
   trigger that rolls back and then writes rows of the load itself.
3. Should Rune look for triggers first, and ask for permission before the first row if there is one or if it cannot tell?
4. May a procedure, or SQL with `TRY ... CATCH`, that fails inside a transaction be Unknown? This follows from the mark
   that was decided. The page now says Failed for every error that the database answers.

I suggest yes to all four. Each of the first three closes a case that doubles a load in silence today, and the price is
that a person looks more often. For the fourth, Failed would be wrong as soon as a procedure commits before it fails, or
as SQL writes after a trigger rolled back.

## Fails: SQL that commits, and a person took the mark away

The step's SQL is `WAITFOR DELAY '00:00:05'; COMMIT` in a transaction. Rune marked it, and a person took the mark away.
While it runs, the worker's machine loses the coordinator. Rune gave no permission, so it closes the attempt, and at that
moment no row is there. A little later the SQL commits, and 100 rows are there. The piece would have run again at once and
loaded them a second time. If the worker finds the coordinator again, an alert opens.

With Rune's mark the same SQL gives Unknown. So do SQL that puts its `COMMIT` together at run time, SQL that commits and
then fails, loses its worker or loses the database, and a procedure that commits. This case stays to show what it means to
take the mark away. The sentence is *It can never commit afterwards, so its piece runs again at once*.

## Fails: a trigger that commits

The target has a table with a trigger that runs `COMMIT`. SQL Server ends the transaction there and answers with error 3609.

- The step's SQL is a plain `INSERT` into that table, not marked. The step counts as failed, and the 100 rows of the load
  are there. Its next try would load them a second time.
- The same with `WAITFOR DELAY '00:00:05'` before it, and contact is lost while it waits. The attempt is closed with 0 rows,
  and later 100 rows are there. The late report is *Failed*, so **no alert opens**.
- There is no SQL of your own, and the load itself fires such a trigger. That is the default of [the fastest correct
  path](../../../docs/platform-proposal.md#the-fastest-correct-path). The step counts as failed, and the first 50 rows stay.
- The same load, and its process dies while the trigger still runs. The attempt is closed with 50 rows there.

If a person marks the first two, they give Unknown. The other two have nothing to mark. With the
[proposal](#a-trigger-that-commits) all four give Unknown. The sentences are *It can never commit afterwards* and
*the target confirmed it did not happen*.

## Fails: marked SQL that goes on after its transaction

The step's SQL is marked. It runs `ROLLBACK`, waits 8 seconds and inserts its 100 rows, each statement by itself. It has
permission, and contact is lost while it waits. The attempt is Unknown, as it should be. The old transaction is over and
no rows are there, so *My own check* says *not loaded* and the step runs again. Then the first attempt inserts its rows,
and the load is there twice.

The marker does not help. The `ROLLBACK` takes the marker away, the check can write *closed*, and the old attempt goes on.

When the old worker reports, an alert opens. If it never reports, nobody hears of it. With the
[proposal](#marked-sql-that-goes-on) it is loaded once, or a person decides.

The sentence is *So its "not loaded" counts only once the old transaction is over*.
