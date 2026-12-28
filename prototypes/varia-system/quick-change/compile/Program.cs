using System.Diagnostics;
using System.Reflection;
using Varia.Proof.Extensions;

// Starts the compile program of S0-08, unchanged, and says when that began.
//   <request.json> <answer.json>   compiles once and ends, as the design wants it
//   stay                           goes on with one request after the other, for the comparison only
long begun = Stopwatch.GetTimestamp();
MethodInfo compile = typeof(CompileRequest).Assembly.EntryPoint!;
if (args is ["stay"])
{
    while (Console.ReadLine() is { } line)
    {
        compile.Invoke(null, [line.Split('\t')]);
        Console.WriteLine("done");
    }
}
else
{
    compile.Invoke(null, [args]);
    // By the number of the process, because several parts can be compiled at once.
    if (Environment.GetEnvironmentVariable("VARIA_QUICK_TIMES") is { Length: > 0 } folder) File.WriteAllText(Path.Combine(folder, $"{Environment.ProcessId}.txt"), begun.ToString());
}
