using System.Text.Json;

namespace Varia.Backend.Ssis;

/// <summary>The SSIS Catalog as src/shared/ssis/catalog.ts declares it, embedded as ssis-catalog.json (a vitest file snapshot
/// keeps the copy in sync): the catalog's name, the views ssis.describe reads and the kind each describes, the verbs
/// ssis.execute runs, code labels, error retryability, feature names and limits. C# holds no SSIS codes or bounds of its own.</summary>
internal sealed class SsisCatalog
{
    public const int Version = 1;

    private static readonly Lazy<SsisCatalog> Embedded = new(() =>
    {
        using var stream = typeof(SsisCatalog).Assembly.GetManifestResourceStream("Varia.Backend.Ssis.ssis-catalog.json")
            ?? throw new InvalidOperationException("The SSIS catalogue is missing from the backend build.");
        return Parse(stream);
    });

    private sealed record CodeJson(int Code, string Label, string? Event = null, string? Tone = null, int? Since = null);
    private sealed record ErrorJson(string Code, bool Retryable);
    private sealed record ViewJson(string View, string Kind);
    private sealed record ActionJson(string Verb, string Title, List<string> Steps, List<string> Procedures, bool Revision, bool WindowsAuthOnBox, string Scope);
    private sealed record KindJson(string Kind, string Label, List<int> Types);
    private sealed record RunCountJson(List<int> Errors, List<int> Warnings);
    private sealed record BackupFileJson(int Since, string File);
    private sealed record CreateJson(List<BackupFileJson> BackupFiles, string AssemblyFile, string CleanupStep);
    private sealed record EditorJson(string Kind, int? Min = null, int? Max = null, string? Unit = null, List<CodeJson>? Choices = null);
    private sealed record PropertyJson(string Name, string Label, string Section, string Description, EditorJson Editor, bool Writable, string? Locked = null, bool? Hidden = null);
    private sealed record CatalogJson(int Version, List<ActionJson> Actions, string CatalogDatabase, List<PropertyJson> CatalogProperties, CreateJson CreateCatalog, List<ErrorJson> Errors, List<string> Features, List<int> FinalStatuses,
        Dictionary<string, long> Limits, List<CodeJson> LoggingLevels, List<CodeJson>? MessageSourceTypes, List<CodeJson> MessageTypes, List<int> OpenStatuses, List<KindJson> OperationKinds, List<CodeJson> OperationStatuses,
        List<OperationTile> OperationTiles, List<CodeJson> OperationTypes,
        List<CodeJson> ParameterObjectTypes, RunCountJson RunCountTypes, List<int> StoppableOperationTypes, int SucceededStatus, List<ViewJson> Views);

    private readonly Dictionary<string, bool> errors;
    private readonly Dictionary<string, string> views;
    private readonly Dictionary<string, SsisActionSpec> actions;
    private readonly (int Since, string File)[] backupFiles;

