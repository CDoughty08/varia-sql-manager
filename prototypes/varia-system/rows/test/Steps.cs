namespace Varia.Proof.Rows.Test;

/// <summary>The steps of the tests, as a graph would hold them.</summary>
internal static class Steps
{
    private static readonly UsedColumn Quantity = new("Quantity", ColumnType.BigInt, Nullable: false), UnitPrice = new("UnitPrice", ColumnType.Decimal(18, 4), Nullable: true);

    /// <summary>The step of the proof: it uses two columns and adds one.</summary>
    public static readonly DeriveStep LineTotal = new("LineTotalStep", [Quantity, UnitPrice], [new("LineTotal", ColumnType.Decimal(28, 4), "row.Quantity * row.UnitPrice")]);

    /// <summary>They ask for extra columns of <see cref="Tables.Orders"/>, or make a mistake. All go into one file.</summary>
    public static readonly DeriveStep[] Asking =
    [
        Text("ByName", """
            $"{row.Extra.Get<WideNumber?>("Weight")}|{row.Extra.Get<long?>("rowno")}|{row.Extra.Get<string>("OrderNo")?.Length}|{row.Extra.Get<bool?>("Paid")}|{row.Extra.Get<DateTime?>("PlacedAt")?.Ticks}|{row.Extra.Get<DateTimeOffset?>("PlacedWhere")?.Offset}|{row.Extra.Get<ReadOnlyMemory<byte>?>("Scan")?.Length}"
            """),
        Text("ByType", """string.Join(",", row.Extra.Of<string>().Select(column => $"{column.Name}:{column.Type}").Concat(row.Extra.Of<long?>().Select(column => $"{column.Name}={column.Value}")).Concat(row.Extra.Of<long>().Select(column => column.Name)).Concat(row.Extra.Of<int>().Select(column => column.Name)))"""),
        Text("Trim", "row.Extra.Get<string>(\"OrderNo\")", "foreach (var column in row.Extra.Of<string>())\n    column.Value = column.Value?.Trim();\nforeach (var column in row.Extra.Of<long?>())\n    column.Value ??= -5;"),

        // The wrong type or name in fixed text.
        Text("WrongType", """row.Extra.Get<decimal>("Weight").ToString()"""),
        Text("WrongNullable", """row.Extra.Get<int?>("RowNo").ToString()"""),
        Text("WrongConstant", "ask()", "const string name = \"Wei\" + \"ght\";\nFunc<string> ask = () => row.Extra.Get<string>(name) ?? \"\";"),
        Text("WrongInBranch", """row.Quantity > 1_000_000_000_000 ? row.Extra.Get<string>("Paid") : "" """),
        Text("Missing", """row.Extra.Get<string>("Discount")"""),
        Text("NamedAnyway", """row.Extra.Get<long>("Quantity").ToString()"""),

        // Not fixed text, or fixed text in a form that is missed, so the fault comes at the row that asks.
        Text("WrongAtRow", """row.Extra.Get<string>(row.Quantity == -2 ? "Weight" : "OrderNo")"""),
        Text("RightAtRow", """row.Extra.Get<string>(row.Quantity < -100 ? "OrderNo" : "Letter")?.Length.ToString()"""),
        Text("WrongInGeneric", "Ask<string>()", "T? Ask<T>() => row.Extra.Get<T>(\"Weight\");"),
        Text("WrongHandedOver", """new[] { "Weight" }.Select(row.Extra.Get<string>).First()"""),
        Text("EmptyAtRow", """row.Extra.Get<bool>("Paid").ToString()"""),

        new("NoneEmpty", [UnitPrice with { Nullable = false }], [new("Half", ColumnType.Decimal(28, 5), "row.UnitPrice / 2")]),
        new("NamedRow", [new("Row", ColumnType.BigInt, Nullable: false)], [new("Answer", ColumnType.Text(), "row.Row.ToString()")]),
        new("TooLarge", [Quantity], [new("Power", ColumnType.BigInt, "row.Quantity * 10_000_000_000")]),
        new("Compare", [new("Weight", ColumnType.Decimal(38, 10), Nullable: true)], [new("Heavy", ColumnType.Bit, "row.Weight > 1.1m"), new("Same", ColumnType.Decimal(38, 10), "row.Weight")])
    ];

    /// <summary>They name a column that the step was not told of, or look for a list of all columns.</summary>
    public static readonly DeriveStep[] Refused = [Text("Unknown", "\"\" +\n  row.OrderNo"), Text("Everything", "rows_.Input.ToString()"), Text("Hidden", "rows_.ExtraColumn(0).ToString()")];

    private static DeriveStep Text(string name, string expression, string before = "") => new(name, [Quantity], [new("Answer", ColumnType.Text(), expression)], before);

    /// <summary>For the timing: the step of the proof, and the same one that also reads one extra column by its name.</summary>
    public static readonly DeriveStep WithOneAsk = LineTotal with { Name = "OneAskStep", Adds = [new("LineTotal", ColumnType.Decimal(28, 4), "row.Quantity * row.UnitPrice + row.Extra.Get<long>(\"Extra1\")")] };

    /// <summary>For the timing: they go through all extra columns that hold text, in every row, as the example of the design does.</summary>
    public static readonly DeriveStep ReadsText = LineTotal with { Name = "ReadsTextStep", Before = "long letters = 0;\nforeach (var column in row.Extra.Of<string>())\n    letters += column.Value?.Length ?? 0;", Adds = [new("LineTotal", ColumnType.Decimal(28, 4), "row.Quantity * row.UnitPrice + letters")] };
    public static readonly DeriveStep TrimsText = LineTotal with { Name = "TrimsTextStep", Before = "foreach (var column in row.Extra.Of<string>())\n    column.Value = column.Value?.Trim();" };
}
