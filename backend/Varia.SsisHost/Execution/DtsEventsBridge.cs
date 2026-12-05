using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Text.RegularExpressions;
using System.Threading;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Execution;

/// <summary>
/// Dynamic IDTSEvents bridge invoked by a Reflection.Emit.TypeBuilder proxy emitted against runtime-loaded ManagedDTS.
/// Captures OnPreExecute, OnPostExecute, OnProgress, OnError, OnWarning, OnInformation, OnTaskFailed,
/// OnCustomEvent (OnPipelineRowsSent / Tier B debuggerWait), and OnQueryCancel without compile-time SSIS references.
/// </summary>
internal sealed class DtsEventsBridge : IDynamicMethodBridge
{
    private static readonly Regex WroteRowsRegex = new(
        @"(?:""(?<comp>[^""]+)""\s+wrote\s+(?<rows>[\d,]+)\s+rows?|(?<comp>[^""\r\n:]+?)\s+wrote\s+(?<rows>[\d,]+)\s+rows?)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex DebuggerWaitPidRegex = new(
        @"""debuggerWait""[\s\S]*?""pid""\s*:\s*(?<pid>\d+)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private readonly ExecutionEventBatcher batcher;
    private readonly Func<bool> isCancelled;
    private readonly Action<int>? onScriptProxyPid;
    private readonly ConcurrentDictionary<string, long> startTicks = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, bool> failedNodes = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, long> cumulativePipelineRows = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> suppressedTapComponents = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> suppressedUpstreamPaths = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, InjectedTapRecord> downstreamPathAliases = new(StringComparer.OrdinalIgnoreCase);
    private int errorCount;
    private int warningCount;

    public DtsEventsBridge(
        ExecutionEventBatcher batcher,
        Func<bool> isCancelled,
        Action<int>? onScriptProxyPid = null)
    {
        this.batcher = batcher ?? throw new ArgumentNullException(nameof(batcher));
        this.isCancelled = isCancelled ?? throw new ArgumentNullException(nameof(isCancelled));
        this.onScriptProxyPid = onScriptProxyPid;
    }

    /// <summary>
    /// Registers tap-path aliases for spliced VariaTap_N components so OnPipelineRowsSent remaps
    /// Tap -&gt; Dest back to the original Source -&gt; Dest path and suppresses the duplicate Source -&gt; Tap hop.
    /// </summary>
    public void RegisterTapPathAliases(IReadOnlyList<InjectedTapRecord>? taps)
    {
        if (taps is null || taps.Count == 0) return;
        foreach (var tap in taps)
        {
            if (!string.IsNullOrWhiteSpace(tap.TapComponentName))
                suppressedTapComponents.Add(tap.TapComponentName.Trim());
            if (!string.IsNullOrWhiteSpace(tap.UpstreamPathId))
                suppressedUpstreamPaths.Add(tap.UpstreamPathId.Trim());
            if (!string.IsNullOrWhiteSpace(tap.UpstreamPathName))
                suppressedUpstreamPaths.Add(tap.UpstreamPathName.Trim());

            if (!string.IsNullOrWhiteSpace(tap.DownstreamPathId))
                downstreamPathAliases[tap.DownstreamPathId.Trim()] = tap;
            if (!string.IsNullOrWhiteSpace(tap.DownstreamPathName))
                downstreamPathAliases[tap.DownstreamPathName.Trim()] = tap;
            if (!string.IsNullOrWhiteSpace(tap.TapComponentName))
                downstreamPathAliases["src:" + tap.TapComponentName.Trim()] = tap;
        }
    }

    public int ErrorCount => Volatile.Read(ref errorCount);
    public int WarningCount => Volatile.Read(ref warningCount);

    public object? Invoke(string methodName, object?[] args)
    {
        switch (methodName)
        {
            case "OnQueryCancel":
                return isCancelled();

            case "OnPreExecute":
                HandlePreExecute(args);
                return null;

            case "OnPostExecute":
                HandlePostExecute(args);
                return null;

            case "OnTaskFailed":
                HandleTaskFailed(args);
                return null;

            case "OnError":
                HandleError(args);
                // Returning true tells ManagedDTS to cancel/abort execution immediately (ignoring
                // MaximumErrorCount / FailPackageOnFailure / OnError handlers); only return true when stopped.
                return isCancelled();

            case "OnWarning":
                HandleWarning(args);
                return null;

            case "OnInformation":
                HandleInformation(args);
                return null;

            case "OnProgress":
                HandleProgress(args);
                return null;

            case "OnCustomEvent":
                HandleCustomEvent(args);
                return null;

            case "OnExecStatusChanged":
            case "OnPreValidate":
            case "OnPostValidate":
            case "OnVariableValueChanged":
            case "OnBreakpointHit":
                PreserveFireAgain(args);
                return null;

            default:
                return null;
        }
    }

    private void HandlePreExecute(object?[] args)
    {
        PreserveFireAgain(args);
        var exec = args.Length > 0 ? args[0] : null;
        var (id, refId, name) = ExtractExecutableIdentity(exec);
        var key = id ?? refId ?? name;
        if (string.IsNullOrWhiteSpace(key)) return;

        startTicks[key!] = Stopwatch.GetTimestamp();
        batcher.EnqueueNodeStatus(id, refId, name, "running");
        batcher.EnqueueLog("info", name ?? key!, $"Started '{name ?? key}'.");
    }

    private void HandlePostExecute(object?[] args)
    {
        PreserveFireAgain(args);
        var exec = args.Length > 0 ? args[0] : null;
        var (id, refId, name) = ExtractExecutableIdentity(exec);
        var key = id ?? refId ?? name;
        if (string.IsNullOrWhiteSpace(key)) return;

        long? durationMs = null;
        if (startTicks.TryRemove(key!, out var started))
        {
            var elapsedSec = (Stopwatch.GetTimestamp() - started) / (double)Stopwatch.Frequency;
            durationMs = Math.Max(0L, (long)Math.Round(elapsedSec * 1000.0));
        }

        var failed = (id is not null && failedNodes.ContainsKey(id))
            || (refId is not null && failedNodes.ContainsKey(refId))
            || (name is not null && failedNodes.ContainsKey(name));

        var status = isCancelled()
            ? "cancelled"
            : failed
                ? "failed"
                : "succeeded";

        batcher.EnqueueNodeStatus(id, refId, name, status, durationMs);
        batcher.EnqueueLog(
            status == "failed" ? "error" : "info",
            name ?? key!,
            durationMs.HasValue
                ? $"Finished '{name ?? key}' ({status}, {durationMs.Value} ms)."
                : $"Finished '{name ?? key}' ({status}).");
    }

    private void HandleTaskFailed(object?[] args)
    {
        var taskHost = args.Length > 0 ? args[0] : null;
        var (id, refId, name) = ExtractExecutableIdentity(taskHost);
        MarkFailed(id, refId, name);
        batcher.EnqueueNodeStatus(id, refId, name, "failed");
        batcher.EnqueueLog("error", name ?? id ?? "Task", $"Task '{name ?? id ?? "Task"}' failed.");
    }

    private void HandleError(object?[] args)
    {
        Interlocked.Increment(ref errorCount);

        // Standard IDTSEvents.OnError(DtsObject source, int errorCode, string subComponent, string description, string helpFile, int helpContext, string idofInterfaceWithError)
        // Mock simplified OnError(string source, int code, string description) also supported!
        string sourceName;
        long? code = null;
        string description;

        if (args.Length >= 4)
        {
            var (id, refId, name) = ExtractExecutableIdentity(args[0]);
            sourceName = name ?? args[0]?.ToString() ?? "SSIS";
            code = TryToInt64(args[1]);
            var subComp = args[2]?.ToString();
            description = args[3]?.ToString() ?? string.Empty;
            if (!string.IsNullOrWhiteSpace(subComp) && !string.Equals(subComp, sourceName, StringComparison.OrdinalIgnoreCase))
                sourceName = $"{sourceName} ({subComp})";
            MarkFailed(id, refId, name ?? args[0]?.ToString());
        }
        else if (args.Length == 3)
        {
            sourceName = args[0]?.ToString() ?? "SSIS";
            code = TryToInt64(args[1]);
            description = args[2]?.ToString() ?? string.Empty;
            MarkFailed(null, null, sourceName);
        }
        else
        {
            sourceName = args.Length > 0 ? (args[0]?.ToString() ?? "SSIS") : "SSIS";
            description = args.Length > 1 ? (args[1]?.ToString() ?? string.Empty) : "Execution error.";
            MarkFailed(null, null, sourceName);
        }

        batcher.EnqueueLog("error", sourceName, string.IsNullOrWhiteSpace(description) ? "Execution error." : description, code);
    }

    private void HandleWarning(object?[] args)
    {
        Interlocked.Increment(ref warningCount);
        var sourceName = ExtractSourceName(args.Length > 0 ? args[0] : null);
        var code = args.Length > 1 ? TryToInt64(args[1]) : null;
        var description = args.Length >= 4
            ? (args[3]?.ToString() ?? string.Empty)
            : args.Length >= 2
                ? (args[args.Length - 1]?.ToString() ?? string.Empty)
                : string.Empty;

        batcher.EnqueueLog("warning", sourceName, description, code);
    }

    private void HandleInformation(object?[] args)
    {
        PreserveFireAgain(args);

        // Standard: OnInformation(string source, int informationCode, string subComponent, string description, string helpFile, int helpContext, string idofInterfaceWithError, ref bool fireAgain)
        // Mock: OnInformation(string source, string description, ref bool fireAgain)
        var sourceName = ExtractSourceName(args.Length > 0 ? args[0] : null);
        long? code = null;
        string description;
        if (args.Length >= 4)
        {
            code = TryToInt64(args[1]);
            var sub = args[2]?.ToString();
            description = args[3]?.ToString() ?? string.Empty;
            if (!string.IsNullOrWhiteSpace(sub) && !string.Equals(sub, sourceName, StringComparison.OrdinalIgnoreCase))
                sourceName = $"{sourceName} ({sub})";
        }
        else if (args.Length >= 2)
        {
            description = args[1]?.ToString() ?? string.Empty;
        }
        else
        {
            description = string.Empty;
        }

        // Check for Tier B .NET Script Proxy --wait-for-debugger announcement.
        TryDetectScriptProxyPid(description);

        // Check for SSIS Data Flow row count messages ("Component \"...\" wrote 142800 rows.").
        long? parsedRows = null;
        var rowMatch = WroteRowsRegex.Match(description);
        if (rowMatch.Success)
        {
            var rawRows = rowMatch.Groups["rows"].Value.Replace(",", string.Empty);
            if (long.TryParse(rawRows, NumberStyles.Integer, CultureInfo.InvariantCulture, out var rows))
            {
                var comp = rowMatch.Groups["comp"].Value.Trim();
                // Suppress synthetic VariaTap_N component row-count info messages so canvas badges stay clean.
                if (suppressedTapComponents.Contains(comp))
                    return;
                parsedRows = rows;
                batcher.EnqueueRowCount(
                    pathId: null,
                    pathName: comp,
                    sourceName: comp,
                    destName: null,
                    rows: rows,
                    active: true);
            }
        }

        batcher.EnqueueLog(parsedRows.HasValue ? "rows" : "info", sourceName, description, code, parsedRows);
    }

    private void HandleProgress(object?[] args)
    {
        PreserveFireAgain(args);
        // Standard: OnProgress(TaskHost taskHost, string progressDescription, int percentComplete, int progressCountLow, int progressCountHigh, string subComponent, ref bool fireAgain)
        var sourceName = ExtractSourceName(args.Length > 0 ? args[0] : null);
        var description = args.Length > 1 ? (args[1]?.ToString() ?? string.Empty) : string.Empty;
        var percent = args.Length > 2 ? TryToInt64(args[2]) : null;
        var low = args.Length > 3 ? TryToInt64(args[3]) ?? 0 : 0;
        var high = args.Length > 4 ? TryToInt64(args[4]) ?? 0 : 0;
        var sub = args.Length > 5 ? args[5]?.ToString() : null;

        var count = (high << 32) | (low & 0xFFFFFFFFL);
        var effectiveSource = !string.IsNullOrWhiteSpace(sub) ? $"{sourceName} ({sub})" : sourceName;
        var msg = percent.HasValue && percent.Value >= 0
            ? (string.IsNullOrWhiteSpace(description) ? $"{percent.Value}% complete" : $"{description} ({percent.Value}%)")
            : description;

        if (!string.IsNullOrWhiteSpace(msg))
            batcher.EnqueueLog("progress", effectiveSource, msg, rows: count > 0 ? count : null);
    }

    private void HandleCustomEvent(object?[] args)
    {
        PreserveFireAgain(args);
        // Standard: OnCustomEvent(TaskHost taskHost, string eventName, string eventText, ref object[] arguments, string subComponent, ref bool fireAgain)
        var sourceName = ExtractSourceName(args.Length > 0 ? args[0] : null);
        var eventName = args.Length > 1 ? (args[1]?.ToString() ?? string.Empty) : string.Empty;
        var eventText = args.Length > 2 ? (args[2]?.ToString() ?? string.Empty) : string.Empty;
        var eventArgs = args.Length > 3 ? args[3] as object[] : null;

        TryDetectScriptProxyPid(eventText);

        if (string.Equals(eventName, "OnPipelineRowsSent", StringComparison.OrdinalIgnoreCase) && eventArgs is not null && eventArgs.Length >= 5)
        {
            // SSIS OnPipelineRowsSent fires once per buffer with that buffer's rowsSent (not cumulative):
            // [pathID, pathName, sourceID, sourceName, destID, destName, rowsSent].
            var pathId = eventArgs[0]?.ToString();
            var pathName = eventArgs.Length > 1 ? eventArgs[1]?.ToString() : null;
            var srcName = eventArgs.Length > 3 ? eventArgs[3]?.ToString() : null;
            var dstName = eventArgs.Length > 5 ? eventArgs[5]?.ToString() : null;
            var bufferRows = Math.Max(0L, TryToInt64(eventArgs[eventArgs.Length - 1]) ?? 0L);

            // Suppress duplicate upstream Source -> VariaTap_N hop.
            if ((!string.IsNullOrWhiteSpace(dstName) && suppressedTapComponents.Contains(dstName!.Trim()))
                || (!string.IsNullOrWhiteSpace(pathId) && suppressedUpstreamPaths.Contains(pathId!.Trim()))
                || (!string.IsNullOrWhiteSpace(pathName) && suppressedUpstreamPaths.Contains(pathName!.Trim())))
            {
                return;
            }

            // Remap downstream VariaTap_N -> Dest hop back to the original Source -> Dest path identity.
            InjectedTapRecord? alias = null;
            if (!string.IsNullOrWhiteSpace(srcName) && downstreamPathAliases.TryGetValue("src:" + srcName!.Trim(), out var bySrc))
                alias = bySrc;
            else if (!string.IsNullOrWhiteSpace(pathId) && downstreamPathAliases.TryGetValue(pathId!.Trim(), out var byId))
                alias = byId;
            else if (!string.IsNullOrWhiteSpace(pathName) && downstreamPathAliases.TryGetValue(pathName!.Trim(), out var byName))
                alias = byName;

            if (alias is not null)
            {
                pathId = alias.OriginalPathId;
                pathName = alias.OriginalPathName;
                if (!string.IsNullOrWhiteSpace(alias.SourceComponentName))
                    srcName = alias.SourceComponentName;
                if (!string.IsNullOrWhiteSpace(alias.DestComponentName))
                    dstName = alias.DestComponentName;
            }

            var pathKey = !string.IsNullOrWhiteSpace(pathId)
                ? pathId!.Trim()
                : !string.IsNullOrWhiteSpace(pathName)
                    ? pathName!.Trim()
                    : $"{srcName?.Trim() ?? string.Empty}->{dstName?.Trim() ?? string.Empty}";
            var cumulativeRows = cumulativePipelineRows.AddOrUpdate(
                pathKey,
                bufferRows,
                (_, existing) => checked(existing + bufferRows));

            batcher.EnqueueRowCount(pathId, pathName, srcName, dstName, cumulativeRows, active: true);
            batcher.EnqueueLog(
                "rows",
                string.IsNullOrWhiteSpace(pathName) ? sourceName : pathName!,
                $"{srcName ?? "Source"} to {dstName ?? "Destination"}: {cumulativeRows:N0} rows",
                rows: cumulativeRows);
            return;
        }

        if (string.Equals(eventName, "VariaScriptProxyDebuggerWait", StringComparison.OrdinalIgnoreCase))
        {
            if (eventArgs is not null && eventArgs.Length > 0 && TryToInt64(eventArgs[0]) is long pid && pid > 0 && pid <= int.MaxValue)
                onScriptProxyPid?.Invoke((int)pid);
            return;
        }

        if (!string.IsNullOrWhiteSpace(eventText))
            batcher.EnqueueLog("info", sourceName, string.IsNullOrWhiteSpace(eventName) ? eventText : $"[{eventName}] {eventText}");
    }

    private void TryDetectScriptProxyPid(string text)
    {
        if (onScriptProxyPid is null || string.IsNullOrEmpty(text)) return;
        if (text.IndexOf("debuggerWait", StringComparison.OrdinalIgnoreCase) < 0) return;
        var match = DebuggerWaitPidRegex.Match(text);
        if (match.Success && int.TryParse(match.Groups["pid"].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pid) && pid > 0)
        {
            onScriptProxyPid(pid);
        }
    }

    private void MarkFailed(string? id, string? refId, string? name)
    {
        if (!string.IsNullOrWhiteSpace(id)) failedNodes[id!.Trim()] = true;
        if (!string.IsNullOrWhiteSpace(refId)) failedNodes[refId!.Trim()] = true;
        if (!string.IsNullOrWhiteSpace(name)) failedNodes[name!.Trim()] = true;
    }

    private static (string? Id, string? RefId, string? Name) ExtractExecutableIdentity(object? exec)
    {
        if (exec is null) return (null, null, null);
        if (exec is string s) return (null, null, s);
        var t = exec.GetType();
        var id = t.GetProperty("ID")?.GetValue(exec)?.ToString()
            ?? t.GetProperty("DTSID")?.GetValue(exec)?.ToString();
        var refId = t.GetProperty("RefId")?.GetValue(exec)?.ToString()
            ?? t.GetProperty("PackagePath")?.GetValue(exec)?.ToString();
        var name = t.GetProperty("Name")?.GetValue(exec)?.ToString()
            ?? t.GetProperty("ObjectName")?.GetValue(exec)?.ToString();
        return (id, refId, name);
    }

    private static string ExtractSourceName(object? source)
    {
        if (source is null) return "SSIS";
        if (source is string s) return string.IsNullOrWhiteSpace(s) ? "SSIS" : s;
        var (_, _, name) = ExtractExecutableIdentity(source);
        return string.IsNullOrWhiteSpace(name) ? (source.ToString() ?? "SSIS") : name!;
    }

    private static void PreserveFireAgain(object?[] args)
    {
        if (args.Length > 0 && args[args.Length - 1] is null)
            args[args.Length - 1] = true;
    }

    private static long? TryToInt64(object? value)
    {
        if (value is null) return null;
        if (value is long l) return l;
        if (value is int i) return i;
        if (value is uint u) return u;
        if (value is short s) return s;
        return long.TryParse(value.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
    }
}
