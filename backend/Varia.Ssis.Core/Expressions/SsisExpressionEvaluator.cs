using System.Data.SqlTypes;
using System.Globalization;
using System.Numerics;
using System.Text;

namespace Varia.Ssis.Core.Expressions;

public sealed class SsisExpressionEvaluationContext
{
    private readonly Dictionary<string, SsisExpressionVariableBinding> byQualified = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, SsisExpressionVariableBinding> byUnqualified = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, SsisExpressionVariableBinding> byColumn = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, SsisExpressionVariableBinding> byLineageId = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, SsisValue> assignedValues = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// Opt-in runtime flag allowing sensitive variables/parameters to resolve to their real in-memory values
    /// without <c>[SENSITIVE]</c> masking. Defaults to <see langword="false"/> so design-time previews never expose secrets.
    /// </summary>
    public bool AllowSensitiveValues { get; set; }

    /// <summary>Variables assigned during expression evaluation when <c>allowAssignment: true</c> is enabled.</summary>
    public IReadOnlyDictionary<string, SsisValue> AssignedValues => assignedValues;

    /// <summary>
    /// Optional lazy binding resolver invoked on demand when a variable is referenced during evaluation,
    /// avoiding eager evaluation of unreferenced <c>EvaluateAsExpression</c> variables.
    /// </summary>
    public Func<string, string, SsisExpressionVariableBinding?>? LazyVariableResolver { get; set; }

    /// <summary>
    /// Optional lazy column resolver invoked on demand for <c>[ColumnName]</c> references during Data Flow evaluation.
    /// </summary>
    public Func<string, SsisExpressionVariableBinding?>? LazyColumnResolver { get; set; }

    /// <summary>
    /// Optional lazy lineage resolver invoked on demand for <c>#{LineageId}</c> / <c>#123</c> references during Data Flow evaluation.
    /// </summary>
    public Func<string, SsisExpressionVariableBinding?>? LazyLineageResolver { get; set; }

    public Func<DateTime>? UtcNowProvider { get; set; }

    public DateTime GetUtcNow() => UtcNowProvider?.Invoke() ?? DateTime.UtcNow;

    public void AddBinding(SsisExpressionVariableBinding binding)
    {
        if (binding.IsColumn)
        {
            if (!string.IsNullOrEmpty(binding.Name))
            {
                byColumn[binding.Name] = binding;
            }
            if (!string.IsNullOrWhiteSpace(binding.LineageId))
            {
                byLineageId[binding.LineageId.Trim()] = binding;
            }
            return;
        }

        var qualified = string.IsNullOrEmpty(binding.Namespace)
            ? binding.Name
            : $"{binding.Namespace}::{binding.Name}";
        byQualified[qualified] = binding;

        // Unqualified lookup favors User -> $Package -> $Project -> System when not already set,
        // or overrides always win. A newer value of the same variable takes the place of the earlier one.
        if (binding.IsOverride
            || !byUnqualified.TryGetValue(binding.Name, out var known)
            || (!known.IsOverride && string.Equals(known.Namespace, binding.Namespace, StringComparison.OrdinalIgnoreCase)))
        {
            byUnqualified[binding.Name] = binding;
        }
    }

    public void AddLineageBinding(string lineageId, SsisExpressionVariableBinding binding)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(lineageId);
        byLineageId[lineageId.Trim()] = binding;
        if (binding.IsColumn && !string.IsNullOrEmpty(binding.Name))
        {
            byColumn[binding.Name] = binding;
        }
    }

    public bool TryResolveLineage(string lineageId, out SsisExpressionVariableBinding? binding)
    {
        var key = lineageId.Trim();
        if (byLineageId.TryGetValue(key, out binding))
        {
            return true;
        }
        if (LazyLineageResolver is not null)
        {
            var lazy = LazyLineageResolver(key);
            if (lazy is not null)
            {
                binding = lazy;
                return true;
            }
        }
        if (byColumn.TryGetValue(key, out binding))
        {
            return true;
        }
        binding = null;
        return false;
    }

    public bool TryResolve(string ns, string name, bool isColumn, out SsisExpressionVariableBinding? binding)
    {
        if (isColumn)
        {
            if (ns.Equals("Lineage", StringComparison.OrdinalIgnoreCase))
            {
                return TryResolveLineage(name, out binding);
            }
            if (byColumn.TryGetValue(name, out binding)) return true;
            if (LazyColumnResolver is not null)
            {
                var lazy = LazyColumnResolver(name);
                if (lazy is not null)
                {
                    binding = lazy;
                    return true;
                }
            }
            binding = null;
            return false;
        }

        if (!string.IsNullOrEmpty(ns))
        {
            if (byQualified.TryGetValue($"{ns}::{name}", out binding)) return true;
            if (LazyVariableResolver is not null)
            {
                var lazy = LazyVariableResolver(ns, name);
                if (lazy is not null)
                {
                    AddBinding(lazy);
                    binding = lazy;
                    return true;
                }
            }
            binding = null;
            return false;
        }

        // Unqualified @[Name] or @Name lookup: check User::Name first, then any unqualified match.
        if (byQualified.TryGetValue($"User::{name}", out binding)) return true;
        if (byUnqualified.TryGetValue(name, out binding)) return true;
        if (LazyVariableResolver is not null)
        {
            var lazy = LazyVariableResolver(string.Empty, name);
            if (lazy is not null)
            {
                AddBinding(lazy);
                binding = lazy;
                return true;
            }
        }
        binding = null;
        return false;
    }

    internal void ApplyAssignment(SsisExpressionVariableBinding existing, SsisValue value)
    {
        var updated = existing with { Value = value };
        var qualified = string.IsNullOrEmpty(updated.Namespace)
            ? updated.Name
            : $"{updated.Namespace}::{updated.Name}";
        byQualified[qualified] = updated;
        if (byUnqualified.TryGetValue(updated.Name, out var unq)
            && string.Equals(unq.Namespace, updated.Namespace, StringComparison.OrdinalIgnoreCase))
        {
            byUnqualified[updated.Name] = updated;
        }
        assignedValues[qualified] = value;
    }
}

public static class SsisExpressionEngine
{
    public static SsisExpressionParseResult Parse(string? expression, SsisExpressionLimits? limits = null, bool allowAssignment = false) =>
        SsisExpressionParser.Parse(expression, limits, allowAssignment);

    public static SsisExpressionEvaluationResult Evaluate(
        string? expression,
        SsisExpressionEvaluationContext? context = null,
        SsisExpressionLimits? limits = null,
        bool allowAssignment = false)
    {
        var effectiveLimits = limits ?? SsisExpressionLimits.Default;
        var parse = SsisExpressionParser.Parse(expression, effectiveLimits, allowAssignment);
        return EvaluateParsed(parse, context, effectiveLimits);
    }

    /// <summary>
    /// Evaluates a pre-parsed <see cref="SsisExpressionParseResult"/> AST against <paramref name="context"/>
    /// without re-lexing or re-parsing (used by Data Flow transforms to evaluate compiled expressions per row).
    /// </summary>
    public static SsisExpressionEvaluationResult EvaluateParsed(
        SsisExpressionParseResult parse,
        SsisExpressionEvaluationContext? context = null,
        SsisExpressionLimits? limits = null)
    {
        ArgumentNullException.ThrowIfNull(parse);
        var effectiveLimits = limits ?? SsisExpressionLimits.Default;
        var hasParseErrors = false;
        for (var i = 0; i < parse.Diagnostics.Count; i++)
        {
            if (parse.Diagnostics[i].Severity == SsisExpressionDiagnosticSeverity.Error)
            {
                hasParseErrors = true;
                break;
            }
        }

        if (parse.Root is null || hasParseErrors)
        {
            return new SsisExpressionEvaluationResult(
                Valid: false,
                Value: null,
                ResultType: SsisDataType.Unknown,
                Tokens: parse.Tokens,
                Diagnostics: parse.Diagnostics,
                References: parse.References);
        }

        var diagnostics = parse.Diagnostics.Count == 0
            ? new List<SsisExpressionDiagnostic>(0)
            : new List<SsisExpressionDiagnostic>(parse.Diagnostics);
        var evaluator = new EvaluatorState(context ?? new SsisExpressionEvaluationContext(), effectiveLimits, diagnostics);
        var value = evaluator.Evaluate(parse.Root);
        var hasErrors = false;
        for (var i = 0; i < diagnostics.Count; i++)
        {
            if (diagnostics[i].Severity == SsisExpressionDiagnosticSeverity.Error)
            {
                hasErrors = true;
                break;
            }
        }

        return new SsisExpressionEvaluationResult(
            Valid: !hasErrors && value is not null,
            Value: hasErrors ? null : value,
            ResultType: value?.DataType ?? SsisDataType.Unknown,
            Tokens: parse.Tokens,
            Diagnostics: diagnostics,
            References: parse.References);
    }

