namespace Varia.Proof.Rows;

public sealed record ColumnInfo(string Name, ColumnType Type);

/// <summary>
/// The names and types of the columns, in order. Names are compared ignoring case, as in the design where an added column meets
/// an extra one, so two that differ only in case are refused.
/// </summary>
public sealed class Schema
{
    private readonly ColumnInfo[] columns;
    private readonly Dictionary<string, int> places = new(StringComparer.OrdinalIgnoreCase);

    public Schema(params ReadOnlySpan<ColumnInfo> columns)
    {
        this.columns = [.. columns];
        for (int place = 0; place < this.columns.Length; place++)
            if (!places.TryAdd(this.columns[place].Name, place)) throw new ArgumentException($"There are two columns named {this.columns[place].Name}, ignoring case.");
    }

    public IReadOnlyList<ColumnInfo> Columns => columns;

    /// <summary>The place of a column, or -1.</summary>
    public int Find(string name) => places.GetValueOrDefault(name, -1);

    public bool SameAs(Schema other) => ReferenceEquals(this, other) || columns.AsSpan().SequenceEqual(other.columns);
}

/// <summary>Some rows, held column by column.</summary>
public sealed class Batch
{
    private readonly Column[] columns;

    public Batch(Schema schema, params ReadOnlySpan<Column> columns)
    {
        if (columns.Length != schema.Columns.Count) throw new ArgumentException($"The schema has {schema.Columns.Count} columns, and {columns.Length} were given.");
        (Schema, this.columns) = (schema, [.. columns]);
        Count = columns.Length == 0 ? 0 : columns[0].Count;
        for (int place = 0; place < columns.Length; place++)
        {
            ColumnInfo info = schema.Columns[place];
            if (columns[place].Type != info.Type) throw new ArgumentException($"{info.Name} is {info.Type} in the schema and {columns[place].Type} in the batch.");
            if (columns[place].Count != Count) throw new ArgumentException($"{info.Name} has {columns[place].Count} rows and not {Count}.");
        }
    }

    public Schema Schema { get; }
    public int Count { get; }
    public IReadOnlyList<Column> Columns => columns;
}
