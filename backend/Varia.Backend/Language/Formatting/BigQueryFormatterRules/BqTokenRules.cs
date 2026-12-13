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
        "SAFE", "NET", "KEYS", "AEAD", "HLL_COUNT", "KLL_QUANTILES", "MATH", "ST", "ML", "AI", "VECTOR", "GRAPH"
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

    public static string FormatFunctionName(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (tok.Kind != GoogleSqlTokenKind.Word || ctx.IsSentinelToken(tok))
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
    public static string FormatTableName(BqFormatContext ctx, GoogleSqlNameNode name, bool isCteReference = false)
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
            var changed = false;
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
                        changed = true;
                        continue;
                    }
                }
                rebuilt.Append(seg.Text);
            }
            var result = rebuilt.ToString();
            if (changed && !string.Equals(origText, result, StringComparison.Ordinal))
                ctx.RecordEdit("normalize", "bqBackticks", origText, result);
            return result;
        }

        // CTE references in FROM/JOIN stay clean unquoted unless already backticked
        if (isCteReference) return origText;

        // Decompose into logical unquoted segments
        var logicalSegments = ExtractLogicalPathSegments(name);
        if (logicalSegments is null || logicalSegments.Count == 0)
            return origText;

        string target;
        // M4: Wildcard (`*`), partition (`$`), and snapshot (`@`) table decorators MUST stay whole-path quoted in BigQuery!
        var hasTableDecorator = logicalSegments[^1].AsSpan().IndexOfAny('*', '$', '@') >= 0;
        if (mode == "always" || (mode == "perSegment" && hasTableDecorator))
        {
            // Whole-path BigQuery backticks: `proj.ds.tbl` (never inventing missing prefixes!)
            target = "`" + string.Join('.', logicalSegments) + "`";
        }
        else if (mode == "perSegment")
        {
            // Per-segment BigQuery backticks: `proj`.`ds`.`tbl`
            target = string.Join('.', logicalSegments.Select(s => "`" + s + "`"));
        }
        else
        {
            return origText;
        }

        if (!string.Equals(origText, target, StringComparison.Ordinal))
            ctx.RecordEdit("normalize", "bqBackticks", origText, target);
        return target;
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
    /// Emits AT MOST ONE net <see cref="DeclaredTokenEdit"/> per mutated comment.
    /// </summary>
    public static string FormatComment(BqFormatContext ctx, GoogleSqlTrivia trivia, bool canConvertToLineComment)
    {
        var orig = trivia.Text;
        if (trivia.IsUnterminated || ctx.IsSentinelText(orig) || !ctx.Classes.Normalize)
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

        if (!string.Equals(orig, updated, StringComparison.Ordinal))
            ctx.RecordEdit("normalize", string.Join("+", applied), orig, updated);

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
