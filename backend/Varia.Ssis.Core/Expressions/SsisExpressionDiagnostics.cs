namespace Varia.Ssis.Core.Expressions;

public sealed record SsisExpressionLimits(
    int MaxExpressionLength = 4_000,
    int MaxTokens = 2_048,
    int MaxAstDepth = 64,
    int MaxAstNodes = 2_048,
    int MaxFunctionArgs = 32,
    int MaxStringResultLength = 65_536,
    int MaxEvaluationSteps = 4_096)
{
    public static SsisExpressionLimits Default { get; } = new();
}

public enum SsisExpressionDiagnosticSeverity
{
    Error = 0,
    Warning = 1,
    Info = 2,
}

public sealed record SsisExpressionDiagnostic(
    string Code,
    SsisExpressionDiagnosticSeverity Severity,
    string Message,
    int Start,
    int Length);

public enum SsisExpressionTokenKind
{
    Whitespace = 0,
    VariableRef,
    ColumnRef,
    StringLiteral,
    NumberLiteral,
    BoolLiteral,
    NullKeyword,
    TypeKeyword,
    Identifier,
    Operator,
    Punctuation,
    Invalid,
    EndOfFile,
    LineageRef,
}

public sealed record SsisExpressionToken(
    SsisExpressionTokenKind Kind,
    string Text,
    int Start,
    int Length,
    string? DecodedString = null);

public sealed record SsisExpressionReference(
    string Token,
    string Namespace,
    string Name,
    bool IsColumn,
    int Start,
    int Length);

public sealed record SsisExpressionVariableBinding(
    string Namespace,
    string Name,
    SsisValue Value,
    bool Sensitive = false,
    bool IsOverride = false,
    bool IsColumn = false,
    string? InvalidDesignValueError = null,
    bool ReadOnly = false,
    string? LineageId = null,
    string? InvalidDesignValue = null);

public sealed record SsisExpressionEvaluationResult(
    bool Valid,
    SsisValue? Value,
    SsisDataType ResultType,
    IReadOnlyList<SsisExpressionToken> Tokens,
    IReadOnlyList<SsisExpressionDiagnostic> Diagnostics,
    IReadOnlyList<SsisExpressionReference> References);

public static class SsisExpressionDiagnosticCodes
{
    public const string ExpressionTooLong = "EXPR_TOO_LONG";
    public const string TooManyTokens = "EXPR_TOO_MANY_TOKENS";
    public const string MaxDepthExceeded = "EXPR_MAX_DEPTH";
    public const string TooManyNodes = "EXPR_TOO_MANY_NODES";
    public const string MaxStepsExceeded = "EXPR_MAX_STEPS";
    public const string EmptyExpression = "EXPR_EMPTY";
    public const string UnterminatedString = "EXPR_UNTERMINATED_STRING";
    public const string UnterminatedReference = "EXPR_UNTERMINATED_REF";
    public const string InvalidEscape = "EXPR_INVALID_ESCAPE";
    public const string UnexpectedCharacter = "EXPR_UNEXPECTED_CHAR";
    public const string UnexpectedToken = "EXPR_UNEXPECTED_TOKEN";
    public const string ExpectedToken = "EXPR_EXPECTED_TOKEN";
    public const string AssignmentInsteadOfEquality = "EXPR_USE_DOUBLE_EQUALS";
    public const string SqlNotEqualOperator = "EXPR_USE_BANG_EQUALS";
    public const string InvalidCastSpec = "EXPR_INVALID_CAST";
    public const string UnknownFunction = "EXPR_UNKNOWN_FUNCTION";
    public const string InvalidArgumentCount = "EXPR_ARG_COUNT";
    public const string InvalidArgumentType = "EXPR_ARG_TYPE";
    public const string InvalidArgumentValue = "EXPR_ARG_VALUE";
    public const string UnresolvedReference = "EXPR_UNRESOLVED_REF";
    public const string InvalidDesignValue = "EXPR_INVALID_DESIGN_VALUE";
    public const string SensitiveReferenceMasked = "EXPR_SENSITIVE_MASKED";
    public const string TypeMismatch = "EXPR_TYPE_MISMATCH";
    public const string DivideByZero = "EXPR_DIVIDE_BY_ZERO";
    public const string CastTruncation = "EXPR_CAST_TRUNCATION";
    public const string CastOverflow = "EXPR_CAST_OVERFLOW";
    public const string StringResultTooLong = "EXPR_STRING_TOO_LONG";
    public const string ArithmeticOverflow = "EXPR_OVERFLOW";
}
