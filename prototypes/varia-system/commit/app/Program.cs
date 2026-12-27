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
    case "own-sql": await Proof.RunAsync(args[1..], OwnSql.AllAsync); break;
    case "safeguards": await Proof.RunAsync(args[1..], Safeguards.AllAsync); break;
    case "cost": await Proof.RunAsync(args[1..], proof => Cost.MeasureAsync((SqlServerTarget)proof.Target, 400, proof.Say, proof.Case)); break;
    case "cost-here": await Cost.HereAsync(); break;
    case "time": await Proof.RunAsync([], Sentences.TimeAsync); break;
    default: throw new ArgumentException($"Unknown part {args[0]}.");
}

/// <summary>The databases and the cases of one command of proof.json.</summary>
sealed class Proof
{
    private readonly List<object> _cases = [];
    private string _container = "", _name = "";

    public Server Admin { get; private set; } = null!;
    /// <summary>The login of a step, with and without the right to see old transactions.</summary>
    public Server Sees { get; private set; } = null!;
    public Server Blind { get; private set; } = null!;
    public ITarget Target => ITarget.Of(Admin);

    /// <summary>One part on each container, side by side, because most of the time goes by with waiting. Without a container it runs once. The names
    /// of the cases begin with the container's.</summary>
    public static async Task RunAsync(string[] containers, Func<Proof, Task> part)
    {
        var clock = Stopwatch.StartNew();
        string?[] places = containers.Length == 0 ? [null] : [.. containers];
        var proofs = await Task.WhenAll(places.Select(container => OneAsync(container, part)));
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
            string Value(string name) => Variable($"VARIA_PROOF_{container.ToUpperInvariant().Replace('-', '_')}_{name}");
            proof._container = Value("CONTAINER");
            proof.Admin = new Server("sqlserver", Value("HOST"), int.Parse(Value("PORT_1433")), Value("USER"), Value("PASSWORD"), "varia_proof_commit");
            (proof.Sees, proof.Blind) = await proof.Target.SetUpAsync();
            proof.Say($"{await proof.Target.VersionAsync()}");
        }
        await part(proof);
        return proof;
    }

    private static string Variable(string name) => Environment.GetEnvironmentVariable(name) ?? throw new InvalidOperationException($"{name} is not set.");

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
        foreach (string action in new[] { "kill", "start" })
        {
            using var docker = Process.Start(new ProcessStartInfo("docker", [action, _container]) { RedirectStandardOutput = true })!;
            await docker.WaitForExitAsync();
            if (docker.ExitCode != 0) throw new InvalidOperationException($"docker {action} ended with {docker.ExitCode}.");
        }
        var waited = Stopwatch.StartNew();
        while (true)
        {
            try { await Target.CountAsync("nothing"); return; }
            catch (System.Data.Common.DbException) when (waited.Elapsed.TotalMinutes < 3) { await Task.Delay(500); }
        }
    }
}
