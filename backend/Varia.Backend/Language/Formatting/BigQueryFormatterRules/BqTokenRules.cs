using System.Text;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Language.Formatting.BigQueryFormatterRules;

/// <summary>
/// AST-role token casing ([C]), BigQuery token normalization ([N]: backticks, canonical types,
/// string quotes, hash/dash/block comments, inequality), and safe BigQuery identifier casing ([R]).
/// </summary>
internal static class BqTokenRules
{
    /// <summary>Built-in GoogleSQL function namespaces safe to case with <c>fnCase</c> (never user dataset names!).</summary>
    private static readonly HashSet<string> BuiltInFunctionNamespaces = new(StringComparer.OrdinalIgnoreCase)
    {
        "SAFE", "NET", "KEYS", "AEAD", "HLL_COUNT", "KLL_QUANTILES", "ML", "AI", "VECTOR", "GRAPH"
    };

    /// <summary>
    /// Built-in unqualified GoogleSQL / BigQuery functions (matching <c>src/shared/googlesql/catalog.ts</c>
    /// plus standard BigQuery array subscript helpers and built-in TVFs). User-defined functions (UDFs) and
    /// user TVFs are case-sensitive in BigQuery and must NEVER be re-cased by <c>fnCase</c>.
    /// </summary>
    private static readonly HashSet<string> BuiltInFunctions = new(StringComparer.OrdinalIgnoreCase)
    {
        // Aggregate
        "ANY_VALUE", "ARRAY_AGG", "ARRAY_CONCAT_AGG", "AVG", "BIT_AND", "BIT_OR", "BIT_XOR", "COUNT", "COUNTIF",
        "GROUPING", "LOGICAL_AND", "LOGICAL_OR", "MAX", "MAX_BY", "MIN", "MIN_BY", "STRING_AGG", "SUM",
        // Approximate aggregate
        "APPROX_COUNT_DISTINCT", "APPROX_QUANTILES", "APPROX_TOP_COUNT", "APPROX_TOP_SUM",
        // Array & subscript helpers
        "ARRAY", "ARRAY_CONCAT", "ARRAY_FIRST", "ARRAY_LAST", "ARRAY_LENGTH", "ARRAY_REVERSE", "ARRAY_SLICE",
        "ARRAY_TO_STRING", "ARRAY_TRANSFORM", "ARRAY_FILTER", "ARRAY_INCLUDES", "ARRAY_INCLUDES_ANY",
        "ARRAY_INCLUDES_ALL", "GENERATE_ARRAY", "GENERATE_DATE_ARRAY", "GENERATE_TIMESTAMP_ARRAY",
        "OFFSET", "ORDINAL", "SAFE_OFFSET", "SAFE_ORDINAL",
        // Bit
        "BIT_COUNT",
        // Conditional & conversion
        "COALESCE", "IF", "IFNULL", "NULLIF", "NULLIFZERO", "ZEROIFNULL", "CAST", "SAFE_CAST",
        "PARSE_BIGNUMERIC", "PARSE_NUMERIC",
        // Date / Datetime / Time / Timestamp / Interval
        "CURRENT_DATE", "DATE", "DATE_ADD", "DATE_BUCKET", "DATE_DIFF", "DATE_FROM_UNIX_DATE", "DATE_SUB",
        "DATE_TRUNC", "EXTRACT", "FORMAT_DATE", "LAST_DAY", "PARSE_DATE", "UNIX_DATE",
        "CURRENT_DATETIME", "DATETIME", "DATETIME_ADD", "DATETIME_BUCKET", "DATETIME_DIFF", "DATETIME_SUB",
        "DATETIME_TRUNC", "FORMAT_DATETIME", "PARSE_DATETIME",
        "CURRENT_TIME", "FORMAT_TIME", "PARSE_TIME", "TIME", "TIME_ADD", "TIME_DIFF", "TIME_SUB", "TIME_TRUNC",
        "CURRENT_TIMESTAMP", "FORMAT_TIMESTAMP", "PARSE_TIMESTAMP", "TIMESTAMP", "TIMESTAMP_ADD",
        "TIMESTAMP_BUCKET", "TIMESTAMP_DIFF", "TIMESTAMP_MICROS", "TIMESTAMP_MILLIS", "TIMESTAMP_SECONDS",
        "TIMESTAMP_SUB", "TIMESTAMP_TRUNC", "UNIX_MICROS", "UNIX_MILLIS", "UNIX_SECONDS",
        "JUSTIFY_DAYS", "JUSTIFY_HOURS", "JUSTIFY_INTERVAL", "MAKE_INTERVAL",
        // Debugging & encryption
        "ERROR", "DETERMINISTIC_DECRYPT_BYTES", "DETERMINISTIC_DECRYPT_STRING", "DETERMINISTIC_ENCRYPT",
        // Geography
        "ST_ANGLE", "ST_AREA", "ST_ASBINARY", "ST_ASGEOJSON", "ST_ASTEXT", "ST_AZIMUTH", "ST_BOUNDARY",
        "ST_BOUNDINGBOX", "ST_BUFFER", "ST_BUFFERWITHTOLERANCE", "ST_CENTROID", "ST_CENTROID_AGG",
        "ST_CLOSESTPOINT", "ST_CLUSTERDBSCAN", "ST_CONTAINS", "ST_CONVEXHULL", "ST_COVEREDBY", "ST_COVERS",
        "ST_DIFFERENCE", "ST_DIMENSION", "ST_DISJOINT", "ST_DISTANCE", "ST_DUMP", "ST_DWITHIN", "ST_ENDPOINT",
        "ST_EQUALS", "ST_EXTENT", "ST_EXTERIORRING", "ST_GEOGFROM", "ST_GEOGFROMGEOJSON", "ST_GEOGFROMTEXT",
        "ST_GEOGFROMWKB", "ST_GEOGPOINT", "ST_GEOGPOINTFROMGEOHASH", "ST_GEOHASH", "ST_GEOMETRYTYPE",
        "ST_HAUSDORFFDISTANCE", "ST_INTERIORRINGS", "ST_INTERSECTION", "ST_INTERSECTS", "ST_INTERSECTSBOX",
        "ST_ISCLOSED", "ST_ISCOLLECTION", "ST_ISEMPTY", "ST_ISRING", "ST_LENGTH", "ST_LINEINTERPOLATEPOINT",
        "ST_LINELOCATEPOINT", "ST_LINESUBSTRING", "ST_MAKELINE", "ST_MAKEPOLYGON", "ST_MAKEPOLYGONORIENTED",
        "ST_MAXDISTANCE", "ST_NPOINTS", "ST_NUMGEOMETRIES", "ST_NUMPOINTS", "ST_PERIMETER", "ST_POINTN",
        "ST_REGIONSTATS", "ST_SIMPLIFY", "ST_SNAPTOGRID", "ST_STARTPOINT", "ST_TOUCHES", "ST_UNION",
        "ST_UNION_AGG", "ST_WITHIN", "ST_X", "ST_Y",
        // Hash
        "FARM_FINGERPRINT", "MD5", "SHA1", "SHA256", "SHA512",
        // JSON
        "BOOL", "FLOAT64", "INT64", "JSON_ARRAY", "JSON_ARRAY_APPEND", "JSON_ARRAY_INSERT", "JSON_EXTRACT",
        "JSON_EXTRACT_ARRAY", "JSON_EXTRACT_SCALAR", "JSON_EXTRACT_STRING_ARRAY", "JSON_KEYS", "JSON_OBJECT",
        "JSON_QUERY", "JSON_QUERY_ARRAY", "JSON_REMOVE", "JSON_SET", "JSON_STRIP_NULLS", "JSON_TYPE",
        "JSON_VALUE", "JSON_VALUE_ARRAY", "LAX_BOOL", "LAX_FLOAT64", "LAX_INT64", "LAX_STRING", "PARSE_JSON",
        "STRING", "TO_JSON", "TO_JSON_STRING",
        // Math
        "ABS", "ACOS", "ACOSH", "ASIN", "ASINH", "ATAN", "ATAN2", "ATANH", "CBRT", "CEIL", "CEILING", "COS",
        "COSH", "COSINE_DISTANCE", "COT", "COTH", "CSC", "CSCH", "DIV", "EUCLIDEAN_DISTANCE", "EXP", "FLOOR",
        "GREATEST", "IEEE_DIVIDE", "IS_INF", "IS_NAN", "LEAST", "LN", "LOG", "LOG10", "MOD", "POW", "POWER",
        "RAND", "RANGE_BUCKET", "ROUND", "SAFE_ADD", "SAFE_DIVIDE", "SAFE_MULTIPLY", "SAFE_NEGATE",
        "SAFE_SUBTRACT", "SEC", "SECH", "SIGN", "SIN", "SINH", "SQRT", "TAN", "TANH", "TRUNC",
        // Navigation & numbering
        "FIRST_VALUE", "LAG", "LAST_VALUE", "LEAD", "NTH_VALUE", "PERCENTILE_CONT", "PERCENTILE_DISC",
        "CUME_DIST", "DENSE_RANK", "NTILE", "PERCENT_RANK", "RANK", "ROW_NUMBER",
        // Range
        "GENERATE_RANGE_ARRAY", "RANGE", "RANGE_CONTAINS", "RANGE_END", "RANGE_INTERSECT", "RANGE_OVERLAPS",
        "RANGE_SESSIONIZE", "RANGE_START",
        // Search, security & statistical
        "SEARCH", "TEXT_ANALYZE", "SESSION_USER", "CORR", "COVAR_POP", "COVAR_SAMP", "STDDEV", "STDDEV_POP",
        "STDDEV_SAMP", "VAR_POP", "VAR_SAMP", "VARIANCE",
        // String
        "ASCII", "BYTE_LENGTH", "CHAR_LENGTH", "CHARACTER_LENGTH", "CHR", "CODE_POINTS_TO_BYTES",
        "CODE_POINTS_TO_STRING", "COLLATE", "CONCAT", "CONTAINS_SUBSTR", "EDIT_DISTANCE", "ENDS_WITH",
        "FORMAT", "FROM_BASE32", "FROM_BASE64", "FROM_HEX", "INITCAP", "INSTR", "LEFT", "LENGTH", "LOWER",
        "LPAD", "LTRIM", "NORMALIZE", "NORMALIZE_AND_CASEFOLD", "OCTET_LENGTH", "REGEXP_CONTAINS",
        "REGEXP_EXTRACT", "REGEXP_EXTRACT_ALL", "REGEXP_INSTR", "REGEXP_REPLACE", "REGEXP_SUBSTR", "REPEAT",
        "REPLACE", "REVERSE", "RIGHT", "RPAD", "RTRIM", "SAFE_CONVERT_BYTES_TO_STRING", "SOUNDEX", "SPLIT",
        "STARTS_WITH", "STRPOS", "SUBSTR", "SUBSTRING", "TO_BASE32", "TO_BASE64", "TO_CODE_POINTS", "TO_HEX",
        "TRANSLATE", "TRIM", "UNICODE", "UPPER",
        // Utility & built-in TVFs
        "GENERATE_UUID", "APPENDS", "CHANGES", "EXTERNAL_QUERY", "EXTERNAL_OBJECT_TRANSFORM", "GAP_FILL",
        "VECTOR_SEARCH", "OBJECT_REF"
    };

