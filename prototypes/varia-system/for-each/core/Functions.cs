using System.Text;
using System.Text.RegularExpressions;
using Varia.Proof.Contract;

namespace Varia.Proof.Core;

/// <summary>A Function, of which every part is C# text.</summary>
/// <param name="Result">What it returns when its body has run.</param>
public sealed record Function(string Name, IReadOnlyList<(string Type, string Name)> Inputs, string ResultType, string Result, Statement Body);

/// <summary>A flow tool that the author put into a Function.</summary>
public sealed record UseTool(string Id, string Tool, IReadOnlyDictionary<string, string> Settings, IReadOnlyDictionary<string, Statement> Lanes) : Statement;

/// <summary>Turns a Function into C#. It knows the basic statements, and asks each flow tool which of them to use.</summary>
public partial class FunctionWriter(Toolbox tools)
{
    private readonly StringBuilder text = new();
    private readonly HashSet<string> ids = [];
    private int depth;

    /// <returns>A public static class with the name of the Function and one method, RunAsync.</returns>
    public string Write(Function function)
    {
        text.Clear();
        ids.Clear();
        Line("using System;");
        Line("using System.Linq;");
        Line("using System.Threading.Tasks;");
        Line("");
        Line($"public static class {function.Name}");
        Braces(() =>
        {
            Line($"public static async Task<{function.ResultType}> RunAsync({string.Join(", ", function.Inputs.Select(input => $"{input.Type} {input.Name}"))})");
            Braces(() =>
            {
                Write(function.Body);
                Line($"return {function.Result};");
            });
        });
        return text.ToString();
    }

    protected virtual void Write(Statement statement)
    {
        switch (statement)
        {
            case Block block: foreach (Statement one in block.Statements) Write(one); break;
            case Assign assign: Line($"{(assign.Type is null ? "" : $"{assign.Type} ")}{assign.Name} = {assign.Value};"); break;
            case Call call: Line($"{call.Code};"); break;
            case Branch branch: Line($"if ({branch.Condition})"); Braces(() => Write(branch.Then)); break;
            case Loop loop: Line("while (true)"); Braces(() => Write(loop.Body)); break;
            case Leave: Line("break;"); break;
            case Fail fail: Line($"throw {fail.Exception};"); break;
            case Catch one:
                Line("try");
                Braces(() => Write(one.Body));
                Line($"catch (Exception {one.Error})");
                Braces(() => Write(one.Handler));
                break;
            case Together together:
                Line($"await Task.WhenAll(Enumerable.Range(0, {together.Count}).Select(_ => Task.Run(async () =>");
                Braces(() => Write(together.Body), ")));");
                break;
            case UseTool use:
                if (!Identifier().IsMatch(use.Id) || !ids.Add(use.Id)) throw new InvalidOperationException($"The id \"{use.Id}\" is not a C# name, or another tool has it too.");
                Write(tools.Make<IFunctionTool>(use.Tool).Write(new Place(use)));
                break;
            default: throw new InvalidOperationException($"{statement.GetType().Name} is not a basic statement.");
        }
    }

    protected void Line(string line) => text.Append(' ', line.Length == 0 ? 0 : depth * 4).Append(line).Append('\n');

    protected void Braces(Action inside, string after = "")
    {
        Line("{");
        depth++;
        inside();
        depth--;
        Line($"}}{after}");
    }

    [GeneratedRegex("^[A-Za-z][A-Za-z0-9]*$")]
    private static partial Regex Identifier();

    private sealed class Place(UseTool use) : IFunctionPlace
    {
        public string Id => use.Id;
        public string Setting(string name) => use.Settings.TryGetValue(name, out string? code) ? code : throw new InvalidOperationException($"{use.Id} has no setting {name}.");
        public string Setting(string name, string otherwise) => use.Settings.GetValueOrDefault(name, otherwise);
        public bool Has(string setting) => use.Settings.ContainsKey(setting);
        // No id has an underscore, so this cannot meet the name of another tool.
        public string Own(string name) => $"{use.Id}_{name}";
        public Statement Lane(string name) => use.Lanes.TryGetValue(name, out Statement? lane) ? lane : throw new InvalidOperationException($"{use.Id} has no lane {name}.");
    }
}
