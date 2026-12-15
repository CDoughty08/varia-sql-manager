using System.Globalization;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Xml;
using System.Xml.Linq;

namespace Varia.Backend.Plans;

internal sealed record PlanParseArgs(string Xml, string Encoding);
internal sealed record PlanProperty(string Name, string Value);
internal sealed class PlanNode
{
    public required string Id { get; init; }
    public string? ParentId { get; init; }
    public required string NodeId { get; init; }
    public required string PhysicalOp { get; init; }
    public required string LogicalOp { get; init; }
    public string Object { get; set; } = "";
    public double? EstimatedRows { get; init; }
    public double? EstimatedCost { get; init; }
    public double? ActualRows { get; set; }
    public double? ElapsedMs { get; set; }
    public double? CpuMs { get; set; }
    public double? Executions { get; set; }
    public List<string> Warnings { get; } = [];
    public List<PlanProperty> Properties { get; } = [];
    // Completeness travels with the value: a shortened field is evidence of its retained prefix only, never of equality.
    // True or absent. Identity covers the operator names and object; details cover properties, warnings and diagnostics.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public bool? IdentityShortened { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public bool? DetailsShortened { get; set; }
    // Live frames cannot refresh details; optional payloads also yield when the reply budget needs the legacy graph.
    [JsonIgnore] public OperatorDiagnostics Diagnostics { get; } = new();
    [JsonPropertyName("diagnostics"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public OperatorDiagnostics? DiagnosticPayload => Diagnostics.RuntimeDetailsAvailable ? Diagnostics : null;
}
internal sealed class PlanStatement
{
    public string? StatementId { get; init; }
    public string? QueryHash { get; init; }
    public required string Id { get; init; }
    public required string Text { get; init; }
    public required string Type { get; init; }
    public double? EstimatedCost { get; init; }
    public List<string> Warnings { get; } = [];
    public List<PlanNode> Nodes { get; } = [];
    // True or absent, as on PlanNode. Text covers the statement text and type; details cover warnings and diagnostics.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public bool? TextShortened { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public bool? DetailsShortened { get; set; }
    [JsonIgnore] public StatementDiagnostics Diagnostics { get; } = new();
    internal bool IncludeDiagnostics { get; set; } = true;
    [JsonPropertyName("diagnostics"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public StatementDiagnostics? DiagnosticPayload => IncludeDiagnostics ? Diagnostics : null;
}
internal sealed record PlanDocument(string Version, string Build, List<PlanStatement> Statements, List<string> Notices)
{
    // Sampler only. The public graph keeps the same bounded scalar fields as a captured plan.
    [JsonIgnore] internal string? LiveLiteralDigest { get; init; }
}

/// <summary>Showplan is data: never execute it, resolve entities, load a schema or include SQL/names in an error.</summary>
internal static class PlanParser
{
    public const int Characters = 8_388_608, CompressedBytes = 2_097_152, Nodes = 10_000, Statements = 512, Depth = 256,
        Properties = 64, Text = 1_048_576, ReplyBytes = 12_582_912;
    private const string Namespace = "http://schemas.microsoft.com/sqlserver/2004/07/showplan";
    internal static readonly XName ShowplanName = XName.Get("ShowPlanXML", Namespace);
    private readonly record struct HiddenKey(string Element, string Thread, string Attribute);
    private static RequestException Limit() => new("INVALID_PARAMS", "This execution plan exceeds the viewer's size, depth or operator limit. Open its XML source to inspect it.");

    public static PlanDocument Read(PlanParseArgs args, CancellationToken token)
    {
        if (args.Encoding != "gzip" || string.IsNullOrEmpty(args.Xml) || args.Xml.Length > (CompressedBytes + 2) / 3 * 4) throw Limit();
        try
        {
            var bytes = Convert.FromBase64String(args.Xml);
            if (bytes.Length > CompressedBytes) throw Limit();
            using var compressed = new MemoryStream(bytes, writable: false);
            using var unzip = new GZipStream(compressed, CompressionMode.Decompress);
            using var reader = new StreamReader(unzip, new UTF8Encoding(false, true), detectEncodingFromByteOrderMarks: false, bufferSize: 8192);
            return Parse(reader, token);
        }
        catch (Exception error) when (error is FormatException or InvalidDataException or DecoderFallbackException)
        { throw new RequestException("INVALID_PARAMS", "The execution plan input could not be read."); }
    }

    internal static PlanDocument Parse(TextReader input, CancellationToken token = default, bool includeDiagnostics = true)
    {
        try
        {
            using var xml = XmlReader.Create(input, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null,
                MaxCharactersInDocument = Characters, IgnoreComments = true, IgnoreProcessingInstructions = true });
            var statements = new List<PlanStatement>();
            var scopes = new Stack<(int Depth, PlanStatement? Statement, PlanNode? Node, bool Warning, List<HiddenKey>? Hidden)>();
            PlanStatement? statement = null;
            PlanNode? node = null;
            List<HiddenKey>? hidden = null;
            using var literals = includeDiagnostics ? null : IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var warning = false;
            var found = false;
            var version = "";
            var build = "";
            var count = 0;
            var remaining = Text;
            var stagedRemaining = Text;
            // Counted, not flagged: a change across one element attributes the loss to the statement or operator that owns it.
            var omissions = 0;
            // Properties keep the first value of a repeated attribute by design; the structured diagnostics carry the repeats.
            // That is worth the notice but is not a shortened field, or nearly every operator would be marked.
            var repeated = false;
            // Stage at most one text budget of details, then fit them into what legacy fields leave unused.
            // Details must never change the identity-bearing raw properties of the same live/actual XML.
            var diagnostics = new PlanDiagnostics((value, cap) => Budget(value, cap, ref stagedRemaining), () => omissions++);
            // Essential labels keep their own per-field caps: verbose early properties must not blank later operators.
            string Core(string? value, int cap = 1024)
            {
                value ??= "";
                if (value.Length <= cap) return value;
                omissions++;
                return value[..(cap - 1)] + "…";
            }
            string Bound(string? value, int cap = 1024) => Budget(value, cap, ref remaining);
            int Take(int requested, int cap, ref int available)
            {
                var length = Math.Min(requested, Math.Min(cap, available));
                available -= length;
                if (length < requested) omissions++;
                return length;
            }
            string Budget(string? value, int cap, ref int available)
            {
                value ??= "";
                var length = Take(value.Length, cap, ref available);
                if (length == value.Length) return value;
                return length == 0 ? "" : value[..(length - 1)] + "…";
            }
            void Warn(List<string> target, string value)
            {
                if (target.Count < 32 && !target.Contains(value)) target.Add(Core(value));
                else if (target.Count >= 32) omissions++;
            }
            while (xml.Read())
            {
                token.ThrowIfCancellationRequested();
                if (xml.Depth > Depth) throw Limit();
                if (xml.NodeType == XmlNodeType.EndElement)
                {
                    if (scopes.TryPeek(out var scope) && scope.Depth == xml.Depth)
                    { scopes.Pop(); statement = scope.Statement; node = scope.Node; warning = scope.Warning; hidden = scope.Hidden; }
                    continue;
                }
                if (xml.NodeType != XmlNodeType.Element) continue;
                var name = xml.LocalName;
                if (!found)
                {
                    if (xml.Depth != 0 || name != "ShowPlanXML" || xml.NamespaceURI != Namespace)
                        throw new RequestException("INVALID_PARAMS", "This document is not SQL Server Showplan XML.");
                    found = true;
                    version = Core(xml.GetAttribute("Version"), 128);
                    build = Core(xml.GetAttribute("Build"), 128);
                }
                if (xml.NamespaceURI != Namespace) continue;
                var previous = (xml.Depth, statement, node, warning, hidden);
                var scoped = false;
                var mark = omissions;
                if (name.StartsWith("Stmt", StringComparison.Ordinal))
                {
                    if (statements.Count >= Statements) throw Limit();
                    var text = Bound(xml.GetAttribute("StatementText"), 16_384);
                    var type = Core(xml.GetAttribute("StatementType") ?? name, 128);
                    var textShortened = omissions != mark;
                    // A hash that cannot be kept whole is not identity evidence, so it is dropped rather than shortened.
                    var hash = xml.GetAttribute("QueryHash") ?? "";
                    if (hash.Length > 64) { hash = ""; omissions++; }
                    statement = new PlanStatement { Id = "s" + statements.Count, IncludeDiagnostics = includeDiagnostics, StatementId = Core(xml.GetAttribute("StatementId"), 64), QueryHash = hash, Text = text,
                        Type = type, EstimatedCost = Number(xml.GetAttribute("StatementSubTreeCost")), TextShortened = textShortened ? true : null };
                    if (textShortened) mark = omissions;
                    statements.Add(statement);
                    node = null;
                    hidden = null;
                    warning = false;
                    scoped = true;
                }
                else if (name == "RelOp" && statement is not null)
                {
                    if (++count > Nodes) throw Limit();
                    node = new PlanNode { Id = statement.Id + "n" + count, ParentId = node?.Id, NodeId = Core(xml.GetAttribute("NodeId"), 64),
                        PhysicalOp = Core(xml.GetAttribute("PhysicalOp") ?? "Unknown operator", 128), LogicalOp = Core(xml.GetAttribute("LogicalOp"), 128),
                        EstimatedRows = Number(xml.GetAttribute("EstimateRows")), EstimatedCost = Number(xml.GetAttribute("EstimatedTotalSubtreeCost")) };
                    statement.Nodes.Add(node);
                    hidden = includeDiagnostics ? null : [];
                    node.Diagnostics.RuntimeDetailsAvailable = includeDiagnostics;
                    if (omissions != mark) { node.IdentityShortened = true; mark = omissions; }
                    scoped = true;
                }
                else if (name == "Warnings") { warning = true; scoped = true; }
                if (scoped && !xml.IsEmptyElement) scopes.Push(previous);
                if (includeDiagnostics) diagnostics.Read(xml, statement, node);
                if (name == "MissingIndexGroup" && statement is not null) Warn(statement.Warnings, "Missing index (estimated impact " + (xml.GetAttribute("Impact") ?? "unknown") + "%)");
                if (node is not null)
                {
                    if (name == "Object" && node.Object.Length == 0)
                    {
                        var before = omissions;
                        node.Object = Core(FormatObject(xml), 512);
                        if (omissions != before) { node.IdentityShortened = true; mark += omissions - before; }
                    }
                    if (name == "RunTimeCountersPerThread")
                    {
                        // The collector aggregates all counter entries, including entries beyond the detail cap.
                        diagnostics.Runtime(xml, node, includeDiagnostics);
                    }
                    if (warning && name != "Warnings") Warn(node.Warnings, name);
                    var hideElement = hidden is not null && (name.StartsWith("RunTimeCountersPerThread", StringComparison.Ordinal) || name.Contains("Spill", StringComparison.Ordinal));
                    var thread = name == "RunTimeCountersPerThread" && int.TryParse(xml.GetAttribute("Thread"), NumberStyles.None, CultureInfo.InvariantCulture, out var threadId)
                        ? "[Thread=" + threadId.ToString(CultureInfo.InvariantCulture) + "]" : "";
                    if (xml.MoveToFirstAttribute())
                    {
                        do
                        {
                            if (xml.NamespaceURI.Length > 0) continue;
                            if (warning && name == "Warnings" && xml.Value is not ("false" or "0")) Warn(node.Warnings, xml.LocalName);
                            if (literals is not null && (name, xml.LocalName) is ("ScalarOperator", "ScalarString") or ("Const", "ConstValue"))
                            {
                                // Include every literal before clipping or deduplication. NUL separates fields unambiguously in XML.
                                literals.AppendData(MemoryMarshal.AsBytes(node.Id.AsSpan()));
                                literals.AppendData("\0\0"u8);
                                literals.AppendData(MemoryMarshal.AsBytes(name.AsSpan()));
                                literals.AppendData("\0\0"u8);
                                literals.AppendData(MemoryMarshal.AsBytes(xml.Value.AsSpan()));
                                literals.AppendData("\0\0"u8);
                            }
                            if (hidden is not null && (hideElement || xml.LocalName.Contains("Spill", StringComparison.Ordinal)))
                            {
                                // Reserve the same slots and text as a captured plan without building stale thread properties.
                                // Otherwise a parallel plan can change its public scalar identity or exceed the live frame limit.
                                if (node.Properties.Count + hidden.Count >= Properties || remaining == 0) { omissions++; continue; }
                                var slot = new HiddenKey(name, thread, xml.LocalName);
                                var size = name.Length + thread.Length + 1 + xml.LocalName.Length;
                                if (size <= 128 && hidden.Contains(slot)) continue;
                                hidden.Add(slot);
                                Take(size, 128, ref remaining);
                                Take(xml.Value.Length, 1024, ref remaining);
                                continue;
                            }
                            var key = name + thread + "." + xml.LocalName;
                            if (node.Properties.FirstOrDefault(property => property.Name == key) is { } previousProperty)
                            { if (previousProperty.Value != xml.Value) repeated = true; continue; }
                            if (node.Properties.Count + (hidden?.Count ?? 0) >= Properties || remaining == 0) { omissions++; continue; }
                            node.Properties.Add(new(Bound(key, 128), Bound(xml.Value)));
                        } while (xml.MoveToNextAttribute());
                        xml.MoveToElement();
                    }
                }
                else if (warning && statement is not null && name != "Warnings") Warn(statement.Warnings, name);
                if (omissions != mark)
                {
                    if (node is not null) node.DetailsShortened = true;
                    else if (statement is not null) statement.DetailsShortened = true;
                }
                if (scoped && xml.IsEmptyElement) { statement = previous.statement; node = previous.node; warning = previous.warning; hidden = previous.hidden; }
            }
            if (!found) throw new RequestException("INVALID_PARAMS", "This document is not SQL Server Showplan XML.");
            if (includeDiagnostics) PlanDiagnostics.ApplyTextBudget(statements, (value, cap) => Bound(value, cap), token);
            var result = new PlanDocument(version, build, statements, omissions > 0 || repeated ? ["Some plan text, properties or diagnostic details were shortened to stay within the viewer's budgets. The XML source is unchanged."] : [])
            {
                LiveLiteralDigest = literals is null ? null : Convert.ToHexString(literals.GetHashAndReset())
            };
            if (JsonSerializer.SerializeToUtf8Bytes(result).Length > ReplyBytes)
            {
                if (!includeDiagnostics) throw Limit();
                foreach (var entry in statements)
                {
                    entry.IncludeDiagnostics = false;
                    foreach (var operation in entry.Nodes) operation.Diagnostics.RuntimeDetailsAvailable = false;
                }
                result.Notices.Clear();
                result.Notices.Add("Some plan text, properties or diagnostics were omitted to fit the reply budget. The XML source is unchanged.");
                if (JsonSerializer.SerializeToUtf8Bytes(result).Length > ReplyBytes) throw Limit();
            }
            return result;
        }
        catch (XmlException) { throw new RequestException("INVALID_PARAMS", "The execution plan XML is invalid or exceeds the viewer's XML limit. DTDs and external entities are not allowed."); }
    }
    private static string FormatObject(XmlReader xml)
    {
        var sb = new StringBuilder();
        AppendPart(sb, xml.GetAttribute("Database"));
        AppendPart(sb, xml.GetAttribute("Schema"));
        AppendPart(sb, xml.GetAttribute("Table"));
        AppendPart(sb, xml.GetAttribute("Index"));
        return sb.ToString();

        static void AppendPart(StringBuilder target, string? value)
        {
            if (string.IsNullOrEmpty(value)) return;
            if (target.Length > 0) target.Append('.');
            target.Append(value);
        }
    }

    internal static double? Number(string? value) => double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var number) && double.IsFinite(number) && number >= 0 ? number : null;
}
