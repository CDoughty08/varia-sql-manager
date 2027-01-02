using Varia.Backend.Language;

namespace Varia.Backend.BigQuery;

/// <summary>A GoogleSQL statement that cannot execute inside a coordinated BigQuery multi-statement transaction.</summary>
internal sealed record BigQueryTransactionBlocker(int Line, string Keyword, string Message);

/// <summary>Outcome of checking a GoogleSQL script against the Cross-Engine read-only allowlist.</summary>
internal sealed record BigQueryReadOnlyInspection(bool Allowed, bool HasDeclarePrefix, int Line, string Message);

/// <summary>A top-level GoogleSQL statement's span (in the submitted SQL text), its 1-based start line, start column and
/// end line in the submitted SQL text (matching BigQuery's <c>statistics.scriptStatistics.stackFrames</c>), its 1-based
/// editor line, its result-set class and the label Messages names it by.</summary>
internal sealed record GoogleSqlStatement(int StartOffset, int EndOffset, int StartLine, int StartColumn, int EndLine, int EditorLine, StatementClass Class, string Kind);

/// <summary>The result of scanning a GoogleSQL script for <c>#Name</c> markers and top-level statements.</summary>
internal sealed record GoogleSqlScan(IReadOnlyList<ResultMarker> Markers, IReadOnlyList<GoogleSqlStatement> Statements, bool Unbalanced);

/// <summary>
/// The backend's own GoogleSQL scanner (docs/bigquery.md, Storage Read, Named result sets): whether a statement orders its
/// rows at the top level, so its result is read through one Storage Read stream and keeps that order, and top-level
/// statement / <c>#Name</c> marker scanning for BigQuery named result sets. It knows GoogleSQL's comments
/// (<c>--</c>, <c>#</c>, <c>/* */</c>), strings (quoted, triple-quoted, raw and bytes), backtick identifiers and nesting,
/// so an <c>ORDER BY</c> or marker in a subquery, a window, an aggregate, a string or a comment does not count. A query in
/// parentheses at the statement's start (a set operation's first branch too), or a WITH clause's main query in
/// parentheses, counts as the top. Pipe syntax's
/// <c>AGGREGATE ... GROUP BY k DESC</c> orders too, so a top-level ASC or DESC counts. When unsure it answers ordered:
/// one stream is only slower, while rows appended from several streams would lose an order. Not the renderer's
/// tokenizer: the backend decides alone.
/// </summary>
internal static class GoogleSqlScanner
{
    enum Kind : byte { Word, Open, Close, Semicolon, Other }

    readonly record struct Token(Kind Kind, int Depth, int Start, int Length);

    /// <summary>Whether <paramref name="sql"/> orders its rows at the top level: an <c>ORDER BY</c> (or a pipe aggregate's
    /// ASC or DESC) outside every parenthesis, or inside parentheses that hold the statement's own query.</summary>
    public static bool HasTopLevelOrderBy(string sql)
    {
        var tokens = Tokens(sql);
        // Whether each open level holds the statement's own query: the top, and parentheses that open the statement, open
        // right inside such a parenthesis, or follow a closing one (a WITH clause's main query), whatever follows them
        // (LIMIT and pipe operators keep their input's order). Parentheses after a word (IN, FROM, AS, UNION ALL, OVER, a
        // function's name) or an operator hold something else.
        var outer = new Stack<bool>();
        var query = true;
        for (var i = 0; i < tokens.Count; i++)
        {
            var token = tokens[i];
            switch (token.Kind)
            {
                case Kind.Open:
                    outer.Push(query);
                    query = query && (i == 0 || tokens[i - 1].Kind is Kind.Open or Kind.Close or Kind.Semicolon);
                    break;
                case Kind.Close:
                    query = outer.Count == 0 || outer.Pop();
                    break;
                case Kind.Word when query:
                    if (Is(sql, token, "ASC") || Is(sql, token, "DESC")) return true;
                    if (Is(sql, token, "ORDER") && i + 1 < tokens.Count && tokens[i + 1] is { Kind: Kind.Word } by && Is(sql, by, "BY")) return true;
                    break;
            }
        }
        return false;
    }

    /// <summary>Words that make a query's rows differ from run to run, or name what only its session or script held: the
    /// clock, random values, the caller, sampling, an arbitrary row, a LIMIT (which rows it keeps may change), and
    /// statements other than one query. Temp tables are refused by the caller, which falls back only outside a session.</summary>
    static readonly HashSet<string> Unstable = new(StringComparer.OrdinalIgnoreCase)
    {
        "CURRENT_DATE", "CURRENT_DATETIME", "CURRENT_TIME", "CURRENT_TIMESTAMP", "RAND", "GENERATE_UUID", "SESSION_USER", "TABLESAMPLE",
        "ANY_VALUE", "LIMIT", "_SESSION", "DECLARE", "SET", "BEGIN", "CALL", "EXECUTE", "CREATE", "INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "DROP", "ALTER", "EXPORT", "LOAD"
    };

    /// <summary>Whether <paramref name="sql"/> is one query (SELECT, WITH, FROM for pipe syntax, or one in parentheses) that
    /// the scanner finds deterministic: none of <see cref="Unstable"/>'s words, no query parameter or variable (<c>@</c>), and
    /// no statement after it. When unsure it answers no: running the original query again for a sort or filter is only
    /// right when it gives the same rows (docs/bigquery.md, Sort and filter in BigQuery).</summary>
    public static bool IsDeterministicQuery(string sql)
    {
        var tokens = Tokens(sql);
        var first = tokens.FindIndex(token => token.Kind != Kind.Open);
        if (first < 0 || tokens[first].Kind != Kind.Word || !(Is(sql, tokens[first], "SELECT") || Is(sql, tokens[first], "WITH") || Is(sql, tokens[first], "FROM"))) return false;
        for (var i = 0; i < tokens.Count; i++)
        {
            var token = tokens[i];
            if (token.Kind == Kind.Semicolon && tokens.Skip(i + 1).Any(next => next.Kind != Kind.Semicolon)) return false;
            if (token.Kind == Kind.Other && token.Length == 1 && sql[token.Start] == '@') return false;
            if (token.Kind == Kind.Word && Unstable.Contains(sql.Substring(token.Start, token.Length))) return false;
        }
        return true;
    }

    /// <summary>Whether <paramref name="sql"/> is one query (SELECT, WITH, FROM for pipe syntax, or one in parentheses) with no
    /// statement after it: a rerun's text when the emulator names no statement type (docs/bigquery.md, Expiry).</summary>
    public static bool IsSingleQuery(string sql)
    {
        var tokens = Tokens(sql);
        var first = tokens.FindIndex(token => token.Kind != Kind.Open);
        if (first < 0 || tokens[first].Kind != Kind.Word || !(Is(sql, tokens[first], "SELECT") || Is(sql, tokens[first], "WITH") || Is(sql, tokens[first], "FROM"))) return false;
        // Stop at the last real token. Repeated trailing semicolons must also cost only one pass.
        var last = tokens.FindLastIndex(token => token.Kind != Kind.Semicolon);
        for (var i = first; i < last; i++) if (tokens[i].Kind == Kind.Semicolon) return false;
        return true;
    }

    /// <summary>Words that start a statement able to change what a dataset lists: DDL, LOAD DATA, and the statements that run
    /// other text (EXECUTE IMMEDIATE, CALL of a procedure).</summary>
    static readonly HashSet<string> ObjectWords = new(StringComparer.OrdinalIgnoreCase) { "CREATE", "DROP", "ALTER", "UNDROP", "LOAD", "EXECUTE", "CALL" };

    /// <summary>Whether <paramref name="sql"/> holds a word (outside strings, identifiers and comments) of a statement that can
    /// change what a dataset lists (docs/object-search.md, BigQuery). When it does not, a job whose statements cannot all be read
    /// changed no object, so the index marks nothing for it.</summary>
    public static bool MayChangeObjects(string sql) => Tokens(sql).Any(token => token.Kind == Kind.Word && ObjectWords.Contains(sql.Substring(token.Start, token.Length)));

    /// <summary>How <paramref name="sql"/> touches the session's default project and dataset (docs/bigquery.md, Session
    /// defaults): whether it names <c>@@dataset_project_id</c> or <c>@@dataset_id</c> at all (outside strings, identifiers and
    /// comments, or in an <c>EXECUTE IMMEDIATE</c> script's strings), so the session's values are read after it runs, and
    /// whether a statement assigns <c>@@dataset_project_id</c> (a SET target, or named in an <c>EXECUTE IMMEDIATE</c> script), so the job goes without a default dataset that
    /// BigQuery would refuse.</summary>
    public static (bool Mentions, bool SetsProject) SessionDefaults(string sql)
    {
        if (sql.IndexOf("@@", StringComparison.Ordinal) < 0) return (false, false);
        var mentions = false;
        var setsProject = false;
        var statements = SplitStatements(Tokens(sql));
        for (var index = 0; index < statements.Count; index++)
        {
            var statement = statements[index];
            // A SET's targets run from SET to its `=` at the same depth: `SET @@dataset_project_id = …` and the tuple form
            // assign it; `SET x = @@dataset_project_id` and `UPDATE t SET c = @@dataset_project_id` only read it.
            int? target = null;
            Token? previous = null;
            int? immediate = null;
            // IMMEDIATE's operand and the token after it: a string literal followed by nothing, USING or INTO is run as it is.
            Token? operand = null, following = null;
            foreach (var token in statement)
            {
                if (immediate is { } after && token.Start >= after)
                {
                    if (operand is null) operand = token;
                    else following ??= token;
                }
                if (target is { } depth && token.Depth == depth && IsChar(sql, token, '=')) target = null;
                // ALTER … SET OPTIONS (name = value) assigns options, never a system variable.
                if (target is not null && token.Kind == Kind.Word && Is(sql, token, "OPTIONS")) target = null;
                if (token.Kind == Kind.Word && Is(sql, token, "SET")) target = token.Depth;
                else if (token.Kind == Kind.Word && previous is { } before && Is(sql, before, "EXECUTE") && Is(sql, token, "IMMEDIATE")) immediate ??= token.Start + token.Length;
                else if (token.Kind == Kind.Word && token.Start >= 2 && sql[token.Start - 1] == '@' && sql[token.Start - 2] == '@')
                {
                    var project = Is(sql, token, "dataset_project_id");
                    if (project || Is(sql, token, "dataset_id"))
                    {
                        mentions = true;
                        if (project && target is not null) setsProject = true;
                    }
                }
                previous = token;
            }
            // EXECUTE IMMEDIATE may set them from its string, which the tokens skip: naming the project there counts as assigning
            // it (no default dataset is always accepted). A lone literal is searched alone; SQL from a variable, a concatenation
            // or FORMAT may come from any string in the script, so the whole text is searched then.
            if (immediate is { } from)
            {
                var literal = operand is { Kind: Kind.Other } text && sql.AsSpan(text.Start, text.Length).IndexOfAny('\'', '"') is >= 0 and <= 2
                    && (following is not { } next || next.Kind == Kind.Word && (Is(sql, next, "USING") || Is(sql, next, "INTO")));
                var span = literal ? sql.AsSpan(operand!.Value.Start, operand.Value.Length) : sql.AsSpan();
                if (span.Contains("@@dataset_project_id", StringComparison.OrdinalIgnoreCase)) { mentions = true; setsProject = true; }
                else if (span.Contains("@@dataset_id", StringComparison.OrdinalIgnoreCase)) mentions = true;
            }
        }
        return (mentions, setsProject);
    }

    /// <summary>Whether <paramref name="sql"/> is a single SELECT or read-only FROM pipe query, allowing leading
    /// DECLARE statements, WITH, parenthesized queries and one trailing semicolon.</summary>
    public static bool IsReadOnlySelect(string sql) => InspectReadOnlySelect(sql).Allowed;

    /// <summary>Whether <paramref name="sql"/> contains a top-level <c>DECLARE</c> statement (including inside
    /// leading <c>BEGIN ... END</c> blocks or labeled blocks, used for windowed script-child rerun notices and hints).</summary>
    public static bool HasTopLevelDeclare(string sql)
    {
        foreach (var stmt in SplitStatements(Tokens(sql)))
        {
            var idx = 0;
            while (idx < stmt.Count)
            {
                if (idx + 1 < stmt.Count && IsLabelToken(sql, stmt[idx]) && IsChar(sql, stmt[idx + 1], ':'))
                {
                    idx += 2;
                    continue;
                }
                if (stmt[idx].Kind == Kind.Word && Is(sql, stmt[idx], "BEGIN"))
                {
                    var hasNext = idx + 1 < stmt.Count;
                    var nextIsTx = hasNext && stmt[idx + 1].Kind == Kind.Word
                        && (Is(sql, stmt[idx + 1], "TRANSACTION") || Is(sql, stmt[idx + 1], "TRAN"))
                        && !(idx + 2 < stmt.Count && IsChar(sql, stmt[idx + 2], ':'));
                    if (hasNext && !nextIsTx)
                    {
                        idx++;
                        continue;
                    }
                }
                break;
            }
            if (idx < stmt.Count && stmt[idx].Kind == Kind.Word && Is(sql, stmt[idx], "DECLARE"))
                return true;
        }
        return false;
    }

    enum StrictKind : byte
    {
        Word,
        QuotedIdentifier,
        String,
        Number,
        Parameter,
        SystemVariable,
        OpenParen,
        CloseParen,
        OpenBracket,
        CloseBracket,
        Semicolon,
        Other
    }

    readonly record struct StrictToken(StrictKind Kind, int Depth, int Start, int Length);

    const int MaxGoogleSqlTypeDepth = 16;

