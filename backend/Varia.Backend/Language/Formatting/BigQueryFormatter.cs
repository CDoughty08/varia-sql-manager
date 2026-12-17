using System.Text;
using Varia.Backend.BigQuery;
using Varia.Backend.Language.Formatting.BigQueryFormatterRules;

namespace Varia.Backend.Language.Formatting;

/// <summary>
/// Full BigQuery / GoogleSQL CST + Doc-IR formatter plugging into <see cref="ISqlDialectFormatter"/>.
/// Built directly over <see cref="GoogleSqlParser"/>, <see cref="GoogleSqlAst"/>, and the shared
/// <see cref="SqlFormatCore"/> Wadler-style Doc-IR engine, with fail-closed parse-error fallback
/// per <see cref="FormatBehaviorOptions.ParseFailurePolicy"/> and an AST-accurate in-place
/// Layout-OFF mode that never modifies whitespace or newlines.
/// </summary>
internal sealed class BigQueryFormatter : ISqlDialectFormatter
{
    private static readonly HashSet<string> BigQueryUnsupportedRules = new(StringComparer.OrdinalIgnoreCase)
    {
        "commentWrapAtWidth"
    };

    private readonly Func<GoogleSqlStatementNode, int, Doc?>? _testStatementOverride;

    public BigQueryFormatter()
    {
    }

    internal BigQueryFormatter(Func<GoogleSqlStatementNode, int, Doc?>? testStatementOverride)
    {
        _testStatementOverride = testStatementOverride;
    }

    public SqlFormatDialect Dialect => SqlFormatDialect.BigQuery;

    public bool SupportsLayoutOff => true;

