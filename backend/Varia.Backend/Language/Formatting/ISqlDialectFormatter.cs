namespace Varia.Backend.Language.Formatting;

/// <summary>
/// Tracks T-SQL <c>SET QUOTED_IDENTIFIER</c> state across batches and range boundaries (shared with PR #986).
/// </summary>
internal enum QuotedIdentifierState
{
    On,
    Off,
    Unknown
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
    bool ColumnsComplete = true);

internal sealed record SqlFormatCatalogMetadata(
    string DefaultSchema,
    bool IsCaseSensitiveOrBinary,
    IReadOnlyList<SqlFormatCatalogTable> Tables)
{
    private Dictionary<(string Schema, string Name), SqlFormatCatalogTable?>? bySchemaAndName;
    private Dictionary<string, SqlFormatCatalogTable?>? uniqueInDefaultSchema;

    public SqlFormatCatalogTable? FindTable(string? schema, string name)
    {
        EnsureIndex();
        var effectiveSchema = string.IsNullOrEmpty(schema) ? DefaultSchema : schema;
        if (string.IsNullOrEmpty(effectiveSchema)) return null;
        return bySchemaAndName!.TryGetValue((effectiveSchema, name), out var exact) ? exact : null;
    }

    public SqlFormatCatalogTable? FindUniqueTableInDefaultSchema(string name)
    {
        EnsureIndex();
        if (string.IsNullOrEmpty(DefaultSchema)) return null;
        return uniqueInDefaultSchema!.TryGetValue(name, out var found) ? found : null;
    }

    private void EnsureIndex()
    {
        if (bySchemaAndName is not null) return;
        var strCmp = IsCaseSensitiveOrBinary ? StringComparer.Ordinal : StringComparer.OrdinalIgnoreCase;
        var pairCmp = new SchemaNameComparer(strCmp);
        var byPair = new Dictionary<(string Schema, string Name), SqlFormatCatalogTable?>(Tables.Count, pairCmp);
        var byDefault = new Dictionary<string, SqlFormatCatalogTable?>(Tables.Count, strCmp);

        for (var i = 0; i < Tables.Count; i++)
        {
            var t = Tables[i];
            if (!byPair.TryAdd((t.Schema, t.Name), t))
                byPair[(t.Schema, t.Name)] = null; // mark duplicate (schema, name) ambiguous
            if (!string.IsNullOrEmpty(DefaultSchema) && strCmp.Equals(t.Schema, DefaultSchema))
            {
                if (!byDefault.TryAdd(t.Name, t))
                    byDefault[t.Name] = null; // mark ambiguous within default schema
            }
        }

        uniqueInDefaultSchema = byDefault;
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