    /// <summary>Built-in namespaced GoogleSQL functions (<c>NET.*</c>, <c>KEYS.*</c>, <c>AEAD.*</c>, <c>HLL_COUNT.*</c>, etc.).</summary>
    private static readonly HashSet<string> BuiltInNamespacedFunctions = new(StringComparer.OrdinalIgnoreCase)
    {
        // NET.*
        "NET.HOST", "NET.IP_FROM_STRING", "NET.IP_NET_MASK", "NET.IP_TO_STRING", "NET.IP_TRUNC",
        "NET.IPV4_FROM_INT64", "NET.IPV4_TO_INT64", "NET.PUBLIC_SUFFIX", "NET.REG_DOMAIN", "NET.SAFE_IP_FROM_STRING",
        // KEYS.*
        "KEYS.ADD_KEY_FROM_RAW_BYTES", "KEYS.KEYSET_CHAIN", "KEYS.KEYSET_FROM_JSON", "KEYS.KEYSET_LENGTH",
        "KEYS.KEYSET_TO_JSON", "KEYS.NEW_KEYSET", "KEYS.NEW_WRAPPED_KEYSET", "KEYS.REWRAP_KEYSET",
        "KEYS.ROTATE_KEYSET", "KEYS.ROTATE_WRAPPED_KEYSET",
        // AEAD.*
        "AEAD.DECRYPT_BYTES", "AEAD.DECRYPT_STRING", "AEAD.ENCRYPT", "AEAD.ENVELOPE_DECRYPT_BYTES",
        "AEAD.ENVELOPE_DECRYPT_STRING", "AEAD.ENVELOPE_ENCRYPT",
        // HLL_COUNT.*
        "HLL_COUNT.EXTRACT", "HLL_COUNT.INIT", "HLL_COUNT.MERGE", "HLL_COUNT.MERGE_PARTIAL",
        // KLL_QUANTILES.*
        "KLL_QUANTILES.EXTRACT_FLOAT64", "KLL_QUANTILES.EXTRACT_INT64", "KLL_QUANTILES.EXTRACT_POINT_FLOAT64",
        "KLL_QUANTILES.EXTRACT_POINT_INT64", "KLL_QUANTILES.INIT_FLOAT64", "KLL_QUANTILES.INIT_INT64",
        "KLL_QUANTILES.MERGE_FLOAT64", "KLL_QUANTILES.MERGE_INT64", "KLL_QUANTILES.MERGE_PARTIAL",
        "KLL_QUANTILES.MERGE_POINT_FLOAT64", "KLL_QUANTILES.MERGE_POINT_INT64",
        // ML.* / AI.*
        "ML.PREDICT", "ML.EVALUATE", "ML.FORECAST", "ML.EXPLAIN_PREDICT", "ML.EXPLAIN_FORECAST",
        "ML.GLOBAL_EXPLAIN", "ML.FEATURE_IMPORTANCE", "ML.FEATURE_INFO", "ML.WEIGHTS", "ML.TRAINING_INFO",
        "ML.TRIAL_INFO", "ML.CONFUSION_MATRIX", "ML.ROC_CURVE", "ML.CENTROIDS", "ML.DISTANCE",
        "ML.DETECT_ANOMALIES", "ML.GENERATE_TEXT", "ML.GENERATE_EMBEDDING", "ML.UNDERSTAND_TEXT",
        "ML.TRANSLATE", "ML.TRANSCRIBE", "ML.ANNOTATE_IMAGE", "ML.PROCESS_DOCUMENT", "ML.TRANSFORM",
        "AI.GENERATE", "AI.GENERATE_BOOL", "AI.GENERATE_DOUBLE", "AI.GENERATE_EMBEDDING", "AI.GENERATE_INT",
        "AI.GENERATE_TABLE", "AI.GENERATE_TEXT", "AI.FORECAST"
    };

