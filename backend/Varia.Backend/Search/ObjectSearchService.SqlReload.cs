using System.Data;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;

namespace Varia.Backend.Search;

/// <summary>How a SQL Server build used the saved index (the checks read them): databases whose fingerprint matched and that were
/// held as saved, databases read again only in part and the ids those reads named, and why a saved database was read whole
/// instead: a file with no fingerprint this version reads, saved in another mode (definitions or children), another database's
/// (identity), a fingerprint, listing or selective read that failed, timed out or was denied, a file that did not load (or was
/// rewritten meanwhile), or too much changed (or the database cannot take OPENJSON) for a selective read to pay.</summary>
internal readonly record struct SqlReloadCounts(long Unchanged, long Reread, long RereadIds, long Unverifiable, long Mode, long Identity, long Failed, long Refused, long Whole);

internal sealed partial class ObjectSearchService
{
    private long reloadUnverified;

    /// <summary>Reads held with nothing to compare because the fingerprint after them differed or failed (the checks read it).</summary>
    internal long SqlUnverified => Interlocked.Read(ref reloadUnverified);

    private long reloadUnchanged, reloadReread, reloadRereadIds, reloadUnverifiable, reloadMode, reloadIdentity, reloadFailed, reloadRefused, reloadWhole;

    internal SqlReloadCounts SqlReloads => new(Interlocked.Read(ref reloadUnchanged), Interlocked.Read(ref reloadReread), Interlocked.Read(ref reloadRereadIds),
        Interlocked.Read(ref reloadUnverifiable), Interlocked.Read(ref reloadMode), Interlocked.Read(ref reloadIdentity), Interlocked.Read(ref reloadFailed),
        Interlocked.Read(ref reloadRefused), Interlocked.Read(ref reloadWhole));

    /// <summary>The fingerprint a reload compares (the live checks swap it for one that fails or waits); a whole read's batch always
    /// starts with <see cref="ObjectSearchSql.Fingerprint"/> itself.</summary>
    internal Func<SqlRender, string> ReloadFingerprint { get; set; } = ObjectSearchSql.Fingerprint;

    /// <summary>The smoke runs' capture hook (docs/testing.md, Smoke hooks): with the backend's test hooks on, this variable set to 1
    /// swaps the fingerprint for one that always fails, so while the saved index is on (only a saving store takes fingerprints) every
    /// database a build reads is held "not verified".</summary>
    internal const string FailingFingerprintVariable = "VARIA_TEST_FINGERPRINT_FAILS";

    /// <summary>The fingerprint <see cref="FailingFingerprintVariable"/> swaps in, or null where the hook is off: only a backend
    /// started with its test hooks honours it.</summary>
    internal static Func<SqlRender, string>? TestFingerprint(bool hooks, string? value) => hooks && value == "1" ? _ => FailingFingerprint : null;

    /// <summary>Fails at once with divide by zero, as the live checks' failing fingerprint does.</summary>
    internal const string FailingFingerprint = "SELECT 1/0;";

    /// <summary>The longest a reload's fingerprint may take before the database is read whole instead.</summary>
    internal TimeSpan FingerprintBudget { get; set; } = TimeSpan.FromSeconds(15);

    /// <summary>The longest a reload's listing and selective read may take before the database is read whole instead (a third of
    /// the database's budget when null).</summary>
    internal TimeSpan? SelectiveBudget { get; set; }

    /// <summary>A reload's answer when it held the database (or found it too large): the skip to report, or null.</summary>
    private sealed record Reloaded(ObjectIndexSkip? Skip);

