using System.Collections.Immutable;
using System.Text;
using System.Text.RegularExpressions;
using Varia.Proof.Rows;

namespace Varia.Proof.QuickChange;

/// <summary>The C# of one step, which is compiled into one file. A change to an expression touches only the step that has it.</summary>
public sealed record Part(string Name, string Source);

/// <summary>
/// load-orders without its mail: the single steps last, now and save, the Data Flow extract with changed and keep, and the
/// Data Flow price-and-load with derive, split, load and rejects. Its shape is in run/Program.cs. Here is its C#.
/// </summary>
public static partial class LoadOrders
{
    public static readonly ColumnType Money = ColumnType.Decimal(28, 4);

    /// <summary>What the source has. Note is an extra column: no step names it.</summary>
    public static readonly Schema Source = new(
        new("OrderLineId", ColumnType.BigInt), new("Quantity", ColumnType.BigInt), new("UnitPrice", ColumnType.Decimal(18, 4)), new("Discount", ColumnType.Decimal(5, 4)),
        new("ShipCountry", ColumnType.Text(2)), new("OrderedAt", ColumnType.DateTime2(0)), new("Version", ColumnType.BigInt), new("Note", ColumnType.Text()));

    /// <summary>The ten expressions, each under the name of its step and its setting or column.</summary>
    public static readonly ImmutableSortedDictionary<string, string> Expressions = ImmutableSortedDictionary.CreateRange(StringComparer.Ordinal, new Dictionary<string, string>
    {
        ["changed.high"] = "now.Version",
        ["derive.LineTotal"] = "decimal.Round(row.Quantity * row.UnitPrice * (1 - row.Discount), 4)",
        ["derive.Vat"] = "decimal.Round(row.Quantity * row.UnitPrice * 0.25m, 4)",
        ["derive.Country"] = "row.ShipCountry ?? \"NO\"",
        ["derive.OrderDay"] = "row.OrderedAt.Date",
        ["derive.Size"] = "row.Quantity >= 10 ? \"bulk\" : \"single\"",
        ["split.rejected"] = "row.LineTotal <= 0",
        ["split.good"] = "row.LineTotal > 0",
        ["rejects.path"] = "$\"rejects/orders-{last.Version}.csv\"",
        ["save.high"] = "now.Version"
    });

    /// <summary>The columns that derive adds, in order. A test changes one type and adds one column.</summary>
    public static readonly ImmutableArray<ColumnInfo> Derived = [new("LineTotal", Money), new("Vat", Money), new("Country", ColumnType.Text()), new("OrderDay", ColumnType.DateTime2(0)), new("Size", ColumnType.Text(10))];

    /// <summary>The C# files that the graph needs, made from its expressions. All of it is text, so this takes no compiler.</summary>
    public static IReadOnlyList<Part> Parts(IReadOnlyDictionary<string, string> expressions, IReadOnlyList<ColumnInfo>? derived = null)
    {
        derived ??= Derived;
        string Of(string name) => expressions[name];
        UsedColumn Input(string name, bool nullable = false) => new(name, Source.Columns[Source.Find(name)].Type, nullable);
        UsedColumn Added(string name) => new(name, derived.Single(column => column.Name == name).Type, Nullable: false);
        return
        [
            Setting("changed", "high", Of("changed.high")),
            new("derive", new DeriveStep("derive", [Input("Quantity"), Input("UnitPrice"), Input("Discount"), Input("ShipCountry", nullable: true), Input("OrderedAt")],
                [.. derived.Select(column => new AddedBy(column.Name, column.Type, Of($"derive.{column.Name}")))]).Source()),
            // A Split is a step that adds a yes or no for each output. What follows sends a row to the first yes.
            new("split", new DeriveStep("split", [Added("LineTotal"), Added("Country"), Input("Quantity")],
                [new("rejected", ColumnType.Bit, Of("split.rejected")), new("good", ColumnType.Bit, Of("split.good"))]).Source()),
            Setting("rejects", "path", Of("rejects.path")),
            Setting("save", "high", Of("save.high"))
        ];
    }

    /// <summary>A setting that is C#. It reads what the steps before it gave, here the version of last and of now.</summary>
    private static Part Setting(string step, string setting, string expression)
    {
        string[] read = [.. new[] { "last", "now" }.Where(name => Regex.IsMatch(expression, $@"\b{name}\b"))];
        var text = new StringBuilder("#nullable enable\nusing System;\nusing System.Linq;\nusing Varia.Proof.Core;\n\n");
        text.Append($"public static class @{step}\n{{\n    public sealed record Result_(long Version);\n\n    public static object? @{setting}(Scope scope_)\n    {{\n");
        foreach (string name in read) text.Append($"        var {name} = scope_.Get<Result_>(\"{name}\");\n");
        text.Append($"        return checked(\n#line 1 \"{step}.{setting}\"\n{expression}\n#line default\n        );\n    }}\n}}\n");
        return new(step, text.ToString());
    }

    /// <summary>
    /// Where a compile error is, as the person who wrote the expression knows it: "derive.LineTotal(1,5): error CS1061: ...".
    /// The compiler sees a missing bracket only after the end of the expression, in a line that Varia made. That is then the end of the
    /// last expression before it.
    /// </summary>
    public static string ErrorOf(Part part, string error)
    {
        if (InMadeLine().Match(error) is not { Success: true } made) return error;
        string[] lines = part.Source.Split('\n');
        int line = Math.Min(int.Parse(made.Groups["line"].Value), lines.Length) - 1;
        while (line >= 0 && !lines[line].StartsWith("#line 1 ", StringComparison.Ordinal)) line--;
        if (line < 0) return error;
        int end = Array.IndexOf(lines, "#line default", line);
        return $"{lines[line].Split('"')[1]}({end - line - 1},{lines[end - 1].TrimEnd('\r').Length + 1}): {made.Groups["rest"].Value}";
    }

    [GeneratedRegex(@"^.*\.cs\((?<line>\d+),\d+\): (?<rest>.*)$", RegexOptions.Singleline)]
    private static partial Regex InMadeLine();
}
