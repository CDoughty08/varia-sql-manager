using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text.Json;

namespace Varia.Proof.WriterSpeed;

/// <summary>
/// The loads that decide the answer. These rules were set before the first of them, and none looks at how fast a load was.
/// Before each run it waits until the whole processor is at most 25% busy for a second. A run does not count if all other
/// programs together used more than 25% of the processor while it loaded. It is then made again at once, up to
/// <see cref="MostAgain"/> times. If it still does not count, or if the wait took a minute, the session ends, so that no one
/// waits for the lock in vain. The next session goes on where that one ended, in the same order. Every run is written down.
/// The middle of the runs that count decides, and the extension is too slow if it takes more than 10% longer than built in for
/// any load.
/// <para>A second part, by its own command, asks where the processor time of the writer goes. The same rule says which of its runs
/// count. No limit was set for it, and it decides nothing.</para>
/// </summary>
internal static partial class Timings
{
    private const int Rounds = 5, RoundsOfSends = 3, RoundsOfCalls = 3, MostAgain = 4, TooSlowPercent = 10;
    private const double MostBusy = 0.25;
    private static readonly double MostOthers = MostBusy * Environment.ProcessorCount;
    private const string Bcp = "bcp";

    private sealed record Load(Table Table, bool Key, long Rows)
    {
        public string Name => $"{Table.Name}, {(Key ? "clustered key" : "no index")}";
    }

    /// <param name="Others">How many processors the programs besides the writer and SQL Server kept busy, on average.</param>
    private sealed record Run(int Session, int Number, string Part, int Round, string Load, string Way, string Call, int RowsPerSend, long Rows, double Seconds, double WriterProcessor, double ServerProcessor, double Others, bool Counts, string? Difference);

