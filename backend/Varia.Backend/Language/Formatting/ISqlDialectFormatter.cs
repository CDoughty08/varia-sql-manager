namespace Varia.Backend.Language.Formatting;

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
    private Dictionary<(string Schema, string Name), SqlFormatCatalogTable>? bySchemaAndName;
    private Dictionary<string, SqlFormatCatalogTable?>? uniqueByName;

    public SqlFormatCatalogTable? FindTable(string? schema, string name)
    {
        EnsureIndex();
        var effectiveSchema = string.IsNullOrEmpty(schema) ? DefaultSchema : schema;
        if (bySchemaAndName!.TryGetValue((effectiveSchema, name), out var exact))
            return exact;

        if (string.IsNullOrEmpty(schema) && uniqueByName!.TryGetValue(name, out var fallback))
            return fallback; // null sentinel indicates ambiguity across schemas

        return null;
    }

    private void EnsureIndex()
    {
        if (bySchemaAndName is not null) return;
        var strCmp = IsCaseSensitiveOrBinary ? StringComparer.Ordinal : StringComparer.OrdinalIgnoreCase;
        var pairCmp = new SchemaNameComparer(strCmp);
        var byPair = new Dictionary<(string Schema, string Name), SqlFormatCatalogTable>(Tables.Count, pairCmp);
        var byName = new Dictionary<string, SqlFormatCatalogTable?>(Tables.Count, strCmp);

        for (var i = 0; i < Tables.Count; i++)
        {
            var t = Tables[i];
            byPair.TryAdd((t.Schema, t.Name), t);
            if (!byName.TryAdd(t.Name, t))
                byName[t.Name] = null; // mark ambiguous across schemas
        }

        uniqueByName = byName;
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
    bool Aborted = false,
    string? AbortReason = null);

/// <summary>
/// Extension seam for Wave 3 dialect AST/Doc-IR formatters (<c>TsqlFormatter</c> in QOL-07b
/// and <c>BigQueryFormatter</c> in QOL-07c) plugging directly into <see cref="SqlFormatService"/>.
/// </summary>
internal interface ISqlDialectFormatter
{
    SqlFormatDialect Dialect { get; }

    /// <summary>When true, <see cref="SqlFormatService"/> also delegates Layout-OFF calls to this formatter for AST-accurate in-place Casing/Normalize without modifying whitespace.</summary>
    bool SupportsLayoutOff => false;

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
