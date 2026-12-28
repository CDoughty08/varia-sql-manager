using System.Diagnostics;
using System.Text.Json;
using Varia.Proof.Contract;
using Varia.Proof.Core;
using Varia.Proof.Extensions;
using Varia.Proof.QuickChange;
using Varia.Proof.Rows;

// The process of one execution: Varia.Proof.QuickRun <parts.json> <folder for its files>. It loads the compiled parts, runs
// load-orders on the core of S0-09 and says what happens, one line each:
//   begun <time>, part <name> <id of the loaded file>, loaded <time>, first <step> <row>, ended <outcome> <error>
long begun = Stopwatch.GetTimestamp();
Running.Say("begun", begun.ToString());
Running.Folder = args[1];
foreach ((string name, string folder) in JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(args[0]))!)
{
    // The process ends with the execution, so nothing is ever unloaded.
    var part = Extension.Load(folder, shared: [typeof(IRowStep).Assembly, typeof(Scope).Assembly], canUnload: false);
    Running.Parts.Add(name, part);
    Running.Say("part", name, part.Assembly.ManifestModule.ModuleVersionId.ToString());
}
Func<Scope, object?> high = Running.Setting("changed", "high"), path = Running.Setting("rejects", "path"), saved = Running.Setting("save", "high");
Running.Say("loaded", Stopwatch.GetTimestamp().ToString());

var graph = new Graph("load-orders", new Lane(
    new Node("last", "Query") { Settings = Fixed("version", OrderLine.LastVersion) },
    new Node("now", "Query") { Settings = Fixed("version", OrderLine.NowVersion) },
    new Node("extract", "Extract") { After = ["last", "now"], Settings = new Dictionary<string, Func<Scope, object?>> { ["low"] = scope => scope.Get<Row>("last").Version, ["high"] = high } },
    new Node("priceAndLoad", "Price and load") { After = ["extract"], Settings = new Dictionary<string, Func<Scope, object?>> { ["path"] = path } },
    new Node("save", "Save") { After = ["priceAndLoad"], Settings = new Dictionary<string, Func<Scope, object?>> { ["high"] = saved } }));
using var execution = new Execution(Path.Combine(Running.Folder, "run.db"), graph, new Toolbox().Add(typeof(Running).Assembly));
Report report = await execution.RunAsync();
Running.Say("ended", report.Outcome.ToString()!, report.Error ?? "");
return report.Outcome == Outcome.Succeeded ? 0 : 1;

static Dictionary<string, Func<Scope, object?>> Fixed(string name, object value) => new() { [name] = _ => value };

/// <summary>What the steps of this one execution share.</summary>
public static class Running
{
    public static string Folder { get; set; } = "";
    public static Dictionary<string, Extension> Parts { get; } = [];

    public static Func<Scope, object?> Setting(string part, string name) => Parts[part].Assembly.GetType(part)!.GetMethod(name)!.CreateDelegate<Func<Scope, object?>>();
    public static IRowStep Step(string part) => (IRowStep)Activator.CreateInstance(Parts[part].Assembly.GetType(part)!)!;

    public static void Say(params string[] what)
    {
        lock (Parts) Console.WriteLine(string.Join('\t', what));
    }
}

/// <summary>What last and now give.</summary>
public sealed record Row(long Version);

/// <summary>Stands in for a query that returns one row.</summary>
[Tool("Query")]
public sealed class Query : IGraphStep
{
    public Task<object?> RunAsync(IStepContext context, CancellationToken stop) => Task.FromResult<object?>(new Row(context.Setting<long>("version")));
}

/// <summary>The Data Flow extract: changed reads the source, and keep is the Stage, which writes the rows into a file.</summary>
[Tool("Extract")]
public sealed class Extract : IGraphStep
{
    public Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        long rows = 0;
        using var keep = new BinaryWriter(File.Create(StageFile.Path));
        foreach (Batch batch in OrderLine.Batches(OrderLine.Changed(context.Setting<long>("low"), context.Setting<long>("high")), 1000))
        {
            StageFile.Write(keep, batch);
            rows += batch.Count;
        }
        return Task.FromResult<object?>(rows);
    }
}

