using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language.Formatting.TsqlFormatterRules;

internal enum TsqlIdentifierRole
{
    ServerOrDatabase,
    Schema,
    Table,
    Column,
    Alias,
    CteDefinition,
    DdlDefinition,
    DataType,
    TempTable,
    Variable,
    Other
}

/// <summary>
/// Pure T-SQL identifier quoting (<c>sqlBrackets</c> + <c>bracketSchema</c>/<c>bracketTableCol</c>/<c>bracketAlias</c>),
/// double-quote normalization, reserved-word protection, and metadata-backed <c>identCase</c> (<c>[R, meta]</c>).
/// </summary>
internal sealed class TsqlIdentifierRules
{
    internal static readonly HashSet<string> ReservedWords = BuildReservedWords();

    private readonly SqlFormatResolvedOptions options;
    private readonly FormatEnabledClasses classes;
    private readonly IReadOnlySet<string> disabledRules;
    private readonly string sentinelPrefix;
    private readonly SqlFormatCatalogMetadata? metadata;
    private readonly TsqlCasingRules casing;
    private readonly List<DeclaredTokenEdit> declaredEdits;
    private readonly IList<TSqlParserToken>? tokens;
    private readonly Func<int, QuotedIdentifierState>? getQuotedIdentifierState;
    private bool metadataSuppressed;

    public void SuppressMetadata() => metadataSuppressed = true;

    public TsqlIdentifierRules(
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        IReadOnlySet<string> disabledRules,
        string sentinelPrefix,
        SqlFormatCatalogMetadata? metadata,
        TsqlCasingRules casing,
        List<DeclaredTokenEdit> declaredEdits,
        IList<TSqlParserToken>? tokens = null,
        Func<int, QuotedIdentifierState>? getQuotedIdentifierState = null)
    {
        this.options = options;
        this.classes = classes;
        this.disabledRules = disabledRules;
        this.sentinelPrefix = sentinelPrefix;
        this.metadata = metadata;
        this.casing = casing;
        this.declaredEdits = declaredEdits;
        this.tokens = tokens;
        this.getQuotedIdentifierState = getQuotedIdentifierState;
    }

    private bool IsProtectedDoubleQuotedToken(Identifier ident)
    {
        if (ident.QuoteType != QuoteType.DoubleQuote)
        {
            if (tokens is null || ident.FirstTokenIndex < 0 || ident.FirstTokenIndex >= tokens.Count)
                return false;
            if (tokens[ident.FirstTokenIndex].TokenType != TSqlTokenType.AsciiStringOrQuotedIdentifier)
                return false;
        }
        if (getQuotedIdentifierState is null) return false;
        return getQuotedIdentifierState(ident.FirstTokenIndex) != QuotedIdentifierState.On;
    }

    public bool IdentCaseActive =>
        !metadataSuppressed
        && classes.Rewrite
        && !disabledRules.Contains("identCase")
        && options.IdentCase != "preserve"
        && metadata is not null
        && !metadata.IsCaseSensitiveOrBinary;

    public static bool IsReservedWord(string name) => ReservedWords.Contains(name);

    public static bool IsLegalUnquotedIdentifier(string bare)
    {
        if (string.IsNullOrEmpty(bare)) return false;
        if (ReservedWords.Contains(bare)) return false;
        var first = bare[0];
        if (!(char.IsLetter(first) || first == '_')) return false;
        for (var i = 1; i < bare.Length; i++)
        {
            var ch = bare[i];
            if (!(char.IsLetterOrDigit(ch) || ch is '_' or '$' or '#')) return false;
        }
        return true;
    }

    public static bool IsTempName(string bare) =>
        bare.Length > 0 && bare[0] == '#';

    public static string Bracket(string bare) =>
        "[" + bare.Replace("]", "]]", StringComparison.Ordinal) + "]";

    public static string RawIdentifierText(Identifier ident) => ident.QuoteType switch
    {
        QuoteType.SquareBracket => Bracket(ident.Value),
        QuoteType.DoubleQuote => "\"" + ident.Value.Replace("\"", "\"\"", StringComparison.Ordinal) + "\"",
        _ => ident.Value
    };

