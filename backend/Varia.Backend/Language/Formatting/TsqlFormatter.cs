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
    public const int MaxParseElseIfChainDepth = 1_000;
    public const int MaxParseOperatorChainLength = 50_000;
    public const int MaxParsePendingJoinDepth = 128;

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
        IReadOnlySet<string>? sqlCmdIncludeSentinels = null,
        bool suppressFinalSemicolon = false,
        bool initialCatalogInvalidatedByUse = false)
    {
        cancellationToken.ThrowIfCancellationRequested();

        if (string.IsNullOrEmpty(maskedSql))
        {
            return new DialectFormatOutput(maskedSql, [], [], [], [], HadParseErrors: false);
        }

        // ScriptDom's recursive-descent parser can overflow 512 KB / 1 MB ThreadPool stacks on deeply
        // nested expressions or long operator chains; always execute on the dedicated 32 MB format worker.
        return TsqlScopeReader.RunOnFormatThread(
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
                sqlCmdIncludeSentinels,
                suppressFinalSemicolon,
                initialCatalogInvalidatedByUse),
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
        IReadOnlySet<string>? sqlCmdIncludeSentinels,
        bool suppressFinalSemicolon,
        bool initialCatalogInvalidatedByUse)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var declaredEdits = new List<DeclaredTokenEdit>();
        var conflicts = new List<FormatSqlConflict>();
        var skippedSpans = new List<FormatSqlSkippedSpan>();
        var ambiguous = new List<string>();
        var ambiguousSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var extraInactive = new List<FormatSqlInactiveRule>();
        var qualifyDefaultSchemaUnresolved = false;
        var qualifyColumnsPartialMetadata = false;
        var catalogInvalidatedByUse = initialCatalogInvalidatedByUse;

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

        var lastNonEmptyBatchIdx = -1;
        for (var idx = segments.Count - 1; idx >= 0; idx--)
        {
            if (!segments[idx].IsGoLine && !string.IsNullOrWhiteSpace(segments[idx].Text))
            {
                lastNonEmptyBatchIdx = idx;
                break;
            }
        }

        for (var segIdx = 0; segIdx < segments.Count; segIdx++)
        {
            var seg = segments[segIdx];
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

            var effectiveBatchMetadata = catalogInvalidatedByUse ? null : metadata;
            var batchResult = FormatBatch(
                seg.Text,
                seg.StartLine,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                printConfig,
                effectiveBatchMetadata,
                currentQiState,
                sqlCmdIncludeSentinels,
                parsers,
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                ambiguousSeen,
                ref qualifyDefaultSchemaUnresolved,
                ref qualifyColumnsPartialMetadata,
                ref catalogInvalidatedByUse,
                suppressFinalSemicolon: suppressFinalSemicolon && segIdx == lastNonEmptyBatchIdx,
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

        void AddExtraInactive(string rule, string reason)
        {
            for (var k = 0; k < extraInactive.Count; k++)
            {
                if (string.Equals(extraInactive[k].Rule, rule, StringComparison.Ordinal))
                    return;
            }
            extraInactive.Add(new FormatSqlInactiveRule(rule, reason));
        }

        if (qualifyDefaultSchemaUnresolved)
        {
            AddExtraInactive("qualifyDefaultSchema", "requiresMetadata");
        }

        if (qualifyColumnsPartialMetadata)
        {
            AddExtraInactive("qualifyColumns", "requiresMetadata");
            conflicts.Add(new FormatSqlConflict(
                "qualifyColumns",
                "Catalog column metadata reached the 131,072-column cap; columns on truncated tables were left unqualified."));
        }

        if (catalogInvalidatedByUse && enabledClasses.Rewrite)
        {
            if (options.QualifyColumns == "qualify" && !disabledRules.Contains("qualifyColumns"))
                AddExtraInactive("qualifyColumns", "requiresMetadata");
            if (options.AutoGenAliases != "preserve" && !disabledRules.Contains("autoGenAliases"))
                AddExtraInactive("autoGenAliases", "requiresMetadata");
            if (options.QualifyDefaultSchema == "connectionDefault" && !disabledRules.Contains("qualifyDefaultSchema"))
                AddExtraInactive("qualifyDefaultSchema", "requiresMetadata");
            if (options.IdentCase != "preserve" && !disabledRules.Contains("identCase"))
                AddExtraInactive("identCase", "requiresMetadata");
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
        ref bool qualifyColumnsPartialMetadata,
        ref bool catalogInvalidatedByUse,
        bool suppressFinalSemicolon,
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
                ref qualifyColumnsPartialMetadata,
                ref catalogInvalidatedByUse,
                out var recoveredQi,
                cancellationToken);
            if (recoveredDeep is not null)
                return new BatchFormatOutcome(recoveredDeep, null, recoveredQi);

            if (metadata is not null && !catalogInvalidatedByUse)
            {
                var skippedDb = ScanLastUseDatabaseFromText(batchText, cancellationToken);
                if (!string.IsNullOrEmpty(skippedDb) && !string.Equals(skippedDb, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
                    catalogInvalidatedByUse = true;
            }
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
                ref qualifyColumnsPartialMetadata,
                ref catalogInvalidatedByUse,
                out var recoveredQi,
                cancellationToken);
            if (recovered is not null)
            {
                return new BatchFormatOutcome(recovered, null, recoveredQi);
            }

            if (metadata is not null && !catalogInvalidatedByUse)
            {
                var skippedDb = ScanLastUseDatabaseFromText(batchText, cancellationToken);
                if (!string.IsNullOrEmpty(skippedDb) && !string.Equals(skippedDb, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
                    catalogInvalidatedByUse = true;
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
            batchDoc = printer.FormatBatchStatements(allStatements, suppressFinalSemicolon);
        }
        else
        {
            batchDoc = ctx.EmitFragmentTokensPreserving(fragment);
        }

        if (scopeRules.QualifyDefaultSchemaUnresolved)
            qualifyDefaultSchemaUnresolved = true;
        if (scopeRules.QualifyColumnsPartialMetadata)
            qualifyColumnsPartialMetadata = true;
        if (ctx.CatalogInvalidatedByUse)
            catalogInvalidatedByUse = true;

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
        ref bool qualifyColumnsPartialMetadata,
        ref bool catalogInvalidatedByUse,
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
                if (metadata is not null && !catalogInvalidatedByUse)
                {
                    var skippedDb = ScanLastUseDatabaseFromText(sliceText, cancellationToken);
                    if (!string.IsNullOrEmpty(skippedDb) && !string.Equals(skippedDb, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
                        catalogInvalidatedByUse = true;
                }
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
                var effectiveSliceMeta = catalogInvalidatedByUse ? null : metadata;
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
                    effectiveSliceMeta,
                    casing,
                    declaredEdits,
                    streamList,
                    tokIdx => ResolveQuotedIdentifierStateAt(qiTimeline, startSliceQi, tokIdx));
                var scopeRules = new TsqlScopeAndRewriteRules(options, enabledClasses, disabledRules, effectiveSliceMeta, frag);
                var ctx = new TsqlDocContext(stream, options, enabledClasses, behavior, disabledRules, printConfig, sentinelPrefix, effectiveSliceMeta, casing, identifiers, scopeRules, declaredEdits, conflicts, skippedSpans, cancellationToken);
                var printer = new TsqlStatementPrinter(ctx);
                var stmts = new List<TSqlStatement>();
                foreach (var b in script.Batches) stmts.AddRange(b.Statements);
                parts.Add(printer.FormatBatchStatements(stmts));
                if (scopeRules.QualifyDefaultSchemaUnresolved)
                    qualifyDefaultSchemaUnresolved = true;
                if (scopeRules.QualifyColumnsPartialMetadata)
                    qualifyColumnsPartialMetadata = true;
                if (ctx.CatalogInvalidatedByUse)
                    catalogInvalidatedByUse = true;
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
                if (metadata is not null && !catalogInvalidatedByUse)
                {
                    var skippedDb = ScanLastUseDatabaseFromText(sliceText, cancellationToken);
                    if (!string.IsNullOrEmpty(skippedDb) && !string.Equals(skippedDb, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
                        catalogInvalidatedByUse = true;
                }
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
        var opChainByParen = new int[MaxParseParenDepth + 2];
        var pendingJoinByParen = new int[MaxParseParenDepth + 2];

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
                    opChainByParen[parenDepth] = 0;
                    pendingJoinByParen[parenDepth] = 0;
                }
                else if (t.Text == ")")
                {
                    if (parenDepth > 0) parenDepth--;
                }
                else if (t.Text == ";")
                {
                    consecutiveIfWhile = 0;
                    opChainByParen[parenDepth] = 0;
                    pendingJoinByParen[parenDepth] = 0;
                }
                else if (t.Text == ",")
                {
                    opChainByParen[parenDepth] = 0;
                }
                continue;
            }

            if (t.Kind == SqlTokenKind.Operator)
            {
                if (t.Text is "+" or "-" or "*" or "/" or "%" or "&" or "|" or "^" or "||")
                {
                    if (++opChainByParen[parenDepth] > MaxParseOperatorChainLength)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL chains binary operators deeper than {MaxParseOperatorChainLength}.";
                    }
                }
                continue;
            }

            if (t.Kind != SqlTokenKind.Word) continue;

            if (t.Text.Equals("AND", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("OR", StringComparison.OrdinalIgnoreCase))
            {
                if (++opChainByParen[parenDepth] > MaxParseOperatorChainLength)
                {
                    var line = baseLine + Math.Max(0, t.Line - 1);
                    return $"Line {line}, column {t.Column}: SQL chains boolean operators deeper than {MaxParseOperatorChainLength}.";
                }
                continue;
            }

            if (t.Text.Equals("JOIN", StringComparison.OrdinalIgnoreCase))
            {
                var prevWord = FindPrevWord(tokens, i - 1);
                // Only `CROSS JOIN` omits an `ON` clause; `INNER/LEFT/RIGHT/FULL/HASH/LOOP/MERGE/REMOTE JOIN`
                // all require `ON` and can form deeply right-nested join trees in ScriptDom.
                var isNoOnJoin = prevWord is not null
                    && prevWord.Equals("CROSS", StringComparison.OrdinalIgnoreCase);
                if (!isNoOnJoin)
                {
                    if (++pendingJoinByParen[parenDepth] > MaxParsePendingJoinDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL right-nests JOIN clauses deeper than {MaxParsePendingJoinDepth}.";
                    }
                }
                opChainByParen[parenDepth] = 0;
                continue;
            }

            if (t.Text.Equals("ON", StringComparison.OrdinalIgnoreCase))
            {
                if (pendingJoinByParen[parenDepth] > 0)
                    pendingJoinByParen[parenDepth]--;
                opChainByParen[parenDepth] = 0;
                continue;
            }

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
                opChainByParen[parenDepth] = 0;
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
                    // ScriptDom recurses on right-recursive `ELSE IF` ladders; bound chain depth per enclosing block
                    // generously enough for large real-world ladders (e.g. 300 branches) while still stopping 2k+ bombs.
                    if (++elseIfChainByBlock[blockDepth] > MaxParseElseIfChainDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL chains ELSE IF branches deeper than {MaxParseElseIfChainDepth}.";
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
                opChainByParen[parenDepth] = 0;
            }
            else if (IsStatementStarterKeyword(t.Text))
            {
                // Table hints (`JOIN t1 WITH (NOLOCK)`) and join hints (`INNER MERGE JOIN`) are NOT statement boundaries!
                if (t.Text.Equals("WITH", StringComparison.OrdinalIgnoreCase))
                {
                    var nextSig = FindNextSignificantToken(tokens, i + 1);
                    if (nextSig is { Kind: SqlTokenKind.Punctuation, Text: "(" })
                        continue;
                }
                else if (t.Text.Equals("MERGE", StringComparison.OrdinalIgnoreCase))
                {
                    var nextWord = FindNextWord(tokens, i + 1);
                    if (nextWord is not null && nextWord.Equals("JOIN", StringComparison.OrdinalIgnoreCase))
                        continue;
                }
                if (parenDepth == 0) consecutiveIfWhile = 0;
                opChainByParen[parenDepth] = 0;
                pendingJoinByParen[parenDepth] = 0;
            }
            else if (IsClauseBoundaryKeyword(t.Text))
            {
                opChainByParen[parenDepth] = 0;
                if (t.Text.Equals("WHERE", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("GROUP", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("HAVING", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("ORDER", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("UNION", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("OPTION", StringComparison.OrdinalIgnoreCase))
                {
                    pendingJoinByParen[parenDepth] = 0;
                }
            }
        }

        return null;
    }

    private static bool IsStatementStarterKeyword(string word) =>
        word.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DELETE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("MERGE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SET", StringComparison.OrdinalIgnoreCase)
        || word.Equals("PRINT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RETURN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("BREAK", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CONTINUE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("EXEC", StringComparison.OrdinalIgnoreCase)
        || word.Equals("EXECUTE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DECLARE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RAISERROR", StringComparison.OrdinalIgnoreCase)
        || word.Equals("THROW", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ROLLBACK", StringComparison.OrdinalIgnoreCase)
        || word.Equals("COMMIT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SAVE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("GOTO", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WAITFOR", StringComparison.OrdinalIgnoreCase)
        || word.Equals("TRUNCATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("OPEN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("FETCH", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CLOSE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DEALLOCATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CREATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ALTER", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DROP", StringComparison.OrdinalIgnoreCase)
        || word.Equals("GRANT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("REVOKE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DENY", StringComparison.OrdinalIgnoreCase)
        || word.Equals("USE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DBCC", StringComparison.OrdinalIgnoreCase)
        || word.Equals("BACKUP", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RESTORE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CHECKPOINT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("KILL", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RECONFIGURE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SHUTDOWN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ENABLE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DISABLE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RECEIVE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SEND", StringComparison.OrdinalIgnoreCase)
        || word.Equals("BULK", StringComparison.OrdinalIgnoreCase)
        || word.Equals("REVERT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WITH", StringComparison.OrdinalIgnoreCase);

    private static bool IsClauseBoundaryKeyword(string word) =>
        word.Equals("FROM", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WHERE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("GROUP", StringComparison.OrdinalIgnoreCase)
        || word.Equals("HAVING", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ORDER", StringComparison.OrdinalIgnoreCase)
        || word.Equals("UNION", StringComparison.OrdinalIgnoreCase)
        || word.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("VALUES", StringComparison.OrdinalIgnoreCase)
        || word.Equals("INTO", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WHEN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("THEN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ELSE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("OPTION", StringComparison.OrdinalIgnoreCase);

    private static SqlFormatToken? FindNextSignificantToken(IReadOnlyList<SqlFormatToken> tokens, int start)
    {
        for (var i = start; i < tokens.Count; i++)
        {
            if (tokens[i].IsTrivia || tokens[i].IsComment) continue;
            return tokens[i];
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

    internal static string? ScanLastUseDatabaseFromText(string sql, CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(sql, SqlFormatDialect.Tsql, cancellationToken);
        return ScanLastUseDatabaseFromTokens(tokens, 0, sql.Length);
    }

    internal static string? ScanLastUseDatabaseFromTokens(
        IReadOnlyList<SqlFormatToken> tokens,
        int startOffset,
        int endOffset)
    {
        string? lastDb = null;
        var parenDepth = 0;
        SqlFormatToken? prevSig = null;

        for (var i = 0; i < tokens.Count; i++)
        {
            var t = tokens[i];
            if (t.Start >= endOffset) break;
            if (t.Start + t.Length <= startOffset || t.IsTrivia || t.IsComment) continue;

            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == "(") parenDepth++;
                else if (t.Text == ")" && parenDepth > 0) parenDepth--;
                prevSig = t;
                continue;
            }

            if (parenDepth == 0
                && t.Kind == SqlTokenKind.Word
                && t.Text.Equals("USE", StringComparison.OrdinalIgnoreCase)
                && prevSig is not { Kind: SqlTokenKind.Punctuation, Text: "." })
            {
                var next = FindNextSignificantToken(tokens, i + 1);
                if (next is { Start: var nextStart } && nextStart < endOffset)
                {
                    if (next.Value.Kind == SqlTokenKind.Word)
                    {
                        lastDb = next.Value.Text;
                    }
                    else if (next.Value.Kind == SqlTokenKind.QuotedIdentifier && next.Value.Text.Length >= 2)
                    {
                        var raw = next.Value.Text;
                        if (raw[0] == '[' && raw[^1] == ']')
                            lastDb = raw[1..^1].Replace("]]", "]", StringComparison.Ordinal);
                        else if (raw[0] == '"' && raw[^1] == '"')
                            lastDb = raw[1..^1].Replace("\"\"", "\"", StringComparison.Ordinal);
                    }
                }
            }

            prevSig = t;
        }

        return lastDb;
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
        IReadOnlySet<string>? sqlCmdIncludeSentinels = null,
        int startTokenIndex = 0)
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

        for (var i = Math.Max(0, startTokenIndex); i < n; i++)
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

        // Split on GO lines and locate all batches overlapping [codeStart, codeEnd) using a single forward
        // token cursor (O(tokens) total instead of O(batches × tokens)) and local statement-window slicing
        // on large batches so single-line range checks never parse a 500 KB batch.
        var segments = SplitBatchesOnGo(fullSql, cancellationToken);
        var cursor = 0;
        var tokCursor = 0;
        var qi = initialQi;
        var matchedAny = false;
        var parsers = new ParserPair();

        foreach (var seg in segments)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var segStart = cursor;
            var segEnd = cursor + seg.Text.Length;
            cursor = segEnd;

            // Advance shared forward token cursor to the start of this segment
            while (tokCursor < fullTokens.Count && fullTokens[tokCursor].Start + fullTokens[tokCursor].Length <= segStart)
                tokCursor++;

            if (seg.IsGoLine) continue;
            if (segEnd <= codeStart)
            {
                qi = ScanQuotedIdentifierStateFromTokens(fullTokens, segStart, segEnd, qi, startTokenIndex: tokCursor);
                continue;
            }
            if (segStart >= codeEnd) break;

            if (string.IsNullOrWhiteSpace(seg.Text)) continue;

            var overlapAbsStart = Math.Max(codeStart, segStart);
            var overlapAbsEnd = Math.Min(codeEnd, segEnd);

            // Trim whitespace/comments inside this batch's overlapping slice via the forward cursor.
            var relAbsStart = -1;
            var relAbsEnd = -1;
            var scanIdx = tokCursor;
            while (scanIdx < fullTokens.Count && fullTokens[scanIdx].Start < overlapAbsEnd)
            {
                var t = fullTokens[scanIdx++];
                if (t.Start + t.Length <= overlapAbsStart) continue;
                if (t.IsTrivia || t.IsComment) continue;
                if (relAbsStart < 0) relAbsStart = t.Start;
                relAbsEnd = t.Start + t.Length;
            }
            if (relAbsStart < 0) continue;

            // For large single batches, extract only the enclosing top-level `;`-bounded statement window
            // around [relAbsStart, relAbsEnd) so one-line range checks parse ~100 bytes instead of 500 KB!
            var parseAbsStart = segStart;
            var parseAbsEnd = segEnd;
            if (seg.Text.Length > 4_096 && (relAbsEnd - relAbsStart) < seg.Text.Length / 2)
            {
                TryNarrowToEnclosingStatementWindow(fullTokens, tokCursor, segStart, segEnd, relAbsStart, relAbsEnd, out parseAbsStart, out parseAbsEnd);
            }

            var parseSlice = parseAbsStart == segStart && parseAbsEnd == segEnd
                ? seg.Text
                : fullSql[parseAbsStart..parseAbsEnd];
            if (CheckNestingDepth(parseSlice, seg.StartLine, cancellationToken) is not null)
                return false;

            var sliceQi = parseAbsStart > segStart
                ? ScanQuotedIdentifierStateFromTokens(fullTokens, segStart, parseAbsStart, qi, startTokenIndex: tokCursor)
                : qi;

            var parser = parsers.Get(sliceQi != QuotedIdentifierState.Off);
            TSqlFragment frag;
            IList<ParseError> errs;
            using (var reader = new StringReader(parseSlice))
                frag = parser.Parse(reader, out errs);

            qi = ScanQuotedIdentifierStateFromTokens(fullTokens, segStart, segEnd, qi, startTokenIndex: tokCursor);

            if (errs.Count > 0 || frag is not TSqlScript script)
                return false;

            var stream = frag.ScriptTokenStream ?? [];
            if (!RangeMatchesStatementList(script, stream, relAbsStart - parseAbsStart, relAbsEnd - parseAbsStart))
                return false;

            matchedAny = true;
        }

        return matchedAny;
    }

    private static void TryNarrowToEnclosingStatementWindow(
        IReadOnlyList<SqlFormatToken> fullTokens,
        int segTokStart,
        int segStart,
        int segEnd,
        int relAbsStart,
        int relAbsEnd,
        out int windowStart,
        out int windowEnd)
    {
        windowStart = segStart;
        windowEnd = segEnd;

        // Track paren and BEGIN/CASE..END depth across the segment so we ONLY cut at top-level `;`
        // outside every compound block and never split `IF ...; ELSE ...`!
        var parenDepth = 0;
        var blockDepth = 0;
        var lastTopLevelSemiEnd = segStart;
        var foundEnd = false;

        for (var i = segTokStart; i < fullTokens.Count; i++)
        {
            var t = fullTokens[i];
            if (t.Start >= segEnd) break;
            if (t.IsTrivia || t.IsComment) continue;

            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == "(") parenDepth++;
                else if (t.Text == ")" && parenDepth > 0) parenDepth--;
                else if (t.Text == ";" && parenDepth == 0 && blockDepth == 0)
                {
                    var nextWord = FindNextWord(fullTokens, i + 1);
                    var followedByElse = nextWord is not null && nextWord.Equals("ELSE", StringComparison.OrdinalIgnoreCase);
                    if (!followedByElse)
                    {
                        var semiEnd = t.Start + t.Length;
                        if (semiEnd <= relAbsStart)
                        {
                            lastTopLevelSemiEnd = semiEnd;
                        }
                        else if (semiEnd >= relAbsEnd)
                        {
                            windowStart = lastTopLevelSemiEnd;
                            windowEnd = semiEnd;
                            foundEnd = true;
                            break;
                        }
                    }
                }
                continue;
            }

            if (t.Kind != SqlTokenKind.Word) continue;
            if (t.Text.Equals("BEGIN", StringComparison.OrdinalIgnoreCase))
            {
                var nextWord = FindNextWord(fullTokens, i + 1);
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
                var nextWord = FindNextWord(fullTokens, i + 1);
                if (nextWord is null || !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase))
                {
                    if (blockDepth > 0) blockDepth--;
                }
            }
        }

        if (!foundEnd && lastTopLevelSemiEnd > segStart)
        {
            windowStart = lastTopLevelSemiEnd;
        }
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

                // Also allow ending immediately BEFORE the statement's own trailing semicolon
                // (e.g. selecting `SELECT a, b FROM dbo.t` without its trailing `;`).
                var stmtEndWithoutSemi = stmtEnd;
                if (lastTok.TokenType == TSqlTokenType.Semicolon)
                {
                    for (var k = s.LastTokenIndex - 1; k >= s.FirstTokenIndex; k--)
                    {
                        var tt = stream[k].TokenType;
                        if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
                        stmtEndWithoutSemi = stream[k].Offset + (stream[k].Text?.Length ?? 0);
                        break;
                    }
                }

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
                var endOk = relEnd == stmtEnd || relEnd == stmtEndWithSemi || relEnd == stmtEndWithoutSemi;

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
