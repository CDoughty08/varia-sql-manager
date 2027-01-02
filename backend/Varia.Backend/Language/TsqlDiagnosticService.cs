using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

/// <summary>In-process T-SQL syntax and catalog-binding diagnostic engine backed by ScriptDom (<see cref="TSql180Parser"/>)
/// and Search Objects' <see cref="IndexLookup"/>. Works offline/disconnected, on Microsoft Entra ID, and while indexing
/// (syntax-only while building, full catalog binding once a database is Ready/Partial), using the dedicated 32 MB
/// reserved-stack <see cref="TsqlScopeReader.RunOnBackgroundParseThread{T}"/> worker and bounded-syntax guards so pathological
/// inputs can never overflow the stack, crash the backend, or block foreground completion/hover/definition parses.</summary>
internal static class TsqlDiagnosticService
{
    private const int MaxScriptTokens = 1_000_000;
    private const int MaxBatchTokens = 65_536;
    private const int MaxParenDepth = 64;
    private const int MaxStatementParens = 512;
    private const int MaxChainedMethodDots = 48;
    private const int MaxConsecutiveUnary = 32;
    private const int MaxExpressionOperators = 256;
    private const int MaxBlockDepth = 64;
    private const int MaxControlFlowDepth = 64;
    private const int MaxStatementJoins = 128;
    private const int MaxStatementSelects = 64;
    private const int MaxLocalTables = 256;
    private const int MaxScriptObjects = 1024;
    private const string DiagnosticSource = "sqlserver";

    private static readonly IReadOnlySet<string> TableLikeKinds = new HashSet<string>(StringComparer.Ordinal)
    {
        "table", "view", "function", "synonym", "tableType"
    };

    internal static readonly HashSet<TSqlTokenType> StatementBoundaryTokens =
    [
        TSqlTokenType.Select, TSqlTokenType.Insert, TSqlTokenType.Update, TSqlTokenType.Delete,
        TSqlTokenType.Merge, TSqlTokenType.With, TSqlTokenType.Create, TSqlTokenType.Alter,
        TSqlTokenType.Drop, TSqlTokenType.Declare, TSqlTokenType.Set, TSqlTokenType.If,
        TSqlTokenType.Else, TSqlTokenType.While, TSqlTokenType.Begin, TSqlTokenType.End,
        TSqlTokenType.Return, TSqlTokenType.Exec, TSqlTokenType.Execute, TSqlTokenType.Print,
        TSqlTokenType.Raiserror, TSqlTokenType.Use, TSqlTokenType.Truncate,
        TSqlTokenType.Commit, TSqlTokenType.Rollback
    ];

    internal const int MaxColdDatabases = 16;
    private const int MaxColdDatabaseChars = 128;

    internal static LanguageDiagnosticResult Analyze(
        LanguageRefreshRequest request,
        IndexLookup? lookup,
        string? defaultDatabase,
        CancellationToken cancellationToken = default) =>
        Analyze(new LanguageDiagnosticsRequest(request.DocumentId, request.Version, request.Text, request.Context), lookup, defaultDatabase, attachSequence: null, out _, cancellationToken);

    internal static LanguageDiagnosticResult Analyze(
        LanguageDiagnosticsRequest request,
        IndexLookup? lookup,
        string? defaultDatabase,
        long? attachSequence,
        out Dictionary<string, IndexLedgerTier> coldTiers,
        CancellationToken cancellationToken = default)
    {
        var (result, tiers) = AnalyzeAsync(request, lookup, defaultDatabase, attachSequence, cancellationToken).GetAwaiter().GetResult();
        coldTiers = tiers;
        return result;
    }

    internal static async Task<(LanguageDiagnosticResult Result, Dictionary<string, IndexLedgerTier> ColdTiers)> AnalyzeAsync(
        LanguageDiagnosticsRequest request,
        IndexLookup? lookup,
        string? defaultDatabase,
        long? attachSequence,
        CancellationToken cancellationToken = default)
    {
        var coldTiers = new Dictionary<string, IndexLedgerTier>(StringComparer.OrdinalIgnoreCase);
        cancellationToken.ThrowIfCancellationRequested();
        var text = request.Text;
        if (string.IsNullOrWhiteSpace(text))
            return (new(request.Version, [], false, AttachSequence: attachSequence), coldTiers);
        if (text.Length > TsqlLanguageService.MaxTextCharacters)
            return (new(request.Version, [], true, AttachSequence: attachSequence), coldTiers);

        var lines = new LineIndex(text);
        var collector = new DiagnosticCollector(lines);

        var quotedIdentifiers = true;
        var parser = new TSql180Parser(initialQuotedIdentifiers: quotedIdentifiers);
        var allTokens = parser.GetTokenStream(new StringReader(text), out var allLexErrors);
        if (allTokens.Count == 0)
            return (new(request.Version, [], false, AttachSequence: attachSequence), coldTiers);
        if (allTokens.Count > MaxScriptTokens)
            return (new(request.Version, [], true, AttachSequence: attachSequence), coldTiers);

        using var leaseScope = lookup?.LeaseScope();
        var batches = SplitBatches(allTokens, text.Length);
        var state = new ScriptState(defaultDatabase, lookup);
        var canReuseTokens = allLexErrors.Count == 0;

        foreach (var batch in batches)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (collector.IsTruncated) break;
            if (batch.End <= batch.Start) continue;

            IList<TSqlParserToken> batchTokens;
            int batchBaseOffset;
            if (canReuseTokens)
            {
                if (!HasNonWhitespaceTokens(allTokens, batch.StartToken, batch.EndToken)) continue;
                batchTokens = SliceBatchTokens(allTokens, batch, lines);
                batchBaseOffset = 0;
            }
            else
            {
                var slice = text[batch.Start..batch.End];
                if (string.IsNullOrWhiteSpace(slice)) continue;
                batchTokens = parser.GetTokenStream(new StringReader(slice), out var lexErrors);
                batchBaseOffset = batch.Start;
                if (lexErrors.Count > 0)
                {
                    foreach (var err in lexErrors)
                    {
                        var range = MapErrorRange(lines, text, batchBaseOffset, err, batchTokens);
                        collector.Add(range, err.Message, severity: 1, code: $"SQL{err.Number}");
                    }
                    continue;
                }
            }

            if (!BoundedDiagnosticSyntax(batchTokens))
            {
                collector.MarkIncomplete();
                continue;
            }

            // Keep only ScriptDom recursive-descent parsing on the 32 MB background parse thread;
            // run catalog BindingVisitor on the caller's ThreadPool thread so other tabs don't stall behind binding.
            var (parsed, parseErrors) = await TsqlScopeReader.RunOnBackgroundParseThreadAsync(() =>
            {
                var fragment = parser.Parse(batchTokens, out var errors);
                return (fragment, errors);
            }, cancellationToken);

            if (parseErrors.Count == 0 && parsed is TSqlScript script)
            {
                var binder = new BindingVisitor(lookup, state, batchBaseOffset, collector, cancellationToken);
                script.Accept(binder);
                // GO starts another parse on the same connection.
                if (binder.QuotedIdentifiers is { } nextMode && nextMode != quotedIdentifiers)
                {
                    quotedIdentifiers = nextMode;
                    parser = new TSql180Parser(initialQuotedIdentifiers: quotedIdentifiers);
                }
            }
            else if (parseErrors.Count > 0)
            {
                foreach (var err in parseErrors)
                {
                    var range = MapErrorRange(lines, text, batchBaseOffset, err, batchTokens);
                    collector.Add(range, err.Message, severity: 1, code: $"SQL{err.Number}");
                }
            }
        }

