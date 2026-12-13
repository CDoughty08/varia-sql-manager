using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language.Formatting.TsqlFormatterRules;

/// <summary>
/// AST-role T-SQL casing engine (<c>[C]</c> style class).
/// Separates keyword, function, function-like keyword, literal, <c>AS</c>, data type,
/// <c>@@</c> system function, variable (<c>matchDeclaration</c>), hex/exponent, and <c>GO</c> casing,
/// and computes prevailing source keyword casing for newly inserted keywords when <c>kwCase == preserve</c>.
/// </summary>
internal sealed class TsqlCasingRules
{
    private static readonly HashSet<string> FunctionLikeKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "CAST", "CONVERT", "TRY_CAST", "TRY_CONVERT", "COALESCE", "NULLIF", "IIF", "PARSE", "TRY_PARSE"
    };

    private static readonly HashSet<string> BuiltInFunctionNames = BuildBuiltInFunctions();

    private static readonly HashSet<string> BuiltInDataTypes = BuildBuiltInDataTypes();

    private readonly SqlFormatResolvedOptions options;
    private readonly FormatEnabledClasses classes;
    private readonly IReadOnlySet<string> disabledRules;
    private readonly string prevailingKwCase;
    private readonly Dictionary<string, string> declaredVariables;

    public TsqlCasingRules(
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        IReadOnlySet<string> disabledRules,
        IList<TSqlParserToken> tokens,
        TSqlFragment? astRoot)
    {
        this.options = options;
        this.classes = classes;
        this.disabledRules = disabledRules;
        prevailingKwCase = DetectPrevailingKeywordCase(tokens);
        declaredVariables = CollectDeclaredVariables(astRoot);
    }

    public static bool IsFunctionLikeKeyword(string name) => FunctionLikeKeywords.Contains(name);
    public static bool IsBuiltInFunction(string name) => BuiltInFunctionNames.Contains(name);
    public static bool IsBuiltInDataType(string name) => BuiltInDataTypes.Contains(name);

    public string Keyword(string text, bool isInserted = false)
    {
        if (string.IsNullOrEmpty(text)) return text;

        // Multi-word keyword phrases like "GROUP BY", "LEFT JOIN", "NOT NULL" case word-by-word so overrides work per word.
        if (text.IndexOf(' ') >= 0)
        {
            var parts = text.Split(' ');
            for (var i = 0; i < parts.Length; i++)
                parts[i] = SingleKeyword(parts[i], isInserted);
            return string.Join(' ', parts);
        }

        return SingleKeyword(text, isInserted);
    }

    private string SingleKeyword(string word, bool isInserted)
    {
        if (!isInserted && (!classes.Casing || disabledRules.Contains("kwCase")))
            return word;

        if (classes.Casing && !disabledRules.Contains("kwCase")
            && options.KwCaseOverrides.TryGetValue(word, out var ov))
        {
            return ApplyCase4(word, ov);
        }

        if (isInserted)
        {
            if (classes.Casing && !disabledRules.Contains("kwCase") && options.KwCase != "preserve")
                return ApplyCase4(word, options.KwCase);

            var mode = options.InsertedKwCase == "matchPrevailing" ? prevailingKwCase : options.InsertedKwCase;
            return ApplyCase4(word, mode);
        }

        return ApplyCase4(word, options.KwCase);
    }

    public string AsKeyword(string text = "AS", bool isInserted = false)
    {
        if (!isInserted && (!classes.Casing || disabledRules.Contains("asCase")))
            return text;

        if (classes.Casing && !disabledRules.Contains("kwCase")
            && options.KwCaseOverrides.TryGetValue("AS", out var ov))
        {
            return ApplyCase4(text, ov);
        }

        if (options.AsCase == "followKw")
            return Keyword(text, isInserted);

        if (options.AsCase == "preserve")
            return isInserted ? Keyword(text, isInserted: true) : text;

        return ApplyCase4(text, options.AsCase);
    }

    public string FunctionName(string text)
    {
        if (!classes.Casing) return text;

        if (FunctionLikeKeywords.Contains(text))
        {
            if (disabledRules.Contains("fnLikeKwCase")) return text;
            var mode = options.FnLikeKwCase switch
            {
                "followKw" => options.KwCase,
                "followFn" => options.FnCase,
                _ => options.FnLikeKwCase
            };
            return ApplyCase4(text, mode);
        }

        if (BuiltInFunctionNames.Contains(text) && !disabledRules.Contains("fnCase"))
            return ApplyCase4(text, options.FnCase);

        return text;
    }

    public string FunctionLikeKeyword(string text)
    {
        if (!classes.Casing || disabledRules.Contains("fnLikeKwCase")) return text;
        var mode = options.FnLikeKwCase switch
        {
            "followKw" => options.KwCase,
            "followFn" => options.FnCase,
            _ => options.FnLikeKwCase
        };
        return ApplyCase4(text, mode);
    }

    /// <summary>
    /// Standalone <c>NULL</c> follows <c>literalCase</c>; <c>IS NULL</c> / <c>NOT NULL</c> follow <c>kwCase</c>.
    /// </summary>
    public string NullLiteral(string text, bool isInIsOrNotNull)
    {
        if (isInIsOrNotNull) return Keyword(text);
        if (!classes.Casing || disabledRules.Contains("literalCase")) return text;
        return ApplyCase3(text, options.LiteralCase);
    }

    /// <summary>Applies <c>typeCase</c> to unquoted data-type names only (never mutates inside <c>[brackets]</c>).</summary>
    public string DataType(string text, bool isQuoted)
    {
        if (isQuoted || !classes.Casing || disabledRules.Contains("typeCase")) return text;
        return ApplyCase3(text, options.TypeCase);
    }

    /// <summary><c>@@</c> system functions/globals (never Title-cased).</summary>
    public string SystemFunction(string text)
    {
        if (!classes.Casing || disabledRules.Contains("sysFnCase")) return text;
        return ApplyCase3(text, options.SysFnCase);
    }

    /// <summary>
    /// Formats a T-SQL <c>@var</c> reference according to <c>varCase</c>.
    /// Stored procedure named parameter labels (<c>@Param = expr</c>) and parameter declarations are excluded.
    /// </summary>
    public string Variable(string text, bool isExecNamedParamLabel = false)
    {
        if (isExecNamedParamLabel || !classes.Casing || disabledRules.Contains("varCase")) return text;
        return options.VarCase switch
        {
            "lower" => text.ToLowerInvariant(),
            "upper" => text.ToUpperInvariant(),
            "matchDeclaration" => declaredVariables.TryGetValue(text, out var decl) ? decl : text,
            _ => text
        };
    }

    public string NumberLiteral(string text)
    {
        if (!classes.Casing || string.IsNullOrEmpty(text)) return text;

        if (text.StartsWith("0x", StringComparison.OrdinalIgnoreCase) && !disabledRules.Contains("hexLiteralCase"))
        {
            return options.HexLiteralCase switch
            {
                "lower" => "0x" + text[2..].ToLowerInvariant(),
                "upper" => "0x" + text[2..].ToUpperInvariant(),
                _ => text
            };
        }

        if ((text.Contains('e') || text.Contains('E')) && !disabledRules.Contains("exponentCase"))
        {
            return options.ExponentCase switch
            {
                "lower" => text.Replace('E', 'e'),
                "upper" => text.Replace('e', 'E'),
                _ => text
            };
        }

        return text;
    }

    public string GoSeparator(string text)
    {
        if (!classes.Casing || disabledRules.Contains("goCase")) return text;
        return ApplyCase3(text, options.GoCase);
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

    private static string DetectPrevailingKeywordCase(IList<TSqlParserToken> tokens)
    {
        var upper = 0;
        var lower = 0;
        var cap = 0;
        for (var i = 0; i < tokens.Count; i++)
        {
            var tok = tokens[i];
            if (!IsKeywordToken(tok.TokenType)) continue;
            var t = tok.Text;
            if (string.IsNullOrEmpty(t) || t.Length < 2) continue;

            var allUpper = true;
            var allLower = true;
            for (var k = 0; k < t.Length; k++)
            {
                if (char.IsLower(t[k])) allUpper = false;
                if (char.IsUpper(t[k])) allLower = false;
            }
            if (allUpper) upper++;
            else if (allLower) lower++;
            else if (char.IsUpper(t[0])) cap++;
        }

        if (lower > upper && lower >= cap) return "lower";
        if (cap > upper && cap > lower) return "capitalize";
        return "upper";
    }

    private static bool IsKeywordToken(TSqlTokenType tt) => tt is
        TSqlTokenType.Select or TSqlTokenType.From or TSqlTokenType.Where or TSqlTokenType.Join
        or TSqlTokenType.Inner or TSqlTokenType.Left or TSqlTokenType.Right or TSqlTokenType.Full
        or TSqlTokenType.Outer or TSqlTokenType.Cross or TSqlTokenType.On or TSqlTokenType.Group
        or TSqlTokenType.By or TSqlTokenType.Having or TSqlTokenType.Order or TSqlTokenType.And
        or TSqlTokenType.Or or TSqlTokenType.Not or TSqlTokenType.In or TSqlTokenType.As
        or TSqlTokenType.Insert or TSqlTokenType.Into or TSqlTokenType.Values or TSqlTokenType.Update
        or TSqlTokenType.Set or TSqlTokenType.Delete or TSqlTokenType.Merge or TSqlTokenType.Create
        or TSqlTokenType.Alter or TSqlTokenType.Drop or TSqlTokenType.Table or TSqlTokenType.Declare
        or TSqlTokenType.Begin or TSqlTokenType.End or TSqlTokenType.If or TSqlTokenType.Else
        or TSqlTokenType.While or TSqlTokenType.Case or TSqlTokenType.When or TSqlTokenType.Then
        or TSqlTokenType.With or TSqlTokenType.Union or TSqlTokenType.Distinct or TSqlTokenType.Top;

    private static Dictionary<string, string> CollectDeclaredVariables(TSqlFragment? root)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (root is null) return map;

        var collisions = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void Record(string? name)
        {
            if (string.IsNullOrEmpty(name)) return;
            if (map.TryGetValue(name, out var existing))
            {
                if (!string.Equals(existing, name, StringComparison.Ordinal))
                    collisions.Add(name);
            }
            else
            {
                map[name] = name;
            }
        }

        // Iterative statement-tree walk (zero C# stack recursion on deeply nested IF/WHILE/BEGIN blocks).
        foreach (var stmt in EnumerateStatementsIterative(root))
        {
            switch (stmt)
            {
                case DeclareVariableStatement decl:
                    foreach (var d in decl.Declarations)
                        Record(d.VariableName?.Value);
                    break;
                case DeclareTableVariableStatement declTbl:
                    Record(declTbl.Body?.VariableName?.Value);
                    break;
                case ProcedureStatementBody proc:
                    if (proc.Parameters is not null)
                    {
                        foreach (var p in proc.Parameters)
                            Record(p.VariableName?.Value);
                    }
                    break;
                case FunctionStatementBody fn:
                    if (fn.Parameters is not null)
                    {
                        foreach (var p in fn.Parameters)
                            Record(p.VariableName?.Value);
                    }
                    if (fn.ReturnType is TableValuedFunctionReturnType tvf)
                        Record(tvf.DeclareTableVariableBody?.VariableName?.Value);
                    break;
            }
        }

        foreach (var name in collisions)
            map.Remove(name);

        return map;
    }

    internal static IEnumerable<TSqlStatement> EnumerateStatementsIterative(TSqlFragment root)
    {
        var stack = new Stack<TSqlStatement>();

        void PushList(IList<TSqlStatement>? stmts)
        {
            if (stmts is null) return;
            for (var i = stmts.Count - 1; i >= 0; i--)
                if (stmts[i] is not null) stack.Push(stmts[i]);
        }

        if (root is TSqlScript script)
        {
            for (var b = script.Batches.Count - 1; b >= 0; b--)
                PushList(script.Batches[b].Statements);
        }
        else if (root is TSqlBatch batch)
        {
            PushList(batch.Statements);
        }
        else if (root is TSqlStatement single)
        {
            stack.Push(single);
        }

        while (stack.Count > 0)
        {
            var cur = stack.Pop();
            yield return cur;

            switch (cur)
            {
                case BeginEndBlockStatement block:
                    PushList(block.StatementList?.Statements);
                    break;
                case IfStatement ifs:
                    if (ifs.ElseStatement is not null) stack.Push(ifs.ElseStatement);
                    if (ifs.ThenStatement is not null) stack.Push(ifs.ThenStatement);
                    break;
                case WhileStatement ws:
                    if (ws.Statement is not null) stack.Push(ws.Statement);
                    break;
                case TryCatchStatement tc:
                    PushList(tc.CatchStatements?.Statements);
                    PushList(tc.TryStatements?.Statements);
                    break;
                case ProcedureStatementBody proc:
                    PushList(proc.StatementList?.Statements);
                    break;
                case FunctionStatementBody fn:
                    PushList(fn.StatementList?.Statements);
                    break;
                case TriggerStatementBody trg:
                    PushList(trg.StatementList?.Statements);
                    break;
            }
        }
    }

    private static HashSet<string> BuildBuiltInFunctions()
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "COUNT", "COUNT_BIG", "SUM", "AVG", "MIN", "MAX", "LEFT", "RIGHT", "SUBSTRING",
            "LEN", "DATALENGTH", "TRIM", "LTRIM", "RTRIM", "UPPER", "LOWER", "REPLACE",
            "CHARINDEX", "PATINDEX", "CONCAT", "CONCAT_WS", "STRING_AGG", "STRING_SPLIT",
            "STRING_ESCAPE", "STUFF", "REVERSE", "REPLICATE", "SPACE", "STR", "QUOTENAME",
            "ASCII", "UNICODE", "CHAR", "NCHAR", "TRANSLATE", "FORMAT", "ISNULL", "CHOOSE",
            "GREATEST", "LEAST", "GETDATE", "GETUTCDATE", "SYSDATETIME", "SYSUTCDATETIME",
            "SYSDATETIMEOFFSET", "DATEADD", "DATEDIFF", "DATEDIFF_BIG", "DATENAME", "DATEPART",
            "DATETRUNC", "DATE_BUCKET", "DATEFROMPARTS", "DATETIME2FROMPARTS", "EOMONTH",
            "SWITCHOFFSET", "TODATETIMEOFFSET", "YEAR", "MONTH", "DAY", "ISDATE", "ISNUMERIC",
            "ROW_NUMBER", "RANK", "DENSE_RANK", "NTILE", "LAG", "LEAD", "FIRST_VALUE", "LAST_VALUE",
            "PERCENT_RANK", "CUME_DIST", "PERCENTILE_CONT", "PERCENTILE_DISC",
            "ABS", "ROUND", "CEILING", "FLOOR", "POWER", "SQRT", "SIGN", "EXP", "LOG", "LOG10",
            "PI", "RAND", "NEWID", "NEWSEQUENTIALID", "SCOPE_IDENTITY", "IDENT_CURRENT", "IDENT_INCR",
            "OBJECT_ID", "OBJECT_NAME", "OBJECT_SCHEMA_NAME", "DB_ID", "DB_NAME", "SCHEMA_ID",
            "SCHEMA_NAME", "TYPE_ID", "TYPE_NAME", "COL_LENGTH", "COL_NAME", "INDEX_COL",
            "SUSER_SNAME", "SUSER_NAME", "USER_NAME", "ORIGINAL_LOGIN", "HOST_NAME", "APP_NAME",
            "ERROR_NUMBER", "ERROR_MESSAGE", "ERROR_SEVERITY", "ERROR_STATE", "ERROR_LINE", "ERROR_PROCEDURE",
            "XACT_STATE", "JSON_VALUE", "JSON_QUERY", "JSON_MODIFY", "ISJSON", "JSON_OBJECT", "JSON_ARRAY",
            "JSON_PATH_EXISTS", "OPENJSON", "APPROX_COUNT_DISTINCT", "STDEV", "STDEVP", "VAR", "VARP",
            "GROUPING", "GROUPING_ID", "CHECKSUM", "BINARY_CHECKSUM", "HASHBYTES", "COMPRESS", "DECOMPRESS",
            "SESSION_CONTEXT", "SERVERPROPERTY", "DATABASEPROPERTYEX", "OBJECTPROPERTY", "COLUMNPROPERTY",
            "DATALENGTH", "CURRENT_TRANSACTION_ID"
        };
        foreach (var fn in TsqlCatalog.BuiltInFunctions)
            set.Add(fn.Name);
        return set;
    }

    private static HashSet<string> BuildBuiltInDataTypes()
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "INT", "INTEGER", "BIGINT", "SMALLINT", "TINYINT", "BIT",
            "DECIMAL", "DEC", "NUMERIC", "FLOAT", "REAL", "MONEY", "SMALLMONEY",
            "CHAR", "CHARACTER", "NCHAR", "VARCHAR", "NVARCHAR", "TEXT", "NTEXT",
            "BINARY", "VARBINARY", "IMAGE",
            "DATE", "TIME", "DATETIME", "DATETIME2", "SMALLDATETIME", "DATETIMEOFFSET",
            "UNIQUEIDENTIFIER", "XML", "JSON", "SYSNAME", "SQL_VARIANT",
            "GEOGRAPHY", "GEOMETRY", "HIERARCHYID", "ROWVERSION", "TIMESTAMP", "VECTOR",
            "CURSOR", "TABLE"
        };
        foreach (var dt in TsqlCatalog.DataTypes)
            set.Add(dt.Name);
        return set;
    }
}
