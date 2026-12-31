using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Varia.SsisHost.Protocol;

internal static class ProtocolStreams
{
    private const int StdInput = -10;
    private const int StdOutput = -11;
    private const int StdError = -12;
    private const uint GenericRead = 0x80000000;
    private const uint GenericWrite = 0x40000000;
    private const uint Inherit = 1;

    // Called once at startup for both local and remote hosts, before loading SSIS.
    // The framework streams keep their original handles after SetStdHandle. Make those
    // handles private even for children created with bInheritHandles set.
    public static (Stream Input, Stream Output, TextWriter Diagnostics) Open()
    {
        var input = Console.OpenStandardInput();
        var output = Console.OpenStandardOutput();
        if (input == Stream.Null || output == Stream.Null) throw new IOException("Missing protocol stream.");
        // Capture the host's writer before replacing Console.Error for managed package code.
        // Console.Error resolves to a null writer when the supervisor didn't supply stderr.
        var diagnostics = Console.Error;
        Redirect(StdInput, GenericRead);
        Redirect(StdOutput, GenericWrite);
        Redirect(StdError, GenericWrite);
        Console.SetIn(TextReader.Null);
        Console.SetOut(TextWriter.Null);
        Console.SetError(TextWriter.Null);
        return (input, output, diagnostics);
    }

    private static void Redirect(int number, uint access)
    {
        var handle = GetStdHandle(number);
        var missingError = number == StdError && (handle == IntPtr.Zero || handle == new IntPtr(-1));
        if (!missingError && !SetHandleInformation(handle, Inherit, 0))
            throw new IOException("Cannot make protocol handle private.");
        using var device = CreateFile(@"\\.\NUL", access, FileShare.ReadWrite, IntPtr.Zero, FileMode.Open, 0, IntPtr.Zero);
        if (device.IsInvalid || !SetHandleInformation(device.DangerousGetHandle(), Inherit, Inherit)
            || !SetStdHandle(number, device))
            throw new IOException("Cannot redirect standard handle.");
        // The process owns this standard handle until exit, including during SSIS teardown.
        device.SetHandleAsInvalid();
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int number);

    [DllImport("kernel32.dll")]
    private static extern bool SetStdHandle(int number, SafeFileHandle handle);

    [DllImport("kernel32.dll")]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFile(string path, uint access, FileShare sharing, IntPtr security,
        FileMode creation, uint flags, IntPtr template);
}
