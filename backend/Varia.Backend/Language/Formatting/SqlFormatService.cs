using System.Text;

namespace Varia.Backend.Language.Formatting;

/// <summary>
/// Core SQL formatting orchestrator serving <c>language.formatSql</c> for both SQL Server (T-SQL)
/// and BigQuery (GoogleSQL). Coordinates option resolution, validated range slicing with base-indent
/// preservation, pre-parse sentinel masking, dialect AST or protected-tokenizer formatting, sentinel
/// restoration, output/report caps, and multi-class verification with 2nd-pass idempotence and hard-abort safety.
/// </summary>
internal sealed class SqlFormatService
{
    public const int MaxScriptCharacters = 1_000_000;
    public const int MaxOutputCharacters = 2_000_000;
    private const int MaxInactiveRules = 256;
    private const int MaxConflicts = 128;
    private const int MaxSkippedSpans = 1024;
    private const int MaxAmbiguousColumns = 512;
    private const int MaxDirectivesSeen = 256;
    private const int CancelCheckMask = 4095;

    private readonly Dictionary<SqlFormatDialect, ISqlDialectFormatter> dialectFormatters = new();

    public SqlFormatService(IEnumerable<ISqlDialectFormatter>? formatters = null)
    {
        if (formatters is null) return;
        foreach (var formatter in formatters)
            dialectFormatters[formatter.Dialect] = formatter;
    }

    public FormatSqlResult Format(FormatSqlArgs args, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();

        if (args.Sql is null || args.Sql.Length > MaxScriptCharacters)
            throw new RequestException("INVALID_PARAMS", "SQL script is null or exceeds the 1,000,000 character limit.");

        var dialectString = string.IsNullOrEmpty(args.Dialect) ? Providers.SqlServer : args.Dialect;
        var dialect = dialectString switch
        {
            Providers.SqlServer => SqlFormatDialect.Tsql,
            Providers.BigQuery => SqlFormatDialect.BigQuery,
            _ => throw new RequestException("INVALID_PARAMS", "Dialect must be sqlserver or bigquery.")
        };

        var classes = SqlFormatOptionsParser.ParseEnabledClasses(args.EnabledClasses);
        var behavior = SqlFormatOptionsParser.ParseBehavior(args.Behavior);
        var options = SqlFormatOptionsParser.ParseOptions(dialect, args.Options, args.BaseVersion);

        var hasDialectAst = dialectFormatters.TryGetValue(dialect, out var astFormatter);
        var inactiveRules = CapList(SqlFormatOptionsParser.ComputeInactiveRules(options, classes, hasDialectAst, hasMetadata: false), MaxInactiveRules);

        // Validate range even when input is empty or all classes are OFF so bad ranges always fail deterministically.
        var (prefix, targetSlice, suffix, baseIndent, isRange, existingLine1IndentLen) = SliceRange(args.Sql, args.Range);

        // Short-circuit: empty input or all 4 style classes disabled -> exact byte-for-byte identity.
        if (args.Sql.Length == 0 || classes.AllOff)
        {
            var identityCheck = SqlFormatVerifier.Verify(args.Sql, args.Sql, dialect, classes, cancellationToken: cancellationToken);
            var report = new FormatSqlReport(
                Verified: identityCheck.Verified,
                Idempotent: true,
                Changed: false,
                LintOnly: behavior.LintOnlyMode,
                Aborted: false,
                AbortReason: null,
                LinesOverWidth: SqlFormatCore.CountLinesOverWidth(args.Sql, options.EffectiveMaxLineWidth(args.EditorRulerColumn), options.TabWidth),
                ChangedTokensByClass: identityCheck.ChangedTokensByClass,
                InactiveRules: inactiveRules,
                Conflicts: [],
                SkippedSpans: [],
                AmbiguousColumns: [],
                DirectivesSeen: [],
                ProfileOverrideDirective: null,
                SentinelsMasked: 0);
            return new FormatSqlResult(dialectString, args.Sql, Changed: false, Aborted: false, AbortReason: null, report);
        }

        var run = RunSinglePass(
            targetSlice,
            dialect,
            options,
            classes,
            behavior,
            astFormatter,
            baseIndent,
            isRange,
            existingLine1IndentLen,
            args.EditorIndentSize,
            args.EditorInsertSpaces,
            args.EditorRulerColumn,
            cancellationToken);

        if (run.Aborted)
        {
            return BuildAbortedResult(dialectString, args.Sql, options, behavior, inactiveRules, run, args.EditorRulerColumn);
        }

        var candidateFull = isRange ? string.Concat(prefix, run.FormattedSlice, suffix) : run.FormattedSlice;

        // Enforce 2,000,000-character formatted output cap (matching formatSqlResultSchema).
        if (candidateFull.Length > MaxOutputCharacters)
        {
            var oversizedRun = run with { Aborted = true, AbortReason = $"Formatted SQL exceeds maximum output length of {MaxOutputCharacters:N0} characters." };
            return BuildAbortedResult(dialectString, args.Sql, options, behavior, inactiveRules, oversizedRun, args.EditorRulerColumn);
        }

        // Verification & 2nd-pass idempotence check
        SqlVerificationResult verification;
        if (behavior.VerifyFormattingOutput)
        {
            if (isRange)
            {
                verification = SqlFormatVerifier.Verify(
                    targetSlice,
                    run.FormattedSlice,
                    dialect,
                    classes,
                    run.ProtectedSpans,
                    run.DeclaredEdits,
                    formatAgain: firstSlice =>
                    {
                        var second = RunSinglePass(
                            firstSlice,
                            dialect,
                            options,
                            classes,
                            behavior,
                            astFormatter,
                            baseIndent,
                            isRange: true,
                            existingLine1IndentLen,
                            args.EditorIndentSize,
                            args.EditorInsertSpaces,
                            args.EditorRulerColumn,
                            cancellationToken);
                        return new SecondPassOutcome(second.FormattedSlice, second.Aborted);
                    },
                    cancellationToken);
            }
            else
            {
                verification = SqlFormatVerifier.Verify(
                    args.Sql,
                    candidateFull,
                    dialect,
                    classes,
                    run.ProtectedSpans,
                    run.DeclaredEdits,
                    formatAgain: firstOutput =>
                    {
                        var second = RunSinglePass(
                            firstOutput,
                            dialect,
                            options,
                            classes,
                            behavior,
                            astFormatter,
                            baseIndent: "",
                            isRange: false,
                            existingLine1IndentLen: 0,
                            args.EditorIndentSize,
                            args.EditorInsertSpaces,
                            args.EditorRulerColumn,
                            cancellationToken);
                        return new SecondPassOutcome(second.FormattedSlice, second.Aborted);
                    },
                    cancellationToken);
            }
        }
        else
        {
            verification = new SqlVerificationResult(
                Verified: true,
                Idempotent: true,
                AbortReason: null,
                ChangedTokensByClass: new FormatSqlClassCounts(0, run.CasingEditsCount, run.DeclaredEdits.Count(e => e.ChangeClass == "normalize"), run.DeclaredEdits.Count(e => e.ChangeClass == "rewrite")));
        }

        if (!verification.Verified)
        {
            var abortReport = BuildReport(
                verified: false,
                idempotent: verification.Idempotent,
                changed: false,
                lintOnly: behavior.LintOnlyMode,
                aborted: true,
                abortReason: verification.AbortReason ?? "Formatting verification failed.",
                linesOverWidth: SqlFormatCore.CountLinesOverWidth(args.Sql, options.EffectiveMaxLineWidth(args.EditorRulerColumn), options.TabWidth),
                counts: verification.ChangedTokensByClass,
                inactiveRules,
                run);

            return new FormatSqlResult(
                dialectString,
                FormattedSql: args.Sql,
                Changed: false,
                Aborted: true,
                AbortReason: abortReport.AbortReason,
                Report: abortReport);
        }

        var changed = !string.Equals(args.Sql, candidateFull, StringComparison.Ordinal);
        var emittedSql = behavior.LintOnlyMode ? args.Sql : candidateFull;
        var overWidth = SqlFormatCore.CountLinesOverWidth(candidateFull, options.EffectiveMaxLineWidth(args.EditorRulerColumn), options.TabWidth);

        var finalReport = BuildReport(
            verified: true,
            idempotent: verification.Idempotent,
            changed: changed,
            lintOnly: behavior.LintOnlyMode,
            aborted: false,
            abortReason: null,
            linesOverWidth: overWidth,
            counts: verification.ChangedTokensByClass,
            inactiveRules,
            run);

        return new FormatSqlResult(
            dialectString,
            FormattedSql: emittedSql,
            Changed: changed,
            Aborted: false,
            AbortReason: null,
            Report: finalReport);
    }