    /// <summary>Formats an <see cref="Identifier"/> applying <c>identCase</c> and <c>sqlBrackets</c> cleanly.</summary>
    public string FormatIdentifier(
        Identifier ident,
        TsqlIdentifierRole role,
        string? rawSourceText = null,
        string? catalogSpelling = null)
    {
        var origRaw = rawSourceText ?? RawIdentifierText(ident);
        var bare = ident.Value;

        if (string.IsNullOrEmpty(bare)
            || (!string.IsNullOrEmpty(sentinelPrefix) && bare.Contains(sentinelPrefix, StringComparison.Ordinal)))
        {
            return origRaw;
        }

        // Temp tables (`#t`, `##t`) and variables (`@x`) are never bracket-stripped or identCase-mutated.
        if (role is TsqlIdentifierRole.TempTable or TsqlIdentifierRole.Variable || IsTempName(bare) || bare[0] == '@')
        {
            return origRaw;
        }

        // Never rewrite double-quoted / AsciiStringOrQuotedIdentifier tokens when QUOTED_IDENTIFIER state is OFF or unknown.
        if (IsProtectedDoubleQuotedToken(ident))
        {
            return origRaw;
        }

        var isQuoted = ident.QuoteType != QuoteType.NotQuoted;

        // Data-type identifier (e.g. `[int]` or `INT`)
        if (role == TsqlIdentifierRole.DataType)
        {
            if (isQuoted
                && classes.Normalize
                && !disabledRules.Contains("sqlBrackets")
                && options.SqlBrackets == "strip"
                && TsqlCasingRules.IsBuiltInDataType(bare))
            {
                var stripped = casing.DataType(bare, isQuoted: false);
                declaredEdits.Add(new DeclaredTokenEdit("normalize", "sqlBrackets", origRaw, stripped));
                return stripped;
            }

            if (isQuoted)
            {
                // Never case inside [brackets] or "quotes"; normalize double quotes if sqlBrackets is active
                if (ident.QuoteType == QuoteType.DoubleQuote
                    && classes.Normalize
                    && !disabledRules.Contains("sqlBrackets")
                    && options.SqlBrackets is "always" or "strip")
                {
                    var normalized = Bracket(bare);
                    declaredEdits.Add(new DeclaredTokenEdit("normalize", "sqlBrackets", origRaw, normalized));
                    return normalized;
                }
                return origRaw;
            }

            return casing.DataType(bare, isQuoted: false);
        }

        // Step 1: Metadata-backed identCase (`[R, meta]`) — NEVER mutates quoted/bracketed names,
        // aliases, CTE definitions, DDL/proc/function/trigger/view definitions, or proc params!
        var updatedBare = bare;
        var identCaseChanged = false;
        if (IdentCaseActive && !isQuoted && IsIdentCaseTargetEnabled(role))
        {
            var cased = ComputeIdentCase(bare, catalogSpelling);
            if (!string.Equals(cased, bare, StringComparison.Ordinal))
            {
                updatedBare = cased;
                identCaseChanged = true;
            }
        }

        // Step 2: Pure quoting (`sqlBrackets`: preserve | always | strip) + `"quoted"` -> `[bracketed]`
        var finalText = isQuoted ? origRaw : updatedBare;
        var bracketsChanged = false;

        if (classes.Normalize && !disabledRules.Contains("sqlBrackets") && options.SqlBrackets != "preserve")
        {
            if (options.SqlBrackets == "strip")
            {
                if (isQuoted)
                {
                    // Guard 2nd-pass idempotence: never strip brackets when identCase is active for this role
                    // and stripping would expose an unquoted identifier whose spelling differs from identCase
                    // (pass 1 protects quoted identifiers from identCase, whereas pass 2 would mutate it!).
                    var wouldMutateOnPass2 = IdentCaseActive
                        && IsIdentCaseTargetEnabled(role)
                        && !string.Equals(ComputeIdentCase(updatedBare, catalogSpelling), updatedBare, StringComparison.Ordinal);

                    if (IsLegalUnquotedIdentifier(updatedBare) && !wouldMutateOnPass2)
                    {
                        finalText = updatedBare;
                        bracketsChanged = true;
                    }
                    else if (ident.QuoteType == QuoteType.DoubleQuote)
                    {
                        finalText = Bracket(updatedBare);
                        bracketsChanged = true;
                    }
                }
            }
            else if (options.SqlBrackets == "always")
            {
                var shouldBracket = ShouldBracketForRole(role);
                if (shouldBracket)
                {
                    var candidate = Bracket(updatedBare);
                    if (!string.Equals(candidate, origRaw, StringComparison.Ordinal))
                    {
                        finalText = candidate;
                        bracketsChanged = true;
                    }
                }
                else if (ident.QuoteType == QuoteType.DoubleQuote)
                {
                    finalText = Bracket(updatedBare);
                    bracketsChanged = true;
                }
            }
        }

        // Record at most ONE net DeclaredTokenEdit matching the exact original -> final token transition.
        if (!string.Equals(origRaw, finalText, StringComparison.Ordinal))
        {
            if (identCaseChanged && bracketsChanged)
            {
                declaredEdits.Add(new DeclaredTokenEdit("rewrite", "identCase+sqlBrackets", origRaw, finalText));
            }
            else if (identCaseChanged)
            {
                declaredEdits.Add(new DeclaredTokenEdit("rewrite", "identCase", origRaw, finalText));
            }
            else if (bracketsChanged)
            {
                declaredEdits.Add(new DeclaredTokenEdit("normalize", "sqlBrackets", origRaw, finalText));
            }
        }

        return finalText;
    }

