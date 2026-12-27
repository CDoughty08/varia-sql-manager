namespace Varia.Proof.DebugNodes;

/// <summary>function update-servers, the second example of platform-functions.md. It waits, so its stop points wait too.</summary>
public static class UpdateServers
{
#if STOPS
    private const int EachServer = 0, UpdateOne = 1, Remove = 2, EachPackage = 3, IfOutdated = 4, Install = 5, AddUpdated = 6, PutBack = 7, ReturnNode = 8;
    public static readonly FunctionMap Map = new("update-servers",
        new("each-server", "For each server, at once", Var.Of<int>("atOnce")),
        new("update-one", "Sequence Update one server", Var.Of<Server>("server")),
        new("remove", "LoadBalancer.Remove", Var.Of<Server>("server")),
        new("each-package", "For each package", Var.Of<Server>("server")),
        new("if-outdated", "If package.IsOutdated", Var.Of<Server>("server"), Var.Of<Package>("package"), Var.Of<int>("packageTurn")),
        new("install", "Call install-package", Var.Of<Server>("server"), Var.Of<Package>("package"), Var.Of<int>("packageTurn")) { IsCall = true },
        new("add-updated", "Add 1 to updated", Var.Of<Server>("server"), Var.Of<Package>("package"), Var.Of<int>("packageTurn")),
        new("put-back", "Finally: LoadBalancer.Add", Var.Of<Server>("server")),
        new("return", "Return updated", Var.Of<long>("updated")));
#endif

    public static async Task<long> CallAsync(IReadOnlyList<Server> servers, int atOnce, TimeSpan timeLimit, World world, Run run)
    {
        var updated = new Sum();
#if STOPS
        At at = run.At.Enter(Map);
        if (at.Stops(EachServer)) { at.Show("atOnce", atOnce); await at.PauseAsync(run.Stop); }
#endif
        await Loop.ForEachAsync(servers, atOnce, async server =>
        {
#if STOPS
            using At item = at.Item(server.Id);
            if (item.Stops(UpdateOne)) { item.Show("server", server); await item.PauseAsync(run.Stop); }
#endif
            // Update one server
            using var limit = new TimeLimit(timeLimit, run.Stop);
#if STOPS
            using var clock = item.Holds(limit);
#endif
            try
            {
#if STOPS
                if (item.Stops(Remove)) { item.Show("server", server); await item.PauseAsync(limit.Token); }
#endif
                await world.RemoveAsync(server, limit.Token);
#if STOPS
                if (item.Stops(EachPackage)) { item.Show("server", server); await item.PauseAsync(limit.Token); }
                int packageTurn = 0;
#endif
                foreach (Package package in server.Packages)
                {
                    limit.Token.ThrowIfCancellationRequested();
#if STOPS
                    packageTurn++;
                    if (item.Stops(IfOutdated)) { item.Show("server", server); item.Show("package", package); item.Show("packageTurn", packageTurn); await item.PauseAsync(limit.Token); }
#endif
                    if (package.IsOutdated)
                    {
#if STOPS
                        if (item.Stops(Install)) { item.Show("server", server); item.Show("package", package); item.Show("packageTurn", packageTurn); await item.PauseAsync(limit.Token); }
                        await InstallPackage.CallAsync(server, package, world, new Run(limit.Token) { At = item.Calls(Install) });
#else
                        await InstallPackage.CallAsync(server, package, world, new Run(limit.Token));
#endif
#if STOPS
                        if (item.Stops(AddUpdated)) { item.Show("server", server); item.Show("package", package); item.Show("packageTurn", packageTurn); await item.PauseAsync(limit.Token); }
#endif
                        updated.Add(1);
                    } // if
                } // package
            }
            finally
            {
                // Its own time, which neither Stop nor the limit above cuts short.
                using var cleanup = new TimeLimit(TimeSpan.FromSeconds(60), CancellationToken.None);
#if STOPS
                using var cleanupClock = item.Holds(cleanup);
                if (item.Stops(PutBack)) { item.Show("server", server); await item.PauseAsync(cleanup.Token); }
#endif
                await world.AddAsync(server, cleanup.Token);
            }
        }, run.Stop); // server
#if STOPS
        if (at.Stops(ReturnNode)) { at.Show("updated", updated.Total); await at.PauseAsync(run.Stop); }
#endif
        return updated.Total;
    }
}

/// <summary>function install-package, which update-servers calls.</summary>
public static class InstallPackage
{
#if STOPS
    private const int VersionNode = 0, Copy = 1, IfFresh = 2, FreshInstall = 3, Upgrade = 4;
    public static readonly FunctionMap Map = new("install-package",
        new("version", "Variable version", Var.Of<Server>("server"), Var.Of<Package>("package")),
        new("copy", "Host.Copy", Var.Of<Server>("server"), Var.Of<Package>("package"), Var.Changes<string>("version")),
        new("if-new", "If the server never had it", Var.Of<Server>("server"), Var.Of<Package>("package"), Var.Changes<string>("version")),
        new("install-new", "Host.Install, first the tools", Var.Of<Server>("server"), Var.Of<Package>("package"), Var.Changes<string>("version")),
        new("install", "Host.Install", Var.Of<Server>("server"), Var.Of<Package>("package"), Var.Changes<string>("version")));
#endif

    public static async Task CallAsync(Server server, Package package, World world, Run run)
    {
#if STOPS
        At at = run.At.Enter(Map);
        if (at.Stops(VersionNode)) { at.Show("server", server); at.Show("package", package); await at.PauseAsync(run.Stop); }
#endif
        string version = package.Wanted;
#if STOPS
        if (at.Stops(Copy)) { at.Show("server", server); at.Show("package", package); at.Show("version", version); await at.PauseAsync(run.Stop); at.Take("version", ref version); }
#endif
        await world.CopyAsync(server, package.Name, version, run.Stop);
#if STOPS
        if (at.Stops(IfFresh)) { at.Show("server", server); at.Show("package", package); at.Show("version", version); await at.PauseAsync(run.Stop); at.Take("version", ref version); }
#endif
        if (package.Has == "")
        {
#if STOPS
            if (at.Stops(FreshInstall)) { at.Show("server", server); at.Show("package", package); at.Show("version", version); await at.PauseAsync(run.Stop); at.Take("version", ref version); }
#endif
            await world.InstallAsync(server, $"{package.Name}-tools", version, run.Stop);
        } // if
#if STOPS
        if (at.Stops(Upgrade)) { at.Show("server", server); at.Show("package", package); at.Show("version", version); await at.PauseAsync(run.Stop); at.Take("version", ref version); }
#endif
        await world.InstallAsync(server, package.Name, version, run.Stop);
    }
}
