using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Runner;

if (args.Length >= 1 && string.Equals(args[0], "--rpc", StringComparison.Ordinal))
{
    SsisCodePages.EnsureRegistered();
    // Stdout carries Protocol v2 frames only: redirect Console.Out to stderr and detach Console.In before opening raw stdio.
    var input = Console.OpenStandardInput();
    var output = Console.OpenStandardOutput();
    Console.SetOut(Console.Error);
    Console.SetIn(TextReader.Null);

    var host = new RunnerProtocolHost(input, output);
    AppDomain.CurrentDomain.UnhandledException += (_, eventArgs) => host.Crash(eventArgs.ExceptionObject);
    return host.Run();
}

using var cts = new CancellationTokenSource();
Console.CancelKeyPress += (_, eventArgs) =>
{
    eventArgs.Cancel = true;
    cts.Cancel();
};

return await CliModeRunner.RunAsync(args, Console.Out, Console.Error, Console.In, cts.Token).ConfigureAwait(false);
