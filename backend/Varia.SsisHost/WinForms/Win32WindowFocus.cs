using System;
using System.Runtime.InteropServices;
using System.Text;

namespace Varia.SsisHost.WinForms;

/// <summary>Abstracts Win32 foreground-window operations so bringToFront is unit-testable without stealing OS focus in CI.</summary>
internal interface IWin32WindowFocus
{
    bool IsValidWindow(IntPtr hwnd);
    bool BringToFront(IntPtr hwnd);
    void RequestClose(IntPtr hwnd);
    IntPtr FindVisibleThreadWindow(uint nativeThreadId, IntPtr excludeHwnd);
    IntPtr ResolveActivePopup(IntPtr hwnd);
}

/// <summary>
/// Win32 user32.dll implementation for discovering, clamping on-screen, focusing, and closing native WinForms / Win32
/// SSIS editor dialogs (and their active child modal popups) reliably on Windows 10 and Windows 11 without ever
/// deadlocking an MTA caller or Electron's UI thread if the STA WinForms dialog is hung.
/// </summary>
internal sealed class Win32WindowFocus : IWin32WindowFocus
{
    private const int SwShow = 5;
    private const int SwRestore = 9;
    private const uint WmNull = 0x0000;
    private const uint WmClose = 0x0010;
    private const uint SmtoAbortIfHung = 0x0002;
    private const uint MonitorDefaultToNearest = 2;
    private const int GwlStyle = -16;
    private const int GwlExStyle = -20;
    private const uint WsCaption = 0x00C00000;
    private const uint WsDlgFrame = 0x00400000;
    private const uint WsExTopMost = 0x00000008;
    private const uint WsExToolWindow = 0x00000080;
    private const uint WsExNoActivate = 0x08000000;

    private static readonly IntPtr HwndTopMost = new(-1);
    private static readonly IntPtr HwndNoTopMost = new(-2);
    private const uint SwpNoSize = 0x0001;
    private const uint SwpNoMove = 0x0002;
    private const uint SwpNoZOrder = 0x0004;
    private const uint SwpNoActivate = 0x0010;
    private const uint SwpShowWindow = 0x0040;
    private const uint SwpAsyncWindowPos = 0x4000;

    public bool IsValidWindow(IntPtr hwnd) => hwnd != IntPtr.Zero && IsWindow(hwnd);

    public IntPtr ResolveActivePopup(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return IntPtr.Zero;
        var popup = GetLastActivePopup(hwnd);
        if (popup != IntPtr.Zero && IsWindow(popup) && IsWindowVisible(popup))
            return popup;
        return hwnd;
    }

    public IntPtr FindVisibleThreadWindow(uint nativeThreadId, IntPtr excludeHwnd)
    {
        if (nativeThreadId == 0) return IntPtr.Zero;
        IntPtr bestDialog = IntPtr.Zero;
        IntPtr bestEnabled = IntPtr.Zero;
        IntPtr bestToolWindow = IntPtr.Zero;
        IntPtr bestVisible = IntPtr.Zero;

        EnumThreadWindows(
            nativeThreadId,
            (hwnd, _) =>
            {
                if (hwnd == IntPtr.Zero || hwnd == excludeHwnd) return true;
                if (!IsWindow(hwnd) || !IsWindowVisible(hwnd)) return true;

                // Skip thin/zero helper or hidden marshal windows (OR instead of AND so 1x200 / 200x0 helpers are excluded).
                if (GetWindowRect(hwnd, out var rect))
                {
                    var w = rect.Right - rect.Left;
                    var h = rect.Bottom - rect.Top;
                    if (w <= 4 || h <= 4) return true;
                }

                // Skip non-activatable and transient system windows (tooltips, IME, combo dropdowns, menus, shadows).
                var exStyle = unchecked((uint)GetWindowLongPtrCompat(hwnd, GwlExStyle).ToInt64());
                if ((exStyle & WsExNoActivate) != 0) return true;
                var className = ReadWindowClassName(hwnd);
                if (IsTransientSystemWindowClass(className)) return true;

                var isToolWindow = (exStyle & WsExToolWindow) != 0;
                var isEnabled = IsWindowEnabled(hwnd);
                var style = unchecked((uint)GetWindowLongPtrCompat(hwnd, GwlStyle).ToInt64());
                var isDialogOrCaptioned = ((style & (WsCaption | WsDlgFrame)) != 0)
                    || string.Equals(className, "#32770", StringComparison.Ordinal);

                if (isEnabled && !isToolWindow && isDialogOrCaptioned)
                {
                    bestDialog = hwnd;
                    return false; // Topmost visible enabled real dialog/captioned window found.
                }
                if (isEnabled && !isToolWindow && bestEnabled == IntPtr.Zero)
                    bestEnabled = hwnd;
                else if (isEnabled && isToolWindow && bestToolWindow == IntPtr.Zero)
                    bestToolWindow = hwnd;
                else if (!isToolWindow && bestVisible == IntPtr.Zero)
                    bestVisible = hwnd;

                return true;
            },
            IntPtr.Zero);

        var candidate = bestDialog != IntPtr.Zero ? bestDialog
            : bestEnabled != IntPtr.Zero ? bestEnabled
            : bestVisible != IntPtr.Zero ? bestVisible
            : bestToolWindow;
        return candidate != IntPtr.Zero ? ResolveActivePopup(candidate) : IntPtr.Zero;
    }