    internal sealed class EvaluatorState(
        SsisExpressionEvaluationContext context,
        SsisExpressionLimits limits,
        List<SsisExpressionDiagnostic> diagnostics)
    {
        private int steps;
        private bool stepLimitHit;

        public SsisExpressionEvaluationContext Context => context;
        public SsisExpressionLimits Limits => limits;

        public void AddError(string code, string message, SsisExprNode node) =>
            diagnostics.Add(new SsisExpressionDiagnostic(code, SsisExpressionDiagnosticSeverity.Error, message, node.Start, Math.Max(1, node.Length)));

        public void AddWarning(string code, string message, SsisExprNode node) =>
            diagnostics.Add(new SsisExpressionDiagnostic(code, SsisExpressionDiagnosticSeverity.Warning, message, node.Start, Math.Max(1, node.Length)));

        public void AddInfo(string code, string message, SsisExprNode node) =>
            diagnostics.Add(new SsisExpressionDiagnostic(code, SsisExpressionDiagnosticSeverity.Info, message, node.Start, Math.Max(1, node.Length)));

        private bool ConsumeStep(SsisExprNode node)
        {
            steps++;
            if (steps > limits.MaxEvaluationSteps)
            {
                if (!stepLimitHit)
                {
                    stepLimitHit = true;
                    AddError(
                        SsisExpressionDiagnosticCodes.MaxStepsExceeded,
                        $"Expression evaluation exceeded the maximum step budget ({limits.MaxEvaluationSteps}).",
                        node);
                }
                return false;
            }
            return true;
        }

        public SsisValue? Evaluate(SsisExprNode node)
        {
            if (!ConsumeStep(node)) return null;

            return node switch
            {
                SsisLiteralNode lit => lit.Value,
                SsisVariableRefNode varRef => EvaluateVariableRef(varRef),
                SsisLineageRefNode linRef => EvaluateLineageRef(linRef),
                SsisUnaryNode unary => EvaluateUnary(unary),
                SsisCastNode cast => EvaluateCast(cast),
                SsisBinaryNode bin => EvaluateBinary(bin),
                SsisConditionalNode cond => EvaluateConditional(cond),
                SsisAssignmentNode assign => EvaluateAssignment(assign),
                SsisFunctionCallNode call => SsisExpressionFunctions.Invoke(call, this),
                SsisErrorNode => null,
                _ => null
            };
        }

        private SsisValue? EvaluateLineageRef(SsisLineageRefNode node)
        {
            if (!context.TryResolveLineage(node.LineageId, out var binding) || binding is null)
            {
                AddError(
                    SsisExpressionDiagnosticCodes.UnresolvedReference,
                    $"Lineage column '{node.RawToken}' was not found in the current Data Flow scope.",
                    node);
                return null;
            }

            if (binding.Sensitive && !binding.IsOverride && !context.AllowSensitiveValues)
            {
                AddWarning(
                    SsisExpressionDiagnosticCodes.SensitiveReferenceMasked,
                    $"Sensitive item '{node.RawToken}' is masked during design-time preview. Supply a temporary test override to evaluate with a sample value.",
                    node);
                return binding.Value.DataType.IsString
                    ? SsisValue.FromString("[SENSITIVE]")
                    : SsisValue.Null(binding.Value.DataType);
            }

            if (!string.IsNullOrEmpty(binding.InvalidDesignValueError))
            {
                AddError(
                    SsisExpressionDiagnosticCodes.InvalidDesignValue,
                    $"Column '{node.RawToken}' has an invalid design value: {binding.InvalidDesignValueError}",
                    node);
                return null;
            }

            return binding.Value;
        }

        private SsisValue? EvaluateVariableRef(SsisVariableRefNode node)
        {
            if (!context.TryResolve(node.Namespace, node.Name, node.IsColumn, out var binding) || binding is null)
            {
                AddError(
                    SsisExpressionDiagnosticCodes.UnresolvedReference,
                    node.IsColumn
                        ? $"Column '{node.RawToken}' was not found in the current scope. Provide a test override value to preview."
                        : $"Variable or parameter '{node.RawToken}' was not found in the current scope.",
                    node);
                return null;
            }

            if (binding.Sensitive && !binding.IsOverride && !context.AllowSensitiveValues)
            {
                AddWarning(
                    SsisExpressionDiagnosticCodes.SensitiveReferenceMasked,
                    $"Sensitive item '{node.RawToken}' is masked during design-time preview. Supply a temporary test override to evaluate with a sample value.",
                    node);
                return binding.Value.DataType.IsString
                    ? SsisValue.FromString("[SENSITIVE]")
                    : SsisValue.Null(binding.Value.DataType);
            }

            if (!string.IsNullOrEmpty(binding.InvalidDesignValueError))
            {
                AddError(
                    SsisExpressionDiagnosticCodes.InvalidDesignValue,
                    $"Variable or parameter '{node.RawToken}' has an invalid design value: {binding.InvalidDesignValueError}",
                    node);
                return null;
            }

            return binding.Value;
        }

        private SsisValue? EvaluateAssignment(SsisAssignmentNode node)
        {
            if (!context.TryResolve(node.Target.Namespace, node.Target.Name, isColumn: false, out var binding) || binding is null)
            {
                AddError(
                    SsisExpressionDiagnosticCodes.UnresolvedReference,
                    $"Assignment target variable '{node.Target.RawToken}' was not found in the current scope.",
                    node.Target);
                return null;
            }

            if (binding.ReadOnly
                || binding.Namespace.Equals("$Project", StringComparison.OrdinalIgnoreCase)
                || binding.Namespace.Equals("$Package", StringComparison.OrdinalIgnoreCase))
            {
                AddError(
                    SsisExpressionDiagnosticCodes.TypeMismatch,
                    $"Target '{node.Target.RawToken}' is read-only and cannot be assigned.",
                    node.Target);
                return null;
            }

            var rhs = Evaluate(node.Value);
            if (rhs is null) return null;

            var assigned = rhs.Value;
            var targetType = binding.Value.DataType;
            if (targetType.Kind != SsisDataTypeKind.Unknown && assigned.DataType != targetType)
            {
                var coerced = CastValue(assigned, targetType, node.Value);
                if (coerced is null) return null;
                assigned = coerced.Value;
            }

            context.ApplyAssignment(binding, assigned);
            return assigned;
        }

        private SsisValue? EvaluateUnary(SsisUnaryNode node)
        {
            var operand = Evaluate(node.Operand);
            if (operand is null) return null;
            var val = operand.Value;

            if (node.Operator == "!")
            {
                if (!val.DataType.IsBoolean)
                {
                    AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Operator '!' requires DT_BOOL operand, got {val.DataType.ToSsisString()}.", node);
                    return null;
                }
                return val.IsNull ? SsisValue.Null(SsisDataType.Bool) : SsisValue.FromBool(!(bool)val.RawValue!);
            }

            if (node.Operator == "~")
            {
                if (!val.DataType.IsIntegral)
                {
                    AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Bitwise '~' requires an integer operand, got {val.DataType.ToSsisString()}.", node);
                    return null;
                }
                if (val.IsNull) return SsisValue.Null(val.DataType);
                return val.RawValue switch
                {
                    sbyte v => new SsisValue(val.DataType, (sbyte)~v),
                    short v => new SsisValue(val.DataType, (short)~v),
                    int v => SsisValue.FromI4(~v),
                    long v => SsisValue.FromI8(~v),
                    byte v => new SsisValue(val.DataType, (byte)~v),
                    ushort v => new SsisValue(val.DataType, (ushort)~v),
                    uint v => new SsisValue(val.DataType, ~v),
                    ulong v => new SsisValue(val.DataType, ~v),
                    _ => null
                };
            }

            if (node.Operator is "+" or "-")
            {
                if (!val.DataType.IsNumeric)
                {
                    AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Unary '{node.Operator}' requires a numeric operand, got {val.DataType.ToSsisString()}.", node);
                    return null;
                }
                if (val.IsNull) return SsisValue.Null(val.DataType);
                if (node.Operator == "+") return val;

                try
                {
                    return val.RawValue switch
                    {
                        sbyte v => SsisValue.FromI4(-v),
                        short v => SsisValue.FromI4(-v),
                        int v => v == int.MinValue ? SsisValue.FromI8(-(long)v) : SsisValue.FromI4(-v),
                        long v => checked(SsisValue.FromI8(-v)),
                        byte v => SsisValue.FromI4(-v),
                        ushort v => SsisValue.FromI4(-v),
                        uint v => SsisValue.FromI8(-(long)v),
                        ulong v when v <= (ulong)long.MaxValue => SsisValue.FromI8(-(long)v),
                        ulong v when v == 9_223_372_036_854_775_808UL => SsisValue.FromI8(long.MinValue),
                        ulong => throw new OverflowException(),
                        float v => new SsisValue(SsisDataType.R4, -v),
                        double v => SsisValue.FromR8(-v),
                        decimal v => new SsisValue(val.DataType, -v),
                        SqlDecimal v => new SsisValue(val.DataType, -v),
                        _ => throw new OverflowException()
                    };
                }
                catch (OverflowException)
                {
                    AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, $"Arithmetic overflow during unary negation of {val.DataType.ToSsisString()}.", node);
                    return null;
                }
            }

            return null;
        }

