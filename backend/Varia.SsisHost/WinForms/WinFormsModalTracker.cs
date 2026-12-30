using System;
using System.Collections.Generic;
using System.Threading;

namespace Varia.SsisHost.WinForms;

internal readonly struct BringToFrontOutcome
{
    public BringToFrontOutcome(bool focused, bool active, bool hasWindow)
    {
        Focused = focused;
        Active = active;
        HasWindow = hasWindow;
    }

    public bool Focused { get; }
    public bool Active { get; }
    public bool HasWindow { get; }
}

internal enum WinFormsSessionBeginResult
{
    Started = 0,
    DuplicateSession = 1,
    PackageBusy = 2,
    HostBusy = 3
}

/// <summary>
/// Tracks active native WinForms editor sessions (one writable session per package, bounded concurrency across distinct
/// packages) and their native HWNDs + STA thread IDs using thread-safe primitives, so background Protocol v2 threads can
/// execute bringToFront (SetForegroundWindow) or per-session/shutdown WM_CLOSE while STA pumps are blocked inside
/// Form.ShowDialog(). Falls back to Win32 EnumThreadWindows on each session's STA native thread ID when a third-party
/// UI opens non-WinForms (Win32/COM/WPF/MessageBox) modal dialogs.
/// </summary>
internal sealed class WinFormsModalTracker
{
    public const int MaxConcurrentSessions = 8;

    private sealed class SessionEntry
    {
        public SessionEntry(string sessionId, string? packageKey, uint staThreadId, bool isStream)
        {
            SessionId = sessionId;
            PackageKey = packageKey;
            StaThreadId = staThreadId;
            IsStream = isStream;
        }

        public string SessionId { get; }
        public string? PackageKey { get; }
        public bool IsStream { get; }
        public uint StaThreadId;
        public long Hwnd;
        public long ExcludedOwnerHwnd;
    }

    private readonly object gate = new();
    private readonly Dictionary<string, SessionEntry> sessions = new(StringComparer.Ordinal);
    private readonly List<string> sessionOrder = new();

    public bool IsActive
    {
        get
        {
            lock (gate) return sessions.Count > 0;
        }
    }

    public int ActiveCount
    {
        get
        {
            lock (gate) return sessions.Count;
        }
    }

    public IntPtr CurrentHandle
    {
        get
        {
            lock (gate)
            {
                if (sessionOrder.Count == 0) return IntPtr.Zero;
                var latestId = sessionOrder[sessionOrder.Count - 1];
                return sessions.TryGetValue(latestId, out var entry)
                    ? new IntPtr(Interlocked.Read(ref entry.Hwnd))
                    : IntPtr.Zero;
            }
        }
    }

    public IntPtr GetHandleForSession(string sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return IntPtr.Zero;
        lock (gate)
        {
            return sessions.TryGetValue(sessionId, out var entry)
                ? new IntPtr(Interlocked.Read(ref entry.Hwnd))
                : IntPtr.Zero;
        }
    }

    public bool TryBeginSession(string sessionId, uint staNativeThreadId = 0)
        => TryBeginSession(sessionId, staNativeThreadId, packageKey: null, isStream: false) == WinFormsSessionBeginResult.Started;

    public WinFormsSessionBeginResult TryBeginSession(
        string sessionId,
        uint staNativeThreadId,
        string? packageKey,
        bool isStream)
    {
        if (string.IsNullOrWhiteSpace(sessionId))
            throw new ArgumentException("Session id is required.", nameof(sessionId));

        var normalizedPkg = string.IsNullOrWhiteSpace(packageKey) ? null : packageKey!.Trim();
        lock (gate)
        {
            if (sessions.ContainsKey(sessionId))
                return WinFormsSessionBeginResult.DuplicateSession;

            if (sessions.Count >= MaxConcurrentSessions)
                return WinFormsSessionBeginResult.HostBusy;

            if (isStream && sessions.Count > 0)
                return WinFormsSessionBeginResult.HostBusy;

            if (normalizedPkg is null && sessions.Count > 0)
                return WinFormsSessionBeginResult.HostBusy;

            foreach (var existing in sessions.Values)
            {
                if (existing.IsStream || existing.PackageKey is null)
                    return WinFormsSessionBeginResult.HostBusy;
                if (normalizedPkg is not null && string.Equals(existing.PackageKey, normalizedPkg, StringComparison.Ordinal))
                    return WinFormsSessionBeginResult.PackageBusy;
            }

            var entry = new SessionEntry(sessionId, normalizedPkg, staNativeThreadId, isStream);
            sessions[sessionId] = entry;
            sessionOrder.Add(sessionId);
            return WinFormsSessionBeginResult.Started;
        }
    }