    internal static bool IsTransientSystemWindowClass(string? className)
    {
        if (string.IsNullOrEmpty(className)) return false;
        return string.Equals(className, "tooltips_class32", StringComparison.OrdinalIgnoreCase)
            || string.Equals(className, "IME", StringComparison.OrdinalIgnoreCase)
            || string.Equals(className, "MSCTFIME UI", StringComparison.OrdinalIgnoreCase)
            || string.Equals(className, "ComboLBox", StringComparison.OrdinalIgnoreCase)
            || string.Equals(className, "#32768", StringComparison.Ordinal)
            || string.Equals(className, "SysShadow", StringComparison.OrdinalIgnoreCase);
    }

    public bool BringToFront(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;

        var target = ResolveActivePopup(hwnd);
        if (target == IntPtr.Zero || !IsWindow(target))
            target = hwnd;

        var targetThread = GetWindowThreadProcessId(target, out _);
        var currentThread = GetCurrentThreadId();
        var crossThread = targetThread != 0 && currentThread != targetThread;

        // C1: Never call AttachThreadInput or synchronous cross-thread Win32 APIs against a hung STA window —
        // doing so would block the MTA bringToFront handler and freeze Electron's input queue, breaking Force-Close.
        if (crossThread && IsWindowUnresponsive(target))
            return false;

        if (IsIconic(target))
        {
            if (crossThread) ShowWindowAsync(target, SwRestore);
            else ShowWindow(target, SwRestore);
        }
        else if (!IsWindowVisible(target))
        {
            if (crossThread) ShowWindowAsync(target, SwShow);
            else ShowWindow(target, SwShow);
        }

        EnsureWindowOnMonitorWorkArea(target, crossThread);

        var foreground = GetForegroundWindow();
        if (foreground == target)
            return true;

        var foregroundThread = foreground != IntPtr.Zero ? GetWindowThreadProcessId(foreground, out _) : 0;
        var swpFlags = SwpNoMove | SwpNoSize | SwpShowWindow | (crossThread ? SwpAsyncWindowPos : 0u);
        var alreadyTopMost = (unchecked((uint)GetWindowLongPtrCompat(target, GwlExStyle).ToInt64()) & WsExTopMost) != 0;

        // Only attach the target STA thread to the foreground thread when BOTH windows are responsive
        // (never attach an MTA ThreadPool thread with no message queue, and never attach to a hung window).
        var attachedTargetToFg = false;
        try
        {
            if (foreground != IntPtr.Zero
                && foregroundThread != 0
                && targetThread != 0
                && foregroundThread != targetThread
                && !IsWindowUnresponsive(foreground)
                && !IsWindowUnresponsive(target))
            {
                attachedTargetToFg = AttachThreadInput(targetThread, foregroundThread, true);
            }

            if (!alreadyTopMost)
            {
                // Brief TOPMOST -> NOTOPMOST lift brings dialogs stuck behind Electron/other windows above them reliably.
                SetWindowPos(target, HwndTopMost, 0, 0, 0, 0, swpFlags);
                try
                {
                    if (crossThread) SetWindowPos(target, IntPtr.Zero, 0, 0, 0, 0, swpFlags);
                    else BringWindowToTop(target);
                    SetForegroundWindow(target);
                }
                finally
                {
                    SetWindowPos(target, HwndNoTopMost, 0, 0, 0, 0, swpFlags);
                }
            }
            else
            {
                if (crossThread) SetWindowPos(target, IntPtr.Zero, 0, 0, 0, 0, swpFlags);
                else BringWindowToTop(target);
                SetForegroundWindow(target);
            }

            if (!IsForegroundMatch(target, hwnd) && !IsWindowUnresponsive(target))
            {
                SwitchToThisWindow(target, fAltTab: true);
            }

            return IsForegroundMatch(target, hwnd);
        }
        finally
        {
            if (attachedTargetToFg)
                AttachThreadInput(targetThread, foregroundThread, false);
        }
    }

    public void RequestClose(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return;
        var popup = ResolveActivePopup(hwnd);
        if (popup != IntPtr.Zero && popup != hwnd && IsWindow(popup))
            PostMessage(popup, WmClose, IntPtr.Zero, IntPtr.Zero);
        // Non-blocking WM_CLOSE so shutdown/cancellation never deadlocks behind a hung modal message loop.
        PostMessage(hwnd, WmClose, IntPtr.Zero, IntPtr.Zero);
    }