    private SsisCatalog(CatalogJson json)
    {
        if (json.Version != Version) throw new InvalidOperationException("Unsupported SSIS catalogue version.");
        CatalogDatabase = json.CatalogDatabase;
        CatalogProperties = json.CatalogProperties.Select(row => new SsisCatalogProperty(row.Name, row.Label, row.Writable, row.Editor.Kind, row.Editor.Min, row.Editor.Max,
            row.Editor.Choices?.Select(choice => choice.Code).ToArray() ?? [])).ToList();
        backupFiles = [.. json.CreateCatalog.BackupFiles.OrderByDescending(row => row.Since).Select(row => (row.Since, row.File))];
        AssemblyFile = json.CreateCatalog.AssemblyFile;
        CleanupStep = json.CreateCatalog.CleanupStep;
        errors = json.Errors.ToDictionary(row => row.Code, row => row.Retryable, StringComparer.Ordinal);
        views = json.Views.ToDictionary(row => row.View, row => row.Kind, StringComparer.Ordinal);
        actions = json.Actions.ToDictionary(row => row.Verb, row => new SsisActionSpec(row.Verb, row.Title, row.Steps, row.Procedures, row.Revision, row.WindowsAuthOnBox, row.Scope switch { "server" => true, "catalog" => false, _ => throw new InvalidOperationException("Unknown SSIS action scope.") }), StringComparer.Ordinal);
        FinalStatuses = json.FinalStatuses.ToHashSet();
        OpenStatuses = json.OpenStatuses.ToHashSet();
        StoppableOperationTypes = json.StoppableOperationTypes.ToHashSet();
        Features = json.Features;
        Limits = json.Limits;
        LoggingLevels = json.LoggingLevels.ToDictionary(row => row.Code, row => row.Label);
        OperationStatuses = json.OperationStatuses.ToDictionary(row => row.Code, row => row.Label);
        OperationTones = json.OperationStatuses.Where(row => row.Tone is not null).ToDictionary(row => row.Code, row => row.Tone!);
        OperationKinds = json.OperationKinds.ToDictionary(row => row.Kind, row => (IReadOnlyList<int>)row.Types, StringComparer.Ordinal);
        OperationTiles = json.OperationTiles;
        OperationTypes = json.OperationTypes.ToDictionary(row => row.Code, row => row.Label);
        ParameterObjectTypes = json.ParameterObjectTypes.ToDictionary(row => row.Code, row => row.Label);
        MessageSourceTypes = (json.MessageSourceTypes ?? []).ToDictionary(row => row.Code, row => row.Label);
        MessageTypes = json.MessageTypes.ToDictionary(row => row.Code, row => row.Label);
        MessageEvents = json.MessageTypes.Where(row => row.Event is not null).ToDictionary(row => row.Code, row => row.Event!);
        MessageTones = json.MessageTypes.Where(row => row.Tone is not null && row.Tone != "info").ToDictionary(row => row.Code, row => row.Tone!);
        ErrorMessageTypes = json.RunCountTypes.Errors;
        WarningMessageTypes = json.RunCountTypes.Warnings;
        SucceededStatus = json.SucceededStatus;
    }

    public static SsisCatalog Current => Embedded.Value;

    public static SsisCatalog Parse(Stream stream) => new(JsonSerializer.Deserialize<CatalogJson>(stream, new JsonSerializerOptions(JsonSerializerDefaults.Web))
        ?? throw new InvalidOperationException("The SSIS catalogue is empty."));

    /// <summary>"SSISDB": SSMS fixes the catalog's name.</summary>
    public string CatalogDatabase { get; }
    public IReadOnlyList<string> Features { get; }
    /// <summary>catalog.catalog_properties as Catalog Properties shows them, in the catalogue's order: configureCatalog sets only the
    /// writable ones, each value held to its editor.</summary>
    public IReadOnlyList<SsisCatalogProperty> CatalogProperties { get; }
    public SsisCatalogProperty? CatalogProperty(string name) => CatalogProperties.FirstOrDefault(property => property.Name == name);
    /// <summary>Create Catalog's assembly beside the catalog backup, and the step a failure after its restore adds.</summary>
    public string AssemblyFile { get; }
    public string CleanupStep { get; }
    /// <summary>The catalog backup Integration Services installs for a band (SSISDBBackup.bak, which SSMS 22 names for every version).</summary>
    public string BackupFile(int band) => backupFiles.FirstOrDefault(row => band >= row.Since).File ?? backupFiles[^1].File;
    public IReadOnlyDictionary<string, long> Limits { get; }
    public IReadOnlyDictionary<int, string> LoggingLevels { get; }
    public IReadOnlyDictionary<int, string> OperationStatuses { get; }
    /// <summary>The Operations grid's row tone by status (a live grid tone); a status without one has none.</summary>
    public IReadOnlyDictionary<int, string> OperationTones { get; }
    /// <summary>The Operations view's kinds and the operation types each names (other names none: it is every type the rest do not).</summary>
    public IReadOnlyDictionary<string, IReadOnlyList<int>> OperationKinds { get; }
    /// <summary>The Operations view's tiles: the probe's series, in order, and the statuses each counts.</summary>
    public IReadOnlyList<OperationTile> OperationTiles { get; }
    public IReadOnlyDictionary<int, string> OperationTypes { get; }
    public IReadOnlyDictionary<int, string> ParameterObjectTypes { get; }
    public IReadOnlyDictionary<int, string> MessageSourceTypes { get; }
    public IReadOnlyDictionary<int, string> MessageTypes { get; }
    public IReadOnlyDictionary<int, string> MessageEvents { get; }
    public IReadOnlyDictionary<int, string> MessageTones { get; }
    /// <summary>The message types the package step counts as a run's errors, and as its warnings.</summary>
    public IReadOnlyList<int> ErrorMessageTypes { get; }
    public IReadOnlyList<int> WarningMessageTypes { get; }
    /// <summary>catalog.executions.status of a succeeded run: the usual durations' runs.</summary>
    public int SucceededStatus { get; }
    public IEnumerable<string> Views => views.Keys;
    /// <summary>The verbs ssis.execute runs, in the catalogue's order.</summary>
    public IEnumerable<SsisActionSpec> Actions => actions.Values;
    /// <summary>Statuses an operation can still leave (created, running, pending, stopping), and those it cannot.</summary>
    public IReadOnlySet<int> OpenStatuses { get; }
    /// <summary>Created: the one open status an operation can keep for good (create_execution with no start_execution).</summary>
    public const int CreatedStatus = 1;
    public IReadOnlySet<int> FinalStatuses { get; }
    /// <summary>Operation types Stop Operation applies to: executions and validations.</summary>
    public IReadOnlySet<int> StoppableOperationTypes { get; }
    public IEnumerable<string> ErrorCodes => errors.Keys;

