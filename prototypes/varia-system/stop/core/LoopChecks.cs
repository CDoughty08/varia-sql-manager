using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace Varia.Proof.Stop;

/// <summary>
/// Adds the check for Stop to C# before it is compiled: at the start of each turn of every loop, and before every goto. A
/// finally block and a Dispose become a cleanup with a time of its own, so the same check does not end them too.
/// Nothing moves to another line.
/// </summary>
public static class LoopChecks
{
    private const string Sign = "global::Varia.Proof.Stop.StopSign", Check = $"{Sign}.Check();", Cleanup = $"using ({Sign}.Cleanup())";

    public static string Add(string source)
    {
        SyntaxNode root = CSharpSyntaxTree.ParseText(source, new CSharpParseOptions(LanguageVersion.Latest)).GetRoot();
        // What is put in at the same place keeps this order: from the outside to the inside before it, and back after it.
        List<(int At, int Order, string Text)> added = [];
        List<TextChange> arrows = [];
        int order = 0;
        foreach (SyntaxNode node in root.DescendantNodes())
        {
            switch (node)
            {
                case WhileStatementSyntax loop: Around(loop.Statement, $"{{ {Check} ", " }"); break;
                case DoStatementSyntax loop: Around(loop.Statement, $"{{ {Check} ", " }"); break;
                case ForStatementSyntax loop: Around(loop.Statement, $"{{ {Check} ", " }"); break;
                case CommonForEachStatementSyntax loop: Around(loop.Statement, $"{{ {Check} ", " }"); break;
                case GotoStatementSyntax jump: Around(jump, $"{{ {Check} ", " }"); break;
                case FinallyClauseSyntax { Block: var block }: Inside(block); break;
                case MethodDeclarationSyntax method when IsCleanup(method):
                    if (method.Body is { } body) Inside(body);
                    // "=> Close();" and "=> await CloseAsync();"
                    else if (method.ExpressionBody is { } arrow)
                    {
                        arrows.Add(new(arrow.ArrowToken.Span, $"{{ {Cleanup} {{{(HasResult(method) && arrow.Expression is not ThrowExpressionSyntax ? " return" : "")}"));
                        Put(method.SemicolonToken.Span.End, " } }", last: true);
                    }
                    break;
            }
        }
        IEnumerable<TextChange> places = added.OrderBy(one => one.At).ThenBy(one => one.Order).GroupBy(one => one.At).Select(group => new TextChange(new TextSpan(group.Key, 0), string.Concat(group.Select(one => one.Text))));
        return SourceText.From(source).WithChanges(places.Concat(arrows).OrderBy(change => change.Span.Start)).ToString();

        void Around(StatementSyntax statement, string before, string after)
        {
            Put(statement.SpanStart, before);
            Put(statement.Span.End, after, last: true);
        }

        void Inside(BlockSyntax block)
        {
            if (block.Statements.Count == 0) return;
            Put(block.OpenBraceToken.Span.End, $" {Cleanup} {{");
            Put(block.CloseBraceToken.SpanStart, "} ", last: true);
        }

        void Put(int at, string what, bool last = false)
        {
            order++;
            added.Add((at, last ? -order : order, what));
        }
    }

    // Dispose, and the parts that the usual pattern has. One that answers with a task must be async: otherwise it returns before it is done.
    private static bool IsCleanup(MethodDeclarationSyntax method) => method.Identifier.Text switch
    {
        "Dispose" => method.ParameterList.Parameters.Count <= 1 && IsVoid(method),
        "DisposeAsync" or "DisposeAsyncCore" => method.ParameterList.Parameters.Count == 0 && method.Modifiers.Any(SyntaxKind.AsyncKeyword),
        _ => false
    };

    // An async method answers with something only if its type is generic, such as ValueTask<bool>.
    private static bool HasResult(MethodDeclarationSyntax method) => method.ReturnType.DescendantNodesAndSelf().OfType<GenericNameSyntax>().Any();

    private static bool IsVoid(MethodDeclarationSyntax method) => method.ReturnType is PredefinedTypeSyntax { Keyword.RawKind: (int)SyntaxKind.VoidKeyword };
}