/// <summary>The Data Flow price-and-load: from the Stage through derive and split to load and rejects, one batch at a time.</summary>
[Tool("Price and load")]
public sealed class PriceAndLoad : IGraphStep
{
    public Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        string path = context.Setting<string>("path");
        var derive = new BoundStep(Running.Step("derive"), LoadOrders.Source);
        var split = new BoundStep(Running.Step("split"), derive.Output);
        int rejected = split.Output.Find("rejected"), good = split.Output.Find("good");
        using RowFile load = new("load", "dbo.OrderLines.txt"), rejects = new("rejects", path);
        using var keep = new BinaryReader(File.OpenRead(StageFile.Path));
        while (StageFile.Read(keep) is { } batch)
        {
            batch = split.Run(derive.Run(batch));
            List<int> toLoad = [], toRejects = [];
            // The first yes counts. A row without one goes nowhere.
            for (int row = 0; row < batch.Count; row++)
                if (((Column<bool>)batch.Columns[rejected])[row]) toRejects.Add(row);
                else if (((Column<bool>)batch.Columns[good])[row]) toLoad.Add(row);
            load.Write(batch, toLoad, derive.Output.Columns.Count);
            rejects.Write(batch, toRejects, derive.Output.Columns.Count);
        }
        return Task.FromResult<object?>(null);
    }
}

/// <summary>Stands in for the statement that saves how far this execution got.</summary>
[Tool("Save")]
public sealed class Save : IGraphStep
{
    public Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        string row = $"orders|{context.Setting<long>("high")}";
        File.WriteAllText(Path.Combine(Running.Folder, "etl.LoadedTo.txt"), $"{row}\n");
        Running.Say("first", "save", row);
        return Task.FromResult<object?>(null);
    }
}

/// <summary>Stands in for a table of the target and for the file of rejected rows: one line for each row.</summary>
public sealed class RowFile : IDisposable
{
    private readonly string step, name;
    private readonly StreamWriter file;
    private bool any;

    public RowFile(string step, string name)
    {
        (this.step, this.name) = (step, name);
        string path = Path.Combine(Running.Folder, name);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        file = new StreamWriter(path) { NewLine = "\n" };
    }

    public void Write(Batch batch, List<int> rows, int columns)
    {
        if (rows.Count == 0) return;
        foreach (int row in rows) file.WriteLine(TextOf(row));
        file.Flush();
        // Only now is the first row outside this process.
        if (!any) Running.Say("first", step, $"{name}|{TextOf(rows[0])}");
        any = true;

        string TextOf(int row) => string.Join('|', batch.Columns.Take(columns).Select(column => OrderLine.Text(column.ValueAt(row))));
    }

    public void Dispose() => file.Dispose();
}

/// <summary>The file of the Stage, column by column.</summary>
public static class StageFile
{
    public static string Path => System.IO.Path.Combine(Running.Folder, "keep.stage");

    public static void Write(BinaryWriter file, Batch batch)
    {
        file.Write(batch.Count);
        foreach (Column column in batch.Columns)
            for (int row = 0; row < batch.Count; row++)
            {
                file.Write(column.IsNull(row));
                if (column.IsNull(row)) continue;
                switch (column)
                {
                    case Column<long> numbers: file.Write(numbers[row]); break;
                    case Column<decimal> numbers: file.Write(numbers[row]); break;
                    case Column<DateTime> times: file.Write(times[row].Ticks); break;
                    case Column<string> texts: file.Write(texts[row]); break;
                    default: throw new NotSupportedException($"The Stage of this proof cannot keep {column.Type}.");
                }
            }
    }

    public static Batch? Read(BinaryReader file)
    {
        if (file.BaseStream.Position == file.BaseStream.Length) return null;
        int count = file.ReadInt32();
        return new Batch(LoadOrders.Source, [.. LoadOrders.Source.Columns.Select(column => column.Type.Kind switch
        {
            ColumnKind.BigInt => Fill(column.Type, count, file, () => file.ReadInt64()),
            ColumnKind.Decimal => Fill(column.Type, count, file, () => file.ReadDecimal()),
            ColumnKind.DateTime2 => Fill(column.Type, count, file, () => new DateTime(file.ReadInt64())),
            _ => Fill(column.Type, count, file, () => file.ReadString())
        })]);
    }

    private static Column Fill<T>(ColumnType type, int count, BinaryReader file, Func<T> read)
    {
        var values = new T[count];
        var nulls = new bool[count];
        for (int row = 0; row < count; row++)
            if (!(nulls[row] = file.ReadBoolean())) values[row] = read();
        return new Column<T>(type, values, nulls);
    }
}
