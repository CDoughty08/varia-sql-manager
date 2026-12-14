namespace Varia.Backend.Language.Formatting;

/// <summary>
/// Tracks T-SQL <c>SET QUOTED_IDENTIFIER</c> state across batches and range boundaries.
/// </summary>
internal enum QuotedIdentifierState
{
    On,
    Off,
    Unknown
}

internal enum StatementRangeStatus
{
    Complete,
    Partial,
    ParseError
}

/// <summary>
/// Optional catalog table metadata supplied by a connected session (or test fixture) to
/// metadata-backed Rewrite rules (<c>qualifyColumns</c>, <c>autoGenAliases</c>,
/// <c>qualifyDefaultSchema</c>, <c>identCase</c>).
/// </summary>
internal sealed record SqlFormatCatalogTable(
    string Schema,
    string Name,
    IReadOnlyList<string> Columns,
    bool ColumnsComplete = true)
{
    private HashSet<string>? columnsIgnoreCase;

    /// <summary>Cached case-insensitive column-name set for O(1) lookups across repeated table references.</summary>
    internal HashSet<string> ColumnsIgnoreCase
    {
        get
        {
            var cached = Volatile.Read(ref columnsIgnoreCase);
            if (cached is not null) return cached;
            var built = new HashSet<string>(Columns, StringComparer.OrdinalIgnoreCase);
            return Interlocked.CompareExchange(ref columnsIgnoreCase, built, null) ?? built;
        }
    }
}

internal sealed record SqlFormatCatalogMetadata(
    string DefaultSchema,
    bool IsCaseSensitiveOrBinary,
    IReadOnlyList<SqlFormatCatalogTable> Tables,
    string? DatabaseName = null,
    bool IsPartialColumns = false)
{
    private Dictionary<(string Schema, string Name), SqlFormatCatalogTable?>? bySchemaAndName;

    public SqlFormatCatalogTable? FindTable(string? schema, string name)
    {
        EnsureIndex();
        if (!string.IsNullOrEmpty(schema))
            return bySchemaAndName!.TryGetValue((schema, name), out var exact) ? exact : null;

        if (string.IsNullOrEmpty(DefaultSchema))
            return null;

        return bySchemaAndName!.TryGetValue((DefaultSchema, name), out var inDefault) ? inDefault : null;
    }

    /// <summary>
    /// Returns the unique catalog table in <see cref="DefaultSchema"/> matching <paramref name="name"/>,
    /// or <see langword="null"/> if <see cref="DefaultSchema"/> is unknown, no table matches, or multiple
    /// colliding entries exist in <see cref="DefaultSchema"/>.
    /// </summary>
    public SqlFormatCatalogTable? FindUniqueTableInDefaultSchema(string name)
    {
        if (string.IsNullOrEmpty(DefaultSchema) || string.IsNullOrEmpty(name))
            return null;
        EnsureIndex();
        return bySchemaAndName!.TryGetValue((DefaultSchema, name), out var match) ? match : null;
    }

    private void EnsureIndex()
    {
        if (bySchemaAndName is not null) return;
        var strCmp = IsCaseSensitiveOrBinary ? StringComparer.Ordinal : StringComparer.OrdinalIgnoreCase;
        var pairCmp = new SchemaNameComparer(strCmp);
        var byPair = new Dictionary<(string Schema, string Name), SqlFormatCatalogTable?>(Tables.Count, pairCmp);

        for (var i = 0; i < Tables.Count; i++)
        {
            var t = Tables[i];
            if (string.IsNullOrEmpty(t.Schema) || string.IsNullOrEmpty(t.Name)) continue;
            var key = (t.Schema, t.Name);
            if (!byPair.TryAdd(key, t))
                byPair[key] = null; // mark ambiguous duplicate within the same schema
        }

        bySchemaAndName = byPair;
    }

    private sealed class SchemaNameComparer(StringComparer inner) : IEqualityComparer<(string Schema, string Name)>
    {
        public bool Equals((string Schema, string Name) x, (string Schema, string Name) y) =>
            inner.Equals(x.Schema, y.Schema) && inner.Equals(x.Name, y.Name);

        public int GetHashCode((string Schema, string Name) obj) =>
            HashCode.Combine(inner.GetHashCode(obj.Schema), inner.GetHashCode(obj.Name));
    }
}

internal sealed record DialectFormatOutput(
    string FormattedSql,
    IReadOnlyList<DeclaredTokenEdit> DeclaredEdits,
    IReadOnlyList<FormatSqlConflict> Conflicts,
    IReadOnlyList<FormatSqlSkippedSpan> SkippedSpans,
    IReadOnlyList<string> AmbiguousColumns,
    bool HadParseErrors,
    string? ParseErrorMessage = null,
    IReadOnlyList<FormatSqlInactiveRule>? InactiveRules = null,
    bool Aborted = false,
    string? AbortReason = null);

/// <summary>
/// Extension seam for Wave 3 dialect AST/Doc-IR formatters (<c>TsqlFormatter</c> in QOL-07b
/// and <c>BigQueryFormatter</c> in QOL-07c) plugging directly into <see cref="SqlFormatService"/>.
/// </summary>
internal interface ISqlDialectFormatter
{
    private static readonly IReadOnlySet<string> EmptyRuleSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

    SqlFormatDialect Dialect { get; }

    /// <summary>When true, <see cref="SqlFormatService"/> also delegates Layout-OFF calls to this formatter for AST-accurate in-place Casing/Normalize without modifying whitespace.</summary>
    bool SupportsLayoutOff => false;

    /// <summary>Optional rule keys not supported by this dialect formatter (reported honestly as <c>unsupportedDialect</c> when active).</summary>
    IReadOnlySet<string> UnsupportedRules => EmptyRuleSet;

    DialectFormatOutput Format(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? metadata = null);
}
