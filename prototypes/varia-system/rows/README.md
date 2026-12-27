# Rows: batches and extra columns

Two small projects that other proofs use by reference, and a test. [ANSWER.md](ANSWER.md) has the result.

| Folder | What it is |
| --- | --- |
| `batch/` | A library with rows held by column, their types, the wide number, and what a compiled row step gets. It needs no package |
| `derive/` | A library that turns a Derive step into one C# file. It does not compile it |
| `test/` | The proof itself. Do not use it from another folder |

## Use it from another proof

1. Write `"uses": ["rows"]` in your `proof.json`, and `"extensions"` too if you compile.
2. Refer to `../rows/batch/Batch.csproj`, and to `../rows/derive/Derive.csproj` for a Derive step.

Make a batch, and read it as a writer would:

```csharp
using Varia.Proof.Rows;

var schema = new Schema(new ColumnInfo("Quantity", ColumnType.BigInt), new ColumnInfo("UnitPrice", ColumnType.Decimal(18, 4)));
var batch = new Batch(schema,
    new Column<long>(ColumnType.BigInt, [3, 5]),
    new Column<decimal>(ColumnType.Decimal(18, 4), [19.99m, 0m], nulls: [false, true]));

ReadOnlySpan<long> quantities = ((Column<long>)batch.Columns[0]).Values;
```

Compile a step once, and run it on any table that has the used columns:

```csharp
var step = new DeriveStep("Totals",
    [new("Quantity", ColumnType.BigInt, Nullable: false), new("UnitPrice", ColumnType.Decimal(18, 4), Nullable: true)],
    [new("LineTotal", ColumnType.Decimal(28, 4), "row.Quantity * row.UnitPrice")]);
File.WriteAllText(file, step.Source());
// Compile the file with extensions/load, with Shared = [typeof(IRowStep).Assembly.Location], and make an object of the class.
var bound = new BoundStep(compiled, batch.Schema);   // finds every fault that needs no row
Batch output = bound.Run(batch);                     // for each batch
```

## Good to know

- **Types in C#:** `bool`, `long`, `decimal` up to 28 digits and `WideNumber` above, `DateTime`, `DateTimeOffset`, `string`,
  and `ReadOnlyMemory<byte>` for a binary, so that a step cannot change the bytes of a batch.
- **A column keeps the list that you give it** and never changes afterwards. Passing it on means handing over the same
  object. Making one checks every value once. `Column<T>.Values` has something at a null too, so look at `Nulls`.
- **Names** are compared ignoring case.
- **Time:** measure with `-c Release`. `batch/` is always optimized, your own project is not.
