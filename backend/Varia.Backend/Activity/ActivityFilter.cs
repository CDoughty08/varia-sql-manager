namespace Varia.Backend.Activity;

/// <summary>A column value filter, as src/shared/activity/schema.ts declares it.</summary>
// Members are nullable for the wire: JSON can send null for any of them, and Compile refuses it as zod does.
internal sealed record ActivityColumnFilterDto(string? Column, List<string?>? Values = null, bool? Blanks = null, bool? NonBlanks = null, bool? Exclude = null);

/// <summary>The monitor's filter for one table (the live layer's `args.activity`): Sessions' view chip and toggles, Recent Expensive
/// Queries' Varia's own, the filter box, the column value filters, Resource Waits' Hide benign waits, and Data File I/O's chip and
/// latency thresholds.</summary>
internal sealed record ActivityFilterDto(string? Table, string? View = null, bool? ShowSystem = null, bool? ShowVaria = null, string? Text = null, List<ActivityColumnFilterDto?>? ColumnFilters = null,
    bool? HideBenign = null, string? FileView = null, int? LatencyWarningMs = null, int? LatencyErrorMs = null);

/// <summary>What Sessions' view chips and toggles test about a session, which the sessions probe works out per row.</summary>
internal readonly record struct SessionFacts(bool System = false, bool VariaPool = false, bool Active = false, bool Blocked = false, bool Blocking = false,
    bool IdleOpenTransaction = false, bool RollingBack = false);

/// <summary>What Data File I/O's chips test about a file: its type ('rows', 'log', ...) and whether its read or write latency
/// reached the warning threshold.</summary>
internal readonly record struct FileFacts(string? Type = null, bool OverThreshold = false);

/// <summary>The filter engine: one validated filter, applied to each row of a sample in memory, so the SQL never changes.
/// Columns, bounds and view ids come from the catalogue; a filter that breaks one is refused as INVALID_PARAMS, as zod
/// refuses it in main.</summary>
internal sealed class ActivityFilter
{
    private const int MaxColumnId = 64;
    private readonly string? view;
    private readonly bool showSystem;
    private readonly string? text;
    private readonly bool hideBenign;
    private readonly string? fileView;
    private readonly IReadOnlyList<string> textColumns;
    private readonly IReadOnlyList<(string Column, HashSet<string> Values, bool Blanks, bool NonBlanks, bool Exclude)> columns;

    private ActivityFilter(string table, string? view, bool showSystem, bool showVaria, string? text, bool hideBenign, IReadOnlyList<string> textColumns,
        IReadOnlyList<(string, HashSet<string>, bool, bool, bool)> columns, string? fileView)
    {
        this.fileView = fileView;
        this.hideBenign = hideBenign;
        Table = table;
        this.view = view;
        this.showSystem = showSystem;
        ShowVaria = showVaria;
        this.text = text;
        this.textColumns = textColumns;
        this.columns = columns;
    }

    public string Table { get; }
    /// <summary>Whether Varia's own sessions or queries show: Sessions' rows test it here, and Recent Expensive Queries ranks without them.</summary>
    public bool ShowVaria { get; }
    /// <summary>Data File I/O's latency thresholds in ms: the filter's, else the catalogue's defaults.</summary>
    public int LatencyWarningMs { get; private init; }
    public int LatencyErrorMs { get; private init; }

    private static RequestException Invalid(string message) => new("INVALID_PARAMS", message);

