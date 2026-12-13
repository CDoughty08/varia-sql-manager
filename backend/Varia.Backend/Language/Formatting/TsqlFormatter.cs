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
        SqlFormatCatalogMetadata? metadata = null)
    {
        cancellationToken.ThrowIfCancellationRequested();

        if (string.IsNullOrEmpty(maskedSql))
        {
            return new DialectFormatOutput(maskedSql, [], [], [], [], HadParseErrors: false);
        }

        var declaredEdits = new List<DeclaredTokenEdit>();
        var conflicts = new List<FormatSqlConflict>();
        var skippedSpans = new List<FormatSqlSkippedSpan>();
        var ambiguous = new List<string>();
        var ambiguousSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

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
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                ambiguousSeen,
                cancellationToken);

            if (batchResult.AbortError is not null)
            {
                return new DialectFormatOutput(
                    maskedSql,
                    declaredEdits,
                    conflicts,
                    skippedSpans,
                    ambiguous,
                    HadParseErrors: true,
                    ParseErrorMessage: batchResult.AbortError);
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

        if (rootParts.Count == 0)
        {
            return new DialectFormatOutput(
                behavior.TrimTrailingWhitespace ? string.Empty : maskedSql,
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                HadParseErrors: false);
        }

        var printed = SqlFormatCore.Print(Doc.Concat(rootParts), printConfig, cancellationToken);
        return new DialectFormatOutput(
            printed.Text,
            declaredEdits,
            conflicts,
            skippedSpans,
            ambiguous,
            HadParseErrors: false);
    }

    private sealed record BatchFormatOutcome(Doc Doc, string? AbortError);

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
        List<DeclaredTokenEdit> declaredEdits,
        List<FormatSqlConflict> conflicts,
        List<FormatSqlSkippedSpan> skippedSpans,
        List<string> ambiguous,
        HashSet<string> ambiguousSeen,
        CancellationToken cancellationToken)
    {
        var parser = new TSql180Parser(initialQuotedIdentifiers: true);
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

            if (behavior.ParseFailurePolicy is "abort" or "casingOnly")
            {
                return new BatchFormatOutcome(Doc.Empty, errMsg);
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
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                ambiguousSeen,
                cancellationToken);
            if (recovered is not null)
            {
                return new BatchFormatOutcome(recovered, null);
            }

            var endLine = batchStartLine + CountNewlines(batchText);
            skippedSpans.Add(new FormatSqlSkippedSpan("parseError", batchStartLine, endLine, errMsg));
            return new BatchFormatOutcome(Doc.Verbatim(TrimOuterBlankLines(batchText)), null);
        }

        var tokenStreamList = fragment.ScriptTokenStream ?? [];
        var stream = new TsqlTokenStream(tokenStreamList, options, enabledClasses, disabledRules, sentinelPrefix, declaredEdits);
        var casing = new TsqlCasingRules(options, enabledClasses, disabledRules, tokenStreamList, fragment);
        var identifiers = new TsqlIdentifierRules(options, enabledClasses, disabledRules, sentinelPrefix, metadata, casing, declaredEdits);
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

        foreach (var col in scopeRules.AmbiguousColumns)
        {
            if (ambiguousSeen.Add(col)) ambiguous.Add(col);
        }

        return new BatchFormatOutcome(batchDoc, null);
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
        List<DeclaredTokenEdit> declaredEdits,
        List<FormatSqlConflict> conflicts,
        List<FormatSqlSkippedSpan> skippedSpans,
        List<string> ambiguous,
        HashSet<string> ambiguousSeen,
        CancellationToken cancellationToken)
    {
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
        var parser = new TSql180Parser(initialQuotedIdentifiers: true);

        foreach (var (sliceText, startLine) in slices)
        {
            TSqlFragment frag;
            IList<ParseError> errs;
            using (var r = new StringReader(sliceText))
                frag = parser.Parse(r, out errs);

            if (parts.Count > 0)
            {
                var blanks = Math.Min(options.BlankBetweenStatements, options.MaxBlankLines);
                parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            }

            if (errs.Count == 0 && frag is TSqlScript script)
            {
                anyParsed = true;
                var streamList = frag.ScriptTokenStream ?? [];
                var stream = new TsqlTokenStream(streamList, options, enabledClasses, disabledRules, sentinelPrefix, declaredEdits);
                var casing = new TsqlCasingRules(options, enabledClasses, disabledRules, streamList, frag);
                var identifiers = new TsqlIdentifierRules(options, enabledClasses, disabledRules, sentinelPrefix, metadata, casing, declaredEdits);
                var scopeRules = new TsqlScopeAndRewriteRules(options, enabledClasses, disabledRules, metadata, frag);
                var ctx = new TsqlDocContext(stream, options, enabledClasses, behavior, disabledRules, printConfig, sentinelPrefix, metadata, casing, identifiers, scopeRules, declaredEdits, conflicts, skippedSpans, cancellationToken);
                var printer = new TsqlStatementPrinter(ctx);
                var stmts = new List<TSqlStatement>();
                foreach (var b in script.Batches) stmts.AddRange(b.Statements);
                parts.Add(printer.FormatBatchStatements(stmts));
                foreach (var col in scopeRules.AmbiguousColumns)
                {
                    if (ambiguousSeen.Add(col)) ambiguous.Add(col);
                }
            }
            else
            {
                var endLine = startLine + CountNewlines(sliceText);
                var msg = errs.Count > 0
                    ? $"Line {startLine + Math.Max(0, errs[0].Line - 1)}, column {errs[0].Column}: {errs[0].Message}"
                    : "SQL statement could not be parsed.";
                skippedSpans.Add(new FormatSqlSkippedSpan("parseError", startLine, endLine, msg));
                parts.Add(Doc.Verbatim(TrimOuterBlankLines(sliceText)));
            }
        }

        return anyParsed ? Doc.Concat(parts) : null;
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
}
