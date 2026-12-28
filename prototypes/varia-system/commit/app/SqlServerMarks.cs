/// <summary>What SQL Server says about restores, on both servers and around each failover.</summary>
sealed class SqlServerMarks(Proof proof)
{
    public sealed record Mark(string Server, string Fork, string LastLogBackup, string FirstFork, string ForkPoint);

    /// <summary>Main and copy: right before the kill. After: on the copy once it has taken over. Old: on the old main server when it is back.</summary>
    private sealed record Around(Side Side, Mark Main, Mark Copy, Mark After, Mark Old);

    private readonly List<Around> _all = [];

    /// <summary>Reads the marks around the next failover.</summary>
    public void Watch(SqlServerPair pair) => pair.Watch = (side, main, copy, after, old) => { lock (_all) _all.Add(new Around(side, main, copy, after, old)); };

    private static string Compare(string before, string after) =>
        before == after ? before == "" ? "empty" : "same" : before == "" || after == "" ? "empty on one" : decimal.Parse(after, System.Globalization.CultureInfo.InvariantCulture) < decimal.Parse(before, System.Globalization.CultureInfo.InvariantCulture) ? "lower" : "higher";

    private static string Count(IEnumerable<string> some) => string.Join(", ", some.GroupBy(one => one).OrderByDescending(group => group.Count()).Select(group => $"{group.Count()} {group.Key}"));

    private static string Describe(IEnumerable<Around> some) =>
        $"recovery_fork_guid: {Count(some.Select(one => one.Main.Fork == one.After.Fork ? "same" : "new"))}; last_log_backup_lsn: {Count(some.Select(one => Compare(one.Main.LastLogBackup, one.After.LastLogBackup)))}; on the copy before the failover the guid was {Count(some.Select(one => one.Copy.Fork == one.Main.Fork ? "the same as on the main server" : one.Copy.Fork == "" ? "empty" : "another one"))}; "
        + $"on the old main server afterwards: {Count(some.Select(one => one.Old.Fork == one.Main.Fork ? "same" : "new"))}; fork_point_lsn: {Count(some.Select(one => one.After.ForkPoint == "" ? "empty" : one.After.ForkPoint == one.Main.ForkPoint ? "same" : "new"))}";

    public void Judge(int rounds)
    {
        foreach (var group in _all.GroupBy(one => one.Side))
            proof.Case(group.Key.Behind ? "behind: a failover to a copy that was behind gives the database a new recovery_fork_guid" : "complete: a failover to a complete copy keeps the recovery_fork_guid",
                group.Count() == rounds && group.All(one => one.Main.Fork != "" && one.Main.Fork != one.After.Fork == group.Key.Behind), Describe(group));
    }

    /// <summary>A failover without a kill, once for each target: the main server gives its part away first.</summary>
    public static async Task PlannedAsync(Proof proof, SqlServerPair pair)
    {
        var marks = new SqlServerMarks(proof);
        await pair.LinkAsync();
        foreach (var side in pair.Sides)
        {
            await pair.BackUpLogAsync(side);
            marks._all.Add(await pair.PlannedAsync(side, (main, copy, after) => new Around(side, main, copy, after, main)));
        }
        foreach (var one in marks._all) proof.Say($"a planned failover, {(one.Side.Behind ? "without waiting for the copy, which had everything" : "with a copy that each commit waits for")}: {Describe([one])}");
    }
}
