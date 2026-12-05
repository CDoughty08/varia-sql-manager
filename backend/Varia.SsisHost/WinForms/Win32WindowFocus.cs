using System;
using System.Runtime.InteropServices;

namespace Varia.SsisHost.WinForms;

/// <summary>Abstracts Win32 foreground-window operations so bringToFront is unit-testable without stealing OS focus in CI.</summary>
internal interface IWin32WindowFocus
{
    bool IsValidWindow(IntPtr hwnd);
    bool BringToFront(IntPtr hwnd);
    void RequestClose(IntPtr hwnd);
}

/// <summary>Win32 user32.dll implementation for bringing a native WinForms modal dialog to the foreground and requesting close on shutdown.</summary>
internal sealed class Win32WindowFocus : IWin32WindowFocus
{
    private const int SwRestore = 9;
    private const uint WmClose = 0x0010;

    public bool IsValidWindow(IntPtr hwnd) => hwnd != IntPtr.Zero && IsWindow(hwnd);

    public bool BringToFront(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;

        if (IsIconic(hwnd))
            ShowWindow(hwnd, SwRestore);

        if (SetForegroundWindow(hwnd))
            return true;

        // If Windows foreground lock blocks direct SetForegroundWindow, attach briefly to the foreground thread.
        var foreground = GetForegroundWindow();
        var foregroundThread = foreground != IntPtr.Zero ? GetWindowThreadProcessId(foreground, out _) : 0;
        var currentThread = GetCurrentThreadId();
        var attached = false;
        try
        {
            if (foregroundThread != 0 && foregroundThread != currentThread)
                attached = AttachThreadInput(currentThread, foregroundThread, true);

            BringWindowToTop(hwnd);
            var focused = SetForegroundWindow(hwnd);
            return focused || GetForegroundWindow() == hwnd;
        }
        finally
        {
            if (attached)
                AttachThreadInput(currentThread, foregroundThread, false);
        }
    }

    public void RequestClose(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return;
        // Non-blocking WM_CLOSE so shutdown/cancellation never deadlocks behind a hung modal message loop.
        PostMessage(hwnd, WmClose, IntPtr.Zero, IntPtr.Zero);
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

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
