# Moving rows

Part of the [platform proposal](platform-proposal.md). Status: settled are that a schema can be strict, lax or
programmatic, that a tool can create tables, and that the design leaves room now for running row work inside the database.
The rest is my proposal. Nothing is built, and names in the examples may change.

## Schemas

SSIS fixes every column when you design the package. In Rune you choose, on each source, destination and
[Blueprint](platform-proposal.md#blueprints) input:

| | Strict | Lax (suggested default) | Programmatic |
| --- | --- | --- | --- |
| **Columns are known** | When you build | The ones you use, when you build. The rest, when it runs | When it runs |
| **A new column** | Stops | Goes along as an *extra column* | Is in the list your code sees |
| **A column you use is gone** | Stops | Stops, unless you marked it optional | Stops if your code asks for it |
| **Another column is gone** | Stops | Carries on | Is not in the list |
| **A type changed** | Stops | Same kind, such as `int` to `bigint`: carries on, and checks each value. Another kind, such as number to text: stops | Your code decides |

You *use* a column if your graph names it, or if a destination had a place for it when you built. *Stops* means before the
first row is read or written. In lax, a value that no longer fits the type in your graph, or is
unexpectedly empty, is a [bad row](platform-events.md#bad-rows).

I suggest lax because a new column nobody uses should not stop a load at night, and your C# still gets the types it was
compiled with. Rune warns about such a column once. One click then writes into the graph that it is known and not used.

**If a column was renamed,** Rune may suggest the new one by its type and place. It compares values only if rows were
read.

**When it runs.** Rune reads the columns once, when the Data Flow starts, and saves the list with the execution. A retry
reads them again, unless a destination of that Data Flow had already committed. Then it uses that list. If a column on it
is gone or has another type by then, the retry can only run from the top. JSON and XML have no list of columns to read
first, so [they differ a little](platform-web.md#from-nested-to-rows).

**Through the steps.** Extra columns pass through filter, derive, lookup, sort and split. A join passes on those of its
first input. A union passes them on if you tick it, matched by name and empty where an input lacks one. An aggregate
drops them. If a new source column has the name of one your graph adds, yours wins, with a warning. Inside a Blueprint
they stay unseen, unless its input is programmatic.

**At a destination.** Columns are matched by name unless you map them. You choose what happens to an extra column with
no place in the table: leave it out with a warning (suggested), stop, or add it to the table. A file gets extra columns
only if you tick it.

### In C#

```csharp
decimal net = row.Quantity * row.UnitPrice;      // named columns: checked by the compiler
decimal? discount = row.Discount;                // marked optional: null if the source has no such column

foreach (var column in row.Extra.Of<string>())   // the rest: found by type or by name
    column.Value = column.Value?.Trim();
```

`row.Extra.Get<decimal>("Discount")` also works. The wrong type is an error, never a silent conversion, and Rune finds
it before the first row if the name is fixed text.

### Programmatic

A step or C# decides the columns and the mapping while the graph runs. The mapping is a typed value, from a query on
your own mapping table or from a method:

```csharp
public static IEnumerable<ColumnMap> Map(Columns source, Columns target)
{
    foreach (var column in source)
        if (column.Name != "InternalNote" && target.Find(column.Name) is { } match)
            yield return column.To(match);
}
```

It runs once, before the first row. Rune checks that every required column is filled, none twice, and that types fit.
The execution shows the mapping.

### Copy hundreds of tables from a list

The list is a typed variable, and each Data Flow reads its columns when it runs:

```kdl
graph copy-tables id=c5t8wn {
  var tables type="list<TableToCopy>"

  step list tool=sql.query id=s2k4p {
    connection warehouse
    query file="./tables-to-copy.sql"
    into tables
  }
  for-each table in=tables key="table.Target" id=l7r3x {
    at-once 8
    keep-going #true
    after list on=success
    step create tool=sql.create-table id=s9v1c {
      connection warehouse
      target from="table.Target"
      columns {
        connection sales
        table from="table.Source"
      }
      if-exists keep
    }
    dataflow copy id=d4h6m {
      after create on=success
      if-unknown run-again
      step read tool=sql.read id=s8n2q {
        connection sales
        table from="table.Source"
        schema programmatic
      }
      step write tool=sql.write id=s3b7f {
        in rows from=read.rows
        connection warehouse
        target from="table.Target"
        schema programmatic map="TableRules.Map"
        mode replace
      }
    } // copy
  } // table
}
```

If three of 200 tables fail, the others are still copied, and a retry copies those three. Varia ships this graph
as a sample.

## Create a table

**New table** on a destination drafts a `CREATE TABLE` from the incoming columns. You edit it, then run it or save it as
a file. The **Create table**
step does the same while a graph runs, as above, and the execution keeps the SQL. If the table exists, the step
keeps it, stops, or creates it again, as you choose.

- **Types** come from a list per pair of databases, which you can override. The draft marks every loss. For example,
  `datetime2(7)` loses a digit in PostgreSQL, which keeps [at most
  six](https://www.postgresql.org/docs/current/datatype-datetime.html).
- **Lengths and nulls** come from the source. For a text file, they come from
  [reading the whole file](platform-files.md#text-files). The draft marks the lengths as guesses and allows nulls.
- **Keys** are copied when the source is a table. For a query or file you pick them. Identity and computed columns
  become ordinary columns.

## The everyday row steps

| Step | What it does | Better than SSIS |
| --- | --- | --- |
| **Lookup** | Adds columns from a table, held in memory or asked per batch. No match: stop, send to its own output, or leave empty | Several matches are an error, unless you say which to take. SSIS [takes the first](https://learn.microsoft.com/en-us/sql/integration-services/data-flow/transformations/lookup-transformation), with a warning at most |
| **Join** | Inner, left, full, or only rows with or without a match | Inputs need no sorting. Merge Join [needs both sorted](https://learn.microsoft.com/en-us/sql/integration-services/data-flow/transformations/merge-join-transformation) |
| **Union** | Adds inputs together, by column name | Type conflicts show while you design |
| **Sort** | Orders rows, only where you need it | Has an error output, which [SSIS Sort lacks](https://learn.microsoft.com/en-us/sql/integration-services/data-flow/transformations/sort-transformation) |
| **Aggregate** | Sum, count, average, smallest, largest, count distinct, join text | Takes your own Function, with a merge rule |
| **Split** | One output per condition | A row can go to the first match or to every match. SSIS has [only the first](https://learn.microsoft.com/en-us/sql/integration-services/data-flow/transformations/conditional-split-transformation) |
| **Filter** | Keeps the rows that match a condition, in C# | You need no Split with an output that [leads nowhere](platform-proposal.md#the-canvas) |
| **Derive** | Adds or replaces columns, in C# | The same language as everywhere else, with IntelliSense |
| **Flatten** | Turns JSON or XML text in a column [into rows](platform-web.md#from-nested-to-rows) | Each list gets its own output |
| **Distinct** | One row per key | You say which row to keep, such as the newest. Two that are equally new are an error, unless you accept either |

Pivot and unpivot come later. Every step has the same error output, with the row, the column and the reason.

- **Memory.** Filter, derive, split and union hold one batch at a time. The others have a memory limit, 1 GB per step at
  first, and so have all but the first of several destinations that [commit together](platform-proposal.md#the-canvas).
  Above it they *spill* to the worker's disk, encrypted, up to a second limit, 20 GB at first, where the step fails. The
  step shows how much it spilled.
- **Nulls.** An empty key matches nothing in a join or lookup, as in SQL, unless you tick it. Distinct and group by
  treat empty values as one group. Sums skip them. Expressions follow C#.
- **Text.** Each step that compares text shows how: *exact* (the default), *ignore case*, or *ignore case and accents*,
  with a tick for spaces at the end. If the column ignores case in its database, the step warns you. In SSIS the answer
  [depends on the cache
  mode](https://learn.microsoft.com/en-us/sql/integration-services/data-flow/transformations/lookup-transformation).

## How a destination writes

| Mode | What it does |
| --- | --- |
| **Add** (the default) | Inserts the rows. Running it again adds them again |
| **Merge** | Updates the row with the same key and inserts the rest. It deletes nothing. Two incoming rows with the same key stop the load, even in different batches, unless you put a Distinct first |
| **Replace** | Empties the table and loads it, in one transaction. If the load fails, the old rows are still there |
| **Apply changes** | Does what the [mark on each row](#marking-inserts-updates-and-deletes) says |

- **Replace in SQL Server** uses `TRUNCATE TABLE`. That runs no delete triggers, so a total kept by triggers goes wrong
  (tested), and the step warns if the table has one. `TRUNCATE` needs the `ALTER` right, and [SQL Server refuses
  it](https://learn.microsoft.com/en-us/sql/t-sql/statements/truncate-table-transact-sql) on a table that a foreign key
  of another table points to. There, and for a temporal table, you
  choose `DELETE` on the step, which is slower. Rune never switches by itself. The `DELETE` fails if rows of the other table
  still point to these. But with `ON DELETE CASCADE` it deletes those rows too, without an error (tested), and with `SET
  NULL` or `SET DEFAULT` it changes them. So the step names such tables, and does not start until you accept that on it.
- **Destinations that [commit together](platform-proposal.md#the-canvas)** are all emptied before the first is loaded, the
  last listed first, so order lines go before their headers. Deletes in *apply changes* use that order too, after the
  other rows. In SQL Server, a single destination does both in one statement, so a new row can take over a unique value,
  such as an email address, from a deleted one (tested). Several that commit together cannot do that, and the unique index
  stops the load. Give such a table a Data Flow of its own.
- **An empty value in a key** makes the row a [bad row](platform-events.md#bad-rows) in *merge* and *apply changes*,
  unless you tick *empty equals empty*. In plain SQL it would match nothing, and each run would add that row again (tested).
- **Keys are compared as the target stores them.** *Merge* and *apply changes* first turn each incoming key into the type
  of the target column, and then match it and look for repeated keys. Otherwise a key with a finer time than the column
  never matches, and each run adds the row again (tested).
- **A character that a `varchar` column cannot hold** makes the row a bad row, in every mode. SQL Server would store `?` or
  a similar letter without an error (tested).
- **Numbers and times with more decimals than the column,** keys included, are turned into its type as an `INSERT` would do
  it, in every mode. `SqlBulkCopy` by itself cuts a time off where `INSERT` rounds it, so a merge after a first bulk copy
  added 500 of 1,000 rows again (tested).
- **Readers wait** from the `TRUNCATE` until the load has committed. For a long load, fill a staging table and [swap it
  in](platform-executions.md#how-to-load-is-your-design).
- **Rows that the login cannot see,** because of row level security or the `WHERE` of a view, count as missing. A merge
  adds them again unless a unique index refuses, and a `DELETE` leaves them (tested).
- **To replace one day or month,** [delete it and load it in one
  transaction](platform-containers.md#loops-for-big-and-wide-work). A link on the destination draws that Sequence for you.

## Marking inserts, updates and deletes

Each row can carry a **change mark**: *insert*, *update*, *delete*, or *put* (insert or update, when the source does not
say). It sits beside the columns, so it never clashes with a name, and C# reads it as `row.Change`. Ordinary rows have
none.

- **Set change mark** makes one from your own column, such as `Op = 'D'`. **Read change mark** turns it into a column.
- A value can also be *not sent*, which is not the same as empty. The destination leaves that column alone. If your C#
  reads such a value, the row is a [bad row](platform-events.md#bad-rows), because anything worked out from it would be
  wrong. `row.IsSent("Price")` lets your code check first.
- **A delete often has only its key,** so Derive, Lookup, the first
  input of a Join, and Functions pass it on untouched, unless you ask to see it.
- Aggregate, and the second input of a join, refuse marked rows until you read the mark. Otherwise a deleted order would
  count in the total.
- **Filter and Split can lose a change.** A delete from change tracking has only its key, so a condition on another column
  cannot judge it. Filter therefore lets every delete through, and Split sends it to every output, unless the condition
  reads only `row.Change`. You can turn this off on the step. Deleting a row that is not there does no harm. An updated
  row that no longer matches is dropped, and its old version stays in the target. Both steps warn about that.

A destination in **apply changes** mode has a key, and settings for deletes: delete the row, set a column such as
`DeletedAt`, ignore, or stop. If that key comes back, the step empties the column again. Deleting a row that is not there
is counted, not an error. Updating one that is not there inserts it, or stops. Two deletes with the same key count as one.
Any other two rows with the same key, as the target compares it, stop the load, unless you put a Distinct first that keeps
the newest. Let it sort by the position column that **Read changes** gives, which is exact within one transaction too, and
not by a modified date. A deleted row has its old date or none, so the update before it could win and the row would stay.
Rune looks for repeated keys itself, because `MERGE` in SQL Server lets two
new rows with one key both go in (tested). A destination that only adds rows refuses
marked rows.

## Reading changes from SQL Server

SQL Server has two ways. Your DBA, or a step in your graph, switches one on.

| | Change tracking | Change data capture (CDC) |
| --- | --- | --- |
| **Gives** | [The key and the kind of change](https://learn.microsoft.com/en-us/sql/relational-databases/track-changes/about-change-tracking-sql-server). The step joins to the table for today's values | Every change with its values, [old ones too](https://learn.microsoft.com/en-us/sql/relational-databases/system-functions/cdc-fn-cdc-get-all-changes-capture-instance-transact-sql), or [one final row per key](https://learn.microsoft.com/en-us/sql/relational-databases/system-functions/cdc-fn-cdc-get-net-changes-capture-instance-transact-sql), which the form suggests. For *every change* it offers a Distinct |
| **Needs** | A primary key | [SQL Server Agent](https://learn.microsoft.com/en-us/sql/relational-databases/track-changes/about-change-data-capture-sql-server). One row per key needs a primary key or unique index |
| **Position** | A version number | A log position (LSN). Each row also has a position column that includes its order inside the transaction |
| **Keeps changes for** | The time your DBA sets | Three days by default |
| **A new column** | Appears, because the table is read | Is ignored until your DBA makes a second capture of the table. The step says so |

### First everything, then only changes

Variables last for one execution, so your graph loads and saves the position itself. A template has these steps:

1. **Load the position** from a table of yours into a variable. If there is none, do step 2. Otherwise go to step 3.
2. **First copy.** Read the source's current position *before* copying. Replace the whole target with the copy, then
   save that position. A copy that only adds rows would double them if the execution stops before the save.
3. **Changes.** Read the current position as the upper end, then the changes after the saved position, up to and including
   it. In one transaction, apply them by key and save the upper end, with a [check that the saved position has not
   moved](platform-executions.md#keeping-a-value-between-executions).

Nothing falls in a gap, because a change committed before the noted position is in the copy, and a later one is in the
first read of changes. A change made during the copy may arrive twice, which does no harm when applied by key. Do not
copy with `NOLOCK`: it can read rows that are later rolled back, and no change will ever remove them. If the database
allows it, tick *one moment* on the source, which reads in a snapshot. Otherwise a read can miss a row, or give it twice,
while others change it, and without a unique key in the target both copies stay (tested). For many tables,
put the steps in a For each with one saved position per table. A retry gets its variables back, so it uses the same
range.

The **Read changes** step also checks these:

- **The position is too old.** The changes are gone, so it stops, or your graph starts a new copy. In change tracking,
  `TRUNCATE TABLE` [has the same
  effect](https://learn.microsoft.com/en-us/sql/relational-databases/track-changes/manage-change-tracking-sql-server),
  and so has dropping the table and making it again. If nothing tracked had changed since your position, that position then
  equals the oldest valid one and looks fine (tested). So the step treats an equal position as too old too. If nothing
  changes in the database, that can mean a copy you did not need.
- **Cleanup during the read.** Microsoft [recommends snapshot
  isolation](https://learn.microsoft.com/en-us/sql/relational-databases/track-changes/work-with-change-tracking-sql-server)
  for change tracking. Where the database does not allow it, the step checks the position again after reading.
- **Computed columns in CDC** are always null (tested). So the step leaves them out and names them. Work them out in a
  Derive, or the target keeps old values.
- **Insert or update in change tracking.** A row that was added, and then changed after your upper end, arrives in the next
  read as an *update*, although you never got it (tested). So the step marks both kinds as *put*.
- **Nothing new in CDC.** SQL Server gives [a misleading
  error](https://learn.microsoft.com/en-us/sql/relational-databases/track-changes/work-with-change-data-sql-server) for
  a range outside what it holds. The step checks first and returns no rows.

After the source was restored from a backup, copy again. A saved version can look valid and still be wrong.

## Running row work inside the database

A filter, a join and a total between two tables on one server are usually faster as one statement than as rows sent to a
worker and back. The first version does little of this but leaves room.

### The seam

1. **A step says what it means.** Beside its code, a row step can give a description built from a short public list:
   filter, compute, join, total, distinct, sort, write. An expression is kept as a typed tree beside the compiled C#. A
   step without a description, such as a Script, always runs on the worker.
2. **A connector says what it can do.** Rune hands it the description, with types and text rules. It answers with SQL
   for the steps it can take, and a reason for each it cannot.
3. **Rune joins neighbours.** It starts at a source and goes on until a step that must stay on the worker, has a
   connected error output, or feeds two steps. That part becomes one `SELECT`. If it reaches a destination on the same
   server, it becomes one `INSERT ... SELECT` or merge, with the same [permission to
   commit](platform-recovery.md#ask-before-committing).

### The same answer

The worker's answer is the right one. A connector may say *same* only for a combination of operation, type, text rule
and server version that passes the public comparison tests. These differ today:

| | C# | SQL Server | So the SQL must |
| --- | --- | --- | --- |
| Empty equals empty | True | Not true | Test for null as well |
| `"abc" == "ABC "` | False | Can be true. The column's collation decides about case, and [spaces at the end are ignored](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/string-comparison-assignment) | Compare with a binary collation, and `DATALENGTH` too, because `LEN` ignores spaces at the end (tested) |
| Round 2.5 | [2](https://learn.microsoft.com/en-us/dotnet/api/system.math.round) | [3](https://learn.microsoft.com/en-us/sql/t-sql/functions/round-transact-sql) | Move only if you wrote *away from zero* |
| `int` too large | [Wraps round](https://learn.microsoft.com/en-us/dotnet/csharp/language-reference/statements/checked-and-unchecked) | Error (tested) | Nothing, if Rune compiles expressions as `checked`, which I suggest |

Totals of `float`, today's date, and text made from numbers or dates stay on the worker.

### What you see and choose

A Data Flow has one setting, **Run where**:

- **On the worker** (suggested default). If some steps could move, the canvas says so and shows the SQL.
- **In the database.** You pin the steps you choose. If something is no longer on the tested list, such as after a
  collation change, the execution stops before the first row. You can accept a named difference, such as *text compared
  by the database's rules*, and the graph file records it.

An outline shows the steps that run as one, with their SQL and with row counts only at its edges. Moving work changes
locks and load on your server, so I would not do it unasked.

### Needed in the first version

- Descriptions for the built-in row steps.
- The question to the connector, even if it mostly answers *no*. Choosing columns and a plain copy inside one server
  already use it.
- Text, null, rounding and overflow rules written on each step.
- A record of where each step ran. Its row count may say *not counted*.
- The comparison tests for a plain copy, with awkward values: nulls, spaces at the end, accents, the largest numbers.

The typed tree and the tests for row steps come with the first connector that takes over a step. The tree is made from the
C# that every bundle keeps. After that come joins, totals, and work in the target through a staging table you name, one
connector at a time.
