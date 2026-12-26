using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace Varia.Proof.Extensions;

/// <summary>What became of a compile. <paramref name="Errors"/> has at least one text if it did not succeed.</summary>
/// <param name="Died">The process ended without an answer: it crashed, or it was ended at the time limit.</param>
/// <param name="ProcessId">The process that compiled. It is gone by now.</param>
public sealed record CompileResult(bool Succeeded, IReadOnlyList<string> Errors, IReadOnlyList<string> Notes, bool Died, int ProcessId, TimeSpan Time, long PeakBytes);

/// <summary>Compiles in a process that ends afterwards, so that source which crashes the compiler takes nothing else along.</summary>
public static class Compiler
{
    private const int KeptErrorText = 2000;

    /// <summary>The compile program, beside which are the reference files and the generators of .NET.</summary>
    public static string ProgramPath { get; } = Path.GetFullPath(typeof(Compiler).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(item => item.Key == "Compiler").Value!);

    /// <summary>The dotnet that runs this process. The compile program needs only the runtime, not the SDK.</summary>
    public static string DotNet { get; } = Path.GetFullPath(Path.Combine(RuntimeEnvironment.GetRuntimeDirectory(), "../../..", OperatingSystem.IsWindows() ? "dotnet.exe" : "dotnet"));

    public static async Task<CompileResult> CompileAsync(CompileRequest request, TimeSpan? limit = null, string? dotnet = null, string? program = null, CancellationToken stop = default)
    {
        string folder = Directory.CreateTempSubdirectory("varia-compile-").FullName;
        try
        {
            string question = Path.Combine(folder, "request.json"), answer = Path.Combine(folder, "answer.json");
            await File.WriteAllTextAsync(question, JsonSerializer.Serialize(request), stop);
            long begin = Stopwatch.GetTimestamp();
            using var process = Process.Start(new ProcessStartInfo(dotnet ?? DotNet, [program ?? ProgramPath, question, answer]) { RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true })!;
            Task<string> output = StartOfAsync(process.StandardOutput), error = StartOfAsync(process.StandardError);
            using var end = CancellationTokenSource.CreateLinkedTokenSource(stop);
            end.CancelAfter(limit ?? TimeSpan.FromMinutes(2));
            bool late = false;
            try { await process.WaitForExitAsync(end.Token); }
            catch (OperationCanceledException)
            {
                process.Kill(entireProcessTree: true);
                await process.WaitForExitAsync(CancellationToken.None);
                stop.ThrowIfCancellationRequested();
                late = true;
            }
            TimeSpan time = Stopwatch.GetElapsedTime(begin);
            if (!late && process.ExitCode == 0 && File.Exists(answer))
            {
                CompileAnswer given = JsonSerializer.Deserialize<CompileAnswer>(await File.ReadAllTextAsync(answer, CancellationToken.None))!;
                return new(given.Succeeded, given.Errors, given.Notes, false, process.Id, time, given.PeakBytes);
            }
            string why = late ? $"The compiler was ended because it took longer than {(limit ?? TimeSpan.FromMinutes(2)).TotalSeconds:0.#} seconds."
                : $"The compiler crashed with exit code {process.ExitCode}: {await error}{await output}".TrimEnd();
            return new(false, [why], [], true, process.Id, time, 0);
        }
        finally { Directory.Delete(folder, recursive: true); }
    }

    // Reads on to the end, so that the process never waits, but keeps only the start: a stack overflow prints megabytes.
    private static async Task<string> StartOfAsync(StreamReader reader)
    {
        char[] buffer = new char[4096];
        string kept = "";
        for (int read; (read = await reader.ReadAsync(buffer)) > 0;)
            if (kept.Length < KeptErrorText) kept += new string(buffer, 0, Math.Min(read, KeptErrorText - kept.Length));
        return kept;
    }
}
