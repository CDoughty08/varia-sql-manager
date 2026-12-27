# The SQL Server writer, built in and as an extension

## Question

Does a writer for SQL Server load rows more slowly when it is an extension than when it is built into the program? This is
the point *Speed* of [the gate of stage 0](../../../docs/platform-proposal.md#the-gate-of-stage-0). The writer behaves as
[the fastest correct path](../../../docs/platform-proposal.md#the-fastest-correct-path) says: constraints are checked,
triggers fire, nulls stay null, and the load commits once.

## Answer

**Keep.** The extension was as fast as the built-in writer. Over four loads the middle of five runs differed by -1.1% to
+1.1%, and the runs of one way differed among themselves by 3% to 30%. The owner's line for *change* is more than 10%
slower.

**In three of the four loads SQL Server probably set the pace, not the writer.** For each second of these loads it used 0.9
to 1.1 seconds of processor time, also with bcp, and they took about as long with each call that the writer can make. So a
small extra cost in the writer would hardly show in their time.

**In the fourth, Narrow with a clustered key, the writer held the load up.** Its asynchronous call made this load slower
than the blocking one did, and SQL Server used only about 0.85 seconds for each second. The extension was 1.1% slower than
built in with the first call and 2.2% with the second. See [the time by the call](#by-hand-the-processor-time).

**The extension uses a little more processor time: about 6%.** This does not show in the loads above, because there most of
the writer's processor time is threads that spin while they wait. So it was measured again with a call that does not do
that: 20 loads took 34.3 s as an extension and 32.3 s built in. For the wide rows the extension used more in all ten pairs
of runs, by 7.7% together, or about 0.15 s for a million rows. For the narrow rows the two ways cannot be told apart. Where
the extra time goes was not looked into. It is small beside loads of 5 to 8 seconds, but if the code of the writer alone set
the pace, a wide load could come near the owner's 10%. See [the processor time](#by-hand-the-processor-time).

Both ways are the same source files. All 99 timed loads, and the 65 for the processor time, were compared with the source
table in the database afterwards, and none had a difference.

Five things for those who build on this:

- **A trigger fires once for each send, not once for the load.** With the rows sent in three parts it fired three times. A
  trigger that looks at all new rows together then behaves differently from one `INSERT`. This writer sends all rows at once
  unless told otherwise, and that was also the fastest or close to it.
- **The asynchronous call of `SqlBulkCopy` keeps several processors busy for nothing, and can make a load slower.** With
  `WriteToServerAsync` the writer used 3 to 10 times the processor time of bcp. `WriteToServer`, which keeps its thread
  until the rows are sent, used 87% to 95% less, about half of what bcp used. So the cause is the call, not the work on the
  values. Three of the loads took about as long with both. Narrow with a clustered key took 16% to 19% less time with
  `WriteToServer`, which is more than the 10% that decides this proof. The connector should not take the asynchronous call
  without a look at this. The other call does not take the signal for Stop, so Stop needs another way in, and that was not
  tried.
- **An error of the driver has another type in the extension.** The program and the extension each load their own copy of
  the driver, so `catch (SqlException)` in the program misses an error that comes from the extension. The connector has to
  turn such errors into something that both know.
- **`SqlBulkCopy` with its own settings fails all three tests.** A row went in that a check constraint forbids, a trigger did
  not fire, and a null became the default of the column. The writer sets `CheckConstraints`, `FireTriggers` and `KeepNulls`.
- **Decimals of more than 28 digits work.** The writer hands them over as the driver's own type, and they arrived with every
  digit.

## Numbers

The time of the extension against built in decides the answer. All other numbers are only written down. [RUNS.md](RUNS.md)
has every run: 99, of which 84 count, and 65 for the processor time, of which 64 count.

Each row is the middle of five runs. *Spread* is the slowest minus the fastest, in percent of the middle.

| Load | Way | Seconds | Fastest to slowest | Spread | Rows per second | MB per second | Processor, writer | Processor, SQL Server |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Narrow, no index | built in | 7.50 | 6.44 to 7.68 | 17% | 666,000 | 56 | 27.2 s | 7.9 s |
| | extension | 7.52 | 6.44 to 7.58 | 15% | 665,000 | 56 | 28.3 s | 8.0 s |
| | bcp | 7.61 | 7.25 to 7.91 | 9% | 657,000 | 55 | 2.8 s | 8.0 s |
| Narrow, clustered key | built in | 7.43 | 7.07 to 7.62 | 7% | 673,000 | 57 | 21.6 s | 6.3 s |
| | extension | 7.51 | 7.07 to 9.03 | 26% | 666,000 | 56 | 19.4 s | 6.2 s |
| | bcp | 6.42 | 6.29 to 8.77 | 39% | 778,000 | 66 | 2.5 s | 6.6 s |
| Wide, no index | built in | 5.40 | 5.37 to 5.53 | 3% | 185,000 | 104 | 18.3 s | 5.8 s |
| | extension | 5.34 | 5.30 to 5.51 | 4% | 187,000 | 105 | 18.5 s | 5.7 s |
| | bcp | 5.48 | 5.16 to 5.71 | 10% | 183,000 | 103 | 4.4 s | 5.8 s |
| Wide, clustered key | built in | 5.53 | 5.47 to 6.93 | 27% | 181,000 | 102 | 16.0 s | 5.5 s |
| | extension | 5.57 | 4.98 to 6.67 | 30% | 180,000 | 101 | 14.3 s | 5.4 s |
| | bcp | 6.82 | 6.74 to 8.50 | 26% | 147,000 | 82 | 4.2 s | 6.3 s |

The extension against built in, by the middle values:

| Load | Time | Spread of built in and of the extension |
| --- | --- | --- |
| Narrow, no index | +0.2% | 17%, 15% |
| Narrow, clustered key | +1.1% | 7%, 26% |
| Wide, no index | -1.1% | 3%, 4% |
| Wide, clustered key | +0.7% | 27%, 30% |

- **Narrow** has 5 columns and 5,000,000 rows. **Wide** has 40 columns, 19 of them with nulls, and 1,000,000 rows. The
  types are `bigint`, `bit`, `decimal(18,4)`, `decimal(38,10)`, `datetime2(7)`, `datetimeoffset(7)`, `nvarchar(50)` and
  `varbinary(16)`; Narrow has four of them. The rows come in the order of the key, and each target is new and empty.
- **Bytes** are those of the values in the source table (`DATALENGTH`): 84.4 for a narrow row and 561.5 for a wide one.
- **Seconds** run from the call of the writer to its return, with the commit. Each load has a process of its own, which first
  loads 200,000 rows three times into another table, so that .NET is done with compiling. Compiling and loading the
  extension are not in the time. S0-08 measured them. For bcp it is the whole run of the program, with its start.
- **Processor** adds up all threads. For the writer most of it is spinning, so it says little about the code of the writer:
  see [below](#by-hand-the-processor-time). For SQL Server it is the whole server, so also what it did for others meanwhile.
- **The maker of the rows** made 440 million narrow rows per second in the middle and 278 million at worst, so it is not what
  is measured. It makes a new Id for each row and uses the other values again after 100,000 rows.
- **bcp** reads the same rows from a file in its own format. It has the same three settings, the packet size of the .NET
  driver, and also one send and one commit. It is here for reference only. The agreed margin belongs to the gate of 1b.

### Rows per send

Only the built-in writer, the middle of three runs, in seconds. The first column is from the table above.

| Load | All rows | 100,000 | 10,000 |
| --- | --- | --- | --- |
| Narrow, no index | 7.50 | 7.53 | 8.42 |
| Narrow, clustered key | 7.43 | 7.51 | 8.71 |
| Wide, no index | 5.40 | 5.38 | 5.69 |
| Wide, clustered key | 5.53 | 5.74 | 6.06 |

### When a run counts

This rule was set before the first load of full size, and does not look at how fast a load was. A run counts if all other
programs together used at most 25% of the processor while it loaded, which is 6 of 24. Otherwise it is made again, up to four
times. One load at the start of each session never counts, because the files of tempdb still grow in it.

- SQL Server is not one of the other programs, so the rule does not notice when it works for someone else during a load. In
  the runs that count it used 4.7 to 8.8 s of processor time.
- In the runs that count, other programs used 2 to 5 processors. The three ways had about the same: 2.9 to 4.3 in the middle.
- Of the 15 runs that do not count, 3 are such first loads. In the other 12 the PC was too busy.
- There were three sessions, because other work was going on. The first was stopped by hand after 5 runs, none of which
  counted. After that the program got a way to end a session by itself when the PC stays busy, and to go on in the next one
  in the same order. The second session ended that way after 6 runs. The third made the other 88. The rule stayed the same.
- Within a round the order of the loads, and of the ways within a load, was mixed. All runs of one round and load stood next
  to each other, apart from the very first group, which sessions 2 and 3 share.
- Before the first session, a try with a tenth of the rows looked for mistakes in the program, while other programs used at
  least 30% of the processor. Its 81 loads are not in RUNS.md. They had no differences. That try still had a limit of 2
  processors, and none of its runs met it. The limit became 25% afterwards, before any load of full size.
- **Tries with a tenth of the rows, after the timed loads.** Five of them had one round each, all in the same order. In all
  five the extension took longer for Narrow with a clustered key, by 12% to 22%, where it always came before built in. The
  other loads differed by -9% to +15%. Another try mixed the order over 12 rounds with the two Narrow loads. There it was
  +2.4% with the key and +0.6% without, so the order was the likely cause. These tries did not take the lock and are
  not in RUNS.md. In the loads that compare the two ways there was no difference to the source.

## By hand: the timed loads

All five cases passed on the PC below: the 99 loads equal the source, and for none of the four loads did the extension take
more than 10% longer.

## By hand: the processor time

Both cases passed: the 65 loads equal the source, and all 64 wanted runs count. These loads decide nothing, and no limit was
set for them. They have the same rows, tables, options, warm-up and rule for which runs count as the timed loads.

Both ways with the blocking call `WriteToServer`, the middle of five runs, and in brackets the lowest and highest:

| Load | Processor, built in | Processor, extension | Difference | Seconds, built in | Seconds, extension | Difference |
| --- | --- | --- | --- | --- | --- | --- |
| Narrow, no index | 1.27 s (1.17 to 1.31) | 1.31 s (1.28 to 1.58) | +3.7% | 7.83 | 7.73 | -1.3% |
| Narrow, clustered key | 1.22 s (1.13 to 1.28) | 1.16 s (1.14 to 1.28) | -5.1% | 6.02 | 6.15 | +2.2% |
| Wide, no index | 2.11 s (1.91 to 2.17) | 2.23 s (1.98 to 2.38) | +5.9% | 5.62 | 5.63 | +0.1% |
| Wide, clustered key | 1.88 s (1.83 to 2.17) | 2.06 s (2.00 to 2.22) | +10.0% | 5.78 | 6.12 | +6.0% |

The processor time of the built-in writer by the call it uses. The two on the left are the middle of three runs:

| Load | `WriteToServerAsync` | The same, without spinning | `WriteToServer` |
| --- | --- | --- | --- |
| Narrow, no index | 27.5 s | 5.7 s | 1.3 s |
| Narrow, clustered key | 18.1 s | 4.9 s | 1.2 s |
| Wide, no index | 18.7 s | 5.2 s | 2.1 s |
| Wide, clustered key | 14.5 s | 5.0 s | 1.9 s |

The time of the same loads in seconds, the middle with the lowest and highest in brackets. All are built in. The first and
last column have five runs, the others three. The first is from the timed loads, the others are from the session for the
processor time:

| Load | `WriteToServerAsync`, timed loads | `WriteToServerAsync` | The same, without spinning | `WriteToServer` |
| --- | --- | --- | --- | --- |
| Narrow, no index | 7.50 (6.44 to 7.68) | 7.73 (7.46 to 7.74) | 7.39 (7.20 to 7.63) | 7.83 (7.47 to 7.89) |
| Narrow, clustered key | 7.43 (7.07 to 7.62) | 7.18 (7.05 to 7.42) | 6.18 (5.96 to 6.49) | 6.02 (5.46 to 8.22) |
| Wide, no index | 5.40 (5.37 to 5.53) | 5.47 (5.39 to 5.74) | 5.50 (5.48 to 5.64) | 5.62 (5.42 to 6.21) |
| Wide, clustered key | 5.53 (5.47 to 6.93) | 5.80 (5.71 to 5.82) | 5.62 (5.40 to 5.83) | 5.78 (5.07 to 6.60) |

- Only Narrow with a clustered key depends clearly on the call. It was also faster without spinning, so the spinning is
  probably what holds it up. One of the five runs with `WriteToServer` was slow, at 8.22 s. The other four took at most
  6.35 s, less than any run with the asynchronous call that spins. In the other loads the middle with `WriteToServer` was
  between 0.4% faster and 4.4% slower than with the asynchronous call.
- *Without spinning* is the same writer with `DOTNET_ThreadPool_UnfairSemaphoreSpinLimit=0`, so that a thread of the pool
  sleeps at once when it has nothing to do. That took away 66% to 79%, so this much was spinning.
- bcp used 2.5 to 4.4 s in the timed loads. That includes its start and reading its file.
- All 65 runs are from one session, after the timed loads. Other programs used 2 to 5 processors. An earlier session ended
  before its first load, because the PC was too busy. Before both, a try with a tenth of the rows made 7 loads. They are not
  in RUNS.md and had no differences.
- After the timed loads the writer got a method around its call, so that the blocking call shares all other code. The timed
  loads made the same call without that method.

## Machine and versions

- The PC that the owner picked: Intel Core Ultra 9 285K with 24 cores, 64 GB memory, Samsung NVMe SSD of 2 TB, Windows 11 Pro
  build 26300. The program, SQL Server and all files were on it
- SQL Server 2025 (17.0.1000.7), Enterprise Developer Edition. A scratch database with recovery model SIMPLE, a data file and
  a log file of 8 GB each from the start. No setting of the server was changed. It lets a query use up to 8 processors
- Connected through **shared memory** (server name `lpc:.`), not TCP, which does not answer there for an agent. The
  connection was encrypted, which is the default of the driver
- .NET 11.0.0, Microsoft.Data.SqlClient 7.1.2, bcp 17.0.1000.7
- The small loads also run in the workflow, on GitHub's `ubuntu-24.04` with the container `mssql/server:2025-latest`, over
  TCP. Their times are not used

## Run it again

- `node prototypes/varia-system/run.mjs writer-speed` runs the small loads and the tests. They need Docker on Linux.
  Elsewhere, with `VARIA_TEST_SQL_SERVER` set for a server that may get a scratch database, use
  `dotnet run -c Release --project prototypes/varia-system/writer-speed/program -- cases`
- `node scripts/machine-lock.mjs exclusive node prototypes/varia-system/run.mjs writer-speed --by-hand` takes the times and the
  processor time. Set `VARIA_TEST_SQL_SERVER` and `VARIA_TEST_SQL_SCRATCH=1`. It works on Windows only, needs about 20 GB of
  the disk, starts only with 200 GB free, and took about three quarters of an hour on a quiet PC. bcp takes
  part if it is installed and the sign-in is that of Windows
- The runs go to `runs.json` and `processor.json` in `artifacts/varia-proofs/writer-speed/1/windows/`. If the PC was busy, the
  same command goes on from there. Delete these files to begin again

## Not tried

- A server on another computer, or TCP on this one. Over a network the pace may be set by something else
- A case in which the code of the writer sets the pace, such as several loads at once. There its processor time would matter
  more, and so would the 6% of the extension
- An extension that can be removed from memory. This one was loaded to stay until its process ends, as in the process of one
  execution. .NET may run removable code more slowly
- Timed loads into a table with a constraint, a trigger or more indexes, or into one that already has rows
- A table lock, the recovery model FULL, and any other setting besides the rows per send
- Stop during a load. The writer passes the request on to the driver, but no test does it. The blocking call cannot do that
- An identity column in the target. The design wants the load not to start until you choose. This writer does not look
- Rows from a real source. Here the values repeat after 100,000 rows, so more of them may stay close to the processor
- Types that the batches of S0-11 do not have, such as `int`, `float`, `date` and `varchar`

## What would change in the design

No decision changes. One sentence in [the fastest correct path](../../../docs/platform-proposal.md#the-fastest-correct-path)
says a little too much: "A batch is only a unit of sending." If the table has a trigger, it is more than that, because the
trigger fires once for each batch. The sentence could go on: "but a trigger on the table fires once for each batch, so by
default all rows go in one." That default is a suggestion, and the owner decides it.

The same section says that `SqlBulkCopy` "still wastes work on ordinary values". This proof neither shows nor refutes that. It
only shows that such work is not where most of the processor time goes.
