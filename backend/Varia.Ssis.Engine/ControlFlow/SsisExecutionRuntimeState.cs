using System.Globalization;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Engine.Connections;
using Varia.Ssis.Engine.Telemetry;

namespace Varia.Ssis.Engine.ControlFlow;

public sealed class SsisRuntimeVariable
{
    private readonly object _valueGate = new();
    private object? _value;

    public required string Namespace { get; init; }
    public required string Name { get; init; }
    public string? DtsId { get; init; }
    public SsisDataType DataType { get; set; }
    public object? Value
    {
        get { lock (_valueGate) return _value; }
        set { lock (_valueGate) _value = value; }
    }
    public bool Sensitive { get; init; }
    public bool ReadOnly { get; init; }
    public bool EvaluateAsExpression { get; init; }
    public string? Expression { get; init; }
    public bool RaiseChangedEvent { get; init; }

    public string QualifiedName => string.IsNullOrEmpty(Namespace) ? Name : $"{Namespace}::{Name}";

    public SsisValue ToSsisValue()
    {
        var current = Value;
        if (current is null) return SsisValue.Null(DataType);
        if (current is SsisValue sv) return sv;
        return new SsisValue(DataType, current);
    }
}

public sealed class SsisVariableScope
{
    private readonly object _gate = new();
    private readonly Dictionary<string, SsisRuntimeVariable> _variables = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, SsisRuntimeVariable> _variablesByDtsId = new(StringComparer.OrdinalIgnoreCase);

    public SsisVariableScope(string scopeName, SsisVariableScope? parent = null)
    {
        ScopeName = scopeName;
        Parent = parent;
    }

    public string ScopeName { get; }
    public SsisVariableScope? Parent { get; }

    public void Define(SsisRuntimeVariable variable)
    {
        ArgumentNullException.ThrowIfNull(variable);
        lock (_gate)
        {
            _variables[variable.QualifiedName] = variable;
            var normalizedId = NormalizeDtsId(variable.DtsId);
            if (normalizedId is not null)
            {
                _variablesByDtsId[normalizedId] = variable;
            }
        }
    }

    public bool TryResolveByDtsId(string rawDtsId, out SsisRuntimeVariable? variable)
    {
        var normalizedId = NormalizeDtsId(rawDtsId);
        if (normalizedId is not null)
        {
            for (var cur = this; cur is not null; cur = cur.Parent)
            {
                lock (cur._gate)
                {
                    if (cur._variablesByDtsId.TryGetValue(normalizedId, out variable))
                    {
                        return true;
                    }
                }
            }
        }

        variable = null;
        return false;
    }

    public static string? NormalizeDtsId(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var trimmed = raw.Trim().Trim('{', '}');
        return Guid.TryParse(trimmed, out var guid) ? guid.ToString("D") : null;
    }

    public bool TryGetLocal(string qualifiedName, out SsisRuntimeVariable? variable)
    {
        lock (_gate)
        {
            return _variables.TryGetValue(qualifiedName, out variable);
        }
    }

    public bool TryResolve(string rawName, out SsisRuntimeVariable? variable)
    {
        if (TryResolveByDtsId(rawName, out variable))
        {
            return true;
        }
        var (ns, name) = ParseVariableName(rawName);
        return TryResolve(ns, name, out variable);
    }

    public bool TryResolve(string ns, string name, out SsisRuntimeVariable? variable)
    {
        var hasNs = !string.IsNullOrEmpty(ns);
        for (var cur = this; cur is not null; cur = cur.Parent)
        {
            lock (cur._gate)
            {
                if (hasNs)
                {
                    if (cur._variables.TryGetValue($"{ns}::{name}", out variable))
                    {
                        return true;
                    }
                }
                else
                {
                    if (cur._variables.TryGetValue($"User::{name}", out variable)) return true;
                    if (cur._variables.TryGetValue($"$Package::{name}", out variable)) return true;
                    if (cur._variables.TryGetValue($"$Project::{name}", out variable)) return true;
                    if (cur._variables.TryGetValue($"System::{name}", out variable)) return true;
                    foreach (var v in cur._variables.Values)
                    {
                        if (string.Equals(v.Name, name, StringComparison.OrdinalIgnoreCase))
                        {
                            variable = v;
                            return true;
                        }
                    }
                }
            }
        }

        variable = null;
        return false;
    }

