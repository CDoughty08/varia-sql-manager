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

**SQL Server probably set the pace, not the writer.** For each second of a load it used 0.8 to 1.1 seconds of processor time,
also with bcp. So a small extra cost in the writer would hardly show in the time of a load. The processor time of the writer
would show it better: all 20 counted loads together took 413 s as an extension and 406 s built in, which is 1.5% more.
Single runs of one way differ by far more than that.

Both ways are the same source files. All 99 timed loads were compared with the source table in the database afterwards, and
none had a difference.

Five things for those who build on this:

- **A trigger fires once for each send, not once for the load.** With the rows sent in three parts it fired three times. A
  trigger that looks at all new rows together then behaves differently from one `INSERT`. This writer sends all rows at once
  unless told otherwise, and that was also the fastest or close to it.
- **SqlBulkCopy uses much more processor time than bcp:** about 4 to 10 times as much for the same rows, on several
  processors at once. The time of a load was still about the same. This agrees with the design, which says that it wastes
  work on ordinary values. Why it is so much was not looked into.
- **An error of the driver has another type in the extension.** The program and the extension each load their own copy of
  the driver, so `catch (SqlException)` in the program misses an error that comes from the extension. The connector has to
  turn such errors into something that both know.
- **`SqlBulkCopy` with its own settings fails all three tests.** A row went in that a check constraint forbids, a trigger did
  not fire, and a null became the default of the column. The writer sets `CheckConstraints`, `FireTriggers` and `KeepNulls`.
- **Decimals of more than 28 digits work.** The writer hands them over as the driver's own type, and they arrived with every
  digit.

## Numbers

The time of the extension against built in decides the answer. All other numbers are only written down. [RUNS.md](RUNS.md)
has every run: 99, of which 84 count.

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

| Load | Time | Spread of built in and of the extension | Processor time of the writer |
| --- | --- | --- | --- |
| Narrow, no index | +0.2% | 17%, 15% | +4.1% |
| Narrow, clustered key | +1.1% | 7%, 26% | -10.2% |
| Wide, no index | -1.1% | 3%, 4% | +0.7% |
| Wide, clustered key | +0.7% | 27%, 30% | -10.6% |

- **Narrow** has 5 columns and 5,000,000 rows. **Wide** has 40 columns, 19 of them with nulls, and 1,000,000 rows. The
  types are `bigint`, `bit`, `decimal(18,4)`, `decimal(38,10)`, `datetime2(7)`, `datetimeoffset(7)`, `nvarchar(50)` and
  `varbinary(16)`; Narrow has four of them. The rows come in the order of the key, and each target is new and empty.
- **Bytes** are those of the values in the source table (`DATALENGTH`): 84.4 for a narrow row and 561.5 for a wide one.
- **Seconds** run from the call of the writer to its return, with the commit. Each load has a process of its own, which first
  loads 200,000 rows three times into another table, so that .NET is done with compiling. Compiling and loading the
  extension are not in the time. S0-08 measured them. For bcp it is the whole run of the program, with its start.
- **Processor** adds up all threads. For SQL Server it is the whole server, so also what it did for others meanwhile.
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

## By hand: the timed loads

All five cases passed on the PC below: the 99 loads equal the source, and for none of the four loads did the extension take
more than 10% longer.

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
- `node scripts/machine-lock.mjs exclusive node prototypes/varia-system/run.mjs writer-speed --by-hand` takes the times. Set
  `VARIA_TEST_SQL_SERVER` and `VARIA_TEST_SQL_SCRATCH=1`. It works on Windows only, needs about 20 GB of the disk, starts only with 200 GB free, and took
  about half an hour on a quiet PC. bcp takes part if it is installed and the sign-in is that of Windows
- The runs go to `artifacts/varia-proofs/writer-speed/1/windows/runs.json`. If the PC was busy, the same command goes on from
  there. Delete that file to begin again

## Not tried

- A server on another computer, or TCP on this one. Over a network the pace may be set by something else
- A case in which the writer sets the pace, such as several loads at once. There its processor time would matter more
- An extension that can be removed from memory. This one was loaded to stay until its process ends, as in the process of one
  execution. .NET may run removable code more slowly
- Timed loads into a table with a constraint, a trigger or more indexes, or into one that already has rows
- A table lock, the recovery model FULL, and any other setting besides the rows per send
- Stop during a load. The writer passes the request on to the driver, but no test does it
- An identity column in the target. The design wants the load not to start until you choose. This writer does not look
- Rows from a real source. Here the values repeat after 100,000 rows, so more of them may stay close to the processor
- Types that the batches of S0-11 do not have, such as `int`, `float`, `date` and `varchar`

## What would change in the design

No decision changes. One sentence in [the fastest correct path](../../../docs/platform-proposal.md#the-fastest-correct-path)
says a little too much: "A batch is only a unit of sending." If the table has a trigger, it is more than that, because the
trigger fires once for each batch. The sentence could go on: "but a trigger on the table fires once for each batch, so by
default all rows go in one." That default is a suggestion, and the owner decides it.