    private static readonly Dictionary<string, string> CanonicalTypeMap = new(StringComparer.OrdinalIgnoreCase)
    {
        ["INT"] = "INT64",
        ["INTEGER"] = "INT64",
        ["BIGINT"] = "INT64",
        ["SMALLINT"] = "INT64",
        ["TINYINT"] = "INT64",
        ["BYTEINT"] = "INT64",
        ["BOOLEAN"] = "BOOL",
        ["DECIMAL"] = "NUMERIC",
        ["BIGDECIMAL"] = "BIGNUMERIC"
    };

    private static readonly HashSet<string> BuiltInTypeNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "INT64", "INT", "INTEGER", "BIGINT", "SMALLINT", "TINYINT", "BYTEINT",
        "FLOAT64", "FLOAT", "NUMERIC", "DECIMAL", "BIGNUMERIC", "BIGDECIMAL",
        "BOOL", "BOOLEAN", "STRING", "BYTES", "DATE", "DATETIME", "TIME", "TIMESTAMP",
        "INTERVAL", "JSON", "GEOGRAPHY", "ARRAY", "STRUCT", "RANGE", "ANY"
    };

    public static bool IsBuiltInTypeName(string name) => BuiltInTypeNames.Contains(name);

    /// <summary>Formats a keyword token according to <c>kwCase</c>, <c>asCase</c>, and <c>kwCaseOverrides</c>.</summary>
    public static string FormatKeyword(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (tok.Kind != GoogleSqlTokenKind.Word || ctx.IsSentinelToken(tok))
            return tok.Text;
        if (!ctx.Classes.Casing)
            return tok.Text;

        if (tok.Text.Equals("AS", StringComparison.OrdinalIgnoreCase))
        {
            if (!ctx.IsRuleEnabled("asCase")) return tok.Text;
            if (ctx.Options.AsCase == "followKw" && !ctx.IsRuleEnabled("kwCase"))
                return tok.Text;
            if (ctx.Options.KwCaseOverrides.TryGetValue(tok.Text, out var asOverride) && ctx.IsRuleEnabled("kwCase"))
                return ApplyCase4(tok.Text, asOverride);
            var mode = ctx.Options.AsCase == "followKw" ? ctx.Options.KwCase : ctx.Options.AsCase;
            return ApplyCase4(tok.Text, mode);
        }

        if (!ctx.IsRuleEnabled("kwCase")) return tok.Text;
        if (ctx.Options.KwCaseOverrides.TryGetValue(tok.Text, out var kwOverride))
            return ApplyCase4(tok.Text, kwOverride);
        return ApplyCase4(tok.Text, ctx.Options.KwCase);
    }

    /// <summary>Formats a newly inserted keyword (e.g. <c>AS</c>, <c>INNER</c>, <c>OUTER</c>, <c>ASC</c>, <c>AND</c>) matching prevailing source case when <c>kwCase == preserve</c>.</summary>
    public static string FormatInsertedKeyword(BqFormatContext ctx, string upperKeyword)
    {
        if (upperKeyword.Equals("AS", StringComparison.OrdinalIgnoreCase))
        {
            if (ctx.Classes.Casing && ctx.IsRuleEnabled("asCase") && ctx.Options.AsCase != "followKw")
            {
                if (ctx.Options.AsCase != "preserve") return ApplyCase4(upperKeyword, ctx.Options.AsCase);
            }
        }

        if (ctx.Classes.Casing && ctx.IsRuleEnabled("kwCase"))
        {
            if (ctx.Options.KwCaseOverrides.TryGetValue(upperKeyword, out var ov) && ov != "preserve")
                return ApplyCase4(upperKeyword, ov);
            if (ctx.Options.KwCase != "preserve")
                return ApplyCase4(upperKeyword, ctx.Options.KwCase);
        }

        var mode = ctx.Options.InsertedKwCase == "matchPrevailing"
            ? ctx.PrevailingKeywordCase
            : ctx.Options.InsertedKwCase;
        return ApplyCase4(upperKeyword, mode);
    }

    /// <summary>Formats an inserted boolean literal (<c>TRUE</c>) for <c>whereAnchor</c>/<c>havingAnchor</c>/<c>qualifyAnchor</c>.</summary>
    public static string FormatInsertedLiteral(BqFormatContext ctx, string upperLiteral)
    {
        if (ctx.Classes.Casing && ctx.IsRuleEnabled("literalCase") && ctx.Options.LiteralCase != "preserve")
            return ApplyCase3(upperLiteral, ctx.Options.LiteralCase);
        var mode = ctx.Options.InsertedKwCase == "matchPrevailing"
            ? ctx.PrevailingKeywordCase
            : ctx.Options.InsertedKwCase;
        return mode == "lower" ? upperLiteral.ToLowerInvariant() : upperLiteral.ToUpperInvariant();
    }

    public static string FormatFunctionLikeKeyword(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (tok.Kind != GoogleSqlTokenKind.Word || ctx.IsSentinelToken(tok))
            return tok.Text;
        if (!ctx.CanCase("fnLikeKwCase")) return tok.Text;

        var mode = ctx.Options.FnLikeKwCase switch
        {
            "followKw" => ctx.IsRuleEnabled("kwCase") ? ctx.Options.KwCase : "preserve",
            "followFn" => ctx.IsRuleEnabled("fnCase") ? ctx.Options.FnCase : "preserve",
            _ => ctx.Options.FnLikeKwCase
        };
        return ApplyCase4(tok.Text, mode);
    }

    public static bool IsBuiltInFunction(string name) => BuiltInFunctions.Contains(name);

    internal static bool IsNamespacedBuiltIn(string prefix, string name) =>
        BuiltInFunctionNamespaces.Contains(prefix) && BuiltInNamespacedFunctions.Contains(prefix + "." + name);

    /// <summary>
    /// Returns true strictly when <paramref name="name"/> refers to a built-in GoogleSQL function
    /// (unqualified built-in, <c>SAFE.&lt;built-in&gt;</c>, or a known built-in namespace function like
    /// <c>NET.HOST</c> / <c>KEYS.NEW_KEYSET</c> / <c>AEAD.ENCRYPT</c>). Leaves user UDFs, TVFs,
    /// qualified dataset paths, backticked names, unknown names, and script <c>CREATE TEMP FUNCTION</c>s untouched.
    /// </summary>
    public static bool IsBuiltInCallableName(BqFormatContext ctx, GoogleSqlNameNode name)
    {
        if (name.Segments.Count is < 1 or > 3) return false;
        for (var i = 0; i < name.Segments.Count; i++)
        {
            var seg = name.Segments[i];
            if (seg.Tokens.Count != 1) return false;
            var tok = seg.Tokens[0];
            if (tok.Kind != GoogleSqlTokenKind.Word || ctx.IsSentinelToken(tok))
                return false;
        }

        if (name.Segments.Count == 1)
        {
            var fn = name.Segments[0].Tokens[0].Text;
            return !ctx.DeclaredTempFunctions.Contains(fn) && BuiltInFunctions.Contains(fn);
        }

        var p0 = name.Segments[0].Tokens[0].Text;
        var p1 = name.Segments[1].Tokens[0].Text;
        if (name.Segments.Count == 2)
        {
            if (p0.Equals("SAFE", StringComparison.OrdinalIgnoreCase))
                return !ctx.DeclaredTempFunctions.Contains(p1) && BuiltInFunctions.Contains(p1);
            return IsNamespacedBuiltIn(p0, p1);
        }

        // 3 segments: only `SAFE.<NS>.<FN>` (e.g. `SAFE.NET.IP_FROM_STRING`)
        var p2 = name.Segments[2].Tokens[0].Text;
        return p0.Equals("SAFE", StringComparison.OrdinalIgnoreCase) && IsNamespacedBuiltIn(p1, p2);
    }

    public static string FormatBuiltInFunctionToken(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (tok.Kind != GoogleSqlTokenKind.Word || ctx.IsSentinelToken(tok))
            return tok.Text;
        if (!ctx.CanCase("fnCase")) return tok.Text;
        return ApplyCase4(tok.Text, ctx.Options.FnCase);
    }

    public static string FormatFunctionName(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (tok.Kind != GoogleSqlTokenKind.Word || ctx.IsSentinelToken(tok))
            return tok.Text;
        if (ctx.DeclaredTempFunctions.Contains(tok.Text) || !BuiltInFunctions.Contains(tok.Text))
            return tok.Text;
        if (!ctx.CanCase("fnCase")) return tok.Text;
        return ApplyCase4(tok.Text, ctx.Options.FnCase);
    }

    public static string FormatFunctionPrefix(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (tok.Kind != GoogleSqlTokenKind.Word || ctx.IsSentinelToken(tok))
            return tok.Text;
        if (!BuiltInFunctionNamespaces.Contains(tok.Text))
            return tok.Text; // Never alter case of user dataset/project names!
        if (!ctx.CanCase("fnCase")) return tok.Text;
        return ApplyCase4(tok.Text, ctx.Options.FnCase);
    }

    public static string FormatTypeName(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (tok.Kind != GoogleSqlTokenKind.Word || ctx.IsSentinelToken(tok))
            return tok.Text;

        var text = tok.Text;
        var aliased = false;
        if (ctx.CanNormalize("bqTypeAliases") && ctx.Options.BqTypeAliases == "canonical"
            && CanonicalTypeMap.TryGetValue(text, out var canonical))
        {
            text = canonical;
            aliased = true;
        }

        if (ctx.CanCase("typeCase"))
        {
            if (ctx.Options.TypeCase != "preserve")
                text = ApplyCase3(text, ctx.Options.TypeCase);
            else if (aliased)
                text = MatchOriginalCase3(tok.Text, text);
        }
        else if (aliased)
        {
            text = MatchOriginalCase3(tok.Text, text);
        }

        if (aliased)
            ctx.RecordEdit("normalize", "bqTypeAliases", tok.Text, text);

        return text;
    }

    public static string FormatLiteralKeyword(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (tok.Kind != GoogleSqlTokenKind.Word || ctx.IsSentinelToken(tok))
            return tok.Text;
        if (!ctx.CanCase("literalCase")) return tok.Text;
        return ApplyCase3(tok.Text, ctx.Options.LiteralCase);
    }

    public static string FormatNumberLiteral(BqFormatContext ctx, GoogleSqlToken tok)
    {
        var text = tok.Text;
        if (!ctx.Classes.Casing) return text;
        if (text.StartsWith("0x", StringComparison.OrdinalIgnoreCase) && ctx.IsRuleEnabled("hexLiteralCase"))
        {
            return ctx.Options.HexLiteralCase switch
            {
                "lower" => "0x" + text[2..].ToLowerInvariant(),
                "upper" => "0x" + text[2..].ToUpperInvariant(),
                _ => text
            };
        }
        if ((text.Contains('e') || text.Contains('E')) && ctx.IsRuleEnabled("exponentCase"))
        {
            return ctx.Options.ExponentCase switch
            {
                "lower" => text.Replace('E', 'e'),
                "upper" => text.Replace('e', 'E'),
                _ => text
            };
        }
        return text;
    }

    public static string FormatOperator(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (tok.Kind == GoogleSqlTokenKind.NotEqual && ctx.CanNormalize("inequalityOp"))
        {
            if (ctx.Options.InequalityOp == "<>" && tok.Text == "!=")
            {
                ctx.RecordEdit("normalize", "inequalityOp", "!=", "<>");
                return "<>";
            }
            if (ctx.Options.InequalityOp == "!=" && tok.Text == "<>")
            {
                ctx.RecordEdit("normalize", "inequalityOp", "<>", "!=");
                return "!=";
            }
        }
        return tok.Text;
    }

    public static string FormatStringLiteral(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (tok.Kind != GoogleSqlTokenKind.StringLiteral
            || tok.Role == GoogleSqlTokenRole.OpaqueBody
            || tok.IsTripleQuoted
            || tok.IsRawString
            || tok.IsBytesString
            || tok.IsUnterminated)
        {
            return tok.Text;
        }

        if (!ctx.CanNormalize("bqStringQuotes")) return tok.Text;
        var mode = ctx.Options.BqStringQuotes;
        if (mode is not ("single" or "double")) return tok.Text;

        var targetQuote = mode == "single" ? '\'' : '"';
        var currentQuote = tok.QuoteChar;
        if (currentQuote == targetQuote || currentQuote is not ('\'' or '"') || tok.Text.Length < 2)
            return tok.Text;

        var inner = tok.Text[1..^1];
        var converted = ConvertPlainBqStringQuotes(inner, currentQuote, targetQuote);
        var result = targetQuote + converted + targetQuote;
        if (!string.Equals(tok.Text, result, StringComparison.Ordinal))
            ctx.RecordEdit("normalize", "bqStringQuotes", tok.Text, result);
        return result;
    }

    private static string ConvertPlainBqStringQuotes(string inner, char oldQuote, char newQuote)
    {
        var sb = new StringBuilder(inner.Length + 4);
        var i = 0;
        while (i < inner.Length)
        {
            var c = inner[i];
            if (c == '\\' && i + 1 < inner.Length)
            {
                var next = inner[i + 1];
                if (next == oldQuote)
                {
                    // Escaped old quote no longer needs escaping under the new delimiter.
                    sb.Append(oldQuote);
                }
                else
                {
                    sb.Append('\\').Append(next);
                }
                i += 2;
                continue;
            }
            if (c == newQuote)
            {
                sb.Append('\\').Append(newQuote);
                i++;
                continue;
            }
            sb.Append(c);
            i++;
        }
        return sb.ToString();
    }

    /// <summary>
    /// Formats a column/identifier token, handling <c>bqBackticks: strip</c> and <c>identCase</c>
    /// while strictly honoring BigQuery safety invariants (never casing backticked identifiers,
    /// column aliases, unaliased SELECT output items, CTE names, DDL definitions, or table paths).
    /// </summary>
    public static string FormatIdentifierToken(
        BqFormatContext ctx,
        GoogleSqlToken tok,
        bool allowIdentCase = false,
        bool allowStripBacktick = true,
        bool isVariableRef = false)
    {
        if (ctx.IsSentinelToken(tok)) return tok.Text;

        if (tok.Kind == GoogleSqlTokenKind.BacktickIdentifier)
        {
            if (allowStripBacktick && ctx.CanNormalize("bqBackticks") && ctx.Options.BqBackticks == "strip" && !tok.IsUnterminated)
            {
                var stripped = TryStripBacktickIdentifier(tok.Text);
                if (stripped is not null)
                {
                    ctx.RecordEdit("normalize", "bqBackticks", tok.Text, stripped);
                    return stripped;
                }
            }
            return tok.Text; // Never apply identCase or varCase inside backticks!
        }

        if (tok.Kind == GoogleSqlTokenKind.SystemVariable)
            return tok.Text; // BigQuery @@system_variables are never cased (sysFnCase is T-SQL only).

        if (tok.Kind is GoogleSqlTokenKind.Parameter or GoogleSqlTokenKind.PositionalParameter)
            return tok.Text;

        if (tok.Kind != GoogleSqlTokenKind.Word)
            return tok.Text;

        // Script variable casing (`varCase`) for DECLARE / SET / script variable references
        if ((tok.Role == GoogleSqlTokenRole.VariableName || isVariableRef) && ctx.CanCase("varCase"))
        {
            var varCased = ctx.Options.VarCase switch
            {
                "lower" => tok.Text.ToLowerInvariant(),
                "upper" => tok.Text.ToUpperInvariant(),
                "matchDeclaration" => ctx.DeclaredVariables.TryGetValue(tok.Text, out var decl) ? decl : tok.Text,
                _ => tok.Text
            };
            return varCased;
        }

        // `identCase` ([R, meta]): columns only on BigQuery (project/dataset/table names are case-sensitive!)
        if (allowIdentCase
            && ctx.CanRewrite("identCase")
            && ctx.Options.IdentCase is "lower" or "upper"
            && ctx.Options.IdentCaseTargets.Columns)
        {
            var cased = ctx.Options.IdentCase == "lower"
                ? tok.Text.ToLowerInvariant()
                : tok.Text.ToUpperInvariant();
            if (!string.Equals(tok.Text, cased, StringComparison.Ordinal))
            {
                // When Classes.Casing is OFF, SqlFormatVerifier diffs Word tokens case-sensitively,
                // so a Rewrite edit MUST be declared. When Classes.Casing is ON, DiffCodeTokens
                // matches case-only Word diffs as casing changes (not removed/inserted).
                if (!ctx.Classes.Casing)
                    ctx.RecordEdit("rewrite", "identCase", tok.Text, cased);
            }
            return cased;
        }

        return tok.Text;
    }

    /// <summary>
    /// Formats a BigQuery table/object path (<see cref="GoogleSqlNameNode"/>) honoring <c>bqBackticks</c>
    /// (<c>preserve | always | perSegment | strip</c>) purely as quoting without ever inventing prefixes
    /// or altering BigQuery project/dataset/table identifier casing.
    /// </summary>
    public static string FormatTableName(
        BqFormatContext ctx,
        GoogleSqlNameNode name,
        bool isCteReference = false,
        bool isCorrelatedRangeVarPath = false)
    {
        var origText = RenderNameRaw(name);
        if (!ctx.CanNormalize("bqBackticks") || ctx.Options.BqBackticks == "preserve")
            return origText;

        // Never backtick or rewrite sentinel-bearing paths (e.g., Dataform `${ref(...)}` / Jinja `{{ ref(...) }}`)
        foreach (var seg in name.Segments)
            foreach (var tok in seg.Tokens)
                if (ctx.IsSentinelToken(tok) || tok.IsUnterminated)
                    return origText;

        var mode = ctx.Options.BqBackticks;

        if (mode == "strip")
        {
            var rebuilt = new StringBuilder(origText.Length);
            for (var i = 0; i < name.Segments.Count; i++)
            {
                if (i > 0) rebuilt.Append('.');
                var seg = name.Segments[i];
                if (seg.Tokens.Count == 1 && seg.Tokens[0].Kind == GoogleSqlTokenKind.BacktickIdentifier)
                {
                    var stripped = TryStripBacktickTablePath(seg.Tokens[0].Text);
                    if (stripped is not null)
                    {
                        rebuilt.Append(stripped);
                        // Record per-segment edit so LCS diff in SqlFormatVerifier matches unchanged `.` separators!
                        ctx.RecordEdit("normalize", "bqBackticks", seg.Tokens[0].Text, stripped);
                        continue;
                    }
                }
                rebuilt.Append(seg.Text);
            }
            return rebuilt.ToString();
        }

        // CTE references in FROM/JOIN stay clean unquoted unless already backticked
        if (isCteReference) return origText;

        // MF4: Never whole-path quote a correlated array/struct path whose first segment names a visible range variable
        // (e.g. `FROM ds.orders o, o.line_items li` or `(SELECT SUM(x) FROM o.items)`), because `` `o.line_items` ``
        // changes BigQuery resolution to dataset `o`, table `line_items`!
        if (isCorrelatedRangeVarPath && mode == "always")
            return origText;

        // Decompose into logical unquoted segments
        var logicalSegments = ExtractLogicalPathSegments(name);
        if (logicalSegments is null || logicalSegments.Count == 0)
            return origText;

        // M4: Wildcard (`*`), partition (`$`), and snapshot (`@`) table decorators MUST stay whole-path quoted in BigQuery!
        var hasTableDecorator = logicalSegments[^1].AsSpan().IndexOfAny('*', '$', '@') >= 0;
        if (mode == "always" || (mode == "perSegment" && hasTableDecorator))
        {
            // Whole-path BigQuery backticks: `proj.ds.tbl` (never inventing missing prefixes!)
            var wholeTarget = "`" + string.Join('.', logicalSegments) + "`";
            if (!string.Equals(origText, wholeTarget, StringComparison.Ordinal))
                ctx.RecordEdit("normalize", "bqBackticks", origText, wholeTarget);
            return wholeTarget;
        }

        if (mode == "perSegment")
        {
            // Per-segment BigQuery backticks: `proj`.`ds`.`tbl`, recording edits per source segment so
            // unchanged `.` separators match SqlFormatVerifier's LCS token diff!
            var rebuilt = new StringBuilder(origText.Length + name.Segments.Count * 2 + 4);
            for (var i = 0; i < name.Segments.Count; i++)
            {
                if (i > 0) rebuilt.Append('.');
                var seg = name.Segments[i];
                var segParts = ExtractSegmentLogicalParts(seg);
                if (segParts is null || segParts.Count == 0)
                    return origText;
                var segTarget = string.Join('.', segParts.Select(s => "`" + s + "`"));
                rebuilt.Append(segTarget);
                if (!string.Equals(seg.Text, segTarget, StringComparison.Ordinal))
                    ctx.RecordEdit("normalize", "bqBackticks", seg.Text, segTarget);
            }
            return rebuilt.ToString();
        }

        return origText;
    }

    private static List<string>? ExtractSegmentLogicalParts(GoogleSqlNameSegment seg)
    {
        if (seg.Tokens.Count == 1 && seg.Tokens[0].Kind == GoogleSqlTokenKind.BacktickIdentifier)
        {
            var text = seg.Tokens[0].Text;
            if (text.Length < 2 || text[0] != '`' || text[^1] != '`') return null;
            var inner = text[1..^1];
            if (inner.Contains('\\') || inner.Contains('`')) return null;
            var parts = inner.Split('.');
            var list = new List<string>(parts.Length);
            foreach (var p in parts)
            {
                if (p.Length == 0) return null;
                list.Add(p);
            }
            return list;
        }
        var raw = seg.Text;
        if (raw.Length == 0 || raw.Contains('`')) return null;
        return [raw];
    }

    public static string RenderNameRaw(GoogleSqlNameNode name)
    {
        if (name.Segments.Count == 1) return name.Segments[0].Text;
        var sb = new StringBuilder();
        for (var i = 0; i < name.Segments.Count; i++)
        {
            if (i > 0) sb.Append('.');
            sb.Append(name.Segments[i].Text);
        }
        return sb.ToString();
    }

    private static List<string>? ExtractLogicalPathSegments(GoogleSqlNameNode name)
    {
        var result = new List<string>(name.Segments.Count);
        foreach (var seg in name.Segments)
        {
            if (seg.Tokens.Count == 1 && seg.Tokens[0].Kind == GoogleSqlTokenKind.BacktickIdentifier)
            {
                var text = seg.Tokens[0].Text;
                if (text.Length < 2 || text[0] != '`' || text[^1] != '`') return null;
                var inner = text[1..^1];
                if (inner.Contains('\\') || inner.Contains('`')) return null;
                var parts = inner.Split('.');
                foreach (var p in parts)
                {
                    if (p.Length == 0) return null;
                    result.Add(p);
                }
            }
            else
            {
                var raw = seg.Text;
                if (raw.Contains('`')) return null;
                result.Add(raw);
            }
        }
        return result;
    }

    /// <summary>Returns unquoted identifier if strictly legal unquoted GoogleSQL (non-reserved, valid start/part chars).</summary>
    public static string? TryStripBacktickIdentifier(string backtickText)
    {
        if (backtickText.Length < 3 || backtickText[0] != '`' || backtickText[^1] != '`')
            return null;
        var inner = backtickText[1..^1];
        return IsLegalUnquotedGoogleSqlIdentifier(inner) ? inner : null;
    }

    /// <summary>Returns unquoted path if every dot-separated segment is a strictly legal unquoted GoogleSQL identifier (rejects hyphens like `my-proj.ds.tbl`).</summary>
    public static string? TryStripBacktickTablePath(string backtickText)
    {
        if (backtickText.Length < 3 || backtickText[0] != '`' || backtickText[^1] != '`')
            return null;
        var inner = backtickText[1..^1];
        if (!inner.Contains('.'))
            return IsLegalUnquotedGoogleSqlIdentifier(inner) ? inner : null;

        var parts = inner.Split('.');
        if (parts.Length == 0) return null;
        for (var i = 0; i < parts.Length; i++)
        {
            if (!IsLegalUnquotedGoogleSqlIdentifier(parts[i]))
                return null;
        }
        return inner;
    }

    private static readonly HashSet<string> NiladicFunctions = new(StringComparer.OrdinalIgnoreCase)
    {
        "CURRENT_DATE",
        "CURRENT_DATETIME",
        "CURRENT_TIME",
        "CURRENT_TIMESTAMP"
    };

    public static bool IsLegalUnquotedGoogleSqlIdentifier(string ident)
    {
        if (ident.Length == 0) return false;
        if (!(char.IsAsciiLetter(ident[0]) || ident[0] == '_')) return false;
        for (var i = 1; i < ident.Length; i++)
        {
            if (!(char.IsAsciiLetterOrDigit(ident[i]) || ident[i] == '_'))
                return false;
        }
        return !GoogleSqlParser.ReservedKeywords.Contains(ident) && !NiladicFunctions.Contains(ident);
    }

    public static string QuoteIdentifierIfNeeded(string ident)
    {
        var unquoted = UnquoteBacktickSingle(ident);
        return IsLegalUnquotedGoogleSqlIdentifier(unquoted) ? unquoted : "`" + unquoted + "`";
    }

    public static string UnquoteBacktickSingle(string text) =>
        text.Length >= 2 && text[0] == '`' && text[^1] == '`' ? text[1..^1] : text;

    /// <summary>
    /// Formats a comment trivia piece honoring <c>bqHashComments</c>, <c>normCommentSpace</c>,
    /// and <c>commentStyle</c>, exempting sentinels, Varia magic comments, dialect prefixes, and banner lines.
    /// Emits AT MOST ONE net <see cref="DeclaredTokenEdit"/> per mutated comment, however often it is called for it.
    /// </summary>
    public static string FormatComment(BqFormatContext ctx, GoogleSqlTrivia trivia, bool canConvertToLineComment)
    {
        var orig = trivia.Text;
        if (trivia.IsUnterminated || ctx.IsSentinelText(orig))
            return orig;

        // A line comment runs to the end of its line, so the printer trims the spaces and tabs that end it. Dropping them
        // here measures the comment as it is printed: counted, a tab there could break a line the next pass keeps whole.
        if (ctx.Classes.Layout && ctx.PrintConfig.TrimTrailingWhitespace && trivia.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment)
            orig = orig.TrimEnd(' ', '\t');
        if (!ctx.Classes.Normalize)
            return orig;

        var updated = orig;
        var applied = new List<string>(3);

        if (trivia.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment)
        {
            if (ctx.IsRuleEnabled("bqHashComments") && !IsBannerComment(updated))
            {
                if (ctx.Options.BqHashComments == "toDash" && updated.StartsWith('#'))
                {
                    updated = "--" + updated[1..];
                    applied.Add("bqHashComments");
                }
                else if (ctx.Options.BqHashComments == "toHash" && updated.StartsWith("--", StringComparison.Ordinal))
                {
                    // Never turn `--legacySQL` or `--standardSQL` into an active BigQuery dialect directive!
                    if (!SqlFormatSentinels.IsBigQueryDialectPrefix("#" + updated[2..].TrimStart()))
                    {
                        updated = "#" + updated[2..];
                        applied.Add("bqHashComments");
                    }
                }
            }

            if (ctx.IsRuleEnabled("normCommentSpace") && ctx.Options.NormCommentSpace && !IsBannerComment(updated))
            {
                var prefixLen = updated.StartsWith("--", StringComparison.Ordinal) ? 2 : updated.StartsWith('#') ? 1 : 0;
                if (prefixLen > 0 && updated.Length > prefixLen && !char.IsWhiteSpace(updated[prefixLen]))
                {
                    updated = updated[..prefixLen] + " " + updated[prefixLen..];
                    applied.Add("normCommentSpace");
                }
            }

            if (ctx.IsRuleEnabled("commentStyle") && ctx.Options.CommentStyle == "block" && !IsBannerComment(updated))
            {
                var prefixLen = updated.StartsWith("--", StringComparison.Ordinal) ? 2 : updated.StartsWith('#') ? 1 : 0;
                var body = updated[prefixLen..].Trim();
                if (!body.Contains("*/", StringComparison.Ordinal))
                {
                    updated = body.Length == 0 ? "/* */" : $"/* {body} */";
                    applied.Add("commentStyle");
                }
            }
        }
        else if (trivia.Kind == GoogleSqlTriviaKind.BlockComment && updated.Length >= 4 && updated.EndsWith("*/", StringComparison.Ordinal))
        {
            var isSingleLine = updated.AsSpan().IndexOfAny('\r', '\n') < 0;
            if (isSingleLine && canConvertToLineComment && ctx.IsRuleEnabled("commentStyle") && ctx.Options.CommentStyle == "line" && !IsBannerComment(updated))
            {
                var body = updated[2..^2].Trim();
                var marker = ctx.IsRuleEnabled("bqHashComments") && ctx.Options.BqHashComments == "toHash" ? "#" : "--";
                var candidate = body.Length == 0 ? marker : marker + " " + body;
                if (!IsDirectiveLikeCommentBody(body, marker))
                {
                    updated = candidate;
                    applied.Add("commentStyle");
                }
            }
            else if (isSingleLine && ctx.IsRuleEnabled("normCommentSpace") && ctx.Options.NormCommentSpace && !IsBannerComment(updated))
            {
                var inner = updated[2..^2];
                if (inner.Length > 0 && (!char.IsWhiteSpace(inner[0]) || !char.IsWhiteSpace(inner[^1])))
                {
                    var lead = char.IsWhiteSpace(inner[0]) ? "" : " ";
                    var trail = char.IsWhiteSpace(inner[^1]) ? "" : " ";
                    updated = "/*" + lead + inner + trail + "*/";
                    applied.Add("normCommentSpace");
                }
            }
        }

        ctx.RecordCommentEdit(trivia, string.Join("+", applied), orig, updated);
        return updated;
    }

    public static bool IsBannerComment(string text)
    {
        if (text.StartsWith("--", StringComparison.Ordinal))
        {
            var rest = text[2..];
            return rest.Length >= 2 && rest.All(c => c is '-' or '=' or '*');
        }
        if (text.StartsWith('#'))
        {
            var rest = text[1..];
            return rest.Length >= 2 && rest.All(c => c is '#' or '=' or '-');
        }
        if (text.StartsWith("/*", StringComparison.Ordinal) && text.EndsWith("*/", StringComparison.Ordinal) && text.Length >= 6)
        {
            var inner = text[2..^2];
            return inner.Length >= 2 && inner.All(c => c is '*' or '-' or '=');
        }
        return false;
    }

    /// <summary>
    /// Pure read-only probe for C1/C4: returns true when <paramref name="trivia"/> is a single-line block comment
    /// eligible for <c>commentStyle: 'line'</c> conversion (zero mutations to <paramref name="ctx"/>),
    /// computing both its normalized block form (<paramref name="normBlockText"/>) and its line-comment form (<paramref name="lineText"/>).
    /// </summary>
    public static bool TryPlanConvertibleBlockComment(
        BqFormatContext ctx,
        GoogleSqlTrivia trivia,
        out string normBlockText,
        out string lineText)
    {
        normBlockText = trivia.Text;
        lineText = trivia.Text;
        if (trivia.Kind != GoogleSqlTriviaKind.BlockComment
            || trivia.IsUnterminated
            || ctx.IsSentinelText(trivia.Text)
            || !ctx.Classes.Normalize
            || !ctx.IsRuleEnabled("commentStyle")
            || ctx.Options.CommentStyle != "line")
            return false;

        var orig = trivia.Text;
        if (orig.Length < 4 || !orig.EndsWith("*/", StringComparison.Ordinal)) return false;
        if (orig.AsSpan().IndexOfAny('\r', '\n') >= 0) return false;
        if (IsBannerComment(orig)) return false;

        var body = orig[2..^2].Trim();
        var marker = ctx.IsRuleEnabled("bqHashComments") && ctx.Options.BqHashComments == "toHash" ? "#" : "--";
        if (IsDirectiveLikeCommentBody(body, marker)) return false;

        lineText = body.Length == 0 ? marker : marker + " " + body;
        if (ctx.IsRuleEnabled("normCommentSpace") && ctx.Options.NormCommentSpace)
        {
            var inner = orig[2..^2];
            if (inner.Length > 0 && (!char.IsWhiteSpace(inner[0]) || !char.IsWhiteSpace(inner[^1])))
            {
                var lead = char.IsWhiteSpace(inner[0]) ? "" : " ";
                var trail = char.IsWhiteSpace(inner[^1]) ? "" : " ";
                normBlockText = "/*" + lead + inner + trail + "*/";
            }
        }
        return true;
    }

    private static bool IsDirectiveLikeCommentBody(string body, string marker)
    {
        if (body.Length == 0) return false;
        if (body.StartsWith("#Name", StringComparison.OrdinalIgnoreCase)
            || body.StartsWith("#Dialect", StringComparison.OrdinalIgnoreCase)
            || body.StartsWith("fmt:", StringComparison.OrdinalIgnoreCase)
            || body.StartsWith("#standardSQL", StringComparison.OrdinalIgnoreCase)
            || body.StartsWith("#legacySQL", StringComparison.OrdinalIgnoreCase))
            return true;
        if (marker == "#" && SqlFormatSentinels.IsBigQueryDialectPrefix("#" + body))
            return true;
        return false;
    }

    public static string ApplyCase3(string text, string mode) => mode switch
    {
        "upper" => text.ToUpperInvariant(),
        "lower" => text.ToLowerInvariant(),
        _ => text
    };

    public static string ApplyCase4(string text, string mode) => mode switch
    {
        "upper" => text.ToUpperInvariant(),
        "lower" => text.ToLowerInvariant(),
        "capitalize" => text.Length == 0 ? text : char.ToUpperInvariant(text[0]) + text[1..].ToLowerInvariant(),
        _ => text
    };

    private static string MatchOriginalCase3(string original, string replacement)
    {
        var hasLetter = false;
        var allLower = true;
        foreach (var c in original)
        {
            if (!char.IsLetter(c)) continue;
            hasLetter = true;
            if (!char.IsLower(c)) { allLower = false; break; }
        }
        return hasLetter && allLower ? replacement.ToLowerInvariant() : replacement.ToUpperInvariant();
    }
}
