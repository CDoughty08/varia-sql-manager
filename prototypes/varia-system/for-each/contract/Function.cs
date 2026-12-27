namespace Varia.Proof.Contract;

/// <summary>A flow tool in a Function. It runs while the Function is compiled, and only says which basic statements to use.</summary>
public interface IFunctionTool
{
    Statement Write(IFunctionPlace place);
}

/// <summary>Where a flow tool stands in a Function. Every setting is a C# expression.</summary>
public interface IFunctionPlace
{
    /// <summary>The id of the tool, which is also the name of the variable for its result.</summary>
    string Id { get; }
    string Setting(string name);
    string Setting(string name, string otherwise);
    bool Has(string setting);
    /// <summary>A name for a variable of the tool, which no other tool of the Function has.</summary>
    string Own(string name);
    /// <summary>What the author put into a lane.</summary>
    Statement Lane(string name);
}

/// <summary>A basic statement. Only the core turns them into C#.</summary>
public abstract record Statement;
public sealed record Block(params IReadOnlyList<Statement> Statements) : Statement;
/// <param name="Type">The type of a new variable, or null to change one that exists.</param>
public sealed record Assign(string Name, string Value, string? Type = null) : Statement;
/// <summary>A call whose result is not used.</summary>
public sealed record Call(string Code) : Statement;
public sealed record Branch(string Condition, Statement Then) : Statement;
/// <summary>Repeats until a <see cref="Leave"/>.</summary>
public sealed record Loop(Statement Body) : Statement;
/// <summary>Jumps out of the nearest <see cref="Loop"/>.</summary>
public sealed record Leave : Statement;
/// <param name="Error">The name of the variable for the exception.</param>
public sealed record Catch(Statement Body, string Error, Statement Handler) : Statement;
/// <summary>Runs <paramref name="Count"/> copies of the body at the same time, and goes on when all have ended.</summary>
public sealed record Together(string Count, Statement Body) : Statement;
/// <summary>Ends the Function with an error, unless a <see cref="Catch"/> is around it.</summary>
public sealed record Fail(string Exception) : Statement;