    private string ComputeIdentCase(string bare, string? catalogSpelling) => options.IdentCase switch
    {
        "lower" => bare.ToLowerInvariant(),
        "upper" => bare.ToUpperInvariant(),
        "matchCatalog" => !string.IsNullOrEmpty(catalogSpelling) ? catalogSpelling : bare,
        _ => bare
    };

    /// <summary>Formats a newly synthesized identifier (e.g. from <c>qualifyDefaultSchema</c> or <c>autoGenAliases</c>).</summary>
    public string FormatInsertedIdentifier(string bare, TsqlIdentifierRole role)
    {
        if (string.IsNullOrEmpty(bare)) return bare;
        if (IsTempName(bare) || bare[0] == '@') return bare;

        var effective = bare;
        if (IdentCaseActive && IsIdentCaseTargetEnabled(role))
        {
            effective = options.IdentCase switch
            {
                "lower" => bare.ToLowerInvariant(),
                "upper" => bare.ToUpperInvariant(),
                _ => bare
            };
        }

        if (!IsLegalUnquotedIdentifier(effective))
            return Bracket(effective);

        if (classes.Normalize && !disabledRules.Contains("sqlBrackets") && options.SqlBrackets == "always" && ShouldBracketForRole(role))
            return Bracket(effective);

        return effective;
    }

    private bool IsIdentCaseTargetEnabled(TsqlIdentifierRole role) => role switch
    {
        TsqlIdentifierRole.Schema => options.IdentCaseTargets.Schemas,
        TsqlIdentifierRole.Table => options.IdentCaseTargets.Tables,
        TsqlIdentifierRole.Column => options.IdentCaseTargets.Columns,
        _ => false
    };

    private bool ShouldBracketForRole(TsqlIdentifierRole role) => role switch
    {
        TsqlIdentifierRole.ServerOrDatabase or TsqlIdentifierRole.Schema => options.BracketSchema,
        TsqlIdentifierRole.Table or TsqlIdentifierRole.Column or TsqlIdentifierRole.CteDefinition or TsqlIdentifierRole.DdlDefinition => options.BracketTableCol,
        TsqlIdentifierRole.Alias => options.BracketAlias,
        _ => false
    };