        private SsisValue? EvaluateCast(SsisCastNode node)
        {
            var operand = Evaluate(node.Operand);
            if (operand is null) return null;
            return CastValue(operand.Value, node.TargetType, node);
        }

        private SsisValue? EvaluateConditional(SsisConditionalNode node)
        {
            var cond = Evaluate(node.Condition);
            if (cond is null) return null;
            if (!cond.Value.DataType.IsBoolean)
            {
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Conditional '? :' predicate must evaluate to DT_BOOL, got {cond.Value.DataType.ToSsisString()}.", node.Condition);
                return null;
            }

            if (cond.Value.IsNull)
            {
                // Condition is NULL -> infer branch types statically without eagerly evaluating runtime
                // operations (e.g. 1/0, out-of-range substring, side effects) on unevaluated branches.
                var trueType = InferStaticType(node.WhenTrue);
                if (trueType is null) return null;
                var falseType = InferStaticType(node.WhenFalse);
                if (falseType is null) return null;

                var commonType = ResolveConditionalBranchType(trueType.Value, falseType.Value, node);
                if (commonType is null) return null;
                return SsisValue.Null(commonType.Value);
            }

            return (bool)cond.Value.RawValue!
                ? Evaluate(node.WhenTrue)
                : Evaluate(node.WhenFalse);
        }

        private SsisDataType? InferStaticType(SsisExprNode node)
        {
            if (!ConsumeStep(node)) return null;

            switch (node)
            {
                case SsisLiteralNode lit:
                    return lit.Value.DataType;

                case SsisVariableRefNode varRef:
                    if (!context.TryResolve(varRef.Namespace, varRef.Name, varRef.IsColumn, out var binding) || binding is null)
                    {
                        AddError(
                            SsisExpressionDiagnosticCodes.UnresolvedReference,
                            varRef.IsColumn
                                ? $"Column '{varRef.RawToken}' was not found in the current scope. Provide a test override value to preview."
                                : $"Variable or parameter '{varRef.RawToken}' was not found in the current scope.",
                            varRef);
                        return null;
                    }
                    return binding.Value.DataType;

                case SsisLineageRefNode linRef:
                    if (!context.TryResolveLineage(linRef.LineageId, out var linBinding) || linBinding is null)
                    {
                        AddError(
                            SsisExpressionDiagnosticCodes.UnresolvedReference,
                            $"Lineage column '{linRef.RawToken}' was not found in the current Data Flow scope.",
                            linRef);
                        return null;
                    }
                    return linBinding.Value.DataType;

                case SsisCastNode cast:
                    return cast.TargetType;

                case SsisUnaryNode unary:
                    if (unary.Operator == "!") return SsisDataType.Bool;
                    return InferStaticType(unary.Operand);

                case SsisBinaryNode bin:
                {
                    if (bin.Operator is "==" or "!=" or "<" or "<=" or ">" or ">=" or "&&" or "||")
                    {
                        return SsisDataType.Bool;
                    }
                    var leftType = InferStaticType(bin.Left);
                    if (leftType is null) return null;
                    var rightType = InferStaticType(bin.Right);
                    if (rightType is null) return null;
                    if (bin.Operator == "+" && leftType.Value.IsString && rightType.Value.IsString)
                    {
                        var maxLen = Math.Max(leftType.Value.Length ?? 4000, rightType.Value.Length ?? 4000);
                        return leftType.Value.Kind == SsisDataTypeKind.Str && rightType.Value.Kind == SsisDataTypeKind.Str
                            ? SsisDataType.Str(maxLen, leftType.Value.CodePage ?? rightType.Value.CodePage ?? 1252)
                            : SsisDataType.Wstr(maxLen);
                    }
                    if (leftType.Value.IsNumeric && rightType.Value.IsNumeric)
                    {
                        return PromoteNumeric(leftType.Value, rightType.Value);
                    }
                    return leftType.Value.Kind != SsisDataTypeKind.Unknown ? leftType.Value : rightType.Value;
                }

                case SsisConditionalNode cond:
                {
                    var t = InferStaticType(cond.WhenTrue);
                    if (t is null) return null;
                    var f = InferStaticType(cond.WhenFalse);
                    if (f is null) return null;
                    return ResolveConditionalBranchType(t.Value, f.Value, cond);
                }

                case SsisAssignmentNode assign:
                    return InferStaticType(assign.Value);

                case SsisFunctionCallNode call:
                    return InferFunctionReturnType(call);

                case SsisErrorNode:
                    return null;

                default:
                    return SsisDataType.Unknown;
            }
        }