    private sealed record SinglePassOutput(
        string FormattedSlice,
        bool Aborted,
        string? AbortReason,
        IReadOnlyList<DeclaredTokenEdit> DeclaredEdits,
        int CasingEditsCount,
        IReadOnlyList<FormatSqlConflict> Conflicts,
        IReadOnlyList<FormatSqlSkippedSpan> SkippedSpans,
        IReadOnlyList<string> AmbiguousColumns,
        IReadOnlyList<string> DirectivesSeen,
        string? ProfileOverrideDirective,
        IReadOnlyList<string> ProtectedSpans,
        int SentinelsMasked);

    private static SinglePassOutput RunSinglePass(
        string slice,
        SqlFormatDialect dialect,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        FormatBehaviorOptions behavior,
        ISqlDialectFormatter? astFormatter,
        string baseIndent,
        bool isRange,
        int existingLine1IndentLen,
        int? editorIndentSize,
        bool? editorInsertSpaces,
        int? editorRulerColumn,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var mask = SqlFormatSentinels.Mask(slice, dialect, cancellationToken);
        var conflicts = new List<FormatSqlConflict>();
        var skippedSpans = new List<FormatSqlSkippedSpan>(mask.SkippedSpans);
        var ambiguous = new List<string>();
        var declaredEdits = new List<DeclaredTokenEdit>();
        var casingCount = 0;

        if (classes.Rewrite && options.WhereAnchor is "1=1" or "TRUE" && classes.Layout && options.BoolPos == "after")
        {
            conflicts.Add(new FormatSqlConflict(
                "whereAnchor",
                "whereAnchor keeps leading AND on anchored clauses even when boolPos is 'after'."));
        }

        string formattedMasked;
        var lineEnding = ResolveLineEnding(slice, behavior.LineEndings);

        if (classes.Layout && astFormatter is not null)
        {
            var printConfig = new DocPrintConfig(
                MaxLineWidth: options.EffectiveMaxLineWidth(editorRulerColumn),
                UseTabs: options.EffectiveUseTabs(editorInsertSpaces),
                IndentSize: options.EffectiveIndentSize(editorIndentSize),
                TabWidth: options.TabWidth,
                ContinuationIndentSize: options.EffectiveContinuationIndent(editorIndentSize),
                MaxAlignmentPadding: options.MaxAlignmentPadding,
                AlignOutlierPolicy: options.AlignOutlierPolicy,
                MaxBlankLines: options.MaxBlankLines,
                LineEnding: lineEnding,
                TrimTrailingWhitespace: behavior.TrimTrailingWhitespace,
                InsertFinalNewline: !isRange && behavior.InsertFinalNewline,
                BaseIndent: isRange ? baseIndent : "");

            var astResult = astFormatter.Format(
                mask.MaskedSql,
                mask.Prefix,
                options,
                classes,
                behavior,
                mask.DisabledRules,
                printConfig,
                cancellationToken);

            conflicts.AddRange(astResult.Conflicts);
            skippedSpans.AddRange(astResult.SkippedSpans);
            ambiguous.AddRange(astResult.AmbiguousColumns);

            if (astResult.HadParseErrors && behavior.ParseFailurePolicy == "abort")
            {
                return new SinglePassOutput(
                    slice,
                    Aborted: true,
                    AbortReason: astResult.ParseErrorMessage ?? "Formatting aborted due to SQL parse error.",
                    declaredEdits,
                    0,
                    conflicts,
                    skippedSpans,
                    ambiguous,
                    mask.DirectivesSeen,
                    mask.ProfileOverrideDirective,
                    mask.ProtectedSpans,
                    mask.Entries.Count);
            }

            if (astResult.HadParseErrors && behavior.ParseFailurePolicy == "casingOnly")
            {
                var fallback = ApplyProtectedTokenPass(
                    mask.MaskedSql,
                    mask.Prefix,
                    dialect,
                    options,
                    classes with { Layout = false, Rewrite = false },
                    mask.DisabledRules,
                    cancellationToken);
                formattedMasked = fallback.Text;
                declaredEdits.AddRange(fallback.DeclaredEdits);
                casingCount = fallback.CasingChanges;
            }
            else
            {
                formattedMasked = astResult.FormattedSql;
                // When range starts partially or completely past line 1's leading indent, strip only the
                // portion already present in `prefix` so line 1 gets exact `baseIndent` total.
                if (isRange && existingLine1IndentLen > 0 && baseIndent.Length >= existingLine1IndentLen)
                {
                    var alreadyEmitted = baseIndent[..existingLine1IndentLen];
                    if (formattedMasked.StartsWith(alreadyEmitted, StringComparison.Ordinal))
                    {
                        formattedMasked = formattedMasked[existingLine1IndentLen..];
                    }
                }
                declaredEdits.AddRange(astResult.DeclaredEdits);
            }
        }
        else
        {
            var tokenPass = ApplyProtectedTokenPass(
                mask.MaskedSql,
                mask.Prefix,
                dialect,
                options,
                classes,
                mask.DisabledRules,
                cancellationToken);
            formattedMasked = tokenPass.Text;
            declaredEdits.AddRange(tokenPass.DeclaredEdits);
            casingCount = tokenPass.CasingChanges;

            if (classes.Layout)
            {
                formattedMasked = ApplyLineHygiene(formattedMasked, dialect, lineEnding, behavior.TrimTrailingWhitespace, !isRange && behavior.InsertFinalNewline, cancellationToken);
            }
        }

        var restored = SqlFormatSentinels.Restore(formattedMasked, mask, cancellationToken);
        if (!restored.AllRestored)
        {
            return new SinglePassOutput(
                slice,
                Aborted: true,
                AbortReason: $"Sentinel restoration failed ({restored.MissingCount} missing or corrupted sentinel(s)).",
                declaredEdits,
                casingCount,
                conflicts,
                skippedSpans,
                ambiguous,
                mask.DirectivesSeen,
                mask.ProfileOverrideDirective,
                mask.ProtectedSpans,
                mask.Entries.Count);
        }

        return new SinglePassOutput(
            restored.RestoredSql,
            Aborted: false,
            AbortReason: null,
            declaredEdits,
            casingCount,
            conflicts,
            skippedSpans,
            ambiguous,
            mask.DirectivesSeen,
            mask.ProfileOverrideDirective,
            mask.ProtectedSpans,
            mask.Entries.Count);
    }