    /// <summary>
    /// Holds the saved read of <paramref name="database"/> when its fingerprint (<see cref="ObjectSearchSql.Fingerprint"/>) still
    /// matches the file's (<see cref="SqlSync"/>), or reads again only what changed (<see cref="SqlReloadPlan"/>) beside the rest
    /// of it; null, having held nothing, when the database is to be read whole: no file, one this version cannot verify, another
    /// mode's, another database's, a failure on the way (counted, never thrown, but a stop or the database's own budget), or too
    /// much changed. A saved read is never searchable before one of these passes.
    /// </summary>
    private async Task<Reloaded?> ReloadAsync(SqlConnection connection, State state, string database, SqlRender render, bool definitions, bool perDatabase, bool children,
        CancellationToken token, CancellationToken stop)
    {
        if (state.Index.Sink?.Scope is not { } scope || Store.Find(scope, IndexUnitKind.Database, database) is not { } unit) return null;
        if (SqlSync.From(unit.Sync) is not { } saved) return Count(ref reloadUnverifiable, database, "unverifiable");
        if (saved.Definitions != definitions || saved.Children != children) return Count(ref reloadMode, database, "mode");
        SqlFingerprint? fingerprint;
        try { fingerprint = await FingerprintAsync(connection, database, render, perDatabase, token); }
        catch (Exception error) when (error is SqlException or OperationCanceledException or InvalidOperationException && !token.IsCancellationRequested) { return Count(ref reloadFailed, database, "failed"); }
        if (fingerprint is not { } now) return Count(ref reloadFailed, database, "failed");
        var current = now.Sync(definitions, children);
        if (!current.SameDatabase(saved)) return Count(ref reloadIdentity, database, "identity");
        var unchanged = current.Unchanged(saved);
        if (!unchanged && !now.Selective) return Count(ref reloadWhole, database, "whole");
        var load = Store.Load(unit, state.Index, Limits, pool, children: children, token: token);
        if (load.Value is not { } loaded) return Count(ref reloadRefused, database, "refused:" + load.Problem);
        // Rewritten since it was found (another connection's build saved it meanwhile): its sync state is not the one compared.
        if (load.Header is not { } header || !IndexStoreNames.TryReadSync(header.Sync, out _, out _, out var own) || !own.AsSpan().SequenceEqual(unit.Sync))
        {
            state.Index.Abandon(loaded);
            return Count(ref reloadRefused, database, "refused:rewritten");
        }
        // Unchanged, but saved with definitions left out for memory: read whole once there is room above the names' reserve (as
        // much again as the read takes), as a held resource set is, so raising the limit brings them back.
        if (unchanged && loaded.LeftOut > 0 && budget.Free >= Limits.NamesReserveBytes + loaded.Bytes)
        {
            state.Index.Abandon(loaded);
            return Count(ref reloadWhole, database, "whole");
        }
        if (unchanged)
        {
            loaded.Sync = unit.Sync;
            // The listing it was saved with (charged with the file's read), so a later check can read again only what changed.
            loaded.Extra = load.Extra ?? default(ReadOnlyMemory<byte>);
            Holding(state.Index, children)(loaded);
            Interlocked.Increment(ref reloadUnchanged);
            ReloadOutcome?.Invoke(database, "unchanged");
            return new(null);
        }
        // A read that left definitions out for memory cannot tell which: it is read whole, which may now fit them.
        if (loaded.LeftOut > 0 || load.Extra is not { } extra || SqlListing.From(extra, loaded.Table.Count) is not { } listing)
        {
            state.Index.Abandon(loaded);
            return Count(ref reloadWhole, database, "whole");
        }
        DatabaseReader? reader = null;
        DatabaseIndex? kept = null;
        // A merged read whose batch then failed to close is held, with nothing to compare (the whole read that follows replaces it).
        void HoldKept()
        {
            if (kept is { } read) Holding(state.Index, children)(read);
            kept = null;
        }
        // The loaded read is never held: until the reader takes its charge over, giving it up gives its charge back; after, only
        // its references go, since the reader's own charge (spent, or given back by the reader) is what it was.
        void DropLoaded()
        {
            if (reader is null) state.Index.Abandon(loaded);
            else state.Index.Disown(loaded);
        }
        // The listing and selective read have a deadline of their own: past it the database is read whole, within its budget.
        using var selective = CancellationTokenSource.CreateLinkedTokenSource(token);
        selective.CancelAfter(SelectiveBudget ?? Limits.DatabaseBudget / 3);
        try
        {
            var rows = await ListingAsync(connection, database, perDatabase, selective.Token);
            var plan = SqlReloadPlan.Of(listing, rows);
            if (!plan.Worth(rows.Count))
            {
                state.Index.Abandon(loaded);
                return Count(ref reloadWhole, database, "whole");
            }
            // No credit from a read that was never held: its charge becomes the reader's own, which the copies below spend first.
            reader = new DatabaseReader(database, Limits, pool);
            reader.Adopt(loaded.Bytes - loaded.Credited);
            if (!reader.Seed(loaded, listing, plan.Keeps))
            {
                DropLoaded();
                return new(new(database, "TOO_LARGE", "The database does not fit in the index's memory (" + Size + " across every connection)."));
            }
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 0;
            InDatabase(command, database, perDatabase, ObjectSearchSql.Batch(render, definitions, children, only: true),
                "[" + string.Join(",", plan.Reread.Order().Select(id => id.ToString(System.Globalization.CultureInfo.InvariantCulture))) + "]");
            var merged = await ReadBatchAsync(command, rows => reader.ReadAsync(rows, definitions, selective.Token, children), read => kept = read, selective.Token);
            if (merged is null)
            {
                DropLoaded();
                return new(new(database, "TOO_LARGE", "The database does not fit in the index's memory (" + Size + " across every connection)."));
            }
            kept = null;
            // Verified against the fingerprint taken before the listing (now), as a whole read is against its own.
            await HoldVerifiedAsync(connection, database, render, perDatabase, now, merged, reader.Listing, definitions, children, Holding(state.Index, children), stop);
            reader.ReleaseAdopted();
            DropLoaded();
            Interlocked.Increment(ref reloadReread);
            Interlocked.Add(ref reloadRereadIds, plan.Reread.Count);
            ReloadOutcome?.Invoke(database, "reread:" + plan.Reread.Count.ToString(System.Globalization.CultureInfo.InvariantCulture) + ":" + reader.Listed.ToString(System.Globalization.CultureInfo.InvariantCulture));
            return new(null);
        }
        catch (Exception error) when (error is SqlException or InvalidOperationException or OperationCanceledException && !token.IsCancellationRequested)
        {
            HoldKept();
            reader?.Abandon();
            DropLoaded();
            return Count(ref reloadFailed, database, "failed");
        }
        catch
        {
            HoldKept();
            reader?.Abandon();
            DropLoaded();
            throw;
        }
    }