    public IReadOnlyList<SsisRuntimeVariable> GetAllVisibleVariables()
    {
        // Inner scopes shadow outer scopes with the same qualified name.
        var seen = new Dictionary<string, SsisRuntimeVariable>(StringComparer.OrdinalIgnoreCase);
        var chain = new List<SsisVariableScope>();
        for (var cur = this; cur is not null; cur = cur.Parent)
        {
            chain.Add(cur);
        }
        // Walk outermost to innermost so inner overrides outer.
        for (var i = chain.Count - 1; i >= 0; i--)
        {
            var scope = chain[i];
            lock (scope._gate)
            {
                foreach (var pair in scope._variables)
                {
                    seen[pair.Key] = pair.Value;
                }
            }
        }
        return [.. seen.Values];
    }

    public static (string Namespace, string Name) ParseVariableName(string raw)
    {
        var inner = raw.Trim();
        if (inner.StartsWith("@[", StringComparison.Ordinal) && inner.EndsWith(']'))
        {
            inner = inner[2..^1];
        }
        else if (inner.StartsWith('@'))
        {
            inner = inner[1..];
        }

        var sep = inner.IndexOf("::", StringComparison.Ordinal);
        if (sep >= 0)
        {
            return (inner[..sep].Trim(), inner[(sep + 2)..].Trim());
        }
        return (string.Empty, inner.Trim());
    }
}

/// <summary>
/// Runtime state for one SSIS package execution: scoped variables, parameters, dynamic expression evaluation,
/// connection manager factory, and telemetry collector.
/// </summary>
public sealed class SsisExecutionRuntimeState : IAsyncDisposable
{
    private const int MaxExpressionEvalDepth = 8;

    private readonly Func<DateTime> _utcNow;
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, int> _hybridLeafIterations = new(StringComparer.OrdinalIgnoreCase);
    private int _packageErrorCount;
    private int _packageFailed;

    public SsisExecutionRuntimeState(
        DtsxPackage package,
        SsisExecutionOptions options,
        SsisExecutionTelemetryCollector telemetry,
        SsisEngineConnectionManager connections,
        string executionInstanceGuid)
    {
        SsisCodePages.EnsureRegistered();
        Package = package ?? throw new ArgumentNullException(nameof(package));
        Options = options ?? throw new ArgumentNullException(nameof(options));
        Telemetry = telemetry ?? throw new ArgumentNullException(nameof(telemetry));
        Connections = connections ?? throw new ArgumentNullException(nameof(connections));
        ExecutionInstanceGuid = executionInstanceGuid;
        _utcNow = options.UtcNowProvider ?? (() => DateTime.UtcNow);
        RootScope = new SsisVariableScope(package.ObjectName);

        SeedSystemVariables();
        SeedProjectParameters();
        SeedPackageParameters();
        SeedVariablesIntoScope(RootScope, package.Variables);
        ApplyParameterOverrides();
        ApplyVariableOverrides();
    }

    public DtsxPackage Package { get; }
    public SsisExecutionOptions Options { get; }
    public SsisExecutionTelemetryCollector Telemetry { get; }
    public SsisEngineConnectionManager Connections { get; }
    public string ExecutionInstanceGuid { get; }
    public SsisVariableScope RootScope { get; }

    public int PackageErrorCount => Volatile.Read(ref _packageErrorCount);
    public bool IsPackageMarkedFailed => Volatile.Read(ref _packageFailed) != 0;

    public int IncrementPackageErrors() => Interlocked.Increment(ref _packageErrorCount);
    public void MarkPackageFailed() => Interlocked.Exchange(ref _packageFailed, 1);
    public int NextHybridLeafIteration(string nodeId) => _hybridLeafIterations.AddOrUpdate(nodeId, 1, (_, prev) => prev + 1);

    /// <summary>
    /// Validates and canonicalizes a filesystem path against <see cref="SsisExecutionOptions.BaseDirectory"/>
    /// and <see cref="SsisExecutionOptions.AllowedFileRoots"/> using symlink-safe <see cref="SsisPathGuard"/>
    /// containment, unconditionally blocking UNC, NT device paths, drive-relative paths, control characters,
    /// and NTFS alternate data streams.
    /// </summary>
    public string ResolveSafeEnginePath(string? rawPath, string label, bool allowRoot = false) =>
        ResolveSafeEnginePath(rawPath, Options.BaseDirectory, Options.AllowedFileRoots, label, allowRoot);

