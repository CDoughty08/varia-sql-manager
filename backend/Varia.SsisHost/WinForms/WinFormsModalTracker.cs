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
/// STA pump is blocked inside Form.ShowDialog().
/// </summary>
internal sealed class WinFormsModalTracker
{
    private readonly object gate = new();
    private string? activeSessionId;
    private long activeHwnd;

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

    public bool TryBeginSession(string sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) throw new ArgumentException("Session id is required.", nameof(sessionId));
        lock (gate)
        {
            if (activeSessionId is not null) return false;
            activeSessionId = sessionId;
            Interlocked.Exchange(ref activeHwnd, 0L);
            return true;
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
            Interlocked.Exchange(ref activeHwnd, 0L);
        }
    }

    public BringToFrontOutcome TryBringToFront(IWin32WindowFocus focus, string? expectedSessionId = null)
    {
        if (focus is null) throw new ArgumentNullException(nameof(focus));
        bool active;
        lock (gate)
        {
            active = activeSessionId is not null
                && (expectedSessionId is null || string.Equals(activeSessionId, expectedSessionId, StringComparison.Ordinal));
        }
        if (!active) return new BringToFrontOutcome(focused: false, active: false, hasWindow: false);

        var hwnd = CurrentHandle;
        if (hwnd == IntPtr.Zero || !focus.IsValidWindow(hwnd))
            return new BringToFrontOutcome(focused: false, active: true, hasWindow: false);

        var focused = focus.BringToFront(hwnd);
        return new BringToFrontOutcome(focused: focused, active: true, hasWindow: true);
    }

    public void RequestCloseActive(IWin32WindowFocus focus)
    {
        if (focus is null) return;
        var hwnd = CurrentHandle;
        if (hwnd != IntPtr.Zero)
            focus.RequestClose(hwnd);
    }
}
