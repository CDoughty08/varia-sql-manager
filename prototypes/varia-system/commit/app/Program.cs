using System.Diagnostics;

// Waiting for many processes at once takes threads.
ThreadPool.SetMinThreads(200, 200);

switch (args[0])
{
    case "coordinator": await Coordinator.RunAsync(args[1..]); break;
    case "worker": await Worker.RunAsync(); break;
    case "combinations": await Proof.RunAsync(args[1..], Combinations.AllAsync); break;
    case "mistakes": await Proof.RunAsync(args[1..], Combinations.MistakesAsync); break;
    case "sentences": await Proof.RunAsync(args[1..], Sentences.AllAsync); break;
    case "own-sql": await Proof.RunAsync(args[1..], proof => proof.Target is PostgresTarget ? PostgresOwnSql.AllAsync(proof) : OwnSql.AllAsync(proof)); break;
    case "servers": await Proof.RunAsync(args[1..], PostgresServers.AllAsync); break;
    case "safeguards": await Proof.RunAsync(args[1..], Safeguards.AllAsync); break;
    case "failover": await Proof.RunPairsAsync(args[2..], (proof, a, b) => Failover.AllAsync(proof, a, b, int.Parse(args[1]))); break;
    case "cost": await Proof.RunAsync(args[1..], proof => Cost.MeasureAsync((SqlServerTarget)proof.Target, 400, proof.Say, proof.Case, new SqlServerTarget(proof.Sees))); break;
    case "cost-here": await Cost.HereAsync(); break;
    case "time": await Proof.RunAsync([], Sentences.TimeAsync); break;
    default: throw new ArgumentException($"Unknown part {args[0]}.");
}

/// <summary>The databases and the cases of one command of proof.json.</summary>
sealed class Proof
{
    private readonly List<object> _cases = [];
    private string _name = "";
    private Box _box = null!;

    public Server Admin { get; private set; } = null!;
    /// <summary>The login of a step, with and without the right to see old transactions.</summary>
    public Server Sees { get; private set; } = null!;
    public Server Blind { get; private set; } = null!;
    public ITarget Target => ITarget.Of(Admin);

    /// <summary>One part on each container, side by side, because most of the time goes by with waiting. Without a container it runs once. The names
    /// of the cases begin with the container's.</summary>
    public static Task RunAsync(string[] containers, Func<Proof, Task> part) => RunAsync(containers, containers.Length == 0 ? [OneAsync(null, part)] : [.. containers.Select(container => OneAsync(container, part))]);

    /// <summary>One part on each pair of linked containers, side by side. The two are named like the pair, with -a and -b.</summary>
    public static Task RunPairsAsync(string[] pairs, Func<Proof, Box, Box, Task> part) => RunAsync(pairs, [.. pairs.Select(async pair =>
    {
        var proof = new Proof { _name = $"{pair}: " };
        // The others go on for many minutes, and their end would otherwise come before this error.
        try { await part(proof, new Box($"{pair}-a"), new Box($"{pair}-b")); }
        catch (Exception error) { proof.Say($"broke: {error}"); throw; }
        return proof;
    })]);

    private static async Task RunAsync(string[] containers, Task<Proof>[] parts)
    {
        var clock = Stopwatch.StartNew();
        var proofs = await Task.WhenAll(parts);
        // An error that the worker did not expect ends it like a fault, and the case around it may pass all the same.
        if (containers.Length > 0) proofs[0].Case("no worker of this part broke", Machine.Broken == 0, $"{Machine.Broken} broke");
        string processor = File.ReadLines("/proc/cpuinfo").FirstOrDefault(line => line.StartsWith("model name", StringComparison.Ordinal))?.Split(':')[1].Trim() ?? "?";
        Console.WriteLine($"  took {clock.Elapsed.TotalSeconds:0} s on {Environment.ProcessorCount} processors, {processor}, {GC.GetGCMemoryInfo().TotalAvailableMemoryBytes >> 30} GB");
        await File.WriteAllTextAsync(Variable("VARIA_PROOF_CASES"), Json.Write(proofs.SelectMany(proof => proof._cases)));
    }

    private static async Task<Proof> OneAsync(string? container, Func<Proof, Task> part)
    {
        var proof = new Proof();
        if (container is not null)
        {
            proof._name = $"{container}: ";
            proof._box = new Box(container);
            proof.Admin = proof._box.Server(proof._box.Postgres ? 5432 : 1433, "varia_proof_commit");
            (proof.Sees, proof.Blind) = await proof.Target.SetUpAsync();
            proof.Say($"{await proof.Target.VersionAsync()}");
        }
        await part(proof);
        return proof;
    }

    public static string Variable(string name) => Environment.GetEnvironmentVariable(name) ?? throw new InvalidOperationException($"{name} is not set.");

    public void Case(string name, bool passed, string? detail = null)
    {
        lock (_cases) _cases.Add(new { name = _name + name, passed, detail });
        Say($"{(passed ? "yes" : "NO ")}  {name}{(detail is null ? "" : $" ({detail})")}");
    }

    /// <summary>A few at a time: every load starts a process, and most of them then wait.</summary>
    public async Task SideBySideAsync(IEnumerable<Func<Task>> all)
    {
        using var lanes = new SemaphoreSlim(6);
        await Task.WhenAll(all.Select(async one =>
        {
            await lanes.WaitAsync();
            try { await one(); } finally { lanes.Release(); }
        }));
    }

    public void Say(string text) => Console.WriteLine($"  {_name}{text}");

    /// <summary>Kills the database's container and starts it again. Its port outside stays the same.</summary>
    public async Task RestartAsync()
    {
        await _box.KillAsync();
        await _box.StartAsync();
        await UntilItAnswersAsync();
    }

    /// <summary>The server behind another port of the same container, with the same administrator.</summary>
    public Server Other(int port, string? database = null) => Admin with { Port = _box.Port(port), Database = database ?? Admin.Database };

    /// <summary>Runs a script in the container, as the user of the database.</summary>
    public Task ShellAsync(string script) => _box.ShellAsync(script);

    public async Task UntilItAnswersAsync()
    {
        var waited = Stopwatch.StartNew();
        while (true)
        {
            try { await Target.CountAsync("nothing"); return; }
            catch (System.Data.Common.DbException) when (waited.Elapsed.TotalMinutes < 3) { await Task.Delay(100); }
        }
    }
}