    public static async Task RunAsync(bool processor, bool small)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("The timed loads read how busy the processor is in the way of Windows.");
        if (Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SCRATCH") != "1") throw new InvalidOperationException("Set VARIA_TEST_SQL_SCRATCH=1 to allow a scratch database on this server.");
        if (!small && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("VARIA_LOCK_HELD"))) throw new InvalidOperationException("Run this under scripts/machine-lock.mjs exclusive, so that no other heavy run goes beside it.");
        CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
        string work = Directory.CreateTempSubdirectory("varia-writer-").FullName;
        if (new DriveInfo(work).AvailableFreeSpace < 200L << 30) throw new InvalidOperationException("Less than 200 GB of the disk are free. This needs about 20.");
        try { await RunAsync(processor, small, work); }
        finally { Cases.Leave(work); }
    }

    [SupportedOSPlatform("windows")]
    private static async Task RunAsync(bool processor, bool small, string work)
    {
        long narrowRows = small ? 500_000 : 5_000_000, wideRows = small ? 100_000 : 1_000_000;
        (int rounds, int roundsOfSends, int roundsOfCalls) = small ? (1, 1, 1) : (Rounds, RoundsOfSends, RoundsOfCalls);
        string folder = await Ways.CompileAsync(work);
        var order = new Random(12);
        // The sessions before this one, if they did not get to the end.
        string? kept = !small && Environment.GetEnvironmentVariable("VARIA_PROOF_OUT") is { Length: > 0 } output ? Path.Combine(output, processor ? "processor.json" : "runs.json") : null;
        List<Run> runs = kept is not null && File.Exists(kept) ? JsonSerializer.Deserialize<List<Run>>(await File.ReadAllTextAsync(kept))! : [];
        int session = runs.Count == 0 ? 1 : runs[^1].Session + 1;
        Dictionary<string, double> bytesPerRow = [];
        string[] ways = !processor && Scratch.WindowsSignIn && await BcpVersionAsync() is { } version ? [.. Ways.Both, Bcp] : Ways.Both;
        await using Scratch scratch = await Scratch.MakeAsync(small ? (1, 1) : (8, 8));
        object?[] server = await scratch.RunAsync("SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(60)), CAST(SERVERPROPERTY('Edition') AS nvarchar(100)), (SELECT recovery_model_desc FROM sys.databases WHERE database_id = DB_ID()), CAST((SELECT value_in_use FROM sys.configurations WHERE name = 'max degree of parallelism') AS int), (SELECT CONCAT(net_transport, ', encrypted: ', encrypt_option) FROM sys.dm_exec_connections WHERE session_id = @@SPID AND parent_connection_id IS NULL)");
        Console.WriteLine($"SQL Server {server[0]}, {server[1]}, recovery {server[2]}, at most {server[3]} processors per query, connected over {server[4]}. .NET {Environment.Version}. bcp: {(ways.Contains(Bcp) ? await BcpVersionAsync() : "not used")}");

        Load[] loads = [.. new[] { (Table: Table.Narrow(), Rows: narrowRows), (Table: Table.Wide(), Rows: wideRows) }.SelectMany(table => new[] { false, true }.Select(key => new Load(table.Table, key, table.Rows)))];
        foreach (Load load in loads.Where(load => !load.Key))
        {
            string source = $"{load.Table.Name}Source";
            await scratch.RunAsync(load.Table.Create(source, key: false));
            await scratch.RunAsync(load.Table.Insert(source), ("@rows", load.Rows));
            object?[] bytes = await scratch.RunAsync($"SELECT SUM(CAST({string.Join(" + ", load.Table.Schema.Columns.Select(column => $"ISNULL(DATALENGTH([{column.Name}]), 0)"))} AS bigint)) FROM dbo.[{source}]");
            bytesPerRow[load.Table.Name] = Convert.ToDouble(bytes[0]) / load.Rows;
            if (ways.Contains(Bcp)) await BcpAsync(scratch.BcpArguments(source, "out", BcpFile(work, load.Table)), []);
            double[] making = [.. Enumerable.Range(0, 5).Select(_ =>
            {
                long begin = Stopwatch.GetTimestamp(), made = 0;
                foreach (var batch in load.Table.Batches(load.Rows)) made += batch.Count;
                return made / Stopwatch.GetElapsedTime(begin).TotalSeconds;
            }).Order()];
            Console.WriteLine($"{load.Table.Name}: {load.Rows:N0} rows, {bytesPerRow[load.Table.Name]:N1} bytes in the values of a row. Making them alone: {making[2]:N0} rows per second in the middle, {making[0]:N0} at worst");
        }

        Console.WriteLine($"Session {session}, after {runs.Count} runs");
        // The first load also waits for the files of tempdb to grow, so one goes ahead in each session and never counts.
        bool quiet = await MeasureAsync("first", 1, loads[1], Ways.BuiltIn, 0);
        // Both ways with the call that hides nothing. Then what the asynchronous call adds, with and without spinning.
        for (int round = 1; processor && round <= rounds; round++)
            foreach (Load load in Mixed(loads))
                foreach (string way in Mixed(ways)) quiet = quiet && await MeasureAsync("processor", round, load, way, 0, Ways.Blocking);
        for (int round = 1; processor && round <= roundsOfCalls; round++)
            foreach (Load load in Mixed(loads))
                foreach (string call in Mixed([Ways.Async, Ways.AsyncNoSpin])) quiet = quiet && await MeasureAsync("calls", round, load, Ways.BuiltIn, 0, call);
        for (int round = 1; !processor && round <= rounds; round++)
            foreach (Load load in Mixed(loads))
                foreach (string way in Mixed(ways)) quiet = quiet && await MeasureAsync("ways", round, load, way, 0);
        // One send is what an INSERT is, so it decides. How much the size of a send matters is only written down.
        for (int round = 1; !processor && round <= roundsOfSends; round++)
            foreach (Load load in Mixed(loads))
                foreach (int rowsPerSend in Mixed([10_000, 100_000])) quiet = quiet && await MeasureAsync("sends", round, load, Ways.BuiltIn, rowsPerSend);
        if (!quiet) Console.WriteLine("The PC was not quiet enough. Run this again later, and it goes on from here.");
        await SummaryAsync();

        T[] Mixed<T>(T[] items) { T[] mixed = [.. items]; order.Shuffle(mixed); return mixed; }

        // Whether there is a run that counts, from now or from an earlier session.
        async Task<bool> MeasureAsync(string part, int round, Load load, string way, int rowsPerSend, string call = Ways.Async)
        {
            if (runs.Any(run => run.Counts && (run.Part, run.Round, run.Load, run.Way, run.Call, run.RowsPerSend) == (part, round, load.Name, way, call, rowsPerSend))) return true;
            for (int again = 0; again <= MostAgain; again++)
            {
                if (!await QuietAsync()) return false;
                await scratch.RunAsync($"DROP TABLE IF EXISTS dbo.Target, dbo.Warm; {load.Table.Create("Target", load.Key)} {load.Table.Create("Warm", load.Key)}");
                TimeSpan busyBefore = default, busyAfter = default;
                long serverBefore = 0, serverAfter = 0, begin = 0;
                TimeSpan passed = default;
                async Task Ready()
                {
                    await scratch.RunAsync("TRUNCATE TABLE dbo.Warm; CHECKPOINT;");
                    serverBefore = await ServerProcessorAsync(scratch);
                    (busyBefore, begin) = (Busy(), Stopwatch.GetTimestamp());
                }
                async Task Done()
                {
                    (passed, busyAfter) = (Stopwatch.GetElapsedTime(begin), Busy());
                    serverAfter = await ServerProcessorAsync(scratch);
                }
                Loaded loaded;
                if (way == Bcp)
                {
                    await Ready();
                    // The same three settings as the writer, the packet size of its driver, and one send with one commit.
                    (double seconds, double processor) = await BcpAsync(scratch.BcpArguments("Target", "in", BcpFile(work, load.Table)), ["-k", "-h", "CHECK_CONSTRAINTS,FIRE_TRIGGERS", "-a", "8000"]);
                    await Done();
                    loaded = new(load.Rows, seconds, processor, Bcp, false, "");
                }
                else loaded = await OneLoad.StartAsync(scratch, way, folder, load.Table, "dbo.Target", "dbo.Warm", load.Rows, rowsPerSend, warmUp: true, Ready, Done, call);
                double serverSeconds = (serverAfter - serverBefore) / 1000.0;
                double others = Math.Max(0, ((busyAfter - busyBefore).TotalSeconds - loaded.ProcessorSeconds - serverSeconds) / passed.TotalSeconds);
                string? difference = await scratch.DifferenceAsync(load.Table.Schema, $"{load.Table.Name}Source", "Target");
                var run = new Run(session, runs.Count + 1, part, round, load.Name, way, call, rowsPerSend, loaded.Rows, loaded.Seconds, loaded.ProcessorSeconds, serverSeconds, others, part != "first" && others <= MostOthers, difference);
                runs.Add(run);
                Console.WriteLine($"| {run.Number} | {part} {round} | {load.Name} | {way} | {(processor ? call : rowsPerSend == 0 ? "all" : $"{rowsPerSend:N0}")} | {run.Seconds:0.000} | {run.WriterProcessor:0.00} | {run.ServerProcessor:0.00} | {others:0.00} | {(run.Counts ? "yes" : "no")} | {difference ?? "none"} |");
                // At once, so that nothing is lost if the program is stopped.
                if (kept is not null) await File.WriteAllTextAsync(kept, JsonSerializer.Serialize(runs, new JsonSerializerOptions { WriteIndented = true }));
                if (run.Counts || part == "first") return true;
            }
            return false;
        }

        async Task SummaryAsync()
        {
            Console.WriteLine("");
            Console.WriteLine($"| Load | Way | {(processor ? "Call" : "Rows per send")} | Runs | Seconds, middle | Lowest to highest | Spread | Rows per second | MB per second | Processor, writer | Processor, SQL Server |");
            Console.WriteLine("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
            foreach (var group in runs.Where(run => run.Counts).GroupBy(run => (run.Load, run.RowsPerSend, run.Call, run.Way)).OrderBy(group => group.Key.RowsPerSend).ThenBy(group => group.Key.Load).ThenBy(group => group.Key.Call).ThenBy(group => Array.IndexOf(ways, group.Key.Way)))
            {
                double seconds = Middle(group.Select(run => run.Seconds)), least = group.Min(run => run.Seconds), most = group.Max(run => run.Seconds), rowsPerSecond = group.First().Rows / seconds;
                Console.WriteLine($"| {group.Key.Load} | {group.Key.Way} | {(processor ? group.Key.Call : group.Key.RowsPerSend == 0 ? "all" : $"{group.Key.RowsPerSend:N0}")} | {group.Count()} | {seconds:0.00} | {least:0.00} to {most:0.00} | {(most - least) / seconds * 100:0.0}% | {rowsPerSecond:N0} | {rowsPerSecond * bytesPerRow[group.Key.Load.Split(',')[0]] / 1e6:N0} | {Middle(group.Select(run => run.WriterProcessor)):0.00} s ({group.Min(run => run.WriterProcessor):0.00} to {group.Max(run => run.WriterProcessor):0.00}) | {Middle(group.Select(run => run.ServerProcessor)):0.0} s |");
            }
            Console.WriteLine("");
            List<object> cases = [];
            string[] different = [.. runs.Where(run => run.Difference is not null || run.Rows != loads.First(load => load.Name == run.Load).Rows).Select(run => $"run {run.Number}: {run.Difference}")];
            cases.Add(new { name = "every timed load equals the source", passed = different.Length == 0, detail = different.Length == 0 ? $"{runs.Count} loads" : string.Join("; ", different) });
            if (processor)
            {
                int wanted = loads.Length * (rounds * ways.Length + roundsOfCalls * 2), counted = runs.Count(run => run.Counts);
                cases.Add(new { name = "enough runs count", passed = counted == wanted, detail = $"{counted} of {wanted}" });
            }
            foreach (Load load in processor ? [] : loads)
            {
                double[] Seconds(string way) => [.. runs.Where(run => run.Counts && run.Part == "ways" && run.Load == load.Name && run.Way == way).Select(run => run.Seconds)];
                double[] builtIn = Seconds(Ways.BuiltIn), extension = Seconds(Ways.AsExtension);
                bool enough = builtIn.Length == rounds && extension.Length == rounds;
                double percent = enough ? (Middle(extension) / Middle(builtIn) - 1) * 100 : double.NaN;
                cases.Add(new { name = $"{load.Name}: the extension takes at most {TooSlowPercent}% longer", passed = enough && percent <= TooSlowPercent, detail = enough ? $"{percent:+0.0;-0.0}%" : $"only {builtIn.Length} and {extension.Length} runs count" });
            }
            foreach (object one in cases) Console.WriteLine(one.ToString()!);
            await Cases.SaveAsync(cases);
        }
    }

    [SupportedOSPlatform("windows")]
    private static async Task<bool> QuietAsync()
    {
        for (int second = 0; second < 60; second++)
        {
            (TimeSpan before, long begin) = (Busy(), Stopwatch.GetTimestamp());
            await Task.Delay(1000);
            if ((Busy() - before) / Stopwatch.GetElapsedTime(begin) <= MostOthers) return true;
        }
        return false;
    }

    private static double Middle(IEnumerable<double> values)
    {
        double[] sorted = [.. values.Order()];
        return sorted.Length % 2 == 1 ? sorted[sorted.Length / 2] : (sorted[sorted.Length / 2 - 1] + sorted[sorted.Length / 2]) / 2;
    }

    /// <summary>Milliseconds of the whole SQL Server, so also what it does for others and in the background.</summary>
    private static async Task<long> ServerProcessorAsync(Scratch scratch) => (long)(await scratch.RunAsync("SELECT process_kernel_time_ms + process_user_time_ms FROM sys.dm_os_sys_info"))[0]!;

    private static string BcpFile(string work, Table table) => Path.Combine(work, $"{table.Name}.bcp");

    private static async Task<(double Seconds, double Processor)> BcpAsync(string[] what, string[] settings)
    {
        long begin = Stopwatch.GetTimestamp();
        using var process = Process.Start(new ProcessStartInfo(Bcp, [.. what, "-n", .. settings]) { RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true })!;
        Task<string> output = process.StandardOutput.ReadToEndAsync(), error = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync();
        double seconds = Stopwatch.GetElapsedTime(begin).TotalSeconds;
        await Task.WhenAll(output, error);
        // Its own text can name the server.
        return process.ExitCode == 0 ? (seconds, process.TotalProcessorTime.TotalSeconds) : throw new InvalidOperationException($"bcp ended with exit code {process.ExitCode}.");
    }

    private static async Task<string?> BcpVersionAsync()
    {
        try
        {
            using var process = Process.Start(new ProcessStartInfo(Bcp, ["-v"]) { RedirectStandardOutput = true, CreateNoWindow = true })!;
            string text = await process.StandardOutput.ReadToEndAsync();
            await process.WaitForExitAsync();
            return text.Split('\n').FirstOrDefault(line => line.Contains("Version", StringComparison.OrdinalIgnoreCase))?.Trim();
        }
        catch (System.ComponentModel.Win32Exception) { return null; }
    }

    /// <summary>The time that all processors together were busy since the PC started.</summary>
    [SupportedOSPlatform("windows")]
    private static TimeSpan Busy() => GetSystemTimes(out long idle, out long kernel, out long user) ? TimeSpan.FromTicks(kernel + user - idle) : throw new InvalidOperationException("Windows did not say how busy the processor is.");

    // The time of the kernel includes the idle time.
    [LibraryImport("kernel32.dll", SetLastError = true)]
    [SupportedOSPlatform("windows")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetSystemTimes(out long idle, out long kernel, out long user);
}