    private static bool IsWindowUnresponsive(IntPtr target)
    {
        if (IsHungAppWindow(target)) return true;
        var res = SendMessageTimeout(target, WmNull, IntPtr.Zero, IntPtr.Zero, SmtoAbortIfHung, 150, out _);
        return res == IntPtr.Zero;
    }

    private static bool IsForegroundMatch(IntPtr target, IntPtr root)
    {
        var fg = GetForegroundWindow();
        return fg != IntPtr.Zero && (fg == target || fg == root);
    }

    private static void EnsureWindowOnMonitorWorkArea(IntPtr target, bool crossThread)
    {
        // Never attempt to move a minimized window (its GetWindowRect is (-32000, -32000)).
        if (IsIconic(target)) return;
        if (!GetWindowRect(target, out var rect)) return;
        var width = rect.Right - rect.Left;
        var height = rect.Bottom - rect.Top;
        if (width <= 0 || height <= 0) return;

        var monitor = MonitorFromWindow(target, MonitorDefaultToNearest);
        if (monitor == IntPtr.Zero) return;

        var info = new MonitorInfo { cbSize = Marshal.SizeOf<MonitorInfo>() };
        if (!GetMonitorInfo(monitor, ref info)) return;

        var (clampedX, clampedY, changed) = ComputeClampedWindowPosition(
            rect.Left,
            rect.Top,
            width,
            height,
            info.rcWork.Left,
            info.rcWork.Top,
            info.rcWork.Right,
            info.rcWork.Bottom);

        if (changed)
        {
            var flags = SwpNoSize | SwpNoZOrder | SwpNoActivate | (crossThread ? SwpAsyncWindowPos : 0u);
            SetWindowPos(target, IntPtr.Zero, clampedX, clampedY, 0, 0, flags);
        }
    }

    /// <summary>
    /// Computes an on-screen window origin when a dialog opened off-screen (e.g. negative coordinates from a
    /// disconnected monitor or hidden owner form). Returns <c>Changed = false</c> if the window titlebar is already reachable.
    /// </summary>
    internal static (int X, int Y, bool Changed) ComputeClampedWindowPosition(
        int left,
        int top,
        int width,
        int height,
        int workLeft,
        int workTop,
        int workRight,
        int workBottom)
    {
        const int minVisiblePx = 64;
        var right = left + width;
        var bottom = top + height;

        var horizontallyVisible = right >= workLeft + minVisiblePx && left <= workRight - minVisiblePx;
        var titleBarVisible = top >= workTop && top <= workBottom - minVisiblePx && bottom >= workTop + minVisiblePx;
        if (horizontallyVisible && titleBarVisible)
            return (left, top, false);

        var workWidth = Math.Max(1, workRight - workLeft);
        var workHeight = Math.Max(1, workBottom - workTop);

        int nextX;
        if (width >= workWidth)
            nextX = workLeft;
        else if (!horizontallyVisible)
            nextX = workLeft + (workWidth - width) / 2;
        else
            nextX = Math.Max(workLeft, Math.Min(left, workRight - width));

        int nextY;
        if (height >= workHeight)
            nextY = workTop;
        else if (!titleBarVisible)
            nextY = workTop + (workHeight - height) / 2;
        else
            nextY = Math.Max(workTop, Math.Min(top, workBottom - height));

        return (nextX, nextY, nextX != left || nextY != top);
    }

    private static string ReadWindowClassName(IntPtr hwnd)
    {
        var sb = new StringBuilder(128);
        var len = GetClassName(hwnd, sb, sb.Capacity);
        return len > 0 ? sb.ToString(0, len) : string.Empty;
    }

    private static IntPtr GetWindowLongPtrCompat(IntPtr hWnd, int nIndex)
        => IntPtr.Size == 8 ? GetWindowLongPtr64(hWnd, nIndex) : new IntPtr(GetWindowLong32(hWnd, nIndex));

    private delegate bool EnumThreadWndProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo
    {
        public int cbSize;
        public Rect rcMonitor;
        public Rect rcWork;
        public uint dwFlags;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowEnabled(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsHungAppWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    private static extern IntPtr SendMessageTimeout(
        IntPtr hWnd,
        uint msg,
        IntPtr wParam,
        IntPtr lParam,
        uint fuFlags,
        uint uTimeout,
        out IntPtr lpdwResult);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern void SwitchToThisWindow(IntPtr hWnd, [MarshalAs(UnmanagedType.Bool)] bool fAltTab);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr GetLastActivePopup(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumThreadWindows(uint dwThreadId, EnumThreadWndProc lpfn, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll", EntryPoint = "GetWindowLong")]
    private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr")]
    private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(IntPtr hWnd, out Rect lpRect);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MonitorInfo lpmi);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, [MarshalAs(UnmanagedType.Bool)] bool fAttach);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();
}
