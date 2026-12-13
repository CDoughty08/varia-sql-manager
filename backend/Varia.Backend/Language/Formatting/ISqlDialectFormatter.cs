namespace Varia.Backend.Language.Formatting;

/// <summary>
/// Optional catalog table metadata supplied by a connected session (or test fixture) to
/// metadata-backed Rewrite rules (<c>qualifyColumns</c>, <c>autoGenAliases</c>,
/// <c>qualifyDefaultSchema</c>, <c>identCase</c>).
/// </summary>
internal sealed record SqlFormatCatalogTable(
    string Schema,
    string Name,
    IReadOnlyList<string> Columns);

internal sealed record SqlFormatCatalogMetadata(
    string DefaultSchema,
    bool IsCaseSensitiveOrBinary,
    IReadOnlyList<SqlFormatCatalogTable> Tables)
{
    public SqlFormatCatalogTable? FindTable(string? schema, string name)
    {
        var effectiveSchema = string.IsNullOrEmpty(schema) ? DefaultSchema : schema;
        var cmp = IsCaseSensitiveOrBinary ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;
        for (var i = 0; i < Tables.Count; i++)
        {
            var t = Tables[i];
            if (string.Equals(t.Name, name, cmp) && string.Equals(t.Schema, effectiveSchema, cmp))
                return t;
        }
        if (string.IsNullOrEmpty(schema))
        {
            // Fallback to first matching table name across schemas if default schema had no hit
            SqlFormatCatalogTable? match = null;
            for (var i = 0; i < Tables.Count; i++)
            {
                if (string.Equals(Tables[i].Name, name, cmp))
                {
                    if (match is not null) return null; // ambiguous across schemas
                    match = Tables[i];
                }
            }
            return match;
        }
        return null;
    }
}

internal sealed record DialectFormatOutput(
    string FormattedSql,
    IReadOnlyList<DeclaredTokenEdit> DeclaredEdits,
    IReadOnlyList<FormatSqlConflict> Conflicts,
    IReadOnlyList<FormatSqlSkippedSpan> SkippedSpans,
    IReadOnlyList<string> AmbiguousColumns,
    bool HadParseErrors,
    string? ParseErrorMessage = null);

/// <summary>
/// Extension seam for Wave 3 dialect AST/Doc-IR formatters (<c>TsqlFormatter</c> in QOL-07b
/// and <c>BigQueryFormatter</c> in QOL-07c) plugging directly into <see cref="SqlFormatService"/>.
/// </summary>
internal interface ISqlDialectFormatter
{
    SqlFormatDialect Dialect { get; }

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
