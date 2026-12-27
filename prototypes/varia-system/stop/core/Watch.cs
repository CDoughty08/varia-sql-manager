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
/// Only the saved progress says whether the execution is over. Any code in the process can end it, with any exit code.
/// </summary>
public static class Watch
{
    /// <param name="start">Starts a process that opens the execution in <paramref name="folder"/>, and calls <see cref="StopRun.Finish"/> when all is done.</param>
    /// <param name="giveUp">Ends the process for good.</param>
    /// <param name="wait">How long code may ignore a Stop, or the end of its cleanup time.</param>
    /// <param name="most">After so many processes that ended too early the work is stopped, so that the cleanups run. A cleanup in which so many ended has failed, so that the one around it runs.</param>
    public static async Task<WatchReport> RunAsync(string folder, Func<Process> start, TimeSpan wait, TimeSpan allowance, CancellationToken giveUp = default, int most = 10)
    {
        List<int> codes = [];
        int ended = 0, inWork = 0, inNothing = 0, ranOut = 0;
        Dictionary<string, int> inCleanup = [];
        while (true)
        {
            giveUp.ThrowIfCancellationRequested();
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
            StopJournal left = StopJournal.Read(folder);
            if (left.Finished) return new(codes.Count, ended, codes);

            string why = $"The process ended {most} times before the execution was over.";
            if (StopRun.SavedStop(folder) is null)
            {
                if (++inWork >= most) StopRun.SaveStop(folder, why);
            }
            // A cleanup that ran out of time does not begin again, so the next process comes further.
            else if (left.RanOut.Count > ranOut) ranOut = left.RanOut.Count;
            else if (left.InnerLanes is { Count: > 0 } lanes)
            {
                foreach (string id in lanes) inCleanup[id] = inCleanup.GetValueOrDefault(id) + 1;
                string[] failed = [.. lanes.Where(id => inCleanup[id] >= most)];
                if (failed.Length > 0) StopJournal.RunOut(folder, failed, why);
            }
            else if (++inNothing >= most) throw new InvalidOperationException($"{why} It was stopped already, and no cleanup was running.");
        }
    }
}