    /// <summary>The kind a view describes, or null for a view the catalogue does not have.</summary>
    public string? KindOf(string view) => views.GetValueOrDefault(view);
    /// <summary>A verb's spec, or null for a verb the catalogue does not have.</summary>
    public SsisActionSpec? Action(string verb) => actions.GetValueOrDefault(verb);
    public bool Retryable(string code) => errors.TryGetValue(code, out var retryable) ? retryable : throw new InvalidOperationException("Unknown SSIS error code " + code + ".");
    public int Limit(string name) => checked((int)Limits[name]);
}

/// <summary>One catalog property (src/shared/ssis/catalog.ts catalogPropertySpecs): its name, label, whether configureCatalog may set
/// it, and its editor's kind with its range (integer) or codes (choice).</summary>
internal sealed record SsisCatalogProperty(string Name, string Label, bool Writable, string Editor, int? Min, int? Max, int[] Choices)
{
    /// <summary>Whether a value is one configure_catalog takes for this property, in the one spelling Varia sends: TRUE or FALSE, an
    /// integer in range without sign or leading zeros, one of the choices or logging levels, or a customized level's name.</summary>
    public bool Accepts(string value, IReadOnlyDictionary<int, string> loggingLevels)
    {
        if (!Writable || value.Length > 255) return false;
        static int? Number(string text) => text.Length is > 0 and <= 9 && text.All(char.IsAsciiDigit) && (text == "0" || text[0] != '0') ? int.Parse(text, System.Globalization.CultureInfo.InvariantCulture) : null;
        return Editor switch
        {
            "boolean" => value is "TRUE" or "FALSE",
            "integer" => Number(value) is { } n && n >= Min && n <= Max,
            "choice" => Number(value) is { } n && Choices.Contains(n),
            "loggingLevel" => Number(value) is { } n && loggingLevels.ContainsKey(n),
            // A sysname, without control characters: the catalog checks that the level exists.
            "customizedLevel" => value.Length is > 0 and <= 128 && !value.Any(char.IsControl) && value.Trim().Length == value.Length,
            _ => false
        };
    }
}

/// <summary>One Operations tile (src/shared/ssis/catalog.ts operationTiles): the probe series it shows, the statuses it counts,
/// and for final statuses the hours it looks back.</summary>
internal sealed record OperationTile(string Series, string Label, List<int> Statuses, int? LastHours = null);

/// <summary>One ssis.execute verb (src/shared/ssis/catalog.ts ssisActions): its steps' titles in order, the catalog procedures its
/// templates may call, whether it takes a describe's revision, whether a box server's SSISDB refuses it to SQL Server logins, and
/// whether it runs on the server (in master, from SsisCreateSql: Create Catalog) rather than in the catalog's database.</summary>
internal sealed record SsisActionSpec(string Verb, string Title, IReadOnlyList<string> Steps, IReadOnlyList<string> Procedures, bool Revision, bool WindowsAuthOnBox, bool Server = false);
