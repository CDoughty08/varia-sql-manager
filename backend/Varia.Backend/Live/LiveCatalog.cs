using System.Text.Json;
using System.Text.Json.Serialization;

namespace Varia.Backend.Live;

internal sealed record LiveIntervalJson(int Default, int Min, int Max);
internal sealed record LiveIntervalBoundsJson(int Min, int Max);
/// <summary>Counter is how Live/LiveDeltas.cs turns raw values into samples: gauge, rate, msPerSecond, ratio or cpuPercent.</summary>
internal sealed record LiveSeriesJson(string Id, string Unit, string Label, string Counter = "gauge");
/// <summary>Role tone marks the row's tone column (the table's last), and role hidden an identity column the owner's actions
/// read (after the shown columns, before the tone): stored with that role, so the grid hides it and Copy and Save leave it
/// out.</summary>
internal sealed record LiveColumnJson(string Id, string Name, string DataType, string? Role = null)
{
    /// <summary>Whether a sort or filter may name the column, and a filter's text match it: every column but the tone. A hidden
    /// column is data here, so a probe's filter box may still match it (Job History's full job reference).</summary>
    public static bool IsData(LiveColumnJson column) => column.Role != "tone";
}
/// <summary>Settle: an append id counts as settled once first seen at least Ticks ticks and Ms milliseconds ago.</summary>
internal sealed record LiveSettleJson(int Ticks, int Ms);
/// <summary>Mode is snapshot (replaced by each sample) or append (grows); Key names the columns that identify a row (an append
/// table's one key is its keyset id). A snapshot has RowCap, Departed (a tracked row that left stays one revision) and Facets;
/// an append table has Settle and BatchRows (new rows read per tick).</summary>
internal sealed record LiveTableJson(string Id, string Mode, List<LiveColumnJson> Columns, List<string> Key, int RowCap = 0, bool Departed = false, List<string>? Facets = null,
    LiveSettleJson? Settle = null, int BatchRows = 0);
/// <summary>Gates: the probe runs from this major version (the live band) on these EngineEdition values.</summary>
internal sealed record LiveGatesJson(int MinMajor, List<int> Editions);
/// <summary>FilterMode is memory, restart or none (the probe refuses filters). BudgetMs bounds a statement's budget (0.8 × the
/// interval), MinGapMs is the least time between two samples a refresh may cause, MaxDutyCycle the load guard's share of the
/// interval, Gates where the probe runs (null: everywhere its source runs), Permission serverState or none, and IdleIntervalMs
/// the interval while the sampler reports nothing open (0: none; LiveSubscription.InForce). LoadGuard false: the load guard
/// leaves the probe alone (a REST listing, whose cost is network and quota waits).</summary>
internal sealed record LiveProbeJson(string Id, string Source, string Label, string Description, LiveIntervalJson IntervalMs, List<LiveSeriesJson> Series,
    List<LiveTableJson> Tables, List<string> Status, List<string> Views, string FilterMode, LiveIntervalBoundsJson? BudgetMs = null, int MinGapMs = 0,
    double MaxDutyCycle = 0.25, LiveGatesJson? Gates = null, string Permission = "none", int IdleIntervalMs = 0, bool LoadGuard = true)
{
    /// <summary>The budget when the entry names none: cheap DMV reads.</summary>
    public static readonly LiveIntervalBoundsJson DefaultBudget = new(500, 5000);
    public LiveIntervalBoundsJson Budget => BudgetMs ?? DefaultBudget;
}
/// <summary>Scope is server, ssisdb, bigquery (a BigQuery connection's REST API) or none (a test source that touches no server);
/// Hidden is pause or statusOnly (what the renderer does while the view is hidden); Providers the engines it samples (null: SQL
/// Server only).</summary>
internal sealed record LiveSourceJson(string Id, string Label, string Description, string Scope, bool TestOnly, List<string> Probes, string Hidden = "pause", List<string>? Providers = null)
{
    public IReadOnlyList<string> Engines => Providers is { Count: > 0 } named ? named : [Varia.Backend.Providers.SqlServer];
}
/// <summary>limits.live of src/shared/ipc/wire/protocol.ts, plus the event body limit.</summary>
internal sealed record LiveLimitsJson(int PortStreams, int BackendSubscriptions, int PerServer, int PerServerViews, int Probes, int TablesPerProbe, int AppendPerProbe, int TablesPerTick,
    int Series, int Statuses, int StatusCharacters, int Errors, int MessageCharacters, int NoteCharacters, int Columns, LiveIntervalBoundsJson IntervalMs, int InitialCredit,
    int FrameBudget, int SortColumns, int FilterCharacters, int FilterColumns, int TrackedKeys, int KeyCharacters, int ResumeCharacters, int Kept, int EventBody,
    int StatementsPerConnection, int Statements, LiveIntervalBoundsJson BudgetMs, int BackoffMs, int IdleMs, int SnapshotRows, int SegmentRows, long SegmentBytes, int Segments, int SegmentResults,
    int BatchRows, long SubscriptionBytes, double BudgetShare, int FacetColumns, int FacetValues, int FacetCharacters, int FacetBytes, int HiddenIntervalMs, int HeldSnapshotRows);

/// <summary>The live catalogue, embedded as live-catalog.json (a vitest file snapshot keeps the copy in sync with
/// src/shared/live/catalog.ts): sources, probes and what each emits, and the live limits. C# holds no ids of its own;
/// unknown members fail the build's own checks, so the two sides cannot drift.</summary>
internal sealed class LiveCatalog
{
    public const int Version = 1;

    private static readonly Lazy<LiveCatalog> Embedded = new(() =>
    {
        using var stream = typeof(LiveCatalog).Assembly.GetManifestResourceStream("Varia.Backend.Live.live-catalog.json")
            ?? throw new InvalidOperationException("The live catalogue is missing from the backend build.");
        return Parse(stream);
    });

    /// <summary>DataTypes: the SQL types a live table may declare (liveDataTypes), which LiveCells must store, each of them.</summary>
    private sealed record CatalogJson(List<string> DataTypes, LiveLimitsJson Limits, List<LiveProbeJson> Probes, List<LiveSourceJson> Sources, int Version);

    private LiveCatalog(CatalogJson json)
    {
        if (json.Version != Version) throw new InvalidOperationException("Unsupported live catalogue version.");
        DataTypes = json.DataTypes;
        Limits = json.Limits;
        Probes = json.Probes.ToDictionary(probe => probe.Id, StringComparer.Ordinal);
        Sources = json.Sources.ToDictionary(source => source.Id, StringComparer.Ordinal);
    }

    public static LiveCatalog Current => Embedded.Value;

    /// <summary>A catalogue the checks build, with shapes the shipped one does not have yet (views, filter modes, a second
    /// source), so the backend's rules can be checked against them as main's are (tests/live-schema.test.ts).</summary>
    internal static LiveCatalog Create(LiveLimitsJson limits, IEnumerable<LiveProbeJson> probes, IEnumerable<LiveSourceJson> sources) => new(new CatalogJson([.. Current.DataTypes], limits, [.. probes], [.. sources], Version));

    public static LiveCatalog Parse(Stream stream) => new(JsonSerializer.Deserialize<CatalogJson>(stream,
        new JsonSerializerOptions(JsonSerializerDefaults.Web) { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow })
        ?? throw new InvalidOperationException("The live catalogue is empty."));

    public IReadOnlyList<string> DataTypes { get; }
    public LiveLimitsJson Limits { get; }
    public IReadOnlyDictionary<string, LiveProbeJson> Probes { get; }
    public IReadOnlyDictionary<string, LiveSourceJson> Sources { get; }
}
