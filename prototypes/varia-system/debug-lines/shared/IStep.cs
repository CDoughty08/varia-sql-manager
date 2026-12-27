namespace Varia.Proof.DebugLines;

/// <summary>What the program and the extensions share.</summary>
public interface IStep
{
    Task<string> RunAsync(string input);
}
