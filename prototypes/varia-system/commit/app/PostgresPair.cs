/// <summary>Streaming replication and a promotion by hand. A copy of PostgreSQL is one of the whole server, so each target has a server of its own, both in
/// the same container.</summary>
sealed class PostgresPair(Box a, Box b) : Pair(a, b)
{
    private const string Folder = "/var/lib/postgresql/varia_";
    private static int Port(string name) => name == Names[0] ? 5432 : 5433;
    private static string Start(string name) => $"pg_ctl --pgdata={Folder}{name} --log={Folder}{name}.log --options=\"-p {Port(name)} -c listen_addresses=* -c max_connections=200\" --timeout=60 --wait start > /dev/null";

    public override Server Direct(Box box, Side side) => side.Admin with { Host = box.Server(5432, "").Host, Port = box.Port(Port(side.Name)) };
    private string Link(Side side) => $"host={Main.Name} port={Port(side.Name)} user=postgres application_name=copy";
    private PostgresTarget Main1(Side side) => new(Direct(Main, side));
    private PostgresTarget Copy1(Side side) => new(Direct(Copy, side));

    protected override async Task<Side[]> MakeAsync()
    {
        var sides = new List<Side>();
        foreach (string name in Names)
        {
            // The link needs no password: only the two containers are in this network.
            await Main.ShellAsync($"""
                umask 077
                printf %s "$POSTGRES_PASSWORD" > /tmp/word
                initdb --username=postgres --pwfile=/tmp/word --auth=scram-sha-256 --pgdata={Folder}{name} > /dev/null
                rm /tmp/word
                printf 'host all all all scram-sha-256\nhost replication postgres all trust\n' >> {Folder}{name}/pg_hba.conf
                {Start(name)}
                """);
            var direct = Main.Server(Port(name), "varia_proof_commit");
            var (sees, blind) = await new PostgresTarget(direct).SetUpAsync();
            sides.Add(Through(name, direct, sees, blind));
        }
        return [.. sides];
    }

    public override async Task LinkAsync() => await Task.WhenAll(Sides.Select(async side =>
    {
        string folder = Folder + side.Name, main = Link(side);
        // What was set by hand on the main server is not for the copy.
        await Copy.ShellAsync($"""
            rm -rf {folder}
            pg_basebackup --dbname='{main}' --pgdata={folder} --checkpoint=fast
            echo "primary_conninfo = '{main}'" > {folder}/postgresql.auto.conf
            touch {folder}/standby.signal
            {Start(side.Name)}
            """);
        // Now each commit waits until the copy has it on its disk.
        if (!side.Behind)
        {
            await Main1(side).ScalarAsync("ALTER SYSTEM SET synchronous_standby_names = '*'");
            await Main1(side).ScalarAsync("SELECT pg_reload_conf()");
        }
        await UntilAsync($"the copy of {side.Name} follows", async () => await Main1(side).ScalarAsync("SELECT count(*) FROM pg_stat_replication WHERE state = 'streaming' AND sync_state = @state", ("state", side.Behind ? "async" : "sync")) is 1L);
    }));

    public override async Task FallBehindAsync(Side side)
    {
        await Copy.ShellAsync($"echo \"primary_conninfo = ''\" > {Folder}{side.Name}/postgresql.auto.conf; pg_ctl --pgdata={Folder}{side.Name} reload > /dev/null");
        await UntilAsync("the copy stops receiving", async () => await Copy1(side).ScalarAsync("SELECT count(*) FROM pg_stat_wal_receiver") is 0L);
    }

    /// <summary>The copy receives again.</summary>
    public Task CatchUpAsync(Side side) => Copy.ShellAsync($"echo \"primary_conninfo = '{Link(side)}'\" > {Folder}{side.Name}/postgresql.auto.conf; pg_ctl --pgdata={Folder}{side.Name} reload > /dev/null");

    protected override Task PromoteAsync(Side side) => Copy.ShellAsync($"pg_ctl --pgdata={Folder}{side.Name} --timeout=60 --wait promote > /dev/null");

    /// <summary>Stops the copy that has taken over and starts it again, as after a change of its settings.</summary>
    public Task RestartCopyAsync(Side side) => Copy.ShellAsync($"pg_ctl --pgdata={Folder}{side.Name} --mode=fast --wait stop > /dev/null; {Start(side.Name)}");

    /// <summary>The copy that took over dies too. The old main server comes back as a copy that never reached it, and takes over from there.</summary>
    public async Task OldMainTakesOverAsync()
    {
        await Copy.KillAsync();
        await Main.StartAsync();
        await Task.WhenAll(Sides.Select(async side =>
        {
            string folder = Folder + side.Name;
            await Main.ShellAsync($"echo \"primary_conninfo = ''\" > {folder}/postgresql.auto.conf; touch {folder}/standby.signal");
            await OpenOldAsync(side);
            await Main.ShellAsync($"pg_ctl --pgdata={folder} --timeout=60 --wait promote > /dev/null");
            side.Address.TargetPort = Direct(Main, side).Port;
        }));
        // Nothing in it runs by itself, so it can become the copy again.
        await Copy.StartAsync();
    }

    // Its container only sleeps, so nothing in it has started by itself.
    protected override Task OpenOldAsync(Side side) => Main.ShellAsync($"rm -f {Folder}{side.Name}/postmaster.pid /var/run/postgresql/.s.PGSQL.{Port(side.Name)}*; {Start(side.Name)}");

    protected override Task ForgetOldAsync() => Main.ShellAsync(string.Join("\n", Names.Select(name => $"pg_ctl --pgdata={Folder}{name} --mode=immediate --wait stop > /dev/null")));
}
