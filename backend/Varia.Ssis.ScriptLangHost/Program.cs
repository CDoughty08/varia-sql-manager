using Varia.Ssis.ScriptLangHost;

// Stdout carries Protocol v2 frames only: redirect Console.Out to stderr and detach Console.In before opening raw stdio.
var input = Console.OpenStandardInput();
var output = Console.OpenStandardOutput();
Console.SetOut(Console.Error);
Console.SetIn(TextReader.Null);

var host = new ScriptLangProtocolHost(
    input,
    output,
    () => new ScriptLangDispatcher(
        new ScriptLangWorkspaceEngine(
            new CompositeScriptReferenceProvider(
                new DefaultScriptReferenceProvider(),
                new SdkRefsProvider()))));

AppDomain.CurrentDomain.UnhandledException += (_, args) => host.Crash(args.ExceptionObject);
return host.Run();