    private static HashSet<string> BuildReservedWords()
    {
        var set = new HashSet<string>(TsqlCatalog.ReservedKeywords, StringComparer.OrdinalIgnoreCase);
        // Ensure full SQL Server reserved word coverage (including future/ODBC/T-SQL reserved keywords)
        string[] extra =
        [
            "ADD", "ALL", "ALTER", "AND", "ANY", "AS", "ASC", "AUTHORIZATION", "BACKUP", "BEGIN",
            "BETWEEN", "BREAK", "BROWSE", "BULK", "BY", "CASCADE", "CASE", "CHECK", "CHECKPOINT",
            "CLOSE", "CLUSTERED", "COALESCE", "COLLATE", "COLUMN", "COMMIT", "COMPUTE", "CONSTRAINT",
            "CONTAINS", "CONTAINSTABLE", "CONTINUE", "CONVERT", "CREATE", "CROSS", "CURRENT",
            "CURRENT_DATE", "CURRENT_TIME", "CURRENT_TIMESTAMP", "CURRENT_USER", "CURSOR", "DATABASE",
            "DBCC", "DEALLOCATE", "DECLARE", "DEFAULT", "DELETE", "DENY", "DESC", "DISK", "DISTINCT",
            "DISTRIBUTED", "DOUBLE", "DROP", "DUMP", "ELSE", "END", "ERRLVL", "ESCAPE", "EXCEPT",
            "EXEC", "EXECUTE", "EXISTS", "EXIT", "EXTERNAL", "FETCH", "FILE", "FILLFACTOR", "FOR",
            "FOREIGN", "FREETEXT", "FREETEXTTABLE", "FROM", "FULL", "FUNCTION", "GO", "GOTO", "GRANT",
            "GROUP", "HAVING", "HOLDLOCK", "IDENTITY", "IDENTITY_INSERT", "IDENTITYCOL", "IF", "IN",
            "INDEX", "INNER", "INSERT", "INTERSECT", "INTO", "IS", "JOIN", "KEY", "KILL", "LEFT",
            "LIKE", "LINENO", "LOAD", "MERGE", "NATIONAL", "NOCHECK", "NONCLUSTERED", "NOT", "NULL",
            "NULLIF", "OF", "OFF", "OFFSETS", "ON", "OPEN", "OPENDATASOURCE", "OPENQUERY", "OPENROWSET",
            "OPENXML", "OPTION", "OR", "ORDER", "OUTER", "OVER", "PERCENT", "PIVOT", "PLAN",
            "PRECISION", "PRIMARY", "PRINT", "PROC", "PROCEDURE", "PUBLIC", "RAISERROR", "READ",
            "READTEXT", "RECONFIGURE", "REFERENCES", "REPLICATION", "RESTORE", "RESTRICT", "RETURN",
            "REVERT", "REVOKE", "RIGHT", "ROLLBACK", "ROWCOUNT", "ROWGUIDCOL", "RULE", "SAVE",
            "SCHEMA", "SECURITYAUDIT", "SELECT", "SEMANTICKEYPHRASETABLE",
            "SEMANTICSIMILARITYDETAILSTABLE", "SEMANTICSIMILARITYTABLE", "SESSION_USER", "SET",
            "SETUSER", "SHUTDOWN", "SOME", "STATISTICS", "SYSTEM_USER", "TABLE", "TABLESAMPLE",
            "TEXTSIZE", "THEN", "TO", "TOP", "TRAN", "TRANSACTION", "TRIGGER", "TRUNCATE",
            "TRY_CAST", "TRY_CONVERT", "TRY_PARSE", "TSEQUAL", "UNION", "UNIQUE", "UNPIVOT", "UPDATE",
            "UPDATETEXT", "USE", "USER", "VALUES", "VARYING", "VIEW", "WAITFOR", "WHEN", "WHERE",
            "WHILE", "WINDOW", "WITH", "WITHIN", "WRITETEXT",
            "APPLY", "AT", "CAST", "IIF", "MATCHED", "OFFSET", "OPENJSON", "OUTPUT", "PARSE",
            "READONLY", "THROW"
        ];
        foreach (var w in extra) set.Add(w);
        return set;
    }
}
