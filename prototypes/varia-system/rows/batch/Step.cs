namespace Varia.Proof.Rows;

/// <param name="Nullable">False if the code wants a value in every row. An empty one is then an error with its row.</param>
public sealed record UsedColumn(string Name, ColumnType Type, bool Nullable);

/// <summary>What a compiled row step implements. It names the columns that it uses and adds. All others are extra columns.</summary>
public interface IRowStep
{
    IReadOnlyList<UsedColumn> Uses { get; }
    IReadOnlyList<ColumnInfo> Adds { get; }
    void Run(StepBatch rows);
}

/// <summary>A row that the step cannot work with. It has the number of the row in its batch, counted from 0.</summary>
public sealed class BadRowException(int row, string reason, Exception? inner = null) : Exception($"Row {row}: {reason}", inner)
{
    public int Row { get; } = row;
}

/// <summary>The columns that the step found do not suit its code.</summary>
public sealed class SchemaException(string message) : Exception(message);

/// <summary>
/// A compiled step together with the columns of one source. Making it finds every fault that can be known without a row, and
/// takes no rows, so such a fault always comes before the first one. The compiled code stays the same for every source.
/// </summary>
public sealed class BoundStep
{
    private readonly IRowStep step;
    private readonly int[] used;
    private readonly int[] extra;
    private readonly int[] passedOn;
    private readonly Dictionary<string, int> extraPlaces = new(StringComparer.OrdinalIgnoreCase);

    public BoundStep(IRowStep step, Schema input)
    {
        (this.step, Input) = (step, input);
        used = [.. step.Uses.Select(Place)];
        List<int> extra = [];
        List<string> warnings = [];
        for (int place = 0; place < input.Columns.Count; place++)
        {
            string name = input.Columns[place].Name;
            if (used.Contains(place)) continue;
            if (step.Adds.FirstOrDefault(added => added.Name.Equals(name, StringComparison.OrdinalIgnoreCase)) is { } wins)
            {
                warnings.Add($"The source has a column {name}, and the step adds {wins.Name}. The one of the step is used, and the one of the source is left out.");
                continue;
            }
            extraPlaces.Add(name, extra.Count);
            extra.Add(place);
        }
        this.extra = [.. extra];
        passedOn = [.. used.Concat(extra).Order()];
        Warnings = warnings;
        Output = new Schema([.. passedOn.Select(place => input.Columns[place]), .. step.Adds]);
        foreach (FixedAsk ask in FixedAsk.In(step.GetType())) FindExtra(ask.Name, ask.Type);
    }

    public Schema Input { get; }
    public Schema Output { get; }
    /// <summary>What a person should know although the step runs. Once for each source, not for each batch.</summary>
    public IReadOnlyList<string> Warnings { get; }

    private int Place(UsedColumn wanted)
    {
        int place = Input.Find(wanted.Name);
        if (place < 0) throw new SchemaException($"The source has no column {wanted.Name}, which the step uses.");
        ColumnType given = Input.Columns[place].Type;
        if (given.NetType != wanted.Type.NetType) throw new SchemaException($"{wanted.Name} is {given} in the source, and the step was compiled for {wanted.Type}.");
        return place;
    }

    /// <summary>The place among the extra columns. The errors name no column that the code did not name itself.</summary>
    internal int FindExtra(string name, Type asked)
    {
        if (!extraPlaces.TryGetValue(name, out int place))
        {
            bool isUsed = step.Uses.Any(column => column.Name.Equals(name, StringComparison.OrdinalIgnoreCase)), isAdded = step.Adds.Any(column => column.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
            throw new SchemaException($"There is no extra column {name}." + (isUsed ? $" The step uses it by name: write row.{name}." : isAdded ? " The step adds one with this name." : ""));
        }
        ColumnType type = Input.Columns[extra[place]].Type;
        if (type.NetType != asked) throw new SchemaException($"{name} is {type}, which is {type.NetType.Name} in C#, and the code asks for {asked.Name}.");
        return place;
    }

    internal ColumnInfo Extra(int place) => Input.Columns[extra[place]];

    public Batch Run(Batch input)
    {
        if (!input.Schema.SameAs(Input)) throw new SchemaException("The batch has other columns than the source had at the start.");
        Column[] added = [.. step.Adds.Select(column => NewColumn(column.Type, input.Count))];
        var rows = new StepBatch(this, [.. used.Select(place => input.Columns[place])], [.. extra.Select(place => input.Columns[place])], added, input.Count);
        step.Run(rows);
        // The columns of the source in their old order, each the same object as before unless the code wrote into it.
        Column[] columns = [.. input.Columns];
        for (int place = 0; place < extra.Length; place++) columns[extra[place]] = rows.ExtraColumn(place);
        return new Batch(Output, [.. passedOn.Select(place => columns[place]), .. added]);
    }

    private static Column NewColumn(ColumnType type, int count) => type.Kind switch
    {
        ColumnKind.Bit => Column<bool>.ToFill(type, count),
        ColumnKind.BigInt => Column<long>.ToFill(type, count),
        ColumnKind.Decimal when type.NetType == typeof(decimal) => Column<decimal>.ToFill(type, count),
        ColumnKind.Decimal => Column<WideNumber>.ToFill(type, count),
        ColumnKind.DateTime2 => Column<DateTime>.ToFill(type, count),
        ColumnKind.DateTimeOffset => Column<DateTimeOffset>.ToFill(type, count),
        ColumnKind.Text => Column<string>.ToFill(type, count),
        _ => Column<ReadOnlyMemory<byte>>.ToFill(type, count)
    };
}

/// <summary>
/// What a step gets for one batch: the columns that it named, places to write the added ones, and how many others there are.
/// It has no list of those. The only way to them is <see cref="Extra"/>.
/// </summary>
public sealed class StepBatch
{
    private readonly BoundStep bound;
    private readonly Column[] used;
    private readonly Column[] extra;
    private readonly bool[] written;
    private readonly Column[] added;

    internal StepBatch(BoundStep bound, Column[] used, Column[] extra, Column[] added, int count) =>
        (this.bound, this.used, this.extra, written, this.added, Count) = (bound, used, extra, new bool[extra.Length], added, count);

    public int Count { get; }
    public int ExtraCount => extra.Length;
    public Column<T> Used<T>(int place) => (Column<T>)used[place];
    public AddedColumn<T> Added<T>(int place) => new((Column<T>)added[place]);
    public ExtraColumns Extra(int row) => new(this, row);

    internal Column ExtraColumn(int place) => extra[place];
    internal ColumnInfo ExtraInfo(int place) => bound.Extra(place);
    internal int FindExtra(string name, Type asked) => bound.FindExtra(name, asked);

    /// <summary>The first write copies the column, because the source or another step may still read the old one.</summary>
    internal Column ExtraToWrite(int place)
    {
        if (!written[place]) (extra[place], written[place]) = (extra[place].Copy(), true);
        return extra[place];
    }
}

/// <summary>An added column while the step fills it.</summary>
public readonly struct AddedColumn<T>
{
    private readonly Column<T> column;

    internal AddedColumn(Column<T> column) => this.column = column;

    public void Set(int row, T value) => column.Set(row, value);
    public void SetNull(int row) => column.SetNull(row);
}