    public IReadOnlySet<string> UnsupportedRules => BigQueryUnsupportedRules;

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
            sentinelMask: null,
            verifyPerStatement: false);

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
        SentinelMaskResult? sentinelMask,
        bool verifyPerStatement)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var script = GoogleSqlParser.Parse(
            maskedSql,
            new GoogleSqlParserOptions(MaxInputLength: Math.Max(GoogleSqlParser.DefaultMaxInputLength, maskedSql.Length)));
        var hadParseErrors = script.HasErrors || script.HasUnparsedStatements;
        var firstErrorMessage = script.Diagnostics.Count > 0 ? script.Diagnostics[0].Message : null;

        // Fail closed for `abort` and `casingOnly` before mutating anything (both Layout ON and Layout OFF)
        if (hadParseErrors && behavior.ParseFailurePolicy is "abort" or "casingOnly")
        {
            return new DialectFormatOutput(
                maskedSql,
                [],
                [],
                [],
                [],
                HadParseErrors: true,
                ParseErrorMessage: firstErrorMessage ?? "GoogleSQL parse error.");
        }

        var ctx = new BqFormatContext(
            script,
            sentinelPrefix,
            options,
            enabledClasses,
            behavior,
            disabledRules,
            printConfig,
            cancellationToken,
            metadata,
            sentinelMask,
            verifyPerStatement,
            _testStatementOverride);

        // Layout-OFF mode: AST-accurate in-place Casing / Normalize / Rewrite preserving EVERY whitespace & newline verbatim!
        if (!enabledClasses.Layout)
        {
            try
            {
                var inPlace = FormatLayoutOffInPlace(ctx, script);
                ctx.FlushMetrics();
                return new DialectFormatOutput(
                    inPlace,
                    ctx.DeclaredEdits,
                    ctx.Conflicts,
                    ctx.SkippedSpans,
                    ctx.AmbiguousColumns,
                    HadParseErrors: hadParseErrors,
                    ParseErrorMessage: firstErrorMessage);
            }
            catch (Exception ex) when (ex is BqStackDepthExceededException or SqlFormatOutputLimitException)
            {
                ctx.FlushMetrics();
                return new DialectFormatOutput(
                    maskedSql,
                    [],
                    [],
                    [],
                    [],
                    HadParseErrors: hadParseErrors,
                    ParseErrorMessage: firstErrorMessage,
                    Aborted: true,
                    AbortReason: ex.Message);
            }
        }

        // Final commas `bqTrailingComma: 'remove'` drops with comments of their own come out of the text first, so the list
        // lays out with those comments as its last item's, as the next pass reads them.
        // A removal that changes how the script parses (a comma that was not a final one) is not made.
        if (RemoveCommentedFinalCommas(ctx, script, maskedSql, cancellationToken) is { } removed
            && GoogleSqlParser.Parse(
                removed.Sql,
                new GoogleSqlParserOptions(MaxInputLength: Math.Max(GoogleSqlParser.DefaultMaxInputLength, removed.Sql.Length))) is var reparsed
            && reparsed.Diagnostics.Count == script.Diagnostics.Count
            && reparsed.Statements.Count == script.Statements.Count
            && reparsed.Statements.Count(st => st is GoogleSqlUnparsedStatement) == script.Statements.Count(st => st is GoogleSqlUnparsedStatement))
        {
            script = reparsed;
            ctx = new BqFormatContext(
                script,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                printConfig,
                cancellationToken,
                metadata,
                sentinelMask,
                verifyPerStatement,
                _testStatementOverride);
            for (var i = 0; i < removed.Count; i++)
                ctx.RecordEdit("normalize", "bqTrailingComma", ",", null);
        }

        // Full Layout + CST/Doc-IR mode (fail closed if pathological AST nesting exhausts execution stack)
        try
        {
            var parts = new List<Doc>(4);
            if (script.Statements.Count > 0)
            {
                parts.Add(BqDmlDdlScriptFormatter.FormatStatementSequence(ctx, script.Statements, isTopLevel: true, nextTokenAfterSequence: script.EndOfFile));
            }

            // Emit any trailing comments attached to EndOfFile
            if (BqLayoutHelpers.HasLeadingComment(script.EndOfFile))
            {
                if (script.Statements.Count > 0)
                    parts.Add(BqLayoutHelpers.BreakBeforeEofComments(ctx, script));
                var eofComments = EmitEofComments(ctx, script.EndOfFile);
                parts.Add(eofComments);
            }

            var rootDoc = Doc.Concat(parts);
            var printed = SqlFormatCore.Print(rootDoc, printConfig, cancellationToken);
            if (printed.CommentEdits is { Count: > 0 })
            {
                foreach (var (rule, before, after) in printed.CommentEdits)
                    ctx.RecordEdit("normalize", rule, before, after);
            }
            // Where the printer put each statement kept as written: a search of the output for its text can land on an
            // earlier statement with the same text.
            for (var i = 0; i < ctx.SkippedSpans.Count; i++)
            {
                var span = ctx.SkippedSpans[i];
                if (span.OutputAnchorId > 0 && printed.Anchors?.TryGetValue(span.OutputAnchorId, out var lines) == true)
                    ctx.SkippedSpans[i] = span with { OutputStartLine = lines.StartLine, OutputEndLine = lines.EndLine };
            }
            ctx.FlushMetrics();

            return new DialectFormatOutput(
                printed.Text,
                ctx.DeclaredEdits,
                ctx.Conflicts,
                ctx.SkippedSpans,
                ctx.AmbiguousColumns,
                HadParseErrors: hadParseErrors,
                ParseErrorMessage: firstErrorMessage);
        }
        catch (Exception ex) when (ex is BqStackDepthExceededException or SqlFormatOutputLimitException)
        {
            ctx.FlushMetrics();
            return new DialectFormatOutput(
                maskedSql,
                [],
                [],
                [],
                [],
                HadParseErrors: hadParseErrors,
                ParseErrorMessage: firstErrorMessage,
                Aborted: true,
                AbortReason: ex.Message);
        }
    }

    /// <summary>
    /// The text without the final commas that <c>bqTrailingComma: 'remove'</c> drops with comments of their own, or
    /// <see langword="null"/> when there are none. A first run over the script collects them
    /// (<see cref="BqLayoutHelpers.RemovesFinalComma"/>). Printed after the last item, such a comma's comments became that
    /// item's on the next pass, which laid the list out differently, and the statement fell back with a warning; laid out
    /// from this text, the list is what the next pass reads. Every line stays where it was, so lines the formatter reports
    /// are the source's: a comma that starts its line hands its comments up to the end of the last item's line (unless that
    /// ends in a line comment), leaving its own line empty, and any other comma becomes a space.
    /// </summary>
    private static (string Sql, int Count)? RemoveCommentedFinalCommas(BqFormatContext ctx, GoogleSqlScript script, string sql, CancellationToken cancellationToken)
    {
        if (!ctx.CanNormalize("bqTrailingComma") || ctx.Options.BqTrailingComma != "remove" || script.Statements.Count == 0)
            return null;
        var tokenBefore = new Dictionary<GoogleSqlToken, GoogleSqlToken>(ReferenceEqualityComparer.Instance);
        foreach (var stmt in script.Statements)
        {
            if (stmt is GoogleSqlUnparsedStatement) continue;
            GoogleSqlToken? previous = null;
            foreach (var tok in stmt.DescendantTokens())
            {
                if (tok.Kind == GoogleSqlTokenKind.Comma && previous is not null && BqLayoutHelpers.HasAnyComment(tok))
                    tokenBefore[tok] = previous;
                previous = tok;
            }
        }
        if (tokenBefore.Count == 0) return null;

        var collect = new BqFormatContext(
            script,
            ctx.SentinelPrefix,
            ctx.Options,
            ctx.Classes,
            ctx.Behavior,
            ctx.DisabledRules,
            ctx.PrintConfig,
            cancellationToken,
            ctx.Metadata,
            ctx.SentinelMask,
            verifyPerStatement: false)
        {
            CommentedFinalCommas = new HashSet<GoogleSqlToken>(ReferenceEqualityComparer.Instance)
        };
        try
        {
            BqDmlDdlScriptFormatter.FormatStatementSequence(collect, script.Statements, isTopLevel: true, nextTokenAfterSequence: script.EndOfFile);
        }
        catch (Exception ex) when (ex is BqStackDepthExceededException or SqlFormatOutputLimitException)
        {
            return null;
        }
        var commas = collect.CommentedFinalCommas.Where(tokenBefore.ContainsKey).OrderByDescending(c => c.Start).ToList();
        if (commas.Count == 0) return null;

        var text = sql;
        foreach (var comma in commas)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var before = tokenBefore[comma];
            var lineBreak = text.LastIndexOf('\n', comma.Start - 1);
            var commentsEnd = comma.End;
            var startsLine = lineBreak >= before.End && string.IsNullOrWhiteSpace(text[(lineBreak + 1)..comma.Start])
                && !before.TrailingTrivia.Concat(comma.LeadingTrivia).Any(t => t.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment);
            foreach (var tr in comma.TrailingTrivia)
            {
                if (tr.Kind == GoogleSqlTriviaKind.NewLine) break;
                if (tr.Text.Contains('\n')) startsLine = false;
                if (BqLayoutHelpers.IsCommentTrivia(tr)) commentsEnd = tr.End;
            }
            if (startsLine)
            {
                var itemLineEnd = lineBreak > 0 && text[lineBreak - 1] == '\r' ? lineBreak - 1 : lineBreak;
                while (itemLineEnd > before.End && text[itemLineEnd - 1] is ' ' or '\t') itemLineEnd--;
                text = new StringBuilder(text.Length)
                    .Append(text, 0, itemLineEnd)
                    .Append(' ')
                    .Append(text.AsSpan(comma.End, commentsEnd - comma.End).Trim())
                    .Append(text, itemLineEnd, comma.Start - itemLineEnd)
                    .Append(text, commentsEnd, text.Length - commentsEnd)
                    .ToString();
            }
            else
            {
                text = string.Concat(text.AsSpan(0, comma.Start), " ".AsSpan(), text.AsSpan(comma.End));
            }
        }
        return (text, commas.Count);
    }

    internal static Doc EmitEofComments(BqFormatContext ctx, GoogleSqlToken eof)
    {
        var parts = new List<Doc>();
        var pendingNewlines = 0;
        var emittedAny = false;
        var previousIsLine = false;

        for (var i = 0; i < eof.LeadingTrivia.Count; i++)
        {
            var tr = eof.LeadingTrivia[i];
            if (tr.Kind == GoogleSqlTriviaKind.NewLine)
            {
                pendingNewlines++;
                continue;
            }
            if (!BqLayoutHelpers.IsCommentTrivia(tr)) continue;

            if (emittedAny)
            {
                // Comments that shared a line keep sharing it, as they do before any other token, unless the earlier one
                // became a line comment (commentStyle 'line'), which ends its line.
                // Templates glued together (`${a}${b}`) stay glued: a space would change what they expand to.
                var gluedTemplates = ctx.IsSentinelText(tr.Text) && BqLayoutHelpers.IsCommentTrivia(eof.LeadingTrivia[i - 1])
                    && ctx.IsSentinelText(eof.LeadingTrivia[i - 1].Text);
                parts.Add(pendingNewlines >= 2 && ctx.Options.MaxBlankLines > 0
                    ? Doc.BlankLines(Math.Min(pendingNewlines - 1, ctx.Options.MaxBlankLines))
                    : pendingNewlines >= 1 || previousIsLine ? Doc.HardLine : gluedTemplates ? Doc.Empty : Doc.CommentGap);
            }

            var isSentinel = ctx.IsSentinelText(tr.Text);
            // C2 & H4: a comment followed by another converts when a line break follows it, or when it can end the line it
            // shares (BqLayoutHelpers.SharedLineCommentConverts); the final EOF comment has no emitted newline after it, so
            // it may convert iff AllowEofLineComment is true!
            var canConvert = BqLayoutHelpers.HasCommentAfter(eof.LeadingTrivia, i + 1)
                ? BqLayoutHelpers.HasNewlineBeforeNextNonWs(eof.LeadingTrivia, i + 1) || BqLayoutHelpers.SharedLineCommentConverts(ctx, tr)
                : ctx.PrintConfig.AllowEofLineComment;
            var formatted = BqTokenRules.FormatComment(ctx, tr, canConvertToLineComment: canConvert);
            var isLine = formatted.StartsWith("--", StringComparison.Ordinal) || formatted.StartsWith('#');
            if (isSentinel || formatted.Contains('\n'))
                parts.Add(Doc.Verbatim(formatted));
            else
                parts.Add(Doc.Text(formatted, isLineComment: isLine));

            pendingNewlines = 0;
            emittedAny = true;
            previousIsLine = isLine && !isSentinel;
        }
        return Doc.Concat(parts);
    }

    /// <summary>
    /// Honest Layout-OFF in-place pass over the lossless GoogleSQL CST:
    /// preserves EVERY whitespace and newline byte-for-byte while applying AST-role casing ([C]),
    /// safe in-place token normalizations ([N]: <c>inequalityOp</c>, <c>bqTypeAliases</c>,
    /// <c>bqStringQuotes</c>, <c>bqBackticks</c>, <c>bqHashComments</c>, <c>normCommentSpace</c>, <c>commentStyle</c>),
    /// and safe column-only <c>identCase</c> ([R]).
    /// </summary>
    private static string FormatLayoutOffInPlace(BqFormatContext ctx, GoogleSqlScript script)
    {
        // Collect sets of tokens that MUST be protected from identCase / varRef / typeCase / fnCase
        var protectedIdentTokens = new HashSet<int>(); // keyed by token Start offset
        var noVarRefTokens = new HashSet<int>();
        var preserveExactTokens = new HashSet<int>();
        var builtInCallableTokens = new HashSet<int>();
        var unparsedFirstTokens = new HashSet<int>();
        var tableNameNodes = new Dictionary<int, (GoogleSqlNameNode Node, bool IsCteRef, bool IsCorrelatedPath)>();
        CollectLayoutOffMetadata(ctx, script, protectedIdentTokens, noVarRefTokens, preserveExactTokens, builtInCallableTokens, unparsedFirstTokens, tableNameNodes);

        var qualifyPrefixes = new Dictionary<int, string>();
        var aliasAsInsertBefore = new Dictionary<int, (string Rule, string AsText)>();
        var aliasAsOmitTokens = new Dictionary<int, string>();
        var needsAstInPlaceEdits = ctx.PrintConfig.IsCompleteStatementRange
            && ((ctx.CanRewrite("qualifyColumns") && ctx.Options.QualifyColumns == "qualify")
                || (ctx.CanNormalize("colAliasAs") && ctx.Options.ColAliasAs != "preserve")
                || (ctx.CanNormalize("tableAliasAs") && ctx.Options.TableAliasAs != "preserve"));
        if (needsAstInPlaceEdits)
        {
            CollectLayoutOffAstEdits(ctx, script, qualifyPrefixes, aliasAsInsertBefore, aliasAsOmitTokens);
        }

        var allTokens = new List<GoogleSqlToken>();
        foreach (var t in script.DescendantTokens())
            allTokens.Add(t);

        var sb = new StringBuilder(script.Span.Length + 32);
        var maxOut = ctx.PrintConfig.MaxOutputCharacters;
        var skipUntilOffset = -1;

        for (var idx = 0; idx < allTokens.Count; idx++)
        {
            ctx.Tick();
            if (maxOut > 0 && sb.Length > maxOut)
                throw new SqlFormatOutputLimitException(maxOut);
            var tok = allTokens[idx];

            if (tok.Start < skipUntilOffset)
                continue;

            var isLastBeforeEof = idx + 1 < allTokens.Count && allTokens[idx + 1].Kind == GoogleSqlTokenKind.EndOfFile;
            var isUnparsedInterior = tok.Role == GoogleSqlTokenRole.Unparsed;

            // Emit leading trivia verbatim (whitespace & newlines untouched; comments normalized unless interior of unparsed statement!)
            if (isUnparsedInterior && !unparsedFirstTokens.Contains(tok.Start))
            {
                foreach (var tr in tok.LeadingTrivia) sb.Append(tr.Text);
            }
            else
            {
                EmitTriviaLayoutOff(ctx, tok.LeadingTrivia, sb, isTrailing: false, isLastBeforeEof: false, isEofLeading: tok.Kind == GoogleSqlTokenKind.EndOfFile);
            }

            if (tok.Kind == GoogleSqlTokenKind.EndOfFile)
                break;

            // Whole table path for `bqBackticks` (when Normalize ON and not preserve)
            if (tableNameNodes.TryGetValue(tok.Start, out var tblInfo)
                && ctx.CanNormalize("bqBackticks")
                && ctx.Options.BqBackticks != "preserve")
            {
                var hasInternalTrivia = false;
                var lastTok = tok;
                var first = true;
                var lastIdx = idx;
                foreach (var t in tblInfo.Node.DescendantTokens())
                {
                    if (!first && (t.LeadingTrivia.Count > 0 || lastTok.TrailingTrivia.Count > 0))
                    {
                        hasInternalTrivia = true;
                        break;
                    }
                    if (!first) lastIdx++;
                    first = false;
                    lastTok = t;
                }
                if (!hasInternalTrivia)
                {
                    var formattedPath = BqTokenRules.FormatTableName(ctx, tblInfo.Node, tblInfo.IsCteRef, tblInfo.IsCorrelatedPath);
                    sb.Append(formattedPath);
                    var lastIsBeforeEof = lastIdx + 1 < allTokens.Count && allTokens[lastIdx + 1].Kind == GoogleSqlTokenKind.EndOfFile;
                    EmitTriviaLayoutOff(ctx, lastTok.TrailingTrivia, sb, isTrailing: true, isLastBeforeEof: lastIsBeforeEof, isEofLeading: false);
                    skipUntilOffset = lastTok.End;
                    continue;
                }
            }

            // Omitted `AS` keyword under `colAliasAs: omit` / `tableAliasAs: omit` in Layout-OFF mode.
            if (aliasAsOmitTokens.TryGetValue(tok.Start, out var omitRule))
            {
                ctx.RecordEdit("normalize", omitRule, tok.Text, null);
                // H1/H2: When horizontal whitespace precedes `AS`, drop the entire immediately-following horizontal
                // whitespace run (so `a   AS   x` -> `a   x` cleanly); otherwise drop 1 space. If the next remaining
                // trivia is a NewLine (e.g. `FROM ds.orders AS\n o`), also trim the preceding horizontal spaces from
                // `sb` so omitting `AS` never leaves trailing whitespace before a line break.
                var hasPrecedingSpace = sb.Length > 0 && sb[^1] is ' ' or '\t';
                var remainingTrivia = new List<GoogleSqlTrivia>(tok.TrailingTrivia.Count);
                var trimmingLeadingWs = true;
                for (var tIdx = 0; tIdx < tok.TrailingTrivia.Count; tIdx++)
                {
                    var tr = tok.TrailingTrivia[tIdx];
                    if (trimmingLeadingWs && tr.Kind == GoogleSqlTriviaKind.Whitespace && tr.Text.Length > 0)
                    {
                        if (hasPrecedingSpace) continue;
                        trimmingLeadingWs = false;
                        if (tr.Text.Length > 1)
                            remainingTrivia.Add(tr with { Text = tr.Text[1..] });
                        continue;
                    }
                    trimmingLeadingWs = false;
                    remainingTrivia.Add(tr);
                }
                var followedByNewLine = remainingTrivia.Count > 0 && remainingTrivia[0].Kind == GoogleSqlTriviaKind.NewLine;
                if (!followedByNewLine && remainingTrivia.Count == 0 && idx + 1 < allTokens.Count)
                {
                    var nextLead = allTokens[idx + 1].LeadingTrivia;
                    for (var l = 0; l < nextLead.Count; l++)
                    {
                        if (nextLead[l].Kind == GoogleSqlTriviaKind.Whitespace) continue;
                        followedByNewLine = nextLead[l].Kind == GoogleSqlTriviaKind.NewLine;
                        break;
                    }
                }
                if (hasPrecedingSpace && followedByNewLine)
                {
                    while (sb.Length > 0 && sb[^1] is ' ' or '\t')
                        sb.Length--;
                }
                EmitTriviaLayoutOff(ctx, remainingTrivia, sb, isTrailing: true, isLastBeforeEof: isLastBeforeEof, isEofLeading: false);
                continue;
            }

            // Inserted `AS ` keyword before implicit alias under `colAliasAs: always` / `tableAliasAs: always`.
            if (aliasAsInsertBefore.TryGetValue(tok.Start, out var insInfo))
            {
                ctx.RecordEdit("normalize", insInfo.Rule, null, insInfo.AsText);
                sb.Append(insInfo.AsText).Append(' ');
            }
            // Inserted `qualifier.` before bare column identifier under `qualifyColumns: qualify`.
            else if (qualifyPrefixes.TryGetValue(tok.Start, out var qualPrefix))
            {
                ctx.RecordEdit("rewrite", "qualifyColumns", null, qualPrefix + ".");
                sb.Append(qualPrefix).Append('.');
            }

            // Format single token by its AST role (never touching unparsed tokens or opaque JS UDF bodies!)
            var formatted = FormatSingleTokenLayoutOff(ctx, tok, protectedIdentTokens, noVarRefTokens, preserveExactTokens, builtInCallableTokens);
            sb.Append(formatted);

            // Emit trailing trivia verbatim (L2: never mutate trivia of unparsed tokens!)
            if (isUnparsedInterior)
            {
                foreach (var tr in tok.TrailingTrivia) sb.Append(tr.Text);
            }
            else
            {
                EmitTriviaLayoutOff(ctx, tok.TrailingTrivia, sb, isTrailing: true, isLastBeforeEof: isLastBeforeEof, isEofLeading: false);
            }
        }

        return sb.ToString();
    }

    private static string FormatSingleTokenLayoutOff(
        BqFormatContext ctx,
        GoogleSqlToken tok,
        HashSet<int> protectedIdentTokens,
        HashSet<int> noVarRefTokens,
        HashSet<int> preserveExactTokens,
        HashSet<int> builtInCallableTokens)
    {
        if (tok.Role is GoogleSqlTokenRole.Unparsed or GoogleSqlTokenRole.OpaqueBody
            || ctx.IsSentinelToken(tok)
            || preserveExactTokens.Contains(tok.Start))
            return tok.Text;

        return tok.Role switch
        {
            GoogleSqlTokenRole.Keyword or GoogleSqlTokenRole.DatePart => BqTokenRules.FormatKeyword(ctx, tok),
            GoogleSqlTokenRole.FunctionLikeKeyword => BqTokenRules.FormatFunctionLikeKeyword(ctx, tok),
            GoogleSqlTokenRole.FunctionName => builtInCallableTokens.Contains(tok.Start)
                ? BqTokenRules.FormatBuiltInFunctionToken(ctx, tok)
                : tok.Text,
            GoogleSqlTokenRole.FunctionPrefix => builtInCallableTokens.Contains(tok.Start)
                ? BqTokenRules.FormatBuiltInFunctionToken(ctx, tok)
                : tok.Text,
            GoogleSqlTokenRole.TypeName => BqTokenRules.FormatTypeName(ctx, tok),
            GoogleSqlTokenRole.LiteralKeyword => BqTokenRules.FormatLiteralKeyword(ctx, tok),
            GoogleSqlTokenRole.Literal when tok.Kind == GoogleSqlTokenKind.StringLiteral => BqTokenRules.FormatStringLiteral(ctx, tok),
            GoogleSqlTokenRole.Literal when tok.Kind == GoogleSqlTokenKind.NumberLiteral => BqTokenRules.FormatNumberLiteral(ctx, tok),
            GoogleSqlTokenRole.Operator when tok.Kind == GoogleSqlTokenKind.NotEqual => BqTokenRules.FormatOperator(ctx, tok),
            GoogleSqlTokenRole.ColumnIdentifier => BqTokenRules.FormatIdentifierToken(
                ctx,
                tok,
                allowIdentCase: !protectedIdentTokens.Contains(tok.Start),
                isVariableRef: tok.Kind == GoogleSqlTokenKind.Word
                    && !protectedIdentTokens.Contains(tok.Start)
                    && !noVarRefTokens.Contains(tok.Start)
                    && ctx.DeclaredVariables.ContainsKey(tok.Text)),
            GoogleSqlTokenRole.VariableName => BqTokenRules.FormatIdentifierToken(ctx, tok, allowIdentCase: false, isVariableRef: true),
            GoogleSqlTokenRole.AliasIdentifier or GoogleSqlTokenRole.CteName or GoogleSqlTokenRole.DdlDefinitionName
                or GoogleSqlTokenRole.NamedArgument or GoogleSqlTokenRole.OptionName
                => BqTokenRules.FormatIdentifierToken(ctx, tok, allowIdentCase: false),
            GoogleSqlTokenRole.SystemVariable => tok.Text,
            GoogleSqlTokenRole.ParameterName => tok.Text,
            _ => tok.Kind switch
            {
                GoogleSqlTokenKind.StringLiteral => BqTokenRules.FormatStringLiteral(ctx, tok),
                GoogleSqlTokenKind.NumberLiteral => BqTokenRules.FormatNumberLiteral(ctx, tok),
                GoogleSqlTokenKind.NotEqual => BqTokenRules.FormatOperator(ctx, tok),
                _ => tok.Text
            }
        };
    }

    private static void EmitTriviaLayoutOff(
        BqFormatContext ctx,
        IReadOnlyList<GoogleSqlTrivia> trivia,
        StringBuilder sb,
        bool isTrailing,
        bool isLastBeforeEof,
        bool isEofLeading)
    {
        for (var i = 0; i < trivia.Count; i++)
        {
            var tr = trivia[i];
            if (!BqLayoutHelpers.IsCommentTrivia(tr))
            {
                sb.Append(tr.Text);
                continue;
            }

            // C1 + M1: A block comment can ONLY safely convert to a line comment if followed (ignoring horizontal whitespace)
            // by a NewLine, OR if it is at the end of the slice with AllowEofLineComment == true and only horizontal whitespace remaining.
            var j = i + 1;
            while (j < trivia.Count && trivia[j].Kind == GoogleSqlTriviaKind.Whitespace) j++;
            var atSafeEof = ctx.PrintConfig.AllowEofLineComment && j >= trivia.Count && ((isTrailing && isLastBeforeEof) || isEofLeading);
            var canConvertToLine = (j < trivia.Count && trivia[j].Kind == GoogleSqlTriviaKind.NewLine) || atSafeEof;

            sb.Append(BqTokenRules.FormatComment(ctx, tr, canConvertToLine));
        }
    }

    private enum LayoutOffWorkKind : byte { VisitNode, BeginCteFrame, RegisterCte, EndCteFrame }

    private readonly record struct LayoutOffWorkItem(
        LayoutOffWorkKind Kind,
        GoogleSqlNode? Node = null,
        BqQueryScope? Scope = null,
        bool AllowQualify = true,
        GoogleSqlCteDefinition? Cte = null);

    private static void CollectLayoutOffAstEdits(
        BqFormatContext ctx,
        GoogleSqlScript script,
        Dictionary<int, string> qualifyPrefixes,
        Dictionary<int, (string Rule, string AsText)> aliasAsInsertBefore,
        Dictionary<int, string> aliasAsOmitTokens)
    {
        var doQualify = ctx.CanRewrite("qualifyColumns") && ctx.Options.QualifyColumns == "qualify";
        var colAsMode = ctx.CanNormalize("colAliasAs") ? ctx.Options.ColAliasAs : "preserve";
        var tblAsMode = ctx.CanNormalize("tableAliasAs") ? ctx.Options.TableAliasAs : "preserve";
        var buf = new List<object>(16);

        void RecordAliasEdit(GoogleSqlAliasClause? alias, string mode, string rule)
        {
            if (alias is null || mode == "preserve" || ctx.IsSentinelToken(alias.Alias)) return;
            if (mode == "always" && alias.AsKeyword is null)
            {
                aliasAsInsertBefore.TryAdd(alias.Alias.Start, (rule, BqTokenRules.FormatInsertedKeyword(ctx, "AS")));
            }
            else if (mode == "omit" && alias.AsKeyword is not null)
            {
                aliasAsOmitTokens.TryAdd(alias.AsKeyword.Start, rule);
            }
        }

        var stack = new Stack<LayoutOffWorkItem>();
        var savedCteFrames = new Stack<List<(string Name, bool Existed, HashSet<string>? Prev)>>();

        for (var s = script.Statements.Count - 1; s >= 0; s--)
            stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, script.Statements[s]));

        try
        {
            while (stack.Count > 0)
            {
                ctx.Tick();
                var item = stack.Pop();

                if (item.Kind == LayoutOffWorkKind.BeginCteFrame)
                {
                    savedCteFrames.Push([]);
                    continue;
                }
                if (item.Kind == LayoutOffWorkKind.RegisterCte && item.Cte is { } regCte)
                {
                    var cteName = BqTokenRules.UnquoteBacktickSingle(regCte.Name.Text);
                    var existed = ctx.ActiveCteColumns.TryGetValue(cteName, out var prev);
                    if (savedCteFrames.Count > 0)
                        savedCteFrames.Peek().Add((cteName, existed, prev));
                    ctx.ActiveCteColumns[cteName] = BqRewriteRules.ExtractQueryOutputColumns(regCte.Query);
                    continue;
                }
                if (item.Kind == LayoutOffWorkKind.EndCteFrame)
                {
                    if (savedCteFrames.Count > 0)
                    {
                        var frame = savedCteFrames.Pop();
                        for (var f = frame.Count - 1; f >= 0; f--)
                        {
                            var (name, existed, prev) = frame[f];
                            if (existed) ctx.ActiveCteColumns[name] = prev;
                            else ctx.ActiveCteColumns.Remove(name);
                        }
                    }
                    continue;
                }

                var node = item.Node;
                if (node is null or GoogleSqlUnparsedStatement) continue;

                if (node is GoogleSqlWithQueryExpression withQ)
                {
                    stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.EndCteFrame));
                    stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, withQ.Body, Scope: null, AllowQualify: true));
                    for (var c = withQ.WithClause.Ctes.Count - 1; c >= 0; c--)
                    {
                        var cte = withQ.WithClause.Ctes[c];
                        stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.RegisterCte, Cte: cte));
                        stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, cte.Query, Scope: null, AllowQualify: true));
                    }
                    stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.BeginCteFrame));
                    continue;
                }

                if (node is GoogleSqlSelectExpression sel)
                {
                    if (colAsMode != "preserve")
                    {
                        foreach (var selItem in sel.Items)
                        {
                            if (selItem is GoogleSqlExpressionSelectItem exprItem)
                                RecordAliasEdit(exprItem.Alias, colAsMode, "colAliasAs");
                        }
                    }
                    var nextScope = doQualify ? BqRewriteRules.BuildSelectScope(ctx, sel) : null;
                    buf.Clear();
                    sel.CollectChildren(buf);
                    for (var i = buf.Count - 1; i >= 0; i--)
                    {
                        if (buf[i] is GoogleSqlNode child)
                            stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, child, nextScope, AllowQualify: true));
                    }
                    continue;
                }

                // A graph query's names are graph elements and pattern variables: nothing in it is qualified.
                if (node is GoogleSqlGraphTableExpression graphNode)
                {
                    RecordAliasEdit(graphNode.Alias, tblAsMode, "tableAliasAs");
                    if (graphNode.Alias is not null)
                        stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, graphNode.Alias, Scope: null, AllowQualify: false));
                    continue;
                }

                if (node is GoogleSqlPivotTableExpression or GoogleSqlUnpivotTableExpression or GoogleSqlMatchRecognizeTableExpression)
                {
                    GoogleSqlTableExpression pivotSource;
                    if (node is GoogleSqlMatchRecognizeTableExpression matchNode)
                    {
                        pivotSource = matchNode.Source;
                        RecordAliasEdit(matchNode.Alias, tblAsMode, "tableAliasAs");
                    }
                    else if (node is GoogleSqlPivotTableExpression pivotNode)
                    {
                        pivotSource = pivotNode.Source;
                        RecordAliasEdit(pivotNode.Alias, tblAsMode, "tableAliasAs");
                        foreach (var pivotItem in pivotNode.Aggregates)
                            RecordAliasEdit(pivotItem.Alias, colAsMode, "colAliasAs");
                        foreach (var pivotItem in pivotNode.PivotColumns)
                            RecordAliasEdit(pivotItem.Alias, colAsMode, "colAliasAs");
                    }
                    else
                    {
                        var unpivotNode = (GoogleSqlUnpivotTableExpression)node;
                        pivotSource = unpivotNode.Source;
                        RecordAliasEdit(unpivotNode.Alias, tblAsMode, "tableAliasAs");
                    }
                    // Names inside the operator are the source's columns, never the enclosing SELECT's: no qualification.
                    buf.Clear();
                    node.CollectChildren(buf);
                    for (var i = buf.Count - 1; i >= 0; i--)
                    {
                        if (buf[i] is not GoogleSqlNode child) continue;
                        stack.Push(ReferenceEquals(child, pivotSource)
                            ? new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, child, item.Scope, item.AllowQualify)
                            : new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, child, Scope: null, AllowQualify: false));
                    }
                    continue;
                }

                if (tblAsMode != "preserve")
                {
                    switch (node)
                    {
                        case GoogleSqlTableReference tr:
                            RecordAliasEdit(tr.Alias, tblAsMode, "tableAliasAs");
                            break;
                        case GoogleSqlSubqueryTableExpression sub:
                            RecordAliasEdit(sub.Alias, tblAsMode, "tableAliasAs");
                            break;
                        case GoogleSqlParenthesizedTableExpression par:
                            RecordAliasEdit(par.Alias, tblAsMode, "tableAliasAs");
                            break;
                        case GoogleSqlUnnestTableExpression un:
                            RecordAliasEdit(un.Alias, tblAsMode, "tableAliasAs");
                            break;
                        case GoogleSqlTableFunctionExpression tvf:
                            RecordAliasEdit(tvf.Alias, tblAsMode, "tableAliasAs");
                            break;
                        case GoogleSqlMergeStatement mergeStmt:
                            RecordAliasEdit(mergeStmt.TargetAlias, tblAsMode, "tableAliasAs");
                            break;
                        case GoogleSqlUpdateStatement updateStmt:
                            RecordAliasEdit(updateStmt.Alias, tblAsMode, "tableAliasAs");
                            break;
                        case GoogleSqlDeleteStatement deleteStmt:
                            RecordAliasEdit(deleteStmt.Alias, tblAsMode, "tableAliasAs");
                            break;
                        case GoogleSqlWithOffsetClause withOffset:
                            RecordAliasEdit(withOffset.Alias, tblAsMode, "tableAliasAs");
                            break;
                    }
                }

                var activeScope = item.Scope;
                if (activeScope is not null)
                {
                    if (node is GoogleSqlQueryExpression)
                    {
                        activeScope = null;
                    }
                    else if (node is GoogleSqlIdentifierExpression idExpr)
                    {
                        var tok = idExpr.Identifier;
                        if (item.AllowQualify
                            && tok.Role == GoogleSqlTokenRole.ColumnIdentifier
                            && !ctx.IsSentinelToken(tok)
                            && !ctx.DeclaredVariables.ContainsKey(tok.Text))
                        {
                            var qualifier = activeScope.ResolveColumnQualifier(ctx, tok.Text);
                            if (!string.IsNullOrEmpty(qualifier))
                                qualifyPrefixes.TryAdd(tok.Start, qualifier);
                        }
                        continue;
                    }
                    else if (node is GoogleSqlMemberAccessExpression mem)
                    {
                        // Matches BqExpressionFormatter: table qualifier or struct root on LHS of `a.b` is never bare-qualified.
                        stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, mem.Target, activeScope, AllowQualify: false));
                        continue;
                    }
                    else if (node is GoogleSqlFunctionCallExpression fnCall)
                    {
                        if (fnCall.OverClause is not null)
                            stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, fnCall.OverClause, activeScope, item.AllowQualify));
                        if (fnCall.InCallLimit is not null)
                            stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, fnCall.InCallLimit, activeScope, item.AllowQualify));
                        if (fnCall.InCallOrderBy is not null)
                            stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, fnCall.InCallOrderBy, activeScope, item.AllowQualify));
                        if (fnCall.HavingExtreme is not null)
                            stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, fnCall.HavingExtreme, activeScope, item.AllowQualify));
                        for (var a = fnCall.Arguments.Count - 1; a >= 0; a--)
                        {
                            var argAllow = item.AllowQualify && !BqRewriteRules.IsNonColumnFunctionArgument(fnCall, a);
                            stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, fnCall.Arguments[a], activeScope, argAllow));
                        }
                        continue;
                    }
                    else if (node is GoogleSqlTableReference tr)
                    {
                        if (tr.WithOffset is not null)
                            stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, tr.WithOffset, activeScope, AllowQualify: false));
                        continue;
                    }
                    else if (node is GoogleSqlTypeNode or GoogleSqlAliasClause)
                    {
                        continue;
                    }
                }

                buf.Clear();
                node.CollectChildren(buf);
                for (var i = buf.Count - 1; i >= 0; i--)
                {
                    if (buf[i] is GoogleSqlNode child)
                        stack.Push(new LayoutOffWorkItem(LayoutOffWorkKind.VisitNode, child, activeScope, item.AllowQualify));
                }
            }
        }
        finally
        {
            while (savedCteFrames.Count > 0)
            {
                var frame = savedCteFrames.Pop();
                for (var f = frame.Count - 1; f >= 0; f--)
                {
                    var (name, existed, prev) = frame[f];
                    if (existed) ctx.ActiveCteColumns[name] = prev;
                    else ctx.ActiveCteColumns.Remove(name);
                }
            }
        }
    }

    private static void CollectLayoutOffMetadata(
        BqFormatContext ctx,
        GoogleSqlScript script,
        HashSet<int> protectedIdentTokens,
        HashSet<int> noVarRefTokens,
        HashSet<int> preserveExactTokens,
        HashSet<int> builtInCallableTokens,
        HashSet<int> unparsedFirstTokens,
        Dictionary<int, (GoogleSqlNameNode Node, bool IsCteRef, bool IsCorrelatedPath)> tableNameNodes)
    {
        var buf = new List<object>(16);

        // Process each top-level statement using O(1) parent-linked ScopedNameSet chains (SF9: zero HashSet copying!).
        foreach (var stmt in script.Statements)
        {
            if (stmt is GoogleSqlUnparsedStatement unparsed)
            {
                if (BqLayoutHelpers.FirstToken(unparsed) is { } firstUnp)
                    unparsedFirstTokens.Add(firstUnp.Start);
                ctx.SkippedSpans.Add(new FormatSqlSkippedSpan(
                    "parseError",
                    unparsed.Span.StartLine,
                    unparsed.Span.EndLine,
                    unparsed.Reason.Message));
                continue;
            }

            var stack = new Stack<(GoogleSqlNode Node, ScopedNameSet? SelectAliases, ScopedNameSet? CteNames, HashSet<string>? TableQualifiers, ScopedNameSet? VisibleRangeVars)>();
            stack.Push((stmt, null, null, null, null));

            while (stack.Count > 0)
            {
                ctx.Tick();
                var (node, selectAliases, cteNames, tableQualifiers, visibleRangeVars) = stack.Pop();

                if (node is GoogleSqlUnparsedStatement nestedUnparsed)
                {
                    if (BqLayoutHelpers.FirstToken(nestedUnparsed) is { } firstNested)
                        unparsedFirstTokens.Add(firstNested.Start);
                    ctx.SkippedSpans.Add(new FormatSqlSkippedSpan(
                        "parseError",
                        nestedUnparsed.Span.StartLine,
                        nestedUnparsed.Span.EndLine,
                        nestedUnparsed.Reason.Message));
                    continue;
                }

                // L2 / SF9: Scope CTE names via O(1) parent-linked ScopedNameSet (never copying parent set or leaking to siblings!)
                var nextCteNames = cteNames;
                if (node is GoogleSqlWithQueryExpression withQ)
                {
                    var scopedCtes = new ScopedNameSet(cteNames);
                    foreach (var cte in withQ.WithClause.Ctes)
                        scopedCtes.Add(BqTokenRules.UnquoteBacktickSingle(cte.Name.Text));
                    nextCteNames = scopedCtes;
                }

                // Collect SELECT aliases, FROM table qualifiers, and visible FROM range variables (M4 + L2 + MF4 + SF9)
                var nextSelectAliases = selectAliases;
                var nextTableQualifiers = tableQualifiers;
                var nextVisibleRangeVars = visibleRangeVars;
                if (node is GoogleSqlSelectExpression sel)
                {
                    ScopedNameSet? localAliases = null;
                    foreach (var item in sel.Items)
                    {
                        if (sel.AsModifier is not null)
                        {
                            foreach (var t in item.DescendantTokens())
                                if (t.Role == GoogleSqlTokenRole.ColumnIdentifier)
                                    protectedIdentTokens.Add(t.Start);
                        }
                        if (item is GoogleSqlExpressionSelectItem { Alias: { } al })
                        {
                            localAliases ??= new ScopedNameSet(selectAliases);
                            localAliases.Add(BqTokenRules.UnquoteBacktickSingle(al.Alias.Text));
                        }
                    }
                    if (localAliases is not null)
                        nextSelectAliases = localAliases;

                    if (sel.FromClause is not null)
                    {
                        nextTableQualifiers = CollectSelectTableQualifiers(sel.FromClause.Source);
                        var selectRangeVars = new ScopedNameSet(visibleRangeVars);
                        BqQueryFormatter.CollectTableRangeVariables(sel.FromClause.Source, selectRangeVars);
                        nextVisibleRangeVars = selectRangeVars;
                    }
                    else
                    {
                        nextTableQualifiers = null;
                    }

                    // Push FROM clause with outer `visibleRangeVars` (CollectFromClauseLayoutOff handles left-to-right accumulation!)
                    // and all other children with full `nextVisibleRangeVars` (so correlated subqueries in SELECT/WHERE see FROM aliases).
                    buf.Clear();
                    sel.CollectChildren(buf);
                    for (var i = buf.Count - 1; i >= 0; i--)
                    {
                        if (buf[i] is GoogleSqlNode child)
                        {
                            var childRangeVars = ReferenceEquals(child, sel.FromClause) ? visibleRangeVars : nextVisibleRangeVars;
                            stack.Push((child, nextSelectAliases, nextCteNames, nextTableQualifiers, childRangeVars));
                        }
                    }
                    continue;
                }

                if (node is GoogleSqlFromClause fromClause)
                {
                    CollectFromClauseLayoutOff(
                        ctx,
                        fromClause.Source,
                        visibleRangeVars,
                        nextSelectAliases,
                        nextCteNames,
                        nextTableQualifiers,
                        tableNameNodes,
                        stack);
                    continue;
                }

                // M2: Keep pipe query range variables alive across pipe stages (`FROM ds.orders o |> CROSS JOIN o.items`, `|> AS alias`)!
                if (node is GoogleSqlPipeQueryExpression pipeQ)
                {
                    var pipeRangeVars = new ScopedNameSet(visibleRangeVars);
                    if (pipeQ.Input is GoogleSqlFromQueryExpression fromQ)
                    {
                        CollectFromClauseLayoutOff(
                            ctx,
                            fromQ.FromClause.Source,
                            visibleRangeVars,
                            nextSelectAliases,
                            nextCteNames,
                            nextTableQualifiers,
                            tableNameNodes,
                            stack,
                            accumulateInto: pipeRangeVars);
                    }
                    else
                    {
                        if (pipeQ.Input is GoogleSqlSelectExpression { FromClause: { } selFrom })
                            BqQueryFormatter.CollectTableRangeVariables(selFrom.Source, pipeRangeVars);
                        stack.Push((pipeQ.Input, nextSelectAliases, nextCteNames, nextTableQualifiers, visibleRangeVars));
                    }

                    for (var sIdx = 0; sIdx < pipeQ.Stages.Count; sIdx++)
                    {
                        ctx.Tick();
                        var stage = pipeQ.Stages[sIdx];
                        if (stage.Kind == GoogleSqlPipeOperatorKind.Join && stage.PayloadNodes.Count > 0 && stage.PayloadNodes[0] is GoogleSqlTableExpression joinTarget)
                        {
                            CollectFromClauseLayoutOff(
                                ctx,
                                joinTarget,
                                pipeRangeVars,
                                nextSelectAliases,
                                nextCteNames,
                                nextTableQualifiers,
                                tableNameNodes,
                                stack,
                                accumulateInto: pipeRangeVars);
                            for (var pIdx = 1; pIdx < stage.PayloadNodes.Count; pIdx++)
                                stack.Push((stage.PayloadNodes[pIdx], nextSelectAliases, nextCteNames, nextTableQualifiers, pipeRangeVars));
                        }
                        else if (stage.Kind == GoogleSqlPipeOperatorKind.As && stage.PayloadNodes.Count > 0 && stage.PayloadNodes[0] is GoogleSqlIdentifierExpression aliasId)
                        {
                            pipeRangeVars.Add(BqTokenRules.UnquoteBacktickSingle(aliasId.Identifier.Text));
                            stack.Push((stage, nextSelectAliases, nextCteNames, nextTableQualifiers, pipeRangeVars));
                        }
                        else
                        {
                            stack.Push((stage, nextSelectAliases, nextCteNames, nextTableQualifiers, pipeRangeVars));
                        }
                    }
                    continue;
                }

                switch (node)
                {
                    case GoogleSqlFunctionCallExpression fnCall:
                        if (BqTokenRules.IsBuiltInCallableName(ctx, fnCall.Name))
                        {
                            foreach (var seg in fnCall.Name.Segments)
                                foreach (var tok in seg.Tokens)
                                    if (tok.Role is GoogleSqlTokenRole.FunctionName or GoogleSqlTokenRole.FunctionPrefix)
                                        builtInCallableTokens.Add(tok.Start);
                        }
                        break;

                    case GoogleSqlTableFunctionExpression tvf:
                        if (BqTokenRules.IsBuiltInCallableName(ctx, tvf.Name))
                        {
                            foreach (var seg in tvf.Name.Segments)
                                foreach (var tok in seg.Tokens)
                                    if (tok.Role is GoogleSqlTokenRole.FunctionName or GoogleSqlTokenRole.FunctionPrefix)
                                        builtInCallableTokens.Add(tok.Start);
                        }
                        break;

                    case GoogleSqlStructConstructorExpression structCtor:
                        foreach (var field in structCtor.Fields)
                            foreach (var t in field.Expression.DescendantTokens())
                                if (t.Role == GoogleSqlTokenRole.ColumnIdentifier)
                                    protectedIdentTokens.Add(t.Start);
                        break;

                    case GoogleSqlSelectAsModifier asMod:
                        if (!asMod.TargetKeyword.IsKeyword("STRUCT") && !asMod.TargetKeyword.IsKeyword("VALUE"))
                            preserveExactTokens.Add(asMod.TargetKeyword.Start);
                        break;

                    case GoogleSqlExpressionSelectItem { IsUnaliasedOutput: true } unaliased:
                        if (unaliased.Expression is GoogleSqlIdentifierExpression bareId)
                            protectedIdentTokens.Add(bareId.Identifier.Start);
                        else if (unaliased.Expression is GoogleSqlMemberAccessExpression memOut)
                            protectedIdentTokens.Add(memOut.Member.Start);
                        break;

                    case GoogleSqlIdentifierExpression idExpr:
                        if (idExpr.Identifier.Role == GoogleSqlTokenRole.FunctionName
                            && !ctx.DeclaredTempFunctions.Contains(idExpr.Identifier.Text)
                            && BqTokenRules.IsBuiltInFunction(idExpr.Identifier.Text))
                        {
                            builtInCallableTokens.Add(idExpr.Identifier.Start);
                        }
                        if (nextSelectAliases is not null && nextSelectAliases.Contains(BqTokenRules.UnquoteBacktickSingle(idExpr.Identifier.Text)))
                            noVarRefTokens.Add(idExpr.Identifier.Start);
                        break;

                    case GoogleSqlMemberAccessExpression mem:
                        // Protect table alias / struct root on LHS of a.b, protect non-table-qualifier struct fields (L2),
                        // and never treat .member as a script variable ref (M4).
                        if (mem.Target is GoogleSqlIdentifierExpression lhsId)
                        {
                            protectedIdentTokens.Add(lhsId.Identifier.Start);
                            var isTableQual = nextTableQualifiers is not null
                                && nextTableQualifiers.Contains(BqTokenRules.UnquoteBacktickSingle(lhsId.Identifier.Text));
                            if (!isTableQual)
                                protectedIdentTokens.Add(mem.Member.Start);
                        }
                        else
                        {
                            // Nested struct field (`o.payload.UserId` or `arr[0].UserId`): protect from identCase!
                            protectedIdentTokens.Add(mem.Member.Start);
                        }
                        noVarRefTokens.Add(mem.Member.Start);
                        break;

                    case GoogleSqlExceptClause ex:
                        foreach (var c in ex.Columns) protectedIdentTokens.Add(c.Identifier.Start);
                        break;

                    case GoogleSqlUsingJoinCondition us:
                        foreach (var c in us.Columns) protectedIdentTokens.Add(c.Identifier.Start);
                        break;

                    case GoogleSqlTableReference tr:
                    {
                        var leaf = BqRewriteRules.ExtractTableLeafName(tr.Name);
                        var isCte = tr.Name.Segments.Count == 1 && leaf is not null && nextCteNames is not null && nextCteNames.Contains(leaf);
                        var isCorrelated = BqQueryFormatter.IsCorrelatedRangeVarPath(nextVisibleRangeVars, tr.Name);
                        if (BqLayoutHelpers.FirstToken(tr.Name) is { } first)
                            tableNameNodes[first.Start] = (tr.Name, isCte, isCorrelated);
                        break;
                    }
                    case GoogleSqlInsertStatement ins:
                        if (BqLayoutHelpers.FirstToken(ins.Target) is { } insFirst)
                            tableNameNodes[insFirst.Start] = (ins.Target, false, false);
                        break;
                    case GoogleSqlUpdateStatement upd:
                    {
                        if (BqLayoutHelpers.FirstToken(upd.Target) is { } updFirst)
                            tableNameNodes[updFirst.Start] = (upd.Target, false, false);
                        var dmlTargetRangeVars = new ScopedNameSet(nextVisibleRangeVars);
                        if (upd.Alias is not null)
                            dmlTargetRangeVars.Add(BqTokenRules.UnquoteBacktickSingle(upd.Alias.Alias.Text));
                        else if (BqRewriteRules.ExtractTableLeafName(upd.Target) is { } updLeaf)
                            dmlTargetRangeVars.Add(updLeaf);
                        // M2: SET and WHERE see both target AND FROM tables, while FROM accumulates left-to-right from target!
                        var setWhereRangeVars = dmlTargetRangeVars;
                        if (upd.FromClause is { } updFrom)
                        {
                            setWhereRangeVars = new ScopedNameSet(dmlTargetRangeVars);
                            BqQueryFormatter.CollectTableRangeVariables(updFrom.Source, setWhereRangeVars);
                        }
                        buf.Clear();
                        upd.CollectChildren(buf);
                        for (var i = buf.Count - 1; i >= 0; i--)
                        {
                            if (buf[i] is GoogleSqlNode child)
                            {
                                var childRangeVars = ReferenceEquals(child, upd.FromClause) ? dmlTargetRangeVars : setWhereRangeVars;
                                stack.Push((child, nextSelectAliases, nextCteNames, nextTableQualifiers, childRangeVars));
                            }
                        }
                        continue;
                    }
                    case GoogleSqlDeleteStatement del:
                    {
                        if (BqLayoutHelpers.FirstToken(del.Target) is { } delFirst)
                            tableNameNodes[delFirst.Start] = (del.Target, false, false);
                        var dmlRangeVars = new ScopedNameSet(nextVisibleRangeVars);
                        if (del.Alias is not null)
                            dmlRangeVars.Add(BqTokenRules.UnquoteBacktickSingle(del.Alias.Alias.Text));
                        else if (BqRewriteRules.ExtractTableLeafName(del.Target) is { } delLeaf)
                            dmlRangeVars.Add(delLeaf);
                        nextVisibleRangeVars = dmlRangeVars;
                        break;
                    }
                    case GoogleSqlMergeStatement merge:
                    {
                        if (BqLayoutHelpers.FirstToken(merge.Target) is { } mFirst)
                            tableNameNodes[mFirst.Start] = (merge.Target, false, false);
                        var targetRangeVars = new ScopedNameSet(nextVisibleRangeVars);
                        if (merge.TargetAlias is not null)
                            targetRangeVars.Add(BqTokenRules.UnquoteBacktickSingle(merge.TargetAlias.Alias.Text));
                        else if (BqRewriteRules.ExtractTableLeafName(merge.Target) is { } mLeaf)
                            targetRangeVars.Add(mLeaf);
                        // L1: Visit merge.Source with targetRangeVars BEFORE registering merge.Source's own alias!
                        var bothRangeVars = new ScopedNameSet(targetRangeVars);
                        BqQueryFormatter.RegisterSingleTableRangeVariable(merge.Source, bothRangeVars);
                        buf.Clear();
                        merge.CollectChildren(buf);
                        for (var i = buf.Count - 1; i >= 0; i--)
                        {
                            if (buf[i] is GoogleSqlNode child)
                            {
                                var childRangeVars = ReferenceEquals(child, merge.Source) ? targetRangeVars : bothRangeVars;
                                stack.Push((child, nextSelectAliases, nextCteNames, nextTableQualifiers, childRangeVars));
                            }
                        }
                        continue;
                    }
                    case GoogleSqlCallStatement call:
                        if (BqLayoutHelpers.FirstToken(call.ProcedureName) is { } callFirst)
                            tableNameNodes[callFirst.Start] = (call.ProcedureName, false, false);
                        break;
                    case GoogleSqlCreateStatement create:
                        if (BqLayoutHelpers.FirstToken(create.Name) is { } cFirst)
                            tableNameNodes[cFirst.Start] = (create.Name, false, false);
                        // Protect DDL definition clauses (columns, partition/cluster/options/params),
                        // while descending into AsQuery / ProcedureBody so inner queries get full Layout-OFF handling (M4)!
                        for (var cIdx = create.Clauses.Count - 1; cIdx >= 0; cIdx--)
                        {
                            var clause = create.Clauses[cIdx];
                            if (clause is GoogleSqlAsQueryClause or GoogleSqlBeginEndStatement or GoogleSqlAsExpressionClause)
                            {
                                stack.Push((clause, null, nextCteNames, null, nextVisibleRangeVars));
                            }
                            else
                            {
                                foreach (var t in clause.DescendantTokens())
                                    if (t.Role == GoogleSqlTokenRole.ColumnIdentifier)
                                        protectedIdentTokens.Add(t.Start);
                            }
                        }
                        continue;
                }

                buf.Clear();
                node.CollectChildren(buf);
                for (var i = buf.Count - 1; i >= 0; i--)
                    if (buf[i] is GoogleSqlNode child)
                        stack.Push((child, nextSelectAliases, nextCteNames, nextTableQualifiers, nextVisibleRangeVars));
            }
        }
    }

    private static void CollectFromClauseLayoutOff(
        BqFormatContext ctx,
        GoogleSqlTableExpression root,
        ScopedNameSet? outerRangeVars,
        ScopedNameSet? selectAliases,
        ScopedNameSet? cteNames,
        HashSet<string>? tableQualifiers,
        Dictionary<int, (GoogleSqlNameNode Node, bool IsCteRef, bool IsCorrelatedPath)> tableNameNodes,
        Stack<(GoogleSqlNode Node, ScopedNameSet? SelectAliases, ScopedNameSet? CteNames, HashSet<string>? TableQualifiers, ScopedNameSet? VisibleRangeVars)> stack,
        ScopedNameSet? accumulateInto = null)
    {
        BqFormatContext.EnsureStack();
        // H3: Flatten left-leaning JOIN chain with ctx.Tick() and mutate ONE ScopedNameSet per FROM clause in O(N) time/memory!
        var chain = new List<(GoogleSqlJoinTableExpression? Join, GoogleSqlTableExpression Table)>();
        var reversed = new List<(GoogleSqlJoinTableExpression Join, GoogleSqlTableExpression Right)>();
        var cur = root;
        while (cur is GoogleSqlJoinTableExpression j)
        {
            ctx.Tick();
            reversed.Add((j, j.Right));
            cur = j.Left;
        }
        chain.Add((null, cur));
        for (var i = reversed.Count - 1; i >= 0; i--)
        {
            ctx.Tick();
            chain.Add((reversed[i].Join, reversed[i].Right));
        }

        var currentRangeVars = accumulateInto ?? new ScopedNameSet(outerRangeVars);
        var childBuf = new List<object>(8);
        for (var i = 0; i < chain.Count; i++)
        {
            ctx.Tick();
            var table = chain[i].Table;
            if (table is GoogleSqlTableReference tr)
            {
                var leaf = BqRewriteRules.ExtractTableLeafName(tr.Name);
                var isCte = tr.Name.Segments.Count == 1 && leaf is not null && cteNames is not null && cteNames.Contains(leaf);
                var isCorrelated = BqQueryFormatter.IsCorrelatedRangeVarPath(currentRangeVars, tr.Name);
                if (BqLayoutHelpers.FirstToken(tr.Name) is { } first)
                    tableNameNodes[first.Start] = (tr.Name, isCte, isCorrelated);
                if (tr.ForSystemTime is not null)
                    stack.Push((tr.ForSystemTime, selectAliases, cteNames, tableQualifiers, currentRangeVars));
                if (tr.TableSample is not null)
                    stack.Push((tr.TableSample, selectAliases, cteNames, tableQualifiers, currentRangeVars));
            }
            else if (table is GoogleSqlParenthesizedTableExpression par)
            {
                CollectFromClauseLayoutOff(ctx, par.Inner, currentRangeVars, selectAliases, cteNames, tableQualifiers, tableNameNodes, stack, accumulateInto: currentRangeVars);
            }
            else if (table is GoogleSqlTableFunctionExpression)
            {
                stack.Push((table, selectAliases, cteNames, tableQualifiers, currentRangeVars));
            }
            else if (table is GoogleSqlPivotTableExpression or GoogleSqlUnpivotTableExpression or GoogleSqlMatchRecognizeTableExpression)
            {
                var pivotSource = table switch
                {
                    GoogleSqlPivotTableExpression pv => pv.Source,
                    GoogleSqlMatchRecognizeTableExpression mr => mr.Source,
                    _ => ((GoogleSqlUnpivotTableExpression)table).Source
                };
                CollectFromClauseLayoutOff(ctx, pivotSource, currentRangeVars, selectAliases, cteNames, tableQualifiers, tableNameNodes, stack, accumulateInto: currentRangeVars);
                childBuf.Clear();
                table.CollectChildren(childBuf);
                for (var c = childBuf.Count - 1; c >= 0; c--)
                    if (childBuf[c] is GoogleSqlNode child && !ReferenceEquals(child, pivotSource))
                        stack.Push((child, selectAliases, cteNames, tableQualifiers, currentRangeVars));
            }
            else
            {
                childBuf.Clear();
                table.CollectChildren(childBuf);
                for (var c = childBuf.Count - 1; c >= 0; c--)
                    if (childBuf[c] is GoogleSqlNode child)
                        stack.Push((child, selectAliases, cteNames, tableQualifiers, currentRangeVars));
            }

            BqQueryFormatter.RegisterSingleTableRangeVariable(table, currentRangeVars);

            if (chain[i].Join?.Condition is { } cond)
                stack.Push((cond, selectAliases, cteNames, tableQualifiers, currentRangeVars));
        }
    }

    private static HashSet<string> CollectSelectTableQualifiers(GoogleSqlTableExpression root)
    {
        var qualifiers = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var stack = new Stack<GoogleSqlTableExpression>();
        stack.Push(root);
        while (stack.Count > 0)
        {
            var cur = stack.Pop();
            switch (cur)
            {
                case GoogleSqlJoinTableExpression join:
                    stack.Push(join.Right);
                    stack.Push(join.Left);
                    break;
                case GoogleSqlParenthesizedTableExpression paren:
                    if (paren.Alias is not null)
                        qualifiers.Add(BqTokenRules.UnquoteBacktickSingle(paren.Alias.Alias.Text));
                    stack.Push(paren.Inner);
                    break;
                case GoogleSqlTableReference tr:
                    if (tr.Alias is not null)
                        qualifiers.Add(BqTokenRules.UnquoteBacktickSingle(tr.Alias.Alias.Text));
                    if (BqRewriteRules.ExtractTableLeafName(tr.Name) is { } leaf)
                        qualifiers.Add(leaf);
                    break;
                case GoogleSqlSubqueryTableExpression sub when sub.Alias is not null:
                    qualifiers.Add(BqTokenRules.UnquoteBacktickSingle(sub.Alias.Alias.Text));
                    break;
                case GoogleSqlUnnestTableExpression un when un.Alias is not null:
                    qualifiers.Add(BqTokenRules.UnquoteBacktickSingle(un.Alias.Alias.Text));
                    break;
                case GoogleSqlTableFunctionExpression tvf when tvf.Alias is not null:
                    qualifiers.Add(BqTokenRules.UnquoteBacktickSingle(tvf.Alias.Alias.Text));
                    break;
                case GoogleSqlPivotTableExpression pivot:
                    if (pivot.Alias is not null)
                        qualifiers.Add(BqTokenRules.UnquoteBacktickSingle(pivot.Alias.Alias.Text));
                    stack.Push(pivot.Source);
                    break;
                case GoogleSqlUnpivotTableExpression unpivot:
                    if (unpivot.Alias is not null)
                        qualifiers.Add(BqTokenRules.UnquoteBacktickSingle(unpivot.Alias.Alias.Text));
                    stack.Push(unpivot.Source);
                    break;
                case GoogleSqlMatchRecognizeTableExpression match:
                    if (match.Alias is not null)
                        qualifiers.Add(BqTokenRules.UnquoteBacktickSingle(match.Alias.Alias.Text));
                    stack.Push(match.Source);
                    break;
                case GoogleSqlGraphTableExpression graph when graph.Alias is not null:
                    qualifiers.Add(BqTokenRules.UnquoteBacktickSingle(graph.Alias.Alias.Text));
                    break;
            }
        }
        return qualifiers;
    }

    /// <summary>
    /// Returns <see langword="true"/> when <c>[startOffset, endOffset)</c> in <paramref name="fullSql"/>
    /// aligns cleanly with one or more complete GoogleSQL statements (ignoring surrounding whitespace/comments
    /// and optional trailing semicolons). Sub-statement ranges (e.g. ending before a table alias or WHERE clause)
    /// return <see langword="false"/> so Layout-OFF AST in-place rewrites never see a truncated FROM clause.
    /// </summary>
    internal static StatementRangeStatus CheckCompleteStatementRange(
        string fullSql,
        int startOffset,
        int endOffset,
        CancellationToken cancellationToken,
        out int parseErrorLine,
        out string? parseErrorMessage) =>
        CheckCompleteStatementRange(fullSql, startOffset, endOffset, cancellationToken, out parseErrorLine, out parseErrorMessage, out _);

    /// <param name="cut">
    /// Set when the range is not whole statements and starts or ends inside one (<see cref="BigQueryRangeCut"/>): its own
    /// text is then a fragment, whose parse error is not that statement's.
    /// </param>
    internal static StatementRangeStatus CheckCompleteStatementRange(
        string fullSql,
        int startOffset,
        int endOffset,
        CancellationToken cancellationToken,
        out int parseErrorLine,
        out string? parseErrorMessage,
        out BigQueryRangeCut? cut)
    {
        parseErrorLine = 1;
        parseErrorMessage = null;
        cut = null;
        cancellationToken.ThrowIfCancellationRequested();
        var fullTokens = SqlFormatLexer.Tokenize(fullSql, SqlFormatDialect.BigQuery, cancellationToken);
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
            return StatementRangeStatus.Complete;

        var script = GoogleSqlParser.Parse(
            fullSql,
            new GoogleSqlParserOptions(MaxInputLength: Math.Max(GoogleSqlParser.DefaultMaxInputLength, fullSql.Length)));

        // Validate contiguous statement slices per statement list (top-level and each scripting block body)
        // so an unbalanced range spanning across a block boundary (e.g. crossing `END IF;`) returns false.
        var listStack = new Stack<IReadOnlyList<GoogleSqlStatementNode>>();
        listStack.Push(script.Statements);
        var overlapsUnparsed = false;
        var firstUnparsedStart = int.MaxValue;

        while (listStack.Count > 0)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var statements = listStack.Pop();

            var matchedStartIdx = -1;
            for (var i = 0; i < statements.Count; i++)
            {
                var stmt = statements[i];
                if (stmt is not GoogleSqlUnparsedStatement)
                {
                    GoogleSqlToken? firstTok = null;
                    GoogleSqlToken? lastTok = null;
                    GoogleSqlToken? prevBeforeSemi = null;
                    foreach (var tok in stmt.DescendantTokens())
                    {
                        if (tok.Kind == GoogleSqlTokenKind.EndOfFile) continue;
                        firstTok ??= tok;
                        if (lastTok is not null) prevBeforeSemi = lastTok;
                        lastTok = tok;
                    }

                    if (firstTok is not null && lastTok is not null)
                    {
                        if (firstTok.Start == codeStart)
                            matchedStartIdx = i;

                        if (matchedStartIdx >= 0)
                        {
                            var matchesEnd = lastTok.End == codeEnd
                                || (lastTok.Kind == GoogleSqlTokenKind.Semicolon && prevBeforeSemi is not null && prevBeforeSemi.End == codeEnd);
                            if (matchesEnd)
                                return StatementRangeStatus.Complete;
                        }
                    }
                }
                else
                {
                    GoogleSqlToken? firstTok = null;
                    GoogleSqlToken? lastTok = null;
                    foreach (var tok in stmt.DescendantTokens())
                    {
                        if (tok.Kind == GoogleSqlTokenKind.EndOfFile) continue;
                        firstTok ??= tok;
                        lastTok = tok;
                    }
                    if (firstTok is not null && lastTok is not null && firstTok.Start < codeEnd && lastTok.End > codeStart
                        && (!overlapsUnparsed || firstTok.Start < firstUnparsedStart))
                    {
                        // The first statement the range overlaps, and its own error: the script's first error can be
                        // another statement's, outside the range.
                        overlapsUnparsed = true;
                        firstUnparsedStart = firstTok.Start;
                        parseErrorLine = Math.Max(1, firstTok.Line);
                        parseErrorMessage = script.Diagnostics.FirstOrDefault(d => d.Start >= firstTok.Start && d.Start <= lastTok.End)?.Message
                            ?? "Syntax error prevents formatting this range.";
                    }
                    if (matchedStartIdx >= 0)
                    {
                        // An unparsed statement inside the candidate slice breaks contiguity.
                        matchedStartIdx = -1;
                    }
                }

                EnqueueNestedStatementLists(stmt, listStack);
            }
        }

        cut = FindRangeCut(script, fullTokens, codeStart, codeEnd, cancellationToken);
        if (overlapsUnparsed)
            return StatementRangeStatus.ParseError;
        return StatementRangeStatus.Partial;
    }

    /// <summary>
    /// The complete statements inside a range that is not whole statements, from the outermost statement list that has
    /// any (a list's covered statements are contiguous), and what lies outside them: statements the parser could not read
    /// and code of statements it could. <see langword="null"/> when the range is those statements, give or take
    /// whitespace and comments.
    /// </summary>
    private static BigQueryRangeCut? FindRangeCut(
        GoogleSqlScript script,
        IReadOnlyList<SqlFormatToken> fullTokens,
        int codeStart,
        int codeEnd,
        CancellationToken cancellationToken)
    {
        var innerStart = -1;
        var innerEnd = -1;
        var unparsed = new List<(int Start, int CodeEnd, int End, GoogleSqlUnparsedStatement Statement)>();
        var level = new List<IReadOnlyList<GoogleSqlStatementNode>> { script.Statements };
        var nested = new Stack<IReadOnlyList<GoogleSqlStatementNode>>();
        while (level.Count > 0)
        {
            var nextLevel = new List<IReadOnlyList<GoogleSqlStatementNode>>();
            foreach (var statements in level)
            {
                var listInnerStart = -1;
                var listInnerEnd = -1;
                foreach (var stmt in statements)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    GoogleSqlToken? firstTok = null;
                    GoogleSqlToken? lastTok = null;
                    GoogleSqlToken? lastCodeTok = null;
                    foreach (var tok in stmt.DescendantTokens())
                    {
                        if (tok.Kind == GoogleSqlTokenKind.EndOfFile) continue;
                        firstTok ??= tok;
                        lastTok = tok;
                        if (tok.Kind != GoogleSqlTokenKind.Semicolon) lastCodeTok = tok;
                    }
                    if (firstTok is null || lastTok is null || lastTok.End <= codeStart || firstTok.Start >= codeEnd) continue;
                    lastCodeTok ??= lastTok;
                    if (firstTok.Start >= codeStart && lastCodeTok.End <= codeEnd)
                    {
                        if (listInnerStart < 0) listInnerStart = firstTok.Start;
                        listInnerEnd = lastTok.End <= codeEnd ? lastTok.End : lastCodeTok.End;
                    }
                    if (stmt is GoogleSqlUnparsedStatement unparsedStmt)
                        unparsed.Add((firstTok.Start, lastCodeTok.End, lastTok.End, unparsedStmt));
                    nested.Clear();
                    EnqueueNestedStatementLists(stmt, nested);
                    // The stack pops the last list first: reversed, the next level keeps document order.
                    var at = nextLevel.Count;
                    while (nested.Count > 0) nextLevel.Insert(at, nested.Pop());
                }
                if (innerStart < 0 && listInnerStart >= 0)
                {
                    innerStart = listInnerStart;
                    innerEnd = listInnerEnd;
                }
            }
            level = nextLevel;
        }

        if (innerStart >= 0 && innerStart <= codeStart && innerEnd >= codeEnd)
            return null;

        var outside = new List<BigQueryCutStatement>();
        foreach (var (start, codeEndOfStatement, end, statement) in unparsed)
        {
            // Inside on the terms that put it in the inner range: its code, not its `;`, which a selection can stop short of.
            if (innerStart >= 0 && start >= innerStart && codeEndOfStatement <= innerEnd) continue;
            outside.Add(new BigQueryCutStatement(start, end, statement.Span.StartLine, statement.Span.EndLine, statement.Reason.Message));
        }
        var cutsParsed = false;
        foreach (var tok in fullTokens)
        {
            if (tok.Start >= codeEnd) break;
            if (tok.Start < codeStart || tok.IsTrivia || tok.IsComment) continue;
            if (innerStart >= 0 && tok.Start >= innerStart && tok.Start < innerEnd) continue;
            if (outside.Any(o => tok.Start >= o.Start && tok.Start < o.End)) continue;
            cutsParsed = true;
            break;
        }
        return new BigQueryRangeCut(innerStart, innerEnd, outside, cutsParsed);
    }

    internal static bool IsCompleteStatementRange(
        string fullSql,
        int startOffset,
        int endOffset,
        CancellationToken cancellationToken) =>
        CheckCompleteStatementRange(fullSql, startOffset, endOffset, cancellationToken, out _, out _) == StatementRangeStatus.Complete;

    private static void EnqueueNestedStatementLists(
        GoogleSqlStatementNode stmt,
        Stack<IReadOnlyList<GoogleSqlStatementNode>> listStack)
    {
        switch (stmt)
        {
            case GoogleSqlBeginEndStatement beginEnd:
                if (beginEnd.Statements.Count > 0) listStack.Push(beginEnd.Statements);
                if (beginEnd.ExceptionClause is { Statements.Count: > 0 } exc) listStack.Push(exc.Statements);
                break;
            case GoogleSqlIfStatement ifStmt:
                if (ifStmt.ThenStatements.Count > 0) listStack.Push(ifStmt.ThenStatements);
                for (var i = 0; i < ifStmt.ElseIfClauses.Count; i++)
                {
                    if (ifStmt.ElseIfClauses[i].Statements.Count > 0)
                        listStack.Push(ifStmt.ElseIfClauses[i].Statements);
                }
                if (ifStmt.ElseClause is { Statements.Count: > 0 } elseClause) listStack.Push(elseClause.Statements);
                break;
            case GoogleSqlLoopStatement loopStmt:
                if (loopStmt.Statements.Count > 0) listStack.Push(loopStmt.Statements);
                break;
            case GoogleSqlWhileStatement whileStmt:
                if (whileStmt.Statements.Count > 0) listStack.Push(whileStmt.Statements);
                break;
            case GoogleSqlForStatement forStmt:
                if (forStmt.Statements.Count > 0) listStack.Push(forStmt.Statements);
                break;
            case GoogleSqlRepeatStatement repeatStmt:
                if (repeatStmt.Statements.Count > 0) listStack.Push(repeatStmt.Statements);
                break;
            case GoogleSqlCaseStatement caseStmt:
                for (var i = 0; i < caseStmt.WhenClauses.Count; i++)
                {
                    if (caseStmt.WhenClauses[i].Statements.Count > 0)
                        listStack.Push(caseStmt.WhenClauses[i].Statements);
                }
                if (caseStmt.ElseClause is { Statements.Count: > 0 } caseElse) listStack.Push(caseElse.Statements);
                break;
            case GoogleSqlCreateStatement createStmt when createStmt.ProcedureBody is { } procBody:
                if (procBody.Statements.Count > 0) listStack.Push(procBody.Statements);
                if (procBody.ExceptionClause is { Statements.Count: > 0 } procExc) listStack.Push(procExc.Statements);
                break;
        }
    }
}

/// <summary>
/// A range that starts or ends inside a statement, as <c>BigQueryFormatter.CheckCompleteStatementRange</c> finds it: the
/// complete statements inside it (<see cref="InnerStart"/>..<see cref="InnerEnd"/>, offsets of the checked text, -1 when it
/// holds none), the statements the parser could not read outside those, and whether code of a statement it could read lies
/// outside them.
/// </summary>
internal sealed record BigQueryRangeCut(int InnerStart, int InnerEnd, IReadOnlyList<BigQueryCutStatement> UnparsedOutside, bool CutsParsedStatement)
{
    public bool HasInner => InnerStart >= 0;
}

/// <summary>A statement the parser could not read, outside a range's complete statements: offsets and lines of the checked text.</summary>
internal sealed record BigQueryCutStatement(int Start, int End, int StartLine, int EndLine, string Reason);
