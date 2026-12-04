using System.Text.Json;
using Varia.Backend.Ssis;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of Configure Catalog (Catalog Properties' Apply): the catalogue's properties and their editors as C# reads
/// them, the values each takes (the same rules as zod), request validation, the template and preflight lint, the customized logging
/// levels' read, and that the preflight's revision is the catalog describe's.</summary>
internal static class SsisConfigureChecks
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };

    public static void Run(Action<bool, string> check)
    {
        var catalog = SsisCatalog.Current;
        var configure = catalog.Action("configureCatalog");
        var writable = catalog.CatalogProperties.Where(property => property.Writable).Select(property => property.Name).ToList();
        check(configure is { Title: "Configure Catalog", Revision: true, WindowsAuthOnBox: true, Server: false } && configure.Procedures.SequenceEqual(["configure_catalog"])
            && configure.Steps.Count == writable.Count && writable.SequenceEqual(["OPERATION_CLEANUP_ENABLED", "RETENTION_WINDOW", "SERVER_LOGGING_LEVEL", "SERVER_CUSTOMIZED_LOGGING_LEVEL",
                "VERSION_CLEANUP_ENABLED", "MAX_PROJECT_VERSIONS", "DEFAULT_EXECUTION_MODE"])
            && catalog.CatalogProperty("ENCRYPTION_ALGORITHM") is { Writable: false } && catalog.CatalogProperty("SERVER_OPERATION_ENCRYPTION_LEVEL") is { Writable: false } && !catalog.Retryable("CONFLICT"),
            "Configure Catalog calls only catalog.configure_catalog, a step per writable property, with a revision and Windows authentication on a box server; the encryption settings (single-user mode only) are not writable");

        var accepts = new (string Name, string Value, bool Expected)[]
        {
            ("RETENTION_WINDOW", "1", true), ("RETENTION_WINDOW", "3650", true), ("RETENTION_WINDOW", "0", false), ("RETENTION_WINDOW", "3651", false), ("RETENTION_WINDOW", "090", false),
            ("RETENTION_WINDOW", "-5", false), ("RETENTION_WINDOW", " 90", false), ("RETENTION_WINDOW", "9e2", false), ("RETENTION_WINDOW", "99999999999", false),
            ("MAX_PROJECT_VERSIONS", "9999", true), ("MAX_PROJECT_VERSIONS", "10000", false),
            ("OPERATION_CLEANUP_ENABLED", "TRUE", true), ("OPERATION_CLEANUP_ENABLED", "FALSE", true), ("OPERATION_CLEANUP_ENABLED", "true", false), ("OPERATION_CLEANUP_ENABLED", "1", false),
            ("SERVER_LOGGING_LEVEL", "0", true), ("SERVER_LOGGING_LEVEL", "4", true), ("SERVER_LOGGING_LEVEL", "100", true), ("SERVER_LOGGING_LEVEL", "5", false),
            ("SERVER_CUSTOMIZED_LOGGING_LEVEL", "ErrorsOnly", true), ("SERVER_CUSTOMIZED_LOGGING_LEVEL", "", false), ("SERVER_CUSTOMIZED_LOGGING_LEVEL", new string('x', 129), false),
            ("SERVER_CUSTOMIZED_LOGGING_LEVEL", "a\nb", false), ("SERVER_CUSTOMIZED_LOGGING_LEVEL", " padded", false),
            ("DEFAULT_EXECUTION_MODE", "0", true), ("DEFAULT_EXECUTION_MODE", "1", true), ("DEFAULT_EXECUTION_MODE", "2", false),
            ("ENCRYPTION_ALGORITHM", "AES_256", false), ("SCHEMA_VERSION", "8", false)
        };
        var wrong = accepts.Where(item => (catalog.CatalogProperty(item.Name)?.Accepts(item.Value, catalog.LoggingLevels) ?? false) != item.Expected).Select(item => item.Name + "=" + item.Value).ToList();
        check(wrong.Count == 0, "each property takes only configure_catalog's values in Varia's one spelling (ranges 1 to 3,650 and 1 to 9,999, TRUE or FALSE, a logging level, an execution mode, a level's name): " + string.Join(", ", wrong));

        using var reads = new SsisService(new SsisChecks.FakeHost());
        using var service = new SsisActionService(new SsisChecks.FakeHost(), reads);
        string Code(SsisExecuteArgs args)
        {
            try { service.Validate(args); return "ok"; }
            catch (RequestException error) { return error.Code; }
        }
        var revision = new string('b', 64);
        SsisExecuteArgs Configure(List<SsisPropertyDto>? properties, string? withRevision = "") =>
            new(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), new SsisActionDto("configureCatalog", Properties: properties), withRevision == "" ? revision : withRevision);
        var cases = new (SsisExecuteArgs Args, string Expected)[]
        {
            (Configure([new("RETENTION_WINDOW", "90")]), "ok"),
            (Configure([new("SERVER_CUSTOMIZED_LOGGING_LEVEL", "ErrorsOnly"), new("MAX_PROJECT_VERSIONS", "25")]), "ok"),
            (Configure([new("RETENTION_WINDOW", "90")], null), "INVALID_PARAMS"),
            (Configure([]), "INVALID_PARAMS"), (Configure(null), "INVALID_PARAMS"),
            (Configure([new("RETENTION_WINDOW", "90"), new("RETENTION_WINDOW", "80")]), "INVALID_PARAMS"),
            (Configure([new("ENCRYPTION_ALGORITHM", "AES_128")]), "INVALID_PARAMS"),
            (Configure([new("VALIDATION_TIMEOUT", "10")]), "INVALID_PARAMS"),
            (Configure([new("RETENTION_WINDOW", "4000")]), "INVALID_PARAMS"),
            (Configure([new("RETENTION_WINDOW", null!)]), "INVALID_PARAMS"),
            (Configure([.. Enumerable.Repeat(new SsisPropertyDto("RETENTION_WINDOW", "1"), writable.Count + 1)]), "INVALID_PARAMS"),
            (Configure([new("RETENTION_WINDOW", "90")]) with { Action = new("configureCatalog", 42, Properties: [new("RETENTION_WINDOW", "90")]) }, "INVALID_PARAMS"),
            (new(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), new SsisActionDto("stopOperation", 42, Properties: [new("RETENTION_WINDOW", "90")])), "INVALID_PARAMS")
        };
        var refused = cases.Where(item => Code(item.Args) != item.Expected).Select(item => JsonSerializer.Serialize(item.Args.Action, Json) + " " + Code(item.Args)).ToList();
        check(refused.Count == 0, "ssis.execute takes Configure Catalog with writable properties named once and values they take, always with a revision, and refuses the rest (and properties on other verbs): " + string.Join("; ", refused));

        var template = SsisSql.WriteTemplates("configureCatalog");
        check(template is [var text] && SsisSql.LintWrite(text, configure!.Procedures).Count == 0 && text.Contains("@property_name = @property_name, @property_value = @property_value", StringComparison.Ordinal)
            && SsisSql.All(catalog.Views).Any(item => item.Id == "catalogPropertiesPreflight" && item.List && SsisSql.Lint(item.Text, item.List).Count == 0)
            && SsisSql.CatalogPropertiesPreflight.StartsWith("SET LOCK_TIMEOUT 10000;\n", StringComparison.Ordinal),
            "Configure Catalog's one template passes the write lint with both values as parameters, and its preflight is a TOP (@take) read under the preflight's lock timeout");

        var levels = new SsisRender(16, SsisFeatures.From([true, true, true, true, true, true]));
        var none = new SsisRender(16, SsisFeatures.From([false, true, true, true, true, true]));
        check(SsisSql.Statements("catalog", levels).Any(statement => statement.Text.Contains("[catalog].[customized_logging_levels]", StringComparison.Ordinal) && statement.Text.StartsWith("IF @admin = 1 ", StringComparison.Ordinal))
            && !SsisSql.Statements("catalog", none).Any(statement => statement.Text.Contains("customized_logging_levels", StringComparison.Ordinal)),
            "the catalog describe reads the customized logging levels' names for an admin, only on a catalog that has them");

        var properties = new List<SsisPropertyDto> { new("MAX_PROJECT_VERSIONS", "10"), new("RETENTION_WINDOW", "365") };
        var profile = new SsisProfileDto(16, false, "Windows", "integrated", false, [], new(true, true, false, false));
        var model = new SsisCatalogModel("catalog", "SSISDB", profile, 2, properties, false, ["ErrorsOnly"]);
        check(SsisService.Revision(model) == SsisService.CatalogRevision(properties) && SsisService.Revision(model with { Name = "ssisdb", Folders = 9, CustomizedLevels = null }) == SsisService.CatalogRevision(properties)
            && SsisService.CatalogRevision(properties) != SsisService.CatalogRevision([new("MAX_PROJECT_VERSIONS", "11"), new("RETENTION_WINDOW", "365")])
            && SsisService.Revision(model with { Truncated = true }) is null,
            "Configure Catalog's preflight computes the catalog describe's revision from the properties alone: any property's change moves it, the folder count, name and levels do not, and a truncated answer has none");
    }
}
