namespace Varia.Proof.QuickChange;

/// <param name="Step">The step whose first row shows the change.</param>
/// <param name="Same">Changes the ordinary C# of this test in the same way.</param>
public sealed record Change(string Expression, string Text, string Step, Action<Expected> Same);

/// <summary>What one execution must write, worked out without any code that Varia compiled.</summary>
public sealed record Output(string[] Load, string RejectsPath, string[] Rejects, string Saved)
{
    /// <summary>The line that the execution says for the first row of a step.</summary>
    public string First(string step) => step switch { "load" => $"dbo.OrderLines.txt|{Load[0]}", "rejects" => $"{RejectsPath}|{Rejects[0]}", _ => Saved };

    /// <summary>The first difference to the files of an execution, or null.</summary>
    public string? DifferenceTo(string folder)
    {
        string[] files = [.. Directory.EnumerateFiles(folder, "*.csv", SearchOption.AllDirectories).Select(file => Path.GetRelativePath(folder, file).Replace('\\', '/'))];
        if (files is not [{ } one] || one != RejectsPath) return $"the rejects are in {string.Join(", ", files)} and not in {RejectsPath}";
        return Compare("load", Load, "dbo.OrderLines.txt") ?? Compare("rejects", Rejects, RejectsPath) ?? Compare("save", [Saved], "etl.LoadedTo.txt");

        string? Compare(string step, string[] expected, string name)
        {
            string[] given = File.ReadAllLines(Path.Combine(folder, name));
            if (given.AsSpan().SequenceEqual(expected)) return null;
            int at = Enumerable.Range(0, Math.Min(given.Length, expected.Length)).FirstOrDefault(row => given[row] != expected[row], Math.Min(given.Length, expected.Length));
            return $"{step} has {given.Length} rows and should have {expected.Length}. Row {at} is \"{given.ElementAtOrDefault(at)}\" and should be \"{expected.ElementAtOrDefault(at)}\"";
        }
    }
}

/// <summary>The ten expressions a second time, as C# of this test, which the C# compiler of the build has compiled.</summary>
public sealed class Expected
{
    public Func<long, long, long> High = (last, now) => now;
    public Func<OrderLine, decimal> LineTotal = row => decimal.Round(row.Quantity * row.UnitPrice * (1 - row.Discount), 4);
    public Func<OrderLine, decimal> Vat = row => decimal.Round(row.Quantity * row.UnitPrice * 0.25m, 4);
    public Func<OrderLine, string> Country = row => row.ShipCountry ?? "NO";
    public Func<OrderLine, DateTime> OrderDay = row => row.OrderedAt.Date;
    public Func<OrderLine, string> Size = row => row.Quantity >= 10 ? "bulk" : "single";
    public Func<decimal, string, long, bool> Rejected = (total, country, quantity) => total <= 0;
    public Func<decimal, string, long, bool> Good = (total, country, quantity) => total > 0;
    public Func<long, long, string> Path = (last, now) => $"rejects/orders-{last}.csv";
    public Func<long, long, long> Saved = (last, now) => now;

    public Output Output()
    {
        const long last = OrderLine.LastVersion, now = OrderLine.NowVersion;
        List<string> load = [], rejects = [];
        foreach (OrderLine row in OrderLine.Changed(last, High(last, now)))
        {
            decimal total = LineTotal(row);
            string country = Country(row);
            string text = string.Join('|', new object?[] { row.OrderLineId, row.Quantity, row.UnitPrice, row.Discount, row.ShipCountry, row.OrderedAt, row.Version, row.Note, total, Vat(row), country, OrderDay(row), Size(row) }.Select(OrderLine.Text));
            if (Rejected(total, country, row.Quantity)) rejects.Add(text);
            else if (Good(total, country, row.Quantity)) load.Add(text);
        }
        return new([.. load], Path(last, now), [.. rejects], $"orders|{Saved(last, now)}");
    }

