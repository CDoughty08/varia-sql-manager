# Executions and retry

Part of the [platform proposal](platform-proposal.md). Status: settled are that graphs, Blueprints and Functions are all
callables, that a called graph runs inside the execution that calls it, that a retry is a new execution, that variables
last for one execution and its retries, and that a job runs one execution at a time. The detail is for discussion.

## One start, one execution

An **execution** is one start of a graph: one number, one history, one ending. Once it has ended it never runs again. Each
server counts its own executions. This page uses *execution* for the thing, as SSISDB does, and *run* only as a verb.

| What happens | Execution |
| --- | --- |
| A job, a person or the command line starts a graph | A new one |
| A job starts a Function | A new one with one step |
| A graph calls another graph, a Blueprint or a Function | The same one. The call is a step, with no number of its own |
| A graph uses [Start job](platform-events.md#start-a-job-from-a-graph) | The other job gets one of its own |

### Calling a graph

Calling a graph from a graph is a function call. Values go in, it runs, results come out, and the steps after it wait.

- **From outside it is one node,** like a [container](platform-containers.md#from-outside-one-node). It succeeds or
  fails as a whole, the caller can catch its error, and a retry picks up inside it.
- **Its history is nested** in the caller's. Open the step to see the steps inside.
- **Its variables are its own.** It sees only the parameters it was given.
- **It is built into the caller's bundle,** so the caller runs the version it was tested with.
- **It cannot call itself,** directly or in a circle. `rune check` says so. Use a loop, or a Function, which can.

## Retry

1. *Nightly* starts `load-orders`. It becomes execution 1234.
2. 1234 fails at 40% and an alert opens.
3. An operator finds the cause and fixes it.
4. They retry 1234. Rune starts execution 4321, with 1234 as its **parent**.
5. 4321 keeps what 1234 finished and does the rest. 1234 stays *Failed, retried by 4321*.

| Field | Points to |
| --- | --- |
| `parentExecutionId` | The execution this one retries |
| `replacesExecutionId` | The unfinished execution that was canceled when this one started |
| `previewExecutionId` | The [preview](platform-automation.md#preview-then-apply) that this one applies |
| `rerunOfExecutionId` | The succeeded execution [whose steps are run again](platform-operating.md#three-more-ways-to-recover) |

A retry finishes the old work, so it has a parent. A replacement is a new start in its own right, so it has none.

A retry **picks up where it stopped**, unless you choose **from the top**. From the top, 4321 has the same parent and
input values but keeps nothing else, like a [fresh start](#after-a-half-finished-load). The job's own automatic retries
can use either, but never switch. If one cannot pick up, it does not start, and the alert says why.

**What 4321 receives when it picks up:** the same input values, the results of finished steps and loop items, variables,
Stages and remembered answers. So if a step had worked out which rows to read, 4321 reads the same range. And if a kept
answer caused the failure, such as a count that led an If to an End step, 4321 fails too. Then retry from the top.
Passwords and connection settings are read fresh, but must lead to the same databases. A file that is read again must be
unchanged if anything that is kept came from it, or the retry can only run from the top. If the file that started 1234 has
been replaced, [its source fails](platform-files.md#text-files) there too. Changing an input value is not a retry. That is
an ordinary new execution, without anything 1234 finished.

**If the graph was fixed in between,** the retry screen offers both releases and shows how many finished steps each one
keeps. The deployed one is chosen if it fits. A finished step is kept, unless it was changed, or something it used was
changed or runs again:

- **New steps and unfinished work** run with the fix. If a new step writes something, such as emptying a staging table, or
  if a cleanup step undid a load and the fix changes what that load will write, the finished steps after it count as
  having used a changed step. Otherwise a new step would empty the table after its load. A Function that did not finish
  starts from its top, and uses its [remembered answers](platform-functions.md#function-or-graph).
- **A changed step that only read,** such as a query, a Data Flow that fills a Stage, or an If, runs again, and so does
  everything that used its answer and only read.
- **If a step or loop item that wrote or sent something** was changed or removed, or anything it used runs again, Rune
  lists it and you choose: keep what the old version wrote, or run from the top. Keeping it leaves out the new steps
  before it that write something, and keeps the old answers of the steps it used, so a later step still saves how far that
  load really got. If the fix cannot work with those old answers, run from the top.
- **Every changed setting counts,** also one that cannot alter the rows, such as the batch size. The list then names just
  that setting.
- **A parameter that is new in the fixed release** gets today's value of the environment, marked as new.
- **In a loop,** finished items are found by their key, and one whose value is different now, such as a batch with other
  rows, counts as changed. An item uses only its own value, so the rest of the list may change. If three of 200 tables
  failed, you can fix the loop and copy only those three. Without a key, the loop can only keep its old list or run from
  its start, and you choose.

An automatic retry never makes these choices. If one is needed, it stays on the old release.

**What a retry that picks up does:**

| In 1234 | In 4321 |
| --- | --- |
| Finished | Kept, apart from the cases below |
| Failed, stopped, rolled back or never started | Runs. A Data Flow starts over, but skips each destination that had committed |
| Unknown | [What you chose on the step](platform-recovery.md) decides first |

**Some work can happen a second time:**

- What a step had done before it failed, if nothing takes it back: SQL without a transaction, a program, a Script, an SSIS
  package, or a Function, apart from its calls marked **Remember**.
- Everything in an unfinished container that [runs again from its start](platform-containers.md#retry-in-a-graph) or
  [keeps one connection](platform-containers.md#keep-one-connection), and in a loop that you let run from its start after a
  fix.
- Steps that a [cleanup step undid](platform-containers.md#retry-in-a-graph), the cleanup step itself, and steps that [ran
  because something failed](platform-containers.md#retry-in-a-graph).
- [Bad rows kept from a failed load](platform-events.md#bad-rows).
- Steps marked *at least once*, such as a mail set to run again.

The retry screen lists all of these first, and so does the job's form when you turn on automatic retries.

- Rune knows each write by a random id in its own records. A retry takes it over, so 4321 knows what 1234 wrote. Whatever
  a retry repeats on purpose gets a new id, and so does a write that failed or was settled as *not loaded*. A write that
  is repeated because its result was lost keeps its id, so that a [web service can recognise
  it](platform-web.md#limits-and-failures). The visible number is never used for this, because a restored server could
  give the same number out again. You can map this *write id*, or the *attempt id* that is new for every try, to a column
  or a request header.
- The retry screen lists each load it will skip and when that load committed. On SQL Server, Rune [checks by
  itself](#was-the-target-restored) whether the target was restored since then, and asks a person only if it was or if
  Rune cannot tell. An automatic retry makes the same check, and waits for a person where it would have to ask. For any
  other target the screen always asks, and an automatic retry does not, so disable the job before you restore such a
  target. If loads are missing in the target, do not retry. [Set the saved value
  back](#keeping-a-value-between-executions) if it did not go back with the target, and start the job. Without such a
  value, load each window or file since the restore point again. If another execution has loaded the same table since, the
  screen says so.
- Another execution or loop item may have emptied and refilled the same staging table. So put emptying, loading and
  publishing it in one [container that runs again from its start](platform-containers.md#retry-in-a-graph). Without
  that, the retry screen warns you if something else has written to that table since. An automatic retry then does not
  start, and the alert says why.
- The database allows each execution one retry. If two people press the button, the second is taken to 4321. If 4321
  fails, you retry 4321.

The execution number stays the same when a step tries again by itself, another worker takes over, or a step waits for
days. Every retry gets a new one. The job's own automatic retry uses the deployed release if that fits.

**How long.** A retry needs the Stages, which are encrypted copies of your data. Each job sets how long to keep them after
the last execution in the chain fails or is stopped. The default is 24 hours, which suits a nightly load, and a job that
fails on Friday night may need longer. The failure alert and the execution both show until when. If the next start would
cancel the failed execution earlier, they show that time. Once the work has succeeded or can no longer be retried, the
Stages are deleted, unless you keep them. They also have a [size limit](platform-events.md#cleanup-and-size-limits). After
that time, you can still retry from the top. No second alert opens for it, because the cause and the repair are the same.

### Was the target restored?

A retry skips a load that has committed. That is wrong if the target has since gone back to a time before the load. So a
load into SQL Server reads this for the database that holds the target table, inside its own transaction and before it
asks for [permission to commit](platform-recovery.md#ask-before-committing):

```sql
SELECT recovery_fork_guid, last_log_backup_lsn
FROM sys.database_recovery_status WHERE database_id = DB_ID(@database);
```

The answer goes to the Varia Server together with the request, so it is there even if the reply to the commit is lost. The
names of the server and the database go along. Every login can read this, unless somebody took the permission `VIEW ANY
DATABASE` away from `public`. SQL Server gives the database a new `recovery_fork_guid` with every restore, also when a
backup is restored over the same database, and when the database goes back to a snapshot. Backups, taking the database
offline and back, and detaching and attaching its files do not change it (tested).

| Before a retry, Rune finds | Then |
| --- | --- |
| The same `recovery_fork_guid`, and a `last_log_backup_lsn` that is not lower | No question. The screen names the database: *No restore of Warehouse found since the load* |
| Another one, a lower number, another server, or a value that is missing or cannot be read | A person is asked. The screen shows what `msdb` says, if it can be read: when, from which backup, and up to what time |

- **Which database:** often it is the one of the connection. A three-part name or a synonym can lead to another one, so
  Rune follows it. Behind a linked server the value counts as one that cannot be read.
- **Procedures, views and SQL that is put together as it runs** can write to databases that Rune does not see. There it
  reads the value of the connection's database, and the screen adds *may also have written elsewhere, not checked*. An
  automatic retry goes on, so disable the job before you restore such another database.
- **Only `last_log_backup_lsn` is empty:** Rune leaves it out. It is always empty in the simple recovery model, for
  example.
- **Another `recovery_fork_guid` does not prove that the load is gone,** because a restore can reach past it. So the
  person looks in the target.
- **Azure SQL Database** restores into a new database, which people then rename. There Rune notes `physical_database_name`
  from `sys.databases` instead. A change of service level changes that too, so then Rune asks although nothing was restored.
- **What Rune cannot see:** old database files, a disk snapshot or an old image of the machine put back, and rows that
  somebody deleted. A lower `last_log_backup_lsn` shows the first three only sometimes. So disable the job before you put
  a target back in such a way.
- **A failover to a copy that was behind** should count as a restore, because Microsoft says that a forced failover starts
  [a new recovery
  fork](https://learn.microsoft.com/en-us/sql/database-engine/availability-groups/windows/failover-and-failover-modes-always-on-availability-groups).
  Until that is tested, check the target yourself after one.

Tested only on SQL Server 2025 on Windows. The rest comes from [Microsoft's
page](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-database-recovery-status-transact-sql),
which does not list SQL Server 2016, so that one needs a test first.

### A look at a known error

Each connector has a short list of common error numbers and what each one means, without any values. For some of them it
also has **one fixed check that only reads**. When a person opens the retry, Rune runs that check on a worker, with the
job's own connection, and shows the result and its time. It never runs by itself, and nobody can edit it.

The SQL Server errors 1105 and 1101 both mean that there was no room:

```text
 Filegroup FG_LOAD at 16:57 UTC: 0 MB free in 2 files
   load1   at its limit of 4 MB
   load2   may not grow
 Free on drive D:   212 GB
```

- **The files** can be read by any user of the database. On Azure SQL Database the limit of the whole database is shown
  too.
- **The disk** is exact only with `VIEW SERVER STATE`, or `VIEW SERVER PERFORMANCE STATE` from 2022. Without it, Rune
  shows the free room of the drive letter where SQL Server on Windows gives it. That can be wrong for a folder that is
  really another disk, so it says *Free on drive D:*. Otherwise it says *Free disk space: not readable with this
  connection*.
- **It shows the room now,** not at the time of the failure. Free room does not prove that the load fits. No free room
  does not prove that a retry fails, because a table without a clustered index can keep the pages of the failed load and
  use them again (tested). So the screen gives facts and promises nothing.

## Which button runs it again?

| You want to | Press |
| --- | --- |
| Finish an execution that failed | **Retry** on that execution |
| Load yesterday again, if the graph reads a [data window](platform-events.md#events) | **Run for past days** on the job |
| Handle the same file or message again | **Deliver again** on the event |
| Repeat some steps of an execution that succeeded | [**Run part of it again**](platform-operating.md#three-more-ways-to-recover) |
| Anything else | **Run now** on the job, and type the values |

If the graph saves how far it got, **Run now** reads only what is new. To read yesterday's rows again, first [set the
value back](#keeping-a-value-between-executions).

## After a half-finished load

1234 failed, or was stopped, after doing part of its work. What the next start does is a setting on the job:

| Setting | What happens | Suggested for |
| --- | --- | --- |
| **Cancel it and start fresh** | Execution 1240 starts on time, with nobody at work, unless a [result is unknown](#an-unknown-result-and-a-fresh-start). It runs every step from the top. 1234 becomes *Failed, canceled by 1240* and can no longer be retried | Schedules: full loads, and loads that [save how far they got](#keeping-a-value-between-executions) |
| **Leave it and start fresh** | The same, but 1234 can still be retried. Not for a load that saves how far it got, because the late retry would write older rows over newer ones | Separate work, such as one file or one data window each. If the same row can come again in a later one, let the merge skip rows that are newer in the target |
| **Wait for a person** | The job stays [busy](platform-events.md#one-at-a-time) and an alert says why, until someone retries or cancels 1234 | Work that someone must look at, such as a half-done rollout |

With the first setting, the next start also replaces an automatic retry that has not begun. With the other two, that
retry still happens. A next start that is still waiting for [other jobs](platform-events.md#jobs-that-need-other-jobs)
cancels nothing until it begins, so 1234 can be retried meanwhile. Loading a past day never affects the next start.

The alert stays open until a later execution succeeds, not counting one with other values typed by hand, so a load that
fails every night is not hidden by the next one starting. If 1234 had its own file or data window, or [repeated part of an
older execution](platform-operating.md#three-more-ways-to-recover), the alert stays open until that is done or a person
closes it.

**Fresh means fresh.** 1240 takes nothing from 1234: no finished steps, no Stages, no variables. First, 1234's work
stops and its cleanup lanes finish. Pieces without [permission to commit](platform-recovery.md) are closed and can never
commit. If a cleanup step fails, the alert says so and 1240 starts anyway.

### An unknown result and a fresh start

If 1234 had permission to commit and the result was lost, that commit may still arrive, on top of what 1240 writes. What
you chose on that step decides first:

- **Run it again,** or a check of your own that gives an answer: 1240 starts without a person. If Rune can see the old
  transaction, 1240 first waits until it is over. If it cannot, *not loaded* from a check counts as *cannot tell*, unless
  the check [blocks the old attempt](platform-recovery.md#proof-inside-the-target-is-yours-to-build). With *Run it again*,
  a late merge from 1234 may put older values over newer ones, after the saved value has moved past them, so nobody reads
  them again. Let the merge skip rows that are newer in the target. A late emptying of a staging table can remove what
  1240 has just loaded, so choose *Ask a person* for that step.
- **Ask a person,** or a check that cannot tell: a setting on the job decides. **Wait for a person** opens an alert and
  holds 1240. The form suggests this one, because doubled rows are harder to notice than a late
  load. **Start anyway** also opens an alert, and the form says what can go wrong: rows can double, or an old write can
  land on newer rows. If you choose neither, 1240 waits. Once a person has settled the result, 1234 carries on and 1240 goes
  after it, so 1234 can still save how far it got. If 1234 had failed or was stopped, 1240 starts then.

A lost reply to a mail or another notice holds nothing up. It only opens an alert. While 1240 waits, the next start from
the same event replaces it, unless you chose *Wait, every one*. Settling 1234 after 1240 has started changes only its
history.

### How to load is your design

What a fresh start does to rows that 1234 already wrote depends on the graph:

| The graph | After a fresh start |
| --- | --- |
| Empties staging, loads it, then swaps it in, like *FullLoad_Sales* | Right. Empty the live table and swap in [one transaction](platform-containers.md#one-transaction), so a failure between them cannot leave it empty |
| Loads changes through staging, then merges them | Right |
| Merges by key, replaces a window, or publishes all at once | Right |
| Adds rows, and saves how far it got in the same transaction | Right |
| Adds rows to a table, or files to a folder, that it keeps | What 1234 wrote is still there, and is added again |

For the last kind, the designer and the job page say so, and you decide: accept it, load another way, or remove the rows
in the graph's first step.

## Keeping a value between executions

A variable lasts for one execution, and its retries pick it up. The next execution starts without it. If a load must
know how far the last one got, the graph reads that value with a step at the start and saves it with a step after the
load, like any other data.

For example, *Order history* adds every changed order to a table. You have made a second small table beside it,
`etl.LoadedTo`, with one row per load. Its `Version` is `binary(8)`, because SQL Server refuses to update a
`rowversion` column:

| Step | Connection | What it does |
| --- | --- | --- |
| **1. Where did we stop?** | Warehouse | `SELECT Version FROM etl.LoadedTo WHERE Name = 'orders'` gives `low` |
| **2. How far can we go?** | Source | `SELECT MIN_ACTIVE_ROWVERSION()` gives `high` |
| **3. Sequence, [one transaction](platform-containers.md#one-transaction)** | Warehouse | Holds the next two |
| **3a. Data Flow** | Both | Reads orders `WHERE Version >= @low AND Version < @high` and adds them to `dbo.OrderHistory` |
| **3b. Save it** | Warehouse | The statement below |

```sql
UPDATE etl.LoadedTo SET Version = @high WHERE Name = 'orders' AND Version = @low;
IF @@ROWCOUNT <> 1 THROW 50001, 'Another load has already moved this value.', 1;
```

The rows and the value commit together or not at all, so they can never disagree. If that is not possible, for example
because the rows go to a file, save the value with a step of its own after the load. Compare the two:

| What goes wrong | Saved in the same transaction | Saved by a step of its own |
| --- | --- | --- |
| The load fails | The value stays, and the next execution reads the same rows | The same, because the save step does not run |
| The load commits, but saving fails | Cannot happen | The next execution reads those rows again. Merge by key, or they double |
| The answer to the commit is lost | Unknown. Your own check is easy: if the value is `high`, the load arrived | Unknown, and the save step waits, because nothing follows an Unknown result |

- **Mark the step that saves** with `saves-progress #true`. Varia lists these steps on one page, and warns before someone
  skips such a step or marks it as done.
- **Save after the load, in the same container.** Otherwise the save can run although the load did not, and those rows are
  skipped. This can happen in these ways:
  - A Catch hides the failed load, and the save follows that Catch's container.
  - A Catch hides the failed Data Flow that fills the load's Stage. The load then counts as *not chosen*, and a save that
    also follows another step still runs. If this happens to one item of a loop, the load runs with the rows of the
    others, and the save skips the rest.
  - A failure or either-way wire leads from the load to the save, also through a step between them, such as a log.
  - You switched off the load. Switch off the save too.
- **`Version = @low` guards against a second load of the same rows,** such as an old commit that arrives late. Whichever
  comes second finds the value moved and rolls back. A repeat of a save that had already worked fails with the same message.
  Then nothing is wrong, and you retry from the top. Stage 1 must test this on a real SQL Server.
- **Use one row for each separate load.** Two jobs that run one graph for Norway and Sweden need two rows, so put the
  country in `Name`. A loop over tables needs a row for each table. A loop over parts of one load saves once, after the
  whole loop, so a fresh start repeats parts that had already committed. Each part must therefore be safe to repeat.
- **You choose where to start.** Put in zero to load everything, or today's `MIN_ACTIVE_ROWVERSION()` to load only what
  changes from now on.
- **To load older rows again, set the value back.** You need this after widening a filter, or nobody ever reads the
  older rows it now lets in. A restored target needs nothing if the value is in the same database, because both went
  back.
- **A rollback does not touch the value.** If the newer release skipped rows, or saved under another name, set the value
  yourself before the next start.
- **The highest key in the target is not a safe value,** because a source can commit a lower key after a higher one.

**Later: a small place on the Varia Server.** For people who cannot create a table, two visible steps could load and save
a value there. The server and your database cannot commit together, so it behaves like *saved by a step of its own* above.

### Finding what has changed

- **A plain date column is a trap.** A row stamped 10:00 that commits at 10:06 is missed by a load that read up to 10:05.
  Read again a little further back each time, such as ten minutes, and merge by key. Take the upper limit from the
  source's own clock, not the worker's. If the column holds local time, go back more than an hour. Otherwise changes made
  in the hour that comes twice in autumn are missed. A [data window](platform-events.md#events) over such a column misses
  late rows too, so start the job well after the window ends. Rows with an empty date are never read.
- **`rowversion` avoids this** if the upper limit comes from
  [`MIN_ACTIVE_ROWVERSION()`](https://learn.microsoft.com/en-us/sql/t-sql/functions/min-active-rowversion-transact-sql),
  which stops before the oldest transaction that is still open.
- **Neither shows deleted rows,** so they stay in the target. [Change tracking and
  CDC](platform-rows.md#reading-changes-from-sql-server) do, where they are switched on.
- **A restored source may be behind your value.** If `low` is above `high`, let the graph stop. But once new changes have
  passed your value, it looks valid again, and the changes below it are never read. So after a restore of the source, set
  the value back to one from before the backup, or load everything again.
