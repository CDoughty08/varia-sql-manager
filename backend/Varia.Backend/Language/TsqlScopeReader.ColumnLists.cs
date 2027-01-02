using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

internal static partial class TsqlScopeReader
{
    private static readonly string[] TableHints =
    [
        "FORCESEEK", "FORCESCAN", "HOLDLOCK", "INDEX", "NOEXPAND", "NOLOCK", "NOWAIT", "PAGLOCK",
        "READCOMMITTED", "READCOMMITTEDLOCK", "READPAST", "READUNCOMMITTED", "REPEATABLEREAD",
        "ROWLOCK", "SERIALIZABLE", "SNAPSHOT", "SPATIAL_WINDOW_MAX_CELLS", "TABLOCK", "TABLOCKX", "UPDLOCK", "XLOCK"
    ];

    // Incomplete DDL often has no usable syntax tree. Read the named target without
    // treating a following column list as a function call, or crossing a statement.
    private static TsqlSourceRef? DdlTarget(IList<TSqlParserToken> tokens, int start)
    {
        if (start < 0 || !IsQuotedOrPlainIdent(tokens[start])) return null;
        var parts = new List<string>(3) { TsqlCatalog.Unquote(tokens[start].Text) };
        var last = start;
        while (NextNonTrivia(tokens, last) is var dot && IsWord(tokens, dot, "."))
        {
            var part = NextNonTrivia(tokens, dot);
            if (parts.Count == 1 && IsWord(tokens, part, "."))
            {
                parts.Add("");
                part = NextNonTrivia(tokens, part);
            }
            if (parts.Count >= 3 || part < 0 || !IsQuotedOrPlainIdent(tokens[part])) return null;
            parts.Add(TsqlCatalog.Unquote(tokens[part].Text));
            last = part;
        }
        var schema = parts.Count > 1 && parts[^2].Length > 0 ? parts[^2] : null;
        return new(parts[^1], tokens[last].Text, false, "table", new(parts.Count == 3 ? parts[0] : null, schema, parts[^1]));
    }

    private static int BeforeObject(IList<TSqlParserToken> tokens, int end)
    {
        var current = end;
        while (current >= 0 && (IsQuotedOrPlainIdent(tokens[current]) || tokens[current].TokenType == TSqlTokenType.Dot))
            current = PrevNonTrivia(tokens, current);
        return current;
    }

    private static TsqlSourceRef? TriggerTarget(IList<TSqlParserToken> tokens, int batchFrom, int at)
    {
        var verb = StatementFirst(tokens, batchFrom);
        if (!IsWord(tokens, verb, "CREATE") && !IsWord(tokens, verb, "ALTER")) return null;
        var kind = NextNonTrivia(tokens, verb);
        if (IsWord(tokens, kind, "OR"))
        {
            var alter = NextNonTrivia(tokens, kind);
            if (!IsWord(tokens, alter, "ALTER")) return null;
            kind = NextNonTrivia(tokens, alter);
        }
        if (!IsWord(tokens, kind, "TRIGGER")) return null;
        for (var i = kind + 1; i < at; i++)
        {
            if (tokens[i].TokenType == TSqlTokenType.Semicolon) break;
            if (tokens[i].TokenType != TSqlTokenType.On) continue;
            var name = NextNonTrivia(tokens, i);
            if (name < 0 || name >= at || tokens[name].TokenType is TSqlTokenType.Database or TSqlTokenType.All) return null;
            return DdlTarget(tokens, name);
        }
        return null;
    }

    private static TsqlSourceRef BindTriggerSource(TsqlSourceRef source, TsqlSourceRef trigger) =>
        source.ObjectRef is { Database: null, Schema: null } name &&
        (name.Name.Equals("inserted", StringComparison.OrdinalIgnoreCase) || name.Name.Equals("deleted", StringComparison.OrdinalIgnoreCase))
            ? source with { ObjectRef = trigger.ObjectRef, Kind = "output" }
            : source;

