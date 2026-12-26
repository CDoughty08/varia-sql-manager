using Varia.Proof.Shared;

namespace Samples;

/// <summary>Builds on Script, which builds on Connector.</summary>
public sealed class Top : ISample
{
    public string Run(string input) => $"Top: {new Script { Given = new Connector() }.Run(input)}";
}
