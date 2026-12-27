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
            // Nothing new begins after a Stop, also outside a loop.
            case Assign or Call:
                Line($"{Sign}.Check();");
                base.Write(statement);
                break;
            // An ordinary catch must not go on after a Stop.
            case Catch one:
                Line("try");
                Braces(() => Write(one.Body));
                Line($"catch (Exception {one.Error}) when (!{Sign}.Stopped)");
                Braces(() => Write(one.Handler));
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
                        Line($"{use.Id}_owed.Done();");
                    });
                });
                break;
            default: base.Write(statement); break;
        }
    }
}
