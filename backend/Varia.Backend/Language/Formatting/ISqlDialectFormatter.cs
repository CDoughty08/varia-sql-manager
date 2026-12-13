namespace Varia.Backend.Language.Formatting;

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
        CancellationToken cancellationToken);
}
