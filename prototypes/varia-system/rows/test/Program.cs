using System.Data.SqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using Varia.Proof.Extensions;
using Varia.Proof.Rows;
using Varia.Proof.Rows.Test;

string work = Directory.CreateTempSubdirectory("varia-rows-").FullName;
int compiles = 0;
List<object> cases = [];
try
{
    if (args is ["cases"]) await CasesAsync();
    else if (args is ["measure"]) await MeasureAsync();
    else throw new ArgumentException("Say cases or measure.");
}
finally
{
    // Windows does not delete the files of code that is still loaded, so those few stay behind in the temporary folder.
    foreach (string file in Directory.EnumerateFiles(work, "*", SearchOption.AllDirectories))
    {
        try { File.Delete(file); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
    try { Directory.Delete(work, recursive: true); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
}

async Task CasesAsync()
{
    // Compiled before any table exists.
    string folder = await CompileAsync("Proof", [Steps.LineTotal]);
    Extension proof = Load(folder);
    IRowStep lineTotal = Step(proof, Steps.LineTotal.Name);
    string file = Path.Combine(folder, "Proof.dll");

    Case("two tables run through one compiled file, whose hash stays the same", () =>
    {
        List<string> loaded = [];
        void Loaded(object? _, AssemblyLoadEventArgs given) => loaded.Add(given.LoadedAssembly.IsDynamic || given.LoadedAssembly.Location == "" ? $"{given.LoadedAssembly.GetName().Name}, made in memory" : given.LoadedAssembly.Location);
        string before = Everything(folder);
        AppDomain.CurrentDomain.AssemblyLoad += Loaded;
        string orders = Totals(new BoundStep(lineTotal, Tables.Orders().Schema).Run(Tables.Orders())), hash = Hash(file), afterOrders = Everything(folder);
        string parcels = Totals(new BoundStep(lineTotal, Tables.Parcels().Schema).Run(Tables.Parcels()));
        AppDomain.CurrentDomain.AssemblyLoad -= Loaded;
        Same("59.9700; 0.0000; -0.0002; 99999999900000.0000; null; -3.5000; 3.9996", orders);
        Same("6.00; 22.50; null", parcels);
        Same(before, afterOrders);
        Same(before, Everything(folder));
        Same("1", compiles.ToString());
        Same(Path.GetFullPath(file), lineTotal.GetType().Assembly.Location);
        string ofDotNet = RuntimeEnvironment.GetRuntimeDirectory();
        string[] others = [.. loaded.Where(path => !path.StartsWith(ofDotNet, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))];
        Expect(others.Length == 0, $"more code was loaded: {string.Join("; ", others)}");
        return $"SHA-256 {hash[..16]}..., one compile";
    });

    foreach ((string name, Func<Batch> table) in new (string, Func<Batch>)[] { ("Orders", Tables.Orders), ("Parcels", Tables.Parcels) })
        Case($"every column of {name} comes out bit for bit, with its type and in its order", () =>
        {
            Batch input = table();
            // Before the run, and from a second copy, so that a step which changes its input is seen too.
            Dictionary<string, string[]> expected = Bits.Of(table());
            Batch output = new BoundStep(lineTotal, input.Schema).Run(input);
            SameBits(expected, Bits.Of(output), "LineTotal");
            SameBits(expected, Bits.Of(input));
            // Passing on is free only because the column is handed over and not copied.
            for (int place = 0; place < input.Columns.Count; place++) Expect(ReferenceEquals(input.Columns[place], output.Columns[place]), $"{input.Schema.Columns[place].Name} was copied");
            Same(string.Join(",", input.Schema.Columns.Select(column => column.Name).Append("LineTotal")), string.Join(",", output.Schema.Columns.Select(column => column.Name)));
            return $"{expected.Count} columns, {input.Count} rows";
        });

    Case("a wide number comes out with the digits that went in as text", () =>
    {
        Batch output = new BoundStep(lineTotal, Tables.Orders().Schema).Run(Tables.Orders());
        Column weight = output.Columns[output.Schema.Find("Weight")];
        return Same(string.Join("; ", Tables.Wide), string.Join("; ", Enumerable.Range(0, Tables.Wide.Length).Select(weight.ValueAt)));
    });

    Case("the comparison notices one lost digit, zone, type, null or letter", () =>
    {
        // Each of these goes wrong in a step that turns values into a wrong type on the way.
        (object? Right, object? Wrong)[] pairs =
        [
            (WideNumber.Parse("1234567890123456789012345678.0123456789"), (WideNumber)decimal.Parse("1234567890123456789012345678.0123456789", CultureInfo.InvariantCulture)),
            (WideNumber.Parse("1.1000000000"), WideNumber.Parse("1.1")),
            (WideNumber.Parse("1.1"), 1.1m),
            (1.50m, 1.5m),
            (Tables.Time("2026-12-26T13:14:15.1234567"), Tables.Time("2026-12-26T13:14:15.1234560")),
            (new DateTime(1, DateTimeKind.Unspecified), new DateTime(1, DateTimeKind.Utc)),
            (new DateTimeOffset(2026, 1, 1, 12, 0, 0, TimeSpan.FromHours(1)), new DateTimeOffset(2026, 1, 1, 11, 0, 0, TimeSpan.Zero)),
            (9007199254740993, (long)(double)9007199254740993),
            ("a ", "a"), ("", null), (0L, null), (false, null), (new ReadOnlyMemory<byte>([]), null),
            (new string('a', 1_000_000), new string('a', 999_999) + "b"), ("\uD83D", "\uFFFD")
        ];
        foreach ((object? right, object? wrong) in pairs) Expect(Bits.Of(right) != Bits.Of(wrong), $"{Bits.Of(right)} is taken for the same as another value");
        return $"{pairs.Length} pairs";
    });

    Case("a batch with only nulls keeps every type, and so does one without rows", () =>
    {
        foreach (int rows in new[] { 3, 0 })
        {
            ColumnType[] types = [ColumnType.Decimal(38, 10), ColumnType.DateTime2(7), ColumnType.DateTimeOffset(7), ColumnType.Text(), ColumnType.Binary(), ColumnType.Bit, ColumnType.BigInt, ColumnType.Decimal(9, 2)];
            Column Nulls(ColumnType type) => type.Kind switch
            {
                ColumnKind.Decimal when type.Precision > 28 => Tables.Of(type, new WideNumber?[rows]),
                ColumnKind.Decimal => Tables.Of(type, new decimal?[rows]),
                ColumnKind.DateTime2 => Tables.Of(type, new DateTime?[rows]),
                ColumnKind.DateTimeOffset => Tables.Of(type, new DateTimeOffset?[rows]),
                ColumnKind.Text => Tables.Text(null, new string?[rows]),
                ColumnKind.Binary => Tables.Bytes(null, new byte[]?[rows]),
                ColumnKind.Bit => Tables.Of(type, new bool?[rows]),
                _ => Tables.Of(type, new long?[rows])
            };
            Batch Input() => Tables.Make([("Quantity", Tables.Of<long>(ColumnType.BigInt, [.. Enumerable.Repeat<long?>(1, rows)])), ("UnitPrice", Tables.Of(ColumnType.Decimal(18, 4), new decimal?[rows])), .. types.Select((type, at) => ($"Extra{at}", Nulls(type)))]);
            Batch output = new BoundStep(lineTotal, Input().Schema).Run(Input());
            SameBits(Bits.Of(Input()), Bits.Of(output), "LineTotal");
            Same(string.Join(",", types.Select(type => type.ToString())), string.Join(",", output.Columns.Skip(2).SkipLast(1).Select(column => column.Type.ToString())));
            Same("decimal(28,4)", output.Columns[^1].Type.ToString());
            Same(string.Join("; ", Enumerable.Repeat("null", rows)), Totals(output));
        }
        return "3 rows and 0 rows";
    });

    Case("an added column wins over an extra one of the same name, with one warning", () =>
    {
        Batch Input() => Tables.Make(("LINETOTAL", Tables.Text(null, "old", null)), ("Quantity", Tables.Of<long>(ColumnType.BigInt, 2, 3)), ("Note", Tables.Text(null, "a", null)), ("UnitPrice", Tables.Of<decimal>(ColumnType.Decimal(18, 4), 5m, 6m)));
        var bound = new BoundStep(lineTotal, Input().Schema);
        Batch output = bound.Run(Input());
        bound.Run(Input());
        Same("Quantity bigint, Note nvarchar(max), UnitPrice decimal(18,4), LineTotal decimal(28,4)", string.Join(", ", output.Schema.Columns.Select(column => $"{column.Name} {column.Type}")));
        Same("10; 18", Totals(output));
        Same("0", new BoundStep(lineTotal, Tables.Orders().Schema).Warnings.Count.ToString());
        return Same("The source has a column LINETOTAL, and the step adds LineTotal. The one of the step is used, and the one of the source is left out.", string.Join("; ", bound.Warnings));
    });

    Case("a used column that is missing or of another kind stops before the first row", () =>
    {
        Schema missing = new(new ColumnInfo("Quantity", ColumnType.BigInt)), other = new(new ColumnInfo("UnitPrice", ColumnType.Text()), new ColumnInfo("Quantity", ColumnType.BigInt));
        Same("The source has no column UnitPrice, which the step uses.", Fault<SchemaException>(() => new BoundStep(lineTotal, missing)));
        return Same("UnitPrice is nvarchar(max) in the source, and the step was compiled for decimal(18,4).", Fault<SchemaException>(() => new BoundStep(lineTotal, other)));
    });

    Case("a used number may grow to 28 digits, and above that the step stops before the first row", () =>
    {
        // The design lets a type grow within its kind. Here it cannot, because C# has another type from 29 digits on.
        Schema With(int digits) => new(new ColumnInfo("Quantity", ColumnType.BigInt), new ColumnInfo("UnitPrice", ColumnType.Decimal(digits, 4)));
        Batch input = Tables.Make(("Quantity", Tables.Of<long>(ColumnType.BigInt, 2)), ("UnitPrice", Tables.Of<decimal>(ColumnType.Decimal(28, 4), 1.5m)));
        Same("3.0", Totals(new BoundStep(lineTotal, With(28)).Run(input)));
        Same("UnitPrice is decimal(38,4) in the source, and the step was compiled for decimal(18,4).", Fault<SchemaException>(() => new BoundStep(lineTotal, With(38))));
        return Same("UnitPrice is decimal(29,4) in the source, and the step was compiled for decimal(18,4).", Fault<SchemaException>(() => new BoundStep(lineTotal, With(29))));
    });

    Case("a used number does not shrink below 29 digits, and a longer text or finer time is taken as it is", () =>
    {
        Schema One(ColumnType type) => new(new ColumnInfo("Any", type));
        BoundStep Bind(ColumnType compiled, ColumnType given) => new(new UsesOnly(new("Any", compiled, Nullable: true)), One(given));
        // The design says that lax checks each value. This proof checks none against the type in the graph.
        Bind(ColumnType.Text(3), ColumnType.Text());
        Bind(ColumnType.DateTime2(0), ColumnType.DateTime2(7));
        return Same("Any is decimal(18,4) in the source, and the step was compiled for decimal(38,10).", Fault<SchemaException>(() => Bind(ColumnType.Decimal(38, 10), ColumnType.Decimal(18, 4))));
    });

    Case("a batch with other columns than at the start is refused", () => Same("The batch has other columns than the source had at the start.", Fault<SchemaException>(() => new BoundStep(lineTotal, Tables.Orders().Schema).Run(Tables.Parcels()))));

    await CaseAsync("code that names a column which the step does not use does not compile", async () =>
    {
        CompileResult result = await TryCompileAsync("Refused", Steps.Refused);
        Expect(!result.Succeeded && !result.Died, "it compiled");
        Expect(result.Errors.Count == 3, string.Join("; ", result.Errors));
        Expect(result.Errors.Any(error => error.StartsWith("Unknown.Answer(2,7): error CS1061", StringComparison.Ordinal)), string.Join("; ", result.Errors));
        Expect(result.Errors.Any(error => error.StartsWith("Everything.Answer(1,7): error CS1061", StringComparison.Ordinal)), string.Join("; ", result.Errors));
        Expect(result.Errors.Any(error => error.StartsWith("Hidden.Answer(1,7): error CS", StringComparison.Ordinal)), string.Join("; ", result.Errors));
        return string.Join("; ", result.Errors);
    });

    Case("the step gets the number of extra columns, but no way to their names or values except Extra", () =>
    {
        const BindingFlags open = BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly;
        string Members(Type type) => string.Join(", ", type.GetMembers(open).Where(member => member is not MethodInfo { IsSpecialName: true }).Select(member => member.Name).Order(StringComparer.Ordinal));
        Same("Added, Count, Extra, ExtraCount, Used", Members(typeof(StepBatch)));
        Same("Get, Of", Members(typeof(ExtraColumns)));
        return Same("Extra, Quantity, UnitPrice", Members(lineTotal.GetType().GetNestedType("Row_")!));
    });

    Extension asking = Load(await CompileAsync("Asking", Steps.Asking, helpers: Steps.Helpers));
    // Without optimization the compiled code looks different, and fixed text must be found there too.
    Extension debug = Load(await CompileAsync("AskingDebug", Steps.Asking, debug: true, Steps.Helpers));

    Case("row.Extra.Get finds a value by name and type", () =>
    {
        string[] answers = Answers(asking, "ByName");
        Same($"|1|1|True|{new DateTime(2000, 3, 1).Ticks - 1}|05:45:00|1", answers[6]);
        return Same("9999999999999999999999999999.9999999999|9223372036854775807|3|True|3155378975999999999|14:00:00|3000000", answers[0]);
    });

    Case("row.Extra.Of finds columns by type and never lists the used ones", () => Same("OrderNo:nvarchar(20),Letter:nvarchar(max),RowNo=9223372036854775807,RowNo", Answers(asking, "ByType")[0]));

    Case("code can write into extra columns, and neither the source nor another column changes", () =>
    {
        Batch input = Tables.Orders();
        Batch output = new BoundStep(Step(asking, "Trim"), input.Schema).Run(input);
        SameBits(Bits.Of(Tables.Orders()), Bits.Of(input));
        Dictionary<string, string[]> expected = Bits.Of(input), found = Bits.Of(output);
        expected["OrderNo"] = Bits.Of(Tables.Make(("OrderNo", Tables.Text(20, "A-1", "a-1", "", "Ünï-漢字", "\0", null, "x"))))["OrderNo"];
        expected["RowNo"][2 + 4] = Bits.Of(-5L);
        expected["Letter"][2 + 6] = Bits.Of("line\r\nline");
        SameBits(expected, found, "Answer");
        Same("OrderNo,Letter,RowNo", string.Join(",", input.Schema.Columns.Where((_, place) => !ReferenceEquals(input.Columns[place], output.Columns[place])).Select(column => column.Name)));
        return Same("a-1", (string?)output.Columns[^1].ValueAt(1));
    });

    foreach ((string build, Extension from) in new[] { ("", asking), (" in a debug build", debug) })
        Case($"a wrong type or name in fixed text is an error before the first row{build}", () =>
        {
            // Making a BoundStep takes no rows, so none can have run.
            string Before(string step) => Fault<SchemaException>(() => new BoundStep(Step(from, step), Tables.Orders().Schema));
            Same("Weight is decimal(38,10), which is WideNumber in C#, and the code asks for Decimal.", Before("WrongType"));
            Same("RowNo is bigint, which is Int64 in C#, and the code asks for Int32.", Before("WrongNullable"));
            Same("Weight is decimal(38,10), which is WideNumber in C#, and the code asks for String.", Before("WrongConstant"));
            Same("Paid is bit, which is Boolean in C#, and the code asks for String.", Before("WrongInBranch"));
            Same("There is no extra column Discount.", Before("Missing"));
            return Same("There is no extra column Quantity. The step uses it by name: write row.Quantity.", Before("NamedAnyway"));
        });

    Case("the same compiled code is wrong for one table and right for another", () =>
    {
        // The type comes from the table and not from its values, which are all null here.
        Batch right = Tables.Make(("Quantity", Tables.Of<long>(ColumnType.BigInt, 1)), ("Weight", Tables.Of(ColumnType.Decimal(9, 2), new decimal?[] { 1.25m })));
        Batch wrong = Tables.Make(("Quantity", Tables.Of<long>(ColumnType.BigInt, 1)), ("Weight", Tables.Of(ColumnType.Decimal(38, 10), new WideNumber?[] { null })));
        IRowStep step = Step(asking, "WrongType");
        Fault<SchemaException>(() => new BoundStep(step, wrong.Schema));
        return Same("1.25", (string?)new BoundStep(step, right.Schema).Run(right).Columns[^1].ValueAt(0));
    });

    Case("a wrong type under a worked-out name is an error at the row that asks", () =>
    {
        foreach (Extension from in new[] { asking, debug })
        {
            Same("Row 2: Weight is decimal(38,10), which is WideNumber in C#, and the code asks for String.", Fault<BadRowException>(() => Answers(from, "WrongAtRow")));
            Same("Row 0: Weight is decimal(38,10), which is WideNumber in C#, and the code asks for String.", Fault<BadRowException>(() => Answers(from, "WrongInVariable")));
            Same("4000000", Answers(from, "RightAtRow")[0]);
        }
        return "row 2";
    });

    foreach ((string build, Extension from) in new[] { ("", asking), (" in a debug build", debug) })
    {
        string Before(string step) => Fault<SchemaException>(() => new BoundStep(Step(from, step), Tables.Orders().Schema));
        Case($"a wrong type in fixed text inside a generic helper or another class is an error before the first row{build}", () =>
        {
            const string weight = "Weight is decimal(38,10), which is WideNumber in C#, and the code asks for String.";
            foreach (string step in new[] { "WrongInGeneric", "WrongInOneOfTwo", "WrongByInterface" }) Same(weight, Before(step));
            Same("Paid is bit, which is Boolean in C#, and the code asks for String.", Before("WrongElsewhere"));
            Same("Scan is varbinary(max), which is ReadOnlyMemory`1 in C#, and the code asks for String.", Before("WrongInStart"));
            Same("PlacedAt is datetime2(7), which is DateTime in C#, and the code asks for String.", Before("WrongInObject"));
            Same("RowNo is bigint, which is Int64 in C#, and the code asks for String.", Before("WrongInLoop"));
            // The class of the helpers also asks for a column that no table has, in a method that this step does not reach.
            Expect(Answers(from, "RightElsewhere")[0].StartsWith("9999999999999999999999999999.9999999999", StringComparison.Ordinal), "another answer");
            return "7 steps";
        });

        Case($"row.Extra.Get without a name that can be seen is refused before the first row{build}", () =>
        {
            foreach (string step in new[] { "HandedOver", "InTree" }) Expect(Before(step).StartsWith("The code hands over row.Extra.Get<String> without a name, or puts it into an expression tree", StringComparison.Ordinal), Before(step));
            Same("A-1", Answers(from, "RightHandedOver")[1].Trim().ToUpperInvariant());
            return Same("The generic code of the step has no end, so row.Extra cannot be checked before the first row.", Before("Endless"));
        });
    }

    Case("a Derive takes a used column named Row, and refuses names that it cannot take", () =>
    {
        Batch input = Tables.Make(("Row", Tables.Of<long>(ColumnType.BigInt, 5)));
        Same("5", (string?)new BoundStep(Step(asking, "NamedRow"), input.Schema).Run(input).Columns[^1].ValueAt(0));
        string Refused(string used, string added = "Answer") => Fault<ArgumentException>(() => new DeriveStep("Any", [new(used, ColumnType.BigInt, Nullable: false)], [new(added, ColumnType.BigInt, "1")]).Source());
        foreach (string own in new[] { "Extra", "Row_", "rows_", "row_", "used0_" }) Same($"A used column cannot be named {own}.", Refused(own));
        foreach (string odd in new[] { "Order No", "Straße" }) Same($"{odd} cannot be a name in C#.", Refused(odd));
        return Same("Quantity is used or added twice.", Refused("Quantity", "Quantity"));
    });

    Case("an empty value for code that cannot take one is an error at its row", () =>
    {
        Same("Row 2: Paid is empty here. Ask for Boolean? if it may be.", Fault<BadRowException>(() => Answers(asking, "EmptyAtRow")));
        return Same("Row 4: UnitPrice is empty.", Fault<BadRowException>(() => Answers(asking, "NoneEmpty")));
    });

    Case("a whole number that grows too large is an error and does not wrap round", () => Expect(Fault<BadRowException>(() => Answers(asking, "TooLarge")).StartsWith("Row 3: ", StringComparison.Ordinal), "another row"));

    Case("a step uses, compares and adds a wide number", () =>
    {
        Batch output = new BoundStep(Step(asking, "Compare"), Tables.Orders().Schema).Run(Tables.Orders());
        Same("True,False,False,True,False,False,False", string.Join(",", Enumerable.Range(0, 7).Select(output.Columns[^2].ValueAt)));
        return Same(string.Join("; ", Bits.Of(output)["Weight"]), string.Join("; ", Bits.Of(output)["Same"]));
    });

    Case("wide numbers compare and print like SQL Server's own type in .NET", CompareWithSqlDecimal);

    Case("a value that would lose something is refused and never rounded", () =>
    {
        void Refused<T>(ColumnType type, T value) => Fault<ArgumentException>(() => new Column<T>(type, [value]));
        Refused(ColumnType.Decimal(9, 2), 1.234m);
        Refused(ColumnType.Decimal(9, 2), 10_000_000m);
        Refused(ColumnType.Decimal(28, 0), decimal.MaxValue);
        Refused(ColumnType.Decimal(38, 10), WideNumber.Parse("0.00000000001"));
        Refused(ColumnType.Decimal(38, 10), WideNumber.Parse("10000000000000000000000000000"));
        Refused(ColumnType.Decimal(30, 10), WideNumber.Parse("100000000000000000000.0000000000"));
        Refused(ColumnType.DateTime2(3), Tables.Time("2026-12-26T13:14:15.1234000"));
        Refused(ColumnType.DateTimeOffset(0), new DateTimeOffset(1, TimeSpan.Zero));
        Refused(ColumnType.Text(3), "four");
        Refused(ColumnType.Binary(1), new ReadOnlyMemory<byte>([1, 2]));
        Refused(ColumnType.BigInt, 1);
        Same("9999999.99", new Column<decimal>(ColumnType.Decimal(9, 2), [9_999_999.99m]).ValueAt(0)!.ToString()!);
        Same("9999999999999999999999999999", new Column<decimal>(ColumnType.Decimal(28, 0), [9999999999999999999999999999m]).ValueAt(0)!.ToString()!);
        Fault<OverflowException>(() => new WideNumber(Int128.MaxValue, 0));
        return "11 values";
    });
    await File.WriteAllTextAsync(Environment.GetEnvironmentVariable("VARIA_PROOF_CASES") ?? "cases.json", JsonSerializer.Serialize(cases));
}

string CompareWithSqlDecimal()
{
    var random = new Random(1114);
    List<(WideNumber Ours, SqlDecimal Theirs)> numbers = [];
    foreach (string text in new[] { "0", "-0", "0.00", "1", "1.0", "-1", "00.5", "0.50", "99999999999999999999999999999999999999", "-99999999999999999999999999999999999999", "0.00000000000000000000000000000000000001", "1.0000000000000000000000000000000000000" }) numbers.Add((WideNumber.Parse(text), SqlDecimal.Parse(text)));
    for (int made = 0; made < 400; made++)
    {
        int digits = random.Next(1, 39), scale = random.Next(0, digits + 1);
        string text = new([.. Enumerable.Range(0, digits).Select(_ => (char)('0' + random.Next(made % 3 == 0 ? 2 : 10)))]);
        text = (random.Next(2) == 0 ? "-" : "") + (scale == digits ? "0" : text[..^scale]) + (scale == 0 ? "" : "." + text[^scale..]);
        numbers.Add((WideNumber.Parse(text), SqlDecimal.Parse(text)));
    }
    foreach ((WideNumber ours, SqlDecimal theirs) in numbers) Same(theirs.ToString(), ours.ToString());
    int equal = 0;
    // Two numbers that need more than 38 digits side by side cannot be compared by the other type, so it gets help there.
    foreach ((WideNumber left, SqlDecimal theirLeft) in numbers)
        foreach ((WideNumber right, SqlDecimal theirRight) in numbers)
        {
            int expected = Math.Sign(Fraction(theirLeft).CompareTo(Fraction(theirRight)));
            Expect(Math.Sign(left.CompareTo(right)) == expected, $"{left} against {right}");
            Expect((left == right) == (expected == 0) && (left < right) == (expected < 0) && (left >= right) == (expected >= 0), $"{left} against {right}");
            if (expected != 0) continue;
            Expect(left.GetHashCode() == right.GetHashCode(), $"{left} and {right} are equal with different hashes");
            equal++;
        }
    Expect(equal > numbers.Count, "no two numbers with other zeros were equal");
    foreach (string text in new[] { "", "-", ".", "1.", ".5", "+1", "1e3", " 1", "1,000", "1.2.3", "--1", "1.-2", "٣", "100000000000000000000000000000000000000" }) Expect(!WideNumber.TryParse(text, out _), $"\"{text}\" was read as a number");
    Expect(WideNumber.Parse("1.5") == 1.50m && WideNumber.Parse("79228162514264337593543950335") == decimal.MaxValue && WideNumber.Parse("-0.0000000000000000000000000001") == -0.0000000000000000000000000001m, "an ordinary decimal changed");
    return $"{numbers.Count} numbers, each against each";

    static System.Numerics.BigInteger Fraction(SqlDecimal number)
    {
        System.Numerics.BigInteger digits = 0;
        foreach (int part in number.Data.Reverse()) digits = (digits << 32) + (uint)part;
        return (number.IsPositive ? digits : -digits) * System.Numerics.BigInteger.Pow(10, 38 - number.Scale);
    }
}

// The times decide nothing. They show whether extra columns cost something, and how much one costs that the code asks for.
async Task MeasureAsync()
{
    const int rows = 10_000, batches = 200, rounds = 15;
    Console.WriteLine($"{RuntimeInformation.OSDescription}, {RuntimeInformation.ProcessArchitecture}, {Environment.ProcessorCount} processors, .NET {Environment.Version}");
    Console.WriteLine($"{rows} rows in a batch, {batches} batches in a round, {rounds} rounds. Middle and worst, in ns per row.");
    Extension timed = Extension.Load(await CompileAsync("Timed", [Steps.LineTotal, Steps.WithOneAsk, Steps.ReadsText, Steps.TrimsText]), shared: [typeof(IRowStep).Assembly], canUnload: false);
    var runs = new List<(string Name, BoundStep Step, Batch Input, List<double> Times)>();
    foreach (int extra in new[] { 0, 10, 40 })
    {
        Batch input = Wide(rows, extra);
        runs.Add(($"{extra} extra columns, none asked for", new BoundStep(Step(timed, Steps.LineTotal.Name), input.Schema), input, []));
        if (extra > 0) runs.Add(($"{extra} extra columns, one read by name", new BoundStep(Step(timed, Steps.WithOneAsk.Name), input.Schema), input, []));
        runs.Add(($"{extra} extra columns, those with text read by type", new BoundStep(Step(timed, Steps.ReadsText.Name), input.Schema), input, []));
        runs.Add(($"{extra} extra columns, those with text trimmed", new BoundStep(Step(timed, Steps.TrimsText.Name), input.Schema), input, []));
    }
    // In turn, so that a busy moment does not hit only one of them. The first rounds let .NET finish its own compile.
    for (int round = -5; round < rounds; round++)
        foreach (var run in runs)
        {
            long begin = Stopwatch.GetTimestamp();
            for (int batch = 0; batch < batches; batch++) run.Step.Run(run.Input);
            double time = Stopwatch.GetElapsedTime(begin).TotalNanoseconds / rows / batches;
            if (round >= 0) run.Times.Add(time);
        }
    // Only the arithmetic, over two plain lists, to see how much of the time it takes.
    long[] quantity = [.. Enumerable.Range(0, rows).Select(row => (long)row % 100)];
    decimal[] price = [.. Enumerable.Range(0, rows).Select(row => row / 100m)], total = new decimal[rows];
    List<double> plain = [];
    for (int round = -5; round < rounds; round++)
    {
        long begin = Stopwatch.GetTimestamp();
        for (int batch = 0; batch < batches; batch++) Multiply(quantity, price, total);
        if (round >= 0) plain.Add(Stopwatch.GetElapsedTime(begin).TotalNanoseconds / rows / batches);
    }
    Console.WriteLine($"only the multiplication, over two lists: {plain.Order().ElementAt(rounds / 2):0.0}, at most {plain.Max():0.0}");
    foreach (var run in runs) Console.WriteLine($"{run.Name}: {run.Times.Order().ElementAt(rounds / 2):0.0}, at most {run.Times.Max():0.0}");
}

static void Multiply(long[] quantity, decimal[] price, decimal[] total)
{
    for (int row = 0; row < total.Length; row++) total[row] = quantity[row] * price[row];
}

static Batch Wide(int rows, int extra)
{
    Column One(int at) => (at % 5) switch
    {
        0 => new Column<WideNumber>(ColumnType.Decimal(38, 10), [.. Enumerable.Range(0, rows).Select(row => new WideNumber(row, 10))]),
        1 => new Column<long>(ColumnType.BigInt, [.. Enumerable.Range(0, rows).Select(row => (long)row)]),
        2 => new Column<string>(ColumnType.Text(20), [.. Enumerable.Range(0, rows).Select(row => $"text {row}")]),
        3 => new Column<DateTime>(ColumnType.DateTime2(7), [.. Enumerable.Range(0, rows).Select(row => new DateTime(row))]),
        _ => new Column<bool>(ColumnType.Bit, new bool[rows], [.. Enumerable.Range(0, rows).Select(row => row % 3 == 0)])
    };
    return Tables.Make([
        ("Quantity", new Column<long>(ColumnType.BigInt, [.. Enumerable.Range(0, rows).Select(row => (long)row % 100)])),
        ("UnitPrice", new Column<decimal>(ColumnType.Decimal(18, 4), [.. Enumerable.Range(0, rows).Select(row => row / 100m)])),
        .. Enumerable.Range(0, extra).Select(at => ($"Extra{at}", One(at)))]);
}

// --- Compiling and running the steps ---

async Task<CompileResult> TryCompileAsync(string name, DeriveStep[] steps, bool debug = false, string helpers = "")
{
    string source = Directory.CreateDirectory(Path.Combine(work, $"{name}-source")).FullName;
    foreach (DeriveStep step in steps) await File.WriteAllTextAsync(Path.Combine(source, $"{step.Name}.cs"), step.Source());
    if (helpers.Length > 0) await File.WriteAllTextAsync(Path.Combine(source, "Helpers.cs"), helpers);
    compiles++;
    return await Compiler.CompileAsync(new CompileRequest { Name = name, Sources = Directory.GetFiles(source), Output = Path.Combine(work, name), Shared = [typeof(IRowStep).Assembly.Location], Debug = debug });
}

// The folder of the compiled file.
async Task<string> CompileAsync(string name, DeriveStep[] steps, bool debug = false, string helpers = "") =>
    await TryCompileAsync(name, steps, debug, helpers) is { Succeeded: false } result ? throw new InvalidOperationException(string.Join("; ", result.Errors)) : Path.Combine(work, name);

static Extension Load(string folder) => Extension.Load(folder, shared: [typeof(IRowStep).Assembly]);

static IRowStep Step(Extension from, string name) => (IRowStep)Activator.CreateInstance(from.Assembly.GetType(name, throwOnError: true)!)!;

static string[] Answers(Extension from, string step)
{
    Batch input = Tables.Orders();
    Column answer = new BoundStep(Step(from, step), input.Schema).Run(input).Columns[^1];
    return [.. Enumerable.Range(0, input.Count).Select(row => (string?)answer.ValueAt(row) ?? "null")];
}

static string Totals(Batch output)
{
    Column total = output.Columns[output.Schema.Find("LineTotal")];
    return string.Join("; ", Enumerable.Range(0, output.Count).Select(row => ((decimal?)total.ValueAt(row))?.ToString(CultureInfo.InvariantCulture) ?? "null"));
}

static string Hash(string file) => Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(file)));

// The names, hashes and times of all files, so that a file which was written again with the same bytes is seen too.
static string Everything(string folder) => string.Join("\n", Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories).Order(StringComparer.Ordinal).Select(file => $"{Path.GetFileName(file)} {Hash(file)} {File.GetLastWriteTimeUtc(file):O}"));

