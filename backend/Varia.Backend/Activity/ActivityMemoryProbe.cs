using System.Globalization;
using Varia.Backend.Live;

namespace Varia.Backend.Activity;

/// <summary>One sample of the <c>activity.memory</c> probe: TempDB file space allocation, top TempDB sessions, and top
/// memory clerks. A table whose statement failed is null so its pane keeps the last rows beside the error.</summary>
internal sealed record ActivityMemorySample(
    List<LiveRow>? TempdbSpace, long TempdbSpaceMore,
    List<LiveRow>? TempdbSessions, long TempdbSessionsMore,
    List<LiveRow>? MemoryClerks, long MemoryClerksMore,
    long? BufferPoolMb = null);

/// <summary>Builds the <c>activity.memory</c> probe's three snapshot tables (<c>tempdbSpace</c>, <c>tempdbSessions</c>,
/// <c>memoryClerks</c>) from <c>tempdb.sys.dm_db_file_space_usage</c>, <c>tempdb.sys.dm_db_session_space_usage</c>,
/// <c>tempdb.sys.dm_db_task_space_usage</c> and <c>sys.dm_os_memory_clerks</c>, plus the manual one-shot
/// <c>activity.bufferPoolSnapshot</c> database breakdown.</summary>
internal sealed class ActivityMemoryProbe
{
    private const double PagesPerMb = 128.0; // 8 KiB per SQL Server page -> 128 pages per MiB.
    private const double KbPerMb = 1024.0;
    private const double BytesPerMb = 1024.0 * 1024.0;
    private const int ResourceDatabaseId = 32_767;

    private readonly ActivityCatalog catalog;
    private readonly ActivityRowWriter space;
    private readonly ActivityRowWriter sessions;
    private readonly ActivityRowWriter clerks;

    public ActivityMemoryProbe(ActivityCatalog catalog)
    {
        this.catalog = catalog;
        space = new(catalog.Table("tempdbSpace"));
        sessions = new(catalog.Table("tempdbSessions"));
        clerks = new(catalog.Table("memoryClerks"));
    }

    public ActivityRowWriter SpaceWriter => space;
    public ActivityRowWriter SessionsWriter => sessions;
    public ActivityRowWriter ClerksWriter => clerks;

    public ActivityMemorySample Build(IReadOnlyDictionary<string, ActivityResult> results)
    {
        var (spaceRows, spaceMore) = BuildTempdbSpace(results.GetValueOrDefault("tempdbFiles"));
        var (sessionRows, sessionMore) = BuildTempdbSessions(results.GetValueOrDefault("tempdbSessions"));
        var (clerkRows, clerkMore, bufferPoolMb) = BuildMemoryClerks(results.GetValueOrDefault("memoryClerks"));
        return new(spaceRows, spaceMore, sessionRows, sessionMore, clerkRows, clerkMore, bufferPoolMb);
    }

    private (List<LiveRow>? Rows, long More) BuildTempdbSpace(ActivityResult? result)
    {
        if (result is null) return (null, 0);
        var cap = (int)catalog.Limit("tempdbFiles");
        var rows = new List<LiveRow>(Math.Min(cap, result.Rows.Count));
        foreach (var row in result.Rows.Take(cap))
        {
            var fileId = result.Int(row, "file_id") ?? 0;
            var totalPages = Math.Max(0L, result.Long(row, "total_page_count") ?? 0);
            var allocatedPages = Math.Max(0L, result.Long(row, "allocated_extent_page_count") ?? 0);
            var freePages = Math.Max(0L, result.Long(row, "unallocated_extent_page_count") ?? 0);
            var userPages = Math.Max(0L, result.Long(row, "user_object_reserved_page_count") ?? 0);
            var internalPages = Math.Max(0L, result.Long(row, "internal_object_reserved_page_count") ?? 0);
            var versionPages = Math.Max(0L, result.Long(row, "version_store_reserved_page_count") ?? 0);
            var usedPct = totalPages > 0 ? Math.Clamp(allocatedPages * 100.0 / totalPages, 0.0, 100.0) : 0.0;

            var cells = space.New();
            space.Set(cells, "fileId", LiveCell.Of(fileId));
            space.Set(cells, "fileName", LiveCell.Of(result.Text(row, "file_name") ?? ("file " + fileId.ToString(CultureInfo.InvariantCulture))));
            space.Set(cells, "totalMb", ActivityRowWriter.Decimal(totalPages / PagesPerMb, 2));
            space.Set(cells, "allocatedMb", ActivityRowWriter.Decimal(allocatedPages / PagesPerMb, 2));
            space.Set(cells, "userObjectsMb", ActivityRowWriter.Decimal(userPages / PagesPerMb, 2));
            space.Set(cells, "internalObjectsMb", ActivityRowWriter.Decimal(internalPages / PagesPerMb, 2));
            space.Set(cells, "versionStoreMb", ActivityRowWriter.Decimal(versionPages / PagesPerMb, 2));
            space.Set(cells, "freeMb", ActivityRowWriter.Decimal(freePages / PagesPerMb, 2));
            space.Set(cells, "usedPercent", ActivityRowWriter.Decimal(usedPct, 1));
            rows.Add(new LiveRow(cells));
        }
        return (rows, Math.Max(0, result.Rows.Count - cap));
    }

