using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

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
    public const int MaxOutputCharacters = MaxScriptCharacters;
    public const int MaxProfileNameLength = 64;
    private const int MaxInactiveRules = 256;
    private const int MaxConflicts = 128;
    private const int MaxSkippedSpans = 1024;
    private const int MaxAmbiguousColumns = 512;
    private const int MaxDirectivesSeen = 256;
    internal const int MaxReasonChars = 480;
    private const int MaxAmbiguousColumnChars = 256;
    private const int CancelCheckMask = 255;

    private readonly Dictionary<SqlFormatDialect, ISqlDialectFormatter> dialectFormatters = new();

    public SqlFormatService(IEnumerable<ISqlDialectFormatter>? formatters = null)
    {
        var resolved = formatters ?? CreateDefaultFormatters();
        foreach (var formatter in resolved)
            dialectFormatters[formatter.Dialect] = formatter;
    }

    private static IEnumerable<ISqlDialectFormatter> CreateDefaultFormatters() =>
    [
        new TsqlFormatter(),
        new BigQueryFormatter()
    ];

    public FormatSqlResult Format(FormatSqlArgs args, CancellationToken cancellationToken = default, SqlFormatCatalogMetadata? catalog = null)
    {
        var (dialectString, dialect) = ValidateAndResolveDialect(args, cancellationToken);

        // Run the entire T-SQL format pipeline (including range statement check, pass 1, verifier, and pass 2)
        // on the dedicated 32 MB format worker so ScriptDom never runs on a 512 KB / 1 MB ThreadPool stack
        // and never blocks the foreground IntelliSense parse worker.
        if (dialect == SqlFormatDialect.Tsql && dialectFormatters.TryGetValue(dialect, out var fmt) && fmt is TsqlFormatter)
        {
            var (result, work) = TsqlScopeReader.RunOnFormatThread(
                () => FormatCore(args, dialectString, dialect, cancellationToken, catalog),
                cancellationToken);
            SqlFormatMetrics.SetWork(work);
            return result;
        }

        var (inlineResult, inlineWork) = FormatCore(args, dialectString, dialect, cancellationToken, catalog);
        SqlFormatMetrics.SetWork(inlineWork);
        return inlineResult;
    }

    internal FormatSqlResult Format(FormatSqlArgs args, SqlFormatCatalogMetadata? metadata, CancellationToken cancellationToken) =>
        Format(args, cancellationToken, metadata);

    public async Task<FormatSqlResult> FormatAsync(FormatSqlArgs args, CancellationToken cancellationToken = default, SqlFormatCatalogMetadata? catalog = null)
    {
        var (dialectString, dialect) = ValidateAndResolveDialect(args, cancellationToken);

        if (dialect == SqlFormatDialect.Tsql && dialectFormatters.TryGetValue(dialect, out var fmt) && fmt is TsqlFormatter)
        {
            var (result, work) = await TsqlScopeReader.RunOnFormatThreadAsync(
                () => FormatCore(args, dialectString, dialect, cancellationToken, catalog),
                cancellationToken).ConfigureAwait(false);
            SqlFormatMetrics.SetWork(work);
            return result;
        }

        var (inlineResult, inlineWork) = FormatCore(args, dialectString, dialect, cancellationToken, catalog);
        SqlFormatMetrics.SetWork(inlineWork);
        return inlineResult;
    }

    private static (string DialectString, SqlFormatDialect Dialect) ValidateAndResolveDialect(FormatSqlArgs args, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        if (args.Sql is null || args.Sql.Length > MaxScriptCharacters)
            throw new RequestException("INVALID_PARAMS", "SQL script is null or exceeds the 1,000,000 character limit.");
        if (args.ProfileName is { Length: > MaxProfileNameLength })
            throw new RequestException("INVALID_PARAMS", "profileName exceeds the 64 character limit.");
        if (args.RequestId is not null && (args.RequestId.Length != 36 || !Guid.TryParseExact(args.RequestId, "D", out _)))
            throw new RequestException("INVALID_PARAMS", "requestId must be a valid UUID.");

        var dialectString = string.IsNullOrEmpty(args.Dialect) ? Providers.SqlServer : args.Dialect;
        var dialect = dialectString switch
        {
            Providers.SqlServer => SqlFormatDialect.Tsql,
            Providers.BigQuery => SqlFormatDialect.BigQuery,
            _ => throw new RequestException("INVALID_PARAMS", "Dialect must be sqlserver or bigquery.")
        };
        return (dialectString, dialect);
    }

    private (FormatSqlResult Result, long WorkUnits) FormatCore(
        FormatSqlArgs args,
        string dialectString,
        SqlFormatDialect dialect,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? catalog)
    {
        SqlFormatMetrics.Reset();
        var result = FormatCoreInner(args, dialectString, dialect, cancellationToken, catalog);
        return (result, SqlFormatMetrics.CurrentWorkUnits);
    }

    private FormatSqlResult FormatCoreInner(
        FormatSqlArgs args,
        string dialectString,
        SqlFormatDialect dialect,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? catalog,
        bool splitCutRange = true,
        bool applyEdits = false)
    {
        var classes = SqlFormatOptionsParser.ParseEnabledClasses(args.EnabledClasses);
        var behavior = SqlFormatOptionsParser.ParseBehavior(args.Behavior);
        // The complete statements of a range that cuts others format as a range of their own: the caller needs their text
        // even in lint-only mode, to place what follows them.
        if (applyEdits) behavior = behavior with { LintOnlyMode = false };
        var options = SqlFormatOptionsParser.ParseOptions(dialect, args.Options, args.BaseVersion);

        var hasDialectAst = dialectFormatters.TryGetValue(dialect, out var astFormatter);
        var computedInactive = SqlFormatOptionsParser.ComputeInactiveRules(
            options,
            classes,
            hasDialectAst,
            hasMetadata: catalog is not null,
            isCaseSensitiveOrBinary: catalog?.IsCaseSensitiveOrBinary ?? false,
            hasDefaultSchema: catalog is not null && !string.IsNullOrEmpty(catalog.DefaultSchema));
        if (classes.Layout && hasDialectAst && options.CommentWrapAtWidth
            && astFormatter!.UnsupportedRules.Contains("commentWrapAtWidth")
            && !computedInactive.Any(r => r.Rule == "commentWrapAtWidth"))
        {
            computedInactive.Add(new FormatSqlInactiveRule("commentWrapAtWidth", "unsupportedDialect"));
        }
        var inactiveRules = CapList(computedInactive, MaxInactiveRules);
        HashSet<string>? inactiveDisabledRules = null;
        for (var rIdx = 0; rIdx < inactiveRules.Count; rIdx++)
        {
            if (inactiveRules[rIdx].Reason is "requiresMetadata" or "unsupportedDialect")
            {
                inactiveDisabledRules ??= new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                inactiveDisabledRules.Add(inactiveRules[rIdx].Rule);
            }
        }

        // Validate range even when input is empty or all classes are OFF so bad ranges always fail deterministically.
        var rangeSlice = SliceRange(args.Sql, args.Range, dialect, cancellationToken);

        // Short-circuit: empty input, all 4 style classes disabled, empty range, or range strictly inside a protected literal/comment/sentinel.
        if (args.Sql.Length == 0 || classes.AllOff
            || (rangeSlice.IsRange && (rangeSlice.EntirelyInsideProtectedToken || rangeSlice.Slice.Length == 0)))
        {
            var identityCheck = SqlFormatVerifier.Verify(args.Sql, args.Sql, dialect, classes, cancellationToken: cancellationToken);
            var report = new FormatSqlReport(
                Verified: identityCheck.Verified,
                Idempotent: true,
                Changed: false,
                WouldChange: false,
                LintOnly: behavior.LintOnlyMode,
                Aborted: false,
                AbortReason: null,
                LinesOverWidth: SqlFormatCore.CountLinesOverWidth(args.Sql, options.EffectiveMaxLineWidth(args.EditorRulerColumn), options.TabWidth),
                ChangedTokensByClass: identityCheck.ChangedTokensByClass,
                InactiveRules: inactiveRules,
                Conflicts: [],
                SkippedSpans: classes.AllOff ? [] : CapList(rangeSlice.EnclosingSkippedSpans, MaxSkippedSpans),
                AmbiguousColumns: [],
                DirectivesSeen: [],
                ProfileOverrideDirective: null,
                SentinelsMasked: 0);
            return new FormatSqlResult(dialectString, args.Sql, Changed: false, WouldChange: false, Aborted: false, AbortReason: null, report);
        }

        var isRange = rangeSlice.IsRange;
        var prefix = rangeSlice.Prefix;
        var targetSlice = rangeSlice.Slice;
        var suffix = rangeSlice.Suffix;
        var baseIndent = rangeSlice.BaseIndent;
        var existingLine1IndentLen = rangeSlice.ExistingLine1IndentLen;
        var sliceEndsWithLineBreak = CountTrailingLineBreaks(targetSlice, out _) > 0;
        var allowTrimEndOfSlice = !isRange || sliceEndsWithLineBreak || suffix.Length == 0 || suffix[0] is '\r' or '\n';
        var preserveLeadingSliceNewlines = isRange && prefix.Length > 0 && !prefix.EndsWith('\n');
        var preserveTrailingSliceNewlines = isRange && suffix.Length > 0 && suffix[0] is not ('\r' or '\n');

        // Sub-statement range selections (e.g. a single column, predicate, or range ending before a table alias)
        // must never be parsed as standalone scripts by either Layout-ON or Layout-OFF AST passes.
        var effectiveAstFormatter = astFormatter;
        var rangeStatus = StatementRangeStatus.Complete;
        var rangeParseErrorLine = 1;
        string? rangeParseErrorMessage = null;
        BigQueryRangeCut? bigQueryCut = null;
        if (isRange && astFormatter is TsqlFormatter)
        {
            rangeStatus = TsqlFormatter.CheckCompleteStatementRange(
                rangeSlice.FullMaskedSql ?? args.Sql,
                rangeSlice.FullMaskedSql is not null ? rangeSlice.MaskedStartOffset : rangeSlice.StartOffset,
                rangeSlice.FullMaskedSql is not null ? rangeSlice.MaskedEndOffset : rangeSlice.EndOffset,
                QuotedIdentifierState.On,
                cancellationToken,
                out rangeParseErrorLine,
                out rangeParseErrorMessage);
            if (rangeStatus != StatementRangeStatus.Complete)
                effectiveAstFormatter = null;
        }
        else if (isRange && astFormatter is BigQueryFormatter)
        {
            rangeStatus = BigQueryFormatter.CheckCompleteStatementRange(
                rangeSlice.FullMaskedSql ?? args.Sql,
                rangeSlice.FullMaskedSql is not null ? rangeSlice.MaskedStartOffset : rangeSlice.StartOffset,
                rangeSlice.FullMaskedSql is not null ? rangeSlice.MaskedEndOffset : rangeSlice.EndOffset,
                cancellationToken,
                out rangeParseErrorLine,
                out rangeParseErrorMessage,
                out bigQueryCut);
        }
        var isCompleteStatementRange = rangeStatus == StatementRangeStatus.Complete;
        var astPassRequested = classes.Layout
            || (classes.Normalize && (
                (options.ColAliasAs != "preserve" && options.ColAliasStyle != "equalsLeft" && inactiveDisabledRules?.Contains("colAliasAs") != true)
                || (options.TableAliasAs != "preserve" && inactiveDisabledRules?.Contains("tableAliasAs") != true)))
            || (classes.Rewrite && options.QualifyColumns == "qualify" && inactiveDisabledRules?.Contains("qualifyColumns") != true);

        // A BigQuery range that starts or ends inside a statement the formatter cannot parse: that statement is kept as
        // written (or the format aborts) under its own line and error, not the fragment's, and the complete statements
        // inside the range format as a range of their own. casingOnly keeps casing the whole range instead.
        if (splitCutRange && bigQueryCut is not null && rangeStatus == StatementRangeStatus.ParseError && behavior.ParseFailurePolicy != "casingOnly")
            return FormatAroundCutStatements(args, dialectString, dialect, cancellationToken, catalog, rangeSlice, bigQueryCut, behavior, options, inactiveRules, astPassRequested);

        var documentDefaultLineEnding = ResolveLineEnding(args.Sql, behavior.LineEndings);

        // A range that ends before code on its line (`--x` / `; SELECT 3` with the range ending at the `;`): when the
        // range's layout ends in a line comment, one it moved past that end, the code after the range would join the comment.
        // It moves onto a line of its own at its line's indent; every pass assembles the document this way. The space that
        // separated the range from that code (`; ` before `SELECT 3`) would now end the comment's line, so it goes.
        var suffixCodeOnRangeEndLine = isRange && RestOfLineHasText(suffix) && !EndsInsideLineComment(targetSlice, dialect, cancellationToken);
        var sliceTrailingSpace = targetSlice.Length - targetSlice.TrimEnd(' ', '\t').Length;
        bool MovesCodeAfterRange(string formattedSlice) => suffixCodeOnRangeEndLine && EndsInsideLineComment(formattedSlice, dialect, cancellationToken);
        // The range's layout as the assembled document holds it, which the second pass reads back.
        string RangeInDocument(string formattedSlice)
        {
            if (!MovesCodeAfterRange(formattedSlice)) return formattedSlice;
            if (behavior.TrimTrailingWhitespace) return formattedSlice.TrimEnd(' ', '\t');
            return sliceTrailingSpace > 0 && formattedSlice.EndsWith(targetSlice[^sliceTrailingSpace..], StringComparison.Ordinal)
                ? formattedSlice[..^sliceTrailingSpace]
                : formattedSlice;
        }
        string AssembleRange(string formattedSlice)
        {
            if (!MovesCodeAfterRange(formattedSlice))
                return string.Concat(prefix, formattedSlice, suffix);
            var endLineStart = prefix.Length + targetSlice.Length;
            while (endLineStart > 0 && args.Sql[endLineStart - 1] is not ('\n' or '\r')) endLineStart--;
            var endLineIndent = endLineStart;
            while (endLineIndent < args.Sql.Length && args.Sql[endLineIndent] is ' ' or '\t') endLineIndent++;
            return string.Concat(prefix, RangeInDocument(formattedSlice), documentDefaultLineEnding, args.Sql[endLineStart..endLineIndent], suffix.TrimStart(' ', '\t'));
        }

        SinglePassOutput FirstPass(ISqlDialectFormatter? formatter) => RunSinglePass(
            targetSlice,
            dialect,
            options,
            classes,
            behavior,
            formatter,
            inactiveDisabledRules,
            baseIndent,
            isRange,
            existingLine1IndentLen,
            allowTrimEndOfSlice,
            preserveLeadingSliceNewlines,
            preserveTrailingSliceNewlines,
            rangeSlice.Boundary,
            args.EditorIndentSize,
            args.EditorInsertSpaces,
            args.EditorRulerColumn,
            catalog,
            cancellationToken,
            documentLineEnding: documentDefaultLineEnding,
            isCompleteStatementRange: isCompleteStatementRange);
        var run = FirstPass(effectiveAstFormatter);
        // A BigQuery selection inside a statement formats through the AST when it parses on its own (a subquery, a clause
        // body). One that does not (`a, b, c` of a SELECT list) is valid SQL cut mid-statement, not a statement the
        // formatter failed on: no parseError span. The complete statements it holds format as a range of their own and the
        // cut part stays as written; with none, it gets the token pass, as in T-SQL. Either way with the partial-range conflict.
        if (rangeStatus == StatementRangeStatus.Partial
            && effectiveAstFormatter is BigQueryFormatter
            && (run.HadParseErrors || run.SkippedSpans.Any(s => s.Kind == "parseError")))
        {
            if (splitCutRange && bigQueryCut is { HasInner: true })
                return FormatAroundCutStatements(args, dialectString, dialect, cancellationToken, catalog, rangeSlice, bigQueryCut, behavior, options, inactiveRules, astPassRequested);
            effectiveAstFormatter = null;
            run = FirstPass(null);
        }

        if (isRange && rangeStatus != StatementRangeStatus.Complete)
        {
            if (rangeStatus == StatementRangeStatus.ParseError && !run.SkippedSpans.Any(s => s.Kind == "parseError"))
            {
                // The range check reads the whole masked document, where a sentinel takes one line for an original that
                // may span several (a fmt: off region): its line, and the one its reason names, move onto the document's.
                var fullMaskLines = rangeSlice.FullMaskedSql is { } fullMasked && rangeSlice.FullMaskEntries is { } fullEntries
                    ? MaskedLineMap.Build(fullMasked, fullEntries)
                    : null;
                var errLine = Math.Max(1, rangeParseErrorLine);
                var errReason = rangeParseErrorMessage ?? "Syntax error prevents formatting this range.";
                if (fullMaskLines is not null)
                {
                    errLine = fullMaskLines.ToSliceStartLine(errLine);
                    errReason = PlaceParseErrorLocation(errReason, fullMaskLines, lineOffset: 0);
                }
                run = run with
                {
                    SkippedSpans =
                    [
                        .. run.SkippedSpans,
                        new FormatSqlSkippedSpan("parseError", errLine, errLine, errReason)
                    ]
                };
            }
            else if (rangeStatus == StatementRangeStatus.Partial && astPassRequested)
            {
                run = run with
                {
                    Conflicts =
                    [
                        .. run.Conflicts,
                        new FormatSqlConflict("partialStatementRange", "Selection does not cover complete statements.")
                    ]
                };
            }
        }

        var mergedInactiveRules = MergeInactiveRules(inactiveRules, run.ExtraInactiveRules);

        if (run.Aborted)
        {
            return BuildAbortedResult(dialectString, args.Sql, options, behavior, mergedInactiveRules, run, args.EditorRulerColumn);
        }

        var candidateFull = isRange ? AssembleRange(run.FormattedSlice) : run.FormattedSlice;

        // Enforce 1,000,000-character script limit on output too so formatted SQL always remains re-formattable
        // via language.formatSql without triggering INVALID_PARAMS.
        if (candidateFull.Length > MaxScriptCharacters)
        {
            var oversizedRun = run with { Aborted = true, AbortReason = $"Formatted SQL ({candidateFull.Length:N0} characters) exceeds maximum output length of {MaxScriptCharacters:N0} characters." };
            return BuildAbortedResult(dialectString, args.Sql, options, behavior, mergedInactiveRules, oversizedRun, args.EditorRulerColumn);
        }

        // Verification & 2nd-pass idempotence check — ALWAYS verify the reassembled full document against the original document!
        SqlVerificationResult VerifyRun(SinglePassOutput candidateRun, string fullText, bool usePerStatementVerify)
        {
            var verifySentinels = isRange || candidateRun.ProtectedSpans.Count > 0 || effectiveAstFormatter is not null
                || (dialect == SqlFormatDialect.BigQuery && candidateRun.DeclaredEdits.Count > 0);
            return SqlFormatVerifier.Verify(
                args.Sql,
                fullText,
                dialect,
                classes,
                protectedSpans: isRange ? null : candidateRun.ProtectedSpans,
                declaredEdits: candidateRun.DeclaredEdits,
                formatAgain: firstFull =>
                {
                    // Deterministic fast path: built-in formatters are pure functions, so when pass 1 output is
                    // byte-identical to input, re-running on the exact same text is guaranteed to return the exact
                    // same output (skip custom test mocks so stateful 2nd-pass harness tests always execute pass 2).
                    if (string.Equals(args.Sql, firstFull, StringComparison.Ordinal)
                        && effectiveAstFormatter is null or TsqlFormatter or BigQueryFormatter)
                    {
                        return new SecondPassOutcome(firstFull, Aborted: false);
                    }

                    if (!isRange)
                    {
                        var second = RunSinglePass(
                            firstFull,
                            dialect,
                            options,
                            classes,
                            behavior,
                            effectiveAstFormatter,
                            inactiveDisabledRules,
                            baseIndent: "",
                            isRange: false,
                            existingLine1IndentLen: 0,
                            allowTrimEndOfSlice: true,
                            preserveLeadingSliceNewlines: false,
                            preserveTrailingSliceNewlines: false,
                            RangeBoundaryContext.FullDocument,
                            args.EditorIndentSize,
                            args.EditorInsertSpaces,
                            args.EditorRulerColumn,
                            catalog,
                            cancellationToken,
                            verifyPerStatement: usePerStatementVerify,
                            documentLineEnding: ResolveLineEnding(firstFull, behavior.LineEndings));
                        var introducedParseErrors = !candidateRun.HadParseErrors && second.HadParseErrors;
                        return new SecondPassOutcome(second.FormattedSlice, second.Aborted || introducedParseErrors, introducedParseErrors);
                    }

                    var secondSliceInput = firstFull.Substring(prefix.Length, RangeInDocument(candidateRun.FormattedSlice).Length);
                    var secondRange = RunSinglePass(
                        secondSliceInput,
                        dialect,
                        options,
                        classes,
                        behavior,
                        effectiveAstFormatter,
                        inactiveDisabledRules,
                        baseIndent,
                        isRange: true,
                        existingLine1IndentLen,
                        allowTrimEndOfSlice,
                        preserveLeadingSliceNewlines,
                        preserveTrailingSliceNewlines,
                        rangeSlice.Boundary,
                        args.EditorIndentSize,
                        args.EditorInsertSpaces,
                        args.EditorRulerColumn,
                        catalog,
                        cancellationToken,
                        verifyPerStatement: usePerStatementVerify,
                        documentLineEnding: documentDefaultLineEnding,
                        isCompleteStatementRange: isCompleteStatementRange);
                    var secondFull = AssembleRange(secondRange.FormattedSlice);
                    var introducedRangeParseErrors = !candidateRun.HadParseErrors && secondRange.HadParseErrors;
                    return new SecondPassOutcome(secondFull, secondRange.Aborted || introducedRangeParseErrors, introducedRangeParseErrors);
                },
                cancellationToken,
                verifySentinelProtectedSpans: verifySentinels);
        }

        SqlVerificationResult verification;
        if (behavior.VerifyFormattingOutput)
        {
            verification = VerifyRun(run, candidateFull, usePerStatementVerify: false);

            // Per-statement fallback recovery: if whole-document verification caught a token mismatch or idempotence
            // failure inside one statement, re-run with per-statement verification so only the offending statement
            // falls back to token-preserving formatting instead of aborting the whole script!
            if (!verification.Verified && classes.Layout && effectiveAstFormatter is TsqlFormatter or BigQueryFormatter)
            {
                var recoveredRun = RunSinglePass(
                    targetSlice,
                    dialect,
                    options,
                    classes,
                    behavior,
                    effectiveAstFormatter,
                    inactiveDisabledRules,
                    baseIndent,
                    isRange,
                    existingLine1IndentLen,
                    allowTrimEndOfSlice,
                    preserveLeadingSliceNewlines,
                    preserveTrailingSliceNewlines,
                    rangeSlice.Boundary,
                    args.EditorIndentSize,
                    args.EditorInsertSpaces,
                    args.EditorRulerColumn,
                    catalog,
                    cancellationToken,
                    verifyPerStatement: true,
                    documentLineEnding: documentDefaultLineEnding,
                    isCompleteStatementRange: isCompleteStatementRange);

                if (!recoveredRun.Aborted)
                {
                    var recoveredFull = isRange ? AssembleRange(recoveredRun.FormattedSlice) : recoveredRun.FormattedSlice;
                    if (recoveredFull.Length <= MaxScriptCharacters)
                    {
                        var recoveredVerification = VerifyRun(recoveredRun, recoveredFull, usePerStatementVerify: true);
                        if (recoveredVerification.Verified)
                        {
                            run = recoveredRun;
                            mergedInactiveRules = MergeInactiveRules(inactiveRules, run.ExtraInactiveRules);
                            candidateFull = recoveredFull;
                            verification = recoveredVerification;
                        }
                    }
                }
            }
        }
        else
        {
            // Verification was explicitly disabled; never claim verified/idempotent without running the verifier.
            verification = new SqlVerificationResult(
                Verified: false,
                Idempotent: false,
                AbortReason: null,
                ChangedTokensByClass: new FormatSqlClassCounts(0, run.CasingEditsCount, run.DeclaredEdits.Count(e => e.ChangeClass == "normalize"), run.DeclaredEdits.Count(e => e.ChangeClass == "rewrite")));
        }

        if (behavior.VerifyFormattingOutput && !verification.Verified)
        {
            var abortReport = BuildReport(
                verified: false,
                idempotent: verification.Idempotent,
                changed: false,
                wouldChange: false,
                lintOnly: behavior.LintOnlyMode,
                aborted: true,
                abortReason: verification.AbortReason ?? "Formatting verification failed.",
                linesOverWidth: SqlFormatCore.CountLinesOverWidth(args.Sql, options.EffectiveMaxLineWidth(args.EditorRulerColumn), options.TabWidth),
                counts: verification.ChangedTokensByClass,
                mergedInactiveRules,
                run);

            return new FormatSqlResult(
                dialectString,
                FormattedSql: args.Sql,
                Changed: false,
                WouldChange: false,
                Aborted: true,
                AbortReason: abortReport.AbortReason,
                Report: abortReport);
        }

        var wouldChange = !string.Equals(args.Sql, candidateFull, StringComparison.Ordinal);
        var emittedSql = behavior.LintOnlyMode ? args.Sql : candidateFull;
        var changed = !string.Equals(args.Sql, emittedSql, StringComparison.Ordinal);
        var overWidth = SqlFormatCore.CountLinesOverWidth(candidateFull, options.EffectiveMaxLineWidth(args.EditorRulerColumn), options.TabWidth);

        var finalReport = BuildReport(
            verified: verification.Verified,
            idempotent: verification.Idempotent,
            changed: changed,
            wouldChange: wouldChange,
            lintOnly: behavior.LintOnlyMode,
            aborted: false,
            abortReason: null,
            linesOverWidth: overWidth,
            counts: verification.ChangedTokensByClass,
            mergedInactiveRules,
            run);

        return new FormatSqlResult(
            dialectString,
            FormattedSql: emittedSql,
            Changed: changed,
            WouldChange: wouldChange,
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
        int SentinelsMasked,
        bool HadParseErrors = false,
        IReadOnlyList<FormatSqlInactiveRule>? ExtraInactiveRules = null);

    private static SinglePassOutput RunSinglePass(
        string slice,
        SqlFormatDialect dialect,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        FormatBehaviorOptions behavior,
        ISqlDialectFormatter? astFormatter,
        IReadOnlySet<string>? inactiveDisabledRules,
        string baseIndent,
        bool isRange,
        int existingLine1IndentLen,
        bool allowTrimEndOfSlice,
        bool preserveLeadingSliceNewlines,
        bool preserveTrailingSliceNewlines,
        RangeBoundaryContext boundary,
        int? editorIndentSize,
        bool? editorInsertSpaces,
        int? editorRulerColumn,
        SqlFormatCatalogMetadata? catalog,
        CancellationToken cancellationToken,
        bool verifyPerStatement = false,
        string? documentLineEnding = null,
        bool isCompleteStatementRange = true)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var mask = SqlFormatSentinels.Mask(slice, dialect, cancellationToken, boundary.StartsAfterCode, boundary.SliceStartsAtLineStart);
        var effectiveDisabledRules = MergeDisabledRules(MergeDisabledRules(mask.DisabledRules, boundary.InheritedDisabledRules), inactiveDisabledRules);
        var conflicts = new List<FormatSqlConflict>();
        var skippedSpans = OffsetSkippedSpans(mask.SkippedSpans, boundary.LineOffset);
        var maskLines = MaskedLineMap.Build(mask);
        var ambiguous = new List<string>();
        var declaredEdits = new List<DeclaredTokenEdit>();
        var extraInactive = new List<FormatSqlInactiveRule>();
        var casingCount = 0;

        var whereAnchorActiveForDialect = !effectiveDisabledRules.Contains("whereAnchor")
            && (options.WhereAnchor == "1=1"
                || (dialect == SqlFormatDialect.BigQuery && options.WhereAnchor == "TRUE"));
        var havingAnchorActiveForDialect = !effectiveDisabledRules.Contains("havingAnchor")
            && (options.HavingAnchor == "1=1"
                || (dialect == SqlFormatDialect.BigQuery && options.HavingAnchor == "TRUE"));
        if (classes.Rewrite && (whereAnchorActiveForDialect || havingAnchorActiveForDialect) && classes.Layout && options.BoolPos == "after")
        {
            conflicts.Add(new FormatSqlConflict(
                whereAnchorActiveForDialect ? "whereAnchor" : "havingAnchor",
                "Anchor keeps leading AND on anchored clauses even when boolPos is 'after'."));
        }

        string formattedMasked;
        var hadParseErrors = false;
        // Layout OFF and the casing-only fallback keep every line break, so a span's formatted lines are its source lines.
        var linesPreserved = !classes.Layout;
        // Line breaks put before the dialect formatter's output (a range's preserved leading newlines).
        var linesBeforeOutput = 0;
        var forcedLineEnding = behavior.LineEndings switch
        {
            "lf" => "\n",
            "crlf" => "\r\n",
            _ => (string?)null
        };
        var defaultLineEnding = forcedLineEnding ?? documentLineEnding ?? ResolveLineEnding(slice, behavior.LineEndings);

        if (astFormatter is not null && (classes.Layout || astFormatter.SupportsLayoutOff))
        {
            string trailingSliceIndent = "";
            var trailingSliceLineBreaks = isRange && classes.Layout ? CountTrailingLineBreaks(slice, out trailingSliceIndent) : 0;
            var trailingSliceHorizontalWs = isRange && classes.Layout && trailingSliceLineBreaks == 0 && !allowTrimEndOfSlice
                ? ExtractTrailingHorizontalWhitespace(slice)
                : "";
            var startsAtStatementBoundary = !isRange
                || !boundary.StartsAfterCode
                || boundary.LeadingPrevSig is { Kind: SqlTokenKind.Punctuation, Text: ";" };
            var reachesDocumentEnd = !isRange
                || (boundary.TrailingNextSig is null && !boundary.SuffixHasProtectedSpan);
            var endsAtClauseOrStatementBoundary = !isRange
                || (!boundary.SuffixHasProtectedSpan && IsClauseOrStatementBoundaryToken(boundary.TrailingNextSig, dialect));

            var printConfig = new DocPrintConfig(
                MaxLineWidth: options.EffectiveMaxLineWidth(editorRulerColumn),
                UseTabs: options.EffectiveUseTabs(editorInsertSpaces),
                IndentSize: options.EffectiveIndentSize(editorIndentSize),
                TabWidth: options.TabWidth,
                ContinuationIndentSize: options.EffectiveContinuationIndent(editorIndentSize),
                MaxAlignmentPadding: options.MaxAlignmentPadding,
                AlignOutlierPolicy: options.AlignOutlierPolicy,
                MaxBlankLines: options.MaxBlankLines,
                LineEnding: defaultLineEnding,
                TrimTrailingWhitespace: behavior.TrimTrailingWhitespace,
                InsertFinalNewline: !isRange && behavior.InsertFinalNewline,
                BaseIndent: isRange ? baseIndent : "",
                AllowEofLineComment: allowTrimEndOfSlice,
                IsRange: isRange,
                RangeStartsAtStatementBoundary: startsAtStatementBoundary,
                RangeReachesDocumentEnd: reachesDocumentEnd,
                RangeEndsAtClauseOrStatementBoundary: endsAtClauseOrStatementBoundary,
                MaxOutputCharacters: MaxOutputCharacters,
                DocumentHasTemplateSentinels: boundary.DocumentHasTemplateSentinels,
                IsCompleteStatementRange: isCompleteStatementRange,
                TrailCommentGap: options.TrailCommentGap);

            HashSet<string>? sqlCmdIncludeSentinels = null;
            if (astFormatter is TsqlFormatter && mask.Entries.Count > 0)
            {
                foreach (var entry in mask.Entries)
                {
                    if (entry.Kind == "CMD" && IsSqlCmdIncludeDirective(entry.OriginalText))
                    {
                        sqlCmdIncludeSentinels ??= new HashSet<string>(StringComparer.Ordinal);
                        sqlCmdIncludeSentinels.Add(entry.Token);
                    }
                }
            }

            var suppressFinalSemi = isRange && boundary.TrailingNextSig is { Kind: SqlTokenKind.Punctuation, Text: ";" };
            var initialCatalogInvalidatedByUse = catalog is not null
                && !string.IsNullOrEmpty(boundary.InitialUseDatabase)
                && !string.Equals(boundary.InitialUseDatabase, catalog.DatabaseName, StringComparison.OrdinalIgnoreCase);
            DialectFormatOutput astResult;
            try
            {
                astResult = astFormatter switch
                {
                    TsqlFormatter tsqlFmt => tsqlFmt.Format(
                        mask.MaskedSql,
                        mask.Prefix,
                        options,
                        classes,
                        behavior,
                        effectiveDisabledRules,
                        printConfig,
                        cancellationToken,
                        catalog,
                        boundary.InitialQuotedIdentifiers,
                        sqlCmdIncludeSentinels,
                        suppressFinalSemi,
                        initialCatalogInvalidatedByUse,
                        verifyPerStatement),
                    BigQueryFormatter bqFmt => bqFmt.Format(
                        mask.MaskedSql,
                        mask.Prefix,
                        options,
                        classes,
                        behavior,
                        effectiveDisabledRules,
                        printConfig,
                        cancellationToken,
                        catalog,
                        mask,
                        verifyPerStatement),
                    _ => astFormatter.Format(
                        mask.MaskedSql,
                        mask.Prefix,
                        options,
                        classes,
                        behavior,
                        effectiveDisabledRules,
                        printConfig,
                        cancellationToken,
                        catalog)
                };
            }
            catch (SqlFormatOutputLimitException ex)
            {
                return new SinglePassOutput(
                    slice,
                    Aborted: true,
                    AbortReason: ex.Message,
                    declaredEdits,
                    0,
                    conflicts,
                    skippedSpans,
                    ambiguous,
                    mask.DirectivesSeen,
                    mask.ProfileOverrideDirective,
                    mask.ProtectedSpans,
                    mask.Entries.Count,
                    HadParseErrors: false,
                    ExtraInactiveRules: extraInactive);
            }

            hadParseErrors = astResult.HadParseErrors || astResult.SkippedSpans.Any(s => s.Kind == "parseError");

            if (astResult.Aborted)
            {
                return new SinglePassOutput(
                    slice,
                    Aborted: true,
                    AbortReason: astResult.AbortReason ?? "Formatting aborted.",
                    declaredEdits,
                    0,
                    conflicts,
                    skippedSpans,
                    ambiguous,
                    mask.DirectivesSeen,
                    mask.ProfileOverrideDirective,
                    mask.ProtectedSpans,
                    mask.Entries.Count,
                    HadParseErrors: hadParseErrors,
                    ExtraInactiveRules: extraInactive);
            }

            if (astResult.HadParseErrors && behavior.ParseFailurePolicy == "abort")
            {
                conflicts.AddRange(astResult.Conflicts);
                if (astResult.InactiveRules is { Count: > 0 })
                    extraInactive.AddRange(astResult.InactiveRules);
                skippedSpans.AddRange(MapMaskedSkippedSpans(astResult.SkippedSpans, maskLines, boundary.LineOffset));
                ambiguous.AddRange(astResult.AmbiguousColumns);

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
                    mask.Entries.Count,
                    HadParseErrors: true,
                    ExtraInactiveRules: extraInactive);
            }

            if (astResult.HadParseErrors && behavior.ParseFailurePolicy == "casingOnly")
            {
                linesPreserved = true;
                // Discard AST-pass conflicts, ambiguousColumns, inactiveRules, and non-parseError
                // skipped spans (e.g. commentFallback from earlier valid batches) since the entire
                // AST pass output is replaced by the casing-only fallback.
                conflicts.Clear();
                foreach (var span in astResult.SkippedSpans)
                {
                    if (span.Kind == "parseError")
                    {
                        skippedSpans.Add(MapMaskedSkippedSpan(span, maskLines, boundary.LineOffset));
                    }
                }
                if (!skippedSpans.Any(s => s.Kind == "parseError"))
                {
                    var startLine = boundary.LineOffset + 1;
                    var endLine = Math.Max(startLine, boundary.SliceEndLine > 0 ? boundary.SliceEndLine : startLine + CountNewlines(slice));
                    skippedSpans.Add(new FormatSqlSkippedSpan(
                        "parseError",
                        startLine,
                        endLine,
                        astResult.ParseErrorMessage ?? "SQL parse error; fell back to casing-only formatting."));
                }

                var fallbackClasses = classes with { Layout = false, Rewrite = false };
                extraInactive.AddRange(SqlFormatOptionsParser.ComputeInactiveRules(
                    options,
                    fallbackClasses,
                    hasDialectAstFormatter: true,
                    hasMetadata: catalog is not null,
                    isCaseSensitiveOrBinary: catalog?.IsCaseSensitiveOrBinary ?? false,
                    hasDefaultSchema: catalog is not null && !string.IsNullOrEmpty(catalog.DefaultSchema)));

                var fallback = ApplyProtectedTokenPass(
                    mask.MaskedSql,
                    mask.Prefix,
                    dialect,
                    options,
                    fallbackClasses,
                    effectiveDisabledRules,
                    applyLineHygiene: false,
                    forcedLineEnding: null,
                    defaultLineEnding: defaultLineEnding,
                    trimTrailing: false,
                    allowTrimEndOfSlice: allowTrimEndOfSlice,
                    insertFinalNewline: false,
                    boundary,
                    cancellationToken);
                formattedMasked = fallback.Text;
                declaredEdits.AddRange(fallback.DeclaredEdits);
                casingCount = fallback.CasingChanges;
            }
            else
            {
                conflicts.AddRange(astResult.Conflicts);
                if (astResult.InactiveRules is { Count: > 0 })
                    extraInactive.AddRange(astResult.InactiveRules);
                skippedSpans.AddRange(MapMaskedSkippedSpans(astResult.SkippedSpans, maskLines, boundary.LineOffset));
                ambiguous.AddRange(astResult.AmbiguousColumns);

                formattedMasked = astResult.FormattedSql;
                // Layout OFF keeps every line break in place, so the range's boundary line breaks are already there: added
                // again, a casing-only range ending on the indentation before the next statement broke its line, and aborted.
                // A range that starts at the start of a line, below code, keeps the blank lines it starts on (as many as
                // maxBlankLines keeps, counting those above it, and below it too when the range holds only blank lines) rather
                // than the layout dropping them as a document's leading blank lines.
                var blankOnlySlice = isRange && classes.Layout && string.IsNullOrWhiteSpace(slice);
                // A range that starts within the spaces of a line holding nothing else counts that line among its blank lines.
                var capsLeadingBlankLines = isRange && boundary.SliceStartsAtLineStart && boundary.BlankLinesBefore >= 0
                    && (!preserveLeadingSliceNewlines || StartsWithBlankLine(slice));
                // The spaces before a range that starts within a blank line stay outside it: the line break that ends them does too.
                var leadingNl = !classes.Layout ? ""
                    : capsLeadingBlankLines
                        ? LimitLineBreaks(
                            ExtractBoundaryNewlines(slice, leading: true, forcedLineEnding, acrossBlankLines: true),
                            Math.Max(boundary.StartsWithinBlankLine ? 1 : 0,
                                options.MaxBlankLines - boundary.BlankLinesBefore - (blankOnlySlice ? boundary.BlankLinesAfter : 0)))
                    : preserveLeadingSliceNewlines ? ExtractBoundaryNewlines(slice, leading: true, forcedLineEnding)
                    : "";
                var trailingNl = classes.Layout && preserveTrailingSliceNewlines ? ExtractBoundaryNewlines(slice, leading: false, forcedLineEnding) : "";
                // A range of only blank lines becomes just the line breaks it keeps, then the part of the next line's indent it
                // holds (none at the end of the document). One that starts after code on its line keeps at least the break that
                // ends that line, and counts the blank lines below it.
                var blankOnlyBreaks = blankOnlySlice && !boundary.SliceStartsAtLineStart ? CountLineBreaks(slice) : 0;
                if (blankOnlySlice && (capsLeadingBlankLines || blankOnlyBreaks > 0))
                {
                    if (!capsLeadingBlankLines)
                        leadingNl = string.Concat(Enumerable.Repeat(defaultLineEnding,
                            Math.Min(blankOnlyBreaks, Math.Max(1, options.MaxBlankLines + 1 - boundary.BlankLinesAfter))));
                    var blankOnlyIndent = boundary.EndsAtDocumentEnd ? "" : slice[(slice.LastIndexOfAny(['\r', '\n']) + 1)..];
                    formattedMasked = leadingNl + blankOnlyIndent;
                    linesBeforeOutput = CountLineBreaks(leadingNl);
                    leadingNl = "";
                }

                // When range starts partially or completely past line 1's leading indent, strip only the
                // portion already present in `prefix` so line 1 gets exact `baseIndent` total (unless a
                // preserved leading newline moves formatted content onto a new line).
                if (classes.Layout && isRange && leadingNl.Length == 0 && existingLine1IndentLen > 0 && baseIndent.Length >= existingLine1IndentLen)
                {
                    var alreadyEmitted = baseIndent[..existingLine1IndentLen];
                    if (formattedMasked.StartsWith(alreadyEmitted, StringComparison.Ordinal))
                    {
                        formattedMasked = formattedMasked[existingLine1IndentLen..];
                    }
                }
                if (leadingNl.Length > 0 && !formattedMasked.StartsWith('\n') && !formattedMasked.StartsWith('\r'))
                {
                    formattedMasked = leadingNl + formattedMasked;
                    linesBeforeOutput = CountLineBreaks(leadingNl);
                }
                // A range that starts after code on its line, on the space before its first token (`UNION ALL| SELECT b`):
                // the layout starts at that token, which would glue it to the code before the range. The space stays.
                else if (isRange && classes.Layout && !boundary.SliceStartsAtLineStart && leadingNl.Length == 0
                    && slice.Length > 0 && slice[0] is ' ' or '\t'
                    && formattedMasked.Length > 0 && formattedMasked[0] is not (' ' or '\t' or '\n' or '\r'))
                {
                    var leadingWs = 0;
                    while (leadingWs < slice.Length && slice[leadingWs] is ' ' or '\t') leadingWs++;
                    formattedMasked = slice[..leadingWs] + formattedMasked;
                }
                // Preserve whole-line (or partial-indent trailing-line) range trailing newline(s) so selecting
                // lines (2,1)-(3,1) or (2,1)-(3,3) keeps its line break (and any partial line-3 indent) and
                // never merges line 3 onto the end of line 2 (or into a trailing `-- note` comment!).
                // The blank lines kept count those right below the range toward maxBlankLines.
                if (trailingSliceLineBreaks > 0 && !blankOnlySlice && !formattedMasked.EndsWith('\n') && !formattedMasked.EndsWith('\r'))
                {
                    var keepBreaks = Math.Min(trailingSliceLineBreaks, Math.Max(1, options.MaxBlankLines + 1 - boundary.BlankLinesAfter));
                    var nlBuilder = new StringBuilder(formattedMasked.Length + keepBreaks * defaultLineEnding.Length + trailingSliceIndent.Length);
                    nlBuilder.Append(formattedMasked);
                    for (var b = 0; b < keepBreaks; b++) nlBuilder.Append(defaultLineEnding);
                    if (trailingSliceIndent.Length > 0) nlBuilder.Append(trailingSliceIndent);
                    formattedMasked = nlBuilder.ToString();
                }
                else if (trailingNl.Length > 0 && !blankOnlySlice && !formattedMasked.EndsWith('\n') && !formattedMasked.EndsWith('\r'))
                {
                    formattedMasked += trailingNl;
                }
                if (astFormatter is TsqlFormatter or BigQueryFormatter
                    && isRange && classes.Layout && trailingSliceLineBreaks == 0 && !allowTrimEndOfSlice
                    && trailingSliceHorizontalWs.Length > 0
                    && (formattedMasked.Length == 0 || formattedMasked[^1] is not ('\n' or '\r' or ' ' or '\t')))
                {
                    formattedMasked += trailingSliceHorizontalWs;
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
                effectiveDisabledRules,
                applyLineHygiene: classes.Layout,
                forcedLineEnding: forcedLineEnding,
                defaultLineEnding: defaultLineEnding,
                trimTrailing: behavior.TrimTrailingWhitespace,
                allowTrimEndOfSlice: allowTrimEndOfSlice,
                insertFinalNewline: !isRange && behavior.InsertFinalNewline,
                boundary,
                cancellationToken);
            formattedMasked = tokenPass.Text;
            declaredEdits.AddRange(tokenPass.DeclaredEdits);
            casingCount = tokenPass.CasingChanges;

            // T-SQL Layout-OFF targeted AST in-place pass: applies `colAliasAs`, `tableAliasAs`, and `qualifyColumns`
            // directly on original token offsets without modifying any whitespace, indentation, linebreaks, or `semicolonWith`.
            if (astFormatter is TsqlFormatter tsqlFmt && !classes.Layout)
            {
                var needsInPlaceTsqlAst =
                    (classes.Normalize && (
                        (options.ColAliasAs != "preserve" && options.ColAliasStyle != "equalsLeft" && !effectiveDisabledRules.Contains("colAliasAs"))
                        || (options.TableAliasAs != "preserve" && !effectiveDisabledRules.Contains("tableAliasAs"))))
                    || (classes.Rewrite && options.QualifyColumns == "qualify" && !effectiveDisabledRules.Contains("qualifyColumns"));
                if (needsInPlaceTsqlAst)
                {
                    var initialCatalogInvalidatedByUse = catalog is not null
                        && !string.IsNullOrEmpty(boundary.InitialUseDatabase)
                        && !string.Equals(boundary.InitialUseDatabase, catalog.DatabaseName, StringComparison.OrdinalIgnoreCase);
                    var inPlaceAst = tsqlFmt.ApplyInPlaceAstEdits(
                        formattedMasked,
                        mask.Prefix,
                        options,
                        classes,
                        behavior,
                        effectiveDisabledRules,
                        catalog,
                        boundary.InitialQuotedIdentifiers,
                        initialCatalogInvalidatedByUse,
                        cancellationToken);
                    hadParseErrors = hadParseErrors || inPlaceAst.HadParseErrors || inPlaceAst.SkippedSpans.Any(s => s.Kind == "parseError");
                    if (inPlaceAst.Aborted)
                    {
                        return new SinglePassOutput(
                            slice,
                            Aborted: true,
                            AbortReason: inPlaceAst.AbortReason ?? "Formatting aborted.",
                            declaredEdits,
                            0,
                            conflicts,
                            skippedSpans,
                            ambiguous,
                            mask.DirectivesSeen,
                            mask.ProfileOverrideDirective,
                            mask.ProtectedSpans,
                            mask.Entries.Count,
                            HadParseErrors: hadParseErrors,
                            ExtraInactiveRules: extraInactive);
                    }
                    if (inPlaceAst.HadParseErrors && behavior.ParseFailurePolicy == "casingOnly")
                    {
                        conflicts.Clear();
                        foreach (var span in inPlaceAst.SkippedSpans)
                        {
                            if (span.Kind == "parseError")
                            {
                                skippedSpans.Add(MapMaskedSkippedSpan(span, maskLines, boundary.LineOffset));
                            }
                        }
                        if (!skippedSpans.Any(s => s.Kind == "parseError"))
                        {
                            var startLine = boundary.LineOffset + 1;
                            var endLine = Math.Max(startLine, boundary.SliceEndLine > 0 ? boundary.SliceEndLine : startLine + CountNewlines(slice));
                            skippedSpans.Add(new FormatSqlSkippedSpan(
                                "parseError",
                                startLine,
                                endLine,
                                inPlaceAst.ParseErrorMessage ?? "SQL parse error; fell back to casing-only formatting."));
                        }

                        // Roll back normalize/rewrite token edits so Layout-OFF `casingOnly` matches Layout-ON cleanly.
                        declaredEdits.Clear();
                        var fallbackClasses = classes with { Layout = false, Normalize = false, Rewrite = false };
                        var fallbackPass = ApplyProtectedTokenPass(
                            mask.MaskedSql,
                            mask.Prefix,
                            dialect,
                            options,
                            fallbackClasses,
                            effectiveDisabledRules,
                            applyLineHygiene: false,
                            forcedLineEnding: null,
                            defaultLineEnding: defaultLineEnding,
                            trimTrailing: false,
                            allowTrimEndOfSlice: allowTrimEndOfSlice,
                            insertFinalNewline: false,
                            boundary,
                            cancellationToken);
                        formattedMasked = fallbackPass.Text;
                        declaredEdits.AddRange(fallbackPass.DeclaredEdits);
                        casingCount = fallbackPass.CasingChanges;
                    }
                    else
                    {
                        conflicts.AddRange(inPlaceAst.Conflicts);
                        if (inPlaceAst.InactiveRules is { Count: > 0 })
                            extraInactive.AddRange(inPlaceAst.InactiveRules);
                        skippedSpans.AddRange(MapMaskedSkippedSpans(inPlaceAst.SkippedSpans, maskLines, boundary.LineOffset));
                        ambiguous.AddRange(inPlaceAst.AmbiguousColumns);
                        declaredEdits.AddRange(inPlaceAst.DeclaredEdits);
                        formattedMasked = inPlaceAst.FormattedSql;
                    }
                }
            }
        }

        ResolveFormattedSpanLines(skippedSpans, formattedMasked, mask, linesBeforeOutput, boundary.LineOffset, linesPreserved);
        for (var i = 0; i < skippedSpans.Count; i++)
            skippedSpans[i] = skippedSpans[i] with { Reason = PlaceParseErrorLocation(skippedSpans[i].Reason, maskLines, boundary.LineOffset) };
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
                mask.Entries.Count,
                HadParseErrors: hadParseErrors,
                ExtraInactiveRules: extraInactive);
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
            mask.Entries.Count,
            HadParseErrors: hadParseErrors,
            ExtraInactiveRules: extraInactive);
    }

    private static IReadOnlyList<FormatSqlInactiveRule> MergeInactiveRules(
        IReadOnlyList<FormatSqlInactiveRule> baseRules,
        IReadOnlyList<FormatSqlInactiveRule>? extraRules)
    {
        if (extraRules is null || extraRules.Count == 0) return baseRules;
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var merged = new List<FormatSqlInactiveRule>(baseRules.Count + extraRules.Count);
        for (var i = 0; i < baseRules.Count; i++)
        {
            if (seen.Add(baseRules[i].Rule)) merged.Add(baseRules[i]);
        }
        for (var i = 0; i < extraRules.Count; i++)
        {
            if (seen.Add(extraRules[i].Rule)) merged.Add(extraRules[i]);
        }
        return CapList(merged, MaxInactiveRules);
    }

    // H1: Strictly RESERVED BigQuery clause/statement keywords that can NEVER be implicit column aliases
    // (excludes non-reserved keywords like OFFSET, UPDATE, RETURN, DELETE, INSERT, BEGIN, DROP, ALTER, etc.).
    private static readonly HashSet<string> BigQueryReservedBoundaryKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "FROM", "WHERE", "GROUP", "HAVING", "WINDOW", "QUALIFY", "ORDER", "LIMIT", "FETCH",
        "UNION", "INTERSECT", "EXCEPT", "INTO", "END", "ELSE", "WHEN",
        "SELECT", "WITH", "SET", "MERGE", "CREATE", "IF", "FOR"
    };

    private static readonly HashSet<string> TsqlBoundaryKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "FROM", "WHERE", "GROUP", "HAVING", "WINDOW", "ORDER", "OFFSET", "FETCH",
        "UNION", "INTERSECT", "EXCEPT", "INTO", "END", "ELSE", "WHEN",
        "SELECT", "WITH", "SET", "MERGE", "CREATE", "IF", "GO"
    };

    private static bool IsClauseOrStatementBoundaryToken(SqlFormatToken? nextSig, SqlFormatDialect dialect)
    {
        if (nextSig is not { } tok) return true;
        if (tok.Kind == SqlTokenKind.Punctuation && tok.Text is ";" or ")") return true;
        if (tok.Kind == SqlTokenKind.Operator && tok.Text == "|>") return true;
        if (tok.Kind != SqlTokenKind.Word) return false;
        return dialect == SqlFormatDialect.BigQuery
            ? BigQueryReservedBoundaryKeywords.Contains(tok.Text)
            : TsqlBoundaryKeywords.Contains(tok.Text);
    }

    private static IReadOnlySet<string> MergeDisabledRules(IReadOnlySet<string> sliceRules, IReadOnlySet<string>? inheritedRules)
    {
        if (inheritedRules is null || inheritedRules.Count == 0) return sliceRules;
        if (sliceRules.Count == 0) return inheritedRules;
        var merged = new HashSet<string>(sliceRules, StringComparer.OrdinalIgnoreCase);
        merged.UnionWith(inheritedRules);
        return merged;
    }

    /// <summary>
    /// Formats a BigQuery range that starts or ends inside a statement by formatting only the complete statements inside it
    /// (a range of their own); the rest of the range stays as written. A statement the formatter cannot parse there is
    /// reported under its own lines and error, as a whole-document format would, or aborts the format under
    /// <c>parseFailurePolicy: abort</c>; code of a valid statement there adds the partial-range conflict.
    /// </summary>
    private FormatSqlResult FormatAroundCutStatements(
        FormatSqlArgs args,
        string dialectString,
        SqlFormatDialect dialect,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? catalog,
        RangeSlice rangeSlice,
        BigQueryRangeCut cut,
        FormatBehaviorOptions behavior,
        SqlFormatResolvedOptions options,
        IReadOnlyList<FormatSqlInactiveRule> inactiveRules,
        bool astPassRequested)
    {
        // The check read the whole masked document, where a sentinel takes one line for an original of several.
        var fullMaskLines = rangeSlice.FullMaskedSql is { } fullMasked && rangeSlice.FullMaskEntries is { } fullEntries
            ? MaskedLineMap.Build(fullMasked, fullEntries)
            : null;
        var kept = new List<(FormatSqlSkippedSpan Span, bool AfterInner)>(cut.UnparsedOutside.Count);
        foreach (var statement in cut.UnparsedOutside)
        {
            var startLine = fullMaskLines?.ToSliceStartLine(statement.StartLine) ?? statement.StartLine;
            var endLine = Math.Max(startLine, fullMaskLines?.ToSliceEndLine(statement.EndLine) ?? statement.EndLine);
            kept.Add((new FormatSqlSkippedSpan("parseError", startLine, endLine, TruncateSurrogateSafe(statement.Reason, MaxReasonChars)), cut.HasInner && statement.Start >= cut.InnerEnd));
        }
        IReadOnlyList<FormatSqlConflict> cutConflicts = cut.CutsParsedStatement && astPassRequested
            ? [new FormatSqlConflict("partialStatementRange", "Selection does not cover complete statements.")]
            : [];
        var linesOverWidth = SqlFormatCore.CountLinesOverWidth(args.Sql, options.EffectiveMaxLineWidth(args.EditorRulerColumn), options.TabWidth);

        if (kept.Count > 0 && behavior.ParseFailurePolicy == "abort")
        {
            var abortReason = CapOptionalReason(kept[0].Span.Reason);
            var abortReport = new FormatSqlReport(
                Verified: false,
                Idempotent: true,
                Changed: false,
                WouldChange: false,
                LintOnly: behavior.LintOnlyMode,
                Aborted: true,
                AbortReason: abortReason,
                LinesOverWidth: linesOverWidth,
                ChangedTokensByClass: new FormatSqlClassCounts(0, 0, 0, 0),
                InactiveRules: inactiveRules,
                Conflicts: cutConflicts,
                SkippedSpans: CapSkippedSpans([.. kept.Select(k => k.Span)], MaxSkippedSpans),
                AmbiguousColumns: [],
                DirectivesSeen: [],
                ProfileOverrideDirective: null,
                SentinelsMasked: 0);
            return new FormatSqlResult(dialectString, args.Sql, Changed: false, WouldChange: false, Aborted: true, AbortReason: abortReason, abortReport);
        }

        if (!cut.HasInner)
        {
            // Nothing in the range formats: every span keeps its lines.
            var identity = SqlFormatVerifier.Verify(args.Sql, args.Sql, dialect, SqlFormatOptionsParser.ParseEnabledClasses(args.EnabledClasses), cancellationToken: cancellationToken);
            var keptReport = new FormatSqlReport(
                Verified: identity.Verified,
                Idempotent: true,
                Changed: false,
                WouldChange: false,
                LintOnly: behavior.LintOnlyMode,
                Aborted: false,
                AbortReason: null,
                LinesOverWidth: linesOverWidth,
                ChangedTokensByClass: identity.ChangedTokensByClass,
                InactiveRules: inactiveRules,
                Conflicts: cutConflicts,
                SkippedSpans: CapSkippedSpans([.. kept.Select(k => k.Span with { FormattedStartLine = k.Span.StartLine, FormattedEndLine = k.Span.EndLine })], MaxSkippedSpans),
                AmbiguousColumns: [],
                DirectivesSeen: [],
                ProfileOverrideDirective: null,
                SentinelsMasked: 0);
            return new FormatSqlResult(dialectString, args.Sql, Changed: false, WouldChange: false, Aborted: false, AbortReason: null, keptReport);
        }

        var entries = rangeSlice.FullMaskEntries;
        var innerStart = MapMaskedToOriginalOffset(cut.InnerStart, entries);
        var innerEnd = MapMaskedToOriginalOffset(cut.InnerEnd, entries);
        var (startLine1, startColumn) = OffsetToLineColumn(args.Sql, innerStart);
        var (endLine1, endColumn) = OffsetToLineColumn(args.Sql, innerEnd);
        var inner = FormatCoreInner(
            args with { Range = new FormatSqlRange(startLine1, startColumn, endLine1, endColumn) },
            dialectString,
            dialect,
            cancellationToken,
            catalog,
            splitCutRange: false,
            applyEdits: true);

        // Only the inner range changed: lines after it move by its change in line count.
        var shift = inner.Aborted ? 0 : CountLineBreaks(inner.FormattedSql) - CountLineBreaks(args.Sql);
        var spans = inner.Report.SkippedSpans
            .Concat(kept.Select(k => k.Span with
            {
                FormattedStartLine = k.Span.StartLine + (k.AfterInner ? shift : 0),
                FormattedEndLine = k.Span.EndLine + (k.AfterInner ? shift : 0)
            }))
            .OrderBy(s => s.StartLine)
            .ToList();
        var lintOnly = behavior.LintOnlyMode && !inner.Aborted;
        var report = inner.Report with
        {
            Changed = !lintOnly && inner.Report.Changed,
            LintOnly = behavior.LintOnlyMode,
            Conflicts = CapConflicts([.. inner.Report.Conflicts, .. cutConflicts], MaxConflicts),
            SkippedSpans = CapSkippedSpans(spans, MaxSkippedSpans)
        };
        return inner with
        {
            FormattedSql = lintOnly ? args.Sql : inner.FormattedSql,
            Changed = !lintOnly && inner.Changed,
            Report = report
        };
    }

    private static int MapMaskedToOriginalOffset(int maskedOffset, IReadOnlyList<SentinelEntry>? entries)
    {
        if (entries is null) return maskedOffset;
        var delta = 0;
        foreach (var e in entries)
        {
            var maskedStart = e.OriginalStart + delta;
            if (maskedOffset <= maskedStart) break;
            // Statement boundaries never fall inside a sentinel; were one to, it would take the sentinel whole.
            if (maskedOffset < maskedStart + e.Token.Length) return e.OriginalStart;
            delta += e.Token.Length - (e.OriginalEnd - e.OriginalStart);
        }
        return maskedOffset - delta;
    }

    private static (int Line, int Column) OffsetToLineColumn(string sql, int offset)
    {
        var line = OffsetToLine(sql, offset);
        var lineStart = offset;
        while (lineStart > 0 && sql[lineStart - 1] is not ('\n' or '\r')) lineStart--;
        return (line, offset - lineStart + 1);
    }

    /// <summary>
    /// Sets each span's lines in the formatted text. Layout OFF and the casing-only fallback keep every line break, so they
    /// are the span's source lines. Otherwise a dialect formatter reports where its printer put a statement it kept as
    /// written (<see cref="FormatSqlSkippedSpan.OutputStartLine"/>, lines of its own output): searching the output for the
    /// statement's text instead can land on an earlier statement with the same text. Those lines move down by the line
    /// breaks put before that output, then past sentinels that hide lines in it. A span with neither keeps no formatted lines.
    /// </summary>
    private static void ResolveFormattedSpanLines(
        List<FormatSqlSkippedSpan> spans,
        string formattedMasked,
        SentinelMaskResult mask,
        int linesBeforeOutput,
        int lineOffset,
        bool linesPreserved)
    {
        MaskedLineMap? outputLines = null;
        for (var i = 0; i < spans.Count; i++)
        {
            var span = spans[i] with { OutputAnchorId = 0, OutputStartLine = null, OutputEndLine = null };
            if (linesPreserved)
            {
                span = span with { FormattedStartLine = span.StartLine, FormattedEndLine = span.EndLine };
            }
            else if (spans[i] is { OutputStartLine: { } start, OutputEndLine: { } end })
            {
                outputLines ??= MaskedLineMap.Build(formattedMasked, mask.Entries);
                span = span with
                {
                    FormattedStartLine = outputLines.ToSliceStartLine(start + linesBeforeOutput) + lineOffset,
                    FormattedEndLine = outputLines.ToSliceEndLine(Math.Max(start, end) + linesBeforeOutput) + lineOffset
                };
            }
            spans[i] = span;
        }
    }

    private static readonly Regex ParseErrorLocation = new(@"^Line (\d{1,9}), column (\d{1,9}): ", RegexOptions.CultureInvariant);

    /// <summary>
    /// A T-SQL parse error's reason starts <c>Line N, column M: </c>, N counted in the masked slice, where a sentinel takes
    /// one line for an original of several. N is moved onto the document's lines, those of the span's
    /// <see cref="FormatSqlSkippedSpan.StartLine"/>: the statement is kept as written, so the editor moves N with the span
    /// when it moves the span onto the formatted text's lines.
    /// </summary>
    private static string PlaceParseErrorLocation(string reason, MaskedLineMap maskLines, int lineOffset)
    {
        var match = ParseErrorLocation.Match(reason);
        if (!match.Success || match.Length == reason.Length) return reason;
        var line = int.Parse(match.Groups[1].ValueSpan, CultureInfo.InvariantCulture);
        var documentLine = maskLines.ToSliceStartLine(line) + lineOffset;
        return documentLine == line
            ? reason
            : TruncateSurrogateSafe($"Line {documentLine.ToString(CultureInfo.InvariantCulture)}, column {match.Groups[2].Value}: {reason[match.Length..]}", MaxReasonChars);
    }

    private static bool RestOfLineHasText(string text)
    {
        foreach (var c in text)
        {
            if (c is '\n' or '\r') return false;
            if (c is not (' ' or '\t')) return true;
        }
        return false;
    }

    /// <summary>Whether text ends inside a line comment: text put after it on the same line would be read as comment.</summary>
    private static bool EndsInsideLineComment(string text, SqlFormatDialect dialect, CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(text, dialect, cancellationToken);
        for (var i = tokens.Count - 1; i >= 0; i--)
        {
            if (tokens[i].Kind == SqlTokenKind.Whitespace) continue;
            return tokens[i].Kind == SqlTokenKind.LineComment;
        }
        return false;
    }

    private static int CountLineBreaks(string text)
    {
        var count = 0;
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] == '\n' || (text[i] == '\r' && (i + 1 >= text.Length || text[i + 1] != '\n'))) count++;
        }
        return count;
    }

    private static IEnumerable<FormatSqlSkippedSpan> MapMaskedSkippedSpans(IReadOnlyList<FormatSqlSkippedSpan> spans, MaskedLineMap maskLines, int lineOffset)
    {
        foreach (var span in spans)
            yield return MapMaskedSkippedSpan(span, maskLines, lineOffset);
    }

    // Dialect formatters see the masked text, where each sentinel takes one line for an original that may span several
    // (a fmt: off region, a multi-line template); their spans are moved back onto the slice's lines, then the document's.
    private static FormatSqlSkippedSpan MapMaskedSkippedSpan(FormatSqlSkippedSpan span, MaskedLineMap maskLines, int lineOffset) =>
        span with
        {
            StartLine = maskLines.ToSliceStartLine(span.StartLine) + lineOffset,
            EndLine = maskLines.ToSliceEndLine(span.EndLine) + lineOffset
        };

    private static List<FormatSqlSkippedSpan> OffsetSkippedSpans(IReadOnlyList<FormatSqlSkippedSpan> spans, int lineOffset)
    {
        var result = new List<FormatSqlSkippedSpan>(spans.Count);
        if (lineOffset == 0)
        {
            result.AddRange(spans);
            return result;
        }
        for (var i = 0; i < spans.Count; i++)
        {
            var span = spans[i];
            result.Add(span with { StartLine = span.StartLine + lineOffset, EndLine = span.EndLine + lineOffset });
        }
        return result;
    }

    private static FormatSqlReport BuildReport(
        bool verified,
        bool idempotent,
        bool changed,
        bool wouldChange,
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
            WouldChange: wouldChange,
            LintOnly: lintOnly,
            Aborted: aborted,
            AbortReason: CapOptionalReason(abortReason),
            LinesOverWidth: linesOverWidth,
            ChangedTokensByClass: counts,
            InactiveRules: CapList(inactiveRules, MaxInactiveRules),
            Conflicts: CapConflicts(run.Conflicts, MaxConflicts),
            SkippedSpans: CapSkippedSpans(run.SkippedSpans, MaxSkippedSpans),
            AmbiguousColumns: CapAmbiguousColumns(run.AmbiguousColumns, MaxAmbiguousColumns),
            DirectivesSeen: CapList(run.DirectivesSeen, MaxDirectivesSeen),
            ProfileOverrideDirective: run.ProfileOverrideDirective,
            SentinelsMasked: run.SentinelsMasked);

    internal static string TruncateSurrogateSafe(string text, int maxChars)
    {
        if (string.IsNullOrEmpty(text) || text.Length <= maxChars) return text;
        if (maxChars <= 1) return maxChars == 1 ? "…" : string.Empty;
        var cut = maxChars - 1;
        if (cut > 0 && char.IsHighSurrogate(text[cut - 1]))
            cut--;
        return string.Concat(text.AsSpan(0, cut), "…");
    }

    internal static string SanitizeScriptDomErrorMessage(string? rawMessage)
    {
        if (string.IsNullOrWhiteSpace(rawMessage))
            return "SQL syntax error.";

        // Normalize embedded newlines/tabs to spaces so reasons stay single-line and readable.
        var normalized = NormalizeWhitespaceSingleLine(rawMessage);

        // Strip raw user string literals / oversized offending tokens echoed by ScriptDom
        // (e.g. "Unclosed quotation mark after the character string 'xaaa...'." or "Incorrect syntax near ''xaaa...'.").
        const string charStringMarker = "character string '";
        var charStrIdx = normalized.IndexOf(charStringMarker, StringComparison.OrdinalIgnoreCase);
        if (charStrIdx >= 0)
        {
            var payloadStart = charStrIdx + charStringMarker.Length - 1;
            var endsWithPeriod = normalized.EndsWith('.');
            normalized = string.Concat(
                normalized.AsSpan(0, payloadStart),
                "<literal>",
                endsWithPeriod ? "." : string.Empty);
        }
        else
        {
            const string nearMarker = "near '";
            var nearIdx = normalized.IndexOf(nearMarker, StringComparison.OrdinalIgnoreCase);
            if (nearIdx >= 0)
            {
                var quoteStart = nearIdx + nearMarker.Length - 1;
                var lastQuote = normalized.LastIndexOf('\'');
                var payloadLen = lastQuote > quoteStart ? lastQuote - quoteStart - 1 : normalized.Length - quoteStart - 1;
                var firstPayloadChar = quoteStart + 1 < normalized.Length ? normalized[quoteStart + 1] : '\0';
                var looksLikeLiteral = firstPayloadChar is '\'' or '"' or '['
                    || (quoteStart + 2 < normalized.Length && firstPayloadChar is 'N' or 'n' && normalized[quoteStart + 2] == '\'');
                if (payloadLen > 32 || looksLikeLiteral || lastQuote <= quoteStart)
                {
                    var tail = lastQuote > quoteStart && lastQuote + 1 < normalized.Length
                        ? normalized.AsSpan(lastQuote + 1)
                        : (normalized.EndsWith('.') ? ".".AsSpan() : ReadOnlySpan<char>.Empty);
                    normalized = string.Concat(normalized.AsSpan(0, quoteStart), "<literal>", tail);
                }
            }
        }

        return TruncateSurrogateSafe(normalized, MaxReasonChars);
    }

    private static string NormalizeWhitespaceSingleLine(string text)
    {
        var needsNorm = false;
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] is '\r' or '\n' or '\t')
            {
                needsNorm = true;
                break;
            }
        }
        if (!needsNorm) return text.Trim();

        var sb = new StringBuilder(Math.Min(text.Length, MaxReasonChars + 64));
        var prevSpace = false;
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            if (c is '\r' or '\n' or '\t' or ' ')
            {
                if (!prevSpace && sb.Length > 0)
                {
                    sb.Append(' ');
                    prevSpace = true;
                }
            }
            else
            {
                sb.Append(c);
                prevSpace = false;
            }
        }
        while (sb.Length > 0 && sb[^1] == ' ') sb.Length--;
        return sb.ToString();
    }

    private static string? CapOptionalReason(string? reason)
    {
        if (reason is null) return null;
        return reason.Length <= MaxReasonChars ? reason : TruncateSurrogateSafe(reason, MaxReasonChars);
    }

    private static IReadOnlyList<FormatSqlSkippedSpan> CapSkippedSpans(IReadOnlyList<FormatSqlSkippedSpan> spans, int max)
    {
        var count = Math.Min(spans.Count, max);
        var needsCopy = spans.Count > max;
        if (!needsCopy)
        {
            for (var i = 0; i < count; i++)
            {
                var r = spans[i].Reason;
                if (string.IsNullOrEmpty(r) || r.Length > MaxReasonChars)
                {
                    needsCopy = true;
                    break;
                }
            }
        }
        if (!needsCopy) return spans;

        var result = new FormatSqlSkippedSpan[count];
        for (var i = 0; i < count; i++)
        {
            var s = spans[i];
            var reason = string.IsNullOrEmpty(s.Reason)
                ? "Formatting skipped."
                : TruncateSurrogateSafe(s.Reason, MaxReasonChars);
            result[i] = ReferenceEquals(reason, s.Reason) ? s : s with { Reason = reason };
        }
        return result;
    }

    private static IReadOnlyList<FormatSqlConflict> CapConflicts(IReadOnlyList<FormatSqlConflict> items, int max)
    {
        var count = Math.Min(items.Count, max);
        var needsCopy = items.Count > max;
        if (!needsCopy)
        {
            for (var i = 0; i < count; i++)
            {
                var m = items[i].Message;
                if (string.IsNullOrEmpty(m) || m.Length > MaxReasonChars)
                {
                    needsCopy = true;
                    break;
                }
            }
        }
        if (!needsCopy) return items;

        var result = new FormatSqlConflict[count];
        for (var i = 0; i < count; i++)
        {
            var c = items[i];
            var msg = string.IsNullOrEmpty(c.Message)
                ? "Formatting rule conflict."
                : TruncateSurrogateSafe(c.Message, MaxReasonChars);
            result[i] = ReferenceEquals(msg, c.Message) ? c : c with { Message = msg };
        }
        return result;
    }

    private static IReadOnlyList<string> CapAmbiguousColumns(IReadOnlyList<string> items, int max)
    {
        var count = Math.Min(items.Count, max);
        var needsCopy = items.Count > max;
        if (!needsCopy)
        {
            for (var i = 0; i < count; i++)
            {
                if (items[i].Length > MaxAmbiguousColumnChars)
                {
                    needsCopy = true;
                    break;
                }
            }
        }
        if (!needsCopy) return items;

        var result = new string[count];
        for (var i = 0; i < count; i++)
            result[i] = TruncateSurrogateSafe(items[i], MaxAmbiguousColumnChars);
        return result;
    }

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
            wouldChange: false,
            lintOnly: behavior.LintOnlyMode,
            aborted: true,
            abortReason: run.AbortReason ?? "Formatting aborted.",
            linesOverWidth: SqlFormatCore.CountLinesOverWidth(originalSql, options.EffectiveMaxLineWidth(editorRulerColumn), options.TabWidth),
            counts: new FormatSqlClassCounts(0, 0, 0, 0),
            inactiveRules,
            run);

        return new FormatSqlResult(dialectString, originalSql, Changed: false, WouldChange: false, Aborted: true, AbortReason: report.AbortReason, report);
    }

    private static int CountNewlines(string text)
    {
        var n = 0;
        for (var i = 0; i < text.Length; i++)
            if (text[i] == '\n') n++;
        return n;
    }

    private static IReadOnlyList<T> CapList<T>(IReadOnlyList<T> items, int max) =>
        items.Count <= max ? items : items.Take(max).ToArray();

    /// <summary>The first <paramref name="max"/> line breaks of <paramref name="lineBreaks"/> (a run of <c>\n</c>, <c>\r\n</c> or <c>\r</c>).</summary>
    /// <summary>Whether <paramref name="text"/> starts with spaces and tabs up to a line break.</summary>
    private static bool StartsWithBlankLine(string text)
    {
        var i = 0;
        while (i < text.Length && text[i] is ' ' or '\t') i++;
        return i < text.Length && text[i] is '\r' or '\n';
    }

    private static string LimitLineBreaks(string lineBreaks, int max)
    {
        if (max <= 0) return "";
        var count = 0;
        for (var i = 0; i < lineBreaks.Length; i++)
        {
            if (count == max) return lineBreaks[..i];
            if (lineBreaks[i] == '\r' && i + 1 < lineBreaks.Length && lineBreaks[i + 1] == '\n') i++;
            count++;
        }
        return lineBreaks;
    }

    /// <summary>
    /// The line breaks at the start or end of <paramref name="text"/>; with <paramref name="acrossBlankLines"/>, at its start,
    /// also those after lines that hold only spaces and tabs (which are dropped).
    /// </summary>
    private static string ExtractBoundaryNewlines(string text, bool leading, string? forcedLineEnding, bool acrossBlankLines = false)
    {
        string raw;
        if (leading)
        {
            var i = 0;
            while (i < text.Length && text[i] is ' ' or '\t') i++;
            var nlStart = i;
            while (i < text.Length && text[i] is '\r' or '\n') i++;
            raw = i > nlStart ? text[nlStart..i] : "";
            if (acrossBlankLines && raw.Length > 0)
            {
                var breaks = new StringBuilder(raw);
                while (true)
                {
                    var j = i;
                    while (j < text.Length && text[j] is ' ' or '\t') j++;
                    var runStart = j;
                    while (j < text.Length && text[j] is '\r' or '\n') j++;
                    if (j == runStart) break;
                    breaks.Append(text, runStart, j - runStart);
                    i = j;
                }
                raw = breaks.ToString();
            }
        }
        else
        {
            var end = text.Length;
            while (end > 0 && text[end - 1] is ' ' or '\t') end--;
            var nlEnd = end;
            while (end > 0 && text[end - 1] is '\r' or '\n') end--;
            raw = nlEnd > end ? text[end..nlEnd] : "";
        }
        if (raw.Length == 0 || forcedLineEnding is null) return raw;
        return raw.Replace("\r\n", "\n", StringComparison.Ordinal).Replace("\r", "\n", StringComparison.Ordinal)
            .Replace("\n", forcedLineEnding, StringComparison.Ordinal);
    }

    // ── Protected-Tokenizer In-Place Casing & Token-Level Normalize Pass ──

    /// <summary>
    /// Strictly reserved T-SQL keywords safe for layout-off token-level casing.
    /// Excludes non-reserved/contextual T-SQL words (<c>LIMIT</c>, <c>QUALIFY</c>, <c>UNNEST</c>,
    /// <c>MATCHED</c>, <c>TRY</c>, <c>CATCH</c>, <c>THROW</c>, <c>TOP</c>, <c>USING</c>,
    /// <c>row</c>, <c>key</c>, <c>offset</c>, <c>date</c>, <c>string</c>, <c>window</c>, <c>partition</c>).
    /// </summary>
    private static readonly HashSet<string> TsqlReservedKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "SELECT", "FROM", "WHERE", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "ON",
        "GROUP", "BY", "HAVING", "ORDER", "ASC", "DESC", "FETCH",
        "UNION", "ALL", "INTERSECT", "EXCEPT", "DISTINCT", "INTO", "VALUES", "INSERT", "UPDATE", "SET",
        "DELETE", "MERGE", "WHEN", "THEN", "ELSE", "END", "CASE", "AND", "OR", "NOT",
        "IN", "EXISTS", "BETWEEN", "LIKE", "IS", "WITH", "OVER",
        "CREATE", "ALTER", "DROP", "TABLE", "VIEW", "INDEX", "PROCEDURE", "PROC", "FUNCTION",
        "DECLARE", "BEGIN", "COMMIT", "ROLLBACK", "TRANSACTION", "TRAN",
        "IF", "WHILE", "RETURN", "EXEC", "EXECUTE", "GRANT", "REVOKE", "DENY", "TRUNCATE"
    };

    /// <summary>
    /// Strictly reserved GoogleSQL (BigQuery) keywords safe for layout-off token-level casing.
    /// Excludes non-reserved BigQuery words (<c>INDEX</c>, <c>VIEW</c>, <c>TABLE</c>, <c>FUNCTION</c>,
    /// <c>PROCEDURE</c>, <c>TOP</c>, <c>MATCHED</c>, <c>TRY</c>, <c>CATCH</c>, <c>THROW</c>,
    /// <c>VALUES</c>, <c>INSERT</c>, <c>UPDATE</c>, <c>DELETE</c>, <c>ALTER</c>, <c>DROP</c>, etc.).
    /// </summary>
    private static readonly HashSet<string> BigQueryReservedKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "SELECT", "FROM", "WHERE", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "ON",
        "GROUP", "BY", "HAVING", "ORDER", "ASC", "DESC", "LIMIT", "FETCH",
        "UNION", "ALL", "INTERSECT", "EXCEPT", "DISTINCT", "INTO", "SET",
        "MERGE", "USING", "WHEN", "THEN", "ELSE", "END", "CASE", "AND", "OR", "NOT",
        "IN", "EXISTS", "BETWEEN", "LIKE", "IS", "WITH", "OVER",
        "CREATE", "IF", "QUALIFY", "UNNEST"
    };

    private static readonly HashSet<string> StatementStartKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "WITH", "CREATE", "ALTER", "DROP", "DECLARE",
        "SET", "IF", "WHILE", "BEGIN", "END", "EXEC", "EXECUTE", "RETURN", "THROW", "COMMIT", "ROLLBACK", "GO"
    };

    private static readonly HashSet<string> ExecExitKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "WITH", "CREATE", "ALTER", "DROP", "DECLARE",
        "SET", "IF", "ELSE", "WHILE", "BEGIN", "END", "EXEC", "EXECUTE", "RETURN", "THROW", "COMMIT",
        "ROLLBACK", "GO", "PRINT", "RAISERROR", "WAITFOR", "USE", "BREAK", "CONTINUE", "GOTO",
        "GRANT", "REVOKE", "DENY", "TRUNCATE", "OPEN", "FETCH", "CLOSE", "DEALLOCATE",
        "DBCC", "BACKUP", "RESTORE", "CHECKPOINT", "SAVE", "KILL", "SHUTDOWN", "RECONFIGURE", "BULK",
        "RECEIVE", "REVERT", "SEND", "ENABLE", "DISABLE", "SETUSER", "READTEXT", "WRITETEXT", "UPDATETEXT",
        "FROM", "WHERE", "HAVING", "GROUP", "ORDER", "UNION", "INTERSECT", "EXCEPT", "WHEN", "THEN"
    };

    private static readonly HashSet<string> ExecNonProcStartKeywords = new(ExecExitKeywords, StringComparer.OrdinalIgnoreCase)
    {
        "AS", "ON", "TO"
    };

    private static readonly HashSet<string> ExecDisallowedPrevKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "GRANT", "REVOKE", "DENY", "WITH"
    };

    private static readonly HashSet<string> DdlBodyStartKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "SELECT", "WITH", "BEGIN", "RETURN", "DECLARE", "SET", "IF", "WHILE",
        "EXEC", "EXECUTE", "INSERT", "UPDATE", "DELETE", "MERGE"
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

    private static readonly HashSet<string> TsqlStandaloneLiterals = new(StringComparer.OrdinalIgnoreCase)
    {
        "NULL"
    };

    private static readonly HashSet<string> BigQueryStandaloneLiterals = new(StringComparer.OrdinalIgnoreCase)
    {
        "NULL", "TRUE", "FALSE"
    };

    private sealed record ProtectedPassOutput(string Text, List<DeclaredTokenEdit> DeclaredEdits, int CasingChanges);

    private readonly record struct ParenFrame(bool IsCastCall, bool IsConvertCall, bool IsCreateTable);

    private static ProtectedPassOutput ApplyProtectedTokenPass(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatDialect dialect,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        IReadOnlySet<string> disabledRules,
        bool applyLineHygiene,
        string? forcedLineEnding,
        string defaultLineEnding,
        bool trimTrailing,
        bool allowTrimEndOfSlice,
        bool insertFinalNewline,
        RangeBoundaryContext boundary,
        CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(maskedSql, dialect, cancellationToken);
        var declaredEdits = new List<DeclaredTokenEdit>();
        var casingChanges = 0;

        // Collect ALL declared variables across multi-variable `DECLARE @a INT, @b VARCHAR(10) = 'x'` for `varCase: matchDeclaration`,
        // skipping any variable name whose declarations collide case-insensitively (e.g. `@x` and `@X`).
        var declaredVars = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (classes.Casing && options.VarCase == "matchDeclaration" && !disabledRules.Contains("varCase"))
        {
            CollectDeclaredVariables(tokens, declaredVars, cancellationToken);
        }

        var reservedKeywords = dialect == SqlFormatDialect.BigQuery ? BigQueryReservedKeywords : TsqlReservedKeywords;
        var standaloneLiterals = dialect == SqlFormatDialect.BigQuery ? BigQueryStandaloneLiterals : TsqlStandaloneLiterals;
        var sb = new StringBuilder(maskedSql.Length + 32);
        var atLineStart = boundary.SliceStartsAtLineStart;
        var parenStack = new Stack<ParenFrame>(16);
        var inDeclareStatement = false;
        var execState = dialect == SqlFormatDialect.Tsql ? boundary.InitialExecState : ExecArgState.None;
        var atBatchStart = dialect == SqlFormatDialect.Tsql && boundary.StartsAtBatchStart;
        var afterGoCountPending = dialect == SqlFormatDialect.Tsql && boundary.AfterGoCountPending;
        var lastSigIdx = -1;
        var prevSigIdx = -1;
        var prevPrevSigIdx = -1;

        for (var i = 0; i < tokens.Count; i++)
        {
            if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();

            var tok = tokens[i];
            var text = tok.Text;

            if (tok.Kind == SqlTokenKind.Newline)
            {
                sb.Append(applyLineHygiene && forcedLineEnding is not null ? forcedLineEnding : text);
                atLineStart = true;
                continue;
            }
            if (tok.Kind == SqlTokenKind.Whitespace)
            {
                if (applyLineHygiene && trimTrailing)
                {
                    var atLineEnd = (i + 1 < tokens.Count && tokens[i + 1].Kind == SqlTokenKind.Newline)
                        || (i + 1 == tokens.Count && allowTrimEndOfSlice);
                    if (atLineEnd) continue;
                }
                sb.Append(text);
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
                                var candidate = "#" + updated[2..];
                                // Never convert `--legacySQL` / `-- legacySQL` / `--standardSQL` into an active BigQuery dialect directive (and stay idempotent with normCommentSpace).
                                if (!SqlFormatSentinels.IsBigQueryDialectPrefix("#" + updated[2..].TrimStart()))
                                {
                                    updated = candidate;
                                    appliedRules.Add("bqHashComments");
                                }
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

            // Track GO / EXEC statement transitions across every code token (including quoted/temp proc names and string args).
            var isGoSeparator = false;
            var nextSig = -1;
            if (tok.Kind == SqlTokenKind.Word)
            {
                nextSig = NextNonTrivia(tokens, i + 1);
                isGoSeparator = dialect == SqlFormatDialect.Tsql && atLineStart
                    && text.Equals("GO", StringComparison.OrdinalIgnoreCase)
                    && (nextSig >= 0
                        ? (tokens[nextSig].Line > tok.Line || tokens[nextSig].Kind == SqlTokenKind.Number)
                        : (HasNewlineAfter(tokens, i)
                            || boundary.TrailingNextSig is null
                            || boundary.TrailingNextSig.Value.Line > boundary.SliceEndLine
                            || boundary.TrailingNextSig.Value.Kind == SqlTokenKind.Number));
            }

            var prevSigTok = lastSigIdx >= 0 ? (SqlFormatToken?)tokens[lastSigIdx] : boundary.LeadingPrevSig;
            var isNamedExecParam = false;
            if (dialect == SqlFormatDialect.Tsql)
            {
                SqlFormatToken? execNextSigTok = null;
                if (NeedsExecNextSig(execState, tok))
                {
                    var execNextIdx = nextSig >= 0 ? nextSig : NextNonTrivia(tokens, i + 1);
                    execNextSigTok = execNextIdx >= 0 ? tokens[execNextIdx] : boundary.TrailingNextSig;
                }
                isNamedExecParam = AdvanceExecState(
                    execState,
                    tok,
                    prevSigTok,
                    execNextSigTok,
                    parenStack.Count,
                    isGoSeparator,
                    ref atBatchStart,
                    ref afterGoCountPending,
                    out execState);
            }

            if (tok.Kind is SqlTokenKind.StringLiteral or SqlTokenKind.QuotedIdentifier or SqlTokenKind.TempIdentifier)
            {
                sb.Append(text);
                atLineStart = false;
                prevPrevSigIdx = prevSigIdx;
                prevSigIdx = lastSigIdx;
                lastSigIdx = i;
                continue;
            }

            // Maintain O(1) forward paren/statement stack for unambiguous type position checks (no backward scan!).
            if (tok.Kind == SqlTokenKind.Punctuation)
            {
                if (text == "(")
                {
                    var isCast = lastSigIdx >= 0 && tokens[lastSigIdx].Kind == SqlTokenKind.Word && CastFunctionNames.Contains(tokens[lastSigIdx].Text);
                    var isConvert = !isCast && lastSigIdx >= 0 && tokens[lastSigIdx].Kind == SqlTokenKind.Word && ConvertFunctionNames.Contains(tokens[lastSigIdx].Text);
                    var isCreateTable = !isCast && !isConvert && IsCreateTableOpenParen(tokens, i);
                    parenStack.Push(new ParenFrame(isCast, isConvert, isCreateTable));
                }
                else if (text == ")")
                {
                    if (parenStack.Count > 0) parenStack.Pop();
                }
                else if (text == ";" && parenStack.Count == 0)
                {
                    inDeclareStatement = false;
                }
            }

            // Operator Normalize (`inequalityOp`)
            if (tok.Kind == SqlTokenKind.Operator && classes.Normalize && !disabledRules.Contains("inequalityOp"))
            {
                if (options.InequalityOp == "<>" && text == "!=")
                {
                    declaredEdits.Add(new DeclaredTokenEdit("normalize", "inequalityOp", "!=", "<>"));
                    sb.Append("<>");
                    atLineStart = false;
                    prevPrevSigIdx = prevSigIdx;
                    prevSigIdx = lastSigIdx;
                    lastSigIdx = i;
                    continue;
                }
                if (options.InequalityOp == "!=" && text == "<>")
                {
                    declaredEdits.Add(new DeclaredTokenEdit("normalize", "inequalityOp", "<>", "!="));
                    sb.Append("!=");
                    atLineStart = false;
                    prevPrevSigIdx = prevSigIdx;
                    prevSigIdx = lastSigIdx;
                    lastSigIdx = i;
                    continue;
                }
            }

            // Track GO / DECLARE statement transitions before emitting (works even when Casing is OFF).
            if (isGoSeparator)
            {
                parenStack.Clear();
                inDeclareStatement = false;
            }
            else if (tok.Kind == SqlTokenKind.Word && parenStack.Count == 0)
            {
                if (text.Equals("DECLARE", StringComparison.OrdinalIgnoreCase))
                    inDeclareStatement = true;
                else if (StatementStartKeywords.Contains(text))
                    inDeclareStatement = false;
            }

            // Casing pass (`enabledClasses.Casing`)
            if (classes.Casing)
            {
                var nextSigTok = nextSig >= 0 ? (SqlFormatToken?)tokens[nextSig] : (tok.Kind == SqlTokenKind.Word ? boundary.TrailingNextSig : null);
                var nextIsParen = nextSigTok is { Kind: SqlTokenKind.Punctuation, Text: "(" };
                var prevIsDot = prevSigTok is { Kind: SqlTokenKind.Punctuation, Text: "." };
                var nextIsDot = nextSigTok is { Kind: SqlTokenKind.Punctuation, Text: "." };
                var prevWord = prevSigTok is { Kind: SqlTokenKind.Word } ? prevSigTok.Value.Text : null;

                var cased = text;

                if (tok.Kind == SqlTokenKind.SystemFunction && dialect == SqlFormatDialect.Tsql && !disabledRules.Contains("sysFnCase"))
                {
                    cased = ApplyCase3(text, options.SysFnCase);
                }
                else if (tok.Kind == SqlTokenKind.Variable && !isNamedExecParam && !disabledRules.Contains("varCase"))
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
                else if (tok.Kind == SqlTokenKind.Word
                    && !prevIsDot
                    && !nextIsDot
                    && !IsInDashedIdentifier(tokens, i, boundary)
                    && !text.StartsWith(sentinelPrefix, StringComparison.Ordinal))
                {
                    var isInsideCast = parenStack.Count > 0 && parenStack.Peek().IsCastCall;
                    var isExplicitAlias = prevWord is not null
                        && prevWord.Equals("AS", StringComparison.OrdinalIgnoreCase)
                        && !isInsideCast
                        && !DdlBodyStartKeywords.Contains(text);

                    if (isExplicitAlias)
                    {
                        // Never alter casing of column/table aliases immediately after `AS` (e.g. `AS Matched`, `AS limit`, `AS date`).
                    }
                    else if (isGoSeparator)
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
                    else if (standaloneLiterals.Contains(text))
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
                    else if (SharedTypes.Contains(text)
                        && IsUnambiguousTypePosition(tokens, lastSigIdx, prevSigIdx, prevPrevSigIdx, parenStack, inDeclareStatement, dialect))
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
                    else if (reservedKeywords.Contains(text))
                    {
                        if (!disabledRules.Contains("kwCase"))
                            cased = ApplyCase4(text, options.KwCase);
                    }
                }

                if (!string.Equals(text, cased, StringComparison.Ordinal))
                    casingChanges++;
                sb.Append(cased);
                atLineStart = false;
                prevPrevSigIdx = prevSigIdx;
                prevSigIdx = lastSigIdx;
                lastSigIdx = i;
                continue;
            }

            sb.Append(text);
            atLineStart = false;
            prevPrevSigIdx = prevSigIdx;
            prevSigIdx = lastSigIdx;
            lastSigIdx = i;
        }

        if (applyLineHygiene && insertFinalNewline && sb.Length > 0 && sb[^1] is not ('\n' or '\r'))
        {
            sb.Append(defaultLineEnding);
        }

        SqlFormatMetrics.AddWork(tokens.Count);
        return new ProtectedPassOutput(sb.ToString(), declaredEdits, casingChanges);
    }

    private static bool IsInDashedIdentifier(
        List<SqlFormatToken> tokens,
        int i,
        RangeBoundaryContext boundary)
    {
        // Immediately preceded by `<word|number>-` (no trivia): e.g. `data-view.ds.t`
        if (i >= 2
            && tokens[i - 1].Kind == SqlTokenKind.Operator && tokens[i - 1].Text == "-"
            && tokens[i - 2].Kind is SqlTokenKind.Word or SqlTokenKind.Number)
            return true;
        if (i == 1
            && tokens[0].Kind == SqlTokenKind.Operator && tokens[0].Text == "-"
            && boundary.LeadingPrevIsWordOrNumber)
            return true;
        if (i == 0 && boundary.LeadingDashAfterIdent)
            return true;

        // Immediately followed by `-<word|number>` (no trivia): e.g. `view-data.ds.t`
        if (i + 2 < tokens.Count
            && tokens[i + 1].Kind == SqlTokenKind.Operator && tokens[i + 1].Text == "-"
            && tokens[i + 2].Kind is SqlTokenKind.Word or SqlTokenKind.Number)
            return true;
        if (i == tokens.Count - 2
            && tokens[i + 1].Kind == SqlTokenKind.Operator && tokens[i + 1].Text == "-"
            && boundary.TrailingNextIsWordOrNumber)
            return true;
        if (i == tokens.Count - 1 && boundary.TrailingDashBeforeIdent)
            return true;

        return false;
    }

    private const int MaxDeclareScanTokens = 512;

    private static void CollectDeclaredVariables(
        List<SqlFormatToken> tokens,
        Dictionary<string, string> declaredVars,
        CancellationToken cancellationToken)
    {
        HashSet<string>? collidingVars = null;
        for (var i = 0; i < tokens.Count; i++)
        {
            if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            if (tokens[i].Kind != SqlTokenKind.Word || !tokens[i].Text.Equals("DECLARE", StringComparison.OrdinalIgnoreCase))
                continue;

            var parenDepth = 0;
            var expectVar = true;
            var scanned = 0;
            var j = NextNonTrivia(tokens, i + 1);
            while (j >= 0 && scanned++ < MaxDeclareScanTokens)
            {
                if ((j & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
                var t = tokens[j];
                if (t.Kind == SqlTokenKind.Punctuation && t.Text == ";") break;
                if (t.Kind == SqlTokenKind.Word && t.Text.Equals("GO", StringComparison.OrdinalIgnoreCase) && IsTokenAtLineStart(tokens, j))
                    break;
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
                    if (declaredVars.TryGetValue(t.Text, out var existing))
                    {
                        if (!string.Equals(existing, t.Text, StringComparison.Ordinal))
                        {
                            collidingVars ??= new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                            collidingVars.Add(t.Text);
                        }
                    }
                    else
                    {
                        declaredVars[t.Text] = t.Text;
                    }
                    expectVar = false;
                }

                j = NextNonTrivia(tokens, j + 1);
            }
        }

        if (collidingVars is not null)
        {
            foreach (var name in collidingVars)
                declaredVars.Remove(name);
        }
    }

    private static bool HasNewlineAfter(List<SqlFormatToken> tokens, int idx)
    {
        for (var k = idx + 1; k < tokens.Count; k++)
        {
            if (tokens[k].Kind == SqlTokenKind.Newline) return true;
            if (tokens[k].Kind == SqlTokenKind.BlockComment && tokens[k].Text.AsSpan().IndexOfAny('\r', '\n') >= 0) return true;
        }
        return false;
    }

    private static bool IsTokenAtLineStart(List<SqlFormatToken> tokens, int idx)
    {
        if (idx <= 0) return true;
        if (tokens[idx - 1].Kind == SqlTokenKind.Newline) return true;
        return tokens[idx - 1].Kind == SqlTokenKind.Whitespace && (idx == 1 || tokens[idx - 2].Kind == SqlTokenKind.Newline);
    }

    /// <summary>
    /// O(1) check returning true ONLY when the current token stands in an unambiguous data-type context:
    /// <c>CAST/TRY_CAST/SAFE_CAST(... AS type)</c>, <c>CONVERT/TRY_CONVERT(type, ...)</c>,
    /// <c>DECLARE @v type</c>, or <c>CREATE/ALTER TABLE</c> column definitions.
    /// Uses the forward <paramref name="parenStack"/> and <paramref name="inDeclareStatement"/> flag with zero backward scanning.
    /// </summary>
    private static bool IsUnambiguousTypePosition(
        List<SqlFormatToken> tokens,
        int prev,
        int beforePrev,
        int beforeBeforePrev,
        Stack<ParenFrame> parenStack,
        bool inDeclareStatement,
        SqlFormatDialect dialect)
    {
        if (prev < 0) return false;
        var prevTok = tokens[prev];

        // 1. Inside CAST / TRY_CAST / SAFE_CAST (... AS <type>)
        if (prevTok.Kind == SqlTokenKind.Word && prevTok.Text.Equals("AS", StringComparison.OrdinalIgnoreCase))
        {
            return parenStack.Count > 0 && parenStack.Peek().IsCastCall;
        }

        // 2. Inside CONVERT / TRY_CONVERT (<type>, ...)
        if (prevTok.Kind == SqlTokenKind.Punctuation && prevTok.Text == "(")
        {
            return parenStack.Count > 0 && parenStack.Peek().IsConvertCall;
        }

        // 3. DECLARE @var <type> (T-SQL) or DECLARE var <type> (BigQuery)
        if (prevTok.Kind == SqlTokenKind.Variable)
        {
            if (beforePrev >= 0 && tokens[beforePrev].Kind == SqlTokenKind.Word
                && tokens[beforePrev].Text.Equals("DECLARE", StringComparison.OrdinalIgnoreCase))
                return true;
            if (beforePrev >= 0 && tokens[beforePrev].Kind == SqlTokenKind.Punctuation && tokens[beforePrev].Text == ",")
            {
                if (inDeclareStatement && parenStack.Count == 0) return true;
            }
        }
        else if (dialect == SqlFormatDialect.BigQuery && prevTok.Kind == SqlTokenKind.Word)
        {
            if (beforePrev >= 0 && tokens[beforePrev].Kind == SqlTokenKind.Word
                && tokens[beforePrev].Text.Equals("DECLARE", StringComparison.OrdinalIgnoreCase))
                return true;
        }

        // 4. CREATE TABLE / ALTER TABLE column definitions: identifier followed by <type> inside CREATE TABLE (...) or ALTER TABLE ... ADD/ALTER COLUMN
        if (prevTok.Kind is SqlTokenKind.Word or SqlTokenKind.QuotedIdentifier)
        {
            if (beforePrev >= 0 && tokens[beforePrev].Kind == SqlTokenKind.Punctuation && tokens[beforePrev].Text is "(" or ",")
            {
                if (parenStack.Count > 0 && parenStack.Peek().IsCreateTable)
                    return true;
            }
            if (beforePrev >= 0 && tokens[beforePrev].Kind == SqlTokenKind.Word
                && tokens[beforePrev].Text.Equals("COLUMN", StringComparison.OrdinalIgnoreCase))
            {
                if (beforeBeforePrev >= 0 && tokens[beforeBeforePrev].Kind == SqlTokenKind.Word
                    && tokens[beforeBeforePrev].Text.Equals("ALTER", StringComparison.OrdinalIgnoreCase))
                    return true;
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

    internal enum ExecArgState
    {
        None,
        AfterExec,
        AfterReturnVar,
        ExpectProcName,
        InProcNameAfterPart,
        InProcNameAfterDot,
        InProcNameAfterSemi,
        ExpectArg,
        AfterParamName,
        InArgValue
    }

    private static bool NeedsExecNextSig(ExecArgState state, SqlFormatToken tok) =>
        (state == ExecArgState.AfterExec && tok.Kind == SqlTokenKind.Variable)
        || (state == ExecArgState.InProcNameAfterPart && tok.Kind == SqlTokenKind.Punctuation && tok.Text == ";")
        || (state is ExecArgState.InProcNameAfterPart or ExecArgState.ExpectArg && tok.Kind == SqlTokenKind.Variable);

    /// <summary>
    /// O(1) T-SQL <c>EXEC</c>/<c>EXECUTE</c> (and batch-first bare procedure call) state transition.
    /// Returns <see langword="true"/> only when <paramref name="tok"/> is a named stored procedure parameter label
    /// (the <c>@Param</c> on the left of <c>@Param = expr</c> after the procedure name), which belongs to the
    /// callee's signature rather than local variable scope and must not be re-cased on case-sensitive servers.
    /// </summary>
    private static bool AdvanceExecState(
        ExecArgState currentState,
        SqlFormatToken tok,
        SqlFormatToken? prevSigTok,
        SqlFormatToken? nextSigTok,
        int parenDepth,
        bool isGoSeparator,
        ref bool atBatchStart,
        ref bool afterGoCountPending,
        out ExecArgState nextState)
    {
        if (isGoSeparator)
        {
            atBatchStart = true;
            afterGoCountPending = true;
            nextState = ExecArgState.None;
            return false;
        }

        if (afterGoCountPending)
        {
            afterGoCountPending = false;
            if (tok.Kind == SqlTokenKind.Number)
            {
                nextState = ExecArgState.None;
                return false;
            }
        }

        var isBatchFirstToken = atBatchStart && parenDepth == 0;
        atBatchStart = false;

        if (parenDepth > 0)
        {
            nextState = currentState;
            return false;
        }

        if (tok.Kind == SqlTokenKind.Punctuation && tok.Text == ";")
        {
            nextState = currentState == ExecArgState.InProcNameAfterPart && nextSigTok is { Kind: SqlTokenKind.Number }
                ? ExecArgState.InProcNameAfterSemi
                : ExecArgState.None;
            return false;
        }

        if (tok.Kind == SqlTokenKind.Word
            && (tok.Text.Equals("EXEC", StringComparison.OrdinalIgnoreCase) || tok.Text.Equals("EXECUTE", StringComparison.OrdinalIgnoreCase))
            && currentState != ExecArgState.InProcNameAfterDot
            && prevSigTok is not { Kind: SqlTokenKind.Punctuation, Text: "." }
            && !(prevSigTok is { Kind: SqlTokenKind.Word } prevW && ExecDisallowedPrevKeywords.Contains(prevW.Text)))
        {
            nextState = ExecArgState.AfterExec;
            return false;
        }

        switch (currentState)
        {
            case ExecArgState.None:
                if (isBatchFirstToken
                    && (tok.Kind is SqlTokenKind.QuotedIdentifier or SqlTokenKind.TempIdentifier
                        || (tok.Kind == SqlTokenKind.Word && !ExecNonProcStartKeywords.Contains(tok.Text))))
                {
                    nextState = ExecArgState.InProcNameAfterPart;
                    return false;
                }
                nextState = ExecArgState.None;
                return false;

            case ExecArgState.AfterExec:
                if (tok.Kind == SqlTokenKind.Variable)
                {
                    nextState = nextSigTok is { Kind: SqlTokenKind.Operator, Text: "=" }
                        ? ExecArgState.AfterReturnVar
                        : ExecArgState.ExpectArg;
                    return false;
                }
                if (tok.Kind is SqlTokenKind.QuotedIdentifier or SqlTokenKind.TempIdentifier)
                {
                    nextState = ExecArgState.InProcNameAfterPart;
                    return false;
                }
                if (tok.Kind == SqlTokenKind.Word && !ExecNonProcStartKeywords.Contains(tok.Text))
                {
                    nextState = ExecArgState.InProcNameAfterPart;
                    return false;
                }
                nextState = ExecArgState.None;
                return false;

            case ExecArgState.AfterReturnVar:
                nextState = tok.Kind == SqlTokenKind.Operator && tok.Text == "="
                    ? ExecArgState.ExpectProcName
                    : ExecArgState.None;
                return false;

            case ExecArgState.ExpectProcName:
                if (tok.Kind == SqlTokenKind.Variable)
                {
                    nextState = ExecArgState.ExpectArg;
                    return false;
                }
                if (tok.Kind is SqlTokenKind.QuotedIdentifier or SqlTokenKind.TempIdentifier
                    || (tok.Kind == SqlTokenKind.Word && !ExecNonProcStartKeywords.Contains(tok.Text)))
                {
                    nextState = ExecArgState.InProcNameAfterPart;
                    return false;
                }
                nextState = ExecArgState.None;
                return false;

            case ExecArgState.InProcNameAfterDot:
                if (tok.Kind == SqlTokenKind.Punctuation && tok.Text == ".")
                {
                    nextState = ExecArgState.InProcNameAfterDot;
                    return false;
                }
                if (tok.Kind is SqlTokenKind.Word or SqlTokenKind.QuotedIdentifier or SqlTokenKind.TempIdentifier)
                {
                    nextState = ExecArgState.InProcNameAfterPart;
                    return false;
                }
                nextState = ExecArgState.None;
                return false;

            case ExecArgState.InProcNameAfterSemi:
                nextState = tok.Kind == SqlTokenKind.Number ? ExecArgState.ExpectArg : ExecArgState.None;
                return false;

            case ExecArgState.InProcNameAfterPart:
                if (tok.Kind == SqlTokenKind.Punctuation && tok.Text == ".")
                {
                    nextState = ExecArgState.InProcNameAfterDot;
                    return false;
                }
                if (tok.Kind == SqlTokenKind.Punctuation && tok.Text is "," or ":")
                {
                    nextState = ExecArgState.None;
                    return false;
                }
                goto case ExecArgState.ExpectArg;

            case ExecArgState.ExpectArg:
                if (tok.Kind == SqlTokenKind.Word && ExecExitKeywords.Contains(tok.Text))
                {
                    nextState = ExecArgState.None;
                    return false;
                }
                if (tok.Kind == SqlTokenKind.Variable && nextSigTok is { Kind: SqlTokenKind.Operator, Text: "=" })
                {
                    nextState = ExecArgState.AfterParamName;
                    return true;
                }
                if (tok.Kind == SqlTokenKind.Punctuation && tok.Text == ",")
                {
                    nextState = ExecArgState.ExpectArg;
                    return false;
                }
                nextState = ExecArgState.InArgValue;
                return false;

            case ExecArgState.AfterParamName:
                nextState = tok.Kind == SqlTokenKind.Operator && tok.Text == "="
                    ? ExecArgState.InArgValue
                    : ExecArgState.None;
                return false;

            case ExecArgState.InArgValue:
                if (tok.Kind == SqlTokenKind.Punctuation && tok.Text == ",")
                {
                    nextState = ExecArgState.ExpectArg;
                    return false;
                }
                if (tok.Kind == SqlTokenKind.Word && ExecExitKeywords.Contains(tok.Text))
                {
                    nextState = ExecArgState.None;
                    return false;
                }
                nextState = ExecArgState.InArgValue;
                return false;

            default:
                nextState = ExecArgState.None;
                return false;
        }
    }

    private static bool IsInlineIdentifierSentinel(SentinelEntry entry) =>
        entry.Kind is "VAR" or "DFE" or "JE" && !entry.Token.StartsWith("/*", StringComparison.Ordinal);

    private static SqlFormatToken? NextSignificantTokenWithSentinels(
        List<SqlFormatToken> tokens,
        int startIdx,
        IReadOnlyList<SentinelEntry> entries,
        int entryIdx)
    {
        var k = startIdx;
        while (k < tokens.Count)
        {
            var t = tokens[k];
            while (entryIdx < entries.Count && entries[entryIdx].OriginalEnd <= t.Start)
                entryIdx++;
            if (entryIdx < entries.Count && entries[entryIdx].OriginalStart <= t.Start && t.Start < entries[entryIdx].OriginalEnd)
            {
                var entry = entries[entryIdx++];
                while (k + 1 < tokens.Count && tokens[k + 1].Start < entry.OriginalEnd)
                    k++;
                if (IsInlineIdentifierSentinel(entry) && t.Start == entry.OriginalStart)
                {
                    return new SqlFormatToken(
                        SqlTokenKind.Word,
                        entry.Token,
                        entry.OriginalStart,
                        entry.OriginalEnd - entry.OriginalStart,
                        entry.StartLine,
                        1);
                }
                k++;
                continue;
            }
            if (!t.IsTrivia && !t.IsComment)
                return t;
            k++;
        }
        return null;
    }

    private static bool IsGoBatchSeparatorInFullTokens(
        List<SqlFormatToken> tokens,
        int idx,
        IReadOnlyList<SentinelEntry> entries,
        int entryIdx)
    {
        var nextSig = NextSignificantTokenWithSentinels(tokens, idx + 1, entries, entryIdx);
        return nextSig is null
            || nextSig.Value.Line > tokens[idx].Line
            || nextSig.Value.Kind == SqlTokenKind.Number;
    }

    internal readonly record struct RangeBoundaryContext(
        int LineOffset,
        int SliceEndLine,
        bool StartsAfterCode,
        bool SliceStartsAtLineStart,
        SqlFormatToken? LeadingPrevSig,
        SqlFormatToken? TrailingNextSig,
        bool LeadingPrevIsWordOrNumber,
        bool LeadingDashAfterIdent,
        bool TrailingNextIsWordOrNumber,
        bool TrailingDashBeforeIdent,
        IReadOnlySet<string>? InheritedDisabledRules,
        ExecArgState InitialExecState = ExecArgState.None,
        bool StartsAtBatchStart = true,
        bool AfterGoCountPending = false,
        bool SuffixHasProtectedSpan = false,
        bool DocumentHasTemplateSentinels = false,
        QuotedIdentifierState InitialQuotedIdentifiers = QuotedIdentifierState.On,
        string? InitialUseDatabase = null,
        int BlankLinesBefore = -1,
        int BlankLinesAfter = 0,
        bool StartsWithinBlankLine = false,
        bool EndsAtDocumentEnd = false)
    {
        public static RangeBoundaryContext FullDocument => new(
            LineOffset: 0,
            SliceEndLine: 0,
            StartsAfterCode: false,
            SliceStartsAtLineStart: true,
            LeadingPrevSig: null,
            TrailingNextSig: null,
            LeadingPrevIsWordOrNumber: false,
            LeadingDashAfterIdent: false,
            TrailingNextIsWordOrNumber: false,
            TrailingDashBeforeIdent: false,
            InheritedDisabledRules: null,
            InitialExecState: ExecArgState.None,
            StartsAtBatchStart: true,
            AfterGoCountPending: false,
            SuffixHasProtectedSpan: false,
            DocumentHasTemplateSentinels: false,
            InitialQuotedIdentifiers: QuotedIdentifierState.On,
            InitialUseDatabase: null);
    }

    internal sealed record RangeSlice(
        string Prefix,
        string Slice,
        string Suffix,
        string BaseIndent,
        bool IsRange,
        int ExistingLine1IndentLen,
        bool EntirelyInsideProtectedToken,
        IReadOnlyList<FormatSqlSkippedSpan> EnclosingSkippedSpans,
        RangeBoundaryContext Boundary,
        int StartOffset = 0,
        int EndOffset = 0,
        string? FullMaskedSql = null,
        int MaskedStartOffset = 0,
        int MaskedEndOffset = 0,
        IReadOnlyList<SentinelEntry>? FullMaskEntries = null);

    internal static bool IsSqlCmdIncludeDirective(string text)
    {
        var trimmed = text.AsSpan().TrimStart();
        if (trimmed.Length < 2 || trimmed[0] != ':' || (trimmed[1] != 'r' && trimmed[1] != 'R'))
            return false;
        return trimmed.Length == 2 || char.IsWhiteSpace(trimmed[2]);
    }

    internal static RangeSlice SliceRange(string sql, FormatSqlRange? range, SqlFormatDialect dialect = SqlFormatDialect.Tsql, CancellationToken cancellationToken = default)
    {
        if (range is null)
            return new RangeSlice("", sql, "", "", IsRange: false, ExistingLine1IndentLen: 0, EntirelyInsideProtectedToken: false, [], RangeBoundaryContext.FullDocument);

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

        if (startOffset == endOffset || sql.Length == 0)
        {
            return new RangeSlice(sql[..startOffset], "", sql[endOffset..], "", IsRange: true, ExistingLine1IndentLen: 0, EntirelyInsideProtectedToken: true, [], RangeBoundaryContext.FullDocument);
        }

        // Lex and scan full-document sentinels ONCE before slicing so boundaries never split words, strings, comments, quoted identifiers, or sentinels.
        var fullTokens = SqlFormatLexer.Tokenize(sql, dialect, cancellationToken);
        var fullMask = SqlFormatSentinels.Mask(sql, dialect, cancellationToken);

        // If the entire requested range lies inside a single protected token (string literal, quoted identifier, block comment,
        // or strictly inside a line comment) or a single protected sentinel span, do not mutate it.
        foreach (var entry in fullMask.Entries)
        {
            if (entry.OriginalStart <= startOffset && endOffset <= entry.OriginalEnd)
            {
                IReadOnlyList<FormatSqlSkippedSpan> enclosingSkipped = [];
                if (entry.Kind is "OFF" or "SKIP")
                {
                    var expectedKind = entry.Kind == "OFF" ? "fmtOff" : "fmtSkip";
                    var matched = fullMask.SkippedSpans.FirstOrDefault(s => s.Kind == expectedKind && s.StartLine == entry.StartLine && s.EndLine == entry.EndLine);
                    if (matched is not null) enclosingSkipped = [matched];
                }
                return new RangeSlice(sql[..startOffset], sql[startOffset..endOffset], sql[endOffset..], "", IsRange: true, ExistingLine1IndentLen: 0, EntirelyInsideProtectedToken: true, enclosingSkipped, RangeBoundaryContext.FullDocument);
            }
        }
        foreach (var tok in fullTokens)
        {
            var tokEnd = tok.Start + tok.Length;
            if (tok.Start > startOffset) break;
            if (tokEnd >= endOffset)
            {
                if (tok.Kind is SqlTokenKind.StringLiteral or SqlTokenKind.QuotedIdentifier or SqlTokenKind.BlockComment
                    || (tok.Kind == SqlTokenKind.LineComment && (tok.Start < startOffset || endOffset < tokEnd)))
                {
                    return new RangeSlice(sql[..startOffset], sql[startOffset..endOffset], sql[endOffset..], "", IsRange: true, ExistingLine1IndentLen: 0, EntirelyInsideProtectedToken: true, [], RangeBoundaryContext.FullDocument);
                }
                break;
            }
        }

        // Iteratively snap startOffset left / endOffset right to enclosing token or sentinel boundaries (whitespace splits remain allowed).
        var changed = true;
        var passes = 0;
        while (changed && passes++ < 4)
        {
            changed = false;
            foreach (var entry in fullMask.Entries)
            {
                if (entry.OriginalStart < startOffset && startOffset < entry.OriginalEnd)
                {
                    startOffset = entry.OriginalStart;
                    changed = true;
                }
                if (entry.OriginalStart < endOffset && endOffset < entry.OriginalEnd)
                {
                    endOffset = entry.OriginalEnd;
                    changed = true;
                }
            }
            foreach (var tok in fullTokens)
            {
                if (tok.Kind == SqlTokenKind.Whitespace) continue;
                var tokEnd = tok.Start + tok.Length;
                if (tok.Start < startOffset && startOffset < tokEnd)
                {
                    startOffset = tok.Start;
                    changed = true;
                }
                if (tok.Start < endOffset && endOffset < tokEnd)
                {
                    endOffset = tokEnd;
                    changed = true;
                }
                if (tok.Start >= endOffset) break;
            }
        }

        SqlFormatToken? leadingPrevSig = null;
        SqlFormatToken? trailingNextSig = null;
        SqlFormatToken? leadingPrevRaw = null;
        SqlFormatToken? leadingPrevPrevRaw = null;
        SqlFormatToken? trailingNextRaw = null;
        SqlFormatToken? trailingNextNextRaw = null;
        var startsAfterCode = false;
        var suffixHasProtectedSpan = false;
        var leadingExecState = ExecArgState.None;
        var leadingParenDepth = 0;
        var leadingAtLineStart = true;
        var leadingAtBatchStart = true;
        var leadingAfterGoCountPending = false;
        var lastIdentEnd = -1;
        var lastIdentWasInlineSentinel = false;
        var entries = fullMask.Entries;
        var entryIdx = 0;
        for (var i = 0; i < fullTokens.Count; i++)
        {
            var tok = fullTokens[i];
            var tokEnd = tok.Start + tok.Length;
            if (tokEnd <= startOffset)
            {
                while (entryIdx < entries.Count && entries[entryIdx].OriginalEnd <= tok.Start)
                    entryIdx++;

                if (entryIdx < entries.Count && entries[entryIdx].OriginalStart <= tok.Start && tok.Start < entries[entryIdx].OriginalEnd)
                {
                    var entry = entries[entryIdx++];
                    var startsAtSentinelBoundary = tok.Start == entry.OriginalStart;
                    while (i + 1 < fullTokens.Count && fullTokens[i + 1].Start < entry.OriginalEnd)
                        i++;
                    var spanLastTok = fullTokens[i];
                    if (spanLastTok.Start + spanLastTok.Length == startOffset)
                    {
                        leadingPrevRaw = spanLastTok;
                        if (i > 0) leadingPrevPrevRaw = fullTokens[i - 1];
                    }

                    if (IsInlineIdentifierSentinel(entry))
                    {
                        var continuesGluedIdent = !startsAtSentinelBoundary || entry.OriginalStart == lastIdentEnd;
                        if (!continuesGluedIdent)
                        {
                            var synthTok = new SqlFormatToken(
                                SqlTokenKind.Word,
                                entry.Token,
                                entry.OriginalStart,
                                entry.OriginalEnd - entry.OriginalStart,
                                entry.StartLine,
                                1);
                            if (dialect == SqlFormatDialect.Tsql)
                            {
                                AdvanceExecState(
                                    leadingExecState,
                                    synthTok,
                                    leadingPrevSig,
                                    nextSigTok: null,
                                    leadingParenDepth,
                                    isGoSeparator: false,
                                    ref leadingAtBatchStart,
                                    ref leadingAfterGoCountPending,
                                    out leadingExecState);
                            }
                            leadingPrevSig = synthTok;
                        }
                        lastIdentEnd = entry.OriginalEnd;
                        lastIdentWasInlineSentinel = true;
                        leadingAtLineStart = false;
                        startsAfterCode = true;
                    }
                    else
                    {
                        // Comment-wrapped sentinels (CMD, OFF, SKIP, JC, JB, DFB, VM, BQD) do not affect EXEC state or paren depth.
                        lastIdentEnd = -1;
                        lastIdentWasInlineSentinel = false;
                        leadingAtLineStart = false;
                        if (entry.Kind is "CMD" or "DFB" or "JC" or "JB" or "JE" or "DFE")
                            startsAfterCode = true;
                    }
                    continue;
                }

                if (tokEnd == startOffset)
                {
                    leadingPrevRaw = tok;
                    if (i > 0) leadingPrevPrevRaw = fullTokens[i - 1];
                }
                if (tok.Kind == SqlTokenKind.Newline)
                {
                    lastIdentEnd = -1;
                    lastIdentWasInlineSentinel = false;
                    leadingAtLineStart = true;
                }
                else if (tok.Kind == SqlTokenKind.Whitespace)
                {
                    lastIdentEnd = -1;
                    lastIdentWasInlineSentinel = false;
                    // Leading horizontal whitespace does not clear at-line-start.
                }
                else if (tok.IsComment)
                {
                    lastIdentEnd = -1;
                    lastIdentWasInlineSentinel = false;
                    leadingAtLineStart = false;
                }
                else
                {
                    var isGluedSentinelSuffix = lastIdentWasInlineSentinel
                        && tok.Start == lastIdentEnd
                        && tok.Kind is SqlTokenKind.Word or SqlTokenKind.Number or SqlTokenKind.TempIdentifier;

                    if (isGluedSentinelSuffix)
                    {
                        lastIdentEnd = tokEnd;
                    }
                    else
                    {
                        if (dialect == SqlFormatDialect.Tsql)
                        {
                            var isLeadingGo = leadingAtLineStart
                                && tok.Kind == SqlTokenKind.Word
                                && tok.Text.Equals("GO", StringComparison.OrdinalIgnoreCase)
                                && IsGoBatchSeparatorInFullTokens(fullTokens, i, entries, entryIdx);
                            SqlFormatToken? leadingExecNext = null;
                            if (NeedsExecNextSig(leadingExecState, tok))
                            {
                                leadingExecNext = NextSignificantTokenWithSentinels(fullTokens, i + 1, entries, entryIdx);
                            }
                            AdvanceExecState(
                                leadingExecState,
                                tok,
                                leadingPrevSig,
                                leadingExecNext,
                                leadingParenDepth,
                                isLeadingGo,
                                ref leadingAtBatchStart,
                                ref leadingAfterGoCountPending,
                                out leadingExecState);
                            if (isLeadingGo)
                            {
                                leadingParenDepth = 0;
                            }
                            else if (tok.Kind == SqlTokenKind.Punctuation)
                            {
                                if (tok.Text == "(") leadingParenDepth++;
                                else if (tok.Text == ")" && leadingParenDepth > 0) leadingParenDepth--;
                            }
                        }

                        if (tok.Kind is SqlTokenKind.Word or SqlTokenKind.TempIdentifier)
                        {
                            lastIdentEnd = tokEnd;
                            lastIdentWasInlineSentinel = false;
                        }
                        else
                        {
                            lastIdentEnd = -1;
                            lastIdentWasInlineSentinel = false;
                        }
                        leadingPrevSig = tok;
                    }
                    leadingAtLineStart = false;
                    startsAfterCode = true;
                }
            }
            else if (tok.Start >= endOffset)
            {
                if (tok.Start == endOffset && trailingNextRaw is null)
                {
                    trailingNextRaw = tok;
                    if (i + 1 < fullTokens.Count) trailingNextNextRaw = fullTokens[i + 1];
                }
                while (entryIdx < entries.Count && entries[entryIdx].OriginalEnd <= tok.Start)
                    entryIdx++;
                if (entryIdx < entries.Count && entries[entryIdx].OriginalStart <= tok.Start && tok.Start < entries[entryIdx].OriginalEnd)
                {
                    var entry = entries[entryIdx++];
                    while (i + 1 < fullTokens.Count && fullTokens[i + 1].Start < entry.OriginalEnd)
                        i++;
                    if (IsInlineIdentifierSentinel(entry))
                    {
                        trailingNextSig = new SqlFormatToken(
                            SqlTokenKind.Word,
                            entry.Token,
                            entry.OriginalStart,
                            entry.OriginalEnd - entry.OriginalStart,
                            entry.StartLine,
                            1);
                        break;
                    }
                    if (entry.Kind is "OFF" or "SKIP" or "JB" or "JC" or "DFB" or "JE" or "DFE")
                    {
                        suffixHasProtectedSpan = true;
                    }
                    continue;
                }
                if (!tok.IsTrivia && !tok.IsComment)
                {
                    trailingNextSig = tok;
                    break;
                }
            }
        }

        HashSet<string>? inheritedDisabledRules = null;
        for (var i = 0; i < fullMask.DisabledRuleDirectives.Count; i++)
        {
            var (rule, offset) = fullMask.DisabledRuleDirectives[i];
            if (offset < endOffset)
            {
                inheritedDisabledRules ??= new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                inheritedDisabledRules.Add(rule);
            }
        }

        var sliceStartLine = OffsetToLine(sql, startOffset);
        var sliceEndLine = OffsetToLine(sql, endOffset);
        var lineStart = startOffset;
        while (lineStart > 0 && sql[lineStart - 1] is not ('\r' or '\n')) lineStart--;
        var indentEnd = lineStart;
        while (indentEnd < sql.Length && sql[indentEnd] is ' ' or '\t') indentEnd++;
        var baseIndent = sql[lineStart..indentEnd];
        // A range that starts on a blank line lays out at the indent of its first line of code, not the blank line's (nor
        // of a comment line above that code, whose indent may be its own).
        if (indentEnd == sql.Length || sql[indentEnd] is '\r' or '\n')
        {
            string? commentIndent = null;
            var codeLine = indentEnd;
            while (codeLine < endOffset)
            {
                while (codeLine < endOffset && sql[codeLine] is '\r' or '\n') codeLine++;
                var codeIndentEnd = codeLine;
                while (codeIndentEnd < endOffset && sql[codeIndentEnd] is ' ' or '\t') codeIndentEnd++;
                if (codeIndentEnd < endOffset && sql[codeIndentEnd] is not ('\r' or '\n'))
                {
                    if (!StartsLineComment(sql, codeIndentEnd, dialect))
                    {
                        commentIndent = null;
                        baseIndent = sql[codeLine..codeIndentEnd];
                        break;
                    }
                    commentIndent ??= sql[codeLine..codeIndentEnd];
                    while (codeIndentEnd < endOffset && sql[codeIndentEnd] is not ('\r' or '\n')) codeIndentEnd++;
                }
                codeLine = codeIndentEnd;
            }
            if (commentIndent is not null) baseIndent = commentIndent;
        }
        // The blank lines right above the range's first line, or -1 when only blank lines are above it.
        var blankLinesBefore = -1;
        {
            var back = lineStart;
            var breaksAbove = 0;
            while (back > 0 && sql[back - 1] is ' ' or '\t' or '\r' or '\n')
            {
                if (sql[back - 1] == '\n' || (sql[back - 1] == '\r' && (back == sql.Length || sql[back] != '\n'))) breaksAbove++;
                back--;
            }
            if (back > 0) blankLinesBefore = Math.Max(0, breaksAbove - 1);
        }
        // The blank lines right below a range whose last line holds only spaces and tabs up to its end.
        var blankLinesAfter = 0;
        var endLineStart = endOffset;
        while (endLineStart > 0 && sql[endLineStart - 1] is ' ' or '\t') endLineStart--;
        if (endLineStart > startOffset && sql[endLineStart - 1] is '\r' or '\n')
        {
            for (var j = endOffset; j < sql.Length && sql[j] is ' ' or '\t' or '\r' or '\n'; j++)
            {
                if (sql[j] == '\n' || (sql[j] == '\r' && (j + 1 == sql.Length || sql[j + 1] != '\n'))) blankLinesAfter++;
            }
        }
        // How many characters of line 1's leading indent are already in `prefix` (0 if startColumn == 1,
        // partial if startOffset falls inside `[lineStart, indentEnd]`, or full `baseIndent.Length` if past indentEnd).
        var existingLine1IndentLen = Math.Clamp(startOffset - lineStart, 0, baseIndent.Length);
        // Only spaces and tabs before the range on its first line.
        var sliceStartsAtLineStart = startOffset <= indentEnd;

        var documentHasTemplateSentinels = false;
        for (var eIdx = 0; eIdx < entries.Count; eIdx++)
        {
            if (entries[eIdx].Kind is "JE" or "JB" or "JC" or "DFB" or "DFE")
            {
                documentHasTemplateSentinels = true;
                break;
            }
        }

        var initialQi = QuotedIdentifierState.On;
        string? initialUseDb = null;
        if (dialect == SqlFormatDialect.Tsql && startOffset > 0)
        {
            List<int>? includeOffsets = null;
            foreach (var entry in fullMask.Entries)
            {
                if (entry.OriginalStart < startOffset && entry.Kind == "CMD" && IsSqlCmdIncludeDirective(entry.OriginalText))
                {
                    includeOffsets ??= [];
                    includeOffsets.Add(entry.OriginalStart);
                }
            }
            initialQi = TsqlFormatter.ScanQuotedIdentifierStateFromTokens(
                fullTokens,
                0,
                startOffset,
                QuotedIdentifierState.On,
                sqlCmdIncludeOffsets: includeOffsets);
            initialUseDb = TsqlFormatter.ScanLastUseDatabaseFromTokens(fullTokens, 0, startOffset);
        }

        // Map original [startOffset, endOffset) into fullMask.MaskedSql offsets so IsCompleteStatementRange
        // can parse documents containing SQLCMD / template sentinels cleanly.
        var maskedStartOffset = MapOriginalToMaskedOffset(startOffset, fullMask.Entries);
        var maskedEndOffset = MapOriginalToMaskedOffset(endOffset, fullMask.Entries);

        var boundary = new RangeBoundaryContext(
            LineOffset: sliceStartLine - 1,
            BlankLinesBefore: blankLinesBefore,
            BlankLinesAfter: blankLinesAfter,
            StartsWithinBlankLine: startOffset > lineStart && (indentEnd == sql.Length || sql[indentEnd] is '\r' or '\n'),
            EndsAtDocumentEnd: endOffset == sql.Length,
            SliceEndLine: sliceEndLine,
            StartsAfterCode: startsAfterCode,
            SliceStartsAtLineStart: sliceStartsAtLineStart,
            LeadingPrevSig: leadingPrevSig,
            TrailingNextSig: trailingNextSig,
            LeadingPrevIsWordOrNumber: leadingPrevRaw is { Kind: SqlTokenKind.Word or SqlTokenKind.Number },
            LeadingDashAfterIdent: leadingPrevRaw is { Kind: SqlTokenKind.Operator, Text: "-" }
                && leadingPrevPrevRaw is { Kind: SqlTokenKind.Word or SqlTokenKind.Number },
            TrailingNextIsWordOrNumber: trailingNextRaw is { Kind: SqlTokenKind.Word or SqlTokenKind.Number },
            TrailingDashBeforeIdent: trailingNextRaw is { Kind: SqlTokenKind.Operator, Text: "-" }
                && trailingNextNextRaw is { Kind: SqlTokenKind.Word or SqlTokenKind.Number },
            InheritedDisabledRules: inheritedDisabledRules,
            InitialExecState: leadingParenDepth == 0 ? leadingExecState : ExecArgState.None,
            StartsAtBatchStart: leadingParenDepth == 0 && leadingAtBatchStart,
            AfterGoCountPending: leadingParenDepth == 0 && leadingAfterGoCountPending,
            SuffixHasProtectedSpan: suffixHasProtectedSpan,
            DocumentHasTemplateSentinels: documentHasTemplateSentinels,
            InitialQuotedIdentifiers: initialQi,
            InitialUseDatabase: initialUseDb);

        return new RangeSlice(
            sql[..startOffset],
            sql[startOffset..endOffset],
            sql[endOffset..],
            baseIndent,
            IsRange: true,
            ExistingLine1IndentLen: existingLine1IndentLen,
            EntirelyInsideProtectedToken: false,
            EnclosingSkippedSpans: [],
            Boundary: boundary,
            StartOffset: startOffset,
            EndOffset: endOffset,
            FullMaskedSql: fullMask.MaskedSql,
            MaskedStartOffset: maskedStartOffset,
            MaskedEndOffset: maskedEndOffset,
            FullMaskEntries: fullMask.Entries);
    }

    private static int MapOriginalToMaskedOffset(int origOffset, IReadOnlyList<SentinelEntry> entries)
    {
        var delta = 0;
        for (var i = 0; i < entries.Count; i++)
        {
            var e = entries[i];
            if (e.OriginalEnd <= origOffset)
                delta += e.Token.Length - (e.OriginalEnd - e.OriginalStart);
            else
                break;
        }
        return origOffset + delta;
    }

    private static string ExtractTrailingHorizontalWhitespace(string text)
    {
        var i = text.Length;
        while (i > 0 && text[i - 1] is ' ' or '\t') i--;
        return i < text.Length ? text[i..] : "";
    }

    /// <summary>Whether a line comment starts at <paramref name="i"/> (<c>--</c>, or <c>#</c> in GoogleSQL).</summary>
    private static bool StartsLineComment(string sql, int i, SqlFormatDialect dialect) =>
        (sql[i] == '-' && i + 1 < sql.Length && sql[i + 1] == '-') || (dialect == SqlFormatDialect.BigQuery && sql[i] == '#');

    private static int CountTrailingLineBreaks(string text, out string trailingHorizontalWhitespace)
    {
        var i = text.Length - 1;
        while (i >= 0 && text[i] is ' ' or '\t') i--;
        var wsStart = i + 1;
        var count = 0;
        while (i >= 0)
        {
            if (text[i] == '\n')
            {
                count++;
                i--;
                if (i >= 0 && text[i] == '\r') i--;
            }
            else if (text[i] == '\r')
            {
                count++;
                i--;
            }
            else
            {
                break;
            }
        }
        trailingHorizontalWhitespace = count > 0 && wsStart < text.Length ? text[wsStart..] : "";
        return count;
    }

    private static int OffsetToLine(string sql, int offset)
    {
        var line = 1;
        for (var i = 0; i < offset && i < sql.Length; i++)
        {
            if (sql[i] == '\r')
            {
                line++;
                if (i + 1 < offset && i + 1 < sql.Length && sql[i + 1] == '\n') i++;
            }
            else if (sql[i] == '\n')
            {
                line++;
            }
        }
        return line;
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
