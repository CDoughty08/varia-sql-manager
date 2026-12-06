using System.Globalization;
using System.Text.RegularExpressions;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Core.Portability;
using Varia.Ssis.Engine.Tasks;
using Varia.Ssis.Engine.Telemetry;

namespace Varia.Ssis.Engine.ControlFlow;

public sealed record HybridVariableValue(
    string DataType,
    object? Value);

public sealed record HybridRemoteTaskRequest(
    string RunId,
    string ExecutableId,
    string ExecutableRefId,
    string ExecutableName,
    string CreationName,
    string? ParentNodeId,
    int IterationIndex,
    IReadOnlyDictionary<string, HybridVariableValue> VariableOverrides,
    IReadOnlyDictionary<string, HybridVariableValue> ParameterOverrides);

public sealed record HybridRemoteLogEntry(
    string Level,
    string Source,
    string Message,
    long? Code = null,
    long? Rows = null);

public sealed record HybridRemotePathRowCount(
    string? PathId,
    string? PathName,
    string? SourceName,
    string? DestName,
    long Rows,
    bool Active);

public sealed record HybridRemoteTaskResult(
    bool Succeeded,
    bool Cancelled,
    string HostOrigin,
    long DurationMs = 0,
    string? ErrorMessage = null,
    int? ErrorCode = null,
    long? RowsProcessed = null,
    IReadOnlyDictionary<string, HybridVariableValue>? VariableMutations = null,
    IReadOnlyList<HybridRemoteLogEntry>? Logs = null,
    IReadOnlyList<HybridRemotePathRowCount>? PathRowCounts = null);

/// <summary>
/// Opt-in callback interface wired into <see cref="SsisEngineExecutor"/> and <c>Varia.Ssis.Runner</c>
/// for Task-Level Hybrid Split Execution (Phase 8F). When Control Flow reaches a <c>windowsRequired</c>
/// leaf executable (never a parent container), the engine snapshots current serializable non-sensitive
/// variables/parameters, dispatches a targeted <c>scope: 'container'</c> run to the paired Windows host,
/// streams host-tagged telemetry, and merges returned non-sensitive <c>ReadWrite</c> variable mutations.
/// </summary>
public interface IHybridRemoteTaskProxy
{
    string RemoteHostLabel { get; }

    bool ShouldProxyLeaf(DtsxExecutable executable, SsisExecutionRuntimeState state);

    Task<HybridRemoteTaskResult> ExecuteLeafAsync(
        HybridRemoteTaskRequest request,
        CancellationToken cancellationToken);
}

public sealed record HybridLeafExecutionOutcome(
    SsisTaskExecutionOutcome Outcome,
    string HostOrigin,
    bool Cancelled);

/// <summary>
/// Executes a single Windows-only leaf task via an <see cref="IHybridRemoteTaskProxy"/> while enforcing
/// strict leaf-only dispatch, sensitive variable non-leakage, bounded scalar serialization, telemetry
/// origin tagging (<c>Remote: &lt;host&gt;</c>), and cancellation propagation.
/// </summary>
public static partial class HybridTaskProxyExecutor
{
    public const string LocalHostOrigin = "Local .NET";
    public const int MaxSnapshotVariables = 256;
    public const int MaxSnapshotParameters = 256;
    public const int MaxOverrideNameChars = 128;
    public const int MaxOverrideValueChars = 65_536;

    [GeneratedRegex(@"(?i)(password|passwd|(?<![a-z])pwd(?![a-z])|secret|token|key|connection\s*string|connstr|credential|bearer)", RegexOptions.CultureInvariant)]
    private static partial Regex SensitiveVariableNameRegex();

    [GeneratedRegex(@"(?i)(?:^|;)\s*(?:Password|Pwd|AccountKey|SharedAccessKey|ClientSecret|Client\s*Secret|Access\s*Token)\s*=", RegexOptions.CultureInvariant)]
    private static partial Regex SensitiveInlineValueRegex();

    public static string FormatRemoteHostOrigin(string? remoteHostLabel)
    {
        var trimmed = remoteHostLabel?.Trim() ?? string.Empty;
        if (trimmed.Length == 0) return "Remote: Windows Host";
        if (trimmed.StartsWith("Remote:", StringComparison.OrdinalIgnoreCase))
            return trimmed;
        return $"Remote: {trimmed}";
    }