        private SsisDataType? InferFunctionReturnType(SsisFunctionCallNode call)
        {
            var fn = call.FunctionName.ToUpperInvariant();
            switch (fn)
            {
                case "NULL":
                    // NULL(DT_*) is parsed as a cast/type-spec function; evaluate safely (no side effects or errors for valid type).
                    return SsisExpressionFunctions.Invoke(call, this)?.DataType;

                case "ISNULL":
                    return SsisDataType.Bool;

                case "LEN":
                case "FINDSTRING":
                case "DATEPART":
                case "DATEDIFF":
                case "YEAR":
                case "MONTH":
                case "DAY":
                case "SIGN":
                case "TOKENCOUNT":
                    return SsisDataType.I4;

                case "CODEPOINT":
                    return SsisDataType.UI2;

                case "GETDATE":
                case "GETUTCDATE":
                case "DATEADD":
                    return SsisDataType.DbTimestamp;

                case "UPPER":
                case "LOWER":
                case "TRIM":
                case "LTRIM":
                case "RTRIM":
                case "SUBSTRING":
                case "REPLACE":
                case "LEFT":
                case "RIGHT":
                case "REVERSE":
                case "REPLICATE":
                case "HEX":
                case "TOKEN":
                    return SsisDataType.Wstr(4000);

                case "SQRT":
                case "POWER":
                case "EXP":
                case "LN":
                case "LOG":
                case "SIN":
                case "COS":
                case "TAN":
                case "ASIN":
                case "ACOS":
                case "ATAN":
                    return SsisDataType.R8;

                case "ABS":
                case "CEILING":
                case "FLOOR":
                case "ROUND":
                case "SQUARE":
                    return call.Arguments.Count > 0 ? InferStaticType(call.Arguments[0]) : SsisDataType.R8;

                case "REPLACENULL":
                    if (call.Arguments.Count == 2)
                    {
                        var a = InferStaticType(call.Arguments[0]);
                        var b = InferStaticType(call.Arguments[1]);
                        if (a is null || b is null) return null;
                        return a.Value.Kind != SsisDataTypeKind.Unknown ? a.Value : b.Value;
                    }
                    return SsisDataType.Unknown;

                default:
                    return SsisDataType.Unknown;
            }
        }

        private SsisDataType? ResolveConditionalBranchType(SsisDataType left, SsisDataType right, SsisConditionalNode node)
        {
            if (left.Kind == SsisDataTypeKind.Unknown) return right;
            if (right.Kind == SsisDataTypeKind.Unknown) return left;
            if (left.IsString && right.IsString)
            {
                var maxLen = Math.Max(left.Length ?? 4000, right.Length ?? 4000);
                return left.Kind == SsisDataTypeKind.Str && right.Kind == SsisDataTypeKind.Str
                    ? SsisDataType.Str(maxLen, left.CodePage ?? right.CodePage ?? 1252)
                    : SsisDataType.Wstr(maxLen);
            }
            if (left.IsNumeric && right.IsNumeric) return PromoteNumeric(left, right);
            if (left.IsBoolean && right.IsBoolean) return SsisDataType.Bool;
            if (left.IsTime && right.IsTime)
            {
                return left.Kind == SsisDataTypeKind.DbTime2 || right.Kind == SsisDataTypeKind.DbTime2
                    ? SsisDataType.DbTime2()
                    : SsisDataType.DbTime;
            }
            if (left.IsDateTime && right.IsDateTime)
            {
                return left.Kind == SsisDataTypeKind.DbTimestampOffset || right.Kind == SsisDataTypeKind.DbTimestampOffset
                    ? SsisDataType.DbTimestampOffset()
                    : SsisDataType.DbTimestamp;
            }
            if (left.Kind == right.Kind) return left;

            AddError(
                SsisExpressionDiagnosticCodes.TypeMismatch,
                $"Conditional '? :' branches have incompatible types {left.ToSsisString()} and {right.ToSsisString()}.",
                node);
            return null;
        }

        private SsisValue? EvaluateBinary(SsisBinaryNode node)
        {
            // Short-circuit logical operators with authentic SSIS 3-valued logic
            // (FALSE && NULL == FALSE, NULL && FALSE == FALSE, TRUE || NULL == TRUE, NULL || TRUE == TRUE).
            if (node.Operator is "&&" or "||")
            {
                var left = Evaluate(node.Left);
                if (left is null) return null;
                if (!left.Value.DataType.IsBoolean)
                {
                    AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Logical '{node.Operator}' requires DT_BOOL operands, got {left.Value.DataType.ToSsisString()}.", node.Left);
                    return null;
                }

                if (!left.Value.IsNull)
                {
                    var leftBool = (bool)left.Value.RawValue!;
                    if (node.Operator == "&&" && !leftBool) return SsisValue.FromBool(false);
                    if (node.Operator == "||" && leftBool) return SsisValue.FromBool(true);
                }

                var right = Evaluate(node.Right);
                if (right is null) return null;
                if (!right.Value.DataType.IsBoolean)
                {
                    AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Logical '{node.Operator}' requires DT_BOOL operands, got {right.Value.DataType.ToSsisString()}.", node.Right);
                    return null;
                }
                if (right.Value.IsNull) return SsisValue.Null(SsisDataType.Bool);
                var rightBool = (bool)right.Value.RawValue!;
                if (left.Value.IsNull)
                {
                    if (node.Operator == "&&" && !rightBool) return SsisValue.FromBool(false);
                    if (node.Operator == "||" && rightBool) return SsisValue.FromBool(true);
                    return SsisValue.Null(SsisDataType.Bool);
                }
                return SsisValue.FromBool(rightBool);
            }

            var lv = Evaluate(node.Left);
            if (lv is null) return null;
            var rv = Evaluate(node.Right);
            if (rv is null) return null;

            var l = lv.Value;
            var r = rv.Value;

            return node.Operator switch
            {
                "+" => EvaluatePlus(l, r, node),
                "-" or "*" or "/" or "%" => EvaluateArithmetic(l, r, node.Operator, node),
                "&" or "|" or "^" => EvaluateBitwise(l, r, node.Operator, node),
                "==" or "!=" or "<" or "<=" or ">" or ">=" => EvaluateComparison(l, r, node.Operator, node),
                _ => null
            };
        }

        private SsisValue? EvaluatePlus(SsisValue l, SsisValue r, SsisBinaryNode node)
        {
            // String concatenation if either side is string (both must be string in SSIS — no implicit int+str!)
            if (l.DataType.IsString || r.DataType.IsString)
            {
                if (!l.DataType.IsString && !(l.IsNull && l.DataType.Kind == SsisDataTypeKind.Unknown))
                {
                    AddError(SsisExpressionDiagnosticCodes.TypeMismatch,
                        $"Cannot concatenate {l.DataType.ToSsisString()} with {r.DataType.ToSsisString()}. Cast to (DT_WSTR, n) first.", node);
                    return null;
                }
                if (!r.DataType.IsString && !(r.IsNull && r.DataType.Kind == SsisDataTypeKind.Unknown))
                {
                    AddError(SsisExpressionDiagnosticCodes.TypeMismatch,
                        $"Cannot concatenate {l.DataType.ToSsisString()} with {r.DataType.ToSsisString()}. Cast to (DT_WSTR, n) first.", node);
                    return null;
                }

                var combinedLen = Math.Min(4000, (l.DataType.Length ?? 4000) + (r.DataType.Length ?? 4000));
                if (l.IsNull || r.IsNull) return SsisValue.Null(SsisDataType.Wstr(combinedLen));

                var ls = (string)l.RawValue!;
                var rs = (string)r.RawValue!;
                if (ls.Length + rs.Length > limits.MaxStringResultLength)
                {
                    AddError(SsisExpressionDiagnosticCodes.StringResultTooLong,
                        $"Concatenated string length exceeds limit of {limits.MaxStringResultLength} characters.", node);
                    return null;
                }
                var combined = ls + rs;
                return SsisValue.FromString(combined, Math.Min(4000, Math.Max(1, combined.Length)));
            }

            return EvaluateArithmetic(l, r, "+", node);
        }

        private SsisValue? EvaluateArithmetic(SsisValue l, SsisValue r, string op, SsisBinaryNode node)
        {
            if (l.IsNull && l.DataType.Kind == SsisDataTypeKind.Unknown && r.DataType.IsNumeric)
                return SsisValue.Null(r.DataType);
            if (r.IsNull && r.DataType.Kind == SsisDataTypeKind.Unknown && l.DataType.IsNumeric)
                return SsisValue.Null(l.DataType);
            if (l.IsNull && r.IsNull && l.DataType.Kind == SsisDataTypeKind.Unknown && r.DataType.Kind == SsisDataTypeKind.Unknown)
                return SsisValue.Null(SsisDataType.Unknown);

            if (!l.DataType.IsNumeric || !r.DataType.IsNumeric)
            {
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch,
                    $"Operator '{op}' cannot be applied to {l.DataType.ToSsisString()} and {r.DataType.ToSsisString()}.", node);
                return null;
            }

