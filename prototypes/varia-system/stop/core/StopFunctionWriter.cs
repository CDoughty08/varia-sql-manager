using Varia.Proof.Contract;
using Varia.Proof.Core;

namespace Varia.Proof.Stop;

/// <summary>
/// Writes a Function that obeys a Stop. Every flow tool can have a lane "finally", which becomes a finally block. The checks
/// inside loops and the time for a cleanup are not written here: <see cref="LoopChecks"/> adds them, as to all other code.
/// </summary>
public sealed class StopFunctionWriter(Toolbox tools) : FunctionWriter(tools)
{
    private const string Sign = "Varia.Proof.Stop.StopSign";

    protected override void Write(Statement statement)
    {
        switch (statement)
        {
            // Nothing new begins after a Stop, also outside a loop. This also ends a Function whose catch took the exception of a Stop.
            case Assign or Call:
                Line($"{Sign}.Check();");
                base.Write(statement);
                break;
            // What the tool declares cannot be read after it, because it is in a block now.
            case UseTool use when use.Lanes.TryGetValue("finally", out Statement? cleanup):
                Braces(() =>
                {
                    Line($"var {use.Id}_owed = {Sign}.Owe(\"{use.Id}\");");
                    Line("try");
                    Braces(() => base.Write(use with { Lanes = use.Lanes.Where(lane => lane.Key != "finally").ToDictionary() }));
                    Line("finally");
                    Braces(() =>
                    {
                        Write(cleanup);
                        // A cleanup that ran out of time has failed, also one that came to its end later. So it stays owed.
                        Line($"{Sign}.Check();");
                        Line($"{use.Id}_owed.Done();");
                    });
                });
                break;
            // Each piece learns of a Stop by itself, so the cleanup of one cannot hold back the others.
            case Together { Body: not Apart } together: base.Write(together with { Body = new Apart(together.Body) }); break;
            case Apart apart:
                Line($"using ({Sign}.Apart())");
                Braces(() => Write(apart.Body));
                break;
            default: base.Write(statement); break;
        }
    }

    private sealed record Apart(Statement Body) : Statement;
}