    static readonly HashSet<string> PlainScalarTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "BOOL", "BOOLEAN", "INT64", "INT", "SMALLINT", "INTEGER", "BIGINT", "TINYINT", "BYTEINT",
        "FLOAT64", "DATE", "DATETIME", "TIME", "TIMESTAMP", "INTERVAL", "GEOGRAPHY", "JSON"
    };

    static readonly HashSet<string> DeclareContextualStarters = new(StringComparer.OrdinalIgnoreCase)
    {
        "DECLARE", "INSERT", "UPDATE", "DELETE", "ALTER", "DROP", "UNDROP", "TRUNCATE",
        "CALL", "EXECUTE", "EXPORT", "LOAD", "GRANT", "REVOKE", "COMMIT", "ROLLBACK",
        "BEGIN", "ASSERT", "RAISE", "WHILE", "LOOP", "REPEAT", "RETURN", "LEAVE", "ITERATE"
    };

    static readonly HashSet<string> DeclareContinuingKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "DEFAULT", "AND", "OR", "NOT", "IS", "IN", "LIKE", "ESCAPE", "BETWEEN",
        "CASE", "WHEN", "THEN", "ELSE", "AS", "INTERVAL", "CAST", "SAFE_CAST", "EXTRACT",
        "DATE", "DATETIME", "TIME", "TIMESTAMP", "NUMERIC", "BIGNUMERIC", "JSON", "RANGE", "STRUCT", "ARRAY"
    };

    /// <summary>Checks <paramref name="sql"/> against the Cross-Engine read-only allowlist using strict fail-closed lexing and returns
    /// whether it is allowed, whether it starts with <c>DECLARE</c>, and the 1-based line and reason of the first violation.</summary>
    internal static BigQueryReadOnlyInspection InspectReadOnlySelect(string sql)
    {
        if (!TryTokenizeStrict(sql, out var tokens, out var lexLine, out var lexMessage))
            return new(false, false, lexLine, lexMessage);

        if (tokens.Count == 0)
            return new(false, false, 1, "Cross-Engine BigQuery requires a single SELECT or read-only FROM pipe query.");

        // Split on top-level semicolons while forbidding empty statements anywhere except a single optional trailing ';'.
        var statements = new List<List<StrictToken>>();
        var current = new List<StrictToken>();
        for (var i = 0; i < tokens.Count; i++)
        {
            var tok = tokens[i];
            if (tok.Kind == StrictKind.Semicolon)
            {
                if (current.Count == 0)
                    return new(false, false, LineOf(sql, tok.Start), "Cross-Engine BigQuery does not allow empty statements or extra semicolons.");
                statements.Add(current);
                current = [];
            }
            else
            {
                current.Add(tok);
            }
        }
        if (current.Count > 0) statements.Add(current);

        // Count and validate leading bare DECLARE statements.
        var declareCount = 0;
        while (declareCount < statements.Count
            && statements[declareCount][0].Kind == StrictKind.Word
            && IsStrict(sql, statements[declareCount][0], "DECLARE"))
        {
            declareCount++;
        }

        var hasDeclarePrefix = declareCount > 0;
        for (var i = 0; i < declareCount; i++)
        {
            if (!ValidateDeclareStatement(sql, statements[i], out var errLine, out var errMsg))
                return new(false, true, errLine, errMsg);
            if (BlockedReadOnlyPipe(sql, statements[i]) is { } invalid)
                return ReadOnlyViolation(sql, statements[i][invalid], hasDeclarePrefix, pipe: true);
        }
        if (declareCount == statements.Count)
            return new(false, true, LineOf(sql, statements[0][0].Start),
                "Cross-Engine BigQuery requires a SELECT or read-only FROM pipe query after DECLARE.");

        // Validate the single query following optional DECLAREs.
        var query = statements[declareCount];
        var main = 0;
        while (main + 1 < query.Count && query[main].Kind == StrictKind.OpenParen) main++;
        if (query[main].Kind == StrictKind.Word && IsStrict(sql, query[main], "WITH"))
            main = ResolveWithMainStrict(sql, query, main).Index;
        var verb = query[main];
        var from = verb.Kind == StrictKind.Word && IsStrict(sql, verb, "FROM") ? main : -1;
        var blocked = from >= 0 || (verb.Kind == StrictKind.Word && IsStrict(sql, verb, "SELECT"))
            ? BlockedReadOnlyPipe(sql, query, from)
            : main;
        if (blocked is { } at)
            return ReadOnlyViolation(sql, query[at], hasDeclarePrefix, pipe: at != main);

        if (declareCount + 1 < statements.Count)
        {
            var extra = statements[declareCount + 1][0];
            return new(false, hasDeclarePrefix, LineOf(sql, extra.Start),
                "Cross-Engine BigQuery supports optional leading DECLARE statements followed by a single SELECT or read-only FROM pipe query.");
        }

        return new(true, hasDeclarePrefix, 1, "");
    }

    static BigQueryReadOnlyInspection ReadOnlyViolation(string sql, StrictToken token, bool hasDeclarePrefix, bool pipe)
    {
        var found = token.Kind switch
        {
            StrictKind.Word => sql.Substring(token.Start, Math.Min(token.Length, 64)).ToUpperInvariant(),
            _ when pipe => "|>",
            StrictKind.String => "string literal",
            StrictKind.QuotedIdentifier => "quoted identifier",
            _ => sql.Substring(token.Start, Math.Min(token.Length, 64))
        };
        return new(false, hasDeclarePrefix, LineOf(sql, token.Start), pipe
            ? $"Only read-only pipe operators are allowed in Cross-Engine BigQuery mode (found {found})."
            : $"Only a single SELECT or read-only FROM pipe query (optionally preceded by DECLARE and WITH) is allowed in Cross-Engine BigQuery mode (found {found}).");
    }

    // Mirror checkBqPipes in multi-query.ts at every depth, including CTEs and DECLARE defaults.
    // Only a pipe following the main FROM can qualify that form. The dry run still verifies syntax and type.
    static int? BlockedReadOnlyPipe(string sql, List<StrictToken> stmt, int from = -1)
    {
        bool Has(int at) => at < stmt.Count;
        bool CharAt(int at, char c) => Has(at) && IsStrictChar(sql, stmt[at], c);
        bool Word(int at, string word) => Has(at) && stmt[at].Kind == StrictKind.Word && IsStrict(sql, stmt[at], word);
        bool Name(int at) => Has(at) && stmt[at].Kind is StrictKind.Word or StrictKind.QuotedIdentifier;
        bool End(int at) => !Has(at) || stmt[at].Kind is StrictKind.CloseParen or StrictKind.CloseBracket
            || (CharAt(at, '|') && CharAt(at + 1, '>'));
        bool Operand(int at) => !End(at) && !CharAt(at, '|') && !CharAt(at, ',');
        bool SetOperand(int at) => Operand(Word(at, "ALL") || Word(at, "DISTINCT") ? at + 1 : at);

        var mainDepth = -1;
        var hasMainPipe = false;
        for (var i = 0; i < stmt.Count; i++)
        {
            if (i == from)
            {
                if (!Name(i + 1) && !(Has(i + 1) && stmt[i + 1].Kind == StrictKind.OpenParen && Operand(i + 2))) return i;
                mainDepth = stmt[i].Depth;
            }
            // (FROM t) |> ... is valid. A pipe in a sibling subquery after the ')' does not count.
            mainDepth = Math.Min(mainDepth, stmt[i].Depth);
            if (!CharAt(i, '|') || !CharAt(i + 1, '>')) continue;
            if (stmt[i].Start + 1 != stmt[i + 1].Start || !Has(i + 2)) return i;
            var op = stmt[i + 2];
            if (op.Kind != StrictKind.Word || op.Length > 64 || !ValidStage(sql.Substring(op.Start, op.Length).ToUpperInvariant(), i + 3))
                return i + 2;
            if (stmt[i].Depth == mainDepth) hasMainPipe = true;
        }
        return from >= 0 && !hasMainPipe ? from : null;

        bool ValidStage(string name, int arg)
        {
            switch (name)
            {
                case "DISTINCT": return End(arg);
                case "ORDER": return Word(arg, "BY") && Operand(arg + 1);
                case "LEFT" or "RIGHT" or "FULL" or "INNER" or "CROSS" or "OUTER":
                    if (name is ("LEFT" or "RIGHT" or "FULL") && Word(arg, "OUTER")) arg++;
                    if (Word(arg, "JOIN")) return name != "OUTER" && Operand(arg + 1);
                    return name is not ("RIGHT" or "CROSS")
                        && (Word(arg, "UNION") || Word(arg, "INTERSECT") || Word(arg, "EXCEPT")) && SetOperand(arg + 1);
                case "UNION" or "INTERSECT" or "EXCEPT": return SetOperand(arg);
                case "AS": return Name(arg);
                // In a pipe CALL takes a table-valued function. Standalone CALL is a procedure.
                case "CALL":
                    if (!Name(arg++)) return false;
                    while (CharAt(arg, '.'))
                    {
                        if (!Name(arg + 1)) return false;
                        arg += 2;
                    }
                    return Has(arg) && stmt[arg].Kind == StrictKind.OpenParen;
                // Check the column transforms by shape: DROP table can name a column, DROP TABLE t cannot.
                case "SET": return Name(arg) && CharAt(arg + 1, '=') && Operand(arg + 2);
                case "DROP" or "RENAME":
                    while (Name(arg))
                    {
                        arg++;
                        if (name == "RENAME")
                        {
                            if (Word(arg, "AS")) arg++;
                            if (!Name(arg)) return false;
                            arg++;
                        }
                        if (End(arg)) return true;
                        if (!CharAt(arg, ',')) return false;
                        arg++;
                    }
                    return false;
                case "SELECT" or "EXTEND" or "WHERE" or "AGGREGATE" or "JOIN" or "LIMIT" or "TABLESAMPLE"
                    or "WITH" or "PIVOT" or "UNPIVOT" or "MATCH_RECOGNIZE":
                    return Operand(arg);
                default: return false;
            }
        }
    }

    static bool ValidateDeclareStatement(string sql, List<StrictToken> stmt, out int errorLine, out string errorMessage)
    {
        var len = stmt.Count;
        var pos = 1;
        if (pos >= len)
        {
            errorLine = LineOf(sql, stmt[0].Start);
            errorMessage = "DECLARE statement is missing a variable name.";
            return false;
        }

        // 1. Variable name list: ident [, ident ...]
        while (true)
        {
            if (pos >= len)
            {
                errorLine = LineOf(sql, stmt[^1].Start);
                errorMessage = "DECLARE statement is missing a variable name after ','.";
                return false;
            }
            var nameTok = stmt[pos];
            var validName = nameTok.Kind == StrictKind.QuotedIdentifier
                || (nameTok.Kind == StrictKind.Word && !IsStrict(sql, nameTok, "DEFAULT"));
            if (!validName)
            {
                errorLine = LineOf(sql, nameTok.Start);
                errorMessage = "Invalid variable name in DECLARE statement.";
                return false;
            }
            if (pos + 1 < len && IsStrictChar(sql, stmt[pos + 1], ':'))
            {
                errorLine = LineOf(sql, stmt[pos + 1].Start);
                errorMessage = "Labels are not allowed in Cross-Engine BigQuery DECLARE statements.";
                return false;
            }
            pos++;
            if (pos < len && IsStrictChar(sql, stmt[pos], ','))
            {
                pos++;
                continue;
            }
            break;
        }

        if (pos >= len)
        {
            errorLine = LineOf(sql, stmt[^1].Start);
            errorMessage = "DECLARE statement requires a type or DEFAULT expression.";
            return false;
        }

        // 2. Optional <type> clause when current token is not DEFAULT.
        if (!(stmt[pos].Kind == StrictKind.Word && IsStrict(sql, stmt[pos], "DEFAULT")))
        {
            if (!TryParseGoogleSqlType(sql, stmt, ref pos, depth: 0, out var typeErrTok, out var typeErrMsg))
            {
                errorLine = LineOf(sql, typeErrTok.Start);
                errorMessage = typeErrMsg;
                return false;
            }
            // Strict terminator after <type>: must either end or have DEFAULT next.
            if (pos < len && !(stmt[pos].Kind == StrictKind.Word && IsStrict(sql, stmt[pos], "DEFAULT")))
            {
                errorLine = LineOf(sql, stmt[pos].Start);
                errorMessage = "Unexpected token after type in DECLARE statement; expected DEFAULT or ';'.";
                return false;
            }
        }

        // 3. Optional DEFAULT <expr> clause.
        if (pos == len)
        {
            errorLine = 1;
            errorMessage = "";
            return true;
        }

        // Consume DEFAULT keyword.
        pos++;
        if (pos >= len)
        {
            errorLine = LineOf(sql, stmt[^1].Start);
            errorMessage = "DECLARE DEFAULT clause is missing an expression.";
            return false;
        }

        for (var i = pos; i < len; i++)
        {
            var tok = stmt[i];
            if (tok.Depth != 0 || tok.Kind != StrictKind.Word) continue;
            if (IsStrictQualifiedWord(sql, stmt, i)) continue;

            var upper = sql.Substring(tok.Start, tok.Length).ToUpperInvariant();
            if (upper is "CREATE" or "MERGE" or "SET")
            {
                errorLine = LineOf(sql, tok.Start);
                errorMessage = $"{upper} is not allowed in a Cross-Engine BigQuery DECLARE DEFAULT expression.";
                return false;
            }
            if (upper == "IF" && !(i + 1 < len && stmt[i + 1].Kind == StrictKind.OpenParen))
            {
                errorLine = LineOf(sql, tok.Start);
                errorMessage = "IF statement is not allowed in a Cross-Engine BigQuery DECLARE DEFAULT expression.";
                return false;
            }
            if (DeclareContextualStarters.Contains(upper))
            {
                if (i + 1 < len && stmt[i + 1].Kind == StrictKind.Word
                    && IsUnambiguousStatementPair(upper, sql.Substring(stmt[i + 1].Start, stmt[i + 1].Length).ToUpperInvariant()))
                {
                    errorLine = LineOf(sql, tok.Start);
                    errorMessage = $"{upper} {sql.Substring(stmt[i + 1].Start, stmt[i + 1].Length).ToUpperInvariant()} is not allowed in a Cross-Engine BigQuery DECLARE DEFAULT expression.";
                    return false;
                }
                var followedByParen = i + 1 < len && stmt[i + 1].Kind == StrictKind.OpenParen;
                if (!followedByParen && IsPostOperandPrev(sql, stmt, i - 1))
                {
                    errorLine = LineOf(sql, tok.Start);
                    errorMessage = $"Unexpected statement keyword {upper} in a Cross-Engine BigQuery DECLARE DEFAULT expression.";
                    return false;
                }
            }
        }

        errorLine = 1;
        errorMessage = "";
        return true;
    }

    static bool IsUnambiguousStatementPair(string firstUpper, string secondUpper) => (firstUpper, secondUpper) switch
    {
        ("INSERT", "INTO") => true,
        ("DELETE", "FROM") => true,
        ("EXECUTE", "IMMEDIATE") => true,
        ("EXPORT", "DATA" or "MODEL" or "TABLE") => true,
        ("LOAD", "DATA") => true,
        ("DROP", "TABLE" or "VIEW" or "SCHEMA" or "FUNCTION" or "PROCEDURE" or "MODEL" or "SNAPSHOT" or "MATERIALIZED" or "EXTERNAL" or "ROW" or "SEARCH" or "VECTOR" or "INDEX" or "RESERVATION" or "CAPACITY" or "ASSIGNMENT" or "ALL") => true,
        ("ALTER", "TABLE" or "SCHEMA" or "VIEW" or "MODEL" or "MATERIALIZED" or "PROJECT" or "ORGANIZATION" or "RESERVATION" or "BI_CAPACITY" or "ALL") => true,
        ("UNDROP", "SCHEMA" or "TABLE") => true,
        ("TRUNCATE", "TABLE") => true,
        ("BEGIN" or "COMMIT" or "ROLLBACK", "TRANSACTION") => true,
        _ => false
    };

    static bool IsPostOperandPrev(string sql, List<StrictToken> stmt, int prevIndex)
    {
        var prev = stmt[prevIndex];
        if (prev.Kind is StrictKind.Number or StrictKind.String or StrictKind.QuotedIdentifier
            or StrictKind.Parameter or StrictKind.SystemVariable or StrictKind.CloseParen or StrictKind.CloseBracket)
            return true;
        if (prev.Kind == StrictKind.Word)
        {
            if (IsStrictQualifiedWord(sql, stmt, prevIndex)) return true;
            if (IsStrict(sql, prev, "FROM") && prevIndex > 0
                && stmt[prevIndex - 1].Kind == StrictKind.Word
                && !IsStrictQualifiedWord(sql, stmt, prevIndex - 1)
                && IsStrict(sql, stmt[prevIndex - 1], "DISTINCT"))
                return false;
            return !DeclareContinuingKeywords.Contains(sql.Substring(prev.Start, prev.Length));
        }
        return false;
    }

    static bool TryParseGoogleSqlType(string sql, List<StrictToken> stmt, ref int pos, int depth, out StrictToken errTok, out string errMsg)
    {
        if (depth > MaxGoogleSqlTypeDepth)
        {
            errTok = stmt[Math.Min(pos, stmt.Count - 1)];
            errMsg = "Type nesting depth in DECLARE exceeds the supported limit.";
            return false;
        }
        if (pos >= stmt.Count || stmt[pos].Kind != StrictKind.Word)
        {
            errTok = stmt[Math.Min(pos, stmt.Count - 1)];
            errMsg = "Expected a GoogleSQL type name in DECLARE statement.";
            return false;
        }

        var typeTok = stmt[pos++];
        var typeName = sql.Substring(typeTok.Start, typeTok.Length).ToUpperInvariant();

        if (PlainScalarTypes.Contains(typeName))
        {
            errTok = default;
            errMsg = "";
            return true;
        }

        if (typeName is "STRING" or "BYTES")
        {
            if (pos < stmt.Count && stmt[pos].Kind == StrictKind.OpenParen)
            {
                pos++;
                if (pos >= stmt.Count || !IsPositiveInt(sql, stmt[pos]))
                {
                    errTok = stmt[Math.Min(pos, stmt.Count - 1)];
                    errMsg = $"Expected a positive integer length for {typeName}(n) in DECLARE statement.";
                    return false;
                }
                pos++;
                if (pos >= stmt.Count || stmt[pos].Kind != StrictKind.CloseParen)
                {
                    errTok = stmt[Math.Min(pos, stmt.Count - 1)];
                    errMsg = $"Expected ')' after {typeName}(n) length in DECLARE statement.";
                    return false;
                }
                pos++;
            }
            if (typeName == "STRING" && pos < stmt.Count && stmt[pos].Kind == StrictKind.Word && IsStrict(sql, stmt[pos], "COLLATE"))
            {
                pos++;
                if (pos >= stmt.Count || stmt[pos].Kind != StrictKind.String)
                {
                    errTok = stmt[Math.Min(pos, stmt.Count - 1)];
                    errMsg = "Expected a collation string literal after COLLATE in DECLARE statement.";
                    return false;
                }
                pos++;
            }
            errTok = default;
            errMsg = "";
            return true;
        }

        if (typeName is "NUMERIC" or "DECIMAL" or "BIGNUMERIC" or "BIGDECIMAL")
        {
            if (pos < stmt.Count && stmt[pos].Kind == StrictKind.OpenParen)
            {
                pos++;
                if (pos >= stmt.Count || !IsPositiveInt(sql, stmt[pos]))
                {
                    errTok = stmt[Math.Min(pos, stmt.Count - 1)];
                    errMsg = $"Expected a positive integer precision for {typeName} in DECLARE statement.";
                    return false;
                }
                pos++;
                if (pos < stmt.Count && IsStrictChar(sql, stmt[pos], ','))
                {
                    pos++;
                    if (pos >= stmt.Count || !IsNonNegativeInt(sql, stmt[pos]))
                    {
                        errTok = stmt[Math.Min(pos, stmt.Count - 1)];
                        errMsg = $"Expected a non-negative integer scale for {typeName} in DECLARE statement.";
                        return false;
                    }
                    pos++;
                }
                if (pos >= stmt.Count || stmt[pos].Kind != StrictKind.CloseParen)
                {
                    errTok = stmt[Math.Min(pos, stmt.Count - 1)];
                    errMsg = $"Expected ')' after {typeName} parameters in DECLARE statement.";
                    return false;
                }
                pos++;
            }
            errTok = default;
            errMsg = "";
            return true;
        }

        if (typeName is "ARRAY" or "RANGE")
        {
            if (pos >= stmt.Count || !IsStrictChar(sql, stmt[pos], '<'))
            {
                errTok = stmt[Math.Min(pos, stmt.Count - 1)];
                errMsg = $"Expected '<' after {typeName} in DECLARE statement.";
                return false;
            }
            pos++;
            if (!TryParseGoogleSqlType(sql, stmt, ref pos, depth + 1, out errTok, out errMsg))
                return false;
            if (pos >= stmt.Count || !IsStrictChar(sql, stmt[pos], '>'))
            {
                errTok = stmt[Math.Min(pos, stmt.Count - 1)];
                errMsg = $"Expected '>' to close {typeName} type in DECLARE statement.";
                return false;
            }
            pos++;
            errTok = default;
            errMsg = "";
            return true;
        }

        if (typeName == "STRUCT")
        {
            if (pos >= stmt.Count || !IsStrictChar(sql, stmt[pos], '<'))
            {
                errTok = stmt[Math.Min(pos, stmt.Count - 1)];
                errMsg = "Expected '<' after STRUCT in DECLARE statement.";
                return false;
            }
            pos++;
            if (pos < stmt.Count && IsStrictChar(sql, stmt[pos], '>'))
            {
                pos++;
                errTok = default;
                errMsg = "";
                return true;
            }
            while (true)
            {
                if (pos >= stmt.Count)
                {
                    errTok = stmt[^1];
                    errMsg = "Unclosed STRUCT type in DECLARE statement.";
                    return false;
                }
                var cur = stmt[pos];
                var isNamedField = cur.Kind is StrictKind.Word or StrictKind.QuotedIdentifier
                    && pos + 1 < stmt.Count
                    && !IsStrictChar(sql, stmt[pos + 1], ',')
                    && !IsStrictChar(sql, stmt[pos + 1], '>')
                    && !IsStrictChar(sql, stmt[pos + 1], '<')
                    && stmt[pos + 1].Kind != StrictKind.OpenParen
                    && !(stmt[pos + 1].Kind == StrictKind.Word && IsStrict(sql, stmt[pos + 1], "COLLATE"));
                if (isNamedField) pos++;
                if (!TryParseGoogleSqlType(sql, stmt, ref pos, depth + 1, out errTok, out errMsg))
                    return false;
                if (pos < stmt.Count && IsStrictChar(sql, stmt[pos], ','))
                {
                    pos++;
                    continue;
                }
                if (pos < stmt.Count && IsStrictChar(sql, stmt[pos], '>'))
                {
                    pos++;
                    errTok = default;
                    errMsg = "";
                    return true;
                }
                errTok = stmt[Math.Min(pos, stmt.Count - 1)];
                errMsg = "Expected ',' or '>' in STRUCT type in DECLARE statement.";
                return false;
            }
        }

        errTok = typeTok;
        errMsg = $"Unsupported or invalid type '{typeName}' in DECLARE statement.";
        return false;
    }

    const long MaxSafeTypeParamInt = 9_007_199_254_740_991L;

    static bool IsNonNegativeInt(string sql, StrictToken tok) =>
        tok.Kind == StrictKind.Number && tok.Length > 0
        && long.TryParse(sql.AsSpan(tok.Start, tok.Length), System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var value)
        && value >= 0 && value <= MaxSafeTypeParamInt;

    static bool IsPositiveInt(string sql, StrictToken tok) =>
        tok.Kind == StrictKind.Number && tok.Length > 0
        && long.TryParse(sql.AsSpan(tok.Start, tok.Length), System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var value)
        && value >= 1 && value <= MaxSafeTypeParamInt;

    static bool TryTokenizeStrict(string sql, out List<StrictToken> tokens, out int errorLine, out string errorMessage)
    {
        tokens = [];
        var stack = new Stack<(char Char, int Offset)>();
        var i = 0;
        var n = sql.Length;
        while (i < n)
        {
            var c = sql[i];
            if (IsStrictSpace(c)) { i++; continue; }
            if (c == '#' || (c == '-' && i + 1 < n && sql[i + 1] == '-'))
            {
                while (i < n && sql[i] != '\n' && sql[i] != '\r') i++;
                continue;
            }
            if (c == '/' && i + 1 < n && sql[i + 1] == '*')
            {
                var end = sql.IndexOf("*/", i + 2, StringComparison.Ordinal);
                if (end < 0)
                {
                    errorLine = LineOf(sql, i);
                    errorMessage = "Cross-Engine BigQuery rejected an unclosed block comment.";
                    return false;
                }
                i = end + 2;
                continue;
            }
            if (c == '`')
            {
                var start = i;
                if (!TryScanStrictQuoted(sql, i, '`', triple: false, out var end))
                {
                    errorLine = LineOf(sql, start);
                    errorMessage = "Cross-Engine BigQuery rejected an unclosed or invalid backtick identifier.";
                    return false;
                }
                tokens.Add(new(StrictKind.QuotedIdentifier, stack.Count, start, end - start));
                i = end;
                continue;
            }
            if (c is '\'' or '"')
            {
                var start = i;
                var triple = i + 2 < n && sql[i + 1] == c && sql[i + 2] == c;
                if (!TryScanStrictQuoted(sql, i, c, triple, out var end))
                {
                    errorLine = LineOf(sql, start);
                    errorMessage = "Cross-Engine BigQuery rejected an unclosed or invalid string literal.";
                    return false;
                }
                tokens.Add(new(StrictKind.String, stack.Count, start, end - start));
                i = end;
                continue;
            }
            if (char.IsAsciiLetter(c) || c == '_')
            {
                var start = i;
                while (i < n && (char.IsAsciiLetterOrDigit(sql[i]) || sql[i] == '_')) i++;
                if (i < n && sql[i] is '\'' or '"' && i - start <= 2 && IsPrefix(sql.AsSpan(start, i - start)))
                {
                    var quote = sql[i];
                    var triple = i + 2 < n && sql[i + 1] == quote && sql[i + 2] == quote;
                    if (!TryScanStrictQuoted(sql, i, quote, triple, out var end))
                    {
                        errorLine = LineOf(sql, start);
                        errorMessage = "Cross-Engine BigQuery rejected an unclosed or invalid string literal.";
                        return false;
                    }
                    tokens.Add(new(StrictKind.String, stack.Count, start, end - start));
                    i = end;
                    continue;
                }
                tokens.Add(new(StrictKind.Word, stack.Count, start, i - start));
                continue;
            }
            if (c == '0' && i + 1 < n && sql[i + 1] is 'x' or 'X' && i + 2 < n && char.IsAsciiHexDigit(sql[i + 2]))
            {
                var start = i;
                i += 2;
                while (i < n && char.IsAsciiHexDigit(sql[i])) i++;
                tokens.Add(new(StrictKind.Number, stack.Count, start, i - start));
                continue;
            }
            if (char.IsAsciiDigit(c) || (c == '.' && i + 1 < n && char.IsAsciiDigit(sql[i + 1])))
            {
                var start = i;
                if (c == '.')
                {
                    i++;
                    while (i < n && char.IsAsciiDigit(sql[i])) i++;
                }
                else
                {
                    while (i < n && char.IsAsciiDigit(sql[i])) i++;
                    if (i < n && sql[i] == '.')
                    {
                        i++;
                        while (i < n && char.IsAsciiDigit(sql[i])) i++;
                    }
                }
                if (i < n && sql[i] is 'e' or 'E')
                {
                    var exp = i + 1;
                    if (exp < n && sql[exp] is '+' or '-') exp++;
                    if (exp < n && char.IsAsciiDigit(sql[exp]))
                    {
                        i = exp;
                        while (i < n && char.IsAsciiDigit(sql[i])) i++;
                    }
                }
                tokens.Add(new(StrictKind.Number, stack.Count, start, i - start));
                continue;
            }
            if (c == '@' && i + 1 < n && sql[i + 1] == '@' && i + 2 < n && (char.IsAsciiLetter(sql[i + 2]) || sql[i + 2] == '_'))
            {
                var start = i;
                i += 3;
                while (i < n && (char.IsAsciiLetterOrDigit(sql[i]) || sql[i] == '_'
                    || (sql[i] == '.' && i + 1 < n && (char.IsAsciiLetter(sql[i + 1]) || sql[i + 1] == '_'))))
                    i++;
                tokens.Add(new(StrictKind.SystemVariable, stack.Count, start, i - start));
                continue;
            }
            if (c == '@' && i + 1 < n && (char.IsAsciiLetter(sql[i + 1]) || sql[i + 1] == '_'))
            {
                var start = i;
                i += 2;
                while (i < n && (char.IsAsciiLetterOrDigit(sql[i]) || sql[i] == '_')) i++;
                tokens.Add(new(StrictKind.Parameter, stack.Count, start, i - start));
                continue;
            }
            if (c == '(')
            {
                tokens.Add(new(StrictKind.OpenParen, stack.Count, i, 1));
                stack.Push(('(', i));
                i++;
                continue;
            }
            if (c == '[')
            {
                tokens.Add(new(StrictKind.OpenBracket, stack.Count, i, 1));
                stack.Push(('[', i));
                i++;
                continue;
            }
            if (c == ')')
            {
                if (stack.Count == 0 || stack.Pop().Char != '(')
                {
                    errorLine = LineOf(sql, i);
                    errorMessage = "Cross-Engine BigQuery rejected an unmatched ')'.";
                    return false;
                }
                tokens.Add(new(StrictKind.CloseParen, stack.Count, i, 1));
                i++;
                continue;
            }
            if (c == ']')
            {
                if (stack.Count == 0 || stack.Pop().Char != '[')
                {
                    errorLine = LineOf(sql, i);
                    errorMessage = "Cross-Engine BigQuery rejected an unmatched ']'.";
                    return false;
                }
                tokens.Add(new(StrictKind.CloseBracket, stack.Count, i, 1));
                i++;
                continue;
            }
            if (c == ';')
            {
                if (stack.Count > 0)
                {
                    errorLine = LineOf(sql, i);
                    errorMessage = "Cross-Engine BigQuery rejected a semicolon inside parentheses or brackets.";
                    return false;
                }
                tokens.Add(new(StrictKind.Semicolon, 0, i, 1));
                i++;
                continue;
            }
            if (c < 0x21 || c > 0x7E)
            {
                errorLine = LineOf(sql, i);
                errorMessage = "Cross-Engine BigQuery rejected an unsupported character outside printable ASCII.";
                return false;
            }
            tokens.Add(new(StrictKind.Other, stack.Count, i, 1));
            i++;
        }

        if (stack.Count > 0)
        {
            var (unclosed, offset) = stack.Peek();
            errorLine = LineOf(sql, offset);
            errorMessage = $"Cross-Engine BigQuery rejected an unclosed '{unclosed}'.";
            return false;
        }

        errorLine = 1;
        errorMessage = "";
        return true;
    }

    static bool IsStrictSpace(char c) => c is ' ' or '\t' or '\r' or '\n' or '\f' or '\v' or '\u00A0' or '\uFEFF';

    static bool TryScanStrictQuoted(string sql, int quoteAt, char quote, bool triple, out int end)
    {
        var n = sql.Length;
        var i = quoteAt + (triple ? 3 : 1);
        while (i < n)
        {
            var c = sql[i];
            if (c == '\\')
            {
                if (i + 1 >= n) { end = n; return false; }
                var next = sql[i + 1];
                if (!triple && next is '\r' or '\n') { end = i + 1; return false; }
                if (triple && next == '\r' && i + 2 < n && sql[i + 2] == '\n') i += 3;
                else i += 2;
                continue;
            }
            if (!triple && c is '\r' or '\n') { end = i; return false; }
            if (c == quote)
            {
                if (!triple) { end = i + 1; return true; }
                if (i + 2 < n && sql[i + 1] == quote && sql[i + 2] == quote) { end = i + 3; return true; }
            }
            i++;
        }
        end = n;
        return false;
    }

    static (string Verb, int Index) ResolveWithMainStrict(string sql, List<StrictToken> tokens, int startIdx)
    {
        var cursor = startIdx;
        while (cursor < tokens.Count)
        {
            var scan = cursor + 1;
            if (scan < tokens.Count && tokens[scan].Kind == StrictKind.Word && IsStrict(sql, tokens[scan], "RECURSIVE")) scan++;
            var depth = 0;
            var seenCteBody = false;
            var prevZeroUpper = "";
            var prevZeroChar = '\0';
            var prevZeroIsWord = false;
            var descended = false;
            while (scan < tokens.Count)
            {
                var t = tokens[scan];
                if (t.Kind == StrictKind.OpenParen)
                {
                    if (depth == 0 && seenCteBody && prevZeroChar != ',' && prevZeroUpper != "AS" && !prevZeroIsWord)
                    {
                        var peek = scan + 1;
                        while (peek < tokens.Count && tokens[peek].Kind == StrictKind.OpenParen) peek++;
                        if (peek < tokens.Count)
                        {
                            var inner = tokens[peek];
                            if (inner.Kind == StrictKind.Word && IsStrict(sql, inner, "SELECT")) return ("SELECT", peek);
                            if (inner.Kind == StrictKind.Word && IsStrict(sql, inner, "WITH"))
                            {
                                cursor = peek;
                                descended = true;
                                break;
                            }
                            return (inner.Kind == StrictKind.Word ? sql.Substring(inner.Start, inner.Length).ToUpperInvariant() : sql.Substring(inner.Start, inner.Length), peek);
                        }
                    }
                    depth++;
                }
                else if (t.Kind == StrictKind.CloseParen)
                {
                    if (depth > 0)
                    {
                        depth--;
                        if (depth == 0)
                        {
                            seenCteBody = true;
                            prevZeroChar = ')';
                            prevZeroUpper = "";
                            prevZeroIsWord = false;
                        }
                    }
                }
                else if (depth == 0 && !IsStrictQualifiedWord(sql, tokens, scan))
                {
                    if (t.Kind == StrictKind.Semicolon) break;
                    if (seenCteBody && prevZeroChar != ',' && !IsStrictChar(sql, t, ','))
                    {
                        var word = t.Kind == StrictKind.Word ? sql.Substring(t.Start, t.Length).ToUpperInvariant() : sql.Substring(t.Start, t.Length);
                        return (word, scan);
                    }
                    // Skip CTE name before AS (e.g. `WITH update AS (...) SELECT ...`).
                    if (scan + 2 < tokens.Count && tokens[scan + 1].Kind == StrictKind.Word && IsStrict(sql, tokens[scan + 1], "AS") && tokens[scan + 2].Kind == StrictKind.OpenParen)
                    {
                        scan += 2;
                        prevZeroUpper = "AS";
                        prevZeroChar = '\0';
                        prevZeroIsWord = true;
                        continue;
                    }
                    if (t.Kind == StrictKind.Word && (IsStrict(sql, t, "SELECT") || IsStrict(sql, t, "INSERT") || IsStrict(sql, t, "UPDATE") || IsStrict(sql, t, "DELETE") || IsStrict(sql, t, "MERGE")))
                        return (sql.Substring(t.Start, t.Length).ToUpperInvariant(), scan);
                    prevZeroIsWord = t.Kind == StrictKind.Word;
                    prevZeroUpper = prevZeroIsWord ? sql.Substring(t.Start, t.Length).ToUpperInvariant() : "";
                    prevZeroChar = t.Kind == StrictKind.Other && t.Length == 1 ? sql[t.Start] : '\0';
                }
                scan++;
            }
            if (!descended) break;
        }
        return ("WITH", startIdx);
    }

    static bool IsStrict(string sql, StrictToken token, string word) =>
        token.Length == word.Length && string.Compare(sql, token.Start, word, 0, word.Length, StringComparison.OrdinalIgnoreCase) == 0;

    static bool IsStrictChar(string sql, StrictToken token, char c) =>
        token.Kind == StrictKind.Other && token.Length == 1 && sql[token.Start] == c;

    static bool IsStrictQualifiedWord(string sql, List<StrictToken> tokens, int idx) =>
        idx > 0 && IsStrictChar(sql, tokens[idx - 1], '.');

    static readonly HashSet<string> ScriptStarterWords = new(StringComparer.OrdinalIgnoreCase)
    {
        "DECLARE", "SET", "BEGIN", "IF", "CASE", "LOOP", "WHILE", "FOR", "REPEAT", "ASSERT", "RAISE", "CALL", "EXECUTE", "RETURN", "LEAVE", "ITERATE", "BREAK", "CONTINUE"
    };

    /// <summary>Whether <paramref name="sql"/> is a multi-statement BigQuery script (multiple statements separated by
    /// semicolons, or a scripting control-flow/procedural statement) whose free dry-run defaults to US when no dataset or
    /// connection location is set.</summary>
    static bool IsLabelToken(string text, Token tok) =>
        tok.Kind == Kind.Word || (tok.Kind == Kind.Other && tok.Length > 0 && text[tok.Start] == '`');

    public static bool IsMultiStatementScript(string sql)
    {
        var tokens = Tokens(sql);
        var statements = SplitStatements(tokens);
        if (statements.Count > 1) return true;
        if (statements.Count == 0) return false;
        var stmt = statements[0];
        var i = 0;
        while (i < stmt.Count && stmt[i].Kind == Kind.Open) i++;
        if (i + 1 < stmt.Count && IsLabelToken(sql, stmt[i]) && IsChar(sql, stmt[i + 1], ':')) return true;
        if (i < stmt.Count && stmt[i].Kind == Kind.Word && ScriptStarterWords.Contains(sql.Substring(stmt[i].Start, stmt[i].Length))) return true;
        return false;
    }

    static readonly HashSet<string> BlockEnders = new(StringComparer.OrdinalIgnoreCase) { "IF", "WHILE", "FOR", "LOOP", "REPEAT", "CASE" };
    static readonly HashSet<string> SimpleStmtStarters = new(StringComparer.OrdinalIgnoreCase)
    {
        "SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE",
        "CREATE", "ALTER", "DROP", "UNDROP", "COMMIT", "ROLLBACK",
        "EXECUTE", "CALL", "EXPORT", "LOAD", "DECLARE", "SET", "ASSERT", "RAISE",
        "RETURN", "LEAVE", "ITERATE", "BREAK", "CONTINUE", "GRANT", "REVOKE",
        "EXPLAIN", "DESCRIBE", "ANALYZE"
    };
    static readonly HashSet<string> WhilePrevContWords = new(StringComparer.OrdinalIgnoreCase)
    {
        "AND", "OR", "NOT", "IN", "IS", "AS", "LIKE", "BETWEEN", "CASE", "WHEN", "THEN", "ELSE", "SELECT", "FROM", "WHERE", "BY", "HAVING", "OVER", "CAST", "EXISTS"
    };
    static readonly HashSet<string> WhileNextInfixWords = new(StringComparer.OrdinalIgnoreCase)
    {
        "AND", "OR", "NOT", "IS", "IN", "LIKE", "BETWEEN", "THEN", "ELSE", "END", "AS", "WHERE"
    };
    static readonly HashSet<string> IntervalDateParts = new(StringComparer.OrdinalIgnoreCase)
    {
        "YEAR", "YEARS", "QUARTER", "QUARTERS", "MONTH", "MONTHS", "WEEK", "WEEKS", "DAY", "DAYS",
        "HOUR", "HOURS", "MINUTE", "MINUTES", "SECOND", "SECONDS", "MILLISECOND", "MILLISECONDS", "MICROSECOND", "MICROSECONDS"
    };

    /// <summary>Finds statements in <paramref name="sql"/> that cannot run inside a coordinated BigQuery transaction:
    /// permanent DDL, explicit BEGIN/COMMIT/ROLLBACK [TRANSACTION], EXECUTE IMMEDIATE, CALL, EXPORT DATA,
    /// EXPORT TABLE METADATA, EXPORT MODEL, LOAD DATA, GRANT, and REVOKE. Allows CREATE/DROP TEMP TABLE,
    /// DROP TABLE _SESSION.*, and DML.</summary>
    public static IReadOnlyList<BigQueryTransactionBlocker> FindTransactionBlockers(string sql)
    {
        var tokens = Tokens(sql);
        var blockers = new List<BigQueryTransactionBlocker>();
        var i = 0;

        void ConsumeToSemicolon()
        {
            var depth = 0;
            while (i < tokens.Count)
            {
                var t = tokens[i];
                if (t.Kind == Kind.Open) depth++;
                else if (t.Kind == Kind.Close) { if (depth > 0) depth--; }
                else if (t.Kind == Kind.Semicolon && depth == 0) { i++; break; }
                i++;
            }
        }

        void ConsumeUntilKeyword(string stop1, string? stop2, bool consumeStop)
        {
            var depth = 0;
            var caseDepth = 0;
            while (i < tokens.Count)
            {
                var t = tokens[i];
                if (t.Kind == Kind.Open) depth++;
                else if (t.Kind == Kind.Close) { if (depth > 0) depth--; }
                else if (depth == 0 && t.Kind == Kind.Semicolon)
                {
                    // Never allow a header scan (IF/ELSEIF/WHEN/EXCEPTION/CASE) to cross a statement boundary.
                    i++;
                    break;
                }
                else if (depth == 0 && t.Kind == Kind.Word && !IsQualifiedWord(sql, tokens, i))
                {
                    if (Is(sql, t, "CASE")) caseDepth++;
                    else if (Is(sql, t, "END") && caseDepth > 0) caseDepth--;
                    else if (caseDepth == 0 && (Is(sql, t, stop1) || (stop2 is not null && Is(sql, t, stop2))))
                    {
                        if (consumeStop) i++;
                        break;
                    }
                }
                i++;
            }
        }

        void ConsumeProcedureBeginEnd()
        {
            var stack = new Stack<string>();
            var parenDepth = 0;
            var bracketDepth = 0;
            var atBlockBoundary = true;
            string? headerKind = null;
            var inSimpleStmt = false;
            var inProcHeader = false;
            var seenProcParams = false;
            while (i < tokens.Count)
            {
                var t = tokens[i];
                var top = stack.Count > 0 ? stack.Peek() : null;
                if (t.Kind == Kind.Open)
                {
                    if (atBlockBoundary && !inSimpleStmt && parenDepth == 0 && top != "exprCase")
                    {
                        inSimpleStmt = true;
                        atBlockBoundary = false;
                        headerKind = null;
                    }
                    parenDepth++;
                }
                else if (t.Kind == Kind.Close)
                {
                    if (parenDepth == 1 && inProcHeader) seenProcParams = true;
                    if (parenDepth > 0) parenDepth--;
                }
                else if (IsChar(sql, t, '[')) bracketDepth++;
                else if (IsChar(sql, t, ']')) { if (bracketDepth > 0) bracketDepth--; }
                else if (t.Kind == Kind.Semicolon && parenDepth == 0)
                {
                    inSimpleStmt = false;
                    inProcHeader = false;
                    seenProcParams = false;
                    atBlockBoundary = true;
                    headerKind = null;
                }
                else if (t.Kind == Kind.Word && !IsQualifiedWord(sql, tokens, i))
                {
                    var atBoundary = atBlockBoundary && !inSimpleStmt && parenDepth == 0 && top != "exprCase";
                    var atNestedProcBegin = inProcHeader && seenProcParams && parenDepth == 0 && top != "exprCase";
                    if (atBoundary && i + 1 < tokens.Count && IsChar(sql, tokens[i + 1], ':'))
                    {
                        i += 2;
                        continue;
                    }
                    if (Is(sql, t, "BEGIN") && (atBoundary || atNestedProcBegin))
                    {
                        var hasNext = i + 1 < tokens.Count;
                        if (!hasNext || tokens[i + 1].Kind == Kind.Semicolon
                            || (tokens[i + 1].Kind == Kind.Word && (Is(sql, tokens[i + 1], "TRANSACTION") || Is(sql, tokens[i + 1], "TRAN"))
                                && !(i + 2 < tokens.Count && IsChar(sql, tokens[i + 2], ':'))))
                        {
                            inSimpleStmt = true;
                            atBlockBoundary = false;
                            headerKind = null;
                        }
                        else
                        {
                            stack.Push("begin");
                            atBlockBoundary = true;
                            headerKind = null;
                            if (atNestedProcBegin)
                            {
                                inSimpleStmt = false;
                                inProcHeader = false;
                                seenProcParams = false;
                            }
                        }
                    }
                    else if (Is(sql, t, "CASE"))
                    {
                        if (atBoundary)
                        {
                            stack.Push("stmtCase");
                            atBlockBoundary = false;
                            headerKind = "then";
                        }
                        else stack.Push("exprCase");
                    }
                    else if (Is(sql, t, "END"))
                    {
                        var nextIsWord = i + 1 < tokens.Count && tokens[i + 1].Kind == Kind.Word;
                        var afterNextEnds = i + 2 >= tokens.Count || tokens[i + 2].Kind == Kind.Semicolon;
                        var afterNextHasLabel = i + 2 < tokens.Count && IsLabelToken(sql, tokens[i + 2])
                            && (i + 3 >= tokens.Count || tokens[i + 3].Kind == Kind.Semicolon);
                        if (top == "exprCase") stack.Pop();
                        else if (top == "stmtCase" && parenDepth == 0)
                        {
                            stack.Pop();
                            atBlockBoundary = false;
                            headerKind = null;
                            if (nextIsWord && Is(sql, tokens[i + 1], "CASE") && afterNextEnds) i++;
                        }
                        else if (parenDepth == 0)
                        {
                            if (nextIsWord && BlockEnders.Contains(sql.Substring(tokens[i + 1].Start, tokens[i + 1].Length)) && (afterNextEnds || afterNextHasLabel))
                            {
                                atBlockBoundary = false;
                                headerKind = null;
                                i += afterNextHasLabel ? 3 : 2;
                                continue;
                            }
                            if (stack.Count > 0) stack.Pop();
                            atBlockBoundary = false;
                            headerKind = null;
                            if (i + 1 < tokens.Count && IsLabelToken(sql, tokens[i + 1]) && afterNextEnds) i++;
                        }
                        if (stack.Count == 0)
                        {
                            i++;
                            if (i < tokens.Count && tokens[i].Kind == Kind.Semicolon) i++;
                            break;
                        }
                    }
                    else if (atBoundary)
                    {
                        if (Is(sql, t, "IF") || Is(sql, t, "ELSEIF") || Is(sql, t, "WHEN") || Is(sql, t, "EXCEPTION"))
                        {
                            atBlockBoundary = false;
                            headerKind = "then";
                        }
                        else if (Is(sql, t, "WHILE") || Is(sql, t, "FOR"))
                        {
                            atBlockBoundary = false;
                            headerKind = "do";
                        }
                        else if (Is(sql, t, "UNTIL"))
                        {
                            atBlockBoundary = false;
                            headerKind = "until";
                        }
                        else if (Is(sql, t, "ELSE") || Is(sql, t, "LOOP") || Is(sql, t, "REPEAT"))
                        {
                            atBlockBoundary = true;
                            headerKind = null;
                        }
                        else if (SimpleStmtStarters.Contains(sql.Substring(t.Start, t.Length)))
                        {
                            inSimpleStmt = true;
                            atBlockBoundary = false;
                            headerKind = null;
                            if (Is(sql, t, "CREATE") && IsCreateProcedureAt(sql, tokens, i))
                            {
                                inProcHeader = true;
                                seenProcParams = false;
                            }
                        }
                    }
                    else if (!inSimpleStmt && parenDepth == 0 && bracketDepth == 0 && top != "exprCase")
                    {
                        if (headerKind == "then" && Is(sql, t, "THEN"))
                        {
                            atBlockBoundary = true;
                            headerKind = null;
                        }
                        else if (headerKind == "do" && Is(sql, t, "DO") && IsWhileDoTerminator(sql, tokens, i, rejectAfterWhileOrFor: true))
                        {
                            atBlockBoundary = true;
                            headerKind = null;
                        }
                    }
                }
                i++;
            }
        }

        while (i < tokens.Count)
        {
            var cur = tokens[i];
            if (cur.Kind == Kind.Semicolon) { i++; continue; }
            if (cur.Kind != Kind.Word)
            {
                if (cur.Kind == Kind.Open) ConsumeToSemicolon();
                else i++;
                continue;
            }
            // Labeled block or loop (`lbl: BEGIN ...`, `lbl: LOOP ...`).
            if (i + 1 < tokens.Count && IsChar(sql, tokens[i + 1], ':'))
            {
                i += 2;
                continue;
            }
            if (Is(sql, cur, "EXCEPTION"))
            {
                i++;
                ConsumeUntilKeyword("THEN", null, consumeStop: true);
                continue;
            }
            if (Is(sql, cur, "IF") || Is(sql, cur, "ELSEIF"))
            {
                i++;
                ConsumeUntilKeyword("THEN", null, consumeStop: true);
                continue;
            }
            if (Is(sql, cur, "ELSE") || Is(sql, cur, "LOOP") || Is(sql, cur, "REPEAT"))
            {
                i++;
                continue;
            }
            if (Is(sql, cur, "FOR"))
            {
                i++;
                if (i < tokens.Count && tokens[i].Kind == Kind.Word) i++;
                var depth = 0;
                while (i < tokens.Count)
                {
                    var t = tokens[i];
                    if (t.Kind == Kind.Open) depth++;
                    else if (t.Kind == Kind.Close) { if (depth > 0) depth--; }
                    else if (depth == 0 && t.Kind == Kind.Word && !IsQualifiedWord(sql, tokens, i) && Is(sql, t, "IN")) { i++; break; }
                    i++;
                }
                ConsumeUntilKeyword("DO", null, consumeStop: true);
                continue;
            }
            if (Is(sql, cur, "WHILE"))
            {
                i++;
                var depth = 0;
                var bracketDepth = 0;
                var caseDepth = 0;
                var sawExpr = false;
                while (i < tokens.Count)
                {
                    var t = tokens[i];
                    if (t.Kind == Kind.Open) depth++;
                    else if (t.Kind == Kind.Close) { if (depth > 0) depth--; }
                    else if (IsChar(sql, t, '[')) bracketDepth++;
                    else if (IsChar(sql, t, ']')) { if (bracketDepth > 0) bracketDepth--; }
                    else if (depth == 0 && bracketDepth == 0 && t.Kind == Kind.Semicolon) { i++; break; }
                    else if (depth == 0 && bracketDepth == 0 && t.Kind == Kind.Word && !IsQualifiedWord(sql, tokens, i))
                    {
                        if (Is(sql, t, "CASE")) caseDepth++;
                        else if (Is(sql, t, "END") && caseDepth > 0) caseDepth--;
                        else if (caseDepth == 0 && Is(sql, t, "DO") && sawExpr && IsWhileDoTerminator(sql, tokens, i, rejectAfterWhileOrFor: false)) { i++; break; }
                    }
                    sawExpr = true;
                    i++;
                }
                continue;
            }
            if (Is(sql, cur, "UNTIL"))
            {
                i++;
                var depth = 0;
                var caseDepth = 0;
                while (i < tokens.Count)
                {
                    var t = tokens[i];
                    if (t.Kind == Kind.Open) depth++;
                    else if (t.Kind == Kind.Close) { if (depth > 0) depth--; }
                    else if (depth == 0)
                    {
                        if (t.Kind == Kind.Semicolon) { i++; break; }
                        if (t.Kind == Kind.Word && !IsQualifiedWord(sql, tokens, i))
                        {
                            if (Is(sql, t, "CASE")) caseDepth++;
                            else if (Is(sql, t, "END") && caseDepth > 0) caseDepth--;
                            else if (caseDepth == 0 && Is(sql, t, "END"))
                            {
                                i++;
                                if (i < tokens.Count && tokens[i].Kind == Kind.Word && Is(sql, tokens[i], "REPEAT")) i++;
                                if (i < tokens.Count && IsLabelToken(sql, tokens[i]) && (i + 1 >= tokens.Count || tokens[i + 1].Kind == Kind.Semicolon)) i++;
                                if (i < tokens.Count && tokens[i].Kind == Kind.Semicolon) i++;
                                break;
                            }
                        }
                    }
                    i++;
                }
                continue;
            }
            if (Is(sql, cur, "CASE"))
            {
                i++;
                ConsumeUntilKeyword("WHEN", "ELSE", consumeStop: false);
                continue;
            }
            if (Is(sql, cur, "WHEN"))
            {
                i++;
                ConsumeUntilKeyword("THEN", null, consumeStop: true);
                continue;
            }
            if (Is(sql, cur, "END"))
            {
                if (i + 1 < tokens.Count && tokens[i + 1].Kind == Kind.Word && BlockEnders.Contains(sql.Substring(tokens[i + 1].Start, tokens[i + 1].Length))) i += 2;
                else i++;
                if (i < tokens.Count && IsLabelToken(sql, tokens[i]) && (i + 1 >= tokens.Count || tokens[i + 1].Kind == Kind.Semicolon)) i++;
                if (i < tokens.Count && tokens[i].Kind == Kind.Semicolon) i++;
                continue;
            }
            if (Is(sql, cur, "BEGIN"))
            {
                var hasNext = i + 1 < tokens.Count;
                var nextIsTx = hasNext && tokens[i + 1].Kind == Kind.Word
                    && (Is(sql, tokens[i + 1], "TRANSACTION") || Is(sql, tokens[i + 1], "TRAN"))
                    && !(i + 2 < tokens.Count && IsChar(sql, tokens[i + 2], ':'));
                if (nextIsTx || !hasNext || tokens[i + 1].Kind == Kind.Semicolon)
                {
                    var keyword = nextIsTx ? "BEGIN TRANSACTION" : "BEGIN";
                    blockers.Add(new(LineOf(sql, cur.Start), keyword, $"Explicit {keyword} is not allowed in BigQuery Transaction mode (Varia manages the transaction automatically)."));
                    ConsumeToSemicolon();
                    continue;
                }
                i++;
                continue;
            }

            var line = LineOf(sql, cur.Start);
            var mainUpper = sql.Substring(cur.Start, cur.Length).ToUpperInvariant();
            if (mainUpper == "WITH")
            {
                var (verb, verbIndex) = ResolveWithMain(sql, tokens, i);
                mainUpper = verb;
                if (verbIndex > i) i = verbIndex;
            }

            if (mainUpper is "COMMIT" or "ROLLBACK")
            {
                var hasTx = i + 1 < tokens.Count && tokens[i + 1].Kind == Kind.Word && (Is(sql, tokens[i + 1], "TRANSACTION") || Is(sql, tokens[i + 1], "TRAN"));
                var keyword = hasTx ? mainUpper + " TRANSACTION" : mainUpper;
                blockers.Add(new(line, keyword, $"Explicit {keyword} is not allowed in BigQuery Transaction mode (Varia coordinates commit and rollback across targets)."));
                ConsumeToSemicolon();
                continue;
            }

            if (mainUpper == "EXECUTE" && i + 1 < tokens.Count && tokens[i + 1].Kind == Kind.Word && Is(sql, tokens[i + 1], "IMMEDIATE"))
            {
                blockers.Add(new(line, "EXECUTE IMMEDIATE", "EXECUTE IMMEDIATE is not allowed in BigQuery Transaction mode because dynamic SQL can bypass transaction safety checks."));
                ConsumeToSemicolon();
                continue;
            }

            if (mainUpper == "CALL")
            {
                blockers.Add(new(line, "CALL", "CALL is not allowed in BigQuery Transaction mode because stored procedures can run permanent DDL or commit transactions."));
                ConsumeToSemicolon();
                continue;
            }

            if (mainUpper == "EXPORT" && i + 2 < tokens.Count && tokens[i + 1].Kind == Kind.Word && Is(sql, tokens[i + 1], "TABLE")
                && tokens[i + 2].Kind == Kind.Word && Is(sql, tokens[i + 2], "METADATA"))
            {
                blockers.Add(new(line, "EXPORT TABLE METADATA", "EXPORT TABLE METADATA cannot be rolled back and is not allowed in BigQuery Transaction mode."));
                ConsumeToSemicolon();
                continue;
            }

            if ((mainUpper == "EXPORT" && i + 1 < tokens.Count && tokens[i + 1].Kind == Kind.Word && (Is(sql, tokens[i + 1], "DATA") || Is(sql, tokens[i + 1], "MODEL")))
                || (mainUpper == "LOAD" && i + 1 < tokens.Count && tokens[i + 1].Kind == Kind.Word && Is(sql, tokens[i + 1], "DATA")))
            {
                var keyword = mainUpper + " " + sql.Substring(tokens[i + 1].Start, tokens[i + 1].Length).ToUpperInvariant();
                blockers.Add(new(line, keyword, $"{keyword} cannot be rolled back and is not allowed in BigQuery Transaction mode."));
                ConsumeToSemicolon();
                continue;
            }

            if (mainUpper is "GRANT" or "REVOKE")
            {
                blockers.Add(new(line, mainUpper, $"{mainUpper} is not allowed in BigQuery Transaction mode."));
                ConsumeToSemicolon();
                continue;
            }

            if (mainUpper is "CREATE" or "ALTER" or "DROP" or "UNDROP")
            {
                var probe = i + 1;
                var isTemp = false;
                if (probe + 1 < tokens.Count && tokens[probe].Kind == Kind.Word && Is(sql, tokens[probe], "OR")
                    && tokens[probe + 1].Kind == Kind.Word && Is(sql, tokens[probe + 1], "REPLACE"))
                    probe += 2;
                if (probe < tokens.Count && tokens[probe].Kind == Kind.Word && (Is(sql, tokens[probe], "TEMP") || Is(sql, tokens[probe], "TEMPORARY")))
                {
                    isTemp = true;
                    probe++;
                }
                if (probe < tokens.Count && tokens[probe].Kind == Kind.Word && (Is(sql, tokens[probe], "PUBLIC") || Is(sql, tokens[probe], "PRIVATE")))
                    probe++;
                var objWord = probe < tokens.Count && tokens[probe].Kind == Kind.Word ? sql.Substring(tokens[probe].Start, tokens[probe].Length).ToUpperInvariant() : "";
                var secondObj = probe + 1 < tokens.Count && tokens[probe + 1].Kind == Kind.Word ? sql.Substring(tokens[probe + 1].Start, tokens[probe + 1].Length).ToUpperInvariant() : "";
                var isTableFunction = IsTableFunction(sql, tokens, probe, mainUpper, objWord, secondObj);
                var kindLabel = objWord == "MATERIALIZED" && secondObj == "VIEW" ? "MATERIALIZED VIEW"
                    : objWord == "EXTERNAL" && secondObj == "TABLE" ? "EXTERNAL TABLE"
                    : isTableFunction ? "TABLE FUNCTION"
                    : objWord == "AGGREGATE" && secondObj == "FUNCTION" ? "AGGREGATE FUNCTION"
                    : objWord;
                var keyword = string.IsNullOrEmpty(kindLabel) ? mainUpper : $"{mainUpper}{(isTemp ? " TEMP" : "")} {kindLabel}";

                var allowed = false;
                if (mainUpper == "CREATE" && isTemp && kindLabel == "TABLE")
                {
                    allowed = true;
                }
                else if (mainUpper == "DROP" && kindLabel == "TABLE")
                {
                    var targetIdx = probe + 1;
                    if (targetIdx + 1 < tokens.Count && tokens[targetIdx].Kind == Kind.Word && Is(sql, tokens[targetIdx], "IF")
                        && tokens[targetIdx + 1].Kind == Kind.Word && Is(sql, tokens[targetIdx + 1], "EXISTS"))
                        targetIdx += 2;
                    var isSession = IsSessionTarget(sql, tokens, targetIdx);
                    allowed = isTemp || isSession;
                }

                if (!allowed)
                {
                    blockers.Add(new(line, keyword, $"{keyword} is not supported inside a BigQuery multi-statement transaction."));
                }

                if (mainUpper == "CREATE" && objWord == "PROCEDURE")
                {
                    var depth = 0;
                    var seenParams = false;
                    while (i < tokens.Count)
                    {
                        var t = tokens[i];
                        if (t.Kind == Kind.Open) depth++;
                        else if (t.Kind == Kind.Close)
                        {
                            if (depth == 1) seenParams = true;
                            if (depth > 0) depth--;
                        }
                        else if (depth == 0)
                        {
                            if (t.Kind == Kind.Semicolon) { i++; break; }
                            if (t.Kind == Kind.Word && Is(sql, t, "BEGIN") && seenParams && !IsQualifiedWord(sql, tokens, i))
                            {
                                ConsumeProcedureBeginEnd();
                                break;
                            }
                        }
                        i++;
                    }
                }
                else
                {
                    ConsumeToSemicolon();
                }
                continue;
            }

            ConsumeToSemicolon();
        }
        return blockers;
    }

    static bool IsTableFunction(string sql, List<Token> tokens, int probe, string mainUpper, string objWord, string secondObj)
    {
        if (objWord != "TABLE" || secondObj != "FUNCTION") return false;
        if (probe + 2 >= tokens.Count) return false;
        var third = tokens[probe + 2];
        if (third.Kind is Kind.Semicolon or Kind.Open) return false;
        if (mainUpper == "DROP") return true;
        if (third.Kind != Kind.Word) return true;
        if (Is(sql, third, "AS") || Is(sql, third, "LIKE") || Is(sql, third, "DEFAULT") || Is(sql, third, "FOR")) return false;
        var hasFourth = probe + 3 < tokens.Count;
        if (Is(sql, third, "CLONE") || Is(sql, third, "COPY") || Is(sql, third, "PARTITION") || Is(sql, third, "CLUSTER"))
            return hasFourth && (tokens[probe + 3].Kind == Kind.Open || IsChar(sql, tokens[probe + 3], '.'));
        if (Is(sql, third, "OPTIONS"))
        {
            if (hasFourth && IsChar(sql, tokens[probe + 3], '.')) return true;
            if (!hasFourth || tokens[probe + 3].Kind != Kind.Open) return true;
            var depth = 1;
            var p = probe + 4;
            while (p < tokens.Count && depth > 0)
            {
                var tok = tokens[p];
                if (tok.Kind == Kind.Open) depth++;
                else if (tok.Kind == Kind.Close) depth--;
                else if (depth == 1 && IsChar(sql, tok, '=')) return false;
                p++;
            }
            return true;
        }
        return true;
    }

    static bool IsSessionTarget(string sql, List<Token> tokens, int targetIdx)
    {
        if (targetIdx >= tokens.Count) return false;
        var tok = tokens[targetIdx];
        var raw = sql.Substring(tok.Start, tok.Length).Replace("`", "", StringComparison.Ordinal);
        if (string.Equals(raw, "_SESSION", StringComparison.OrdinalIgnoreCase)
            && targetIdx + 1 < tokens.Count && IsChar(sql, tokens[targetIdx + 1], '.'))
            return true;
        return raw.StartsWith("_SESSION.", StringComparison.OrdinalIgnoreCase);
    }

    static bool IsCreateProcedureAt(string sql, List<Token> tokens, int idx)
    {
        var p = idx + 1;
        if (p + 1 < tokens.Count && tokens[p].Kind == Kind.Word && Is(sql, tokens[p], "OR")
            && tokens[p + 1].Kind == Kind.Word && Is(sql, tokens[p + 1], "REPLACE"))
            p += 2;
        if (p < tokens.Count && tokens[p].Kind == Kind.Word && (Is(sql, tokens[p], "TEMP") || Is(sql, tokens[p], "TEMPORARY"))) p++;
        if (p < tokens.Count && tokens[p].Kind == Kind.Word && (Is(sql, tokens[p], "PUBLIC") || Is(sql, tokens[p], "PRIVATE"))) p++;
        return p < tokens.Count && tokens[p].Kind == Kind.Word && Is(sql, tokens[p], "PROCEDURE");
    }

    static bool IsQualifiedWord(string sql, List<Token> tokens, int idx) =>
        idx > 0 && (IsChar(sql, tokens[idx - 1], '.') || IsChar(sql, tokens[idx - 1], '@'));

    static bool IsWhileDoTerminator(string sql, List<Token> tokens, int idx, bool rejectAfterWhileOrFor)
    {
        var hasPrev = idx > 0;
        var hasNext = idx + 1 < tokens.Count;
        var prevIsWord = hasPrev && tokens[idx - 1].Kind == Kind.Word && !IsQualifiedWord(sql, tokens, idx - 1);
        var prevUpper = prevIsWord ? sql.Substring(tokens[idx - 1].Start, tokens[idx - 1].Length).ToUpperInvariant() : "";
        var prevCont = hasPrev && (
            (prevIsWord && ((rejectAfterWhileOrFor && prevUpper is "WHILE" or "FOR") || WhilePrevContWords.Contains(prevUpper)))
            || tokens[idx - 1].Kind == Kind.Open
            || (tokens[idx - 1].Kind == Kind.Other && tokens[idx - 1].Length == 1 && sql[tokens[idx - 1].Start] is ',' or '=' or '<' or '>' or '!' or '+' or '-' or '*' or '/' or '%' or '|' or '&' or '^' or '~' or '.' or '[' or '@')
        );
        var nextCont = hasNext && (
            (tokens[idx + 1].Kind == Kind.Word && WhileNextInfixWords.Contains(sql.Substring(tokens[idx + 1].Start, tokens[idx + 1].Length)))
            || (tokens[idx + 1].Kind == Kind.Other && tokens[idx + 1].Length == 1 && sql[tokens[idx + 1].Start] is ',' or '=' or '<' or '>' or '!' or '+' or '-' or '*' or '/' or '%' or '|' or '&' or '^' or '.' or '[' or ']')
        );
        var isIntervalExpr = prevIsWord && prevUpper == "INTERVAL" && hasNext && tokens[idx + 1].Kind == Kind.Word
            && IntervalDateParts.Contains(sql.Substring(tokens[idx + 1].Start, tokens[idx + 1].Length));
        return !prevCont && !nextCont && !isIntervalExpr;
    }

    static List<List<Token>> SplitStatements(List<Token> tokens)
    {
        var statements = new List<List<Token>>();
        var current = new List<Token>();
        foreach (var token in tokens)
        {
            if (token.Kind == Kind.Semicolon && token.Depth == 0)
            {
                if (current.Count > 0)
                {
                    statements.Add(current);
                    current = [];
                }
            }
            else
            {
                current.Add(token);
            }
        }
        if (current.Count > 0) statements.Add(current);
        return statements;
    }

    static (string Verb, int Index) ResolveWithMain(string sql, List<Token> tokens, int startIdx)
    {
        var cursor = startIdx;
        while (cursor < tokens.Count)
        {
            var scan = cursor + 1;
            if (scan < tokens.Count && tokens[scan].Kind == Kind.Word && Is(sql, tokens[scan], "RECURSIVE")) scan++;
            var depth = 0;
            var seenCteBody = false;
            var prevZeroUpper = "";
            var prevZeroChar = '\0';
            var prevZeroIsWord = false;
            var descended = false;
            while (scan < tokens.Count)
            {
                var t = tokens[scan];
                if (t.Kind == Kind.Open)
                {
                    if (depth == 0 && seenCteBody && prevZeroChar != ',' && prevZeroUpper != "AS" && !prevZeroIsWord)
                    {
                        var peek = scan + 1;
                        while (peek < tokens.Count && tokens[peek].Kind == Kind.Open) peek++;
                        if (peek < tokens.Count)
                        {
                            var inner = tokens[peek];
                            if (inner.Kind == Kind.Word && Is(sql, inner, "SELECT")) return ("SELECT", peek);
                            if (inner.Kind == Kind.Word && Is(sql, inner, "WITH"))
                            {
                                cursor = peek;
                                descended = true;
                                break;
                            }
                            return (inner.Kind == Kind.Word ? sql.Substring(inner.Start, inner.Length).ToUpperInvariant() : sql.Substring(inner.Start, inner.Length), peek);
                        }
                    }
                    depth++;
                }
                else if (t.Kind == Kind.Close)
                {
                    if (depth > 0)
                    {
                        depth--;
                        if (depth == 0)
                        {
                            seenCteBody = true;
                            prevZeroChar = ')';
                            prevZeroUpper = "";
                            prevZeroIsWord = false;
                        }
                    }
                }
                else if (depth == 0 && !IsQualifiedWord(sql, tokens, scan))
                {
                    if (t.Kind == Kind.Semicolon) break;
                    if (seenCteBody && prevZeroChar != ',' && !IsChar(sql, t, ','))
                    {
                        var word = t.Kind == Kind.Word ? sql.Substring(t.Start, t.Length).ToUpperInvariant() : sql.Substring(t.Start, t.Length);
                        return (word, scan);
                    }
                    // Skip CTE name before AS (e.g. `WITH update AS (...) SELECT ...`).
                    if (scan + 2 < tokens.Count && tokens[scan + 1].Kind == Kind.Word && Is(sql, tokens[scan + 1], "AS") && tokens[scan + 2].Kind == Kind.Open)
                    {
                        scan += 2;
                        prevZeroUpper = "AS";
                        prevZeroChar = '\0';
                        prevZeroIsWord = true;
                        continue;
                    }
                    if (t.Kind == Kind.Word && (Is(sql, t, "SELECT") || Is(sql, t, "INSERT") || Is(sql, t, "UPDATE") || Is(sql, t, "DELETE") || Is(sql, t, "MERGE")))
                        return (sql.Substring(t.Start, t.Length).ToUpperInvariant(), scan);
                    prevZeroIsWord = t.Kind == Kind.Word;
                    prevZeroUpper = prevZeroIsWord ? sql.Substring(t.Start, t.Length).ToUpperInvariant() : "";
                    prevZeroChar = t.Kind == Kind.Other && t.Length == 1 ? sql[t.Start] : '\0';
                }
                scan++;
            }
            if (!descended) break;
        }
        return ("WITH", startIdx);
    }

    static bool IsChar(string sql, Token token, char c) => token.Kind == Kind.Other && token.Length == 1 && sql[token.Start] == c;

    static int LineOf(string sql, int offset)
    {
        var line = 1;
        var limit = Math.Min(offset, sql.Length);
        for (var i = 0; i < limit; i++)
        {
            if (sql[i] == '\n') line++;
            else if (sql[i] == '\r' && (i + 1 >= limit || sql[i + 1] != '\n')) line++;
        }
        return line;
    }

    static bool Is(string sql, Token token, string word) => token.Length == word.Length && string.Compare(sql, token.Start, word, 0, word.Length, StringComparison.OrdinalIgnoreCase) == 0;

    /// <summary>Words and parentheses with their depth; strings, identifiers in backticks and comments are skipped, and
    /// anything else is one <see cref="Kind.Other"/> token, so two words are adjacent only when nothing came between.</summary>
    static List<Token> Tokens(string sql)
    {
        var tokens = new List<Token>();
        var depth = 0;
        var i = 0;
        var n = sql.Length;
        while (i < n)
        {
            var c = sql[i];
            if (char.IsWhiteSpace(c)) { i++; continue; }
            if (c == '#' || c == '-' && i + 1 < n && sql[i + 1] == '-')
            {
                while (i < n && sql[i] != '\n' && sql[i] != '\r') i++;
                continue;
            }
            if (c == '/' && i + 1 < n && sql[i + 1] == '*')
            {
                var end = sql.IndexOf("*/", i + 2, StringComparison.Ordinal);
                i = end < 0 ? n : end + 2;
                continue;
            }
            if (c == '`')
            {
                var start = i;
                i = Quoted(sql, i, '`', triple: false);
                tokens.Add(new(Kind.Other, depth, start, i - start));
                continue;
            }
            if (c is '\'' or '"')
            {
                var start = i;
                i = String(sql, i);
                tokens.Add(new(Kind.Other, depth, start, i - start));
                continue;
            }
            if (char.IsAsciiLetter(c) || c == '_')
            {
                var start = i;
                while (i < n && (char.IsAsciiLetterOrDigit(sql[i]) || sql[i] == '_')) i++;
                // A string prefix: r, b, rb or br directly before a quote.
                if (i < n && sql[i] is '\'' or '"' && i - start <= 2 && IsPrefix(sql.AsSpan(start, i - start)))
                {
                    i = String(sql, i);
                    tokens.Add(new(Kind.Other, depth, start, i - start));
                    continue;
                }
                tokens.Add(new(Kind.Word, depth, start, i - start));
                continue;
            }
            if (c == '0' && i + 1 < n && sql[i + 1] is 'x' or 'X' && i + 2 < n && char.IsAsciiHexDigit(sql[i + 2]))
            {
                var start = i;
                i += 2;
                while (i < n && char.IsAsciiHexDigit(sql[i])) i++;
                tokens.Add(new(Kind.Other, depth, start, i - start));
                continue;
            }
            if (char.IsAsciiDigit(c) || (c == '.' && i + 1 < n && char.IsAsciiDigit(sql[i + 1])))
            {
                // Tokenize GoogleSQL numeric literals (including trailing-decimal floats like `1.`) as a single Kind.Other token
                // so trailing `.` is never mistaken for a struct-member dot before THEN / DO / WHEN / END.
                var start = i;
                if (c == '.')
                {
                    i++;
                    while (i < n && char.IsAsciiDigit(sql[i])) i++;
                }
                else
                {
                    while (i < n && char.IsAsciiDigit(sql[i])) i++;
                    if (i < n && sql[i] == '.')
                    {
                        i++;
                        while (i < n && char.IsAsciiDigit(sql[i])) i++;
                    }
                }
                if (i < n && sql[i] is 'e' or 'E')
                {
                    var exp = i + 1;
                    if (exp < n && sql[exp] is '+' or '-') exp++;
                    if (exp < n && char.IsAsciiDigit(sql[exp]))
                    {
                        i = exp;
                        while (i < n && char.IsAsciiDigit(sql[i])) i++;
                    }
                }
                tokens.Add(new(Kind.Other, depth, start, i - start));
                continue;
            }
            if (c == '(') { tokens.Add(new(Kind.Open, depth, i, 1)); depth++; i++; continue; }
            if (c == ')') { depth = Math.Max(0, depth - 1); tokens.Add(new(Kind.Close, depth, i, 1)); i++; continue; }
            if (c == ';') { tokens.Add(new(Kind.Semicolon, depth, i, 1)); i++; continue; }
            tokens.Add(new(Kind.Other, depth, i, 1));
            i++;
        }
        return tokens;
    }

    static bool IsPrefix(ReadOnlySpan<char> word) => word.Length switch
    {
        1 => word[0] is 'r' or 'R' or 'b' or 'B',
        2 => (word[0] is 'r' or 'R' && word[1] is 'b' or 'B') || (word[0] is 'b' or 'B' && word[1] is 'r' or 'R'),
        _ => false
    };

    /// <summary>The index after a string literal starting at <paramref name="at"/> (its quote).</summary>
    static int String(string sql, int at)
    {
        var quote = sql[at];
        var triple = at + 2 < sql.Length && sql[at + 1] == quote && sql[at + 2] == quote;
        return Quoted(sql, at, quote, triple);
    }

    static int Quoted(string sql, int at, char quote, bool triple)
    {
        var i = at + (triple ? 3 : 1);
        while (i < sql.Length)
        {
            var c = sql[i];
            // In a raw string too a backslash keeps the quote after it (r'\'' is one string).
            if (c == '\\') { i += 2; continue; }
            if (c == quote)
            {
                if (!triple) return i + 1;
                if (i + 2 < sql.Length && sql[i + 1] == quote && sql[i + 2] == quote) return i + 3;
            }
            // A single-quoted string ends at its line (GoogleSQL refuses the rest); the scan goes on from there.
            if (!triple && quote != '`' && c is '\n' or '\r') return i;
            i++;
        }
        return sql.Length;
    }

    enum ScanKind : byte { Word, Open, Close, Semicolon, Colon, Dot, Other }
    enum BlockKind : byte { Begin, If, Loop, While, Repeat, For, CaseStmt, CaseExpr }

    readonly record struct ScanToken(ScanKind Kind, int Start, int End, int Line, int Column);

    /// <summary>Scans only comments in <paramref name="sql"/> for <c>#Name</c> markers (skipping strings and backtick
    /// identifiers), returning every well-formed or malformed marker with its 1-based editor line.</summary>
    public static IReadOnlyList<ResultMarker> ScanMarkers(string sql, int sourceStartLine = 1) =>
        ScanLex(sql, sourceStartLine, collectTokens: false).Markers;

    /// <summary>Scans <paramref name="sql"/> for <c>#Name</c> markers and top-level GoogleSQL statements in one linear pass,
    /// tracking procedural blocks (<c>BEGIN … END</c>, <c>IF … END IF</c>, <c>LOOP</c>, <c>WHILE</c>, <c>REPEAT</c>,
    /// <c>FOR</c>, <c>CASE … END CASE</c>, <c>CREATE PROCEDURE … BEGIN … END</c>) separately from expression
    /// <c>CASE … END</c> and <c>BEGIN TRANSACTION</c>.</summary>
    public static GoogleSqlScan ScanScript(string sql, int sourceStartLine = 1)
    {
        var (markers, tokens, lexUnbalanced) = ScanLex(sql, sourceStartLine, collectTokens: true);
        var (statements, blockUnbalanced) = SplitStatements(sql, tokens!, sourceStartLine);
        return new(markers, statements, lexUnbalanced || blockUnbalanced);
    }

    static (List<ResultMarker> Markers, List<ScanToken>? Tokens, bool Unbalanced) ScanLex(string sql, int sourceStartLine, bool collectTokens)
    {
        var markers = new List<ResultMarker>();
        var tokens = collectTokens ? new List<ScanToken>() : null;
        var unbalanced = false;
        var i = 0;
        var n = sql.Length;
        var line = 1;
        var col = 1;
        while (i < n)
        {
            var c = sql[i];
            if (c is '\r' or '\n') { AdvanceChar(sql, ref i, ref line, ref col); continue; }
            if (char.IsWhiteSpace(c)) { i++; col++; continue; }
            if (c == '-' && i + 1 < n && sql[i + 1] == '-')
            {
                var start = i;
                var startLine = line;
                i += 2; col += 2;
                while (i < n && sql[i] is not ('\r' or '\n')) { i++; col++; }
                var body = sql.AsSpan(start + 2, i - (start + 2));
                if (body.IndexOf('#') >= 0 && ResultNames.TryMarker(body, out var name))
                    markers.Add(new(start, i, sourceStartLine + startLine - 1, name));
                continue;
            }
            if (c == '#')
            {
                var start = i;
                var startLine = line;
                i++; col++;
                while (i < n && sql[i] is not ('\r' or '\n')) { i++; col++; }
                var body = sql.AsSpan(start + 1, i - (start + 1));
                if (body.IndexOf('#') >= 0 && ResultNames.TryMarker(body, out var bodyName))
                    markers.Add(new(start, i, sourceStartLine + startLine - 1, bodyName));
                else
                {
                    // Bare GoogleSQL #Name="…" where '#' is both the comment introducer and marker prefix: require '='
                    // after #Name so prose like "#Name of report" or "#Name: orders" stays an ordinary comment.
                    var whole = sql.AsSpan(start, i - start);
                    if (IsBareHashMarkerCandidate(whole) && ResultNames.TryMarker(whole, out var bareName))
                        markers.Add(new(start, i, sourceStartLine + startLine - 1, bareName));
                }
                continue;
            }
            if (c == '/' && i + 1 < n && sql[i + 1] == '*')
            {
                var start = i;
                var startLine = line;
                var end = sql.IndexOf("*/", i + 2, StringComparison.Ordinal);
                if (end < 0)
                {
                    unbalanced = true;
                    while (i < n) AdvanceChar(sql, ref i, ref line, ref col);
                    break;
                }
                var body = sql.AsSpan(start + 2, end - (start + 2));
                var stop = end + 2;
                while (i < stop) AdvanceChar(sql, ref i, ref line, ref col);
                if (body.IndexOf('#') is var hash and >= 0 && ResultNames.TryMarker(body, out var name))
                {
                    var markerLine = sourceStartLine + startLine - 1 + LineBreaks(sql.AsSpan(start, 2 + hash));
                    markers.Add(new(start, stop, markerLine, name));
                }
                continue;
            }
            if (c == '`')
            {
                var start = i;
                var startLine = line;
                var startCol = col;
                if (!AdvanceQuoted(sql, ref i, ref line, ref col, '`', triple: false)) unbalanced = true;
                tokens?.Add(new(ScanKind.Other, start, i, startLine, startCol));
                continue;
            }
            if (c is '\'' or '"')
            {
                var start = i;
                var startLine = line;
                var startCol = col;
                var triple = i + 2 < n && sql[i + 1] == c && sql[i + 2] == c;
                if (!AdvanceQuoted(sql, ref i, ref line, ref col, c, triple)) unbalanced = true;
                tokens?.Add(new(ScanKind.Other, start, i, startLine, startCol));
                continue;
            }
            if (char.IsAsciiLetter(c) || c == '_')
            {
                var start = i;
                var startLine = line;
                var startCol = col;
                while (i < n && (char.IsAsciiLetterOrDigit(sql[i]) || sql[i] == '_')) { i++; col++; }
                if (i < n && sql[i] is '\'' or '"' && i - start <= 2 && IsPrefix(sql.AsSpan(start, i - start)))
                {
                    var quote = sql[i];
                    var triple = i + 2 < n && sql[i + 1] == quote && sql[i + 2] == quote;
                    if (!AdvanceQuoted(sql, ref i, ref line, ref col, quote, triple)) unbalanced = true;
                    tokens?.Add(new(ScanKind.Other, start, i, startLine, startCol));
                    continue;
                }
                tokens?.Add(new(ScanKind.Word, start, i, startLine, startCol));
                continue;
            }
            var tokenKind = c switch
            {
                '(' => ScanKind.Open,
                ')' => ScanKind.Close,
                ';' => ScanKind.Semicolon,
                ':' => ScanKind.Colon,
                '.' => ScanKind.Dot,
                _ => ScanKind.Other
            };
            tokens?.Add(new(tokenKind, i, i + 1, line, col));
            i++; col++;
        }
        return (markers, tokens, unbalanced);
    }

    static bool IsBareHashMarkerCandidate(ReadOnlySpan<char> whole)
    {
        if (whole.Length < 6 || whole[0] != '#' || !whole[1..5].Equals("name", StringComparison.OrdinalIgnoreCase)) return false;
        var at = 5;
        while (at < whole.Length && char.IsWhiteSpace(whole[at])) at++;
        return at < whole.Length && whole[at] == '=';
    }

    static (List<GoogleSqlStatement> Statements, bool Unbalanced) SplitStatements(string sql, List<ScanToken> tokens, int sourceStartLine)
    {
        var statements = new List<GoogleSqlStatement>();
        var blocks = new Stack<BlockKind>();
        var parenDepth = 0;
        var unbalanced = false;
        var atStatementStart = true;
        var stmtStartIndex = -1;
        var stmtFirstTokenIndex = -1;
        var stmtHasLeadingOpen = false;
        var stmtIsCreateProcedure = false;

        for (var t = 0; t < tokens.Count; t++)
        {
            var token = tokens[t];
            if (stmtStartIndex < 0 && blocks.Count == 0 && parenDepth == 0 && token.Kind == ScanKind.Semicolon)
            {
                atStatementStart = true;
                continue;
            }
            var afterDot = t > 0 && tokens[t - 1].Kind == ScanKind.Dot;
            if (stmtStartIndex < 0)
            {
                stmtStartIndex = t;
                stmtFirstTokenIndex = -1;
                stmtHasLeadingOpen = false;
                stmtIsCreateProcedure = false;
            }
            switch (token.Kind)
            {
                case ScanKind.Open:
                    if (blocks.Count == 0 && parenDepth == 0 && stmtFirstTokenIndex < 0) stmtHasLeadingOpen = true;
                    parenDepth++;
                    if (stmtFirstTokenIndex >= 0) atStatementStart = false;
                    break;
                case ScanKind.Close:
                    if (parenDepth == 0) unbalanced = true;
                    else parenDepth--;
                    atStatementStart = false;
                    break;
                case ScanKind.Semicolon:
                    if (parenDepth > 0) unbalanced = true;
                    else if (blocks.Count == 0)
                    {
                        AddStatement(token.End, token.Line);
                        atStatementStart = true;
                    }
                    else
                    {
                        if (blocks.Peek() == BlockKind.CaseExpr) unbalanced = true;
                        atStatementStart = true;
                    }
                    break;
                case ScanKind.Word:
                    if (stmtFirstTokenIndex < 0 && blocks.Count == 0)
                    {
                        // Top-level label (my_label: LOOP ... END LOOP;): keep statement start at the label, advance to keyword.
                        if (parenDepth == 0 && t + 1 < tokens.Count && tokens[t + 1].Kind == ScanKind.Colon)
                        {
                            t++;
                            break;
                        }
                        stmtFirstTokenIndex = t;
                    }
                    else if (blocks.Count > 0 && parenDepth == 0 && atStatementStart && t + 1 < tokens.Count && tokens[t + 1].Kind == ScanKind.Colon)
                    {
                        // Label on an inner statement inside a procedural block.
                        t++;
                        break;
                    }
                    if (parenDepth > 0 || afterDot)
                    {
                        atStatementStart = false;
                        break;
                    }
                    if (blocks.Count == 0 && IsWord(sql, token, "PROCEDURE") && IsCreateProcedureHeader(sql, tokens, stmtFirstTokenIndex, t))
                        stmtIsCreateProcedure = true;
                    if (IsWord(sql, token, "BEGIN"))
                    {
                        var isTransaction = t + 1 < tokens.Count && tokens[t + 1].Kind == ScanKind.Word && IsWord(sql, tokens[t + 1], "TRANSACTION");
                        if (!isTransaction && (atStatementStart || stmtIsCreateProcedure && blocks.Count == 0))
                        {
                            blocks.Push(BlockKind.Begin);
                            atStatementStart = true;
                        }
                        else atStatementStart = false;
                    }
                    else if (atStatementStart && IsWord(sql, token, "IF")) { blocks.Push(BlockKind.If); atStatementStart = false; }
                    else if (atStatementStart && IsWord(sql, token, "LOOP")) { blocks.Push(BlockKind.Loop); atStatementStart = true; }
                    else if (atStatementStart && IsWord(sql, token, "WHILE")) { blocks.Push(BlockKind.While); atStatementStart = false; }
                    else if (atStatementStart && IsWord(sql, token, "REPEAT")) { blocks.Push(BlockKind.Repeat); atStatementStart = true; }
                    else if (atStatementStart && IsWord(sql, token, "FOR")) { blocks.Push(BlockKind.For); atStatementStart = false; }
                    else if (IsWord(sql, token, "CASE"))
                    {
                        blocks.Push(atStatementStart ? BlockKind.CaseStmt : BlockKind.CaseExpr);
                        atStatementStart = false;
                    }
                    else if (IsWord(sql, token, "THEN"))
                    {
                        atStatementStart = blocks.TryPeek(out var top) && top is BlockKind.If or BlockKind.CaseStmt or BlockKind.Begin;
                    }
                    else if (IsWord(sql, token, "ELSE"))
                    {
                        atStatementStart = blocks.TryPeek(out var top) && top is BlockKind.If or BlockKind.CaseStmt;
                    }
                    else if (IsWord(sql, token, "DO"))
                    {
                        atStatementStart = blocks.TryPeek(out var top) && top is BlockKind.While or BlockKind.For;
                    }
                    else if (IsWord(sql, token, "END"))
                    {
                        // A CASE expression always closes with bare END, even when followed by a non-reserved column alias (e.g. "END loop").
                        if (blocks.TryPeek(out var top) && top == BlockKind.CaseExpr)
                        {
                            blocks.Pop();
                        }
                        else if (t + 1 < tokens.Count && tokens[t + 1].Kind == ScanKind.Word && EndBlock(sql, tokens[t + 1]) is { } expected)
                        {
                            if (blocks.TryPeek(out top) && top == expected) blocks.Pop();
                            else unbalanced = true;
                            t++;
                        }
                        else if (blocks.TryPeek(out top) && top == BlockKind.Begin) blocks.Pop();
                        else unbalanced = true;
                        atStatementStart = false;
                    }
                    else atStatementStart = false;
                    break;
                default:
                    if (stmtFirstTokenIndex < 0 && blocks.Count == 0) stmtFirstTokenIndex = t;
                    atStatementStart = false;
                    break;
            }
        }

        if (parenDepth != 0 || blocks.Count != 0) unbalanced = true;
        if (stmtStartIndex >= 0)
        {
            var last = tokens[^1];
            AddStatement(last.End, last.Line + LineBreaks(sql.AsSpan(last.Start, last.End - last.Start)));
        }
        return (statements, unbalanced);

        void AddStatement(int endOffset, int endLine)
        {
            var start = tokens[stmtStartIndex];
            var (cls, kind) = ClassifyTopLevel(sql, tokens, stmtFirstTokenIndex, stmtHasLeadingOpen);
            statements.Add(new(start.Start, endOffset, start.Line, start.Column, endLine, sourceStartLine + start.Line - 1, cls, kind));
            stmtStartIndex = -1;
            stmtFirstTokenIndex = -1;
            stmtHasLeadingOpen = false;
            stmtIsCreateProcedure = false;
        }
    }

    static bool IsCreateProcedureHeader(string sql, List<ScanToken> tokens, int createIndex, int procedureIndex)
    {
        if (createIndex < 0 || procedureIndex <= createIndex || !IsWord(sql, tokens[createIndex], "CREATE")) return false;
        for (var i = createIndex + 1; i < procedureIndex; i++)
        {
            var token = tokens[i];
            if (token.Kind != ScanKind.Word || !(IsWord(sql, token, "OR") || IsWord(sql, token, "REPLACE") || IsWord(sql, token, "TEMP") || IsWord(sql, token, "TEMPORARY")))
                return false;
        }
        return true;
    }

    static BlockKind? EndBlock(string sql, ScanToken next) =>
        IsWord(sql, next, "IF") ? BlockKind.If
        : IsWord(sql, next, "LOOP") ? BlockKind.Loop
        : IsWord(sql, next, "WHILE") ? BlockKind.While
        : IsWord(sql, next, "REPEAT") ? BlockKind.Repeat
        : IsWord(sql, next, "FOR") ? BlockKind.For
        : IsWord(sql, next, "CASE") ? BlockKind.CaseStmt
        : null;

    static (StatementClass Class, string Kind) ClassifyTopLevel(string sql, List<ScanToken> tokens, int firstIndex, bool leadingOpen)
    {
        if (firstIndex < 0 || tokens[firstIndex].Kind != ScanKind.Word) return (StatementClass.Unknown, "statement");
        var first = tokens[firstIndex];
        if (leadingOpen)
            return IsWord(sql, first, "SELECT") || IsWord(sql, first, "WITH") || IsWord(sql, first, "FROM")
                ? (StatementClass.One, "SELECT") : (StatementClass.Unknown, "statement");
        if (IsWord(sql, first, "SELECT") || IsWord(sql, first, "WITH") || IsWord(sql, first, "FROM")) return (StatementClass.One, "SELECT");
        if (IsWord(sql, first, "BEGIN"))
            return firstIndex + 1 < tokens.Count && tokens[firstIndex + 1].Kind == ScanKind.Word && IsWord(sql, tokens[firstIndex + 1], "TRANSACTION")
                ? (StatementClass.None, "BEGIN TRANSACTION") : (StatementClass.Unknown, "BEGIN … END");
        if (IsWord(sql, first, "IF")) return (StatementClass.Unknown, "IF");
        if (IsWord(sql, first, "LOOP")) return (StatementClass.Unknown, "LOOP");
        if (IsWord(sql, first, "WHILE")) return (StatementClass.Unknown, "WHILE");
        if (IsWord(sql, first, "REPEAT")) return (StatementClass.Unknown, "REPEAT");
        if (IsWord(sql, first, "FOR")) return (StatementClass.Unknown, "FOR");
        if (IsWord(sql, first, "CASE")) return (StatementClass.Unknown, "CASE");
        if (IsWord(sql, first, "CALL")) return (StatementClass.Unknown, "CALL");
        if (IsWord(sql, first, "EXECUTE")) return (StatementClass.Unknown, "EXECUTE IMMEDIATE");
        if (IsWord(sql, first, "INSERT")) return (StatementClass.None, "INSERT");
        if (IsWord(sql, first, "UPDATE")) return (StatementClass.None, "UPDATE");
        if (IsWord(sql, first, "DELETE")) return (StatementClass.None, "DELETE");
        if (IsWord(sql, first, "MERGE")) return (StatementClass.None, "MERGE");
        if (IsWord(sql, first, "CREATE")) return (StatementClass.None, "CREATE");
        if (IsWord(sql, first, "DECLARE") || IsWord(sql, first, "SET") || IsWord(sql, first, "ALTER") || IsWord(sql, first, "DROP")
            || IsWord(sql, first, "UNDROP") || IsWord(sql, first, "TRUNCATE") || IsWord(sql, first, "EXPORT") || IsWord(sql, first, "LOAD")
            || IsWord(sql, first, "ASSERT") || IsWord(sql, first, "RAISE") || IsWord(sql, first, "GRANT") || IsWord(sql, first, "REVOKE")
            || IsWord(sql, first, "COMMIT") || IsWord(sql, first, "ROLLBACK"))
            return (StatementClass.None, "statement");
        return (StatementClass.Unknown, "statement");
    }

    static bool IsWord(string sql, ScanToken token, string word) =>
        token.End - token.Start == word.Length && string.Compare(sql, token.Start, word, 0, word.Length, StringComparison.OrdinalIgnoreCase) == 0;

    static void AdvanceChar(string sql, ref int i, ref int line, ref int col)
    {
        var c = sql[i];
        if (c == '\r')
        {
            line++; col = 1;
            i += i + 1 < sql.Length && sql[i + 1] == '\n' ? 2 : 1;
        }
        else if (c == '\n') { line++; col = 1; i++; }
        else { i++; col++; }
    }

    static bool AdvanceQuoted(string sql, ref int i, ref int line, ref int col, char quote, bool triple)
    {
        var n = sql.Length;
        var step = triple ? 3 : 1;
        i += step; col += step;
        while (i < n)
        {
            var c = sql[i];
            if (c == '\\')
            {
                i++; col++;
                if (i >= n) return false;
                AdvanceChar(sql, ref i, ref line, ref col);
                continue;
            }
            if (c == quote)
            {
                if (!triple) { i++; col++; return true; }
                if (i + 2 < n && sql[i + 1] == quote && sql[i + 2] == quote) { i += 3; col += 3; return true; }
            }
            if (!triple && c is '\r' or '\n') return false;
            AdvanceChar(sql, ref i, ref line, ref col);
        }
        return false;
    }

    static int LineBreaks(ReadOnlySpan<char> text)
    {
        var count = 0;
        for (var i = 0; i < text.Length; i++)
            if (text[i] == '\n' || text[i] == '\r' && (i + 1 == text.Length || text[i + 1] != '\n')) count++;
        return count;
    }

    internal const int MaxSafetyScriptCharacters = 1_000_000;

    /// <summary>
    /// Dedicated Read-Only Lock inspector for BigQuery single/multi-statement scripts (QOL-02): allows <c>SELECT</c>,
    /// <c>WITH ... SELECT</c>, GoogleSQL <c>FROM ... |&gt;</c> pipe queries, parenthesized queries, multi-<c>SELECT</c>
    /// scripts, and optional <c>DECLARE</c> prefixes when <paramref name="allowDeclare"/> is true. Fails closed on
    /// unclosed strings/comments, unbalanced brackets/parens, <c>#legacySQL</c>, and any mutating/control statement.
    /// Paired with server-side <c>dryRun: true</c> and child-job auditing in <see cref="SqlService"/>.
    /// </summary>
    internal static BigQueryReadOnlyInspection InspectReadOnlyScript(string sql, bool allowDeclare = false)
    {
        if (string.IsNullOrWhiteSpace(sql))
            return new(false, false, 1, "Enter a query before running.");
        if (sql.Length > MaxSafetyScriptCharacters)
            return new(false, false, 1, $"Query exceeds the {MaxSafetyScriptCharacters:N0}-character Read-Only inspection limit.");
        if (BigQueryErrors.IsLegacySql(sql))
            return new(false, false, 1, "Legacy SQL (#legacySQL) is not allowed in Read-Only mode.");
        if (!TryTokenizeStrict(sql, out var tokens, out var errLine, out var errMsg))
            return new(false, false, errLine, errMsg);
        if (tokens.Count == 0)
            return new(false, false, 1, "Enter a query before running.");

        var statements = SplitStrictTopLevelStatements(tokens);
        if (statements.Count == 0)
            return new(false, false, 1, "Enter a query before running.");

        var hasDeclare = false;
        foreach (var stmt in statements)
        {
            if (stmt.Count == 0) continue;
            if (!IsAllowedReadOnlyBigQueryStatement(sql, stmt, allowDeclare, ref hasDeclare, out var line, out var reason))
                return new(false, hasDeclare, line, reason);
            if (BlockedReadOnlyPipe(sql, stmt) is { } blocked)
                return new(false, hasDeclare, LineOf(sql, stmt[blocked].Start), BlockedPipeMessage);
        }

        return new(true, hasDeclare, 0, "");
    }

    /// <summary>
    /// Classifies every statement (including statements inside BigQuery procedural <c>SCRIPT</c> blocks) into
    /// QOL-02 safety categories using <see cref="TryTokenizeStrict"/>. Fails closed to <c>unparsed</c> on syntax
    /// errors, unbalanced delimiters, <c>#legacySQL</c>, oversize input, or unrecognized statements.
    /// </summary>
    internal static ClassifySafetyResult ClassifySafety(string sql, int baseLine = 1, bool allowDeclareInReadOnly = false)
    {
        if (string.IsNullOrWhiteSpace(sql))
            return new("bigquery", [], HasSyntaxErrors: false, ReadOnlySafe: true);

        if (sql.Length > MaxSafetyScriptCharacters)
        {
            return StatementSafetyClassifier.FinalizeSafetyResult("bigquery", [
                new("unparsed", "Script", baseLine, 1, baseLine, 1, 1, TempOnly: false, ReadOnlyAllowed: false,
                    Summary: $"Script exceeds the {MaxSafetyScriptCharacters:N0}-character safety analysis limit.",
                    ReadOnlyReason: $"Script exceeds the {MaxSafetyScriptCharacters:N0}-character safety analysis limit.")
            ], hasSyntaxErrors: true);
        }

        if (BigQueryErrors.IsLegacySql(sql))
        {
            return StatementSafetyClassifier.FinalizeSafetyResult("bigquery", [
                new("unparsed", "#legacySQL", baseLine, 1, baseLine, 1, 1, TempOnly: false, ReadOnlyAllowed: false,
                    Summary: "Legacy SQL (#legacySQL) cannot be statically verified and requires confirmation.",
                    ReadOnlyReason: "Legacy SQL (#legacySQL) is not allowed in Read-Only mode.")
            ], hasSyntaxErrors: false);
        }

        if (!TryTokenizeStrict(sql, out var tokens, out var errLine, out var errMsg))
        {
            var line = baseLine + Math.Max(0, errLine - 1);
            return StatementSafetyClassifier.FinalizeSafetyResult("bigquery", [
                new("unparsed", "Syntax Error", line, 1, line, 1, 1, TempOnly: false, ReadOnlyAllowed: false,
                    Summary: errMsg,
                    ReadOnlyReason: errMsg)
            ], hasSyntaxErrors: true);
        }

        if (tokens.Count == 0)
            return new("bigquery", [], HasSyntaxErrors: false, ReadOnlySafe: true);

        var results = new List<ClassifiedStatement>();
        var hasSyntaxErrors = false;
        var index = 0;
        ClassifyScriptRange(sql, tokens, ref index, stopWords: null, baseLine, allowDeclareInReadOnly, results, ref hasSyntaxErrors);

        return StatementSafetyClassifier.FinalizeSafetyResult("bigquery", results, hasSyntaxErrors);
    }

    static List<List<StrictToken>> SplitStrictTopLevelStatements(List<StrictToken> tokens)
    {
        var statements = new List<List<StrictToken>>();
        var current = new List<StrictToken>();
        foreach (var tok in tokens)
        {
            if (tok.Kind == StrictKind.Semicolon && tok.Depth == 0)
            {
                if (current.Count > 0)
                {
                    statements.Add(current);
                    current = [];
                }
                continue;
            }
            current.Add(tok);
        }
        if (current.Count > 0) statements.Add(current);
        return statements;
    }

    const string BlockedPipeMessage = "Only read-only pipe operators are allowed in Read-Only mode.";

    static bool IsAllowedReadOnlyBigQueryStatement(
        string sql,
        List<StrictToken> stmt,
        bool allowDeclare,
        ref bool hasDeclare,
        out int failLine,
        out string reason)
    {
        failLine = LineOf(sql, stmt[0].Start);
        reason = "Statement is not allowed in Read-Only mode.";

        // Unwrap matching outer parentheses (e.g. (SELECT 1) ORDER BY 1).
        var startIdx = 0;
        while (startIdx < stmt.Count && stmt[startIdx].Kind == StrictKind.OpenParen)
            startIdx++;
        if (startIdx >= stmt.Count)
        {
            reason = "Empty parenthesized expression is not allowed in Read-Only mode.";
            return false;
        }

        var first = stmt[startIdx];
        if (first.Kind != StrictKind.Word)
        {
            reason = "Only SELECT queries are allowed in Read-Only mode.";
            return false;
        }

        if (IsStrict(sql, first, "SELECT") || IsStrict(sql, first, "FROM"))
            return true;

        if (IsStrict(sql, first, "WITH"))
        {
            var hasIdent = startIdx + 1 < stmt.Count
                && stmt[startIdx + 1].Kind is StrictKind.Word or StrictKind.QuotedIdentifier;
            if (!hasIdent)
            {
                failLine = LineOf(sql, first.Start);
                reason = "Could not verify WITH query target in Read-Only mode.";
                return false;
            }
            var (verb, _) = ResolveWithMainStrict(sql, stmt, startIdx);
            if (verb is "SELECT" or "FROM")
                return true;
            failLine = LineOf(sql, first.Start);
            reason = string.IsNullOrEmpty(verb)
                ? "Could not verify WITH query target in Read-Only mode."
                : $"WITH ... {verb} is not allowed in Read-Only mode.";
            return false;
        }

        if (IsStrict(sql, first, "DECLARE") && startIdx == 0)
        {
            if (!allowDeclare)
            {
                reason = "DECLARE is blocked in strict Read-Only mode (enable \"Allow local DECLARE variables in Read-Only mode\" to permit it).";
                return false;
            }
            if (!ValidateDeclareStatement(sql, stmt, out failLine, out reason))
                return false;
            hasDeclare = true;
            return true;
        }

        var keyword = sql.Substring(first.Start, first.Length).ToUpperInvariant();
        if (keyword == "EXECUTE" && startIdx + 1 < stmt.Count && IsStrict(sql, stmt[startIdx + 1], "IMMEDIATE"))
            keyword = "EXECUTE IMMEDIATE";
        else if (keyword == "BEGIN" && startIdx + 1 < stmt.Count && IsStrict(sql, stmt[startIdx + 1], "TRANSACTION"))
            keyword = "BEGIN TRANSACTION";

        reason = $"{keyword} is not allowed in Read-Only mode.";
        return false;
    }

    static readonly HashSet<string> BigQueryBlockEndWords = new(StringComparer.OrdinalIgnoreCase)
    {
        "END", "ELSE", "ELSEIF", "WHEN", "UNTIL", "EXCEPTION"
    };

    static void ClassifyScriptRange(
        string sql,
        List<StrictToken> tokens,
        ref int index,
        HashSet<string>? stopWords,
        int baseLine,
        bool allowDeclareInReadOnly,
        List<ClassifiedStatement> results,
        ref bool hasSyntaxErrors)
    {
        while (index < tokens.Count)
        {
            // Skip stray semicolons.
            while (index < tokens.Count && tokens[index].Kind == StrictKind.Semicolon)
                index++;
            if (index >= tokens.Count) break;

            // Skip BigQuery block labels (`lbl: BEGIN ... END lbl;`, `outer: LOOP ... END LOOP outer;`).
            string? blockLabel = null;
            while (index + 1 < tokens.Count
                && tokens[index].Kind == StrictKind.Word
                && tokens[index].Depth == 0
                && IsStrictChar(sql, tokens[index + 1], ':')
                && !(index + 2 < tokens.Count && IsStrictChar(sql, tokens[index + 2], ':')))
            {
                blockLabel = sql.Substring(tokens[index].Start, tokens[index].Length);
                index += 2;
            }
            if (index >= tokens.Count) break;

            var first = tokens[index];
            if (stopWords is not null && first.Kind == StrictKind.Word && first.Depth == 0)
            {
                var word = sql.Substring(first.Start, first.Length);
                if (stopWords.Contains(word))
                    return;
            }

            if (first.Kind == StrictKind.Word && first.Depth == 0)
            {
                // BEGIN TRANSACTION vs BEGIN ... END block.
                if (IsStrict(sql, first, "BEGIN"))
                {
                    if (index + 1 < tokens.Count && IsStrict(sql, tokens[index + 1], "TRANSACTION"))
                    {
                        var txStmt = ReadAtomicStatement(tokens, ref index);
                        results.Add(ClassifyAtomicBigQueryStatement(sql, txStmt, baseLine, allowDeclareInReadOnly, ref hasSyntaxErrors));
                        continue;
                    }
                    ClassifyBeginBlock(sql, tokens, ref index, blockLabel, baseLine, allowDeclareInReadOnly, results, ref hasSyntaxErrors);
                    continue;
                }

                if (IsStrict(sql, first, "IF"))
                {
                    ClassifyIfBlock(sql, tokens, ref index, baseLine, allowDeclareInReadOnly, results, ref hasSyntaxErrors);
                    continue;
                }

                if (IsStrict(sql, first, "LOOP"))
                {
                    ClassifyLoopBlock(sql, tokens, ref index, "LOOP", "LOOP", blockLabel, baseLine, allowDeclareInReadOnly, results, ref hasSyntaxErrors);
                    continue;
                }

                if (IsStrict(sql, first, "WHILE"))
                {
                    ClassifyWhileOrForBlock(sql, tokens, ref index, "WHILE", "WHILE", blockLabel, baseLine, allowDeclareInReadOnly, results, ref hasSyntaxErrors);
                    continue;
                }

                if (IsStrict(sql, first, "FOR"))
                {
                    ClassifyWhileOrForBlock(sql, tokens, ref index, "FOR", "FOR", blockLabel, baseLine, allowDeclareInReadOnly, results, ref hasSyntaxErrors);
                    continue;
                }

                if (IsStrict(sql, first, "REPEAT"))
                {
                    ClassifyRepeatBlock(sql, tokens, ref index, blockLabel, baseLine, allowDeclareInReadOnly, results, ref hasSyntaxErrors);
                    continue;
                }

                if (IsStrict(sql, first, "CASE"))
                {
                    ClassifyCaseBlock(sql, tokens, ref index, baseLine, allowDeclareInReadOnly, results, ref hasSyntaxErrors);
                    continue;
                }
            }

            var stmtTokens = ReadAtomicStatement(tokens, ref index);
            if (stmtTokens.Count > 0)
                results.Add(ClassifyAtomicBigQueryStatement(sql, stmtTokens, baseLine, allowDeclareInReadOnly, ref hasSyntaxErrors));
        }
    }

    static List<StrictToken> ReadAtomicStatement(List<StrictToken> tokens, ref int index)
    {
        var stmt = new List<StrictToken>();
        while (index < tokens.Count)
        {
            var tok = tokens[index];
            index++;
            if (tok.Kind == StrictKind.Semicolon && tok.Depth == 0)
                break;
            stmt.Add(tok);
        }
        return stmt;
    }

    static void AddControlFlowEntry(string sql, StrictToken token, string kind, int baseLine, List<ClassifiedStatement> results)
    {
        var (startLine, startCol) = PositionOf(sql, token.Start, baseLine);
        var (endLine, endCol) = PositionOf(sql, token.Start + token.Length, baseLine);
        results.Add(new ClassifiedStatement(
            "otherWrite", kind, startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
            Summary: $"{kind} script control flow block",
            ReadOnlyReason: $"{kind} script block is not allowed in Read-Only mode."));
    }

    static void AddUnclosedBlockError(string sql, StrictToken token, string kind, int baseLine, List<ClassifiedStatement> results, ref bool hasSyntaxErrors)
    {
        hasSyntaxErrors = true;
        var (startLine, startCol) = PositionOf(sql, token.Start, baseLine);
        results.Add(new ClassifiedStatement(
            "unparsed", "Syntax Error", startLine, startCol, startLine, startCol, 1, TempOnly: false, ReadOnlyAllowed: false,
            Summary: $"Unclosed {kind} block (missing END).",
            ReadOnlyReason: $"Unclosed {kind} block (missing END)."));
    }

    static void ConsumeOptionalBlockEndLabel(string sql, List<StrictToken> tokens, ref int index, string? blockLabel)
    {
        if (blockLabel is null || index >= tokens.Count) return;
        var tok = tokens[index];
        if (tok.Kind == StrictKind.Word && tok.Depth == 0 && IsStrict(sql, tok, blockLabel))
            index++;
    }

    static void ClassifyBeginBlock(string sql, List<StrictToken> tokens, ref int index, string? blockLabel, int baseLine, bool allowDeclare, List<ClassifiedStatement> results, ref bool hasSyntaxErrors)
    {
        var startTok = tokens[index];
        AddControlFlowEntry(sql, startTok, "BEGIN ... END", baseLine, results);
        index++; // consume BEGIN
        var stops = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "EXCEPTION", "END" };
        ClassifyScriptRange(sql, tokens, ref index, stops, baseLine, allowDeclare, results, ref hasSyntaxErrors);

        if (index < tokens.Count && IsStrict(sql, tokens[index], "EXCEPTION"))
        {
            // Skip EXCEPTION WHEN ERROR THEN
            index++;
            while (index < tokens.Count && !(tokens[index].Kind == StrictKind.Word && tokens[index].Depth == 0 && IsStrict(sql, tokens[index], "THEN")))
                index++;
            if (index < tokens.Count) index++; // consume THEN
            var endStop = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "END" };
            ClassifyScriptRange(sql, tokens, ref index, endStop, baseLine, allowDeclare, results, ref hasSyntaxErrors);
        }

        if (index < tokens.Count && IsStrict(sql, tokens[index], "END"))
        {
            index++; // consume END
            ConsumeOptionalBlockEndLabel(sql, tokens, ref index, blockLabel);
            if (index < tokens.Count && tokens[index].Kind == StrictKind.Semicolon) index++;
            return;
        }
        AddUnclosedBlockError(sql, startTok, "BEGIN", baseLine, results, ref hasSyntaxErrors);
    }

    static void ClassifyIfBlock(string sql, List<StrictToken> tokens, ref int index, int baseLine, bool allowDeclare, List<ClassifiedStatement> results, ref bool hasSyntaxErrors)
    {
        var startTok = tokens[index];
        AddControlFlowEntry(sql, startTok, "IF", baseLine, results);
        index++; // consume IF
        while (index < tokens.Count && !(tokens[index].Kind == StrictKind.Word && tokens[index].Depth == 0 && IsStrict(sql, tokens[index], "THEN")))
            index++;
        if (index >= tokens.Count) { AddUnclosedBlockError(sql, startTok, "IF", baseLine, results, ref hasSyntaxErrors); return; }
        index++; // consume THEN

        var stops = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "ELSEIF", "ELSE", "END" };
        while (true)
        {
            ClassifyScriptRange(sql, tokens, ref index, stops, baseLine, allowDeclare, results, ref hasSyntaxErrors);
            if (index >= tokens.Count) { AddUnclosedBlockError(sql, startTok, "IF", baseLine, results, ref hasSyntaxErrors); return; }
            if (IsStrict(sql, tokens[index], "ELSEIF"))
            {
                index++;
                while (index < tokens.Count && !(tokens[index].Kind == StrictKind.Word && tokens[index].Depth == 0 && IsStrict(sql, tokens[index], "THEN")))
                    index++;
                if (index >= tokens.Count) { AddUnclosedBlockError(sql, startTok, "IF", baseLine, results, ref hasSyntaxErrors); return; }
                index++;
                continue;
            }
            if (IsStrict(sql, tokens[index], "ELSE"))
            {
                index++;
                continue;
            }
            if (IsStrict(sql, tokens[index], "END"))
            {
                index++; // consume END
                if (index < tokens.Count && IsStrict(sql, tokens[index], "IF")) index++;
                if (index < tokens.Count && tokens[index].Kind == StrictKind.Semicolon) index++;
                return;
            }
            AddUnclosedBlockError(sql, startTok, "IF", baseLine, results, ref hasSyntaxErrors);
            return;
        }
    }

    static void ClassifyLoopBlock(string sql, List<StrictToken> tokens, ref int index, string kind, string endWord, string? blockLabel, int baseLine, bool allowDeclare, List<ClassifiedStatement> results, ref bool hasSyntaxErrors)
    {
        var startTok = tokens[index];
        AddControlFlowEntry(sql, startTok, kind, baseLine, results);
        index++;
        var stops = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "END" };
        ClassifyScriptRange(sql, tokens, ref index, stops, baseLine, allowDeclare, results, ref hasSyntaxErrors);
        if (index < tokens.Count && IsStrict(sql, tokens[index], "END"))
        {
            index++;
            if (index < tokens.Count && IsStrict(sql, tokens[index], endWord)) index++;
            ConsumeOptionalBlockEndLabel(sql, tokens, ref index, blockLabel);
            if (index < tokens.Count && tokens[index].Kind == StrictKind.Semicolon) index++;
            return;
        }
        AddUnclosedBlockError(sql, startTok, kind, baseLine, results, ref hasSyntaxErrors);
    }

    static void ClassifyWhileOrForBlock(string sql, List<StrictToken> tokens, ref int index, string kind, string endWord, string? blockLabel, int baseLine, bool allowDeclare, List<ClassifiedStatement> results, ref bool hasSyntaxErrors)
    {
        var startTok = tokens[index];
        AddControlFlowEntry(sql, startTok, kind, baseLine, results);
        index++;
        while (index < tokens.Count && !(tokens[index].Kind == StrictKind.Word && tokens[index].Depth == 0 && IsStrict(sql, tokens[index], "DO")))
            index++;
        if (index >= tokens.Count) { AddUnclosedBlockError(sql, startTok, kind, baseLine, results, ref hasSyntaxErrors); return; }
        index++; // consume DO
        var stops = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "END" };
        ClassifyScriptRange(sql, tokens, ref index, stops, baseLine, allowDeclare, results, ref hasSyntaxErrors);
        if (index < tokens.Count && IsStrict(sql, tokens[index], "END"))
        {
            index++;
            if (index < tokens.Count && IsStrict(sql, tokens[index], endWord)) index++;
            ConsumeOptionalBlockEndLabel(sql, tokens, ref index, blockLabel);
            if (index < tokens.Count && tokens[index].Kind == StrictKind.Semicolon) index++;
            return;
        }
        AddUnclosedBlockError(sql, startTok, kind, baseLine, results, ref hasSyntaxErrors);
    }

    static void ClassifyRepeatBlock(string sql, List<StrictToken> tokens, ref int index, string? blockLabel, int baseLine, bool allowDeclare, List<ClassifiedStatement> results, ref bool hasSyntaxErrors)
    {
        var startTok = tokens[index];
        AddControlFlowEntry(sql, startTok, "REPEAT", baseLine, results);
        index++;
        var stops = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "UNTIL", "END" };
        ClassifyScriptRange(sql, tokens, ref index, stops, baseLine, allowDeclare, results, ref hasSyntaxErrors);
        if (index < tokens.Count && IsStrict(sql, tokens[index], "UNTIL"))
        {
            index++;
            while (index < tokens.Count && !(tokens[index].Kind == StrictKind.Word && tokens[index].Depth == 0 && IsStrict(sql, tokens[index], "END")))
                index++;
        }
        if (index < tokens.Count && IsStrict(sql, tokens[index], "END"))
        {
            index++;
            if (index < tokens.Count && IsStrict(sql, tokens[index], "REPEAT")) index++;
            ConsumeOptionalBlockEndLabel(sql, tokens, ref index, blockLabel);
            if (index < tokens.Count && tokens[index].Kind == StrictKind.Semicolon) index++;
            return;
        }
        AddUnclosedBlockError(sql, startTok, "REPEAT", baseLine, results, ref hasSyntaxErrors);
    }

    static void ClassifyCaseBlock(string sql, List<StrictToken> tokens, ref int index, int baseLine, bool allowDeclare, List<ClassifiedStatement> results, ref bool hasSyntaxErrors)
    {
        var startTok = tokens[index];
        AddControlFlowEntry(sql, startTok, "CASE", baseLine, results);
        index++;
        while (index < tokens.Count && !(tokens[index].Kind == StrictKind.Word && tokens[index].Depth == 0 && (IsStrict(sql, tokens[index], "WHEN") || IsStrict(sql, tokens[index], "ELSE") || IsStrict(sql, tokens[index], "END"))))
            index++;
        var stops = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "WHEN", "ELSE", "END" };
        while (index < tokens.Count)
        {
            if (IsStrict(sql, tokens[index], "WHEN"))
            {
                index++;
                while (index < tokens.Count && !(tokens[index].Kind == StrictKind.Word && tokens[index].Depth == 0 && IsStrict(sql, tokens[index], "THEN")))
                    index++;
                if (index >= tokens.Count) { AddUnclosedBlockError(sql, startTok, "CASE", baseLine, results, ref hasSyntaxErrors); return; }
                index++;
                ClassifyScriptRange(sql, tokens, ref index, stops, baseLine, allowDeclare, results, ref hasSyntaxErrors);
                continue;
            }
            if (IsStrict(sql, tokens[index], "ELSE"))
            {
                index++;
                ClassifyScriptRange(sql, tokens, ref index, stops, baseLine, allowDeclare, results, ref hasSyntaxErrors);
                continue;
            }
            if (IsStrict(sql, tokens[index], "END"))
            {
                index++;
                if (index < tokens.Count && IsStrict(sql, tokens[index], "CASE")) index++;
                if (index < tokens.Count && tokens[index].Kind == StrictKind.Semicolon) index++;
                return;
            }
            break;
        }
        AddUnclosedBlockError(sql, startTok, "CASE", baseLine, results, ref hasSyntaxErrors);
    }

    static ClassifiedStatement ClassifyAtomicBigQueryStatement(
        string sql,
        List<StrictToken> stmt,
        int baseLine,
        bool allowDeclareInReadOnly,
        ref bool hasSyntaxErrors)
    {
        var firstTok = stmt[0];
        var lastTok = stmt[^1];
        var (startLine, startCol) = PositionOf(sql, firstTok.Start, baseLine);
        var (endLine, endCol) = PositionOf(sql, lastTok.Start + lastTok.Length, baseLine);

        var idx = 0;
        while (idx < stmt.Count && stmt[idx].Kind == StrictKind.OpenParen) idx++;
        if (idx >= stmt.Count || stmt[idx].Kind != StrictKind.Word)
        {
            hasSyntaxErrors = true;
            return new("unparsed", "Unrecognized", startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
                Summary: "Unrecognized statement requires confirmation.",
                ReadOnlyReason: "Unrecognized statement is not allowed in Read-Only mode.");
        }

        var wordTok = stmt[idx];
        var word = sql.Substring(wordTok.Start, wordTok.Length).ToUpperInvariant();

        if (word is "SELECT" or "FROM" or "WITH" or "DECLARE" && BlockedReadOnlyPipe(sql, stmt) is not null)
            return new("otherWrite", word, startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
                Summary: "Unverified pipe operator", ReadOnlyReason: BlockedPipeMessage);

        if (word is "SELECT" or "FROM")
        {
            return new("readOnly", word, startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: true,
                Summary: word == "FROM" ? "FROM pipe query" : "SELECT query");
        }

        if (word == "WITH")
        {
            var (verb, verbIdx) = ResolveWithMainStrict(sql, stmt, idx);
            if (verb is "SELECT" or "FROM" or "(")
                return new("readOnly", "WITH ... SELECT", startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: true,
                    Summary: "CTE SELECT query");
            if (verb is "INSERT" or "UPDATE" or "DELETE" or "MERGE")
            {
                // Classify starting from the resolved DML verb.
                var tail = stmt.GetRange(verbIdx, stmt.Count - verbIdx);
                var inner = ClassifyAtomicBigQueryStatement(sql, tail, baseLine, allowDeclareInReadOnly, ref hasSyntaxErrors);
                return inner with { StartLine = startLine, StartColumn = startCol, EndLine = endLine, EndColumn = endCol, Kind = $"WITH ... {inner.Kind}" };
            }
            hasSyntaxErrors = true;
            return new("unparsed", "WITH", startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
                Summary: "Unclassified WITH statement requires confirmation.",
                ReadOnlyReason: "Could not verify WITH statement in Read-Only mode.");
        }

        if (word == "DECLARE")
        {
            return new("otherWrite", "DECLARE", startLine, startCol, endLine, endCol, 1, TempOnly: true, ReadOnlyAllowed: allowDeclareInReadOnly,
                Summary: "DECLARE script variable",
                ReadOnlyReason: allowDeclareInReadOnly ? null : "DECLARE requires enabling variable support or unlocking writes.");
        }

        if (word == "SET")
        {
            return new("otherWrite", "SET", startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
                Summary: "SET session/script variable",
                ReadOnlyReason: "SET is not allowed in Read-Only mode.");
        }

        if (word == "INSERT")
        {
            var targetIdx = idx + 1 < stmt.Count && IsStrict(sql, stmt[idx + 1], "INTO") ? idx + 2 : idx + 1;
            var target = ExtractBigQueryTarget(sql, stmt, targetIdx, out var isTemp);
            return new("dmlScoped", "INSERT", startLine, startCol, endLine, endCol, 1, TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: target is null ? "INSERT statement" : $"INSERT INTO {target}",
                TargetName: target,
                ReadOnlyReason: "INSERT is not allowed in Read-Only mode.");
        }

        if (word == "UPDATE")
        {
            var target = ExtractBigQueryTarget(sql, stmt, idx + 1, out var isTemp);
            var (hasWhere, isTautological) = InspectBigQueryWhere(sql, stmt, idx + 1);
            var unscoped = !hasWhere || isTautological;
            var kind = !hasWhere ? "UPDATE (no WHERE)" : isTautological ? "UPDATE (tautological WHERE)" : "UPDATE";
            var summary = !hasWhere ? $"UPDATE {target ?? "table"} without WHERE clause"
                : isTautological ? $"UPDATE {target ?? "table"} with tautological WHERE clause"
                : $"UPDATE {target ?? "table"}";
            return new(unscoped ? "dmlUnscoped" : "dmlScoped", kind, startLine, startCol, endLine, endCol, 1, TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: summary, TargetName: target, ReadOnlyReason: "UPDATE is not allowed in Read-Only mode.");
        }

        if (word == "DELETE")
        {
            var targetIdx = idx + 1 < stmt.Count && IsStrict(sql, stmt[idx + 1], "FROM") ? idx + 2 : idx + 1;
            var target = ExtractBigQueryTarget(sql, stmt, targetIdx, out var isTemp);
            var (hasWhere, isTautological) = InspectBigQueryWhere(sql, stmt, idx + 1);
            var unscoped = !hasWhere || isTautological;
            var kind = !hasWhere ? "DELETE (no WHERE)" : isTautological ? "DELETE (tautological WHERE)" : "DELETE";
            var summary = !hasWhere ? $"DELETE FROM {target ?? "table"} without WHERE clause"
                : isTautological ? $"DELETE FROM {target ?? "table"} with tautological WHERE clause"
                : $"DELETE FROM {target ?? "table"}";
            return new(unscoped ? "dmlUnscoped" : "dmlScoped", kind, startLine, startCol, endLine, endCol, 1, TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: summary, TargetName: target, ReadOnlyReason: "DELETE is not allowed in Read-Only mode.");
        }

        if (word == "MERGE")
        {
            var targetIdx = idx + 1 < stmt.Count && IsStrict(sql, stmt[idx + 1], "INTO") ? idx + 2 : idx + 1;
            var target = ExtractBigQueryTarget(sql, stmt, targetIdx, out var isTemp);
            var hasUnscopedSourceDelete = HasMergeNotMatchedBySourceDelete(sql, stmt);
            var cat = hasUnscopedSourceDelete ? "dmlUnscoped" : "dmlScoped";
            var kind = hasUnscopedSourceDelete ? "MERGE (WHEN NOT MATCHED BY SOURCE THEN DELETE)" : "MERGE";
            var summary = hasUnscopedSourceDelete
                ? $"MERGE INTO {target ?? "table"} with WHEN NOT MATCHED BY SOURCE THEN DELETE"
                : $"MERGE INTO {target ?? "table"}";
            return new(cat, kind, startLine, startCol, endLine, endCol, 1, TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: summary, TargetName: target, ReadOnlyReason: "MERGE is not allowed in Read-Only mode.");
        }

        if (word == "TRUNCATE")
        {
            var targetIdx = idx + 1 < stmt.Count && IsStrict(sql, stmt[idx + 1], "TABLE") ? idx + 2 : idx + 1;
            var target = ExtractBigQueryTarget(sql, stmt, targetIdx, out var isTemp);
            return new("destructiveDdl", "TRUNCATE TABLE", startLine, startCol, endLine, endCol, 1, TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: target is null ? "TRUNCATE TABLE" : $"TRUNCATE TABLE {target}",
                TargetName: target,
                ReadOnlyReason: "TRUNCATE TABLE is not allowed in Read-Only mode.");
        }

        if (word == "DROP")
        {
            var objKind = idx + 1 < stmt.Count && stmt[idx + 1].Kind == StrictKind.Word
                ? sql.Substring(stmt[idx + 1].Start, stmt[idx + 1].Length).ToUpperInvariant()
                : "OBJECT";
            var targetIdx = idx + 2;
            if (targetIdx + 2 < stmt.Count && IsStrict(sql, stmt[targetIdx], "IF") && IsStrict(sql, stmt[targetIdx + 1], "EXISTS"))
                targetIdx += 2;
            var target = ExtractBigQueryTarget(sql, stmt, targetIdx, out var isTemp);
            var kind = $"DROP {objKind}";
            return new("destructiveDdl", kind, startLine, startCol, endLine, endCol, 1, TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: target is null ? kind : $"{kind} {target}",
                TargetName: target,
                ReadOnlyReason: $"{kind} is not allowed in Read-Only mode.");
        }

        if (word == "CREATE")
        {
            var scan = idx + 1;
            var isOrReplace = false;
            var isTemp = false;
            var objKind = "OBJECT";
            if (scan + 1 < stmt.Count && IsStrict(sql, stmt[scan], "OR") && IsStrict(sql, stmt[scan + 1], "REPLACE"))
            {
                isOrReplace = true;
                scan += 2;
            }
            if (scan < stmt.Count && (IsStrict(sql, stmt[scan], "TEMP") || IsStrict(sql, stmt[scan], "TEMPORARY")))
            {
                isTemp = true;
                scan++;
            }
            else if (scan < stmt.Count && (IsStrict(sql, stmt[scan], "PUBLIC") || IsStrict(sql, stmt[scan], "PRIVATE")))
            {
                scan++;
            }
            if (scan < stmt.Count && stmt[scan].Kind == StrictKind.Word)
            {
                objKind = sql.Substring(stmt[scan].Start, stmt[scan].Length).ToUpperInvariant();
                scan++;
            }
            if (scan + 2 < stmt.Count && IsStrict(sql, stmt[scan], "IF") && IsStrict(sql, stmt[scan + 1], "NOT") && IsStrict(sql, stmt[scan + 2], "EXISTS"))
                scan += 3;
            var target = ExtractBigQueryTarget(sql, stmt, scan, out var sessionTarget);
            isTemp = isTemp || sessionTarget;
            var kind = isOrReplace ? $"CREATE OR REPLACE {objKind}" : $"CREATE {(isTemp ? "TEMP " : "")}{objKind}";
            var cat = isOrReplace ? "destructiveDdl" : "otherWrite";
            return new(cat, kind, startLine, startCol, endLine, endCol, 1, TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: target is null ? kind : $"{kind} {target}",
                TargetName: target,
                ReadOnlyReason: $"{kind} is not allowed in Read-Only mode.");
        }

        if (word == "ALTER")
        {
            var objKind = idx + 1 < stmt.Count && stmt[idx + 1].Kind == StrictKind.Word
                ? sql.Substring(stmt[idx + 1].Start, stmt[idx + 1].Length).ToUpperInvariant()
                : "OBJECT";
            var hasDrop = false;
            for (var i = idx + 2; i < stmt.Count; i++)
            {
                if (stmt[i].Depth == stmt[idx].Depth && IsStrict(sql, stmt[i], "DROP")) { hasDrop = true; break; }
            }
            var cat = hasDrop ? "destructiveDdl" : "otherWrite";
            var kind = hasDrop ? $"ALTER {objKind} DROP" : $"ALTER {objKind}";
            return new(cat, kind, startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
                Summary: kind, ReadOnlyReason: $"{kind} is not allowed in Read-Only mode.");
        }

        if (word == "LOAD")
        {
            var isOverwrite = false;
            for (var i = idx + 1; i < stmt.Count; i++)
            {
                if (stmt[i].Depth == stmt[idx].Depth && IsStrict(sql, stmt[i], "OVERWRITE")) { isOverwrite = true; break; }
            }
            var kind = isOverwrite ? "LOAD DATA OVERWRITE" : "LOAD DATA";
            return new(isOverwrite ? "destructiveDdl" : "otherWrite", kind, startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
                Summary: kind, ReadOnlyReason: $"{kind} is not allowed in Read-Only mode.");
        }

        if (word == "EXPORT")
        {
            return new("otherWrite", "EXPORT DATA", startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
                Summary: "EXPORT DATA", ReadOnlyReason: "EXPORT DATA is not allowed in Read-Only mode.");
        }

        if (word == "EXECUTE" && idx + 1 < stmt.Count && IsStrict(sql, stmt[idx + 1], "IMMEDIATE"))
        {
            return new("dynamicSql", "EXECUTE IMMEDIATE", startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
                Summary: "EXECUTE IMMEDIATE dynamic SQL", ReadOnlyReason: "EXECUTE IMMEDIATE is not allowed in Read-Only mode.");
        }

        if (word == "CALL")
        {
            var target = ExtractBigQueryTarget(sql, stmt, idx + 1, out _);
            return new("dynamicSql", "CALL", startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
                Summary: target is null ? "CALL stored procedure" : $"CALL {target}",
                TargetName: target,
                ReadOnlyReason: "CALL is not allowed in Read-Only mode.");
        }

        if (word is "BEGIN" or "COMMIT" or "ROLLBACK" or "ASSERT" or "RAISE" or "RETURN" or "BREAK" or "CONTINUE" or "ITERATE" or "LEAVE")
        {
            var kind = word == "BEGIN" && idx + 1 < stmt.Count && IsStrict(sql, stmt[idx + 1], "TRANSACTION")
                ? "BEGIN TRANSACTION"
                : word;
            return new("otherWrite", kind, startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
                Summary: kind, ReadOnlyReason: $"{kind} is not allowed in Read-Only mode.");
        }

        hasSyntaxErrors = true;
        return new("unparsed", word, startLine, startCol, endLine, endCol, 1, TempOnly: false, ReadOnlyAllowed: false,
            Summary: $"Unclassified statement ({word}) requires confirmation.",
            ReadOnlyReason: $"Unclassified statement ({word}) is not allowed in Read-Only mode.");
    }

    static string? ExtractBigQueryTarget(string sql, List<StrictToken> stmt, int startIdx, out bool isTemp)
    {
        isTemp = false;
        if (startIdx >= stmt.Count) return null;
        var parts = new List<string>();
        var i = startIdx;
        while (i < stmt.Count && parts.Count < 4)
        {
            var t = stmt[i];
            if (t.Kind is StrictKind.Word or StrictKind.QuotedIdentifier)
                parts.Add(sql.Substring(t.Start, t.Length));
            else break;
            if (i + 1 < stmt.Count && IsStrictChar(sql, stmt[i + 1], '.'))
            {
                i += 2;
                continue;
            }
            break;
        }
        if (parts.Count == 0) return null;
        if (string.Equals(parts[0].Trim('`'), "_SESSION", StringComparison.OrdinalIgnoreCase))
            isTemp = true;
        var joined = string.Join('.', parts);
        return joined.Length > 128 ? joined[..128] : joined;
    }

    static (bool HasWhere, bool IsTautological) InspectBigQueryWhere(string sql, List<StrictToken> stmt, int startIdx)
    {
        var baseDepth = stmt[0].Depth;
        var whereIdx = -1;
        for (var i = startIdx; i < stmt.Count; i++)
        {
            if (stmt[i].Depth == baseDepth && IsStrict(sql, stmt[i], "WHERE"))
            {
                whereIdx = i;
                break;
            }
        }
        if (whereIdx < 0) return (false, false);

        var predicate = stmt.GetRange(whereIdx + 1, stmt.Count - (whereIdx + 1));
        return (true, IsBigQueryTautologicalExpression(sql, predicate));
    }

    static bool IsBigQueryTautologicalExpression(string sql, List<StrictToken> expr) =>
        TryEvaluateBigQueryBooleanConstant(sql, expr, out var value) && value;

    static bool IsBigQueryContradictionExpression(string sql, List<StrictToken> expr) =>
        TryEvaluateBigQueryBooleanConstant(sql, expr, out var value) && !value;

    static bool TryEvaluateBigQueryBooleanConstant(string sql, List<StrictToken> expr, out bool result)
    {
        result = false;
        var slice = UnwrapParens(expr);
        if (slice.Count == 0) return false;
        var baseDepth = slice[0].Depth;

        // Check top-level OR branches: TRUE if any branch is TRUE; FALSE if all branches are FALSE.
        var orBranches = SplitTopLevelLogical(sql, slice, baseDepth, "OR");
        if (orBranches is not null)
        {
            var allFalse = true;
            foreach (var branch in orBranches)
            {
                if (TryEvaluateBigQueryBooleanConstant(sql, branch, out var bVal))
                {
                    if (bVal) { result = true; return true; }
                }
                else
                {
                    allFalse = false;
                }
            }
            if (allFalse) { result = false; return true; }
            return false;
        }

        // Check top-level AND branches: TRUE if all branches are TRUE; FALSE if any branch is FALSE.
        var andBranches = SplitTopLevelLogical(sql, slice, baseDepth, "AND");
        if (andBranches is not null)
        {
            var allTrue = true;
            foreach (var branch in andBranches)
            {
                if (TryEvaluateBigQueryBooleanConstant(sql, branch, out var bVal))
                {
                    if (!bVal) { result = false; return true; }
                }
                else
                {
                    allTrue = false;
                }
            }
            if (allTrue) { result = true; return true; }
            return false;
        }

        if (slice.Count == 1)
        {
            if (IsStrict(sql, slice[0], "TRUE")) { result = true; return true; }
            if (IsStrict(sql, slice[0], "FALSE")) { result = false; return true; }
            return false;
        }

        if (IsStrict(sql, slice[0], "NOT") && slice.Count > 1)
        {
            if (TryEvaluateBigQueryBooleanConstant(sql, slice.GetRange(1, slice.Count - 1), out var inner))
            {
                result = !inner;
                return true;
            }
            return false;
        }

        // Check `<literal> IS [NOT] NULL`.
        var pos = 0;
        if (TryReadConstantSlice(sql, slice, ref pos, out var leftNum, out var leftOther, out var leftIsNull))
        {
            if (pos + 1 < slice.Count && IsStrict(sql, slice[pos], "IS"))
            {
                var p = pos + 1;
                var isNot = false;
                if (p < slice.Count && IsStrict(sql, slice[p], "NOT"))
                {
                    isNot = true;
                    p++;
                }
                if (p == slice.Count - 1 && IsStrict(sql, slice[p], "NULL"))
                {
                    result = leftIsNull ? !isNot : isNot;
                    return true;
                }
                return false;
            }

            if (TryReadComparisonOperator(sql, slice, ref pos, out var op))
            {
                if (TryReadConstantSlice(sql, slice, ref pos, out var rightNum, out var rightOther, out var rightIsNull)
                    && pos == slice.Count
                    && !leftIsNull
                    && !rightIsNull)
                {
                    return TryEvalConstantOp(op, leftNum, leftOther, rightNum, rightOther, out result);
                }
            }
        }

        return false;

        static List<StrictToken> UnwrapParens(List<StrictToken> tokens)
        {
            var start = 0;
            var end = tokens.Count - 1;
            while (start < end && tokens[start].Kind == StrictKind.OpenParen && tokens[end].Kind == StrictKind.CloseParen)
            {
                var depth = 0;
                var matchesEnd = true;
                for (var i = start; i <= end; i++)
                {
                    if (tokens[i].Kind == StrictKind.OpenParen) depth++;
                    else if (tokens[i].Kind == StrictKind.CloseParen)
                    {
                        depth--;
                        if (depth == 0 && i < end) { matchesEnd = false; break; }
                    }
                }
                if (!matchesEnd) break;
                start++;
                end--;
            }
            return start > end ? [] : tokens.GetRange(start, end - start + 1);
        }

        static List<List<StrictToken>>? SplitTopLevelLogical(string text, List<StrictToken> tokens, int depth, string keyword)
        {
            var parts = new List<List<StrictToken>>();
            var partStart = 0;
            for (var i = 0; i < tokens.Count; i++)
            {
                if (tokens[i].Depth == depth && IsStrict(text, tokens[i], keyword))
                {
                    if (partStart < i) parts.Add(tokens.GetRange(partStart, i - partStart));
                    partStart = i + 1;
                }
            }
            if (partStart == 0) return null;
            if (partStart < tokens.Count) parts.Add(tokens.GetRange(partStart, tokens.Count - partStart));
            return parts;
        }

        static bool TryReadConstantSlice(string text, List<StrictToken> tokens, ref int index, out decimal? numVal, out string? otherVal, out bool isNull)
        {
            numVal = null;
            otherVal = null;
            isNull = false;
            if (index >= tokens.Count) return false;

            // Optional unary + or - before numeric literal.
            if (tokens[index].Kind == StrictKind.Other
                && tokens[index].Length == 1
                && (text[tokens[index].Start] == '-' || text[tokens[index].Start] == '+')
                && index + 1 < tokens.Count
                && tokens[index + 1].Kind == StrictKind.Number)
            {
                var neg = text[tokens[index].Start] == '-';
                var numTok = tokens[index + 1];
                var rawNum = text.Substring(numTok.Start, numTok.Length);
                if (decimal.TryParse(rawNum, System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out var parsed))
                {
                    numVal = neg ? -parsed : parsed;
                    index += 2;
                    return true;
                }
                return false;
            }

            var tok = tokens[index];
            var raw = text.Substring(tok.Start, tok.Length);
            if (tok.Kind == StrictKind.Number && decimal.TryParse(raw, System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out var dec))
            {
                numVal = dec;
                index++;
                return true;
            }
            if (tok.Kind == StrictKind.String)
            {
                otherVal = "S:" + raw;
                index++;
                return true;
            }
            if (tok.Kind == StrictKind.Word)
            {
                if (raw.Equals("TRUE", StringComparison.OrdinalIgnoreCase)) { otherVal = "B:1"; index++; return true; }
                if (raw.Equals("FALSE", StringComparison.OrdinalIgnoreCase)) { otherVal = "B:0"; index++; return true; }
                if (raw.Equals("NULL", StringComparison.OrdinalIgnoreCase)) { isNull = true; index++; return true; }
            }
            return false;
        }

        static bool TryReadComparisonOperator(string text, List<StrictToken> tokens, ref int index, out string op)
        {
            op = "";
            if (index >= tokens.Count || tokens[index].Kind != StrictKind.Other || tokens[index].Length != 1)
                return false;
            var c1 = text[tokens[index].Start];
            if (index + 1 < tokens.Count
                && tokens[index + 1].Kind == StrictKind.Other
                && tokens[index + 1].Length == 1
                && tokens[index + 1].Start == tokens[index].Start + 1)
            {
                var c2 = text[tokens[index + 1].Start];
                var two = new string([c1, c2]);
                if (two is "==" or "!=" or "<>" or "<=" or ">=")
                {
                    op = two;
                    index += 2;
                    return true;
                }
            }
            if (c1 is '=' or '<' or '>')
            {
                op = c1.ToString();
                index++;
                return true;
            }
            return false;
        }

        static bool TryEvalConstantOp(string op, decimal? lNum, string? lOther, decimal? rNum, string? rOther, out bool res)
        {
            res = false;
            if (lNum.HasValue && rNum.HasValue)
            {
                var cmp = lNum.Value.CompareTo(rNum.Value);
                res = op switch
                {
                    "=" or "==" => cmp == 0,
                    "<>" or "!=" => cmp != 0,
                    "<" => cmp < 0,
                    "<=" => cmp <= 0,
                    ">" => cmp > 0,
                    ">=" => cmp >= 0,
                    _ => false
                };
                return true;
            }
            if (lOther is not null && rOther is not null)
            {
                if (op is "=" or "==") { res = string.Equals(lOther, rOther, StringComparison.Ordinal); return true; }
                if (op is "<>" or "!=") { res = !string.Equals(lOther, rOther, StringComparison.Ordinal); return true; }
            }
            return false;
        }
    }

    static bool HasMergeNotMatchedBySourceDelete(string sql, List<StrictToken> stmt)
    {
        var baseDepth = stmt[0].Depth;
        for (var i = 0; i + 5 < stmt.Count; i++)
        {
            if (stmt[i].Depth == baseDepth
                && IsStrict(sql, stmt[i], "WHEN")
                && IsStrict(sql, stmt[i + 1], "NOT")
                && IsStrict(sql, stmt[i + 2], "MATCHED")
                && IsStrict(sql, stmt[i + 3], "BY")
                && IsStrict(sql, stmt[i + 4], "SOURCE"))
            {
                var cursor = i + 5;
                List<StrictToken>? conditionTokens = null;
                if (cursor < stmt.Count && stmt[cursor].Depth == baseDepth && IsStrict(sql, stmt[cursor], "AND"))
                {
                    var condStart = cursor + 1;
                    var condEnd = condStart;
                    while (condEnd < stmt.Count && !(stmt[condEnd].Depth == baseDepth && IsStrict(sql, stmt[condEnd], "THEN")))
                        condEnd++;
                    if (condEnd >= stmt.Count)
                        continue;
                    conditionTokens = stmt.GetRange(condStart, condEnd - condStart);
                    cursor = condEnd;
                }

                if (cursor + 1 < stmt.Count
                    && stmt[cursor].Depth == baseDepth
                    && IsStrict(sql, stmt[cursor], "THEN")
                    && IsStrict(sql, stmt[cursor + 1], "DELETE"))
                {
                    if (conditionTokens is null || IsBigQueryTautologicalExpression(sql, conditionTokens))
                        return true;
                }
            }
        }
        return false;
    }

    static (int Line, int Column) PositionOf(string sql, int offset, int baseLine)
    {
        var line = Math.Max(1, baseLine);
        var col = 1;
        var limit = Math.Min(Math.Max(0, offset), sql.Length);
        for (var i = 0; i < limit; i++)
        {
            if (sql[i] == '\r')
            {
                if (i + 1 < limit && sql[i + 1] == '\n') i++;
                line++;
                col = 1;
            }
            else if (sql[i] == '\n')
            {
                line++;
                col = 1;
            }
            else
            {
                col++;
            }
        }
        return (line, col);
    }

    private enum BqPreambleKind : byte { None, Declare, SetVar, SessionSet, TempFunction }

    private sealed record BqStatementInfo(
        GoogleSqlStatement Statement,
        int SliceStartOffset,
        int SliceStartLine,
        int SliceStartColumn,
        int EndColumn,
        BqPreambleKind PreambleKind,
        HashSet<string> DeclaredVars,
        HashSet<string> AssignedVars,
        string? DefinedFunction,
        string? DefinedTempTable,
        HashSet<string> ReferencedIdents,
        HashSet<string> ReferencedFunctions,
        bool IsProcedure);

    /// <summary>QOL-06: Resolves the enclosing GoogleSQL statement at the 1-based caret (<paramref name="line"/>, <paramref name="column"/>),
    /// plus referenced bare <c>DECLARE</c> variables (distinct from external <c>@named_param</c> query parameters), pure <c>SET</c>
    /// assignments, session <c>SET @@...</c>, and <c>CREATE TEMP FUNCTION</c> definitions. Always emits <c>DECLARE</c> statements at
    /// the top of <c>effectiveSql</c> as GoogleSQL requires.</summary>
    internal static ResolveStatementResult ResolveStatement(
        string sql,
        int line,
        int column,
        bool includeBatchSetPreamble = true,
        CancellationToken cancellationToken = default,
        bool formatMode = false)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(sql))
            return new ResolveStatementResult(Providers.BigQuery, Found: false, PrimaryRange: null, PreambleRanges: [], BatchRange: null,
                EffectiveSql: "", LineMap: [], Summary: "No statement", Notes: []);

        if (sql.Length > StatementScopeResolver.MaxScriptCharacters)
            return StatementScopeResolver.Refused(Providers.BigQuery, "Script exceeds statement resolver limit",
                [formatMode
                    ? $"Cannot isolate statement for formatting: script exceeds the {StatementScopeResolver.MaxScriptCharacters.ToString("N0", System.Globalization.CultureInfo.InvariantCulture)}-character limit."
                    : $"Cannot isolate statement: script exceeds the {StatementScopeResolver.MaxScriptCharacters.ToString("N0", System.Globalization.CultureInfo.InvariantCulture)}-character limit."]);

        var scan = ScanScript(sql, sourceStartLine: 1);
        cancellationToken.ThrowIfCancellationRequested();
        if (scan.Statements.Count == 0)
            return new ResolveStatementResult(Providers.BigQuery, Found: false, PrimaryRange: null, PreambleRanges: [], BatchRange: null,
                EffectiveSql: "", LineMap: [], Summary: "No statement", Notes: []);

        var lineStarts = BuildLineStarts(sql);
        var caretLine = Math.Clamp(line, 1, lineStarts.Length);
        var caretOffset = OffsetOfLineCol(sql, lineStarts, caretLine, Math.Max(1, column));

        // Precompute any directly preceding valid #Name marker for each statement in a single linear pass BEFORE choosing primaryIndex,
        // so placing the caret directly on a #Name comment resolves the following statement (matching T-SQL) while never stealing
        // a trailing marker from prevStmtEndLine or sweeping across blank lines / unrelated comments.
        var stmtCount = scan.Statements.Count;
        var sliceStartOffsets = new int[stmtCount];
        var sliceStartLines = new int[stmtCount];
        var sliceStartCols = new int[stmtCount];
        var validMarkers = scan.Markers.Where(m => m.Name is not null).ToList();
        var markerCursor = 0;
        for (var i = 0; i < stmtCount; i++)
        {
            var stmt = scan.Statements[i];
            var startOffset = stmt.StartOffset;
            var startLine = stmt.StartLine;
            var startCol = stmt.StartColumn;
            if (validMarkers.Count > 0)
            {
                var prevEndOffset = i == 0 ? 0 : scan.Statements[i - 1].EndOffset;
                var prevEndLine = i == 0 ? 0 : scan.Statements[i - 1].EndLine;
                if (LeadingMarker(sql, validMarkers, ref markerCursor, stmt.StartOffset, stmt.StartLine, prevEndOffset, prevEndLine) is { } m)
                {
                    startOffset = m.Offset;
                    startLine = m.Line;
                    startCol = ColumnOfOffset(lineStarts, m.Line, m.Offset);
                }
            }
            sliceStartOffsets[i] = startOffset;
            sliceStartLines[i] = startLine;
            sliceStartCols[i] = startCol;
        }

        // Find primaryIndex directly on scan.Statements + marker start offsets first (before per-statement tokenization) so trailing statements are never tokenized.
        var primaryIndex = FindCaretRawStatementIndex(scan.Statements, sliceStartOffsets, caretOffset);

        if (formatMode)
        {
            var caretOutsideInitial = caretOffset < sliceStartOffsets[primaryIndex]
                || caretOffset > scan.Statements[primaryIndex].EndOffset;
            if (caretOutsideInitial)
            {
                var lineStart = lineStarts[caretLine - 1];
                var onlyWsBeforeCaret = true;
                for (var k = lineStart; k < caretOffset && k < sql.Length; k++)
                {
                    if (!char.IsWhiteSpace(sql[k])) { onlyWsBeforeCaret = false; break; }
                }
                if (onlyWsBeforeCaret)
                {
                    for (var i = 0; i < stmtCount; i++)
                    {
                        if (sliceStartLines[i] == caretLine && sliceStartOffsets[i] >= caretOffset)
                        {
                            primaryIndex = i;
                            break;
                        }
                    }
                }
            }
            var fmtStmt = scan.Statements[primaryIndex];
            var fmtStartLine = sliceStartLines[primaryIndex];
            // Only refuse on a lexer error if it occurs in or before the caret's statement (not an unterminated literal on a later line).
            if (!TryTokenizeStrict(sql, out _, out var lexErrLine, out var lexErr)
                && lexErrLine <= Math.Max(caretLine, fmtStmt.EndLine))
            {
                return new ResolveStatementResult(Providers.BigQuery, Found: false, PrimaryRange: null, PreambleRanges: [], BatchRange: null,
                    EffectiveSql: "", LineMap: [], Summary: "No statement at the caret", Notes: [lexErr], FallbackToBatch: false);
            }
            if (caretLine < fmtStartLine || caretLine > fmtStmt.EndLine)
            {
                return new ResolveStatementResult(Providers.BigQuery, Found: false, PrimaryRange: null, PreambleRanges: [], BatchRange: null,
                    EffectiveSql: "", LineMap: [], Summary: "No statement at the caret", Notes: ["No statement at the caret."], FallbackToBatch: false);
            }
            var fmtEndCol = ColumnOfOffset(lineStarts, fmtStmt.EndLine, fmtStmt.EndOffset);
            var fmtPrimaryRange = new StatementRange(fmtStartLine, sliceStartCols[primaryIndex], fmtStmt.EndLine, fmtEndCol, fmtStmt.Kind);
            var fmtFirstStmt = scan.Statements[0];
            var fmtLastStmt = scan.Statements[^1];
            var fmtLastEndCol = ColumnOfOffset(lineStarts, fmtLastStmt.EndLine, fmtLastStmt.EndOffset);
            var fmtBatchRange = new StatementRange(fmtFirstStmt.StartLine, fmtFirstStmt.StartColumn, fmtLastStmt.EndLine, fmtLastEndCol, "SCRIPT");
            return new ResolveStatementResult(
                Providers.BigQuery,
                Found: true,
                PrimaryRange: fmtPrimaryRange,
                PreambleRanges: [],
                BatchRange: fmtBatchRange,
                EffectiveSql: "",
                LineMap: [],
                Summary: StatementScopeResolver.FormatSummary(fmtPrimaryRange, 0, 0, 0, 0, 0),
                Notes: [],
                IsSingleQuery: false,
                FallbackToBatch: false);
        }

        var infos = new BqStatementInfo[primaryIndex + 1];
        for (var i = 0; i <= primaryIndex; i++)
        {
            if ((i & 0xFF) == 0) cancellationToken.ThrowIfCancellationRequested();
            var stmt = scan.Statements[i];
            var endCol = ColumnOfOffset(lineStarts, stmt.EndLine, stmt.EndOffset);
            infos[i] = AnalyzeGoogleSqlStatement(sql, stmt, sliceStartOffsets[i], sliceStartLines[i], sliceStartCols[i], endCol);
        }

        var primary = infos[primaryIndex];
        var notes = new List<string>();

        if (scan.Unbalanced)
            notes.Add("Unbalanced block or quote detected; verify statement boundaries.");

        if (primary.IsProcedure)
            notes.Add("Inside routine definition — executing enclosing statement.");
        else if (primary.Statement.Kind is "BEGIN … END" or "IF" or "LOOP" or "WHILE" or "REPEAT" or "FOR" or "CASE")
            notes.Add("Inside scripting block — executing enclosing block.");

        // Single O(P) pass: build variable/function provider maps and record impure/dynamic declarations & assignments.
        var declaredVarScope = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var tempTableDeclLines = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var impureDeclareLines = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var impureAssignLines = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var varProviders = new Dictionary<string, List<int>>(StringComparer.OrdinalIgnoreCase);
        var funcProviders = new Dictionary<string, List<int>>(StringComparer.OrdinalIgnoreCase);

        static void AddProvider(Dictionary<string, List<int>> map, string key, int idx)
        {
            if (!map.TryGetValue(key, out var list))
            {
                list = [];
                map[key] = list;
            }
            list.Add(idx);
        }

        for (var i = 0; i < primaryIndex; i++)
        {
            if ((i & 0xFF) == 0) cancellationToken.ThrowIfCancellationRequested();
            var info = infos[i];
            foreach (var v in info.DeclaredVars) declaredVarScope.Add(v);
            if (info.DefinedTempTable is { Length: > 0 } tbl && !tempTableDeclLines.ContainsKey(tbl))
                tempTableDeclLines[tbl] = info.Statement.StartLine;

            switch (info.PreambleKind)
            {
                case BqPreambleKind.Declare:
                    foreach (var v in info.DeclaredVars) AddProvider(varProviders, v, i);
                    break;
                case BqPreambleKind.SetVar:
                    foreach (var v in info.AssignedVars) AddProvider(varProviders, v, i);
                    break;
                case BqPreambleKind.SessionSet:
                    foreach (var v in info.AssignedVars)
                    {
                        if (includeBatchSetPreamble) AddProvider(varProviders, v, i);
                        else impureAssignLines[v] = info.Statement.StartLine;
                    }
                    break;
                case BqPreambleKind.TempFunction:
                    if (info.DefinedFunction is { Length: > 0 } fn) AddProvider(funcProviders, fn, i);
                    break;
                case BqPreambleKind.None:
                    foreach (var v in info.DeclaredVars) impureDeclareLines[v] = info.Statement.StartLine;
                    foreach (var v in info.AssignedVars) impureAssignLines[v] = info.Statement.StartLine;
                    break;
            }
        }

        // O(K + V) worklist transitive closure over bare declared variables, pure SETs, and CREATE TEMP FUNCTIONs.
        var neededVars = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var neededFuncs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var neededTempTables = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var varWorklist = new Queue<string>();
        var funcWorklist = new Queue<string>();

        void SeedReferences(BqStatementInfo source)
        {
            foreach (var ident in source.ReferencedIdents)
            {
                if (declaredVarScope.Contains(ident) && neededVars.Add(ident))
                    varWorklist.Enqueue(ident);
                if (tempTableDeclLines.ContainsKey(ident))
                    neededTempTables.Add(ident);
            }
            foreach (var fn in source.ReferencedFunctions)
            {
                if (funcProviders.ContainsKey(fn) && neededFuncs.Add(fn))
                    funcWorklist.Enqueue(fn);
            }
        }

        SeedReferences(primary);

        var included = new HashSet<int>();
        if (includeBatchSetPreamble)
        {
            for (var i = 0; i < primaryIndex; i++)
            {
                if (infos[i].PreambleKind == BqPreambleKind.SessionSet)
                {
                    included.Add(i);
                    if (included.Count > QueryMessages.MaxLineMapSegments)
                    {
                        return StatementScopeResolver.Refused(Providers.BigQuery, "Statement preamble exceeds limit",
                            [$"Cannot isolate statement: preamble exceeded {QueryMessages.MaxLineMapSegments} segments. Select the statements to execute or run the full script."]);
                    }
                    SeedReferences(infos[i]);
                    foreach (var assigned in infos[i].AssignedVars)
                    {
                        if (declaredVarScope.Contains(assigned) && neededVars.Add(assigned))
                            varWorklist.Enqueue(assigned);
                    }
                }
            }
        }

        var worklistSteps = 0;
        while (varWorklist.Count > 0 || funcWorklist.Count > 0)
        {
            if ((++worklistSteps & 0xFF) == 0) cancellationToken.ThrowIfCancellationRequested();
            if (varWorklist.Count > 0)
            {
                var varName = varWorklist.Dequeue();
                if (!varProviders.TryGetValue(varName, out var candidates)) continue;
                foreach (var idx in candidates)
                {
                    if (!included.Add(idx)) continue;
                    if (included.Count > QueryMessages.MaxLineMapSegments)
                    {
                        return StatementScopeResolver.Refused(Providers.BigQuery, "Statement preamble exceeds limit",
                            [$"Cannot isolate statement: preamble exceeded {QueryMessages.MaxLineMapSegments} segments. Select the statements to execute or run the full script."]);
                    }
                    SeedReferences(infos[idx]);
                }
            }
            else
            {
                var fnName = funcWorklist.Dequeue();
                if (!funcProviders.TryGetValue(fnName, out var candidates)) continue;
                foreach (var idx in candidates)
                {
                    if (!included.Add(idx)) continue;
                    if (included.Count > QueryMessages.MaxLineMapSegments)
                    {
                        return StatementScopeResolver.Refused(Providers.BigQuery, "Statement preamble exceeds limit",
                            [$"Cannot isolate statement: preamble exceeded {QueryMessages.MaxLineMapSegments} segments. Select the statements to execute or run the full script."]);
                    }
                    SeedReferences(infos[idx]);
                }
            }
        }

        // Fail closed whenever any needed variable has an impure DECLARE or unreplayable/conditional SET before the primary
        // so DML/queries never execute with stale or missing variable values.
        var refusalReasons = new List<string>();
        foreach (var varName in neededVars.OrderBy(v => v, StringComparer.OrdinalIgnoreCase))
        {
            if (refusalReasons.Count >= 32) break;
            if (impureDeclareLines.TryGetValue(varName, out var declLine))
                refusalReasons.Add($"Cannot isolate statement: {varName} is initialized by a query or side-effecting expression at line {declLine} (not replayed). Run the full script or select the statements to execute.");
            else if (impureAssignLines.TryGetValue(varName, out var assignLine))
                refusalReasons.Add($"Cannot isolate statement: {varName} is assigned dynamically at line {assignLine} (not replayed). Run the full script or select the statements to execute.");
        }
        // Fail closed when earlier statements in this script were omitted and the primary statement itself reads
        // statement-outcome system variables (e.g. @@row_count, @@error.*, @@last_job_id, @@script.*).
        if (included.Count < primaryIndex && !primary.IsProcedure)
        {
            var primarySlice = sql.Substring(primary.Statement.StartOffset, primary.Statement.EndOffset - primary.Statement.StartOffset);
            foreach (var sysVar in CollectStatefulSystemVariables(primarySlice).OrderBy(v => v, StringComparer.OrdinalIgnoreCase))
            {
                if (refusalReasons.Count >= 32) break;
                refusalReasons.Add($"Cannot isolate statement: depends on {sysVar} from earlier statements in this script (not replayed). Run the full script or select the statements to execute.");
            }
        }
        if (refusalReasons.Count > 0)
            return StatementScopeResolver.Refused(Providers.BigQuery, "Cannot isolate statement", refusalReasons);

        if (neededTempTables.Count > 0)
        {
            foreach (var tbl in neededTempTables.OrderBy(t => tempTableDeclLines[t]))
            {
                if (notes.Count >= 32) break;
                notes.Add($"Uses temp table {tbl} from line {tempTableDeclLines[tbl]}.");
            }
        }

        // Source-ordered preamble ranges for Monaco decorations.
        var sortedIncluded = included.OrderBy(idx => idx).ToList();
        var preambleRanges = new List<StatementRange>(sortedIncluded.Count);
        int declareCount = 0, setCount = 0, funcCount = 0;
        foreach (var idx in sortedIncluded)
        {
            var info = infos[idx];
            var kind = info.PreambleKind switch
            {
                BqPreambleKind.Declare => "DECLARE",
                BqPreambleKind.SetVar or BqPreambleKind.SessionSet => "SET",
                BqPreambleKind.TempFunction => "TEMP FUNCTION",
                _ => "PREAMBLE"
            };
            if (info.PreambleKind == BqPreambleKind.Declare) declareCount++;
            else if (info.PreambleKind is BqPreambleKind.SetVar or BqPreambleKind.SessionSet) setCount++;
            else if (info.PreambleKind == BqPreambleKind.TempFunction) funcCount++;
            preambleRanges.Add(new StatementRange(info.SliceStartLine, info.SliceStartColumn, info.Statement.EndLine, info.EndColumn, kind));
        }

        // GoogleSQL requires ALL DECLARE statements at the very top of a script before any SET / CREATE TEMP / SELECT.
        var emitOrder = new List<int>(sortedIncluded.Count + 1);
        foreach (var idx in sortedIncluded)
            if (infos[idx].PreambleKind == BqPreambleKind.Declare) emitOrder.Add(idx);
        foreach (var idx in sortedIncluded)
            if (infos[idx].PreambleKind != BqPreambleKind.Declare) emitOrder.Add(idx);
        emitOrder.Add(primaryIndex);

        var (effectiveSql, lineMap) = StatementScopeResolver.BuildEffectiveSqlAndLineMap(
            sql,
            emitOrder,
            (idx, _) =>
            {
                var info = infos[idx];
                var slice = sql.Substring(info.SliceStartOffset, info.Statement.EndOffset - info.SliceStartOffset);
                var needsSemicolon = idx != primaryIndex && !slice.TrimEnd().EndsWith(';');
                if (needsSemicolon) slice += ";";
                return (slice, info.SliceStartLine, info.SliceStartColumn);
            });

        if (lineMap.Count > QueryMessages.MaxLineMapSegments || preambleRanges.Count > QueryMessages.MaxLineMapSegments)
            return StatementScopeResolver.Refused(Providers.BigQuery, "Statement preamble exceeds limit",
                [$"Cannot isolate statement: preamble exceeded {QueryMessages.MaxLineMapSegments} segments. Select the statements to execute or run the full script."]);

        var firstStmt = scan.Statements[0];
        var lastStmt = scan.Statements[^1];
        var lastEndCol = ColumnOfOffset(lineStarts, lastStmt.EndLine, lastStmt.EndOffset);
        var batchRange = new StatementRange(firstStmt.StartLine, firstStmt.StartColumn, lastStmt.EndLine, lastEndCol, "SCRIPT");
        var primaryRange = new StatementRange(primary.SliceStartLine, primary.SliceStartColumn, primary.Statement.EndLine, primary.EndColumn, primary.Statement.Kind);

        var isSingle = preambleRanges.Count == 0 && IsSingleQuery(effectiveSql);
        var summary = StatementScopeResolver.FormatSummary(primaryRange, declareCount, setCount, 0, funcCount, 0);
        return new ResolveStatementResult(
            Providers.BigQuery,
            Found: true,
            PrimaryRange: primaryRange,
            PreambleRanges: preambleRanges,
            BatchRange: batchRange,
            EffectiveSql: effectiveSql,
            LineMap: lineMap,
            Summary: summary,
            Notes: notes,
            IsSingleQuery: isSingle,
            FallbackToBatch: false);
    }

    private static int[] BuildLineStarts(string sql)
    {
        var starts = new List<int> { 0 };
        for (var i = 0; i < sql.Length; i++)
        {
            if (sql[i] == '\r')
            {
                if (i + 1 < sql.Length && sql[i + 1] == '\n') i++;
                starts.Add(i + 1);
            }
            else if (sql[i] == '\n')
            {
                starts.Add(i + 1);
            }
        }
        return [.. starts];
    }

    private static int OffsetOfLineCol(string sql, int[] lineStarts, int line, int column)
    {
        var start = lineStarts[Math.Clamp(line - 1, 0, lineStarts.Length - 1)];
        var nextLineStart = line < lineStarts.Length ? lineStarts[line] : sql.Length;
        var lineEnd = nextLineStart;
        if (lineEnd > start && sql[lineEnd - 1] == '\n') lineEnd--;
        if (lineEnd > start && sql[lineEnd - 1] == '\r') lineEnd--;
        return Math.Min(start + Math.Max(0, column - 1), lineEnd);
    }

    private static int ColumnOfOffset(int[] lineStarts, int line, int offset)
    {
        var start = lineStarts[Math.Clamp(line - 1, 0, lineStarts.Length - 1)];
        return Math.Max(1, offset - start + 1);
    }

    // Both the caret resolver and positioned hints must agree on whether a marker extends a statement.
    internal static ResultMarker? LeadingMarker(string sql, IReadOnlyList<ResultMarker> validMarkers, ref int cursor,
        int start, int startLine, int prevEnd, int prevEndLine)
    {
        while (cursor < validMarkers.Count && validMarkers[cursor].Offset < prevEnd) cursor++;
        var rangeStart = cursor;
        while (cursor < validMarkers.Count && validMarkers[cursor].End <= start) cursor++;
        ResultMarker? first = null;
        for (var i = cursor - 1; i >= rangeStart; i--)
        {
            var marker = validMarkers[i];
            if (startLine > prevEndLine && marker.Line == prevEndLine ||
                !IsDirectMarkerGap(sql.AsSpan(marker.End, start - marker.End))) break;
            first = marker;
            start = marker.Offset;
        }
        return first;
    }

    private static bool IsDirectMarkerGap(ReadOnlySpan<char> gap)
    {
        var lineBreaks = 0;
        for (var i = 0; i < gap.Length; i++)
        {
            var c = gap[i];
            if (c == '\r')
            {
                if (i + 1 < gap.Length && gap[i + 1] == '\n') i++;
                if (++lineBreaks > 1) return false;
            }
            else if (c == '\n')
            {
                if (++lineBreaks > 1) return false;
            }
            else if (!char.IsWhiteSpace(c))
            {
                return false;
            }
        }
        return true;
    }

    private static int FindCaretRawStatementIndex(IReadOnlyList<GoogleSqlStatement> statements, int[] sliceStartOffsets, int caretOffset)
    {
        var preceding = -1;
        for (var i = 0; i < statements.Count; i++)
        {
            var startOffset = sliceStartOffsets[i];
            var endOffset = statements[i].EndOffset;
            if (caretOffset >= startOffset && caretOffset <= endOffset)
                return i;
            if (startOffset <= caretOffset)
                preceding = i;
        }
        return preceding >= 0 ? preceding : 0;
    }

    private static BqStatementInfo AnalyzeGoogleSqlStatement(
        string sql,
        GoogleSqlStatement stmt,
        int sliceStartOffset,
        int sliceStartLine,
        int sliceStartCol,
        int endCol)
    {
        var slice = sql.Substring(stmt.StartOffset, stmt.EndOffset - stmt.StartOffset);
        var declaredVars = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var assignedVars = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var refIdents = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var refFuncs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var preambleKind = BqPreambleKind.None;
        string? definedFunction = null;
        string? definedTempTable = null;
        var isProcedure = false;

        if (!TryTokenizeStrict(slice, out var tokens, out _, out _) || tokens.Count == 0)
            return new BqStatementInfo(stmt, sliceStartOffset, sliceStartLine, sliceStartCol, endCol, preambleKind, declaredVars, assignedVars, definedFunction, definedTempTable, refIdents, refFuncs, isProcedure);

        // Trim trailing semicolons from token view.
        var count = tokens.Count;
        while (count > 0 && tokens[count - 1].Kind == StrictKind.Semicolon) count--;
        if (count == 0)
            return new BqStatementInfo(stmt, sliceStartOffset, sliceStartLine, sliceStartCol, endCol, preambleKind, declaredVars, assignedVars, definedFunction, definedTempTable, refIdents, refFuncs, isProcedure);

        static string UnquoteIdent(string text, StrictToken tok)
        {
            var raw = text.Substring(tok.Start, tok.Length);
            if (tok.Kind == StrictKind.QuotedIdentifier && raw.Length >= 2 && raw[0] == '`' && raw[^1] == '`')
                return raw[1..^1].Replace("\\`", "`", StringComparison.Ordinal);
            return raw;
        }

        void CollectRefs(int fromIndex, int toIndex)
        {
            for (var i = fromIndex; i < toIndex; i++)
            {
                var tok = tokens[i];
                if (tok.Kind is not (StrictKind.Word or StrictKind.QuotedIdentifier)) continue;
                // Tokens preceded by '.' are member/table-qualified parts, except _SESSION.<tempTable> and temp.<fn>().
                if (i > fromIndex && IsStrictChar(slice, tokens[i - 1], '.'))
                {
                    if (i >= fromIndex + 2 && tokens[i - 2].Kind == StrictKind.Word)
                    {
                        if (IsStrict(slice, tokens[i - 2], "_SESSION"))
                            refIdents.Add(UnquoteIdent(slice, tok));
                        else if (IsStrict(slice, tokens[i - 2], "TEMP") && i + 1 < toIndex && tokens[i + 1].Kind == StrictKind.OpenParen)
                            refFuncs.Add(UnquoteIdent(slice, tok));
                    }
                    continue;
                }
                var name = UnquoteIdent(slice, tok);
                if (i + 1 < toIndex && tokens[i + 1].Kind == StrictKind.OpenParen)
                    refFuncs.Add(name);
                else
                    refIdents.Add(name);
            }
        }

        void CollectNestedAssignments(int fromIndex, int toIndex)
        {
            // Detect nested `SET x = ...`, `SET (x, y) = ...`, `EXECUTE IMMEDIATE ... INTO x, y`, and `CALL proc(..., var)` OUT/INOUT args.
            for (var i = fromIndex; i < toIndex; i++)
            {
                var tok = tokens[i];
                if (tok.Kind != StrictKind.Word) continue;
                if (IsStrict(slice, tok, "SET") && i + 2 < toIndex)
                {
                    // Only treat SET as a script variable assignment at statement-start position (never UPDATE tbl SET col = ...).
                    var isStmtStart = i == fromIndex
                        || tokens[i - 1].Kind == StrictKind.Semicolon
                        || (tokens[i - 1].Kind == StrictKind.Word && (
                            IsStrict(slice, tokens[i - 1], "THEN")
                            || IsStrict(slice, tokens[i - 1], "ELSE")
                            || IsStrict(slice, tokens[i - 1], "DO")
                            || IsStrict(slice, tokens[i - 1], "LOOP")
                            || IsStrict(slice, tokens[i - 1], "BEGIN")
                            || IsStrict(slice, tokens[i - 1], "REPEAT")
                            || IsStrict(slice, tokens[i - 1], "END")));
                    if (!isStmtStart) continue;
                    var next = tokens[i + 1];
                    if (next.Kind is StrictKind.Word or StrictKind.QuotedIdentifier && IsStrictChar(slice, tokens[i + 2], '='))
                    {
                        assignedVars.Add(UnquoteIdent(slice, next));
                    }
                    else if (next.Kind == StrictKind.OpenParen)
                    {
                        var p = i + 2;
                        var tupleVars = new List<string>();
                        while (p < toIndex && tokens[p].Kind != StrictKind.CloseParen)
                        {
                            if (tokens[p].Kind is StrictKind.Word or StrictKind.QuotedIdentifier)
                                tupleVars.Add(UnquoteIdent(slice, tokens[p]));
                            p++;
                        }
                        if (p + 1 < toIndex && tokens[p].Kind == StrictKind.CloseParen && IsStrictChar(slice, tokens[p + 1], '='))
                        {
                            foreach (var tv in tupleVars) assignedVars.Add(tv);
                        }
                    }
                }
                else if (IsStrict(slice, tok, "CALL") && i + 2 < toIndex)
                {
                    // Walk procedure name (`proj.ds.proc(...)`) to its argument list and record any top-level bare variable arguments (OUT/INOUT).
                    var p = i + 1;
                    while (p < toIndex && (tokens[p].Kind is StrictKind.Word or StrictKind.QuotedIdentifier || IsStrictChar(slice, tokens[p], '.')))
                        p++;
                    if (p < toIndex && tokens[p].Kind == StrictKind.OpenParen)
                    {
                        var argDepth = 1;
                        p++;
                        while (p < toIndex && argDepth > 0)
                        {
                            var at = tokens[p];
                            if (at.Kind == StrictKind.OpenParen)
                            {
                                argDepth++;
                            }
                            else if (at.Kind == StrictKind.CloseParen)
                            {
                                argDepth--;
                            }
                            else if (argDepth == 1 && at.Kind is StrictKind.Word or StrictKind.QuotedIdentifier)
                            {
                                var boundedLeft = tokens[p - 1].Kind == StrictKind.OpenParen || IsStrictChar(slice, tokens[p - 1], ',');
                                var boundedRight = p + 1 < toIndex && (tokens[p + 1].Kind == StrictKind.CloseParen || IsStrictChar(slice, tokens[p + 1], ','));
                                if (boundedLeft && boundedRight)
                                    assignedVars.Add(UnquoteIdent(slice, at));
                            }
                            p++;
                        }
                    }
                }
                else if (IsStrict(slice, tok, "INTO") && i + 1 < toIndex
                    && !(i > fromIndex && tokens[i - 1].Kind == StrictKind.Word
                        && (IsStrict(slice, tokens[i - 1], "INSERT") || IsStrict(slice, tokens[i - 1], "MERGE"))))
                {
                    var p = i + 1;
                    while (p < toIndex && tokens[p].Kind is StrictKind.Word or StrictKind.QuotedIdentifier)
                    {
                        assignedVars.Add(UnquoteIdent(slice, tokens[p]));
                        p++;
                        if (p < toIndex && IsStrictChar(slice, tokens[p], ',')) { p++; continue; }
                        break;
                    }
                }
            }
        }

        static bool IsImpureExprAt(string text, List<StrictToken> toks, int idx)
        {
            var tok = toks[idx];
            if (tok.Kind == StrictKind.SystemVariable) return true;
            if (tok.Kind is StrictKind.Word or StrictKind.QuotedIdentifier
                && idx >= 2
                && IsStrictChar(text, toks[idx - 1], '.')
                && idx + 1 < toks.Count
                && toks[idx + 1].Kind == StrictKind.OpenParen)
            {
                var isTempQualified = toks[idx - 2].Kind == StrictKind.Word
                    && IsStrict(text, toks[idx - 2], "TEMP")
                    && !(idx >= 3 && IsStrictChar(text, toks[idx - 3], '.'));
                if (!isTempQualified) return true;
            }
            if (tok.Kind != StrictKind.Word) return false;
            if (IsStrict(text, tok, "SELECT")
                || IsStrict(text, tok, "WITH")
                || IsStrict(text, tok, "EXECUTE")
                || IsStrict(text, tok, "CALL"))
                return true;
            // Pipe subqueries start with FROM immediately after '(' (e.g. `(FROM ds.t |> ...)` or `ARRAY(FROM ds.t |> ...)`),
            // whereas EXTRACT(YEAR FROM ...), TRIM('x' FROM s), SUBSTRING(s FROM 2 FOR 3), and IS DISTINCT FROM are pure.
            return IsStrict(text, tok, "FROM") && idx > 0 && toks[idx - 1].Kind == StrictKind.OpenParen;
        }

        var first = tokens[0];
        if (first.Kind == StrictKind.Word && IsStrict(slice, first, "DECLARE"))
        {
            // DECLARE name [, name ...] [type] [DEFAULT expr]
            var pos = 1;
            var defaultIdx = -1;
            for (var i = 1; i < count; i++)
            {
                if (tokens[i].Depth == 0 && tokens[i].Kind == StrictKind.Word && IsStrict(slice, tokens[i], "DEFAULT"))
                {
                    defaultIdx = i;
                    break;
                }
            }
            var limit = defaultIdx >= 0 ? defaultIdx : count;
            while (pos < limit)
            {
                var tok = tokens[pos];
                if (tok.Kind is StrictKind.Word or StrictKind.QuotedIdentifier)
                {
                    declaredVars.Add(UnquoteIdent(slice, tok));
                    pos++;
                    if (pos < limit && IsStrictChar(slice, tokens[pos], ',')) { pos++; continue; }
                }
                break;
            }
            var hasSubqueryOrSideEffect = false;
            if (defaultIdx >= 0)
            {
                for (var i = defaultIdx + 1; i < count; i++)
                {
                    if (IsImpureExprAt(slice, tokens, i))
                    {
                        hasSubqueryOrSideEffect = true;
                        break;
                    }
                }
                CollectRefs(defaultIdx + 1, count);
            }
            if (declaredVars.Count > 0 && !hasSubqueryOrSideEffect)
                preambleKind = BqPreambleKind.Declare;
            return new BqStatementInfo(stmt, sliceStartOffset, sliceStartLine, sliceStartCol, endCol, preambleKind, declaredVars, assignedVars, definedFunction, definedTempTable, refIdents, refFuncs, isProcedure);
        }

        if (first.Kind == StrictKind.Word && IsStrict(slice, first, "SET"))
        {
            // Find top-level '='
            var eqIdx = -1;
            for (var i = 1; i < count; i++)
            {
                if (tokens[i].Depth == 0 && IsStrictChar(slice, tokens[i], '=')) { eqIdx = i; break; }
            }
            if (eqIdx > 1)
            {
                var isSessionSet = false;
                for (var i = 1; i < eqIdx; i++)
                {
                    if (tokens[i].Kind == StrictKind.SystemVariable)
                        isSessionSet = true;
                    else if (tokens[i].Kind is StrictKind.Word or StrictKind.QuotedIdentifier)
                        assignedVars.Add(UnquoteIdent(slice, tokens[i]));
                }
                var pure = true;
                for (var i = eqIdx + 1; i < count; i++)
                {
                    if (IsImpureExprAt(slice, tokens, i))
                    {
                        pure = false;
                        break;
                    }
                }
                CollectRefs(eqIdx + 1, count);
                if (pure)
                    preambleKind = isSessionSet ? BqPreambleKind.SessionSet : assignedVars.Count > 0 ? BqPreambleKind.SetVar : BqPreambleKind.None;
            }
            return new BqStatementInfo(stmt, sliceStartOffset, sliceStartLine, sliceStartCol, endCol, preambleKind, declaredVars, assignedVars, definedFunction, definedTempTable, refIdents, refFuncs, isProcedure);
        }

        if (first.Kind == StrictKind.Word && IsStrict(slice, first, "CREATE"))
        {
            var pos = 1;
            if (pos + 1 < count && tokens[pos].Kind == StrictKind.Word && IsStrict(slice, tokens[pos], "OR")
                && tokens[pos + 1].Kind == StrictKind.Word && IsStrict(slice, tokens[pos + 1], "REPLACE"))
                pos += 2;
            var isTemp = false;
            if (pos < count && tokens[pos].Kind == StrictKind.Word && (IsStrict(slice, tokens[pos], "TEMP") || IsStrict(slice, tokens[pos], "TEMPORARY")))
            {
                isTemp = true;
                pos++;
            }
            if (pos < count && tokens[pos].Kind == StrictKind.Word && IsStrict(slice, tokens[pos], "PROCEDURE"))
            {
                isProcedure = true;
                CollectRefs(pos + 1, count);
                return new BqStatementInfo(stmt, sliceStartOffset, sliceStartLine, sliceStartCol, endCol, BqPreambleKind.None, declaredVars, assignedVars, definedFunction, definedTempTable, refIdents, refFuncs, isProcedure);
            }
            if (isTemp)
            {
                // CREATE [OR REPLACE] TEMP [TABLE] FUNCTION [IF NOT EXISTS] name(...)
                var isTableFunc = pos + 1 < count && tokens[pos].Kind == StrictKind.Word && IsStrict(slice, tokens[pos], "TABLE")
                    && tokens[pos + 1].Kind == StrictKind.Word && IsStrict(slice, tokens[pos + 1], "FUNCTION");
                var isFunc = isTableFunc || (pos < count && tokens[pos].Kind == StrictKind.Word && IsStrict(slice, tokens[pos], "FUNCTION"));
                if (isFunc)
                {
                    pos += isTableFunc ? 2 : 1;
                    if (pos + 2 < count && IsStrict(slice, tokens[pos], "IF") && IsStrict(slice, tokens[pos + 1], "NOT") && IsStrict(slice, tokens[pos + 2], "EXISTS"))
                        pos += 3;
                    if (pos < count && tokens[pos].Kind is StrictKind.Word or StrictKind.QuotedIdentifier)
                    {
                        var fnName = UnquoteIdent(slice, tokens[pos]);
                        // Skip optional qualifier (e.g. temp.fnName)
                        if (pos + 2 < count && IsStrictChar(slice, tokens[pos + 1], '.') && tokens[pos + 2].Kind is StrictKind.Word or StrictKind.QuotedIdentifier)
                        {
                            fnName = UnquoteIdent(slice, tokens[pos + 2]);
                            pos += 2;
                        }
                        definedFunction = fnName;
                        preambleKind = BqPreambleKind.TempFunction;
                        CollectRefs(pos + 1, count);
                        refFuncs.Remove(fnName);
                    }
                    return new BqStatementInfo(stmt, sliceStartOffset, sliceStartLine, sliceStartCol, endCol, preambleKind, declaredVars, assignedVars, definedFunction, definedTempTable, refIdents, refFuncs, isProcedure);
                }

                // CREATE [OR REPLACE] TEMP TABLE [IF NOT EXISTS] name ... (recorded for calm notes; never replayed)
                if (pos < count && tokens[pos].Kind == StrictKind.Word && IsStrict(slice, tokens[pos], "TABLE"))
                {
                    pos++;
                    if (pos + 2 < count && IsStrict(slice, tokens[pos], "IF") && IsStrict(slice, tokens[pos + 1], "NOT") && IsStrict(slice, tokens[pos + 2], "EXISTS"))
                        pos += 3;
                    if (pos < count && tokens[pos].Kind is StrictKind.Word or StrictKind.QuotedIdentifier)
                    {
                        var tblName = UnquoteIdent(slice, tokens[pos]);
                        if (pos + 2 < count && IsStrictChar(slice, tokens[pos + 1], '.') && tokens[pos + 2].Kind is StrictKind.Word or StrictKind.QuotedIdentifier)
                        {
                            tblName = UnquoteIdent(slice, tokens[pos + 2]);
                            pos += 2;
                        }
                        definedTempTable = tblName;
                        CollectRefs(pos + 1, count);
                        refIdents.Remove(tblName);
                    }
                    return new BqStatementInfo(stmt, sliceStartOffset, sliceStartLine, sliceStartCol, endCol, BqPreambleKind.None, declaredVars, assignedVars, definedFunction, definedTempTable, refIdents, refFuncs, isProcedure);
                }
            }
        }

        CollectRefs(0, count);
        CollectNestedAssignments(0, count);
        return new BqStatementInfo(stmt, sliceStartOffset, sliceStartLine, sliceStartCol, endCol, preambleKind, declaredVars, assignedVars, definedFunction, definedTempTable, refIdents, refFuncs, isProcedure);
    }

    private enum BqExceptionBlockKind : byte { BeginBody, BeginException, If, Loop, While, Repeat, For, CaseStmt, CaseExpr }

    private static BqExceptionBlockKind? EndExceptionBlock(string sql, StrictToken token)
    {
        if (IsStrict(sql, token, "IF")) return BqExceptionBlockKind.If;
        if (IsStrict(sql, token, "CASE")) return BqExceptionBlockKind.CaseStmt;
        if (IsStrict(sql, token, "LOOP")) return BqExceptionBlockKind.Loop;
        if (IsStrict(sql, token, "WHILE")) return BqExceptionBlockKind.While;
        if (IsStrict(sql, token, "REPEAT")) return BqExceptionBlockKind.Repeat;
        if (IsStrict(sql, token, "FOR")) return BqExceptionBlockKind.For;
        return null;
    }

    private static HashSet<string> CollectStatefulSystemVariables(string slice)
    {
        var result = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (slice.IndexOf("@@", StringComparison.Ordinal) < 0)
            return result;

        if (!TryTokenizeStrict(slice, out var tokens, out _, out _))
        {
            var loose = Tokens(slice);
            for (var i = 0; i < loose.Count; i++)
            {
                var tok = loose[i];
                if (tok.Kind == Kind.Word && tok.Start >= 2 && slice[tok.Start - 1] == '@' && slice[tok.Start - 2] == '@')
                {
                    var end = tok.Start + tok.Length;
                    while (end + 1 < slice.Length && slice[end] == '.' && (char.IsAsciiLetter(slice[end + 1]) || slice[end + 1] == '_'))
                    {
                        end++;
                        while (end < slice.Length && (char.IsAsciiLetterOrDigit(slice[end]) || slice[end] == '_')) end++;
                    }
                    var sysVar = slice[(tok.Start - 2)..end];
                    if (IsStatefulBigQuerySystemVariable(sysVar, inExceptionHandler: false))
                        result.Add(sysVar.ToLowerInvariant());
                }
            }
            return result;
        }

        // Mirror ScanScript's statement-start + Depth==0 + CaseStmt/CaseExpr discipline so non-reserved column/alias
        // identifiers (`begin`, `exception`, `END loop`) cannot spoof or leak EXCEPTION handler scope.
        var blocks = new Stack<BqExceptionBlockKind>();
        var exceptionDepth = 0;
        var atStatementStart = true;

        for (var i = 0; i < tokens.Count; i++)
        {
            var tok = tokens[i];
            if (tok.Kind == StrictKind.SystemVariable)
            {
                var sysVar = slice.Substring(tok.Start, tok.Length);
                if (IsStatefulBigQuerySystemVariable(sysVar, inExceptionHandler: exceptionDepth > 0))
                    result.Add(sysVar.ToLowerInvariant());
                atStatementStart = false;
                continue;
            }

            if (tok.Kind == StrictKind.Semicolon)
            {
                atStatementStart = true;
                continue;
            }

            if (tok.Kind != StrictKind.Word)
            {
                atStatementStart = false;
                continue;
            }

            // Label on a procedural statement (`my_label: BEGIN ...` or `my_label: LOOP ...`): keep atStatementStart true.
            if (tok.Depth == 0 && atStatementStart && i + 1 < tokens.Count && IsStrictChar(slice, tokens[i + 1], ':'))
            {
                i++;
                continue;
            }

            if (tok.Depth > 0 || IsStrictQualifiedWord(slice, tokens, i))
            {
                atStatementStart = false;
                continue;
            }

            if (IsStrict(slice, tok, "BEGIN"))
            {
                var nextIsTx = i + 1 < tokens.Count
                    && tokens[i + 1].Kind == StrictKind.Word
                    && (IsStrict(slice, tokens[i + 1], "TRANSACTION") || IsStrict(slice, tokens[i + 1], "TRAN"))
                    && !(i + 2 < tokens.Count && IsStrictChar(slice, tokens[i + 2], ':'));
                if (atStatementStart && !nextIsTx)
                {
                    blocks.Push(BqExceptionBlockKind.BeginBody);
                    atStatementStart = true;
                }
                else
                {
                    atStatementStart = false;
                }
            }
            else if (atStatementStart
                && IsStrict(slice, tok, "EXCEPTION")
                && blocks.TryPeek(out var exTop) && exTop == BqExceptionBlockKind.BeginBody
                && i + 3 < tokens.Count
                && tokens[i + 1].Kind == StrictKind.Word && IsStrict(slice, tokens[i + 1], "WHEN")
                && tokens[i + 2].Kind == StrictKind.Word && IsStrict(slice, tokens[i + 2], "ERROR")
                && tokens[i + 3].Kind == StrictKind.Word && IsStrict(slice, tokens[i + 3], "THEN"))
            {
                blocks.Pop();
                blocks.Push(BqExceptionBlockKind.BeginException);
                exceptionDepth++;
                i += 3;
                atStatementStart = true;
            }
            else if (atStatementStart && IsStrict(slice, tok, "IF")) { blocks.Push(BqExceptionBlockKind.If); atStatementStart = false; }
            else if (atStatementStart && IsStrict(slice, tok, "LOOP")) { blocks.Push(BqExceptionBlockKind.Loop); atStatementStart = true; }
            else if (atStatementStart && IsStrict(slice, tok, "WHILE")) { blocks.Push(BqExceptionBlockKind.While); atStatementStart = false; }
            else if (atStatementStart && IsStrict(slice, tok, "REPEAT")) { blocks.Push(BqExceptionBlockKind.Repeat); atStatementStart = true; }
            else if (atStatementStart && IsStrict(slice, tok, "FOR")) { blocks.Push(BqExceptionBlockKind.For); atStatementStart = false; }
            else if (IsStrict(slice, tok, "CASE"))
            {
                blocks.Push(atStatementStart ? BqExceptionBlockKind.CaseStmt : BqExceptionBlockKind.CaseExpr);
                atStatementStart = false;
            }
            else if (IsStrict(slice, tok, "THEN"))
            {
                atStatementStart = blocks.TryPeek(out var thenTop) && thenTop is BqExceptionBlockKind.If or BqExceptionBlockKind.CaseStmt;
            }
            else if (IsStrict(slice, tok, "ELSE"))
            {
                atStatementStart = blocks.TryPeek(out var elseTop) && elseTop is BqExceptionBlockKind.If or BqExceptionBlockKind.CaseStmt;
            }
            else if (IsStrict(slice, tok, "DO"))
            {
                atStatementStart = blocks.TryPeek(out var doTop) && doTop is BqExceptionBlockKind.While or BqExceptionBlockKind.For;
            }
            else if (IsStrict(slice, tok, "END"))
            {
                // A CASE expression always closes with bare END, even when followed by a non-reserved alias (e.g. "END loop").
                if (blocks.TryPeek(out var top) && top == BqExceptionBlockKind.CaseExpr)
                {
                    blocks.Pop();
                }
                else if (i + 1 < tokens.Count && tokens[i + 1].Kind == StrictKind.Word && EndExceptionBlock(slice, tokens[i + 1]) is { } expected)
                {
                    if (blocks.TryPeek(out top) && top == expected) blocks.Pop();
                    i++;
                }
                else if (blocks.TryPeek(out top) && top is BqExceptionBlockKind.BeginBody or BqExceptionBlockKind.BeginException)
                {
                    if (blocks.Pop() == BqExceptionBlockKind.BeginException)
                        exceptionDepth--;
                }
                atStatementStart = false;
            }
            else
            {
                atStatementStart = false;
            }
        }

        return result;
    }

    private static bool IsStatefulBigQuerySystemVariable(string sysVar, bool inExceptionHandler)
    {
        if (string.Equals(sysVar, "@@row_count", StringComparison.OrdinalIgnoreCase)
            || string.Equals(sysVar, "@@last_job_id", StringComparison.OrdinalIgnoreCase)
            || string.Equals(sysVar, "@@script", StringComparison.OrdinalIgnoreCase)
            || sysVar.StartsWith("@@script.", StringComparison.OrdinalIgnoreCase))
            return true;

        if (!inExceptionHandler
            && (string.Equals(sysVar, "@@error", StringComparison.OrdinalIgnoreCase)
                || sysVar.StartsWith("@@error.", StringComparison.OrdinalIgnoreCase)))
            return true;

        return false;
    }
}
