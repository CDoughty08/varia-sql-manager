using System.Diagnostics;
using System.Reflection;
using System.Runtime.Loader;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Proof.Extensions;
using Varia.Proof.Rows;

namespace Varia.Proof.WriterSpeed;

/// <summary>The two ways to get the writer.</summary>
internal static class Ways
{
    public const string BuiltIn = "built in", AsExtension = "extension";
    public static readonly string[] Both = [BuiltIn, AsExtension];

    /// <summary>How the writer calls SqlBulkCopy. The answer is about the first. The others show where its processor time goes.</summary>
    public const string Async = "async", AsyncNoSpin = "async, no spinning", Blocking = "blocking";

    private static Extension? loaded;

    public static async Task<string> CompileAsync(string work)
    {
        string source = typeof(Ways).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(item => item.Key == "Writer").Value!;
        string version = typeof(SqlConnection).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()!.InformationalVersion.Split('+', '-')[0];
        CompileResult made = await Compiler.CompileAsync(new CompileRequest
        {
            Name = "SqlServerConnector",
            Sources = [.. Directory.GetFiles(source, "*.cs").Order(StringComparer.Ordinal)],
            Output = Path.Combine(work, "extension"),
            Packages = await Packages.RestoreAsync(Path.Combine(work, "packages"), [("Microsoft.Data.SqlClient", version)]),
            Shared = [typeof(IWriter).Assembly.Location, typeof(Batch).Assembly.Location]
        });
        return made.Succeeded ? Path.Combine(work, "extension") : throw new InvalidOperationException(string.Join(Environment.NewLine, made.Errors));
    }

    public static IWriter Writer(string way, string folder, string call = Async)
    {
        if (way == BuiltIn) return call == Blocking ? new BlockingWriter() : new SqlServerWriter();
        // Loaded for the life of the process, as in the process of one execution, which ends with it.
        loaded ??= Extension.Load(folder, shared: [typeof(IWriter).Assembly, typeof(Batch).Assembly], canUnload: false);
        return (IWriter)Activator.CreateInstance(loaded.Assembly.GetType((call == Blocking ? typeof(BlockingWriter) : typeof(SqlServerWriter)).FullName!)!)!;
    }

    /// <summary>Where the writer and its driver came from: the program or the extension. Ask after the first load.</summary>
    public static string Origin(IWriter writer)
    {
        Assembly own = writer.GetType().Assembly;
        AssemblyLoadContext context = AssemblyLoadContext.GetLoadContext(own)!;
        Assembly[] drivers = [.. context.Assemblies.Where(assembly => assembly.GetName().Name == "Microsoft.Data.SqlClient")];
        return $"{(context == AssemblyLoadContext.Default ? "program" : "extension")}, {drivers.Length} driver{(drivers.Length == 1 ? "" : "s")} there, version {drivers.FirstOrDefault()?.GetName().Version}";
    }
}

/// <param name="Seconds">From the call of the writer to its return, so with the commit.</param>
/// <param name="ProcessorSeconds">Of the process of the writer in that time, all threads together.</param>
internal sealed record Loaded(long Rows, double Seconds, double ProcessorSeconds, string Origin, bool OtherDriver, string Call);

/// <summary>One load in a process of its own, so that no way finds code that another one has warmed up.</summary>
internal static class OneLoad
{
    private const int WarmUpRows = 200_000;

    /// <summary>The child. It says that it is ready, waits for a line, loads, and prints what it measured.</summary>
    public static async Task RunAsync(string way, string call, string folder, string tableName, string target, string warm, long rows, int rowsPerSend, bool warmUp)
    {
        string connection = Environment.GetEnvironmentVariable("VARIA_WRITER_CONNECTION")!;
        Table table = Table.Of(tableName);
        IWriter writer = Ways.Writer(way, folder, call);
        // .NET compiles code again, and better, once it was used for a while. That should be over before the clock starts.
        for (int time = 0; warmUp && time < 3; time++)
        {
            await writer.WriteAsync(connection, warm, table.Schema, table.Batches(WarmUpRows, from: (long)time * WarmUpRows), rowsPerSend, CancellationToken.None);
            await Task.Delay(300);
        }
        GC.Collect();
        GC.WaitForPendingFinalizers();
        GC.Collect();
        Console.WriteLine("ready");
        Console.ReadLine();

        using var process = Process.GetCurrentProcess();
        TimeSpan before = process.TotalProcessorTime;
        long begin = Stopwatch.GetTimestamp();
        long written = await writer.WriteAsync(connection, target, table.Schema, table.Batches(rows), rowsPerSend, CancellationToken.None);
        double seconds = Stopwatch.GetElapsedTime(begin).TotalSeconds;
        process.Refresh();
        double processor = (process.TotalProcessorTime - before).TotalSeconds;
        bool otherDriver = way != Ways.BuiltIn && AssemblyLoadContext.Default.Assemblies.Any(assembly => assembly.GetName().Name == "Microsoft.Data.SqlClient");
        Console.WriteLine(JsonSerializer.Serialize(new Loaded(written, seconds, processor, Ways.Origin(writer), otherDriver, writer.GetType().Name == nameof(BlockingWriter) ? Ways.Blocking : Ways.Async)));
    }

    /// <param name="ready">Called when the child waits, right before the load.</param>
    /// <param name="done">Called right after it.</param>
    public static async Task<Loaded> StartAsync(Scratch scratch, string way, string folder, Table table, string target, string warm, long rows, int rowsPerSend, bool warmUp, Func<Task>? ready = null, Func<Task>? done = null, string call = Ways.Async)
    {
        var start = new ProcessStartInfo(Compiler.DotNet, [typeof(OneLoad).Assembly.Location, "load", way, call, folder, table.Name, target, warm, $"{rows}", $"{rowsPerSend}", $"{warmUp}"]) { RedirectStandardInput = true, RedirectStandardOutput = true, CreateNoWindow = true };
        // Not as an argument, which other programs can see.
        start.Environment["VARIA_WRITER_CONNECTION"] = scratch.Connection;
        // The threads of the pool then sleep at once when they have nothing to do. .NET reads it only when a process starts.
        if (call == Ways.AsyncNoSpin) start.Environment["DOTNET_ThreadPool_UnfairSemaphoreSpinLimit"] = "0";
        using var child = Process.Start(start)!;
        if (await child.StandardOutput.ReadLineAsync() != "ready") throw new InvalidOperationException("The process of the load ended before it was ready.");
        if (ready is not null) await ready();
        await child.StandardInput.WriteLineAsync("go");
        await child.StandardInput.FlushAsync();
        string? answer = await child.StandardOutput.ReadLineAsync();
        if (done is not null) await done();
        await child.WaitForExitAsync();
        return child.ExitCode == 0 && answer is not null ? JsonSerializer.Deserialize<Loaded>(answer)! : throw new InvalidOperationException($"The process of the load ended with exit code {child.ExitCode}.");
    }
}
