namespace Varia.Proof.Shared;

/// <summary>What every sample extension offers, so that the test can call it. This is not a proposal for the real interfaces.</summary>
public interface ISample
{
    string Run(string input);
}