            var promoted = PromoteNumeric(l.DataType, r.DataType);
            if (l.IsNull || r.IsNull) return SsisValue.Null(promoted);

            try
            {
                if (promoted.IsFloatingPoint)
                {
                    var dl = ToDouble(l);
                    var dr = ToDouble(r);
                    if (op is "/" or "%" && dr == 0d)
                    {
                        AddError(SsisExpressionDiagnosticCodes.DivideByZero, "Division by zero.", node);
                        return null;
                    }
                    var res = op switch
                    {
                        "+" => dl + dr,
                        "-" => dl - dr,
                        "*" => dl * dr,
                        "/" => dl / dr,
                        "%" => dl % dr,
                        _ => 0d
                    };
                    if (!double.IsFinite(res))
                    {
                        AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "Floating-point overflow during arithmetic operation.", node);
                        return null;
                    }
                    return SsisValue.FromR8(res);
                }

                if (promoted.IsDecimalLike)
                {
                    var useHighPrecision = l.RawValue is SqlDecimal || r.RawValue is SqlDecimal || (promoted.Precision ?? 18) > 28;
                    if (useHighPrecision)
                    {
                        var sl = ToSqlDecimal(l);
                        var sr = ToSqlDecimal(r);
                        if (op is "/" or "%" && sr == 0)
                        {
                            AddError(SsisExpressionDiagnosticCodes.DivideByZero, "Division by zero.", node);
                            return null;
                        }
                        var sres = op switch
                        {
                            "+" => sl + sr,
                            "-" => sl - sr,
                            "*" => sl * sr,
                            "/" => sl / sr,
                            "%" => SqlDecimalRemainder(sl, sr),
                            _ => new SqlDecimal(0)
                        };
                        var resultType = SsisDataType.Numeric(sres.Precision, sres.Scale);
                        return new SsisValue(resultType, sres);
                    }

                    try
                    {
                        var ml = Convert.ToDecimal(l.RawValue, CultureInfo.InvariantCulture);
                        var mr = Convert.ToDecimal(r.RawValue, CultureInfo.InvariantCulture);
                        if (op is "/" or "%" && mr == 0m)
                        {
                            AddError(SsisExpressionDiagnosticCodes.DivideByZero, "Division by zero.", node);
                            return null;
                        }
                        var res = op switch
                        {
                            "+" => ml + mr,
                            "-" => ml - mr,
                            "*" => ml * mr,
                            "/" => ml / mr,
                            "%" => ml % mr,
                            _ => 0m
                        };
                        return new SsisValue(promoted, res);
                    }
                    catch (OverflowException)
                    {
                        // Promote seamlessly to 38-digit SqlDecimal before declaring overflow.
                        var sl = ToSqlDecimal(l);
                        var sr = ToSqlDecimal(r);
                        if (op is "/" or "%" && sr == 0)
                        {
                            AddError(SsisExpressionDiagnosticCodes.DivideByZero, "Division by zero.", node);
                            return null;
                        }
                        var sres = op switch
                        {
                            "+" => sl + sr,
                            "-" => sl - sr,
                            "*" => sl * sr,
                            "/" => sl / sr,
                            "%" => SqlDecimalRemainder(sl, sr),
                            _ => new SqlDecimal(0)
                        };
                        return new SsisValue(SsisDataType.Numeric(sres.Precision, sres.Scale), sres);
                    }
                }

                if (promoted.Kind == SsisDataTypeKind.UI8)
                {
                    var ul = Convert.ToUInt64(l.RawValue, CultureInfo.InvariantCulture);
                    var ur = Convert.ToUInt64(r.RawValue, CultureInfo.InvariantCulture);
                    if (op is "/" or "%" && ur == 0ul)
                    {
                        AddError(SsisExpressionDiagnosticCodes.DivideByZero, "Division by zero.", node);
                        return null;
                    }
                    var res = op switch
                    {
                        "+" => checked(ul + ur),
                        "-" => checked(ul - ur),
                        "*" => checked(ul * ur),
                        "/" => ul / ur,
                        "%" => ul % ur,
                        _ => 0ul
                    };
                    return new SsisValue(SsisDataType.UI8, res);
                }

