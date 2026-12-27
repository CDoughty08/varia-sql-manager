using System;
using Varia.Proof.Shared;

namespace Samples;

/// <summary>Looks for a library that the program has loaded, but that this extension did not name.</summary>
public sealed class Peek : ISample
{
    public string Run(string input) => Type.GetType(input, throwOnError: false) is null ? "hidden" : "visible";
}
