namespace Varia.Ssis.Core.Expressions;

public abstract record SsisExprNode(int Start, int Length);

public sealed record SsisLiteralNode(SsisValue Value, int Start, int Length) : SsisExprNode(Start, Length);

public sealed record SsisVariableRefNode(
    string RawToken,
    string Namespace,
    string Name,
    bool IsColumn,
    int Start,
    int Length) : SsisExprNode(Start, Length);

public sealed record SsisLineageRefNode(
    string RawToken,
    string LineageId,
    int Start,
    int Length) : SsisExprNode(Start, Length);

public sealed record SsisUnaryNode(
    string Operator,
    SsisExprNode Operand,
    int Start,
    int Length) : SsisExprNode(Start, Length);

public sealed record SsisCastNode(
    SsisDataType TargetType,
    SsisExprNode Operand,
    int Start,
    int Length) : SsisExprNode(Start, Length);

public sealed record SsisBinaryNode(
    string Operator,
    SsisExprNode Left,
    SsisExprNode Right,
    int Start,
    int Length) : SsisExprNode(Start, Length);

public sealed record SsisConditionalNode(
    SsisExprNode Condition,
    SsisExprNode WhenTrue,
    SsisExprNode WhenFalse,
    int Start,
    int Length) : SsisExprNode(Start, Length);

public sealed record SsisAssignmentNode(
    SsisVariableRefNode Target,
    SsisExprNode Value,
    int Start,
    int Length) : SsisExprNode(Start, Length);

public sealed record SsisFunctionCallNode(
    string FunctionName,
    IReadOnlyList<SsisExprNode> Arguments,
    int Start,
    int Length) : SsisExprNode(Start, Length);

public sealed record SsisErrorNode(int Start, int Length) : SsisExprNode(Start, Length);

public sealed record SsisExpressionParseResult(
    SsisExprNode? Root,
    IReadOnlyList<SsisExpressionToken> Tokens,
    IReadOnlyList<SsisExpressionDiagnostic> Diagnostics,
    IReadOnlyList<SsisExpressionReference> References)
{
    public bool HasErrors => Diagnostics.Any(d => d.Severity == SsisExpressionDiagnosticSeverity.Error);
}
