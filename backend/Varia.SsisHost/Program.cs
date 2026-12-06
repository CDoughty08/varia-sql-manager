using System;
using System.IO;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost;

internal static class Program
{
    public static int Main()
    {
        // Stdout carries Protocol v2 frames only: redirect Console.Out to stderr and detach Console.In before opening raw stdio.
        var input = Console.OpenStandardInput();
        var output = Console.OpenStandardOutput();
        Console.SetOut(Console.Error);
        Console.SetIn(TextReader.Null);

        using var sta = new StaDispatcher();
        var host = new ProtocolHost(input, output, () => new SsisHostDispatcher(staDispatcher: sta));
        AppDomain.CurrentDomain.UnhandledException += (_, args) => host.Crash(args.ExceptionObject);
        return host.Run();
    }
}
