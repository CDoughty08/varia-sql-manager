using System.Collections.Immutable;
using System.Reflection.PortableExecutable;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Varia.Ssis.Core.DataFlow;
using Varia.Ssis.Core.Scripts;

namespace Varia.Ssis.Core.Diagnostics;

public sealed record SsisLintContext(
    string? SolutionRoot = null,
    string? PackageFullPath = null,
    string? ProjectDirectory = null,
    SsisProtectionLevel? ProjectProtectionLevel = null,
    IReadOnlyList<ConnectionManagerDocument>? ProjectConnectionManagers = null,
    LinterConfig? Config = null);

/// <summary>
/// 100% offline, cross-platform, zero-COM SSIS Best-Practices static analyzer safe in Restricted (Untrusted) Mode.
/// Implements 13 deterministic rules (<c>SSIS001</c>–<c>SSIS013</c>) with optional <c>.varia/linter.json</c>
/// severity overrides (<c>error | warning | info | off</c>) and strict zero-secret-leakage guarantees.
/// </summary>
public static class SsisPackageLinter
{
    public const int MaxDiagnostics = 2_000;
    private const int MaxScriptFolderScanFiles = 256;
    private const int MaxWalkDepth = 32;
    private const long MaxPeInspectBytes = 32L * 1024 * 1024;

    public static IReadOnlyList<LinterRuleDescriptor> AllRules { get; } =
    [
        new("SSIS001", "Avoid SELECT * in Data Flow Sources", LinterSeverity.Warning,
            "OLE DB Source and ADO.NET Source queries should explicitly list columns instead of using SELECT *."),
        new("SSIS002", "Missing DelayValidation on Expression-Driven Connection", LinterSeverity.Warning,
            "Connection Managers driven by PropertyExpressions and tasks referencing them should enable DelayValidation = True."),
        new("SSIS003", "Concurrent Tasks Sharing RetainSameConnection", LinterSeverity.Warning,
            "Parallel/concurrent tasks sharing a Connection Manager with RetainSameConnection = True can cause lock or transaction conflicts."),
        new("SSIS004", "Unused Package Variable or Connection Manager", LinterSeverity.Warning,
            "Unused User:: variables and package-scoped Connection Managers clutter packages and increase maintenance risk."),
        new("SSIS005", "Hardcoded Server or Database in Connection String", LinterSeverity.Warning,
            "Connection Managers should parameterize server and database names via expressions or Project Parameters rather than hardcoding literals."),
        new("SSIS006", "Missing OnError Event Handler", LinterSeverity.Info,
            "Multi-task packages should define an OnError event handler for centralized error capture and notification."),
        new("SSIS007", "Protection-Level Drift Between Project and Package", LinterSeverity.Warning,
            "Member .dtsx package ProtectionLevel should match the owning .dtproj project ProtectionLevel."),
        new("SSIS008", "Data Flow Lineage, Error Output, or Narrowing Issue", LinterSeverity.Warning,
            "Broken lineageId references, unconnected redirected error outputs, or type-narrowing truncation risks in Data Flow pipelines."),
        new("SSIS009", "OLE DB Destination Not Using Fast Load", LinterSeverity.Warning,
            "OLE DB Destination configured with row-by-row OpenRowset access mode instead of Fast Load significantly degrades throughput."),
        new("SSIS010", "Tier A Script Declares Native or Mixed-Mode Dependency", LinterSeverity.Warning,
            "Tier A (.NET Framework 4.7.2) scripts cannot embed native or mixed-mode DLLs cleanly; switch to Tier B or remove the native dependency."),
        new("SSIS011", "Lookup FullCache SELECT * or Unhandled NoMatch Output", LinterSeverity.Warning,
            "Lookup transforms with FullCache should avoid SELECT * and connect redirected No Match outputs."),
        new("SSIS012", "Disabled Task or Container Remaining in Package", LinterSeverity.Info,
            "Disabled Control Flow tasks or containers remain in the package."),
        new("SSIS013", "Missing Execute SQL Task Variable", LinterSeverity.Warning,
            "Parameter and result bindings should refer to variables visible to the Execute SQL Task."),
    ];

    private static readonly Dictionary<string, LinterRuleDescriptor> RulesByCode =
        AllRules.ToDictionary(r => r.Code, StringComparer.OrdinalIgnoreCase);

    private static readonly Regex SelectStarRegex = new(
        @"\bSELECT\s+(?:ALL\s+|DISTINCT\s+)?(?:TOP\s+(?:\(\s*\d+\s*\)|\d+)\s+(?:PERCENT\s+)?(?:WITH\s+TIES\s+)?)?(?:(?:[A-Za-z_@#][A-Za-z0-9_$@#]*|\[[^\]]+\]|""[^""]+"")\s*\.\s*)*\*",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        TimeSpan.FromMilliseconds(250));

