using System.Text.Json;
using System.Xml.Linq;
using Varia.Backend.Protocol;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Expressions;

namespace Varia.Backend.Tests;

internal static class SsisExpressionChecks
{
    public const string Argument = "--ssis-expression-checks";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        CheckPrecedenceAndShortCircuit(check);
        CheckNullPropagation(check);
        CheckNativeResults(check);
        CheckTypeCastsAndTruncation(check);
        CheckBuiltInFunctions(check);
        CheckDiagnosticsAndSpans(check);
        CheckDepthLengthAndDoSBounds(check);
        CheckUnsavedVariables(check);
        await CheckBackendHandlersAndSecretIsolationAsync(check, json);
        await CheckNewRowUnderAFormerNameAsync(check, json);
        await CheckEventHandlerVariablesAsync(check, json);
        await CheckObjectVariablesAsync(check, json);
        await SsisUnreadableFileChecks.RunAsync(check, json);
    }

    // Captured from SSIS 17.0.1000.7, ExpressionEvaluatorClass.Evaluate at LCID 1033.
    // DT_WSTR makes the native numeric scale visible, including trailing zeros. A null expected value is an error.
    private static void CheckNativeResults(Action<bool, string> check)
    {
        var path = Path.Combine(AppContext.BaseDirectory, "Fixtures", "SsisExpressions.json");
        var failures = new List<string>();
        foreach (var row in JsonSerializer.Deserialize<string?[][]>(File.ReadAllText(path))!)
        {
            var result = SsisExpressionEngine.Evaluate(row[0]!);
            var actual = result.Valid ? result.Value?.FormatDisplay() : null;
            if (result.Valid != (row[1] is not null) || actual != row[1]) failures.Add(
                $"SSIS 17 {row[0]} expected {row[1] ?? "error"}, got {actual ?? "error"}");
        }
        check(failures.Count == 0, "SSIS 17 numeric, cast and comparison goldens " + string.Join(Environment.NewLine, failures));

        // A direct text cast is covered by the fixture. SqlDecimal cannot store the coefficient, so
        // never fall back to a rounded Double that might change a comparison result.
        var wide = SsisExpressionEngine.Evaluate("1.11111111111111111111111111111111111111 + 1");
        check(!wide.Valid && wide.Diagnostics.Any(d => d.Message.Contains("Windows SSIS", StringComparison.Ordinal)),
            "Arithmetic on a 39-digit numeric literal gives an explicit Local .NET limit");

        // Native Swedish (1053) puts ä after z. The same comparison at 1033 is in the fixture.
        var swedish = new SsisExpressionEvaluationContext();
        SsisSystemVariables.PopulateContext(swedish, new DtsxPackage { ObjectName = "Swedish", LocaleId = 1053 });
        var comparison = SsisExpressionEngine.Evaluate("\"ä\" < \"z\"", swedish);
        check(comparison.Valid && comparison.Value?.RawValue is false, "String comparisons use the package locale");
    }

    private static async Task CheckObjectVariablesAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var root = Directory.CreateTempSubdirectory("varia-object-variable-");
        try
        {
            var path = Path.Combine(root.FullName, "Rows.dtsx");
            File.WriteAllText(path, DtsxSerializer.Write(new DtsxPackage { ObjectName = "Rows", DtsId = Guid.NewGuid().ToString("B") }));
            using var dispatcher = new SsisStudioDispatcher();
            async Task<SsisStudioPackageVariablesResult> Save(params SsisStudioVariableWriteDto[] rows) =>
                (SsisStudioPackageVariablesResult)await dispatcher.DispatchAsync("ssisStudio.savePackageVariables",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs("rows", root.FullName, path, null, null, [.. rows]), json),
                    json, CancellationToken.None);

            var row = new SsisStudioVariableWriteDto(null, "Package", "User", "FullResult", 13, "", false, false, false, false, false, "");
            var before = File.ReadAllText(path);
            var refused = false;
            try { await Save(row with { Value = "plain text" }); }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { refused = true; }
            check(refused && File.ReadAllText(path) == before, "Object design text is refused before changing the package");
            var first = await Save(row);
            XNamespace soap = "http://schemas.xmlsoap.org/soap/envelope/";
            XNamespace xsd = "http://www.w3.org/2001/XMLSchema";
            XNamespace dts = SsisNamespaces.Dts;
            var value = SsisXml.LoadFile(root.FullName, path).Descendants(dts + "VariableValue").Single();
            var envelope = value.Element(soap + "Envelope");
            var payload = envelope?.Element(soap + "Body")?.Element(xsd + "anyType");
            check((string?)value.Attribute(dts + "DataType") == "13" && (string?)value.Attribute(dts + "DataSubType") == "ManagedSerializable"
                && (string?)envelope?.Attribute(soap + "encodingStyle") == "http://schemas.xmlsoap.org/soap/encoding/"
                && (string?)payload?.Attribute("id") == "ref-1" && payload is { HasElements: false, Value.Length: 0 },
                "Variables saves a new Object as the SSIS empty managed SOAP object, not a blank scalar");

            // The grid knows neither the serialized object nor its extra metadata. Preserve both on a rename and re-save.
            var package = DtsxSerializer.Parse(File.ReadAllText(path));
            var stored = package.Variables.Single();
            stored.UnknownValueAttributes["custom"] = "keep";
            stored.RawEncryptedElement!.Element(soap + "Body")!.ReplaceNodes(new XElement(xsd + "string", new XAttribute("id", "ref-1"), "stored object"));
            File.WriteAllText(path, DtsxSerializer.Write(package));
            var renamed = row with { DtsId = first.Variables.Single().DtsId, Name = "ResultRows" };
            var second = await Save(renamed, row with { Name = "Batch", DataType = 3, Value = "4" });
            var reopened = DtsxSerializer.Parse(File.ReadAllText(path)).Variables.Single(v => v.ObjectName == "ResultRows");
            check(reopened.DataSubType == "ManagedSerializable" && reopened.UnknownValueAttributes.GetValueOrDefault(XName.Get("custom")) == "keep"
                && reopened.RawEncryptedElement?.Descendants(xsd + "string").Single().Value == "stored object"
                && !JsonSerializer.Serialize(second, json).Contains("stored object", StringComparison.Ordinal),
                "saving an existing Object preserves opaque serialized data without copying it to a Variables row");
            await Save(renamed with { DataType = 8, Value = "text" });
            var scalar = DtsxSerializer.Parse(File.ReadAllText(path)).Variables.Single();
            check(scalar is { DataType: 8, Value: "text", DataSubType: null, RawEncryptedElement: null },
                "changing an Object to String removes its serialized metadata");

            var masked = renamed with { DataType = 8, Value = null, Sensitive = true, ClearSecret = true };
            await Save(masked);
            var original = File.ReadAllText(path);
            refused = false;
            try { await Save(masked with { DataType = 13, ClearSecret = false }); }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS" && error.Details is { Row: 1, Field: "value" }) { refused = true; }
            check(refused && File.ReadAllText(path) == original,
                "a masked scalar cannot be relabeled as an Object even when its sensitive slot is empty");
        }
        finally { root.Delete(recursive: true); }
    }

    private static async Task CheckEventHandlerVariablesAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var root = Directory.CreateTempSubdirectory("varia-event-variables-");
        try
        {
            var path = Path.Combine(root.FullName, "Events.dtsx");
            const string session = "event-variables", id = "{99999999-AAAA-4444-8888-111111111111}";
            var package = new DtsxPackage { ObjectName = "Events", DtsId = Guid.NewGuid().ToString("B") };
            var handler = new DtsxEventHandler { EventName = "OnError", RefId = "Package.EventHandlers[OnError]" };
            var propagate = new DtsxVariable { ObjectName = "Propagate", Namespace = "System", DtsId = id, DataType = 11, Value = "-1" };
            propagate.UnknownAttributes[SsisNamespaces.Dts + "IncludeInDebugDump"] = "6789";
            handler.Variables.Add(propagate);
            handler.Variables.Add(new DtsxVariable { ObjectName = "ErrorCode", Namespace = "System", DataType = 3, Value = "42", ReadOnly = true });
            package.EventHandlers.Add(handler);
            File.WriteAllText(path, DtsxSerializer.Write(package));
            using var dispatcher = new SsisStudioDispatcher();
            async Task<SsisStudioPackageVariablesResult> Save(params SsisStudioVariableWriteDto[] rows) =>
                (SsisStudioPackageVariablesResult)await dispatcher.DispatchAsync("ssisStudio.savePackageVariables",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(session, root.FullName, path, null, null, [.. rows]), json),
                    json, CancellationToken.None);
            var user = new SsisStudioVariableWriteDto(null, "Package", "User", "Batch", 3, "5", false, false, false, false, false, "");
            var snapshot = await Save(user);
            check(snapshot.Variables.Any(v => v.Name == "Propagate" && v.Value == "-1" && v.EvaluatedPreview == "True")
                && snapshot.Variables.Any(v => v.Name == "ErrorCode" && v.Value == "42") && snapshot.Variables.Any(v => v.Name == "Batch"),
                "Saving a user variable retains the omitted system variables and previews the native Boolean");
            var scope = snapshot.Scopes.Single(s => s.Kind == "eventHandler");
            var change = new SsisStudioVariableWriteDto(id, scope.Id, "System", "Propagate", 11, "False", false, false, false, false, false, "");
            await Save(user, change);
            var stored = DtsxSerializer.Parse(File.ReadAllText(path)).EventHandlers.Single().Variables.Single(v => v.ObjectName == "Propagate");
            check(stored.Value == "0" && stored.DtsId == id && stored.UnknownAttributes[SsisNamespaces.Dts + "IncludeInDebugDump"] == "6789",
                "Changing Propagate updates only its native Boolean value and keeps system metadata");
            var saved = File.ReadAllText(path);
            foreach (var invalid in new[] { change with { ScopeId = "Package" }, change with { Name = "ErrorCode" },
                change with { DataType = 8 }, change with { DtsId = Guid.NewGuid().ToString("B") },
                change with { EvaluateAsExpression = true, Expression = "TRUE" } })
            {
                var refused = false;
                try { await Save(invalid); }
                catch (RequestException error) when (error.Code == "INVALID_PARAMS") { refused = true; }
                check(refused && File.ReadAllText(path) == saved, "Only a stored event handler Propagate value may be edited");
            }
            await Save(change with { Value = "True" });
            var reopened = DtsxSerializer.Parse(File.ReadAllText(path));
            check(reopened.Variables.Count == 0 && reopened.EventHandlers.Single().Variables.Single(v => v.DtsId == id).Value == "-1",
                "Removing the last user variable keeps Propagate and restores the SSIS True representation");

            const int limit = ExpressionHandlerLimits.MaxVariablesPerPackage;
            var full = Enumerable.Range(0, limit - 2).Select(i => user with { Name = $"Counter{i}" }).ToArray();
            full[^1] = full[^1] with { ScopeId = scope.Id, Name = "LastInHandler" };
            var atLimit = await Save([.. full, change]);
            check(atLimit.Variables.Count == limit && atLimit.Variables.Last().Name == "LastInHandler",
                "An edited Propagate still occupies one row at the package limit");
            async Task CheckRefusedAtLimit(SsisStudioVariableWriteDto[] rows, string message)
            {
                var before = File.ReadAllText(path);
                var refused = false;
                try { await Save(rows); }
                catch (RequestException error) when (error.Code == "INVALID_PARAMS") { refused = true; }
                check(refused && File.ReadAllText(path) == before, message);
            }
            await CheckRefusedAtLimit([.. full, user], "Omitting system rows does not let an extra user variable hide a handler variable");
            var oversized = DtsxSerializer.Parse(File.ReadAllText(path));
            oversized.Variables.Add(new DtsxVariable { ObjectName = "Extra" });
            File.WriteAllText(path, DtsxSerializer.Write(oversized));
            await CheckRefusedAtLimit([user], "An already truncated variable list cannot replace the contents on disk");
        }
        finally { root.Delete(recursive: true); }
    }

    private static void CheckPrecedenceAndShortCircuit(Action<bool, string> check)
    {
        var r1 = SsisExpressionEngine.Evaluate("2 + 3 * 4");
        check(r1.Valid && r1.Value?.FormatDisplay() == "14" && r1.ResultType.Kind == SsisDataTypeKind.I4, "Multiplication precedes addition (2 + 3 * 4 == 14)");

        var r2 = SsisExpressionEngine.Evaluate("(2 + 3) * 4");
        check(r2.Valid && r2.Value?.FormatDisplay() == "20", "Parentheses override precedence ((2 + 3) * 4 == 20)");

        var r3 = SsisExpressionEngine.Evaluate("(DT_WSTR, 10) 42 + \"_ok\"");
        check(r3.Valid && r3.Value?.FormatDisplay() == "42_ok", "Unary cast binds tighter than binary '+'");

        var r4 = SsisExpressionEngine.Evaluate("FALSE ? 1 : TRUE ? 2 : 3");
        check(r4.Valid && r4.Value?.FormatDisplay() == "2", "Conditional ternary is right-associative");

        var r5 = SsisExpressionEngine.Evaluate("(1 | 2) == 3 && (7 & 3) == 3 && (5 ^ 1) == 4 && !FALSE");
        check(r5.Valid && r5.Value?.RawValue is true, "Bitwise &, |, ^ and logical ! precedence");

        // Native SSIS evaluates both operands. NULL still follows three-valued logic.
        foreach (var expression in new[] { "FALSE && (1 / 0 == 0)", "TRUE || (1 / 0 == 0)",
            "TRUE ? \"safe\" : (DT_WSTR, 10)(1 / 0)", "FALSE ? (1 / 0) : 99" })
        {
            var result = SsisExpressionEngine.Evaluate(expression);
            check(!result.Valid && result.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.DivideByZero),
                $"SSIS reports an unselected division by zero in {expression}");
        }

        // Variable bindings & escape sequences
        var ctx = new SsisExpressionEvaluationContext();
        ctx.AddBinding(new SsisExpressionVariableBinding("$Project", "TargetBatchDate", SsisValue.FromString("2026-12-03")));
        ctx.AddBinding(new SsisExpressionVariableBinding("$Project", "DryRun", SsisValue.FromBool(false)));
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "StagingRowCount", SsisValue.FromI4(142_800)));

        var pathExpr = SsisExpressionEngine.Evaluate("\"\\\\\\\\etl-share\\\\archive\\\\\" + (DT_WSTR, 10)@[$Project::TargetBatchDate] + \"\\\\\"", ctx);
        check(pathExpr.Valid && pathExpr.Value?.FormatDisplay() == "\\\\etl-share\\archive\\2026-12-03\\", "String escape sequences + @[$Project::...] concatenation");

        var condExpr = SsisExpressionEngine.Evaluate("@[User::StagingRowCount] > 0 && !@[$Project::DryRun]", ctx);
        check(condExpr.Valid && condExpr.Value?.RawValue is true && condExpr.ResultType.Kind == SsisDataTypeKind.Bool, "Precedence constraint expression evaluates to DT_BOOL True");
    }

    private static void CheckNullPropagation(Action<bool, string> check)
    {
        var n1 = SsisExpressionEngine.Evaluate("NULL(DT_I4) + 5");
        check(n1.Valid && n1.Value is { IsNull: true } && n1.ResultType.Kind == SsisDataTypeKind.I4, "Arithmetic with NULL propagates NULL(DT_I4)");

        var n2 = SsisExpressionEngine.Evaluate("\"prefix_\" + NULL(DT_WSTR, 20)");
        check(n2.Valid && n2.Value is { IsNull: true } && n2.ResultType.Kind == SsisDataTypeKind.Wstr, "String concatenation with NULL propagates NULL(DT_WSTR)");

        var n3 = SsisExpressionEngine.Evaluate("NULL(DT_I4) == NULL(DT_I4)");
        check(n3.Valid && n3.Value is { IsNull: true } && n3.ResultType.Kind == SsisDataTypeKind.Bool, "SSIS NULL == NULL evaluates to NULL(DT_BOOL), not True");

        var n4 = SsisExpressionEngine.Evaluate("NULL(DT_BOOL) ? \"yes\" : \"no\"");
        check(n4.Valid && n4.Value is { IsNull: true }, "Conditional with NULL predicate propagates NULL");

        var n5 = SsisExpressionEngine.Evaluate("FALSE && NULL(DT_BOOL)");
        check(n5.Valid && n5.Value?.RawValue is false, "FALSE && NULL short-circuits to False");

        var n6 = SsisExpressionEngine.Evaluate("TRUE && NULL(DT_BOOL)");
        check(n6.Valid && n6.Value is { IsNull: true }, "TRUE && NULL propagates NULL");

        var n7 = SsisExpressionEngine.Evaluate("TRUE || NULL(DT_BOOL)");
        check(n7.Valid && n7.Value?.RawValue is true, "TRUE || NULL short-circuits to True");

        var n8 = SsisExpressionEngine.Evaluate("ISNULL(NULL(DT_I4))");
        check(n8.Valid && n8.Value?.RawValue is true, "ISNULL(NULL(DT_I4)) returns True");

        var n9 = SsisExpressionEngine.Evaluate("ISNULL(0)");
        check(n9.Valid && n9.Value?.RawValue is false, "ISNULL(0) returns False");

        var n10 = SsisExpressionEngine.Evaluate("REPLACENULL(NULL(DT_WSTR, 20), \"fallback\")");
        check(n10.Valid && n10.Value?.FormatDisplay() == "fallback", "REPLACENULL returns fallback when first argument is NULL");

        var n11 = SsisExpressionEngine.Evaluate("REPLACENULL(\"actual\", \"fallback\")");
        check(n11.Valid && n11.Value?.FormatDisplay() == "actual", "REPLACENULL preserves non-NULL first argument");
    }

    private static void CheckTypeCastsAndTruncation(Action<bool, string> check)
    {
        // An explicit cast cannot silently shorten the value.
        var c1 = SsisExpressionEngine.Evaluate("(DT_WSTR, 5) \"HelloWorld\"");
        check(!c1.Valid && c1.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastTruncation
            && d.Severity == SsisExpressionDiagnosticSeverity.Error), "DT_WSTR rejects an overlength string");

        var c2 = SsisExpressionEngine.Evaluate("(DT_STR, 4, 1252) \"ABCDEF\"");
        check(!c2.Valid && c2.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastTruncation),
            "DT_STR rejects an overlength byte representation");

        // DT_NUMERIC truncation warning and precision overflow error
        var c3 = SsisExpressionEngine.Evaluate("(DT_NUMERIC, 10, 2) 12.3456");
        check(c3.Valid && c3.Value?.FormatDisplay() == "12.34", "(DT_NUMERIC, 10, 2) truncates to scale 2");
        check(c3.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastTruncation), "(DT_NUMERIC, 10, 2) emits scale truncation warning");

        var c4 = SsisExpressionEngine.Evaluate("(DT_NUMERIC, 4, 2) 100.00");
        check(!c4.Valid && c4.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastOverflow),
            "(DT_NUMERIC, 4, 2) rejects 100.00 with EXPR_CAST_OVERFLOW");

        // Integer overflow & fractional truncation
        var c5 = SsisExpressionEngine.Evaluate("(DT_UI1) 300");
        check(!c5.Valid && c5.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastOverflow),
            "(DT_UI1) 300 rejects overflow with EXPR_CAST_OVERFLOW");

        var c6 = SsisExpressionEngine.Evaluate("(DT_I4) 12.75");
        check(c6.Valid && c6.Value?.FormatDisplay() == "13"
            && c6.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastTruncation),
            "(DT_I4) 12.75 rounds to nearest and emits warning");

        var c7 = SsisExpressionEngine.Evaluate("(DT_BOOL) 1");
        check(c7.Valid && c7.Value?.RawValue is true, "(DT_BOOL) 1 evaluates to True");

        var c8 = SsisExpressionEngine.Evaluate("(DT_DBTIMESTAMP) \"2026-12-03 06:04:12\"");
        check(c8.Valid && c8.ResultType.Kind == SsisDataTypeKind.DbTimestamp && c8.Value?.FormatDisplay() == "2026-12-03 06:04:12",
            "(DT_DBTIMESTAMP) parses ISO date/time string");

        var c9 = SsisExpressionEngine.Evaluate("(DT_GUID) \"{11111111-2222-3333-4444-555555555555}\"");
        check(c9.Valid && c9.ResultType.Kind == SsisDataTypeKind.Guid, "(DT_GUID) parses GUID string");
    }

    private static void CheckBuiltInFunctions(Action<bool, string> check)
    {
        var frozenUtc = new DateTime(2026, 12, 3, 14, 30, 0, DateTimeKind.Utc);
        var ctx = new SsisExpressionEvaluationContext { UtcNowProvider = () => frozenUtc };

        // String functions
        check(SsisExpressionEngine.Evaluate("SUBSTRING(\"abcdef\", 2, 3)").Value?.FormatDisplay() == "bcd", "SUBSTRING is 1-based");
        check(!SsisExpressionEngine.Evaluate("SUBSTRING(\"abc\", 0, 2)").Valid, "SUBSTRING rejects 0 position");
        check(SsisExpressionEngine.Evaluate("REPLACE(\"2026-12-03\", \"-\", \"\")").Value?.FormatDisplay() == "20261203", "REPLACE replaces all occurrences");
        check(SsisExpressionEngine.Evaluate("FINDSTRING(\"a_b_c\", \"_\", 2)").Value?.FormatDisplay() == "4", "FINDSTRING returns 1-based nth occurrence");
        check(SsisExpressionEngine.Evaluate("LEFT(\"RetailDW\", 6)").Value?.FormatDisplay() == "Retail", "LEFT extracts prefix");
        check(SsisExpressionEngine.Evaluate("RIGHT(\"RetailDW\", 2)").Value?.FormatDisplay() == "DW", "RIGHT extracts suffix");
        check(SsisExpressionEngine.Evaluate("LEN(\"RetailDW\")").Value?.FormatDisplay() == "8", "LEN counts characters");
        check(SsisExpressionEngine.Evaluate("TRIM(\"  hi  \")").Value?.FormatDisplay() == "hi", "TRIM removes whitespace");
        check(SsisExpressionEngine.Evaluate("LTRIM(\"  hi\")").Value?.FormatDisplay() == "hi", "LTRIM removes leading whitespace");
        check(SsisExpressionEngine.Evaluate("RTRIM(\"hi  \")").Value?.FormatDisplay() == "hi", "RTRIM removes trailing whitespace");
        check(SsisExpressionEngine.Evaluate("UPPER(\"dw\") + \"_\" + LOWER(\"PROD\")").Value?.FormatDisplay() == "DW_prod", "UPPER and LOWER transform casing");
        check(SsisExpressionEngine.Evaluate("REVERSE(\"abc\")").Value?.FormatDisplay() == "cba", "REVERSE reverses string");
        check(SsisExpressionEngine.Evaluate("REPLICATE(\"ab\", 3)").Value?.FormatDisplay() == "ababab", "REPLICATE repeats string");
        check(SsisExpressionEngine.Evaluate("TOKEN(\"alpha,beta,gamma\", \",\", 2)").Value?.FormatDisplay() == "beta", "TOKEN returns nth delimited token");
        check(SsisExpressionEngine.Evaluate("TOKENCOUNT(\"alpha,beta,gamma\", \",\")").Value?.FormatDisplay() == "3", "TOKENCOUNT counts tokens");
        check(SsisExpressionEngine.Evaluate("HEX(255)").Value?.FormatDisplay() == "FF", "HEX formats uppercase hex");
        check(SsisExpressionEngine.Evaluate("CODEPOINT(\"A\")").Value?.FormatDisplay() == "65", "CODEPOINT returns Unicode code unit");

        // Date/Time functions
        check(SsisExpressionEngine.Evaluate("YEAR((DT_DBTIMESTAMP)\"2026-12-03\")").Value?.FormatDisplay() == "2026", "YEAR extracts year");
        check(SsisExpressionEngine.Evaluate("MONTH((DT_DBTIMESTAMP)\"2026-12-03\")").Value?.FormatDisplay() == "12", "MONTH extracts month");
        check(SsisExpressionEngine.Evaluate("DAY((DT_DBTIMESTAMP)\"2026-12-03\")").Value?.FormatDisplay() == "3", "DAY extracts day");
        check(SsisExpressionEngine.Evaluate("DATEPART(\"qq\", (DT_DBTIMESTAMP)\"2026-12-03\")").Value?.FormatDisplay() == "4", "DATEPART extracts quarter");
        check(SsisExpressionEngine.Evaluate("DATEADD(\"dd\", 5, (DT_DBTIMESTAMP)\"2026-12-01\")").Value?.FormatDisplay() == "2026-12-06 00:00:00", "DATEADD adds days");
        check(SsisExpressionEngine.Evaluate("DATEDIFF(\"dd\", (DT_DBTIMESTAMP)\"2026-12-01\", (DT_DBTIMESTAMP)\"2026-12-10\")").Value?.FormatDisplay() == "9", "DATEDIFF computes day difference");
        check(SsisExpressionEngine.Evaluate("YEAR(GETUTCDATE())", ctx).Value?.FormatDisplay() == "2026", "GETUTCDATE uses injected UTC clock");

        // Math functions
        check(SsisExpressionEngine.Evaluate("ABS(-42)").Value?.FormatDisplay() == "42", "ABS computes absolute value");
        check(SsisExpressionEngine.Evaluate("ROUND(3.14159, 2)").Value?.FormatDisplay() == "3.14000", "ROUND retains the scale of a numeric literal");
        check(SsisExpressionEngine.Evaluate("CEILING(2.1)").Value?.FormatDisplay() == "3", "CEILING rounds up");
        check(SsisExpressionEngine.Evaluate("FLOOR(2.9)").Value?.FormatDisplay() == "2", "FLOOR rounds down");
        check(SsisExpressionEngine.Evaluate("POWER(2, 8)").Value?.FormatDisplay() == "256", "POWER computes exponentiation");
        check(SsisExpressionEngine.Evaluate("SQRT(16)").Value?.FormatDisplay() == "4", "SQRT computes square root");
        check(SsisExpressionEngine.Evaluate("SQUARE(5)").Value?.FormatDisplay() == "25", "SQUARE computes square");
        check(SsisExpressionEngine.Evaluate("SIGN(-9)").Value?.FormatDisplay() == "-1", "SIGN returns -1 for negative");
        check(SsisExpressionEngine.Evaluate("LOG(100)").Value?.FormatDisplay() == "2", "LOG is base-10 in SSIS");
        check(SsisExpressionEngine.Evaluate("LN(1)").Value?.FormatDisplay() == "0", "LN(1) == 0");
        check(SsisExpressionEngine.Evaluate("EXP(0)").Value?.FormatDisplay() == "1", "EXP(0) == 1");
    }

    private static void CheckDiagnosticsAndSpans(Action<bool, string> check)
    {
        var eq = SsisExpressionEngine.Evaluate("1 = 2");
        check(!eq.Valid && eq.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.AssignmentInsteadOfEquality && d.Start == 2 && d.Length == 1),
            "Single '=' produces EXPR_USE_DOUBLE_EQUALS with exact span");

        var neq = SsisExpressionEngine.Evaluate("1 <> 2");
        check(!neq.Valid && neq.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.SqlNotEqualOperator && d.Start == 2 && d.Length == 2),
            "SQL '<>' produces EXPR_USE_BANG_EQUALS with exact span");

        var unterm = SsisExpressionEngine.Evaluate("\"hello");
        check(!unterm.Valid && unterm.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.UnterminatedString && d.Start == 0),
            "Unterminated string emits EXPR_UNTERMINATED_STRING");

        var unbal = SsisExpressionEngine.Evaluate("(1 + 2");
        check(!unbal.Valid && unbal.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.ExpectedToken),
            "Unbalanced parenthesis emits EXPR_EXPECTED_TOKEN");

        var mismatch = SsisExpressionEngine.Evaluate("\"abc\" + 123");
        check(!mismatch.Valid && mismatch.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.TypeMismatch),
            "String + Int without cast emits EXPR_TYPE_MISMATCH");

        var unknownFn = SsisExpressionEngine.Evaluate("NO_SUCH_FN(1)");
        check(!unknownFn.Valid && unknownFn.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.UnknownFunction && d.Start == 0),
            "Unknown function emits EXPR_UNKNOWN_FUNCTION");

        var divZero = SsisExpressionEngine.Evaluate("10 / 0");
        check(!divZero.Valid && divZero.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.DivideByZero),
            "Division by zero emits EXPR_DIVIDE_BY_ZERO");
    }

    private static void CheckDepthLengthAndDoSBounds(Action<bool, string> check)
    {
        var tooLong = new string('a', 4_500);
        var rLen = SsisExpressionEngine.Evaluate("\"" + tooLong + "\"");
        check(!rLen.Valid && rLen.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.ExpressionTooLong),
            "Expression exceeding MaxExpressionLength fails safely with EXPR_TOO_LONG");

        var deep = new string('(', 90) + "1" + new string(')', 90);
        var rDepth = SsisExpressionEngine.Evaluate(deep);
        check(!rDepth.Valid && rDepth.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.MaxDepthExceeded),
            "Deeply nested expression fails safely with EXPR_MAX_DEPTH");

        var bomb = SsisExpressionEngine.Evaluate("REPLICATE(\"1234567890\", 10000)");
        check(!bomb.Valid && bomb.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.StringResultTooLong),
            "REPLICATE string amplification fails safely with EXPR_STRING_TOO_LONG");
    }

    /// <summary>An unsaved variable gives an expression what it will give it once it is saved.</summary>
    private static void CheckUnsavedVariables(Action<bool, string> check)
    {
        static DtsxVariable Variable(string name, int type, string value, string? expression = null) =>
            new() { ObjectName = name, DataType = type, Value = value, EvaluateAsExpression = expression is not null, Expression = expression };
        static string Evaluate(string expression, DtsxVariable[] saved, DtsxVariable[]? unsaved = null, string? testKey = null, string? testValue = null)
        {
            var package = new DtsxPackage { ObjectName = "Package" };
            package.Variables.AddRange(saved);
            var overrides = (unsaved ?? []).ToDictionary(v => $"@[User::{v.ObjectName}]", v =>
            {
                // As the renderer sends it: the type by its name alone.
                var type = SsisDataType.FromDtsxVariableTypeCode(v.DataType);
                return new SsisStudioExpressionOverrideDto(v.Value, type.Kind == SsisDataTypeKind.Unknown ? "Object" : type.ToSsisString().Split('(')[0], Expression: v.Expression);
            });
            if (testKey is not null) overrides[testKey] = new(testValue, "DT_I4");
            var context = SsisStudioExpressionHelpers.BuildEvaluationContext(package, null, null, SsisStudioExpressionHelpers.CollectScopes(package), overrides);
            var result = SsisExpressionEngine.Evaluate(expression, context);
            return result.Valid ? $"{result.ResultType.ToSsisString()} {result.Value?.FormatDisplay()}" : result.Diagnostics.First(d => d.Severity == SsisExpressionDiagnosticSeverity.Error).Message;
        }

        // Captured using SSIS 17.0 ExpressionEvaluatorClass with Package.Variables.
        foreach (var (variable, expression, expected) in new[]
        {
            (Variable("D", 5, "2.5"), "ROUND(@[User::D], 0) == 2", "DT_BOOL True"),
            (Variable("Date", 7, "2024-03-05 07:08:09"), "(DT_WSTR,30)@[User::Date]", "DT_WSTR(30) 3/5/2024 7:08:09 AM"),
            (Variable("Date", 7, "2024-03-05 07:08:09"), "(DT_WSTR,30)(DT_R8)@[User::Date]", "DT_WSTR(30) 45356.297326388885"),
            (Variable("Date", 7, "2024-03-05 07:08:09"), "(DT_WSTR,30)(DT_NUMERIC,18,4)@[User::Date]", "DT_WSTR(30) 45356.2973"),
            (Variable("S", 4, "3.7"), "@[User::S] == 3.7", "DT_BOOL True"),
            (Variable("N", 14, "1.25"), "(DT_WSTR,30)(@[User::N] * 2)", "DT_WSTR(30) 2.50"),
            (Variable("N", 14, "1.25"), "(DT_WSTR,30)(@[User::N] * @[User::N])", "DT_WSTR(30) 1.5625"),
            (Variable("N", 14, "1.25"), "(DT_WSTR,30)(@[User::N] / 2)", "DT_WSTR(30) .62500000000"),
        })
        {
            var saved = Evaluate(expression, [variable]);
            var draft = Evaluate(expression, [], [variable]);
            check(saved == expected && draft == expected, $"SSIS 17 {expression} expected {expected}, saved {saved}, draft {draft}");
        }
        var zero = Variable("Zero", 3, "0");
        check(Evaluate("TRUE ? 5 : 1 / @[User::Zero]", [zero]).Contains("Division by zero", StringComparison.Ordinal),
            "A zero variable in the other conditional arm still raises a division error");

        string[] uses = ["@[User::X]", "(DT_WSTR, 40) @[User::X] + \"!\"", "\"n\" + @[User::X]", "@X + 1"];
        var different = new List<string>();
        void Compare(DtsxVariable x, params DtsxVariable[] others)
        {
            foreach (var use in uses)
            {
                var (saved, unsaved) = (Evaluate(use, [x, .. others]), Evaluate(use, [Variable("X", 8, "old", "\"old\""), .. others], [x]));
                if (saved != unsaved) different.Add($"{x.DataType} '{x.Value}' {x.Expression}, {use}: saved {saved}, unsaved {unsaved}");
            }
        }
        foreach (var type in new[] { 2, 3, 4, 5, 6, 7, 8, 11, 13, 14, 16, 17, 18, 19, 20, 21, 72 })
        {
            foreach (var value in new[] { "", "7", "abc", "12.5", "99999999999", "True", "2026-12-03 04:05:06" }) Compare(Variable("X", type, value));
            foreach (var expression in new[] { "@[User::T] * 2", "\"abc\"", "10 / 4.0", "NULL(DT_I4)", "(DT_DBTIMESTAMP) \"2026-12-03 04:05:06\"", "@[User::Missing]" }) Compare(Variable("X", type, "abc", expression), Variable("T", 3, "500"));
        }
        check(different.Count == 0, "An unsaved variable evaluates like the saved one, whatever its type, value and expression" + string.Concat(different.Take(5).Select(line => "\n  " + line)));

        var invalid = Evaluate("(DT_WSTR, 10) @[User::T] + \" rows\"", [Variable("T", 3, "500")], [Variable("T", 3, "abc")]);
        check(invalid == "Variable or parameter '@[User::T]' has an invalid design value: Design value 'abc' is not valid for DT_I4."
            && Evaluate("[Amount] + 1", [], null, "[Amount]", "abc").Contains("'abc' is not valid for DT_I4", StringComparison.Ordinal),
            "A value that does not fit its type is an error before it is saved too, and so is a test value");

        // SSIS gives a variable the type of its expression, whatever it was declared as.
        DtsxVariable[] doubled = [Variable("T", 3, "500"), Variable("X", 8, "", "@[User::T] * 2")];
        check(Evaluate("@[User::X] + 1", doubled) == "DT_I4 1001" && Evaluate("@[User::X] + 1", [doubled[0]], [doubled[1]]) == "DT_I4 1001"
            && Evaluate("@[User::X] + 1", [doubled[0]], [doubled[1]], "@[User::T]", "7") == "DT_I4 15"
            && Evaluate("@[User::X] + 1", doubled, null, "@[User::X]", "7") == "DT_I4 8",
            "A variable has the type of its expression, which uses the test value of another one and gives way to its own");

        // Each names the next one, so the first in the package is the last that can be evaluated.
        DtsxVariable[] chain = [.. Enumerable.Range(0, 12).Select(i => Variable($"V{i}", 3, "0", $"@[User::V{i + 1}] + 1")), Variable("V12", 3, "1")];
        DtsxVariable[] ring = [Variable("A", 3, "0", "@[User::B] + 1"), Variable("B", 3, "0", "@[User::A] + 1")];
        check(Evaluate("@[User::V0]", chain) == "DT_I4 13" && Evaluate("@[User::V0]", [], chain) == "DT_I4 13" && Evaluate("@[User::A]", ring) == Evaluate("@[User::A]", [], ring),
            "Expressions are evaluated after those they name, however many, and a circle of them ends");
        // On the small stack of a pool thread, like a request.
        DtsxVariable[] longChain = [.. Enumerable.Range(0, 20_000).Select(i => Variable($"V{i}", 3, "0", $"@[User::V{i + 1}] + 1")), Variable("V20000", 3, "1")];
        check(Task.Run(() => Evaluate("@[User::V0]", longChain)).GetAwaiter().GetResult() == "DT_I4 20001", "A very long chain of expressions does not overflow the stack");

        var other = Variable("X", 3, "1", "2");
        other.Namespace = "Other";
        check(Evaluate("@X", [other]) == "DT_I4 2", "A variable of another namespace has the value of its expression without its namespace too");
        var usesOther = Variable("A", 3, "0", "@X + 1");
        check(Evaluate("@[User::A]", [usesOther, other]) == "DT_I4 3" && Evaluate("@[User::A]", [other, usesOther]) == "DT_I4 3"
            && Evaluate("@[User::A]", [usesOther, other, Variable("X", 3, "0", "5")]) == "DT_I4 6",
            "An expression that names it without its namespace is evaluated after it, wherever it stands, and one of User goes first");
    }

    /// <summary>Renames a sensitive item and adds a new one under its former name in the same save, for package variables and project parameters.</summary>
    private static async Task CheckNewRowUnderAFormerNameAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-former-name-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            const string password = "FormerNameVault!2026", oldId = "{D2222222-2222-4222-8222-222222222222}";
            var crypto = new SsisPasswordCryptoProvider();
            using var dispatcher = new SsisStudioDispatcher();
            async Task<T> Send<T>(string method, object args) => (T)await dispatcher.DispatchAsync(method, JsonSerializer.SerializeToElement(args, args.GetType(), json), json, CancellationToken.None);
            var created = await Send<SsisStudioCreateProjectResult>("ssisStudio.createProject", new SsisStudioCreateProjectArgs(
                RootPath: tempDir, SolutionPath: null, SolutionName: "Names", ProjectName: "Names", DeploymentModel: "Project", TargetServerVersion: "SQLServer2022", ProtectionLevel: "EncryptSensitiveWithPassword", CleanGitMode: true, Password: password));
            var (session, key) = (created.SolutionSessionId, created.ProjectGuid);
            var projectDir = Path.GetDirectoryName(created.ProjectPath)!;

            var pkgPath = Path.Combine(projectDir, "Package.dtsx");
            DtsxPackage ReadPackage() => DtsxSerializer.Parse(crypto.DecryptPackageXml(File.ReadAllText(pkgPath), password.AsSpan()));
            void WriteVariables(params DtsxVariable[] variables)
            {
                var package = ReadPackage();
                package.Variables.Clear();
                package.Variables.AddRange(variables);
                File.WriteAllText(pkgPath, crypto.EncryptPackageXml(DtsxSerializer.Write(package, DtsxSaveMode.CleanGit), password.AsSpan(), package.ProtectionLevel));
            }
            DtsxVariable Stored(string id, string name, string value, bool sensitive, bool marked) => new()
            {
                DtsId = id, RefId = $"Package.Variables[User::{name}]", ObjectName = name, Namespace = "User", DataType = 8, Value = value, Sensitive = sensitive,
                UnknownAttributes = marked ? new Dictionary<XName, string> { [SsisNamespaces.Dts + "IncludeInDebugDump"] = "6789" } : [],
            };
            static bool Marked(DtsxVariable v) => v.UnknownAttributes.Any(a => a.Key.LocalName == "IncludeInDebugDump");
            var scope = "";
            async Task<List<DtsxVariable>> SaveVariables(params (string? Id, string Name, bool Sensitive, string? FormerName)[] rows)
            {
                await Send<SsisStudioPackageVariablesResult>("ssisStudio.savePackageVariables", new SsisStudioSavePackageVariablesArgs(session, tempDir, pkgPath, created.ProjectPath, key,
                    [.. rows.Select(r => new SsisStudioVariableWriteDto(r.Id, scope, "User", r.Name, 8, r.Sensitive ? null : "new", r.Sensitive, false, false, false, false, "",
                        r.FormerName is null ? null : new SsisStudioVariableNameDto(scope, "User", r.FormerName)))]));
                return ReadPackage().Variables;
            }

            WriteVariables(Stored(oldId, "Token", "old secret", sensitive: true, marked: true));
            scope = (await Send<SsisStudioPackageVariablesResult>("ssisStudio.getPackageVariables", new SsisStudioGetPackageVariablesArgs(session, tempDir, pkgPath, created.ProjectPath, key))).Scopes.Single(s => s.Kind == "package").Id;
            var saved = await SaveVariables((oldId, "OldToken", true, "Token"), (null, "Token", true, null));
            check(saved is [{ ObjectName: "OldToken", DtsId: oldId, Value: "old secret" } renamed, { ObjectName: "Token" } added] && Marked(renamed)
                && Guid.TryParse(added.DtsId, out _) && added.DtsId != oldId && string.IsNullOrEmpty(added.Value) && !Marked(added),
                "A new variable with the former name of one renamed in the same save gets an id of its own and neither its secret nor its attributes");
            saved = await SaveVariables((null, "OldToken", true, null));
            check(saved is [{ DtsId: oldId, Value: "old secret" }], "A variable without an id whose name no other row holds is still the stored one");

            WriteVariables(Stored(oldId, "OldToken", "old secret", sensitive: true, marked: true), Stored(oldId, "Token", "plain", sensitive: false, marked: false));
            saved = await SaveVariables((oldId, "Renamed", true, "OldToken"), (oldId, "Token", false, null));
            check(saved is [{ ObjectName: "Renamed", DtsId: oldId, Value: "old secret" } first, { ObjectName: "Token", Value: "new" } second] && Marked(first) && !Marked(second)
                && Guid.TryParse(second.DtsId, out _) && second.DtsId != oldId,
                "Two variables stored with one id are told apart, and a save gives the second an id of its own");
            foreach (var name in new[] { "MaxToken", "OldToken" })
            {
                WriteVariables(Stored(oldId, "OldToken", "old secret", sensitive: true, marked: true), Stored(oldId, "Token", "new secret", sensitive: true, marked: false));
                saved = await SaveVariables((oldId, name, true, "Token"));
                check(saved is [{ DtsId: oldId, Value: "new secret" } left] && left.ObjectName == name && !Marked(left),
                    $"Of two variables stored with one id, the second renamed to {name} keeps its secret and attributes when the first is deleted in the same save");
            }
            WriteVariables(Stored(oldId, "OldToken", "old secret", sensitive: true, marked: true), Stored(oldId, "Token", "new secret", sensitive: true, marked: false));
            saved = await SaveVariables((oldId, "MaxToken", true, null));
            check(saved is [var unknown] && string.IsNullOrEmpty(unknown.Value) && !Marked(unknown), "A variable that could be either of two stored with one id gets nothing of either");
            WriteVariables(Stored("", "Token", "old secret", sensitive: true, marked: true));
            saved = await SaveVariables((null, "MaxToken", true, "Token"));
            check(saved is [{ ObjectName: "MaxToken", Value: "old secret" } idless] && Marked(idless), "A variable stored without an id keeps its secret and attributes when it is renamed");

            var paramsPath = Path.Combine(projectDir, "Project.params");
            async Task<List<SsisProjectParameter>> SaveParameters(params (string? Id, string Name, string? PreviousName)[] rows)
            {
                await Send<SsisStudioProjectParamsResult>("ssisStudio.saveProjectParams", new SsisStudioSaveProjectParamsArgs(session, tempDir, created.ProjectPath, key, null,
                    [.. rows.Select(r => new SsisStudioProjectParamWriteDto(r.Id, r.Name, r.PreviousName, 18, true, false, null, false, ""))]));
                return ProjectParamsSerializer.Parse(crypto.DecryptProjectParamsXml(File.ReadAllText(paramsPath), password.AsSpan())).Parameters;
            }
            void WriteParameters(params SsisProjectParameter[] parameters)
            {
                var doc = new ProjectParamsDocument();
                doc.Parameters.AddRange(parameters);
                File.WriteAllText(paramsPath, crypto.EncryptProjectParamsXml(ProjectParamsSerializer.Write(doc), password.AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword));
            }
            SsisProjectParameter Parameter(string name, string value) => new() { Id = oldId, Name = name, DataType = 18, Sensitive = true, Value = value, CreationName = name };

            foreach (var (id, kind) in new[] { (oldId, "a parameter"), ("", "a parameter stored without an id") })
            {
                var stored = Parameter("ApiKey", "old secret");
                stored.Id = id;
                WriteParameters(stored);
                // Reading keeps the secret in the slot of its name, as opening the tab does.
                await Send<SsisStudioProjectParamsResult>("ssisStudio.getProjectParams", new SsisStudioGetProjectParamsArgs(session, tempDir, created.ProjectPath, key));
                var parameters = await SaveParameters((id.Length == 0 ? null : id, "OldApiKey", "ApiKey"), (null, "ApiKey", null));
                check(parameters is [{ Name: "OldApiKey", Value: "old secret", CreationName: "ApiKey" } kept, { Name: "ApiKey", CreationName: "" } fresh]
                    && (id.Length == 0 || kept.Id == id) && Guid.TryParse(fresh.Id, out _) && fresh.Id != kept.Id && string.IsNullOrEmpty(fresh.Value),
                    $"A new parameter with the former name of {kind} renamed in the same save gets an id of its own and not its secret");
            }

            dispatcher.State.RemoveSecret(session, key, "projectParam", "Project.params", "OldApiKey");
            WriteParameters(Parameter("OldApiKey", "old secret"), Parameter("ApiKey", "new secret"));
            var repaired = await SaveParameters((oldId, "OldApiKey", null), (oldId, "ApiKey", null));
            check(repaired is [{ Id: oldId, Value: "old secret" }, { Value: "new secret" } other] && Guid.TryParse(other.Id, out _) && other.Id != oldId,
                "Project.params with two parameters of one id saves, and the second gets an id of its own");

            async Task<List<SsisProjectParameter>> Rename(bool sameId, params (int Row, string Name)[] rows)
            {
                string[] names = ["ApiKey", "Token"], ids = [oldId, sameId ? oldId : "{D3333333-3333-4333-8333-333333333333}"];
                foreach (var name in names.Append("Other")) dispatcher.State.RemoveSecret(session, key, "projectParam", "Project.params", name);
                var parameters = names.Zip(ids).Select(p => { var stored = Parameter(p.First, p.First + " secret"); stored.Id = p.Second; return stored; });
                WriteParameters([.. parameters]);
                await Send<SsisStudioProjectParamsResult>("ssisStudio.getProjectParams", new SsisStudioGetProjectParamsArgs(session, tempDir, created.ProjectPath, key));
                return await SaveParameters([.. rows.Select(r => ((string?)ids[r.Row], r.Name, names[r.Row] == r.Name ? null : names[r.Row]))]);
            }
            foreach (var sameId in new[] { false, true })
            {
                var ids = sameId ? "one id" : "ids of their own";
                check(await Rename(sameId, (1, "Other")) is [{ Name: "Other", Value: "Token secret", CreationName: "Token" }],
                    $"Of two parameters with {ids}, one renamed keeps its secret when the other is deleted in the same save");
                check(await Rename(sameId, (1, "ApiKey")) is [{ Name: "ApiKey", Value: "Token secret", CreationName: "Token" }],
                    $"Of two parameters with {ids}, one keeps its secret under the name of the other, deleted in the same save");
                check(await Rename(sameId, (0, "Token"), (1, "ApiKey")) is [{ Name: "Token", Value: "ApiKey secret" }, { Name: "ApiKey", Value: "Token secret" }],
                    $"Two parameters with {ids} that swap names keep their secrets");
                check(await Rename(sameId, (0, "Token"), (1, "Other")) is [{ Name: "Token", Value: "ApiKey secret" }, { Name: "Other", Value: "Token secret" }],
                    $"A parameter that takes the name of another with {ids}, renamed in the same save, keeps its secret");
            }

            // Set under an interim name, the secret waits there while another parameter takes that name.
            async Task<List<SsisProjectParameter>> TakeInterimName(bool reversed, (string? Id, string Name, string? PreviousName) taker)
            {
                const string alphaId = "{D4444444-4444-4444-8444-444444444444}";
                foreach (var name in new[] { "Alpha", "Beta", "Gamma", "Delta" }) dispatcher.State.RemoveSecret(session, key, "projectParam", "Project.params", name);
                var alpha = Parameter("Alpha", "Alpha secret");
                alpha.Id = alphaId;
                WriteParameters(alpha, Parameter("Delta", "Delta secret"));
                await Send<SsisStudioProjectParamsResult>("ssisStudio.getProjectParams", new SsisStudioGetProjectParamsArgs(session, tempDir, created.ProjectPath, key));
                dispatcher.State.SetSecret(session, key, "projectParam", "Project.params", "Beta", "set secret");
                (string?, string, string?) setter = (alphaId, "Gamma", "Beta");
                return [.. (await SaveParameters(reversed ? [taker, setter] : [setter, taker])).OrderByDescending(p => p.Name, StringComparer.Ordinal)];
            }
            foreach (var reversed in new[] { false, true })
            {
                var order = reversed ? "before" : "after";
                check(await TakeInterimName(reversed, (oldId, "Beta", "Delta")) is [{ Name: "Gamma", Value: "set secret" }, { Name: "Beta", Value: "Delta secret" }],
                    $"A parameter {order} one whose secret was set under an interim name keeps its own secret when it takes that name");
                check(await TakeInterimName(reversed, (null, "beta", null)) is [{ Name: "beta" } taken, { Name: "Gamma", Value: "set secret" }] && string.IsNullOrEmpty(taken.Value),
                    $"A new parameter {order} one whose secret was set under an interim name takes that name without the secret");
            }
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    private static async Task CheckBackendHandlersAndSecretIsolationAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // Verify all 5 new RPC methods are registered on SqlService.MethodNames and SsisStudio lane,
        // and NONE of them require SensitiveMethods (since secret writes reuse ssisStudio.setSecret).
        string[] newMethods =
        [
            "ssisStudio.getProjectParams",
            "ssisStudio.saveProjectParams",
            "ssisStudio.getPackageVariables",
            "ssisStudio.savePackageVariables",
            "ssisStudio.evaluateExpression"
        ];
        using (var sql = new SqlService())
        {
            foreach (var m in newMethods)
            {
                check(SqlService.MethodNames.Contains(m), $"SqlService.MethodNames contains {m}");
                check(sql.LaneOf(m) == RequestLane.SsisStudio, $"{m} routes to RequestLane.SsisStudio");
                check(!SqlService.SensitiveMethods.Contains(m), $"{m} is not in SensitiveMethods (reuses ssisStudio.setSecret)");
            }
        }

        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-expr-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            const string projectPassword = "VaultTestPassword!2026";
            const string initialSecret = "SUPER_SECRET_API_KEY_991122";
            const string rotatedSecret = "ROTATED_SECRET_API_KEY_778899";

            using var dispatcher = new SsisStudioDispatcher();

            // 1. Create password-encrypted project
            var createArgs = JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                RootPath: tempDir,
                SolutionPath: null,
                SolutionName: "ExprSuite",
                ProjectName: "RetailDW",
                DeploymentModel: "Project",
                TargetServerVersion: "SQLServer2022",
                ProtectionLevel: "EncryptSensitiveWithPassword",
                CleanGitMode: true,
                Password: projectPassword), json);
            var created = (SsisStudioCreateProjectResult)await dispatcher.DispatchAsync("ssisStudio.createProject", createArgs, json, CancellationToken.None);
            var sessionId = created.SolutionSessionId;
            var projectDir = Path.GetDirectoryName(created.ProjectPath)!;

            // 2. Stage secret via write-only ssisStudio.setSecret, then save Project.params
            var setSecretArgs = JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                sessionId, created.ProjectGuid, "projectParam", "Project.params", "ApiKey", initialSecret), json);
            var setSecretRes = (SsisStudioSetSecretResult)await dispatcher.DispatchAsync("ssisStudio.setSecret", setSecretArgs, json, CancellationToken.None);
            check(Equals(setSecretRes, new SsisStudioSetSecretResult(true)), "setSecret stores sensitive project parameter value in backend memory");

            var saveParamsArgs = JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                sessionId, tempDir, created.ProjectPath, created.ProjectGuid, ProtectionLevel: null,
                Parameters:
                [
                    new(null, "TargetBatchDate", null, 18, Sensitive: false, Required: true, Value: "2026-12-03", ClearSecret: false, Description: "Batch date"),
                    new(null, "ApiKey", null, 18, Sensitive: true, Required: true, Value: null, ClearSecret: false, Description: "Partner API token")
                ]), json);
            var savedParams = (SsisStudioProjectParamsResult)await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", saveParamsArgs, json, CancellationToken.None);
            var serializedSaved = JsonSerializer.Serialize(savedParams, json);
            check(!serializedSaved.Contains(initialSecret, StringComparison.Ordinal), "saveProjectParams IPC response NEVER leaks sensitive value");
            var apiKeyDto = savedParams.Parameters.Single(p => p.Name == "ApiKey");
            check(apiKeyDto.Sensitive && apiKeyDto.HasValue && apiKeyDto.Value is null, "Sensitive param returns { sensitive: true, hasValue: true, value: null }");

            // Verify Project.params on disk does NOT contain plaintext initialSecret (encrypted with password!)
            var paramsOnDisk = File.ReadAllText(Path.Combine(projectDir, "Project.params"));
            check(!paramsOnDisk.Contains(initialSecret, StringComparison.Ordinal), "Encrypted Project.params on disk never stores plaintext secret");

            // 3. Reject any attempt to send plaintext value in saveProjectParams for a sensitive parameter
            var rejectedPlaintext = false;
            try
            {
                var badSaveArgs = JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                    sessionId, tempDir, created.ProjectPath, created.ProjectGuid, null,
                    [new(apiKeyDto.Id, "ApiKey", null, 18, Sensitive: true, Required: true, Value: "LEAKED_VALUE", ClearSecret: false, Description: "")]), json);
                await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", badSaveArgs, json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                rejectedPlaintext = true;
            }
            check(rejectedPlaintext, "saveProjectParams rejects plaintext value on sensitive parameter with INVALID_PARAMS");

            // 4. Reload Project.params and confirm non-leakage + unchanged secret preservation on unrelated edit
            var getParamsArgs = JsonSerializer.SerializeToElement(new SsisStudioGetProjectParamsArgs(
                sessionId, tempDir, created.ProjectPath, created.ProjectGuid), json);
            var loadedParams = (SsisStudioProjectParamsResult)await dispatcher.DispatchAsync("ssisStudio.getProjectParams", getParamsArgs, json, CancellationToken.None);
            var serializedLoaded = JsonSerializer.Serialize(loadedParams, json);
            check(!serializedLoaded.Contains(initialSecret, StringComparison.Ordinal), "getProjectParams IPC response NEVER leaks sensitive value");
            check(loadedParams.Parameters.Single(p => p.Name == "ApiKey") is { Sensitive: true, HasValue: true, Value: null },
                "getProjectParams preserves HasValue=true while keeping Value=null");

            // Edit TargetBatchDate without touching ApiKey -> ApiKey secret must remain preserved on disk!
            var editOtherArgs = JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                sessionId, tempDir, created.ProjectPath, created.ProjectGuid, null,
                [
                    new(loadedParams.Parameters.Single(p => p.Name == "TargetBatchDate").Id, "TargetBatchDate", null, 18, false, true, "2026-12-04", false, "Updated date"),
                    new(apiKeyDto.Id, "ApiKey", null, 18, true, true, null, false, "Partner API token")
                ]), json);
            await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", editOtherArgs, json, CancellationToken.None);

            // Decrypt Project.params directly with SsisPasswordCryptoProvider to verify unchanged secret was preserved!
            var decryptedAfterEdit = new SsisPasswordCryptoProvider().DecryptProjectParamsXml(
                File.ReadAllText(Path.Combine(projectDir, "Project.params")),
                projectPassword.AsSpan());
            var preservedDoc = ProjectParamsSerializer.Parse(decryptedAfterEdit);
            check(preservedDoc.Parameters.Single(p => p.Name == "ApiKey").Value == initialSecret,
                "Unchanged sensitive parameter value is preserved in backend memory & disk across unrelated edits");

            // Rotate secret via setSecret and save
            await dispatcher.DispatchAsync("ssisStudio.setSecret", JsonSerializer.SerializeToElement(
                new SsisStudioSetSecretArgs(sessionId, created.ProjectGuid, "projectParam", "Project.params", "ApiKey", rotatedSecret), json), json, CancellationToken.None);
            await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", editOtherArgs, json, CancellationToken.None);
            var decryptedAfterRotate = new SsisPasswordCryptoProvider().DecryptProjectParamsXml(
                File.ReadAllText(Path.Combine(projectDir, "Project.params")),
                projectPassword.AsSpan());
            check(ProjectParamsSerializer.Parse(decryptedAfterRotate).Parameters.Single(p => p.Name == "ApiKey").Value == rotatedSecret,
                "Rotated secret written via setSecret persists encrypted on disk");

            // 5. Evaluate expression referencing sensitive @[$Project::ApiKey] -> MUST mask & never leak!
            var pkgPath = Path.Combine(projectDir, "Package.dtsx");
            var evalSensitiveArgs = JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                sessionId,
                Expression: "\"Bearer \" + @[$Project::ApiKey]",
                RootPath: tempDir,
                PackagePath: pkgPath,
                ProjectPath: created.ProjectPath,
                ProjectKey: created.ProjectGuid), json);
            var evalSensitiveRes = (SsisStudioEvaluateExpressionResult)await dispatcher.DispatchAsync("ssisStudio.evaluateExpression", evalSensitiveArgs, json, CancellationToken.None);
            var serializedEval = JsonSerializer.Serialize(evalSensitiveRes, json);
            check(!serializedEval.Contains(rotatedSecret, StringComparison.Ordinal) && !serializedEval.Contains(initialSecret, StringComparison.Ordinal),
                "evaluateExpression NEVER leaks decrypted sensitive parameter into result or refs");
            check(evalSensitiveRes.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.SensitiveReferenceMasked),
                "evaluateExpression emits EXPR_SENSITIVE_MASKED warning when referencing sensitive param");

            // Providing explicit temporary test override allows previewing without exposing real secret
            var evalOverrideArgs = JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                sessionId,
                Expression: "\"Bearer \" + @[$Project::ApiKey]",
                RootPath: tempDir,
                PackagePath: pkgPath,
                ProjectPath: created.ProjectPath,
                ProjectKey: created.ProjectGuid,
                Overrides: new Dictionary<string, SsisStudioExpressionOverrideDto>
                {
                    ["@[$Project::ApiKey]"] = new("SAMPLE_TOKEN_123", "DT_WSTR(50)")
                }), json);
            var evalOverrideRes = (SsisStudioEvaluateExpressionResult)await dispatcher.DispatchAsync("ssisStudio.evaluateExpression", evalOverrideArgs, json, CancellationToken.None);
            check(evalOverrideRes.Valid && evalOverrideRes.ResultValue == "Bearer SAMPLE_TOKEN_123",
                "evaluateExpression applies temporary test overrides cleanly");

            // 6. Scoped Package Variables read/write + live Evaluated Preview + System:: read-only enforcement
            // Add a Sequence Container and Data Flow executable to Package.dtsx so we verify multi-scope discovery.
            var pkgRaw = new SsisPasswordCryptoProvider().DecryptPackageXml(File.ReadAllText(pkgPath), projectPassword.AsSpan());
            var pkg = DtsxSerializer.Parse(pkgRaw);
            pkg.Executables.Add(new DtsxExecutable
            {
                RefId = "Package\\Load Sequence",
                ObjectName = "Load Sequence",
                CreationName = "STOCK:SEQUENCE",
                DtsId = "{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        RefId = "Package\\Load Sequence\\Transform Sales",
                        ObjectName = "Transform Sales",
                        CreationName = "Microsoft.Pipeline",
                        DtsId = "{BBBBBBBB-CCCC-DDDD-EEEE-FFFFFFFFFFFF}"
                    }
                }
            });
            var updatedPkgXml = new SsisPasswordCryptoProvider().EncryptPackageXml(
                DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), projectPassword.AsSpan(), pkg.ProtectionLevel);
            File.WriteAllText(pkgPath, updatedPkgXml);

            var getVarsArgs = JsonSerializer.SerializeToElement(new SsisStudioGetPackageVariablesArgs(
                sessionId, tempDir, pkgPath, created.ProjectPath, created.ProjectGuid), json);
            var initialVars = (SsisStudioPackageVariablesResult)await dispatcher.DispatchAsync("ssisStudio.getPackageVariables", getVarsArgs, json, CancellationToken.None);
            check(initialVars.Scopes.Any(s => s.Kind == "package")
                && initialVars.Scopes.Any(s => s.Kind == "container")
                && initialVars.Scopes.Any(s => s.Kind == "dataFlow"),
                "getPackageVariables discovers Package, Container, and Data Flow scopes");
            check(initialVars.SystemVariables.Any(s => s.Name == "PackageName"), "getPackageVariables includes read-only System:: metadata");
            check(initialVars.ProjectParameters.Single(p => p.Name == "ApiKey") is { Sensitive: true, PreviewValue: null },
                "getPackageVariables redacts sensitive $Project:: parameter previews");

            // Save scoped variables (one in Package scope, one expression var in Container scope referencing $Project::TargetBatchDate)
            var containerScope = initialVars.Scopes.Single(s => s.Kind == "container");
            var pkgScope = initialVars.Scopes.Single(s => s.Kind == "package");
            var saveVarsArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                sessionId, tempDir, pkgPath, created.ProjectPath, created.ProjectGuid,
                [
                    new(null, pkgScope.Id, "User", "StagingRowCount", 3, "142800", false, false, false, false, false, ""),
                    new(null, containerScope.Id, "User", "ArchivePath", 8, "", false, false, false, false, true,
                        "\"\\\\\\\\etl\\\\\" + @[$Project::TargetBatchDate] + \"\\\\\" + (DT_WSTR, 10)@[User::StagingRowCount]")
                ]), json);
            var savedVars = (SsisStudioPackageVariablesResult)await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", saveVarsArgs, json, CancellationToken.None);
            var archiveVar = savedVars.Variables.Single(v => v.Name == "ArchivePath");
            check(archiveVar.ScopeKind == "container" && archiveVar.EvaluateAsExpression
                && archiveVar.EvaluatedPreview == "\\\\etl\\2026-12-04\\142800",
                "savePackageVariables persists scoped variables and evaluates expression preview across scopes");

            // Attempting to write a System:: variable is refused
            var refusedSystemWrite = false;
            try
            {
                var badSysArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                    sessionId, tempDir, pkgPath, created.ProjectPath, created.ProjectGuid,
                    [new(null, pkgScope.Id, "System", "PackageName", 8, "Hacked", false, false, true, false, false, "")]), json);
                await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", badSysArgs, json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                refusedSystemWrite = true;
            }
            check(refusedSystemWrite, "savePackageVariables refuses modifications to read-only System:: namespace");

            // ---- Regression #8: Evaluator edge cases ----
            var nullCondTyped = SsisExpressionEngine.Evaluate("NULL(DT_BOOL) ? \"yes\" : \"no\"");
            check(nullCondTyped.Valid && nullCondTyped.Value is { IsNull: true } && nullCondTyped.ResultType.IsString,
                "NULL conditional preserves compatible branch type (DT_WSTR)");

            var nullCondMismatch = SsisExpressionEngine.Evaluate("NULL(DT_BOOL) ? 1 : \"no\"");
            check(!nullCondMismatch.Valid && nullCondMismatch.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.TypeMismatch),
                "NULL conditional rejects incompatible branch types");

            foreach (var expression in new[] { "NULL(DT_BOOL) ? (1 / 0) : 1", "NULL(DT_BOOL) ? 1 : (1 / 0)",
                "NULL(DT_BOOL) ? (DT_I4)\"not-an-int\" : 1", "NULL(DT_BOOL) ? SUBSTRING(\"x\", -1, 5) : \"ok\"",
                "NULL(DT_BOOL) ? (1 / 0) : \"no\"" })
                check(!SsisExpressionEngine.Evaluate(expression).Valid, $"Invalid operand with a NULL predicate fails in {expression}");

            var nullCondSquare = SsisExpressionEngine.Evaluate("NULL(DT_BOOL) ? SQUARE(2) : 1");
            check(nullCondSquare.Valid && nullCondSquare.Value is { IsNull: true } && nullCondSquare.ResultType.Kind == SsisDataTypeKind.R8,
                $"UI-561: NULL(DT_BOOL) ? SQUARE(2) : 1 yields DT_R8 (got {nullCondSquare.ResultType.ToSsisString()})");

            var nullCondCeiling = SsisExpressionEngine.Evaluate("NULL(DT_BOOL) ? CEILING(2) : 1");
            check(nullCondCeiling.Valid && nullCondCeiling.Value is { IsNull: true } && nullCondCeiling.ResultType.Kind == SsisDataTypeKind.R8,
                $"UI-561: NULL(DT_BOOL) ? CEILING(2) : 1 yields DT_R8 (got {nullCondCeiling.ResultType.ToSsisString()})");

            var nullCondFloorDec = SsisExpressionEngine.Evaluate("NULL(DT_BOOL) ? FLOOR((DT_NUMERIC, 10, 2)1.50) : (DT_NUMERIC, 10, 0)1");
            check(nullCondFloorDec.Valid && nullCondFloorDec.Value is { IsNull: true } && nullCondFloorDec.ResultType.Kind == SsisDataTypeKind.Numeric && nullCondFloorDec.ResultType.Scale == 0,
                $"UI-561: NULL(DT_BOOL) ? FLOOR(DT_NUMERIC) yields DT_NUMERIC scale 0 (got {nullCondFloorDec.ResultType.ToSsisString()})");

            var i4Overflow = SsisExpressionEngine.Evaluate("2147483647 + 1");
            check(!i4Overflow.Valid && i4Overflow.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.ArithmeticOverflow),
                "DT_I4 + DT_I4 overflow reports EXPR_OVERFLOW instead of widening to DT_I8");

            var cyOverflow = SsisExpressionEngine.Evaluate("(DT_CY)\"999999999999999.00\"");
            check(!cyOverflow.Valid && cyOverflow.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastOverflow),
                "DT_CY cast enforces 64-bit currency upper bound");

            var cyMaxOk = SsisExpressionEngine.Evaluate("(DT_CY)\"922337203685477.5807\"");
            check(cyMaxOk.Valid && cyMaxOk.Value?.RawValue is 922_337_203_685_477.5807m,
                "DT_CY cast accepts exact currency upper bound");

            var wkSatToSun = SsisExpressionEngine.Evaluate("DATEDIFF(\"wk\", (DT_DBTIMESTAMP)\"2026-01-03\", (DT_DBTIMESTAMP)\"2026-01-04\")");
            check(wkSatToSun.Valid && wkSatToSun.Value?.RawValue is 1,
                "DATEDIFF('wk', Sat, Sun) counts Sunday week-boundary crossing as 1");

            var wkSunToSat = SsisExpressionEngine.Evaluate("DATEDIFF(\"wk\", (DT_DBTIMESTAMP)\"2026-01-04\", (DT_DBTIMESTAMP)\"2026-01-10\")");
            check(wkSunToSat.Valid && wkSunToSat.Value?.RawValue is 0,
                "DATEDIFF('wk', Sun, Sat) within same week returns 0");

            var state = dispatcher.State;
            var paramsPath = Path.Combine(projectDir, "Project.params");

            // ---- Regression #8 (handler): Invalid non-sensitive design value is refused on save, and pre-existing bad values on disk still open & report EXPR_INVALID_DESIGN_VALUE ----
            var badDesignSaveArgs = JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                sessionId, tempDir, created.ProjectPath, created.ProjectGuid, "EncryptSensitiveWithPassword",
                [
                    new("{11111111-1111-1111-1111-111111111111}", "TargetBatchDate", null, 18, false, true, "2026-12-04", false, "Batch date"),
                    new("{22222222-2222-2222-2222-222222222222}", "ApiKey", null, 18, true, true, null, false, "Partner key"),
                    new(null, "BrokenIntParam", null, 9, false, false, "not-an-integer", false, "Bad int")
                ]), json);
            var refusedBadParamValue = false;
            string? badParamErr = null;
            try
            {
                await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", badDesignSaveArgs, json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                refusedBadParamValue = true;
                badParamErr = ex.Message;
            }
            check(refusedBadParamValue && badParamErr is not null && badParamErr.Contains("Row 3", StringComparison.Ordinal) && badParamErr.Contains("BrokenIntParam", StringComparison.Ordinal),
                "saveProjectParams refuses invalid Int32 design value and names the offending row");

            // Plant a pre-existing Project.params with a bad design value directly on disk (simulating an existing file)
            var preExistingBadDoc = new ProjectParamsDocument();
            preExistingBadDoc.Parameters.Add(new SsisProjectParameter { Id = "{11111111-1111-1111-1111-111111111111}", Name = "TargetBatchDate", DataType = 18, Required = true, Value = "2026-12-04", Description = "Batch date" });
            preExistingBadDoc.Parameters.Add(new SsisProjectParameter { Id = "{22222222-2222-2222-2222-222222222222}", Name = "ApiKey", DataType = 18, Sensitive = true, Required = true, Value = "SuperSecret_V2", Description = "Partner key" });
            preExistingBadDoc.Parameters.Add(new SsisProjectParameter { Id = "{33333333-3333-3333-3333-333333333333}", Name = "BrokenIntParam", DataType = 9, Value = "not-an-integer", Description = "Bad int" });
            var preExistingBadXml = ((SsisPasswordCryptoProvider)state.PasswordCrypto).EncryptProjectParamsXml(
                ProjectParamsSerializer.Write(preExistingBadDoc, stripSensitive: false),
                projectPassword.AsSpan(),
                SsisProtectionLevel.EncryptSensitiveWithPassword);
            File.WriteAllText(paramsPath, preExistingBadXml);

            var openedBadParams = (SsisStudioProjectParamsResult)await dispatcher.DispatchAsync(
                "ssisStudio.getProjectParams",
                JsonSerializer.SerializeToElement(new SsisStudioGetProjectParamsArgs(sessionId, tempDir, created.ProjectPath, created.ProjectGuid), json),
                json, CancellationToken.None);
            check(openedBadParams.Parameters.Any(p => p.Name == "BrokenIntParam" && p.Value == "not-an-integer"),
                "getProjectParams still opens pre-existing Project.params with an invalid design value on disk");

            var badDesignEval = (SsisStudioEvaluateExpressionResult)await dispatcher.DispatchAsync(
                "ssisStudio.evaluateExpression",
                JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                    sessionId, "@[$Project::BrokenIntParam] + 1", tempDir, pkgPath, created.ProjectPath, created.ProjectGuid, pkgScope.Id, null), json),
                json, CancellationToken.None);
            check(!badDesignEval.Valid && badDesignEval.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.InvalidDesignValue),
                "Unparseable non-sensitive design value emits EXPR_INVALID_DESIGN_VALUE instead of EXPR_UNRESOLVED_REF");

            // ---- Regression #2: Scope isolation, ancestor shadowing & unknown scope rejection ----
            var scopedPkgXml = SsisXml.LoadFile(tempDir, pkgPath);
            var scopedPkg = DtsxSerializer.Parse(state.PasswordCrypto.DecryptPackageXml(SsisXml.WriteCanonical(scopedPkgXml), projectPassword.AsSpan()));
            scopedPkg.Executables.Add(new DtsxExecutable
            {
                RefId = "Package\\SiblingContainerB",
                DtsId = "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}",
                ObjectName = "SiblingContainerB",
                CreationName = "STOCK:SEQUENCE",
                Variables =
                [
                    new DtsxVariable { DtsId = "{B1111111-1111-1111-1111-111111111111}", RefId = "Package\\SiblingContainerB.Variables[User::OnlyB]", ObjectName = "OnlyB", Namespace = "User", DataType = 8, Value = "fromB" },
                    new DtsxVariable { DtsId = "{B2222222-2222-2222-2222-222222222222}", RefId = "Package\\SiblingContainerB.Variables[User::Shadowed]", ObjectName = "Shadowed", Namespace = "User", DataType = 8, Value = "bVal" }
                ]
            });
            var seqA = scopedPkg.Executables.First(e => e.ObjectName == "Load Sequence");
            seqA.Variables.Add(new DtsxVariable { DtsId = "{A1111111-1111-1111-1111-111111111111}", RefId = $"{seqA.RefId}.Variables[User::OnlyA]", ObjectName = "OnlyA", Namespace = "User", DataType = 8, Value = "fromA" });
            seqA.Variables.Add(new DtsxVariable { DtsId = "{A2222222-2222-2222-2222-222222222222}", RefId = $"{seqA.RefId}.Variables[User::Shadowed]", ObjectName = "Shadowed", Namespace = "User", DataType = 8, Value = "aVal" });
            scopedPkg.Variables.Add(new DtsxVariable { DtsId = "{P2222222-2222-2222-2222-222222222222}", RefId = "Package.Variables[User::Shadowed]", ObjectName = "Shadowed", Namespace = "User", DataType = 8, Value = "pkgVal" });
            var encryptedScopedXml = state.PasswordCrypto.EncryptPackageXml(DtsxSerializer.Write(scopedPkg), projectPassword.AsSpan(), scopedPkg.ProtectionLevel);
            File.WriteAllText(pkgPath, encryptedScopedXml);

            // Omitted scopeId resolves ONLY package root (no sibling leak)
            var rootEvalShadowed = (SsisStudioEvaluateExpressionResult)await dispatcher.DispatchAsync(
                "ssisStudio.evaluateExpression",
                JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                    sessionId, "@[User::Shadowed]", tempDir, pkgPath, created.ProjectPath, created.ProjectGuid, null, null), json),
                json, CancellationToken.None);
            check(rootEvalShadowed.Valid && rootEvalShadowed.ResultValue == "pkgVal",
                "Omitted scopeId resolves package-root variable value without sibling shadowing");

            async Task<SsisStudioEvaluateExpressionResult> EvaluateAssignment(bool allow) => (SsisStudioEvaluateExpressionResult)await dispatcher.DispatchAsync(
                "ssisStudio.evaluateExpression",
                JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                    sessionId, "@[User::Shadowed] = \"next\"", tempDir, pkgPath, created.ProjectPath, created.ProjectGuid, AllowAssignment: allow), json),
                json, CancellationToken.None);
            var assigned = await EvaluateAssignment(allow: true);
            check(assigned.Valid && assigned.ResultValue == "next" && assigned.ReferencedVariables.Single().ResolvedValue == "pkgVal" && !(await EvaluateAssignment(allow: false)).Valid,
                "An assignment evaluates only where the expression may assign a variable");

            var rootEvalSiblingLeak = (SsisStudioEvaluateExpressionResult)await dispatcher.DispatchAsync(
                "ssisStudio.evaluateExpression",
                JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                    sessionId, "@[User::OnlyA]", tempDir, pkgPath, created.ProjectPath, created.ProjectGuid, null, null), json),
                json, CancellationToken.None);
            check(!rootEvalSiblingLeak.Valid && rootEvalSiblingLeak.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.UnresolvedReference),
                "Omitted scopeId does not leak container-scoped variables");

            // Child DataFlow under LoadSequence sees LoadSequence's shadowed value, not Package's or SiblingContainerB's
            var dfScope = initialVars.Scopes.Single(s => s.Kind == "dataFlow");
            var dfEvalShadowed = (SsisStudioEvaluateExpressionResult)await dispatcher.DispatchAsync(
                "ssisStudio.evaluateExpression",
                JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                    sessionId, "@[User::Shadowed]", tempDir, pkgPath, created.ProjectPath, created.ProjectGuid, dfScope.Id, null), json),
                json, CancellationToken.None);
            check(dfEvalShadowed.Valid && dfEvalShadowed.ResultValue == "aVal",
                "Child Data Flow scope resolves ancestor-shadowed variable from parent Container");

            var dfEvalSiblingBlocked = (SsisStudioEvaluateExpressionResult)await dispatcher.DispatchAsync(
                "ssisStudio.evaluateExpression",
                JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                    sessionId, "@[User::OnlyB]", tempDir, pkgPath, created.ProjectPath, created.ProjectGuid, dfScope.Id, null), json),
                json, CancellationToken.None);
            // The Data Flow moved into another container that is still where the saved package has it.
            var savedB = ((SsisStudioPackageVariablesResult)await dispatcher.DispatchAsync("ssisStudio.getPackageVariables", getVarsArgs, json, CancellationToken.None)).Scopes.Single(s => s.Name == "SiblingContainerB");
            check(savedB.DtsId == "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}", "A scope has the DTSID of its item");
            async Task<SsisStudioEvaluateExpressionResult> EvaluateMoved(string expression, List<string> parents) => (SsisStudioEvaluateExpressionResult)await dispatcher.DispatchAsync(
                "ssisStudio.evaluateExpression",
                JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                    sessionId, expression, tempDir, pkgPath, created.ProjectPath, created.ProjectGuid, dfScope.Id, ParentScopeIds: parents), json),
                json, CancellationToken.None);
            check((await EvaluateMoved("@[User::Shadowed] + @[User::OnlyB]", [savedB.Id, pkgScope.Id])).ResultValue == "bValfromB"
                && (await EvaluateMoved("@[User::Shadowed]", [])).ResultValue == "pkgVal"
                && !(await EvaluateMoved("@[User::OnlyA]", [savedB.Id, pkgScope.Id])).Valid,
                "Stated parent scopes replace those of the saved package");
            var badParents = 0;
            foreach (var parents in new List<string>[] { ["Package\\NoSuchScope"], [.. Enumerable.Repeat(pkgScope.Id, 129)] })
            {
                try { await EvaluateMoved("1", parents); }
                catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { badParents++; }
            }
            check(badParents == 2, "Unknown and too many parent scopes are rejected with INVALID_PARAMS");

            // A variable the open package no longer has: not even by way of a saved variable whose expression names it.
            async Task<SsisStudioEvaluateExpressionResult> EvaluateWithout(string expression, List<string> removed, Dictionary<string, SsisStudioExpressionOverrideDto>? overrides = null) =>
                (SsisStudioEvaluateExpressionResult)await dispatcher.DispatchAsync(
                    "ssisStudio.evaluateExpression",
                    JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                        sessionId, expression, tempDir, pkgPath, created.ProjectPath, created.ProjectGuid, dfScope.Id, overrides, RemovedVariables: removed), json),
                    json, CancellationToken.None);
            var product = await EvaluateWithout("(DT_WSTR,30)(1.5*1.5)", []);
            var tooShort = await EvaluateWithout("(DT_WSTR,3)\"abcdef\"", []);
            check(product.Valid && product.ResultValue == "2.25" && !tooShort.Valid,
                "Expression Editor previews the native product and reports an undersized string cast");
            var gone = await EvaluateWithout("@[User::Shadowed]", ["user::shadowed"]);
            check(!gone.Valid && gone.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.UnresolvedReference && d.Message.Contains("@[User::Shadowed]", StringComparison.Ordinal))
                && (await EvaluateWithout("@[User::OnlyA]", ["User::Shadowed"])).ResultValue == "fromA"
                && (await EvaluateWithout("@[User::Shadowed]", ["User::Shadowed"], new() { ["@[User::Shadowed]"] = new("test") })).ResultValue == "test"
                && (await EvaluateWithout("@[User::ArchivePath]", [])).ResultValue!.EndsWith("142800", StringComparison.Ordinal)
                && (await EvaluateWithout("@[User::ArchivePath]", ["User::StagingRowCount"])).ResultValue?.EndsWith("142800", StringComparison.Ordinal) != true,
                "A removed variable is not found with its saved value, but with a test value");
            // A sensitive variable that took the name of another one before a save.
            var masked = await EvaluateWithout("@[User::ArchivePath]", [], new() { ["@[User::ArchivePath]"] = new(null, "DT_WSTR", Sensitive: true) });
            check(masked.ResultValue == "[SENSITIVE]" && masked.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.SensitiveReferenceMasked)
                && masked.ReferencedVariables.Single() is { Sensitive: true, IsOverride: false, ResolvedValue: "[SENSITIVE]" },
                "An unsaved sensitive variable is masked, whatever the saved variable of its name has");
            // An unsaved value goes with the request, and can be as long as a design value.
            async Task<string?> LengthOf(int chars) => (await EvaluateWithout("LEN(@[User::Shadowed])", [], new() { ["@[User::Shadowed]"] = new(new string('x', chars), DataType: "DT_WSTR") })).ResultValue;
            var tooLong = false;
            try { await LengthOf(65_537); }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { tooLong = true; }
            try { await EvaluateWithout("1", [], new() { ["@[User::Shadowed]"] = new("", Expression: new string('1', 4_001)) }); tooLong = false; }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { }
            var unfit = await EvaluateWithout("@[User::Shadowed]", [], new() { ["@[User::Shadowed]"] = new("abc", DataType: "DT_I4") });
            check(!unfit.Valid && unfit.ReferencedVariables.Single().ResolvedValue == "abc", "A value that does not fit its type is listed as it is, not as NULL");
            check(await LengthOf(65_536) == "65536" && tooLong, "A test value can be 65,536 characters long and the expression of a variable 4,000, and no longer");
            var badRemoved = 0;
            foreach (var removed in new List<string>[] { [""], [new string('x', 261)], [.. Enumerable.Repeat("User::X", 1_025)] })
            {
                try { await EvaluateWithout("1", removed); }
                catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { badRemoved++; }
            }
            check(badRemoved == 3, "Empty, too long and too many removed variables are rejected with INVALID_PARAMS");

            check(!dfEvalSiblingBlocked.Valid && dfEvalSiblingBlocked.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.UnresolvedReference),
                "Sibling container variable is isolated from other containers/data flows");

            var unknownScopeRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.evaluateExpression",
                    JsonSerializer.SerializeToElement(new SsisStudioEvaluateExpressionArgs(
                        sessionId, "@[User::Shadowed]", tempDir, pkgPath, created.ProjectPath, created.ProjectGuid, "Package\\NoSuchScope", null), json),
                    json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                unknownScopeRejected = true;
            }
            check(unknownScopeRejected, "Unknown scopeId is rejected with INVALID_PARAMS");

            // ---- Regression #5: Sensitive variable RefId recompute & secret scrubbing on move/rename/delete ----
            await dispatcher.DispatchAsync("ssisStudio.setSecret", JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                sessionId, created.ProjectGuid, "variable", pkgScope.Id, "SecretToken", "VAR_SECRET_999"), json), json, CancellationToken.None);
            check(state.HasSecret(sessionId, created.ProjectGuid, "variable", pkgScope.Id, "SecretToken"),
                "HasSecret confirms staged variable secret without allocating plaintext string");

            var saveSensVarArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                sessionId, tempDir, pkgPath, created.ProjectPath, created.ProjectGuid,
                [new("{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}", pkgScope.Id, "User", "SecretToken", 8, null, true, false, false, false, false, "")]), json);
            await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", saveSensVarArgs, json, CancellationToken.None);

            // Move & rename sensitive variable to container scope -> RefId must update and old secret slot must be scrubbed
            var moveSensVarArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                sessionId, tempDir, pkgPath, created.ProjectPath, created.ProjectGuid,
                [new("{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}", containerScope.Id, "User", "MovedToken", 8, null, true, false, false, false, false, "")]), json);
            await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", moveSensVarArgs, json, CancellationToken.None);

            var decryptedMovedXml = state.PasswordCrypto.DecryptPackageXml(File.ReadAllText(pkgPath), projectPassword.AsSpan());
            var movedPkg = DtsxSerializer.Parse(decryptedMovedXml);
            var movedVar = movedPkg.Executables.First(e => e.ObjectName == "Load Sequence").Variables.Single(v => v.ObjectName == "MovedToken");
            check(movedVar.RefId.Contains("Load Sequence", StringComparison.Ordinal) && movedVar.RefId.EndsWith(".Variables[User::MovedToken]", StringComparison.Ordinal),
                "savePackageVariables recomputes DTS:refId when variable scope or name changes");
            check(!state.HasSecret(sessionId, created.ProjectGuid, "variable", pkgScope.Id, "SecretToken")
                && state.HasSecret(sessionId, created.ProjectGuid, "variable", containerScope.Id, "MovedToken"),
                "savePackageVariables migrates secret slot and scrubs old slot on move/rename");

            // Delete sensitive variable -> scrub remaining secret slot
            var delSensVarArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                sessionId, tempDir, pkgPath, created.ProjectPath, created.ProjectGuid, []), json);
            await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", delSensVarArgs, json, CancellationToken.None);
            check(!state.HasSecret(sessionId, created.ProjectGuid, "variable", containerScope.Id, "MovedToken"),
                "savePackageVariables scrubs secret slot when sensitive variable is deleted");

            // ---- Regression #5 (ProjectParams): Rename + toggle off Sensitive scrubs previous name slot ----
            await dispatcher.DispatchAsync("ssisStudio.setSecret", JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                sessionId, created.ProjectGuid, "projectParam", "Project.params", "ApiKey", "TO_BE_SCRUBBED"), json), json, CancellationToken.None);
            var renameOffArgs = JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                sessionId, tempDir, created.ProjectPath, created.ProjectGuid, "EncryptSensitiveWithPassword",
                [
                    new("{11111111-1111-1111-1111-111111111111}", "TargetBatchDate", null, 18, false, true, "2026-12-04", false, "Batch date"),
                    new("{22222222-2222-2222-2222-222222222222}", "PublicKeyName", "ApiKey", 18, false, true, "public-val", false, "Renamed non-sensitive")
                ]), json);
            await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", renameOffArgs, json, CancellationToken.None);
            check(!state.HasSecret(sessionId, created.ProjectGuid, "projectParam", "Project.params", "ApiKey")
                && !state.HasSecret(sessionId, created.ProjectGuid, "projectParam", "Project.params", "PublicKeyName"),
                "saveProjectParams scrubs previous name secret slot when sensitive param is renamed and toggled off");

            // ---- Regression #4: EncryptAllWithPassword Project.params root marker check ----
            await dispatcher.DispatchAsync("ssisStudio.setSecret", JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                sessionId, created.ProjectGuid, "projectParam", "Project.params", "AllEncSecret", "ALL_ENC_VALUE_777"), json), json, CancellationToken.None);
            var encAllArgs = JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                sessionId, tempDir, created.ProjectPath, created.ProjectGuid, "EncryptAllWithPassword",
                [
                    new("{11111111-1111-1111-1111-111111111111}", "TargetBatchDate", null, 18, false, true, "2026-12-04", false, "Batch date"),
                    new("{33333333-3333-3333-3333-333333333333}", "AllEncSecret", null, 18, true, true, null, false, "Encrypted all")
                ]), json);
            await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", encAllArgs, json, CancellationToken.None);

            var encAllDiskText = File.ReadAllText(paramsPath);
            check(encAllDiskText.Contains("Salt=", StringComparison.Ordinal) && encAllDiskText.Contains("IV=", StringComparison.Ordinal)
                && !encAllDiskText.Contains("ALL_ENC_VALUE_777", StringComparison.Ordinal)
                && !encAllDiskText.Contains("TargetBatchDate", StringComparison.Ordinal),
                "EncryptAllWithPassword writes root-encrypted <SSIS:Parameters SSIS:Salt/IV> with no plaintext leak");

            // Unload password -> locked getProjectParams handles root SSIS:Salt/IV cleanly without throwing
            state.UnloadProject(sessionId, created.ProjectGuid);
            var lockedEncAll = (SsisStudioProjectParamsResult)await dispatcher.DispatchAsync("ssisStudio.getProjectParams", getParamsArgs, json, CancellationToken.None);
            check(lockedEncAll.Locked && lockedEncAll.Parameters.Count == 0,
                "LoadProjectParams recognizes <SSIS:Parameters SSIS:Salt/IV> root marker when locked");

            // ---- Regression #3: Fail-closed plaintext refusal when password/encryption is unavailable ----
            // 3a: Saving password-protected package without password refuses to write plaintext
            var refusedLockedPkgSave = false;
            try
            {
                var unlockedPkgSaveArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                    sessionId, tempDir, pkgPath, null, null,
                    [new(null, pkgScope.Id, "User", "ShouldFail", 8, "plain", false, false, false, false, false, "")]), json);
                await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", unlockedPkgSaveArgs, json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == SsisCryptoErrorCodes.InvalidPassword)
            {
                refusedLockedPkgSave = true;
            }
            check(refusedLockedPkgSave, "savePackageVariables fails closed when password-protected package has no password");

            // 3b: Switching DontSaveSensitive project to UserKey or Password (without password) fails closed
            var cleanDir = Path.Combine(tempDir, "clean-proj");
            Directory.CreateDirectory(cleanDir);
            var cleanCreated = (SsisStudioCreateProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.createProject",
                JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                    RootPath: cleanDir,
                    SolutionPath: null,
                    SolutionName: "CleanSln",
                    ProjectName: "CleanProj",
                    DeploymentModel: "Project",
                    TargetServerVersion: "SQLServer2022",
                    ProtectionLevel: "DontSaveSensitive",
                    CleanGitMode: true,
                    Password: null), json),
                json, CancellationToken.None);

            await dispatcher.DispatchAsync("ssisStudio.setSecret", JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                cleanCreated.SolutionSessionId, cleanCreated.ProjectGuid, "projectParam", "Project.params", "TopSecret", "NEVER_WRITE_PLAIN"), json), json, CancellationToken.None);

            var refusedSwitchToPassword = false;
            try
            {
                await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                    cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid, "EncryptSensitiveWithPassword",
                    [new(null, "TopSecret", null, 18, true, true, null, false, "")]), json), json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                refusedSwitchToPassword = true;
            }
            check(refusedSwitchToPassword, "saveProjectParams fails closed when switching to password mode without a password");

            var refusedSwitchToUserKey = false;
            try
            {
                await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                    cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid, "EncryptSensitiveWithUserKey",
                    [new(null, "TopSecret", null, 18, true, true, null, false, "")]), json), json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            {
                refusedSwitchToUserKey = true;
            }
            check(refusedSwitchToUserKey, "saveProjectParams fails closed on unsupported DPAPI UserKey encryption");

            var cleanParamsPath = Path.Combine(Path.GetDirectoryName(cleanCreated.ProjectPath)!, "Project.params");
            var cleanParamsDisk = File.Exists(cleanParamsPath) ? File.ReadAllText(cleanParamsPath) : string.Empty;
            check(!cleanParamsDisk.Contains("NEVER_WRITE_PLAIN", StringComparison.Ordinal),
                "Fail-closed refusal leaves zero plaintext secrets on disk");

            // ---- UI-009: Typed design-value and SSIS identifier validation on save + tolerant open ----
            var cleanPkgPath = Path.Combine(Path.GetDirectoryName(cleanCreated.ProjectPath)!, "LoadSales.dtsx");
            var cleanPkg = new DtsxPackage
            {
                ObjectName = "LoadSales",
                RefId = "Package",
                DtsId = "{CCCCCCCC-1111-2222-3333-444444444444}",
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive
            };
            File.WriteAllText(cleanPkgPath, DtsxSerializer.Write(cleanPkg, DtsxSaveMode.CleanGit, stripSensitive: true));
            var cleanPkgBefore = File.ReadAllText(cleanPkgPath);

            // 1. SavePackageVariables refuses invalid typed values across numeric/bool/date/guid/decimal types
            var invalidVarCases = new (string Label, int DataType, string Value)[]
            {
                ("Int32 text", 3, "not a number"),
                ("Int32 overflow", 3, "2147483648"),
                ("Byte negative", 17, "-1"),
                ("Boolean text", 11, "maybe"),
                ("DateTime impossible calendar date", 7, "2026-02-30"),
                ("DateTime text", 7, "not a date"),
                ("Guid text", 72, "not-a-guid"),
                ("Decimal text", 14, "abc"),
                ("Double NaN", 5, "NaN")
            };
            var refusedVarValueCount = 0;
            foreach (var (_, dataType, badVal) in invalidVarCases)
            {
                try
                {
                    await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                        cleanCreated.SolutionSessionId, cleanDir, cleanPkgPath, cleanCreated.ProjectPath, cleanCreated.ProjectGuid,
                        [new(null, "Package", "User", "RowThreshold", dataType, badVal, false, false, false, false, false, "")]), json), json, CancellationToken.None);
                }
                catch (RequestException ex) when (ex.Code == "INVALID_PARAMS" && ex.Message.Contains("Row 1", StringComparison.Ordinal) && ex.Message.Contains("RowThreshold", StringComparison.Ordinal) && ex.Details is { Row: 1, Field: "value" })
                {
                    refusedVarValueCount++;
                }
            }
            check(refusedVarValueCount == invalidVarCases.Length && File.ReadAllText(cleanPkgPath) == cleanPkgBefore,
                "savePackageVariables refuses invalid typed design values and leaves .dtsx untouched");

            // 2. SavePackageVariables refuses invalid names & namespaces (e.g. Row]Bad::x, leading digits, whitespace, padded System)
            var invalidVarNameCases = new (string Ns, string Name)[]
            {
                ("User", "Row]Bad::x"),
                ("User", "a::b"),
                ("User", "Bad[Bracket"),
                ("Bad::Ns", "GoodName"),
                ("Bad:", "GoodName"),
                (" System ", "GoodName")
            };
            var refusedVarNameCount = 0;
            foreach (var (ns, badName) in invalidVarNameCases)
            {
                try
                {
                    await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                        cleanCreated.SolutionSessionId, cleanDir, cleanPkgPath, cleanCreated.ProjectPath, cleanCreated.ProjectGuid,
                        [new(null, "Package", ns, badName, 8, "ok", false, false, false, false, false, "")]), json), json, CancellationToken.None);
                }
                catch (RequestException ex) when (ex.Code == "INVALID_PARAMS" && (ex.Details is { Row: 1, Field: "name" } || ns == " System "))
                {
                    refusedVarNameCount++;
                }
            }
            check(refusedVarNameCount == invalidVarNameCases.Length,
                "savePackageVariables refuses invalid variable names and namespaces that break @[User::name] syntax");

            // 3. SavePackageVariables accepts valid typed values and expression-driven variables
            var validVarsSaved = (SsisStudioPackageVariablesResult)await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanPkgPath, cleanCreated.ProjectPath, cleanCreated.ProjectGuid,
                [
                    new(null, "Package", "User", "RowThreshold", 3, "500", false, false, false, false, false, ""),
                    new(null, "Package", "User", "EmptyIntDefault", 3, "", false, false, false, false, false, ""),
                    new(null, "Package", "User", "IsEnabled", 11, "True", false, false, false, false, false, ""),
                    new(null, "Package", "User", "RunAt", 7, "2026-12-03 14:30:00", false, false, false, false, false, ""),
                    new(null, "Package", "User", "BatchGuid", 72, "{12345678-1234-1234-1234-1234567890AB}", false, false, false, false, false, ""),
                    new(null, "Package", "User", "ExprInt", 3, "ignored-when-expr", false, false, false, false, true, "@[User::RowThreshold] + 1")
                ]), json), json, CancellationToken.None);
            check(validVarsSaved.Variables.Count == 6
                && validVarsSaved.Variables.Single(v => v.Name == "RowThreshold") is { EvaluatedPreview: "500", EvaluationError: null }
                && validVarsSaved.Variables.Single(v => v.Name == "ExprInt") is { EvaluatedPreview: "501", EvaluationError: null, Value: "" }
                && !File.ReadAllText(cleanPkgPath).Contains("ignored-when-expr", StringComparison.Ordinal),
                "savePackageVariables accepts valid typed values, and stores no design value of the wrong type under an expression");

            // SSIS takes any name its brackets can hold, and the namespace is the file's: neither stops an edit of another variable.
            var bracketedPkg = new DtsxPackage
            {
                ObjectName = "LoadSales",
                RefId = "Package",
                DtsId = "{CCCCCCCC-1111-2222-3333-444444444444}",
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
                Variables =
                [
                    new DtsxVariable { DtsId = "{D3333333-1111-1111-1111-111111111111}", RefId = "Package.Variables[User::Order Count]", ObjectName = "Order Count", Namespace = "User", DataType = 3, Value = "4" },
                    new DtsxVariable { DtsId = "{D4444444-1111-1111-1111-111111111111}", RefId = "Package.Variables[Contoso.Etl [old]::Load-Date]", ObjectName = "Load-Date", Namespace = "Contoso.Etl [old]", DataType = 8, Value = "x" },
                    new DtsxVariable { DtsId = "{D5555555-1111-1111-1111-111111111111}", RefId = "Package.Variables[User::Limit]", ObjectName = "Limit", Namespace = "User", DataType = 3, Value = "1" }
                ]
            };
            File.WriteAllText(cleanPkgPath, DtsxSerializer.Write(bracketedPkg, DtsxSaveMode.CleanGit, stripSensitive: true));
            var bracketedSaved = (SsisStudioPackageVariablesResult)await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanPkgPath, cleanCreated.ProjectPath, cleanCreated.ProjectGuid,
                [
                    new("{D3333333-1111-1111-1111-111111111111}", "Package", "User", "Order Count", 3, "4", false, false, false, false, false, ""),
                    new("{D4444444-1111-1111-1111-111111111111}", "Package", "Contoso.Etl [old]", "Load-Date", 8, "x", false, false, false, false, false, ""),
                    new("{D5555555-1111-1111-1111-111111111111}", "Package", "User", "Limit", 3, "0", false, false, false, false, true, "@[User::Order Count] + 1")
                ]), json), json, CancellationToken.None);
            check(bracketedSaved.Variables.Count == 3 && bracketedSaved.Variables.Single(v => v.Name == "Limit").EvaluatedPreview == "5",
                "A variable still saves beside names in brackets and a namespace the package came with");

            // 4. Pre-existing .dtsx with invalid design value and invalid name on disk STILL opens cleanly with no green preview
            var preExistingBadPkg = new DtsxPackage
            {
                ObjectName = "LoadSales",
                RefId = "Package",
                DtsId = "{CCCCCCCC-1111-2222-3333-444444444444}",
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
                Variables =
                [
                    new DtsxVariable { DtsId = "{D1111111-1111-1111-1111-111111111111}", RefId = "Package.Variables[User::RowThreshold]", ObjectName = "RowThreshold", Namespace = "User", DataType = 3, Value = "not a number" },
                    new DtsxVariable { DtsId = "{D2222222-2222-2222-2222-222222222222}", RefId = "Package.Variables[User::Row]Bad::x]", ObjectName = "Row]Bad::x", Namespace = "User", DataType = 8, Value = "ok" }
                ]
            };
            File.WriteAllText(cleanPkgPath, DtsxSerializer.Write(preExistingBadPkg, DtsxSaveMode.CleanGit, stripSensitive: true));
            var openedBadVars = (SsisStudioPackageVariablesResult)await dispatcher.DispatchAsync("ssisStudio.getPackageVariables", JsonSerializer.SerializeToElement(new SsisStudioGetPackageVariablesArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanPkgPath, cleanCreated.ProjectPath, cleanCreated.ProjectGuid), json), json, CancellationToken.None);
            var badVarDto = openedBadVars.Variables.Single(v => v.Name == "RowThreshold");
            var badNameVarDto = openedBadVars.Variables.Single(v => v.Name == "Row]Bad::x");
            check(badVarDto.Value == "not a number" && badVarDto.EvaluatedPreview is null && !string.IsNullOrEmpty(badVarDto.EvaluationError)
                && badNameVarDto.Name == "Row]Bad::x",
                "getPackageVariables still opens pre-existing .dtsx with bad design value/name and suppresses green preview");

            // Fixing both pre-existing bad rows allows saving cleanly
            var fixedVarsSaved = (SsisStudioPackageVariablesResult)await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanPkgPath, cleanCreated.ProjectPath, cleanCreated.ProjectGuid,
                [
                    new(badVarDto.DtsId, "Package", "User", "RowThreshold", 3, "42", false, false, false, false, false, ""),
                    new(badNameVarDto.DtsId, "Package", "User", "RowGood", 8, "ok", false, false, false, false, false, "")
                ]), json), json, CancellationToken.None);
            check(fixedVarsSaved.Variables.Single(v => v.Name == "RowThreshold") is { EvaluatedPreview: "42", EvaluationError: null }
                && fixedVarsSaved.Variables.Any(v => v.Name == "RowGood"),
                "Pre-existing bad package variables save cleanly once fixed");

            // 5. SaveProjectParams refuses invalid values, invalid names, and invalid sensitive staged values (redacted!)
            var invalidParamCases = new (string Name, int DataType, string Value)[]
            {
                ("RowThreshold", 9, "not a number"),
                ("FlagParam", 3, "not-a-bool"),
                ("DateParam", 16, "2026-02-30"),
                ("DecParam", 15, "not-decimal"),
                ("Row]Bad::x", 18, "ok"),
                ("a::b", 18, "ok")
            };
            var refusedParamCount = 0;
            foreach (var (name, dataType, val) in invalidParamCases)
            {
                try
                {
                    await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                        cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid, "DontSaveSensitive",
                        [new(null, name, null, dataType, false, false, val, false, "")]), json), json, CancellationToken.None);
                }
                catch (RequestException ex) when (ex.Code == "INVALID_PARAMS" && ex.Message.Contains("Row 1", StringComparison.Ordinal))
                {
                    refusedParamCount++;
                }
            }
            check(refusedParamCount == invalidParamCases.Length,
                "saveProjectParams refuses invalid typed values and invalid SSIS parameter names");

            // Sensitive Int32 staged secret with invalid text is refused WITHOUT echoing the secret
            await dispatcher.DispatchAsync("ssisStudio.setSecret", JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                cleanCreated.SolutionSessionId, cleanCreated.ProjectGuid, "projectParam", "Project.params", "SecretPort", "SECRET_BAD_INT_999"), json), json, CancellationToken.None);
            var refusedBadSensParam = false;
            string? badSensErr = null;
            try
            {
                await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                    cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid, "DontSaveSensitive",
                    [new(null, "SecretPort", null, 9, true, false, null, false, "")]), json), json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                refusedBadSensParam = true;
                badSensErr = ex.Message;
                check(ex.Details is { Row: 1, Field: "value" }, "saveProjectParams says which row's secret it refused");
            }
            check(refusedBadSensParam && badSensErr is not null && !badSensErr.Contains("SECRET_BAD_INT_999", StringComparison.Ordinal),
                "saveProjectParams refuses invalid staged secret for Int32 parameter without echoing the secret value");

            // Pre-existing Project.params with invalid name Row]Bad::x opens cleanly and can be renamed & saved
            var badNameParamsDoc = new ProjectParamsDocument();
            badNameParamsDoc.Parameters.Add(new SsisProjectParameter { Id = "{E1111111-1111-1111-1111-111111111111}", Name = "Row]Bad::x", DataType = 9, Value = "not a number" });
            File.WriteAllText(cleanParamsPath, ProjectParamsSerializer.Write(badNameParamsDoc, stripSensitive: true));
            var openedBadNameParams = (SsisStudioProjectParamsResult)await dispatcher.DispatchAsync("ssisStudio.getProjectParams", JsonSerializer.SerializeToElement(new SsisStudioGetProjectParamsArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid), json), json, CancellationToken.None);
            check(openedBadNameParams.Parameters.Any(p => p.Name == "Row]Bad::x" && p.Value == "not a number"),
                "getProjectParams still opens pre-existing Project.params with invalid name and value on disk");

            var fixedParamsSaved = (SsisStudioProjectParamsResult)await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid, "DontSaveSensitive",
                [new("{E1111111-1111-1111-1111-111111111111}", "RowThreshold", "Row]Bad::x", 9, false, false, "100", false, "")]), json), json, CancellationToken.None);
            check(fixedParamsSaved.Parameters.Single() is { Name: "RowThreshold", Value: "100" },
                "Pre-existing bad Project.params parameter saves cleanly once renamed and fixed");

            // 6. Sensitive variable staged secret validation & preserved decrypted secret type-change validation (both redacted!)
            await dispatcher.DispatchAsync("ssisStudio.setSecret", JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                cleanCreated.SolutionSessionId, cleanCreated.ProjectGuid, "variable", "Package", "SecretThreshold", "SECRET_VAR_NOT_INT_777"), json), json, CancellationToken.None);
            var refusedBadSensVar = false;
            string? badSensVarErr = null;
            try
            {
                await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                    cleanCreated.SolutionSessionId, cleanDir, cleanPkgPath, cleanCreated.ProjectPath, cleanCreated.ProjectGuid,
                    [new(null, "Package", "User", "SecretThreshold", 3, null, true, false, false, false, false, "")]), json), json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                refusedBadSensVar = true;
                badSensVarErr = ex.Message;
            }
            check(refusedBadSensVar && badSensVarErr is not null && !badSensVarErr.Contains("SECRET_VAR_NOT_INT_777", StringComparison.Ordinal),
                "savePackageVariables refuses invalid staged secret for Int32 variable without echoing secret");

            // Preserved decrypted sensitive project parameter switched from String to Int32 without prior getProjectParams cache is also refused (redacted!)
            var encPrevDoc = new ProjectParamsDocument();
            encPrevDoc.Parameters.Add(new SsisProjectParameter { Id = "{F1111111-1111-1111-1111-111111111111}", Name = "LegacySens", DataType = 18, Sensitive = true, Value = "LEGACY_SECRET_STR_888" });
            File.WriteAllText(cleanParamsPath, ProjectParamsSerializer.Write(encPrevDoc, stripSensitive: false));
            var refusedPrevSensSwitch = false;
            string? prevSensSwitchErr = null;
            try
            {
                await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                    cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid, "DontSaveSensitive",
                    [new("{F1111111-1111-1111-1111-111111111111}", "LegacySens", null, 9, true, false, null, false, "")]), json), json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                refusedPrevSensSwitch = true;
                prevSensSwitchErr = ex.Message;
            }
            check(refusedPrevSensSwitch && prevSensSwitchErr is not null && !prevSensSwitchErr.Contains("LEGACY_SECRET_STR_888", StringComparison.Ordinal),
                "saveProjectParams validates preserved decrypted sensitive param value on type change without echoing secret");

            // A value that is still encrypted is no secret to cache, nor text to check against the type.
            var cipherDoc = new ProjectParamsDocument();
            cipherDoc.Parameters.Add(new SsisProjectParameter { Id = "{F2222222-1111-1111-1111-111111111111}", Name = "CipherPort", DataType = 9, Sensitive = true, Value = "Q0lQSEVSVEVYVA==", Salt = "c2FsdA==", Iv = "aXY=" });
            var cipherXml = ProjectParamsSerializer.Write(cipherDoc, stripSensitive: false);
            File.WriteAllText(cleanParamsPath, cipherXml);
            bool CipherCached() => state.HasSecret(cleanCreated.SolutionSessionId, cleanCreated.ProjectGuid, "projectParam", "Project.params", "CipherPort");
            await dispatcher.DispatchAsync("ssisStudio.getProjectParams", JsonSerializer.SerializeToElement(new SsisStudioGetProjectParamsArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid), json), json, CancellationToken.None);
            check(cipherXml.Contains("Q0lQSEVSVEVYVA==", StringComparison.Ordinal) && !CipherCached(), "getProjectParams does not keep a value that is still encrypted as the secret");
            var cipherSaved = (SsisStudioProjectParamsResult)await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid, "DontSaveSensitive",
                [new("{F2222222-1111-1111-1111-111111111111}", "CipherPort", null, 9, true, false, null, false, "edited")]), json), json, CancellationToken.None);
            check(cipherSaved.Parameters.Single() is { Name: "CipherPort", Description: "edited" } && !CipherCached(),
                "saveProjectParams neither checks nor keeps a value that is still encrypted");
            var cipherReloaded = (SsisStudioProjectParamsResult)await dispatcher.DispatchAsync("ssisStudio.getProjectParams", JsonSerializer.SerializeToElement(new SsisStudioGetProjectParamsArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid), json), json, CancellationToken.None);
            check(!cipherSaved.Parameters.Single().HasValue && !cipherReloaded.Parameters.Single().HasValue,
                "saveProjectParams says, as a reload does, that an encrypted value it dropped is gone");

            // A secret set in this session is not written either, but it is kept, and the answer says so.
            await dispatcher.DispatchAsync("ssisStudio.setSecret", JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                cleanCreated.SolutionSessionId, cleanCreated.ProjectGuid, "projectParam", "Project.params", "CipherPort", "1433"), json), json, CancellationToken.None);
            var keptSaved = (SsisStudioProjectParamsResult)await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid, "DontSaveSensitive",
                [new("{F2222222-1111-1111-1111-111111111111}", "CipherPort", null, 9, true, false, null, false, "edited")]), json), json, CancellationToken.None);
            check(keptSaved.Parameters.Single().HasValue && CipherCached() && !File.ReadAllText(cleanParamsPath).Contains("1433", StringComparison.Ordinal),
                "saveProjectParams under DontSaveSensitive still says that a secret kept for the session has a value");

            // UserKey (DPAPI) ciphertext has only the Encrypted mark. The save is refused for the protection, not for the value.
            var userKeyDoc = new ProjectParamsDocument();
            userKeyDoc.Parameters.Add(new SsisProjectParameter
            {
                Id = "{F3333333-1111-1111-1111-111111111111}", Name = "UserKeyPort", DataType = 9, Sensitive = true, Value = "U1lOVEhFVElDX0RQQVBJ",
                UnknownValueAttributes = { ["Encrypted"] = "1" }
            });
            File.WriteAllText(cleanParamsPath, ProjectParamsSerializer.Write(userKeyDoc, stripSensitive: false));
            var cleanProjectXml = File.ReadAllText(cleanCreated.ProjectPath);
            var userKeyProjectXml = cleanProjectXml.Replace("DontSaveSensitive", "EncryptSensitiveWithUserKey", StringComparison.Ordinal);
            check(userKeyProjectXml != cleanProjectXml, "The UserKey fixture changes the project's protection level");
            File.WriteAllText(cleanCreated.ProjectPath, userKeyProjectXml);
            bool UserKeyCached() => state.HasSecret(cleanCreated.SolutionSessionId, cleanCreated.ProjectGuid, "projectParam", "Project.params", "UserKeyPort");
            await dispatcher.DispatchAsync("ssisStudio.getProjectParams", JsonSerializer.SerializeToElement(new SsisStudioGetProjectParamsArgs(
                cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid), json), json, CancellationToken.None);
            async Task<RequestException?> SaveUserKeyParamAsync(string? level)
            {
                try
                {
                    await dispatcher.DispatchAsync("ssisStudio.saveProjectParams", JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                        cleanCreated.SolutionSessionId, cleanDir, cleanCreated.ProjectPath, cleanCreated.ProjectGuid, level,
                        [new("{F3333333-1111-1111-1111-111111111111}", "UserKeyPort", null, 9, true, false, null, false, "edited")]), json), json, CancellationToken.None);
                    return null;
                }
                catch (RequestException ex)
                {
                    return ex;
                }
            }
            var userKeyParamError = await SaveUserKeyParamAsync(null);
            check(userKeyParamError is { Code: SsisCryptoErrorCodes.UnsupportedProtectionLevel } && userKeyParamError.Message.Contains("DPAPI UserKey", StringComparison.Ordinal) && !UserKeyCached(),
                "saveProjectParams refuses a UserKey-encrypted Int32 for its protection, not as a wrong value");
            File.WriteAllText(cleanCreated.ProjectPath, cleanProjectXml);
            check(await SaveUserKeyParamAsync("DontSaveSensitive") is null && !UserKeyCached() && !File.ReadAllText(cleanParamsPath).Contains("U1lOVEhFVElDX0RQQVBJ", StringComparison.Ordinal),
                "saveProjectParams under DontSaveSensitive drops a value that is still UserKey-encrypted");

            foreach (var (level, refused) in new[] { (SsisProtectionLevel.EncryptSensitiveWithUserKey, true), (SsisProtectionLevel.DontSaveSensitive, false) })
            {
                var userKeyPkg = new DtsxPackage
                {
                    ObjectName = "LoadSales",
                    RefId = "Package",
                    DtsId = "{CCCCCCCC-1111-2222-3333-444444444444}",
                    ProtectionLevel = level,
                    Variables =
                    [
                        new DtsxVariable
                        {
                            DtsId = "{D6666666-1111-1111-1111-111111111111}", RefId = "Package.Variables[User::UserKeyPort]", ObjectName = "UserKeyPort", Namespace = "User", DataType = 3,
                            Sensitive = true, Value = "U1lOVEhFVElDX0RQQVBJ", UnknownValueAttributes = { ["Encrypted"] = "1" }
                        }
                    ]
                };
                File.WriteAllText(cleanPkgPath, DtsxSerializer.Write(userKeyPkg, DtsxSaveMode.CleanGit, stripSensitive: false));
                RequestException? userKeyVarError = null;
                SsisStudioPackageVariablesResult? userKeyVarSaved = null;
                try
                {
                    userKeyVarSaved = (SsisStudioPackageVariablesResult)await dispatcher.DispatchAsync("ssisStudio.savePackageVariables", JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                        cleanCreated.SolutionSessionId, cleanDir, cleanPkgPath, cleanCreated.ProjectPath, cleanCreated.ProjectGuid,
                        [new("{D6666666-1111-1111-1111-111111111111}", "Package", "User", "UserKeyPort", 3, null, true, false, false, false, false, "")]), json), json, CancellationToken.None);
                }
                catch (RequestException ex)
                {
                    userKeyVarError = ex;
                }
                check(refused
                        ? userKeyVarError is { Code: SsisCryptoErrorCodes.UnsupportedProtectionLevel } && userKeyVarError.Message.Contains("DPAPI UserKey", StringComparison.Ordinal)
                        : userKeyVarError is null,
                    $"savePackageVariables does not judge UserKey ciphertext as an Int32 under {level}");
                if (!refused)
                    check(userKeyVarSaved?.Variables.Single(v => v.Name == "UserKeyPort") is { HasValue: false, EvaluatedPreview: "(empty)" }
                        && !File.ReadAllText(cleanPkgPath).Contains("U1lOVEhFVElDX0RQQVBJ", StringComparison.Ordinal),
                        "savePackageVariables says that an encrypted value it dropped is gone");
            }

            // 7. The names and design values the editors take (tests/ssis-expressions-ui.test.ts, tests/ssis-values.test.ts)
            check(new[] { "_ok_1", "Übersicht_2", "Order Count", "Load-Date", "Rows#", "a:b", "😀", new string('a', 256) }.All(name => SsisDesignValidation.ValidateName(name, "Name") is null)
                && new[] { "", " ", new string('a', 257), "Row]Bad", "Row[Bad", "a::b", "a\u0001b", "\uD800", "\uFFFF" }.All(name => SsisDesignValidation.ValidateName(name, "Name") is not null),
                "SsisDesignValidation takes every name @[User::Name] can hold, up to 256 characters");

            using var valueCases = JsonDocument.Parse(File.ReadAllText(Fixtures.Path("tests/fixtures/ssis-values.json")));
            var designTypes = new Dictionary<string, SsisDataType>
            {
                ["Boolean"] = SsisDataType.Bool, ["Byte"] = SsisDataType.UI1, ["SByte"] = SsisDataType.I1, ["Int16"] = SsisDataType.I2, ["UInt16"] = SsisDataType.UI2,
                ["Int32"] = SsisDataType.I4, ["UInt32"] = SsisDataType.UI4, ["Int64"] = SsisDataType.I8, ["UInt64"] = SsisDataType.UI8, ["Single"] = SsisDataType.R4,
                ["Double"] = SsisDataType.R8, ["Decimal"] = SsisDataType.Decimal(4), ["DateTime"] = SsisDataType.Date, ["Guid"] = SsisDataType.Guid,
                ["String"] = SsisDataType.FromDtsxVariableTypeCode(8), ["Object"] = SsisDataType.FromDtsxVariableTypeCode(13)
            };
            var designDifferences = new List<string>();
            foreach (var type in valueCases.RootElement.GetProperty("design").EnumerateObject())
                foreach (var (list, taken) in new[] { ("accept", true), ("refuse", false), ("backendOnly", false) })
                    designDifferences.AddRange(type.Value.GetProperty(list).EnumerateArray().Select(value => value.GetString()!)
                        .Where(value => SsisDesignValidation.ValidateDesignValue(value, designTypes[type.Name]) is null != taken).Select(value => $"{type.Name} {list} '{value}'"));
            check(designDifferences.Count == 0, "SsisDesignValidation agrees with tests/fixtures/ssis-values.json: " + string.Join("; ", designDifferences));
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { /* ignore cleanup race */ }
        }
    }
}
