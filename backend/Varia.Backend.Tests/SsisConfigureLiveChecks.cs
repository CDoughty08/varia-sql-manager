using System.Text.Json;
using Varia.Backend.Ssis;

namespace Varia.Backend.Tests;

/// <summary>Configure Catalog (Catalog Properties' Apply) against the fake catalog's configure_catalog: the describe's revision
/// lets a change through and each property is its own Configure catalog operation; the catalog's refusal of a later property
/// leaves the earlier ones set; choosing a customized logging level sets the level to it; and a change another session made since
/// the read answers CONFLICT, changing nothing. Run inside SsisActionLiveChecks, on its fake catalog and options.</summary>
internal static class SsisConfigureLiveChecks
{
    private static string Dump(object? value) => JsonSerializer.Serialize(value, new JsonSerializerOptions(JsonSerializerDefaults.Web));

    public static async Task RunAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, string db, Func<string, string?, Task<SqlRun>> exec)
    {
        // The properties a real catalog starts with (the describe checks may have added others; they are read and kept as they are).
        await exec("DELETE [catalog].[catalog_properties] WHERE property_name IN (N'RETENTION_WINDOW', N'MAX_PROJECT_VERSIONS', N'SERVER_LOGGING_LEVEL', N'SERVER_CUSTOMIZED_LOGGING_LEVEL', N'OPERATION_CLEANUP_ENABLED');\n"
            + "INSERT [catalog].[catalog_properties] (property_name, property_value) VALUES (N'RETENTION_WINDOW', N'365'), (N'MAX_PROJECT_VERSIONS', N'10'), (N'SERVER_LOGGING_LEVEL', N'1'), "
            + "(N'SERVER_CUSTOMIZED_LOGGING_LEVEL', N''), (N'OPERATION_CLEANUP_ENABLED', N'TRUE');\n"
            + "DELETE [catalog].[customized_logging_levels] WHERE [name] = N'Varia Errors';\n"
            + "INSERT [catalog].[customized_logging_levels] ([name], [description], [profile_value], [events_value], [created_by_sid], [created_by_name], [created_time]) "
            + "VALUES (N'Varia Errors', NULL, 0, 0, 0x01, N'varia', SYSDATETIMEOFFSET());", null);
        var catalogRef = new ObjectRefDto("ssisCatalog", Name: db);
        async Task<(SsisCatalogModel? Model, string? Revision)> Describe()
        {
            var described = await service.Ssis.DescribeAsync(new(info.Id, Guid.NewGuid().ToString(), "catalog", catalogRef), CancellationToken.None);
            return (described.Model as SsisCatalogModel, described.Revision);
        }
        Task<SsisExecuteResult> Configure(string? revision, params SsisPropertyDto[] properties) =>
            service.SsisActions.ExecuteAsync(new(info.Id, Guid.NewGuid().ToString(), new SsisActionDto("configureCatalog", Properties: [.. properties]), revision), CancellationToken.None);
        string? Value(SsisCatalogModel? model, string name) => model?.Properties?.FirstOrDefault(item => item.Name == name)?.Value;
        async Task<long> Operations(int status) => long.Parse((await exec("SELECT COUNT_BIG(*) FROM [catalog].[operations] WHERE operation_type = 1000 AND status = " + status + ";", null)).Scalar!, System.Globalization.CultureInfo.InvariantCulture);

        var (first, revision) = await Describe();
        check(first is not null && revision is not null && first.CustomizedLevels is { } levels && levels.Contains("Varia Errors") && Value(first, "RETENTION_WINDOW") == "365",
            "the catalog describe reads the properties, a revision, and the customized logging levels' names for a sysadmin: " + Dump(first));
        var succeeded = await Operations(7);
        var applied = await Configure(revision, new SsisPropertyDto("RETENTION_WINDOW", "90"), new SsisPropertyDto("MAX_PROJECT_VERSIONS", "25"));
        var (after, afterRevision) = await Describe();
        check(applied is { Error: null, Steps: [{ Status: "done", Title: "Set Retention period (days)" }, { Status: "done", Title: "Set Maximum number of versions per project" }] }
            && Value(after, "RETENTION_WINDOW") == "90" && Value(after, "MAX_PROJECT_VERSIONS") == "25" && afterRevision != revision && await Operations(7) == succeeded + 2,
            "Apply sets each changed property through configure_catalog, a Configure catalog operation each, and the next read has a new revision: " + Dump(applied));

        var stale = await Configure(revision, new SsisPropertyDto("RETENTION_WINDOW", "30"));
        var (unchanged, _) = await Describe();
        check(stale is { Steps: [], Error: { Code: "CONFLICT", Retryable: false } } && stale.Error.Message == SsisActionService.CatalogConflict && Value(unchanged, "RETENTION_WINDOW") == "90",
            "a revision read before another change answers CONFLICT before anything is called, and nothing changes: " + Dump(stale));

        // Level 100 with no customized level chosen: the catalog refuses it (the fake with 27101, the real one 27241) after the property before it is set.
        var failed = await Operations(4);
        var refused = await Configure(afterRevision, new SsisPropertyDto("OPERATION_CLEANUP_ENABLED", "FALSE"), new SsisPropertyDto("SERVER_LOGGING_LEVEL", "100"), new SsisPropertyDto("MAX_PROJECT_VERSIONS", "30"));
        var (partly, partlyRevision) = await Describe();
        check(refused is { Steps: [{ Status: "done" }, { Status: "failed" }, { Status: "skipped" }], Error: { Code: "SQL_ERROR" } } && refused.Error.Message.StartsWith("Msg 27101: ", StringComparison.Ordinal)
            && Value(partly, "OPERATION_CLEANUP_ENABLED") == "FALSE" && Value(partly, "SERVER_LOGGING_LEVEL") == "1" && Value(partly, "MAX_PROJECT_VERSIONS") == "25" && await Operations(4) == failed + 1,
            "the catalog's refusal of a property stops Apply there: those before it stay set, the rest are skipped, and the refusal is a Failed operation: " + Dump(refused));

        var custom = await Configure(partlyRevision, new SsisPropertyDto("SERVER_CUSTOMIZED_LOGGING_LEVEL", "Varia Errors"));
        var (customized, _) = await Describe();
        check(custom is { Error: null, Steps: [{ Status: "done" }] } && Value(customized, "SERVER_CUSTOMIZED_LOGGING_LEVEL") == "Varia Errors" && Value(customized, "SERVER_LOGGING_LEVEL") == "100",
            "choosing a customized logging level sends only its name, and the catalog sets the level to 100 with it: " + Dump(custom));
    }
}
