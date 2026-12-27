using System.Collections;
using System.Reflection;
using System.Reflection.Metadata;
using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Emit;
using Varia.Proof.FunctionEditor;

// Compiles the C# that the drawings gave, and runs it on ten rows whose results were worked out by hand: Test <rows.json>
string made = Environment.GetEnvironmentVariable("VARIA_PROOF_OUT")!, compile = Path.Combine(made, "compile");
var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
List<Case> cases = [];
void Check(string name, bool passed, string? detail = null) => cases.Add(new(name, passed, passed ? null : detail));

ExpectedRow[] rows = JsonSerializer.Deserialize<ExpectedRow[]>(File.ReadAllText(args[0]), web)!;
Place[] PlacesOf(string name) => JsonSerializer.Deserialize<Place[]>(File.ReadAllText(Path.Combine(compile, $"{name}.places.json")), web)!;

// --- The Function that was drawn by mouse. The page has checked that the one by keyboard is the same. ---
Compiled drawn = Compiler.Compile(File.ReadAllText(Path.Combine(made, "drawn-by-mouse.cs")));
Check("the C# of price-line compiles without an error or a warning", drawn.Messages.Count == 0, string.Join("; ", drawn.Messages));
Check("there are ten rows", rows.Length == 10);
Outcome outcome = Run(drawn, rows);
for (int at = 0; at < rows.Length; at++)
    Check($"row {at + 1}: {rows[at].Quantity} * {rows[at].UnitPrice}, \"{rows[at].DiscountCodes}\", tax {rows[at].TaxRate}% gives {rows[at].NetAmount:0.00}", outcome.Nets.Count == 10 && outcome.Nets[at] == rows[at].NetAmount, outcome.Text(at));
Check("the result priced is 10", outcome.Priced == 10, outcome.Text(null));
Check("the ten rows come out with what came in", outcome.SameLines);

// --- The rows can tell a wrong order or a missing branch ---
foreach (string name in (string[])["no-branch", "loop-last", "count-in-the-loop"])
{
    Compiled other = Compiler.Compile(File.ReadAllText(Path.Combine(compile, $"{name}.cs")));
    if (other.Messages.Count > 0) { Check($"the drawing with the mistake \"{name}\" compiles", false, string.Join("; ", other.Messages)); continue; }
    Outcome bad = Run(other, rows);
    int[] different = [.. Enumerable.Range(0, 10).Where(at => bad.Nets.Count != 10 || bad.Nets[at] != rows[at].NetAmount).Select(at => at + 1)];
    Console.WriteLine($"{name}: compiles, and is wrong in {(different.Length == 0 ? "no row" : $"rows {string.Join(", ", different)}")}, priced {bad.Priced}");
    Check($"the ten rows find the mistake \"{name}\"", different.Length > 0 || bad.Priced != 10);
}

// --- Stop, and a value that does not fit ---
using (var stopped = new CancellationTokenSource())
{
    stopped.Cancel();
    Check("Stop ends the loop", Fails<OperationCanceledException>(() => Run(drawn, rows, stopped.Token)));
}
Check("a net amount with too many digits is an error, as in SQL Server", Fails<OverflowException>(() => Run(drawn, [new(1_000_000_000, 1_000_000_000m, "", 0, 0)])));

// --- From the C# back to the drawing ---
Place[] places = PlacesOf("PriceLine");
SequencePoint[] points = drawn.PointsOf("OnRow");
// The stop of the loop belongs to nobody's node, and a brace is no statement.
string[] lines = drawn.Source.Split('\n');
string[] unknown = [.. points.Where(point => Place.At(places, point.StartLine, point.StartColumn) is null && point.EndColumn - point.StartColumn > 1 && !lines[point.StartLine - 1].Contains("stop.Throw")).Select(point => lines[point.StartLine - 1].Trim())];
Check("each place where a debugger can stop leads to a node", points.Length > 0 && unknown.Length == 0, string.Join("; ", unknown));
string[] never = [.. places.Where(place => place.Input is null && place.Node != "on-row" && !points.Any(point => point.StartLine == place.Line)).Select(place => place.Node)];
Check("a debugger can stop at the C# of each node", never.Length == 0, string.Join(", ", never));

Compiled typing = Compiler.Compile(File.ReadAllText(Path.Combine(compile, "typing-mistake.cs")));
Place?[] found = [.. typing.Messages.Select(message => Place.Of(PlacesOf("typing-mistake"), message))];
Check("a typing mistake in the C# of a node is an error at that node", typing.Assembly is null && found.Length == 1 && found[0] is { Node: "set", Input: "value" }, string.Join("; ", typing.Messages));

int whole = 0, noted = 0;
List<string> lost = [], names = [];
foreach (string file in Directory.EnumerateFiles(compile, "*.cs").Order(StringComparer.Ordinal))
{
    string name = Path.GetFileNameWithoutExtension(file);
    Compiled one = Compiler.Compile(File.ReadAllText(file));
    if (one.Messages.Count == 0) whole++; else noted++;
    lost.AddRange(one.Messages.Where(message => Place.Of(PlacesOf(name), message) is null).Select(message => $"{name}: {message}"));
    if (name.StartsWith("name-", StringComparison.Ordinal)) names.Add(string.Join("; ", one.Messages.Select(message => $"{name}: {message}")));
}
Console.WriteLine($"{whole} Functions compile without a message. {noted} have messages, such as a variable that does not exist");
Check("every message of the compiler for a random Function leads to a node", whole > 0 && noted > 0 && lost.Count == 0, string.Join("; ", lost.Take(4)));
Check("every name of a column or a Function that the page takes compiles without a message", names.Count > 0 && names.All(text => text.Length == 0), string.Join("; ", names.Where(text => text.Length > 0).Take(4)));