    public static bool IsContainerExecutable(DtsxExecutable exec) =>
        SsisPortabilityAnalyzer.IsContainerExecutable(exec);

    public static bool IsSensitiveVariableName(string? name) =>
        !string.IsNullOrWhiteSpace(name) && SensitiveVariableNameRegex().IsMatch(name);

    public static (IReadOnlyDictionary<string, HybridVariableValue> VariableOverrides, IReadOnlyDictionary<string, HybridVariableValue> ParameterOverrides)
        SnapshotVariablesForRemote(SsisVariableScope scope, SsisExecutionRuntimeState state)
    {
        ArgumentNullException.ThrowIfNull(scope);
        ArgumentNullException.ThrowIfNull(state);

        var varOverrides = new Dictionary<string, HybridVariableValue>(StringComparer.OrdinalIgnoreCase);
        var paramOverrides = new Dictionary<string, HybridVariableValue>(StringComparer.OrdinalIgnoreCase);

        foreach (var v in scope.GetAllVisibleVariables())
        {
            if (v.Sensitive || IsSensitiveVariableName(v.Name))
                continue;
            if (string.Equals(v.Namespace, "System", StringComparison.OrdinalIgnoreCase))
                continue;

            var qualified = v.QualifiedName;
            if (qualified.Length == 0 || qualified.Length > MaxOverrideNameChars)
                continue;

            object? resolved;
            try
            {
                resolved = state.TryGetVariableValue(scope, qualified, out var val) ? val : v.Value;
            }
            catch
            {
                resolved = v.Value;
            }

            if (!TrySerializeScalar(v.DataType, resolved, out var serialized))
                continue;

            if (string.Equals(v.Namespace, "$Project", StringComparison.OrdinalIgnoreCase)
                || string.Equals(v.Namespace, "$Package", StringComparison.OrdinalIgnoreCase))
            {
                if (paramOverrides.Count < MaxSnapshotParameters)
                {
                    paramOverrides[qualified] = serialized;
                }
            }
            else if (string.Equals(v.Namespace, "User", StringComparison.OrdinalIgnoreCase))
            {
                if (v.ReadOnly || v.EvaluateAsExpression)
                    continue;
                if (varOverrides.Count < MaxSnapshotVariables)
                {
                    varOverrides[qualified] = serialized;
                }
            }
        }

        return (varOverrides, paramOverrides);
    }

    public static int MergeVariableMutations(
        SsisVariableScope scope,
        SsisExecutionRuntimeState state,
        IReadOnlyDictionary<string, HybridVariableValue>? mutations)
    {
        ArgumentNullException.ThrowIfNull(scope);
        ArgumentNullException.ThrowIfNull(state);

        if (mutations is null || mutations.Count == 0) return 0;

        var applied = 0;
        foreach (var (rawKey, spec) in mutations)
        {
            var (ns, name) = SsisVariableScope.ParseVariableName(rawKey);
            if (string.IsNullOrEmpty(name)) continue;

            // Only merge non-sensitive ReadWrite User::* variables (never System::*, $Project::*, $Package::*).
            if (!string.IsNullOrEmpty(ns) && !string.Equals(ns, "User", StringComparison.OrdinalIgnoreCase))
                continue;
            if (IsSensitiveVariableName(name))
                continue;

            if (!scope.TryResolve("User", name, out var variable) || variable is null)
                continue;
            if (variable.Sensitive || variable.ReadOnly || variable.EvaluateAsExpression)
                continue;
            if (variable.DataType.Kind is SsisDataTypeKind.Unknown or SsisDataTypeKind.Bytes or SsisDataTypeKind.Image)
                continue;

            if (spec.Value is string s && (s.Length > MaxOverrideValueChars || SensitiveInlineValueRegex().IsMatch(s)))
                continue;

            var coerced = CoerceRemoteValue(spec, variable.DataType);
            state.SetVariableValue(scope, variable.QualifiedName, coerced, allowSystemWrite: false);
            applied++;
        }

        return applied;
    }

