using System.Data.SqlTypes;
using System.Globalization;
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
    /// A Derived Column that ignores truncation can keep the shortened string and evaluate the rest
    /// of the expression. Explicit string casts otherwise fail on overflow.
    /// </summary>
    public static SsisExpressionEvaluationResult EvaluateParsed(
        SsisExpressionParseResult parse,
        SsisExpressionEvaluationContext? context = null,
        SsisExpressionLimits? limits = null,
        bool allowStringCastTruncation = false)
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
        var evaluator = new EvaluatorState(context ?? new SsisExpressionEvaluationContext(), effectiveLimits, diagnostics, allowStringCastTruncation);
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
        List<SsisExpressionDiagnostic> diagnostics,
        bool allowStringCastTruncation)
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
            if (node is SsisWideNumericNode)
            {
                AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow,
                    "Local .NET can only cast this 39-digit literal directly to text. Use Windows SSIS for calculations.", node);
                return null;
            }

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
                var coerced = CastValue(assigned, targetType, node.Value, assignment: true);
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

            if (node.Operator == "-")
            {
                if (!val.DataType.IsNumeric || val.DataType.IsUnsignedIntegral)
                {
                    AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Unary '-' requires a signed numeric operand, got {val.DataType.ToSsisString()}.", node);
                    return null;
                }
                if (val.IsNull) return SsisValue.Null(val.DataType);

                try
                {
                    return val.RawValue switch
                    {
                        sbyte v => new SsisValue(val.DataType, checked((sbyte)-v)),
                        short v => new SsisValue(val.DataType, checked((short)-v)),
                        int v => SsisValue.FromI4(checked(-v)),
                        long v => SsisValue.FromI8(checked(-v)),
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
            if (node.Operand is SsisWideNumericNode wide && node.TargetType.IsString)
                return ConsumeStep(wide) ? CastValue(SsisValue.FromString(wide.Text), node.TargetType, node) : null;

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

            // The SSIS evaluator reports operand failures even on the unselected
            // side. The parser permits assignments only outside the conditional.
            var whenTrue = Evaluate(node.WhenTrue);
            if (whenTrue is null) return null;
            var whenFalse = Evaluate(node.WhenFalse);
            if (whenFalse is null) return null;
            var common = ResolveConditionalBranchType(whenTrue.Value.DataType, whenFalse.Value.DataType, node);
            if (common is null) return null;
            if (cond.Value.IsNull) return SsisValue.Null(common.Value);
            var selected = cond.Value.RawValue is true ? whenTrue.Value : whenFalse.Value;
            return common.Value.IsNumeric && common.Value != selected.DataType
                ? CastValue(selected, common.Value, node) : selected;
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
            if (left.IsNumeric && right.IsNumeric && !MixedUi8(left, right))
                return left == right ? left : PromoteNumeric(left, right);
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
            var lv = Evaluate(node.Left);
            if (lv is null) return null;
            var rv = Evaluate(node.Right);
            if (rv is null) return null;

            var l = lv.Value;
            var r = rv.Value;
            if (MixedUi8(l.DataType, r.DataType))
            {
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch, "DT_UI8 and signed integers require an explicit conversion.", node);
                return null;
            }

            return node.Operator switch
            {
                "&&" or "||" => EvaluateLogical(l, r, node),
                "+" => EvaluatePlus(l, r, node),
                "-" or "*" or "/" or "%" => EvaluateArithmetic(l, r, node.Operator, node),
                "&" or "|" or "^" => EvaluateBitwise(l, r, node.Operator, node),
                "==" or "!=" or "<" or "<=" or ">" or ">=" => EvaluateComparison(l, r, node.Operator, node),
                _ => null
            };
        }

        private SsisValue? EvaluateLogical(SsisValue left, SsisValue right, SsisBinaryNode node)
        {
            if (!left.DataType.IsBoolean || !right.DataType.IsBoolean)
            {
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch, $"Logical '{node.Operator}' requires DT_BOOL operands.", node);
                return null;
            }
            var l = (bool?)left.RawValue;
            var r = (bool?)right.RawValue;
            var result = node.Operator == "&&" ? l & r : l | r;
            return result.HasValue ? SsisValue.FromBool(result.Value) : SsisValue.Null(SsisDataType.Bool);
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

            var promoted = PromoteNumeric(l.DataType, r.DataType, op);
            if (op == "%" && (!l.DataType.IsIntegral || !r.DataType.IsIntegral))
            {
                AddError(SsisExpressionDiagnosticCodes.TypeMismatch, "The remainder operator requires integer operands.", node);
                return null;
            }
            if (l.IsNull || r.IsNull) return SsisValue.Null(promoted);

            try
            {
                if (promoted.IsFloatingPoint)
                {
                    var single = promoted.Kind == SsisDataTypeKind.R4;
                    var dl = single ? (float)ToDouble(l) : ToDouble(l);
                    var dr = single ? (float)ToDouble(r) : ToDouble(r);
                    if (op == "/" && dr == 0d)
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
                        _ => 0d
                    };
                    if (!double.IsFinite(res) || single && !float.IsFinite((float)res))
                    {
                        AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "Floating-point overflow during arithmetic operation.", node);
                        return null;
                    }
                    return single ? new SsisValue(promoted, (float)res) : SsisValue.FromR8(res);
                }

                if (promoted.IsDecimalLike)
                {
                    // SqlDecimal implements the precision and scale rules for each operator. Preserve
                    // declared operand widths, even when a small value would fit in fewer digits.
                    var left = NumericOperand(l);
                    var right = NumericOperand(r);
                    if (op is "/" or "%" && right == 0)
                    {
                        AddError(SsisExpressionDiagnosticCodes.DivideByZero, "Division by zero.", node);
                        return null;
                    }
                    var result = op switch
                    {
                        "+" => left + right,
                        "-" => left - right,
                        "*" => left * right,
                        "/" => left / right,
                        // Only mixed signed / unsigned integer operands can reach this case.
                        "%" => new SqlDecimal(left.Value % right.Value),
                        _ => throw new InvalidOperationException()
                    };
                    if (l.DataType.Kind == SsisDataTypeKind.Cy && r.DataType.Kind == SsisDataTypeKind.Cy)
                        return CastValue(SsisValue.FromSqlDecimal(result), SsisDataType.Cy, node);
                    return result.Precision <= 28
                        ? SsisValue.FromNumeric(result.Value, result.Precision, result.Scale)
                        : SsisValue.FromSqlDecimal(result);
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

                // Compute in I8, then enforce the result width, including narrow column arithmetic.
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
                if (promoted.Kind is not (SsisDataTypeKind.I4 or SsisDataTypeKind.I8))
                    return CastValue(SsisValue.FromI8(ires), promoted, node);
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
                cmp = SsisExpressionConversion.Compare((string)l.RawValue!, (string)r.RawValue!, PackageCulture);
            }
            else if (l.DataType.IsNumeric && r.DataType.IsNumeric)
            {
                var promoted = PromoteNumeric(l.DataType, r.DataType);
                if (promoted.IsFloatingPoint)
                {
                    cmp = promoted.Kind == SsisDataTypeKind.R4
                        ? ((float)ToDouble(l)).CompareTo((float)ToDouble(r))
                        : ToDouble(l).CompareTo(ToDouble(r));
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

        private CultureInfo PackageCulture
        {
            get
            {
                var locale = context.TryResolve("System", "LocaleID", false, out var binding)
                    && binding?.Value.RawValue is int id ? id : 1033;
                try { return CultureInfo.GetCultureInfo(locale); }
                catch (ArgumentException) { return CultureInfo.GetCultureInfo(1033); }
            }
        }

        internal SsisValue? CastValue(SsisValue source, SsisDataType target, SsisExprNode node, bool assignment = false)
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
                        var str = SsisExpressionConversion.ToText(source, PackageCulture);
                        var maxLen = target.Length ?? 4000;
                        if (str.Length > maxLen)
                        {
                            if (!assignment && !allowStringCastTruncation)
                            {
                                AddError(SsisExpressionDiagnosticCodes.CastTruncation,
                                    $"The string needs {str.Length} characters and does not fit in {target.ToSsisString()}.", node);
                                return null;
                            }
                            if (!assignment && maxLen > 0 && char.IsSurrogatePair(str, maxLen - 1)) maxLen--;
                            AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                                $"Cast to {target.ToSsisString()} truncated string from {str.Length} to {maxLen} characters.", node);
                            str = str[..maxLen];
                        }
                        return new SsisValue(target, str);
                    }

                    case SsisDataTypeKind.Str:
                    {
                        var str = SsisExpressionConversion.ToText(source, PackageCulture);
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
                            if (!assignment && !allowStringCastTruncation)
                            {
                                AddError(SsisExpressionDiagnosticCodes.CastTruncation,
                                    $"The string needs {originalBytes} bytes in code page {codePage} and does not fit in {target.ToSsisString()}.", node);
                                return null;
                            }
                            AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                                $"Cast to {target.ToSsisString()} truncated string from {originalBytes} to {maxBytes} bytes in code page {codePage}.", node);
                        }
                        return new SsisValue(target, truncatedStr);
                    }

                    case SsisDataTypeKind.NText or SsisDataTypeKind.Text:
                        return new SsisValue(target, SsisExpressionConversion.ToText(source, PackageCulture));

                    case SsisDataTypeKind.Bool:
                    {
                        if (source.RawValue is bool b) return SsisValue.FromBool(b);
                        if (source.RawValue is SqlDecimal sdBool) return SsisValue.FromBool(sdBool.CompareTo(new SqlDecimal(0)) != 0);
                        if (source.DataType.IsNumeric) return SsisValue.FromBool(Convert.ToDecimal(source.RawValue, CultureInfo.InvariantCulture) != 0m);
                        if (source.RawValue is string s)
                        {
                            var t = s.Trim();
                            if (bool.TryParse(t, out var pb)) return SsisValue.FromBool(pb);
                            if (double.TryParse(t, NumberStyles.Float, CultureInfo.InvariantCulture, out var number) && double.IsFinite(number))
                                return SsisValue.FromBool(number != 0);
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
                            bool b => b ? -1f : 0f,
                            DateTime dt when source.DataType.Kind == SsisDataTypeKind.Date => (float)dt.ToOADate(),
                            DateTime or DateTimeOffset => throw new FormatException(),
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
                            bool b => b ? -1d : 0d,
                            DateTime dt when source.DataType.Kind == SsisDataTypeKind.Date => dt.ToOADate(),
                            DateTime or DateTimeOffset => throw new FormatException(),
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
                        var rounded = Math.Round(m, 4, MidpointRounding.ToEven);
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
                    case SsisDataTypeKind.Numeric:
                    {
                        var precision = target.Kind == SsisDataTypeKind.Decimal ? 29 : target.Precision ?? 18;
                        var scale = target.Scale ?? (target.Kind == SsisDataTypeKind.Decimal ? 4 : 2);
                        var sd = ToSqlDecimalForCast(source);
                        var truncated = SqlDecimal.Truncate(sd, scale);
                        if (truncated != sd)
                        {
                            AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                                $"Cast to {target.ToSsisString()} truncated fractional digits beyond scale {scale}.", node);
                        }
                        var scaled = SqlDecimal.ConvertToPrecScale(truncated, precision, scale);
                        if (TryToDecimal(scaled, out var decVal)) return new SsisValue(target, decVal);
                        return new SsisValue(target, scaled);
                    }

                    case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                        or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime or SsisDataTypeKind.DbTimestampOffset:
                        return SsisExpressionConversion.DateCast(source, target);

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
                        SsisExpressionConversion.CheckScale(ts.Ticks, target.Scale ?? 0);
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
                        // Integer casts copy the native 4 or 8 bytes. The length is a
                        // capacity, not an instruction to pad or drop significant bytes.
                        byte[] bytes = source.RawValue switch
                        {
                            byte[] b => b,
                            string s => Convert.FromHexString(s),
                            int i => BitConverter.GetBytes(i),
                            uint i => BitConverter.GetBytes(i),
                            long i => BitConverter.GetBytes(i),
                            ulong i => BitConverter.GetBytes(i),
                            _ => throw new FormatException()
                        };
                        if (bytes.Length > (target.Length ?? 256)) throw new OverflowException();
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
            catch (Exception ex) when (ex is FormatException or ArgumentException or InvalidCastException)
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
                d = b ? (target.IsUnsignedIntegral ? max : -1m) : 0m;
            }
            else if (source.RawValue is string s)
            {
                d = decimal.Parse(s.Trim(), NumberStyles.Number | NumberStyles.AllowExponent, CultureInfo.InvariantCulture);
            }
            else if (source.RawValue is DateTime date && source.DataType.Kind == SsisDataTypeKind.Date)
            {
                d = (decimal)date.ToOADate();
            }
            else if (source.RawValue is byte[] bytes)
            {
                d = target.Kind switch
                {
                    SsisDataTypeKind.I4 when bytes.Length == 4 => BitConverter.ToInt32(bytes),
                    SsisDataTypeKind.UI4 when bytes.Length == 4 => BitConverter.ToUInt32(bytes),
                    SsisDataTypeKind.I8 when bytes.Length == 8 => BitConverter.ToInt64(bytes),
                    SsisDataTypeKind.UI8 when bytes.Length == 8 => BitConverter.ToUInt64(bytes),
                    _ => throw new FormatException()
                };
            }
            else if (source.DataType.Kind == SsisDataTypeKind.Numeric || source.RawValue is SqlDecimal)
            {
                var value = ToSqlDecimal(source);
                if (target.IsUnsignedIntegral && value < 0) throw new OverflowException();
                d = RoundForInteger(value, target.Kind is SsisDataTypeKind.I8 or SsisDataTypeKind.UI8);
                if (value != new SqlDecimal(d))
                    AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                        $"Cast to {target.ToSsisString()} rounded {value}.", node);
            }
            else if (source.DataType.IsFloatingPoint && target.Kind is not (SsisDataTypeKind.I8 or SsisDataTypeKind.UI8))
            {
                var value = ToDouble(source);
                if (target.IsUnsignedIntegral && value < 0) throw new OverflowException();
                d = (decimal)Math.Round(value, MidpointRounding.ToEven);
                if (value != (double)d)
                    AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                        $"Cast to {target.ToSsisString()} rounded {value.ToString(CultureInfo.InvariantCulture)}.", node);
            }
            else if (source.DataType.IsFloatingPoint)
            {
                // SSIS converts R4/R8 to seven/fifteen significant digits on the 64-bit path.
                var text = ToDouble(source).ToString(source.DataType.Kind == SsisDataTypeKind.R4 ? "G7" : "G15", CultureInfo.InvariantCulture);
                d = decimal.Parse(text, NumberStyles.Float, CultureInfo.InvariantCulture);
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

            if (target.IsUnsignedIntegral && d < 0) throw new OverflowException();
            var wideNumber = source.RawValue is not string && target.Kind is SsisDataTypeKind.I8 or SsisDataTypeKind.UI8;
            var rounded = Math.Round(d, wideNumber ? MidpointRounding.AwayFromZero : MidpointRounding.ToEven);
            if (rounded != d)
            {
                AddWarning(SsisExpressionDiagnosticCodes.CastTruncation,
                    $"Cast to {target.ToSsisString()} rounded {d.ToString(CultureInfo.InvariantCulture)}.", node);
            }

            if (rounded < min || rounded > max)
            {
                AddError(SsisExpressionDiagnosticCodes.CastOverflow,
                    $"Value {rounded.ToString(CultureInfo.InvariantCulture)} is outside the range of {target.ToSsisString()} ({min}..{max}).", node);
                return null;
            }

            return new SsisValue(target, convert(rounded));
        }

        private static decimal ToDecimalForCast(SsisValue source) => source.RawValue switch
        {
            bool b => b ? -1m : 0m,
            DateTime dt when source.DataType.Kind == SsisDataTypeKind.Date => (decimal)dt.ToOADate(),
            string s => decimal.Parse(s.Trim(), NumberStyles.Number | NumberStyles.AllowExponent, CultureInfo.InvariantCulture),
            SqlDecimal sd => CurrencyOperand(sd),
            _ => Convert.ToDecimal(source.RawValue, CultureInfo.InvariantCulture)
        };

        private static decimal CurrencyOperand(SqlDecimal value)
        {
            // A small currency value can still have a coefficient or scale too large for System.Decimal.
            while (value.Scale > 28 || value.Data[3] != 0)
            {
                if (value.Scale <= 4) throw new OverflowException();
                value = SqlDecimal.AdjustScale(value, -Math.Min(9, value.Scale - 4), false);
            }
            return value.Value;
        }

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
            bool b => new SqlDecimal(b ? -1 : 0),
            DateTime dt when source.DataType.Kind == SsisDataTypeKind.Date => new SqlDecimal((decimal)dt.ToOADate()),
            string s when s.AsSpan().ContainsAny('e', 'E') => new SqlDecimal(decimal.Parse(s.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture)),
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

        private static decimal RoundForInteger(SqlDecimal value, bool wide)
        {
            // I8 and UI8 round midpoint magnitudes up and preserve all integer bits.
            if (wide) return SqlDecimal.AdjustScale(value, -value.Scale, true).Value;
            // Native SSIS converts to I1/I2/I4 and their unsigned counterparts via a floating
            // quotient. Above scale 28 it first drops a block of nine digits. Form both operands
            // exactly before converting to double, since even Math.Pow(10, 23) shifts a tie.
            if (value.Scale > 28) value = SqlDecimal.AdjustScale(value, -9, false);
            var words = value.Data;
            var magnitude = ((UInt128)(uint)words[3] << 96) | ((UInt128)(uint)words[2] << 64)
                | ((ulong)(uint)words[1] << 32) | (uint)words[0];
            UInt128 divisor = 1;
            for (var i = 0; i < value.Scale; i++) divisor *= 10;
            var rounded = (decimal)Math.Round((double)magnitude / (double)divisor, MidpointRounding.ToEven);
            return value.IsPositive ? rounded : -rounded;
        }

        private static (int Precision, int Scale) NumericSize(SsisDataType type) => type.Kind switch
        {
            SsisDataTypeKind.I1 or SsisDataTypeKind.UI1 => (3, 0),
            SsisDataTypeKind.I2 or SsisDataTypeKind.UI2 => (5, 0),
            SsisDataTypeKind.I4 or SsisDataTypeKind.UI4 => (10, 0),
            SsisDataTypeKind.I8 => (19, 0),
            SsisDataTypeKind.UI8 => (20, 0),
            SsisDataTypeKind.Cy => (19, 4),
            SsisDataTypeKind.Decimal => (29, type.Scale ?? 4),
            _ => (type.Precision ?? 18, type.Scale ?? 2)
        };

        private static SqlDecimal NumericOperand(SsisValue value)
        {
            var (precision, scale) = NumericSize(value.DataType);
            // VT_DECIMAL variables carry their actual scale in the value. Four
            // is a design default, and padding to it changes product and quotient scales.
            var number = ToSqlDecimal(value);
            return SqlDecimal.ConvertToPrecScale(number, precision,
                value.DataType.Kind == SsisDataTypeKind.Decimal ? number.Scale : scale);
        }

        private static bool AreComparable(SsisDataType l, SsisDataType r)
        {
            if (l.IsNumeric && r.IsNumeric) return true;
            if (l.IsString && r.IsString) return true;
            if (l.IsBoolean && r.IsBoolean) return true;
            if (l.IsTime && r.IsTime) return true;
            if (l.IsDateTime && r.IsDateTime) return true;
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

        private static bool MixedUi8(SsisDataType left, SsisDataType right) =>
            left.Kind == SsisDataTypeKind.UI8 && right.IsSignedIntegral || right.Kind == SsisDataTypeKind.UI8 && left.IsSignedIntegral;

        public static SsisDataType PromoteNumeric(SsisDataType l, SsisDataType r, string? op = null)
        {
            if (l.Kind == SsisDataTypeKind.R8 || r.Kind == SsisDataTypeKind.R8) return SsisDataType.R8;
            if (l.Kind == SsisDataTypeKind.R4 || r.Kind == SsisDataTypeKind.R4) return SsisDataType.R4;
            if (l.Kind == r.Kind && l.IsIntegral) return l;
            if (l.IsDecimalLike || r.IsDecimalLike)
            {
                if (l.Kind == SsisDataTypeKind.Cy && r.Kind == SsisDataTypeKind.Cy) return SsisDataType.Cy;
                var (lp, ls) = NumericSize(l);
                var (rp, rs) = NumericSize(r);
                var whole = Math.Max(lp - ls, rp - rs);
                var (digits, scale) = op switch
                {
                    "*" => (lp - ls + rp - rs + 1, ls + rs),
                    "/" => (lp - ls + rs, Math.Max(6, ls + rp + 1)),
                    _ => (whole, Math.Max(ls, rs))
                };
                var precision = Math.Min(38, digits + scale + (op is "+" or "-" ? 1 : 0));
                var minimum = op is "*" or "/" ? Math.Min(6, scale) : 0;
                return SsisDataType.Numeric(precision, Math.Clamp(38 - digits, minimum, scale));
            }
            if (l.Kind == SsisDataTypeKind.UI8 || r.Kind == SsisDataTypeKind.UI8)
            {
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
