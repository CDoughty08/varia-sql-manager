using System.Data;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Ssis;

namespace Varia.Backend.Live;

/// <summary>Live reader for source <c>ssis.explorer</c> (probe <c>ssis.explorer.status</c>): feeds Object Explorer live chips
/// across the server, SSISDB, folder, project and package nodes (running/stopping/pending counts + active or last-failed packages).</summary>
internal sealed class SsisExplorerReader(SsisCatalog catalog, Func<string> catalogDatabase, bool ignoreLinux = false) : ILiveSqlReader
{
    public const string Source = "ssis.explorer";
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

    public void Apply(object value) { }
    public void Reset() { }

    public async Task<LiveReaderSample> ReadAsync(SqlConnection connection, string scopePrologue, LiveDue item, Func<string, string, string>? testText, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        var text = (prologue ?? scopePrologue) + LiveSql.SsisExplorerStatus();
        command.CommandText = testText?.Invoke(item.Probe.Spec.Id, text) ?? text;
        var take = catalog.Limit("explorerPackages");
        command.Parameters.Add(new SqlParameter("@take", SqlDbType.Int) { Value = take });

        long running = 0, stopping = 0, pending = 0;
        var byPackage = new Dictionary<string, (string Folder, string Project, string Package, int Status, long ExecutionId, int TasksDone, int TasksTotal, bool LastFailed)>(StringComparer.OrdinalIgnoreCase);

        await using (var reader = await command.ExecuteReaderAsync(token).ConfigureAwait(false))
        {
            if (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                running = reader.IsDBNull(0) ? 0 : reader.GetInt64(0);
                stopping = reader.IsDBNull(1) ? 0 : reader.GetInt64(1);
                pending = reader.IsDBNull(2) ? 0 : reader.GetInt64(2);
            }

            await reader.NextResultAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                var folder = reader.GetString(0);
                var project = reader.GetString(1);
                var package = reader.GetString(2);
                var status = reader.GetInt32(3);
                var execId = reader.GetInt64(4);
                var done = reader.IsDBNull(5) ? 0 : reader.GetInt32(5);
                var total = reader.IsDBNull(6) ? 0 : reader.GetInt32(6);
                var key = folder + "\u001f" + project + "\u001f" + package;
                // Keep the newest active execution if the same package has multiple concurrent runs.
                byPackage.TryAdd(key, (folder, project, package, status, execId, done, total, false));
            }

            await reader.NextResultAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                if (byPackage.Count >= take) break;
                var folder = reader.GetString(0);
                var project = reader.GetString(1);
                var package = reader.GetString(2);
                var execId = reader.GetInt64(3);
                var key = folder + "\u001f" + project + "\u001f" + package;
                // Only mark idle packages whose newest run failed; an active execution takes precedence.
                byPackage.TryAdd(key, (folder, project, package, 0, execId, 0, 0, true));
            }
        }

        var rows = new List<LiveRow>(byPackage.Count);
        foreach (var entry in byPackage.Values)
        {
            rows.Add(new LiveRow([
                LiveCell.Of(entry.Folder), LiveCell.Of(entry.Project), LiveCell.Of(entry.Package),
                LiveCell.Of(entry.Status), LiveCell.Of(entry.ExecutionId),
                LiveCell.Of(entry.TasksDone), LiveCell.Of(entry.TasksTotal), LiveCell.Bit(entry.LastFailed)
            ]));
        }

        var raw = new LiveRawSample(null, null, [running, stopping, pending], new double?[3]);
        return new(raw, [new(0, rows)], []);
    }
}