    private static TsqlSourceRef? IndexOwner(IList<TSqlParserToken> tokens, int open, int stmtFrom)
    {
        if (open < 0) return null;
        var before = PrevNonTrivia(tokens, open);
        if (IsWord(tokens, before, "INCLUDE"))
        {
            var close = PrevNonTrivia(tokens, before);
            if (!IsWord(tokens, close, ")")) return null;
            before = PrevNonTrivia(tokens, MatchingOpenParen(tokens, close, stmtFrom));
        }
        var on = BeforeObject(tokens, before);
        if (!IsWord(tokens, on, "ON") || tokens[on].Offset < stmtFrom) return null;
        var owner = OnOwnerKind(tokens, on, stmtFrom);
        return owner >= 0 && tokens[owner].TokenType != TSqlTokenType.Trigger ? DdlTarget(tokens, NextNonTrivia(tokens, on)) : null;
    }

    private static TsqlSourceRef? IndexFilterTarget(IList<TSqlParserToken> tokens, int at, int stmtFrom)
    {
        if (!StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Create)) return null;
        for (var i = at; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
        {
            if (tokens[i].TokenType != TSqlTokenType.Where) continue;
            var close = PrevNonTrivia(tokens, i);
            return IsWord(tokens, close, ")") ? IndexOwner(tokens, MatchingOpenParen(tokens, close, stmtFrom), stmtFrom) : null;
        }
        return null;
    }

    private static TsqlSourceRef? ColumnListTarget(IList<TSqlParserToken> tokens, int at, int stmtFrom,
        TsqlSourceRef? dmlTarget, TsqlSourceRef? trigger, out IReadOnlyList<string>? hints)
    {
        hints = null;
        var type = tokens[at].TokenType;
        if (type is TSqlTokenType.LeftParenthesis or TSqlTokenType.Comma)
        {
            var open = type == TSqlTokenType.LeftParenthesis ? at : InnermostOpenParen(tokens, at, stmtFrom);
            var before = PrevNonTrivia(tokens, open);
            if (open >= 0 && before >= 0)
            {
                if (IsWord(tokens, before, "WITH") && !IsOpenJsonWithList(tokens, open, stmtFrom)
                    && ActiveClauseKeyword(tokens, before, stmtFrom) is TSqlTokenType.From or TSqlTokenType.Join)
                {
                    hints = TableHints;
                    return null;
                }
                if (IsWord(tokens, before, "UPDATE")) return trigger;
                if (IsWord(tokens, before, "INSERT") && IsWord(tokens, PrevNonTrivia(tokens, before), "THEN")) return dmlTarget;
                if (IndexOwner(tokens, open, stmtFrom) is { } index) return index;
                var references = BeforeObject(tokens, before);
                if (IsWord(tokens, references, "REFERENCES")) return DdlTarget(tokens, NextNonTrivia(tokens, references));
                if (IsWord(tokens, before, "KEY") || IsWord(tokens, before, "UNIQUE"))
                {
                    var first = StatementFirst(tokens, stmtFrom);
                    if (IsWord(tokens, first, "ALTER") && NextNonTrivia(tokens, first) is var table && IsWord(tokens, table, "TABLE"))
                        return DdlTarget(tokens, NextNonTrivia(tokens, table));
                }
            }
        }
        // ALTER COLUMN can begin a separate statement in the lexical fallback.
        var column = at;
        if (type == TSqlTokenType.Comma && IsTopLevel(tokens, at, stmtFrom))
        {
            while (column >= 0 && tokens[column].Offset >= stmtFrom &&
                (IsQuotedOrPlainIdent(tokens[column]) || tokens[column].TokenType == TSqlTokenType.Comma))
                column = PrevNonTrivia(tokens, column);
        }
        if (IsWord(tokens, column, "EXISTS") && IsWord(tokens, PrevNonTrivia(tokens, column), "IF"))
            column = PrevNonTrivia(tokens, PrevNonTrivia(tokens, column));
        if (!IsWord(tokens, column, "COLUMN")) return null;
        var operation = PrevNonTrivia(tokens, column);
        if (!IsWord(tokens, operation, "ALTER") && !IsWord(tokens, operation, "DROP")) return null;
        var owner = BeforeObject(tokens, PrevNonTrivia(tokens, operation));
        return IsWord(tokens, owner, "TABLE") && IsWord(tokens, PrevNonTrivia(tokens, owner), "ALTER")
            ? DdlTarget(tokens, NextNonTrivia(tokens, owner)) : null;
    }
}