    private static FormatSqlReport BuildReport(
        bool verified,
        bool idempotent,
        bool changed,
        bool lintOnly,
        bool aborted,
        string? abortReason,
        int linesOverWidth,
        FormatSqlClassCounts counts,
        IReadOnlyList<FormatSqlInactiveRule> inactiveRules,
        SinglePassOutput run) =>
        new(
            Verified: verified,
            Idempotent: idempotent,
            Changed: changed,
            LintOnly: lintOnly,
            Aborted: aborted,
            AbortReason: abortReason,
            LinesOverWidth: linesOverWidth,
            ChangedTokensByClass: counts,
            InactiveRules: CapList(inactiveRules, MaxInactiveRules),
            Conflicts: CapList(run.Conflicts, MaxConflicts),
            SkippedSpans: CapList(run.SkippedSpans, MaxSkippedSpans),
            AmbiguousColumns: CapList(run.AmbiguousColumns, MaxAmbiguousColumns),
            DirectivesSeen: CapList(run.DirectivesSeen, MaxDirectivesSeen),
            ProfileOverrideDirective: run.ProfileOverrideDirective,
            SentinelsMasked: run.SentinelsMasked);

    private static FormatSqlResult BuildAbortedResult(
        string dialectString,
        string originalSql,
        SqlFormatResolvedOptions options,
        FormatBehaviorOptions behavior,
        IReadOnlyList<FormatSqlInactiveRule> inactiveRules,
        SinglePassOutput run,
        int? editorRulerColumn)
    {
        var report = BuildReport(
            verified: false,
            idempotent: true,
            changed: false,
            lintOnly: behavior.LintOnlyMode,
            aborted: true,
            abortReason: run.AbortReason ?? "Formatting aborted.",
            linesOverWidth: SqlFormatCore.CountLinesOverWidth(originalSql, options.EffectiveMaxLineWidth(editorRulerColumn), options.TabWidth),
            counts: new FormatSqlClassCounts(0, 0, 0, 0),
            inactiveRules,
            run);

        return new FormatSqlResult(dialectString, originalSql, Changed: false, Aborted: true, AbortReason: report.AbortReason, report);
    }

    private static IReadOnlyList<T> CapList<T>(IReadOnlyList<T> items, int max) =>
        items.Count <= max ? items : items.Take(max).ToArray();

    // ── Protected-Tokenizer In-Place Casing & Token-Level Normalize Pass ──

