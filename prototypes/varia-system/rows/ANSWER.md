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
  meets the columns of a source, which needs no row. Fixed text is what C# calls a constant.
- **An added column wins over an extra one of the same name,** ignoring case, with one warning for each source.

Six things for those who build on this:

- **Passing on is free because nothing is copied.** Batches hold rows by column, and a column never changes once it is made,
  so the step hands on the same object. This is what Derive needs. A step that drops or reorders rows must copy, and was not
  tried.
- **Fixed text is found in the compiled code, not in the source.** That takes no second compiler, and works with and without
  optimization. The search follows the calls of the step into lambdas, generic helpers and other classes. A helper such as
  `T? Ask<T>() => row.Extra.Get<T>("Weight")` is checked for each type it is called with. All code of the step is checked,
  also a branch that never runs.
- **A name that is not a constant is an error only at the row that asks.** That includes a choice between two fixed names, as
  in `Get<string>(old ? "A" : "B")`, and a variable, as in `var name = "A"`.
- **`Get` without its name is refused before the first row,** because nobody can see which name it will get:
  `names.Select(row.Extra.Get<string>)`, or `Get` in an expression tree. `names.Select(name => row.Extra.Get<string>(name))`
  is taken, and its names count as worked out. Generic code that calls itself with a larger type each time is refused too.
- **Wide numbers begin at 29 digits.** .NET's `decimal` holds every number of 28 digits, but not every one of 29. So a
  `decimal(38,10)` is never a `decimal` in C#, and `Get<decimal>` on it is an error, even if all its values are small. Our own
  type can be carried, compared, also with an ordinary number, and printed.
- **A used number that grows past 28 digits stops the step** before the first row. A step made for `decimal(18,4)` takes a
  source with `decimal(28,4)` and refuses `decimal(29,4)`. The design says that lax [carries on within the same
  kind](../../../docs/platform-rows.md#schemas) and checks each value. For that, someone has to turn each wide value into a
  `decimal` before the step, or stop at one that does not fit. This proof has no such part.
  The other way round stops too: a step made for `decimal(38,10)` refuses `decimal(18,4)`, although every value fits. So
  declaring the widest type does not make one step serve all tables.
- **Other changes within a kind are taken without a look at the values.** A step made for `nvarchar(3)` or `datetime2(0)` takes
  `nvarchar(max)` or `datetime2(7)`, with no error and no warning for a value that is longer or finer.

## Numbers

They decide nothing. Time per row for the step, in batches of 10,000 rows. 15 rounds of 2 million rows each, after five
rounds that did not count. The first value is the middle one, the second the worst.

| Extra columns | None asked for | One read by its name | All text columns read | All text columns trimmed |
| --- | --- | --- | --- | --- |
| 0 | 9.2 ns, 14.0 ns | | 49.5 ns, 59.5 ns | 46.4 ns, 63.1 ns |
| 10, 2 of them text | 9.6 ns, 10.5 ns | 43.6 ns, 53.6 ns | 100.0 ns, 120.6 ns | 109.4 ns, 147.9 ns |
| 40, 8 of them text | 9.6 ns, 12.6 ns | 47.0 ns, 53.6 ns | 232.3 ns, 337.0 ns | 331.1 ns, 420.8 ns |

So the number of extra columns does not matter to a step that asks for none, and hardly to one that asks by name. It does
matter to `row.Extra.Of<string>()`, the loop of the design, which goes through all extra columns again for every row.
Reading one by name looks the name up for every row, and also adds the value to the total, which together took 34 to 37 ns.
The multiplication alone, over two plain lists, took 5.1 ns. The workflow measures again in each run, on all three systems,
and writes it in its log.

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
- A Derive that replaces a column. The design has it, but here a name that is both used and added is refused
- Used or added columns whose names C# cannot take, such as `Order No`, or that have other letters than a to z, such as
  `Straße`. The step refuses them, and a few names that its own code needs, such as `Extra`. As extra columns they pass
- A used column that changed from `int` to `bigint`, or a check of its values against the type in the graph
- Other types, such as `int`, `float`, `date`, `uniqueidentifier`, `varchar` and `xml`
- Arithmetic with wide numbers
- A helper in another extension. The search follows calls there in the same way, but only helpers in the same compiled file
  were tried. Calls through reflection or `dynamic` are not looked at
- Code that wants to get around the limit, for example with reflection. The design says that this stops mistakes, not theft

## What would change in the design

Nothing has to change for extra columns. One sentence promises more than this proof does, so stage 1a builds the rest or the
page says less: **lax carries on within the same kind, and checks each value,** in
[Schemas](../../../docs/platform-rows.md#schemas). Here a number that passes from 28 to 29 digits or back stops, and other
changes within a kind are not checked.

The pages leave these open, and the proof had to pick something:

- **A missing column in `row.Extra.Get` with fixed text** stops before the first row, like a used column that is gone. The
  page says so only for the wrong type.
- **What counts as fixed text.** The proof takes the constants of C#. The page could say so.
- **`Get<decimal>` on an empty value** is an error at that row. `Get<decimal?>` gives null.
- **Two source columns whose names differ only in case** are refused. A database that tells such names apart can have them.
- **A result with more decimals than its declared column** is an error at that row, and never rounded. The author writes the
  rounding.
- **An extra column that lost its name to an added one** cannot be read through `row.Extra` either.