    /// <summary>
    /// 20 changes, one after the other, each on top of those before it. Every expression changes twice. A test checks that the first
    /// row of the step differs from the one before.
    /// </summary>
    public static readonly Change[] Changes =
    [
        new("derive.LineTotal", "decimal.Round(row.Quantity * row.UnitPrice * (1 - row.Discount) * 2, 4)", "load", it => it.LineTotal = row => decimal.Round(row.Quantity * row.UnitPrice * (1 - row.Discount) * 2, 4)),
        new("derive.Vat", "decimal.Round(row.Quantity * row.UnitPrice * 0.15m, 4)", "load", it => it.Vat = row => decimal.Round(row.Quantity * row.UnitPrice * 0.15m, 4)),
        new("derive.Country", "(row.ShipCountry ?? \"NO\").ToLowerInvariant()", "load", it => it.Country = row => (row.ShipCountry ?? "NO").ToLowerInvariant()),
        new("derive.OrderDay", "row.OrderedAt.Date.AddDays(1)", "load", it => it.OrderDay = row => row.OrderedAt.Date.AddDays(1)),
        new("derive.Size", "row.Quantity >= 3 ? \"bulk\" : \"single\"", "load", it => it.Size = row => row.Quantity >= 3 ? "bulk" : "single"),
        new("split.rejected", "row.LineTotal <= 0 || row.Quantity == 2", "rejects", it => it.Rejected = (total, _, quantity) => total <= 0 || quantity == 2),
        new("split.good", "row.LineTotal > 0 && row.Country != \"no\"", "load", it => it.Good = (total, country, _) => total > 0 && country != "no"),
        new("changed.high", "now.Version - 5", "load", it => it.High = (_, now) => now - 5),
        new("rejects.path", "$\"rejects/orders-{last.Version}-{now.Version}.csv\"", "rejects", it => it.Path = (last, now) => $"rejects/orders-{last}-{now}.csv"),
        new("save.high", "now.Version - 5", "save", it => it.Saved = (_, now) => now - 5),
        // Over two lines, as in the large editor.
        new("derive.LineTotal", "decimal.Round(\n    row.Quantity * row.UnitPrice * (1 - row.Discount), 2)", "load", it => it.LineTotal = row => decimal.Round(row.Quantity * row.UnitPrice * (1 - row.Discount), 2)),
        new("derive.Vat", "decimal.Round(row.Quantity * row.UnitPrice * (row.ShipCountry == \"SE\" ? 0.25m : 0.2m), 4)", "load", it => it.Vat = row => decimal.Round(row.Quantity * row.UnitPrice * (row.ShipCountry == "SE" ? 0.25m : 0.2m), 4)),
        new("derive.Country", "new string((row.ShipCountry ?? \"NO\").Reverse().ToArray())", "load", it => it.Country = row => new string([.. (row.ShipCountry ?? "NO").Reverse()])),
        new("derive.OrderDay", "new DateTime(row.OrderedAt.Year, row.OrderedAt.Month, 1)", "load", it => it.OrderDay = row => new DateTime(row.OrderedAt.Year, row.OrderedAt.Month, 1)),
        new("derive.Size", "row.Quantity switch { 0 => \"none\", < 5 => \"small\", _ => \"large\" }", "load", it => it.Size = row => row.Quantity switch { 0 => "none", < 5 => "small", _ => "large" }),
        new("split.rejected", "row.LineTotal is <= 0 or > 3000", "rejects", it => it.Rejected = (total, _, _) => total is <= 0 or > 3000),
        new("split.good", "row.LineTotal < 1000", "load", it => it.Good = (total, _, _) => total < 1000),
        new("changed.high", "Math.Min(now.Version, last.Version + 700)", "load", it => it.High = (last, now) => Math.Min(now, last + 700)),
        new("rejects.path", "$\"rejects/{Convert.ToHexString(BitConverter.GetBytes(last.Version))}.csv\"", "rejects", it => it.Path = (last, _) => $"rejects/{Convert.ToHexString(BitConverter.GetBytes(last))}.csv"),
        new("save.high", "Math.Min(now.Version, last.Version + 700)", "save", it => it.Saved = (last, now) => Math.Min(now, last + 700))
    ];

    /// <summary>One mistake in each expression, and the start of the message that must come back. The time of these ten is taken.</summary>
    public static readonly (string Expression, string Text, string Error)[] Mistakes =
    [
        ("derive.LineTotal", "row.Quantty * row.UnitPrice", "derive.LineTotal(1,5): error CS1061"),
        ("derive.Vat", "row.Quantity * row.UnitPrice * 0.25", "derive.Vat(1,1): error CS0019"),
        ("derive.Country", "row.ShipCountry ??\n    NO", "derive.Country(2,5): error CS0103"),
        ("derive.OrderDay", "row.OrderedAt.Date.AddDays(1", "derive.OrderDay(1,29): error CS1026"),
        ("derive.Size", "row.Quantity >= 10 ? \"bulk", "derive.Size(1,22): error CS1010"),
        ("split.rejected", "row.LineTotal", "split.rejected(1,1): error CS0029"),
        ("split.good", "row.Note != \"\"", "split.good(1,5): error CS1061"),
        ("changed.high", "now.Version + later", "changed.high(1,15): error CS0103"),
        ("rejects.path", "$\"rejects/orders-{last.Versoin}.csv\"", "rejects.path(1,24): error CS1061"),
        ("save.high", "now.Version)", "save.high(1,13): error CS1002")
    ];

    /// <summary>
    /// Texts that the compiler reports in a line that Varia made, or past their end: nothing there, only a comment, a bracket too many,
    /// and a text that is never closed. In the first expression of a step and in a later one, and in a setting.
    /// </summary>
    public static readonly (string Expression, string Text, string Error)[] Unfinished =
    [
        ("derive.LineTotal", "", "derive.LineTotal(1,1): error CS1525"),
        ("derive.Country", "", "derive.Country(1,1): error CS1525"),
        ("derive.Country", "// row.ShipCountry ?? \"NO\"", "derive.Country(1,1): error CS1525"),
        ("split.good", "// row.LineTotal > 0", "split.good(1,1): error CS1525"),
        ("save.high", "", "save.high(1,1): error CS1525"),
        ("save.high", "// now.Version", "save.high(1,1): error CS1525"),
        ("derive.Vat", "(row.Quantity * 0.25m))", "derive.Vat(1,24): error CS1002"),
        ("split.rejected", "row.LineTotal <= 0)", "split.rejected(1,20): error CS1002"),
        ("derive.Size", "\"\"\"\nbulk", "derive.Size(2,5): error CS8997")
    ];
}