    private static readonly HashSet<string> KnownNativeNuGetPrefixes = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.Data.SqlClient.SNI",
        "SQLitePCLRaw.lib.",
        "SQLitePCLRaw.bundle_e_sqlite3",
        "System.Data.SQLite",
        "SkiaSharp.NativeAssets",
        "HarfBuzzSharp.NativeAssets",
        "LibGit2Sharp.NativeBinaries",
        "LibGit2Sharp",
        "Grpc.Core",
        "OpenCvSharp4.runtime",
        "Microsoft.ML.OnnxRuntime",
        "DuckDB.NET.Bindings",
        "confluent.librdkafka",
        "librdkafka",
        "IBM.Data.Db2",
        "Snappier.Native",
        "ZstdSharp.Native",
    };

    private static readonly HashSet<string> KnownNativeDllNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.Data.SqlClient.SNI.dll",
        "Microsoft.Data.SqlClient.SNI.x64.dll",
        "Microsoft.Data.SqlClient.SNI.x86.dll",
        "Microsoft.Data.SqlClient.SNI.arm64.dll",
        "e_sqlite3.dll",
        "libe_sqlite3.so",
        "libe_sqlite3.dylib",
        "SQLite.Interop.dll",
    };

    private static readonly HashSet<string> ServerConnKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "Data Source", "Server", "Address", "Addr", "Network Address", "Host",
    };

    private static readonly HashSet<string> DatabaseConnKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "Initial Catalog", "Database",
    };

    private static readonly HashSet<string> ServerExprProps = new(StringComparer.OrdinalIgnoreCase)
    {
        "ServerName", "DataSource", "Server",
    };

    private static readonly HashSet<string> DatabaseExprProps = new(StringComparer.OrdinalIgnoreCase)
    {
        "InitialCatalog", "Database",
    };

    public static SsisLintResult Lint(DtsxPackage package, SsisLintContext? context = null)
    {
        ArgumentNullException.ThrowIfNull(package);
        var ctx = context ?? new SsisLintContext();
        var config = ctx.Config ?? LinterConfig.LoadForWorkspace(ctx.SolutionRoot, ctx.ProjectDirectory);

        var diagnostics = new List<LinterDiagnostic>();
        var truncated = false;
        var rulesEvaluated = 0;

        bool IsEnabled(string code) => config.ResolveSeverity(code, RulesByCode[code].DefaultSeverity) != LinterSeverity.Off;

        void Emit(
            string code,
            string message,
            string? nodeId = null,
            string? refId = null,
            string? objectName = null,
            string? surface = null,
            string? parentTaskId = null,
            LinterSeverity? naturalSeverity = null)
        {
            var descriptor = RulesByCode[code];
            var effective = config.HasOverride(code)
                ? config.ResolveSeverity(code, descriptor.DefaultSeverity)
                : (naturalSeverity ?? descriptor.DefaultSeverity);
            if (effective == LinterSeverity.Off) return;

            if (diagnostics.Count >= MaxDiagnostics)
            {
                truncated = true;
                return;
            }

            diagnostics.Add(new LinterDiagnostic(
                Code: descriptor.Code,
                Severity: LinterConfig.FormatSeverity(effective),
                Source: "linter",
                Message: message,
                NodeId: nodeId,
                RefId: refId,
                ObjectName: objectName,
                Surface: surface,
                ParentTaskId: parentTaskId,
                RuleTitle: descriptor.Title));
        }

        // Build unified connection lookup (package + optional project connections).
        var allConnections = new List<(ConnectionManagerDocument Doc, bool IsProject)>(package.ConnectionManagers.Count + (ctx.ProjectConnectionManagers?.Count ?? 0));
        foreach (var c in package.ConnectionManagers) allConnections.Add((c, false));
        if (ctx.ProjectConnectionManagers is not null)
        {
            foreach (var c in ctx.ProjectConnectionManagers) allConnections.Add((c, true));
        }

        // Gather all executables with their container ancestry and surface.
        var allExecutables = new List<ExecutableEntry>();
        var packageVariables = VisibleVariables(ImmutableHashSet.Create<string>(StringComparer.Ordinal), package.Variables);
        CollectExecutables(package.Executables, package.DelayValidation, "controlFlow", 0, allExecutables, packageVariables);
        foreach (var eh in package.EventHandlers)
        {
            CollectExecutables(eh.Executables, package.DelayValidation, "eventHandlers", 1, allExecutables, VisibleVariables(packageVariables, eh.Variables));
        }

        // SSIS001: SELECT * in OLE DB / ADO.NET Source SQL
        if (IsEnabled("SSIS001"))
        {
            rulesEvaluated++;
            CheckRule001SelectStar(package, allExecutables, Emit);
        }

        // SSIS002: Missing DelayValidation = True on expression-driven Connection Managers or tasks referencing them
        if (IsEnabled("SSIS002"))
        {
            rulesEvaluated++;
            CheckRule002DelayValidation(package, allConnections, allExecutables, Emit);
        }

        // SSIS003: RetainSameConnection = True used by concurrent/parallel tasks
        if (IsEnabled("SSIS003"))
        {
            rulesEvaluated++;
            CheckRule003RetainSameConnectionConcurrency(package, allConnections, Emit);
        }

        // SSIS004: Unused Package Variables or Connection Managers
        if (IsEnabled("SSIS004"))
        {
            rulesEvaluated++;
            CheckRule004UnusedVariablesAndConnections(package, Emit);
        }

        // SSIS005: Hardcoded server/initial-catalog literals in connection strings (not parameterized)
        if (IsEnabled("SSIS005"))
        {
            rulesEvaluated++;
            CheckRule005HardcodedConnectionLiterals(allConnections, Emit);
        }

        // SSIS006: Missing OnError event handler on multi-task packages (Info)
        if (IsEnabled("SSIS006"))
        {
            rulesEvaluated++;
            CheckRule006MissingOnErrorHandler(package, allExecutables, Emit);
        }

        // SSIS007: Protection-level drift between .dtproj and member .dtsx packages
        if (IsEnabled("SSIS007"))
        {
            rulesEvaluated++;
            CheckRule007ProtectionLevelDrift(package, ctx.ProjectProtectionLevel, Emit);
        }

        // SSIS008: Broken lineageId / unconnected error outputs / type-narrowing truncation
        if (IsEnabled("SSIS008"))
        {
            rulesEvaluated++;
            CheckRule008DataFlowLineageAndErrors(allExecutables, Emit);
        }

        // SSIS009: OLE DB Destination using non-Fast-Load OpenRowset access mode
        if (IsEnabled("SSIS009"))
        {
            rulesEvaluated++;
            CheckRule009OleDbDestinationFastLoad(allExecutables, Emit);
        }

        // SSIS010: Tier A script declaring native/mixed-mode NuGet package IDs or local native .dll assets
        if (IsEnabled("SSIS010"))
        {
            rulesEvaluated++;
            CheckRule010TierANativeDependencies(package, ctx, allExecutables, Emit);
        }

        // SSIS011: Lookup with FullCache + SELECT * or unhandled NoMatch output
        if (IsEnabled("SSIS011"))
        {
            rulesEvaluated++;
            CheckRule011LookupBestPractices(allExecutables, Emit);
        }

        // SSIS012: Disabled task/container remaining in package (Info)
        if (IsEnabled("SSIS012"))
        {
            rulesEvaluated++;
            CheckRule012DisabledExecutables(allExecutables, Emit);
        }

        if (IsEnabled("SSIS013"))
        {
            rulesEvaluated++;
            CheckRule013ExecuteSqlBindings(allExecutables, Emit);
        }

        var errorCount = 0;
        var warningCount = 0;
        var infoCount = 0;
        foreach (var d in diagnostics)
        {
            if (d.Severity == "error") errorCount++;
            else if (d.Severity == "warning") warningCount++;
            else infoCount++;
        }

        return new SsisLintResult(
            Diagnostics: diagnostics,
            ErrorCount: errorCount,
            WarningCount: warningCount,
            InfoCount: infoCount,
            Truncated: truncated,
            ConfigLoaded: config.ConfigLoaded,
            RulesEvaluated: rulesEvaluated);
    }

    private delegate void EmitDiagnostic(
        string code,
        string message,
        string? nodeId = null,
        string? refId = null,
        string? objectName = null,
        string? surface = null,
        string? parentTaskId = null,
        LinterSeverity? naturalSeverity = null);

    private sealed record ExecutableEntry(
        DtsxExecutable Executable,
        bool EffectiveDelayValidation,
        string Surface,
        ImmutableHashSet<string> Variables);

    // Sharing the immutable parent set avoids copying every variable into each task or leaking a sibling's scope.
    private static ImmutableHashSet<string> VisibleVariables(ImmutableHashSet<string> inherited, List<DtsxVariable> variables)
    {
        foreach (var variable in variables)
        {
            var ns = string.IsNullOrWhiteSpace(variable.Namespace) ? "User" : variable.Namespace;
            inherited = inherited.Add(variable.ObjectName).Add($"{ns}::{variable.ObjectName}");
            if (Guid.TryParse(variable.DtsId, out var id)) inherited = inherited.Add(id.ToString("B"));
        }
        return inherited;
    }

    private static void CheckRule013ExecuteSqlBindings(List<ExecutableEntry> executables, EmitDiagnostic emit)
    {
        foreach (var entry in executables)
        {
            var exec = entry.Executable;
            if (exec.RawObjectData is not { } raw) continue;
            foreach (var element in SsisInspectionXml.EnumerateNonSensitiveElements(raw))
            {
                if (!element.Name.LocalName.Equals("SqlTaskData", StringComparison.OrdinalIgnoreCase)) continue;
                foreach (var (name, label) in SsisInspectionXml.ExecuteSqlBindings(element))
                {
                    var key = NormalizeVariableKey(name);
                    // System variables and project/package parameters are supplied outside the user's variable scopes.
                    if (key.StartsWith("System::", StringComparison.OrdinalIgnoreCase)
                        || key.StartsWith("$Project::", StringComparison.OrdinalIgnoreCase)
                        || key.StartsWith("$Package::", StringComparison.OrdinalIgnoreCase)
                        || entry.Variables.Contains(key)
                        || Guid.TryParse(key, out var id) && entry.Variables.Contains(id.ToString("B"))) continue;
                    emit("SSIS013", $"{label} refers to variable '{name}', which is missing from this task's scope.",
                        nodeId: ResolveExecNodeId(exec), refId: exec.RefId, objectName: exec.ObjectName, surface: entry.Surface);
                }
            }
        }
    }

    private static void CollectExecutables(
        IReadOnlyList<DtsxExecutable> executables,
        bool parentDelayValidation,
        string surface,
        int depth,
        List<ExecutableEntry> target,
        ImmutableHashSet<string> inherited)
    {
        if (depth > MaxWalkDepth) return;
        foreach (var exec in executables)
        {
            var effectiveDelay = parentDelayValidation || exec.DelayValidation;
            var visible = VisibleVariables(inherited, exec.Variables);
            target.Add(new ExecutableEntry(exec, effectiveDelay, surface, visible));
            if (exec.Executables.Count > 0)
            {
                CollectExecutables(exec.Executables, effectiveDelay, surface, depth + 1, target, visible);
            }
            foreach (var eh in exec.EventHandlers)
            {
                CollectExecutables(eh.Executables, effectiveDelay, "eventHandlers", depth + 1, target, VisibleVariables(visible, eh.Variables));
            }
        }
    }

    // -------------------------------------------------------------------------
    // SSIS001: SELECT * in OLE DB / ADO.NET Source SQL
    // -------------------------------------------------------------------------
    private static void CheckRule001SelectStar(
        DtsxPackage package,
        List<ExecutableEntry> executables,
        EmitDiagnostic emit)
    {
        var nonSensitiveVars = BuildNonSensitiveVariableMap(package);

        foreach (var entry in executables)
        {
            var df = entry.Executable.DataFlow;
            if (df is null) continue;
            var taskId = ResolveExecNodeId(entry.Executable);

            foreach (var comp in df.Components)
            {
                var (kind, _, _) = DataFlowComponentCatalog.Classify(comp);
                if (kind is not ("OleDbSource" or "AdoNetSource")) continue;

                var accessMode = DataFlowComponentCatalog.GetPropertyValue(comp, "AccessMode")?.Trim();
                // AccessMode 0 (OpenRowset/TableOrViewName) and 1 (OpenRowsetVariable) do not execute SqlCommand.
                if (accessMode is "0" or "1") continue;

                string? sql = null;
                if (accessMode == "3")
                {
                    var varName = DataFlowComponentCatalog.GetPropertyValue(comp, "SqlCommandVariable")?.Trim();
                    if (!string.IsNullOrWhiteSpace(varName) && nonSensitiveVars.TryGetValue(NormalizeVariableKey(varName), out var varSql))
                    {
                        sql = varSql;
                    }
                }
                else
                {
                    sql = DataFlowComponentCatalog.GetPropertyValue(comp, "SqlCommand");
                    if (string.IsNullOrWhiteSpace(sql))
                    {
                        var varName = DataFlowComponentCatalog.GetPropertyValue(comp, "SqlCommandVariable")?.Trim();
                        if (!string.IsNullOrWhiteSpace(varName) && nonSensitiveVars.TryGetValue(NormalizeVariableKey(varName), out var varSql))
                        {
                            sql = varSql;
                        }
                    }
                }

                if (!string.IsNullOrWhiteSpace(sql) && ContainsSelectStar(sql!))
                {
                    var compKey = DataFlowComponentCatalog.ResolveComponentKey(comp);
                    emit(
                        "SSIS001",
                        $"Source component '{comp.Name}' in Data Flow '{entry.Executable.ObjectName}' uses SELECT *. Explicitly specify required columns to avoid schema drift and excess buffer width.",
                        nodeId: compKey,
                        refId: !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : entry.Executable.RefId,
                        objectName: comp.Name,
                        surface: "dataFlow",
                        parentTaskId: taskId);
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // SSIS002: Missing DelayValidation = True on expression-driven Connection Managers or tasks referencing them
    // -------------------------------------------------------------------------
    private static void CheckRule002DelayValidation(
        DtsxPackage package,
        List<(ConnectionManagerDocument Doc, bool IsProject)> allConnections,
        List<ExecutableEntry> executables,
        EmitDiagnostic emit)
    {
        var exprDrivenConns = new List<ConnectionManagerDocument>();
        foreach (var (conn, _) in allConnections)
        {
            if (conn.PropertyExpressions.Count == 0) continue;
            exprDrivenConns.Add(conn);

            if (!conn.DelayValidation)
            {
                var exprProps = string.Join(", ", conn.PropertyExpressions
                    .Select(e => e.Name)
                    .Where(n => !string.IsNullOrWhiteSpace(n))
                    .Distinct(StringComparer.OrdinalIgnoreCase)
                    .Take(4));
                emit(
                    "SSIS002",
                    string.IsNullOrWhiteSpace(exprProps)
                        ? $"Connection Manager '{conn.ObjectName}' uses property expressions but does not set DelayValidation = True."
                        : $"Connection Manager '{conn.ObjectName}' uses property expression(s) ({exprProps}) but does not set DelayValidation = True.",
                    nodeId: ResolveConnNodeId(conn),
                    refId: conn.RefId,
                    objectName: conn.ObjectName,
                    surface: "connections");
            }
        }

        if (exprDrivenConns.Count == 0) return;

        foreach (var entry in executables)
        {
            if (entry.Executable.Disabled || entry.EffectiveDelayValidation) continue;

            var referenced = FindReferencedConnectionsDirect(entry.Executable, exprDrivenConns);
            if (referenced.Count > 0)
            {
                var connNames = string.Join(", ", referenced.Select(c => $"'{c.ObjectName}'").Distinct(StringComparer.OrdinalIgnoreCase));
                emit(
                    "SSIS002",
                    $"Task '{entry.Executable.ObjectName}' references expression-driven Connection Manager(s) {connNames} without DelayValidation = True.",
                    nodeId: ResolveExecNodeId(entry.Executable),
                    refId: entry.Executable.RefId,
                    objectName: entry.Executable.ObjectName,
                    surface: entry.Surface);
            }
        }
    }

    // -------------------------------------------------------------------------
    // SSIS003: RetainSameConnection = True used by concurrent/parallel tasks
    // -------------------------------------------------------------------------
    private static void CheckRule003RetainSameConnectionConcurrency(
        DtsxPackage package,
        List<(ConnectionManagerDocument Doc, bool IsProject)> allConnections,
        EmitDiagnostic emit)
    {
        if (package.MaxConcurrentExecutables == 1) return;

        var retainedConns = allConnections
            .Select(c => c.Doc)
            .Where(c => c.RetainSameConnection)
            .ToList();
        if (retainedConns.Count == 0) return;

        CheckScopeRetainSameConnection(package.Executables, package.PrecedenceConstraints, retainedConns, "controlFlow", 0, emit);
        foreach (var eh in package.EventHandlers)
        {
            CheckScopeRetainSameConnection(eh.Executables, eh.PrecedenceConstraints, retainedConns, "eventHandlers", 1, emit);
        }
    }

    private static void CheckScopeRetainSameConnection(
        IReadOnlyList<DtsxExecutable> siblings,
        IReadOnlyList<DtsxPrecedenceConstraint> constraints,
        List<ConnectionManagerDocument> retainedConns,
        string surface,
        int depth,
        EmitDiagnostic emit)
    {
        if (depth > MaxWalkDepth) return;

        var enabled = siblings.Where(e => !e.Disabled).ToList();
        if (enabled.Count >= 2)
        {
            // Map each child executable to every retained connection it (or its descendants) uses.
            var usesByConn = new Dictionary<string, (ConnectionManagerDocument Conn, List<DtsxExecutable> Execs)>(StringComparer.OrdinalIgnoreCase);
            foreach (var exec in enabled)
            {
                var used = FindReferencedConnectionsRecursive(exec, retainedConns, 0);
                foreach (var conn in used)
                {
                    var key = ResolveConnNodeId(conn);
                    if (!usesByConn.TryGetValue(key, out var bucket))
                    {
                        bucket = (conn, []);
                        usesByConn[key] = bucket;
                    }
                    bucket.Execs.Add(exec);
                }
            }

            if (usesByConn.Values.Any(b => b.Execs.Count >= 2))
            {
                // Build adjacency & reachability from enabled precedence constraints in this scope.
                var idToIndex = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
                for (var i = 0; i < enabled.Count; i++)
                {
                    var e = enabled[i];
                    if (!string.IsNullOrWhiteSpace(e.RefId)) idToIndex.TryAdd(e.RefId, i);
                    if (!string.IsNullOrWhiteSpace(e.DtsId)) idToIndex.TryAdd(NormalizeGuid(e.DtsId), i);
                    if (!string.IsNullOrWhiteSpace(e.ObjectName)) idToIndex.TryAdd(e.ObjectName, i);
                }

                var adj = new List<int>[enabled.Count];
                for (var i = 0; i < enabled.Count; i++) adj[i] = [];
                foreach (var pc in constraints)
                {
                    if (pc.Disabled) continue;
                    if (TryResolveExecIndex(idToIndex, pc.From, out var fromIdx)
                        && TryResolveExecIndex(idToIndex, pc.To, out var toIdx)
                        && fromIdx != toIdx)
                    {
                        adj[fromIdx].Add(toIdx);
                    }
                }

                foreach (var (conn, execs) in usesByConn.Values)
                {
                    if (execs.Count < 2) continue;

                    var reportedPairs = new HashSet<(int, int)>();
                    for (var a = 0; a < execs.Count; a++)
                    {
                        for (var b = a + 1; b < execs.Count; b++)
                        {
                            var idxA = enabled.IndexOf(execs[a]);
                            var idxB = enabled.IndexOf(execs[b]);
                            if (idxA < 0 || idxB < 0) continue;
                            if (IsReachable(adj, idxA, idxB) || IsReachable(adj, idxB, idxA)) continue;

                            var pair = idxA < idxB ? (idxA, idxB) : (idxB, idxA);
                            if (!reportedPairs.Add(pair)) continue;

                            emit(
                                "SSIS003",
                                $"Tasks '{execs[a].ObjectName}' and '{execs[b].ObjectName}' can run concurrently while sharing Connection Manager '{conn.ObjectName}' with RetainSameConnection = True.",
                                nodeId: ResolveExecNodeId(execs[b]),
                                refId: execs[b].RefId,
                                objectName: execs[b].ObjectName,
                                surface: surface);
                        }
                    }
                }
            }
        }

        // Recurse into child containers and their event handlers.
        foreach (var child in siblings)
        {
            if (child.Executables.Count > 0)
            {
                CheckScopeRetainSameConnection(child.Executables, child.PrecedenceConstraints, retainedConns, surface, depth + 1, emit);
            }
            foreach (var eh in child.EventHandlers)
            {
                CheckScopeRetainSameConnection(eh.Executables, eh.PrecedenceConstraints, retainedConns, "eventHandlers", depth + 1, emit);
            }
        }
    }

    // -------------------------------------------------------------------------
    // SSIS004: Unused Package Variables or Connection Managers
    // -------------------------------------------------------------------------
    private static void CheckRule004UnusedVariablesAndConnections(
        DtsxPackage package,
        EmitDiagnostic emit)
    {
        var userVariables = package.Variables
            .Where(v => !string.Equals(v.Namespace, "System", StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrWhiteSpace(v.ObjectName))
            .ToList();
        var packageConnections = package.ConnectionManagers
            .Where(c => !string.IsNullOrWhiteSpace(c.ObjectName))
            .ToList();

        if (userVariables.Count == 0 && packageConnections.Count == 0) return;

        // Collect all non-sensitive reference text across the package (expressions, task object data, pipeline properties, connections, constraints, event handlers).
        var referenceCorpus = new List<string>();
        CollectPackageReferenceTexts(package, referenceCorpus);

        foreach (var variable in userVariables)
        {
            if (IsVariableReferenced(variable, referenceCorpus, package)) continue;

            var qualified = string.IsNullOrWhiteSpace(variable.Namespace)
                ? variable.ObjectName
                : $"{variable.Namespace}::{variable.ObjectName}";
            emit(
                "SSIS004",
                $"Package variable '{qualified}' is declared but not referenced in this package.",
                nodeId: !string.IsNullOrWhiteSpace(variable.DtsId) ? variable.DtsId : variable.RefId,
                refId: variable.RefId,
                objectName: qualified,
                surface: "variables");
        }

        foreach (var conn in packageConnections)
        {
            if (IsConnectionReferencedInPackage(package, conn, referenceCorpus)) continue;

            emit(
                "SSIS004",
                $"Package Connection Manager '{conn.ObjectName}' is defined but not referenced by any task or component.",
                nodeId: ResolveConnNodeId(conn),
                refId: conn.RefId,
                objectName: conn.ObjectName,
                surface: "connections");
        }
    }

    // -------------------------------------------------------------------------
    // SSIS005: Hardcoded server/initial-catalog literals in connection strings (not parameterized)
    // -------------------------------------------------------------------------
    private static void CheckRule005HardcodedConnectionLiterals(
        List<(ConnectionManagerDocument Doc, bool IsProject)> allConnections,
        EmitDiagnostic emit)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (conn, _) in allConnections)
        {
            var key = ResolveConnNodeId(conn);
            if (!seen.Add(key)) continue;

            var exprNames = new HashSet<string>(
                conn.PropertyExpressions
                    .Where(e => !string.IsNullOrWhiteSpace(e.Expression))
                    .Select(e => e.Name.Trim()),
                StringComparer.OrdinalIgnoreCase);

            // Only a ConnectionString expression parameterizes the entire connection string.
            if (exprNames.Contains("ConnectionString")) continue;

            var serverParameterized = exprNames.Any(ServerExprProps.Contains);
            var databaseParameterized = exprNames.Any(DatabaseExprProps.Contains);
            if (serverParameterized && databaseParameterized) continue;

            if (string.IsNullOrWhiteSpace(conn.ConnectionString)) continue;

            // Always sanitize first so secrets are never inspected or surfaced.
            var sanitized = ConnectionStringSanitizer.StripSensitiveKeys(conn.ConnectionString);
            var hardcodedKeys = FindHardcodedServerDatabaseKeys(sanitized, skipServer: serverParameterized, skipDatabase: databaseParameterized);
            if (hardcodedKeys.Count > 0)
            {
                emit(
                    "SSIS005",
                    $"Connection Manager '{conn.ObjectName}' contains hardcoded connection property literal(s) ({string.Join(", ", hardcodedKeys)}) without a parameter/expression binding.",
                    nodeId: key,
                    refId: conn.RefId,
                    objectName: conn.ObjectName,
                    surface: "connections");
            }
        }
    }

    // -------------------------------------------------------------------------
    // SSIS006: Missing OnError event handler on multi-task packages (Info)
    // -------------------------------------------------------------------------
    private static void CheckRule006MissingOnErrorHandler(
        DtsxPackage package,
        List<ExecutableEntry> executables,
        EmitDiagnostic emit)
    {
        var activeControlFlowExecs = executables.Count(e => e.Surface == "controlFlow" && !e.Executable.Disabled);
        if (activeControlFlowExecs < 2) return;

        var hasPackageOnError = !package.DisableEventHandlers && package.EventHandlers.Any(eh =>
            !eh.Disabled
            && string.Equals(eh.EventName, "OnError", StringComparison.OrdinalIgnoreCase));

        if (!hasPackageOnError)
        {
            emit(
                "SSIS006",
                $"Multi-task package '{package.ObjectName}' ({activeControlFlowExecs} active tasks/containers) does not define an enabled package-level OnError event handler.",
                nodeId: !string.IsNullOrWhiteSpace(package.DtsId) ? package.DtsId : package.RefId,
                refId: package.RefId,
                objectName: package.ObjectName,
                surface: "package");
        }
    }

    // -------------------------------------------------------------------------
    // SSIS007: Protection-level drift between .dtproj and member .dtsx packages
    // -------------------------------------------------------------------------
    private static void CheckRule007ProtectionLevelDrift(
        DtsxPackage package,
        SsisProtectionLevel? projectProtectionLevel,
        EmitDiagnostic emit)
    {
        if (projectProtectionLevel is null) return;
        if (package.ProtectionLevel == projectProtectionLevel.Value) return;

        emit(
            "SSIS007",
            $"Package '{package.ObjectName}' uses ProtectionLevel '{package.ProtectionLevel}', which drifts from project ProtectionLevel '{projectProtectionLevel.Value}'.",
            nodeId: !string.IsNullOrWhiteSpace(package.DtsId) ? package.DtsId : package.RefId,
            refId: package.RefId,
            objectName: package.ObjectName,
            surface: "package");
    }

    // -------------------------------------------------------------------------
    // SSIS008: Broken lineageId / unconnected error outputs / type-narrowing truncation
    // -------------------------------------------------------------------------
    private static void CheckRule008DataFlowLineageAndErrors(
        List<ExecutableEntry> executables,
        EmitDiagnostic emit)
    {
        foreach (var entry in executables)
        {
            var df = entry.Executable.DataFlow;
            if (df is null) continue;
            var taskId = ResolveExecNodeId(entry.Executable);

            var lineage = DataFlowLineageEngine.Analyze(df, includeTraces: false);
            foreach (var diag in lineage.Diagnostics)
            {
                var natural = diag.Severity == DataFlowDiagnosticSeverity.Error
                    ? LinterSeverity.Error
                    : LinterSeverity.Warning;
                var comp = df.Components.FirstOrDefault(c =>
                    string.Equals(DataFlowComponentCatalog.ResolveComponentKey(c), diag.ComponentId, StringComparison.OrdinalIgnoreCase));
                emit(
                    "SSIS008",
                    $"[{diag.Code}] {diag.Message}",
                    nodeId: diag.ComponentId ?? taskId,
                    refId: comp?.RefId ?? entry.Executable.RefId,
                    objectName: comp?.Name ?? entry.Executable.ObjectName,
                    surface: "dataFlow",
                    parentTaskId: taskId,
                    naturalSeverity: natural);
            }

            // Detect unconnected redirected error outputs.
            var connectedOutputs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var path in df.Paths)
            {
                if (!string.IsNullOrWhiteSpace(path.StartId))
                    connectedOutputs.Add(path.StartId.Trim());
            }

            foreach (var comp in df.Components)
            {
                var redirectsError = ComponentRedirectsErrors(comp);
                if (!redirectsError) continue;

                var errorOutputs = comp.Outputs.Where(o => o.IsErrorOut).ToList();
                if (errorOutputs.Count == 0) continue;

                var anyConnected = errorOutputs.Any(o =>
                    (!string.IsNullOrWhiteSpace(o.RefId) && connectedOutputs.Contains(o.RefId.Trim()))
                    || (!string.IsNullOrWhiteSpace(o.Id) && connectedOutputs.Contains(o.Id.Trim()))
                    || connectedOutputs.Contains(DataFlowComponentCatalog.ResolveOutputKey(o)));

                if (!anyConnected)
                {
                    var compKey = DataFlowComponentCatalog.ResolveComponentKey(comp);
                    emit(
                        "SSIS008",
                        $"Component '{comp.Name}' in Data Flow '{entry.Executable.ObjectName}' redirects error/truncation rows (RD_RedirectRow), but its Error Output is not connected.",
                        nodeId: compKey,
                        refId: !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : entry.Executable.RefId,
                        objectName: comp.Name,
                        surface: "dataFlow",
                        parentTaskId: taskId,
                        naturalSeverity: LinterSeverity.Warning);
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // SSIS009: OLE DB Destination using non-Fast-Load OpenRowset access mode
    // -------------------------------------------------------------------------
    private static void CheckRule009OleDbDestinationFastLoad(
        List<ExecutableEntry> executables,
        EmitDiagnostic emit)
    {
        foreach (var entry in executables)
        {
            var df = entry.Executable.DataFlow;
            if (df is null) continue;
            var taskId = ResolveExecNodeId(entry.Executable);

            foreach (var comp in df.Components)
            {
                var (kind, _, _) = DataFlowComponentCatalog.Classify(comp);
                if (kind != "OleDbDestination") continue;

                var accessMode = DataFlowComponentCatalog.GetPropertyValue(comp, "AccessMode")?.Trim();
                // SSIS OLE DB Destination AccessMode: 0 = OpenRowset, 1 = OpenRowset From Variable, 3 = FastLoad, 4 = FastLoad From Variable.
                if (accessMode is "0" or "1"
                    || string.Equals(accessMode, "OpenRowset", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(accessMode, "OpenRowsetVariable", StringComparison.OrdinalIgnoreCase))
                {
                    var compKey = DataFlowComponentCatalog.ResolveComponentKey(comp);
                    emit(
                        "SSIS009",
                        $"OLE DB Destination '{comp.Name}' in Data Flow '{entry.Executable.ObjectName}' uses non-Fast-Load OpenRowset access mode (AccessMode={accessMode}). Switch to Fast Load (AccessMode=3) for bulk insert performance.",
                        nodeId: compKey,
                        refId: !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : entry.Executable.RefId,
                        objectName: comp.Name,
                        surface: "dataFlow",
                        parentTaskId: taskId);
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // SSIS010: Tier A script declaring known native/mixed-mode NuGet package IDs or local native .dll assets
    // -------------------------------------------------------------------------
    private static void CheckRule010TierANativeDependencies(
        DtsxPackage package,
        SsisLintContext ctx,
        List<ExecutableEntry> executables,
        EmitDiagnostic emit)
    {
        if (string.IsNullOrWhiteSpace(ctx.SolutionRoot) || string.IsNullOrWhiteSpace(ctx.PackageFullPath))
            return;

        string canonicalRoot;
        string resolvedPkgPath;
        try
        {
            canonicalRoot = SsisPathGuard.CanonicalizeRoot(ctx.SolutionRoot);
            resolvedPkgPath = SsisPathGuard.ResolveContainedPath(canonicalRoot, ctx.PackageFullPath);
        }
        catch (SsisCoreException)
        {
            return;
        }

        IReadOnlyList<SsisPackageScriptEntry> scripts;
        try
        {
            scripts = ExternalizedScriptStore.InspectPackageScripts(canonicalRoot, resolvedPkgPath, package);
        }
        catch (Exception)
        {
            return;
        }

        foreach (var script in scripts)
        {
            if (script.Manifest is null) continue;
            var tier = script.Manifest.Tier?.Trim();
            if (!string.IsNullOrEmpty(tier) && !string.Equals(tier, "tierA", StringComparison.OrdinalIgnoreCase))
                continue;

            var isComponent = script.Kind == SsisScriptKind.ScriptComponent;
            var surface = isComponent ? "dataFlow" : "controlFlow";
            var parentTaskId = ResolveScriptParentTaskId(executables, script);

            // 1. Check declared NuGet packages in varia.script.json.
            foreach (var pkgRef in script.Manifest.Packages)
            {
                if (IsKnownNativeNuGetPackage(pkgRef.Id))
                {
                    emit(
                        "SSIS010",
                        $"Tier A script '{script.DisplayName}' declares known native/mixed-mode NuGet package '{pkgRef.Id}'. Tier A (.NET Framework 4.7.2) cannot embed native binaries; migrate to Tier B or remove this dependency.",
                        nodeId: script.TargetId,
                        refId: script.TargetId,
                        objectName: script.DisplayName,
                        surface: surface,
                        parentTaskId: parentTaskId);
                }
            }

            // 2. Scan the externalized script folder (strictly contained via SsisPathGuard) for local native/mixed-mode DLLs.
            if (!script.Externalized || string.IsNullOrWhiteSpace(script.SourcePath)) continue;

            try
            {
                var scriptDir = SsisPathGuard.ResolveContainedPath(canonicalRoot, script.SourcePath);
                if (!Directory.Exists(scriptDir)) continue;

                var scanned = 0;
                var enumOptions = new EnumerationOptions
                {
                    RecurseSubdirectories = true,
                    AttributesToSkip = FileAttributes.ReparsePoint,
                    IgnoreInaccessible = true,
                    MaxRecursionDepth = 8,
                };
                foreach (var file in Directory.EnumerateFiles(scriptDir, "*", enumOptions))
                {
                    if (++scanned > MaxScriptFolderScanFiles) break;
                    var ext = Path.GetExtension(file);
                    if (!ext.Equals(".dll", StringComparison.OrdinalIgnoreCase)
                        && !ext.Equals(".so", StringComparison.OrdinalIgnoreCase)
                        && !ext.Equals(".dylib", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    // Ensure no symlink inside the script directory escapes canonicalRoot; skip individual invalid entries without aborting the scan.
                    if (!SsisPathGuard.TryResolveContainedPath(canonicalRoot, file, out var containedFile, out _))
                    {
                        continue;
                    }
                    var relName = Path.GetRelativePath(scriptDir, containedFile).Replace('\\', '/');
                    if (IsNativeOrMixedAsset(containedFile, relName))
                    {
                        emit(
                            "SSIS010",
                            $"Tier A script '{script.DisplayName}' contains local native or mixed-mode binary '{relName}'. Tier A cannot embed native DLLs cleanly; migrate to Tier B.",
                            nodeId: script.TargetId,
                            refId: script.TargetId,
                            objectName: script.DisplayName,
                            surface: surface,
                            parentTaskId: parentTaskId);
                    }
                }
            }
            catch (Exception)
            {
                // Ignore inaccessible/escaped paths safely in Restricted Mode.
            }
        }
    }

    // -------------------------------------------------------------------------
    // SSIS011: Lookup with FullCache + SELECT * or unhandled NoMatch output
    // -------------------------------------------------------------------------
    private static void CheckRule011LookupBestPractices(
        List<ExecutableEntry> executables,
        EmitDiagnostic emit)
    {
        foreach (var entry in executables)
        {
            var df = entry.Executable.DataFlow;
            if (df is null) continue;
            var taskId = ResolveExecNodeId(entry.Executable);

            var connectedOutputs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var path in df.Paths)
            {
                if (!string.IsNullOrWhiteSpace(path.StartId))
                    connectedOutputs.Add(path.StartId.Trim());
            }

            foreach (var comp in df.Components)
            {
                var (kind, _, _) = DataFlowComponentCatalog.Classify(comp);
                if (kind != "Lookup") continue;

                var compKey = DataFlowComponentCatalog.ResolveComponentKey(comp);
                var cacheType = DataFlowComponentCatalog.GetPropertyValue(comp, "CacheType")?.Trim();
                var isFullCache = string.IsNullOrEmpty(cacheType)
                    || cacheType == "0"
                    || string.Equals(cacheType, "Full", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(cacheType, "FullCache", StringComparison.OrdinalIgnoreCase);

                var connectionType = DataFlowComponentCatalog.GetPropertyValue(comp, "ConnectionType")?.Trim();
                var usesCacheConnection = connectionType == "1";
                var sql = DataFlowComponentCatalog.GetPropertyValue(comp, "SqlCommand");
                if (isFullCache && !usesCacheConnection && !string.IsNullOrWhiteSpace(sql) && ContainsSelectStar(sql!))
                {
                    emit(
                        "SSIS011",
                        $"Lookup '{comp.Name}' in Data Flow '{entry.Executable.ObjectName}' uses FullCache with SELECT *. Project only key and lookup columns to minimize memory usage.",
                        nodeId: compKey,
                        refId: !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : entry.Executable.RefId,
                        objectName: comp.Name,
                        surface: "dataFlow",
                        parentTaskId: taskId);
                }

                var noMatchBehavior = DataFlowComponentCatalog.GetPropertyValue(comp, "NoMatchBehavior")?.Trim();
                var redirectsNoMatch = noMatchBehavior == "1"
                    || string.Equals(noMatchBehavior, "SendRowsToNoMatchOutput", StringComparison.OrdinalIgnoreCase);
                if (redirectsNoMatch)
                {
                    var noMatchOut = comp.Outputs.FirstOrDefault(o =>
                        !o.IsErrorOut
                        && (o.Name.Contains("No Match", StringComparison.OrdinalIgnoreCase)
                            || o.Name.Contains("NoMatch", StringComparison.OrdinalIgnoreCase)));
                    if (noMatchOut is not null)
                    {
                        var isConnected = (!string.IsNullOrWhiteSpace(noMatchOut.RefId) && connectedOutputs.Contains(noMatchOut.RefId.Trim()))
                            || (!string.IsNullOrWhiteSpace(noMatchOut.Id) && connectedOutputs.Contains(noMatchOut.Id.Trim()))
                            || connectedOutputs.Contains(DataFlowComponentCatalog.ResolveOutputKey(noMatchOut));
                        if (!isConnected)
                        {
                            emit(
                                "SSIS011",
                                $"Lookup '{comp.Name}' in Data Flow '{entry.Executable.ObjectName}' redirects unmatched rows to the No Match Output, but that output is not connected.",
                                nodeId: compKey,
                                refId: !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : entry.Executable.RefId,
                                objectName: comp.Name,
                                surface: "dataFlow",
                                parentTaskId: taskId);
                        }
                    }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // SSIS012: Disabled task/container remaining in package (Info)
    // -------------------------------------------------------------------------
    private static void CheckRule012DisabledExecutables(
        List<ExecutableEntry> executables,
        EmitDiagnostic emit)
    {
        foreach (var entry in executables)
        {
            if (!entry.Executable.Disabled) continue;
            emit(
                "SSIS012",
                $"Executable '{entry.Executable.ObjectName}' is disabled and will be skipped at runtime.",
                nodeId: ResolveExecNodeId(entry.Executable),
                refId: entry.Executable.RefId,
                objectName: entry.Executable.ObjectName,
                surface: entry.Surface);
        }
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------
    internal static bool ContainsSelectStar(string sql)
    {
        if (string.IsNullOrWhiteSpace(sql)) return false;
        var stripped = StripSqlCommentsAndStringLiterals(sql);
        try
        {
            foreach (Match m in SelectStarRegex.Matches(stripped))
            {
                if (!IsInsideExistsSubquery(stripped, m.Index))
                {
                    return true;
                }
            }
            return false;
        }
        catch (RegexMatchTimeoutException)
        {
            return false;
        }
    }

    private static bool IsInsideExistsSubquery(string sql, int selectIndex)
    {
        var i = selectIndex - 1;
        while (i >= 0 && char.IsWhiteSpace(sql[i])) i--;
        if (i < 0 || sql[i] != '(') return false;
        i--;
        while (i >= 0 && char.IsWhiteSpace(sql[i])) i--;
        const string existsKeyword = "EXISTS";
        var end = i + 1;
        var start = end - existsKeyword.Length;
        if (start < 0) return false;
        if (!sql.AsSpan(start, existsKeyword.Length).Equals(existsKeyword.AsSpan(), StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }
        return start == 0 || !IsIdentChar(sql[start - 1]);
    }

    private static string StripSqlCommentsAndStringLiterals(string sql)
    {
        var sb = new StringBuilder(sql.Length);
        var i = 0;
        while (i < sql.Length)
        {
            var ch = sql[i];
            // Single-line comment --
            if (ch == '-' && i + 1 < sql.Length && sql[i + 1] == '-')
            {
                sb.Append(' ');
                i += 2;
                while (i < sql.Length && sql[i] != '\n') i++;
                continue;
            }
            // Block comment /* ... */
            if (ch == '/' && i + 1 < sql.Length && sql[i + 1] == '*')
            {
                sb.Append(' ');
                i += 2;
                while (i + 1 < sql.Length && !(sql[i] == '*' && sql[i + 1] == '/')) i++;
                if (i + 1 < sql.Length) i += 2;
                continue;
            }
            // String literal '...'
            if (ch == '\'')
            {
                sb.Append(' ');
                i++;
                while (i < sql.Length)
                {
                    if (sql[i] == '\'')
                    {
                        if (i + 1 < sql.Length && sql[i + 1] == '\'')
                        {
                            i += 2;
                            continue;
                        }
                        i++;
                        break;
                    }
                    i++;
                }
                continue;
            }
            sb.Append(ch);
            i++;
        }
        return sb.ToString();
    }

    private static Dictionary<string, string> BuildNonSensitiveVariableMap(DtsxPackage package)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var v in package.Variables)
        {
            if (v.Sensitive || v.RawEncryptedElement is not null) continue;
            var key = NormalizeVariableKey($"{v.Namespace}::{v.ObjectName}");
            if (!string.IsNullOrWhiteSpace(v.Value))
                map.TryAdd(key, v.Value);
            if (string.Equals(v.Namespace, "User", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrWhiteSpace(v.Value))
                map.TryAdd(NormalizeVariableKey(v.ObjectName), v.Value);
        }
        return map;
    }

    private static string NormalizeVariableKey(string raw) =>
        raw.Trim().TrimStart('@').Trim('[', ']').Trim();

    private static string ResolveExecNodeId(DtsxExecutable exec) =>
        !string.IsNullOrWhiteSpace(exec.DtsId)
            ? exec.DtsId
            : (!string.IsNullOrWhiteSpace(exec.RefId) ? exec.RefId : exec.ObjectName);

    private static string ResolveConnNodeId(ConnectionManagerDocument conn) =>
        !string.IsNullOrWhiteSpace(conn.DtsId)
            ? conn.DtsId
            : (!string.IsNullOrWhiteSpace(conn.RefId) ? conn.RefId : conn.ObjectName);

    private static string NormalizeGuid(string value) =>
        value.Trim().Trim('{', '}');

    private static List<ConnectionManagerDocument> FindReferencedConnectionsDirect(
        DtsxExecutable exec,
        IReadOnlyList<ConnectionManagerDocument> candidates)
    {
        var matches = new List<ConnectionManagerDocument>();
        var tokens = new List<string>();

        if (exec.DataFlow is not null)
        {
            foreach (var comp in exec.DataFlow.Components)
            {
                foreach (var c in comp.Connections)
                {
                    if (!string.IsNullOrWhiteSpace(c.ConnectionManagerId)) tokens.Add(c.ConnectionManagerId!);
                    if (!string.IsNullOrWhiteSpace(c.ConnectionManagerRefId)) tokens.Add(c.ConnectionManagerRefId!);
                }
            }
        }

        if (exec.RawObjectData is not null)
        {
            CollectConnectionTokensFromElement(exec.RawObjectData, tokens);
        }

        foreach (var extra in exec.ExtraObjectDataElements)
        {
            CollectConnectionTokensFromElement(extra, tokens);
        }

        if (tokens.Count == 0) return matches;

        foreach (var conn in candidates)
        {
            if (tokens.Any(t => TokenMatchesConnection(t, conn)))
            {
                matches.Add(conn);
            }
        }

        return matches;
    }

    private static List<ConnectionManagerDocument> FindReferencedConnectionsRecursive(
        DtsxExecutable exec,
        IReadOnlyList<ConnectionManagerDocument> candidates,
        int depth)
    {
        var found = new Dictionary<string, ConnectionManagerDocument>(StringComparer.OrdinalIgnoreCase);
        if (depth > MaxWalkDepth) return [];

        foreach (var c in FindReferencedConnectionsDirect(exec, candidates))
        {
            found.TryAdd(ResolveConnNodeId(c), c);
        }

        foreach (var child in exec.Executables)
        {
            if (child.Disabled) continue;
            foreach (var c in FindReferencedConnectionsRecursive(child, candidates, depth + 1))
            {
                found.TryAdd(ResolveConnNodeId(c), c);
            }
        }

        return [.. found.Values];
    }

    private static void CollectConnectionTokensFromElement(XElement root, List<string> tokens)
    {
        foreach (var el in root.DescendantsAndSelf())
        {
            if (ConnectionManagerDocument.IsSensitiveMarked(el)
                || el.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            foreach (var attr in el.Attributes())
            {
                var local = attr.Name.LocalName;
                if (local.Contains("Connection", StringComparison.OrdinalIgnoreCase)
                    && !local.Equals("ConnectionString", StringComparison.OrdinalIgnoreCase)
                    && !string.IsNullOrWhiteSpace(attr.Value))
                {
                    tokens.Add(attr.Value.Trim());
                }
            }
        }
    }

    private static bool TokenMatchesConnection(string token, ConnectionManagerDocument conn)
    {
        if (string.IsNullOrWhiteSpace(token)) return false;
        var trimmed = token.Trim();
        if (!string.IsNullOrWhiteSpace(conn.DtsId))
        {
            var g1 = NormalizeGuid(trimmed);
            var g2 = NormalizeGuid(conn.DtsId);
            if (g2.Length >= 32 && g1.Contains(g2, StringComparison.OrdinalIgnoreCase))
                return true;
        }
        if (!string.IsNullOrWhiteSpace(conn.RefId) && trimmed.Equals(conn.RefId, StringComparison.OrdinalIgnoreCase))
            return true;
        if (!string.IsNullOrWhiteSpace(conn.ObjectName))
        {
            if (trimmed.Equals(conn.ObjectName, StringComparison.OrdinalIgnoreCase))
                return true;
            if (trimmed.Contains($"[{conn.ObjectName}]", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    private static bool TryResolveExecIndex(Dictionary<string, int> lookup, string endpoint, out int index)
    {
        index = -1;
        if (string.IsNullOrWhiteSpace(endpoint)) return false;
        var trimmed = endpoint.Trim();
        if (lookup.TryGetValue(trimmed, out index)) return true;
        if (lookup.TryGetValue(NormalizeGuid(trimmed), out index)) return true;
        // Fallback: last segment of refId (Package\Task -> Task)
        var slash = trimmed.LastIndexOf('\\');
        if (slash >= 0 && slash + 1 < trimmed.Length && lookup.TryGetValue(trimmed[(slash + 1)..], out index))
            return true;
        return false;
    }

    private static bool IsReachable(List<int>[] adj, int start, int target)
    {
        var visited = new bool[adj.Length];
        var queue = new Queue<int>();
        queue.Enqueue(start);
        visited[start] = true;
        while (queue.Count > 0)
        {
            var cur = queue.Dequeue();
            foreach (var next in adj[cur])
            {
                if (next == target) return true;
                if (!visited[next])
                {
                    visited[next] = true;
                    queue.Enqueue(next);
                }
            }
        }
        return false;
    }

    private static void CollectPackageReferenceTexts(DtsxPackage package, List<string> texts)
    {
        foreach (var pe in package.PropertyExpressions)
        {
            if (!string.IsNullOrWhiteSpace(pe.Expression)) texts.Add(pe.Expression);
        }
        foreach (var v in package.Variables)
        {
            if (!v.Sensitive && !string.IsNullOrWhiteSpace(v.Expression)) texts.Add(v.Expression!);
        }
        foreach (var conn in package.ConnectionManagers)
        {
            foreach (var pe in conn.PropertyExpressions)
            {
                if (!string.IsNullOrWhiteSpace(pe.Expression)) texts.Add(pe.Expression);
            }
        }
        foreach (var pc in package.PrecedenceConstraints)
        {
            if (!string.IsNullOrWhiteSpace(pc.Expression)) texts.Add(pc.Expression!);
        }
        foreach (var unknown in package.UnknownElements)
        {
            CollectSafeXmlTexts(unknown, texts);
        }
        CollectExecutableReferenceTexts(package.Executables, texts, 0);
        CollectEventHandlerReferenceTexts(package.EventHandlers, texts, 1);
    }

    private static void CollectEventHandlerReferenceTexts(IReadOnlyList<DtsxEventHandler> eventHandlers, List<string> texts, int depth)
    {
        if (depth > MaxWalkDepth) return;
        foreach (var eh in eventHandlers)
        {
            foreach (var pe in eh.PropertyExpressions)
            {
                if (!string.IsNullOrWhiteSpace(pe.Expression)) texts.Add(pe.Expression);
            }
            foreach (var v in eh.Variables)
            {
                if (!v.Sensitive && !string.IsNullOrWhiteSpace(v.Expression)) texts.Add(v.Expression!);
            }
            foreach (var pc in eh.PrecedenceConstraints)
            {
                if (!string.IsNullOrWhiteSpace(pc.Expression)) texts.Add(pc.Expression!);
            }
            foreach (var (_, val) in eh.UnknownAttributes)
            {
                if (!string.IsNullOrWhiteSpace(val)) texts.Add(val);
            }
            foreach (var unknown in eh.UnknownElements)
            {
                CollectSafeXmlTexts(unknown, texts);
            }
            CollectExecutableReferenceTexts(eh.Executables, texts, depth);
        }
    }

    private static void CollectExecutableReferenceTexts(IReadOnlyList<DtsxExecutable> executables, List<string> texts, int depth)
    {
        if (depth > MaxWalkDepth) return;
        foreach (var exec in executables)
        {
            foreach (var pe in exec.PropertyExpressions)
            {
                if (!string.IsNullOrWhiteSpace(pe.Expression)) texts.Add(pe.Expression);
            }
            foreach (var v in exec.Variables)
            {
                if (!v.Sensitive && !string.IsNullOrWhiteSpace(v.Expression)) texts.Add(v.Expression!);
            }
            foreach (var pc in exec.PrecedenceConstraints)
            {
                if (!string.IsNullOrWhiteSpace(pc.Expression)) texts.Add(pc.Expression!);
            }
            foreach (var (_, val) in exec.UnknownAttributes)
            {
                if (!string.IsNullOrWhiteSpace(val)) texts.Add(val);
            }
            if (exec.RawObjectData is not null)
            {
                CollectSafeXmlTexts(exec.RawObjectData, texts);
            }
            foreach (var extra in exec.ExtraObjectDataElements)
            {
                CollectSafeXmlTexts(extra, texts);
            }
            foreach (var unknown in exec.UnknownElements)
            {
                CollectSafeXmlTexts(unknown, texts);
            }
            if (exec.DataFlow is not null)
            {
                foreach (var comp in exec.DataFlow.Components)
                {
                    foreach (var c in comp.Connections)
                    {
                        if (!string.IsNullOrWhiteSpace(c.ConnectionManagerId)) texts.Add(c.ConnectionManagerId!);
                        if (!string.IsNullOrWhiteSpace(c.ConnectionManagerRefId)) texts.Add(c.ConnectionManagerRefId!);
                    }
                    foreach (var prop in comp.Properties)
                    {
                        if (string.Equals(prop.State, "encrypted", StringComparison.OrdinalIgnoreCase)) continue;
                        if (!string.IsNullOrWhiteSpace(prop.Value)) texts.Add(prop.Value!);
                        if (prop.RawElement is not null) CollectSafeXmlTexts(prop.RawElement, texts);
                    }
                    foreach (var input in comp.Inputs)
                    {
                        foreach (var u in input.UnknownElements) CollectSafeXmlTexts(u, texts);
                        foreach (var col in input.InputColumns)
                        {
                            foreach (var u in col.UnknownElements) CollectSafeXmlTexts(u, texts);
                        }
                    }
                    foreach (var output in comp.Outputs)
                    {
                        foreach (var u in output.UnknownElements) CollectSafeXmlTexts(u, texts);
                        foreach (var col in output.OutputColumns)
                        {
                            foreach (var u in col.UnknownElements) CollectSafeXmlTexts(u, texts);
                        }
                    }
                    foreach (var u in comp.UnknownElements) CollectSafeXmlTexts(u, texts);
                }
            }

            CollectExecutableReferenceTexts(exec.Executables, texts, depth + 1);
            CollectEventHandlerReferenceTexts(exec.EventHandlers, texts, depth + 1);
        }
    }

    private static void CollectSafeXmlTexts(XElement root, List<string> texts)
    {
        foreach (var el in root.DescendantsAndSelf())
        {
            if (ConnectionManagerDocument.IsSensitiveMarked(el)
                || el.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
                || el.Name.LocalName.Equals("Password", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            foreach (var attr in el.Attributes())
            {
                var local = attr.Name.LocalName;
                if (local.Equals("ConnectionString", StringComparison.OrdinalIgnoreCase)
                    || local.Equals("Salt", StringComparison.OrdinalIgnoreCase)
                    || local.Equals("IV", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (!string.IsNullOrWhiteSpace(attr.Value))
                {
                    texts.Add(attr.Value);
                }
            }
            if (!el.HasElements && !string.IsNullOrWhiteSpace(el.Value))
            {
                texts.Add(el.Value);
            }
        }
    }

    private static bool IsVariableReferenced(DtsxVariable variable, List<string> corpus, DtsxPackage package)
    {
        var name = variable.ObjectName;
        var qualified = string.IsNullOrWhiteSpace(variable.Namespace)
            ? name
            : $"{variable.Namespace}::{name}";

        // Ignore self-expression when checking references.
        foreach (var text in corpus)
        {
            if (variable.Expression is not null && ReferenceEquals(text, variable.Expression))
                continue;

            if (text.Contains(qualified, StringComparison.OrdinalIgnoreCase))
                return true;
            if (text.Contains($"@[{name}]", StringComparison.OrdinalIgnoreCase))
                return true;
            if (text.Contains($"@[{qualified}]", StringComparison.OrdinalIgnoreCase))
                return true;
            // Script Task / Script Component comma-separated variable lists or exact variable name attributes
            if (MatchesWholeToken(text, name))
                return true;
        }

        // Check other variables' expressions explicitly in case ReferenceEquals skipped something identical.
        foreach (var other in package.Variables)
        {
            if (ReferenceEquals(other, variable) || other.Sensitive || string.IsNullOrWhiteSpace(other.Expression))
                continue;
            if (other.Expression!.Contains(qualified, StringComparison.OrdinalIgnoreCase)
                || other.Expression.Contains($"@[{name}]", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    private static bool MatchesWholeToken(string text, string token)
    {
        var idx = 0;
        while ((idx = text.IndexOf(token, idx, StringComparison.OrdinalIgnoreCase)) >= 0)
        {
            var beforeOk = idx == 0 || !IsIdentChar(text[idx - 1]);
            var afterIdx = idx + token.Length;
            var afterOk = afterIdx >= text.Length || !IsIdentChar(text[afterIdx]);
            if (beforeOk && afterOk)
            {
                // Avoid false positives when the token appears inside a longer SQL sentence unless it's a variable-style context (exact match, CSV, ::, [, Dts.Variables["..."]).
                if (text.Trim().Equals(token, StringComparison.OrdinalIgnoreCase))
                    return true;
                if (idx > 0 && text[idx - 1] is ':' or '[' or ',' or '"' or '\'')
                    return true;
                if (afterIdx < text.Length && text[afterIdx] is ']' or ',' or '"' or '\'')
                    return true;
            }
            idx = afterIdx;
        }
        return false;
    }

    private static bool IsIdentChar(char ch) => char.IsLetterOrDigit(ch) || ch == '_';

    private static bool IsConnectionReferencedInPackage(
        DtsxPackage package,
        ConnectionManagerDocument conn,
        List<string> corpus)
    {
        var candidates = new[] { conn };
        var stack = new Stack<DtsxExecutable>(package.Executables);
        foreach (var eh in package.EventHandlers)
        {
            foreach (var e in eh.Executables) stack.Push(e);
        }

        var visited = 0;
        while (stack.Count > 0 && visited < 4096)
        {
            visited++;
            var exec = stack.Pop();
            if (FindReferencedConnectionsDirect(exec, candidates).Count > 0)
                return true;
            foreach (var child in exec.Executables) stack.Push(child);
            foreach (var eh in exec.EventHandlers)
            {
                foreach (var e in eh.Executables) stack.Push(e);
            }
        }

        // Check <DTS:LogProviders> and other package-level unknown elements (e.g. DTS:ConfigString referencing a connection by name or GUID).
        foreach (var unknown in package.UnknownElements)
        {
            foreach (var el in unknown.DescendantsAndSelf())
            {
                if (!el.Name.LocalName.Equals("LogProvider", StringComparison.OrdinalIgnoreCase)) continue;
                var configStr = el.Attributes().FirstOrDefault(a => a.Name.LocalName.Equals("ConfigString", StringComparison.OrdinalIgnoreCase))?.Value;
                if (!string.IsNullOrWhiteSpace(configStr) && TokenMatchesConnection(configStr, conn))
                {
                    return true;
                }
            }
        }

        // Also check corpus for GUID or RefId references (e.g. logging providers / custom tasks).
        var normGuid = !string.IsNullOrWhiteSpace(conn.DtsId) ? NormalizeGuid(conn.DtsId) : null;
        foreach (var text in corpus)
        {
            if (normGuid is { Length: >= 32 } && text.Contains(normGuid, StringComparison.OrdinalIgnoreCase))
                return true;
            if (!string.IsNullOrWhiteSpace(conn.RefId) && text.Contains(conn.RefId, StringComparison.OrdinalIgnoreCase))
                return true;
        }

        return false;
    }

    private static List<string> FindHardcodedServerDatabaseKeys(
        string sanitizedConnectionString,
        bool skipServer = false,
        bool skipDatabase = false)
    {
        var found = new List<string>();
        foreach (var seg in ConnectionStringSanitizer.SplitSegments(sanitizedConnectionString))
        {
            if (!ConnectionStringSanitizer.TryParseSegment(seg, out var key, out var rawVal, out _)) continue;
            var value = ConnectionStringSanitizer.UnquoteValue(rawVal);
            if (string.IsNullOrWhiteSpace(value)) continue;
            if (value.StartsWith("@[", StringComparison.Ordinal)) continue;

            if ((!skipServer && ServerConnKeys.Contains(key))
                || (!skipDatabase && DatabaseConnKeys.Contains(key)))
            {
                if (!found.Contains(key, StringComparer.OrdinalIgnoreCase))
                {
                    found.Add(key);
                }
            }
        }
        return found;
    }

    private static bool ComponentRedirectsErrors(DtsxPipelineComponent comp)
    {
        foreach (var input in comp.Inputs)
        {
            if (IsRedirectRow(input.ErrorRowDisposition)) return true;
            if (HasRedirectAttr(input.UnknownAttributes)) return true;
            foreach (var col in input.InputColumns)
            {
                if (HasRedirectAttr(col.UnknownAttributes)) return true;
            }
        }
        foreach (var output in comp.Outputs)
        {
            if (output.IsErrorOut) continue;
            if (HasRedirectAttr(output.UnknownAttributes)) return true;
            foreach (var col in output.OutputColumns)
            {
                if (HasRedirectAttr(col.UnknownAttributes)) return true;
            }
        }
        return false;
    }

    private static bool HasRedirectAttr(Dictionary<XName, string> attrs)
    {
        foreach (var (name, val) in attrs)
        {
            if ((name.LocalName.Equals("errorRowDisposition", StringComparison.OrdinalIgnoreCase)
                 || name.LocalName.Equals("truncationRowDisposition", StringComparison.OrdinalIgnoreCase))
                && IsRedirectRow(val))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsRedirectRow(string? disposition) =>
        string.Equals(disposition?.Trim(), "RD_RedirectRow", StringComparison.OrdinalIgnoreCase);

    private static bool IsKnownNativeNuGetPackage(string packageId)
    {
        if (string.IsNullOrWhiteSpace(packageId)) return false;
        var trimmed = packageId.Trim();
        if (trimmed.Contains(".NativeAssets", StringComparison.OrdinalIgnoreCase)
            || trimmed.Contains(".NativeBinaries", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        foreach (var prefix in KnownNativeNuGetPrefixes)
        {
            if (trimmed.Equals(prefix, StringComparison.OrdinalIgnoreCase)
                || trimmed.StartsWith(prefix + ".", StringComparison.OrdinalIgnoreCase)
                || (prefix.EndsWith('.') && trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsNativeOrMixedAsset(string filePath, string relativePath)
    {
        var fileName = Path.GetFileName(filePath);
        if (KnownNativeDllNames.Contains(fileName)
            || filePath.EndsWith(".so", StringComparison.OrdinalIgnoreCase)
            || filePath.EndsWith(".dylib", StringComparison.OrdinalIgnoreCase)
            || relativePath.Contains("/native/", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        try
        {
            using var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (stream.Length <= 0 || stream.Length > MaxPeInspectBytes)
            {
                // Skip oversized binaries without exhausting RAM during offline lint.
                return false;
            }
            using var pe = new PEReader(stream, PEStreamOptions.PrefetchMetadata);
            if (!pe.HasMetadata || pe.PEHeaders.CorHeader is null)
            {
                return true;
            }
            var flags = pe.PEHeaders.CorHeader.Flags;
            return (flags & CorFlags.ILOnly) == 0;
        }
        catch (Exception error) when (error is BadImageFormatException or InvalidOperationException or IOException)
        {
            return true;
        }
    }

    private static string? ResolveScriptParentTaskId(List<ExecutableEntry> executables, SsisPackageScriptEntry script)
    {
        if (script.Kind != SsisScriptKind.ScriptComponent) return null;
        foreach (var entry in executables)
        {
            var df = entry.Executable.DataFlow;
            if (df is null) continue;
            if (df.Components.Any(c =>
                string.Equals(DataFlowComponentCatalog.ResolveComponentKey(c), script.TargetId, StringComparison.OrdinalIgnoreCase)
                || string.Equals(c.RefId, script.TargetId, StringComparison.OrdinalIgnoreCase)
                || string.Equals(c.Id, script.TargetId, StringComparison.OrdinalIgnoreCase)
                || string.Equals(c.Name, script.DisplayName, StringComparison.OrdinalIgnoreCase)))
            {
                return ResolveExecNodeId(entry.Executable);
            }
        }
        return null;
    }
}