    public static async Task<HybridLeafExecutionOutcome> ExecuteLeafAsync(
        DtsxExecutable exec,
        string nodeId,
        string? parentNodeId,
        int iterationIndex,
        SsisVariableScope scope,
        SsisExecutionRuntimeState state,
        IHybridRemoteTaskProxy proxy,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(exec);
        ArgumentNullException.ThrowIfNull(scope);
        ArgumentNullException.ThrowIfNull(state);
        ArgumentNullException.ThrowIfNull(proxy);

        if (IsContainerExecutable(exec))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.UnsupportedTask,
                $"Hybrid split execution cannot proxy parent container '{exec.ObjectName}' ({exec.CreationName}) remotely; only leaf executables may be proxied.");
        }

        cancellationToken.ThrowIfCancellationRequested();

        var hostOrigin = FormatRemoteHostOrigin(proxy.RemoteHostLabel);
        var (varOverrides, paramOverrides) = SnapshotVariablesForRemote(scope, state);

        state.Telemetry.EmitLog(
            "info",
            exec.ObjectName,
            $"Dispatching Windows-only leaf task '{exec.ObjectName}' to {hostOrigin} (scope: container, {varOverrides.Count} variable(s), {paramOverrides.Count} parameter(s)).",
            hostOrigin: hostOrigin);

        var request = new HybridRemoteTaskRequest(
            RunId: state.Options.RunId ?? state.ExecutionInstanceGuid,
            ExecutableId: !string.IsNullOrWhiteSpace(exec.DtsId) ? exec.DtsId : nodeId,
            ExecutableRefId: exec.RefId,
            ExecutableName: exec.ObjectName,
            CreationName: exec.CreationName,
            ParentNodeId: parentNodeId,
            IterationIndex: Math.Max(1, iterationIndex),
            VariableOverrides: varOverrides,
            ParameterOverrides: paramOverrides);

        var result = await proxy.ExecuteLeafAsync(request, cancellationToken).ConfigureAwait(false);
        var effectiveOrigin = !string.IsNullOrWhiteSpace(result.HostOrigin)
            ? FormatRemoteHostOrigin(result.HostOrigin)
            : hostOrigin;

        if (result.Logs is { Count: > 0 })
        {
            foreach (var entry in result.Logs)
            {
                state.Telemetry.EmitLog(
                    entry.Level,
                    string.IsNullOrWhiteSpace(entry.Source) ? exec.ObjectName : entry.Source,
                    entry.Message,
                    code: entry.Code,
                    rows: entry.Rows,
                    hostOrigin: effectiveOrigin);
            }
        }

        if (result.PathRowCounts is { Count: > 0 })
        {
            foreach (var rc in result.PathRowCounts)
            {
                state.Telemetry.RecordPathRowCount(
                    rc.PathId,
                    rc.PathName,
                    rc.SourceName,
                    rc.DestName,
                    rc.Rows,
                    rc.Active);
            }
        }

        if (result.Cancelled || cancellationToken.IsCancellationRequested)
        {
            return new HybridLeafExecutionOutcome(
                Outcome: SsisTaskExecutionOutcome.Failure(result.ErrorMessage ?? $"Remote leaf task '{exec.ObjectName}' was cancelled."),
                HostOrigin: effectiveOrigin,
                Cancelled: true);
        }

        var mergedCount = MergeVariableMutations(scope, state, result.VariableMutations);
        if (mergedCount > 0)
        {
            state.Telemetry.EmitLog(
                "info",
                exec.ObjectName,
                $"Synchronized {mergedCount} non-sensitive ReadWrite variable mutation(s) back from {effectiveOrigin}.",
                hostOrigin: effectiveOrigin);
        }

        var taskOutcome = result.Succeeded
            ? SsisTaskExecutionOutcome.Success(result.RowsProcessed)
            : SsisTaskExecutionOutcome.Failure(result.ErrorMessage ?? $"Remote leaf task '{exec.ObjectName}' failed on {effectiveOrigin}.", result.ErrorCode);

        return new HybridLeafExecutionOutcome(taskOutcome, effectiveOrigin, Cancelled: false);
    }

    internal static bool TrySerializeScalar(SsisDataType dataType, object? value, out HybridVariableValue serialized)
    {
        serialized = default!;
        if (dataType.Kind is SsisDataTypeKind.Unknown or SsisDataTypeKind.Bytes or SsisDataTypeKind.Image)
            return false;

        if (value is null || value == DBNull.Value)
        {
            var dtToken = MapDataTypeToken(dataType);
            if (dtToken is null) return false;
            serialized = new HybridVariableValue(dtToken, null);
            return true;
        }

        if (value is SsisValue sv)
        {
            if (sv.IsNull)
            {
                var dtToken = MapDataTypeToken(sv.DataType);
                if (dtToken is null) return false;
                serialized = new HybridVariableValue(dtToken, null);
                return true;
            }
            value = sv.RawValue;
        }

        switch (value)
        {
            case bool b:
                serialized = new HybridVariableValue("Boolean", b);
                return true;
            case sbyte sb:
                serialized = new HybridVariableValue("SByte", (long)sb);
                return true;
            case byte by:
                serialized = new HybridVariableValue("Byte", (long)by);
                return true;
            case short s16:
                serialized = new HybridVariableValue("Int16", (long)s16);
                return true;
            case ushort u16:
                serialized = new HybridVariableValue("UInt16", (long)u16);
                return true;
            case int i32:
                serialized = new HybridVariableValue("Int32", (long)i32);
                return true;
            case uint u32:
                serialized = new HybridVariableValue("UInt32", (long)u32);
                return true;
            case long i64:
                serialized = new HybridVariableValue("Int64", i64);
                return true;
            case ulong u64 when u64 <= long.MaxValue:
                serialized = new HybridVariableValue("UInt64", (long)u64);
                return true;
            case float f when !float.IsNaN(f) && !float.IsInfinity(f):
                serialized = new HybridVariableValue("Single", (double)f);
                return true;
            case double d when !double.IsNaN(d) && !double.IsInfinity(d):
                serialized = new HybridVariableValue("Double", d);
                return true;
            case decimal dec:
                serialized = new HybridVariableValue("Decimal", dec.ToString(CultureInfo.InvariantCulture));
                return true;
            case DateTime dt:
                serialized = new HybridVariableValue("DateTime", dt.ToString("O", CultureInfo.InvariantCulture));
                return true;
            case Guid g:
                serialized = new HybridVariableValue("Guid", g.ToString("D"));
                return true;
            case char ch:
                serialized = new HybridVariableValue("Char", ch.ToString());
                return true;
            case string str:
                if (str.Length > MaxOverrideValueChars) return false;
                if (SensitiveInlineValueRegex().IsMatch(str)) return false;
                serialized = new HybridVariableValue("String", str);
                return true;
            default:
                return false;
        }
    }

    private static string? MapDataTypeToken(SsisDataType dt) => dt.Kind switch
    {
        SsisDataTypeKind.Bool => "Boolean",
        SsisDataTypeKind.I1 => "SByte",
        SsisDataTypeKind.UI1 => "Byte",
        SsisDataTypeKind.I2 => "Int16",
        SsisDataTypeKind.UI2 => "UInt16",
        SsisDataTypeKind.I4 => "Int32",
        SsisDataTypeKind.UI4 => "UInt32",
        SsisDataTypeKind.I8 => "Int64",
        SsisDataTypeKind.UI8 => "UInt64",
        SsisDataTypeKind.R4 => "Single",
        SsisDataTypeKind.R8 => "Double",
        SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric or SsisDataTypeKind.Cy => "Decimal",
        SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.DbTimestampOffset => "DateTime",
        SsisDataTypeKind.Guid => "Guid",
        SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText => "String",
        _ => null,
    };

    private static object? CoerceRemoteValue(HybridVariableValue spec, SsisDataType targetType)
    {
        if (spec.Value is null) return null;
        return targetType.Kind switch
        {
            SsisDataTypeKind.Bool => spec.Value is bool b ? b : Convert.ToBoolean(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.I1 => Convert.ToSByte(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.UI1 => Convert.ToByte(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.I2 => Convert.ToInt16(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.UI2 => Convert.ToUInt16(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.I4 => Convert.ToInt32(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.UI4 => Convert.ToUInt32(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.I8 => Convert.ToInt64(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.UI8 => Convert.ToUInt64(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.R4 => Convert.ToSingle(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.R8 => Convert.ToDouble(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric or SsisDataTypeKind.Cy => Convert.ToDecimal(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.DbTimestampOffset =>
                spec.Value is string ds ? DateTime.Parse(ds, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind) : Convert.ToDateTime(spec.Value, CultureInfo.InvariantCulture),
            SsisDataTypeKind.Guid => spec.Value is string gs ? Guid.Parse(gs) : spec.Value,
            _ => Convert.ToString(spec.Value, CultureInfo.InvariantCulture) ?? string.Empty,
        };
    }
}
