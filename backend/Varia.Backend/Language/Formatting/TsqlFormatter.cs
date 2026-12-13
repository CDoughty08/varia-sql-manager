using System.Text;
using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Language.Formatting.TsqlFormatterRules;

namespace Varia.Backend.Language.Formatting;

/// <summary>
/// Full T-SQL CST/Doc-IR pretty-printer built directly over <see cref="TSql180Parser"/>
/// (<see cref="TSqlFragment"/> + <see cref="TSqlFragment.ScriptTokenStream"/>) and
/// <see cref="SqlFormatCore"/> Doc-IR — explicitly NOT <c>Sql180ScriptGenerator</c>,
/// preserving comments, sentinels, layout, alignment, and multi-class verification invariants.
/// </summary>
internal sealed class TsqlFormatter : ISqlDialectFormatter
{
    public const int MaxParseParenDepth = ResultNames.MaxParenDepth; // 128
    public const int MaxParseBlockDepth = 128;

    public SqlFormatDialect Dialect => SqlFormatDialect.Tsql;

    public DialectFormatOutput Format(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? metadata = null) =>
        Format(
            maskedSql,
            sentinelPrefix,
            options,
            enabledClasses,
            behavior,
            disabledRules,
            printConfig,
            cancellationToken,
            metadata,
            QuotedIdentifierState.On);

    internal DialectFormatOutput Format(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? metadata,
        QuotedIdentifierState initialQuotedIdentifiers,
        IReadOnlySet<string>? sqlCmdIncludeSentinels = null)
    {
        cancellationToken.ThrowIfCancellationRequested();

        if (string.IsNullOrEmpty(maskedSql))
        {
            return new DialectFormatOutput(maskedSql, [], [], [], [], HadParseErrors: false);
        }

        // ScriptDom's recursive-descent parser can overflow 512 KB / 1 MB ThreadPool stacks on deeply
        // nested expressions or long operator chains; always execute on the reusable 32 MB parse worker.
        return TsqlScopeReader.RunOnParseThread(
            () => FormatCore(
                maskedSql,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                printConfig,
                cancellationToken,
                metadata,
                initialQuotedIdentifiers,
                sqlCmdIncludeSentinels),
            cancellationToken);
    }

    private static DialectFormatOutput FormatCore(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? metadata,
        QuotedIdentifierState initialQuotedIdentifiers,
        IReadOnlySet<string>? sqlCmdIncludeSentinels)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var declaredEdits = new List<DeclaredTokenEdit>();
        var conflicts = new List<FormatSqlConflict>();
        var skippedSpans = new List<FormatSqlSkippedSpan>();
        var ambiguous = new List<string>();
        var ambiguousSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var extraInactive = new List<FormatSqlInactiveRule>();
        var qualifyDefaultSchemaUnresolved = false;

        if (metadata is { IsCaseSensitiveOrBinary: true }
            && enabledClasses.Rewrite
            && options.IdentCase != "preserve"
            && !disabledRules.Contains("identCase"))
        {
            conflicts.Add(new FormatSqlConflict(
                "identCase",
                "identCase is skipped on case-sensitive or binary SQL Server collations."));
        }

        var segments = SplitBatchesOnGo(maskedSql, cancellationToken);
        var rootParts = new List<Doc>();
        var emittedAny = false;
        var prevWasGo = false;
        var currentQiState = initialQuotedIdentifiers;
        var parsers = new ParserPair();

        foreach (var seg in segments)
        {
            cancellationToken.ThrowIfCancellationRequested();

            if (seg.IsGoLine)
            {
                if (emittedAny)
                {
                    var beforeGo = Math.Min(options.BlankBeforeGo, options.MaxBlankLines);
                    rootParts.Add(beforeGo > 0 ? Doc.BlankLines(beforeGo) : Doc.HardLine);
                }
                rootParts.Add(FormatGoLine(seg, options, enabledClasses, disabledRules, sentinelPrefix, declaredEdits));
                emittedAny = true;
                prevWasGo = true;
                continue;
            }

            if (string.IsNullOrWhiteSpace(seg.Text))
                continue;

            var batchResult = FormatBatch(
                seg.Text,
                seg.StartLine,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                printConfig,
                metadata,
                currentQiState,
                sqlCmdIncludeSentinels,
                parsers,
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                ambiguousSeen,
                ref qualifyDefaultSchemaUnresolved,
                cancellationToken);

            currentQiState = batchResult.NextQiState;

            if (batchResult.AbortError is not null)
            {
                return new DialectFormatOutput(
                    maskedSql,
                    declaredEdits,
                    conflicts,
                    skippedSpans,
                    ambiguous,
                    HadParseErrors: true,
                    ParseErrorMessage: batchResult.AbortError,
                    InactiveRules: extraInactive);
            }

            if (batchResult.Doc is EmptyDoc) continue;

            if (emittedAny)
            {
                var blanks = prevWasGo
                    ? Math.Min(options.BlankAfterGo, options.MaxBlankLines)
                    : Math.Min(options.BlankBetweenStatements, options.MaxBlankLines);
                rootParts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            }

            rootParts.Add(batchResult.Doc);
            emittedAny = true;
            prevWasGo = false;
        }

        if (qualifyDefaultSchemaUnresolved)
        {
            extraInactive.Add(new FormatSqlInactiveRule("qualifyDefaultSchema", "requiresMetadata"));
        }

        if (rootParts.Count == 0)
        {
            return new DialectFormatOutput(
                behavior.TrimTrailingWhitespace ? string.Empty : maskedSql,
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                HadParseErrors: false,
                InactiveRules: extraInactive);
        }