    /// <summary>
    /// Strictly reserved / unambiguous SQL keywords safe for layout-off token-level casing.
    /// Intentionally excludes soft/contextual words commonly used as column names or aliases
    /// (e.g. <c>row</c>, <c>key</c>, <c>offset</c>, <c>date</c>, <c>string</c>, <c>window</c>, <c>partition</c>).
    /// </summary>
    private static readonly HashSet<string> ReservedKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "SELECT", "FROM", "WHERE", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "ON",
        "GROUP", "BY", "HAVING", "ORDER", "ASC", "DESC", "LIMIT", "FETCH",
        "UNION", "ALL", "INTERSECT", "EXCEPT", "DISTINCT", "TOP", "INTO", "VALUES", "INSERT", "UPDATE", "SET",
        "DELETE", "MERGE", "USING", "WHEN", "MATCHED", "THEN", "ELSE", "END", "CASE", "AND", "OR", "NOT",
        "IN", "EXISTS", "BETWEEN", "LIKE", "IS", "WITH", "OVER",
        "CREATE", "ALTER", "DROP", "TABLE", "VIEW", "INDEX", "PROCEDURE", "PROC", "FUNCTION",
        "DECLARE", "BEGIN", "COMMIT", "ROLLBACK", "TRANSACTION", "TRAN", "TRY", "CATCH", "THROW",
        "IF", "WHILE", "RETURN", "EXEC", "EXECUTE", "QUALIFY", "UNNEST", "GRANT", "REVOKE", "DENY", "TRUNCATE"
    };

    private static readonly HashSet<string> StatementStartKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "WITH", "CREATE", "ALTER", "DROP", "DECLARE",
        "SET", "IF", "WHILE", "BEGIN", "END", "EXEC", "EXECUTE", "RETURN", "THROW", "COMMIT", "ROLLBACK", "GO"
    };

    private static readonly HashSet<string> FunctionLikeKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "CAST", "CONVERT", "TRY_CAST", "TRY_CONVERT", "EXTRACT", "COALESCE", "NULLIF", "IIF", "SAFE_CAST"
    };

    private static readonly HashSet<string> CastFunctionNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CAST", "TRY_CAST", "SAFE_CAST"
    };

    private static readonly HashSet<string> ConvertFunctionNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CONVERT", "TRY_CONVERT"
    };

    private static readonly HashSet<string> SharedTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "INT", "INTEGER", "BIGINT", "SMALLINT", "TINYINT", "BIT", "DECIMAL", "NUMERIC", "FLOAT", "REAL",
        "MONEY", "SMALLMONEY", "CHAR", "NCHAR", "VARCHAR", "NVARCHAR", "TEXT", "NTEXT", "BINARY", "VARBINARY",
        "DATE", "TIME", "DATETIME", "DATETIME2", "SMALLDATETIME", "DATETIMEOFFSET", "UNIQUEIDENTIFIER", "XML",
        "JSON", "INT64", "FLOAT64", "BOOL", "BOOLEAN", "STRING", "BYTES", "TIMESTAMP", "BIGNUMERIC", "GEOGRAPHY"
    };

    private static readonly HashSet<string> BuiltInFunctions = new(StringComparer.OrdinalIgnoreCase)
    {
        "COUNT", "SUM", "AVG", "MIN", "MAX", "ROW_NUMBER", "RANK", "DENSE_RANK", "NTILE", "LAG", "LEAD",
        "FIRST_VALUE", "LAST_VALUE", "LEN", "LENGTH", "SUBSTRING", "SUBSTR", "LEFT", "RIGHT", "TRIM", "LTRIM",
        "RTRIM", "UPPER", "LOWER", "REPLACE", "CHARINDEX", "PATINDEX", "CONCAT", "CONCAT_WS", "STRING_AGG",
        "ARRAY_AGG", "GETDATE", "GETUTCDATE", "SYSDATETIME", "CURRENT_TIMESTAMP", "CURRENT_DATE", "DATEADD",
        "DATEDIFF", "DATEPART", "DATETRUNC", "DATE_TRUNC", "DATE_DIFF", "DATE_ADD", "TIMESTAMP_TRUNC",
        "ISNULL", "IFNULL", "ABS", "ROUND", "CEILING", "CEIL", "FLOOR", "POWER", "SQRT", "NEWID", "SCOPE_IDENTITY",
        "OBJECT_ID", "DB_NAME", "SUSER_SNAME", "FORMAT", "PARSE", "SAFE_DIVIDE", "COUNTIF", "APPROX_COUNT_DISTINCT",
        "DATE", "TIME", "DATETIME", "TIMESTAMP", "JSON_VALUE", "JSON_QUERY"
    };

    private static readonly HashSet<string> StandaloneLiterals = new(StringComparer.OrdinalIgnoreCase)
    {
        "NULL", "TRUE", "FALSE"
    };

    private sealed record ProtectedPassOutput(string Text, List<DeclaredTokenEdit> DeclaredEdits, int CasingChanges);

    private static ProtectedPassOutput ApplyProtectedTokenPass(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatDialect dialect,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        IReadOnlySet<string> disabledRules,
        CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(maskedSql, dialect, cancellationToken);
        var declaredEdits = new List<DeclaredTokenEdit>();
        var casingChanges = 0;

        // Collect ALL declared variables across multi-variable `DECLARE @a INT, @b VARCHAR(10) = 'x'` for `varCase: matchDeclaration`.
        var declaredVars = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (classes.Casing && options.VarCase == "matchDeclaration" && !disabledRules.Contains("varCase"))
        {
            CollectDeclaredVariables(tokens, declaredVars);
        }

        var sb = new StringBuilder(maskedSql.Length + 32);
        var atLineStart = true;

        for (var i = 0; i < tokens.Count; i++)
        {
            if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();

            var tok = tokens[i];
            var text = tok.Text;

            if (tok.Kind == SqlTokenKind.Newline)
            {
                sb.Append(text);
                atLineStart = true;
                continue;
            }
            if (tok.Kind == SqlTokenKind.Whitespace)
            {
                sb.Append(text);
                continue;
            }

            if (tok.Kind is SqlTokenKind.StringLiteral or SqlTokenKind.QuotedIdentifier or SqlTokenKind.TempIdentifier)
            {
                sb.Append(text);
                atLineStart = false;
                continue;
            }

            // Comments: emit at most ONE net DeclaredTokenEdit per mutated comment token.
            if (tok.IsComment)
            {
                var updated = text;
                var appliedRules = new List<string>(2);
                if (classes.Normalize && !IsSentinelComment(text, sentinelPrefix))
                {
                    if (tok.Kind == SqlTokenKind.LineComment)
                    {
                        if (dialect == SqlFormatDialect.BigQuery && !disabledRules.Contains("bqHashComments"))
                        {
                            if (options.BqHashComments == "toDash" && updated.StartsWith('#') && !IsBannerComment(updated))
                            {
                                updated = "--" + updated[1..];
                                appliedRules.Add("bqHashComments");
                            }
                            else if (options.BqHashComments == "toHash" && updated.StartsWith("--", StringComparison.Ordinal) && !IsBannerComment(updated))
                            {
                                updated = "#" + updated[2..];
                                appliedRules.Add("bqHashComments");
                            }
                        }

                        if (options.NormCommentSpace && !disabledRules.Contains("normCommentSpace") && !IsBannerComment(updated))
                        {
                            var prefixLen = updated.StartsWith("--", StringComparison.Ordinal) ? 2 : updated.StartsWith('#') ? 1 : 0;
                            if (prefixLen > 0 && updated.Length > prefixLen && !char.IsWhiteSpace(updated[prefixLen]))
                            {
                                updated = updated[..prefixLen] + " " + updated[prefixLen..];
                                appliedRules.Add("normCommentSpace");
                            }
                        }
                    }
                }
                if (!string.Equals(text, updated, StringComparison.Ordinal))
                {
                    declaredEdits.Add(new DeclaredTokenEdit("normalize", string.Join("+", appliedRules), text, updated));
                }
                sb.Append(updated);
                atLineStart = false;
                continue;
            }

            // Operator Normalize (`inequalityOp`)
            if (tok.Kind == SqlTokenKind.Operator && classes.Normalize && !disabledRules.Contains("inequalityOp"))
            {
                if (options.InequalityOp == "<>" && text == "!=")
                {
                    declaredEdits.Add(new DeclaredTokenEdit("normalize", "inequalityOp", "!=", "<>"));
                    sb.Append("<>");
                    atLineStart = false;
                    continue;
                }
                if (options.InequalityOp == "!=" && text == "<>")
                {
                    declaredEdits.Add(new DeclaredTokenEdit("normalize", "inequalityOp", "<>", "!="));
                    sb.Append("!=");
                    atLineStart = false;
                    continue;
                }
            }

            // Casing pass (`enabledClasses.Casing`)
            if (classes.Casing)
            {
                var prevSig = PrevNonTrivia(tokens, i - 1);
                var nextSig = NextNonTrivia(tokens, i + 1);
                var nextIsParen = nextSig >= 0 && tokens[nextSig].Kind == SqlTokenKind.Punctuation && tokens[nextSig].Text == "(";
                var prevIsDot = prevSig >= 0 && tokens[prevSig].Kind == SqlTokenKind.Punctuation && tokens[prevSig].Text == ".";
                var prevWord = prevSig >= 0 && tokens[prevSig].Kind == SqlTokenKind.Word ? tokens[prevSig].Text : null;

                var cased = text;

                if (tok.Kind == SqlTokenKind.SystemFunction && dialect == SqlFormatDialect.Tsql && !disabledRules.Contains("sysFnCase"))
                {
                    cased = ApplyCase3(text, options.SysFnCase);
                }
                else if (tok.Kind == SqlTokenKind.Variable && !disabledRules.Contains("varCase"))
                {
                    cased = options.VarCase switch
                    {
                        "lower" => text.ToLowerInvariant(),
                        "upper" => text.ToUpperInvariant(),
                        "matchDeclaration" => declaredVars.TryGetValue(text, out var decl) ? decl : text,
                        _ => text
                    };
                }
                else if (tok.Kind == SqlTokenKind.Number)
                {
                    if (text.StartsWith("0x", StringComparison.OrdinalIgnoreCase) && !disabledRules.Contains("hexLiteralCase"))
                    {
                        cased = options.HexLiteralCase switch
                        {
                            "lower" => "0x" + text[2..].ToLowerInvariant(),
                            "upper" => "0x" + text[2..].ToUpperInvariant(),
                            _ => text
                        };
                    }
                    else if ((text.Contains('e') || text.Contains('E')) && !disabledRules.Contains("exponentCase"))
                    {
                        cased = options.ExponentCase switch
                        {
                            "lower" => text.Replace('E', 'e'),
                            "upper" => text.Replace('e', 'E'),
                            _ => text
                        };
                    }
                }
                else if (tok.Kind == SqlTokenKind.Word && !prevIsDot && !text.StartsWith(sentinelPrefix, StringComparison.Ordinal))
                {
                    if (dialect == SqlFormatDialect.Tsql && atLineStart && text.Equals("GO", StringComparison.OrdinalIgnoreCase)
                        && (nextSig < 0 || tokens[nextSig].Line > tok.Line || tokens[nextSig].Kind == SqlTokenKind.Number))
                    {
                        if (!disabledRules.Contains("goCase"))
                            cased = ApplyCase3(text, options.GoCase);
                    }
                    else if (options.KwCaseOverrides.TryGetValue(text, out var overrideCase) && !disabledRules.Contains("kwCase"))
                    {
                        cased = ApplyCase4(text, overrideCase);
                    }
                    else if (text.Equals("AS", StringComparison.OrdinalIgnoreCase))
                    {
                        if (!disabledRules.Contains("asCase"))
                        {
                            var mode = options.AsCase == "followKw" ? options.KwCase : options.AsCase;
                            cased = ApplyCase4(text, mode);
                        }
                    }
                    else if (FunctionLikeKeywords.Contains(text) && nextIsParen)
                    {
                        if (!disabledRules.Contains("fnLikeKwCase"))
                        {
                            var mode = options.FnLikeKwCase switch
                            {
                                "followKw" => options.KwCase,
                                "followFn" => options.FnCase,
                                _ => options.FnLikeKwCase
                            };
                            cased = ApplyCase4(text, mode);
                        }
                    }
                    else if (StandaloneLiterals.Contains(text))
                    {
                        var isNullAfterIsNot = text.Equals("NULL", StringComparison.OrdinalIgnoreCase)
                            && prevWord is not null
                            && (prevWord.Equals("IS", StringComparison.OrdinalIgnoreCase) || prevWord.Equals("NOT", StringComparison.OrdinalIgnoreCase));
                        if (isNullAfterIsNot)
                        {
                            if (!disabledRules.Contains("kwCase")) cased = ApplyCase4(text, options.KwCase);
                        }
                        else if (!disabledRules.Contains("literalCase"))
                        {
                            cased = ApplyCase3(text, options.LiteralCase);
                        }
                    }
                    else if (SharedTypes.Contains(text) && IsUnambiguousTypePosition(tokens, i, dialect))
                    {
                        // Strictly unambiguous type contexts only (CAST/TRY_CAST/SAFE_CAST AS <type>, CONVERT(<type>, ...), DECLARE @v <type>, DDL columns).
                        // Never mutates `SELECT x AS date` or `SELECT date, integer, string FROM t`!
                        if (!disabledRules.Contains("typeCase"))
                            cased = ApplyCase3(text, options.TypeCase);
                    }
                    else if (nextIsParen && BuiltInFunctions.Contains(text))
                    {
                        if (!disabledRules.Contains("fnCase"))
                            cased = ApplyCase4(text, options.FnCase);
                    }
                    else if (ReservedKeywords.Contains(text))
                    {
                        if (!disabledRules.Contains("kwCase"))
                            cased = ApplyCase4(text, options.KwCase);
                    }
                }

                if (!string.Equals(text, cased, StringComparison.Ordinal))
                    casingChanges++;
                sb.Append(cased);
                atLineStart = false;
                continue;
            }

            sb.Append(text);
            atLineStart = false;
        }

        return new ProtectedPassOutput(sb.ToString(), declaredEdits, casingChanges);
    }

    private static void CollectDeclaredVariables(List<SqlFormatToken> tokens, Dictionary<string, string> declaredVars)
    {
        for (var i = 0; i < tokens.Count; i++)
        {
            if (tokens[i].Kind != SqlTokenKind.Word || !tokens[i].Text.Equals("DECLARE", StringComparison.OrdinalIgnoreCase))
                continue;

            var parenDepth = 0;
            var expectVar = true;
            var j = NextNonTrivia(tokens, i + 1);
            while (j >= 0)
            {
                var t = tokens[j];
                if (t.Kind == SqlTokenKind.Punctuation && t.Text == ";") break;
                if (parenDepth == 0 && t.Kind == SqlTokenKind.Word && StatementStartKeywords.Contains(t.Text))
                    break;

                if (t.Kind == SqlTokenKind.Punctuation)
                {
                    if (t.Text == "(") parenDepth++;
                    else if (t.Text == ")" && parenDepth > 0) parenDepth--;
                    else if (t.Text == "," && parenDepth == 0) expectVar = true;
                }
                else if (expectVar && parenDepth == 0 && t.Kind == SqlTokenKind.Variable)
                {
                    if (!declaredVars.ContainsKey(t.Text))
                        declaredVars[t.Text] = t.Text;
                    expectVar = false;
                }

                j = NextNonTrivia(tokens, j + 1);
            }
        }
    }

    /// <summary>
    /// Returns true ONLY when <paramref name="tokens"/>[<paramref name="index"/>] stands in an unambiguous
    /// data-type context: <c>CAST/TRY_CAST/SAFE_CAST(... AS type)</c>, <c>CONVERT/TRY_CONVERT(type, ...)</c>,
    /// <c>DECLARE @v type</c>, or <c>CREATE/ALTER TABLE</c> column definitions.
    /// </summary>
    private static bool IsUnambiguousTypePosition(List<SqlFormatToken> tokens, int index, SqlFormatDialect dialect)
    {
        var prev = PrevNonTrivia(tokens, index - 1);
        if (prev < 0) return false;

        // 1. Inside CAST / TRY_CAST / SAFE_CAST (... AS <type>)
        if (tokens[prev].Kind == SqlTokenKind.Word && tokens[prev].Text.Equals("AS", StringComparison.OrdinalIgnoreCase))
        {
            var openParen = FindEnclosingOpenParen(tokens, prev - 1);
            if (openParen >= 0)
            {
                var fnIdx = PrevNonTrivia(tokens, openParen - 1);
                if (fnIdx >= 0 && tokens[fnIdx].Kind == SqlTokenKind.Word && CastFunctionNames.Contains(tokens[fnIdx].Text))
                    return true;
            }
            return false;
        }

        // 2. Inside CONVERT / TRY_CONVERT (<type>, ...)
        if (tokens[prev].Kind == SqlTokenKind.Punctuation && tokens[prev].Text == "(")
        {
            var fnIdx = PrevNonTrivia(tokens, prev - 1);
            if (fnIdx >= 0 && tokens[fnIdx].Kind == SqlTokenKind.Word && ConvertFunctionNames.Contains(tokens[fnIdx].Text))
                return true;
        }

        // 3. DECLARE @var <type> (T-SQL) or DECLARE var <type> (BigQuery)
        if (tokens[prev].Kind == SqlTokenKind.Variable)
        {
            var beforeVar = PrevNonTrivia(tokens, prev - 1);
            if (beforeVar >= 0 && tokens[beforeVar].Kind == SqlTokenKind.Word
                && tokens[beforeVar].Text.Equals("DECLARE", StringComparison.OrdinalIgnoreCase))
                return true;
            if (beforeVar >= 0 && tokens[beforeVar].Kind == SqlTokenKind.Punctuation && tokens[beforeVar].Text == ",")
            {
                if (IsInsideDeclareStatement(tokens, beforeVar - 1)) return true;
            }
        }
        else if (dialect == SqlFormatDialect.BigQuery && tokens[prev].Kind == SqlTokenKind.Word)
        {
            var beforeVar = PrevNonTrivia(tokens, prev - 1);
            if (beforeVar >= 0 && tokens[beforeVar].Kind == SqlTokenKind.Word
                && tokens[beforeVar].Text.Equals("DECLARE", StringComparison.OrdinalIgnoreCase))
                return true;
        }

        // 4. CREATE TABLE / ALTER TABLE column definitions: identifier followed by <type> inside CREATE TABLE (...) or ALTER TABLE ... ADD/ALTER COLUMN
        if (tokens[prev].Kind is SqlTokenKind.Word or SqlTokenKind.QuotedIdentifier)
        {
            var beforeCol = PrevNonTrivia(tokens, prev - 1);
            if (beforeCol >= 0 && tokens[beforeCol].Kind == SqlTokenKind.Punctuation && tokens[beforeCol].Text is "(" or ",")
            {
                var openParen = tokens[beforeCol].Text == "(" ? beforeCol : FindEnclosingOpenParen(tokens, beforeCol - 1);
                if (openParen >= 0 && IsCreateTableOpenParen(tokens, openParen))
                    return true;
            }
            if (beforeCol >= 0 && tokens[beforeCol].Kind == SqlTokenKind.Word
                && (tokens[beforeCol].Text.Equals("COLUMN", StringComparison.OrdinalIgnoreCase)
                    || tokens[beforeCol].Text.Equals("ADD", StringComparison.OrdinalIgnoreCase)))
            {
                var beforeKw = PrevNonTrivia(tokens, beforeCol - 1);
                if (beforeKw >= 0 && tokens[beforeKw].Kind == SqlTokenKind.Word
                    && tokens[beforeKw].Text.Equals("ALTER", StringComparison.OrdinalIgnoreCase))
                    return true;
            }
        }

        return false;
    }

    private static int FindEnclosingOpenParen(List<SqlFormatToken> tokens, int startIdx)
    {
        var depth = 0;
        for (var i = startIdx; i >= 0; i--)
        {
            var t = tokens[i];
            if (t.IsTrivia || t.IsComment) continue;
            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == ")") depth++;
                else if (t.Text == "(")
                {
                    if (depth == 0) return i;
                    depth--;
                }
                else if (t.Text == ";" && depth == 0) return -1;
            }
        }
        return -1;
    }

    private static bool IsInsideDeclareStatement(List<SqlFormatToken> tokens, int startIdx)
    {
        var depth = 0;
        for (var i = startIdx; i >= 0; i--)
        {
            var t = tokens[i];
            if (t.IsTrivia || t.IsComment) continue;
            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == ")") depth++;
                else if (t.Text == "(" && depth > 0) depth--;
                else if (t.Text == ";" && depth == 0) return false;
            }
            else if (depth == 0 && t.Kind == SqlTokenKind.Word)
            {
                if (t.Text.Equals("DECLARE", StringComparison.OrdinalIgnoreCase)) return true;
                if (StatementStartKeywords.Contains(t.Text)) return false;
            }
        }
        return false;
    }

    private static bool IsCreateTableOpenParen(List<SqlFormatToken> tokens, int openParenIdx)
    {
        var cursor = PrevNonTrivia(tokens, openParenIdx - 1);
        // Walk past optional multipart table name (`dbo.Orders` / `#temp`)
        var steps = 0;
        while (cursor >= 0 && steps < 8)
        {
            var t = tokens[cursor];
            if (t.Kind is SqlTokenKind.Word or SqlTokenKind.QuotedIdentifier or SqlTokenKind.TempIdentifier)
            {
                if (t.Kind == SqlTokenKind.Word && t.Text.Equals("TABLE", StringComparison.OrdinalIgnoreCase))
                {
                    var prev = PrevNonTrivia(tokens, cursor - 1);
                    return prev >= 0 && tokens[prev].Kind == SqlTokenKind.Word
                        && (tokens[prev].Text.Equals("CREATE", StringComparison.OrdinalIgnoreCase)
                            || tokens[prev].Text.Equals("TEMP", StringComparison.OrdinalIgnoreCase)
                            || tokens[prev].Text.Equals("TEMPORARY", StringComparison.OrdinalIgnoreCase));
                }
                cursor = PrevNonTrivia(tokens, cursor - 1);
                steps++;
                continue;
            }
            if (t.Kind == SqlTokenKind.Punctuation && t.Text == ".")
            {
                cursor = PrevNonTrivia(tokens, cursor - 1);
                steps++;
                continue;
            }
            break;
        }
        return false;
    }

    private static bool IsSentinelComment(string commentText, string sentinelPrefix) =>
        !string.IsNullOrEmpty(sentinelPrefix) && commentText.Contains(sentinelPrefix, StringComparison.Ordinal);

    private static bool IsBannerComment(string commentText)
    {
        if (commentText.StartsWith("--", StringComparison.Ordinal))
        {
            var rest = commentText[2..];
            return rest.Length >= 2 && rest.All(c => c == '-' || c == '=' || c == '*');
        }
        if (commentText.StartsWith('#'))
        {
            var rest = commentText[1..];
            return rest.Length >= 2 && rest.All(c => c == '#' || c == '=' || c == '-');
        }
        return false;
    }

    private static string ApplyCase3(string text, string mode) => mode switch
    {
        "upper" => text.ToUpperInvariant(),
        "lower" => text.ToLowerInvariant(),
        _ => text
    };

    private static string ApplyCase4(string text, string mode) => mode switch
    {
        "upper" => text.ToUpperInvariant(),
        "lower" => text.ToLowerInvariant(),
        "capitalize" => text.Length == 0 ? text : char.ToUpperInvariant(text[0]) + text[1..].ToLowerInvariant(),
        _ => text
    };

    private static int PrevNonTrivia(List<SqlFormatToken> tokens, int idx)
    {
        while (idx >= 0 && (tokens[idx].IsTrivia || tokens[idx].IsComment)) idx--;
        return idx;
    }

    private static int NextNonTrivia(List<SqlFormatToken> tokens, int idx)
    {
        while (idx < tokens.Count && (tokens[idx].IsTrivia || tokens[idx].IsComment)) idx++;
        return idx < tokens.Count ? idx : -1;
    }

    private static string ResolveLineEnding(string sql, string mode) => mode switch
    {
        "lf" => "\n",
        "crlf" => "\r\n",
        _ => sql.Contains("\r\n", StringComparison.Ordinal) ? "\r\n" : "\n"
    };

    /// <summary>
    /// Applies trailing-whitespace trimming and line-ending normalization strictly on trivia tokens,
    /// leaving multi-line string literals and verbatim comments completely untouched (H11).
    /// </summary>
    private static string ApplyLineHygiene(
        string text,
        SqlFormatDialect dialect,
        string lineEnding,
        bool trimTrailing,
        bool insertFinalNewline,
        CancellationToken cancellationToken)
    {
        if (text.Length == 0) return text;
        var tokens = SqlFormatLexer.Tokenize(text, dialect, cancellationToken);
        var sb = new StringBuilder(text.Length + 8);
        for (var i = 0; i < tokens.Count; i++)
        {
            var tok = tokens[i];
            if (tok.Kind == SqlTokenKind.Whitespace)
            {
                var atLineEnd = i + 1 == tokens.Count || tokens[i + 1].Kind == SqlTokenKind.Newline;
                if (trimTrailing && atLineEnd) continue;
                sb.Append(tok.Text);
            }
            else if (tok.Kind == SqlTokenKind.Newline)
            {
                sb.Append(lineEnding);
            }
            else
            {
                sb.Append(tok.Text);
            }
        }
        var result = sb.ToString();
        if (insertFinalNewline && !result.EndsWith(lineEnding, StringComparison.Ordinal))
        {
            result += lineEnding;
        }
        return result;
    }

    internal static (string Prefix, string Slice, string Suffix, string BaseIndent, bool IsRange, int ExistingLine1IndentLen) SliceRange(string sql, FormatSqlRange? range)
    {
        if (range is null)
            return ("", sql, "", "", false, 0);

        if (range.StartLine is < 1 or > 1_000_000
            || range.StartColumn is < 1 or > 1_000_000
            || range.EndLine is < 1 or > 1_000_000
            || range.EndColumn is < 1 or > 1_000_000
            || range.EndLine < range.StartLine
            || (range.EndLine == range.StartLine && range.EndColumn < range.StartColumn))
        {
            throw new RequestException("INVALID_PARAMS", "Format range coordinates are invalid.");
        }

        var startOffset = LineColumnToOffset(sql, range.StartLine, range.StartColumn);
        var endOffset = LineColumnToOffset(sql, range.EndLine, range.EndColumn);
        if (endOffset < startOffset)
            throw new RequestException("INVALID_PARAMS", "Format range end must not precede range start.");

        if (SplitsSurrogatePair(sql, startOffset) || SplitsSurrogatePair(sql, endOffset))
            throw new RequestException("INVALID_PARAMS", "Format range cannot split a UTF-16 surrogate pair.");

        var lineStart = startOffset;
        while (lineStart > 0 && sql[lineStart - 1] is not ('\r' or '\n')) lineStart--;
        var indentEnd = lineStart;
        while (indentEnd < sql.Length && sql[indentEnd] is ' ' or '\t') indentEnd++;
        var baseIndent = sql[lineStart..indentEnd];
        // How many characters of line 1's leading indent are already in `prefix` (0 if startColumn == 1,
        // partial if startOffset falls inside `[lineStart, indentEnd]`, or full `baseIndent.Length` if past indentEnd).
        var existingLine1IndentLen = Math.Clamp(startOffset - lineStart, 0, baseIndent.Length);

        return (
            sql[..startOffset],
            sql[startOffset..endOffset],
            sql[endOffset..],
            baseIndent,
            true,
            existingLine1IndentLen);
    }

    private static bool SplitsSurrogatePair(string text, int offset) =>
        offset > 0 && offset < text.Length && char.IsHighSurrogate(text[offset - 1]) && char.IsLowSurrogate(text[offset]);

    private static int LineColumnToOffset(string sql, int targetLine, int targetColumn)
    {
        var line = 1;
        var col = 1;
        var i = 0;
        while (i < sql.Length)
        {
            if (line == targetLine && col == targetColumn) return i;
            if (line > targetLine) return i;
            if (sql[i] == '\r')
            {
                if (line == targetLine) return i;
                i += (i + 1 < sql.Length && sql[i + 1] == '\n') ? 2 : 1;
                line++;
                col = 1;
            }
            else if (sql[i] == '\n')
            {
                if (line == targetLine) return i;
                i++;
                line++;
                col = 1;
            }
            else
            {
                i++;
                col++;
            }
        }
        return sql.Length;
    }
}
