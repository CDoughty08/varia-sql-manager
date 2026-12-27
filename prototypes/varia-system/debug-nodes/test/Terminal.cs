using System.Diagnostics;
using System.Runtime.InteropServices;
using static Varia.Proof.DebugNodes.Test.Program;

namespace Varia.Proof.DebugNodes.Test;

/// <summary>What a terminal does when somebody presses Ctrl+C: it reaches every process that belongs to the terminal, not only the client.</summary>
public static class Terminal
{
    private const int Interrupt = 2;

    public static async Task CtrlCAsync(Process client)
    {
        if (!OperatingSystem.IsWindows())
        {
            // The client was started in a session of its own, so its number is also that of the group.
            if (kill(-client.Id, Interrupt) != 0) throw new InvalidOperationException($"kill failed with {Marshal.GetLastPInvokeError()}.");
            return;
        }
        // A process can belong to one console only, so another one does it.
        using Process helper = Start(typeof(Terminal).Assembly.Location, ["ctrl-c", $"{client.Id}"]);
        await helper.WaitForExitAsync();
        if (helper.ExitCode != 0) throw new InvalidOperationException($"Ctrl+C could not be sent: {helper.ExitCode}.");
    }

    /// <summary>In a process of its own on Windows: goes to the console of the client and presses Ctrl+C there.</summary>
    public static void PressCtrlC(int client)
    {
        FreeConsole();
        if (!AttachConsole(client) || !SetConsoleCtrlHandler(0, true) || !GenerateConsoleCtrlEvent(0, 0)) Environment.Exit(Marshal.GetLastPInvokeError());
        // The event is delivered by a thread of the console, for which this process should still be there.
        Thread.Sleep(200);
    }

    /// <summary>A program that was started without Ctrl+C hands that on to what it starts. The client must listen to it, as at a terminal.</summary>
    public static void ListenToCtrlC() { if (OperatingSystem.IsWindows()) SetConsoleCtrlHandler(0, false); }

    [DllImport("libc", SetLastError = true)] private static extern int kill(int process, int signal);
    [DllImport("kernel32", SetLastError = true)] private static extern bool FreeConsole();
    [DllImport("kernel32", SetLastError = true)] private static extern bool AttachConsole(int process);
    [DllImport("kernel32", SetLastError = true)] private static extern bool GenerateConsoleCtrlEvent(int what, int group);
    [DllImport("kernel32", SetLastError = true)] private static extern bool SetConsoleCtrlHandler(nint handler, bool add);
}
