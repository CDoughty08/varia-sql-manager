namespace Varia.Proof.Rows;

/// <summary><c>row.Extra</c>: the columns that the step did not name, for code that asks for them.</summary>
public readonly struct ExtraColumns
{
    private readonly StepBatch rows;
    private readonly int row;

    internal ExtraColumns(StepBatch rows, int row) => (this.rows, this.row) = (rows, row);

    /// <summary>
    /// One value by the name of its column. If the name is fixed text, a missing column or another type is found before the
    /// first row, see <see cref="FixedAsk"/>. A null is an error if T cannot be null: ask for <c>decimal?</c> instead.
    /// </summary>
    public T? Get<T>(string name) => ExtraValue<T>.Read(rows.ExtraColumn(rows.FindExtra(name, ExtraValue<T>.Asked)), row, name);

    /// <summary>Every extra column whose values are T in C#, in the order of the source.</summary>
    public IEnumerable<ExtraValue<T>> Of<T>()
    {
        for (int place = 0; place < rows.ExtraCount; place++)
            if (rows.ExtraInfo(place).Type.NetType == ExtraValue<T>.Asked) yield return new(rows, place, row);
    }
}

/// <summary>One extra column in one row. As a readonly struct it can be written to in a <c>foreach</c>.</summary>
public readonly struct ExtraValue<T>
{
    /// <summary>Long for long?, and T for all others.</summary>
    internal static readonly Type Asked = Nullable.GetUnderlyingType(typeof(T)) ?? typeof(T);

    private readonly StepBatch rows;
    private readonly int place;
    private readonly int row;

    internal ExtraValue(StepBatch rows, int place, int row) => (this.rows, this.place, this.row) = (rows, place, row);

    public string Name => rows.ExtraInfo(place).Name;
    public ColumnType Type => rows.ExtraInfo(place).Type;

    public T? Value
    {
        get => Read(rows.ExtraColumn(place), row, Name);
        set
        {
            Column column = rows.ExtraToWrite(place);
            if (column is Column<T> same) same.Set(row, value!);
            else column.Write(row, value);
        }
    }

    internal static T? Read(Column column, int row, string name)
    {
        if (column.IsNull(row)) return default(T) is null ? default : throw new InvalidOperationException($"{name} is empty here. Ask for {Asked.Name}? if it may be.");
        // The other case is T = long? on a column of long.
        return column is Column<T> same ? same.Values[row] : (T?)column.ValueAt(row);
    }
}
