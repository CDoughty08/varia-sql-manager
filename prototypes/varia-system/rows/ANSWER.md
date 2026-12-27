# Carry extra columns through one compiled step

## Question

Can one compiled row step take tables with columns that it does not know, and do those columns come out untouched and with
their types? This is the point *Extra columns* of [the gate of stage
0](../../../docs/platform-proposal.md#the-gate-of-stage-0). The rules come from [Schemas](../../../docs/platform-rows.md#schemas)
and [In C#](../../../docs/platform-rows.md#in-c).

## Answer

**Keep.** One Derive step used two columns and added one. It was compiled once, before the two tables existed. Then it ran on
both, which have 8 and 11 extra columns with other names, types and order.

- **The compiled file stayed the same.** Its hash, the files beside it and their times did not change, and nothing but
  parts of .NET itself was loaded meanwhile.
- **Every value came out bit for bit, with the same type:** `decimal(38,10)`, `datetime2(7)`, `datetimeoffset`, text of 4
  million characters, 3 MB of binary, `bit`, `bigint`, and nulls in each. A column with only nulls and a table without rows
  kept their types too.
- **The step sees only what it asked for.** It is told how many extra columns there are. Code that names one of them, or
  looks for a list, does not compile. The compiler's error gives the place in the expression.
- **`row.Extra` works by name and by type, and can write too,** as in the example of the design. A step that writes gets a
  copy of that column, so the source and other steps keep the old one.
- **A wrong type or a missing column in fixed text is an error before the first row.** It is found when the compiled step
  meets the columns of a source, which needs no row.
- **An added column wins over an extra one of the same name,** ignoring case, with one warning for each source.

Three things for those who build on this:

- **Passing on is free because nothing is copied.** Batches hold rows by column, and a column never changes once it is made,
  so the step hands on the same object. This is what Derive needs. A step that drops or reorders rows must copy, and was not
  tried.
- **Fixed text is found in the compiled code, not in the source.** That takes no second compiler, and finds constants and
  calls inside lambdas too, with and without optimization. A call in a class outside the step is not found. There, and for a
  name that is worked out, the error comes at the row that asks.
- **Wide numbers begin at 29 digits.** .NET's `decimal` holds every number of 28 digits, but not every one of 29. So a
  `decimal(38,10)` is never a `decimal` in C#, and `Get<decimal>` on it is an error, even if all its values are small. Our own
  type can be carried, compared, also with an ordinary number, and printed.

## Numbers

They decide nothing. Time per row for the step, in batches of 10,000 rows. 15 rounds of 2 million rows each, after five
rounds that did not count. The first value is the middle one, the second the worst.

| Extra columns | None asked for | One read by its name |
| --- | --- | --- |
| 0 | 9.6 ns, 10.1 ns | |
| 10 | 9.4 ns, 16.1 ns | 43.2 ns, 52.7 ns |
| 40 | 9.6 ns, 12.2 ns | 44.9 ns, 53.0 ns |

So the number of extra columns does not matter. Reading one by name looks the name up for every row, and also adds the value
to the total, which together took about 34 ns. The multiplication alone, over two plain lists, took 6.5 ns. The workflow
measures again in each run, on all three systems, and writes it in its log.

## Machine and versions

- Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300, .NET 11.0.0. Other programs were running
- The cases also run in the workflow, on GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`
- No package besides those of [the extensions proof](../extensions/ANSWER.md), whose compile program and loader made the file

## Run it again

`node prototypes/varia-system/run.mjs rows`. It needs the .NET 11 SDK. [README.md](README.md) says how to use the code from
another proof.

## Not tried

- Reading from or writing to a database. The tables are made up
- Any step besides Derive, several steps in one loop, and a Blueprint around them
- Strict and programmatic schemas, and optional columns
- A used column whose type changed within its kind, such as `int` to `bigint`. Here `decimal(10,2)` was taken for
  `decimal(18,4)`, because C# has one type for both, but no value was checked against the old type
- Other types, such as `int`, `float`, `date`, `uniqueidentifier`, `varchar` and `xml`
- Arithmetic with wide numbers
- Code that wants to get around the limit, for example with reflection. The design says that this stops mistakes, not theft

## What would change in the design

Nothing has to change. The pages leave these open, and the proof had to pick something:

- **A missing column in `row.Extra.Get` with fixed text** stops before the first row, like a used column that is gone. [In
  C#](../../../docs/platform-rows.md#in-c) says so only for the wrong type.
- **`Get<decimal>` on an empty value** is an error at that row. `Get<decimal?>` gives null.
- **Two source columns whose names differ only in case** are refused. A database that tells such names apart can have them.
- **A result with more decimals than its declared column** is an error at that row, and never rounded. The author writes the
  rounding.
- **An extra column that lost its name to an added one** cannot be read through `row.Extra` either.
