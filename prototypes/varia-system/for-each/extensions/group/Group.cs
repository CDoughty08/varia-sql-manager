using Varia.Proof.Contract;

namespace Varia.Group;

/// <summary>Sequence in a graph: runs its one lane, and ends as the lane ended. Lane: steps.</summary>
[Tool("Sequence")]
public sealed class InGraph : IGraphContainer
{
    public Decision Decide(IMoment now) => now.Event is LaneEnded ended
        ? new(null, new Finish(ended.Outcome, ended.Result, ended.Error))
        : new(null, new StartLane("steps", "", new System.Collections.Generic.Dictionary<string, object?>()));
}

/// <summary>Sequence in a Function: its steps, one after the other. A lane already is that.</summary>
[Tool("Sequence")]
public sealed class InFunction : IFunctionTool
{
    public Statement Write(IFunctionPlace place) => place.Lane("steps");
}
