using Varia.Proof.Shared;

namespace Samples;

public sealed class Changing : ISample
{
    private static int calls;

    public string Run(string input) => $"before, call {++calls}";
}