    public void UpdateStaThreadId(string sessionId, uint staNativeThreadId)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return;
        lock (gate)
        {
            if (sessions.TryGetValue(sessionId, out var entry))
                entry.StaThreadId = staNativeThreadId;
        }
    }

    public void SetExcludedOwnerHandle(string sessionId, IntPtr ownerHwnd)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return;
        lock (gate)
        {
            if (sessions.TryGetValue(sessionId, out var entry))
                Interlocked.Exchange(ref entry.ExcludedOwnerHwnd, ownerHwnd.ToInt64());
        }
    }

    public void UpdateHandle(string sessionId, IntPtr hwnd)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return;
        lock (gate)
        {
            if (sessions.TryGetValue(sessionId, out var entry))
                Interlocked.Exchange(ref entry.Hwnd, hwnd.ToInt64());
        }
    }

    public void EndSession(string sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return;
        lock (gate)
        {
            if (sessions.TryGetValue(sessionId, out var entry))
            {
                Interlocked.Exchange(ref entry.Hwnd, 0L);
                Interlocked.Exchange(ref entry.ExcludedOwnerHwnd, 0L);
                sessions.Remove(sessionId);
                sessionOrder.Remove(sessionId);
            }
        }
    }

    public BringToFrontOutcome TryBringToFront(IWin32WindowFocus focus, string? expectedSessionId = null)
    {
        if (focus is null) throw new ArgumentNullException(nameof(focus));
        string? sessionSnapshot = null;
        IntPtr hwndSnapshot = IntPtr.Zero;
        uint staTid = 0;
        IntPtr excluded = IntPtr.Zero;

        lock (gate)
        {
            SessionEntry? target = null;
            if (!string.IsNullOrWhiteSpace(expectedSessionId))
            {
                sessions.TryGetValue(expectedSessionId!, out target);
            }
            else if (sessionOrder.Count > 0)
            {
                var latestId = sessionOrder[sessionOrder.Count - 1];
                sessions.TryGetValue(latestId, out target);
            }

            if (target is not null)
            {
                sessionSnapshot = target.SessionId;
                hwndSnapshot = new IntPtr(Interlocked.Read(ref target.Hwnd));
                staTid = target.StaThreadId;
                excluded = new IntPtr(Interlocked.Read(ref target.ExcludedOwnerHwnd));
            }
        }

        if (sessionSnapshot is null)
            return new BringToFrontOutcome(focused: false, active: false, hasWindow: false);

        var hwnd = ResolveCurrentOrThreadWindow(focus, sessionSnapshot, hwndSnapshot, staTid, excluded);
        if (hwnd == IntPtr.Zero)
            return new BringToFrontOutcome(focused: false, active: true, hasWindow: false);

        var focused = focus.BringToFront(hwnd);
        return new BringToFrontOutcome(focused: focused, active: true, hasWindow: true);
    }

    public void RequestCloseSession(IWin32WindowFocus focus, string sessionId)
    {
        if (focus is null || string.IsNullOrWhiteSpace(sessionId)) return;
        IntPtr hwndSnapshot;
        uint staTid;
        IntPtr excluded;
        lock (gate)
        {
            if (!sessions.TryGetValue(sessionId, out var entry)) return;
            hwndSnapshot = new IntPtr(Interlocked.Read(ref entry.Hwnd));
            staTid = entry.StaThreadId;
            excluded = new IntPtr(Interlocked.Read(ref entry.ExcludedOwnerHwnd));
        }

        var hwnd = ResolveCurrentOrThreadWindow(focus, sessionId, hwndSnapshot, staTid, excluded);
        if (hwnd != IntPtr.Zero)
            focus.RequestClose(hwnd);
    }

    public void RequestCloseActive(IWin32WindowFocus focus)
    {
        if (focus is null) return;
        List<(string SessionId, IntPtr Hwnd, uint StaTid, IntPtr Excluded)> snapshot;
        lock (gate)
        {
            if (sessions.Count == 0) return;
            snapshot = new List<(string, IntPtr, uint, IntPtr)>(sessions.Count);
            foreach (var entry in sessions.Values)
            {
                snapshot.Add((
                    entry.SessionId,
                    new IntPtr(Interlocked.Read(ref entry.Hwnd)),
                    entry.StaThreadId,
                    new IntPtr(Interlocked.Read(ref entry.ExcludedOwnerHwnd))));
            }
        }

        foreach (var item in snapshot)
        {
            var hwnd = ResolveCurrentOrThreadWindow(focus, item.SessionId, item.Hwnd, item.StaTid, item.Excluded);
            if (hwnd != IntPtr.Zero)
                focus.RequestClose(hwnd);
        }
    }

    private IntPtr ResolveCurrentOrThreadWindow(IWin32WindowFocus focus, string sessionId, IntPtr hwndSnapshot, uint staTid, IntPtr excluded)
    {
        if (hwndSnapshot != IntPtr.Zero && focus.IsValidWindow(hwndSnapshot))
            return hwndSnapshot;

        if (staTid != 0)
        {
            var discovered = focus.FindVisibleThreadWindow(staTid, excluded);
            if (discovered != IntPtr.Zero && focus.IsValidWindow(discovered))
            {
                UpdateHandle(sessionId, discovered);
                return discovered;
            }
        }
        return IntPtr.Zero;
    }
}
