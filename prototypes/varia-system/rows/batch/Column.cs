namespace Varia.Proof.Rows;

/// <summary>
/// One column of a batch. It never changes once it is made, so several batches and steps can share it, and a step passes on
/// a column that it does not know by handing over the same object.
/// </summary>
public abstract class Column
{
    private protected Column(ColumnType type, int count, bool[]? nulls)
    {
        if (nulls is not null && nulls.Length != count) throw new ArgumentException($"There are {count} values and {nulls.Length} marks for null.");
        (Type, Count, this.nulls) = (type, count, nulls);
    }

    private protected readonly bool[]? nulls;

    public ColumnType Type { get; }
    public int Count { get; }
    /// <summary>One mark per row, or empty if no row is null.</summary>
    public ReadOnlySpan<bool> Nulls => nulls;
    public bool IsNull(int row) => nulls is not null && nulls[row];

    /// <summary>The value as an object, or null. Slow: for code that does not know the type, such as a test.</summary>
    public abstract object? ValueAt(int row);

    /// <summary>A copy for the one step that writes into it.</summary>
    internal abstract Column Copy();
    internal abstract void Write(int row, object? value);
}

public sealed class Column<T> : Column
{
    private readonly T[] values;

    /// <param name="values">The column keeps this list and does not copy it. Do not change it afterwards. The same goes for the bytes of a binary.</param>
    /// <param name="nulls">True where a row is null, or no list if none is. The value there does not matter.</param>
    public Column(ColumnType type, T[] values, bool[]? nulls = null) : this(type, values, nulls, check: true) { }

    private Column(ColumnType type, T[] values, bool[]? nulls, bool check) : base(type, values.Length, nulls)
    {
        this.values = values;
        if (typeof(T) != type.NetType) throw new ArgumentException($"A column of {type} holds {type.NetType.Name}, not {typeof(T).Name}.");
        if (!check) return;
        for (int row = 0; row < values.Length; row++)
        {
            if (IsNull(row)) continue;
            if (values[row] is null) throw new ArgumentException($"Row {row} is null and not marked as null.");
            values[row] = type.Fit(values[row]);
        }
    }

    /// <summary>An empty column for a step to fill. Every row is null until the step sets it.</summary>
    internal static Column<T> ToFill(ColumnType type, int count)
    {
        bool[] nulls = new bool[count];
        nulls.AsSpan().Fill(true);
        return new(type, new T[count], nulls, check: false);
    }

    /// <summary>The values of all rows, for a writer that takes whole batches. Look at <see cref="Column.Nulls"/> too.</summary>
    public ReadOnlySpan<T> Values => values;

    /// <summary>The value, which must not be null.</summary>
    public T this[int row] => IsNull(row) ? throw new InvalidOperationException("The value is null.") : values[row];

    public override object? ValueAt(int row) => IsNull(row) ? null : values[row];

    internal override Column Copy() => new Column<T>(Type, [.. values], nulls is null ? new bool[Count] : [.. nulls], check: false);

    internal void Set(int row, T value)
    {
        if (value is null) { SetNull(row); return; }
        values[row] = Type.Fit(value);
        nulls![row] = false;
    }

    internal void SetNull(int row)
    {
        values[row] = default!;
        nulls![row] = true;
    }

    internal override void Write(int row, object? value)
    {
        if (value is null) SetNull(row);
        else Set(row, (T)value);
    }
}
