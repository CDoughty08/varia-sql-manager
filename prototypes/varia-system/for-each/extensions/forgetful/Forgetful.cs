using System.Collections.Generic;
using System.Linq;
using Varia.Proof.Contract;

namespace Varia.Forgetful;

/// <summary>
/// For each with a mistake on purpose: it counts the failed items in a field and not in its saved state. A clean run looks
/// right. After a kill it can say that all went well although an item failed.
/// </summary>
[Tool("Forgetful for each")]
public sealed class InGraph : IGraphContainer
{
    private readonly Varia.Loops.InGraph right = new();
    private int failed;

    public Decision Decide(IMoment now)
    {
        if (now.Event is LaneEnded { Outcome: Outcome.Failed }) failed++;
        Decision decision = right.Decide(now);
        IEnumerable<Command> commands = decision.Commands.Select(command => command is Finish finish ? finish with { Outcome = failed > 0 ? Outcome.Failed : Outcome.Succeeded, Error = failed > 0 ? finish.Error : null } : command);
        return new(decision.State, [.. commands]);
    }
}
