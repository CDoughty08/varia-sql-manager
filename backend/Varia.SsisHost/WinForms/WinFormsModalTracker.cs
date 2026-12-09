using System;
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

/// <summary>
/// Tracks the single active modal WinForms editor session and its native HWND using lock-free/MTA-safe primitives,
/// so background Protocol v2 threads can execute bringToFront (SetForegroundWindow) or shutdown WM_CLOSE while the
/// STA pump is blocked inside Form.ShowDialog(). Falls back to Win32 EnumThreadWindows on the STA native thread ID
/// when a third-party UI opens non-WinForms (Win32/COM/WPF/MessageBox) modal dialogs.
/// </summary>
internal sealed class WinFormsModalTracker
{
    private readonly object gate = new();
    private string? activeSessionId;
    private long activeHwnd;
    private uint activeStaThreadId;
    private long excludedOwnerHwnd;

    public bool IsActive
    {
        get
        {
            lock (gate) return activeSessionId is not null;
        }
    }

    public IntPtr CurrentHandle => new IntPtr(Interlocked.Read(ref activeHwnd));

    public IntPtr GetHandleForSession(string sessionId)
    {
        lock (gate)
        {
            if (activeSessionId is null || !string.Equals(activeSessionId, sessionId, StringComparison.Ordinal))
                return IntPtr.Zero;
            return new IntPtr(Interlocked.Read(ref activeHwnd));
        }
    }

    public bool TryBeginSession(string sessionId, uint staNativeThreadId = 0)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) throw new ArgumentException("Session id is required.", nameof(sessionId));
        lock (gate)
        {
            if (activeSessionId is not null) return false;
            activeSessionId = sessionId;
            activeStaThreadId = staNativeThreadId;
            Interlocked.Exchange(ref activeHwnd, 0L);
            Interlocked.Exchange(ref excludedOwnerHwnd, 0L);
            return true;
        }
    }

    public void SetExcludedOwnerHandle(string sessionId, IntPtr ownerHwnd)
    {
        lock (gate)
        {
            if (!string.Equals(activeSessionId, sessionId, StringComparison.Ordinal)) return;
            Interlocked.Exchange(ref excludedOwnerHwnd, ownerHwnd.ToInt64());
        }
    }

    public void UpdateHandle(string sessionId, IntPtr hwnd)
    {
        lock (gate)
        {
            if (!string.Equals(activeSessionId, sessionId, StringComparison.Ordinal)) return;
            Interlocked.Exchange(ref activeHwnd, hwnd.ToInt64());
        }
    }

    public void EndSession(string sessionId)
    {
        lock (gate)
        {
            if (!string.Equals(activeSessionId, sessionId, StringComparison.Ordinal)) return;
            activeSessionId = null;
            activeStaThreadId = 0;
            Interlocked.Exchange(ref activeHwnd, 0L);
            Interlocked.Exchange(ref excludedOwnerHwnd, 0L);
        }
    }

    public BringToFrontOutcome TryBringToFront(IWin32WindowFocus focus, string? expectedSessionId = null)
    {
        if (focus is null) throw new ArgumentNullException(nameof(focus));
        bool active;
        string? sessionSnapshot;
        IntPtr hwndSnapshot;
        uint staTid;
        IntPtr excluded;
        lock (gate)
        {
            active = activeSessionId is not null
                && (expectedSessionId is null || string.Equals(activeSessionId, expectedSessionId, StringComparison.Ordinal));
            sessionSnapshot = activeSessionId;
            hwndSnapshot = new IntPtr(Interlocked.Read(ref activeHwnd));
            staTid = activeStaThreadId;
            excluded = new IntPtr(Interlocked.Read(ref excludedOwnerHwnd));
        }
        if (!active) return new BringToFrontOutcome(focused: false, active: false, hasWindow: false);

        var hwnd = ResolveCurrentOrThreadWindow(focus, sessionSnapshot, hwndSnapshot, staTid, excluded);
        if (hwnd == IntPtr.Zero)
            return new BringToFrontOutcome(focused: false, active: true, hasWindow: false);

        var focused = focus.BringToFront(hwnd);
        return new BringToFrontOutcome(focused: focused, active: true, hasWindow: true);
    }

    public void RequestCloseActive(IWin32WindowFocus focus)
    {
        if (focus is null) return;
        string? sessionSnapshot;
        IntPtr hwndSnapshot;
        uint staTid;
        IntPtr excluded;
        lock (gate)
        {
            sessionSnapshot = activeSessionId;
            hwndSnapshot = new IntPtr(Interlocked.Read(ref activeHwnd));
            staTid = activeStaThreadId;
            excluded = new IntPtr(Interlocked.Read(ref excludedOwnerHwnd));
        }
        var hwnd = ResolveCurrentOrThreadWindow(focus, sessionSnapshot, hwndSnapshot, staTid, excluded);
        if (hwnd != IntPtr.Zero)
            focus.RequestClose(hwnd);
    }

    private IntPtr ResolveCurrentOrThreadWindow(IWin32WindowFocus focus, string? sessionId, IntPtr hwndSnapshot, uint staTid, IntPtr excluded)
    {
        if (hwndSnapshot != IntPtr.Zero && focus.IsValidWindow(hwndSnapshot))
            return hwndSnapshot;

        if (staTid != 0)
        {
            var discovered = focus.FindVisibleThreadWindow(staTid, excluded);
            if (discovered != IntPtr.Zero && focus.IsValidWindow(discovered))
            {
                if (sessionId is not null)
                    UpdateHandle(sessionId, discovered);
                return discovered;
            }
        }
        return IntPtr.Zero;
    }
}
