using System.Diagnostics;

namespace Varia.Proof.Stop;

/// <param name="Processes">How many processes the execution needed.</param>
/// <param name="Ended">How many of them were ended because they ignored the Stop.</param>
public sealed record WatchReport(int Processes, int Ended, IReadOnlyList<int> ExitCodes);

/// <summary>
/// The worker's side: runs an execution in a process, ends that process if it ignores a Stop for too long, and starts
/// another one for the cleanup that is left. While a cleanup is within its own time, the time that the process has is not
/// counted. It goes on afterwards and does not begin again, and a piece of work may begin only so many cleanups after the
/// Stop, one after the other: a library may call code with a cleanup for ever.
/// </summary>
public static class Watch
{
    private const int MostProcesses = 10;

    /// <param name="start">Starts a process that opens the execution in <paramref name="folder"/>, and ends with 0 when all is done.</param>
    /// <param name="giveUp">Ends the process for good.</param>
    /// <param name="wait">How long code may ignore a Stop, or the end of its cleanup time.</param>
    public static async Task<WatchReport> RunAsync(string folder, Func<Process> start, TimeSpan wait, TimeSpan allowance, CancellationToken giveUp = default)
    {
        List<int> codes = [];
        int ended = 0;
        while (codes.Count < MostProcesses)
        {
            using Process process = start();
            Dictionary<string, long> cleanups = [];
            TimeSpan ignored = TimeSpan.Zero;
            long? quiet = null;
            Task exit = process.WaitForExitAsync();
            while (await Task.WhenAny(exit, Task.Delay(50)) != exit)
            {
                if (giveUp.IsCancellationRequested)
                {
                    process.Kill();
                    giveUp.ThrowIfCancellationRequested();
                }
                if (StopRun.SavedStop(folder) is null) continue;
                StopJournal journal = StopJournal.Read(folder);
                // Not only what the process says: one that hangs may not come to say that a cleanup ran out of time.
                bool cleaning = false;
                foreach (string id in journal.Running)
                {
                    if (!cleanups.TryGetValue(id, out long seen)) cleanups.Add(id, seen = Stopwatch.GetTimestamp());
                    cleaning |= !journal.TooMany(id) && Stopwatch.GetElapsedTime(seen) < allowance + journal.Longer.GetValueOrDefault(id) + wait;
                }
                if (cleaning) { quiet = null; continue; }
                // Only between two looks without a cleanup, so that no part of a cleanup is counted.
                long now = Stopwatch.GetTimestamp();
                if (quiet is { } last) ignored += Stopwatch.GetElapsedTime(last, now);
                quiet = now;
                if (ignored < wait) continue;
                process.Kill();
                await exit;
                if (journal.Running.Count > 0) StopJournal.RunOut(folder, journal.Running);
                ended++;
                break;
            }
            await exit;
            codes.Add(process.ExitCode);
            if (process.ExitCode == 0) return new(codes.Count, ended, codes);
        }
        throw new InvalidOperationException($"The execution did not end after {MostProcesses} processes.");
    }
}
