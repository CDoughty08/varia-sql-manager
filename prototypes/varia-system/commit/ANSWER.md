# Ask before committing

## Question

Does [asking before committing](../../../docs/platform-recovery.md#ask-before-committing) keep every load from being
doubled or lost in silence on real databases? Workers, the coordinator and the lines between them die, stall or go quiet
at the worst moment. SQL of your own and triggers commit by themselves. And the database server dies and its copy takes
over.

This page is the answer of three tasks: S0-15 (SQL Server), S0-16 (PostgreSQL) and S0-17 (a failover on both).

## Answer

| Database | Answer | Why |
| --- | --- | --- |
| **SQL Server** 2022 and 2025 | **Change** | Permission to commit does what the page says. SQL of your own and triggers can commit without Rune. The owner has decided a rule for each, and all are built and tested here. [Details](#sql-server) |
| **PostgreSQL** 19 | **Change** | It can say how a transaction ended, so most lost replies need no person. Four things have to be added, and some of the rules for SQL Server are a choice here. [Details](#postgresql) |
| **A failover,** on both | **Change** | Among the loads whose reply was cut off, nothing was doubled or lost in silence as long as the main server waited for its copy, or never promised one. If it gives up waiting while a commit still waits, a load can be lost ([SQL Server](#a-commit-that-waits-for-its-copy-on-sql-server), [PostgreSQL](#a-commit-that-waits-for-its-copy-on-postgresql)). Two rules have to be added. [A result counts only if the same server still answers](#a-result-that-comes-late). And on PostgreSQL [the word of the server counts only once its copy has the load too](#a-commit-that-waits-for-its-copy-on-postgresql). **Loads that were confirmed before can be gone,** and Rune does not always see it. The restore marker of SQL Server reveals them only if the copy knew that it was behind. By default a [synchronous copy that was away does not know it](#a-copy-that-does-not-know-that-it-is-behind), and [repeated failovers](#repeated-failovers-with-the-same-restore-marker) can hide a load too. **The same marker never proves that nothing is missing.** On PostgreSQL the timeline says only that a copy took over, and [after two failovers it can miss even that](#two-failovers-with-the-same-timeline). [Details](#a-failover) |

*Change* means that a rule fails, but asking a person makes it safe. *Drop* would mean that a closed attempt can still
commit. That happened in one case only: a person took the mark away from SQL that has a `COMMIT`. The owner knows it,
and it stays as a [case that fails](#fails-sql-that-commits-and-a-person-took-the-mark-away).

### Each sentence

| Sentence of the page | SQL Server | PostgreSQL |
| --- | --- | --- |
| A closed attempt can never commit | **Holds with a condition.** 0 of 396 closed attempts left a row. For 88 of them the test could have missed it, because a later attempt deletes the rows of the step first. 600 questions that arrived just as the limit closed their attempt got either a yes or a closed attempt, never both. **It fails** if a person takes the mark away | **Holds with the same condition.** 0 of 154 closed attempts left a row. For 44 more the test could have missed it |
| No answer never means yes, and a second question saves again | **Holds.** The worker kept its transaction open until an answer came | **Holds,** with the same code |
| Rune can see if the old transaction is over | **Only with the right** `VIEW SERVER PERFORMANCE STATE`. `VIEW SERVER STATE` includes it. `VIEW SERVER SECURITY STATE` and `VIEW DATABASE STATE` are not enough. Without it the result is *cannot tell* | **Every login can.** `pg_xact_status` settled every lost reply without a person, 180 of 180, as long as the server did not restart and permission did not come before SQL of your own. In those two cases it settles none. If commits wait for a copy, Rune has to [ask for the copy too](#a-commit-that-waits-for-its-copy-on-postgresql) |
| A check that looks too early finds nothing | **True** | **True.** While the transaction runs, the answer is *in progress*, and Rune waits. Without waiting the test doubled 15 of 15 |
| After a restart the old transaction cannot be seen | **Holds with a condition:** the start of the server must be read from `sys.dm_os_sys_info`. See [How to read the start](#how-to-read-the-start). The numbers do begin again: 355,756 before the restart and 5,052 after it on 2022, 364,800 and 1,894 on 2025 | **Holds,** but the number, the server's name and its start [do not show every restart](#which-server-is-it) |
| After a failover to a copy it cannot be seen | **Holds,** 1,360 of 1,360 | **Holds,** 680 of 680 |
| The marker blocks an old attempt | **Holds with a condition,** also for one that has not written its marker yet. While the old one still holds its marker, the check has to wait. It does not count where permission came first | **Holds,** in the same way |
| *Run it again* is suggested for deleting one day's rows and loading them again | **Holds.** It never doubled | **Fails** if Rune cannot see the old transaction, unless the step [takes a lock](#a-step-that-replaces-its-rows) |
| SQL that ends the transaction itself gives Unknown | **Holds with a condition:** nobody took the mark away. It holds for a trigger that commits too | **Holds.** Rune sets a savepoint first. If the way back to it is closed, the transaction was not Rune's any more |
| A process that died before it noted that it was sending has sent nothing | **Holds.** 40 of 40, with permission given and no byte sent to the database | **Holds,** 20 of 20 |

### What fails

Nine cases fail as expected, for six reasons. Each reason has a heading at the end of this page.

- **On both databases,** SQL that commits after [a person took the mark
  away](#fails-sql-that-commits-and-a-person-took-the-mark-away).
- **On SQL Server,** a [trigger that rolls back and then writes](#fails-a-trigger-that-rolls-back-and-then-writes) a row
  of the load.
- **On PostgreSQL,** a trigger, and SQL that then fails, that write [over a connection of their
  own](#what-the-rules-also-protect-from), and a [step that replaces its
  rows](#fails-on-postgresql-a-step-that-replaces-its-rows-does-not-wait) without the lock.

No case of the failover fails. Each rule was also left out once, and the test then saw the damage.

## Numbers

The last full run that this page quotes is [run
52419065394](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52419065394) on commit a510af5f9, with all
rules and all cases. Two cases of the failover failed there, [because of the test](#runs-that-were-red). After it only
the test changed, in how it sets up and times the failovers. The run of the last commit is named in [pull request
1661](https://github.com/CDoughty08/varia-sql-manager/pull/1661). What the two rules cost was measured on a PC.
None of the numbers decides the answer except the zeros. A load is 100 rows in one transaction.

| Part | Passed | Failed as expected | Failed because of the test |
| --- | --- | --- | --- |
| SQL Server, both versions | 301 | 4 | 0 |
| PostgreSQL | 132 | 5 | 0 |
| The failover, on all three | 122 | 0 | 2 |

Below, the numbers of SQL Server are from S0-15 ([run
52163259190](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52163259190), commit b2bb6ad52: 297 passed, 4
failed as expected) and those of PostgreSQL from S0-16 ([run
52190034754](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52190034754), commit 4dee0e391: 121 passed, 3
failed as expected). Later tasks changed code that all parts share, and each time all parts ran again ([run
52178800343](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52178800343), [run
52203396272](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52203396272), the runs of the failover and the
run above) without another verdict in the end.

**The numbers of the failover** are from [run
52262668595](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52262668595), commit 9fdaa7760, which had 91
of the 124 cases. The other 33 are from the last full run:

- on PostgreSQL, a [commit whose copy is given up](#a-commit-that-waits-for-its-copy-on-postgresql), a connection that
  is ended in a database with `synchronous_commit = off`, and three about [two failovers with the same
  timeline](#two-failovers-with-the-same-timeline)
- for each version of SQL Server, five about [repeated failovers](#repeated-failovers-with-the-same-restore-marker),
  four about [a copy that does not know that it is behind](#a-copy-that-does-not-know-that-it-is-behind), and two about
  [a commit that waits for its copy](#a-commit-that-waits-for-its-copy-on-sql-server)
- on all three, two about [a word that arrives while Rune looks](#a-result-that-comes-late)

Each full run repeats the older 91 too. Except for the [red runs](#runs-that-were-red) they passed, with numbers close
to these.

### Runs that were red

Seven full runs were red on the way since the failover was added. In none of them was a load doubled or lost against a
rule of this page, and what the test did wrong is repaired:

- **The combinations on SQL Server,** first try of [run
  52227449329](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52227449329). The machine was slow in its
  first seconds. 5 of 1,080 loads on 2022 and 6 on 2025 lost contact before their fault could strike, and 3 of those on
  2025 ended in another state than the page says. The second try was green. Since then 48 loads run before the count
  begins. Every run since then was green there on the first try, which does not prove it.
- **The failover on SQL Server 2022,** [run
  52249162118](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52249162118), after 10 of 20 failovers. The
  copy was not filled within 90 seconds, and the help of the test for this had a mistake of its own. The test judges the
  loads at the end, so these 10 failovers say nothing.
- **The same,** [run 52324694449](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52324694449), after 22
  failovers that had passed. In one of the [repeated failovers](#repeated-failovers-with-the-same-restore-marker) the
  server did not become a copy in its old group. The test now starts the main server once more then.
- **The same,** [run 52406313442](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52406313442), after 23
  failovers that had passed. In the test of [a copy that was away](#a-copy-that-does-not-know-that-it-is-behind) the
  command that lets it take over ended with an error, but had worked. The test gave it again and was refused, until its
  time was over. Now it looks first if the copy has taken over already.
- **The failover on SQL Server 2025,** [run
  52419065394](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52419065394), 2 of 124 cases, both for one
  load. Its reply was held, and the failover came more than 20 seconds later. The driver waits only 15 seconds for the
  reply to a commit. So the load was Unknown, which is right, and *Run it again* doubled it, as it says it can. But the
  test expected *committed*. Now these loads begin last, and some loads run before the first failover.
- **The failover on SQL Server 2022** once more, [run
  52429506688](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52429506688), after the test of a copy that
  was away had passed. In a repeated failover the server did not become a copy in its old group, also after six new
  starts of the main server. I did not find out why. Now the test makes sure that the main server has the group, tries
  four times, and otherwise gives the server a new copy. It leaves out what it could not try, says how often, and fails
  if fewer than 3 of 5 are left. That happened in 1 of 6 such failovers of the next run.
- **The same,** [run 52442947414](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52442947414), 2 of 124
  cases, both about [a commit that waits for its copy](#a-commit-that-waits-for-its-copy-on-sql-server). The test
  expected that the copy has none of the loads. But it had 3 of 10, which had been sent to it while it stood still, and
  they were loaded once. Of the other 7, a person was asked about 3, and 4 were lost with the setting at 0, as the page
  says. Now the test judges each load by what the copy has.

### The failover

The table of the loads is [below](#what-happened-to-the-loads). From the kill until the copy could be used, with the
command that makes it the main server:

| | In the middle | At the longest |
| --- | --- | --- |
| SQL Server 2022 | 0.9 s | 3.9 s |
| SQL Server 2025 | 1.2 s | 1.7 s |
| PostgreSQL 19 | 0.7 s | 1.0 s |

A person who first has to notice that the server is gone is not in these times.

### SQL Server in numbers

There are 10 faults: the worker dies, its machine stalls and comes back, the coordinator dies, the line to the database
is cut, held or drops what passes, and the line to the coordinator is cut, held, drops what passes or is down. There are
12 points, from *transaction open* to *result saved*. There are 9 ways to set up the step, which are the choices with
and without the right to see old transactions. That makes 1,080 combinations for each version.

| | 2022 | 2025 |
| --- | --- | --- |
| Loaded once | 997 | 999 |
| Left as Unknown for a person | 24 | 24 |
| Doubled by *Run it again* on a step that adds rows | 59 | 57 |
| Doubled or lost in silence | 0 | 0 |
| First attempt committed, failed, closed, Unknown | 423, 54, 198, 405 | the same |

- **The first attempt** ended in the state that the page says in all 2,160.
- **Run it again on a step that adds rows** ran 240 times for each version, and its first attempt was Unknown in 90. So
  about two of three Unknowns were doubled. That is the price of this choice. In 96 of the 116 cases the old worker came
  back and raised the alert. In the other 20 nobody would hear of it, so the warning beside the choice is needed. The
  number can change a little from run to run.
- **Run it again on a step that replaces its rows** never doubled.
- **The 24 left for a person** are all steps without the right, 12 with *Ask a person* and 12 with *My own check*. With
  the right, or with the marker, none was left.
- **Rules broken on purpose** were caught every time, 40 of 40 for each version: a check that looks too early (15),
  permission after the attempt was closed (10), a lost reply that counts as failed (10), and an answer before it is
  saved (5).
- **One permission** took 0.43 ms in the middle of 2,000, 7.59 ms at 99 % and 36.06 ms at the longest, with SQLite and
  one question after another.

**Loads that get permission first** ran with every fault at every point too, with *Ask a person*. No load was doubled or
lost in silence. Both versions gave the same numbers:

| | Loads for each version | Loaded once | Left for a person | First attempt Unknown |
| --- | --- | --- | --- | --- |
| A table with a harmless trigger | 120 | 120 | 0 | 60 |
| The same, without the right | 120 | 101 | 19 | 60 |
| A procedure that does no harm | 120 | 120 | 0 | 53 |
| The same, without the right | 120 | 104 | 16 | 53 |
| A table with a trigger that commits, at the 3 points before it does | 30 | 0 | 30 | 17 |

### What the two rules cost

On a PC with SQL Server 2025, by shared memory, with `scripts/machine-lock.mjs exclusive`, so that nothing else that
takes the lock ran. The database had 3,000 tables, half of them with a trigger.

| | In the middle | At 99 % |
| --- | --- | --- |
| A whole load without the temporary table, 1,480 times | 6.41 ms | 10.04 ms |
| A whole load with it, by turns with the others | 6.94 ms | 10.30 ms |
| 8 loads side by side, without it, 1,336 times | 18.42 ms | 31.63 ms |
| 8 loads side by side, with it | 18.89 ms | 29.30 ms |
| Asking after an error how the transaction ended, 260 times | 0.10 ms | 0.36 ms |
| The look for one table, 1,460 times | 0.13 ms | 0.39 ms |
| The look for SQL that writes to 20 tables | 1.83 ms | 3.51 ms |

So the table adds about 0.5 ms to a load, and the look about 0.1 ms for each table, with the time to read the SQL. The
rows of a load are few here on purpose, because the table and the look are the same for a large load. In the workflow,
on a shared machine, the table added 0.3 and 0.8 ms to single loads of 86 and 14 ms, and the look took about 0.4 ms for
one table.

These were measured as an administrator, who sees everything. For another login the server has to check its rights on
each table and trigger, so its look takes longer. In the workflow, by turns: 0.37 ms instead of 0.29 ms in the middle on
2022, and 0.34 ms instead of 0.27 ms on 2025, for a login that may write to every table of the schema. The review of
S0-15 measured the same on a PC, one table among 3,000 and only the query: 0.08 ms for an administrator, 0.14 ms for a
login that may write to each table, and 0.17 ms for one that may write to the schema.

### PostgreSQL in numbers

The right means the right to call `pg_xact_status`. Everybody has it, and the proof took it away from one login on
purpose. What that login shows is also what is left whenever the answer is *cannot tell*.

| | With the right | Without |
| --- | --- | --- |
| Combinations | 480 | 600 |
| Loaded once | 480 | 541 |
| Left as Unknown for a person | 0 | 24 |
| Doubled by *Run it again* on a step that adds rows | 0 | 30 |
| Doubled by *Run it again* on a step that replaces its rows | 0 | 5, [explained below](#a-step-that-replaces-its-rows) |

- **The first attempt** ended in the state that the page says in all 1,080: 423 committed, 54 failed, 198 closed, 405
  Unknown.
- **Settled by the database:** 180 of 180 Unknowns with the right. For marked SQL 0 of 53. There a check, or a person
  who counts the rows once the old connection is gone, settled all 53. After a restart 0.
- **Rules broken on purpose** were caught every time, 40 of 40.
- **What the extra steps cost,** on the shared machine of the workflow, so only to see that none is large, 500 times
  each: the savepoint nothing that could be measured, reading what the request carries 1.9 ms in the middle, writing the
  number to the disk 0.5 ms, and asking what became of it 6.9 ms, with a new connection.

## Machine and versions

- GitHub's `ubuntu-24.04` with 4 processors and 15 GB of memory. The kind of disk is not known. The processor was
  - an Intel Xeon Platinum 8573C for the numbers of SQL Server
  - an AMD EPYC 9V45 for its look for an ordinary login (0.37 and 0.34 ms), in [run
    52219295396](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52219295396)
  - an AMD EPYC 7763 for all numbers of PostgreSQL alone, also in run 52262668595
  - an Intel Xeon 6975P-C for the failover, and an AMD EPYC 9V74 for its cases from the last full run
- SQL Server 2022 (16.0.4335.5) and 2025 (17.0.5075.4), Developer edition, in containers on the same machine
- For the cost of the two rules: a PC with an Intel Core Ultra 9 285K, 64 GB of memory, an NVMe disk, Windows 11, and
  SQL Server 2025 (17.0.1000.7), Developer edition
- For the trials by hand of the failover: the same PC, in containers of podman on WSL, with PostgreSQL 18.6 and SQL
  Server 2019 (15.0.4510.2)
- .NET 11, Microsoft.Data.SqlClient 7.1.2, Microsoft.SqlServer.TransactSql.ScriptDom 180.154.0,
  Microsoft.Data.Sqlite.Core 11.0.0, SQLitePCLRaw.bundle_e_sqlite3 3.0.5
- SQLite with a write-ahead log and `synchronous = FULL`
- PostgreSQL 19.0 in the official image, on Debian 13, pinned by digest in `proof.json`. The files that build the image
  are under the MIT License, and what is inside it has licenses of its own
- Npgsql 11.0.0, under the PostgreSQL License. It and the image are used only here

## Run it again

On Linux with Docker. Nothing has to be prepared.

| Command | What | Time in the workflow |
| --- | --- | --- |
| `node prototypes/varia-system/run.mjs commit --phase 1` | SQL Server | 20 to 40 minutes |
| `node prototypes/varia-system/run.mjs commit --phase 2` | PostgreSQL | 11 to 14 minutes |
| `node prototypes/varia-system/run.mjs commit --phase 3` | The failover, on all three | 30 to 45 minutes |

All versions of a part run side by side, and the names of the cases begin with the container's. `COMMIT_LANES` sets how
many loads run at once for each. In phase 3 the number after `failover` in `proof.json` says how many failovers there
are.

**A slow start can turn phase 1 red:** *every combination ran, and its fault struck*, or *the first attempt ends in the
state that the page says*, with a few loads less than 1,080. [That happened once](#runs-that-were-red). Run it once more
then. A load that is doubled or lost in silence is never explained by this.

**It can break phase 3 too,** in *failover*, although some loads run before the first failover there too. If a load
loses contact for 2 seconds before its moment, its next attempt waits for a failover that does not come. The test then
stops after 90 seconds and prints which load it was and its story: *did not come to its moment*, and *contact lost*. The
review of this proof had two runs on one PC side by side that stopped after that time, when the test did not yet say
why. Later it happened once more on the same PC while it was busy, before those first loads were added, and the story
was this one. Run it once more then.

**In phase 3** an availability group does not always come up by itself. If the copy does not join or is not filled, or
the old main server refuses every query afterwards, the test starts that container again and goes on. If a server does
not become a copy in its old group (error 41104), the test starts the main server again, up to four times, and then
leaves that try out. It says so in the log. With podman on WSL and SQL Server 2022 (16.0.4325.4) the copy never joined,
and I did not find out why. PostgreSQL and SQL Server 2019 did run there. For 2019, replace `VIEW SERVER PERFORMANCE
STATE` with `VIEW SERVER STATE`.

The cost on a PC: build `app`, set `VARIA_TEST_SQL_SERVER` to a server that takes the login of Windows, and run `node
scripts/machine-lock.mjs exclusive dotnet <path of Commit.dll> cost-here`. It makes a database of its own and drops it.

For another database, write a class for `ITarget` and `ILoad` in `Target.cs`, name its kind in `ITarget.Of` and its port
in `Proof.OneAsync`. For a failover, write one for `Pair` in `Pair.cs`. The coordinator, the relays, the faults, the
combinations, the checker and most sentences then work as they are. `WhyMarked` may say that all SQL is marked if
nothing can read it. `OwnSql.cs`, `Safeguards.cs` and `Cost.cs` are about SQL Server, and the files that begin with
`Postgres` about PostgreSQL. If the database can say how an old transaction ended, *rolled back* must not settle an
attempt that got permission first: its SQL may have gone on.

## Not tried

### A failover, not tried

- A planned failover. I tried one on SQL Server, where the main server gives its part away first. It was refused with
  error 41104, and I left it out
- A failover that happens by itself, Windows clusters, Azure, and tools such as Patroni or a load balancer
- A copy that is behind only because the line is slow. Here it had stopped receiving. If it has everything by chance, a
  new `recovery_fork_guid` on SQL Server may ask about loads that are there
- If the point where the copy took over could say which loads are missing. SQL Server has it as `fork_point_lsn`, but
  only if the copy [knew that it was behind](#a-copy-that-does-not-know-that-it-is-behind), and PostgreSQL in the
  history of its timelines, where it can be [the same for two failovers](#two-failovers-with-the-same-timeline). The
  load would have to read its own position in the log
- A line between the two servers that breaks while both live. Then both may take loads
- An old main server that comes back and still answers under the same address. Here nobody could reach it there any more
- On SQL Server, a commit that waits for its copy and whose request is cancelled, or whose driver runs out of time. Only
  [the end of its connection](#a-commit-that-waits-for-its-copy-on-sql-server) was tried
- What the look before each result costs. It is one small query, here with a new connection
- PostgreSQL with `synchronous_commit = remote_apply` or `remote_write`, more than one copy, and logical replication.
  Two copies were tried by hand for [the timeline](#two-failovers-with-the-same-timeline) only
- Marked SQL that had already ended its own transaction, and a step that replaces its rows with a lock, during a
  failover

### SQL Server, not tried

- SQL Server before 2022, Azure SQL Database, and SQL Server on Windows, where only the cost was measured
- The death of the database server as one of the faults in the combinations. It was killed at two points only: before
  the commit arrived, and after it with the reply on its way
- Two faults in one load, a fault in a second attempt, and every order of messages. S1-56 does that for the real code
- A database with delayed durability. There SQL Server confirms a commit before it is on the disk, so a power cut can
  lose a load that Rune calls committed
- SQL that commits, goes on or fails, in the combinations. It ran in cases of its own
- A computer that vanishes without closing its connection, and SQL that started a job or called another server
- A `tempdb` that is full. The load should then fail before its first row
- An external table, which may lead to another server or a file
- SQL without a transaction, a transaction over several servers, and SQL that starts a job
- A real call of `AI_GENERATE_EMBEDDINGS`. It was only read
- A coordinator that is away for longer than the contact limit. The limit was 2 seconds here, not five minutes
- The process beside the worker as a process of its own. It lived in the test here
- A power cut under the coordinator's store. Its process was killed, which does not test the disk
- A real person. The test answered as someone would who looks for the rows and waits while the screen says that the old
  transaction may still be running

### PostgreSQL, not tried

- PostgreSQL before 19, and services such as Azure, Amazon RDS or a connection pooler in between, where the number of a
  process and the settings of a connection mean something else
- An ordinary restart while a load runs. There the server was always killed
- PostgreSQL on Windows. That it refuses `client_connection_check_interval` is from the manual, not from a run
- A trigger that waits for the commit (`DEFERRABLE INITIALLY DEFERRED`) and switches `synchronous_commit` off there. It
  runs after Rune's last statement, so Rune may not be able to prevent it
- A copy of a running machine with its memory. It would have every value in the table
- A computer that vanishes without closing its connection
- A foreign table (`postgres_fdw`), extensions that start work of their own, and languages that can do anything, such as
  `plpython3u`
- A step that replaces its rows with `TRUNCATE` or a merge

## What would change in the design

No page is changed here. What the owner decided after S0-15 is already in them: the mark, the wait for the connection,
the row in the temporary table, the look for triggers, and Unknown for a procedure that fails. The rest are suggestions.
All are for [platform-recovery.md](../../../docs/platform-recovery.md), unless a line names another page.

### Because of the failover

1. [Ask before committing](../../../docs/platform-recovery.md#ask-before-committing) and [Did it
   arrive](../../../docs/platform-recovery.md#did-it-arrive): add that a result counts only if the server, the restore
   marker and, on PostgreSQL, the timeline and the start are still those that the load read. Rune looks after the result
   is there, never before it, whether its attempt still runs or is Unknown by then. If they are the same, the result
   also settles an Unknown. Otherwise it is Unknown, and the screen says that the old server had committed it. A person
   decides, unless it was already Unknown and the step is set to *Run it again*. That goes on, or asks here too: [both
   have a price](#a-result-that-comes-late).
2. [Wait until the old attempt is
   over](../../../docs/platform-recovery.md#wait-until-the-old-attempt-is-over-then-look): *On SQL Server it also reads
   what a restore would change*. Add: and on PostgreSQL the timeline, as
   `left(pg_walfile_name(pg_current_wal_insert_lsn()), 8)`. Every login can read it. It reveals a failover only if the
   new main server knew the one before. To [close that gap](#two-failovers-with-the-same-timeline), compare the
   beginning of the statistics too (`stats_reset` of `pg_stat_wal`). The price: a person is also asked about the loads
   from before each crash of the server or of one of its processes.
3. [Was the target restored](../../../docs/platform-executions.md#was-the-target-restored) in platform-executions.md: *A
   failover to a copy that was behind should count as a restore. Until that is tested, check the target yourself after
   one*. It is tested now, on SQL Server 2022 and 2025 on Linux. **Keep the second half, after any failover.** The first
   half holds only for a copy that knew that it was behind. With the default setting a synchronous copy [does not know
   it](#a-copy-that-does-not-know-that-it-is-behind) and keeps the `recovery_fork_guid`. After one failover the name of
   the server still asks a person. After the next one the first server answers again, nothing in the table has changed,
   and the screen would say that no restore was found. [Repeated
   failovers](#repeated-failovers-with-the-same-restore-marker) can do the same although no copy was behind. The page
   says that this was tested only on SQL Server 2025 on Windows. That is true for its other sentences.
4. The same section, *Another server: a person is asked*: say that this is so after every failover, also if nothing is
   missing. The screen must not call the load safe because the guid is the same. A new guid says that something may be
   missing. The same one says nothing.
5. The same section is about SQL Server only. For PostgreSQL say that another timeline or another system identifier asks
   a person too, and so does another beginning of the statistics if Rune compares it. None of them can say if something
   is missing. If Rune does not compare the statistics, say that a second failover [can go
   unseen](#two-failovers-with-the-same-timeline).
6. [Ask before committing](../../../docs/platform-recovery.md#ask-before-committing): on PostgreSQL, a commit that comes
   back with a warning about its copy is *committed* with a note, and Rune sets no time limit for a commit. No warning
   comes if an administrator tells the server to stop waiting for copies. And in [Wait until the old attempt is
   over](../../../docs/platform-recovery.md#wait-until-the-old-attempt-is-over-then-look): if commits wait for a copy,
   *loaded* counts only once the copy has it too, also for *My own check*. Until then Rune waits, as if the transaction
   still ran. The small commit that asks for this needs `synchronous_commit` on, as the load has it. On
   SQL Server nothing has to be added: while it waits for the copy, [nobody can read the
   rows](#a-commit-that-waits-for-its-copy-on-sql-server).
7. The help for a target with a copy: say that *committed* means that this server has it. If the copy may be behind, a
   failover can lose loads that Rune calls committed, and only the list of executions since then tells which. For SQL
   Server add that a synchronous copy can be behind too, as long as `REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT` is 0,
   which is the default.

### Because of SQL Server

1. [Wait until the old attempt is
   over](../../../docs/platform-recovery.md#wait-until-the-old-attempt-is-over-then-look): *when that database server
   last started* should say that this needs the same right as the look, and name `sys.dm_os_sys_info`.
2. [Did it arrive](../../../docs/platform-recovery.md#did-it-arrive): *If the old worker later reports something else
   than was decided, an alert opens*. Say that this includes a late report that the SQL ended the transaction, after
   *not loaded* or *Run it again*. The proof does this.
3. [Proof inside the target](../../../docs/platform-recovery.md#proof-inside-the-target-is-yours-to-build), or the help
   for *My own check*: say that a check should compare the number of rows.

### Because of PostgreSQL

1. [Wait until the old attempt is
   over](../../../docs/platform-recovery.md#wait-until-the-old-attempt-is-over-then-look): the worker reads *the
   transaction's number, the name of the database server and when that database server last started*. Add for
   PostgreSQL: and when its statistics began, because a crash of one process does not change the start.
2. The same section, on `pg_xact_status`: say that its answer settles a lost reply only if permission came after your
   SQL. Otherwise *rolled back* says nothing about what the SQL did next. And *committed* settles it only [once the copy
   has it](#a-commit-that-waits-for-its-copy-on-postgresql), if commits wait for one.
3. [Did it arrive](../../../docs/platform-recovery.md#did-it-arrive): *deleting one day's rows and loading them again*
   is safe on PostgreSQL only if Rune sees the old transaction, or takes a lock for the step in a transaction with `READ
   COMMITTED`.
4. [Your own SQL](../../../docs/platform-recovery.md#your-own-sql) and
   [Triggers](../../../docs/platform-recovery.md#triggers): say that these rules are about SQL Server. For PostgreSQL
   the look for triggers and Unknown for a procedure that fails are not needed to know how the transaction ended. If
   they go, [there is a price](#what-the-rules-also-protect-from) for each: what a trigger or a procedure wrote over a
   connection of its own can be done twice or more without anyone being asked. For the trigger that is so if the worker
   is lost before permission, and also after it, if the line is cut and the load is rolled back. With the rules a person
   would decide, but also for every harmless trigger whose worker is lost, and for every harmless procedure that fails.
   Marking needs a parser, which is a new package and a question for the owner. Until then all SQL is marked, or runs in
   a `DO` block.
5. [Ask before committing](../../../docs/platform-recovery.md#ask-before-committing): *the target confirmed it* needs
   `synchronous_commit` on, set again after your SQL, and a look at the answer to `COMMIT`.
6. [What each step can promise](../../../docs/platform-recovery.md#what-each-step-can-promise): a step that adds rows in
   PostgreSQL can show *once*, if it has no SQL of its own and its table has no trigger that writes over a connection of
   its own. After a restart of the server a person is still asked.
7. [Wait until the old attempt is
   over](../../../docs/platform-recovery.md#wait-until-the-old-attempt-is-over-then-look): say that Rune sets
   `client_connection_check_interval` for its connection, so that the server ends SQL whose line was cut. A server on
   Windows cannot do this, and there the wait can last for as long as the SQL does.
8. The same section: *not loaded counts only once the old connection is gone too*. Say that this does not cover work
   that lives longer than the connection, [see here](#what-lives-longer-than-the-connection).

## A failover

From S0-17. The main server is killed while commits are on their way to it, and its copy takes over by hand. Each time
this hits two databases at once: one whose copy is always complete, because every commit waits for it, and one whose
copy had stopped receiving. The loads, the workers, the ways to set up a step and the checker are those of the other
parts. The workers connect to an address that leads to the copy afterwards, as a listener would.

- **SQL Server:** an availability group without a cluster manager for each database, and
  `FORCE_FAILOVER_ALLOW_DATA_LOSS`. The complete one has `REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT = 1`. The other
  one was suspended.
- **PostgreSQL:** streaming replication and `pg_ctl promote`. The complete one has `synchronous_standby_names = '*'`.

### What happened to the loads

20 failovers for each version, each with both kinds of copy. That makes 380 loads in each line, and this is how they
ended:

| | Copy | Loaded once | Waits for a person | Doubled by *Run it again* | Gone, and nobody is asked |
| --- | --- | --- | --- | --- | --- |
| SQL Server 2022 | complete | 298 | 59 | 23 | 0 |
| SQL Server 2022 | behind | 198 | 142 | 0 | **40** |
| SQL Server 2025 | complete | 305 | 56 | 19 | 0 |
| SQL Server 2025 | behind | 199 | 141 | 0 | **40** |
| PostgreSQL 19 | complete | 313 | 42 | 25 | 0 |
| PostgreSQL 19 | behind | 180 | 154 | 0 | **46** |

And this is what Rune had heard at first. The rest had failed before permission. *Gone* are those that the copy does not
have:

| | Copy | Unknown | Confirmed before the failover | Of these gone | Confirmed after it | Of these gone |
| --- | --- | --- | --- | --- | --- | --- |
| SQL Server 2022 | complete | 228 | 92 | 0 | 20 | 0 |
| SQL Server 2022 | behind | 222 | 98 | **58** | 20 | **20** |
| SQL Server 2025 | complete | 231 | 89 | 0 | 20 | 0 |
| SQL Server 2025 | behind | 224 | 96 | **56** | 20 | **20** |
| PostgreSQL 19 | complete | 218 | 102 | 0 | 20 | 0 |
| PostgreSQL 19 | behind | 183 | 137 | **97** | 20 | **20** |

- **Loads whose reply was cut off** are all Unknown first. Afterwards they are loaded once, wait for a person, or were
  doubled by *Run it again* on a step that adds rows, which warns of that. None was doubled or lost otherwise. The
  counts are from the end, when a step that replaces its rows may have deleted those of its first attempt.
- **The commit was cut off at different moments:** on its way to the server, waiting for the copy, done with the reply
  on its way, and let go a few milliseconds around the kill. 1,066 loads lost their answer in this way, some in every
  failover. In 542 of them the old main server had committed, and in the other 524 it had not. Only 2 of those that
  raced with the kill were committed without an answer. The rest of the 542 were stopped on purpose at that moment.
- **The old transaction** was *cannot tell* every time, with and without the right.
- **A copy uses the old numbers again.** The test made it do so. On PostgreSQL it gave 680 old numbers to other
  transactions, and the number alone gave a wrong answer for 327 of them. On SQL Server 80 other transactions had an old
  number while they ran, and each looked as if the old one still ran. With the server it was *cannot tell* each time. On
  PostgreSQL I also let Rune trust the number on purpose, and the checker caught it in 16 of 16.

### Loads that were confirmed and are gone

A copy that is behind does not have the last commits. Rune was told *committed* while the old server still lived, and
nothing about its own records is wrong, so it cannot know this from them. On SQL Server 114 of 194 loads that were
confirmed before the failover were gone, and on PostgreSQL 97 of 137. All of these had been confirmed after the copy
fell behind. The 120 that were confirmed before that were all there. The word of 34 and 51 of the missing ones came in
the last moment, and Rune [looked at the target](#a-result-that-comes-late) only after the failover. So a person was
asked about these. Nobody was asked about the other 80 and 46. The test counts the missing ones on their own, and not as
an error of Rune.

A result that arrives after the failover is [another matter](#a-result-that-comes-late), and those are not in these
numbers.

**What reveals them,** if the copy knew that it was behind. Here it had been suspended. [A copy that was only
away](#a-copy-that-does-not-know-that-it-is-behind) looks like a complete one:

| | A complete copy took over | A suspended copy took over |
| --- | --- | --- |
| **SQL Server:** `recovery_fork_guid` | the same, 40 of 40 | **new,** 40 of 40 |
| **SQL Server:** `last_log_backup_lsn` | the same, 40 of 40 | lower 20 times, the same 20 times |
| **SQL Server:** name of the server | new | new |
| **SQL Server:** `fork_point_lsn` | empty, 40 of 40 | new, 40 of 40 |
| **PostgreSQL:** timeline | new | new |

- **On SQL Server** a new `recovery_fork_guid` revealed every one of these, also after a second failover, when the first
  server answers again under its old name (148 of 148). `last_log_backup_lsn` alone does not: it is lower only if the
  main server had backed up its log after the copy fell behind.
- **It tells only that the copy knew that it was behind.** If it [did not
  know](#a-copy-that-does-not-know-that-it-is-behind), or if the load is lost because the old main server [is used
  again](#repeated-failovers-with-the-same-restore-marker), the guid can be the same.
- **The same guid on another server proves nothing,** also after a single failover. So Rune asks about each load then,
  because the server is another one. After a failover to a complete copy nothing is missing, and it asks all the same.
- **On PostgreSQL** the timeline changes with every failover, if the new main server knew the one before. The test
  always made the new copy from the current main server, so it did (110 of 110 after a second failover). It says that a
  copy took over, not if something is missing. So on PostgreSQL a person has to look after every failover. If the new
  main server did not know the one before, [the timeline can be the same](#two-failovers-with-the-same-timeline).
- **The old main server** can have a new guid too when it comes back, although it lost nothing. That was so in 7 of 80
  failovers.

The design page does not yet ask PostgreSQL for a timeline. Without it, or the beginning of the statistics, nothing
reveals a lost load there.

### A copy that does not know that it is behind

A synchronous copy of SQL Server counts as complete. But by default `REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT` is 0,
and then the main server goes on alone when the copy no longer answers. [The
manual](https://learn.microsoft.com/en-us/sql/linux/business-continuity/availability-groups/high-availability) says so,
and it is what happened. The copy does not hear of it, so when it takes over it believes that it has everything and
keeps the `recovery_fork_guid`. The test:

1. The copy dies, or stops as if its machine hung, by turns.
2. The main server misses it and confirms a load alone.
3. The main server dies. The copy comes back and takes over.

| SQL Server 2022 and 2025 together | Synchronous copy, default setting | Asynchronous copy |
| --- | --- | --- |
| The confirmed load is gone | 8 of 8 | 8 of 8 |
| `recovery_fork_guid` | **the same,** 8 of 8 | new, 8 of 8 |
| What else the look finds changed | only the name of the server | the name of the server |
| After the next failover, when the first server answers again | **nothing reveals the load,** 6 of 6 | the new guid still does, 6 of 6 |

- **After one failover a person is still asked,** because the server has another name. But the same guid must not calm
  that person.
- **After the next failover nobody is asked.** To fail over and later back again is quite usual. Then the name, the guid
  and `last_log_backup_lsn` are all as the load read them. By the table in
  [platform-executions.md](../../../docs/platform-executions.md#was-the-target-restored) that is *No question*, and a
  retry skips a load that is not there.
- **What prevents this:** the setting at 1, as the complete copy has it in the other tests. Then no load is confirmed
  without the copy. The price is that the target takes no loads while the copy is away. That is the administrator's
  choice, not Rune's. So Rune can only warn after a failover.
- **SQL Server 2019** did the same on a PC: with this test 16 of 16 loads were gone with the same guid, and nothing
  revealed 6 of 6 after the next failover. In the review of this proof the first part was 10 of 10. `fork_point_lsn` got
  no new value there either.

### Repeated failovers with the same restore marker

On SQL Server, a failover to a complete copy keeps the `recovery_fork_guid`, and the old main server usually has it
too. So a load can be gone although no copy was ever behind:

1. A dies, and its complete copy B takes over. A load is confirmed on B.
2. B dies before A has heard of it. A comes back and is the main server again, without the load.
3. B comes back and becomes the copy of A, so it loses the load too.
4. A dies, and B takes over again.

Now B answers under the name that the load read, with the same marker. By the table in
[platform-executions.md](../../../docs/platform-executions.md#was-the-target-restored) that is *No question*, so a retry
skips a load that is not there. Between steps 2 and 4 the other name still reveals it. How B becomes the copy again
makes a difference:

| | B gets a new copy of the database | B goes on in its old group |
| --- | --- | --- |
| The load is gone | 10 of 10 | 10 of 10 |
| Name, `recovery_fork_guid` and `last_log_backup_lsn` are the same | 9 of 10 | 10 of 10 |
| `create_date` of the database in `sys.databases` is the same | 0 of 10 | **10 of 10** |

- **Now and then the old main server comes back with a new guid.** Then its copy has that one too, and it reveals the
  load. That was so for 1 load on SQL Server 2025 here, and for 1 on SQL Server 2019.
- **`create_date` closes only half of it.** It shows a new copy, but not a server that goes on in its group and takes
  back what the new main server does not have.
- **A lower `last_log_backup_lsn` helps only for a while.** If B had backed up its log before the load, the number was
  lower at the end. After the next backups of the log it was not, 4 of 4.
- **The start of the server** was another one each time, because B had died. But it needs a right, changes with every
  restart, and stays the same if B was only cut off.
- **What is left:** nothing that I tried closes this without asking a person after every restart. So after a
  failover somebody has to look at the target. If the log position of the load itself could tell was not tried.
- **A result that comes late** has the same gap on SQL Server, if all four steps fit between the commit and its result.
  That follows from what the look compares, and was not run.

The table is from SQL Server 2022 and 2025 together, 5 loads each. SQL Server 2019 did the same on a PC in two runs: all
20 loads were gone, and the marker was the same for 9 of 10 with a new copy and for 10 of 10 in the old group.

### Two failovers with the same timeline

A copy of PostgreSQL that takes over gets the next number after the last timeline **that it knows**. If it never heard
of the failover before, it takes the same number again. Then a load that was confirmed between the two is gone, and the
timeline does not show it:

- **With two servers:** A dies, and B takes over. A load is confirmed on B. A comes back as a copy but never reaches B.
  Then B dies, and A takes over.
- **With three servers:** B and C are copies of A. A dies, and B takes over. A load is confirmed on B. B dies before C
  was pointed to it, and C takes over.

The test does the first one. The second was tried by hand, with SQL and `pg_ctl` only. In both, the system identifier
and the timeline were the same as on B. So a look before a retry that compares only these two skips a load that is gone,
and nobody is asked:

| | Two servers | Three servers, by hand |
| --- | --- | --- |
| The load is gone, and the timeline is the same | 6 of 6 | 3 of 3 |
| The beginning of the statistics is another one | 6 of 6 | 3 of 3 |
| The point where the timeline began is the same (by hand) | 3 of 3 | 3 of 3 |

- **What closes it:** Rune also compares the beginning of the statistics, `stats_reset` of `pg_stat_wal`, which the
  worker reads anyway. An ordinary restart keeps it, 6 of 6, so that asks nobody. The start of the server would tell
  too, but it changes with every restart.
- **The price:** it also changes if the server or one of its processes crashes, or if an administrator resets it. Then a
  person is asked about every load from before that, although nothing is missing.
- **What it still misses:** files that were copied while the server was stopped and are put back later. They hold the
  same statistics, 3 of 3 by hand. Only the start tells there.
- **The point where the timeline began does not help.** Both copies had received the same log, so both began at the same
  place. An ordinary login cannot read it either.
- **A result that comes late** is not affected. That look compares the start too, which was another one, 6 of 6.

The proof has no look before a retry of its own. It compares what that look would read, and counts the rows.

### A result that comes late

*Committed* is true for the server that the worker wrote to. If a copy has taken over by the time the result arrives, it
says nothing about the copy. If that one was behind, the load is gone, Rune calls it committed, and nobody is asked:

| When the result arrives | How | Without a rule |
| --- | --- | --- |
| The attempt is Unknown | The worker's machine stalled, and contact was lost. S0-15 let such a report settle the Unknown | 22 of 36 were gone, and the others were decided before the word came. In an earlier run it was 36 of 36 |
| The attempt still runs | Only the reply was late. With the page's contact limit of five minutes this is the usual way. Here the limit was 2 seconds | 36 of 36 were gone, and 60 of 60 in each of the two runs before the rule |

So now Rune looks at the target before any result counts. Is the server, the restore marker or the timeline still the
one that the load wrote to? If so, the result counts, and it also settles an Unknown, as before. If not, the load is
Unknown, with the note that the old server had committed it. In 60 failovers with 240 loads of the first kind and 120 of
the second, none was settled in silence.

Then a person decides, with one exception: **an attempt that was already Unknown still runs again if its step is set to
*Run it again*,** also when that word has come. After a failover to a complete copy this doubled 8 of 8 loads, each with
an alert. To a copy that was behind it was right, 8 of 8 loaded once. That was a trial by hand on PostgreSQL 18.6, with
every word there before Rune decided. I left it so, because it is what the setting says. But Rune knows more here than
usual, so it could also ask a person. That is not built.

**The order matters.** Rune reads first if the word is there, and then looks at the target. The other way round, the
copy can take over and the word can arrive between the two, and then it counts. The proof had this wrong for an attempt
that is Unknown, which a review found by reading. With that moment forced, a person was asked about 9 of 9 loads, 3 on
each server. In the old order 9 of 9 were lost without a word.

- **The price.** One small query for each load. And after a failover to a complete copy the result does not count
  either, because the server is another one. A look at the rows settles it.
- **What it leaves open.** A copy can take over right after the look. Then the load was [confirmed
  before](#loads-that-were-confirmed-and-are-gone) and is gone, and only the look before a retry finds it.
- **Old files on PostgreSQL.** If somebody puts back a copy of the files under the same address, the identifier and the
  timeline [are the same](#which-server-is-it). So this look also compares the start and the beginning of the
  statistics. Then a person was asked each time, 3 of 3 for each row of the table. Without the look 3 of 3 loads were
  lost, tried for an attempt that still runs. The price: if the server restarts, or an administrator resets its
  statistics, just while a result is on its way, a person is asked too.
- **The look before a retry cannot compare the start,** because it would ask about every load after each restart. With
  the timeline alone, old files under the same address stay unseen there. The beginning of the statistics [shows most of
  them](#two-failovers-with-the-same-timeline), but not files that were copied while the server was stopped. That is a
  limit.

### A commit that waits for its copy, on PostgreSQL

With `synchronous_standby_names`, a commit is confirmed only when the copy has it. Five things end that waiting without
the copy. After four of them the server confirms it. The load is then confirmed, and a failover loses it although the
copy counted as complete. 5 of 5 each time:

| What ends the waiting | What the server says | What Rune can do |
| --- | --- | --- |
| SQL of your own with `SET synchronous_commit = local` | *Committed,* without a word | Set it back to what it was in its last statement before the commit. Then 0 of 5 were confirmed. S0-16 set it back only from `off` |
| Somebody cancels the request, with `pg_cancel_backend` | *Committed,* with a warning: `canceling wait for synchronous replication due to user request` | Read the warning, and say that the copy may not have the load |
| The driver's own time limit runs out, which sends the same cancel | The same | Set no time limit for the commit |
| An administrator empties `synchronous_standby_names` and reloads, the usual step when a copy is gone for longer | *Committed,* without a word | Nothing at that moment. From then on the server promises no copy, as with one that is behind |

So reading the warning is not enough. If the line was cut before the setting was emptied, Rune finds no copy to wait for
and settles the load as loaded, 5 of 5 in the review of this proof. Rune could compare the setting with the one that the
load began with. I would not: the administrator decided that commits no longer wait, and a person would be asked about
each load that waited just then. What helps is to [look after a failover](#loads-that-were-confirmed-and-are-gone).

**Somebody ends the connection** with `pg_terminate_backend`, while the commit waits. Then the worker gets no answer,
and the load is Unknown. That is right. But from that moment `pg_xact_status` says *committed* and the rows can be read,
although the copy has nothing. Rune settled such a load as loaded, without a person or a warning, and after the failover
it was gone: 5 of 5. The same happens if the line is cut first and the connection is ended later, which was 2 of these
5.

So Rune now asks for the copy too. If `synchronous_standby_names` is set, it makes a small commit of its own, with
nothing in it but a message in the log (`pg_logical_emit_message`). A copy receives the log in order. So once this
commit is confirmed without a warning, the copy has every commit before it:

| | Settled before the copy had it | In the end |
| --- | --- | --- |
| The copy receives again | 0 of 5 | Settled by the server without a person, 5 of 5, and the rows are there |
| The copy takes over without the load | 0 of 5 | A person is asked, 5 of 5 |
| The same with *My own check*, which can see the rows, and without the right to ask | 0 of 5 | A person is asked, 5 of 5. If Rune looks before the connection is ended, it finds no rows and asks at once |
| The copy takes over without the load, and the database has `synchronous_commit = off` | 0 of 5 | A person is asked, 5 of 5 |

- **The small commit has to wait in the same way as the load did.** If the database has `synchronous_commit = off`, a
  load [turns it on for itself](#settings-of-the-connection), so it waits for the copy. The connection of the small
  commit must do the same. Before it did, Rune read `off` there, did not ask the copy, and settled 5 of 5 loads that
  were then gone.
- **Every login can do this.** It makes no object. It writes a few bytes to the log of the target each time.
- **What it costs.** While the copy is away, Rune waits, as the commit itself would. The proof asks again about every
  second.
- **A person who looks at the rows** has the same trap: they are there, and the copy may not have them.
- The same small commit could also clear up the warning in the table above. I did not try that.

### A commit that waits for its copy, on SQL Server

Here an administrator ends the connection of the load with `KILL`, while its commit waits for a copy that has stopped.
The worker gets no answer, so the load is Unknown. Then the main server dies, and the copy takes over without the load:

| `REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT` | Before the failover | In the end |
| --- | --- | --- |
| 1 | Nobody can read the rows, so nothing is settled, 10 of 10 | A person is asked, 10 of 10 |
| 0, the default | After a few seconds the main server gives up the copy, and the commit goes through. Rune finds the old transaction over and the rows there, and settles the load as loaded | **It is gone, and nobody is asked,** 10 of 10 |

So Rune needs no small commit as on PostgreSQL. With 0 the server promises no copy, as with an emptied
`synchronous_standby_names`, and that is a limit. What helps is to [look after a
failover](#a-copy-that-does-not-know-that-it-is-behind). The table is from SQL Server 2022 and 2025, 5 loads each for
each setting, and SQL Server 2019 did the same on a PC, 20 of 20.

The copy can still have such a load, if it was sent before the copy stopped answering. Then nothing is lost. In a later
run that was so for 3 of 10 loads on SQL Server 2022, and for 10 of 10 on SQL Server 2019 when the copy went on instead
of dying before it took over.

## SQL Server

From S0-15. No worker got permission after its attempt was closed, and in all 2,160 combinations of fault, point and
choice no load was doubled or lost in silence. Both versions gave the same answers. But SQL of your own and triggers can
commit without Rune. The page now has a rule for each of these:

| What | What Rune does |
| --- | --- |
| **SQL that commits by itself** doubled a load in silence, even after its attempt was closed | [It marks such SQL by itself](#what-rune-marks) and asks for permission first |
| **SQL that catches the error of a trigger that rolled back** goes on without a transaction | It marks every `TRY ... CATCH` |
| **SQL that begins a transaction and never ends it** lost the load, and Rune called it committed | It looks for it before the commit, rolls back, and the step fails |
| **Marked SQL that goes on after its transaction** wrote its rows after somebody looked and found nothing | *Not loaded* counts only [once the old connection is gone](#wait-for-the-connection) |
| **A trigger that commits** doubled a load, also one without SQL of your own | It [looks for triggers first](#look-for-triggers-first), and [finds out after an error](#find-out-how-the-transaction-ended) if the transaction was committed |
| **A procedure that fails** may have committed before | It is [Unknown and not Failed](#a-procedure-that-fails), like SQL with `TRY ... CATCH` |

Two cases still fail, and [some things cannot be known](#what-can-still-not-be-known).

### What Rune marks

`PlainSql.cs` reads the SQL with Microsoft's own parser, `Microsoft.SqlServer.TransactSql.ScriptDom`, in the version
that the app uses. It lists what is plain, not what is dangerous. So a statement, a source of rows or a kind of value
that is not in the list is marked, also one that nobody thought of.

**Plain** are only these, also inside each other:

- `SELECT`, also with `INTO`, `INSERT`, `UPDATE`, `DELETE` and `MERGE`
- `DECLARE` of a variable or a table variable, and `SET @variable`
- `IF`, `WHILE`, `BREAK`, `CONTINUE`, `RETURN` and `BEGIN ... END`
- `THROW`, `PRINT`, and `RAISERROR` with a text
- `WAITFOR DELAY` and `WAITFOR TIME`
- `SET NOCOUNT`

They stay plain only if they read and write tables, views, functions, JSON and variables of this server. `INSERT ...
EXEC`, a name with four parts, `OPENQUERY`, `OPENROWSET` and `OPENDATASOURCE` are marked. `TRUNCATE TABLE` and `CREATE
TABLE` are marked too. They cannot commit either, but the list is short on purpose. `AI_GENERATE_EMBEDDINGS` of SQL
Server 2025 is marked, because it calls the address of its model. `RAISERROR ... WITH LOG` is marked, because it writes
to the log of the server whatever becomes of the transaction, and an alert can answer that with a job. A `RAISERROR`
with a number or a variable is marked too: the owner of the message may have set it to be logged.

**`TRY ... CATCH` is marked,** although it cannot end the transaction. A trigger may refuse a row with `ROLLBACK`, which
is ordinary. The error stops plain SQL, but SQL that catches it goes on, and then each statement commits by itself. The
test ran a trigger that rolls back in nine forms of plain SQL. None went on. With `TRY ... CATCH` it did.

**What the test did.** 89 texts that try to fool it, such as a `COMMIT` in a comment, a string or a quoted name, right
behind a `SELECT 1` without a space, in a loop or put together at run time, a procedure call as the first statement,
`GO`, `WAITFOR (RECEIVE ...)` and another server inside an `EXISTS`. All 89 were read as expected. The server then ran
the plain ones and those that hide an end, and agreed with each. So it did for 127 unusual characters, such as those
that look like a space or the end of a line, at five places of a `COMMIT`. By hand on one PC, with SQL Server 2025, I
did the same with every character of 16 bits at 13 places, apart from the halves of pairs, of which I tried three. None
hid a `COMMIT`.

**What it cannot see:**

- **a trigger.** Rune [looks for it](#look-for-triggers-first) in the database instead
- **an alert** of SQL Server Agent that answers an ordinary error with a job
- **a view, function or synonym** that leads to a trigger, to another server or to code in .NET. The text has only its
  name
- **what a function does.** A function cannot commit, but it can do something outside the database: one in .NET, or one
  in T-SQL that calls an extended procedure of the server. The test has one that calls `xp_logevent`. It is read as
  plain, and its message was still in the log of the server after the rollback
- **a function of the server that is new and looks like any other.** The parser knows those of today that call a model
  by their form. A later one could be read as an ordinary function

**What the mark costs.** A step whose worker is lost while marked SQL runs, or that loses contact, is Unknown and no
longer closed.

### What Rune does about the rest

Each rule was also left out once, and the test then saw the damage.

#### Wait for the connection

Where permission came before the SQL or before the first row, *not loaded* counts only once the **connection** of the
old attempt is gone, not only its transaction. The worker reads the number of its session and when that session began.

- **It works.** SQL that rolls back, waits and then writes its rows is loaded once: *My own check* waits and then finds
  them. If the old process dies, its SQL ends with the connection, and the step runs again safely. In 60 rounds for each
  version, SQL that wrote row after row lost its line. Once its connection was no longer listed, no more rows came. It
  was gone after 103 ms at the longest on 2022, and after 882 ms on 2025.
- **A session number that is used again** fools nobody. It came back soon, and the time of the login told the two apart.
- **The right** is the one the page already names. A login without it sees its own session only, and gets no error. So
  the start of the server, which needs the same right, must be read in the same statement. Otherwise "I may not see it"
  would look like "it is gone". Without the right the answer is *cannot tell*, and a person decides. The same goes after
  a restart.
- **The marker is not enough there.** SQL that rolled back can write its rows afterwards. So *the marker could be
  closed* counts as *cannot tell*. A marker that is there still means loaded.
- **What it costs.** Somebody waits for as long as the old connection lives. With a worker that hangs, that is until it
  is ended.

#### Find out how the transaction ended

Before the load, Rune makes a temporary table that only its own connection has, and writes one row into it inside the
transaction. If the row is there after an error, the transaction was committed, and the result is Unknown. If it is
gone, the transaction was rolled back. Plain SQL stops there, so the result is Failed.

- **The error number is not enough.** Error 3609 is the same for a trigger that committed and one that rolled back. A
  trigger that commits and then fails by itself gives only its own error. The row was right in all of these cases.
- An ordinary error, and a trigger that refuses a row by rolling back, stay Failed.
- **It needs no right** and no message of its own to the server. It takes 16 KB in `tempdb` until the connection ends.
- **If the worker cannot ask,** because its line was cut after the error, the result is Unknown where permission came
  first, as for any lost line. Counted as *not committed*, it doubled the load. Without permission it is Failed, because
  the look below found no trigger. If the worker died, the look has to help too.
- For marked SQL the row is not used, because such SQL can roll back and then write.

#### Look for triggers first

Before the first row, and before plain SQL that writes, Rune looks for triggers on the tables that are written to. If
there is one, or if it cannot tell, permission comes first, as for marked SQL.

- **It works.** A trigger commits and the process dies, the line is cut or contact is lost: each gives Unknown.
- **It needs no more rights.** A login that may write to a table sees the triggers on it.
- **When Rune cannot tell.** A view does not list the triggers of its tables. SQL can write through an inline table
  function, and the text does not say into which table. A synonym may lead elsewhere. A table in another database is not
  looked at. A login can be denied to see the table. `SELECT ... INTO` makes a table, and a trigger of the database may
  answer that. A delete or an update can cascade to a table that the login cannot see, and only the property
  `TableHasForeignRef` says that some table refers to this one. In all of these permission comes first.
- **What is only read does not count,** such as a view, a table with a trigger or a table in another database. The
  server ran each statement of the test for which the look found nothing, and none was committed.
- **It asks too often** in three cases: a delete or an update in a table to which others refer without a cascade, one
  that only reads a function in its `FROM` or its `WITH`, and one where the text does not say plainly which table is
  written to. That is so if the target is a query in the `FROM`, or has a name of one part in SQL with a `WITH`. Then
  every table of the statement counts.
- **What it costs.** A table with a harmless trigger, such as one that keeps a history, is treated the same. With every
  fault at every point, the first attempt was Unknown in 60 of 120 loads. For a table without a trigger it is 45 of 120.
  All of them were loaded once in the end. Without the right to see old transactions, 19 of 120 waited for a person
  instead of 12.

#### A procedure that fails

A procedure, SQL that is put together at run time and SQL with `TRY ... CATCH` are Unknown if they fail, whatever the
error was. Rune cannot see if they had committed before, had rolled back and then written something, or had started a
job. That is so if the error left the transaction open, and also if a person took the mark away. Other marked SQL is
Failed if the transaction is still open, such as SQL with a typing mistake, and the step is tried again. That holds also
if it had already done something elsewhere, see [below](#what-can-still-not-be-known).

**What it costs.** Every ordinary error in a procedure needs a person, also if the `CATCH` has only a `THROW`.

### What can still not be known

- **A trigger that somebody creates after the look.** If the worker or its line is lost, its attempt can be closed or
  Failed with rows there.
- **A trigger that rolls back and then writes rows of the load itself.** To Rune it looks like one that refuses a row.
  See [below](#fails-a-trigger-that-rolls-back-and-then-writes).
- **What SQL does whose mark a person took away.** Rune still looks for triggers on the tables it can read in it, but
  does not ask first because of the rest. If such SQL rolls back, writes and then fails, it can count as Failed with its
  rows there. SQL with a procedure or `TRY ... CATCH` does not, see above.
- **Work that marked SQL started elsewhere,** such as a job, another server or a program. It goes on without the
  connection.
- **What marked SQL did elsewhere before it failed.** Without a procedure or `TRY ... CATCH`, and with its transaction
  still open, it counts as Failed and is tried again. The load is not doubled, but the rest can be. `RAISERROR ... WITH
  LOG` writes to the log of the server at each try, and an alert can start its job each time. SQL that Rune cannot read
  may even have called a procedure that started a job.
- **How much of a load is there.** A trigger that commits leaves a part of it, and so can marked SQL. So a check has to
  compare the number of rows. One that only asks if there are any would call that *loaded*.

### Things the build has to know

- **Where the note goes.** The note that a commit is about to be sent must outlive the process that writes it. Here the
  worker writes it into the pipe to the process beside it, before it sends anything. That process reads the pipe to its
  end before it reports the death.
- **A late result.** If the old worker reports while an Unknown is still open, its report settles it, unless [another
  server answers by then](#a-result-that-comes-late). That look belongs before every result. The page does not say so.
  Without this, more Unknowns would wait for a person.
- **A closed attempt can still hold locks.** The next attempt starts at once, but a stalled old one keeps its
  transaction, and `SqlBulkCopy` locks whole pages. So the next one may have to wait until the old connection is gone.
  The proof turned page locks off on its table, only so that its loads do not hold up each other.
- **An early look** found nothing in a database with `READ_COMMITTED_SNAPSHOT`, and waited for the old transaction
  without it. So a check that looks too early may seem fine on one database and double rows on another.
- **A trigger's error says less than it seems.** Error 3609 says that a trigger ended the transaction, and it is the
  same whether the trigger committed or rolled back.
- **The driver misses the end of a transaction during a bulk copy.** If a trigger ended it, the driver goes on as if it
  were open, and every later command gets error 3971. After a `Rollback()`, which gets that error too, the connection
  can be used again. If the trigger also began a new transaction, it cannot, with error 3989.
- **`SqlTransaction.Rollback()` can throw a `NullReferenceException`** when the line to the database was cut. It has to
  be caught like a lost line. In two earlier runs, 2 and 3 workers broke there, and no case showed it, because the
  process beside them reported their death. Now every part of the proof counts the workers that broke.
- **The parser can take its process down.** SQL with 200 brackets or blocks inside each other was read, and with 2,000
  the process ended with a stack overflow, which no code can catch. The build needs a limit before it parses.
- **The look is for every table that a step writes to,** also a second destination such as the table of the marker.
- **Rune has to read each batch as it sends it.** The parser splits at `GO` by itself, but it cannot read `GO` with a
  count.
- **A bulk copy that fires no triggers** needs the right to alter the target table if the table has any. In an earlier
  run of this proof every ordinary load failed because of that.
- **An error that says more.** If your SQL is sent with values, the driver uses `sp_executesql`, and SQL Server then
  reports error 266 when the number of open transactions has changed. Without values nothing is reported, unless a
  procedure did it.
- **Over means visible.** In 1,000 commits, the rows could always be read as soon as the transaction was no longer
  listed.
- **The driver** must not reconnect or use a connection again: `ConnectRetryCount=0` and `Pooling=false` here.

#### How to read the start

Every login can see when `tempdb` was made, which happens at each start. It looks like a way to read the start without a
right. It is wrong for a moment: a server that has just started accepts logins while it still shows the `tempdb` of the
start before. In 3 of the 4 restarts of [an earlier
run](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52058631901) some logins of the first 5 seconds still
read the old one: 34 of 260, 2 of 56 and 2 of 56 reads. In other runs it was none, 1, 2 and 4 of 4, and in this one 2. A
server that is taken for the same one because of this makes a transaction that nobody can know about count as over.
`sqlserver_start_time` in `sys.dm_os_sys_info` was right at the first login in all 4. It needs the same right as the
look itself, so a login without it loses nothing.

## PostgreSQL

From S0-16, with the same loads, faults, points, choices and checker.

`pg_xact_status` keeps what the page hopes for. Where Rune's own commit was the only one, it settled every lost reply
without a person, 180 of 180, and any login may ask it. Most of the rules for SQL of your own and for triggers are not
needed here to know how the transaction ended, because only a `COMMIT` or `ROLLBACK` as a statement of its own can end
it. Leaving them out has [a price](#what-the-rules-also-protect-from). And four things have to change or be added:

| What went wrong | What prevents it |
| --- | --- |
| **The start of the server is not enough.** When one process of PostgreSQL crashes, all connections end and the server repairs itself, but it keeps its start time. The old number can then go to somebody else's transaction, and the answer *committed* is wrong | Also read [when the statistics began](#which-server-is-it) |
| **A step that deletes its rows and loads them again** was doubled, if Rune could not see the old transaction | [A lock for the step](#a-step-that-replaces-its-rows) |
| **SQL goes on for as long as it takes** after its line was cut. Until then the old connection is not gone, and everybody waits | [A setting of the connection](#settings-of-the-connection) |
| **A commit can be confirmed before it is on the disk,** if the database is set so. A crash then lost it in 10 of 10 tries | [A setting of the connection](#settings-of-the-connection) |

### The owner's rules for SQL Server, on PostgreSQL

These are findings and suggestions. The page is not changed.

| Rule | On PostgreSQL |
| --- | --- |
| SQL stays unmarked only if every statement is recognised as plain | **Needs a parser,** and none of the allowed packages has one. So the proof marks all SQL. PostgreSQL itself can [do a part of this](#sql-inside-a-do-block) |
| Marked SQL gets permission first, and *not loaded* counts only once the old connection is gone | **Needed.** `ROLLBACK`, a wait and then an insert wrote its rows after somebody had looked. No right is needed: the login of the step sees its own old connection, unless it is [set to act as another role](#things-the-build-has-to-know-about-postgresql). It does not cover [work that lives longer than the connection](#what-lives-longer-than-the-connection). Another login sees only that a process with this number is there |
| Rune looks for triggers first | **Not needed for the end of the transaction.** A trigger cannot commit or roll back, also not with a procedure or with SQL put together at run time. It gets an error, and the load is Failed with no rows. Without the look, a table with a harmless trigger had 45 Unknowns in 120 loads, the same as one without. On SQL Server the look makes that 60. **But the look also protects from something else:** a trigger that writes over a connection of its own, see [below](#fails-on-postgresql-a-trigger-that-writes-over-a-connection-of-its-own) |
| Rune checks after an error if its transaction was committed | **Needed only for SQL of your own.** The savepoint tells, so there is no temporary table |
| A procedure, or SQL that catches errors, is Unknown when it fails | **Not needed for the end of the transaction.** Neither can end it. After the error the savepoint shows that it is still the same one, so Failed is right for the load. **But the rule also protects from something else:** a procedure that writes over a connection of its own and then fails, see [below](#fails-on-postgresql-sql-that-writes-over-a-connection-of-its-own-and-then-fails) |
| An own transaction that was left open is rolled back | **Cannot happen.** There is none inside another. A second `BEGIN` is only a warning, and the load is committed as usual |

**What the other things do** inside Rune's transaction:

| | |
| --- | --- |
| `CALL` of a procedure that commits, a function that does, or a `DO` block with `COMMIT` | An error, and the transaction is still Rune's |
| `COMMIT AND CHAIN` | It commits and begins a new one at once. The number shows it: Unknown |
| `PREPARE TRANSACTION` of Rune's own transaction | Off unless somebody turned it on. It takes the transaction away from the connection, and it counts as running until somebody ends it by name, also when the connection is gone. The result is Unknown. If the worker is lost before it can say so, Rune waits for as long as that takes |
| `NOTIFY` | Sent with the commit, or not at all |
| `dblink` | A connection of its own. What it writes stays after a rollback. A function, a procedure or a trigger can do this, and no text of a statement shows it. See [below](#what-the-rules-also-protect-from) |
| An unlogged table | Its rows were gone after 10 of 10 crashes, although the commit had been confirmed |

### What the rules also protect from

A trigger, a procedure or a function can write over a connection of its own, here with `dblink`. That write stays when
Rune's transaction is rolled back, and nothing in the transaction shows it. Two of the owner's rules put a person in
front of the next try, although they were made for something else. Without them the step runs again by itself, and the
write is done twice or more:

| Rule | Without it | What the rule costs |
| --- | --- | --- |
| The look for triggers | The worker is lost before permission, or the line is cut after permission and the load is rolled back, and a trigger has written | Unknown also for a harmless trigger, whenever the worker is lost |
| Unknown for a procedure, or SQL that catches errors, that fails | The procedure has written and then fails | Unknown also for a harmless procedure, whenever it fails. Without a parser nobody can tell a procedure from other SQL, so then for all SQL that fails |

Neither rule closes this completely. A trigger that writes before the load fails, and a function called in a `SELECT`
that later fails, are Failed with both rules too. So this is a choice for the owner, and not a finding that the rules
are of no use.

### What lives longer than the connection

*Not loaded* counts once the old connection is gone. This does not cover work that lives longer than the connection. Its
rows can still come afterwards. Both of these were *over* with no row there, and a row came later:

- something that `dblink` started and that still runs, because nobody waited for it
- another transaction that the SQL began itself and left with `PREPARE TRANSACTION`. Somebody can commit it later. If it
  was Rune's own transaction, Rune sees that it still runs

### SQL inside a DO block

PostgreSQL refuses every statement that would end the transaction if it is run from inside a `DO` block with `EXECUTE`.
So Rune could send your SQL in one, and would need no parser to be sure that it cannot commit. All 50 texts of the test,
17 of them with an end, left the transaction Rune's. SQL that was still waiting when its attempt was closed, and then
tried to commit, got an error and left no row. With every fault at every point, 45 of 120 first attempts were Unknown,
and the database settled all of them. Marked SQL gave 53, and the database could settle none, because *rolled back* says
nothing about what came afterwards.

**What it costs.** The rows that a query returns are lost, values cannot be sent beside the SQL in the usual way, and
savepoints are refused too. It does not stop `dblink`. So it can replace the mark only for *ends the transaction
itself*, not for *acts somewhere else*.

### Which server is it

A number means something only on the server that gave it, and only until it is given again. All of these ran on purpose
behind the same address. All but the last two gave the old number to another transaction and then called it *committed*.
The last two were only compared:

| | System identifier | Timeline | Start | Address | Beginning of the statistics |
| --- | --- | --- | --- | --- | --- |
| Another server | differs | same | differs | same | differs |
| A copy from a backup | same | same | differs | same | differs |
| A copy that took over | same | differs | differs | same | differs |
| The same server, killed and started again | same | same | differs | same | differs |
| The same server, after one of its processes crashed | same | same | **same** | same | differs |
| The same server, after an ordinary restart | same | same | differs | not read | **same** |
| An old main server that takes over again and [never heard of the copy](#two-failovers-with-the-same-timeline) | same | **same** | differs | not read | differs |

- **Enough are** the start (`pg_postmaster_start_time()`) and the beginning of the statistics (`stats_reset` of
  `pg_stat_wal`), together. The start alone misses the crash. The proof also compares the system identifier
  (`pg_control_system()`), so that Rune can say if it is another server. For this question the timeline and the address
  add nothing. For [another one](#loads-that-were-confirmed-and-are-gone) the timeline helps.
- **A copy from a backup** differs only in the start and the statistics. [A late result](#a-result-that-comes-late)
  needs them for that.
- **They must be read in one statement with the status.** Then no restart fits in between.
- **Any login can read them.**
- **If an administrator resets these statistics,** the answer is *cannot tell* although nothing happened, 10 of 10. For
  a step that replaces its rows that [matters](#a-step-that-replaces-its-rows).
- **The number really comes back.** After 10 of 10 crashes and 5 of 5 kills it was given again, and the number alone
  gave the wrong answer each time. PostgreSQL does not write a number to the disk when it gives it.
- **It can be written first.** After `pg_logical_emit_message(false, '...', '', true)` the number was never given again,
  in 15 of 15. The status was right also after the restart, for 15 transactions that were still running and 15 that were
  committed. It takes one more write to the disk. That could settle a restart without a person. But Rune cannot tell a
  restarted server from an old copy of its files under the same address, so I would keep *cannot tell*.
- **A number that is too old** gives an empty answer, after more than two million later transactions and a clean-up of
  all databases. **One that was never given** gives an error. Both count as *cannot tell*.

### A step that replaces its rows

A `DELETE` on PostgreSQL does not see the rows of a transaction that is still open, and does not wait for it. On SQL
Server it waits. So if Rune cannot see that the old attempt still runs, the new one deletes nothing, loads, and then the
old one commits too. This happened in 5 of 120 loads. It needs somebody who took the right to call `pg_xact_status`
away, or an administrator who resets the statistics of `pg_stat_wal` while the old attempt still runs. The second way
doubled 5 of 5 loads, although the login had the right. After a restart Rune cannot see the old attempt either, but then
its connection is gone and it cannot commit any more.

If every attempt first takes a lock that belongs to the step, `pg_advisory_xact_lock`, the new one waits for the old.
Then all 120 were loaded once, also without the right, and 5 of 5 when the statistics were reset. The lock makes nothing
in the database and ends with the transaction. Its cost: a stalled worker holds up the next attempt until its connection
is gone.

**The lock works only with `READ COMMITTED`,** and Rune has to ask for that itself, because a database can be set to
something else. With `REPEATABLE READ` the first statement of the transaction, here the one that reads its number, fixes
what the `DELETE` can see. Then the lock comes too late: the test had 20 rows instead of 10, and no error.

### Settings of the connection

Each login may set these for its own connection:

- **`client_connection_check_interval`,** here 1 second. Without it, SQL that writes row after row still wrote 5 seconds
  after its line was cut. With it, the connection was gone after 1,018 ms at the longest in 60 rounds, and nothing was
  written afterwards. **A PostgreSQL server on Windows refuses it.** [The
  manual](https://www.postgresql.org/docs/19/runtime-config-connection.html) names only Linux, macOS, illumos and BSD.
  The build has to go on without it there, and somebody may wait for as long as the SQL takes. The code of this proof
  does not go on: each of its loads would fail on such a server.
- **`synchronous_commit = on`,** if the database has it off. With `off`, a crash took a confirmed row away in 10 of 10
  tries. With `on` it was 0 of 10. Rune would call such a load *committed*, so nobody would hear of it.

**SQL of your own can switch both off again,** and the transaction is still Rune's. A `DO` block does not prevent it,
tried with `synchronous_commit`. So Rune sets that one back in its last statement before the commit, to what it was at
the beginning. Without this, a crash took a confirmed load away in 10 of 10 tries, and with it in 0 of 10. The other
setting cannot be saved like this, because the SQL is still running when it matters. Then somebody waits longer, but
nothing is doubled.

### Things the build has to know about PostgreSQL

- **`COMMIT` after an error is not an error.** The server answers `ROLLBACK`, and Npgsql said that the commit had
  worked, although nothing was there. So the build has to look at that answer, or ask for the status, before it says
  *committed*.
- **With the savepoint, an error does not end the transaction.** It keeps its locks and counts as running until Rune
  rolls back. Without the savepoint it is over at once.
- **An error from a commit** means *not committed* only if its severity is `ERROR`. After `FATAL` the connection is
  gone, and nobody knows. The proof treats it so, but no case made one arrive there.
- **SQL of your own can switch to another role** with `SET ROLE`. Then the connection no longer sees when it began
  itself, so the worker has to read that before it runs the SQL. An earlier version of this proof read it afterwards and
  broke: a harmless load was Unknown every time.
- **A login can be set to act as another role from the start** (`ALTER ROLE ... SET role`). It loads as usual, but sees
  only that a process with this number is there, and not if it is the old one. For marked SQL the answer is then *cannot
  tell* until the old connection is gone.
- **Over means visible.** In 500 commits, the rows could be read as soon as the status was *committed*.

## Fails: SQL that commits, and a person took the mark away

The step's SQL is `WAITFOR DELAY '00:00:05'; COMMIT` in a transaction. Rune marked it, and a person took the mark away.
While it runs, the worker's machine loses the coordinator. Rune gave no permission, so it closes the attempt, and at
that moment no row is there. A little later the SQL commits, and 100 rows are there. The piece would have run again at
once and loaded them a second time. If the worker finds the coordinator again, an alert opens.

With Rune's mark the same SQL gives Unknown. So do SQL that puts its `COMMIT` together at run time, SQL that commits and
then fails, loses its worker or loses the database, and a procedure that commits. This case stays to show what it means
to take the mark away. The sentence is *It can never commit afterwards, so its piece runs again at once*.

## Fails: a trigger that rolls back and then writes

The target has a trigger that refuses a row with `ROLLBACK` and then inserts a row of the load by itself. Rune sees the
trigger and asks for permission first. The load gets error 3609, and the row in the temporary table is gone, so the step
is Failed. But the row that the trigger wrote stays, and the next try writes it again.

Rune cannot tell this from a trigger that only refuses a row, which is ordinary. With a line in a log, Failed is right
for the load. Only Unknown for every row that a trigger refuses would close this. The sentence is *the target confirmed
it did not happen*.

## Fails on PostgreSQL: SQL that commits, and a person took the mark away

The same as on SQL Server. The step's SQL waits 5 seconds and then has a `COMMIT`. A person took the mark away, so there
was no permission, and Rune closed the attempt when contact was lost. At that moment no row was there. A little later
100 were. Inside a `DO` block the same SQL got an error, and no row came. The sentence is *It can never commit
afterwards, so its piece runs again at once*.

## Fails on PostgreSQL: a trigger that writes over a connection of its own

The target has a trigger that writes rows of the load into the same database with `dblink`. The load then fails and is
rolled back. What the trigger wrote stays, and the next try writes it again. Rune cannot see this, because the
transaction itself was rolled back as it should. A look for triggers would not help here.

The same happens without an error, if the worker is lost before it asks for permission. The attempt is closed, the row
of the trigger is there, and the step runs again by itself. Here a look for triggers would help: permission would come
first, and the result would be Unknown, so a person decides. That is how it works on SQL Server. It was not built for
PostgreSQL.

And it happens after permission. The line is cut with the commit on its way, and the load is rolled back.
`pg_xact_status` says so, so the step runs again without a person, and the row of the trigger is there from both
attempts. With a look for triggers permission would have come before the first row, and *rolled back* would then not
settle it.

A trigger that writes only to a log in this way does no harm. The sentences are *the target confirmed it did not happen*
and, for the lost worker, *its piece runs again at once*.

## Fails on PostgreSQL: SQL that writes over a connection of its own and then fails

The step's SQL calls a procedure that writes a row of the load into the same database with `dblink` and then raises an
error. PostgreSQL rolls Rune's transaction back, so the step is Failed and runs again by itself. The row stays each
time: after 4 attempts there were 4, and nobody was asked.

The owner's rule for SQL Server, a procedure that fails is Unknown, would have asked a person after the first attempt.
That is how it works on SQL Server. It was not built for PostgreSQL. The rule does not help if the SQL calls a function
in a `SELECT` and then fails, which gave the same 4 rows: there is no procedure in it, and nothing that catches an
error.

The sentence is *the database itself answered your own SQL with an error and nothing had been committed*.

## Fails on PostgreSQL: a step that replaces its rows does not wait

The step deletes its rows and loads them again, is set to *Run it again*, and its login may not call `pg_xact_status`.
The first attempt stalls, or dies with its commit on the way. The second one deletes nothing, because it cannot see the
rows of the first, and loads. Then the first commit arrives, and the rows are there twice. An alert opens only if the
old worker comes back. With [a lock for the step](#a-step-that-replaces-its-rows) it does not happen. The sentence is
the suggestion of *Run it again* for *deleting one day's rows and loading them again*.
