using System.Collections.Concurrent;

namespace Varia.Backend.Search;

/// <summary>A short-lived table a listing left out (<see cref="BigQueryEntries.ShortLived"/>): its kind, name, and creation and
/// expiration times (Unix milliseconds).</summary>
internal sealed record BigQueryShortLivedTable(string Kind, string? Subtype, string Name, long Created, long Expires);

/// <summary>
/// Short-lived BigQuery tables made in this connection's query tabs (docs/object-search.md, BigQuery): DDL run in a query tab
/// claims the tables it names, and the listings the build makes anyway give back the claimed ones they left out as an overlay that
/// only the editor's completion reads, names only. Both are memory only and per connection: never in a unit, digest, Sync, save or
/// count, and gone when the connection closes.
/// </summary>
internal sealed partial class ObjectSearchService
{
    /// <summary>The most claims a connection keeps; past it the oldest claim goes first. It bounds the overlay too, which holds only
    /// claimed tables.</summary>
    internal const int MaxShortLivedClaims = 256;
    /// <summary>A claim's life: longer than any short-lived table's, so one made just under 24 hours to live still completes.</summary>
    internal static readonly TimeSpan ShortLivedClaimLifetime = TimeSpan.FromHours(24) + TimeSpan.FromMinutes(5);

    /// <summary>One connection's claims (under its own lock: DDL writes them on the query's thread, builds read them): when each was
    /// made, and its order for eviction. Kept apart from <see cref="State"/>, so claims made before the first build reach it.</summary>
    private sealed class ShortLivedClaims
    {
        public readonly Dictionary<(string Project, string Dataset, string Table), (DateTime At, long Order)> Tables = [];
        public long Order;
    }

    private readonly ConcurrentDictionary<string, ShortLivedClaims> shortLivedClaims = new(StringComparer.Ordinal);

    private sealed partial class State
    {
        /// <summary>The claimed short-lived tables each dataset's listings left out: the last uncut listing's, plus any a cut listing
        /// since could not have reached (under Gate; <see cref="SetShortLivedLocked"/>).</summary>
        public readonly Dictionary<(string Project, string Dataset), List<BigQueryShortLivedTable>> ShortLivedOverlay = [];
    }

    /// <summary>Claims a table DDL in a query tab on <paramref name="connectionId"/> made or changed, or with
    /// <paramref name="dropped"/> gives a dropped table's claim up.</summary>
    internal void ClaimTable(string connectionId, string project, string dataset, string table, bool dropped)
    {
        if (dropped)
        {
            if (shortLivedClaims.TryGetValue(connectionId, out var held)) lock (held) held.Tables.Remove((project, dataset, table));
            return;
        }
        var claims = shortLivedClaims.GetOrAdd(connectionId, _ => new());
        lock (claims)
        {
            claims.Tables[(project, dataset, table)] = (UtcNow(), ++claims.Order);
            if (claims.Tables.Count > MaxShortLivedClaims) claims.Tables.Remove(claims.Tables.MinBy(pair => pair.Value.Order).Key);
        }
    }

    /// <summary>Drops a closed connection's claims (<see cref="Forget"/>, and a claim recorded after it).</summary>
    internal void ForgetClaims(string connectionId) => shortLivedClaims.TryRemove(connectionId, out _);

    /// <summary>A connection's live claims; ones past <see cref="ShortLivedClaimLifetime"/> are dropped. Readers of the overlay call it
    /// under the state's Gate (the claims lock nests inside it and never takes Gate), so the snapshot is never older than the overlay.</summary>
    internal HashSet<(string Project, string Dataset, string Table)> ClaimsOf(string connectionId)
    {
        if (!shortLivedClaims.TryGetValue(connectionId, out var claims)) return [];
        var now = UtcNow();
        lock (claims)
        {
            foreach (var aged in claims.Tables.Where(pair => pair.Value.At + ShortLivedClaimLifetime <= now).Select(pair => pair.Key).ToList()) claims.Tables.Remove(aged);
            return [.. claims.Tables.Keys];
        }
    }

    /// <summary>Sets a dataset's overlay from its listing's left-out tables: the claimed ones. A listing cut short keeps what the
    /// overlay had, as it may not have reached those tables. Every dataset's overlay is first trimmed to the same claims, so the whole
    /// overlay never holds more than <see cref="MaxShortLivedClaims"/>.</summary>
    private void SetShortLivedLocked(State state, string project, string dataset, HashSet<(string, string, string)> claimed, List<BigQueryShortLivedTable> leftOut, bool cut)
    {
        LiveShortLivedLocked(state, claimed);
        var key = (project, dataset);
        var kept = new Dictionary<string, BigQueryShortLivedTable>(StringComparer.Ordinal);
        if (cut && state.ShortLivedOverlay.TryGetValue(key, out var earlier))
            foreach (var table in earlier) kept[table.Name] = table;
        foreach (var table in leftOut)
            if (claimed.Contains((project, dataset, table.Name))) kept[table.Name] = table;
        if (kept.Count == 0) state.ShortLivedOverlay.Remove(key);
        else state.ShortLivedOverlay[key] = [.. kept.Values];
    }

    /// <summary>The overlay as the editor's lookup reads it: tables not yet expired and still claimed; the others leave it.</summary>
    private Dictionary<(string Project, string Dataset), IReadOnlyList<BigQueryShortLivedTable>>? LiveShortLivedLocked(State state, HashSet<(string, string, string)> claimed)
    {
        if (state.ShortLivedOverlay.Count == 0) return null;
        var now = (long)(UtcNow() - DateTime.UnixEpoch).TotalMilliseconds;
        Dictionary<(string Project, string Dataset), IReadOnlyList<BigQueryShortLivedTable>>? live = null;
        foreach (var ((project, dataset), tables) in state.ShortLivedOverlay.ToList())
        {
            tables.RemoveAll(table => table.Expires <= now || !claimed.Contains((project, dataset, table.Name)));
            if (tables.Count == 0) state.ShortLivedOverlay.Remove((project, dataset));
            else (live ??= [])[(project, dataset)] = [.. tables];
        }
        return live;
    }

    /// <summary>How many tables a connection's overlay holds as stored, before a read trims it (the checks read it).</summary>
    internal int ShortLivedOverlayHeldForTests(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return 0;
        lock (state.Gate) return state.ShortLivedOverlay.Values.Sum(tables => tables.Count);
    }

    /// <summary>The live overlay of a connection (the checks read it).</summary>
    internal IReadOnlyDictionary<(string Project, string Dataset), IReadOnlyList<BigQueryShortLivedTable>> ShortLivedOverlayOf(string connectionId)
    {
        var empty = new Dictionary<(string Project, string Dataset), IReadOnlyList<BigQueryShortLivedTable>>();
        if (!states.TryGetValue(connectionId, out var state)) return empty;
        lock (state.Gate) return LiveShortLivedLocked(state, ClaimsOf(connectionId)) ?? empty;
    }
}
