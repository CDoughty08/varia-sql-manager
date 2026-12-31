using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace Varia.SsisHost.Tests;

internal static class StandardHandleChecks
{
    private const byte Marker = 42;

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int number);

    [DllImport("kernel32.dll")]
    private static extern bool GetHandleInformation(IntPtr handle, out uint flags);

    [DllImport("kernel32.dll")]
    private static extern bool SetStdHandle(int number, IntPtr handle);

    public static void Run(Action<bool, string> check)
    {
        CheckProbe(check, missingError: false);
        CheckProbe(check, missingError: true);
        // An invalid packet before HELLO causes ProtocolHost to report through its diagnostic callback.
        using var host = Start("", redirect: true, executable: Path.Combine(AppContext.BaseDirectory, "Varia.SsisHost.exe"));
        var frame = Protocol.Frames.Encode(Protocol.FrameKind.Ping, 0, 0, Array.Empty<byte>());
        host.StandardInput.BaseStream.Write(frame, 0, frame.Length);
        host.StandardInput.Close();
        Wait(host);
        check(host.ExitCode == Protocol.ProtocolHost.ExitProtocolError && host.StandardError.ReadToEnd().Contains("frame before hello"),
            "Protocol diagnostics still reach the caller through private stderr");
    }

    private static void CheckProbe(Action<bool, string> check, bool missingError)
    {
        // Isolate the irreversible changes to the process standard handles from the test runner.
        using var probe = Start(missingError ? "--stdio-no-error" : "--stdio-probe", redirect: true);
        probe.StandardInput.BaseStream.WriteByte(Marker);
        probe.StandardInput.Close();
        Wait(probe);
        check(probe.ExitCode == 0, $"Private host handles survived native and child I/O (missing stderr: {missingError}, exit {probe.ExitCode})");
        var output = probe.StandardOutput.BaseStream;
        check(output.ReadByte() == Marker && output.ReadByte() == -1, "Only protocol bytes reached the caller");
        check(probe.StandardError.ReadToEnd() == (missingError ? "" : "Host diagnostic" + Environment.NewLine),
            "Only host diagnostics reached the caller");
    }

    public static int RunProbe(bool missingError)
    {
        var originalInput = GetStdHandle(-10);
        var originalOutput = GetStdHandle(-11);
        if (missingError && !SetStdHandle(-12, IntPtr.Zero)) return 14;
        var originalError = GetStdHandle(-12);
        var (input, output, diagnostics) = Protocol.ProtocolStreams.Open();
        diagnostics.WriteLine("Host diagnostic");
        Console.WriteLine("Managed package output");
        Console.OpenStandardOutput().WriteByte(65);
        Console.Error.WriteLine("Managed package diagnostics");
        Console.OpenStandardError().WriteByte(66);
        foreach (var inheritError in new[] { true, false })
        {
            using var child = Start("--stdio-child", redirect: false, inheritError);
            Wait(child);
            if (child.ExitCode != 0) return child.ExitCode;
        }
        if (Console.In.Read() != -1 || Console.OpenStandardInput().ReadByte() != -1) return 11;
        if (!GetHandleInformation(originalInput, out var stdin) || (stdin & 1) != 0
            || !GetHandleInformation(originalOutput, out var stdout) || (stdout & 1) != 0
            || (!missingError && (!GetHandleInformation(originalError, out var stderr) || (stderr & 1) != 0))) return 12;
        if (input.ReadByte() != Marker || input.ReadByte() != -1) return 13;
        output.WriteByte(Marker);
        output.Flush();
        return 0;
    }

    public static int RunChild()
    {
        Console.WriteLine("Execute Process output");
        Console.Error.WriteLine("Execute Process diagnostics");
        return Console.OpenStandardInput().ReadByte() == -1 ? 0 : 10;
    }

    private static Process Start(string argument, bool redirect, bool inheritError = false, string? executable = null)
    {
        var start = new ProcessStartInfo(executable ?? typeof(StandardHandleChecks).Assembly.Location, argument)
        {
            UseShellExecute = false, CreateNoWindow = true,
            // Redirect one output in each child so Process explicitly passes on the other and stdin.
            RedirectStandardInput = redirect, RedirectStandardOutput = redirect || inheritError,
            RedirectStandardError = !inheritError
        };
        if (!redirect) return Process.Start(start)!;
        var previous = Console.InputEncoding;
        try
        {
            Console.InputEncoding = new UTF8Encoding(false);
            return Process.Start(start)!;
        }
        finally { Console.InputEncoding = previous; }
    }

    private static void Wait(Process process)
    {
        if (process.WaitForExit(15000)) return;
        process.Kill();
        throw new TimeoutException("Waiting for standard input to reach EOF.");
    }
}
