using System.Collections;
using System.Data;
using System.Data.Common;
using System.Data.SqlTypes;
using System.Diagnostics;
using System.Diagnostics.CodeAnalysis;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Xml.Linq;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.Data.SqlClient;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Engine;
using Varia.Ssis.Engine.Connections;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Engine.Tasks;
using Varia.Ssis.Engine.Telemetry;
using Varia.Ssis.ScriptSdk;
using SsisDataType = Varia.Ssis.Core.Expressions.SsisDataType;

namespace Varia.Backend.Tests;

internal static class SsisEngineControlFlowChecks
{
    public const string Argument = "--ssis-engine-cf-checks";

    public static async Task RunAsync(Action<bool, string> check)
    {
        CheckExpressionUpgrades(check);
        await CheckParameterTypesAsync(check);
        CheckTsqlParameterRewriter(check);
        CheckOleDbTranslatorAndOdbcDiagnostics(check);
        await CheckControlFlowDagAndContainersAsync(check);
        await CheckEventHandlerPropagationAsync(check);
        await CheckExecuteSqlTaskAsync(check);
        await CheckFileSystemAndExecuteProcessAsync(check);
        await CheckExecutePackageAndMailFtpAsync(check);
        await CheckChildPackageClockAsync(check);
        await CheckChildPackageNodesAsync(check);
        await CheckChildPackageTasksThatDoNotRunAsync(check);
        await CheckTierBScriptInProcessAndUnloadAsync(check);
        await CheckTelemetrySecretScrubbingAndProtectionFailClosedAsync(check);
        await CheckAdversarialRegressionsAsync(check);
        await CheckWave6ControlFlowAndConnectionFixesAsync(check);
        await CheckUi133EngineRegressionsAsync(check);
    }