    public static string ResolveSafeEnginePath(
        string? rawPath,
        string? baseDirectory,
        IReadOnlyList<string>? allowedFileRoots,
        string label,
        bool allowRoot = false)
    {
        if (string.IsNullOrWhiteSpace(rawPath))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} path is empty.");
        }

        var trimmed = rawPath.Trim();
        for (var i = 0; i < trimmed.Length; i++)
        {
            if (char.IsControl(trimmed[i]))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} path contains illegal control characters.");
            }
        }

        // Reject UNC paths (\\, //, \/, /\), NT namespace (\??\, /??/), Windows device paths (\\?\, \\.\),
        // drive-relative paths (C:foo), and NTFS ADS (: after drive root).
        if (trimmed.StartsWith("\\\\", StringComparison.Ordinal)
            || trimmed.StartsWith("//", StringComparison.Ordinal)
            || trimmed.StartsWith("\\/", StringComparison.Ordinal)
            || trimmed.StartsWith("/\\", StringComparison.Ordinal)
            || trimmed.StartsWith("\\??\\", StringComparison.Ordinal)
            || trimmed.StartsWith("/??/", StringComparison.Ordinal))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} UNC or device path '{trimmed}' is not permitted.");
        }

        var colonScanStart = 0;
        if (trimmed.Length >= 2 && char.IsAsciiLetter(trimmed[0]) && trimmed[1] == ':')
        {
            if (trimmed.Length < 3 || (trimmed[2] != '\\' && trimmed[2] != '/'))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} drive-relative path '{trimmed}' is not permitted.");
            }
            colonScanStart = 3;
        }

        if (trimmed.IndexOf(':', colonScanStart) >= 0)
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} path '{trimmed}' contains an illegal ':' (NTFS alternate data stream).");
        }

        var roots = new List<string>();
        if (!string.IsNullOrWhiteSpace(baseDirectory)) roots.Add(baseDirectory!);
        if (allowedFileRoots is not null)
        {
            foreach (var r in allowedFileRoots)
            {
                if (!string.IsNullOrWhiteSpace(r)) roots.Add(r);
            }
        }

        if (roots.Count > 0)
        {
            Exception? lastEx = null;
            foreach (var root in roots)
            {
                try
                {
                    return SsisPathGuard.ResolveContainedPath(root, trimmed, allowRoot);
                }
                catch (SsisCoreException ex)
                {
                    lastEx = ex;
                }
            }
            throw new SsisEngineException(
                SsisEngineErrorCodes.PathSecurityError,
                $"{label} path '{trimmed}' violates configured root containment.",
                lastEx);
        }

        var full = Path.GetFullPath(trimmed);
        if (full.StartsWith("\\\\", StringComparison.Ordinal))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} resolved UNC path is not permitted.");
        }
        return full;
    }

    public SsisVariableScope CreateChildScope(string name, SsisVariableScope parent, IEnumerable<DtsxVariable>? localVariables)
    {
        var child = new SsisVariableScope(name, parent);
        if (localVariables is not null)
        {
            SeedVariablesIntoScope(child, localVariables);
        }
        return child;
    }

    public object? GetVariableValue(SsisVariableScope scope, string name)
    {
        if (!scope.TryResolve(name, out var variable) || variable is null)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ExpressionError,
                $"SSIS variable or parameter '{name}' was not found in scope '{scope.ScopeName}'.");
        }

        return ResolveVariableValue(
            scope,
            variable,
            new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase),
            new HashSet<string>(StringComparer.OrdinalIgnoreCase));
    }

    public bool TryGetVariableValue(SsisVariableScope scope, string name, out object? value)
    {
        if (!scope.TryResolve(name, out var variable) || variable is null)
        {
            value = null;
            return false;
        }

        value = ResolveVariableValue(
            scope,
            variable,
            new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase),
            new HashSet<string>(StringComparer.OrdinalIgnoreCase));
        return true;
    }

    public void SetVariableValue(SsisVariableScope scope, string name, object? newValue, bool allowSystemWrite = false)
    {
        if (!scope.TryResolve(name, out var variable) || variable is null)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ExpressionError,
                $"SSIS variable '{name}' was not found in scope '{scope.ScopeName}'.");
        }

        if (variable.ReadOnly && !allowSystemWrite)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ExpressionError,
                $"SSIS variable '{variable.QualifiedName}' is read-only.");
        }

        var coerced = CoerceForVariable(newValue, variable.DataType);
        variable.Value = coerced;
        if (variable.Sensitive && coerced is string s)
        {
            Telemetry.RegisterSecret(s);
        }
    }

    public SsisExpressionEvaluationContext BuildExpressionContext(SsisVariableScope scope) =>
        BuildExpressionContextCore(
            scope,
            new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase),
            new HashSet<string>(StringComparer.OrdinalIgnoreCase));

    private SsisExpressionEvaluationContext BuildExpressionContextCore(
        SsisVariableScope scope,
        Dictionary<string, object?> memo,
        HashSet<string> evaluating)
    {
        var ctx = new SsisExpressionEvaluationContext
        {
            AllowSensitiveValues = true,
            UtcNowProvider = _utcNow,
            // Resolve variables lazily on demand and memoize EvaluateAsExpression results once per pass
            // with active-set cycle detection (O(K) instead of O(N^depth)).
            LazyVariableResolver = (ns, name) =>
            {
                if (!scope.TryResolve(ns, name, out var variable) || variable is null)
                {
                    return null;
                }

                var resolved = ResolveVariableValue(scope, variable, memo, evaluating);
                var ssisVal = resolved is null
                    ? SsisValue.Null(variable.DataType)
                    : resolved is SsisValue sv
                        ? sv
                        : new SsisValue(variable.DataType, resolved);

                return new SsisExpressionVariableBinding(
                    variable.Namespace,
                    variable.Name,
                    ssisVal,
                    Sensitive: variable.Sensitive,
                    IsOverride: false,
                    IsColumn: false,
                    InvalidDesignValueError: null,
                    ReadOnly: variable.ReadOnly);
            },
        };

        return ctx;
    }

    public SsisExpressionEvaluationResult EvaluateExpression(
        string expression,
        SsisVariableScope scope,
        bool allowAssignment = false) =>
        EvaluateExpressionCore(
            expression,
            scope,
            allowAssignment,
            new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase),
            new HashSet<string>(StringComparer.OrdinalIgnoreCase));

    private readonly System.Collections.Concurrent.ConcurrentDictionary<(string Expr, bool AllowAssign), SsisExpressionParseResult> _parsedExprCache = new();
    private int _parsedExprCacheCount;

    private SsisExpressionEvaluationResult EvaluateExpressionCore(
        string expression,
        SsisVariableScope scope,
        bool allowAssignment,
        Dictionary<string, object?> memo,
        HashSet<string> evaluating)
    {
        var ctx = BuildExpressionContextCore(scope, memo, evaluating);
        var cacheKey = (expression, allowAssignment);
        if (!_parsedExprCache.TryGetValue(cacheKey, out var parsed))
        {
            parsed = SsisExpressionEngine.Parse(expression, allowAssignment: allowAssignment);
            if (Volatile.Read(ref _parsedExprCacheCount) < 2048 && _parsedExprCache.TryAdd(cacheKey, parsed))
            {
                Interlocked.Increment(ref _parsedExprCacheCount);
            }
        }
        var result = SsisExpressionEngine.EvaluateParsed(parsed, ctx);
        if (result.Valid && allowAssignment && ctx.AssignedValues.Count > 0)
        {
            foreach (var (qualifiedName, assignedValue) in ctx.AssignedValues)
            {
                if (scope.TryResolve(qualifiedName, out var target) && target is not null)
                {
                    if (target.ReadOnly)
                    {
                        throw new SsisEngineException(
                            SsisEngineErrorCodes.ExpressionError,
                            $"SSIS variable '{target.QualifiedName}' is read-only.");
                    }
                    var coerced = CoerceForVariable(assignedValue.RawValue, target.DataType);
                    target.Value = coerced;
                    memo[target.QualifiedName] = coerced;
                    if (target.Sensitive && coerced is string s)
                    {
                        Telemetry.RegisterSecret(s);
                    }
                }
            }
        }
        return result;
    }

    public Dictionary<string, SsisValue> EvaluatePropertyExpressions(
        IReadOnlyList<SsisPropertyExpression> expressions,
        SsisVariableScope scope)
    {
        var resolved = new Dictionary<string, SsisValue>(StringComparer.OrdinalIgnoreCase);
        foreach (var propExpr in expressions)
        {
            if (string.IsNullOrWhiteSpace(propExpr.Name) || string.IsNullOrWhiteSpace(propExpr.Expression))
            {
                continue;
            }
            var eval = EvaluateExpression(propExpr.Expression, scope, allowAssignment: false);
            if (!eval.Valid || eval.Value is null)
            {
                var err = eval.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message
                    ?? "Expression failed to evaluate.";
                throw new SsisEngineException(
                    SsisEngineErrorCodes.ExpressionError,
                    $"PropertyExpression '{propExpr.Name}' failed: {err}");
            }
            resolved[propExpr.Name] = eval.Value.Value;
        }
        return resolved;
    }

    public string? EvaluateStringExpression(string expression, SsisVariableScope scope)
    {
        var eval = EvaluateExpression(expression, scope, allowAssignment: false);
        if (!eval.Valid || eval.Value is null)
        {
            var err = eval.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message
                ?? "Expression failed to evaluate.";
            throw new SsisEngineException(
                SsisEngineErrorCodes.ExpressionError,
                $"Expression failed: {err}");
        }
        return eval.Value.Value.IsNull ? null : eval.Value.Value.FormatDisplay();
    }

    public Dictionary<string, object?> SnapshotNonSensitiveUserVariables()
    {
        var snapshot = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        var memo = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        var evaluating = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var v in RootScope.GetAllVisibleVariables())
        {
            if (!v.Namespace.Equals("User", StringComparison.OrdinalIgnoreCase) || v.Sensitive)
            {
                continue;
            }
            try
            {
                snapshot[v.QualifiedName] = ResolveVariableValue(RootScope, v, memo, evaluating);
            }
            catch
            {
                snapshot[v.QualifiedName] = v.Value;
            }
        }
        return snapshot;
    }

    private object? ResolveVariableValue(
        SsisVariableScope scope,
        SsisRuntimeVariable variable,
        Dictionary<string, object?> memo,
        HashSet<string> evaluating)
    {
        if (!variable.EvaluateAsExpression || string.IsNullOrWhiteSpace(variable.Expression))
        {
            return variable.Value;
        }

        var key = variable.QualifiedName;
        if (memo.TryGetValue(key, out var cached))
        {
            return cached;
        }

        if (!evaluating.Add(key))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ExpressionError,
                $"Circular EvaluateAsExpression dependency detected involving variable '{key}'.");
        }

        if (evaluating.Count > MaxExpressionEvalDepth)
        {
            evaluating.Remove(key);
            throw new SsisEngineException(
                SsisEngineErrorCodes.ExpressionError,
                $"EvaluateAsExpression nesting depth exceeded maximum ({MaxExpressionEvalDepth}) while resolving '{key}'.");
        }

        try
        {
            var eval = EvaluateExpressionCore(variable.Expression, scope, allowAssignment: false, memo, evaluating);
            if (!eval.Valid || eval.Value is null)
            {
                var err = eval.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message
                    ?? "Expression failed to evaluate.";
                throw new SsisEngineException(
                    SsisEngineErrorCodes.ExpressionError,
                    $"EvaluateAsExpression for variable '{key}' failed: {err}");
            }

            var coerced = CoerceForVariable(eval.Value.Value.RawValue, variable.DataType);
            variable.Value = coerced;
            memo[key] = coerced;
            return coerced;
        }
        finally
        {
            evaluating.Remove(key);
        }
    }

    private void SeedSystemVariables()
    {
        var now = _utcNow().ToLocalTime();
        foreach (var descriptor in SsisSystemVariables.BuildForPackage(Package, _utcNow()))
        {
            object? val = descriptor.Name switch
            {
                "ExecutionInstanceGUID" => ExecutionInstanceGuid,
                "StartTime" or "ContainerStartTime" => now,
                _ => SsisValue.TryParseDesignValue(descriptor.DefaultPreview, descriptor.DataType, out var parsed)
                    ? parsed.RawValue
                    : descriptor.DefaultPreview,
            };

            RootScope.Define(new SsisRuntimeVariable
            {
                Namespace = "System",
                Name = descriptor.Name,
                DataType = descriptor.DataType,
                Value = val,
                ReadOnly = true,
            });
        }

        // System::Propagate is writable in SSIS event handlers (default true).
        RootScope.Define(new SsisRuntimeVariable
        {
            Namespace = "System",
            Name = "Propagate",
            DataType = SsisDataType.Bool,
            Value = true,
            ReadOnly = false,
        });
        RootScope.Define(new SsisRuntimeVariable
        {
            Namespace = "System",
            Name = "SourceID",
            DataType = SsisDataType.Wstr(64),
            Value = Package.DtsId,
            ReadOnly = true,
        });
    }

    private void SeedProjectParameters()
    {
        if (Options.ProjectParameters is null) return;
        foreach (var param in Options.ProjectParameters.Parameters)
        {
            var dt = SsisDataType.FromProjectParamTypeCode(param.DataType);
            object? value = null;
            if (param.Value is not null && SsisValue.TryParseDesignValue(param.Value, dt, out var parsed))
            {
                value = parsed.RawValue;
            }
            if (param.Sensitive && value is string s)
            {
                Telemetry.RegisterSecret(s);
            }

            RootScope.Define(new SsisRuntimeVariable
            {
                Namespace = "$Project",
                Name = param.Name,
                DtsId = param.Id,
                DataType = dt,
                Value = value,
                Sensitive = param.Sensitive,
                ReadOnly = true,
            });
        }
    }

    private void SeedPackageParameters()
    {
        foreach (var param in Package.PackageParameters)
        {
            var dt = SsisDataType.FromDtsxVariableTypeCode(param.DataType);
            object? value = null;
            if (param.Value is not null && SsisValue.TryParseDesignValue(param.Value, dt, out var parsed))
            {
                value = parsed.RawValue;
            }
            if (param.Sensitive && value is string s)
            {
                Telemetry.RegisterSecret(s);
            }

            RootScope.Define(new SsisRuntimeVariable
            {
                Namespace = "$Package",
                Name = param.ObjectName,
                DtsId = param.DtsId,
                DataType = dt,
                Value = value,
                Sensitive = param.Sensitive,
                ReadOnly = true,
            });
        }
    }

    private void SeedVariablesIntoScope(SsisVariableScope scope, IEnumerable<DtsxVariable> variables)
    {
        foreach (var v in variables)
        {
            var dt = SsisDataType.FromDtsxVariableTypeCode(v.DataType);
            object? value = null;
            if (dt.Kind == SsisDataTypeKind.Unknown)
            {
                value = string.IsNullOrEmpty(v.Value) ? null : v.Value;
            }
            else if (SsisValue.TryParseDesignValue(v.Value, dt, out var parsed))
            {
                value = parsed.RawValue;
            }

            var ns = string.IsNullOrWhiteSpace(v.Namespace) ? "User" : v.Namespace.Trim();
            if (v.Sensitive && value is string s)
            {
                Telemetry.RegisterSecret(s);
            }

            scope.Define(new SsisRuntimeVariable
            {
                Namespace = ns,
                Name = v.ObjectName,
                DtsId = v.DtsId,
                DataType = dt,
                Value = value,
                Sensitive = v.Sensitive,
                ReadOnly = v.ReadOnly,
                EvaluateAsExpression = v.EvaluateAsExpression,
                Expression = v.Expression,
                RaiseChangedEvent = v.RaiseChangedEvent,
            });
        }
    }

    private void ApplyParameterOverrides()
    {
        if (Options.ParameterOverrides is null) return;
        foreach (var (rawKey, overrideVal) in Options.ParameterOverrides)
        {
            var (ns, name) = SsisVariableScope.ParseVariableName(rawKey);
            if (string.IsNullOrWhiteSpace(name)) continue;

            // Never allow overriding System::* or non-parameter variables (ReadOnly / EvaluateAsExpression / User::*)
            // through ParameterOverrides: restrict strictly to $Package:: and $Project:: parameter namespaces.
            if (!string.IsNullOrEmpty(ns))
            {
                if (!string.Equals(ns, "$Package", StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(ns, "$Project", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                if (RootScope.TryResolve(ns, name, out var existing) && existing is not null)
                {
                    if (string.Equals(existing.Namespace, "System", StringComparison.OrdinalIgnoreCase)
                        || existing.EvaluateAsExpression)
                    {
                        continue;
                    }
                    existing.Value = CoerceForVariable(overrideVal, existing.DataType);
                    if (existing.Sensitive && existing.Value is string s) Telemetry.RegisterSecret(s);
                }
                else
                {
                    var inferred = InferDataType(overrideVal);
                    RootScope.Define(new SsisRuntimeVariable
                    {
                        Namespace = ns,
                        Name = name,
                        DataType = inferred,
                        Value = overrideVal,
                        ReadOnly = true,
                    });
                }
                continue;
            }

            if (RootScope.TryResolve("$Package", name, out var pkgParam) && pkgParam is not null)
            {
                if (pkgParam.EvaluateAsExpression) continue;
                pkgParam.Value = CoerceForVariable(overrideVal, pkgParam.DataType);
                if (pkgParam.Sensitive && pkgParam.Value is string s) Telemetry.RegisterSecret(s);
            }
            else if (RootScope.TryResolve("$Project", name, out var projParam) && projParam is not null)
            {
                if (projParam.EvaluateAsExpression) continue;
                projParam.Value = CoerceForVariable(overrideVal, projParam.DataType);
                if (projParam.Sensitive && projParam.Value is string s) Telemetry.RegisterSecret(s);
            }
            else
            {
                var inferred = InferDataType(overrideVal);
                RootScope.Define(new SsisRuntimeVariable
                {
                    Namespace = "$Package",
                    Name = name,
                    DataType = inferred,
                    Value = overrideVal,
                    ReadOnly = true,
                });
            }
        }
    }

    private void ApplyVariableOverrides()
    {
        if (Options.VariableOverrides is null) return;
        foreach (var (rawKey, overrideVal) in Options.VariableOverrides)
        {
            var (ns, name) = SsisVariableScope.ParseVariableName(rawKey);
            if (string.IsNullOrWhiteSpace(name)) continue;
            // C2: Never allow overriding System::* variables (even via @[System::...] or bare names matching System::*).
            if (string.Equals(ns, "System", StringComparison.OrdinalIgnoreCase)) continue;

            if (RootScope.TryResolve(ns, name, out var existing) && existing is not null)
            {
                if (string.Equals(existing.Namespace, "System", StringComparison.OrdinalIgnoreCase)
                    || existing.ReadOnly
                    || existing.EvaluateAsExpression)
                {
                    continue;
                }
                existing.Value = CoerceForVariable(overrideVal, existing.DataType);
                if (existing.Sensitive && existing.Value is string s) Telemetry.RegisterSecret(s);
            }
            else
            {
                var targetNs = string.IsNullOrEmpty(ns) ? "User" : ns;
                if (string.Equals(targetNs, "System", StringComparison.OrdinalIgnoreCase)) continue;
                RootScope.Define(new SsisRuntimeVariable
                {
                    Namespace = targetNs,
                    Name = name,
                    DataType = InferDataType(overrideVal),
                    Value = overrideVal,
                });
            }
        }
    }

    public static object? CoerceForVariable(object? value, SsisDataType targetType)
    {
        if (value is null || value == DBNull.Value) return null;
        if (targetType.Kind == SsisDataTypeKind.Unknown) return value;

        try
        {
            if (targetType.Kind == SsisDataTypeKind.Bool)
            {
                if (value is bool b) return b;
                if (value is System.Data.SqlTypes.SqlDecimal sdBool) return sdBool.CompareTo(new System.Data.SqlTypes.SqlDecimal(0)) != 0;
                if (value is string sBool)
                {
                    var trimmed = sBool.Trim();
                    if (bool.TryParse(trimmed, out var pb)) return pb;
                    if (trimmed is "1" or "-1") return true;
                    if (trimmed == "0") return false;
                    throw new FormatException($"Cannot parse '{sBool}' as DT_BOOL.");
                }
                return Convert.ToBoolean(value, CultureInfo.InvariantCulture);
            }

            if (value is System.Data.SqlTypes.SqlDecimal sd)
            {
                return targetType.Kind switch
                {
                    SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => sd,
                    SsisDataTypeKind.R4 => (float)sd.ToDouble(),
                    SsisDataTypeKind.R8 => sd.ToDouble(),
                    SsisDataTypeKind.Wstr or SsisDataTypeKind.Str or SsisDataTypeKind.NText or SsisDataTypeKind.Text => sd.ToString(),
                    SsisDataTypeKind.I1 => Convert.ToSByte((decimal)sd, CultureInfo.InvariantCulture),
                    SsisDataTypeKind.I2 => Convert.ToInt16((decimal)sd, CultureInfo.InvariantCulture),
                    SsisDataTypeKind.I4 => Convert.ToInt32((decimal)sd, CultureInfo.InvariantCulture),
                    SsisDataTypeKind.I8 => Convert.ToInt64((decimal)sd, CultureInfo.InvariantCulture),
                    SsisDataTypeKind.UI1 => Convert.ToByte((decimal)sd, CultureInfo.InvariantCulture),
                    SsisDataTypeKind.UI2 => Convert.ToUInt16((decimal)sd, CultureInfo.InvariantCulture),
                    SsisDataTypeKind.UI4 => Convert.ToUInt32((decimal)sd, CultureInfo.InvariantCulture),
                    SsisDataTypeKind.UI8 => Convert.ToUInt64((decimal)sd, CultureInfo.InvariantCulture),
                    _ => throw new InvalidCastException($"Cannot convert SqlDecimal to {targetType.ToSsisString()}."),
                };
            }

            return targetType.Kind switch
            {
                SsisDataTypeKind.I1 => Convert.ToSByte(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.I2 => Convert.ToInt16(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.I4 => Convert.ToInt32(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.I8 => Convert.ToInt64(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.UI1 => Convert.ToByte(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.UI2 => Convert.ToUInt16(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.UI4 => Convert.ToUInt32(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.UI8 => Convert.ToUInt64(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.R4 => Convert.ToSingle(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.R8 => Convert.ToDouble(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric =>
                    Convert.ToDecimal(value, CultureInfo.InvariantCulture),
                SsisDataTypeKind.Wstr or SsisDataTypeKind.Str or SsisDataTypeKind.NText or SsisDataTypeKind.Text =>
                    Convert.ToString(value, CultureInfo.InvariantCulture) ?? string.Empty,
                SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                    or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime =>
                    value is DateTime dt ? dt :
                    value is DateTimeOffset dto ? dto.UtcDateTime :
                    SsisValue.TryParseDesignValue(Convert.ToString(value, CultureInfo.InvariantCulture), targetType, out var parsed)
                        ? parsed.RawValue : throw new FormatException("Invalid SSIS date value."),
                SsisDataTypeKind.Guid => value is Guid g ? g : Guid.Parse(Convert.ToString(value, CultureInfo.InvariantCulture)!),
                _ => value,
            };
        }
        catch (Exception ex) when (ex is FormatException or InvalidCastException or OverflowException or ArgumentException)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ExpressionError,
                $"Cannot coerce value of type '{value.GetType().Name}' to SSIS type {targetType.ToSsisString()}: {ex.Message}",
                ex);
        }
    }

    private static SsisDataType InferDataType(object? value) => value switch
    {
        bool => SsisDataType.Bool,
        sbyte => SsisDataType.I1,
        short => SsisDataType.I2,
        int => SsisDataType.I4,
        long => SsisDataType.I8,
        byte => SsisDataType.UI1,
        ushort => SsisDataType.UI2,
        uint => SsisDataType.UI4,
        ulong => SsisDataType.UI8,
        float => SsisDataType.R4,
        double => SsisDataType.R8,
        decimal => SsisDataType.Decimal(4),
        System.Data.SqlTypes.SqlDecimal sd => SsisDataType.Numeric(sd.Precision, sd.Scale),
        DateTime => SsisDataType.Date,
        Guid => SsisDataType.Guid,
        string => SsisDataType.Wstr(4000),
        _ => SsisDataType.Unknown,
    };

    public ValueTask DisposeAsync() => Connections.DisposeAsync();
}
