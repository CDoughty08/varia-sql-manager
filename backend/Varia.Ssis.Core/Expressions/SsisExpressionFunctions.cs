using System.Data.SqlTypes;
using System.Globalization;

namespace Varia.Ssis.Core.Expressions;

internal static class SsisExpressionFunctions
{
    public static SsisValue? Invoke(SsisFunctionCallNode call, SsisExpressionEngine.EvaluatorState state)
    {
        var name = call.FunctionName.ToUpperInvariant();

        // NULL-handling functions must inspect NULL arguments without auto-propagating NULL.
        if (name == "ISNULL") return EvalIsNull(call, state);
        if (name == "REPLACENULL") return EvalReplaceNull(call, state);

        // Zero-arg date functions
        if (name == "GETDATE")
        {
            if (!RequireArgCount(call, 0, state)) return null;
            return SsisValue.FromDateTime(state.Context.GetUtcNow().ToLocalTime(), SsisDataType.DbTimestamp);
        }
        if (name == "GETUTCDATE")
        {
            if (!RequireArgCount(call, 0, state)) return null;
            return SsisValue.FromDateTime(state.Context.GetUtcNow(), SsisDataType.DbTimestamp);
        }

        // Evaluate all arguments first for standard functions.
        var evaluated = new List<SsisValue>(call.Arguments.Count);
        foreach (var argNode in call.Arguments)
        {
            var v = state.Evaluate(argNode);
            if (v is null) return null;
            evaluated.Add(v.Value);
        }

        return name switch
        {
            // String functions
            "CODEPOINT" => EvalCodepoint(call, evaluated, state),
            "FINDSTRING" => EvalFindString(call, evaluated, state),
            "HEX" => EvalHex(call, evaluated, state),
            "LEFT" => EvalLeft(call, evaluated, state),
            "LEN" => EvalLen(call, evaluated, state),
            "LOWER" => EvalSingleString(call, evaluated, state, static s => s.ToLowerInvariant()),
            "LTRIM" => EvalSingleString(call, evaluated, state, static s => s.TrimStart(' ')),
            "REPLACE" => EvalReplace(call, evaluated, state),
            "REPLICATE" => EvalReplicate(call, evaluated, state),
            "REVERSE" => EvalSingleString(call, evaluated, state, static s => new string(s.Reverse().ToArray())),
            "RIGHT" => EvalRight(call, evaluated, state),
            "RTRIM" => EvalSingleString(call, evaluated, state, static s => s.TrimEnd(' ')),
            "SUBSTRING" => EvalSubstring(call, evaluated, state),
            "TOKEN" => EvalToken(call, evaluated, state),
            "TOKENCOUNT" => EvalTokenCount(call, evaluated, state),
            "TRIM" => EvalSingleString(call, evaluated, state, static s => s.Trim(' ')),
            "UPPER" => EvalSingleString(call, evaluated, state, static s => s.ToUpperInvariant()),

            // Date/Time functions
            "DATEADD" => EvalDateAdd(call, evaluated, state),
            "DATEDIFF" => EvalDateDiff(call, evaluated, state),
            "DATEPART" => EvalDatePart(call, evaluated, state),
            "DAY" => EvalDateComponent(call, evaluated, state, static dt => dt.Day),
            "MONTH" => EvalDateComponent(call, evaluated, state, static dt => dt.Month),
            "YEAR" => EvalDateComponent(call, evaluated, state, static dt => dt.Year),

            // Math functions
            "ABS" => EvalAbs(call, evaluated, state),
            "CEILING" => EvalCeilingOrFloor(call, evaluated, state, ceiling: true),
            "FLOOR" => EvalCeilingOrFloor(call, evaluated, state, ceiling: false),
            "EXP" => EvalMathDouble(call, evaluated, state, Math.Exp),
            "LN" => EvalLnOrLog(call, evaluated, state, base10: false),
            "LOG" => EvalLnOrLog(call, evaluated, state, base10: true),
            "POWER" => EvalPower(call, evaluated, state),
            "ROUND" => EvalRound(call, evaluated, state),
            "SIGN" => EvalSign(call, evaluated, state),
            "SQRT" => EvalSqrt(call, evaluated, state),
            "SQUARE" => EvalMathDouble(call, evaluated, state, static x => x * x),

            _ => UnknownFunction(call, state)
        };
    }

    private static SsisValue? UnknownFunction(SsisFunctionCallNode call, SsisExpressionEngine.EvaluatorState state)
    {
        state.AddError(SsisExpressionDiagnosticCodes.UnknownFunction, $"Unknown SSIS expression function '{call.FunctionName}'.", call);
        return null;
    }