        var printed = SqlFormatCore.Print(Doc.Concat(rootParts), printConfig, cancellationToken);
        return new DialectFormatOutput(
            printed.Text,
            declaredEdits,
            conflicts,
            skippedSpans,
            ambiguous,
            HadParseErrors: false,
            InactiveRules: extraInactive);
    }

    private sealed record BatchFormatOutcome(Doc Doc, string? AbortError, QuotedIdentifierState NextQiState);

    private static BatchFormatOutcome FormatBatch(
        string batchText,
        int batchStartLine,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        SqlFormatCatalogMetadata? metadata,
        QuotedIdentifierState initialQiState,
        IReadOnlySet<string>? sqlCmdIncludeSentinels,
        ParserPair parsers,
        List<DeclaredTokenEdit> declaredEdits,
        List<FormatSqlConflict> conflicts,
        List<FormatSqlSkippedSpan> skippedSpans,
        List<string> ambiguous,
        HashSet<string> ambiguousSeen,
        ref bool qualifyDefaultSchemaUnresolved,
        CancellationToken cancellationToken)
    {
        var depthError = CheckNestingDepth(batchText, batchStartLine, cancellationToken);
        if (depthError is not null)
        {
            var nextQiFromTokens = ScanQuotedIdentifierStateFromText(batchText, initialQiState, sqlCmdIncludeSentinels, cancellationToken);
            if (behavior.ParseFailurePolicy is "abort" or "casingOnly")
                return new BatchFormatOutcome(Doc.Empty, depthError, nextQiFromTokens);

            var recoveredDeep = TryRecoverStatementsBySemicolon(
                batchText,
                batchStartLine,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                printConfig,
                metadata,
                initialQiState,
                sqlCmdIncludeSentinels,
                parsers,
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                ambiguousSeen,
                ref qualifyDefaultSchemaUnresolved,
                out var recoveredQi,
                cancellationToken);
            if (recoveredDeep is not null)
                return new BatchFormatOutcome(recoveredDeep, null, recoveredQi);

            var deepEndLine = batchStartLine + CountNewlines(batchText);
            skippedSpans.Add(new FormatSqlSkippedSpan("parseError", batchStartLine, deepEndLine, depthError));
            return new BatchFormatOutcome(Doc.Verbatim(TrimOuterBlankLines(batchText)), null, nextQiFromTokens);
        }

        var parser = parsers.Get(initialQiState != QuotedIdentifierState.Off);
        TSqlFragment fragment;
        IList<ParseError> errors;
        using (var reader = new StringReader(batchText))
        {
            fragment = parser.Parse(reader, out errors);
        }

        if (errors.Count > 0)
        {
            var err = errors[0];
            var absLine = batchStartLine + Math.Max(0, err.Line - 1);
            var errMsg = $"Line {absLine}, column {err.Column}: {err.Message}";
            var fallbackNextQi = ScanQuotedIdentifierStateFromText(batchText, initialQiState, sqlCmdIncludeSentinels, cancellationToken);

            if (behavior.ParseFailurePolicy is "abort" or "casingOnly")
            {
                return new BatchFormatOutcome(Doc.Empty, errMsg, fallbackNextQi);
            }

            // `skipStatement`: try statement-level recovery on top-level semicolons so valid statements
            // in the same batch still format cleanly while broken statements stay verbatim.
            var recovered = TryRecoverStatementsBySemicolon(
                batchText,
                batchStartLine,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                printConfig,
                metadata,
                initialQiState,
                sqlCmdIncludeSentinels,
                parsers,
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                ambiguousSeen,
                ref qualifyDefaultSchemaUnresolved,
                out var recoveredQi,
                cancellationToken);
            if (recovered is not null)
            {
                return new BatchFormatOutcome(recovered, null, recoveredQi);
            }

            var endLine = batchStartLine + CountNewlines(batchText);
            skippedSpans.Add(new FormatSqlSkippedSpan("parseError", batchStartLine, endLine, errMsg));
            return new BatchFormatOutcome(Doc.Verbatim(TrimOuterBlankLines(batchText)), null, fallbackNextQi);
        }

        var qiTimeline = BuildQuotedIdentifierTimeline(fragment, initialQiState, sqlCmdIncludeSentinels, out var nextQiState);
        var tokenStreamList = fragment.ScriptTokenStream ?? [];
        var stream = new TsqlTokenStream(tokenStreamList, options, enabledClasses, disabledRules, sentinelPrefix, declaredEdits);
        var casing = new TsqlCasingRules(options, enabledClasses, disabledRules, tokenStreamList, fragment);
        var identifiers = new TsqlIdentifierRules(
            options,
            enabledClasses,
            disabledRules,
            sentinelPrefix,
            metadata,
            casing,
            declaredEdits,
            tokenStreamList,
            tokIdx => ResolveQuotedIdentifierStateAt(qiTimeline, initialQiState, tokIdx));
        var scopeRules = new TsqlScopeAndRewriteRules(options, enabledClasses, disabledRules, metadata, fragment);

        var ctx = new TsqlDocContext(
            stream,
            options,
            enabledClasses,
            behavior,
            disabledRules,
            printConfig,
            sentinelPrefix,
            metadata,
            casing,
            identifiers,
            scopeRules,
            declaredEdits,
            conflicts,
            skippedSpans,
            cancellationToken);

        var printer = new TsqlStatementPrinter(ctx);
        Doc batchDoc;

        if (fragment is TSqlScript script)
        {
            var allStatements = new List<TSqlStatement>();
            foreach (var b in script.Batches)
                allStatements.AddRange(b.Statements);
            batchDoc = printer.FormatBatchStatements(allStatements);
        }
        else
        {
            batchDoc = ctx.EmitFragmentTokensPreserving(fragment);
        }

        if (scopeRules.QualifyDefaultSchemaUnresolved)
            qualifyDefaultSchemaUnresolved = true;

        foreach (var col in scopeRules.AmbiguousColumns)
        {
            if (ambiguousSeen.Add(col)) ambiguous.Add(col);
        }

        return new BatchFormatOutcome(batchDoc, null, nextQiState);
    }

    private static Doc? TryRecoverStatementsBySemicolon(
        string batchText,
        int batchStartLine,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        SqlFormatCatalogMetadata? metadata,
        QuotedIdentifierState initialQiState,
        IReadOnlySet<string>? sqlCmdIncludeSentinels,
        ParserPair parsers,
        List<DeclaredTokenEdit> declaredEdits,
        List<FormatSqlConflict> conflicts,
        List<FormatSqlSkippedSpan> skippedSpans,
        List<string> ambiguous,
        HashSet<string> ambiguousSeen,
        ref bool qualifyDefaultSchemaUnresolved,
        out QuotedIdentifierState finalQiState,
        CancellationToken cancellationToken)
    {
        finalQiState = initialQiState;
        var tokens = SqlFormatLexer.Tokenize(batchText, SqlFormatDialect.Tsql, cancellationToken);
        var splitPoints = new List<int>();
        var parenDepth = 0;
        var blockDepth = 0;
        for (var idx = 0; idx < tokens.Count; idx++)
        {
            var t = tokens[idx];
            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == "(") parenDepth++;
                else if (t.Text == ")" && parenDepth > 0) parenDepth--;
                else if (t.Text == ";" && parenDepth == 0 && blockDepth == 0) splitPoints.Add(t.Start + t.Length);
            }
            else if (t.Kind == SqlTokenKind.Word)
            {
                if (t.Text.Equals("BEGIN", StringComparison.OrdinalIgnoreCase))
                {
                    // BEGIN TRAN / TRANSACTION / DISTRIBUTED / CONVERSATION / DIALOG do not close with END.
                    var nextWord = FindNextWord(tokens, idx + 1);
                    if (nextWord is null
                        || (!nextWord.Equals("TRAN", StringComparison.OrdinalIgnoreCase)
                            && !nextWord.Equals("TRANSACTION", StringComparison.OrdinalIgnoreCase)
                            && !nextWord.Equals("DISTRIBUTED", StringComparison.OrdinalIgnoreCase)
                            && !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase)
                            && !nextWord.Equals("DIALOG", StringComparison.OrdinalIgnoreCase)))
                    {
                        blockDepth++;
                    }
                }
                else if (t.Text.Equals("CASE", StringComparison.OrdinalIgnoreCase))
                {
                    blockDepth++;
                }
                else if (t.Text.Equals("END", StringComparison.OrdinalIgnoreCase))
                {
                    var nextWord = FindNextWord(tokens, idx + 1);
                    if (nextWord is null || !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase))
                    {
                        if (blockDepth > 0) blockDepth--;
                    }
                }
            }
        }

        if (splitPoints.Count == 0) return null;

        var slices = new List<(string Text, int StartLine)>();
        var cursor = 0;
        foreach (var sp in splitPoints)
        {
            if (sp > cursor)
            {
                var part = batchText[cursor..sp];
                if (!string.IsNullOrWhiteSpace(part))
                    slices.Add((part, batchStartLine + CountNewlines(batchText.AsSpan(0, cursor))));
                cursor = sp;
            }
        }
        if (cursor < batchText.Length)
        {
            var tail = batchText[cursor..];
            if (!string.IsNullOrWhiteSpace(tail))
                slices.Add((tail, batchStartLine + CountNewlines(batchText.AsSpan(0, cursor))));
        }

        if (slices.Count <= 1) return null;

        var parts = new List<Doc>();
        var anyParsed = false;
        var sliceQi = initialQiState;

        foreach (var (sliceText, startLine) in slices)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (parts.Count > 0)
            {
                var blanks = Math.Min(options.BlankBetweenStatements, options.MaxBlankLines);
                parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            }

            var sliceDepthErr = CheckNestingDepth(sliceText, startLine, cancellationToken);
            if (sliceDepthErr is not null)
            {
                var endLine = startLine + CountNewlines(sliceText);
                skippedSpans.Add(new FormatSqlSkippedSpan("parseError", startLine, endLine, sliceDepthErr));
                parts.Add(Doc.Verbatim(TrimOuterBlankLines(sliceText)));
                sliceQi = ScanQuotedIdentifierStateFromText(sliceText, sliceQi, sqlCmdIncludeSentinels, cancellationToken);
                continue;
            }

            var parser = parsers.Get(sliceQi != QuotedIdentifierState.Off);
            TSqlFragment frag;
            IList<ParseError> errs;
            using (var r = new StringReader(sliceText))
                frag = parser.Parse(r, out errs);

            if (errs.Count == 0 && frag is TSqlScript script)
            {
                anyParsed = true;
                var qiTimeline = BuildQuotedIdentifierTimeline(frag, sliceQi, sqlCmdIncludeSentinels, out var nextSliceQi);
                var streamList = frag.ScriptTokenStream ?? [];
                var stream = new TsqlTokenStream(streamList, options, enabledClasses, disabledRules, sentinelPrefix, declaredEdits);
                var casing = new TsqlCasingRules(options, enabledClasses, disabledRules, streamList, frag);
                var startSliceQi = sliceQi;
                var identifiers = new TsqlIdentifierRules(
                    options,
                    enabledClasses,
                    disabledRules,
                    sentinelPrefix,
                    metadata,
                    casing,
                    declaredEdits,
                    streamList,
                    tokIdx => ResolveQuotedIdentifierStateAt(qiTimeline, startSliceQi, tokIdx));
                var scopeRules = new TsqlScopeAndRewriteRules(options, enabledClasses, disabledRules, metadata, frag);
                var ctx = new TsqlDocContext(stream, options, enabledClasses, behavior, disabledRules, printConfig, sentinelPrefix, metadata, casing, identifiers, scopeRules, declaredEdits, conflicts, skippedSpans, cancellationToken);
                var printer = new TsqlStatementPrinter(ctx);
                var stmts = new List<TSqlStatement>();
                foreach (var b in script.Batches) stmts.AddRange(b.Statements);
                parts.Add(printer.FormatBatchStatements(stmts));
                if (scopeRules.QualifyDefaultSchemaUnresolved)
                    qualifyDefaultSchemaUnresolved = true;
                foreach (var col in scopeRules.AmbiguousColumns)
                {
                    if (ambiguousSeen.Add(col)) ambiguous.Add(col);
                }
                sliceQi = nextSliceQi;
            }
            else
            {
                var endLine = startLine + CountNewlines(sliceText);
                var msg = errs.Count > 0
                    ? $"Line {startLine + Math.Max(0, errs[0].Line - 1)}, column {errs[0].Column}: {errs[0].Message}"
                    : "SQL statement could not be parsed.";
                skippedSpans.Add(new FormatSqlSkippedSpan("parseError", startLine, endLine, msg));
                parts.Add(Doc.Verbatim(TrimOuterBlankLines(sliceText)));
                sliceQi = ScanQuotedIdentifierStateFromText(sliceText, sliceQi, sqlCmdIncludeSentinels, cancellationToken);
            }
        }

        finalQiState = sliceQi;
        return anyParsed ? Doc.Concat(parts) : null;
    }

    // ── Pre-Parse Depth Guard & QUOTED_IDENTIFIER State Tracking ──

    internal static string? CheckNestingDepth(string sql, int baseLine, CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(sql, SqlFormatDialect.Tsql, cancellationToken);
        var parenDepth = 0;
        var blockDepth = 0;
        var consecutiveIfWhile = 0;
        var elseIfChainByBlock = new int[MaxParseBlockDepth + 2];

        for (var i = 0; i < tokens.Count; i++)
        {
            var t = tokens[i];
            if (t.IsTrivia || t.IsComment) continue;

            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == "(")
                {
                    if (++parenDepth > MaxParseParenDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL nests parentheses deeper than {MaxParseParenDepth}.";
                    }
                }
                else if (t.Text == ")")
                {
                    if (parenDepth > 0) parenDepth--;
                }
                else if (t.Text == ";")
                {
                    consecutiveIfWhile = 0;
                }
                continue;
            }

            if (t.Kind != SqlTokenKind.Word) continue;

            if (t.Text.Equals("BEGIN", StringComparison.OrdinalIgnoreCase))
            {
                var nextWord = FindNextWord(tokens, i + 1);
                if (nextWord is null
                    || (!nextWord.Equals("TRAN", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("TRANSACTION", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("DISTRIBUTED", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("DIALOG", StringComparison.OrdinalIgnoreCase)))
                {
                    if (++blockDepth > MaxParseBlockDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL nests blocks deeper than {MaxParseBlockDepth}.";
                    }
                    elseIfChainByBlock[blockDepth] = 0;
                }
                consecutiveIfWhile = 0;
            }
            else if (t.Text.Equals("CASE", StringComparison.OrdinalIgnoreCase))
            {
                if (++blockDepth > MaxParseBlockDepth)
                {
                    var line = baseLine + Math.Max(0, t.Line - 1);
                    return $"Line {line}, column {t.Column}: SQL nests CASE/block expressions deeper than {MaxParseBlockDepth}.";
                }
                elseIfChainByBlock[blockDepth] = 0;
            }
            else if (t.Text.Equals("END", StringComparison.OrdinalIgnoreCase))
            {
                var nextWord = FindNextWord(tokens, i + 1);
                if (nextWord is null || !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase))
                {
                    if (blockDepth > 0) blockDepth--;
                }
                consecutiveIfWhile = 0;
            }
            else if (t.Text.Equals("IF", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("WHILE", StringComparison.OrdinalIgnoreCase))
            {
                var prevWord = FindPrevWord(tokens, i - 1);
                if (t.Text.Equals("IF", StringComparison.OrdinalIgnoreCase)
                    && prevWord is not null && prevWord.Equals("ELSE", StringComparison.OrdinalIgnoreCase))
                {
                    // ScriptDom recurses on right-recursive `ELSE IF` ladders; bound chain depth per enclosing block.
                    if (++elseIfChainByBlock[blockDepth] > MaxParseBlockDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL chains ELSE IF branches deeper than {MaxParseBlockDepth}.";
                    }
                }
                else
                {
                    if (t.Text.Equals("IF", StringComparison.OrdinalIgnoreCase))
                        elseIfChainByBlock[blockDepth] = 0;
                    if (++consecutiveIfWhile > MaxParseBlockDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL nests IF/WHILE statements deeper than {MaxParseBlockDepth}.";
                    }
                }
            }
            else if (t.Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("DELETE", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("SET", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("PRINT", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("RETURN", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("BREAK", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("EXEC", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("EXECUTE", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("DECLARE", StringComparison.OrdinalIgnoreCase))
            {
                if (parenDepth == 0) consecutiveIfWhile = 0;
            }
        }

        return null;
    }

    private static string? FindPrevWord(IReadOnlyList<SqlFormatToken> tokens, int start)
    {
        for (var i = start; i >= 0; i--)
        {
            if (tokens[i].IsTrivia || tokens[i].IsComment) continue;
            return tokens[i].Kind == SqlTokenKind.Word ? tokens[i].Text : null;
        }
        return null;
    }

    private static List<(int AfterTokIdx, QuotedIdentifierState State)> BuildQuotedIdentifierTimeline(
        TSqlFragment root,
        QuotedIdentifierState initial,
        IReadOnlySet<string>? sqlCmdIncludeSentinels,
        out QuotedIdentifierState finalState)
    {
        var transitions = new List<(int AfterTokIdx, QuotedIdentifierState State)>();
        foreach (var stmt in TsqlCasingRules.EnumerateStatementsIterative(root))
        {
            if (stmt is PredicateSetStatement pred && (pred.Options & SetOptions.QuotedIdentifier) != 0)
            {
                transitions.Add((pred.LastTokenIndex, pred.IsOn ? QuotedIdentifierState.On : QuotedIdentifierState.Off));
            }
        }
        if (sqlCmdIncludeSentinels is { Count: > 0 } && root.ScriptTokenStream is { Count: > 0 } stream)
        {
            for (var i = 0; i < stream.Count; i++)
            {
                var tok = stream[i];
                if ((tok.TokenType == TSqlTokenType.MultilineComment || tok.TokenType == TSqlTokenType.SingleLineComment)
                    && tok.Text is { Length: > 0 } text
                    && ContainsSqlCmdIncludeSentinel(text, sqlCmdIncludeSentinels))
                {
                    transitions.Add((i, QuotedIdentifierState.Unknown));
                }
            }
        }
        if (transitions.Count > 1)
            transitions.Sort(static (a, b) => a.AfterTokIdx.CompareTo(b.AfterTokIdx));
        finalState = transitions.Count > 0 ? transitions[^1].State : initial;
        return transitions;
    }

    private static bool ContainsSqlCmdIncludeSentinel(string commentText, IReadOnlySet<string> sentinels)
    {
        foreach (var s in sentinels)
        {
            if (commentText.Contains(s, StringComparison.Ordinal))
                return true;
        }
        return false;
    }

    private static QuotedIdentifierState ResolveQuotedIdentifierStateAt(
        List<(int AfterTokIdx, QuotedIdentifierState State)> transitions,
        QuotedIdentifierState initial,
        int tokIdx)
    {
        var state = initial;
        for (var i = 0; i < transitions.Count; i++)
        {
            if (transitions[i].AfterTokIdx < tokIdx)
                state = transitions[i].State;
            else
                break;
        }
        return state;
    }

    internal static QuotedIdentifierState ScanQuotedIdentifierStateFromText(
        string sql,
        QuotedIdentifierState initial,
        IReadOnlySet<string>? sqlCmdIncludeSentinels,
        CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(sql, SqlFormatDialect.Tsql, cancellationToken);
        return ScanQuotedIdentifierStateFromTokens(tokens, 0, sql.Length, initial, sqlCmdIncludeSentinels: sqlCmdIncludeSentinels);
    }

    internal static QuotedIdentifierState ScanQuotedIdentifierStateFromTokens(
        IReadOnlyList<SqlFormatToken> tokens,
        int startOffset,
        int endOffset,
        QuotedIdentifierState initial,
        IReadOnlyList<int>? sqlCmdIncludeOffsets = null,
        IReadOnlySet<string>? sqlCmdIncludeSentinels = null)
    {
        var state = initial;
        var parenDepth = 0;
        var n = tokens.Count;
        var incIdx = 0;
        if (sqlCmdIncludeOffsets is not null)
        {
            while (incIdx < sqlCmdIncludeOffsets.Count && sqlCmdIncludeOffsets[incIdx] < startOffset)
                incIdx++;
        }

        for (var i = 0; i < n; i++)
        {
            var t = tokens[i];
            if (t.Start + t.Length <= startOffset) continue;
            if (t.Start >= endOffset) break;

            if (sqlCmdIncludeOffsets is not null)
            {
                while (incIdx < sqlCmdIncludeOffsets.Count && sqlCmdIncludeOffsets[incIdx] < t.Start)
                {
                    state = QuotedIdentifierState.Unknown;
                    incIdx++;
                }
            }

            if (t.IsTrivia) continue;
            if (t.IsComment)
            {
                if (sqlCmdIncludeSentinels is { Count: > 0 } && ContainsSqlCmdIncludeSentinel(t.Text, sqlCmdIncludeSentinels))
                    state = QuotedIdentifierState.Unknown;
                continue;
            }
            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == "(") parenDepth++;
                else if (t.Text == ")" && parenDepth > 0) parenDepth--;
                continue;
            }
            if (parenDepth != 0 || t.Kind != SqlTokenKind.Word) continue;
            if (!t.Text.Equals("SET", StringComparison.OrdinalIgnoreCase)) continue;

            // Scan comma-separated SET option list: `SET [opt1,] QUOTED_IDENTIFIER [, opt2] ON|OFF`
            var sawQi = false;
            var j = i + 1;
            while (j < n && tokens[j].Start < endOffset)
            {
                var next = tokens[j];
                if (next.IsTrivia || next.IsComment) { j++; continue; }
                if (next.Kind == SqlTokenKind.Punctuation && next.Text == ",") { j++; continue; }
                if (next.Kind == SqlTokenKind.Word)
                {
                    if (next.Text.Equals("QUOTED_IDENTIFIER", StringComparison.OrdinalIgnoreCase))
                    {
                        sawQi = true;
                        j++;
                        continue;
                    }
                    if (next.Text.Equals("ON", StringComparison.OrdinalIgnoreCase))
                    {
                        if (sawQi) state = QuotedIdentifierState.On;
                        i = j;
                        break;
                    }
                    if (next.Text.Equals("OFF", StringComparison.OrdinalIgnoreCase))
                    {
                        if (sawQi) state = QuotedIdentifierState.Off;
                        i = j;
                        break;
                    }
                    // Other SET options (`ANSI_NULLS`, `NOCOUNT`, etc.) may precede or follow QUOTED_IDENTIFIER
                    if (IsSetOptionWord(next.Text))
                    {
                        j++;
                        continue;
                    }
                }
                if (sawQi) state = QuotedIdentifierState.Unknown;
                break;
            }
        }

        if (sqlCmdIncludeOffsets is not null)
        {
            while (incIdx < sqlCmdIncludeOffsets.Count && sqlCmdIncludeOffsets[incIdx] < endOffset)
            {
                state = QuotedIdentifierState.Unknown;
                incIdx++;
            }
        }

        return state;
    }

    private static bool IsSetOptionWord(string word) =>
        word.Equals("ANSI_DEFAULTS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANSI_NULL_DFLT_OFF", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANSI_NULL_DFLT_ON", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANSI_NULLS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANSI_PADDING", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANSI_WARNINGS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ARITHABORT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ARITHIGNORE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CONCAT_NULL_YIELDS_NULL", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CURSOR_CLOSE_ON_COMMIT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("FMTONLY", StringComparison.OrdinalIgnoreCase)
        || word.Equals("FORCEPLAN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("IMPLICIT_TRANSACTIONS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("NOCOUNT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("NOEXEC", StringComparison.OrdinalIgnoreCase)
        || word.Equals("NUMERIC_ROUNDABORT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("PARSEONLY", StringComparison.OrdinalIgnoreCase)
        || word.Equals("REMOTE_PROC_TRANSACTIONS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SHOWPLAN_ALL", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SHOWPLAN_TEXT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SHOWPLAN_XML", StringComparison.OrdinalIgnoreCase)
        || word.Equals("STATISTICS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("XACT_ABORT", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Determines whether a UTF-16 range <c>[startOffset, endOffset)</c> in a T-SQL document covers
    /// one or more complete statements (aligned to top-level or nested <see cref="TSqlStatement"/>
    /// boundaries, ignoring surrounding whitespace/comments and trailing semicolons). Sub-statement
    /// selections (such as a single column in a SELECT list or a WHERE predicate) return <see langword="false"/>
    /// so range formatting never parses them as standalone scripts or inserts mid-statement semicolons.
    /// </summary>
    internal static bool IsCompleteStatementRange(
        string fullSql,
        int startOffset,
        int endOffset,
        QuotedIdentifierState initialQi,
        CancellationToken cancellationToken)
    {
        // Trim whitespace and comments inside [startOffset, endOffset) to find the exact code span.
        var fullTokens = SqlFormatLexer.Tokenize(fullSql, SqlFormatDialect.Tsql, cancellationToken);
        var codeStart = -1;
        var codeEnd = -1;
        for (var i = 0; i < fullTokens.Count; i++)
        {
            var t = fullTokens[i];
            if (t.Start + t.Length <= startOffset) continue;
            if (t.Start >= endOffset) break;
            if (t.IsTrivia || t.IsComment) continue;
            if (codeStart < 0) codeStart = t.Start;
            codeEnd = t.Start + t.Length;
        }
        if (codeStart < 0 || codeEnd <= codeStart)
            return true; // Comments/whitespace only

        // Split on GO lines and locate all batches overlapping [codeStart, codeEnd).
        var segments = SplitBatchesOnGo(fullSql, cancellationToken);
        var cursor = 0;
        var qi = initialQi;
        var matchedAny = false;

        foreach (var seg in segments)
        {
            var segStart = cursor;
            var segEnd = cursor + seg.Text.Length;
            cursor = segEnd;

            if (seg.IsGoLine) continue;
            if (segEnd <= codeStart)
            {
                qi = ScanQuotedIdentifierStateFromText(seg.Text, qi, null, cancellationToken);
                continue;
            }
            if (segStart >= codeEnd) break;

            if (string.IsNullOrWhiteSpace(seg.Text)) continue;
            if (CheckNestingDepth(seg.Text, seg.StartLine, cancellationToken) is not null)
                return false;

            var overlapStart = Math.Max(codeStart, segStart) - segStart;
            var overlapEnd = Math.Min(codeEnd, segEnd) - segStart;

            // Trim whitespace/comments inside this batch's overlapping slice.
            var relStart = -1;
            var relEnd = -1;
            for (var i = 0; i < fullTokens.Count; i++)
            {
                var t = fullTokens[i];
                if (t.Start < segStart + overlapStart) continue;
                if (t.Start >= segStart + overlapEnd) break;
                if (t.IsTrivia || t.IsComment) continue;
                if (relStart < 0) relStart = t.Start - segStart;
                relEnd = t.Start + t.Length - segStart;
            }
            if (relStart < 0) continue;

            var parser = new TSql180Parser(initialQuotedIdentifiers: qi != QuotedIdentifierState.Off);
            TSqlFragment frag;
            IList<ParseError> errs;
            using (var reader = new StringReader(seg.Text))
                frag = parser.Parse(reader, out errs);

            qi = errs.Count == 0
                ? (BuildQuotedIdentifierTimeline(frag, qi, null, out var nextQi) is not null ? nextQi : qi)
                : ScanQuotedIdentifierStateFromText(seg.Text, qi, null, cancellationToken);

            if (errs.Count > 0 || frag is not TSqlScript script)
                return false;

            var stream = frag.ScriptTokenStream ?? [];
            if (!RangeMatchesStatementList(script, stream, relStart, relEnd))
                return false;

            matchedAny = true;
        }

        return matchedAny;
    }

    private static bool RangeMatchesStatementList(
        TSqlScript script,
        IList<TSqlParserToken> stream,
        int relStart,
        int relEnd)
    {
        // Check every statement list (batch-level and nested inside BEGIN..END, IF/ELSE, WHILE, TRY/CATCH, PROC/FN/TRIGGER)
        // iteratively to see if [relStart, relEnd] spans a contiguous sequence of complete statements.
        var listsToCheck = new Queue<IList<TSqlStatement>>();
        foreach (var b in script.Batches)
            listsToCheck.Enqueue(b.Statements);

        while (listsToCheck.Count > 0)
        {
            var list = listsToCheck.Dequeue();
            if (list.Count == 0) continue;

            var firstMatch = -1;
            var lastMatch = -1;
            var endMatched = false;
            var misaligned = false;

            for (var i = 0; i < list.Count; i++)
            {
                var s = list[i];
                if (s.FirstTokenIndex < 0 || s.LastTokenIndex < s.FirstTokenIndex || s.LastTokenIndex >= stream.Count)
                    continue;

                var stmtStart = stream[s.FirstTokenIndex].Offset;
                var lastTok = stream[s.LastTokenIndex];
                var stmtEnd = lastTok.Offset + (lastTok.Text?.Length ?? 0);

                // Include an immediately following statement-terminating semicolon outside LastTokenIndex if present
                var stmtEndWithSemi = stmtEnd;
                for (var k = s.LastTokenIndex + 1; k < stream.Count; k++)
                {
                    var tt = stream[k].TokenType;
                    if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
                    if (tt == TSqlTokenType.Semicolon)
                        stmtEndWithSemi = stream[k].Offset + (stream[k].Text?.Length ?? 0);
                    break;
                }

                // Also allow a leading `;` before WITH CTE
                var stmtStartWithLeadSemi = stmtStart;
                if (s is StatementWithCtesAndXmlNamespaces { WithCtesAndXmlNamespaces: not null })
                {
                    for (var k = s.FirstTokenIndex - 1; k >= 0; k--)
                    {
                        var tt = stream[k].TokenType;
                        if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
                        if (tt == TSqlTokenType.Semicolon)
                            stmtStartWithLeadSemi = stream[k].Offset;
                        break;
                    }
                }

                if (stmtEndWithSemi <= relStart || stmtStartWithLeadSemi >= relEnd)
                    continue;

                var startOk = relStart == stmtStart || relStart == stmtStartWithLeadSemi;
                var endOk = relEnd == stmtEnd || relEnd == stmtEndWithSemi;

                // If the range is strictly inside this statement, enqueue its child statement lists!
                if (relStart >= stmtStart && relEnd <= stmtEndWithSemi && !(startOk && endOk))
                {
                    EnqueueChildStatementLists(s, listsToCheck);
                    misaligned = true;
                    break;
                }

                if (firstMatch < 0)
                {
                    if (!startOk) { misaligned = true; break; }
                    firstMatch = i;
                }
                if (relEnd <= stmtEndWithSemi)
                {
                    if (!endOk) { misaligned = true; break; }
                    lastMatch = i;
                    endMatched = true;
                    break;
                }
                lastMatch = i;
            }

            if (!misaligned && firstMatch >= 0 && lastMatch >= firstMatch && endMatched)
                return true;
        }

        return false;
    }

    private static void EnqueueChildStatementLists(TSqlStatement s, Queue<IList<TSqlStatement>> queue)
    {
        switch (s)
        {
            case BeginEndBlockStatement b when b.StatementList?.Statements is { Count: > 0 }:
                queue.Enqueue(b.StatementList.Statements);
                break;
            case IfStatement ifs:
                if (ifs.ThenStatement is not null) queue.Enqueue([ifs.ThenStatement]);
                if (ifs.ElseStatement is not null) queue.Enqueue([ifs.ElseStatement]);
                break;
            case WhileStatement ws when ws.Statement is not null:
                queue.Enqueue([ws.Statement]);
                break;
            case TryCatchStatement tc:
                if (tc.TryStatements?.Statements is { Count: > 0 }) queue.Enqueue(tc.TryStatements.Statements);
                if (tc.CatchStatements?.Statements is { Count: > 0 }) queue.Enqueue(tc.CatchStatements.Statements);
                break;
            case ProcedureStatementBody proc when proc.StatementList?.Statements is { Count: > 0 }:
                queue.Enqueue(proc.StatementList.Statements);
                break;
            case FunctionStatementBody fn when fn.StatementList?.Statements is { Count: > 0 }:
                queue.Enqueue(fn.StatementList.Statements);
                break;
            case TriggerStatementBody trg when trg.StatementList?.Statements is { Count: > 0 }:
                queue.Enqueue(trg.StatementList.Statements);
                break;
        }
    }

    // ── GO Batch Splitter ──

    private sealed record BatchSegment(
        bool IsGoLine,
        string Text,
        int StartLine,
        string? GoKeyword = null,
        string? GoCount = null,
        IReadOnlyList<string>? GoTrailingComments = null);

    private static List<BatchSegment> SplitBatchesOnGo(string sql, CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(sql, SqlFormatDialect.Tsql, cancellationToken);
        var goLines = new List<(int LineStartOffset, int LineEndOffset, int Line, string GoWord, string? Count, IReadOnlyList<string>? Comments)>();

        var idx = 0;
        while (idx < tokens.Count)
        {
            var lineStartIdx = idx;
            var lineEndIdx = idx;
            while (lineEndIdx < tokens.Count && tokens[lineEndIdx].Kind != SqlTokenKind.Newline)
                lineEndIdx++;

            // Inspect tokens on this line [lineStartIdx..lineEndIdx)
            var sig = new List<SqlFormatToken>(4);
            for (var k = lineStartIdx; k < lineEndIdx; k++)
            {
                if (tokens[k].Kind != SqlTokenKind.Whitespace)
                    sig.Add(tokens[k]);
            }

            if (sig.Count >= 1
                && sig[0].Kind == SqlTokenKind.Word
                && sig[0].Text.Equals("GO", StringComparison.OrdinalIgnoreCase))
            {
                string? count = null;
                var commentStart = 1;
                if (sig.Count >= 2 && sig[1].Kind == SqlTokenKind.Number && IsAsciiDigits(sig[1].Text))
                {
                    count = sig[1].Text;
                    commentStart = 2;
                }

                var validGo = true;
                List<string>? comments = null;
                for (var c = commentStart; c < sig.Count; c++)
                {
                    if (!sig[c].IsComment)
                    {
                        validGo = false;
                        break;
                    }
                    comments ??= [];
                    comments.Add(sig[c].Text);
                }

                if (validGo)
                {
                    var startOff = tokens[lineStartIdx].Start;
                    var endOff = lineEndIdx < tokens.Count
                        ? tokens[lineEndIdx].Start + tokens[lineEndIdx].Length
                        : sql.Length;
                    goLines.Add((startOff, endOff, sig[0].Line, sig[0].Text, count, comments));
                }
            }

            idx = lineEndIdx + 1;
        }

        var result = new List<BatchSegment>();
        var cursor = 0;
        var currentLine = 1;

        foreach (var go in goLines)
        {
            if (go.LineStartOffset > cursor)
            {
                var batchSql = sql[cursor..go.LineStartOffset];
                result.Add(new BatchSegment(false, batchSql, currentLine));
                currentLine += CountNewlines(batchSql);
            }
            result.Add(new BatchSegment(true, sql[go.LineStartOffset..go.LineEndOffset], go.Line, go.GoWord, go.Count, go.Comments));
            cursor = go.LineEndOffset;
            currentLine = go.Line + 1;
        }

        if (cursor < sql.Length)
        {
            result.Add(new BatchSegment(false, sql[cursor..], currentLine));
        }

        return result;
    }

    private static Doc FormatGoLine(
        BatchSegment seg,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        IReadOnlySet<string> disabledRules,
        string sentinelPrefix,
        List<DeclaredTokenEdit> declaredEdits)
    {
        var goWord = seg.GoKeyword ?? "GO";
        if (classes.Casing && !disabledRules.Contains("goCase"))
        {
            goWord = TsqlCasingRules.ApplyCase3(goWord, options.GoCase);
        }

        var text = string.IsNullOrEmpty(seg.GoCount) ? goWord : $"{goWord} {seg.GoCount}";
        if (seg.GoTrailingComments is not { Count: > 0 })
            return Doc.Text(text);

        var parts = new List<Doc>(1 + seg.GoTrailingComments.Count) { Doc.Text(text) };
        for (var i = 0; i < seg.GoTrailingComments.Count; i++)
        {
            var rawComment = seg.GoTrailingComments[i];
            var isLast = i == seg.GoTrailingComments.Count - 1;
            var comment = TsqlTokenStream.NormalizeStandaloneComment(
                rawComment,
                isBlockComment: rawComment.StartsWith("/*", StringComparison.Ordinal),
                allowStyleConversion: isLast,
                options,
                classes,
                disabledRules,
                sentinelPrefix,
                declaredEdits);
            parts.Add(Doc.LineSuffix(comment, i == 0 ? options.TrailCommentGap : 1, comment.StartsWith("--", StringComparison.Ordinal)));
        }

        return Doc.Concat(parts);
    }

    private static string? FindNextWord(IReadOnlyList<SqlFormatToken> tokens, int start)
    {
        for (var i = start; i < tokens.Count; i++)
        {
            if (tokens[i].IsTrivia || tokens[i].IsComment) continue;
            return tokens[i].Kind == SqlTokenKind.Word ? tokens[i].Text : null;
        }
        return null;
    }

    private static bool IsAsciiDigits(string text)
    {
        if (string.IsNullOrEmpty(text)) return false;
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] is < '0' or > '9') return false;
        }
        return true;
    }

    private static int CountNewlines(ReadOnlySpan<char> text)
    {
        var n = 0;
        for (var i = 0; i < text.Length; i++)
            if (text[i] == '\n') n++;
        return n;
    }

    private static string TrimOuterBlankLines(string text)
    {
        var firstNonBlankStart = -1;
        var lastNonBlankEnd = -1;
        var pos = 0;
        while (pos < text.Length)
        {
            var lineStart = pos;
            while (pos < text.Length && text[pos] is not ('\r' or '\n')) pos++;
            var lineEnd = pos;
            if (!text.AsSpan(lineStart, lineEnd - lineStart).IsWhiteSpace())
            {
                if (firstNonBlankStart < 0) firstNonBlankStart = lineStart;
                lastNonBlankEnd = lineEnd;
            }
            if (pos < text.Length)
            {
                if (text[pos] == '\r' && pos + 1 < text.Length && text[pos + 1] == '\n') pos += 2;
                else pos++;
            }
        }
        return firstNonBlankStart < 0 ? string.Empty : text[firstNonBlankStart..lastNonBlankEnd];
    }

    private sealed class ParserPair
    {
        private TSql180Parser? qiOn;
        private TSql180Parser? qiOff;

        public TSql180Parser Get(bool initialQuotedIdentifiers) =>
            initialQuotedIdentifiers
                ? (qiOn ??= new TSql180Parser(initialQuotedIdentifiers: true))
                : (qiOff ??= new TSql180Parser(initialQuotedIdentifiers: false));
    }
}
