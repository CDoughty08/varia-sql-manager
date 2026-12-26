using System.Diagnostics;

// Waiting for many processes at once takes threads.
ThreadPool.SetMinThreads(200, 200);

switch (args[0])
{
    case "coordinator": await Coordinator.RunAsync(args[1..]); break;
    case "worker": await Worker.RunAsync(); break;
    case "combinations": await Proof.RunAsync(args[1], Combinations.AllAsync); break;
    case "mistakes": await Proof.RunAsync(args[1], Combinations.MistakesAsync); break;
    case "sentences": await Proof.RunAsync(args[1], Sentences.AllAsync); break;
    case "time": await Proof.RunAsync(null, Sentences.TimeAsync); break;
    default: throw new ArgumentException($"Unknown part {args[0]}.");
}

/// <summary>The databases and the cases of one command of proof.json.</summary>
sealed class Proof
{
    private readonly List<object> _cases = [];
    private string _container = "";

    public Server Admin { get; private set; } = null!;
    /// <summary>The login of a step, with and without the right to see old transactions.</summary>
    public Server Sees { get; private set; } = null!;
    public Server Blind { get; private set; } = null!;
    public ITarget Target => ITarget.Of(Admin);

    public static async Task RunAsync(string? container, Func<Proof, Task> part)
    {
        var clock = Stopwatch.StartNew();
        var proof = new Proof();
        if (container is not null)
        {
            string Value(string name) => Variable($"VARIA_PROOF_{container.ToUpperInvariant().Replace('-', '_')}_{name}");
            proof._container = Value("CONTAINER");
            proof.Admin = new Server("sqlserver", Value("HOST"), int.Parse(Value("PORT_1433")), Value("USER"), Value("PASSWORD"), "varia_proof_commit");
            (proof.Sees, proof.Blind) = await proof.Target.SetUpAsync();
            proof.Say($"  {await proof.Target.VersionAsync()}");
        }
        await part(proof);
        string processor = File.ReadLines("/proc/cpuinfo").FirstOrDefault(line => line.StartsWith("model name", StringComparison.Ordinal))?.Split(':')[1].Trim() ?? "?";
        proof.Say($"  took {clock.Elapsed.TotalSeconds:0} s on {Environment.ProcessorCount} processors, {processor}, {GC.GetGCMemoryInfo().TotalAvailableMemoryBytes >> 30} GB");
        await File.WriteAllTextAsync(Variable("VARIA_PROOF_CASES"), Json.Write(proof._cases));
    }

    private static string Variable(string name) => Environment.GetEnvironmentVariable(name) ?? throw new InvalidOperationException($"{name} is not set.");

    public void Case(string name, bool passed, string? detail = null)
    {
        _cases.Add(new { name, passed, detail });
        Say($"  {(passed ? "yes" : "NO ")}  {name}{(detail is null ? "" : $" ({detail})")}");
    }

    public void Say(string text) => Console.WriteLine(text);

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