    private static bool RequireArgCount(SsisFunctionCallNode call, int expected, SsisExpressionEngine.EvaluatorState state)
    {
        if (call.Arguments.Count != expected)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentCount,
                $"Function '{call.FunctionName}' expects {expected} {(expected == 1 ? "argument" : "arguments")}, got {call.Arguments.Count}.", call);
            return false;
        }
        return true;
    }

    // ---- NULL functions ----

    private static SsisValue? EvalIsNull(SsisFunctionCallNode call, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        var val = state.Evaluate(call.Arguments[0]);
        if (val is null) return null;
        return SsisValue.FromBool(val.Value.IsNull);
    }

    private static SsisValue? EvalReplaceNull(SsisFunctionCallNode call, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 2, state)) return null;
        var first = state.Evaluate(call.Arguments[0]);
        if (first is null) return null;
        var second = state.Evaluate(call.Arguments[1]);
        if (second is null) return null;
        if (!first.Value.IsNull) return first.Value;
        return first.Value.DataType.Kind == SsisDataTypeKind.Unknown
            ? second.Value
            : state.CastValue(second.Value, first.Value.DataType, call);
    }

    // ---- String functions ----

    private static SsisValue? EvalSingleString(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state, Func<string, string> op)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        var s = RequireString(args[0], call.Arguments[0], state);
        if (s is null && !args[0].IsNull) return null;
        if (args[0].IsNull) return SsisValue.Null(SsisDataType.Wstr(args[0].DataType.Length ?? 4000));
        return SsisValue.FromString(op(s!), args[0].DataType.Length);
    }

    private static SsisValue? EvalCodepoint(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        var s = RequireString(args[0], call.Arguments[0], state);
        if (s is null && !args[0].IsNull) return null;
        if (args[0].IsNull) return SsisValue.Null(SsisDataType.UI2);
        return new SsisValue(SsisDataType.UI2, s!.Length == 0 ? (ushort)0 : (ushort)s[0]);
    }

    private static SsisValue? EvalLen(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        var s = RequireString(args[0], call.Arguments[0], state);
        if (s is null && !args[0].IsNull) return null;
        if (args[0].IsNull) return SsisValue.Null(SsisDataType.I4);
        return SsisValue.FromI4(s!.Length);
    }

    private static SsisValue? EvalHex(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        if (args[0].IsNull) return SsisValue.Null(SsisDataType.Wstr(32));
        if (!args[0].DataType.IsIntegral)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentType, $"HEX requires an integer argument, got {args[0].DataType.ToSsisString()}.", call.Arguments[0]);
            return null;
        }
        var hex = args[0].RawValue switch
        {
            sbyte v => unchecked((byte)v).ToString("X", CultureInfo.InvariantCulture),
            byte v => v.ToString("X", CultureInfo.InvariantCulture),
            short v => unchecked((ushort)v).ToString("X", CultureInfo.InvariantCulture),
            ushort v => v.ToString("X", CultureInfo.InvariantCulture),
            int v => unchecked((uint)v).ToString("X", CultureInfo.InvariantCulture),
            uint v => v.ToString("X", CultureInfo.InvariantCulture),
            long v => unchecked((ulong)v).ToString("X", CultureInfo.InvariantCulture),
            ulong v => v.ToString("X", CultureInfo.InvariantCulture),
            _ => Convert.ToUInt64(args[0].RawValue, CultureInfo.InvariantCulture).ToString("X", CultureInfo.InvariantCulture)
        };
        return SsisValue.FromString(hex);
    }

    private static SsisValue? EvalFindString(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 3, state)) return null;
        var haystack = RequireString(args[0], call.Arguments[0], state);
        var needle = RequireString(args[1], call.Arguments[1], state);
        var occ = RequireInt(args[2], call.Arguments[2], state);
        if ((!args[0].IsNull && haystack is null) || (!args[1].IsNull && needle is null) || (!args[2].IsNull && occ is null)) return null;
        if (args[0].IsNull || args[1].IsNull || args[2].IsNull) return SsisValue.Null(SsisDataType.I4);

        if (occ!.Value < 1)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, "FINDSTRING occurrence must be >= 1.", call.Arguments[2]);
            return null;
        }
        if (needle!.Length == 0) return SsisValue.FromI4(0);

        var start = 0;
        var found = -1;
        for (var i = 0; i < occ.Value; i++)
        {
            found = haystack!.IndexOf(needle, start, StringComparison.Ordinal);
            if (found < 0) return SsisValue.FromI4(0);
            start = found + 1;
        }
        return SsisValue.FromI4(found + 1); // 1-based!
    }

    private static SsisValue? EvalLeft(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 2, state)) return null;
        var s = RequireString(args[0], call.Arguments[0], state);
        var count = RequireInt(args[1], call.Arguments[1], state);
        if ((!args[0].IsNull && s is null) || (!args[1].IsNull && count is null)) return null;
        if (args[0].IsNull || args[1].IsNull) return SsisValue.Null(SsisDataType.Wstr(args[0].DataType.Length ?? 4000));
        if (count!.Value < 0)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, "LEFT length cannot be negative.", call.Arguments[1]);
            return null;
        }
        var take = Math.Min(count.Value, s!.Length);
        return SsisValue.FromString(s[..take]);
    }

    private static SsisValue? EvalRight(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 2, state)) return null;
        var s = RequireString(args[0], call.Arguments[0], state);
        var count = RequireInt(args[1], call.Arguments[1], state);
        if ((!args[0].IsNull && s is null) || (!args[1].IsNull && count is null)) return null;
        if (args[0].IsNull || args[1].IsNull) return SsisValue.Null(SsisDataType.Wstr(args[0].DataType.Length ?? 4000));
        if (count!.Value < 0)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, "RIGHT length cannot be negative.", call.Arguments[1]);
            return null;
        }
        var take = Math.Min(count.Value, s!.Length);
        return SsisValue.FromString(s[(s.Length - take)..]);
    }

    private static SsisValue? EvalSubstring(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 3, state)) return null;
        var s = RequireString(args[0], call.Arguments[0], state);
        var pos = RequireInt(args[1], call.Arguments[1], state);
        var len = RequireInt(args[2], call.Arguments[2], state);
        if ((!args[0].IsNull && s is null) || (!args[1].IsNull && pos is null) || (!args[2].IsNull && len is null)) return null;
        if (args[0].IsNull || args[1].IsNull || args[2].IsNull) return SsisValue.Null(SsisDataType.Wstr(args[0].DataType.Length ?? 4000));

        if (pos!.Value < 1)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, "SUBSTRING position is 1-based and must be >= 1.", call.Arguments[1]);
            return null;
        }
        if (len!.Value < 0)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, "SUBSTRING length cannot be negative.", call.Arguments[2]);
            return null;
        }
        var zeroIdx = pos.Value - 1;
        if (zeroIdx >= s!.Length || len.Value == 0) return SsisValue.FromString(string.Empty);
        var actualLen = Math.Min(len.Value, s.Length - zeroIdx);
        return SsisValue.FromString(s.Substring(zeroIdx, actualLen));
    }

    private static SsisValue? EvalReplace(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 3, state)) return null;
        var s = RequireString(args[0], call.Arguments[0], state);
        var find = RequireString(args[1], call.Arguments[1], state);
        var repl = RequireString(args[2], call.Arguments[2], state);
        if ((!args[0].IsNull && s is null) || (!args[1].IsNull && find is null) || (!args[2].IsNull && repl is null)) return null;
        if (args[0].IsNull || args[1].IsNull || args[2].IsNull) return SsisValue.Null(SsisDataType.Wstr(4000));
        if (find!.Length == 0) return SsisValue.FromString(s!);

        // Guard against output expansion DoS
        var occurrences = 0;
        var scan = 0;
        while ((scan = s!.IndexOf(find, scan, StringComparison.Ordinal)) >= 0)
        {
            occurrences++;
            scan += find.Length;
        }
        var estimatedLen = (long)s.Length + (long)occurrences * (repl!.Length - find.Length);
        if (estimatedLen > state.Limits.MaxStringResultLength)
        {
            state.AddError(SsisExpressionDiagnosticCodes.StringResultTooLong,
                $"REPLACE output exceeds maximum string length ({state.Limits.MaxStringResultLength}).", call);
            return null;
        }
        return SsisValue.FromString(s.Replace(find, repl, StringComparison.Ordinal));
    }

    private static SsisValue? EvalReplicate(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 2, state)) return null;
        var s = RequireString(args[0], call.Arguments[0], state);
        var times = RequireInt(args[1], call.Arguments[1], state);
        if ((!args[0].IsNull && s is null) || (!args[1].IsNull && times is null)) return null;
        if (args[0].IsNull || args[1].IsNull) return SsisValue.Null(SsisDataType.Wstr(4000));
        if (times!.Value < 0)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, "REPLICATE count cannot be negative.", call.Arguments[1]);
            return null;
        }
        if ((long)s!.Length * times.Value > state.Limits.MaxStringResultLength)
        {
            state.AddError(SsisExpressionDiagnosticCodes.StringResultTooLong,
                $"REPLICATE output exceeds maximum string length ({state.Limits.MaxStringResultLength}).", call);
            return null;
        }
        if (times.Value == 0 || s.Length == 0) return SsisValue.FromString(string.Empty);
        return SsisValue.FromString(string.Concat(Enumerable.Repeat(s, times.Value)));
    }

    private static SsisValue? EvalToken(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 3, state)) return null;
        var s = RequireString(args[0], call.Arguments[0], state);
        var delims = RequireString(args[1], call.Arguments[1], state);
        var occ = RequireInt(args[2], call.Arguments[2], state);
        if ((!args[0].IsNull && s is null) || (!args[1].IsNull && delims is null) || (!args[2].IsNull && occ is null)) return null;
        if (args[0].IsNull || args[1].IsNull || args[2].IsNull) return SsisValue.Null(SsisDataType.Wstr(4000));
        if (occ!.Value < 1)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, "TOKEN occurrence must be >= 1.", call.Arguments[2]);
            return null;
        }
        if (s!.Length == 0 || delims!.Length == 0)
        {
            return SsisValue.FromString(string.Empty);
        }
        // Verified empirically against live Microsoft SSIS 17.0 (DTExec / ManagedDTS):
        // TOKEN skips consecutive, leading, and trailing delimiters (wcstok / RemoveEmptyEntries semantics).
        var parts = s.Split(delims.ToCharArray(), StringSplitOptions.RemoveEmptyEntries);
        return SsisValue.FromString(occ.Value <= parts.Length ? parts[occ.Value - 1] : string.Empty);
    }

    private static SsisValue? EvalTokenCount(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 2, state)) return null;
        var s = RequireString(args[0], call.Arguments[0], state);
        var delims = RequireString(args[1], call.Arguments[1], state);
        if ((!args[0].IsNull && s is null) || (!args[1].IsNull && delims is null)) return null;
        if (args[0].IsNull || args[1].IsNull) return SsisValue.Null(SsisDataType.I4);
        if (delims!.Length == 0)
        {
            return SsisValue.FromI4(0);
        }
        // Verified empirically against live Microsoft SSIS 17.0 (DTExec / ManagedDTS):
        // TOKENCOUNT skips consecutive/leading/trailing delimiters and returns 1 when zero non-empty tokens remain.
        var parts = s!.Split(delims.ToCharArray(), StringSplitOptions.RemoveEmptyEntries);
        return SsisValue.FromI4(parts.Length == 0 ? 1 : parts.Length);
    }

    // ---- Date/Time functions ----

    private static SsisValue? EvalDateComponent(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state, Func<DateTime, int> picker)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        var dt = RequireDateTime(args[0], call.Arguments[0], state);
        if (!args[0].IsNull && dt is null) return null;
        if (args[0].IsNull) return SsisValue.Null(SsisDataType.I4);
        return SsisValue.FromI4(picker(dt!.Value));
    }

    private static SsisValue? EvalDatePart(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 2, state)) return null;
        var part = RequireString(args[0], call.Arguments[0], state);
        var dt = RequireDateTime(args[1], call.Arguments[1], state);
        if ((!args[0].IsNull && part is null) || (!args[1].IsNull && dt is null)) return null;
        if (args[0].IsNull || args[1].IsNull) return SsisValue.Null(SsisDataType.I4);

        var d = dt!.Value;
        int? val = part!.Trim().ToLowerInvariant() switch
        {
            "yy" or "yyyy" or "year" => d.Year,
            "qq" or "q" or "quarter" => ((d.Month - 1) / 3) + 1,
            "mm" or "m" or "month" => d.Month,
            "dy" or "y" or "dayofyear" => d.DayOfYear,
            "dd" or "d" or "day" => d.Day,
            "wk" or "ww" or "week" => CultureInfo.InvariantCulture.Calendar.GetWeekOfYear(d, CalendarWeekRule.FirstDay, DayOfWeek.Sunday),
            "dw" or "weekday" => (int)d.DayOfWeek + 1,
            "hh" or "hour" => d.Hour,
            "mi" or "n" or "minute" => d.Minute,
            "ss" or "s" or "second" => d.Second,
            "ms" or "millisecond" => d.Millisecond,
            "mcs" or "microsecond" => (int)((d.Ticks % TimeSpan.TicksPerSecond) / 10L),
            "ns" or "nanosecond" => (int)((d.Ticks % TimeSpan.TicksPerSecond) * 100L),
            _ => null
        };
        if (val is null)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, $"Unrecognized DATEPART specifier '{part}'.", call.Arguments[0]);
            return null;
        }
        return SsisValue.FromI4(val.Value);
    }

    private static SsisValue? EvalDateAdd(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 3, state)) return null;
        var part = RequireString(args[0], call.Arguments[0], state);
        var num = RequireInt(args[1], call.Arguments[1], state);
        var dt = RequireDateTime(args[2], call.Arguments[2], state);
        if ((!args[0].IsNull && part is null) || (!args[1].IsNull && num is null) || (!args[2].IsNull && dt is null)) return null;
        var type = IsPrecise(args[2]) ? args[2].DataType : SsisDataType.DbTimestamp;
        if (args[0].IsNull || args[1].IsNull || args[2].IsNull) return SsisValue.Null(type);

        try
        {
            var d = dt!.Value;
            var n = num!.Value;
            DateTime? next = part!.Trim().ToLowerInvariant() switch
            {
                "yy" or "yyyy" or "year" => d.AddYears(n),
                "qq" or "q" or "quarter" => d.AddMonths(checked(n * 3)),
                "mm" or "m" or "month" => d.AddMonths(n),
                "dy" or "y" or "dayofyear" or "dd" or "d" or "day" or "dw" or "weekday" => d.AddDays(n),
                "wk" or "ww" or "week" => d.AddDays((double)n * 7.0),
                "hh" or "hour" => d.AddHours(n),
                "mi" or "n" or "minute" => d.AddMinutes(n),
                "ss" or "s" or "second" => d.AddSeconds(n),
                "ms" or "millisecond" => IsPrecise(args[2]) ? d.AddMilliseconds(n) : AddSqlMilliseconds(d, n),
                "mcs" or "microsecond" => d.AddTicks(checked((long)n * 10L)),
                "ns" or "nanosecond" => d.AddTicks(n / 100L),
                _ => null
            };
            if (next is null)
            {
                state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, $"Unrecognized DATEADD specifier '{part}'.", call.Arguments[0]);
                return null;
            }
            var result = next.Value;
            if (!IsPrecise(args[2])) return SsisValue.FromDateTime(new SqlDateTime(result).Value, type);
            if (type.Scale is >= 0 and < 7)
                result = result.AddTicks(-(result.Ticks % (long)Math.Pow(10, 7 - type.Scale.Value)));
            return args[2].RawValue is DateTimeOffset dto
                ? new SsisValue(type, new DateTimeOffset(result, dto.Offset))
                : SsisValue.FromDateTime(result, type);
        }
        catch (Exception ex) when (ex is ArgumentException or OverflowException or SqlTypeException)
        {
            state.AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "DATEADD result is outside the valid DateTime range.", call);
            return null;
        }
    }

    private static SsisValue? EvalDateDiff(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 3, state)) return null;
        var part = RequireString(args[0], call.Arguments[0], state);
        var start = RequireDateTime(args[1], call.Arguments[1], state);
        var end = RequireDateTime(args[2], call.Arguments[2], state);
        if ((!args[0].IsNull && part is null) || (!args[1].IsNull && start is null) || (!args[2].IsNull && end is null)) return null;
        if (args[0].IsNull || args[1].IsNull || args[2].IsNull) return SsisValue.Null(SsisDataType.I4);

        var s = start!.Value;
        var e = end!.Value;
        // SSIS accepts earlier calendar dates as values, but DATEDIFF needs SQL datetime range.
        if (s < SqlDateTime.MinValue.Value || e < SqlDateTime.MinValue.Value)
        {
            state.AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "DATEDIFF needs dates on or after 1753-01-01.", call);
            return null;
        }
        long? diff;
        try
        {
            var unit = part!.Trim().ToLowerInvariant();
            // Whole clock fields use the SQL datetime clock, including rollover at .999.
            // Calendar fields and precise subsecond differences retain the supplied dates.
            if (unit is "hh" or "hour" or "mi" or "n" or "minute" or "ss" or "s" or "second")
            {
                s = new SqlDateTime(s).Value;
                e = new SqlDateTime(e).Value;
            }
            diff = unit switch
            {
                "yy" or "yyyy" or "year" => (long)e.Year - s.Year,
                "qq" or "q" or "quarter" => (((long)e.Year - s.Year) * 4L) + (((e.Month - 1) / 3) - ((s.Month - 1) / 3)),
                "mm" or "m" or "month" => (((long)e.Year - s.Year) * 12L) + (e.Month - s.Month),
                "dy" or "y" or "dayofyear" or "dd" or "d" or "day" or "dw" or "weekday" => (long)(e.Date - s.Date).TotalDays,
                "wk" or "ww" or "week" => ComputeCalendarWeekDiff(s, e),
                "hh" or "hour" => (long)(new DateTime(e.Year, e.Month, e.Day, e.Hour, 0, 0) - new DateTime(s.Year, s.Month, s.Day, s.Hour, 0, 0)).TotalHours,
                "mi" or "n" or "minute" => (long)(new DateTime(e.Year, e.Month, e.Day, e.Hour, e.Minute, 0) - new DateTime(s.Year, s.Month, s.Day, s.Hour, s.Minute, 0)).TotalMinutes,
                "ss" or "s" or "second" => (long)(new DateTime(e.Year, e.Month, e.Day, e.Hour, e.Minute, e.Second) - new DateTime(s.Year, s.Month, s.Day, s.Hour, s.Minute, s.Second)).TotalSeconds,
                "ms" or "millisecond" => IsPrecise(args[1]) || IsPrecise(args[2])
                    ? (e.Date - s.Date).Ticks / TimeSpan.TicksPerMillisecond
                        + (e.TimeOfDay - s.TimeOfDay).Ticks / TimeSpan.TicksPerMillisecond
                    : SqlMillisecondDifference(s, e),
                "microsecond" => (e.Ticks / 10L) - (s.Ticks / 10L),
                "ns" or "nanosecond" => checked((e.Ticks - s.Ticks) * 100L),
                _ => null
            };
        }
        catch (Exception ex) when (ex is OverflowException or ArgumentOutOfRangeException or SqlTypeException)
        {
            state.AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "DATEDIFF result overflows DT_I4.", call);
            return null;
        }
        if (diff is null)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, $"Unrecognized DATEDIFF specifier '{part}'.", call.Arguments[0]);
            return null;
        }
        if (diff.Value < int.MinValue || diff.Value > int.MaxValue)
        {
            state.AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "DATEDIFF result overflows DT_I4.", call);
            return null;
        }
        return SsisValue.FromI4((int)diff.Value);
    }

    // ---- Math functions ----

    private static SsisValue? EvalAbs(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        if (!RequireNumeric(args[0], call.Arguments[0], state)) return null;
        if (args[0].IsNull) return SsisValue.Null(args[0].DataType);

        try
        {
            return args[0].RawValue switch
            {
                sbyte v => new SsisValue(args[0].DataType, Math.Abs(v)),
                short v => new SsisValue(args[0].DataType, Math.Abs(v)),
                int v => SsisValue.FromI4(Math.Abs(v)),
                long v => SsisValue.FromI8(Math.Abs(v)),
                float v => new SsisValue(SsisDataType.R4, MathF.Abs(v)),
                double v => SsisValue.FromR8(Math.Abs(v)),
                decimal v => new SsisValue(args[0].DataType, Math.Abs(v)),
                SqlDecimal v => new SsisValue(args[0].DataType, SqlDecimal.Abs(v)),
                _ => args[0] // Unsigned types are already non-negative
            };
        }
        catch (OverflowException)
        {
            state.AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "ABS overflow.", call);
            return null;
        }
    }

    private static SsisValue? EvalCeilingOrFloor(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state, bool ceiling)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        if (!RequireNumeric(args[0], call.Arguments[0], state)) return null;
        if (args[0].IsNull) return SsisValue.Null(args[0].DataType.IsDecimalLike ? args[0].DataType : SsisDataType.R8);

        if (args[0].DataType.IsDecimalLike)
        {
            var intType = args[0].DataType with { Scale = 0 };
            if (args[0].RawValue is SqlDecimal sd)
            {
                return new SsisValue(intType, ceiling ? SqlDecimal.Ceiling(sd) : SqlDecimal.Floor(sd));
            }
            var m = Convert.ToDecimal(args[0].RawValue, CultureInfo.InvariantCulture);
            return new SsisValue(intType, ceiling ? Math.Ceiling(m) : Math.Floor(m));
        }
        var d = ToDouble(args[0]);
        return SsisValue.FromR8(ceiling ? Math.Ceiling(d) : Math.Floor(d));
    }

    private static SsisValue? EvalMathDouble(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state, Func<double, double> fn)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        if (!RequireNumeric(args[0], call.Arguments[0], state)) return null;
        if (args[0].IsNull) return SsisValue.Null(SsisDataType.R8);
        var res = fn(ToDouble(args[0]));
        if (!double.IsFinite(res))
        {
            state.AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, $"{call.FunctionName} result overflowed DT_R8.", call);
            return null;
        }
        return SsisValue.FromR8(res);
    }

    private static SsisValue? EvalLnOrLog(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state, bool base10)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        if (!RequireNumeric(args[0], call.Arguments[0], state)) return null;
        if (args[0].IsNull) return SsisValue.Null(SsisDataType.R8);
        var d = ToDouble(args[0]);
        if (d <= 0d)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, $"{call.FunctionName} requires a positive argument.", call.Arguments[0]);
            return null;
        }
        return SsisValue.FromR8(base10 ? Math.Log10(d) : Math.Log(d));
    }

    private static SsisValue? EvalSqrt(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        if (!RequireNumeric(args[0], call.Arguments[0], state)) return null;
        if (args[0].IsNull) return SsisValue.Null(SsisDataType.R8);
        var d = ToDouble(args[0]);
        if (d < 0d)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue, "SQRT requires a non-negative argument.", call.Arguments[0]);
            return null;
        }
        return SsisValue.FromR8(Math.Sqrt(d));
    }

    private static SsisValue? EvalPower(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 2, state)) return null;
        if (!RequireNumeric(args[0], call.Arguments[0], state) || !RequireNumeric(args[1], call.Arguments[1], state)) return null;
        if (args[0].IsNull || args[1].IsNull) return SsisValue.Null(SsisDataType.R8);
        var res = Math.Pow(ToDouble(args[0]), ToDouble(args[1]));
        if (!double.IsFinite(res))
        {
            state.AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "POWER result overflowed or is undefined.", call);
            return null;
        }
        return SsisValue.FromR8(res);
    }

    private static SsisValue? EvalRound(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 2, state)) return null;
        if (!RequireNumeric(args[0], call.Arguments[0], state)) return null;
        var length = RequireInt(args[1], call.Arguments[1], state);
        if (!args[1].IsNull && length is null) return null;
        if (args[0].IsNull || args[1].IsNull) return SsisValue.Null(args[0].DataType);

        var digits = length!.Value;
        var source = args[0];
        try
        {
            // DT_NUMERIC keeps its declared scale and rounds halfway magnitudes up. Only this
            // path accepts a negative length, rounding to the left of the decimal point.
            if (source.DataType.Kind == SsisDataTypeKind.Numeric)
            {
                if (digits < -38) return new SsisValue(source.DataType, 0m);
                var value = SsisExpressionEngine.EvaluatorState.ToSqlDecimal(source);
                if (digits >= value.Scale) return source;
                var rounded = SqlDecimal.Round(value, digits);
                return rounded.Precision <= 28
                    ? new SsisValue(source.DataType, rounded.Value)
                    : new SsisValue(source.DataType, rounded);
            }
            if (digits < 0)
            {
                state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentValue,
                    $"ROUND length must be non-negative for {source.DataType.ToSsisString()}.", call.Arguments[1]);
                return null;
            }
            if (source.DataType.IsIntegral) return source;
            if (source.DataType.IsDecimalLike)
            {
                var number = source.RawValue is SqlDecimal sql ? sql.Value : Convert.ToDecimal(source.RawValue, CultureInfo.InvariantCulture);
                return new SsisValue(source.DataType, Math.Round(number, Math.Min(digits, 28), MidpointRounding.ToEven));
            }
            var result = Math.Round(ToDouble(source), Math.Min(digits, 15), MidpointRounding.ToEven);
            return source.DataType.Kind == SsisDataTypeKind.R4
                ? new SsisValue(source.DataType, (float)result)
                : SsisValue.FromR8(result);
        }
        catch (Exception ex) when (ex is OverflowException or SqlTruncateException or SqlTypeException or DivideByZeroException)
        {
            state.AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "ROUND result overflowed.", call);
            return null;
        }
    }

    private static long ComputeCalendarWeekDiff(DateTime start, DateTime end)
    {
        var startDays = (long)(start.Date - DateTime.MinValue).Days;
        var endDays = (long)(end.Date - DateTime.MinValue).Days;
        var startWeekAnchor = startDays - (int)start.DayOfWeek;
        var endWeekAnchor = endDays - (int)end.DayOfWeek;
        return (endWeekAnchor - startWeekAnchor) / 7L;
    }

    private static SsisValue? EvalSign(SsisFunctionCallNode call, List<SsisValue> args, SsisExpressionEngine.EvaluatorState state)
    {
        if (!RequireArgCount(call, 1, state)) return null;
        if (!RequireNumeric(args[0], call.Arguments[0], state)) return null;
        if (args[0].IsNull) return SsisValue.Null(SsisDataType.I4);
        if (args[0].RawValue is SqlDecimal sd) return SsisValue.FromI4((int)SqlDecimal.Sign(sd).Value);
        var d = ToDouble(args[0]);
        return SsisValue.FromI4(Math.Sign(d));
    }

    private static double ToDouble(SsisValue value) => value.RawValue is SqlDecimal sd
        ? sd.ToDouble()
        : Convert.ToDouble(value.RawValue, CultureInfo.InvariantCulture);

    // ---- Argument helpers ----

    private static string? RequireString(SsisValue value, SsisExprNode node, SsisExpressionEngine.EvaluatorState state)
    {
        if (value.IsNull)
        {
            if (value.DataType.Kind != SsisDataTypeKind.Unknown && !value.DataType.IsString)
            {
                state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentType, $"Expected string argument, got {value.DataType.ToSsisString()}.", node);
            }
            return null;
        }
        if (!value.DataType.IsString || value.RawValue is not string s)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentType, $"Expected string argument, got {value.DataType.ToSsisString()}.", node);
            return null;
        }
        return s;
    }

    private static int? RequireInt(SsisValue value, SsisExprNode node, SsisExpressionEngine.EvaluatorState state)
    {
        if (value.IsNull)
        {
            if (value.DataType.Kind != SsisDataTypeKind.Unknown && !value.DataType.IsIntegral)
            {
                state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentType, $"Expected integer argument, got {value.DataType.ToSsisString()}.", node);
            }
            return null;
        }
        if (!value.DataType.IsIntegral)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentType, $"Expected integer argument, got {value.DataType.ToSsisString()}.", node);
            return null;
        }
        try
        {
            return Convert.ToInt32(value.RawValue, CultureInfo.InvariantCulture);
        }
        catch (OverflowException)
        {
            state.AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "Integer argument overflows DT_I4.", node);
            return null;
        }
    }

    private static bool RequireNumeric(SsisValue value, SsisExprNode node, SsisExpressionEngine.EvaluatorState state)
    {
        if (value.IsNull && value.DataType.Kind == SsisDataTypeKind.Unknown) return true;
        if (!value.DataType.IsNumeric)
        {
            state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentType, $"Expected numeric argument, got {value.DataType.ToSsisString()}.", node);
            return false;
        }
        return true;
    }

    private static bool IsPrecise(SsisValue value) =>
        value.DataType.Kind is SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.DbTimestampOffset;

    // Legacy date functions work in SQL datetime units (300 ticks per second).
    // DATEADD rounds the increment independently of the starting time.
    private static DateTime AddSqlMilliseconds(DateTime date, int milliseconds)
    {
        const int perDay = 24 * 60 * 60 * 300;
        var sql = new SqlDateTime(date);
        var ticks = sql.TimeTicks + Math.Sign(milliseconds) * ((Math.Abs((long)milliseconds) * 3 + 5) / 10);
        var days = Math.DivRem(ticks, perDay, out var remainder);
        if (remainder < 0) { remainder += perDay; days--; }
        return new SqlDateTime(checked(sql.DayTicks + (int)days), (int)remainder).Value;
    }

    private static long SqlMillisecondDifference(DateTime start, DateTime end)
    {
        var from = new SqlDateTime(start);
        var to = new SqlDateTime(end);
        // Subtract the time-of-day ticks before truncating to whole milliseconds.
        // SSIS counts days separately, so .007 to .010 is 3 ms and 23:59:59.997 to midnight is 4 ms.
        return (to.DayTicks - from.DayTicks) * 86_400_000L + (to.TimeTicks - from.TimeTicks) * 10L / 3;
    }

    private static DateTime? RequireDateTime(SsisValue value, SsisExprNode node, SsisExpressionEngine.EvaluatorState state)
    {
        if (value.IsNull)
        {
            if (value.DataType.Kind != SsisDataTypeKind.Unknown && !value.DataType.IsDateTime)
            {
                state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentType, $"Expected date/time argument, got {value.DataType.ToSsisString()}.", node);
            }
            return null;
        }
        if (value.RawValue is DateTimeOffset dto) return dto.DateTime;
        if (value.RawValue is DateTime dt)
        {
            if (IsPrecise(value)) return dt;
            try
            {
                if (value.DataType.Kind == SsisDataTypeKind.Date) dt = SsisExpressionConversion.AutomationSeconds(dt);
                return new SqlDateTime(dt).Value;
            }
            catch (Exception ex) when (ex is SqlTypeException or ArgumentOutOfRangeException or OverflowException)
            {
                state.AddError(SsisExpressionDiagnosticCodes.ArithmeticOverflow, "Value is outside the SQL datetime range.", node);
                return null;
            }
        }
        state.AddError(SsisExpressionDiagnosticCodes.InvalidArgumentType, $"Expected date/time argument, got {value.DataType.ToSsisString()}.", node);
        return null;
    }
}
