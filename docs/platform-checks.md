# Checking and comparing data

Part of the [platform proposal](platform-proposal.md). Status: my proposal, for stage 1b. Nothing is built. *Tested* means
plain SQL on one SQL Server 2025.

All three steps, Check table, Read failing rows and Compare, only read. Rows go where you wire them, and history keeps
counts.

## Check table

A list of rules:

```kdl
step orders-ok tool=sql.check id=s7c3m {
  after load on=success
  connection warehouse
  table "dbo.Orders"
  rows min=1000
  unique OrderId
  not-empty CustomerId
  allowed Status "New" "Paid" "Sent"
  range Price min=0
  exists CustomerId in="dbo.Customers" column=CustomerId
  fresh ModifiedAt within="6h" clock=utc on-fail=warn
  condition "Shipped after order" sql="ShippedAt >= OrderedAt"
}
```

- **All rules run, as one `SELECT`,** over every row, never a sample. A `where` line limits them.
- **Empty values** fail only `not-empty`. In `unique` they count as equal.
- **Text** follows the column's collation, so `'new '` passes for `'New'` (tested), unless you choose *exact*.
- **An empty table** passes every rule about rows. Without a `rows` rule, the step warns.
- **`fresh`** uses the database's clock, and a future date fails.

### When a rule fails

- **Fail** (the default): the step fails like any other, and a [Catch](platform-containers.md#when-something-fails) can
  handle it.
- **Warn:** the step succeeds, and the execution ends as *Succeeded, 1 warning*.
- **A check that could not run** is always an error.

**To keep bad data from readers,** put the load and the check in [one
transaction](platform-containers.md#one-transaction). A failed check then rolls the load back.

**To get the failing rows,** use **Read failing rows** in a Data Flow and pick the check step whose rules it uses. It
gives each row with the rule it broke. It reads the table again, so after a rollback they are gone. To keep them, check a
staging table first.

**The execution** shows the result of each rule, such as *Customer exists: 12 rows failed*.

**[Bad rows](platform-events.md#bad-rows) are something else.** A load sends them elsewhere one by one. A check sees the
whole table, so it also finds duplicates, missing parents and old data.

## Compare

A row step. Each side is a table, a query or incoming rows.

```kdl
dataflow find-differences id=d6k2v {
  step orders tool=rows.compare id=s4m8r {
    left {
      connection sales
      table "dbo.Orders"
    }
    right {
      connection warehouse
      table "dbo.Orders"
    }
    key OrderId
    ignore LoadedAt
    column Weight tolerance=0.001
    column ModifiedAt as="datetime2(3)"
  }
  stage fixes id=s2p6t {
    in rows from=orders.changes
  }
} // find-differences
```

| Output | Holds |
| --- | --- |
| **Only left**, **only right** | Rows whose key is missing on the other side |
| **Different** | Both rows, and the names of the columns that differ |
| **Changes** | What would make right equal to left, as [marked rows](platform-rows.md#marking-inserts-updates-and-deletes) |

Differences do not fail the step. An If can use the counts, and an [End step](platform-containers.md#when-something-fails)
in it can make the graph fail.

### What counts as equal

- **Columns** pair by name. Map or ignore any that is left over.
- **Null** equals null, but not empty text.
- **Text** is exact. You can ignore case, accents or spaces at the end.
- **Types that differ** are compared in a type that holds both. A `datetime` copied to `datetime2(3)` then differs from
  its source (tested). The step warns, and `as` names the type to compare in.
- **XML, spatial types and `sql_variant`** are left out, and the step says so.

### Without moving every row

**Both tables on one server:** one join in the database, which also compares the `DATALENGTH` of exact text. In 500,000
rows it found exactly the 12 planted differences.

**Anything else, in the first version:** both sides are read in full, and the worker compares them.

**Two SQL Servers, as the next step:** each side hashes its own rows.

1. Cut the key into parts of about 5,000 rows, open at both ends.
2. Each server returns a row count and a hash total per part.
3. For parts that differ, fetch each row's key and hash.
4. For rows that differ, fetch the values and compare them by your rules.

On one server, this skipped 90 of 100 parts and missed nothing.

- **The hash decides what to skip. The values decide what differs.** So a tolerance works, but tiny differences in most
  rows mean fetching most rows.
- **It is SHA-256, not `CHECKSUM`,** which can [miss
  changes](https://learn.microsoft.com/en-us/sql/t-sql/functions/checksum-transact-sql). It gave the `decimal(10,2)`
  values 1, 100 and -1 the same number (tested).
- **Each value is hashed with its length and a null mark.** Simply joined, `('ab','c')` equals `('a','bc')`, and null
  equals empty text (tested).
- **Equal totals mean equal rows,** except by forgery or a tiny chance.
- **It costs processor time.** On one core, reading 500,000 small rows took 0.07 seconds, and 0.6 with the hash. Rows
  that may be longer than 8,000 bytes need a slower method, which took 2.4 seconds.

Text keys can sort differently on two servers, so each round groups them by a hash and reads the whole table. Other
databases, files and incoming rows are read in full at first.

### Hard cases

- **No key, or one that repeats or can be empty.** Whole rows are compared and copies counted. Three on the left and two
  on the right give one *only left*. **Changes** is not available then, because a delete by key would remove every copy.
- **Tables that change meanwhile.** On one server, **one moment** reads both in one snapshot transaction, if the database
  allows it. Without it, a change made to both tables showed up in only one (tested).
- **Two servers never share a moment.** Compare only older rows, with a query on each side and a date that never changes,
  such as the order date. Do not filter on a modified date: a row changed only on the left then drops out there, looks
  like *only right*, and **changes** would delete it.
- **Too many differences.** The step fails at a limit you can change, 100,000 rows.

### Many tables

To compare two databases, put the Data Flow in a For each with **Keep going**, as when you [copy tables from a
list](platform-rows.md#copy-hundreds-of-tables-from-a-list). The list gives the table names and the key columns, from a
query on the system tables. The counts are results of each item, so one step after the loop can mail them all. A table
that exists on only one side is found by the query that makes the list, not by Compare.

### Making them equal

Wire **changes** through a Stage to a destination in *apply changes* mode. Without the Stage, Compare may still be reading
the table that the load wants to change, and the two block each other. This overwrites newer changes on the right. Put
both Data Flows in one [container that runs again from its start](platform-containers.md#retry-in-a-graph), so that a
retry compares again instead of applying old differences.

## How they are built

Both are extensions with [Choices, Describe, Check and Show](platform-extensions.md#forms-and-looks). Check table also
needs Button, for **Try now**. Compare uses the same column pairing rule as **Compare Results** in SQL
Workbench. Its engine works in memory, so tables need a new one.

Left out: scores, dashboards, suggested rules and comparing table definitions.