        foreach (var (db, tier) in state.ColdTiers) coldTiers[db] = tier;
        return (collector.Build(request.Version, state.ColdOrder, attachSequence), coldTiers);
    }

    internal static bool BoundedDiagnosticSyntax(IList<TSqlParserToken> tokens)
    {
        if (tokens.Count > MaxBatchTokens) return false;
        var parenDepth = 0;
        var stmtParens = 0;
        var chainedDots = 0;
        var chainDepth = 0;
        var unary = 0;
        var exprOps = 0;
        var beginDepth = 0;
        var caseDepth = 0;
        var controlFlowDepth = 0;
        var inControlHeader = false;
        var stmtJoins = 0;
        var stmtSelects = 0;
        var prevType = TSqlTokenType.None;

        for (var i = 0; i < tokens.Count; i++)
        {
            var token = tokens[i];
            var type = token.TokenType;
            if (type is TSqlTokenType.WhiteSpace or TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment or TSqlTokenType.EndOfFile)
                continue;

            var text = token.Text ?? "";

            if (type == TSqlTokenType.Semicolon && parenDepth == 0)
            {
                stmtParens = 0;
                chainedDots = 0;
                exprOps = 0;
                stmtJoins = 0;
                stmtSelects = 0;
                unary = 0;
                var nextType = NextNonTriviaType(tokens, i);
                if (nextType != TSqlTokenType.Else)
                {
                    if (beginDepth == 0) controlFlowDepth = 0;
                    inControlHeader = false;
                }
                prevType = type;
                continue;
            }

            if (type == TSqlTokenType.Comma && parenDepth == 0)
            {
                exprOps = 0;
                unary = 0;
                if (chainedDots > 0 && parenDepth <= chainDepth) chainedDots = 0;
                prevType = type;
                continue;
            }

            if (parenDepth == 0 && StatementBoundaryTokens.Contains(type))
            {
                if (IsTopLevelStatementBoundary(tokens, i, type, prevType, caseDepth))
                {
                    exprOps = 0;
                    if (chainedDots > 0 && parenDepth <= chainDepth) chainedDots = 0;
                    stmtParens = 0;
                    stmtJoins = 0;
                    stmtSelects = 0;
                    unary = 0;

                    if (type is TSqlTokenType.If or TSqlTokenType.While)
                    {
                        if (inControlHeader)
                        {
                            if (++controlFlowDepth > MaxControlFlowDepth) return false;
                        }
                        else
                        {
                            controlFlowDepth = 1;
                        }
                        inControlHeader = true;
                    }
                    else if (type == TSqlTokenType.Else)
                    {
                        inControlHeader = true;
                    }
                    else
                    {
                        inControlHeader = false;
                    }
                }
                else if (caseDepth == 0 && type == TSqlTokenType.Select && prevType != TSqlTokenType.Dot)
                {
                    exprOps = 0;
                    if (chainedDots > 0 && parenDepth <= chainDepth) chainedDots = 0;
                }
            }

            if (type == TSqlTokenType.LeftParenthesis)
            {
                if (++parenDepth > MaxParenDepth || ++stmtParens > MaxStatementParens) return false;
            }
            else if (type == TSqlTokenType.RightParenthesis)
            {
                if (parenDepth > 0) parenDepth--;
                if (chainedDots > 0 && parenDepth < chainDepth) chainedDots = 0;
            }

            if (type == TSqlTokenType.Dot)
            {
                if (prevType == TSqlTokenType.RightParenthesis)
                {
                    if (chainedDots == 0) chainDepth = parenDepth;
                    if (++chainedDots > MaxChainedMethodDots) return false;
                }
            }
            else if (chainedDots > 0 && parenDepth <= chainDepth && prevType != TSqlTokenType.Dot
                && type is not (TSqlTokenType.Identifier or TSqlTokenType.QuotedIdentifier or TSqlTokenType.AsciiStringOrQuotedIdentifier
                    or TSqlTokenType.LeftParenthesis or TSqlTokenType.RightParenthesis))
            {
                chainedDots = 0;
            }

            if (type == TSqlTokenType.Case)
            {
                if (++caseDepth + beginDepth > MaxBlockDepth) return false;
            }
            else if (type == TSqlTokenType.Begin && !IsBeginTransaction(tokens, i))
            {
                if (++beginDepth + caseDepth > MaxBlockDepth) return false;
            }
            else if (type == TSqlTokenType.End)
            {
                if (caseDepth > 0) caseDepth--;
                else if (beginDepth > 0) beginDepth--;
            }

            if (type == TSqlTokenType.Join || string.Equals(text, "APPLY", StringComparison.OrdinalIgnoreCase))
            {
                if (++stmtJoins > MaxStatementJoins) return false;
            }

            if (type is TSqlTokenType.Union or TSqlTokenType.Intersect or TSqlTokenType.Except)
            {
                if (++stmtSelects > MaxStatementSelects) return false;
            }

            var isUnary = text is "+" or "-" or "~" || string.Equals(text, "NOT", StringComparison.OrdinalIgnoreCase);
            unary = isUnary ? unary + 1 : 0;
            if (unary > MaxConsecutiveUnary) return false;

            if (type is TSqlTokenType.DoubleColon or TSqlTokenType.Collate
                || text is "+" or "-" or "~" or "*" or "/" or "%" or "^" or "|" or "||" or "&" or "=" or "<" or ">" or "<>" or "<=" or ">=" or "!=" or "!<" or "!>" or "+=" or "-=" or "*=" or "/=" or "%=" or "&=" or "|=" or "^=" or "::"
                || string.Equals(text, "AND", StringComparison.OrdinalIgnoreCase)
                || string.Equals(text, "OR", StringComparison.OrdinalIgnoreCase)
                || string.Equals(text, "COLLATE", StringComparison.OrdinalIgnoreCase)
                || string.Equals(text, "AT", StringComparison.OrdinalIgnoreCase))
            {
                if (++exprOps > MaxExpressionOperators) return false;
            }

            prevType = type;
        }
        return true;
    }

    internal static bool IsTopLevelStatementBoundary(IList<TSqlParserToken> tokens, int index, TSqlTokenType type, TSqlTokenType prevType, int caseDepth)
    {
        if (prevType == TSqlTokenType.Dot) return false;
        if (caseDepth > 0 && type is TSqlTokenType.Else or TSqlTokenType.End) return false;
        return type switch
        {
            // UNION / INTERSECT / EXCEPT branches stay in the same query so hostile set-op chains still trip stmtSelects.
            TSqlTokenType.Select => prevType is not (TSqlTokenType.Union or TSqlTokenType.All or TSqlTokenType.Intersect or TSqlTokenType.Except),
            // Table/index/query hints `WITH (NOLOCK)` stay in the same statement so `FROM t WITH (NOLOCK) CROSS JOIN ...` still trips stmtJoins.
            TSqlTokenType.With => NextNonTriviaType(tokens, index) != TSqlTokenType.LeftParenthesis
                && prevType is not (TSqlTokenType.Identifier or TSqlTokenType.QuotedIdentifier or TSqlTokenType.AsciiStringOrQuotedIdentifier or TSqlTokenType.RightParenthesis),
            // `MERGE ... WHEN MATCHED THEN UPDATE SET ...` keeps SET attached to the enclosing MERGE.
            TSqlTokenType.Set => prevType != TSqlTokenType.Update,
            // MERGE WHEN MATCHED THEN UPDATE/DELETE/INSERT and ON UPDATE/DELETE clauses belong to the enclosing statement.
            TSqlTokenType.Insert or TSqlTokenType.Update or TSqlTokenType.Delete => prevType is not (TSqlTokenType.Then or TSqlTokenType.On),
            _ => true
        };
    }

    internal static bool IsBeginTransaction(IList<TSqlParserToken> tokens, int index)
    {
        for (var j = index + 1; j < tokens.Count; j++)
        {
            var t = tokens[j];
            if (t.TokenType is TSqlTokenType.WhiteSpace or TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment) continue;
            return t.TokenType is TSqlTokenType.Transaction or TSqlTokenType.Distributed
                || string.Equals(t.Text, "TRAN", StringComparison.OrdinalIgnoreCase)
                || string.Equals(t.Text, "TRANSACTION", StringComparison.OrdinalIgnoreCase);
        }
        return false;
    }

    internal static TSqlTokenType NextNonTriviaType(IList<TSqlParserToken> tokens, int index)
    {
        for (var j = index + 1; j < tokens.Count; j++)
        {
            var t = tokens[j].TokenType;
            if (t is not (TSqlTokenType.WhiteSpace or TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment)) return t;
        }
        return TSqlTokenType.EndOfFile;
    }

    private readonly record struct BatchSpan(int Start, int End, int StartToken, int EndToken);

    private static bool HasNonWhitespaceTokens(IList<TSqlParserToken> tokens, int startToken, int endToken)
    {
        for (var i = startToken; i < endToken && i < tokens.Count; i++)
        {
            if (tokens[i].TokenType is not (TSqlTokenType.WhiteSpace or TSqlTokenType.EndOfFile))
                return true;
        }
        return false;
    }

    private static IList<TSqlParserToken> SliceBatchTokens(IList<TSqlParserToken> allTokens, BatchSpan batch, LineIndex lines)
    {
        if (batch.StartToken == 0 && batch.EndToken == allTokens.Count)
            return allTokens;
        var endToken = Math.Min(batch.EndToken, allTokens.Count);
        while (endToken > batch.StartToken && allTokens[endToken - 1].TokenType == TSqlTokenType.EndOfFile)
            endToken--;
        var count = Math.Max(0, endToken - batch.StartToken);
        var slice = new List<TSqlParserToken>(count + 1);
        for (var i = batch.StartToken; i < endToken; i++)
            slice.Add(allTokens[i]);
        if (endToken < allTokens.Count && allTokens[endToken].TokenType == TSqlTokenType.EndOfFile)
        {
            slice.Add(allTokens[endToken]);
        }
        else
        {
            var endPos = lines.PositionOf(batch.End);
            slice.Add(new TSqlParserToken(TSqlTokenType.EndOfFile, batch.End, "", endPos.Line + 1, endPos.Character + 1));
        }
        return slice;
    }

    private static List<BatchSpan> SplitBatches(IList<TSqlParserToken> tokens, int textLength)
    {
        var batches = new List<BatchSpan>();
        var batchStart = 0;
        var batchStartToken = 0;

        for (var i = 0; i < tokens.Count; i++)
        {
            var tok = tokens[i];
            if (tok.TokenType != TSqlTokenType.Go) continue;

            if (tok.Offset > batchStart)
                batches.Add(new BatchSpan(batchStart, tok.Offset, batchStartToken, i));

            // Advance past `GO`, optional same-line repeat count (`GO 5`), and same-line comments/whitespace.
            var afterGo = tok.Offset + (tok.Text?.Length ?? 0);
            var j = i + 1;
            var sawCount = false;
            var nextStartToken = j;
            while (j < tokens.Count)
            {
                var next = tokens[j];
                if (next.TokenType == TSqlTokenType.WhiteSpace)
                {
                    var nlIdx = next.Text.IndexOfAny(['\r', '\n']);
                    if (nlIdx >= 0)
                    {
                        var endOfLine = nlIdx;
                        if (next.Text[nlIdx] == '\r' && nlIdx + 1 < next.Text.Length && next.Text[nlIdx + 1] == '\n')
                            endOfLine++;
                        afterGo = next.Offset + endOfLine + 1;
                        nextStartToken = j + 1;
                        break;
                    }
                    afterGo = next.Offset + next.Text.Length;
                    j++;
                    nextStartToken = j;
                    continue;
                }
                if (next.TokenType == TSqlTokenType.SingleLineComment)
                {
                    afterGo = next.Offset + next.Text.Length;
                    j++;
                    nextStartToken = j;
                    continue;
                }
                if (next.TokenType == TSqlTokenType.MultilineComment && !next.Text.Contains('\n') && !next.Text.Contains('\r'))
                {
                    afterGo = next.Offset + next.Text.Length;
                    j++;
                    nextStartToken = j;
                    continue;
                }
                if (!sawCount && next.TokenType == TSqlTokenType.Integer)
                {
                    sawCount = true;
                    afterGo = next.Offset + next.Text.Length;
                    j++;
                    nextStartToken = j;
                    continue;
                }
                // Any unexpected non-trivia token on the GO line stays at the start of the next batch so ScriptDom flags it.
                nextStartToken = j;
                break;
            }
            batchStart = Math.Min(textLength, afterGo);
            batchStartToken = nextStartToken;
            i = Math.Max(i, nextStartToken - 1);
        }

        if (batchStart < textLength)
            batches.Add(new BatchSpan(batchStart, textLength, batchStartToken, tokens.Count));

        return batches;
    }

    private static LanguageRange MapErrorRange(LineIndex lines, string text, int batchBaseOffset, ParseError error, IList<TSqlParserToken> batchTokens)
    {
        var relOffset = Math.Clamp(error.Offset, 0, Math.Max(0, text.Length - batchBaseOffset));
        var globalStart = Math.Clamp(batchBaseOffset + relOffset, 0, text.Length);
        var globalEnd = globalStart;

        // Binary search for the rightmost token whose Offset <= relOffset (capped to a single line).
        var lo = 0;
        var hi = batchTokens.Count - 1;
        var match = -1;
        while (lo <= hi)
        {
            var mid = lo + ((hi - lo) >> 1);
            if (batchTokens[mid].Offset <= relOffset)
            {
                match = mid;
                lo = mid + 1;
            }
            else
            {
                hi = mid - 1;
            }
        }
        while (match >= 0 && batchTokens[match].TokenType == TSqlTokenType.EndOfFile)
            match--;
        if (match >= 0)
        {
            var tok = batchTokens[match];
            var tokLen = tok.Text?.Length ?? 0;
            if (relOffset >= tok.Offset && relOffset < tok.Offset + tokLen && tok.TokenType != TSqlTokenType.WhiteSpace)
            {
                var end = Math.Min(text.Length, batchBaseOffset + tok.Offset + tokLen);
                // Cap range to the end of the start line so unclosed multi-line tokens don't paint the whole file.
                var nl = text.IndexOfAny(['\r', '\n'], globalStart, end - globalStart);
                globalEnd = nl >= 0 ? nl : end;
            }
        }

        if (globalEnd <= globalStart && globalStart < text.Length && text[globalStart] is not ('\r' or '\n'))
        {
            globalEnd = globalStart + 1;
        }

        // Never split a UTF-16 surrogate pair at either boundary (whether from a token or the 1-char fallback).
        if (globalStart > 0 && globalStart < text.Length && char.IsLowSurrogate(text[globalStart]) && char.IsHighSurrogate(text[globalStart - 1]))
            globalStart--;
        if (globalEnd > globalStart && globalEnd < text.Length && char.IsLowSurrogate(text[globalEnd]) && char.IsHighSurrogate(text[globalEnd - 1]))
            globalEnd++;

        return lines.RangeOf(globalStart, globalEnd - globalStart);
    }

    private sealed class LineIndex
    {
        private readonly int[] starts;
        private readonly int[] lengths;
        private readonly int textLength;

        public LineIndex(string text)
        {
            textLength = text.Length;
            var s = new List<int> { 0 };
            var l = new List<int>();
            var start = 0;
            for (var at = 0; at < text.Length; at++)
            {
                if (text[at] is not ('\r' or '\n')) continue;
                l.Add(at - start);
                if (text[at] == '\r' && at + 1 < text.Length && text[at + 1] == '\n') at++;
                start = at + 1;
                s.Add(start);
            }
            l.Add(text.Length - start);
            starts = [.. s];
            lengths = [.. l];
        }

        public LanguagePosition PositionOf(int offset)
        {
            offset = Math.Clamp(offset, 0, textLength);
            var idx = Array.BinarySearch(starts, offset);
            if (idx < 0) idx = Math.Max(0, (~idx) - 1);
            var ch = Math.Clamp(offset - starts[idx], 0, lengths[idx]);
            return new LanguagePosition(idx, ch);
        }

        public LanguageRange RangeOf(int startOffset, int length)
        {
            var s = Math.Clamp(startOffset, 0, textLength);
            var e = Math.Clamp(s + Math.Max(0, length), s, textLength);
            var startPos = PositionOf(s);
            var endPos = PositionOf(e);
            if (endPos.Line < startPos.Line || (endPos.Line == startPos.Line && endPos.Character < startPos.Character))
                endPos = startPos;
            return new LanguageRange(startPos, endPos);
        }
    }

    private sealed class DiagnosticCollector(LineIndex lines)
    {
        private readonly List<LanguageDiagnostic> items = [];
        private readonly HashSet<(int Sl, int Sc, int El, int Ec, string Code, string Msg)> seen = [];
        private int totalChars;
        private bool incomplete;

        public bool IsTruncated => incomplete && (items.Count >= TsqlLanguageService.MaxDiagnosticItems || totalChars >= TsqlLanguageService.MaxDiagnosticCharacters);

        public void MarkIncomplete() => incomplete = true;

        public void Add(LanguageRange range, string message, int severity = 1, string? code = null)
        {
            if (string.IsNullOrWhiteSpace(message)) return;
            if (items.Count >= TsqlLanguageService.MaxDiagnosticItems)
            {
                incomplete = true;
                return;
            }
            if (message.Length > TsqlLanguageService.MaxDiagnosticMessageCharacters)
            {
                message = message[..TsqlLanguageService.MaxDiagnosticMessageCharacters];
                incomplete = true;
            }
            var safeCode = code is { Length: > 128 } ? code[..128] : code;
            var key = (range.Start.Line, range.Start.Character, range.End.Line, range.End.Character, safeCode ?? "", message);
            if (!seen.Add(key)) return;

            var delta = message.Length + (safeCode?.Length ?? 0) + DiagnosticSource.Length;
            if (totalChars + delta > TsqlLanguageService.MaxDiagnosticCharacters)
            {
                incomplete = true;
                return;
            }
            totalChars += delta;
            items.Add(new LanguageDiagnostic(range, message, severity, safeCode, DiagnosticSource));
        }

        public void AddFragment(TSqlFragment fragment, int batchBaseOffset, string message, string code, int severity = 1)
        {
            var range = fragment.StartOffset >= 0 && fragment.FragmentLength >= 0
                ? lines.RangeOf(batchBaseOffset + fragment.StartOffset, fragment.FragmentLength)
                : lines.RangeOf(batchBaseOffset, 0);
            Add(range, message, severity, code);
        }

        public LanguageDiagnosticResult Build(int version, IReadOnlyList<string> coldOrder, long? attachSequence)
        {
            if (coldOrder.Count == 0)
                return new(version, items, incomplete, AttachSequence: attachSequence);
            var bounded = new List<string>(Math.Min(coldOrder.Count, MaxColdDatabases));
            var truncated = false;
            foreach (var name in coldOrder)
            {
                if (name.Length is 0 or > MaxColdDatabaseChars || bounded.Count >= MaxColdDatabases) truncated = true;
                else bounded.Add(name);
            }
            return new(version, items, incomplete,
                ColdDatabases: bounded,
                ColdTruncated: truncated ? true : null,
                ColdCount: coldOrder.Count,
                AttachSequence: attachSequence);
        }
    }

    private sealed record ScriptLocalTable(
        string Name,
        HashSet<string> Columns,
        bool HasCompleteColumns);

    private static string? NormalizePart(Identifier? id) =>
        id?.Value is { Length: > 0 } value ? value : null;

    private sealed class ObjectPairComparer(IEqualityComparer<string> inner) : IEqualityComparer<(string Schema, string Name)>
    {
        public bool Equals((string Schema, string Name) x, (string Schema, string Name) y) =>
            inner.Equals(x.Schema, y.Schema) && inner.Equals(x.Name, y.Name);

        public int GetHashCode((string Schema, string Name) obj) =>
            HashCode.Combine(inner.GetHashCode(obj.Schema), inner.GetHashCode(obj.Name));
    }

    // A changed schema-qualified object may also be reached through the login's unknown default schema.
    private sealed class CatalogChanges(IEqualityComparer<string> comparer, CatalogChanges? inherited = null)
    {
        private readonly HashSet<(string Schema, string Name)> qualified = new(new ObjectPairComparer(comparer));
        private readonly HashSet<string> unqualified = new(comparer);
        public bool UnknownDatabase { get; set; }
        public CatalogChanges InModule() => new(comparer, this);

        public void Mark(string? schema, string name)
        {
            if (qualified.Count >= MaxScriptObjects) { UnknownDatabase = true; return; }
            qualified.Add((schema ?? "", name));
            unqualified.Add(name);
        }

        public bool Affects(string? schema, string name) =>
            UnknownDatabase || (schema is null ? unqualified.Contains(name)
                : qualified.Contains((schema, name)) || qualified.Contains(("", name)))
            || inherited?.Affects(schema, name) == true;
    }

    private sealed class DbScriptObjects(IEqualityComparer<string> comparer)
    {
        public CatalogChanges Changes { get; } = new(comparer);
        public HashSet<(string Schema, string Name)> CreatedObjects { get; } = new(new ObjectPairComparer(comparer));
        public Dictionary<(string Schema, string Name), ScriptLocalTable> CreatedTables { get; } = new(new ObjectPairComparer(comparer));
        public HashSet<(string Schema, string Name)> AlteredTables { get; } = new(new ObjectPairComparer(comparer));
        public HashSet<string> CreatedSchemas { get; } = new(comparer);
    }

    private sealed class ScriptState(string? activeDatabase, IndexLookup? lookup)
    {
        private readonly Dictionary<string, DbScriptObjects> byDatabase = new(StringComparer.OrdinalIgnoreCase);

        public string? ActiveDatabase { get; set; } = activeDatabase;
        public Dictionary<string, ScriptLocalTable> TempTables { get; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, HashSet<string>> SchemaCache { get; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, IndexLedgerTier> ColdTiers { get; } = new(StringComparer.OrdinalIgnoreCase);
        public List<string> ColdOrder { get; } = [];
        public int TotalCreatedObjects { get; set; }
        public int TotalCreatedSchemas { get; set; }

        public void RecordCold(string database, IndexLedgerTier tier)
        {
            if (string.IsNullOrEmpty(database) || tier == IndexLedgerTier.None) return;
            if (ColdTiers.TryGetValue(database, out var existing)) ColdTiers[database] = existing | tier;
            else { ColdTiers[database] = tier; ColdOrder.Add(database); }
        }

        public DbScriptObjects ForDatabase(string? dbName)
        {
            var key = dbName ?? "";
            if (byDatabase.TryGetValue(key, out var existing)) return existing;
            var comparer = !string.IsNullOrEmpty(dbName) && lookup is not null
                ? TsqlCompletionService.CollationComparer(lookup.Database(dbName))
                : StringComparer.OrdinalIgnoreCase;
            var created = new DbScriptObjects(comparer);
            byDatabase[key] = created;
            return created;
        }

        public static (string Schema, string Name) ObjectPair(string? schema, string name) =>
            (string.IsNullOrEmpty(schema) ? "dbo" : schema, name);
    }

    private sealed record BoundSource(
        string ExposureName,
        bool HasExplicitAlias,
        SchemaObjectName? SchemaObject,
        string? ResolvedDatabase,
        string? ResolvedSchema,
        string? ResolvedName,
        bool HasCompleteColumns,
        IReadOnlySet<string> Columns,
        IEqualityComparer<string> Comparer,
        TSqlFragment? AliasFragment,
        bool IsVirtualExposure = false)
    {
        public bool MatchesExposure(string qualifier) =>
            IsVirtualExposure
                ? string.Equals(ExposureName, qualifier, StringComparison.OrdinalIgnoreCase)
                : Comparer.Equals(ExposureName, qualifier);
    }

    private sealed record BoundCte(
        string Name,
        HashSet<string> Columns,
        bool HasCompleteColumns);

    private sealed class QueryScope(
        QueryScope? outer,
        IReadOnlyList<BoundSource> sources,
        IEqualityComparer<string> comparer,
        HashSet<string>? selectAliases = null)
    {
        public QueryScope? Outer { get; } = outer;
        public IReadOnlyList<BoundSource> Sources { get; } = sources;
        public IEqualityComparer<string> Comparer { get; } = comparer;
        public HashSet<string>? SelectAliases { get; } = selectAliases;
        public bool InOrderBy { get; set; }
    }

    private sealed class BindingVisitor : TSqlFragmentVisitor
    {
        private readonly IndexLookup? lookup;
        private readonly ScriptState state;
        private readonly int batchBaseOffset;
        private readonly DiagnosticCollector collector;
        private readonly CancellationToken cancellationToken;
        private Dictionary<string, ScriptLocalTable> tableVars;
        private Dictionary<string, BoundCte> visibleCtes;
        private readonly Stack<QueryScope?> scopeStack = new();
        private int conditionalDepth;
        private int suppressColumnDepth;
        private BoundSource? triggerTableSource;
        private Dictionary<DbScriptObjects, CatalogChanges>? moduleChanges;

        public BindingVisitor(
            IndexLookup? lookup,
            ScriptState state,
            int batchBaseOffset,
            DiagnosticCollector collector,
            CancellationToken cancellationToken)
        {
            this.lookup = lookup;
            this.state = state;
            this.batchBaseOffset = batchBaseOffset;
            this.collector = collector;
            this.cancellationToken = cancellationToken;
            var comp = ActiveComparer();
            tableVars = new Dictionary<string, ScriptLocalTable>(comp);
            visibleCtes = new Dictionary<string, BoundCte>(comp);
        }

        private QueryScope? CurrentScope => scopeStack.Count > 0 ? scopeStack.Peek() : null;

        private IEqualityComparer<string> ActiveComparer(string? dbName = null)
        {
            if (lookup is null) return StringComparer.OrdinalIgnoreCase;
            var targetDb = dbName ?? state.ActiveDatabase;
            if (string.IsNullOrEmpty(targetDb)) return StringComparer.OrdinalIgnoreCase;
            return TsqlCompletionService.CollationComparer(lookup.Database(targetDb));
        }

        private bool IsSystemSchema(string? schema) =>
            string.Equals(schema, "sys", StringComparison.OrdinalIgnoreCase)
            || string.Equals(schema, "INFORMATION_SCHEMA", StringComparison.OrdinalIgnoreCase);

        private bool CanCheckObjects(LookupDatabase db, string? schema)
        {
            if (db.Held is null || db.State is not (LookupState.Ready or LookupState.Partial)) return false;
            if (db.NamesCold)
            {
                state.RecordCold(db.Database, IndexLedgerTier.Names | (db.ChildrenCold ? IndexLedgerTier.Children : IndexLedgerTier.None));
                collector.MarkIncomplete();
                return false;
            }
            if (IsSystemSchema(schema) && db.Gaps.HasFlag(LookupGaps.SystemObjectsLeftOut)) return false;
            return true;
        }

        private bool CanCheckColumns(LookupDatabase db, string? schema)
        {
            if (!CanCheckObjects(db, schema)) return false;
            if (db.ChildrenCold)
            {
                state.RecordCold(db.Database, IndexLedgerTier.Children);
                collector.MarkIncomplete();
                return false;
            }
            if (db.Held is { } read && !read.ChildrenLeftOut)
            {
                var leased = lookup!.LeaseDatabase(db.Database, IndexLedgerTier.Names | IndexLedgerTier.Children);
                if (leased is null || (read.Tiered && (leased.Hot & IndexLedgerTier.Children) == 0) || leased.Table.ChildrenCold)
                {
                    state.RecordCold(db.Database, IndexLedgerTier.Children);
                    collector.MarkIncomplete();
                    return false;
                }
            }
            if (db.Gaps.HasFlag(LookupGaps.ChildrenLeftOut)) return false;
            return true;
        }

        public override void ExplicitVisit(UseStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (node.DatabaseName?.Value is { Length: > 0 } dbName)
            {
                state.ActiveDatabase = dbName;
                var comp = ActiveComparer();
                var reboundVars = new Dictionary<string, ScriptLocalTable>(comp);
                foreach (var (k, v) in tableVars) reboundVars[k] = v;
                tableVars = reboundVars;
                var reboundCtes = new Dictionary<string, BoundCte>(comp);
                foreach (var (k, v) in visibleCtes) reboundCtes[k] = v;
                visibleCtes = reboundCtes;
            }
        }

        private string? creatingSchema;

        public bool? QuotedIdentifiers { get; private set; }

        public override void ExplicitVisit(PredicateSetStatement node)
        {
            // The last SET in the ad hoc batch applies at parse time, including inside a block.
            // Defining a procedure, function or trigger does not change the caller's parser.
            if (moduleChanges is null && (node.Options & SetOptions.QuotedIdentifier) != 0)
                QuotedIdentifiers = node.IsOn;
        }

        public override void ExplicitVisit(CreateSchemaStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (node.Name?.Value is { Length: > 0 } schemaName && state.TotalCreatedSchemas < MaxScriptObjects)
            {
                if (state.ForDatabase(state.ActiveDatabase).CreatedSchemas.Add(schemaName))
                    state.TotalCreatedSchemas++;
            }
            var previous = creatingSchema;
            creatingSchema = NormalizePart(node.Name);
            try { base.ExplicitVisit(node); }
            finally { creatingSchema = previous; }
        }

        public override void ExplicitVisit(CreateTableStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var name = NormalizePart(node.SchemaObjectName?.BaseIdentifier);
            if (name is null) return;
            var db = NormalizePart(node.SchemaObjectName?.DatabaseIdentifier);
            var cols = new HashSet<string>(ActiveComparer(db));
            if (node.Definition?.ColumnDefinitions is { Count: > 0 } defs)
            {
                foreach (var col in defs)
                    if (col.ColumnIdentifier?.Value is { Length: > 0 } colName) cols.Add(colName);
            }
            var complete = cols.Count > 0 && conditionalDepth == 0;
            if (name.StartsWith('#'))
            {
                if (state.TempTables.Count < MaxLocalTables)
                {
                    if (state.TempTables.TryGetValue(name, out var existing))
                    {
                        var merged = new HashSet<string>(existing.Columns, StringComparer.OrdinalIgnoreCase);
                        merged.UnionWith(cols);
                        state.TempTables[name] = new ScriptLocalTable(name, merged, HasCompleteColumns: false);
                    }
                    else
                    {
                        state.TempTables[name] = new ScriptLocalTable(name, cols, complete);
                    }
                }
            }
            else if (state.TotalCreatedObjects < MaxScriptObjects)
            {
                var targetDb = db ?? state.ActiveDatabase;
                var schema = NormalizePart(node.SchemaObjectName?.SchemaIdentifier) ?? creatingSchema;
                var dbState = state.ForDatabase(targetDb);
                var pair = ScriptState.ObjectPair(schema, name);
                if (dbState.CreatedObjects.Add(pair)) state.TotalCreatedObjects++;
                dbState.CreatedTables[pair] = new ScriptLocalTable(name, cols, complete);
            }
        }

        public override void ExplicitVisit(AlterTableAddTableElementStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            RecordAlteredTable(node.SchemaObjectName, node.Definition?.ColumnDefinitions);
        }

        public override void ExplicitVisit(AlterTableAlterColumnStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            RecordAlteredTable(node.SchemaObjectName, null);
        }

        public override void ExplicitVisit(AlterTableDropTableElementStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            RecordAlteredTable(node.SchemaObjectName, null);
        }

        private void RecordAlteredTable(SchemaObjectName? objName, IList<ColumnDefinition>? addedColumns)
        {
            var baseName = NormalizePart(objName?.BaseIdentifier);
            if (baseName is null) return;
            if (baseName.StartsWith('#'))
            {
                if (state.TempTables.TryGetValue(baseName, out var existing))
                {
                    var merged = new HashSet<string>(existing.Columns, StringComparer.OrdinalIgnoreCase);
                    if (addedColumns is not null)
                        foreach (var col in addedColumns)
                            if (col.ColumnIdentifier?.Value is { Length: > 0 } cn) merged.Add(cn);
                    state.TempTables[baseName] = new ScriptLocalTable(baseName, merged, HasCompleteColumns: addedColumns is not null && existing.HasCompleteColumns && conditionalDepth == 0);
                }
                return;
            }
            var db = NormalizePart(objName?.DatabaseIdentifier) ?? state.ActiveDatabase;
            var schema = NormalizePart(objName?.SchemaIdentifier);
            state.ForDatabase(db).AlteredTables.Add(ScriptState.ObjectPair(schema, baseName));
        }

        public override void ExplicitVisit(DropTableStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            foreach (var obj in node.Objects)
            {
                var name = obj.BaseIdentifier?.Value;
                if (!string.IsNullOrEmpty(name) && name.StartsWith('#') && conditionalDepth == 0)
                    state.TempTables.Remove(name);
            }
        }

        public override void ExplicitVisit(CreateViewStatement node) => VisitViewBody(node.SchemaObjectName, node.SelectStatement);
        public override void ExplicitVisit(AlterViewStatement node) => VisitViewBody(node.SchemaObjectName, node.SelectStatement);
        public override void ExplicitVisit(CreateOrAlterViewStatement node) => VisitViewBody(node.SchemaObjectName, node.SelectStatement);

        private void VisitViewBody(SchemaObjectName? name, SelectStatement? select)
        {
            cancellationToken.ThrowIfCancellationRequested();
            RecordCreatedObject(name);
            select?.Accept(this);
        }

        public override void ExplicitVisit(CreateProcedureStatement node) => VisitRoutineBody(node.ProcedureReference?.Name, node.Parameters, null, node.StatementList);
        public override void ExplicitVisit(AlterProcedureStatement node) => VisitRoutineBody(node.ProcedureReference?.Name, node.Parameters, null, node.StatementList);
        public override void ExplicitVisit(CreateOrAlterProcedureStatement node) => VisitRoutineBody(node.ProcedureReference?.Name, node.Parameters, null, node.StatementList);

        public override void ExplicitVisit(CreateFunctionStatement node) => VisitFunctionBody(node.Name, node.Parameters, node.ReturnType, node.StatementList);
        public override void ExplicitVisit(AlterFunctionStatement node) => VisitFunctionBody(node.Name, node.Parameters, node.ReturnType, node.StatementList);
        public override void ExplicitVisit(CreateOrAlterFunctionStatement node) => VisitFunctionBody(node.Name, node.Parameters, node.ReturnType, node.StatementList);

        private void VisitFunctionBody(SchemaObjectName? name, IList<ProcedureParameter>? parameters, FunctionReturnType? returnType, StatementList? body)
        {
            if (returnType is SelectFunctionReturnType inlineTvf)
            {
                RecordCreatedObject(name);
                RegisterParameters(parameters);
                inlineTvf.SelectStatement?.Accept(this);
                return;
            }
            var returnTable = returnType as TableValuedFunctionReturnType;
            VisitRoutineBody(name, parameters, returnTable, body);
        }

        private void VisitRoutineBody(SchemaObjectName? name, IList<ProcedureParameter>? parameters, TableValuedFunctionReturnType? returnTable, StatementList? body)
        {
            cancellationToken.ThrowIfCancellationRequested();
            RecordCreatedObject(name);
            var savedTemps = new Dictionary<string, ScriptLocalTable>(state.TempTables, StringComparer.OrdinalIgnoreCase);
            var savedVars = new Dictionary<string, ScriptLocalTable>(tableVars, tableVars.Comparer);
            try
            {
                RegisterParameters(parameters);
                if (returnTable?.DeclareTableVariableBody is { } tvBody)
                    RegisterTableVariableBody(tvBody);
                VisitModuleStatements(body);
            }
            finally
            {
                state.TempTables.Clear();
                foreach (var (k, v) in savedTemps) state.TempTables[k] = v;
                tableVars = savedVars;
            }
        }

        public override void ExplicitVisit(CreateTriggerStatement node) => VisitTriggerBody(node.Name, node.TriggerObject, node.StatementList);
        public override void ExplicitVisit(AlterTriggerStatement node) => VisitTriggerBody(node.Name, node.TriggerObject, node.StatementList);
        public override void ExplicitVisit(CreateOrAlterTriggerStatement node) => VisitTriggerBody(node.Name, node.TriggerObject, node.StatementList);

        private void VisitTriggerBody(SchemaObjectName? name, TriggerObject? target, StatementList? body)
        {
            cancellationToken.ThrowIfCancellationRequested();
            RecordCreatedObject(name);
            var previous = triggerTableSource;
            var savedTemps = new Dictionary<string, ScriptLocalTable>(state.TempTables, StringComparer.OrdinalIgnoreCase);
            var savedVars = new Dictionary<string, ScriptLocalTable>(tableVars, tableVars.Comparer);
            if (target?.Name is { } targetObj)
                triggerTableSource = ResolveNamedTableReference(targetObj, alias: null, emitDiagnostics: false, fromSources: null);
            try { VisitModuleStatements(body); }
            finally
            {
                triggerTableSource = previous;
                state.TempTables.Clear();
                foreach (var (k, v) in savedTemps) state.TempTables[k] = v;
                tableVars = savedVars;
            }
        }

        private void VisitModuleStatements(StatementList? statements)
        {
            // Defining a routine or trigger does not execute its migrations in the outer script.
            var previous = moduleChanges;
            moduleChanges = [];
            try { statements?.Accept(this); }
            finally { moduleChanges = previous; }
        }

        private CatalogChanges ChangesFor(DbScriptObjects database)
        {
            if (moduleChanges is null) return database.Changes;
            if (!moduleChanges.TryGetValue(database, out var changes))
                moduleChanges.Add(database, changes = database.Changes.InModule());
            return changes;
        }

        public override void ExplicitVisit(CreateSynonymStatement node) => RecordCreatedObject(node.Name);
        public override void ExplicitVisit(CreateSequenceStatement node) => RecordCreatedObject(node.Name);
        public override void ExplicitVisit(CreateTypeTableStatement node) => RecordCreatedObject(node.Name);
        public override void ExplicitVisit(CreateTypeUddtStatement node) => RecordCreatedObject(node.Name);

        private void RecordCreatedObject(SchemaObjectName? objName)
        {
            var name = NormalizePart(objName?.BaseIdentifier);
            if (name is null || state.TotalCreatedObjects >= MaxScriptObjects) return;
            var db = NormalizePart(objName?.DatabaseIdentifier) ?? state.ActiveDatabase;
            var schema = NormalizePart(objName?.SchemaIdentifier) ?? creatingSchema;
            if (state.ForDatabase(db).CreatedObjects.Add(ScriptState.ObjectPair(schema, name)))
                state.TotalCreatedObjects++;
        }

        private void RegisterParameters(IList<ProcedureParameter>? parameters)
        {
            if (parameters is null) return;
            foreach (var p in parameters)
                RegisterTypedVariable(p.VariableName?.Value, p.DataType);
        }

        public override void ExplicitVisit(DeclareTableVariableStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (node.Body is not null) RegisterTableVariableBody(node.Body);
        }

        private void RegisterTableVariableBody(DeclareTableVariableBody body)
        {
            var varName = body.VariableName?.Value;
            if (string.IsNullOrEmpty(varName) || tableVars.Count >= MaxLocalTables) return;
            var cols = new HashSet<string>(ActiveComparer());
            if (body.Definition?.ColumnDefinitions is { Count: > 0 } defs)
            {
                foreach (var col in defs)
                    if (col.ColumnIdentifier?.Value is { Length: > 0 } cn) cols.Add(cn);
            }
            tableVars[varName] = new ScriptLocalTable(varName, cols, HasCompleteColumns: cols.Count > 0 && conditionalDepth == 0);
        }

        public override void ExplicitVisit(DeclareVariableStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            foreach (var decl in node.Declarations)
            {
                RegisterTypedVariable(decl.VariableName?.Value, decl.DataType);
                decl.Value?.Accept(this);
            }
        }

        private void RegisterTypedVariable(string? varName, DataTypeReference? dataType)
        {
            if (string.IsNullOrEmpty(varName) || tableVars.Count >= MaxLocalTables) return;
            if (dataType is UserDataTypeReference udt && NormalizePart(udt.Name?.BaseIdentifier) is { } typeName && lookup is not null)
            {
                var dbName = NormalizePart(udt.Name?.DatabaseIdentifier) ?? state.ActiveDatabase;
                if (!string.IsNullOrEmpty(dbName))
                {
                    var targetSchema = NormalizePart(udt.Name?.SchemaIdentifier);
                    if (ChangesFor(state.ForDatabase(dbName)).Affects(targetSchema, typeName)) return;
                    var targetDb = lookup.Database(dbName);
                    if (!CanCheckObjects(targetDb, targetSchema)) return;
                    var found = TsqlCompletionService.ResolveCatalogObject(lookup, dbName, targetSchema, typeName, TsqlCompletionService.TableTypeKinds, out _);
                    if (found is { } tt)
                    {
                        var db = lookup.Database(tt.Database);
                        var comp = TsqlCompletionService.CollationComparer(db);
                        var cols = new HashSet<string>(comp);
                        var canCols = CanCheckColumns(db, tt.Schema);
                        if (canCols)
                            foreach (var c in lookup.Columns(tt)) cols.Add(c.Name);
                        tableVars[varName] = new ScriptLocalTable(varName, cols, HasCompleteColumns: canCols && cols.Count > 0);
                    }
                }
            }
        }

        public override void ExplicitVisit(IfStatement node)
        {
            node.Predicate?.Accept(this);
            conditionalDepth++;
            try
            {
                node.ThenStatement?.Accept(this);
                node.ElseStatement?.Accept(this);
            }
            finally { conditionalDepth--; }
        }

        public override void ExplicitVisit(WhileStatement node)
        {
            node.Predicate?.Accept(this);
            conditionalDepth++;
            try { node.Statement?.Accept(this); }
            finally { conditionalDepth--; }
        }

        public override void ExplicitVisit(TryCatchStatement node)
        {
            conditionalDepth++;
            try
            {
                node.TryStatements?.Accept(this);
                node.CatchStatements?.Accept(this);
            }
            finally { conditionalDepth--; }
        }

        public override void ExplicitVisit(AlterSchemaStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (NormalizePart(node.ObjectName?.BaseIdentifier) is not { } name) return;
            var changes = ChangesFor(state.ForDatabase(state.ActiveDatabase));
            changes.Mark(NormalizePart(node.ObjectName?.SchemaIdentifier), name);
            changes.Mark(NormalizePart(node.Name), name);
        }

        public override void ExplicitVisit(ExecuteSpecification node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (node.LinkedServer is not null || lookup is null && state.TempTables.Count == 0) return;
            if (node.ExecutableEntity is ExecutableStringList batch)
            {
                var changes = ChangesFor(state.ForDatabase(state.ActiveDatabase));
                if (changes.UnknownDatabase && state.TempTables.Count == 0) return;
                if (!batch.Strings.All(part => part is StringLiteral)
                    || !IsConstantSelect(string.Concat(batch.Strings.Cast<StringLiteral>().Select(part => part.Value))))
                    UnknownSql(changes);
                return;
            }
            if (node.ExecutableEntity is not ExecutableProcedureReference procedure
                || procedure.ProcedureReference?.ProcedureReference?.Name is not { ServerIdentifier: null } name
                || NormalizePart(name.BaseIdentifier) is not { } procedureName) return;
            if (NormalizePart(name.SchemaIdentifier) is { } schema && !schema.Equals("sys", StringComparison.OrdinalIgnoreCase)
                && !schema.Equals("dbo", StringComparison.OrdinalIgnoreCase)) return;
            var rename = procedureName.Equals("sp_rename", StringComparison.OrdinalIgnoreCase);
            if (!rename && !procedureName.Equals("sp_executesql", StringComparison.OrdinalIgnoreCase)) return;
            var target = ChangesFor(state.ForDatabase(NormalizePart(name.DatabaseIdentifier) ?? state.ActiveDatabase));
            if (target.UnknownDatabase && state.TempTables.Count == 0) return;
            if (rename) MarkRename(procedure, target);
            else if (Argument(procedure, 0, "@stmt") is not StringLiteral sql || !IsConstantSelect(sql.Value))
                UnknownSql(target);
        }

        private void UnknownSql(CatalogChanges changes)
        {
            changes.UnknownDatabase = true;
            // Local temporary tables belong to the session, even in a different database.
            // A later CREATE can establish fresh metadata until another dynamic statement.
            state.TempTables.Clear();
        }

        private bool IsConstantSelect(string sql) => TsqlScopeReader.RunOnBackgroundParseThread(() =>
        {
            // Only inspect literal text. A SELECT prefix can still hide another statement or a SELECT INTO.
            var parser = new TSql180Parser(initialQuotedIdentifiers: true);
            var tokens = parser.GetTokenStream(new StringReader(sql), out var lexErrors);
            return lexErrors.Count == 0 && BoundedDiagnosticSyntax(tokens)
                && parser.Parse(tokens, out var errors) is TSqlScript { Batches: [{ Statements: [SelectStatement { Into: null }] }] }
                && errors.Count == 0;
        }, cancellationToken);

        private static ScalarExpression? Argument(ExecutableProcedureReference procedure, int position, string name) =>
            procedure.Parameters.Count > position && procedure.Parameters[position].Variable is null
                ? procedure.Parameters[position].ParameterValue
                : procedure.Parameters.FirstOrDefault(p => string.Equals(p.Variable?.Name, name, StringComparison.OrdinalIgnoreCase))?.ParameterValue;

        private void MarkRename(ExecutableProcedureReference procedure, CatalogChanges changes)
        {
            var kind = (Argument(procedure, 2, "@objtype") as Literal)?.Value;
            if (kind is not null && !kind.Equals("COLUMN", StringComparison.OrdinalIgnoreCase)
                && !kind.Equals("OBJECT", StringComparison.OrdinalIgnoreCase)) return;
            var old = Argument(procedure, 0, "@objname") as StringLiteral;
            // Parse the multipart identifier as SQL so a dot inside brackets never separates two parts.
            var name = old is { Value.Length: > 0 and <= 776 }
                ? TsqlScopeReader.RunOnBackgroundParseThread(() =>
                {
                    var parsed = new TSql180Parser(true).ParseSchemaObjectName(new StringReader(old.Value), out var errors);
                    return errors.Count == 0 ? parsed : null;
                }, cancellationToken)
                : null;
            if (name?.BaseIdentifier is null) { changes.UnknownDatabase = true; return; }
            var schema = NormalizePart(name.SchemaIdentifier);
            // For a column the final part is the old column, and the preceding parts identify its table.
            if (kind is null || kind.Equals("COLUMN", StringComparison.OrdinalIgnoreCase))
            {
                if (schema is not null) changes.Mark(NormalizePart(name.DatabaseIdentifier), schema);
                if (kind is not null) return;
            }
            if (Argument(procedure, 1, "@newname") is not StringLiteral { Value.Length: > 0 } replacement)
            {
                changes.UnknownDatabase = true;
                return;
            }
            changes.Mark(schema, name.BaseIdentifier.Value);
            changes.Mark(schema, Identifier.DecodeIdentifier(replacement.Value, out _));
        }

        public override void ExplicitVisit(SelectStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (lookup is null) return;
            var savedCtes = PushCtes(node.WithCtesAndXmlNamespaces);
            try
            {
                node.QueryExpression?.Accept(this);
                if (node.Into is { BaseIdentifier.Value: { Length: > 0 } intoName })
                    RegisterSelectInto(node.Into, node.QueryExpression);
            }
            finally { RestoreCtes(savedCtes); }
        }

        private void RegisterSelectInto(SchemaObjectName into, QueryExpression? query)
        {
            var baseName = NormalizePart(into.BaseIdentifier);
            if (baseName is null) return;
            var (cols, complete) = ProjectQueryColumns(query, explicitCols: null);
            if (baseName.StartsWith('#'))
            {
                if (state.TempTables.Count < MaxLocalTables)
                    state.TempTables[baseName] = new ScriptLocalTable(baseName, cols, complete && conditionalDepth == 0);
            }
            else if (state.TotalCreatedObjects < MaxScriptObjects)
            {
                var db = NormalizePart(into.DatabaseIdentifier) ?? state.ActiveDatabase;
                var schema = NormalizePart(into.SchemaIdentifier);
                var dbState = state.ForDatabase(db);
                var pair = ScriptState.ObjectPair(schema, baseName);
                if (dbState.CreatedObjects.Add(pair)) state.TotalCreatedObjects++;
                dbState.CreatedTables[pair] = new ScriptLocalTable(baseName, cols, complete && conditionalDepth == 0);
            }
        }

        public override void ExplicitVisit(InsertStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (lookup is null) return;
            var savedCtes = PushCtes(node.WithCtesAndXmlNamespaces);
            try
            {
                if (node.InsertSpecification is not { } spec) return;
                var target = ResolveTableReference(spec.Target, emitDiagnostics: true, fromSources: null);

                // Validate explicit INSERT target column list (only when target has complete known columns).
                if (target is { HasCompleteColumns: true } && spec.Columns.Count > 0)
                {
                    foreach (var col in spec.Columns)
                    {
                        var ids = col.MultiPartIdentifier?.Identifiers;
                        if (ids is not { Count: > 0 }) continue;
                        var colName = ids[^1].Value;
                        if (!target.Columns.Contains(colName))
                            collector.AddFragment(col, batchBaseOffset, $"Invalid column name '{colName}'.", "SQL207");
                    }
                }

                // Visit INSERT source WITHOUT target in SELECT scope.
                spec.InsertSource?.Accept(this);
                spec.TopRowFilter?.Accept(this);

                // Visit OUTPUT clause with `inserted` virtual table bound to target.
                VisitOutputClause(spec.OutputClause, target, includeInserted: true, includeDeleted: false, outerSources: []);
                VisitOutputIntoClause(spec.OutputIntoClause, target, includeInserted: true, includeDeleted: false, outerSources: []);
            }
            finally { RestoreCtes(savedCtes); }
        }

        public override void ExplicitVisit(UpdateStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (lookup is null) return;
            var savedCtes = PushCtes(node.WithCtesAndXmlNamespaces);
            try
            {
                if (node.UpdateSpecification is not { } spec) return;
                var sources = new List<BoundSource>();
                if (spec.FromClause is not null)
                {
                    foreach (var tr in spec.FromClause.TableReferences)
                        CollectFromSources(tr, sources, emitDiagnostics: true);
                }
                CheckDuplicateAliases(sources);

                var target = ResolveDmlTarget(spec.Target, sources, emitDiagnostics: true);
                if (target is not null && !sources.Any(s => s.MatchesExposure(target.ExposureName)))
                    sources.Insert(0, target);

                var scope = new QueryScope(CurrentScope, sources, ActiveComparer());
                scopeStack.Push(scope);
                try
                {
                    spec.TopRowFilter?.Accept(this);
                    if (spec.FromClause is not null) VisitFromClauseChildren(spec.FromClause);
                    foreach (var setClause in spec.SetClauses)
                    {
                        if (setClause is AssignmentSetClause assign)
                        {
                            if (assign.Column is not null)
                                ValidateUpdateSetColumn(assign.Column, target, scope);
                            assign.NewValue?.Accept(this);
                        }
                        else
                        {
                            setClause.Accept(this);
                        }
                    }
                    spec.WhereClause?.Accept(this);
                    VisitOutputClause(spec.OutputClause, target, includeInserted: true, includeDeleted: true, outerSources: sources);
                    VisitOutputIntoClause(spec.OutputIntoClause, target, includeInserted: true, includeDeleted: true, outerSources: sources);
                }
                finally { scopeStack.Pop(); }
            }
            finally { RestoreCtes(savedCtes); }
        }

        private void ValidateUpdateSetColumn(ColumnReferenceExpression col, BoundSource? target, QueryScope scope)
        {
            var ids = col.MultiPartIdentifier?.Identifiers;
            if (ids is null || ids.Count == 0 || col.ColumnType != ColumnType.Regular) return;
            if (ids.Count == 1)
            {
                var name = ids[0].Value;
                if (name.StartsWith('$')) return;
                if (target is { HasCompleteColumns: true } && !target.Columns.Contains(name))
                    collector.AddFragment(col, batchBaseOffset, $"Invalid column name '{name}'.", "SQL207");
                return;
            }
            CheckColumnReference(col, scope);
        }

        public override void ExplicitVisit(DeleteStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (lookup is null) return;
            var savedCtes = PushCtes(node.WithCtesAndXmlNamespaces);
            try
            {
                if (node.DeleteSpecification is not { } spec) return;
                var sources = new List<BoundSource>();
                if (spec.FromClause is not null)
                {
                    foreach (var tr in spec.FromClause.TableReferences)
                        CollectFromSources(tr, sources, emitDiagnostics: true);
                }
                CheckDuplicateAliases(sources);

                var target = ResolveDmlTarget(spec.Target, sources, emitDiagnostics: true);
                if (target is not null && !sources.Any(s => s.MatchesExposure(target.ExposureName)))
                    sources.Insert(0, target);

                var scope = new QueryScope(CurrentScope, sources, ActiveComparer());
                scopeStack.Push(scope);
                try
                {
                    spec.TopRowFilter?.Accept(this);
                    if (spec.FromClause is not null) VisitFromClauseChildren(spec.FromClause);
                    spec.WhereClause?.Accept(this);
                    VisitOutputClause(spec.OutputClause, target, includeInserted: false, includeDeleted: true, outerSources: sources);
                    VisitOutputIntoClause(spec.OutputIntoClause, target, includeInserted: false, includeDeleted: true, outerSources: sources);
                }
                finally { scopeStack.Pop(); }
            }
            finally { RestoreCtes(savedCtes); }
        }

        public override void ExplicitVisit(MergeStatement node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (lookup is null) return;
            var savedCtes = PushCtes(node.WithCtesAndXmlNamespaces);
            try
            {
                if (node.MergeSpecification is not { } spec) return;
                var sources = new List<BoundSource>();
                BoundSource? target = null;
                if (spec.Target is NamedTableReference namedTarget)
                {
                    target = ResolveNamedTableReference(namedTarget.SchemaObject, spec.TableAlias ?? namedTarget.Alias, emitDiagnostics: true, fromSources: null);
                    sources.Add(target);
                }
                else if (spec.Target is not null)
                {
                    target = ResolveTableReference(spec.Target, emitDiagnostics: true, fromSources: null);
                    if (target is not null) sources.Add(target);
                }
                var usingSources = new List<BoundSource>();
                if (spec.TableReference is not null)
                {
                    CollectFromSources(spec.TableReference, usingSources, emitDiagnostics: true);
                    sources.AddRange(usingSources);
                }
                CheckDuplicateAliases(sources);

                var scope = new QueryScope(CurrentScope, sources, ActiveComparer());
                scopeStack.Push(scope);
                try
                {
                    if (spec.TableReference is not null) VisitTableReferenceChildren(spec.TableReference, [], activeApplyLateral: null);
                    spec.SearchCondition?.Accept(this);
                    foreach (var actionClause in spec.ActionClauses)
                    {
                        actionClause.SearchCondition?.Accept(this);
                        if (actionClause.Action is UpdateMergeAction upd)
                        {
                            foreach (var sc in upd.SetClauses)
                            {
                                if (sc is AssignmentSetClause assign)
                                {
                                    if (assign.Column is not null) ValidateUpdateSetColumn(assign.Column, target, scope);
                                    assign.NewValue?.Accept(this);
                                }
                                else sc.Accept(this);
                            }
                        }
                        else if (actionClause.Action is InsertMergeAction ins)
                        {
                            if (target is { HasCompleteColumns: true })
                            {
                                foreach (var col in ins.Columns)
                                {
                                    var ids = col.MultiPartIdentifier?.Identifiers;
                                    if (ids is { Count: > 0 } && !target.Columns.Contains(ids[^1].Value))
                                        collector.AddFragment(col, batchBaseOffset, $"Invalid column name '{ids[^1].Value}'.", "SQL207");
                                }
                            }
                            if (ins.Source is not null)
                            {
                                // WHEN NOT MATCHED [BY TARGET] THEN INSERT VALUES binds exclusively against the USING source.
                                var insertScope = new QueryScope(scope.Outer, usingSources, scope.Comparer);
                                scopeStack.Push(insertScope);
                                try { ins.Source.Accept(this); }
                                finally { scopeStack.Pop(); }
                            }
                        }
                    }
                    VisitOutputClause(spec.OutputClause, target, includeInserted: true, includeDeleted: true, outerSources: sources);
                    VisitOutputIntoClause(spec.OutputIntoClause, target, includeInserted: true, includeDeleted: true, outerSources: sources);
                }
                finally { scopeStack.Pop(); }
            }
            finally { RestoreCtes(savedCtes); }
        }

        private void VisitOutputClause(OutputClause? clause, BoundSource? target, bool includeInserted, bool includeDeleted, IReadOnlyList<BoundSource> outerSources)
        {
            if (clause is null) return;
            var sources = BuildOutputSources(target, includeInserted, includeDeleted, outerSources);
            scopeStack.Push(new QueryScope(CurrentScope, sources, ActiveComparer()));
            try
            {
                foreach (var el in clause.SelectColumns) el.Accept(this);
            }
            finally { scopeStack.Pop(); }
        }

        private void VisitOutputIntoClause(OutputIntoClause? clause, BoundSource? target, bool includeInserted, bool includeDeleted, IReadOnlyList<BoundSource> outerSources)
        {
            if (clause is null) return;
            var sources = BuildOutputSources(target, includeInserted, includeDeleted, outerSources);
            scopeStack.Push(new QueryScope(CurrentScope, sources, ActiveComparer()));
            try
            {
                foreach (var el in clause.SelectColumns) el.Accept(this);
            }
            finally { scopeStack.Pop(); }
        }

        private List<BoundSource> BuildOutputSources(BoundSource? target, bool includeInserted, bool includeDeleted, IReadOnlyList<BoundSource> outerSources)
        {
            var sources = new List<BoundSource>(outerSources.Count + 2);
            var fallbackTarget = target ?? new BoundSource("target", false, null, null, null, null, false, new HashSet<string>(StringComparer.OrdinalIgnoreCase), StringComparer.OrdinalIgnoreCase, null);
            if (includeInserted)
                sources.Add(fallbackTarget with { ExposureName = "inserted", HasExplicitAlias = true, AliasFragment = null, IsVirtualExposure = true });
            if (includeDeleted)
                sources.Add(fallbackTarget with { ExposureName = "deleted", HasExplicitAlias = true, AliasFragment = null, IsVirtualExposure = true });
            sources.AddRange(outerSources);
            return sources;
        }

        public override void ExplicitVisit(BinaryQueryExpression node)
        {
            node.FirstQueryExpression?.Accept(this);
            node.SecondQueryExpression?.Accept(this);
            if (node.OrderByClause is not null)
            {
                // ORDER BY on UNION/INTERSECT/EXCEPT refers to the first query's output columns; suppress to avoid false positives.
                suppressColumnDepth++;
                try { node.OrderByClause.Accept(this); }
                finally { suppressColumnDepth--; }
            }
        }

        public override void ExplicitVisit(QuerySpecification node)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (lookup is null) return;

            var sources = new List<BoundSource>();
            if (node.FromClause is not null)
            {
                foreach (var tr in node.FromClause.TableReferences)
                    CollectFromSources(tr, sources, emitDiagnostics: true);
            }
            CheckDuplicateAliases(sources);

            var comp = ActiveComparer();
            HashSet<string>? selectAliases = null;
            foreach (var el in node.SelectElements)
            {
                if (el is SelectScalarExpression { ColumnName.Value: { Length: > 0 } alias })
                {
                    selectAliases ??= new HashSet<string>(comp);
                    selectAliases.Add(alias);
                }
            }

            var scope = new QueryScope(CurrentScope, sources, comp, selectAliases);
            scopeStack.Push(scope);
            try
            {
                if (node.FromClause is not null) VisitFromClauseChildren(node.FromClause);
                node.TopRowFilter?.Accept(this);
                foreach (var el in node.SelectElements) el.Accept(this);
                node.WhereClause?.Accept(this);
                node.GroupByClause?.Accept(this);
                node.HavingClause?.Accept(this);
                node.WindowClause?.Accept(this);
                if (node.OrderByClause is not null)
                {
                    scope.InOrderBy = true;
                    try { node.OrderByClause.Accept(this); }
                    finally { scope.InOrderBy = false; }
                }
                node.OffsetClause?.Accept(this);
                // Intentionally skip node.ForClause (FOR JSON / FOR XML directives).
            }
            finally { scopeStack.Pop(); }
        }

        private void VisitFromClauseChildren(FromClause fromClause)
        {
            var accumulated = new List<BoundSource>();
            foreach (var tr in fromClause.TableReferences)
            {
                VisitTableReferenceChildren(tr, accumulated, activeApplyLateral: null);
                CollectFromSources(tr, accumulated, emitDiagnostics: false);
            }
        }

        private void VisitTableReferenceChildren(TableReference tr, IReadOnlyList<BoundSource> priorLateral, IReadOnlyList<BoundSource>? activeApplyLateral)
        {
            switch (tr)
            {
                case QualifiedJoin qj:
                    VisitTableReferenceChildren(qj.FirstTableReference, priorLateral, activeApplyLateral);
                    VisitTableReferenceChildren(qj.SecondTableReference, priorLateral, activeApplyLateral);
                    qj.SearchCondition?.Accept(this);
                    break;
                case UnqualifiedJoin uj:
                    VisitTableReferenceChildren(uj.FirstTableReference, priorLateral, activeApplyLateral);
                    if (uj.UnqualifiedJoinType is UnqualifiedJoinType.CrossApply or UnqualifiedJoinType.OuterApply)
                    {
                        var combined = new List<BoundSource>(priorLateral.Count + 2);
                        combined.AddRange(priorLateral);
                        CollectFromSources(uj.FirstTableReference, combined, emitDiagnostics: false);
                        VisitTableReferenceChildren(uj.SecondTableReference, combined, activeApplyLateral: combined);
                    }
                    else
                    {
                        VisitTableReferenceChildren(uj.SecondTableReference, priorLateral, activeApplyLateral);
                    }
                    break;
                case JoinParenthesisTableReference paren:
                    VisitTableReferenceChildren(paren.Join, priorLateral, activeApplyLateral);
                    break;
                case QueryDerivedTable derived:
                    VisitDerivedTable(derived, activeApplyLateral);
                    break;
                case PivotedTableReference pivoted:
                    VisitTableReferenceChildren(pivoted.TableReference, priorLateral, activeApplyLateral);
                    break;
                case UnpivotedTableReference unpivoted:
                    VisitTableReferenceChildren(unpivoted.TableReference, priorLateral, activeApplyLateral);
                    break;
                case SchemaObjectFunctionTableReference tvf:
                    foreach (var p in tvf.Parameters) p.Accept(this);
                    break;
                case GlobalFunctionTableReference gtvf:
                    foreach (var p in gtvf.Parameters) p.Accept(this);
                    break;
                case OpenJsonTableReference oj:
                    oj.Variable?.Accept(this);
                    oj.RowPattern?.Accept(this);
                    break;
            }
        }

        private void VisitDerivedTable(QueryDerivedTable derived, IReadOnlyList<BoundSource>? lateralSources)
        {
            // A non-APPLY derived table cannot see sibling tables from its enclosing FROM clause (skip immediate enclosing QueryScope),
            // whereas CROSS/OUTER APPLY can see its left-hand lateral sources (including prior comma-joined tables) plus outer enclosing queries!
            var enclosing = CurrentScope;
            var outerForDerived = enclosing?.Outer;
            if (lateralSources is { Count: > 0 })
                outerForDerived = new QueryScope(outerForDerived, lateralSources, ActiveComparer());

            scopeStack.Push(outerForDerived);
            try { derived.QueryExpression?.Accept(this); }
            finally { scopeStack.Pop(); }
        }

        public override void ExplicitVisit(FunctionCall node)
        {
            var fnName = node.FunctionName?.Value;
            if (!string.IsNullOrEmpty(fnName))
            {
                if (TsqlCatalog.DatePartFunctions.Contains(fnName))
                {
                    for (var i = 1; i < node.Parameters.Count; i++)
                        node.Parameters[i].Accept(this);
                    node.OverClause?.Accept(this);
                    return;
                }
                if (string.Equals(fnName, "ISJSON", StringComparison.OrdinalIgnoreCase) && node.Parameters.Count >= 2)
                {
                    // SQL Server 2022+ ISJSON(expr, OBJECT | ARRAY | VALUE | SCALAR): 2nd parameter is a keyword parsed as a column reference.
                    node.Parameters[0].Accept(this);
                    node.OverClause?.Accept(this);
                    return;
                }
            }
            base.ExplicitVisit(node);
        }

        public override void ExplicitVisit(NextValueForExpression node) { }
        public override void ExplicitVisit(ForClause node) { }
        public override void ExplicitVisit(SqlDataTypeReference node) { }
        public override void ExplicitVisit(UserDataTypeReference node) { }

        public override void ExplicitVisit(AtTimeZoneCall node)
        {
            node.DateValue?.Accept(this);
            // Skip node.TimeZone (time zone name expression).
        }

        public override void ExplicitVisit(ColumnReferenceExpression node)
        {
            if (lookup is null || suppressColumnDepth > 0 || collector.IsTruncated) return;
            var scope = CurrentScope;
            if (scope is null) return;
            CheckColumnReference(node, scope);
        }

        private void CheckColumnReference(ColumnReferenceExpression node, QueryScope scope)
        {
            if (node.ColumnType != ColumnType.Regular) return;
            var ids = node.MultiPartIdentifier?.Identifiers;
            if (ids is null || ids.Count == 0) return;

            // Suppress SQL Server pseudo-columns ($IDENTITY, $ROWGUID, $ACTION, $PARTITION, $node_id, $edge_id, $from_id, $to_id).
            foreach (var id in ids)
                if (id.Value.StartsWith('$')) return;

            // Only bind columns inside queries that actually have at least one source (inner or correlated outer).
            if (!HasAnySource(scope)) return;

            if (ids.Count == 1)
            {
                CheckUnqualifiedColumn(node, ids[0].Value, scope);
                return;
            }

            if (ids.Count == 2)
            {
                CheckTwoPartColumn(node, ids[0], ids[1], scope);
                return;
            }

            if (ids.Count == 3)
            {
                CheckThreePartColumn(node, ids[0], ids[1], ids[2], scope);
                return;
            }

            if (ids.Count == 4)
            {
                CheckFourPartColumn(node, ids[0], ids[1], ids[2], ids[3], scope);
            }
        }

        private static bool HasAnySource(QueryScope? scope)
        {
            for (var s = scope; s is not null; s = s.Outer)
                if (s.Sources.Count > 0) return true;
            return false;
        }

        private void CheckUnqualifiedColumn(ColumnReferenceExpression node, string colName, QueryScope scope)
        {
            if (scope.InOrderBy && scope.SelectAliases is not null && scope.SelectAliases.Contains(colName))
                return;

            var cur = scope;
            while (cur is not null)
            {
                var matches = 0;
                var allComplete = true;
                foreach (var src in cur.Sources)
                {
                    if (!src.HasCompleteColumns)
                    {
                        allComplete = false;
                        continue;
                    }
                    if (src.Columns.Contains(colName))
                        matches++;
                }

                if (matches >= 2)
                {
                    collector.AddFragment(node, batchBaseOffset, $"Ambiguous column name '{colName}'.", "SQL209");
                    return;
                }
                if (matches == 1) return;
                if (!allComplete) return; // An unresolved/partial source at this level could own the column!
                cur = cur.Outer;
            }

            collector.AddFragment(node, batchBaseOffset, $"Invalid column name '{colName}'.", "SQL207");
        }

        private void CheckTwoPartColumn(ColumnReferenceExpression node, Identifier qualId, Identifier colId, QueryScope scope)
        {
            var qual = qualId.Value;
            var colName = colId.Value;

            // 1. Search current scope, then enclosing correlated scopes for matching exposure name.
            for (var cur = scope; cur is not null; cur = cur.Outer)
            {
                var matched = cur.Sources.Where(s => s.MatchesExposure(qual)).ToList();
                if (matched.Count > 1) return; // Duplicate alias already flagged; don't cascade.
                if (matched.Count == 1)
                {
                    var src = matched[0];
                    if (!src.HasCompleteColumns) return;
                    if (!src.Columns.Contains(colName))
                        collector.AddFragment(colId, batchBaseOffset, $"Invalid column name '{colName}'.", "SQL207");
                    return;
                }
            }

            // 2. Allow UDT / geometry / geography / hierarchyid property access on an unqualified column (`Location.Lat`),
            // including over incomplete sources (synonyms, caller #temp, ChildrenLeftOut) where column names are unknown.
            for (var cur = scope; cur is not null; cur = cur.Outer)
            {
                foreach (var src in cur.Sources)
                {
                    if (!src.HasCompleteColumns || src.Columns.Contains(qual))
                        return;
                }
            }

            collector.AddFragment(qualId, batchBaseOffset, $"The multi-part identifier \"{qual}.{colName}\" could not be bound.", "SQL4104");
        }

        private void CheckThreePartColumn(ColumnReferenceExpression node, Identifier p0, Identifier p1, Identifier p2, QueryScope scope)
        {
            // Case A: `schema.table.column` referencing an unaliased table in scope.
            for (var cur = scope; cur is not null; cur = cur.Outer)
            {
                var matched = cur.Sources.Where(s =>
                    !s.HasExplicitAlias
                    && s.SchemaObject is not null
                    && s.Comparer.Equals(s.ResolvedName ?? s.ExposureName, p1.Value)
                    && (s.ResolvedSchema is null || s.Comparer.Equals(s.ResolvedSchema, p0.Value))).ToList();
                if (matched.Count > 1) return;
                if (matched.Count == 1)
                {
                    var src = matched[0];
                    if (!src.HasCompleteColumns) return;
                    if (!src.Columns.Contains(p2.Value))
                        collector.AddFragment(p2, batchBaseOffset, $"Invalid column name '{p2.Value}'.", "SQL207");
                    return;
                }
            }

            // Case B: `alias.udtCol.Prop` (property access on a qualified column).
            for (var cur = scope; cur is not null; cur = cur.Outer)
            {
                var matched = cur.Sources.Where(s => s.MatchesExposure(p0.Value)).ToList();
                if (matched.Count == 1)
                {
                    var src = matched[0];
                    if (!src.HasCompleteColumns || src.Columns.Contains(p1.Value)) return;
                    collector.AddFragment(p1, batchBaseOffset, $"Invalid column name '{p1.Value}'.", "SQL207");
                    return;
                }
            }

            // Case C: `udtCol.Sub.Prop` (chained UDT property access on an unqualified column or incomplete source).
            for (var cur = scope; cur is not null; cur = cur.Outer)
            {
                foreach (var src in cur.Sources)
                {
                    if (!src.HasCompleteColumns || src.Columns.Contains(p0.Value))
                        return;
                }
            }

            collector.AddFragment(node, batchBaseOffset, $"The multi-part identifier \"{p0.Value}.{p1.Value}.{p2.Value}\" could not be bound.", "SQL4104");
        }

        private void CheckFourPartColumn(ColumnReferenceExpression node, Identifier dbId, Identifier schemaId, Identifier tableId, Identifier colId, QueryScope scope)
        {
            for (var cur = scope; cur is not null; cur = cur.Outer)
            {
                var matched = cur.Sources.Where(s =>
                    !s.HasExplicitAlias
                    && s.SchemaObject is not null
                    && s.Comparer.Equals(s.ResolvedName ?? s.ExposureName, tableId.Value)
                    && (string.IsNullOrEmpty(schemaId.Value) || s.ResolvedSchema is null || s.Comparer.Equals(s.ResolvedSchema, schemaId.Value))
                    && (s.ResolvedDatabase is null || string.Equals(s.ResolvedDatabase, dbId.Value, StringComparison.OrdinalIgnoreCase))).ToList();
                if (matched.Count == 1)
                {
                    var src = matched[0];
                    if (!src.HasCompleteColumns) return;
                    if (!src.Columns.Contains(colId.Value))
                        collector.AddFragment(colId, batchBaseOffset, $"Invalid column name '{colId.Value}'.", "SQL207");
                    return;
                }
            }
            // Do not flag 4-part names as errors when unmatched (could be linked-server or UDT property chain).
        }

        private void CheckDuplicateAliases(List<BoundSource> sources)
        {
            if (sources.Count < 2) return;
            var seen = new HashSet<string>(ActiveComparer());
            foreach (var src in sources)
            {
                if (string.IsNullOrEmpty(src.ExposureName)) continue;
                if (!seen.Add(src.ExposureName) && src.AliasFragment is not null)
                {
                    collector.AddFragment(
                        src.AliasFragment,
                        batchBaseOffset,
                        $"The objects or aliases in the FROM clause have the same exposed name '{src.ExposureName}'. Use correlation names to distinguish them.",
                        "SQL1013");
                }
            }
        }

        private Dictionary<string, BoundCte>? PushCtes(WithCtesAndXmlNamespaces? withClause)
        {
            if (withClause is null || withClause.CommonTableExpressions.Count == 0) return null;
            var saved = visibleCtes;
            var comp = ActiveComparer();
            visibleCtes = new Dictionary<string, BoundCte>(comp);
            foreach (var (k, v) in saved) visibleCtes[k] = v;
            foreach (var cte in withClause.CommonTableExpressions)
            {
                var cteName = cte.ExpressionName?.Value;
                if (string.IsNullOrEmpty(cteName)) continue;

                // Register stub before visiting body so recursive CTEs referencing themselves never trigger unknown-object errors!
                var explicitCols = cte.Columns?.Select(c => c.Value).Where(v => !string.IsNullOrEmpty(v)).ToList();
                var stubCols = explicitCols is { Count: > 0 }
                    ? new HashSet<string>(explicitCols, comp)
                    : new HashSet<string>(comp);
                visibleCtes[cteName] = new BoundCte(cteName, stubCols, HasCompleteColumns: explicitCols is { Count: > 0 });

                // CTE bodies cannot see outer query sources; push a null scope barrier.
                scopeStack.Push(null);
                try { cte.QueryExpression?.Accept(this); }
                finally { scopeStack.Pop(); }

                var (projCols, complete) = ProjectQueryColumns(cte.QueryExpression, explicitCols);
                visibleCtes[cteName] = new BoundCte(cteName, projCols, complete);
            }
            return saved;
        }

        private void RestoreCtes(Dictionary<string, BoundCte>? saved)
        {
            if (saved is null) return;
            visibleCtes = saved;
        }

        private (HashSet<string> Columns, bool HasCompleteColumns) ProjectQueryColumns(QueryExpression? query, IReadOnlyList<string>? explicitCols)
        {
            var comp = ActiveComparer();
            if (explicitCols is { Count: > 0 })
                return (new HashSet<string>(explicitCols, comp), true);

            var spec = FirstQuerySpecification(query);
            if (spec is null) return (new HashSet<string>(comp), false);

            var fromSources = new List<BoundSource>();
            if (spec.FromClause is not null)
            {
                foreach (var tr in spec.FromClause.TableReferences)
                    CollectFromSources(tr, fromSources, emitDiagnostics: false);
            }

            var cols = new HashSet<string>(comp);
            var complete = true;
            foreach (var element in spec.SelectElements)
            {
                switch (element)
                {
                    case SelectStarExpression star:
                        if (star.Qualifier?.Identifiers is { Count: > 0 } q)
                        {
                            var qName = q[^1].Value;
                            var matched = fromSources.FirstOrDefault(s => s.MatchesExposure(qName));
                            if (matched is { HasCompleteColumns: true }) cols.UnionWith(matched.Columns);
                            else complete = false;
                        }
                        else if (fromSources.Count > 0)
                        {
                            foreach (var src in fromSources)
                            {
                                if (src.HasCompleteColumns) cols.UnionWith(src.Columns);
                                else complete = false;
                            }
                        }
                        else
                        {
                            complete = false;
                        }
                        break;

                    case SelectScalarExpression scalar:
                        var name = scalar.ColumnName?.Value;
                        if (string.IsNullOrEmpty(name) && scalar.Expression is ColumnReferenceExpression colRef
                            && colRef.MultiPartIdentifier?.Identifiers is { Count: > 0 } ids)
                        {
                            name = ids[^1].Value;
                        }
                        if (!string.IsNullOrEmpty(name)) cols.Add(name);
                        else complete = false;
                        break;

                    default:
                        complete = false;
                        break;
                }
            }
            return (cols, complete && cols.Count > 0);
        }

        private static QuerySpecification? FirstQuerySpecification(QueryExpression? expr) => expr switch
        {
            QuerySpecification spec => spec,
            BinaryQueryExpression bin => FirstQuerySpecification(bin.FirstQueryExpression),
            QueryParenthesisExpression paren => FirstQuerySpecification(paren.QueryExpression),
            _ => null
        };

        private BoundSource? ResolveDmlTarget(TableReference? target, IReadOnlyList<BoundSource> fromSources, bool emitDiagnostics)
        {
            if (target is NamedTableReference named)
                return ResolveNamedTableReference(named.SchemaObject, named.Alias, emitDiagnostics, fromSources);
            return ResolveTableReference(target, emitDiagnostics, fromSources);
        }

        private void CollectFromSources(TableReference? tr, List<BoundSource> output, bool emitDiagnostics)
        {
            if (tr is null) return;
            switch (tr)
            {
                case JoinTableReference join:
                    CollectFromSources(join.FirstTableReference, output, emitDiagnostics);
                    CollectFromSources(join.SecondTableReference, output, emitDiagnostics);
                    break;
                case JoinParenthesisTableReference paren:
                    CollectFromSources(paren.Join, output, emitDiagnostics);
                    break;
                default:
                    var resolved = ResolveTableReference(tr, emitDiagnostics, fromSources: null);
                    if (resolved is not null) output.Add(resolved);
                    break;
            }
        }

        private BoundSource? ResolveTableReference(TableReference? tr, bool emitDiagnostics, IReadOnlyList<BoundSource>? fromSources)
        {
            if (tr is null) return null;
            var comp = ActiveComparer();
            switch (tr)
            {
                case NamedTableReference named:
                    return ResolveNamedTableReference(named.SchemaObject, named.Alias, emitDiagnostics, fromSources);

                case VariableTableReference vt:
                {
                    var varName = vt.Variable.Name;
                    var exposure = vt.Alias?.Value ?? varName;
                    if (tableVars.TryGetValue(varName, out var tv))
                        return new BoundSource(exposure, vt.Alias is not null, null, null, null, null, tv.HasCompleteColumns, tv.Columns, comp, vt.Alias ?? (TSqlFragment)vt.Variable);
                    return new BoundSource(exposure, vt.Alias is not null, null, null, null, null, false, new HashSet<string>(comp), comp, vt.Alias ?? (TSqlFragment)vt.Variable);
                }

                case QueryDerivedTable derived:
                {
                    var explicitCols = derived.Columns?.Select(c => c.Value).Where(v => !string.IsNullOrEmpty(v)).ToList();
                    var (cols, complete) = ProjectQueryColumns(derived.QueryExpression, explicitCols);
                    var exposure = derived.Alias?.Value ?? "";
                    return new BoundSource(exposure, derived.Alias is not null, null, null, null, null, complete, cols, comp, derived.Alias);
                }

                case PivotedTableReference pivoted:
                {
                    // Still check the inner source object validity, but mark PIVOT output columns incomplete so PIVOT never false-positives.
                    var inner = new List<BoundSource>();
                    CollectFromSources(pivoted.TableReference, inner, emitDiagnostics);
                    return new BoundSource(pivoted.Alias?.Value ?? "", pivoted.Alias is not null, null, null, null, null, false, new HashSet<string>(comp), comp, pivoted.Alias);
                }

                case UnpivotedTableReference unpivoted:
                {
                    var inner = new List<BoundSource>();
                    CollectFromSources(unpivoted.TableReference, inner, emitDiagnostics);
                    return new BoundSource(unpivoted.Alias?.Value ?? "", unpivoted.Alias is not null, null, null, null, null, false, new HashSet<string>(comp), comp, unpivoted.Alias);
                }

                case OpenJsonTableReference oj:
                {
                    var cols = new HashSet<string>(comp);
                    if (oj.SchemaDeclarationItems.Count > 0)
                    {
                        foreach (var item in oj.SchemaDeclarationItems)
                            if (item.ColumnDefinition?.ColumnIdentifier?.Value is { Length: > 0 } cn) cols.Add(cn);
                    }
                    else
                    {
                        cols.Add("key");
                        cols.Add("value");
                        cols.Add("type");
                    }
                    return new BoundSource(oj.Alias?.Value ?? "OPENJSON", oj.Alias is not null, null, null, null, null, cols.Count > 0, cols, comp, oj.Alias);
                }

                case SchemaObjectFunctionTableReference tvf:
                {
                    // TVF or XML/UDT method call (e.g. `o.XmlCol.nodes('/a') AS x(n)`): never flag as unknown table!
                    var cols = tvf.Columns is { Count: > 0 }
                        ? new HashSet<string>(tvf.Columns.Select(c => c.Value), comp)
                        : new HashSet<string>(comp);
                    var exposure = tvf.Alias?.Value ?? tvf.SchemaObject?.BaseIdentifier?.Value ?? "";
                    return new BoundSource(exposure, tvf.Alias is not null, null, null, null, null, cols.Count > 0, cols, comp, tvf.Alias);
                }

                case GlobalFunctionTableReference gft:
                {
                    var exposure = gft.Alias?.Value ?? gft.Name?.Value ?? "";
                    return new BoundSource(exposure, gft.Alias is not null, null, null, null, null, false, new HashSet<string>(comp), comp, gft.Alias);
                }

                case TableReferenceWithAliasAndColumns withCols:
                {
                    var cols = withCols.Columns is { Count: > 0 }
                        ? new HashSet<string>(withCols.Columns.Select(c => c.Value), comp)
                        : new HashSet<string>(comp);
                    return new BoundSource(withCols.Alias?.Value ?? "", withCols.Alias is not null, null, null, null, null, cols.Count > 0, cols, comp, withCols.Alias);
                }

                case TableReferenceWithAlias withAlias:
                    return new BoundSource(withAlias.Alias?.Value ?? "", withAlias.Alias is not null, null, null, null, null, false, new HashSet<string>(comp), comp, withAlias.Alias);

                default:
                    return new BoundSource("", false, null, null, null, null, false, new HashSet<string>(comp), comp, null);
            }
        }

        private BoundSource ResolveNamedTableReference(SchemaObjectName objName, Identifier? alias, bool emitDiagnostics, IReadOnlyList<BoundSource>? fromSources)
        {
            var baseName = NormalizePart(objName.BaseIdentifier) ?? "";
            var schema = NormalizePart(objName.SchemaIdentifier);
            var dbName = NormalizePart(objName.DatabaseIdentifier);
            var exposure = alias?.Value ?? baseName;
            var aliasFrag = (TSqlFragment?)alias ?? objName;
            var comp = ActiveComparer(dbName);

            // 1. 4-part linked-server name: never flag!
            if (NormalizePart(objName.ServerIdentifier) is not null)
                return new BoundSource(exposure, alias is not null, objName, dbName, schema, baseName, false, new HashSet<string>(comp), comp, aliasFrag);

            // 2. Single-part local/virtual names: #temp, inserted/deleted, CTE, or UPDATE/DELETE alias target.
            if (dbName is null && schema is null)
            {
                if (baseName.StartsWith('#'))
                {
                    if (state.TempTables.TryGetValue(baseName, out var temp))
                        return new BoundSource(exposure, alias is not null, objName, null, null, baseName, temp.HasCompleteColumns, temp.Columns, StringComparer.OrdinalIgnoreCase, aliasFrag);
                    return new BoundSource(exposure, alias is not null, objName, null, null, baseName, false, new HashSet<string>(StringComparer.OrdinalIgnoreCase), StringComparer.OrdinalIgnoreCase, aliasFrag);
                }

                if (string.Equals(baseName, "inserted", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(baseName, "deleted", StringComparison.OrdinalIgnoreCase))
                {
                    var isVirtual = alias is null;
                    if (triggerTableSource is { } trig)
                        return trig with { ExposureName = exposure, HasExplicitAlias = alias is not null, AliasFragment = aliasFrag, IsVirtualExposure = isVirtual };
                    return new BoundSource(exposure, alias is not null, objName, null, null, baseName, false, new HashSet<string>(comp), comp, aliasFrag, IsVirtualExposure: isVirtual);
                }

                if (visibleCtes.TryGetValue(baseName, out var cte))
                    return new BoundSource(exposure, alias is not null, objName, null, null, baseName, cte.HasCompleteColumns, cte.Columns, comp, aliasFrag);

                // UPDATE o SET ... FROM dbo.Orders AS o / DELETE o FROM dbo.Orders AS o
                if (fromSources is not null)
                {
                    var fromMatch = fromSources.FirstOrDefault(s => s.MatchesExposure(baseName));
                    if (fromMatch is not null) return fromMatch;
                }
            }

            var targetDb = dbName ?? state.ActiveDatabase;

            // 3. Script-created tables / objects earlier in the same script (using target DB's collation).
            var dbState = state.ForDatabase(targetDb);
            if (ChangesFor(dbState).Affects(schema, baseName))
                return new BoundSource(exposure, alias is not null, objName, targetDb, schema, baseName, false, new HashSet<string>(comp), comp, aliasFrag);
            var createdPair = ScriptState.ObjectPair(schema, baseName);
            if (dbState.CreatedTables.TryGetValue(createdPair, out var createdTable))
            {
                var altered = dbState.AlteredTables.Contains(createdPair);
                return new BoundSource(exposure, alias is not null, objName, targetDb, schema ?? "dbo", baseName,
                    createdTable.HasCompleteColumns && !altered, createdTable.Columns, comp, aliasFrag);
            }
            if (dbState.CreatedObjects.Contains(createdPair))
                return new BoundSource(exposure, alias is not null, objName, targetDb, schema ?? "dbo", baseName, false, new HashSet<string>(comp), comp, aliasFrag);

            // 4. Catalog lookup via IndexLookup.
            if (lookup is null || string.IsNullOrEmpty(targetDb))
                return new BoundSource(exposure, alias is not null, objName, targetDb, schema, baseName, false, new HashSet<string>(comp), comp, aliasFrag);

            var db = lookup.Database(targetDb);
            var dbComp = TsqlCompletionService.CollationComparer(db);
            if (!CanCheckObjects(db, schema))
                return new BoundSource(exposure, alias is not null, objName, db.Database, schema, baseName, false, new HashSet<string>(dbComp), dbComp, aliasFrag);

            var answer = lookup.Objects(db.Database, schema, baseName, TableLikeKinds);
            if (answer.Value.Count > 0)
            {
                var chosen = PickBestObject(answer.Value, schema);
                var resolvedDbState = state.ForDatabase(db.Database);
                var altered = resolvedDbState.AlteredTables.Contains(ScriptState.ObjectPair(chosen.Schema, chosen.Name));
                // If an unqualified table matches multiple non-dbo schemas, the login's default schema is unknown; suppress column errors.
                var ambiguousNonDbo = schema is null
                    && !string.Equals(chosen.Schema, "dbo", StringComparison.OrdinalIgnoreCase)
                    && answer.Value.Count(m => m.Kind is "table" or "view") > 1;
                var checkCols = !altered
                    && !ambiguousNonDbo
                    && chosen.Kind is "table" or "view"
                    && CanCheckColumns(db, chosen.Schema);
                var cols = new HashSet<string>(dbComp);
                if (checkCols)
                {
                    foreach (var c in lookup.Columns(chosen))
                        cols.Add(c.Name);
                }
                var complete = checkCols && cols.Count > 0;
                return new BoundSource(exposure, alias is not null, objName, db.Database, chosen.Schema, chosen.Name, complete, cols, dbComp, aliasFrag);
            }

            // Object was NOT found in an eligible database.
            if (emitDiagnostics)
            {
                if (!string.IsNullOrEmpty(schema) && db.State == LookupState.Ready)
                {
                    var schemas = GetDatabaseSchemas(db, dbComp);
                    var resolvedDbState = state.ForDatabase(db.Database);
                    if (schemas.Count > 0
                        && !schemas.Contains(schema)
                        && !resolvedDbState.CreatedSchemas.Contains(schema)
                        && !(IsSystemSchema(schema) && db.Gaps.HasFlag(LookupGaps.SystemObjectsLeftOut)))
                    {
                        collector.AddFragment(
                            (TSqlFragment?)objName.SchemaIdentifier ?? objName,
                            batchBaseOffset,
                            $"Schema '{schema}' was not found in database '{db.Database}', or you do not have permission to see it.",
                            "SQL2760");
                        return new BoundSource(exposure, alias is not null, objName, db.Database, schema, baseName, false, new HashSet<string>(dbComp), dbComp, aliasFrag);
                    }
                }

                var displayName = FormatDisplayObjectName(objName);
                collector.AddFragment(objName, batchBaseOffset,
                    $"Object '{displayName}' was not found, or you do not have permission to see it.", "SQL208");
            }

            return new BoundSource(exposure, alias is not null, objName, db.Database, schema, baseName, false, new HashSet<string>(dbComp), dbComp, aliasFrag);
        }

        private HashSet<string> GetDatabaseSchemas(LookupDatabase db, IEqualityComparer<string> dbComp)
        {
            if (state.SchemaCache.TryGetValue(db.Database, out var cached)) return cached;
            var set = new HashSet<string>(lookup!.Schemas(db.Database), dbComp);
            state.SchemaCache[db.Database] = set;
            return set;
        }

        private static LookupObject PickBestObject(IReadOnlyList<LookupObject> matches, string? requestedSchema)
        {
            if (matches.Count == 1) return matches[0];
            static int KindRank(string kind) => kind switch { "table" => 0, "view" => 1, "synonym" => 2, "function" => 3, _ => 4 };
            return matches
                .OrderBy(m => requestedSchema is null && string.Equals(m.Schema, "dbo", StringComparison.OrdinalIgnoreCase) ? 0 : 1)
                .ThenBy(m => KindRank(m.Kind))
                .First();
        }

        private static string FormatDisplayObjectName(SchemaObjectName objName)
        {
            var parts = new List<string>(3);
            if (objName.DatabaseIdentifier?.Value is { Length: > 0 } db) parts.Add(db);
            if (objName.SchemaIdentifier?.Value is { Length: > 0 } sc) parts.Add(sc);
            else if (parts.Count > 0) parts.Add("");
            if (objName.BaseIdentifier?.Value is { Length: > 0 } bn) parts.Add(bn);
            return string.Join('.', parts);
        }
    }
}