                // Signed integral promotion (I4 or I8)
                var il = Convert.ToInt64(l.RawValue, CultureInfo.InvariantCulture);
                var ir = Convert.ToInt64(r.RawValue, CultureInfo.InvariantCulture);
                if (op is "/" or "%" && ir == 0L)
                {
                    AddError(SsisExpressionDiagnosticCodes.DivideByZero, "Division by zero.", node);
                    return null;
                }
                var ires = op switch
                {
                    "+" => checked(il + ir),
                    "-" => checked(il - ir),
                    "*" => checked(il * ir),
                    "/" => checked(il / ir),
                    "%" => checked(il % ir),
                    _ => 0L
                };
                if (promoted.Kind == SsisDataTypeKind.I4)
                {
                    if (ires < int.MinValue || ires > int.MaxValue)
                    {
                        AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, $"Arithmetic overflow in '{op}' operation for DT_I4.", node);
                        return null;
                    }
                    return SsisValue.FromI4((int)ires);
                }
                return SsisValue.FromI8(ires);
            }
            catch (Exception ex) when (ex is OverflowException or SqlTypeException)
            {
                AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, $"Arithmetic overflow in '{op}' operation.", node);
                return null;
            }
        }

        private SsisValue? EvaluateBitwise(SsisValue l, SsisValue r, string op, SsisBinaryNode node)
        {
            if (l.IsNull && l.DataType.Kind == SsisDataTypeKind.Unknown && r.DataType.IsIntegral)
                return SsisValue.Null(r.DataType);
            if (r.IsNull && r.DataType.Kind == SsisDataTypeKind.Unknown && l.DataType.IsIntegral)
                return SsisValue.Null(l.DataType);

            if (!l.DataType.IsIntegral || !r.DataType.IsIntegral)
            {
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch,
                    $"Bitwise '{op}' requires integer operands, got {l.DataType.ToSsisString()} and {r.DataType.ToSsisString()}.", node);
                return null;
            }

            var isUi8 = l.DataType.Kind == SsisDataTypeKind.UI8 || r.DataType.Kind == SsisDataTypeKind.UI8;
            var promoted = isUi8 ? SsisDataType.UI8 : PromoteNumeric(l.DataType, r.DataType);
            if (l.IsNull || r.IsNull) return SsisValue.Null(promoted);

            if (isUi8)
            {
                var ul = l.RawValue is ulong lu
                    ? lu
                    : unchecked((ulong)Convert.ToInt64(l.RawValue, CultureInfo.InvariantCulture));
                var ur = r.RawValue is ulong ru
                    ? ru
                    : unchecked((ulong)Convert.ToInt64(r.RawValue, CultureInfo.InvariantCulture));
                var ures = op switch
                {
                    "&" => ul & ur,
                    "|" => ul | ur,
                    "^" => ul ^ ur,
                    _ => 0UL
                };
                return new SsisValue(SsisDataType.UI8, ures);
            }

            var il = Convert.ToInt64(l.RawValue, CultureInfo.InvariantCulture);
            var ir = Convert.ToInt64(r.RawValue, CultureInfo.InvariantCulture);
            var res = op switch
            {
                "&" => il & ir,
                "|" => il | ir,
                "^" => il ^ ir,
                _ => 0L
            };
            return promoted.Kind == SsisDataTypeKind.I4
                ? SsisValue.FromI4((int)res)
                : SsisValue.FromI8(res);
        }

        private SsisValue? EvaluateComparison(SsisValue l, SsisValue r, string op, SsisBinaryNode node)
        {
            // Authentic SSIS NULL propagation: ANY comparison with NULL returns NULL (DT_BOOL), never True/False!
            if (l.IsNull || r.IsNull)
            {
                // Still type-check non-unknown pairs so invalid comparisons like "abc" == 123 flag errors.
                if (l.DataType.Kind != SsisDataTypeKind.Unknown && r.DataType.Kind != SsisDataTypeKind.Unknown
                    && !AreComparable(l.DataType, r.DataType))
                {
                    AddError(SsisExpressionDiagnosticCodes.TypeMismatch,
                        $"Cannot compare {l.DataType.ToSsisString()} and {r.DataType.ToSsisString()} with '{op}'.", node);
                    return null;
                }
                return SsisValue.Null(SsisDataType.Bool);
            }

            if (!AreComparable(l.DataType, r.DataType))
            {
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch,
                    $"Cannot compare {l.DataType.ToSsisString()} and {r.DataType.ToSsisString()} with '{op}'.", node);
                return null;
            }

            if (l.DataType.IsBoolean && r.DataType.IsBoolean)
            {
                if (op is "<" or "<=" or ">" or ">=")
                {
                    AddError(SsisExpressionDiagnosticCodes.TypeMismatch,
                        $"Relational operator '{op}' is not valid for DT_BOOL operands.", node);
                    return null;
                }
                var eq = (bool)l.RawValue! == (bool)r.RawValue!;
                return SsisValue.FromBool(op == "==" ? eq : !eq);
            }

            int cmp;
            if (l.DataType.IsString && r.DataType.IsString)
            {
                // SSIS string comparisons are case-sensitive ordinal by default.
                cmp = string.CompareOrdinal((string)l.RawValue!, (string)r.RawValue!);
            }
            else if (l.DataType.IsNumeric && r.DataType.IsNumeric)
            {
                var promoted = PromoteNumeric(l.DataType, r.DataType);
                if (promoted.IsFloatingPoint)
                {
                    cmp = ToDouble(l).CompareTo(ToDouble(r));
                }
                else if (promoted.IsDecimalLike)
                {
                    cmp = ToSqlDecimal(l).CompareTo(ToSqlDecimal(r));
                }
                else if (promoted.Kind == SsisDataTypeKind.UI8)
                {
                    cmp = Convert.ToUInt64(l.RawValue, CultureInfo.InvariantCulture)
                        .CompareTo(Convert.ToUInt64(r.RawValue, CultureInfo.InvariantCulture));
                }
                else
                {
                    cmp = Convert.ToInt64(l.RawValue, CultureInfo.InvariantCulture)
                        .CompareTo(Convert.ToInt64(r.RawValue, CultureInfo.InvariantCulture));
                }
            }
            else if (l.DataType.IsTime && r.DataType.IsTime)
            {
                var tl = l.RawValue is TimeSpan tsL ? tsL : TimeSpan.Zero;
                var tr = r.RawValue is TimeSpan tsR ? tsR : TimeSpan.Zero;
                cmp = tl.CompareTo(tr);
            }
            else if (l.DataType.IsDateTime && r.DataType.IsDateTime)
            {
                if (l.RawValue is DateTimeOffset || r.RawValue is DateTimeOffset)
                {
                    var dtoL = ToDateTimeOffset(l);
                    var dtoR = ToDateTimeOffset(r);
                    cmp = dtoL.CompareTo(dtoR);
                }
                else
                {
                    var dl = ToDateTime(l);
                    var dr = ToDateTime(r);
                    cmp = dl.CompareTo(dr);
                }
            }
            else if (l.DataType.Kind == SsisDataTypeKind.Guid && r.DataType.Kind == SsisDataTypeKind.Guid)
            {
                var eq = (Guid)l.RawValue! == (Guid)r.RawValue!;
                if (op is "==" or "!=") return SsisValue.FromBool(op == "==" ? eq : !eq);
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Operator '{op}' is not supported for DT_GUID.", node);
                return null;
            }
            else
            {
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch,
                    $"Cannot compare {l.DataType.ToSsisString()} and {r.DataType.ToSsisString()}.", node);
                return null;
            }

            var result = op switch
            {
                "==" => cmp == 0,
                "!=" => cmp != 0,
                "<" => cmp < 0,
                "<=" => cmp <= 0,
                ">" => cmp > 0,
                ">=" => cmp >= 0,
                _ => false
            };
            return SsisValue.FromBool(result);
        }

        public SsisValue? CastValue(SsisValue source, SsisDataType target, SsisExprNode node)
        {
            if (source.IsNull)
            {
                return SsisValue.Null(target);
            }

            try
            {
                switch (target.Kind)
                {
                    case SsisDataTypeKind.Wstr:
                    {
                        var str = source.FormatDisplay();
                        var maxLen = target.Length ?? 4000;
                        if (str.Length > maxLen)
                        {
                            AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                                $"Cast to {target.ToSsisString()} truncated string from {str.Length} to {maxLen} characters.", node);
                            str = str[..maxLen];
                        }
                        return new SsisValue(target, str);
                    }

                    case SsisDataTypeKind.Str:
                    {
                        var str = source.FormatDisplay();
                        var maxBytes = target.Length ?? 255;
                        var codePage = target.CodePage ?? 1252;
                        if (!SsisCodePages.TryGetEncoding(codePage, out var encoding))
                        {
                            AddError(SsisExpressionDiagnosticCodes.InvalidCastSpec,
                                $"Unsupported code page '{codePage}' in {target.ToSsisString()}.", node);
                            return null;
                        }

                        var (truncatedStr, originalBytes, _, wasTruncated) = SsisCodePages.TruncateToCodePageBytes(str, encoding, maxBytes);
                        if (wasTruncated)
                        {
                            AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                                $"Cast to {target.ToSsisString()} truncated string from {originalBytes} to {maxBytes} bytes in code page {codePage}.", node);
                        }
                        return new SsisValue(target, truncatedStr);
                    }

                    case SsisDataTypeKind.NText or SsisDataTypeKind.Text:
                        return new SsisValue(target, source.FormatDisplay());

                    case SsisDataTypeKind.Bool:
                    {
                        if (source.RawValue is bool b) return SsisValue.FromBool(b);
                        if (source.RawValue is SqlDecimal sdBool) return SsisValue.FromBool(sdBool.CompareTo(new SqlDecimal(0)) != 0);
                        if (source.DataType.IsNumeric) return SsisValue.FromBool(Convert.ToDecimal(source.RawValue, CultureInfo.InvariantCulture) != 0m);
                        if (source.RawValue is string s)
                        {
                            var t = s.Trim();
                            if (bool.TryParse(t, out var pb)) return SsisValue.FromBool(pb);
                            if (t is "1" or "-1") return SsisValue.FromBool(true);
                            if (t == "0") return SsisValue.FromBool(false);
                        }
                        AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Cannot cast value '{source.FormatDisplay()}' to DT_BOOL.", node);
                        return null;
                    }

                    case SsisDataTypeKind.I1:
                        return CastIntegral(source, target, node, d => checked((sbyte)d), sbyte.MinValue, sbyte.MaxValue);
                    case SsisDataTypeKind.I2:
                        return CastIntegral(source, target, node, d => checked((short)d), short.MinValue, short.MaxValue);
                    case SsisDataTypeKind.I4:
                        return CastIntegral(source, target, node, d => checked((int)d), int.MinValue, int.MaxValue);
                    case SsisDataTypeKind.I8:
                        return CastIntegral(source, target, node, d => checked((long)d), long.MinValue, long.MaxValue);
                    case SsisDataTypeKind.UI1:
                        return CastIntegral(source, target, node, d => checked((byte)d), byte.MinValue, byte.MaxValue);
                    case SsisDataTypeKind.UI2:
                        return CastIntegral(source, target, node, d => checked((ushort)d), ushort.MinValue, ushort.MaxValue);
                    case SsisDataTypeKind.UI4:
                        return CastIntegral(source, target, node, d => checked((uint)d), uint.MinValue, uint.MaxValue);
                    case SsisDataTypeKind.UI8:
                        return CastIntegral(source, target, node, d => checked((ulong)d), ulong.MinValue, ulong.MaxValue);

                    case SsisDataTypeKind.R4:
                    {
                        var f = source.RawValue switch
                        {
                            string s => float.Parse(s.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture),
                            SqlDecimal sd => (float)sd.ToDouble(),
                            _ => Convert.ToSingle(source.RawValue, CultureInfo.InvariantCulture)
                        };
                        if (!float.IsFinite(f))
                        {
                            AddError(SsisExpressionDiagnosticCodes.CastOverflow, $"Value overflows {target.ToSsisString()}.", node);
                            return null;
                        }
                        return new SsisValue(target, f);
                    }

                    case SsisDataTypeKind.R8:
                    {
                        var d = source.RawValue switch
                        {
                            string s => double.Parse(s.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture),
                            SqlDecimal sd => sd.ToDouble(),
                            _ => Convert.ToDouble(source.RawValue, CultureInfo.InvariantCulture)
                        };
                        if (!double.IsFinite(d))
                        {
                            AddError(SsisExpressionDiagnosticCodes.CastOverflow, $"Value overflows {target.ToSsisString()}.", node);
                            return null;
                        }
                        return SsisValue.FromR8(d);
                    }

                    case SsisDataTypeKind.Cy:
                    {
                        const decimal cyMin = -922_337_203_685_477.5808m;
                        const decimal cyMax = 922_337_203_685_477.5807m;
                        var m = ToDecimalForCast(source);
                        var rounded = Math.Round(m, 4, MidpointRounding.AwayFromZero);
                        if (rounded < cyMin || rounded > cyMax)
                        {
                            AddError(SsisExpressionDiagnosticCodes.CastOverflow,
                                $"Value '{rounded.ToString(CultureInfo.InvariantCulture)}' overflows DT_CY.", node);
                            return null;
                        }
                        if (rounded != m)
                        {
                            AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                                $"Cast to DT_CY rounded fractional digits beyond scale 4.", node);
                        }
                        return new SsisValue(target, rounded);
                    }

                    case SsisDataTypeKind.Decimal:
                    {
                        var scale = target.Scale ?? 4;
                        var sd = ToSqlDecimalForCast(source);
                        var rounded = SqlDecimal.Round(sd, scale);
                        if (rounded != sd)
                        {
                            AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                                $"Cast to {target.ToSsisString()} truncated/rounded fractional digits beyond scale {scale}.", node);
                        }
                        var intDigits = CountIntegerDigits(rounded);
                        var maxIntDigits = 29 - scale;
                        if (intDigits > maxIntDigits)
                        {
                            AddError(SsisExpressionDiagnosticCodes.CastOverflow,
                                $"Value '{rounded}' overflows {target.ToSsisString()} (max {maxIntDigits} integer digits).", node);
                            return null;
                        }
                        var scaled = SqlDecimal.ConvertToPrecScale(rounded, 29, (byte)scale);
                        if (source.RawValue is not SqlDecimal && TryToDecimal(scaled, out var decVal))
                        {
                            return new SsisValue(target, decVal);
                        }
                        return new SsisValue(target, scaled);
                    }

                    case SsisDataTypeKind.Numeric:
                    {
                        var precision = target.Precision ?? 18;
                        var scale = target.Scale ?? 2;
                        var sd = ToSqlDecimalForCast(source);
                        var rounded = SqlDecimal.Round(sd, scale);
                        if (rounded != sd)
                        {
                            AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                                $"Cast to {target.ToSsisString()} truncated/rounded fractional digits beyond scale {scale}.", node);
                        }
                        var intDigits = CountIntegerDigits(rounded);
                        var maxIntDigits = precision - scale;
                        if (intDigits > maxIntDigits)
                        {
                            AddError(SsisExpressionDiagnosticCodes.CastOverflow,
                                $"Value '{rounded}' overflows {target.ToSsisString()} (max {maxIntDigits} integer digits).", node);
                            return null;
                        }
                        var scaled = SqlDecimal.ConvertToPrecScale(rounded, (byte)precision, (byte)scale);
                        if (precision <= 28 && source.RawValue is not SqlDecimal && TryToDecimal(scaled, out var decVal))
                        {
                            return new SsisValue(target, decVal);
                        }
                        return new SsisValue(target, scaled);
                    }

                    case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                        or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
                    {
                        DateTime dt;
                        if (source.RawValue is DateTime existing) dt = existing;
                        else if (source.RawValue is DateTimeOffset dto) dt = dto.DateTime;
                        else if (source.RawValue is string s) dt = DateTime.Parse(s.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces);
                        else
                        {
                            AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Cannot cast {source.DataType.ToSsisString()} to {target.ToSsisString()}.", node);
                            return null;
                        }
                        if (target.Kind == SsisDataTypeKind.DbDate) dt = dt.Date;
                        return new SsisValue(target, dt);
                    }

                    case SsisDataTypeKind.DbTimestampOffset:
                    {
                        DateTimeOffset dto;
                        if (source.RawValue is DateTimeOffset existing) dto = existing;
                        else if (source.RawValue is DateTime dt) dto = new DateTimeOffset(dt);
                        else if (source.RawValue is string s) dto = DateTimeOffset.Parse(s.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces);
                        else
                        {
                            AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Cannot cast {source.DataType.ToSsisString()} to {target.ToSsisString()}.", node);
                            return null;
                        }
                        return new SsisValue(target, dto);
                    }

                    case SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2:
                    {
                        TimeSpan ts;
                        if (source.RawValue is TimeSpan existing) ts = existing;
                        else if (source.RawValue is DateTime dt) ts = dt.TimeOfDay;
                        else if (source.RawValue is string s) ts = TimeSpan.Parse(s.Trim(), CultureInfo.InvariantCulture);
                        else
                        {
                            AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Cannot cast {source.DataType.ToSsisString()} to {target.ToSsisString()}.", node);
                            return null;
                        }
                        return new SsisValue(target, ts);
                    }

                    case SsisDataTypeKind.Guid:
                    {
                        if (source.RawValue is Guid g) return new SsisValue(target, g);
                        if (source.RawValue is string s && Guid.TryParse(s.Trim(), out var pg)) return new SsisValue(target, pg);
                        AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Cannot cast '{source.FormatDisplay()}' to DT_GUID.", node);
                        return null;
                    }

                    case SsisDataTypeKind.Bytes:
                    {
                        byte[] bytes;
                        if (source.RawValue is byte[] b) bytes = b;
                        else if (source.RawValue is string s) bytes = Encoding.UTF8.GetBytes(s);
                        else
                        {
                            AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Cannot cast {source.DataType.ToSsisString()} to {target.ToSsisString()}.", node);
                            return null;
                        }
                        var maxLen = target.Length ?? 256;
                        if (bytes.Length > maxLen)
                        {
                            AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                                $"Cast to {target.ToSsisString()} truncated byte array from {bytes.Length} to {maxLen} bytes.", node);
                            bytes = bytes[..maxLen];
                        }
                        return new SsisValue(target, bytes);
                    }

                    default:
                        return new SsisValue(target, source.RawValue);
                }
            }
            catch (Exception ex) when (ex is OverflowException or SqlTypeException)
            {
                AddError(SsisExpressionDiagnosticCodes.CastOverflow, $"Value '{source.FormatDisplay()}' overflows {target.ToSsisString()}.", node);
                return null;
            }
            catch (FormatException)
            {
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Cannot parse '{source.FormatDisplay()}' as {target.ToSsisString()}.", node);
                return null;
            }
        }

        private SsisValue? CastIntegral(
            SsisValue source,
            SsisDataType target,
            SsisExprNode node,
            Func<decimal, object> convert,
            decimal min,
            decimal max)
        {
            decimal d;
            if (source.RawValue is bool b)
            {
                d = b ? 1m : 0m;
            }
            else if (source.RawValue is string s)
            {
                d = decimal.Parse(s.Trim(), NumberStyles.Number, CultureInfo.InvariantCulture);
            }
            else if (source.RawValue is SqlDecimal sdInt)
            {
                d = (decimal)sdInt;
            }
            else if (source.DataType.IsNumeric)
            {
                d = Convert.ToDecimal(source.RawValue, CultureInfo.InvariantCulture);
            }
            else
            {
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Cannot cast {source.DataType.ToSsisString()} to {target.ToSsisString()}.", node);
                return null;
            }

            var truncated = Math.Truncate(d);
            if (truncated != d)
            {
                AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                    $"Cast to {target.ToSsisString()} truncated fractional part of {d.ToString(CultureInfo.InvariantCulture)}.", node);
            }

            if (truncated < min || truncated > max)
            {
                AddError(SsisExpressionDiagnosticCodes.CastOverflow,
                    $"Value {truncated.ToString(CultureInfo.InvariantCulture)} is outside the range of {target.ToSsisString()} ({min}..{max}).", node);
                return null;
            }

            return new SsisValue(target, convert(truncated));
        }

        private static decimal ToDecimalForCast(SsisValue source) => source.RawValue switch
        {
            bool b => b ? 1m : 0m,
            string s => decimal.Parse(s.Trim(), NumberStyles.Number, CultureInfo.InvariantCulture),
            SqlDecimal sd => (decimal)sd,
            _ => Convert.ToDecimal(source.RawValue, CultureInfo.InvariantCulture)
        };

        internal static SqlDecimal ToSqlDecimal(SsisValue source) => source.RawValue switch
        {
            SqlDecimal sd => sd,
            decimal m => new SqlDecimal(m),
            sbyte v => new SqlDecimal(v),
            short v => new SqlDecimal(v),
            int v => new SqlDecimal(v),
            long v => new SqlDecimal(v),
            byte v => new SqlDecimal(v),
            ushort v => new SqlDecimal(v),
            uint v => new SqlDecimal(v),
            ulong v => SqlDecimal.Parse(v.ToString(CultureInfo.InvariantCulture)),
            float v => new SqlDecimal(v),
            double v => new SqlDecimal(v),
            _ => new SqlDecimal(Convert.ToDecimal(source.RawValue, CultureInfo.InvariantCulture))
        };

        private static SqlDecimal ToSqlDecimalForCast(SsisValue source) => source.RawValue switch
        {
            bool b => new SqlDecimal(b ? 1 : 0),
            string s => SqlDecimal.Parse(s.Trim()),
            SqlDecimal sd => sd,
            _ => ToSqlDecimal(source)
        };

        private static bool TryToDecimal(SqlDecimal value, out decimal result)
        {
            try
            {
                result = (decimal)value;
                return true;
            }
            catch (OverflowException)
            {
                result = 0m;
                return false;
            }
        }

        private static double ToDouble(SsisValue source) => source.RawValue is SqlDecimal sd
            ? sd.ToDouble()
            : Convert.ToDouble(source.RawValue, CultureInfo.InvariantCulture);

        private static SqlDecimal SqlDecimalRemainder(SqlDecimal left, SqlDecimal right)
        {
            var maxScale = Math.Max(left.Scale, right.Scale);
            var leftInt = ToScaledBigInteger(left, maxScale);
            var rightInt = ToScaledBigInteger(right, maxScale);
            BigInteger.DivRem(leftInt, rightInt, out var remInt);
            return FromScaledBigInteger(remInt, maxScale);
        }

        private static BigInteger ToScaledBigInteger(SqlDecimal value, int targetScale)
        {
            var data = value.Data;
            // Construct unsigned 128-bit magnitude from SqlDecimal's 4 little-endian 32-bit words.
            var bytes = new byte[17];
            BitConverter.TryWriteBytes(bytes.AsSpan(0, 4), (uint)data[0]);
            BitConverter.TryWriteBytes(bytes.AsSpan(4, 4), (uint)data[1]);
            BitConverter.TryWriteBytes(bytes.AsSpan(8, 4), (uint)data[2]);
            BitConverter.TryWriteBytes(bytes.AsSpan(12, 4), (uint)data[3]);
            bytes[16] = 0; // force unsigned positive
            var magnitude = new BigInteger(bytes);
            var scaleDiff = targetScale - value.Scale;
            if (scaleDiff > 0)
            {
                magnitude *= BigInteger.Pow(10, scaleDiff);
            }
            return value.IsPositive ? magnitude : -magnitude;
        }

        private static SqlDecimal FromScaledBigInteger(BigInteger value, int scale)
        {
            if (value.IsZero)
            {
                return SqlDecimal.ConvertToPrecScale(new SqlDecimal(0), (byte)Math.Clamp(scale + 1, 1, 38), (byte)scale);
            }
            var negative = value.Sign < 0;
            var digits = BigInteger.Abs(value).ToString(CultureInfo.InvariantCulture);
            if (scale == 0)
            {
                return SqlDecimal.Parse(negative ? "-" + digits : digits);
            }
            if (digits.Length <= scale)
            {
                digits = digits.PadLeft(scale + 1, '0');
            }
            var split = digits.Length - scale;
            var formatted = (negative ? "-" : string.Empty) + digits[..split] + "." + digits[split..];
            return SqlDecimal.Parse(formatted);
        }

        private static int CountIntegerDigits(SqlDecimal value)
        {
            var abs = SqlDecimal.Abs(value);
            var truncated = SqlDecimal.Truncate(abs, 0);
            if (truncated == 0) return 0;
            var str = truncated.ToString();
            var dot = str.IndexOf('.');
            var intPart = dot >= 0 ? str[..dot] : str;
            intPart = intPart.TrimStart('0');
            return intPart.Length;
        }

        private static bool AreComparable(SsisDataType l, SsisDataType r)
        {
            if (l.IsNumeric && r.IsNumeric) return true;
            if (l.IsString && r.IsString) return true;
            if (l.IsBoolean && r.IsBoolean) return true;
            if (l.IsTime && r.IsTime) return true;
            if (l.IsDateTime && r.IsDateTime) return true;
            if (l.Kind == SsisDataTypeKind.Guid && r.Kind == SsisDataTypeKind.Guid) return true;
            return false;
        }

        private static DateTimeOffset ToDateTimeOffset(SsisValue v) => v.RawValue switch
        {
            DateTimeOffset dto => dto,
            DateTime dt => dt.Kind == DateTimeKind.Unspecified
                ? new DateTimeOffset(dt, TimeSpan.Zero)
                : new DateTimeOffset(dt),
            _ => DateTimeOffset.MinValue
        };

        private static DateTime ToDateTime(SsisValue v) => v.RawValue switch
        {
            DateTime dt => dt,
            DateTimeOffset dto => dto.UtcDateTime,
            _ => DateTime.MinValue
        };

        public static SsisDataType PromoteNumeric(SsisDataType l, SsisDataType r)
        {
            if (l.IsFloatingPoint || r.IsFloatingPoint) return SsisDataType.R8;
            if (l.IsDecimalLike || r.IsDecimalLike)
            {
                var p = Math.Max(l.Precision ?? 18, r.Precision ?? 18);
                var s = Math.Max(l.Scale ?? 2, r.Scale ?? 2);
                var clampedP = Math.Clamp(p, Math.Max(1, s), 38);
                return SsisDataType.Numeric(clampedP, Math.Clamp(s, 0, clampedP));
            }
            if (l.Kind == SsisDataTypeKind.UI8 || r.Kind == SsisDataTypeKind.UI8)
            {
                // Mixing signed + UI8 promotes to numeric in SSIS
                if (l.IsSignedIntegral || r.IsSignedIntegral) return SsisDataType.Numeric(20, 0);
                return SsisDataType.UI8;
            }
            if (l.Kind == SsisDataTypeKind.I8 || r.Kind == SsisDataTypeKind.I8
                || l.Kind == SsisDataTypeKind.UI4 || r.Kind == SsisDataTypeKind.UI4)
            {
                return SsisDataType.I8;
            }
            return SsisDataType.I4;
        }
    }
}
