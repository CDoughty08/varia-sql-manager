using System.Data;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Ssis;

namespace Varia.Backend.Live;

/// <summary>Validates ssis.watched args (src/shared/ssis/schema.ts ssisWatchedLiveArgsSchema).</summary>
internal static class SsisWatchedArgsCheck
{
    private const long MaxSafeInteger = 9_007_199_254_740_991;

    public static SsisWatchedLiveArgs Check(SsisWatchedLiveArgs args, SsisCatalog catalog)
    {
        static RequestException Invalid() => new("INVALID_PARAMS", "Invalid arguments for this source.");
        var max = catalog.Limit("watchedExecutions");
        if (args.Watch is not { Length: >= 1 } watch || watch.Length > max || watch.Any(id => id is < 1 or > MaxSafeInteger) || watch.Distinct().Count() != watch.Length)
            throw Invalid();
        return args;
    }
}

/// <summary>Live reader for source <c>ssis.watched</c> (probe <c>ssis.watched.runs</c>): watches up to 3 SSIS executions started
/// from this window into fixed gauge slot series (no tables, so whileHidden statusOnly keeps sampling while hidden).</summary>
internal sealed class SsisWatchedReader(SsisCatalog catalog, SsisWatchedLiveArgs args, Func<string> catalogDatabase, bool ignoreLinux = false) : ILiveSqlReader
{
    public const string Source = "ssis.watched";
    private const int FieldsPerSlot = 6;
    private readonly Lock gate = new();
    private long[] watched = args.Watch ?? [];
    private string? prologue;

    public string? Prologue => prologue;

    public async Task<(int Spid, bool ServerState)> SessionAsync(SqlConnection connection, string scopePrologue, string permission, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        command.CommandText = scopePrologue + LiveSql.SsisSession;
        command.Parameters.Add(new SqlParameter("@catalog", SqlDbType.NVarChar, 128) { Value = catalogDatabase() });
        await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, token).ConfigureAwait(false);
        if (!await reader.ReadAsync(token).ConfigureAwait(false)) throw new InvalidOperationException("The session probe returned no row.");
        var spid = Convert.ToInt32(reader.GetValue(0), CultureInfo.InvariantCulture);
        var rcsi = !reader.IsDBNull(1) && Convert.ToInt32(reader.GetValue(1), CultureInfo.InvariantCulture) == 1;
        prologue = LiveSql.Prologue("ssisdb", rcsi);
        return (spid, true);
    }

    public (string Reason, string Note)? Unavailable(LiveProbeJson spec, ServerProfile profile) =>
        profile.Linux && !ignoreLinux ? ("NOT_SUPPORTED", "The SSIS Catalog isn't supported on SQL Server on Linux.")
        : profile.EngineEdition != 5 && profile.EngineEdition != 8 && profile.Major is > 0 and < 13 ? ("NOT_SUPPORTED", "The SSIS Catalog needs SQL Server 2016 or later.")
        : null;

    public void Apply(object value)
    {
        lock (gate) watched = ((SsisWatchedLiveArgs)value).Watch ?? [];
    }

    public void Reset() { }

    public async Task<LiveReaderSample> ReadAsync(SqlConnection connection, string scopePrologue, LiveDue item, Func<string, string, string>? testText, CancellationToken token)
    {
        long[] ids;
        lock (gate) ids = watched;

        var slots = catalog.Limit("watchedExecutions");
        var values = new double?[slots * FieldsPerSlot];
        if (ids.Length == 0) return new(new LiveRawSample(null, null, values, new double?[values.Length]), [], []);

        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        var text = (prologue ?? scopePrologue) + LiveSql.SsisWatchedRuns(catalog);
        command.CommandText = testText?.Invoke(item.Probe.Spec.Id, text) ?? text;
        var xml = string.Concat(ids.Select(id => "<i>" + id.ToString(CultureInfo.InvariantCulture) + "</i>"));
        command.Parameters.Add(new SqlParameter("@watch", SqlDbType.Xml) { Value = xml });

        var found = new Dictionary<long, (int Status, long Duration, int Done, int Total, long Errors, long Warnings)>();
        await using (var reader = await command.ExecuteReaderAsync(token).ConfigureAwait(false))
        {
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                var id = reader.GetInt64(0);
                var status = reader.GetInt32(1);
                var duration = reader.IsDBNull(2) ? 0L : Math.Max(0L, reader.GetInt64(2));
                var done = reader.IsDBNull(3) ? 0 : reader.GetInt32(3);
                var total = reader.IsDBNull(4) ? 0 : reader.GetInt32(4);
                var errors = reader.IsDBNull(5) ? 0L : reader.GetInt64(5);
                var warnings = reader.IsDBNull(6) ? 0L : reader.GetInt64(6);
                found[id] = (status, duration, done, total, errors, warnings);
            }
        }

        for (var i = 0; i < ids.Length && i < slots; i++)
        {
            var offset = i * FieldsPerSlot;
            if (found.TryGetValue(ids[i], out var row))
            {
                values[offset] = row.Status;
                values[offset + 1] = row.Duration;
                values[offset + 2] = row.Done;
                values[offset + 3] = row.Total;
                values[offset + 4] = row.Errors;
                values[offset + 5] = row.Warnings;
            }
            else
            {
                values[offset] = -1;
            }
        }

        return new(new LiveRawSample(null, null, values, new double?[values.Length]), [], []);
    }
}