// --- Cases ---

void Case(string name, Func<string> run) => CaseAsync(name, () => Task.FromResult(run())).GetAwaiter().GetResult();

async Task CaseAsync(string name, Func<Task<string>> run)
{
    string detail;
    bool passed;
    try { (detail, passed) = (await run(), true); }
    catch (Exception error) { (detail, passed) = (error is CaseFailed ? error.Message : error.ToString(), false); }
    cases.Add(new { name, passed, detail = detail.Length > 1500 ? detail[..1500] : detail });
}

static string Expect(bool holds, string otherwise) => holds ? "" : throw new CaseFailed(otherwise);

static string Same(string expected, string? found) => expected == found ? expected : throw new CaseFailed($"expected {expected}, found {found}");

static void SameBits(Dictionary<string, string[]> expected, Dictionary<string, string[]> found, string added = "")
{
    Same(string.Join(",", expected.Keys), string.Join(",", found.Keys.Where(name => name != added)));
    foreach ((string name, string[] bits) in expected)
        for (int at = 0; at < Math.Max(bits.Length, found[name].Length); at++)
            if (bits.ElementAtOrDefault(at) != found[name].ElementAtOrDefault(at)) throw new CaseFailed($"{name}, {(at < 2 ? "type" : $"row {at - 2}")}: expected {bits.ElementAtOrDefault(at)}, found {found[name].ElementAtOrDefault(at)}");
}

static string Fault<T>(Action run) where T : Exception
{
    try { run(); }
    catch (T error) { return error.Message; }
    throw new CaseFailed($"no {typeof(T).Name} came");
}

/// <summary>A step that is only bound to a source.</summary>
internal sealed class UsesOnly(UsedColumn column) : IRowStep
{
    public IReadOnlyList<UsedColumn> Uses { get; } = [column];
    public IReadOnlyList<ColumnInfo> Adds { get; } = [];
    public void Run(StepBatch rows) { }
}

internal sealed class CaseFailed(string why) : Exception(why);