    private Reloaded? Count(ref long counter, string database, string outcome)
    {
        Interlocked.Increment(ref counter);
        ReloadOutcome?.Invoke(database, outcome);
        return null;
    }

    /// <summary>A check's hook: called with a database and what its reload did (unchanged, reread, or why it read it whole).</summary>
    internal Action<string, string>? ReloadOutcome { get; set; }

    /// <summary>The database's fingerprint now, or null where sys.databases shows the login no row for it; within
    /// <see cref="FingerprintBudget"/>, past which it throws OperationCanceledException (the caller reads the database whole).</summary>
    private async Task<SqlFingerprint?> FingerprintAsync(SqlConnection connection, string database, SqlRender render, bool perDatabase, CancellationToken token)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(token);
        limit.CancelAfter(FingerprintBudget);
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        InDatabase(command, database, perDatabase, ObjectSearchSql.Committed + ReloadFingerprint(render));
        await using var rows = await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, limit.Token);
        return await SqlFingerprint.ReadAsync(rows, limit.Token);
    }

    /// <summary>The fingerprint a whole read saves beside it, or null where it failed, timed out or was denied (the read goes on
    /// as it would without one, and the next build reads the database whole again); a stop of the build itself still throws.</summary>
    private async Task<SqlFingerprint?> TryFingerprintAsync(SqlConnection connection, string database, SqlRender render, bool perDatabase, CancellationToken token)
    {
        try { return await FingerprintAsync(connection, database, render, perDatabase, token); }
        catch (Exception error) when (error is SqlException or OperationCanceledException or InvalidOperationException && !token.IsCancellationRequested) { return null; }
    }

    /// <summary>A check's hook: runs after a read and before the fingerprint that verifies it (the live checks change the database there).</summary>
    internal Func<string, Task>? AfterRead { get; set; }

    /// <summary>Holds <paramref name="read"/> with the fingerprint taken before it (and its listing) only where one taken after it
    /// is the same: a change that landed meanwhile, committed or still open (the read sees uncommitted DDL; the fingerprint waits
    /// on it), leaves the read held with nothing to compare, so the next build reads the database whole. Held whatever happens.
    /// <paramref name="stop"/> is the build's own stop, not the database's budget: a read already made is never turned into a
    /// timeout by the check after it, which has its own budget (<see cref="FingerprintBudget"/>).</summary>
    private async Task HoldVerifiedAsync(SqlConnection connection, string database, SqlRender render, bool perDatabase, SqlFingerprint? before, DatabaseIndex read,
        byte[]? listing, bool definitions, bool children, Action<DatabaseIndex> put, CancellationToken stop)
    {
        SqlFingerprint? after = null;
        try
        {
            if (before is not null)
            {
                if (AfterRead is { } hook) await hook(database);
                after = await TryFingerprintAsync(connection, database, render, perDatabase, stop);
            }
        }
        finally
        {
            var same = before is { } was && after is { } now && now.Sync(definitions, children).Unchanged(was.Sync(definitions, children));
            read.Sync = same ? before!.Value.Sync(definitions, children).ToBytes() : default(ReadOnlyMemory<byte>);
            // The listing was charged with the read (DatabaseReader.KeptListing): one left out gives its charge back as it is held.
            read.Extra = same && listing is not null ? listing : default(ReadOnlyMemory<byte>);
            if (!same && before is not null) Interlocked.Increment(ref reloadUnverified);
            put(read);
        }
    }

    /// <summary>The database's indexed sys.objects rows now (<see cref="ObjectSearchSql.Listing"/>), at most as many as a listing holds.</summary>
    private static async Task<List<SqlListingRow>> ListingAsync(SqlConnection connection, string database, bool perDatabase, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        InDatabase(command, database, perDatabase, ObjectSearchSql.Listing);
        await using var rows = await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, token);
        var listed = new List<SqlListingRow>();
        while (await rows.ReadAsync(token))
        {
            if (listed.Count >= SqlListing.MostRows) throw new InvalidOperationException("The listing is longer than a saved listing holds.");
            listed.Add(new(rows.GetInt32(0), rows.GetInt32(1), rows.GetDateTime(2).Ticks, rows.IsDBNull(3) ? 0 : rows.GetInt32(3), -1));
        }
        return listed;
    }
}