    private (List<LiveRow>? Rows, long More) BuildTempdbSessions(ActivityResult? result)
    {
        if (result is null) return (null, 0);
        var cap = (int)catalog.Limit("tempdbSessions");
        var rows = new List<LiveRow>(Math.Min(cap, result.Rows.Count));
        foreach (var row in result.Rows.Take(cap))
        {
            var sessionId = result.Int(row, "session_id") ?? 0;
            var sessUserAlloc = Math.Max(0L, result.Long(row, "user_objects_alloc_page_count") ?? 0);
            var sessUserDealloc = Math.Max(0L, result.Long(row, "user_objects_dealloc_page_count") ?? 0);
            var sessIntAlloc = Math.Max(0L, result.Long(row, "internal_objects_alloc_page_count") ?? 0);
            var sessIntDealloc = Math.Max(0L, result.Long(row, "internal_objects_dealloc_page_count") ?? 0);
            var taskUserAlloc = Math.Max(0L, result.Long(row, "task_user_alloc") ?? 0);
            var taskUserDealloc = Math.Max(0L, result.Long(row, "task_user_dealloc") ?? 0);
            var taskIntAlloc = Math.Max(0L, result.Long(row, "task_internal_alloc") ?? 0);
            var taskIntDealloc = Math.Max(0L, result.Long(row, "task_internal_dealloc") ?? 0);

            var netUserPages = Math.Max(0L, (sessUserAlloc - sessUserDealloc) + (taskUserAlloc - taskUserDealloc));
            var netInternalPages = Math.Max(0L, (sessIntAlloc - sessIntDealloc) + (taskIntAlloc - taskIntDealloc));
            var netPages = netUserPages + netInternalPages;
            if (netPages <= 0) continue;
            var sessionAllocPages = sessUserAlloc + sessIntAlloc;
            var taskAllocPages = taskUserAlloc + taskIntAlloc;

            var cells = sessions.New();
            sessions.Set(cells, "sessionId", LiveCell.Of(sessionId));
            sessions.Set(cells, "login", LiveCell.Of(result.Text(row, "login_name")));
            sessions.Set(cells, "database", LiveCell.Of(result.Text(row, "database_name")));
            sessions.Set(cells, "status", LiveCell.Of(result.Text(row, "status")));
            sessions.Set(cells, "netMb", ActivityRowWriter.Decimal(netPages / PagesPerMb, 2));
            sessions.Set(cells, "userObjectsMb", ActivityRowWriter.Decimal(netUserPages / PagesPerMb, 2));
            sessions.Set(cells, "internalObjectsMb", ActivityRowWriter.Decimal(netInternalPages / PagesPerMb, 2));
            sessions.Set(cells, "sessionAllocMb", ActivityRowWriter.Decimal(sessionAllocPages / PagesPerMb, 2));
            sessions.Set(cells, "taskAllocMb", ActivityRowWriter.Decimal(taskAllocPages / PagesPerMb, 2));
            sessions.Set(cells, "hostName", LiveCell.Of(result.Text(row, "host_name")));
            sessions.Set(cells, "application", LiveCell.Of(result.Text(row, "program_name")));
            rows.Add(new LiveRow(cells));
        }
        return (rows, Math.Max(0, result.Rows.Count - cap));
    }

    private (List<LiveRow>? Rows, long More, long? BufferPoolMb) BuildMemoryClerks(ActivityResult? result)
    {
        if (result is null) return (null, 0, null);
        var cap = (int)catalog.Limit("memoryClerks");
        var taken = result.Rows.Take(cap).ToList();
        var totalPagesKb = taken.Sum(row => Math.Max(0L, result.Long(row, "pages_kb") ?? 0));
        long? bufferPoolMb = null;
        var rows = new List<LiveRow>(taken.Count);
        foreach (var row in taken)
        {
            var clerkType = result.Text(row, "clerk_type") ?? "";
            var pagesKb = Math.Max(0L, result.Long(row, "pages_kb") ?? 0);
            var vmReservedKb = Math.Max(0L, result.Long(row, "vm_reserved_kb") ?? 0);
            var vmCommittedKb = Math.Max(0L, result.Long(row, "vm_committed_kb") ?? 0);
            var aweKb = Math.Max(0L, result.Long(row, "awe_kb") ?? 0);
            var sharedCommittedKb = Math.Max(0L, result.Long(row, "shared_committed_kb") ?? 0);
            var sharePct = totalPagesKb > 0 ? Math.Clamp(pagesKb * 100.0 / totalPagesKb, 0.0, 100.0) : 0.0;
            if (string.Equals(clerkType, "MEMORYCLERK_SQLBUFFERPOOL", StringComparison.OrdinalIgnoreCase))
                bufferPoolMb = (long)Math.Round(pagesKb / KbPerMb);

            var cells = clerks.New();
            clerks.Set(cells, "type", LiveCell.Of(clerkType));
            clerks.Set(cells, "pagesMb", ActivityRowWriter.Decimal(pagesKb / KbPerMb, 2));
            clerks.Set(cells, "sharePercent", ActivityRowWriter.Decimal(sharePct, 1));
            clerks.Set(cells, "vmCommittedMb", ActivityRowWriter.Decimal(vmCommittedKb / KbPerMb, 2));
            clerks.Set(cells, "vmReservedMb", ActivityRowWriter.Decimal(vmReservedKb / KbPerMb, 2));
            clerks.Set(cells, "aweMb", ActivityRowWriter.Decimal(aweKb / KbPerMb, 2));
            clerks.Set(cells, "sharedCommittedMb", ActivityRowWriter.Decimal(sharedCommittedKb / KbPerMb, 2));
            clerks.Set(cells, "nodes", LiveCell.Of(result.Int(row, "node_count") ?? 0));
            rows.Add(new LiveRow(cells));
        }
        return (rows, Math.Max(0, result.Rows.Count - cap), bufferPoolMb);
    }