    private static async Task CheckUi133EngineRegressionsAsync(Action<bool, string> check)
    {
        // 1. UI-514 (#1742): Brace-quoted OLE DB provider names and passwords (with ';' and '}}' escapes) unquote cleanly.
        var translatedBrace = SsisOleDbToSqlClientTranslator.Translate(
            "Provider={MSOLEDBSQL.1};Data Source=sql.example.test;Initial Catalog=Sales;User ID=etl;Password={p;a}}s;s};");
        var sqlBuilder = new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(translatedBrace.ConnectionString);
        check(translatedBrace.IsSqlServerOleDb
            && translatedBrace.OriginalProvider == "MSOLEDBSQL.1"
            && sqlBuilder.Password == "p;a}s;s"
            && sqlBuilder.DataSource == "sql.example.test"
            && sqlBuilder.InitialCatalog == "Sales",
            $"UI-514: SsisOleDbToSqlClientTranslator unquotes {{MSOLEDBSQL.1}} and brace-quoted password with '}}' escape (pw='{sqlBuilder.Password}')");

        check(SsisOleDbToSqlClientTranslator.UnquoteValue("{}") == string.Empty
            && SsisOleDbToSqlClientTranslator.UnquoteValue("{a}}b}") == "a}b"
            && SsisOleDbToSqlClientTranslator.UnquoteValue("{a}extra{b}") == "{a}extra{b}",
            "UI-514: UnquoteValue handles empty braces, escaped '}}', and leaves non-single-brace values untouched");

        // 2. UI-540 (#1768): Static DTS:Disabled="True" MUST NOT short-circuit before evaluating dynamic Disable / Disabled PropertyExpression.
        var executor = new SsisEngineExecutor();
        var dynEnablePkg = new DtsxPackage
        {
            ObjectName = "DynamicDisableParityPkg",
            DtsId = "{91000000-0000-0000-0000-000000000001}",
            Variables =
            {
                MakeVar("RanDisableFalse", 3, "0"),
                MakeVar("RanDisabledFalse", 3, "0"),
                MakeVar("RanStaticDisabled", 3, "0"),
                MakeVar("RanDynamicDisabled", 3, "0"),
                MakeVar("EnableFlag", 11, "False"),
            },
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "EnabledByDisableExpr",
                    RefId = "Package\\EnabledByDisableExpr",
                    DtsId = "{91000000-0000-0000-0000-000000000002}",
                    CreationName = "Microsoft.ExpressionTask",
                    Disabled = true,
                    PropertyExpressions = { new SsisPropertyExpression("Disable", "@[User::EnableFlag]") },
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(XName.Get("ExpressionTask", "www.microsoft.com/sqlserver/dts/tasks/expressiontask"),
                            new XAttribute("Expression", "@[User::RanDisableFalse] = 1"))),
                },
                new DtsxExecutable
                {
                    ObjectName = "EnabledByDisabledExpr",
                    RefId = "Package\\EnabledByDisabledExpr",
                    DtsId = "{91000000-0000-0000-0000-000000000003}",
                    CreationName = "Microsoft.ExpressionTask",
                    Disabled = true,
                    PropertyExpressions = { new SsisPropertyExpression("Disabled", "FALSE") },
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(XName.Get("ExpressionTask", "www.microsoft.com/sqlserver/dts/tasks/expressiontask"),
                            new XAttribute("Expression", "@[User::RanDisabledFalse] = 1"))),
                },
                new DtsxExecutable
                {
                    ObjectName = "StaticDisabledNoExpr",
                    RefId = "Package\\StaticDisabledNoExpr",
                    DtsId = "{91000000-0000-0000-0000-000000000004}",
                    CreationName = "Microsoft.ExpressionTask",
                    Disabled = true,
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(XName.Get("ExpressionTask", "www.microsoft.com/sqlserver/dts/tasks/expressiontask"),
                            new XAttribute("Expression", "@[User::RanStaticDisabled] = 1"))),
                },
                new DtsxExecutable
                {
                    ObjectName = "DynamicDisabledSkipsOtherExprs",
                    RefId = "Package\\DynamicDisabledSkipsOtherExprs",
                    DtsId = "{91000000-0000-0000-0000-000000000005}",
                    CreationName = "Microsoft.ExpressionTask",
                    Disabled = false,
                    PropertyExpressions =
                    {
                        new SsisPropertyExpression("Disable", "TRUE"),
                        new SsisPropertyExpression("Description", "(DT_WSTR, 20)(1 / 0)"),
                    },
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(XName.Get("ExpressionTask", "www.microsoft.com/sqlserver/dts/tasks/expressiontask"),
                            new XAttribute("Expression", "@[User::RanDynamicDisabled] = 1"))),
                },
            },
        };

        var dynRes = await executor.ExecutePackageAsync(dynEnablePkg, new SsisExecutionOptions { MaxConcurrentExecutablesOverride = 1 });
        check(dynRes.Succeeded
            && Equals(dynRes.FinalVariables["User::RanDisableFalse"], 1)
            && Equals(dynRes.FinalVariables["User::RanDisabledFalse"], 1)
            && Equals(dynRes.FinalVariables["User::RanStaticDisabled"], 0)
            && Equals(dynRes.FinalVariables["User::RanDynamicDisabled"], 0),
            "UI-540: Dynamic Disable/Disabled=FALSE overrides static DTS:Disabled=True while static/dynamic disabled tasks skip cleanly");

        // 3. UI-561 (#1789 Part B): Cancelled Tier B script exceeding grace period observes post-timeout fault without UnobservedTaskException.
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-ui561-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var unobservedExceptions = new List<Exception>();
        EventHandler<UnobservedTaskExceptionEventArgs> unobservedHandler = (_, e) =>
        {
            if (e.Exception.ToString().Contains("UI561_LATE_FAULT", StringComparison.Ordinal))
            {
                lock (unobservedExceptions) unobservedExceptions.Add(e.Exception);
                e.SetObserved();
            }
        };
        TaskScheduler.UnobservedTaskException += unobservedHandler;
        try
        {
            var startedFlag = Path.Combine(tempDir, "started.flag");
            var releaseFlag = Path.Combine(tempDir, "release.flag");
            var throwingFlag = Path.Combine(tempDir, "throwing.flag");
            var faultDllPath = Path.Combine(tempDir, "LateFaultTierB.dll");
            var escStarted = startedFlag.Replace("\\", "\\\\").Replace("\"", "\\\"");
            var escRelease = releaseFlag.Replace("\\", "\\\\").Replace("\"", "\\\"");
            var escThrowing = throwingFlag.Replace("\\", "\\\\").Replace("\"", "\\\"");
            CompileTierBScriptAssembly(faultDllPath, "LateFaultTierB", $$"""
                using System;
                using System.IO;
                using System.Threading;
                using Varia.Ssis.ScriptSdk;

                namespace LateFaultTierB;

                public sealed class SlowFaultTask : VariaScriptTask
                {
                    public override ScriptTaskResult Execute(SsisTaskContext context)
                    {
                        File.WriteAllText("{{escStarted}}", "1");
                        var deadline = Environment.TickCount64 + 10_000;
                        while (!File.Exists("{{escRelease}}") && Environment.TickCount64 < deadline)
                        {
                            Thread.Sleep(5);
                        }
                        File.WriteAllText("{{escThrowing}}", "1");
                        throw new InvalidOperationException("UI561_LATE_FAULT");
                    }
                }
                """);

            var faultPkg = new DtsxPackage
            {
                ObjectName = "TierBLateFaultPkg",
                DtsId = "{92000000-0000-0000-0000-000000000001}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "LateFaultScript",
                        RefId = "Package\\LateFaultScript",
                        DtsId = "{92000000-0000-0000-0000-000000000002}",
                        CreationName = "Microsoft.ScriptTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ScriptProject",
                                new XAttribute("Name", "ST_LateFault"),
                                new XAttribute("VSTAMajorVersion", "17"),
                                new XAttribute("VSTAMinorVersion", "0"),
                                new XAttribute("Language", "CSharp"))),
                    },
                },
            };

            var customExecutor = new SsisEngineExecutor();
            using var cts = new CancellationTokenSource();
            var runTask = customExecutor.ExecutePackageAsync(
                faultPkg,
                new SsisExecutionOptions
                {
                    WorkspaceTrusted = true,
                    TierBScriptAssemblyResolver = _ => faultDllPath,
                },
                cancellationToken: cts.Token);

            var startDeadline = DateTime.UtcNow + TimeSpan.FromSeconds(10);
            while (!File.Exists(startedFlag) && DateTime.UtcNow < startDeadline)
            {
                await Task.Delay(5);
            }
            check(File.Exists(startedFlag), "UI-561: Tier B script entered Execute before cancellation");
            cts.Cancel();

            var faultRes = await runTask.WaitAsync(TimeSpan.FromSeconds(10));
            check(!faultRes.Succeeded && faultRes.Events.Any(e => e.Message.Contains("did not stop within grace period", StringComparison.Ordinal)),
                "UI-561: Cancelled Tier B script deterministically hit stop grace period timeout");

            // Now let the background script throw AFTER ExecutePackageAsync already returned, then force GC finalization.
            File.WriteAllText(releaseFlag, "1");
            var throwDeadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
            while (!File.Exists(throwingFlag) && DateTime.UtcNow < throwDeadline)
            {
                await Task.Delay(5);
            }
            await Task.Delay(50);
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();

            check(unobservedExceptions.Count == 0,
                $"UI-561: Cancelled Tier B script faulting after grace period triggers zero UnobservedTaskException (count={unobservedExceptions.Count})");
        }
        finally
        {
            TaskScheduler.UnobservedTaskException -= unobservedHandler;
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckParameterTypesAsync(Action<bool, string> check)
    {
        // The 13 SSISDB parameter types with their raw .dtsx VARENUM codes and expected runtime values, independent of either type mapper.
        (int Code, string Text, SsisDataType Type, object Value)[] cases =
        [
            (2, "-321", SsisDataType.I2, (short)-321),
            (3, "42", SsisDataType.I4, 42),
            (4, "1.25", SsisDataType.R4, 1.25f),
            (5, "-2.5", SsisDataType.R8, -2.5d),
            (7, "2025-01-02T03:04:05", SsisDataType.Date, new DateTime(2025, 1, 2, 3, 4, 5)),
            (8, "batch", SsisDataType.Wstr(), "batch"),
            (11, "-1", SsisDataType.Bool, true),
            (14, "123.4567", SsisDataType.Decimal(4), 123.4567m),
            (16, "-120", SsisDataType.I1, (sbyte)-120),
            (17, "250", SsisDataType.UI1, (byte)250),
            (19, "3000000000", SsisDataType.UI4, 3000000000u),
            (20, "-5000000000", SsisDataType.I8, -5000000000L),
            (21, "9223372036854775808", SsisDataType.UI8, 9223372036854775808UL),
        ];
        var pkg = new DtsxPackage
        {
            ObjectName = "ParameterTypes", LocaleId = 1033, CreationDate = "2024-03-05 07:08:09",
            Variables =
            {
                MakeVar("D", 5, "2.5"), MakeVar("RunAt", 7, "2024-03-05 07:08:09"), MakeVar("N", 14, "1.25"),
                MakeVar("Clock", 7, ""), MakeVar("Offset", 7, "")
            }
        };
        foreach (var item in cases)
            pkg.PackageParameters.Add(new DtsxPackageParameter { ObjectName = $"P{item.Code}", DataType = item.Code, Value = item.Text });

        check(SsisValue.TryParseDesignValue(" 2025-01-02T03:04:05 ", SsisDataType.Date, out var spaced)
            && Equals(spaced.RawValue, new DateTime(2025, 1, 2, 3, 4, 5)),
            "A padded ISO parameter default retains the calendar date");

        // The same numeric codes have different meanings in Project.params.
        var local = new DateTime(2024, 3, 5, 7, 8, 9, DateTimeKind.Local);
        var options = new SsisExecutionOptions
        {
            UtcNowProvider = () => local.ToUniversalTime(),
            VariableOverrides = new Dictionary<string, object?>
            {
                ["User::Clock"] = "07:08:09", ["User::Offset"] = "2024-03-05 07:08:09 +05:30", ["User::Extra"] = local
            },
            ProjectParameters = new ProjectParamsDocument
            {
                Parameters =
                [
                    new SsisProjectParameter { Name = "P3", DataType = 3, Value = "True" },
                    new SsisProjectParameter { Name = "P8", DataType = 18, Value = "project" },
                    new SsisProjectParameter { Name = "Start", DataType = 16, Value = "2024-03-05 07:08:09" },
                ],
            },
        };
        await using var state = new SsisExecutionRuntimeState(pkg, options, new SsisExecutionTelemetryCollector(),
            new SsisEngineConnectionManager(pkg.ConnectionManagers), "{00000000-0000-0000-0000-000000000002}");
        foreach (var item in cases)
        {
            check(state.RootScope.TryResolve("$Package", $"P{item.Code}", out var variable) && variable is { ReadOnly: true }
                && variable.DataType == item.Type && Equals(variable.Value, item.Value),
                $"Package parameter VARENUM {item.Code} seeds a read-only {item.Type.Kind} with its typed default (got {variable?.DataType.Kind}, {variable?.Value})");
        }
        check(state.RootScope.TryResolve("$Project", "P3", out var flag) && flag?.DataType == SsisDataType.Bool && flag.Value is true
            && state.RootScope.TryResolve("$Project", "P8", out var text) && text?.DataType == SsisDataType.Wstr() && text.Value is "project",
            "Project parameters retain System.TypeCode for Boolean and String alongside same-named package parameters");
        foreach (var predicate in new[]
        {
            "ROUND(@[User::D], 0) == 2", "(DT_WSTR,30)@[User::RunAt] == \"3/5/2024 7:08:09 AM\"",
            "(DT_WSTR,30)@[$Project::Start] == (DT_WSTR,30)@[User::RunAt]", "(DT_R8)TRUE == -1",
            "(DT_WSTR,30)@[System::StartTime] == \"3/5/2024 7:08:09 AM\"",
            "(DT_WSTR,30)@[System::ContainerStartTime] == (DT_WSTR,30)@[System::CreationDate]",
            "(DT_WSTR,30)@[User::Extra] == (DT_WSTR,30)@[User::RunAt]",
            "(DT_WSTR,30)@[User::Offset] == (DT_WSTR,30)@[User::RunAt]",
            "(DT_WSTR,30)@[User::Clock] == \"7:08:09 AM\"",
            "(DT_WSTR,30)(@[User::N] * 2) == \"2.50\"", "(DT_WSTR,30)(@[User::N] * @[User::N]) == \"1.5625\""
        })
            check(state.EvaluateExpression(predicate, state.RootScope) is { Valid: true, Value: { RawValue: true } },
                $"Local .NET takes the SSIS 17 branch for {predicate}");

        var product = state.EvaluateExpression("(DT_WSTR,30)(1.5*1.5)", state.RootScope);
        var quotient = state.EvaluateExpression("(DT_WSTR,30)(1.0/3)", state.RootScope);
        check(product.Valid && product.Value?.RawValue is "2.25" && quotient.Valid && quotient.Value?.RawValue is ".333333333333",
            "Local .NET retains the numeric result scale when casting expressions to strings");
        var expression = state.EvaluateExpression("@[$Project::P3] ? @[$Package::P3] + 1 : 0", state.RootScope);
        check(expression.Valid && expression.Value?.RawValue is 43, "Expressions use the project Boolean and the package Int32 in their own scopes");
    }

    private static void CheckExpressionUpgrades(Action<bool, string> check)
    {
        // 1. 2-token lookahead opt-in assignment (`allowAssignment: true`)
        var ctx = new SsisExpressionEvaluationContext();
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "X", SsisValue.FromI4(0)));
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "Y", SsisValue.FromI4(0)));
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "Flag", SsisValue.FromBool(true)));
        ctx.AddBinding(new SsisExpressionVariableBinding("$Project", "Locked", SsisValue.FromString("v1"), ReadOnly: true));

        var assignTrue = SsisExpressionEngine.Evaluate("@[User::X] = @[User::Flag] ? 1 : 2", ctx, allowAssignment: true);
        check(assignTrue.Valid && assignTrue.Value?.RawValue is 1 && ctx.AssignedValues["User::X"].RawValue is 1,
            "allowAssignment: true evaluates `@[User::X] = @[User::Flag] ? 1 : 2` to 1 when Flag is true");

        ctx.AddBinding(new SsisExpressionVariableBinding("User", "Flag", SsisValue.FromBool(false)));
        var assignFalse = SsisExpressionEngine.Evaluate("@[User::X] = @[User::Flag] ? 1 : 2", ctx, allowAssignment: true);
        check(assignFalse.Valid && assignFalse.Value?.RawValue is 2 && ctx.AssignedValues["User::X"].RawValue is 2,
            "allowAssignment: true evaluates `@[User::X] = @[User::Flag] ? 1 : 2` to 2 when Flag is false");

        var chained = SsisExpressionEngine.Evaluate("@[User::X] = @[User::Y] = 42", ctx, allowAssignment: true);
        check(chained.Valid && chained.Value?.RawValue is 42
            && ctx.AssignedValues["User::X"].RawValue is 42
            && ctx.AssignedValues["User::Y"].RawValue is 42,
            "Chained assignment `@[User::X] = @[User::Y] = 42` is right-associative");

        var rhsTypo = SsisExpressionEngine.Evaluate("@[User::X] = (1 = 2)", ctx, allowAssignment: true);
        check(!rhsTypo.Valid && rhsTypo.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.AssignmentInsteadOfEquality),
            "`@[User::X] = (1 = 2)` still reports EXPR_USE_DOUBLE_EQUALS in ParseEquality");

        var defaultMode = SsisExpressionEngine.Evaluate("@[User::X] = 5", ctx, allowAssignment: false);
        check(!defaultMode.Valid && defaultMode.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.AssignmentInsteadOfEquality),
            "Default allowAssignment: false still rejects `@[User::X] = 5` with EXPR_USE_DOUBLE_EQUALS");

        var roTarget = SsisExpressionEngine.Evaluate("@[$Project::Locked] = \"v2\"", ctx, allowAssignment: true);
        check(!roTarget.Valid && roTarget.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.TypeMismatch),
            "Assigning to a read-only $Project parameter fails cleanly");

        // 2. AllowSensitiveValues opt-in flag (default false)
        var designCtx = new SsisExpressionEvaluationContext();
        designCtx.AddBinding(new SsisExpressionVariableBinding("User", "ApiToken", SsisValue.FromString("TOP_SECRET_999"), Sensitive: true));
        var masked = SsisExpressionEngine.Evaluate("@[User::ApiToken]", designCtx);
        check(masked.Valid && masked.Value?.FormatDisplay() == "[SENSITIVE]"
            && masked.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.SensitiveReferenceMasked),
            "AllowSensitiveValues defaults to false and masks sensitive bindings at design time");

        var runtimeCtx = new SsisExpressionEvaluationContext { AllowSensitiveValues = true };
        runtimeCtx.AddBinding(new SsisExpressionVariableBinding("User", "ApiToken", SsisValue.FromString("TOP_SECRET_999"), Sensitive: true));
        var unmasked = SsisExpressionEngine.Evaluate("\"Bearer \" + @[User::ApiToken]", runtimeCtx);
        check(unmasked.Valid && unmasked.Value?.FormatDisplay() == "Bearer TOP_SECRET_999"
            && !unmasked.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.SensitiveReferenceMasked),
            "AllowSensitiveValues = true evaluates sensitive values cleanly in-memory");

        // 3. SqlDecimal 29-38 digit precision for DT_NUMERIC / DT_DECIMAL
        var bigAdd = SsisExpressionEngine.Evaluate("(DT_NUMERIC, 38, 0) \"99999999999999999999999999999999999990\" + 9");
        check(bigAdd.Valid && bigAdd.Value?.RawValue is SqlDecimal && bigAdd.Value?.FormatDisplay() == "99999999999999999999999999999999999999",
            "SqlDecimal preserves exact 38-digit DT_NUMERIC addition without C# decimal overflow");

        var bigFrac = SsisExpressionEngine.Evaluate("(DT_NUMERIC, 38, 8) \"123456789012345678901234567890.12345678\"");
        check(bigFrac.Valid && bigFrac.Value?.FormatDisplay() == "123456789012345678901234567890.12345678",
            "SqlDecimal preserves 38-digit precision with scale 8");

        var bigNegAbs = SsisExpressionEngine.Evaluate("ABS(-(DT_NUMERIC, 38, 0) \"12345678901234567890123456789012345678\")");
        check(bigNegAbs.Valid && bigNegAbs.Value?.FormatDisplay() == "12345678901234567890123456789012345678",
            "Unary negation and ABS work on 38-digit SqlDecimal values");

        var bigOverflow = SsisExpressionEngine.Evaluate("(DT_NUMERIC, 30, 0) \"1234567890123456789012345678901\"");
        check(!bigOverflow.Valid && bigOverflow.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastOverflow),
            "31-digit value into DT_NUMERIC(30, 0) fails with EXPR_CAST_OVERFLOW");

        // 4. CodePagesEncodingProvider + DT_STR byte-length truncation semantics
        var win1252Fit = SsisExpressionEngine.Evaluate("(DT_STR, 4, 1252) \"café\"");
        check(win1252Fit.Valid && win1252Fit.Value?.FormatDisplay() == "café"
            && !win1252Fit.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastTruncation),
            "Windows-1252 DT_STR(4, 1252) encodes 'café' in 4 bytes without truncation");

        var win1252Euro = SsisExpressionEngine.Evaluate("(DT_STR, 3, 1252) \"€100\"");
        check(!win1252Euro.Valid
            && win1252Euro.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastTruncation),
            "Windows-1252 DT_STR(3, 1252) rejects '€100' (4 bytes)");

        // Shift-JIS (CP 932): each kanji is 2 bytes -> 3 kanji = 6 bytes, DT_STR(4, 932) cannot represent the whole value
        var sjis = SsisExpressionEngine.Evaluate("(DT_STR, 4, 932) \"日本語\"");
        check(!sjis.Valid
            && sjis.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastTruncation),
            "Shift-JIS DT_STR(4, 932) rejects a 6-byte string without splitting DBCS characters");

        var badCp = SsisExpressionEngine.Evaluate("(DT_STR, 10, 59999) \"abc\"");
        check(!badCp.Valid && badCp.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.InvalidCastSpec),
            "Unknown code page fails closed with EXPR_INVALID_CAST");

        // 5. DATEPART mcs / ns
        var dtCtx = new SsisExpressionEvaluationContext();
        dtCtx.AddBinding(new SsisExpressionVariableBinding("User", "Ts", SsisValue.FromDateTime(new DateTime(2026, 12, 6, 10, 20, 30).AddTicks(1_234_567), SsisDataType.DbTimestamp2(7))));
        var mcs = SsisExpressionEngine.Evaluate("DATEPART(\"mcs\", @[User::Ts])", dtCtx);
        var ns = SsisExpressionEngine.Evaluate("DATEPART(\"ns\", @[User::Ts])", dtCtx);
        check(mcs.Valid && mcs.Value?.RawValue is 123456, "DATEPART(\"mcs\", ...) returns microseconds within second (123456)");
        check(ns.Valid && ns.Value?.RawValue is 123456700, "DATEPART(\"ns\", ...) returns nanoseconds within second (123456700)");

        // 6. TOKEN / TOKENCOUNT fidelity (empirically verified against live Windows DTExec 17.0 / ManagedDTS)
        check(SsisExpressionEngine.Evaluate("TOKEN(\"a,,b\", \",\", 1)").Value?.FormatDisplay() == "a", "TOKEN(\"a,,b\", \",\", 1) == \"a\"");
        check(SsisExpressionEngine.Evaluate("TOKEN(\"a,,b\", \",\", 2)").Value?.FormatDisplay() == "b", "TOKEN(\"a,,b\", \",\", 2) skips consecutive delimiters matching DTExec");
        check(SsisExpressionEngine.Evaluate("TOKEN(\"a,,b\", \",\", 3)").Value?.FormatDisplay() == "", "TOKEN(\"a,,b\", \",\", 3) returns empty string past last token");
        check(SsisExpressionEngine.Evaluate("TOKENCOUNT(\"a,,b\", \",\")").Value?.RawValue is 2, "TOKENCOUNT(\"a,,b\", \",\") == 2 matching DTExec");
        check(SsisExpressionEngine.Evaluate("TOKEN(\",a,\", \",\", 1)").Value?.FormatDisplay() == "a"
            && SsisExpressionEngine.Evaluate("TOKEN(\",a,\", \",\", 2)").Value?.FormatDisplay() == ""
            && SsisExpressionEngine.Evaluate("TOKENCOUNT(\",a,\", \",\")").Value?.RawValue is 1,
            "TOKEN and TOKENCOUNT skip leading and trailing delimiters matching DTExec");
        check(SsisExpressionEngine.Evaluate("TOKENCOUNT(\"\", \",\")").Value?.RawValue is 1
            && SsisExpressionEngine.Evaluate("TOKENCOUNT(\",,,\", \",\")").Value?.RawValue is 1
            && SsisExpressionEngine.Evaluate("TOKENCOUNT(\"a,b\", \"\")").Value?.RawValue is 0
            && SsisExpressionEngine.Evaluate("TOKEN(\"a,b\", \"\", 1)").Value?.FormatDisplay() == "",
            "TOKENCOUNT returns 1 for empty/delimiter-only strings and 0 for empty delimiter string matching DTExec");
    }

    private static void CheckTsqlParameterRewriter(Action<bool, string> check)
    {
        var sql1 = "SELECT [Col?], \"Other?\", 'lit? ''q?''', N'uni?code' -- comment ?\n/* multi ?\n line ? */ FROM dbo.T WHERE A = ? AND B = ?;";
        var r1 = TsqlParameterRewriter.RewritePositionalParameters(sql1);
        check(r1.ParameterCount == 2
            && r1.ParameterNames.SequenceEqual(["@__varia_p0", "@__varia_p1"])
            && r1.RewrittenSql.Contains("[Col?]", StringComparison.Ordinal)
            && r1.RewrittenSql.Contains("\"Other?\"", StringComparison.Ordinal)
            && r1.RewrittenSql.Contains("'lit? ''q?'''", StringComparison.Ordinal)
            && r1.RewrittenSql.Contains("N'uni?code'", StringComparison.Ordinal)
            && r1.RewrittenSql.Contains("-- comment ?", StringComparison.Ordinal)
            && r1.RewrittenSql.Contains("/* multi ?\n line ? */", StringComparison.Ordinal)
            && r1.RewrittenSql.EndsWith("WHERE A = @__varia_p0 AND B = @__varia_p1;", StringComparison.Ordinal),
            "TSql160Parser rewrites positional ? while preserving strings, [Col?], \"Other?\", and -- / /* */ comments verbatim");

        var cteSql = "WITH cte AS (SELECT ? AS Id, 'a?b' AS Label)\nSELECT * FROM cte WHERE Id = ?;\nEXEC ? = dbo.MyProc ?, ? OUTPUT;";
        var r2 = TsqlParameterRewriter.RewritePositionalParameters(cteSql);
        check(r2.ParameterCount == 5
            && r2.RewrittenSql == "WITH cte AS (SELECT @__varia_p0 AS Id, 'a?b' AS Label)\nSELECT * FROM cte WHERE Id = @__varia_p1;\nEXEC @__varia_p2 = dbo.MyProc @__varia_p3, @__varia_p4 OUTPUT;",
            "TSql160Parser handles CTEs, multi-statement batches, and EXEC return/output markers");
    }

    private static void CheckOleDbTranslatorAndOdbcDiagnostics(Action<bool, string> check)
    {
        var oleDbSspi = "Provider=MSOLEDBSQL.1;Data Source=sql01.corp;Initial Catalog=SalesDW;Integrated Security=SSPI;Auto Translate=False;Persist Security Info=False;Application Name=VariaETL;Connect Timeout=20;";
        var t1 = SsisOleDbToSqlClientTranslator.Translate(oleDbSspi);
        check(t1.IsSqlServerOleDb && t1.OriginalProvider == "MSOLEDBSQL.1"
            && t1.StrippedKeywords.Contains("Provider", StringComparer.OrdinalIgnoreCase)
            && t1.StrippedKeywords.Contains("Auto Translate", StringComparer.OrdinalIgnoreCase)
            && t1.StrippedKeywords.Contains("Persist Security Info", StringComparer.OrdinalIgnoreCase)
            && !t1.ConnectionString.Contains("Provider=", StringComparison.OrdinalIgnoreCase)
            && !t1.ConnectionString.Contains("Auto Translate", StringComparison.OrdinalIgnoreCase),
            "SsisOleDbToSqlClientTranslator strips OLE DB-only keywords and translates MSOLEDBSQL.1");

        var sb1 = new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(t1.ConnectionString);
        check(sb1.DataSource == "sql01.corp" && sb1.InitialCatalog == "SalesDW" && sb1.IntegratedSecurity
            && sb1.ApplicationName == "VariaETL" && sb1.ConnectTimeout == 20,
            "Translated SqlConnectionStringBuilder preserves DataSource, InitialCatalog, SSPI, AppName, and ConnectTimeout");

        var oleDbSqlAuth = "Provider=SQLNCLI11;Server=db02;Database=Ops;User ID=etl;Password=SuperSecretPass!;Encrypt=yes;Trust Server Certificate=yes;";
        var t2 = SsisOleDbToSqlClientTranslator.Translate(oleDbSqlAuth);
        var sb2 = new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(t2.ConnectionString);
        check(t2.IsSqlServerOleDb && sb2.DataSource == "db02" && sb2.InitialCatalog == "Ops"
            && sb2.UserID == "etl" && sb2.Password == "SuperSecretPass!"
            && sb2.Encrypt == Microsoft.Data.SqlClient.SqlConnectionEncryptOption.Mandatory
            && sb2.TrustServerCertificate,
            "SsisOleDbToSqlClientTranslator translates SQLNCLI11 SQL Auth, Encrypt, and TrustServerCertificate");

        foreach (var (provider, tls, mode, trust) in new[]
        {
            ("MSOLEDBSQL.1", "Use Encryption for Data=True;Trust Server Certificate=False;", SqlConnectionEncryptOption.Mandatory, false),
            ("MSOLEDBSQL.1", "Use Encryption for Data=False;Trust Server Certificate=True;", SqlConnectionEncryptOption.Optional, true),
            ("MSOLEDBSQL19", "Use Encryption for Data=Optional;", SqlConnectionEncryptOption.Optional, false),
            ("MSOLEDBSQL19.1", "Use Encryption for Data=Mandatory;", SqlConnectionEncryptOption.Mandatory, false),
            ("MSOLEDBSQL19.1", "Use Encryption for Data=Strict;Trust Server Certificate=False;Encrypt=False;TrustServerCertificate=True;", SqlConnectionEncryptOption.Strict, false),
            ("MSOLEDBSQL.1", "Encrypt=False;TrustServerCertificate=True;", SqlConnectionEncryptOption.Optional, true),
        })
        {
            var raw = $"Provider={provider};Data Source=sql01;{tls}";
            var local = new SqlConnectionStringBuilder(SsisOleDbToSqlClientTranslator.Translate(raw).ConnectionString);
            var test = new SqlConnectionStringBuilder(SsisConnectionSecretHelper.BuildSqlClientConnectionString(raw, null, 15));
            check(local.Encrypt == mode && local.TrustServerCertificate == trust, $"Local .NET translates {provider} {tls}");
            check(test.Encrypt == mode && test.TrustServerCertificate == trust, $"Test Connection translates {provider} {tls}");
        }

        var aceRejected = false;
        try
        {
            SsisOleDbToSqlClientTranslator.Translate("Provider=Microsoft.ACE.OLEDB.12.0;Data Source=C:\\book.xlsx;Password=SecretAcePassword!;");
        }
        catch (SsisEngineException ex)
        {
            aceRejected = ex.Code == SsisEngineErrorCodes.UnsupportedProvider
                && !ex.Message.Contains("SecretAcePassword", StringComparison.Ordinal);
        }
        check(aceRejected, "Non-SQL-Server OLE DB provider (Microsoft.ACE.OLEDB.12.0) fails closed without leaking password");

        var linuxOdbcDiag = SsisEngineConnectionManager.CreateOdbcMissingDriverDiagnostic("Unable to load shared library 'libodbc.so.2';Pwd=MySecretOdbcPwd", isWindows: false, isMacOs: false);
        var macOdbcDiag = SsisEngineConnectionManager.CreateOdbcMissingDriverDiagnostic("libodbc.2.dylib not found", isWindows: false, isMacOs: true);
        check(linuxOdbcDiag.Contains("unixodbc", StringComparison.OrdinalIgnoreCase)
            && linuxOdbcDiag.Contains("libodbc.so.2", StringComparison.OrdinalIgnoreCase)
            && !linuxOdbcDiag.Contains("MySecretOdbcPwd", StringComparison.Ordinal),
            "Linux ODBC missing-driver diagnostic gives actionable unixODBC/libodbc.so.2 guidance and strips secrets");
        check(macOdbcDiag.Contains("brew install unixodbc", StringComparison.OrdinalIgnoreCase)
            && macOdbcDiag.Contains("libodbc.2.dylib", StringComparison.OrdinalIgnoreCase),
            "macOS ODBC missing-driver diagnostic gives actionable Homebrew unixODBC guidance");
    }

    private static async Task CheckControlFlowDagAndContainersAsync(Action<bool, string> check)
    {
        var executor = new SsisEngineExecutor();

        // 1. DAG precedence constraints: Success, Failure, Completion, Expression, ExpressionAndConstraint, ExpressionOrConstraint, AND/OR joins, Disabled
        var pkg = new DtsxPackage
        {
            ObjectName = "DagPkg",
            DtsId = "{10000000-0000-0000-0000-000000000001}",
            UnknownAttributes = { [SsisNamespaces.Dts + "MaximumErrorCount"] = "5" },
            Variables =
            {
                MakeVar("Trace", 8, ""),
                MakeVar("Gate", 11, "True"),
                MakeVar("BranchA", 3, "0"),
                MakeVar("BranchB", 3, "0"),
            },
            Executables =
            {
                MakeExpressionTask("Start", "@[User::Trace] = @[User::Trace] + \"S,\""),
                MakeFailingTask("WillFail"),
                MakeExpressionTask("OnFail", "@[User::Trace] = @[User::Trace] + \"F,\""),
                MakeExpressionTask("OnComplete", "@[User::Trace] = @[User::Trace] + \"C,\""),
                MakeExpressionTask("ExprTrue", "@[User::BranchA] = 1"),
                MakeExpressionTask("ExprFalse", "@[User::BranchB] = 1"),
                MakeExpressionTask("AndJoin", "@[User::Trace] = @[User::Trace] + \"AND,\""),
                MakeExpressionTask("OrJoin", "@[User::Trace] = @[User::Trace] + \"OR,\""),
                MakeExpressionTask("DefaultJoin", "@[User::Trace] = @[User::Trace] + \"DEFAULT,\""),
                MakeExpressionTask("BlockedJoin", "@[User::Trace] = @[User::Trace] + \"BLOCKED,\""),
                new DtsxExecutable
                {
                    ObjectName = "DisabledTask",
                    RefId = "Package\\DisabledTask",
                    DtsId = "{10000000-0000-0000-0000-000000000099}",
                    CreationName = "Microsoft.ExpressionTask",
                    Disabled = true,
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement("ExpressionTask", new XAttribute("Expression", "@[User::Trace] = \"SHOULD_NOT_RUN\""))),
                },
            },
            PrecedenceConstraints =
            {
                new DtsxPrecedenceConstraint { From = "Start", To = "WillFail", Value = 0 },
                new DtsxPrecedenceConstraint { From = "WillFail", To = "OnFail", Value = 1 }, // Failure
                new DtsxPrecedenceConstraint { From = "WillFail", To = "OnComplete", Value = 2 }, // Completion
                new DtsxPrecedenceConstraint { From = "Start", To = "ExprTrue", EvalOp = 3, Value = 0, Expression = "@[User::Gate] == TRUE" }, // Expr & Constraint
                new DtsxPrecedenceConstraint { From = "Start", To = "ExprFalse", EvalOp = 3, Value = 0, Expression = "@[User::Gate] == FALSE" }, // Unsatisfied
                // AND join: requires OnFail AND OnComplete
                new DtsxPrecedenceConstraint { From = "OnFail", To = "AndJoin", Value = 0, LogicalAnd = true },
                new DtsxPrecedenceConstraint { From = "OnComplete", To = "AndJoin", Value = 0, LogicalAnd = true },
                // OR join: ExprTrue succeeded, ExprFalse skipped -> OR join MUST run!
                new DtsxPrecedenceConstraint { From = "ExprTrue", To = "OrJoin", Value = 0, LogicalAnd = false },
                new DtsxPrecedenceConstraint { From = "ExprFalse", To = "OrJoin", Value = 0, LogicalAnd = false },
                new DtsxPrecedenceConstraint { From = "ExprTrue", To = "DefaultJoin" },
                new DtsxPrecedenceConstraint { From = "ExprFalse", To = "DefaultJoin" },
                new DtsxPrecedenceConstraint { From = "ExprTrue", To = "BlockedJoin", LogicalAnd = true },
                new DtsxPrecedenceConstraint { From = "ExprFalse", To = "BlockedJoin", LogicalAnd = true },
            },
        };

        var dagRes = await executor.ExecutePackageAsync(pkg, new SsisExecutionOptions
        {
            CustomTaskRunners = [new ControlledTestTaskRunner()],
            MaxConcurrentExecutablesOverride = 1,
        });
        var trace = dagRes.FinalVariables["User::Trace"]?.ToString() ?? "";
        check(dagRes.Succeeded, "DAG with MaximumErrorCount=5 succeeds despite 1 expected handled task failure");
        check(trace.Contains("S,", StringComparison.Ordinal)
            && trace.Contains("F,", StringComparison.Ordinal)
            && trace.Contains("C,", StringComparison.Ordinal)
            && trace.Contains("AND,", StringComparison.Ordinal)
            && trace.Contains("OR,", StringComparison.Ordinal)
            && !trace.Contains("SHOULD_NOT_RUN", StringComparison.Ordinal),
            "DAG executes Success, Failure, Completion, ExpressionAndConstraint, Logical AND, Logical OR, and skips Disabled tasks");
        check(Equals(dagRes.FinalVariables["User::BranchA"], 1) && Equals(dagRes.FinalVariables["User::BranchB"], 0),
            "Precedence constraint expression gates BranchA=1 and skips BranchB=0");
        check(trace.Contains("DEFAULT,", StringComparison.Ordinal) && !trace.Contains("BLOCKED,", StringComparison.Ordinal),
            "With only one upstream branch satisfied, omitted LogicalAnd runs the join and explicit True skips it");

        // 2. Sequence Container with scoped variable shadowing + ForLoop Container
        var loopPkg = new DtsxPackage
        {
            ObjectName = "ContainersPkg",
            DtsId = "{20000000-0000-0000-0000-000000000001}",
            Variables =
            {
                MakeVar("OuterVal", 8, "outer"),
                MakeVar("ObservedInner", 8, ""),
                MakeVar("I", 3, "0"),
                MakeVar("Sum", 3, "0"),
            },
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "SeqShadow",
                    RefId = "Package\\SeqShadow",
                    DtsId = "{20000000-0000-0000-0000-000000000002}",
                    CreationName = "STOCK:SEQUENCE",
                    Variables = { MakeVar("OuterVal", 8, "shadowed") },
                    Executables =
                    {
                        MakeExpressionTask("ReadShadow", "@[User::ObservedInner] = @[User::OuterVal]"),
                    },
                },
                new DtsxExecutable
                {
                    ObjectName = "ForSum",
                    RefId = "Package\\ForSum",
                    DtsId = "{20000000-0000-0000-0000-000000000003}",
                    CreationName = "STOCK:FORLOOP",
                    UnknownAttributes =
                    {
                        [SsisNamespaces.Dts + "InitExpression"] = "@[User::I] = 1",
                        [SsisNamespaces.Dts + "EvalExpression"] = "@[User::I] <= 5",
                        [SsisNamespaces.Dts + "AssignExpression"] = "@[User::I] = @[User::I] + 1",
                    },
                    Executables =
                    {
                        MakeExpressionTask("Accumulate", "@[User::Sum] = @[User::Sum] + @[User::I]"),
                    },
                },
            },
        };
        var loopRes = await executor.ExecutePackageAsync(loopPkg);
        check(loopRes.Succeeded
            && Equals(loopRes.FinalVariables["User::ObservedInner"], "shadowed")
            && Equals(loopRes.FinalVariables["User::OuterVal"], "outer"),
            "Sequence container local variable shadows parent scope without mutating outer variable");
        check(Equals(loopRes.FinalVariables["User::Sum"], 15) && Equals(loopRes.FinalVariables["User::I"], 6),
            "ForLoop container executes Init/Eval/Assign expressions across 5 iterations (Sum == 15)");
        var accStats = loopRes.Perf.NodeStats.FirstOrDefault(s => s.ExecutableName == "Accumulate");
        check(accStats is not null && accStats.ExecutionCount == 5,
            "Coalesce-safe NodeStats aggregates ForLoop child task ExecutionCount == 5");

        // 3. ForEachLoop: File, Item, Variable, and ADO DataTable/DataSet enumerators
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-foreach-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            File.WriteAllText(Path.Combine(tempDir, "alpha.csv"), "1");
            File.WriteAllText(Path.Combine(tempDir, "beta.csv"), "2");
            File.WriteAllText(Path.Combine(tempDir, "ignore.txt"), "3");

            var adoTable = new DataTable("Items");
            adoTable.Columns.Add("Code", typeof(string));
            adoTable.Columns.Add("Amount", typeof(int));
            adoTable.Rows.Add("A", 10);
            adoTable.Rows.Add("B", 25);

            var forEachPkg = new DtsxPackage
            {
                ObjectName = "ForEachPkg",
                DtsId = "{30000000-0000-0000-0000-000000000001}",
                Variables =
                {
                    MakeVar("CurFile", 8, ""),
                    MakeVar("FilesSeen", 8, ""),
                    MakeVar("ItemKey", 8, ""),
                    MakeVar("ItemNum", 3, "0"),
                    MakeVar("ItemsSum", 3, "0"),
                    MakeVar("VarList", 13, ""),
                    MakeVar("CurVar", 8, ""),
                    MakeVar("VarsSeen", 8, ""),
                    MakeVar("AdoObj", 13, ""),
                    MakeVar("AdoCode", 8, ""),
                    MakeVar("AdoAmt", 3, "0"),
                    MakeVar("AdoTotal", 3, "0"),
                },
                Executables =
                {
                    // File enumerator
                    new DtsxExecutable
                    {
                        ObjectName = "ForEachFile",
                        RefId = "Package\\ForEachFile",
                        CreationName = "STOCK:FOREACHLOOP",
                        UnknownElements =
                        {
                            new XElement(SsisNamespaces.Dts + "ForEachEnumerator",
                                new XAttribute(SsisNamespaces.Dts + "CreationName", "Microsoft.ForEachFileEnumerator"),
                                new XElement(SsisNamespaces.Dts + "ObjectData",
                                    new XElement("ForEachFileEnumeratorProperties",
                                        new XElement("FEFEProperty", new XAttribute("Folder", tempDir)),
                                        new XElement("FEFEProperty", new XAttribute("FileSpec", "*.csv")),
                                        new XElement("FEFEProperty", new XAttribute("FileNameRetrievalFormat", "1"))))),
                            new XElement(SsisNamespaces.Dts + "ForEachVariableMappings",
                                new XElement(SsisNamespaces.Dts + "ForEachVariableMapping",
                                    new XAttribute(SsisNamespaces.Dts + "VariableName", "User::CurFile"),
                                    new XAttribute(SsisNamespaces.Dts + "ValueIndex", "0"))),
                        },
                        Executables = { MakeExpressionTask("AppendFile", "@[User::FilesSeen] = @[User::FilesSeen] + @[User::CurFile] + \";\"") },
                    },
                    // Item enumerator
                    new DtsxExecutable
                    {
                        ObjectName = "ForEachItem",
                        RefId = "Package\\ForEachItem",
                        CreationName = "STOCK:FOREACHLOOP",
                        UnknownElements =
                        {
                            new XElement(SsisNamespaces.Dts + "ForEachEnumerator",
                                new XAttribute(SsisNamespaces.Dts + "CreationName", "Microsoft.ForEachItemEnumerator"),
                                new XElement(SsisNamespaces.Dts + "ObjectData",
                                    new XElement("FEIEItems",
                                        new XElement("FEIEItem",
                                            new XElement("FEIEItemValue", new XAttribute("Type", "8"), new XAttribute("Value", "k1")),
                                            new XElement("FEIEItemValue", new XAttribute("Type", "3"), new XAttribute("Value", "7"))),
                                        new XElement("FEIEItem",
                                            new XElement("FEIEItemValue", new XAttribute("Type", "8"), new XAttribute("Value", "k2")),
                                            new XElement("FEIEItemValue", new XAttribute("Type", "3"), new XAttribute("Value", "13")))))),
                            new XElement(SsisNamespaces.Dts + "ForEachVariableMappings",
                                new XElement(SsisNamespaces.Dts + "ForEachVariableMapping",
                                    new XAttribute(SsisNamespaces.Dts + "VariableName", "User::ItemKey"),
                                    new XAttribute(SsisNamespaces.Dts + "ValueIndex", "0")),
                                new XElement(SsisNamespaces.Dts + "ForEachVariableMapping",
                                    new XAttribute(SsisNamespaces.Dts + "VariableName", "User::ItemNum"),
                                    new XAttribute(SsisNamespaces.Dts + "ValueIndex", "1"))),
                        },
                        Executables = { MakeExpressionTask("SumItems", "@[User::ItemsSum] = @[User::ItemsSum] + @[User::ItemNum]") },
                    },
                    // From Variable enumerator
                    new DtsxExecutable
                    {
                        ObjectName = "ForEachFromVar",
                        RefId = "Package\\ForEachFromVar",
                        CreationName = "STOCK:FOREACHLOOP",
                        UnknownElements =
                        {
                            new XElement(SsisNamespaces.Dts + "ForEachEnumerator",
                                new XAttribute(SsisNamespaces.Dts + "CreationName", "Microsoft.ForEachFromVarEnumerator"),
                                new XElement(SsisNamespaces.Dts + "ObjectData",
                                    new XElement("FEEFVE", new XAttribute("VariableName", "User::VarList")))),
                            new XElement(SsisNamespaces.Dts + "ForEachVariableMappings",
                                new XElement(SsisNamespaces.Dts + "ForEachVariableMapping",
                                    new XAttribute(SsisNamespaces.Dts + "VariableName", "User::CurVar"),
                                    new XAttribute(SsisNamespaces.Dts + "ValueIndex", "0"))),
                        },
                        Executables = { MakeExpressionTask("AppendVar", "@[User::VarsSeen] = @[User::VarsSeen] + @[User::CurVar] + \"|\"") },
                    },
                    // ADO DataTable enumerator
                    new DtsxExecutable
                    {
                        ObjectName = "ForEachAdo",
                        RefId = "Package\\ForEachAdo",
                        CreationName = "STOCK:FOREACHLOOP",
                        UnknownElements =
                        {
                            new XElement(SsisNamespaces.Dts + "ForEachEnumerator",
                                new XAttribute(SsisNamespaces.Dts + "CreationName", "Microsoft.ForEachADOEnumerator"),
                                new XElement(SsisNamespaces.Dts + "ObjectData",
                                    new XElement("FEEADO", new XAttribute("VarName", "User::AdoObj"), new XAttribute("EnumType", "EnumerateRowsInFirstTable")))),
                            new XElement(SsisNamespaces.Dts + "ForEachVariableMappings",
                                new XElement(SsisNamespaces.Dts + "ForEachVariableMapping",
                                    new XAttribute(SsisNamespaces.Dts + "VariableName", "User::AdoCode"),
                                    new XAttribute(SsisNamespaces.Dts + "ValueIndex", "0")),
                                new XElement(SsisNamespaces.Dts + "ForEachVariableMapping",
                                    new XAttribute(SsisNamespaces.Dts + "VariableName", "User::AdoAmt"),
                                    new XAttribute(SsisNamespaces.Dts + "ValueIndex", "1"))),
                        },
                        Executables = { MakeExpressionTask("SumAdo", "@[User::AdoTotal] = @[User::AdoTotal] + @[User::AdoAmt]") },
                    },
                },
            };

            var feRes = await executor.ExecutePackageAsync(forEachPkg, new SsisExecutionOptions
            {
                VariableOverrides = new Dictionary<string, object?>
                {
                    ["User::VarList"] = new List<string> { "x", "y", "z" },
                    ["User::AdoObj"] = adoTable,
                },
                MaxConcurrentExecutablesOverride = 1,
            });
            check(feRes.Succeeded, "ForEachLoop package covering File, Item, FromVar, and ADO DataTable succeeds");
            check(Equals(feRes.FinalVariables["User::FilesSeen"], "alpha.csv;beta.csv;"), "ForEachFileEnumerator matches *.csv sorted");
            check(Equals(feRes.FinalVariables["User::ItemsSum"], 20), "ForEachItemEnumerator maps multi-column rows (7+13=20)");
            check(Equals(feRes.FinalVariables["User::VarsSeen"], "x|y|z|"), "ForEachFromVarEnumerator iterates IEnumerable variable");
            check(Equals(feRes.FinalVariables["User::AdoTotal"], 35), "ForEachADOEnumerator iterates DataTable rows (10+25=35)");

            // SSIS 17 saves FileNameRetrievalType. Keep the legacy Format case above as well.
            var fileLoop = forEachPkg.Executables[0];
            fileLoop.UnknownElements[0].Descendants("FEFEProperty")
                .Single(p => p.Attribute("FileNameRetrievalFormat") is not null)
                .ReplaceAttributes(new XAttribute("FileNameRetrievalType", "2"));
            var filePkg = new DtsxPackage
            {
                ObjectName = "FileNames",
                Variables = { MakeVar("CurFile", 8, ""), MakeVar("FilesSeen", 8, "") },
                Executables = { fileLoop },
            };
            var names = await executor.ExecutePackageAsync(filePkg, new SsisExecutionOptions());
            check(names.Succeeded && Equals(names.FinalVariables["User::FilesSeen"], "alpha;beta;"),
                "Native Foreach File name-only retrieval strips both directory and extension");
            fileLoop.UnknownElements[0].AddFirst(new XElement(SsisNamespaces.Dts + "PropertyExpression",
                new XAttribute(SsisNamespaces.Dts + "Name", "FileNameRetrieval"), "1"));
            var overridden = await executor.ExecutePackageAsync(filePkg, new SsisExecutionOptions());
            check(overridden.Succeeded && Equals(overridden.FinalVariables["User::FilesSeen"], "alpha.csv;beta.csv;"),
                "Foreach FileNameRetrieval expression overrides the persisted FileNameRetrievalType");

            // One row in the first table, two tables and three rows in total distinguish all three modes.
            using var data = new DataSet();
            var first = adoTable.Clone();
            first.TableName = "First";
            first.Rows.Add("Z", 5);
            data.Tables.Add(first);
            data.Tables.Add(adoTable);
            var adoLoop = forEachPkg.Executables[3];
            adoLoop.UnknownElements.RemoveAt(1); // Count iterations without assuming a row or table mapping.
            adoLoop.Executables[0] = MakeExpressionTask("Count", "@[User::Count] = @[User::Count] + 1");
            var adoPkg = new DtsxPackage
            {
                ObjectName = "CountAdo",
                Variables = { MakeVar("AdoObj", 13, ""), MakeVar("Count", 3, "0") },
                Executables = { adoLoop },
            };
            foreach (var (mode, expected) in new[]
            {
                ("EnumerateTables", 2), ("EnumerateAllRows", 3), ("EnumerateRowsInFirstTable", 1),
                ("EnumerateAllTables", 2), ("EnumerateRowsInAllTables", 3),
                ("0", 2), ("1", 3), ("2", 1),
            })
            {
                var enumerator = adoLoop.UnknownElements[0];
                enumerator.Elements(SsisNamespaces.Dts + "PropertyExpression").Remove();
                if (int.TryParse(mode, out _))
                {
                    enumerator.AddFirst(new XElement(SsisNamespaces.Dts + "PropertyExpression",
                        new XAttribute(SsisNamespaces.Dts + "Name", "Type"), mode));
                }
                else
                {
                    enumerator.Descendants("FEEADO").Single().SetAttributeValue("EnumType", mode);
                }
                var result = await executor.ExecutePackageAsync(adoPkg, new SsisExecutionOptions
                {
                    VariableOverrides = new Dictionary<string, object?> { ["User::AdoObj"] = data },
                });
                check(result.Succeeded && Equals(result.FinalVariables["User::Count"], expected),
                    $"Foreach ADO {mode} iterates {expected} times across the DataSet");
            }
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckEventHandlerPropagationAsync(Action<bool, string> check)
    {
        var executor = new SsisEngineExecutor();

        // Case A: System::Propagate = true (default) -> OnError bubbles from Sequence to Package!
        var bubblePkg = BuildEventPropagationPackage(stopPropagationInSequence: false);
        var resBubble = await executor.ExecutePackageAsync(bubblePkg, new SsisExecutionOptions
        {
            CustomTaskRunners = [new ControlledTestTaskRunner()],
        });
        check(!resBubble.Succeeded && Equals(resBubble.FinalVariables["User::ErrorLog"], "SEQ_ERR;PKG_ERR;"),
            "Event handler OnError with System::Propagate=true bubbles from Sequence to Package");

        // Case B: System::Propagate = FALSE set inside Sequence's OnError -> Package OnError does NOT run!
        var stopPkg = BuildEventPropagationPackage(stopPropagationInSequence: true);
        var resStop = await executor.ExecutePackageAsync(stopPkg, new SsisExecutionOptions
        {
            CustomTaskRunners = [new ControlledTestTaskRunner()],
        });
        check(!resStop.Succeeded && Equals(resStop.FinalVariables["User::ErrorLog"], "SEQ_ERR;"),
            "Event handler OnError setting System::Propagate=FALSE stops bubbling to Package handler");
    }

    private static async Task CheckChildPackageClockAsync(Action<bool, string> check)
    {
        var child = new DtsxPackage
        {
            ObjectName = "Child",
            DtsId = "{41000000-0000-0000-0000-000000000002}",
            Executables = { new DtsxExecutable { ObjectName = "Step", DtsId = "{41000000-0000-0000-0000-000000000003}", CreationName = "Varia.Test.SecondCallFails" } },
        };
        DtsxExecutable Call(string name) => new()
        {
            ObjectName = name,
            CreationName = "Microsoft.ExecutePackageTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                new XElement("ExecutePackageTask", new XElement("UseProjectReference", "True"), new XElement("PackageName", "Child.dtsx"))),
        };
        var parent = new DtsxPackage
        {
            ObjectName = "Parent",
            DtsId = "{41000000-0000-0000-0000-000000000001}",
            Executables = { Call("First"), Call("Second") },
            PrecedenceConstraints = { new DtsxPrecedenceConstraint { From = "First", To = "Second", Value = 0 } },
        };
        var events = new List<ExecutionEventEntry>();
        var states = new List<ExecutionNodeStateUpdate>();
        var spans = new List<ExecutionPerfSpan>();
        var result = await new SsisEngineExecutor().ExecutePackageAsync(parent, new SsisExecutionOptions
        {
            CustomTaskRunners = [new SecondCallFailsTaskRunner()],
            TelemetrySink = new TestTelemetrySink(events, states, spans),
            ProjectPackages = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase) { ["Child.dtsx"] = child },
        });

        var step = states.Where(s => s.Name == "Step").ToList();
        check(!result.Succeeded && step.Select(s => s.Status).SequenceEqual(["running", "succeeded", "running", "failed"]),
            "A child package called twice reports both runs of its task: " + string.Join(", ", step.Select(s => s.Status)));
        check(step.Count == 4 && step[1].EndedAtMs >= 20 && step[2].StartedAtMs >= step[1].EndedAtMs && step[3].EndedAtMs >= step[2].StartedAtMs,
            "A child package's times count from the start of the whole run, not from 0 at each call");
        var stepSpans = spans.Where(s => s.ExecutableName == "Step").ToList();
        check(stepSpans.Count == 2 && stepSpans[1].StartedAtMs >= stepSpans[0].EndedAtMs, "A child package's spans count from the start of the whole run");
        var packages = result.Perf.NodeStats.Where(n => n.Kind == "Package").ToLookup(n => n.ExecutableName);
        check(packages["Parent"].Single() is { ExecutionCount: 1 } caller && caller.TotalDurationMs <= result.ElapsedMs
            && packages["Child"].Select(n => n.ParentNodeId).SequenceEqual(["First", "Second"])
            && packages["Child"].Select(n => n.NodeId).SequenceEqual(stepSpans.Select(s => s.ParentNodeId)),
            "A child package has its own totals under each task that calls it, and the calling package counts one run");
    }

    /// <summary>A copied package keeps the ids and paths of its containers and tasks, so only the call tells them apart.</summary>
    private static async Task CheckChildPackageNodesAsync(Action<bool, string> check)
    {
        static DtsxPackage Package(string name, string id, DtsxExecutable step)
        {
            (step.ObjectName, step.RefId, step.DtsId) = ("Step", @"Package\Work\Step", "{42000000-0000-0000-0000-000000000004}");
            return new DtsxPackage
            {
                ObjectName = name,
                DtsId = id,
                RefId = "Package",
                Variables = { MakeVar("I", 3, "0") },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "Work",
                        RefId = @"Package\Work",
                        DtsId = "{42000000-0000-0000-0000-000000000003}",
                        CreationName = "STOCK:FORLOOP",
                        UnknownAttributes =
                        {
                            [SsisNamespaces.Dts + "InitExpression"] = "@[User::I] = 0",
                            [SsisNamespaces.Dts + "EvalExpression"] = "@[User::I] < 2",
                            [SsisNamespaces.Dts + "AssignExpression"] = "@[User::I] = @[User::I] + 1",
                        },
                        Executables = { step },
                    },
                },
            };
        }
        static DtsxExecutable Call(string package) => new()
        {
            ObjectName = "Call",
            CreationName = "Microsoft.ExecutePackageTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                new XElement("ExecutePackageTask", new XElement("UseProjectReference", "True"), new XElement("PackageName", package))),
        };
        var copy = Package("Copy", "{42000000-0000-0000-0000-000000000002}", MakeExpressionTask("Step", "@[User::I] = @[User::I]"));
        var caller = Package("Caller", "{42000000-0000-0000-0000-000000000001}", Call("Copy.dtsx"));
        var states = new List<ExecutionNodeStateUpdate>();
        var result = await new SsisEngineExecutor().ExecutePackageAsync(caller, new SsisExecutionOptions
        {
            TelemetrySink = new TestTelemetrySink([], states, []),
            ProjectPackages = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase) { ["Copy.dtsx"] = copy },
        });
        var stats = result.Perf.NodeStats.ToDictionary(n => n.NodeId);
        string Tree(NodeStats n) => (n.ParentNodeId is null ? "" : Tree(stats[n.ParentNodeId]) + " > ") + $"{n.ExecutableName} {n.ExecutionCount}";
        var tree = stats.Values.Select(Tree).Order(StringComparer.Ordinal).ToList();
        check(result.Succeeded && tree.SequenceEqual([
                "Caller 1", "Caller 1 > Work 1", "Caller 1 > Work 1 > Step 2", "Caller 1 > Work 1 > Step 2 > Copy 2",
                "Caller 1 > Work 1 > Step 2 > Copy 2 > Work 2", "Caller 1 > Work 1 > Step 2 > Copy 2 > Work 2 > Step 4"]),
            "A child package's tasks stay under it, apart from the caller's tasks of the same id and path: " + string.Join("; ", tree));
        check(stats.Values.All(n => n.TotalDurationMs <= result.ElapsedMs), "In a serial run no task takes longer than the run, also with a child package");
        check(result.Perf.NodeStats.Where(n => n.ExecutablePath is not null).All(n => n.NodeId == n.ExecutablePath),
            "Only the package of the run gives its paths to the run");
        var seen = states.Select(s => (s.NodeId, s.ParentNodeId, s.Kind)).Where(s => s.NodeId is not null).ToHashSet();
        check(seen.Count == 3 && seen.All(s => stats[s.NodeId!].ParentNodeId == s.ParentNodeId && stats[s.NodeId!].Kind == s.Kind),
            "While it runs, a child package's tasks report the node, parent and kind that the totals have");

        var itself = Package("Itself", "{42000000-0000-0000-0000-000000000005}", Call("Itself.dtsx"));
        var recursive = await new SsisEngineExecutor().ExecutePackageAsync(itself, new SsisExecutionOptions
        {
            MaxRecursionDepth = 3,
            ProjectPackages = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase) { ["Itself.dtsx"] = itself },
        });
        var levels = recursive.Perf.NodeStats.Where(n => n.Kind == "Package").ToList();
        check(levels.Count == 4 && levels.All(n => n.TotalDurationMs <= recursive.ElapsedMs) && levels.Count(n => n.ParentNodeId is null) == 1,
            $"A package that calls itself has a row for each level ({levels.Count})");
    }

    /// <summary>
    /// A copy of the calling package skips its call, as the last level of a recursion does, or cannot schedule it. Neither is
    /// a state of the caller's task of the same id, which is running.
    /// </summary>
    private static async Task CheckChildPackageTasksThatDoNotRunAsync(Action<bool, string> check)
    {
        const string callId = "{43000000-0000-0000-0000-000000000004}";
        static DtsxPackage Package(string name, string id, params DtsxPrecedenceConstraint[] constraints)
        {
            var start = MakeExpressionTask("Start", "@[User::I] = 1");
            (start.RefId, start.DtsId) = (@"Package\Start", "{43000000-0000-0000-0000-000000000003}");
            var log = MakeExpressionTask("Log", "@[User::I] = 2");
            (log.RefId, log.DtsId) = (@"Package.EventHandlers[OnPreExecute]\Log", "{43000000-0000-0000-0000-000000000005}");
            var package = new DtsxPackage
            {
                ObjectName = name,
                DtsId = id,
                RefId = "Package",
                Variables = { MakeVar("I", 3, "0") },
                EventHandlers = { new DtsxEventHandler { EventName = "OnPreExecute", RefId = "Package.EventHandlers[OnPreExecute]", Executables = { log } } },
                Executables =
                {
                    start,
                    new DtsxExecutable
                    {
                        ObjectName = "Call",
                        RefId = @"Package\Call",
                        DtsId = callId,
                        CreationName = "Microsoft.ExecutePackageTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExecutePackageTask", new XElement("UseProjectReference", "True"), new XElement("PackageName", "Copy.dtsx"))),
                    },
                },
            };
            package.PrecedenceConstraints.AddRange(constraints);
            return package;
        }
        static DtsxPrecedenceConstraint Link(string from, string to, int value) => new() { From = from, To = to, Value = value };

        foreach (var (expected, constraints) in new (string, DtsxPrecedenceConstraint[])[]
        {
            ("skipped", [Link("Start", "Call", 1)]),
            ("failed", [Link("Start", "Call", 0), Link("Call", "Start", 0)]),
        })
        {
            var states = new List<ExecutionNodeStateUpdate>();
            var result = await new SsisEngineExecutor().ExecutePackageAsync(
                Package("Caller", "{43000000-0000-0000-0000-000000000001}", Link("Start", "Call", 0)),
                new SsisExecutionOptions
                {
                    TelemetrySink = new TestTelemetrySink([], states, []),
                    ProjectPackages = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase)
                    {
                        ["Copy.dtsx"] = Package("Copy", "{43000000-0000-0000-0000-000000000002}", constraints),
                    },
                });
            var calls = states.Where(s => s.ExecutableId == callId).ToList();
            var copy = states.First(s => s.Name == "Copy").NodeId;
            check(calls.Where(s => s.NodeId is null).Select(s => s.Status).SequenceEqual(["running", expected == "failed" ? "failed" : "succeeded"]),
                $"A {expected} task of a child package is not a state of the caller's running task: " + string.Join(", ", calls.Select(s => $"{s.NodeId ?? "caller"} {s.Status}")));
            check(copy is not null && calls.Where(s => s.NodeId is not null).ToList() is [{ Kind: "ExecutePackage" } own] && own.Status == expected && own.ParentNodeId == copy,
                $"A {expected} task of a child package names its node, its parent and its kind");
            var stats = result.Perf.NodeStats;
            check(stats.Where(n => n.ExecutableName == "Log").All(n => n.NodeId.StartsWith("child-", StringComparison.Ordinal) == (n.ParentNodeId == copy))
                && stats.Any(n => n.ExecutableName == "Log" && n.ParentNodeId == copy),
                "A task of a child package's event handler belongs to that package");
        }
    }

    private static DtsxPackage BuildEventPropagationPackage(bool stopPropagationInSequence)
    {
        var seqHandlerTasks = new List<DtsxExecutable>
        {
            MakeExpressionTask("RecordSeqErr", "@[User::ErrorLog] = @[User::ErrorLog] + \"SEQ_ERR;\""),
        };
        var seqHandlerConstraints = new List<DtsxPrecedenceConstraint>();
        if (stopPropagationInSequence)
        {
            seqHandlerTasks.Add(MakeExpressionTask("StopProp", "@[System::Propagate] = FALSE"));
            seqHandlerConstraints.Add(new DtsxPrecedenceConstraint { From = "RecordSeqErr", To = "StopProp", Value = 0 });
        }

        return new DtsxPackage
        {
            ObjectName = "EventBubblePkg",
            DtsId = "{40000000-0000-0000-0000-000000000001}",
            Variables = { MakeVar("ErrorLog", 8, "") },
            EventHandlers =
            {
                new DtsxEventHandler
                {
                    EventName = "OnError",
                    Executables = { MakeExpressionTask("RecordPkgErr", "@[User::ErrorLog] = @[User::ErrorLog] + \"PKG_ERR;\"") },
                },
            },
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "InnerSeq",
                    RefId = "Package\\InnerSeq",
                    CreationName = "STOCK:SEQUENCE",
                    EventHandlers =
                    {
                        new DtsxEventHandler
                        {
                            EventName = "OnError",
                            Executables = { },
                        },
                    },
                    Executables = { MakeFailingTask("BoomTask") },
                },
            },
        }.Also(p =>
        {
            p.Executables[0].EventHandlers[0].Executables.AddRange(seqHandlerTasks);
            p.Executables[0].EventHandlers[0].PrecedenceConstraints.AddRange(seqHandlerConstraints);
        });
    }

    private static async Task CheckExecuteSqlTaskAsync(Action<bool, string> check)
    {
        var executor = new SsisEngineExecutor();
        var capturedSqls = new List<string>();
        var capturedParams = new List<(string Name, ParameterDirection Direction, DbType DbType, int Size)>();

        var sqlNs = (XNamespace)"www.microsoft.com/sqlserver/dts/tasks/sqltask";
        var pkg = new DtsxPackage
        {
            ObjectName = "SqlTaskPkg",
            DtsId = "{50000000-0000-0000-0000-000000000001}",
            ConnectionManagers =
            {
                new ConnectionManagerDocument
                {
                    ObjectName = "SqlDb",
                    DtsId = "{50000000-0000-0000-0000-000000000010}",
                    CreationName = "OLEDB",
                    ConnectionString = "Provider=MSOLEDBSQL.1;Data Source=fake-sql;Initial Catalog=Demo;Integrated Security=SSPI;",
                },
            },
            Variables =
            {
                MakeVar("InFilter", 3, "7"),
                MakeVar("OutTotal", 3, "0"),
                MakeVar("RetCode", 3, "0"),
                MakeVar("SingleName", 8, ""),
                MakeVar("FullRows", 13, ""),
                MakeVar("AdoRowCount", 3, "0"),
                MakeVar("CurRowName", 8, ""),
                MakeVar("XmlOut", 8, ""),
            },
            Executables =
            {
                // 1. DirectInput + Input/Output/ReturnValue parameter bindings + ? rewrite
                new DtsxExecutable
                {
                    ObjectName = "ExecProc",
                    RefId = "Package\\ExecProc",
                    CreationName = "Microsoft.ExecuteSQLTask",
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(sqlNs + "SqlTaskData",
                            new XAttribute(sqlNs + "Connection", "{50000000-0000-0000-0000-000000000010}"),
                            new XAttribute(sqlNs + "SqlStatementSource", "EXEC ? = dbo.CalcTotal ?, ? OUTPUT -- keep ?"),
                            new XAttribute(sqlNs + "ResultType", "ResultSetType_None"),
                            new XElement(sqlNs + "ParameterBinding",
                                new XAttribute(sqlNs + "ParameterName", "0"),
                                new XAttribute(sqlNs + "DtsVariableName", "User::RetCode"),
                                new XAttribute(sqlNs + "ParameterDirection", "ReturnValue")),
                            new XElement(sqlNs + "ParameterBinding",
                                new XAttribute(sqlNs + "ParameterName", "1"),
                                new XAttribute(sqlNs + "DtsVariableName", "User::InFilter"),
                                new XAttribute(sqlNs + "ParameterDirection", "Input")),
                            new XElement(sqlNs + "ParameterBinding",
                                new XAttribute(sqlNs + "ParameterName", "2"),
                                new XAttribute(sqlNs + "DtsVariableName", "User::OutTotal"),
                                new XAttribute(sqlNs + "ParameterDirection", "Output")))),
                },
                // 2. SingleRow result set
                new DtsxExecutable
                {
                    ObjectName = "ReadSingle",
                    RefId = "Package\\ReadSingle",
                    CreationName = "Microsoft.ExecuteSQLTask",
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(sqlNs + "SqlTaskData",
                            new XAttribute(sqlNs + "Connection", "SqlDb"),
                            new XAttribute(sqlNs + "SqlStatementSource", "SELECT 'Widget' AS ProductName"),
                            new XAttribute(sqlNs + "ResultType", "ResultSetType_SingleRow"),
                            new XElement(sqlNs + "ResultBinding",
                                new XAttribute(sqlNs + "ResultName", "ProductName"),
                                new XAttribute(sqlNs + "DtsVariableName", "User::SingleName")))),
                },
                // 3. FullResultSet -> DataTable -> consumed by ForEachADOEnumerator!
                new DtsxExecutable
                {
                    ObjectName = "ReadFull",
                    RefId = "Package\\ReadFull",
                    CreationName = "Microsoft.ExecuteSQLTask",
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(sqlNs + "SqlTaskData",
                            new XAttribute(sqlNs + "Connection", "SqlDb"),
                            new XAttribute(sqlNs + "SqlStatementSource", "SELECT Name FROM dbo.Items"),
                            new XAttribute(sqlNs + "ResultType", "ResultSetType_Rowset"),
                            new XElement(sqlNs + "ResultBinding",
                                new XAttribute(sqlNs + "ResultName", "0"),
                                new XAttribute(sqlNs + "DtsVariableName", "User::FullRows")))),
                },
                new DtsxExecutable
                {
                    ObjectName = "LoopRows",
                    RefId = "Package\\LoopRows",
                    CreationName = "STOCK:FOREACHLOOP",
                    UnknownElements =
                    {
                        new XElement(SsisNamespaces.Dts + "ForEachEnumerator",
                            new XAttribute(SsisNamespaces.Dts + "CreationName", "Microsoft.ForEachADOEnumerator"),
                            new XElement(SsisNamespaces.Dts + "ObjectData",
                                new XElement("FEEADO", new XAttribute("VarName", "User::FullRows")))),
                        new XElement(SsisNamespaces.Dts + "ForEachVariableMappings",
                            new XElement(SsisNamespaces.Dts + "ForEachVariableMapping",
                                new XAttribute(SsisNamespaces.Dts + "VariableName", "User::CurRowName"),
                                new XAttribute(SsisNamespaces.Dts + "ValueIndex", "0"))),
                    },
                    Executables = { MakeExpressionTask("CountRow", "@[User::AdoRowCount] = @[User::AdoRowCount] + 1") },
                },
                // 4. XML result set
                new DtsxExecutable
                {
                    ObjectName = "ReadXml",
                    RefId = "Package\\ReadXml",
                    CreationName = "Microsoft.ExecuteSQLTask",
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(sqlNs + "SqlTaskData",
                            new XAttribute(sqlNs + "Connection", "SqlDb"),
                            new XAttribute(sqlNs + "SqlStatementSource", "SELECT '<row/>' FOR XML RAW"),
                            new XAttribute(sqlNs + "ResultType", "ResultSetType_XML"),
                            new XElement(sqlNs + "ResultBinding",
                                new XAttribute(sqlNs + "ResultName", "0"),
                                new XAttribute(sqlNs + "DtsVariableName", "User::XmlOut")))),
                },
            },
            PrecedenceConstraints =
            {
                new DtsxPrecedenceConstraint { From = "ExecProc", To = "ReadSingle" },
                new DtsxPrecedenceConstraint { From = "ReadSingle", To = "ReadFull" },
                new DtsxPrecedenceConstraint { From = "ReadFull", To = "LoopRows" },
                new DtsxPrecedenceConstraint { From = "LoopRows", To = "ReadXml" },
            },
        };

        var sqlRes = await executor.ExecutePackageAsync(pkg, new SsisExecutionOptions
        {
            DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(new FakeDbConnection(capturedSqls, capturedParams)),
            MaxConcurrentExecutablesOverride = 1,
        });

        check(sqlRes.Succeeded, "ExecuteSqlTaskRunner handles None/Input/Output/ReturnValue, SingleRow, FullResultSet->ForEachADO, and XML");
        check(capturedSqls.Count > 0 && capturedSqls[0] == "EXEC @__varia_p0 = dbo.CalcTotal @__varia_p1, @__varia_p2 OUTPUT -- keep ?",
            "ExecuteSqlTaskRunner applies TSql160Parser ? -> @__varia_pN rewrite preserving comments");
        check(capturedParams.Any(p => p.Name == "@__varia_p0" && p.Direction == ParameterDirection.Output && p.DbType == DbType.Int32 && p.Size == 0),
            "ExecuteSqlTaskRunner binds inline ReturnValue as Output + DbType.Int32 + Size=0 for real SqlClient compatibility");
        check(capturedParams.Any(p => p.Name == "@__varia_p2" && p.Direction == ParameterDirection.Output && p.DbType == DbType.Int32 && p.Size == 0),
            "ExecuteSqlTaskRunner sets DbType.Int32 without forcing Size=4000 on integer Output parameters");
        check(Equals(sqlRes.FinalVariables["User::RetCode"], 99) && Equals(sqlRes.FinalVariables["User::OutTotal"], 70),
            "ExecuteSqlTaskRunner writes Output (70) and ReturnValue (99) parameters back to SSIS variables");
        check(Equals(sqlRes.FinalVariables["User::SingleName"], "Widget"), "ExecuteSqlTaskRunner maps SingleRow column by name");
        check(Equals(sqlRes.FinalVariables["User::AdoRowCount"], 3), "ExecuteSqlTaskRunner FullResultSet DataTable feeds ForEachADOEnumerator (3 rows)");
        check(Equals(sqlRes.FinalVariables["User::XmlOut"], "<rows><r id=\"1\"/></rows>"), "ExecuteSqlTaskRunner concatenates XML result fragments");
    }

    private static async Task CheckFileSystemAndExecuteProcessAsync(Action<bool, string> check)
    {
        var executor = new SsisEngineExecutor();
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-fs-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var srcFile = Path.Combine(tempDir, "source.txt");
            var subDir = Path.Combine(tempDir, "sub");
            var copiedFile = Path.Combine(subDir, "copied.txt");
            var renamedFile = Path.Combine(subDir, "renamed.txt");
            File.WriteAllText(srcFile, "hello-ssis");

            var fsPkg = new DtsxPackage
            {
                ObjectName = "FileSystemPkg",
                DtsId = "{60000000-0000-0000-0000-000000000001}",
                Variables =
                {
                    MakeVar("SubDir", 8, subDir),
                    MakeVar("SrcFile", 8, srcFile),
                    MakeVar("CopiedFile", 8, copiedFile),
                    MakeVar("RenamedFile", 8, renamedFile),
                    MakeVar("ProcOut", 8, ""),
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "MkDir",
                        CreationName = "Microsoft.FileSystemTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskOperationType", "CreateDirectory"),
                                new XAttribute("TaskIsSourceVariable", "True"),
                                new XAttribute("TaskSourcePath", "User::SubDir"))),
                    },
                    new DtsxExecutable
                    {
                        ObjectName = "CopySrc",
                        CreationName = "Microsoft.FileSystemTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskOperationType", "CopyFile"),
                                new XAttribute("TaskOverwriteDestFile", "True"),
                                new XAttribute("TaskIsSourceVariable", "True"),
                                new XAttribute("TaskSourcePath", "User::SrcFile"),
                                new XAttribute("TaskIsDestinationVariable", "True"),
                                new XAttribute("TaskDestinationPath", "User::CopiedFile"))),
                    },
                    new DtsxExecutable
                    {
                        ObjectName = "RenameCopy",
                        CreationName = "Microsoft.FileSystemTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskOperationType", "RenameFile"),
                                new XAttribute("TaskOverwriteDestFile", "True"),
                                new XAttribute("TaskIsSourceVariable", "True"),
                                new XAttribute("TaskSourcePath", "User::CopiedFile"),
                                new XAttribute("TaskIsDestinationVariable", "True"),
                                new XAttribute("TaskDestinationPath", "User::RenamedFile"))),
                    },
                    new DtsxExecutable
                    {
                        // The destination exists by now, so this succeeds only when the expressions are used.
                        ObjectName = "CopyOver",
                        CreationName = "Microsoft.FileSystemTask",
                        PropertyExpressions =
                        {
                            new SsisPropertyExpression("OverwriteDestinationFile", "TRUE"),
                            new SsisPropertyExpression("IsSourcePathVariable", "TRUE"),
                            new SsisPropertyExpression("IsDestinationPathVariable", "TRUE"),
                        },
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskOperationType", "CopyFile"),
                                new XAttribute("TaskSourcePath", "User::SrcFile"),
                                new XAttribute("TaskDestinationPath", "User::RenamedFile"))),
                    },
                    new DtsxExecutable
                    {
                        ObjectName = "Protect",
                        CreationName = "Microsoft.FileSystemTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskOperationType", "SetAttributes"),
                                new XAttribute("TaskFileAttributes", "Archive, ReadOnly"),
                                new XAttribute("TaskIsSourceVariable", "True"),
                                new XAttribute("TaskSourcePath", "User::RenamedFile"))),
                    },
                    new DtsxExecutable
                    {
                        // Expressions give SSIS's numbers: operation 4 is SetAttributes, attribute 4 is ReadOnly.
                        ObjectName = "ProtectSource",
                        CreationName = "Microsoft.FileSystemTask",
                        PropertyExpressions =
                        {
                            new SsisPropertyExpression("Operation", "4"),
                            new SsisPropertyExpression("Attributes", "4"),
                        },
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskIsSourceVariable", "True"),
                                new XAttribute("TaskSourcePath", "User::SrcFile"))),
                    },
                    new DtsxExecutable
                    {
                        ObjectName = "RunDotnetVersion",
                        CreationName = "Microsoft.ExecuteProcess",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExecuteProcessData",
                                new XAttribute("Executable", "dotnet"),
                                new XAttribute("Arguments", "--version"),
                                new XAttribute("SuccessValue", "0"),
                                new XAttribute("StandardOutputVariable", "User::ProcOut"))),
                    },
                },
                PrecedenceConstraints =
                {
                    new DtsxPrecedenceConstraint { From = "MkDir", To = "CopySrc" },
                    new DtsxPrecedenceConstraint { From = "CopySrc", To = "RenameCopy" },
                    new DtsxPrecedenceConstraint { From = "RenameCopy", To = "CopyOver" },
                    new DtsxPrecedenceConstraint { From = "CopyOver", To = "Protect" },
                    new DtsxPrecedenceConstraint { From = "Protect", To = "ProtectSource" },
                    new DtsxPrecedenceConstraint { From = "ProtectSource", To = "RunDotnetVersion" },
                },
            };

            var fsRes = await executor.ExecutePackageAsync(fsPkg, new SsisExecutionOptions { MaxConcurrentExecutablesOverride = 1, WorkspaceTrusted = true });
            check(fsRes.Succeeded && File.Exists(renamedFile) && File.ReadAllText(renamedFile) == "hello-ssis" && !File.Exists(copiedFile),
                "FileSystemTaskRunner creates directory, copies file, renames file, and overwrites by expression accurately");
            check(File.GetAttributes(renamedFile).HasFlag(FileAttributes.ReadOnly) && File.GetAttributes(srcFile).HasFlag(FileAttributes.ReadOnly)
                && (!OperatingSystem.IsWindows() || (File.GetAttributes(renamedFile).HasFlag(FileAttributes.Archive) && !File.GetAttributes(srcFile).HasFlag(FileAttributes.System))),
                "FileSystemTaskRunner sets the file attributes SetAttributes names, also by expression");

            // An unknown name, or a number past SSIS's four flags, fails and leaves the file as it is.
            foreach (var (attributes, byExpression) in new[] { ("Archive, Encrypted", false), ("16", true) })
            {
                var before = File.GetAttributes(renamedFile);
                var protect = new DtsxExecutable
                {
                    ObjectName = "ProtectUnknown",
                    CreationName = "Microsoft.FileSystemTask",
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement("FileSystemData",
                            new XAttribute("TaskOperationType", "SetAttributes"),
                            new XAttribute("TaskFileAttributes", byExpression ? "Hidden" : attributes),
                            new XAttribute("TaskIsSourceVariable", "True"),
                            new XAttribute("TaskSourcePath", "User::RenamedFile"))),
                };
                if (byExpression) protect.PropertyExpressions.Add(new SsisPropertyExpression("Attributes", attributes));
                var unknownRes = await executor.ExecutePackageAsync(new DtsxPackage
                {
                    ObjectName = "UnknownAttributesPkg",
                    DtsId = "{60000000-0000-0000-0000-000000000003}",
                    Variables = { MakeVar("RenamedFile", 8, renamedFile) },
                    Executables = { protect },
                }, new SsisExecutionOptions { WorkspaceTrusted = true });
                check(!unknownRes.Succeeded && unknownRes.Events.Any(e => e.Message.Contains($"unsupported attributes '{attributes}'", StringComparison.Ordinal)) && File.GetAttributes(renamedFile) == before,
                    $"FileSystemTaskRunner refuses the unknown attributes '{attributes}' and leaves the file unchanged");
            }
            foreach (var file in new[] { renamedFile, srcFile }) File.SetAttributes(file, FileAttributes.Normal);
            var procOut = fsRes.FinalVariables["User::ProcOut"]?.ToString()?.Trim() ?? "";
            check(procOut.Length > 0 && char.IsDigit(procOut[0]),
                "ExecuteProcessTaskRunner captures stdout into StandardOutputVariable");

            // Cancellation tree-kill check: launch long-running process and cancel immediately!
            var (sleepExe, sleepArgs) = OperatingSystem.IsWindows()
                ? ("powershell.exe", "-NoProfile -Command \"Start-Sleep -Seconds 30\"")
                : ("/bin/sh", "-c \"sleep 30\"");
            var cancelPkg = new DtsxPackage
            {
                ObjectName = "CancelProcPkg",
                DtsId = "{60000000-0000-0000-0000-000000000002}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "LongSleep",
                        CreationName = "Microsoft.ExecuteProcess",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExecuteProcessData",
                                new XAttribute("Executable", sleepExe),
                                new XAttribute("Arguments", sleepArgs),
                                new XAttribute("SuccessValue", "0"))),
                    },
                },
            };

            using var cts = new CancellationTokenSource();
            var sw = Stopwatch.StartNew();
            var runTask = executor.ExecutePackageAsync(cancelPkg, new SsisExecutionOptions { WorkspaceTrusted = true }, cancellationToken: cts.Token);
            // Cancel promptly once running (no long fixed sleep — cancel after 150ms so process starts and gets killed cleanly).
            cts.CancelAfter(150);
            var cancelRes = await runTask;
            sw.Stop();
            check(cancelRes.Status == SsisExecutionStatus.Cancelled && sw.Elapsed < TimeSpan.FromSeconds(10),
                $"ExecuteProcessTaskRunner terminates child process tree cleanly on cancellation ({sw.ElapsedMilliseconds} ms)");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckExecutePackageAndMailFtpAsync(Action<bool, string> check)
    {
        var executor = new SsisEngineExecutor();

        var childPkg = new DtsxPackage
        {
            ObjectName = "ChildPkg",
            DtsId = "{70000000-0000-0000-0000-000000000002}",
            PackageParameters =
            {
                new DtsxPackageParameter { ObjectName = "InputTag", DataType = 8, Value = "default" },
            },
            Variables = { MakeVar("Echo", 8, "") },
            Executables =
            {
                MakeExpressionTask("SetEcho", "@[User::Echo] = \"child:\" + @[$Package::InputTag]"),
            },
        };

        SendMailMessageRequest? capturedMail = null;
        FtpOperationRequest? capturedFtp = null;

        var parentPkg = new DtsxPackage
        {
            ObjectName = "ParentPkg",
            DtsId = "{70000000-0000-0000-0000-000000000001}",
            ConnectionManagers =
            {
                new ConnectionManagerDocument
                {
                    ObjectName = "SmtpConn",
                    CreationName = "SMTP",
                    ConnectionString = "SmtpServer=mail.example.test;Port=587;EnableSsl=True;",
                },
                new ConnectionManagerDocument
                {
                    ObjectName = "FtpConn",
                    CreationName = "FTP",
                    ConnectionString = "ftp.example.test:2121",
                },
            },
            Variables =
            {
                MakeVar("Tag", 8, "batch-42"),
                MakeVar("MailSubject", 8, "ETL Complete"),
            },
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "RunChild",
                    CreationName = "Microsoft.ExecutePackageTask",
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement("ExecutePackageTask",
                            new XElement("UseProjectReference", "True"),
                            new XElement("PackageName", "ChildPkg.dtsx"),
                            new XElement("ParameterAssignment",
                                new XElement("ParameterName", "InputTag"),
                                new XElement("BindedVariableOrParameterName", "User::Tag")))),
                },
                new DtsxExecutable
                {
                    ObjectName = "NotifyMail",
                    CreationName = "Microsoft.SendMailTask",
                    PropertyExpressions =
                    {
                        new SsisPropertyExpression("Subject", "@[User::MailSubject] + \" (\" + @[User::Tag] + \")\""),
                        new SsisPropertyExpression("MessageSourceType", "2"),
                    },
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement("SendMailTaskData",
                            new XAttribute("SMTPServer", "SmtpConn"),
                            new XAttribute("From", "etl@example.test"),
                            new XAttribute("To", "ops@example.test"),
                            new XAttribute("MessageSource", "User::Tag"),
                            new XAttribute("Priority", "High"),
                            new XAttribute("FileAttachments", "ignored.txt"),
                            new XElement("Attachments", new XAttribute("FileName", "a.txt|b.txt")))),
                },
                new DtsxExecutable
                {
                    ObjectName = "UploadFtp",
                    CreationName = "Microsoft.FtpTask",
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement("FtpData",
                            new XAttribute("ConnectionName", "FtpConn"),
                            new XAttribute("TaskOperationType", "Send"),
                            new XAttribute("LocalPath", "/tmp/out.csv"),
                            new XAttribute("RemotePath", "/incoming/out.csv"),
                            new XAttribute("OverwriteDestination", "True"))),
                },
            },
        };

        var parentRes = await executor.ExecutePackageAsync(parentPkg, new SsisExecutionOptions
        {
            ProjectPackages = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase) { ["ChildPkg.dtsx"] = childPkg },
            SendMailTransportOverride = (req, _) => { capturedMail = req; return Task.CompletedTask; },
            FtpTransportOverride = (req, _) => { capturedFtp = req; return Task.CompletedTask; },
        });
        check(parentRes.Succeeded, "Parent package with ExecutePackageTask, SendMailTask, and FtpTask succeeds");
        check(capturedMail is { SmtpServer: "mail.example.test", Port: 587, EnableSsl: true, Subject: "ETL Complete (batch-42)" },
            "SendMailTaskRunner resolves SMTP connection and evaluates dynamic Subject PropertyExpression");
        check(capturedMail?.Body == "batch-42", "SendMailTaskRunner takes the message from a variable when the MessageSourceType expression says so");
        check(capturedMail?.Priority == System.Net.Mail.MailPriority.High, "SendMailTaskRunner sends the message with the priority of the task");
        check(capturedMail?.Attachments.Select(Path.GetFileName).SequenceEqual(["a.txt", "b.txt"]) == true,
            "SendMailTaskRunner attaches the files of the Attachments element, where SSIS keeps them");
        check(capturedFtp is { ServerName: "ftp.example.test", ServerPort: 2121, Operation: "Send", OverwriteDestination: true },
            "FtpTaskRunner resolves FTP connection and operation parameters");

        // An expression gives the priority's number, and one that is not known sends nothing.
        foreach (var (value, expected) in new (string Value, System.Net.Mail.MailPriority? Expected)[]
        {
            ("1", System.Net.Mail.MailPriority.High), ("3", System.Net.Mail.MailPriority.Normal), ("5", System.Net.Mail.MailPriority.Low), ("2", null),
        })
        {
            SendMailMessageRequest? sent = null;
            var priorityRes = await executor.ExecutePackageAsync(new DtsxPackage
            {
                ObjectName = "PriorityPkg",
                DtsId = "{70000000-0000-0000-0000-000000000003}",
                ConnectionManagers = { new ConnectionManagerDocument { ObjectName = "SmtpConn", CreationName = "SMTP", ConnectionString = "SmtpServer=mail.example.test;" } },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "PriorityMail",
                        CreationName = "Microsoft.SendMailTask",
                        PropertyExpressions = { new SsisPropertyExpression("Priority", value) },
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("SendMailTaskData",
                                new XAttribute("SMTPServer", "SmtpConn"),
                                new XAttribute("From", "etl@example.test"),
                                new XAttribute("To", "ops@example.test"))),
                    },
                },
            }, new SsisExecutionOptions { SendMailTransportOverride = (req, _) => { sent = req; return Task.CompletedTask; } });
            check(expected is null
                    ? !priorityRes.Succeeded && sent is null && priorityRes.Events.Any(e => e.Message.Contains($"unsupported priority '{value}'", StringComparison.Ordinal))
                    : priorityRes.Succeeded && sent?.Priority == expected,
                $"SendMailTaskRunner reads the priority {value} an expression gives as {expected?.ToString() ?? "unsupported, and sends nothing"}");
        }

        // Recursion depth guard check!
        var recursivePkg = new DtsxPackage
        {
            ObjectName = "RecursivePkg",
            DtsId = "{70000000-0000-0000-0000-000000000099}",
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "CallSelf",
                    CreationName = "Microsoft.ExecutePackageTask",
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement("ExecutePackageTask",
                            new XElement("UseProjectReference", "True"),
                            new XElement("PackageName", "RecursivePkg.dtsx"))),
                },
            },
        };
        var recRes = await executor.ExecutePackageAsync(recursivePkg, new SsisExecutionOptions
        {
            ProjectPackages = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase) { ["RecursivePkg.dtsx"] = recursivePkg },
            MaxRecursionDepth = 2,
        });
        check(!recRes.Succeeded && recRes.Events.Any(e => e.Message.Contains("recursion depth", StringComparison.OrdinalIgnoreCase)),
            "ExecutePackageTaskRunner enforces recursion depth guard cleanly");
    }

    private static async Task CheckTierBScriptInProcessAndUnloadAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-tierb-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var scriptDllPath = Path.Combine(tempDir, "SampleTierBScript.dll");
            CompileTierBScriptAssembly(scriptDllPath, "SampleTierBScript", """
                using System;
                using Varia.Ssis.ScriptSdk;

                namespace SampleTierB;

                public sealed class ComputeGreetingTask : VariaScriptTask
                {
                    public override ScriptTaskResult Execute(SsisTaskContext context)
                    {
                        var prefix = context.Variables.Get<string>("User::Prefix") ?? "";
                        var roBlocked = false;
                        try
                        {
                            context.Variables.Set("User::Prefix", "mutated");
                        }
                        catch (InvalidOperationException)
                        {
                            roBlocked = true;
                        }

                        var hasConn = context.Connections.ContainsKey("AppDb");
                        context.Events.FireInformation(100, "ComputeGreetingTask", $"Ran Tier B in-process (roBlocked={roBlocked}, hasConn={hasConn})");
                        context.Events.FireWarning(200, "ComputeGreetingTask", "Sample Tier B warning");
                        context.Variables.Set("User::Greeting", $"{prefix}:ro={roBlocked}:conn={hasConn}");
                        return ScriptTaskResult.Success;
                    }
                }
                """);

            var scriptExec = new DtsxExecutable
            {
                ObjectName = "TierBCompute",
                RefId = "Package\\TierBCompute",
                DtsId = "{80000000-0000-0000-0000-000000000002}",
                CreationName = "Microsoft.ScriptTask",
                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                    new XElement("ScriptProject",
                        new XAttribute("Name", "ST_TierBCompute"),
                        new XAttribute("VSTAMajorVersion", "17"),
                        new XAttribute("VSTAMinorVersion", "0"),
                        new XAttribute("Language", "CSharp"),
                        new XAttribute("ReadOnlyVariables", "User::Prefix"),
                        new XAttribute("ReadWriteVariables", "User::Greeting"))),
            };

            var pkg = new DtsxPackage
            {
                ObjectName = "TierBScriptPkg",
                DtsId = "{80000000-0000-0000-0000-000000000001}",
                ConnectionManagers =
                {
                    new ConnectionManagerDocument
                    {
                        ObjectName = "AppDb",
                        CreationName = "OLEDB",
                        ConnectionString = "Provider=MSOLEDBSQL;Data Source=localhost;Initial Catalog=App;Integrated Security=SSPI;",
                    },
                },
                Variables =
                {
                    MakeVar("Prefix", 8, "HelloTierB"),
                    MakeVar("Greeting", 8, ""),
                },
                Executables = { scriptExec },
            };

            var executor = new SsisEngineExecutor();
            var res = await executor.ExecutePackageAsync(pkg, new SsisExecutionOptions
            {
                WorkspaceTrusted = true,
                TierBScriptAssemblyResolver = _ => scriptDllPath,
            });

            check(res.Succeeded, "Real compiled Tier B VariaScriptTask executes in-process cleanly");
            check(Equals(res.FinalVariables["User::Greeting"], "HelloTierB:ro=True:conn=True"),
                "Tier B script reads ReadOnly var, enforces read-only protection, sees connection descriptor, and syncs ModifiedValues back");
            check(res.Events.Any(e => e.Level == "information" && e.Message.Contains("Ran Tier B in-process", StringComparison.Ordinal))
                && res.Events.Any(e => e.Level == "warning" && e.Message == "Sample Tier B warning"),
                "Tier B script BufferedSsisEventSink events flow into engine telemetry");

            // Collectible ALC WeakReference unload check!
            var alcWeakRef = await RunTierBAndGetWeakRefAsync(pkg, scriptExec, scriptDllPath);
            for (var attempt = 0; attempt < 20 && alcWeakRef.IsAlive; attempt++)
            {
                GC.Collect();
                GC.WaitForPendingFinalizers();
                GC.Collect();
            }
            check(!alcWeakRef.IsAlive, "TierBScriptLoadContext unloads cleanly (WeakReference collected by GC)");

            // Stop-grace cancellation check on an unresponsive Tier B script!
            var hangingDllPath = Path.Combine(tempDir, "HangingTierBScript.dll");
            CompileTierBScriptAssembly(hangingDllPath, "HangingTierBScript", """
                using System.Threading;
                using Varia.Ssis.ScriptSdk;

                namespace HangingTierB;

                public sealed class HangingTask : VariaScriptTask
                {
                    public override ScriptTaskResult Execute(SsisTaskContext context)
                    {
                        // Intentionally ignores CancellationToken to test stop-grace fallback.
                        Thread.Sleep(5000);
                        return ScriptTaskResult.Success;
                    }
                }
                """);

            using var cts = new CancellationTokenSource();
            cts.CancelAfter(50);
            var sw = Stopwatch.StartNew();
            var hangRes = await executor.ExecutePackageAsync(pkg, new SsisExecutionOptions
            {
                WorkspaceTrusted = true,
                TierBScriptAssemblyResolver = _ => hangingDllPath,
                ScriptStopGracePeriod = TimeSpan.FromMilliseconds(150),
            }, cts.Token);
            sw.Stop();
            check(!hangRes.Succeeded && sw.Elapsed < TimeSpan.FromSeconds(3),
                $"TierBScriptTaskRunner stop-grace enforces bounded exit on unresponsive script ({sw.ElapsedMilliseconds} ms)");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task<WeakReference> RunTierBAndGetWeakRefAsync(DtsxPackage pkg, DtsxExecutable scriptExec, string dllPath)
    {
        var opts = new SsisExecutionOptions { WorkspaceTrusted = true };
        var telemetry = new SsisExecutionTelemetryCollector();
        var connections = new SsisEngineConnectionManager(pkg.ConnectionManagers);
        await using var state = new SsisExecutionRuntimeState(pkg, opts, telemetry, connections, "{00000000-0000-0000-0000-000000000001}");
        var ctx = new SsisTaskExecutionContext(
            scriptExec,
            "Package\\TierBCompute",
            state.RootScope,
            new Dictionary<string, SsisValue>(),
            state,
            0,
            (_, _) => Task.CompletedTask,
            (_, _) => Task.CompletedTask);

        var unloadResult = await TierBScriptTaskRunner.ExecuteAssemblyWithUnloadTrackingAsync(
            dllPath,
            ctx,
            ["User::Prefix"],
            ["User::Greeting"],
            CancellationToken.None);
        if (!unloadResult.Outcome.Succeeded)
        {
            throw new InvalidOperationException("Expected Tier B unload test run to succeed.");
        }
        return unloadResult.LoadContextWeakRef;
    }

    private static async Task CheckTelemetrySecretScrubbingAndProtectionFailClosedAsync(Action<bool, string> check)
    {
        var eventsSeen = new List<ExecutionEventEntry>();
        var statesSeen = new List<ExecutionNodeStateUpdate>();
        var spansSeen = new List<ExecutionPerfSpan>();
        var sink = new TestTelemetrySink(eventsSeen, statesSeen, spansSeen);

        const string secretVal = "SUPER_SECRET_PASSWORD_VALUE_777";
        var pkg = new DtsxPackage
        {
            ObjectName = "TelemetryPkg",
            DtsId = "{90000000-0000-0000-0000-000000000001}",
            Variables =
            {
                new DtsxVariable { ObjectName = "SecretKey", Namespace = "User", DataType = 8, Value = secretVal, Sensitive = true },
                MakeVar("PublicOut", 8, ""),
            },
            Executables =
            {
                MakeExpressionTask("UseSecret", "@[User::PublicOut] = \"len=\" + (DT_WSTR, 10)LEN(@[User::SecretKey])"),
            },
        };

        var executor = new SsisEngineExecutor();
        var res = await executor.ExecutePackageAsync(pkg, new SsisExecutionOptions
        {
            TelemetrySink = sink,
            PackagePassword = "PkgSecretPassword!2026",
        });

        check(res.Succeeded && Equals(res.FinalVariables["User::PublicOut"], $"len={secretVal.Length}"),
            "Runtime expression engine evaluates sensitive variable in memory cleanly");
        check(!res.FinalVariables.ContainsKey("User::SecretKey"),
            "FinalVariables snapshot excludes sensitive variables");
        check(eventsSeen.Count > 0 && statesSeen.Count > 0 && spansSeen.Count >= 2,
            "ISsisExecutionTelemetrySink receives OnEvent, OnNodeState, and OnPerfSpan callbacks");
        check(spansSeen.All(s => s.ToWire().ContainsKey("spanId") && s.ToWire().ContainsKey("durationMs")),
            "ExecutionPerfSpan.ToWire() matches Varia.SsisHost telemetry wire shape");
        check(eventsSeen.All(e => !e.Message.Contains(secretVal, StringComparison.Ordinal)),
            "Sensitive variable values never appear in telemetry events");

        // The log names every task and container a run reached, with its outcome; a finish line is never an error line.
        var outcomeEvents = new List<ExecutionEventEntry>();
        var outcomeRes = await executor.ExecutePackageAsync(new DtsxPackage
        {
            ObjectName = "OutcomePkg",
            DtsId = "{90000000-0000-0000-0000-000000000002}",
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "Steps",
                    RefId = "Package\\Steps",
                    DtsId = "{90000000-0000-0000-0000-000000000003}",
                    CreationName = "STOCK:SEQUENCE",
                    Executables = { MakeExpressionTask("Fails", "@[User::Missing] = 1") },
                },
            },
        }, new SsisExecutionOptions { TelemetrySink = new TestTelemetrySink(outcomeEvents, [], []) });
        bool Logged(string source, string start) => outcomeEvents.Any(e => e.Level == "info" && e.Source == source && e.Message.StartsWith(start, StringComparison.Ordinal));
        check(!outcomeRes.Succeeded
            && Logged("Steps", "Started 'Steps'.") && Logged("Steps", "Finished 'Steps' (failed, ")
            && Logged("Fails", "Started 'Fails'.") && Logged("Fails", "Finished 'Fails' (failed, ")
            && outcomeEvents.Any(e => e.Level == "error" && e.Source == "Fails"),
            "The execution log has a start and a finish line with the outcome for each task and container");

        // Fail-closed DPAPI UserKey rejection!
        var userKeyPkg = new DtsxPackage
        {
            ObjectName = "UserKeyPkg",
            ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithUserKey,
        };
        var rejectedUserKey = false;
        try
        {
            await executor.ExecutePackageAsync(userKeyPkg);
        }
        catch (SsisEngineException ex)
        {
            rejectedUserKey = ex.Code == SsisEngineErrorCodes.UnsupportedProtectionLevel;
        }
        check(rejectedUserKey, "SsisEngineExecutor rejects DPAPI EncryptSensitiveWithUserKey packages fail-closed");
    }

    private static async Task CheckAdversarialRegressionsAsync(Action<bool, string> check)
    {
        var executor = new SsisEngineExecutor();

        // C1: 8 EvaluateAsExpression variables must evaluate in O(K) (< 50 ms) + cycle detection!
        var exprVarsPkg = new DtsxPackage
        {
            ObjectName = "LazyExprVarsPkg",
            DtsId = "{A1000000-0000-0000-0000-000000000001}",
            Variables =
            {
                new DtsxVariable { ObjectName = "V0", Namespace = "User", DataType = 3, Value = "1", EvaluateAsExpression = true, Expression = "1 + 0" },
                new DtsxVariable { ObjectName = "V1", Namespace = "User", DataType = 3, Value = "0", EvaluateAsExpression = true, Expression = "@[User::V0] + 1" },
                new DtsxVariable { ObjectName = "V2", Namespace = "User", DataType = 3, Value = "0", EvaluateAsExpression = true, Expression = "@[User::V1] + 1" },
                new DtsxVariable { ObjectName = "V3", Namespace = "User", DataType = 3, Value = "0", EvaluateAsExpression = true, Expression = "@[User::V2] + 1" },
                new DtsxVariable { ObjectName = "V4", Namespace = "User", DataType = 3, Value = "0", EvaluateAsExpression = true, Expression = "@[User::V3] + 1" },
                new DtsxVariable { ObjectName = "V5", Namespace = "User", DataType = 3, Value = "0", EvaluateAsExpression = true, Expression = "@[User::V4] + 1" },
                new DtsxVariable { ObjectName = "V6", Namespace = "User", DataType = 3, Value = "0", EvaluateAsExpression = true, Expression = "@[User::V5] + 1" },
                new DtsxVariable { ObjectName = "V7", Namespace = "User", DataType = 3, Value = "0", EvaluateAsExpression = true, Expression = "@[User::V6] + 1" },
                MakeVar("Out", 3, "0"),
            },
            Executables = { MakeExpressionTask("EvalChain", "@[User::Out] = @[User::V7]") },
        };
        var swC1 = Stopwatch.StartNew();
        var c1Res = await executor.ExecutePackageAsync(exprVarsPkg);
        swC1.Stop();
        check(c1Res.Succeeded && Equals(c1Res.FinalVariables["User::Out"], 8) && swC1.ElapsedMilliseconds < 250,
            $"C1: 8 chained EvaluateAsExpression variables resolve lazily in {swC1.ElapsedMilliseconds} ms (Out == 8)");

        var cycleVarPkg = new DtsxPackage
        {
            ObjectName = "CycleVarPkg",
            DtsId = "{A1000000-0000-0000-0000-000000000002}",
            Variables =
            {
                new DtsxVariable { ObjectName = "A", Namespace = "User", DataType = 3, Value = "0", EvaluateAsExpression = true, Expression = "@[User::B] + 1" },
                new DtsxVariable { ObjectName = "B", Namespace = "User", DataType = 3, Value = "0", EvaluateAsExpression = true, Expression = "@[User::A] + 1" },
                MakeVar("Out", 3, "0"),
            },
            Executables = { MakeExpressionTask("EvalCycle", "@[User::Out] = @[User::A]") },
        };
        var cycleVarRes = await executor.ExecutePackageAsync(cycleVarPkg);
        check(!cycleVarRes.Succeeded && cycleVarRes.Events.Any(e => e.Message.Contains("Circular", StringComparison.OrdinalIgnoreCase)),
            "C1: Circular EvaluateAsExpression variables fail cleanly with cycle detection");

        // C2 & M1: ?=EXEC, {?=CALL}, numeric ParameterDirections (1=In, 2=Out, 3=Ret), string Output Size=4000, unterminated literals
        var execRewrite = TsqlParameterRewriter.RewritePositionalParameters("?=EXEC dbo.MyProc ?, ? OUTPUT");
        check(execRewrite.ParameterCount == 3 && execRewrite.RewrittenSql == "EXEC @__varia_p0 = dbo.MyProc @__varia_p1, @__varia_p2 OUTPUT",
            "C2: TsqlParameterRewriter normalizes `?=EXEC dbo.MyProc ?, ? OUTPUT` into valid T-SQL");

        var callRewrite = TsqlParameterRewriter.RewritePositionalParameters("{ ? = CALL dbo.MyProc(?, ?) }");
        check(callRewrite.ParameterCount == 3 && callRewrite.RewrittenSql == "EXEC @__varia_p0 = dbo.MyProc @__varia_p1, @__varia_p2",
            "C2: TsqlParameterRewriter normalizes `{ ? = CALL dbo.MyProc(?, ?) }` into valid T-SQL");

        var untermStr = TsqlParameterRewriter.RewritePositionalParameters("SELECT 'unterminated ?");
        var untermComment = TsqlParameterRewriter.RewritePositionalParameters("SELECT /* unterminated ?");
        check(untermStr.ParameterCount == 0 && untermStr.RewrittenSql == "SELECT 'unterminated ?"
            && untermComment.ParameterCount == 0 && untermComment.RewrittenSql == "SELECT /* unterminated ?",
            "M1: TsqlParameterRewriter preserves unterminated strings and block comments verbatim");

        var sqlNs = (XNamespace)"www.microsoft.com/sqlserver/dts/tasks/sqltask";
        var numDirCapturedSqls = new List<string>();
        var numDirCapturedParams = new List<(string Name, ParameterDirection Direction, DbType DbType, int Size)>();
        var numDirPkg = new DtsxPackage
        {
            ObjectName = "NumDirPkg",
            DtsId = "{A2000000-0000-0000-0000-000000000001}",
            ConnectionManagers =
            {
                new ConnectionManagerDocument
                {
                    ObjectName = "Db",
                    CreationName = "OLEDB",
                    ConnectionString = "Provider=MSOLEDBSQL;Data Source=fake;Initial Catalog=Demo;Integrated Security=SSPI;",
                },
            },
            Variables =
            {
                MakeVar("Ret", 3, "0"),
                MakeVar("InV", 3, "5"),
                MakeVar("OutStr", 8, ""),
            },
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "CallNumDir",
                    CreationName = "Microsoft.ExecuteSQLTask",
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement(sqlNs + "SqlTaskData",
                            new XAttribute(sqlNs + "Connection", "Db"),
                            new XAttribute(sqlNs + "SqlStatementSource", "? = EXEC dbo.RunProc ?, ? OUTPUT"),
                            new XAttribute(sqlNs + "ResultType", "ResultSetType_None"),
                            new XElement(sqlNs + "ParameterBinding",
                                new XAttribute(sqlNs + "ParameterName", "0"),
                                new XAttribute(sqlNs + "DtsVariableName", "User::Ret"),
                                new XAttribute(sqlNs + "ParameterDirection", "3")), // 3 = ReturnValue
                            new XElement(sqlNs + "ParameterBinding",
                                new XAttribute(sqlNs + "ParameterName", "1"),
                                new XAttribute(sqlNs + "DtsVariableName", "User::InV"),
                                new XAttribute(sqlNs + "ParameterDirection", "1")), // 1 = Input
                            new XElement(sqlNs + "ParameterBinding",
                                new XAttribute(sqlNs + "ParameterName", "2"),
                                new XAttribute(sqlNs + "DtsVariableName", "User::OutStr"),
                                new XAttribute(sqlNs + "ParameterDirection", "2")))), // 2 = Output
                },
            },
        };
        var numDirRes = await executor.ExecutePackageAsync(numDirPkg, new SsisExecutionOptions
        {
            DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(new FakeDbConnection(numDirCapturedSqls, numDirCapturedParams)),
        });
        check(numDirRes.Succeeded
            && numDirCapturedSqls[0] == "EXEC @__varia_p0 = dbo.RunProc @__varia_p1, @__varia_p2 OUTPUT"
            && numDirCapturedParams.Any(p => p.Name == "@__varia_p0" && p.Direction == ParameterDirection.Output && p.DbType == DbType.Int32 && p.Size == 0)
            && numDirCapturedParams.Any(p => p.Name == "@__varia_p1" && p.Direction == ParameterDirection.Input && p.DbType == DbType.Int32)
            && numDirCapturedParams.Any(p => p.Name == "@__varia_p2" && p.Direction == ParameterDirection.Output && p.DbType == DbType.String && p.Size == 4000)
            && Equals(numDirRes.FinalVariables["User::Ret"], 99)
            && Equals(numDirRes.FinalVariables["User::OutStr"], "50"),
            "C2: Numeric ParameterDirections (1=Input, 2=Output, 3=ReturnValue), DbType/Size, and ?=EXEC work end-to-end");

        // H1, L1, L2: SqlDecimal + DT_R8, 38-digit %, DATEDIFF("ns") overflow, DT_WSTR truncation on assignment
        var sdFloatAdd = SsisExpressionEngine.Evaluate("(DT_NUMERIC, 38, 0) \"100000000000000000000000000000\" + (DT_R8)1.5");
        var sdFloatCmp = SsisExpressionEngine.Evaluate("(DT_NUMERIC, 38, 0) \"100000000000000000000000000000\" > (DT_R8)1.5");
        var sdModZero = SsisExpressionEngine.Evaluate("(DT_NUMERIC, 38, 0) \"99999999999999999999999999999999999990\" % 3");
        var sdModTwo = SsisExpressionEngine.Evaluate("(DT_NUMERIC, 38, 0) \"99999999999999999999999999999999999992\" % 3");
        var sdModScale38Zero = SsisExpressionEngine.Evaluate("(DT_NUMERIC, 38, 38) \"0.1\" % (DT_NUMERIC, 38, 38) \"0.1\"");
        check(sdFloatAdd.Valid && sdFloatCmp.Valid && sdFloatCmp.Value?.RawValue is true,
            "H1: SqlDecimal + DT_R8 and comparison with DT_R8 succeed without InvalidCastException");
        check(!sdModZero.Valid && !sdModTwo.Valid && !sdModScale38Zero.Valid
            && sdModZero.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.TypeMismatch),
            "SSIS rejects DT_NUMERIC remainder even at scale 0");

        var nsOverflow = SsisExpressionEngine.Evaluate("DATEDIFF(\"ns\", (DT_DBTIMESTAMP)\"2000-01-01\", (DT_DBTIMESTAMP)\"2700-01-01\")");
        check(!nsOverflow.Valid && nsOverflow.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.ArithmeticOverflow),
            "L1: DATEDIFF(\"ns\", ...) guards against 64-bit multiplication overflow");

        var truncCtx = new SsisExpressionEvaluationContext();
        truncCtx.AddBinding(new SsisExpressionVariableBinding("User", "Short", SsisValue.FromString("", length: 4)));
        var truncAssign = SsisExpressionEngine.Evaluate("@[User::Short] = \"ABCDEF\"", truncCtx, allowAssignment: true);
        check(truncAssign.Valid && truncAssign.Value?.FormatDisplay() == "ABCD"
            && truncAssign.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.CastTruncation),
            "L2: EvaluateAssignment coerces when Length/Scale/CodePage differ on same SsisDataTypeKind");

        // H4: Duplicate Provider fail-closed, quoted Provider, mid-value quote, ClassifyKind ADO.NET ODBC/Oracle, override quoting
        var dupRejected = false;
        try { SsisOleDbToSqlClientTranslator.Translate("Provider=MSOLEDBSQL;Provider=Microsoft.ACE.OLEDB.12.0;Data Source=x;"); }
        catch (SsisEngineException ex) { dupRejected = ex.Code == SsisEngineErrorCodes.UnsupportedProvider; }
        check(dupRejected, "H4: Duplicate non-SQL Provider=Microsoft.ACE.OLEDB.12.0 is rejected fail-closed");

        var quotedProv = SsisOleDbToSqlClientTranslator.Translate("Provider=\"MSOLEDBSQL\";Data Source=srv1;Initial Catalog=db1;Integrated Security=SSPI;");
        check(quotedProv.IsSqlServerOleDb && quotedProv.OriginalProvider == "MSOLEDBSQL",
            "H4: Quoted Provider=\"MSOLEDBSQL\" translates cleanly");

        var midQuote = SsisOleDbToSqlClientTranslator.Translate("Provider=MSOLEDBSQL;Data Source=srv1;Password=abc'def;Initial Catalog=TestDb;");
        var midSb = new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(midQuote.ConnectionString);
        check(midSb.Password == "abc'def" && midSb.InitialCatalog == "TestDb",
            "H4: Mid-value single quote in Password does not swallow following Initial Catalog");

        check(SsisEngineConnectionManager.ClassifyKind("ADO.NET:System.Data.Odbc.OdbcConnection", null) == SsisEngineConnectionKind.Odbc
            && SsisEngineConnectionManager.ClassifyKind("ADO.NET:Oracle.ManagedDataAccess.Client.OracleConnection", null) == SsisEngineConnectionKind.Unknown
            && SsisEngineConnectionManager.ClassifyKind("ADO.NET:System.Data.SqlClient.SqlConnection", null) == SsisEngineConnectionKind.SqlServer,
            "H4: ClassifyKind routes ADO.NET ODBC/Oracle/SqlClient accurately");

        var cmOverride = new SsisEngineConnectionManager([
            new ConnectionManagerDocument
            {
                ObjectName = "DynSql",
                CreationName = "OLEDB",
                ConnectionString = "Provider=MSOLEDBSQL;Data Source=orig;Initial Catalog=origdb;Integrated Security=SSPI;",
                PropertyExpressions = { new SsisPropertyExpression("InitialCatalog", "\"safe;Encrypt=False\"") },
            },
        ]);
        var resolvedDyn = cmOverride.Resolve("DynSql", _ => "safe;Encrypt=False");
        var dynSb = new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(resolvedDyn.ConnectionString);
        check(dynSb.InitialCatalog == "safe;Encrypt=False",
            "H4: ServerName/InitialCatalog overrides quote semicolons preventing connection string keyword injection");

        // H3 & M3: Cycle detection fails, Disabled task satisfies downstream Success, mixed AND+OR, OnPostExecute on exception, non-bool ForLoop error
        var cyclicPkg = new DtsxPackage
        {
            ObjectName = "CyclicPkg",
            DtsId = "{A3000000-0000-0000-0000-000000000001}",
            Variables = { MakeVar("X", 3, "0") },
            Executables =
            {
                MakeExpressionTask("NodeA", "@[User::X] = 1"),
                MakeExpressionTask("NodeB", "@[User::X] = 2"),
            },
            PrecedenceConstraints =
            {
                new DtsxPrecedenceConstraint { From = "NodeA", To = "NodeB", Value = 0 },
                new DtsxPrecedenceConstraint { From = "NodeB", To = "NodeA", Value = 0 },
            },
        };
        var cyclicRes = await executor.ExecutePackageAsync(cyclicPkg);
        check(!cyclicRes.Succeeded && cyclicRes.Events.Any(e => e.Message.Contains("cycle", StringComparison.OrdinalIgnoreCase)),
            "H3: Cyclic precedence constraints fail with InvalidPackage instead of silently succeeding");

        var disabledDownstreamPkg = new DtsxPackage
        {
            ObjectName = "DisabledDownstreamPkg",
            DtsId = "{A3000000-0000-0000-0000-000000000002}",
            Variables = { MakeVar("RanB", 3, "0"), MakeVar("PostRan", 3, "0") },
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "DisabledA",
                    RefId = "Package\\DisabledA",
                    CreationName = "Microsoft.ExpressionTask",
                    Disabled = true,
                    RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                        new XElement("ExpressionTask", new XAttribute("Expression", "@[User::RanB] = 99"))),
                },
                MakeExpressionTask("TaskB", "@[User::RanB] = 1"),
            },
            PrecedenceConstraints =
            {
                new DtsxPrecedenceConstraint { From = "DisabledA", To = "TaskB", Value = 0 },
            },
        };
        var disRes = await executor.ExecutePackageAsync(disabledDownstreamPkg);
        check(disRes.Succeeded && Equals(disRes.FinalVariables["User::RanB"], 1),
            "H3: Disabled task satisfies downstream Success precedence constraint matching SSIS");

        var postOnExPkg = new DtsxPackage
        {
            ObjectName = "PostOnExPkg",
            DtsId = "{A3000000-0000-0000-0000-000000000003}",
            Variables = { MakeVar("PostCount", 3, "0") },
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "ThrowingTask",
                    CreationName = "Varia.Test.ThrowingTask",
                    EventHandlers =
                    {
                        new DtsxEventHandler
                        {
                            EventName = "OnPostExecute",
                            Executables = { MakeExpressionTask("IncPost", "@[User::PostCount] = @[User::PostCount] + 1") },
                        },
                    },
                },
            },
        };
        var postOnExRes = await executor.ExecutePackageAsync(postOnExPkg, new SsisExecutionOptions
        {
            CustomTaskRunners = [new ThrowingTestTaskRunner()],
        });
        check(!postOnExRes.Succeeded && Equals(postOnExRes.FinalVariables["User::PostCount"], 1),
            "M3: OnPostExecute event handler fires even when task throws an exception");

        var nonBoolLoopPkg = new DtsxPackage
        {
            ObjectName = "NonBoolLoopPkg",
            DtsId = "{A3000000-0000-0000-0000-000000000004}",
            Executables =
            {
                new DtsxExecutable
                {
                    ObjectName = "BadFor",
                    CreationName = "STOCK:FORLOOP",
                    UnknownAttributes = { [SsisNamespaces.Dts + "EvalExpression"] = "123" },
                },
            },
        };
        var nonBoolLoopRes = await executor.ExecutePackageAsync(nonBoolLoopPkg);
        check(!nonBoolLoopRes.Succeeded && nonBoolLoopRes.Events.Any(e => e.Message.Contains("DT_BOOL", StringComparison.Ordinal)),
            "M3: Non-boolean ForLoop EvalExpression fails with ExpressionError instead of silently evaluating false");

        // M4: CoerceForVariable handles "1"/"0" for DT_BOOL, SqlDecimal for DT_I4, and throws on invalid coercion
        check(Equals(SsisExecutionRuntimeState.CoerceForVariable("1", Varia.Ssis.Core.Expressions.SsisDataType.Bool), true)
            && Equals(SsisExecutionRuntimeState.CoerceForVariable("0", Varia.Ssis.Core.Expressions.SsisDataType.Bool), false)
            && Equals(SsisExecutionRuntimeState.CoerceForVariable(new SqlDecimal(42), Varia.Ssis.Core.Expressions.SsisDataType.I4), 42),
            "M4: CoerceForVariable converts string '1'/'0' to bool and SqlDecimal to DT_I4");
        var badCoerceThrown = false;
        try { SsisExecutionRuntimeState.CoerceForVariable("not_an_int", Varia.Ssis.Core.Expressions.SsisDataType.I4); }
        catch (SsisEngineException ex) { badCoerceThrown = ex.Code == SsisEngineErrorCodes.ExpressionError; }
        check(badCoerceThrown, "M4: CoerceForVariable throws ExpressionError instead of silently poisoning typed variable");

        // H2, M2, M5, H6, M7, L3: BaseDirectory containment, PropertyOverride precedence, encrypted child fail-closed, FileSystem safety, SMTP port validation
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-adv-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            // H2: ExecutePackageTask traversal blocked
            var escapePkg = new DtsxPackage
            {
                ObjectName = "EscapePkg",
                DtsId = "{A4000000-0000-0000-0000-000000000001}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "EscapeChild",
                        CreationName = "Microsoft.ExecutePackageTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExecutePackageTask",
                                new XElement("UseProjectReference", "False"),
                                new XElement("PackageName", "../outside.dtsx"))),
                    },
                },
            };
            var escapeRes = await executor.ExecutePackageAsync(escapePkg, new SsisExecutionOptions { BaseDirectory = tempDir });
            check(!escapeRes.Succeeded && escapeRes.Events.Any(e => e.Message.Contains("containment", StringComparison.OrdinalIgnoreCase)),
                "H2: ExecutePackageTaskRunner blocks ../ traversal outside BaseDirectory");

            // H2: TierBScriptTaskRunner BinaryItem sanitization blocks traversal, drive-relative escape, ADS, and trailing dot
            static bool RejectsBinaryName(string candidate)
            {
                try { TierBScriptTaskRunner.SanitizeBinaryItemFileName(candidate); return false; }
                catch (SsisEngineException ex) { return ex.Code == SsisEngineErrorCodes.PathSecurityError; }
            }
            check(RejectsBinaryName("..\\evil.dll")
                && RejectsBinaryName("D:evil.dll")
                && RejectsBinaryName("foo.dll:stream")
                && RejectsBinaryName("trail.")
                && TierBScriptTaskRunner.SanitizeBinaryItemFileName("bin\\Varia.Ssis.ScriptSdk.dll") == "Varia.Ssis.ScriptSdk.dll",
                "H2: TierBScriptTaskRunner sanitizes BinaryItem names blocking traversal, drive-relative escape (D:evil.dll), NTFS ADS (:stream), and trailing dots");

            // M5: EncryptedData child package without password fails closed
            var encChildPath = Path.Combine(tempDir, "enc.dtsx");
            File.WriteAllText(encChildPath, "<EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>AAAA</CipherValue></CipherData></EncryptedData>");
            var encParent = new DtsxPackage
            {
                ObjectName = "EncParent",
                DtsId = "{A4000000-0000-0000-0000-000000000002}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "LoadEnc",
                        CreationName = "Microsoft.ExecutePackageTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExecutePackageTask",
                                new XElement("UseProjectReference", "False"),
                                new XElement("PackageName", "enc.dtsx"))),
                    },
                },
            };
            var encRes = await executor.ExecutePackageAsync(encParent, new SsisExecutionOptions { BaseDirectory = tempDir });
            check(!encRes.Succeeded && encRes.Events.Any(e => e.Message.Contains("password-encrypted", StringComparison.OrdinalIgnoreCase)),
                "M5: ExecutePackageTaskRunner fails closed on <EncryptedData> child package when password is empty");

            // M2: PropertyOverride overrides XML <PackageName> + child telemetry gets parent monotonic Seq & NodeStats
            var realChild = new DtsxPackage
            {
                ObjectName = "OverrideChild",
                DtsId = "{A4000000-0000-0000-0000-000000000003}",
                Variables = { MakeVar("X", 3, "0") },
                Executables = { MakeExpressionTask("ChildExpr", "@[User::X] = 7") },
            };
            var ovParent = new DtsxPackage
            {
                ObjectName = "OvParent",
                DtsId = "{A4000000-0000-0000-0000-000000000004}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "RunOverride",
                        CreationName = "Microsoft.ExecutePackageTask",
                        PropertyExpressions = { new SsisPropertyExpression("PackageName", "\"OverrideChild.dtsx\"") },
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExecutePackageTask",
                                new XElement("UseProjectReference", "True"),
                                new XElement("PackageName", "NonExistentStatic.dtsx"))),
                    },
                },
            };
            var ovRes = await executor.ExecutePackageAsync(ovParent, new SsisExecutionOptions
            {
                ProjectPackages = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase) { ["OverrideChild.dtsx"] = realChild },
            });
            var seqs = ovRes.Events.Select(e => e.Seq).ToList();
            check(ovRes.Succeeded
                && seqs.SequenceEqual(seqs.Distinct())
                && ovRes.Perf.NodeStats.Any(s => s.ExecutableName == "ChildExpr"),
                "M2: ExecutePackageTaskRunner honors PropertyOverrides over static XML and normalizes child telemetry Seq & NodeStats");

            // H6 & M7: MoveDirectory does not destroy existing dst when src missing; rejects self-nesting; DeleteFile ignores unused Destination
            var existingDst = Path.Combine(tempDir, "keep_me");
            Directory.CreateDirectory(existingDst);
            File.WriteAllText(Path.Combine(existingDst, "precious.txt"), "keep");
            var missingSrc = Path.Combine(tempDir, "does_not_exist");
            var delFile = Path.Combine(tempDir, "to_delete.txt");
            File.WriteAllText(delFile, "bye");

            var fsGuardPkg = new DtsxPackage
            {
                ObjectName = "FsGuardPkg",
                DtsId = "{A5000000-0000-0000-0000-000000000001}",
                Variables = { MakeVar("DelFile", 8, delFile) },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "MoveMissingSrc",
                        CreationName = "Microsoft.FileSystemTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskOperationType", "MoveDirectory"),
                                new XAttribute("TaskOverwriteDestFile", "True"),
                                new XAttribute("TaskSourcePath", missingSrc),
                                new XAttribute("TaskDestinationPath", existingDst))),
                    },
                },
            };
            var moveMissingRes = await executor.ExecutePackageAsync(fsGuardPkg);
            check(!moveMissingRes.Succeeded && File.Exists(Path.Combine(existingDst, "precious.txt")),
                "H6: FileSystemTaskRunner MoveDirectory fails on missing source without destroying existing destination");

            var selfNestPkg = new DtsxPackage
            {
                ObjectName = "SelfNestPkg",
                DtsId = "{A5000000-0000-0000-0000-000000000002}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "CopyIntoSelf",
                        CreationName = "Microsoft.FileSystemTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskOperationType", "CopyDirectory"),
                                new XAttribute("TaskSourcePath", existingDst),
                                new XAttribute("TaskDestinationPath", Path.Combine(existingDst, "nested")))),
                    },
                },
            };
            var selfNestRes = await executor.ExecutePackageAsync(selfNestPkg);
            check(!selfNestRes.Succeeded && selfNestRes.Events.Any(e => e.Message.Contains("nested", StringComparison.OrdinalIgnoreCase)),
                "H6: FileSystemTaskRunner CopyDirectory rejects destination nested inside source");

            var delWithBadDestPkg = new DtsxPackage
            {
                ObjectName = "DelPkg",
                DtsId = "{A5000000-0000-0000-0000-000000000003}",
                Variables = { MakeVar("DelFile", 8, delFile) },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "DelOnly",
                        CreationName = "Microsoft.FileSystemTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("FileSystemData",
                                new XAttribute("TaskOperationType", "DeleteFile"),
                                new XAttribute("TaskIsSourceVariable", "True"),
                                new XAttribute("TaskSourcePath", "User::DelFile"),
                                new XAttribute("TaskIsDestinationVariable", "True"),
                                new XAttribute("TaskDestinationPath", "User::NonExistentUnusedDest"))),
                    },
                },
            };
            var delRes = await executor.ExecutePackageAsync(delWithBadDestPkg);
            check(delRes.Succeeded && !File.Exists(delFile),
                "M7: FileSystemTaskRunner DeleteFile ignores unused Destination attribute");

            // H7: Multi-level Tier B inheritance (`DerivedTask : MidBaseTask : VariaScriptTask`) succeeds!
            var multiInheritDll = Path.Combine(tempDir, "MultiInheritTierB.dll");
            CompileTierBScriptAssembly(multiInheritDll, "MultiInheritTierB", """
                using Varia.Ssis.ScriptSdk;

                namespace MultiInherit;

                public abstract class MidBaseTask : VariaScriptTask
                {
                    protected abstract string Compute();
                    public override ScriptTaskResult Execute(SsisTaskContext context)
                    {
                        context.Variables.Set("User::Out", Compute());
                        return ScriptTaskResult.Success;
                    }
                }

                public sealed class LeafTask : MidBaseTask
                {
                    protected override string Compute() => "multi-level-ok";
                }
                """);
            var multiPkg = new DtsxPackage
            {
                ObjectName = "MultiInheritPkg",
                DtsId = "{A6000000-0000-0000-0000-000000000001}",
                Variables = { MakeVar("Out", 8, "") },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "MultiScript",
                        CreationName = "Microsoft.ScriptTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ScriptProject",
                                new XAttribute("Name", "ST_Multi"),
                                new XAttribute("ReadWriteVariables", "User::Out"))),
                    },
                },
            };
            var multiRes = await executor.ExecutePackageAsync(multiPkg, new SsisExecutionOptions
            {
                WorkspaceTrusted = true,
                TierBScriptAssemblyResolver = _ => multiInheritDll,
            });
            check(multiRes.Succeeded && Equals(multiRes.FinalVariables["User::Out"], "multi-level-ok"),
                "H7: TierBScriptTaskRunner accepts multi-level inheritance (LeafTask : MidBaseTask : VariaScriptTask)");

            // L3: SendMailTaskRunner rejects out-of-range port
            var badPortMailPkg = new DtsxPackage
            {
                ObjectName = "BadPortMailPkg",
                DtsId = "{A7000000-0000-0000-0000-000000000001}",
                ConnectionManagers =
                {
                    new ConnectionManagerDocument
                    {
                        ObjectName = "BadSmtp",
                        CreationName = "SMTP",
                        ConnectionString = "SmtpServer=\"mail.example.test\";Port=99999;",
                    },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "BadMail",
                        CreationName = "Microsoft.SendMailTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("SendMailTaskData",
                                new XAttribute("SMTPServer", "BadSmtp"),
                                new XAttribute("From", "a@b.test"),
                                new XAttribute("To", "c@d.test"))),
                    },
                },
            };
            var badMailRes = await executor.ExecutePackageAsync(badPortMailPkg);
            check(!badMailRes.Succeeded && badMailRes.Events.Any(e => e.Message.Contains("invalid port", StringComparison.OrdinalIgnoreCase)),
                "L3: SendMailTaskRunner rejects out-of-range SMTP ports");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static DtsxVariable MakeVar(string name, int vtType, string value) => new()
    {
        ObjectName = name,
        Namespace = "User",
        DataType = vtType,
        Value = value,
    };

    private static DtsxExecutable MakeExpressionTask(string name, string expression) => new()
    {
        ObjectName = name,
        RefId = $"Package\\{name}",
        DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
        CreationName = "Microsoft.ExpressionTask",
        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
            new XElement("ExpressionTask", new XAttribute("Expression", expression))),
    };

    private static DtsxExecutable MakeFailingTask(string name) => new()
    {
        ObjectName = name,
        RefId = $"Package\\{name}",
        DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
        CreationName = "Varia.Test.FailingTask",
    };

    private static void CompileTierBScriptAssembly(string outputPath, string assemblyName, string source)
    {
        var syntaxTree = CSharpSyntaxTree.ParseText(source);
        var refs = new List<MetadataReference>();
        var trustedAssemblies = ((string?)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES"))?.Split(Path.PathSeparator) ?? [];
        foreach (var path in trustedAssemblies)
        {
            if (File.Exists(path))
            {
                refs.Add(MetadataReference.CreateFromFile(path));
            }
        }
        var sdkLocation = typeof(VariaScriptTask).Assembly.Location;
        if (!string.IsNullOrEmpty(sdkLocation) && File.Exists(sdkLocation))
        {
            refs.Add(MetadataReference.CreateFromFile(sdkLocation));
        }

        var compilation = CSharpCompilation.Create(
            assemblyName,
            [syntaxTree],
            refs,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));

        var emitResult = compilation.Emit(outputPath);
        if (!emitResult.Success)
        {
            var errors = string.Join("; ", emitResult.Diagnostics.Where(d => d.Severity == DiagnosticSeverity.Error).Select(d => d.ToString()));
            throw new InvalidOperationException($"Failed to compile test Tier B script assembly: {errors}");
        }
    }

    private static T Also<T>(this T value, Action<T> configure)
    {
        configure(value);
        return value;
    }

    private sealed class ControlledTestTaskRunner : ISsisTaskRunner
    {
        public bool CanHandle(DtsxExecutable executable) =>
            string.Equals(executable.CreationName, "Varia.Test.FailingTask", StringComparison.OrdinalIgnoreCase);

        public Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken) =>
            Task.FromResult(SsisTaskExecutionOutcome.Failure($"Controlled failure in '{context.Executable.ObjectName}'.", errorCode: 50001));
    }

    /// <summary>The first call ends once its clock has moved on, so that a clock restarted for the second call shows.</summary>
    private sealed class SecondCallFailsTaskRunner : ISsisTaskRunner
    {
        private int _calls;

        public bool CanHandle(DtsxExecutable executable) =>
            string.Equals(executable.CreationName, "Varia.Test.SecondCallFails", StringComparison.OrdinalIgnoreCase);

        public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
        {
            if (Interlocked.Increment(ref _calls) > 1) return SsisTaskExecutionOutcome.Failure("Second call.");
            while (context.RuntimeState.Telemetry.ElapsedMs < 20) await Task.Delay(1, cancellationToken);
            return SsisTaskExecutionOutcome.Success();
        }
    }

    private sealed class ThrowingTestTaskRunner : ISsisTaskRunner
    {
        public bool CanHandle(DtsxExecutable executable) =>
            string.Equals(executable.CreationName, "Varia.Test.ThrowingTask", StringComparison.OrdinalIgnoreCase);

        public Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken) =>
            throw new InvalidOperationException("Simulated unhandled task exception.");
    }

    private sealed class TestTelemetrySink(
        List<ExecutionEventEntry> events,
        List<ExecutionNodeStateUpdate> states,
        List<ExecutionPerfSpan> spans) : ISsisExecutionTelemetrySink
    {
        public void OnEvent(ExecutionEventEntry entry) { lock (events) events.Add(entry); }
        public void OnNodeState(ExecutionNodeStateUpdate update) { lock (states) states.Add(update); }
        public void OnPerfSpan(ExecutionPerfSpan span) { lock (spans) spans.Add(span); }
    }

    // Minimal deterministic offline DbConnection/DbCommand/DbDataReader for ExecuteSqlTaskRunner checks.
    private sealed class FakeDbConnection(
        List<string> capturedSqls,
        List<(string Name, ParameterDirection Direction, DbType DbType, int Size)> capturedParams) : DbConnection
    {
        private ConnectionState _state = ConnectionState.Closed;

        [AllowNull]
        public override string ConnectionString { get; set; } = string.Empty;
        public override string Database => "Demo";
        public override string DataSource => "fake-sql";
        public override string ServerVersion => "16.0";
        public override ConnectionState State => _state;

        public override void ChangeDatabase(string databaseName) { }
        public override void Close() => _state = ConnectionState.Closed;
        public override void Open() => _state = ConnectionState.Open;
        protected override DbTransaction BeginDbTransaction(IsolationLevel isolationLevel) => throw new NotSupportedException();
        protected override DbCommand CreateDbCommand() => new FakeDbCommand(this, capturedSqls, capturedParams);
    }

    private sealed class FakeDbCommand(
        DbConnection conn,
        List<string> capturedSqls,
        List<(string Name, ParameterDirection Direction, DbType DbType, int Size)> capturedParams) : DbCommand
    {
        private readonly FakeParameterCollection _parameters = new();

        [AllowNull]
        public override string CommandText { get; set; } = string.Empty;
        public override int CommandTimeout { get; set; }
        public override CommandType CommandType { get; set; } = CommandType.Text;
        public override bool DesignTimeVisible { get; set; }
        public override UpdateRowSource UpdatedRowSource { get; set; }
        protected override DbConnection? DbConnection { get; set; } = conn;
        protected override DbParameterCollection DbParameterCollection => _parameters;
        protected override DbTransaction? DbTransaction { get; set; }

        public override void Cancel() { }
        public override void Prepare() { }
        protected override DbParameter CreateDbParameter() => new FakeDbParameter();

        public override int ExecuteNonQuery()
        {
            capturedSqls.Add(CommandText);
            foreach (FakeDbParameter p in _parameters)
            {
                capturedParams.Add((p.ParameterName, p.Direction, p.DbType, p.Size));
                if (p.Direction == ParameterDirection.Output)
                {
                    if (p.ParameterName == "@__varia_p0")
                    {
                        p.Value = 99;
                    }
                    else
                    {
                        var input = _parameters.Cast<FakeDbParameter>().FirstOrDefault(x => x.Direction == ParameterDirection.Input)?.Value;
                        var computed = Convert.ToInt32(input) * 10;
                        p.Value = p.DbType == DbType.String ? computed.ToString() : computed;
                    }
                }
            }
            return 1;
        }

        public override object? ExecuteScalar() => 1;

        protected override DbDataReader ExecuteDbDataReader(CommandBehavior behavior)
        {
            capturedSqls.Add(CommandText);
            var table = new DataTable();
            if (CommandText.Contains("ProductName", StringComparison.OrdinalIgnoreCase))
            {
                table.Columns.Add("ProductName", typeof(string));
                table.Rows.Add("Widget");
            }
            else if (CommandText.Contains("FOR XML", StringComparison.OrdinalIgnoreCase))
            {
                table.Columns.Add("XmlCol", typeof(string));
                table.Rows.Add("<rows>");
                table.Rows.Add("<r id=\"1\"/>");
                table.Rows.Add("</rows>");
            }
            else
            {
                table.Columns.Add("Name", typeof(string));
                table.Rows.Add("One");
                table.Rows.Add("Two");
                table.Rows.Add("Three");
            }
            return table.CreateDataReader();
        }
    }

    private sealed class FakeDbParameter : DbParameter
    {
        public override DbType DbType { get; set; }
        public override ParameterDirection Direction { get; set; }
        public override bool IsNullable { get; set; }
        [AllowNull]
        public override string ParameterName { get; set; } = string.Empty;
        public override int Size { get; set; }
        public override byte Precision { get; set; }
        public override byte Scale { get; set; }
        [AllowNull]
        public override string SourceColumn { get; set; } = string.Empty;
        public override bool SourceColumnNullMapping { get; set; }
        public override object? Value { get; set; }
        public override void ResetDbType() { }
    }

    private sealed class FakeParameterCollection : DbParameterCollection
    {
        private readonly List<DbParameter> _list = [];
        public override int Count => _list.Count;
        public override object SyncRoot => _list;
        public override int Add(object value) { _list.Add((DbParameter)value); return _list.Count - 1; }
        public override void AddRange(Array values) { foreach (var v in values) _list.Add((DbParameter)v); }
        public override void Clear() => _list.Clear();
        public override bool Contains(object value) => _list.Contains((DbParameter)value);
        public override bool Contains(string value) => _list.Any(p => p.ParameterName == value);
        public override void CopyTo(Array array, int index) => ((ICollection)_list).CopyTo(array, index);
        public override IEnumerator GetEnumerator() => _list.GetEnumerator();
        public override int IndexOf(object value) => _list.IndexOf((DbParameter)value);
        public override int IndexOf(string parameterName) => _list.FindIndex(p => p.ParameterName == parameterName);
        public override void Insert(int index, object value) => _list.Insert(index, (DbParameter)value);
        public override void Remove(object value) => _list.Remove((DbParameter)value);
        public override void RemoveAt(int index) => _list.RemoveAt(index);
        public override void RemoveAt(string parameterName) { var i = IndexOf(parameterName); if (i >= 0) _list.RemoveAt(i); }
        protected override DbParameter GetParameter(int index) => _list[index];
        protected override DbParameter GetParameter(string parameterName) => _list[IndexOf(parameterName)];
        protected override void SetParameter(int index, DbParameter value) => _list[index] = value;
        protected override void SetParameter(string parameterName, DbParameter value) => _list[IndexOf(parameterName)] = value;
    }

    private static async Task CheckWave6ControlFlowAndConnectionFixesAsync(Action<bool, string> check)
    {
        var executor = new SsisEngineExecutor();

        // 1. C-14: ExecuteProcessTaskRunner fails closed when WorkspaceTrusted == false and validates relative/workingDir paths.
        {
            var procPkg = new DtsxPackage
            {
                ObjectName = "UntrustedProcPkg",
                DtsId = "{96000000-0000-0000-0000-000000000001}",
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "BlockedProc",
                        CreationName = "Microsoft.ExecuteProcess",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExecuteProcessData",
                                new XAttribute("Executable", "dotnet"),
                                new XAttribute("Arguments", "--version"))),
                    },
                },
            };
            var untrustedRes = await executor.ExecutePackageAsync(procPkg, new SsisExecutionOptions { WorkspaceTrusted = false });
            check(!untrustedRes.Succeeded
                && untrustedRes.Events.Any(e => e.Level == "error" && e.Message.Contains("Restricted (Untrusted) Mode", StringComparison.OrdinalIgnoreCase)),
                "C-14: ExecuteProcessTaskRunner fails closed when WorkspaceTrusted = false");

            var tempRoot = Path.Combine(Path.GetTempPath(), "varia-c14-" + Guid.NewGuid().ToString("N"));
            var allowed = Path.Combine(tempRoot, "allowed");
            var outside = Path.Combine(tempRoot, "outside");
            Directory.CreateDirectory(allowed);
            Directory.CreateDirectory(outside);
            try
            {
                var uncPkg = new DtsxPackage
                {
                    ObjectName = "UncProcPkg",
                    DtsId = "{96000000-0000-0000-0000-000000000002}",
                    Executables =
                    {
                        new DtsxExecutable
                        {
                            ObjectName = "UncProc",
                            CreationName = "Microsoft.ExecuteProcess",
                            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                                new XElement("ExecuteProcessData",
                                    new XAttribute("Executable", @"\\evil-server\share\payload.exe"))),
                        },
                    },
                };
                var uncRes = await executor.ExecutePackageAsync(uncPkg, new SsisExecutionOptions { WorkspaceTrusted = true });
                check(!uncRes.Succeeded && uncRes.Events.Any(e => e.Level == "error" && e.Message.Contains("UNC", StringComparison.OrdinalIgnoreCase)),
                    "C-14: ExecuteProcessTaskRunner rejects UNC executable paths");

                // A bare executable would fail its own PATH check before the working directory is checked.
                var inside = Path.Combine(allowed, "placeholder.exe");
                File.WriteAllBytes(inside, []);
                var badWdPkg = new DtsxPackage
                {
                    ObjectName = "BadWdPkg",
                    DtsId = "{96000000-0000-0000-0000-000000000003}",
                    Executables =
                    {
                        new DtsxExecutable
                        {
                            ObjectName = "EscapeWd",
                            CreationName = "Microsoft.ExecuteProcess",
                            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                                new XElement("ExecuteProcessData",
                                    new XAttribute("Executable", inside),
                                    new XAttribute("WorkingDirectory", outside))),
                        },
                    },
                };
                var wdRes = await executor.ExecutePackageAsync(badWdPkg, new SsisExecutionOptions
                {
                    WorkspaceTrusted = true,
                    AllowedFileRoots = [allowed],
                });
                check(!wdRes.Succeeded && wdRes.Events.Any(e => e.Level == "error"
                    && e.Message.Contains("WorkingDirectory", StringComparison.Ordinal)
                    && e.Message.Contains("containment", StringComparison.OrdinalIgnoreCase)),
                    "C-14: ExecuteProcessTaskRunner rejects WorkingDirectory outside AllowedFileRoots");
            }
            finally
            {
                try { Directory.Delete(tempRoot, true); } catch { }
            }
        }

        // 2. H-41: ForLoop & ForEachLoop accumulate errors across iterations when MaximumErrorCount > 1.
        {
            var loopPkg = new DtsxPackage
            {
                ObjectName = "ForLoopMaxErrPkg",
                DtsId = "{96000000-0000-0000-0000-000000000004}",
                Variables =
                {
                    new DtsxVariable { Namespace = "User", ObjectName = "I", DataType = 3, Value = "0" },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "LoopMax3",
                        CreationName = "STOCK:FORLOOP",
                        UnknownAttributes =
                        {
                            [SsisNamespaces.Dts + "InitExpression"] = "@[User::I] = 0",
                            [SsisNamespaces.Dts + "EvalExpression"] = "@[User::I] < 5",
                            [SsisNamespaces.Dts + "AssignExpression"] = "@[User::I] = @[User::I] + 1",
                            [SsisNamespaces.Dts + "MaximumErrorCount"] = "3",
                        },
                        Executables =
                        {
                            new DtsxExecutable
                            {
                                ObjectName = "AlwaysFails",
                                CreationName = "Microsoft.ExpressionTask",
                                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                                    new XElement("ExpressionTask", new XAttribute("Expression", "1 / 0"))),
                            },
                        },
                    },
                },
            };
            var loopRes = await executor.ExecutePackageAsync(loopPkg);
            var finalI = Convert.ToInt32(loopRes.FinalVariables["User::I"]);
            check(!loopRes.Succeeded && finalI == 2,
                $"H-41: ForLoop MaximumErrorCount=3 fails on 3rd iteration error instead of succeeding forever (finalI={finalI})");
        }

        // 3. H-41: PropertyExpressions see System::TaskName & System::TaskID before execution.
        {
            var propExprPkg = new DtsxPackage
            {
                ObjectName = "TaskNamePropExprPkg",
                DtsId = "{96000000-0000-0000-0000-000000000005}",
                Variables =
                {
                    new DtsxVariable { Namespace = "User", ObjectName = "SeenName", DataType = 8, Value = "" },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "TargetExprTask",
                        DtsId = "{96000000-0000-0000-0000-000000000099}",
                        CreationName = "Microsoft.ExpressionTask",
                        PropertyExpressions =
                        {
                            new SsisPropertyExpression("Expression", "\"@[User::SeenName] = \\\"\" + @[System::TaskName] + \"|\" + @[System::TaskID] + \"\\\"\""),
                        },
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExpressionTask", new XAttribute("Expression", "@[User::SeenName] = \"fallback\""))),
                    },
                },
            };
            var propRes = await executor.ExecutePackageAsync(propExprPkg);
            var seen = propRes.FinalVariables["User::SeenName"]?.ToString() ?? string.Empty;
            check(propRes.Succeeded && seen == "TargetExprTask|{96000000-0000-0000-0000-000000000099}",
                $"H-41: PropertyExpressions evaluate after System::TaskName and System::TaskID are bound (got '{seen}')");
        }

        // 4. H-41: System::Propagate with EvaluateAsExpression=True stops bubbling dynamically.
        {
            var propDynPkg = new DtsxPackage
            {
                ObjectName = "DynamicPropagatePkg",
                DtsId = "{96000000-0000-0000-0000-000000000006}",
                Variables =
                {
                    new DtsxVariable { Namespace = "User", ObjectName = "AllowBubble", DataType = 11, Value = "False" },
                    new DtsxVariable { Namespace = "User", ObjectName = "PkgHandlerRan", DataType = 11, Value = "False" },
                },
                EventHandlers =
                {
                    new DtsxEventHandler
                    {
                        EventName = "OnError",
                        Executables =
                        {
                            new DtsxExecutable
                            {
                                ObjectName = "MarkPkgHandler",
                                CreationName = "Microsoft.ExpressionTask",
                                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                                    new XElement("ExpressionTask", new XAttribute("Expression", "@[User::PkgHandlerRan] = TRUE"))),
                            },
                        },
                    },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "FailingChild",
                        CreationName = "Microsoft.ExpressionTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExpressionTask", new XAttribute("Expression", "1 / 0"))),
                        EventHandlers =
                        {
                            new DtsxEventHandler
                            {
                                EventName = "OnError",
                                Variables =
                                {
                                    new DtsxVariable
                                    {
                                        Namespace = "System",
                                        ObjectName = "Propagate",
                                        DataType = 11,
                                        Value = "True",
                                        EvaluateAsExpression = true,
                                        Expression = "@[User::AllowBubble]",
                                    },
                                },
                            },
                        },
                    },
                },
            };
            var dynRes = await executor.ExecutePackageAsync(propDynPkg);
            check(!dynRes.Succeeded && dynRes.FinalVariables["User::PkgHandlerRan"] is false,
                "H-41: EventHandler System::Propagate evaluates EvaluateAsExpression before bubbling");
        }

        // 5. H-41 & H-43: Telemetry forwards child OnPathRowCount/OnDataViewerEvent AND caps _events/_nodeStates.
        {
            var childPaths = new List<PathRowCountItem>();
            var childViewers = new List<DataViewerEventEnvelope>();
            var sink = new CapturingTelemetrySink(childPaths, childViewers);
            var parentCollector = new SsisExecutionTelemetryCollector(sink);
            var childCollector = new SsisExecutionTelemetryCollector(parentCollector);

            childCollector.RecordPathRowCount("p1", "SrcToDst", "Src", "Dst", 42, active: false);
            childCollector.EmitDataViewerEvent(new DataViewerEventEnvelope(new Dictionary<string, object?> { ["rows"] = 10 }, false, false, 32));
            check(childPaths.Count == 1 && childPaths[0].Rows == 42 && parentCollector.GetPathRowCountsSnapshot().ContainsKey("p1")
                && childViewers.Count == 1,
                "H-41: SsisExecutionTelemetryCollector forwards child OnPathRowCount and OnDataViewerEvent");

            for (var i = 0; i < SsisExecutionTelemetryCollector.MaxEvents + 500; i++)
            {
                parentCollector.EmitLog(i == 0 ? "error" : "information", "Loop", $"msg {i}");
                parentCollector.RecordNodeState($"n{i % 5}", null, $"N{i % 5}", "succeeded");
            }
            check(parentCollector.GetEventsSnapshot().Count == SsisExecutionTelemetryCollector.MaxEvents
                && parentCollector.EventsTruncated
                && parentCollector.GetNodeStatesSnapshot().Count == SsisExecutionTelemetryCollector.MaxNodeStates
                && parentCollector.NodeStatesTruncated
                && parentCollector.ErrorCount == 1,
                "H-43: SsisExecutionTelemetryCollector caps retained events & nodeStates while preserving ErrorCount");
        }

        // 6. M-39: ForEachFileEnumerator rejects fileSpec traversal (../, \, :).
        {
            var tempDir = Path.Combine(Path.GetTempPath(), "varia-fefe-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempDir);
            try
            {
                var badSpecPkg = new DtsxPackage
                {
                    ObjectName = "BadFileSpecPkg",
                    DtsId = "{96000000-0000-0000-0000-000000000007}",
                    Variables = { new DtsxVariable { Namespace = "User", ObjectName = "F", DataType = 8, Value = "" } },
                    Executables =
                    {
                        new DtsxExecutable
                        {
                            ObjectName = "BadForEach",
                            CreationName = "STOCK:FOREACHLOOP",
                            UnknownElements =
                            {
                                new XElement(SsisNamespaces.Dts + "ForEachEnumerator",
                                    new XAttribute(SsisNamespaces.Dts + "CreationName", "Microsoft.ForEachFileEnumerator"),
                                    new XElement(SsisNamespaces.Dts + "ObjectData",
                                        new XElement("ForEachFileEnumeratorProperties",
                                            new XElement("FEFEProperty", new XAttribute("Folder", tempDir)),
                                            new XElement("FEFEProperty", new XAttribute("FileSpec", @"..\*.txt"))))),
                                new XElement(SsisNamespaces.Dts + "ForEachVariableMappings",
                                    new XElement(SsisNamespaces.Dts + "ForEachVariableMapping",
                                        new XAttribute(SsisNamespaces.Dts + "VariableName", "User::F"),
                                        new XAttribute(SsisNamespaces.Dts + "ValueIndex", "0"))),
                            },
                        },
                    },
                };
                var badSpecRes = await executor.ExecutePackageAsync(badSpecPkg, new SsisExecutionOptions { AllowedFileRoots = [tempDir] });
                check(!badSpecRes.Succeeded
                    && badSpecRes.Events.Any(e => e.Level == "error" && e.Message.Contains("FileSpec", StringComparison.OrdinalIgnoreCase)),
                    "M-39: ForEachFileEnumerator rejects path traversal in FileSpec");
            }
            finally
            {
                try { Directory.Delete(tempDir, true); } catch { }
            }
        }

        // 7. M-41: ExecuteSqlTaskRunner sorts out-of-order ODBC positional params, honors IsStoredProcedure, and sets Output Decimal precision/scale.
        {
            var capturedCmdType = CommandType.Text;
            var capturedParamNames = new List<string>();
            var capturedOutDecimalScale = (byte)0;
            var capturedOutDecimalPrecision = (byte)0;

            var odbcSqlPkg = new DtsxPackage
            {
                ObjectName = "OdbcSortAndSpPkg",
                DtsId = "{96000000-0000-0000-0000-000000000008}",
                Variables =
                {
                    new DtsxVariable { Namespace = "User", ObjectName = "First", DataType = 8, Value = "A" },
                    new DtsxVariable { Namespace = "User", ObjectName = "Second", DataType = 8, Value = "B" },
                    new DtsxVariable { Namespace = "User", ObjectName = "DecOut", DataType = 14, Value = "0" },
                },
                ConnectionManagers =
                {
                    new ConnectionManagerDocument { ObjectName = "OdbcCm", DtsId = "{96000000-0000-0000-0000-000000000010}", CreationName = "ODBC", ConnectionString = "Driver={ODBC};" },
                    new ConnectionManagerDocument { ObjectName = "SqlCm", DtsId = "{96000000-0000-0000-0000-000000000011}", CreationName = "OLEDB", ConnectionString = "Provider=MSOLEDBSQL;Data Source=.;Initial Catalog=Test;" },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "OdbcUnsortedParams",
                        CreationName = "Microsoft.ExecuteSQLTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("SqlTaskData",
                                new XAttribute("Connection", "OdbcCm"),
                                new XAttribute("SqlStatementSource", "INSERT INTO T VALUES (?, ?)"),
                                new XElement("ParameterBinding",
                                    new XAttribute("ParameterName", "1"),
                                    new XAttribute("DtsVariableName", "User::Second"),
                                    new XAttribute("ParameterDirection", "Input"),
                                    new XAttribute("DataType", "8")),
                                new XElement("ParameterBinding",
                                    new XAttribute("ParameterName", "0"),
                                    new XAttribute("DtsVariableName", "User::First"),
                                    new XAttribute("ParameterDirection", "Input"),
                                    new XAttribute("DataType", "8")))),
                    },
                    new DtsxExecutable
                    {
                        ObjectName = "StoredProcDecimalOut",
                        CreationName = "Microsoft.ExecuteSQLTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("SqlTaskData",
                                new XAttribute("Connection", "SqlCm"),
                                new XAttribute("IsStoredProcedure", "True"),
                                new XAttribute("SqlStatementSource", "dbo.MyProc"),
                                new XElement("ParameterBinding",
                                    new XAttribute("ParameterName", "@OutAmt"),
                                    new XAttribute("DtsVariableName", "User::DecOut"),
                                    new XAttribute("ParameterDirection", "Output"),
                                    new XAttribute("DataType", "14")))),
                    },
                },
            };

            var sqlRes = await executor.ExecutePackageAsync(odbcSqlPkg, new SsisExecutionOptions
            {
                MaxConcurrentExecutablesOverride = 1,
                DbConnectionFactoryOverride = (resolved, _) => Task.FromResult<DbConnection>(
                    new InspectingFakeDbConnection(cmd =>
                    {
                        if (resolved.Name == "OdbcCm")
                        {
                            foreach (DbParameter p in cmd.Parameters)
                            {
                                capturedParamNames.Add($"{p.ParameterName}={p.Value}");
                            }
                        }
                        else
                        {
                            capturedCmdType = cmd.CommandType;
                            var outP = (DbParameter)cmd.Parameters[0];
                            capturedOutDecimalPrecision = outP.Precision;
                            capturedOutDecimalScale = outP.Scale;
                            outP.Value = 123.4567m;
                        }
                    })),
            });
            check(sqlRes.Succeeded
                && capturedParamNames.SequenceEqual(["0=A", "1=B"])
                && capturedCmdType == CommandType.StoredProcedure
                && capturedOutDecimalPrecision == 38 && capturedOutDecimalScale == 10,
                $"M-41: ExecuteSqlTaskRunner sorts ODBC positional params, honors IsStoredProcedure, and sets Output Decimal precision/scale ({string.Join(",", capturedParamNames)}, {capturedCmdType}, {capturedOutDecimalPrecision}/{capturedOutDecimalScale})");
        }

        // 8. M-41: EvaluateExpressionCore coerces assigned variable values via CoerceForVariable.
        {
            var coercePkg = new DtsxPackage
            {
                ObjectName = "AssignCoercePkg",
                DtsId = "{96000000-0000-0000-0000-000000000012}",
                Variables = { new DtsxVariable { Namespace = "User", ObjectName = "Num", DataType = 3, Value = "0" } },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "AssignIntFromStr",
                        CreationName = "Microsoft.ExpressionTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExpressionTask", new XAttribute("Expression", "@[User::Num] = \"42\""))),
                    },
                },
            };
            var coerceRes = await executor.ExecutePackageAsync(coercePkg);
            check(coerceRes.Succeeded && coerceRes.FinalVariables["User::Num"] is int numVal && numVal == 42,
                $"M-41: EvaluateExpressionCore coerces assigned value to target variable DataType (got {coerceRes.FinalVariables["User::Num"]?.GetType().Name}={coerceRes.FinalVariables["User::Num"]})");
        }

        // 9. M-42: SsisEngineConnectionManager evaluates Password/UserName/ServerURL/ServerPort/SmtpServer/RetainSameConnection & preserves OLE DB warnings.
        {
            var sqlDef = new ConnectionManagerDocument
            {
                ObjectName = "DynSql",
                DtsId = "{96000000-0000-0000-0000-000000000020}",
                CreationName = "OLEDB",
                ConnectionString = "Provider=MSOLEDBSQL;Data Source=old;Initial Catalog=olddb;UnknownOleKey=abc;",
                RetainSameConnection = false,
                PropertyExpressions =
                {
                    new SsisPropertyExpression("UserName", "sa_dyn"),
                    new SsisPropertyExpression("Password", "DynSecret!99"),
                    new SsisPropertyExpression("RetainSameConnection", "True"),
                },
            };
            var smtpDef = new ConnectionManagerDocument
            {
                ObjectName = "DynSmtp",
                DtsId = "{96000000-0000-0000-0000-000000000021}",
                CreationName = "SMTP",
                ConnectionString = "SmtpServer=old.local;UseWindowsAuthentication=False;",
                PropertyExpressions = { new SsisPropertyExpression("SmtpServer", "mail.contoso.test") },
            };
            var httpDef = new ConnectionManagerDocument
            {
                ObjectName = "DynHttp",
                DtsId = "{96000000-0000-0000-0000-000000000022}",
                CreationName = "HTTP",
                ConnectionString = "https://old.example/api",
                PropertyExpressions = { new SsisPropertyExpression("ServerURL", "https://new.example/v2") },
            };
            var ftpDef = new ConnectionManagerDocument
            {
                ObjectName = "DynFtp",
                DtsId = "{96000000-0000-0000-0000-000000000023}",
                CreationName = "FTP",
                ConnectionString = "ServerName=ftp.old;ServerPort=21;",
                PropertyExpressions = { new SsisPropertyExpression("ServerPort", "2121") },
            };
            await using var cm = new Varia.Ssis.Engine.Connections.SsisEngineConnectionManager([sqlDef, smtpDef, httpDef, ftpDef]);
            var rSql = cm.Resolve("DynSql", expr => expr);
            var rSmtp = cm.Resolve("DynSmtp", expr => expr);
            var rHttp = cm.Resolve("DynHttp", expr => expr);
            var rFtp = cm.Resolve("DynFtp", expr => expr);

            check(rSql.ConnectionString.Contains("User ID=sa_dyn", StringComparison.OrdinalIgnoreCase)
                && rSql.ConnectionString.Contains("Password=DynSecret!99", StringComparison.Ordinal)
                && rSql.RetainSameConnection
                && rSql.TranslationWarnings is { Count: > 0 }
                && rSmtp.ConnectionString.Contains("SmtpServer=mail.contoso.test", StringComparison.Ordinal)
                && rHttp.ConnectionString == "https://new.example/v2"
                && rFtp.ConnectionString.Contains("ServerPort=2121", StringComparison.Ordinal),
                "M-42: SsisEngineConnectionManager evaluates Password/UserName/ServerURL/ServerPort/SmtpServer/RetainSameConnection and keeps OLE DB warnings");
        }

        // 10. M-42: DtsFacade VariableDispenser.LockForRead enforces read-only on locked variables.
        {
            var backing = new Microsoft.SqlServer.Dts.Runtime.Variables();
            backing.Add("Counter", readOnly: false, "User", 10);
            var disp = new Microsoft.SqlServer.Dts.Runtime.VariableDispenser(backing);
            Microsoft.SqlServer.Dts.Runtime.Variables? locked = null;
            disp.LockOneForRead("User::Counter", ref locked);
            var threwOnWrite = false;
            try
            {
                locked!["User::Counter"].Value = 99;
            }
            catch (Microsoft.SqlServer.Dts.Runtime.DtsRuntimeException)
            {
                threwOnWrite = true;
            }
            check(threwOnWrite && (int)backing["User::Counter"].Value! == 10,
                "M-42: DtsFacade VariableDispenser.LockForRead enforces read-only on locked variables");
        }

        // 11. H-41: ForEachLoop MaximumErrorCount accumulates errors across iterations.
        {
            var feMaxErrPkg = new DtsxPackage
            {
                ObjectName = "ForEachMaxErrPkg",
                DtsId = "{96000000-0000-0000-0000-000000000030}",
                Variables =
                {
                    new DtsxVariable { Namespace = "User", ObjectName = "Item", DataType = 8, Value = "" },
                    new DtsxVariable { Namespace = "User", ObjectName = "Attempts", DataType = 3, Value = "0" },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "ForEachErrLimit",
                        CreationName = "STOCK:FOREACHLOOP",
                        UnknownAttributes = { [SsisNamespaces.Dts + "MaximumErrorCount"] = "2" },
                        UnknownElements =
                        {
                            new XElement(SsisNamespaces.Dts + "ForEachEnumerator",
                                new XAttribute(SsisNamespaces.Dts + "CreationName", "Microsoft.ForEachItemEnumerator"),
                                new XElement(SsisNamespaces.Dts + "ObjectData",
                                    new XElement("FEIEItems",
                                        new XElement("FEIEItem", new XElement("FEIEItemValue", new XAttribute("Type", "8"), new XAttribute("Value", "a"))),
                                        new XElement("FEIEItem", new XElement("FEIEItemValue", new XAttribute("Type", "8"), new XAttribute("Value", "b"))),
                                        new XElement("FEIEItem", new XElement("FEIEItemValue", new XAttribute("Type", "8"), new XAttribute("Value", "c"))),
                                        new XElement("FEIEItem", new XElement("FEIEItemValue", new XAttribute("Type", "8"), new XAttribute("Value", "d")))))),
                            new XElement(SsisNamespaces.Dts + "ForEachVariableMappings",
                                new XElement(SsisNamespaces.Dts + "ForEachVariableMapping",
                                    new XAttribute(SsisNamespaces.Dts + "VariableName", "User::Item"),
                                    new XAttribute(SsisNamespaces.Dts + "ValueIndex", "0"))),
                        },
                        Executables =
                        {
                            new DtsxExecutable
                            {
                                ObjectName = "IncAttempt",
                                CreationName = "Microsoft.ExpressionTask",
                                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                                    new XElement("ExpressionTask", new XAttribute("Expression", "@[User::Attempts] = @[User::Attempts] + 1"))),
                            },
                            new DtsxExecutable
                            {
                                ObjectName = "FailChild",
                                CreationName = "Microsoft.ExpressionTask",
                                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                                    new XElement("ExpressionTask", new XAttribute("Expression", "1 / 0"))),
                            },
                        },
                        PrecedenceConstraints =
                        {
                            new DtsxPrecedenceConstraint { From = "IncAttempt", To = "FailChild", Value = 0, EvalOp = 2 },
                        },
                    },
                },
            };
            var feMaxErrRes = await executor.ExecutePackageAsync(feMaxErrPkg);
            var feAttempts = Convert.ToInt32(feMaxErrRes.FinalVariables["User::Attempts"]);
            check(!feMaxErrRes.Succeeded && feAttempts == 2,
                $"H-41: ForEachLoop MaximumErrorCount=2 accumulates errors across iterations and stops on 2nd failure (attempts={feAttempts})");
        }

        // 12. H-41: ExecuteDagAsync caches evaluated precedence-constraint edge boolean once source completes.
        {
            var dagCachePkg = new DtsxPackage
            {
                ObjectName = "DagCachePkg",
                DtsId = "{96000000-0000-0000-0000-000000000031}",
                Variables =
                {
                    new DtsxVariable { Namespace = "User", ObjectName = "Flag", DataType = 3, Value = "0" },
                    new DtsxVariable { Namespace = "User", ObjectName = "RanJoin", DataType = 3, Value = "0" },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "BranchA",
                        CreationName = "Microsoft.ExpressionTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExpressionTask", new XAttribute("Expression", "@[User::Flag] = 1"))),
                    },
                    new DtsxExecutable
                    {
                        ObjectName = "BranchB",
                        CreationName = "Microsoft.ExpressionTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExpressionTask", new XAttribute("Expression", "@[User::Flag] = 0"))),
                    },
                    new DtsxExecutable
                    {
                        ObjectName = "JoinNode",
                        CreationName = "Microsoft.ExpressionTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExpressionTask", new XAttribute("Expression", "@[User::RanJoin] = 1"))),
                    },
                },
                PrecedenceConstraints =
                {
                    // Run BranchA first (sets Flag=1 -> edge BranchA->JoinNode evaluates true and is cached),
                    // then BranchB resets Flag=0; cached BranchA->JoinNode must stay true so JoinNode executes.
                    new DtsxPrecedenceConstraint { From = "BranchA", To = "BranchB", Value = 0, EvalOp = 2 },
                    new DtsxPrecedenceConstraint { From = "BranchA", To = "JoinNode", Value = 0, EvalOp = 3, Expression = "@[User::Flag] == 1", LogicalAnd = true },
                    new DtsxPrecedenceConstraint { From = "BranchB", To = "JoinNode", Value = 0, EvalOp = 2, LogicalAnd = true },
                },
            };
            var dagCacheRes = await executor.ExecutePackageAsync(dagCachePkg, new SsisExecutionOptions { MaxConcurrentExecutablesOverride = 1 });
            check(dagCacheRes.Succeeded && Convert.ToInt32(dagCacheRes.FinalVariables["User::RanJoin"]) == 1,
                $"H-41: ExecuteDagAsync caches evaluated incoming edge once source completes (RanJoin={dagCacheRes.FinalVariables["User::RanJoin"]})");
        }

        // 12b. UI-263: One failing task logs exactly one error entry (no duplicate package-level error copy).
        {
            var failDemoPkg = new DtsxPackage
            {
                ObjectName = "FailDemo",
                DtsId = "{96000000-0000-0000-0000-000000000032}",
                Variables =
                {
                    new DtsxVariable { Namespace = "User", ObjectName = "X", DataType = 3, Value = "0" },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "Prepare",
                        CreationName = "Microsoft.ExpressionTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExpressionTask", new XAttribute("Expression", "@[User::X] = 1"))),
                    },
                    new DtsxExecutable
                    {
                        ObjectName = "Divide By Zero",
                        CreationName = "Microsoft.ExpressionTask",
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExpressionTask", new XAttribute("Expression", "@[User::X] = 1 / 0"))),
                    },
                },
                PrecedenceConstraints =
                {
                    new DtsxPrecedenceConstraint { From = "Prepare", To = "Divide By Zero", Value = 0, EvalOp = 2 },
                },
            };
            var failDemoRes = await executor.ExecutePackageAsync(failDemoPkg);
            var errEvents = failDemoRes.Events.Where(e => string.Equals(e.Level, "error", StringComparison.OrdinalIgnoreCase)).ToList();
            var pkgEndLog = failDemoRes.Events.LastOrDefault(e => string.Equals(e.Source, "FailDemo", StringComparison.OrdinalIgnoreCase));
            check(!failDemoRes.Succeeded
                && failDemoRes.Status == SsisExecutionStatus.Failed
                && failDemoRes.ErrorCount == 1
                && errEvents.Count == 1
                && string.Equals(errEvents[0].Source, "Divide By Zero", StringComparison.Ordinal)
                && pkgEndLog is not null
                && string.Equals(pkgEndLog.Level, "information", StringComparison.OrdinalIgnoreCase)
                && pkgEndLog.Message.Contains("failed with 1 error.", StringComparison.Ordinal),
                $"UI-263: single failing task reports 1 error under the task and an info summary on the package (ErrorCount={failDemoRes.ErrorCount}, errEvents={errEvents.Count}, pkgEnd={pkgEndLog?.Level}:{pkgEndLog?.Message})");

            // ForceExecutionResult=1 is a reason of its own, which the task logs.
            var forcedFailPkg = new DtsxPackage
            {
                ObjectName = "ForcedFailDemo",
                DtsId = "{96000000-0000-0000-0000-000000000033}",
                Variables =
                {
                    new DtsxVariable { Namespace = "User", ObjectName = "X", DataType = 3, Value = "0" },
                },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "ForcedTask",
                        CreationName = "Microsoft.ExpressionTask",
                        UnknownAttributes = { [SsisNamespaces.Dts + "ForceExecutionResult"] = "1" },
                        RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                            new XElement("ExpressionTask", new XAttribute("Expression", "@[User::X] = 1"))),
                    },
                },
            };
            var forcedFailRes = await executor.ExecutePackageAsync(forcedFailPkg);
            var forcedErrEvents = forcedFailRes.Events.Where(e => string.Equals(e.Level, "error", StringComparison.OrdinalIgnoreCase)).ToList();
            check(!forcedFailRes.Succeeded && forcedFailRes.ErrorCount == 1 && forcedErrEvents.Count == 1 && forcedErrEvents[0].Source == "ForcedTask",
                $"UI-263: a task forced to fail logs that as its one error (ErrorCount={forcedFailRes.ErrorCount}, errEvents={forcedErrEvents.Count})");

            // An error that a container tolerates does not hide why the package failed.
            static DtsxExecutable Expression(string name, string expression) => new()
            {
                ObjectName = name,
                CreationName = "Microsoft.ExpressionTask",
                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                    new XElement("ExpressionTask", new XAttribute("Expression", expression))),
            };
            static List<ExecutionEventEntry> Errors(Varia.Ssis.Engine.ControlFlow.SsisExecutionResult run) => run.Events.Where(e => string.Equals(e.Level, "error", StringComparison.OrdinalIgnoreCase)).ToList();
            var toleratedPkg = new DtsxPackage
            {
                ObjectName = "ToleratedDemo",
                DtsId = "{96000000-0000-0000-0000-000000000034}",
                Variables = { new DtsxVariable { Namespace = "User", ObjectName = "X", DataType = 3, Value = "0" } },
                Executables =
                {
                    new DtsxExecutable
                    {
                        ObjectName = "Forced Sequence",
                        CreationName = "STOCK:SEQUENCE",
                        UnknownAttributes =
                        {
                            [SsisNamespaces.Dts + "MaxErrorCount"] = "0",
                            [SsisNamespaces.Dts + "ForceExecutionResult"] = "1",
                        },
                        Executables = { Expression("Tolerated", "@[User::X] = 1 / 0") },
                    },
                },
            };
            var toleratedRes = await executor.ExecutePackageAsync(toleratedPkg);
            var toleratedErrors = Errors(toleratedRes);
            check(toleratedRes.Status == SsisExecutionStatus.Failed && toleratedRes.ErrorCount == 2
                && toleratedErrors.Select(e => e.Source).SequenceEqual(["Tolerated", "Forced Sequence"])
                && toleratedErrors[1].Message.Contains("ForceExecutionResult", StringComparison.Ordinal)
                && toleratedRes.Events.Count(e => e.Message.Contains(toleratedErrors[0].Message, StringComparison.Ordinal)) == 1,
                "UI-263: the reason of a failure is in the log once, also after an error that a container tolerated: "
                + string.Join("; ", toleratedErrors.Select(e => $"{e.Source}: {e.Message}")));

            // A child package's failure is one error, under its own task, however many packages it passes through.
            static DtsxPackage Package(string name, DtsxExecutable step) => new()
            {
                ObjectName = name,
                Variables = { new DtsxVariable { Namespace = "User", ObjectName = "X", DataType = 3, Value = "0" } },
                Executables = { step },
            };
            static DtsxExecutable Call(string name, string package) => new()
            {
                ObjectName = name,
                CreationName = "Microsoft.ExecutePackageTask",
                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                    new XElement("ExecutePackageTask", new XElement("UseProjectReference", "True"), new XElement("PackageName", package))),
            };
            var nestedRes = await executor.ExecutePackageAsync(Package("Outer", Call("Call Middle", "Middle.dtsx")), new SsisExecutionOptions
            {
                ProjectPackages = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase)
                {
                    ["Middle.dtsx"] = Package("Middle", Call("Call Inner", "Inner.dtsx")),
                    ["Inner.dtsx"] = Package("Inner", Expression("Broken", "@[User::X] = 1 / 0")),
                },
            });
            var nestedErrors = Errors(nestedRes);
            check(nestedRes.Status == SsisExecutionStatus.Failed && nestedRes.ErrorCount == 1 && nestedErrors.Count == 1 && nestedErrors[0].Source == "Broken"
                && nestedRes.Events.Count(e => e.Message.Contains(nestedErrors[0].Message, StringComparison.Ordinal)) == 1
                && nestedRes.Events.Any(e => e.Source == "Call Middle" && e.Level != "error" && e.Message.Contains("failed", StringComparison.Ordinal))
                && nestedRes.Message.Contains(nestedErrors[0].Message, StringComparison.Ordinal),
                $"UI-263: a child package's failure is one error with its reason once (ErrorCount={nestedRes.ErrorCount}): "
                + string.Join("; ", nestedErrors.Select(e => $"{e.Source}: {e.Message}")));
        }

        // 13. M-42 (Round 2): FtpTaskRunner & SendMailTaskRunner honor PropertyExpressions, bare HTTP/FTP/SMTP URLs survive overrides, and ODBC brace-quoted Pwd stays intact.
        {
            var ftpDef = new ConnectionManagerDocument
            {
                ObjectName = "FtpDyn",
                DtsId = "{96000000-0000-0000-0000-000000000040}",
                CreationName = "FTP",
                ConnectionString = "ftp.old.local:21",
                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                    new XElement(SsisNamespaces.Dts + "FtpConnection",
                        new XAttribute("ServerName", "ftp.xml.old"),
                        new XAttribute("ServerPort", "21"),
                        new XAttribute("ServerUserName", "olduser"),
                        new XAttribute("ServerPassword", "oldpass"))),
                PropertyExpressions =
                {
                    new SsisPropertyExpression("ServerName", "ftp.new.example"),
                    new SsisPropertyExpression("ServerPort", "2121"),
                    new SsisPropertyExpression("ServerUserName", "svc_ftp"),
                    new SsisPropertyExpression("ServerPassword", "FtpPass!42"),
                },
            };
            var smtpDef = new ConnectionManagerDocument
            {
                ObjectName = "SmtpDyn",
                DtsId = "{96000000-0000-0000-0000-000000000041}",
                CreationName = "SMTP",
                ConnectionString = "mail.bare.local",
                PropertyExpressions = { new SsisPropertyExpression("ServerPort", "587") },
            };
            var httpDef = new ConnectionManagerDocument
            {
                ObjectName = "HttpBareWithCreds",
                DtsId = "{96000000-0000-0000-0000-000000000042}",
                CreationName = "HTTP",
                ConnectionString = "https://api.example.test/v1",
                PropertyExpressions =
                {
                    new SsisPropertyExpression("UserName", "api_user"),
                    new SsisPropertyExpression("Password", "api_secret"),
                },
            };
            var odbcDef = new ConnectionManagerDocument
            {
                ObjectName = "OdbcBrace",
                DtsId = "{96000000-0000-0000-0000-000000000043}",
                CreationName = "ODBC",
                ConnectionString = "Driver={ODBC Driver 18 for SQL Server};Server=old;Pwd={my;semi}}pass};Uid=sa;",
                PropertyExpressions = { new SsisPropertyExpression("ServerName", "newsql") },
            };
            await using var cm2 = new SsisEngineConnectionManager([ftpDef, smtpDef, httpDef, odbcDef]);
            var rFtp2 = cm2.Resolve("FtpDyn", e => e);
            var ftpSettings = FtpTaskRunner.ParseFtpSettings(rFtp2);
            check(ftpSettings.ServerName == "ftp.new.example"
                && ftpSettings.ServerPort == 2121
                && ftpSettings.UserName == "svc_ftp"
                && ftpSettings.Password == "FtpPass!42",
                $"M-42: FtpTaskRunner.ParseFtpSettings honors PropertyExpressions over RawObjectData (server={ftpSettings.ServerName}, port={ftpSettings.ServerPort}, user={ftpSettings.UserName})");

            var rSmtp2 = cm2.Resolve("SmtpDyn", e => e);
            var smtpSettings = SendMailTaskRunner.ParseSmtpConnection(rSmtp2);
            check(smtpSettings.Server == "mail.bare.local" && smtpSettings.Port == 587,
                $"M-42: SendMailTaskRunner.ParseSmtpConnection preserves bare host and honors ServerPort (server={smtpSettings.Server}, port={smtpSettings.Port})");

            var rHttp2 = cm2.Resolve("HttpBareWithCreds", e => e);
            check(rHttp2.ConnectionString.Contains("ServerURL=https://api.example.test/v1", StringComparison.Ordinal)
                && rHttp2.ConnectionString.Contains("ServerUserName=api_user", StringComparison.Ordinal)
                && rHttp2.ConnectionString.Contains("ServerPassword=api_secret", StringComparison.Ordinal),
                $"M-42: Bare HTTP URL is preserved when UserName/Password overrides apply (got '{rHttp2.ConnectionString}')");

            var httpQueryDef = new ConnectionManagerDocument
            {
                ObjectName = "HttpBareQueryWithCreds",
                DtsId = "{96000000-0000-0000-0000-000000000049}",
                CreationName = "HTTP",
                ConnectionString = "https://api.example.test/v1?a=1&b=2",
                PropertyExpressions =
                {
                    new SsisPropertyExpression("UserName", "q_user"),
                    new SsisPropertyExpression("Password", "q_secret"),
                },
            };
            await using var cmHttpQ = new SsisEngineConnectionManager([httpQueryDef]);
            var rHttpQ = cmHttpQ.Resolve("HttpBareQueryWithCreds", e => e);
            check(rHttpQ.ConnectionString.Contains("ServerURL=https://api.example.test/v1?a=1&b=2", StringComparison.Ordinal)
                && rHttpQ.ConnectionString.Contains("ServerUserName=q_user", StringComparison.Ordinal)
                && rHttpQ.ConnectionString.Contains("ServerPassword=q_secret", StringComparison.Ordinal),
                $"M-42: Bare HTTP URL with query string is not misparsed as KV pair on UserName/Password override (got '{rHttpQ.ConnectionString}')");

            var rOdbc2 = cm2.Resolve("OdbcBrace", e => e);
            check(rOdbc2.ConnectionString.Contains("Pwd={my;semi}}pass}", StringComparison.Ordinal)
                && rOdbc2.ConnectionString.Contains("Server=newsql", StringComparison.Ordinal),
                $"M-42: ODBC brace-quoted Pwd with embedded ';' survives ServerName override (got '{rOdbc2.ConnectionString}')");
        }

        // 14. C-14 (Round 2): ExecuteProcessTaskRunner rejects bare PATH executable name when explicit AllowedFileRoots is configured.
        {
            var allowedRoot = Path.Combine(Path.GetTempPath(), "varia-execproc-root-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(allowedRoot);
            try
            {
                var bareExecPkg = new DtsxPackage
                {
                    ObjectName = "BareExecWithRootsPkg",
                    DtsId = "{96000000-0000-0000-0000-000000000044}",
                    Executables =
                    {
                        new DtsxExecutable
                        {
                            ObjectName = "BareCmd",
                            CreationName = "Microsoft.ExecuteProcess",
                            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                                new XElement("ExecuteProcessData",
                                    new XAttribute("Executable", OperatingSystem.IsWindows() ? "cmd.exe" : "sh"),
                                    new XAttribute("Arguments", OperatingSystem.IsWindows() ? "/c echo hi" : "-c echo"))),
                        },
                    },
                };
                var bareRes = await executor.ExecutePackageAsync(bareExecPkg, new SsisExecutionOptions
                {
                    WorkspaceTrusted = true,
                    AllowedFileRoots = [allowedRoot],
                });
                check(!bareRes.Succeeded && bareRes.Events.Any(e => e.Level == "error"
                    && e.Message.Contains("PATH", StringComparison.Ordinal)
                    && e.Message.Contains("full path", StringComparison.Ordinal)
                    && e.Message.Contains("allowed folder", StringComparison.Ordinal)),
                    "C-14: ExecuteProcessTaskRunner fails closed on bare PATH executable name when explicit AllowedFileRoots is set");
            }
            finally
            {
                try { Directory.Delete(allowedRoot, true); } catch { }
            }
        }

        // 15. H-43 (Round 2): SsisExecutionTelemetryCollector caps _secretsToScrub and scrubs longest-first.
        {
            var secTel = new SsisExecutionTelemetryCollector();
            secTel.RegisterSecret("secret");
            secTel.RegisterSecret("secret_super_long_tail");
            var ev = secTel.EmitLog("information", "Src", "val=secret_super_long_tail end");
            check(!ev.Message.Contains("_super_long_tail", StringComparison.Ordinal)
                && ev.Message.Contains("[REDACTED]", StringComparison.Ordinal),
                $"H-43: Telemetry scrubs longest secret first without leaking tail (got '{ev.Message}')");

            for (var i = 0; i < SsisExecutionTelemetryCollector.MaxSecretsToScrub + 200; i++)
            {
                secTel.RegisterSecret($"cap_val_{i:D5}");
            }
            var beyondCap = secTel.EmitLog("information", "Src", $"probe=cap_val_{SsisExecutionTelemetryCollector.MaxSecretsToScrub + 150:D5}");
            check(beyondCap.Message.Contains($"cap_val_{SsisExecutionTelemetryCollector.MaxSecretsToScrub + 150:D5}", StringComparison.Ordinal),
                "H-43: Telemetry bounds _secretsToScrub to MaxSecretsToScrub");
        }

        // 16. M-42 (Round 2): ManagedDtsFacadeHost.BuildDtsConnections acquires open DbConnection, disposes leased connection, and logs OLE DB TranslationWarnings.
        {
            var facadeTemp = Path.Combine(Path.GetTempPath(), "varia-facade-conn-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(facadeTemp);
            try
            {
                var pluginDll = Path.Combine(facadeTemp, "ConnLeaseTask.dll");
                var facadeAsmPath = typeof(Microsoft.SqlServer.Dts.Runtime.Task).Assembly.Location;
                var tree = CSharpSyntaxTree.ParseText("""
                    using System;
                    using System.Data;
                    using System.Data.Common;
                    using Microsoft.SqlServer.Dts.Runtime;
                    namespace Wave6Plugin;
                    public sealed class ConnLeaseTask : Task
                    {
                        public override DTSExecResult Execute(Connections connections, VariableDispenser variableDispenser, IDTSComponentEvents componentEvents, IDTSLogging log, object? transaction)
                        {
                            var cm = connections["SqlLease"];
                            var acquired = cm.AcquireConnection(null);
                            if (acquired is not DbConnection dbConn || dbConn.State != ConnectionState.Open)
                            {
                                return DTSExecResult.Failure;
                            }
                            return DTSExecResult.Success;
                        }
                    }
                    """);
                var refs = new List<MetadataReference>
                {
                    MetadataReference.CreateFromFile(typeof(object).Assembly.Location),
                    MetadataReference.CreateFromFile(typeof(DbConnection).Assembly.Location),
                    MetadataReference.CreateFromFile(typeof(ConnectionState).Assembly.Location),
                    MetadataReference.CreateFromFile(facadeAsmPath),
                };
                var runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!;
                foreach (var name in new[] { "System.Runtime.dll", "netstandard.dll", "System.ComponentModel.Primitives.dll" })
                {
                    var p = Path.Combine(runtimeDir, name);
                    if (File.Exists(p)) refs.Add(MetadataReference.CreateFromFile(p));
                }
                var comp = CSharpCompilation.Create("ConnLeaseTask", [tree], refs, new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
                var emit = comp.Emit(pluginDll);
                check(emit.Success, "M-42: Compiled ConnLeaseTask test plugin assembly");

                var closedCount = 0;
                var disposedCount = 0;
                var sqlConnDef = new ConnectionManagerDocument
                {
                    ObjectName = "SqlLease",
                    DtsId = "{96000000-0000-0000-0000-000000000045}",
                    CreationName = "OLEDB",
                    ConnectionString = "Provider=MSOLEDBSQL;Data Source=.;Initial Catalog=Test;UnknownOleProp=1;",
                    RetainSameConnection = false,
                };
                var pkg = new DtsxPackage
                {
                    ObjectName = "FacadeConnPkg",
                    DtsId = "{96000000-0000-0000-0000-000000000046}",
                    ConnectionManagers = { sqlConnDef },
                };
                var exec = new DtsxExecutable
                {
                    ObjectName = "LeaseTask",
                    DtsId = "{96000000-0000-0000-0000-000000000047}",
                    CreationName = "Wave6Plugin.ConnLeaseTask",
                };
                var tel = new SsisExecutionTelemetryCollector();
                var opts = new SsisExecutionOptions
                {
                    WorkspaceTrusted = true,
                    DbConnectionFactoryOverride = (_, _) => Task.FromResult<DbConnection>(
                        new TrackingDisposableFakeDbConnection(() => closedCount++, () => disposedCount++)),
                };
                await using var state = new SsisExecutionRuntimeState(pkg, opts, tel, new SsisEngineConnectionManager([sqlConnDef]), "{LEASE-RUN}");
                var ctx = new SsisTaskExecutionContext(exec, "LeaseTask", state.RootScope, new Dictionary<string, SsisValue>(), state, 0, (_, _) => Task.CompletedTask, (_, _) => Task.CompletedTask);
                var facadeRes = await Varia.Ssis.Engine.Plugins.ManagedDtsFacadeHost.ExecuteCustomTaskAssemblyAsync(pluginDll, ctx, workspaceTrusted: true);
                var sawWarn = tel.GetEventsSnapshot().Any(e => e.Level == "warning" && e.Message.Contains("SqlLease", StringComparison.Ordinal));
                check(facadeRes.Outcome.Succeeded && disposedCount == 1 && sawWarn,
                    $"M-42: ManagedDtsFacadeHost acquires open DbConnection, disposes leased connection, and logs TranslationWarnings (ok={facadeRes.Outcome.Succeeded}, disposed={disposedCount}, warn={sawWarn})");
            }
            finally
            {
                try { Directory.Delete(facadeTemp, true); } catch { }
            }
        }
    }

    private sealed class TrackingDisposableFakeDbConnection(Action onClose, Action onDispose) : DbConnection
    {
        private ConnectionState _state = ConnectionState.Closed;
        [AllowNull] public override string ConnectionString { get; set; } = string.Empty;
        public override string Database => "Test";
        public override string DataSource => "Test";
        public override string ServerVersion => "16.0";
        public override ConnectionState State => _state;
        public override void ChangeDatabase(string databaseName) { }
        public override void Close() { _state = ConnectionState.Closed; onClose(); }
        public override void Open() => _state = ConnectionState.Open;
        protected override DbTransaction BeginDbTransaction(IsolationLevel isolationLevel) => throw new NotSupportedException();
        protected override DbCommand CreateDbCommand() => throw new NotSupportedException();
        protected override void Dispose(bool disposing)
        {
            if (disposing) onDispose();
            base.Dispose(disposing);
        }
    }

    private sealed class CapturingTelemetrySink(
        List<PathRowCountItem> paths,
        List<DataViewerEventEnvelope> viewers) : ISsisExecutionTelemetrySink
    {
        public void OnEvent(ExecutionEventEntry entry) { }
        public void OnNodeState(ExecutionNodeStateUpdate update) { }
        public void OnPerfSpan(ExecutionPerfSpan span) { }
        public void OnPathRowCount(PathRowCountItem item) => paths.Add(item);
        public void OnDataViewerEvent(DataViewerEventEnvelope envelope) => viewers.Add(envelope);
    }

    private sealed class InspectingFakeDbConnection(Action<DbCommand> onExec) : DbConnection
    {
        private ConnectionState _state = ConnectionState.Open;
        [AllowNull] public override string ConnectionString { get; set; } = string.Empty;
        public override string Database => "Test";
        public override string DataSource => "Test";
        public override string ServerVersion => "16.0";
        public override ConnectionState State => _state;
        public override void ChangeDatabase(string databaseName) { }
        public override void Close() => _state = ConnectionState.Closed;
        public override void Open() => _state = ConnectionState.Open;
        protected override DbTransaction BeginDbTransaction(IsolationLevel isolationLevel) => throw new NotSupportedException();
        protected override DbCommand CreateDbCommand() => new InspectingFakeDbCommand(this, onExec);
    }

    private sealed class InspectingFakeDbCommand(DbConnection conn, Action<DbCommand> onExec) : DbCommand
    {
        [AllowNull] public override string CommandText { get; set; } = string.Empty;
        public override int CommandTimeout { get; set; } = 30;
        public override CommandType CommandType { get; set; } = CommandType.Text;
        public override bool DesignTimeVisible { get; set; }
        public override UpdateRowSource UpdatedRowSource { get; set; }
        protected override DbConnection? DbConnection { get; set; } = conn;
        protected override DbParameterCollection DbParameterCollection { get; } = new FakeParameterCollection();
        protected override DbTransaction? DbTransaction { get; set; }
        public override void Cancel() { }
        public override int ExecuteNonQuery() { onExec(this); return 1; }
        public override object? ExecuteScalar() { onExec(this); return null; }
        public override void Prepare() { }
        protected override DbParameter CreateDbParameter() => new FakeDbParameter();
        protected override DbDataReader ExecuteDbDataReader(CommandBehavior behavior) { onExec(this); return new DataTable().CreateDataReader(); }
    }
}