    public static ActivityFilter Compile(ActivityCatalog catalog, ActivityFilterDto dto)
    {
        if (dto.Table is null || !catalog.Tables.TryGetValue(dto.Table, out var table)) throw Invalid("Unknown Activity Monitor table.");
        var sessions = dto.Table == "sessions";
        if (!sessions && (dto.View is not null || dto.ShowSystem is not null)) throw Invalid("Only Sessions takes a view or system sessions.");
        if (!sessions && dto.Table != "recentQueries" && dto.ShowVaria is not null) throw Invalid("Only Sessions and Recent Expensive Queries take Varia's own.");
        if (dto.View is not null && !catalog.Views.Contains(dto.View)) throw Invalid("Unknown Activity Monitor view.");
        var waits = catalog.HideBenignTables.Contains(dto.Table);
        if (!waits && dto.HideBenign is not null) throw Invalid("Only Resource Waits takes Hide benign waits.");
        var files = dto.Table == "files";
        if (!files && (dto.FileView is not null || dto.LatencyWarningMs is not null || dto.LatencyErrorMs is not null)) throw Invalid("Only Data File I/O takes a file view or latency thresholds.");
        if (dto.FileView is not null && !catalog.FileViews.Contains(dto.FileView)) throw Invalid("Unknown Data File I/O view.");
        var maxLatency = catalog.Limit("fileLatencyMs");
        if (dto.LatencyWarningMs is < 1 || dto.LatencyWarningMs > maxLatency || dto.LatencyErrorMs is < 1 || dto.LatencyErrorMs > maxLatency) throw Invalid("A latency threshold is out of range.");
        if (dto.Text is { } search && search.Length > catalog.Limit("filterText")) throw Invalid("The filter text is too long.");
        var filters = dto.ColumnFilters ?? [];
        if (filters.Count > catalog.Limit("columnFilters")) throw Invalid("Too many column filters.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var compiled = new List<(string, HashSet<string>, bool, bool, bool)>();
        foreach (var filter in filters)
        {
            if (filter?.Column is not { Length: > 0 and <= MaxColumnId } || !table.FacetColumns.Contains(filter.Column)) throw Invalid("The column has no value filter.");
            if (!seen.Add(filter.Column)) throw Invalid("One filter per column.");
            var values = filter.Values ?? [];
            if (values.Any(value => value is null)) throw Invalid("A filter value cannot be null.");
            if (values.Count > catalog.Limit("columnFilterValues") || values.Any(value => value!.Length > catalog.Limit("columnFilterChars"))) throw Invalid("Too many or too long filter values.");
            if (values.Count == 0 && filter.Blanks != true && filter.NonBlanks != true) throw Invalid("A column filter needs a value, (Blanks) or (Non-blanks).");
            // Excluding: the values named are left out and every other non-blank value passes (a funnel unticking a few of the
            // most frequent values keeps the ones it never listed).
            if (filter.Exclude == true && (values.Count == 0 || filter.NonBlanks == true)) throw Invalid("An excluding filter names values, without (Non-blanks).");
            compiled.Add((filter.Column, values.Select(value => value!).ToHashSet(StringComparer.Ordinal), filter.Blanks == true, filter.NonBlanks == true, filter.Exclude == true));
        }
        var textColumns = table.Columns.Where(column => table.TextColumns.Contains(column.Id)).Select(column => column.Id).ToList();
        return new(dto.Table, sessions ? dto.View ?? "all" : null, dto.ShowSystem == true, dto.ShowVaria == true, string.IsNullOrEmpty(dto.Text) ? null : dto.Text,
            waits && (dto.HideBenign ?? catalog.HideBenignDefault), textColumns, compiled, files ? dto.FileView ?? "all" : null)
        {
            LatencyWarningMs = dto.LatencyWarningMs ?? catalog.FileLatency.Warning,
            LatencyErrorMs = dto.LatencyErrorMs ?? catalog.FileLatency.Error
        };
    }

    /// <summary>Whether a row passes. <paramref name="cell"/> gives a column's text as the grid shows it (null for NULL);
    /// <paramref name="facts"/> matter only for Processes, <paramref name="benign"/> (a benign wait type, or a benign
    /// category) only for Resource Waits, and <paramref name="file"/> only for Data File I/O.</summary>
    public bool Matches(Func<string, string?> cell, SessionFacts facts = default, bool benign = false, FileFacts file = default)
    {
        if (!Shows(facts, benign, file)) return false;
        if (text is not null && !textColumns.Any(column => cell(column)?.Contains(text, StringComparison.OrdinalIgnoreCase) == true)) return false;
        foreach (var (column, values, blanks, nonBlanks, exclude) in columns)
        {
            var value = cell(column);
            var blank = string.IsNullOrEmpty(value);
            if (!(blank ? blanks : exclude ? !values.Contains(value!) : nonBlanks || values.Contains(value!))) return false;
        }
        return true;
    }

    /// <summary>Whether a row passes the view chip and toggles (and Hide benign waits), before the filter box and the column
    /// value filters: the rows a table's facets count, so the values offered are ones the grid can show, and a column's own
    /// value filter never empties its list.</summary>
    public bool Shows(SessionFacts facts = default, bool benign = false, FileFacts file = default)
    {
        if (benign && hideBenign) return false;
        if (fileView is not null)
            return fileView switch
            {
                "rows" => file.Type == "rows",
                "log" => file.Type == "log",
                "overThreshold" => file.OverThreshold,
                _ => true
            };
        if (view is null) return true;
        if (facts.System && !showSystem || facts.VariaPool && !ShowVaria) return false;
        return view switch
        {
            "active" => facts.Active,
            "blocked" => facts.Blocked,
            "blocking" => facts.Blocking,
            "idleOpenTransaction" => facts.IdleOpenTransaction,
            "rollingBack" => facts.RollingBack,
            _ => true
        };
    }
}