    /// <summary>Turns the manual one-shot <c>activity.bufferPoolSnapshot</c> rows into a bounded database breakdown.
    /// Pool-wide totals (<c>pool_total_pages</c>, <c>pool_dirty_pages</c>, <c>pool_free_bytes</c> from window aggregates
    /// over the same scan) drive the summary figures and every database's <c>Share (%)</c> even when truncated at
    /// <paramref name="rowCap"/>.</summary>
    public static ActivityBufferPoolSnapshotResult BuildBufferPoolSnapshot(
        IReadOnlyList<object?[]> rows,
        int rowCap,
        long elapsedMs,
        string? capturedAt)
    {
        var truncated = rows.Count > rowCap;
        var taken = rows.Take(rowCap).ToList();
        var takenPages = 0L;
        var takenDirtyPages = 0L;
        var takenFreeBytes = 0L;
        var raw = new List<(int DatabaseId, string Name, long Pages, long DirtyPages, long FreeBytes)>(taken.Count);
        foreach (var row in taken)
        {
            var databaseId = row[0] is null ? 0 : Convert.ToInt32(row[0], CultureInfo.InvariantCulture);
            var name = row[1] as string ?? (databaseId == ResourceDatabaseId
                ? "ResourceDB (mssqlsystemresource)"
                : "database " + databaseId.ToString(CultureInfo.InvariantCulture));
            var pages = Math.Max(0L, row[2] is null ? 0L : Convert.ToInt64(row[2], CultureInfo.InvariantCulture));
            var dirty = Math.Clamp(row[3] is null ? 0L : Convert.ToInt64(row[3], CultureInfo.InvariantCulture), 0L, pages);
            var freeBytes = Math.Max(0L, row[4] is null ? 0L : Convert.ToInt64(row[4], CultureInfo.InvariantCulture));
            takenPages += pages;
            takenDirtyPages += dirty;
            takenFreeBytes += freeBytes;
            raw.Add((databaseId, name, pages, dirty, freeBytes));
        }
        var hasPoolTotals = taken.Count > 0 && taken[0].Length >= 8 && taken[0][5] is not null;
        var totalPages = hasPoolTotals
            ? Math.Max(takenPages, Convert.ToInt64(taken[0][5], CultureInfo.InvariantCulture))
            : takenPages;
        var totalDirtyPages = hasPoolTotals && taken[0][6] is not null
            ? Math.Clamp(Math.Max(takenDirtyPages, Convert.ToInt64(taken[0][6], CultureInfo.InvariantCulture)), 0L, totalPages)
            : takenDirtyPages;
        var totalFreeBytes = hasPoolTotals && taken[0][7] is not null
            ? Math.Max(takenFreeBytes, Convert.ToInt64(taken[0][7], CultureInfo.InvariantCulture))
            : takenFreeBytes;
        var databases = new List<ActivityBufferPoolDatabaseDto>(raw.Count);
        foreach (var entry in raw)
        {
            var cachedMb = Math.Round(entry.Pages / PagesPerMb, 2);
            var dirtyMb = Math.Round(entry.DirtyPages / PagesPerMb, 2);
            var cleanMb = Math.Round(Math.Max(0L, entry.Pages - entry.DirtyPages) / PagesPerMb, 2);
            var freeSpaceMb = Math.Round(entry.FreeBytes / BytesPerMb, 2);
            var share = totalPages > 0 ? Math.Round(Math.Clamp(entry.Pages * 100.0 / totalPages, 0.0, 100.0), 1) : 0.0;
            databases.Add(new(entry.DatabaseId, entry.Name, cachedMb, dirtyMb, cleanMb, freeSpaceMb, share, entry.Pages));
        }
        return new(
            databases,
            Math.Round(totalPages / PagesPerMb, 2),
            Math.Round(totalDirtyPages / PagesPerMb, 2),
            Math.Round(totalFreeBytes / BytesPerMb, 2),
            totalPages,
            truncated,
            capturedAt,
            elapsedMs);
    }
}