foreach (Case one in cases.Where(one => !one.Passed)) Console.WriteLine($"FAILED {one.Name}: {one.Detail}");
File.WriteAllText(Environment.GetEnvironmentVariable("VARIA_PROOF_CASES")!, JsonSerializer.Serialize(cases, web));

static bool Fails<T>(Action action) where T : Exception
{
    try { action(); return false; } catch (T) { return true; }
}

// Calls OnRow once for each row, through reflection because its types were made just now.
static Outcome Run(Compiled function, ExpectedRow[] rows, CancellationToken stop = default)
{
    Type type = function.Assembly!.GetTypes().Single(type => type.Name == "PriceLine"), line = type.GetNestedType("Line")!, row = type.GetNestedType("Row")!;
    object output = Activator.CreateInstance(typeof(Collected<>).MakeGenericType(row))!;
    var sent = (IList)output.GetType().GetProperty("Rows")!.GetValue(output)!;
    var priced = new Sum();
    List<object> came = [];
    foreach (ExpectedRow one in rows)
    {
        object given = Activator.CreateInstance(line, one.Quantity, one.UnitPrice, one.DiscountCodes, one.TaxRate)!;
        came.Add(given);
        type.GetMethod("OnRow")!.Invoke(null, BindingFlags.DoNotWrapExceptions, null, [given, output, priced, stop], null);
    }
    object?[] all = [.. sent.Cast<object>()];
    return new([.. all.Select(item => (decimal)row.GetProperty("NetAmount")!.GetValue(item)!)], priced.Total, came.SequenceEqual(all.Select(item => row.GetProperty("Line")!.GetValue(item)!)));
}

internal sealed record Case(string Name, bool Passed, string? Detail);
internal sealed record ExpectedRow(int Quantity, decimal UnitPrice, string DiscountCodes, decimal TaxRate, decimal NetAmount);
internal sealed record Outcome(IReadOnlyList<decimal> Nets, long Priced, bool SameLines)
{
    public string Text(int? row) => row is { } at && at < Nets.Count ? $"gave {Nets[at]}" : $"{Nets.Count} rows, priced {Priced}";
}
internal sealed class Collected<T> : IOutput<T>
{
    public List<T> Rows { get; } = [];
    public void Send(T row) => Rows.Add(row);
}

/// <summary>Where the C# of a node stands. It is what write.ts writes.</summary>
internal sealed record Place(string Node, string? Input, int Line, int Column, int EndLine, int EndColumn)
{
    /// <summary>The smallest place around a position.</summary>
    public static Place? At(Place[] places, int line, int column) => places.LastOrDefault(place => place.Line == line && place.Column <= column && column < place.EndColumn);
    public static Place? Of(Place[] places, Diagnostic message)
    {
        FileLinePositionSpan span = message.Location.GetLineSpan();
        return At(places, span.StartLinePosition.Line + 1, span.StartLinePosition.Character + 1);
    }
}

internal sealed record Compiled(string Source, IReadOnlyList<Diagnostic> Messages, Assembly? Assembly, byte[] Symbols)
{
    /// <summary>The places in a method where a debugger can stop.</summary>
    public SequencePoint[] PointsOf(string method)
    {
        int token = Assembly!.GetTypes().SelectMany(type => type.GetMethods()).Single(one => one.Name == method).MetadataToken;
        using MetadataReaderProvider provider = MetadataReaderProvider.FromPortablePdbImage([.. Symbols]);
        MetadataReader reader = provider.GetMetadataReader();
        var handle = (MethodDefinitionHandle)System.Reflection.Metadata.Ecma335.MetadataTokens.EntityHandle(token);
        return [.. reader.GetMethodDebugInformation(handle).GetSequencePoints().Where(point => !point.IsHidden)];
    }
}

internal static class Compiler
{
    // The usual names of a .NET project, as its ImplicitUsings bring them.
    private const string Usings = "global using System; global using System.Collections.Generic; global using System.Linq; global using System.Threading; global using System.Threading.Tasks;";
    private static readonly MetadataReference[] References =
        [.. ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!).Split(Path.PathSeparator).Select(file => MetadataReference.CreateFromFile(file))];

    public static Compiled Compile(string source)
    {
        var parse = new CSharpParseOptions(LanguageVersion.Latest);
        // Every warning that the compiler has, also the ones that came with later versions.
        var options = new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions: NullableContextOptions.Enable, optimizationLevel: OptimizationLevel.Debug, warningLevel: 9999);
        CSharpCompilation compilation = CSharpCompilation.Create($"Drawn{Guid.NewGuid():N}",
            [CSharpSyntaxTree.ParseText(source, parse, "Function.cs", Encoding.UTF8), CSharpSyntaxTree.ParseText(Usings, parse, "Usings.cs", Encoding.UTF8)], References, options);
        using MemoryStream assembly = new(), symbols = new();
        EmitResult result = compilation.Emit(assembly, symbols, options: new EmitOptions(debugInformationFormat: DebugInformationFormat.PortablePdb));
        return new(source, [.. result.Diagnostics.Where(message => message.Severity >= DiagnosticSeverity.Warning)], result.Success ? Assembly.Load(assembly.ToArray()) : null, symbols.ToArray());
    }
}
