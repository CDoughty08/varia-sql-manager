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

        // Fixed text that only the calls lead to: a generic helper, and other classes.
        Text("WrongInGeneric", "Ask<string>()", "T? Ask<T>() => row.Extra.Get<T>(\"Weight\");"),
        Text("WrongInOneOfTwo", "Ask<WideNumber?>() + Ask<string>()", "string Ask<T>() => Deep<T>(3);\nstring Deep<T>(int more) => more > 0 ? Deep<T>(more - 1) : new[] { 1 }.Select(_ => $\"{row.Extra.Get<T>(\"Weight\")}\").First();"),
        Text("WrongElsewhere", "Elsewhere.Paid(row.Extra)"),
        Text("WrongInStart", "OnceMade.Ask(row.Extra)"),
        Text("WrongInObject", "new Asker<string>().ToString(row.Extra)"),
        Text("WrongInLoop", "string.Join(\",\", Elsewhere.All<string>(row.Extra))"),
        Text("WrongByInterface", "Elsewhere.By<AsksWeight>(row.Extra)"),
        Text("RightElsewhere", "Ask<WideNumber?>() + Elsewhere.Letter(row.Extra)", "string Ask<T>() => $\"{row.Extra.Get<T>(\"Weight\")}\";"),
        Text("RightHandedOver", """new[] { "OrderNo" }.Select(name => row.Extra.Get<string>(name)).First()"""),

        // Get without a name that can be seen, which is refused, and generic code that never ends.
        Text("HandedOver", """new[] { "OrderNo" }.Select(row.Extra.Get<string>).First()"""),
        Text("InTree", "\"\" + tree.Body", "var extra = row.Extra;\nSystem.Linq.Expressions.Expression<Func<string?>> tree = () => extra.Get<string>(\"OrderNo\");"),
        Text("Endless", "Grow<int>(0)", "string Grow<T>(int more) => more == 0 ? \"\" : Grow<List<T>>(more - 1);"),

        // Not fixed text, so the fault comes at the row that asks.
        Text("WrongAtRow", """row.Extra.Get<string>(row.Quantity == -2 ? "Weight" : "OrderNo")"""),
        Text("WrongInVariable", "row.Extra.Get<string>(name)", "var name = \"Weight\";"),
        Text("RightAtRow", """row.Extra.Get<string>(row.Quantity < -100 ? "OrderNo" : "Letter")?.Length.ToString()"""),
        Text("EmptyAtRow", """row.Extra.Get<bool>("Paid").ToString()"""),

        new("NoneEmpty", [UnitPrice with { Nullable = false }], [new("Half", ColumnType.Decimal(28, 5), "row.UnitPrice / 2")]),
        new("NamedRow", [new("Row", ColumnType.BigInt, Nullable: false)], [new("Answer", ColumnType.Text(), "row.Row.ToString()")]),
        new("TooLarge", [Quantity], [new("Power", ColumnType.BigInt, "row.Quantity * 10_000_000_000")]),
        new("Compare", [new("Weight", ColumnType.Decimal(38, 10), Nullable: true)], [new("Heavy", ColumnType.Bit, "row.Weight > 1.1m"), new("Same", ColumnType.Decimal(38, 10), "row.Weight")])
    ];

    /// <summary>Classes beside the steps of <see cref="Asking"/>, in the same compiled file. No step calls Unused, which is wrong for every table.</summary>
    public const string Helpers = """
        #nullable enable
        using System;
        using System.Collections.Generic;
        using Varia.Proof.Rows;

        public static class Elsewhere
        {
            public static string? Paid(ExtraColumns extra) => extra.Get<string>("Paid");
            public static string? Letter(ExtraColumns extra) => extra.Get<string>("Letter");
            public static string? Unused(ExtraColumns extra) => extra.Get<string>("Nowhere");
            public static IEnumerable<T?> All<T>(ExtraColumns extra) { yield return extra.Get<T>("RowNo"); }
            public static string? By<T>(ExtraColumns extra) where T : IAsk => T.Ask(extra);
        }
        public static class OnceMade { public static readonly Func<ExtraColumns, string?> Ask = extra => extra.Get<string>("Scan"); }
        public abstract class Base { public string? ToString(ExtraColumns extra) => Ask(extra); protected abstract string? Ask(ExtraColumns extra); }
        public sealed class Asker<T> : Base { protected override string? Ask(ExtraColumns extra) => $"{extra.Get<T>("PlacedAt")}"; }
        public interface IAsk { static abstract string? Ask(ExtraColumns extra); }
        public sealed class AsksWeight : IAsk { public static string? Ask(ExtraColumns extra) => extra.Get<string>("Weight"); }
        """;

    /// <summary>They name a column that the step was not told of, or look for a list of all columns.</summary>
    public static readonly DeriveStep[] Refused = [Text("Unknown", "\"\" +\n  row.OrderNo"), Text("Everything", "rows_.Input.ToString()"), Text("Hidden", "rows_.ExtraColumn(0).ToString()")];

    private static DeriveStep Text(string name, string expression, string before = "") => new(name, [Quantity], [new("Answer", ColumnType.Text(), expression)], before);

    /// <summary>For the timing: the step of the proof, and the same one that also reads one extra column by its name.</summary>
    public static readonly DeriveStep WithOneAsk = LineTotal with { Name = "OneAskStep", Adds = [new("LineTotal", ColumnType.Decimal(28, 4), "row.Quantity * row.UnitPrice + row.Extra.Get<long>(\"Extra1\")")] };

    /// <summary>For the timing: they go through all extra columns that hold text, in every row, as the example of the design does.</summary>
    public static readonly DeriveStep ReadsText = LineTotal with { Name = "ReadsTextStep", Before = "long letters = 0;\nforeach (var column in row.Extra.Of<string>())\n    letters += column.Value?.Length ?? 0;", Adds = [new("LineTotal", ColumnType.Decimal(28, 4), "row.Quantity * row.UnitPrice + letters")] };
    public static readonly DeriveStep TrimsText = LineTotal with { Name = "TrimsTextStep", Before = "foreach (var column in row.Extra.Of<string>())\n    column.Value = column.Value?.Trim();" };
}
