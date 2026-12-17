using System.Text;

namespace Varia.Backend.BigQuery;

/// <summary>Lexical trivia attached before or after a <see cref="GoogleSqlToken"/>.</summary>
internal enum GoogleSqlTriviaKind : byte
{
    Whitespace,
    NewLine,
    DashComment,
    HashComment,
    BlockComment
}

/// <summary>A single lossless trivia piece (whitespace, newline, or comment).</summary>
internal sealed record GoogleSqlTrivia(
    GoogleSqlTriviaKind Kind,
    string Text,
    int Start,
    int Line,
    int Column,
    bool IsUnterminated = false)
{
    public int Length => Text.Length;
    public int End => Start + Text.Length;
}

/// <summary>Lexical token kinds emitted by <see cref="GoogleSqlParser"/>.</summary>
internal enum GoogleSqlTokenKind : byte
{
    Word,
    BacktickIdentifier,
    StringLiteral,
    NumberLiteral,
    Parameter,
    PositionalParameter,
    SystemVariable,
    OpenParen,
    CloseParen,
    OpenBracket,
    CloseBracket,
    Comma,
    Dot,
    Semicolon,
    Colon,
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Ampersand,
    Bar,
    Caret,
    Tilde,
    Equal,
    DoubleEqual,
    NotEqual,
    LessThan,
    LessThanOrEqual,
    GreaterThan,
    GreaterThanOrEqual,
    Concat,
    Pipe,
    Arrow,
    Unknown,
    UnparsedBlock,
    EndOfFile
}

/// <summary>AST-resolved syntactic/semantic role assigned to a token during parsing.</summary>
internal enum GoogleSqlTokenRole : byte
{
    Unclassified,
    Keyword,
    FunctionLikeKeyword,
    FunctionName,
    FunctionPrefix,
    TypeName,
    LiteralKeyword,
    ColumnIdentifier,
    TableIdentifier,
    AliasIdentifier,
    CteName,
    DdlDefinitionName,
    VariableName,
    ParameterName,
    SystemVariable,
    NamedArgument,
    DatePart,
    OptionName,
    Label,
    Literal,
    Operator,
    Punctuation,
    OpaqueBody,
    Unparsed,
    EndOfFile
}

/// <summary>Source span with 0-based character offsets and 1-based line/column coordinates.</summary>
internal readonly record struct GoogleSqlTextSpan(
    int Start,
    int Length,
    int StartLine,
    int StartColumn,
    int EndLine,
    int EndColumn)
{
    public int End => Start + Length;
}

/// <summary>An immutable GoogleSQL token with lossless leading and trailing trivia plus its AST role.</summary>
internal sealed record GoogleSqlToken(
    GoogleSqlTokenKind Kind,
    GoogleSqlTokenRole Role,
    string Text,
    int Start,
    int Line,
    int Column,
    IReadOnlyList<GoogleSqlTrivia> LeadingTrivia,
    IReadOnlyList<GoogleSqlTrivia> TrailingTrivia,
    bool IsUnterminated = false)
{
    public int Length => Text.Length;
    public int End => Start + Text.Length;

    public int FullStart => LeadingTrivia.Count > 0 ? LeadingTrivia[0].Start : Start;
    public int FullEnd => TrailingTrivia.Count > 0 ? TrailingTrivia[^1].End : End;
    public int FullLength => FullEnd - FullStart;

    public bool IsKeyword(string keyword) =>
        Kind == GoogleSqlTokenKind.Word && string.Equals(Text, keyword, StringComparison.OrdinalIgnoreCase);

    public bool IsRawString => Kind == GoogleSqlTokenKind.StringLiteral && HasStringPrefix('r');
    public bool IsBytesString => Kind == GoogleSqlTokenKind.StringLiteral && HasStringPrefix('b');

    public bool IsTripleQuoted
    {
        get
        {
            if (Kind != GoogleSqlTokenKind.StringLiteral) return false;
            var q = QuoteIndex();
            return q >= 0 && q + 2 < Text.Length && Text[q + 1] == Text[q] && Text[q + 2] == Text[q];
        }
    }

    public char QuoteChar
    {
        get
        {
            if (Kind == GoogleSqlTokenKind.BacktickIdentifier) return '`';
            if (Kind != GoogleSqlTokenKind.StringLiteral) return '\0';
            var q = QuoteIndex();
            return q >= 0 ? Text[q] : '\0';
        }
    }

    bool HasStringPrefix(char letter)
    {
        var q = QuoteIndex();
        for (var i = 0; i < q; i++)
            if (char.ToLowerInvariant(Text[i]) == letter) return true;
        return false;
    }

    int QuoteIndex()
    {
        for (var i = 0; i < Text.Length && i <= 2; i++)
            if (Text[i] is '\'' or '"') return i;
        return -1;
    }

    public void AppendFullText(StringBuilder builder)
    {
        foreach (var trivia in LeadingTrivia) builder.Append(trivia.Text);
        builder.Append(Text);
        foreach (var trivia in TrailingTrivia) builder.Append(trivia.Text);
    }

    public string ToFullText()
    {
        var sb = new StringBuilder(FullLength);
        AppendFullText(sb);
        return sb.ToString();
    }
}

/// <summary>Zero-copy O(1)-indexed view over a leading token followed by optional additional tokens.</summary>
internal readonly struct GoogleSqlTokenSequenceView(
    GoogleSqlToken first,
    IReadOnlyList<GoogleSqlToken>? additional) : IReadOnlyList<GoogleSqlToken>
{
    public int Count => 1 + (additional?.Count ?? 0);

    public GoogleSqlToken this[int index] => index switch
    {
        0 => first,
        > 0 when additional is not null && index <= additional.Count => additional[index - 1],
        _ => throw new ArgumentOutOfRangeException(nameof(index))
    };

    public Enumerator GetEnumerator() => new(first, additional);

    IEnumerator<GoogleSqlToken> IEnumerable<GoogleSqlToken>.GetEnumerator()
    {
        yield return first;
        if (additional is not null)
        {
            for (var i = 0; i < additional.Count; i++)
                yield return additional[i];
        }
    }

    System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() =>
        ((IEnumerable<GoogleSqlToken>)this).GetEnumerator();

    public struct Enumerator(GoogleSqlToken first, IReadOnlyList<GoogleSqlToken>? additional)
    {
        private int _index = -1;

        public GoogleSqlToken Current => _index == 0 ? first : additional![_index - 1];

        public bool MoveNext()
        {
            var count = 1 + (additional?.Count ?? 0);
            if (_index + 1 >= count) return false;
            _index++;
            return true;
        }
    }
}

/// <summary>Structured diagnostic codes emitted by <see cref="GoogleSqlParser"/>.</summary>
internal enum GoogleSqlDiagnosticCode : byte
{
    InputTooLong,
    NestingDepthExceeded,
    UnterminatedString,
    UnterminatedBlockComment,
    UnterminatedIdentifier,
    UnexpectedToken,
    MissingToken,
    TemplateSyntaxDetected,
    UnsupportedStatement
}

/// <summary>A non-throwing diagnostic attached to a parsed <see cref="GoogleSqlScript"/>.</summary>
internal sealed record GoogleSqlDiagnostic(
    GoogleSqlDiagnosticCode Code,
    string Message,
    int Start,
    int Length,
    int Line,
    int Column);

/// <summary>Base type for all immutable GoogleSQL CST/AST nodes with iterative, stack-safe traversal.</summary>
internal abstract record GoogleSqlNode
{
    private sealed class CachedSpan(GoogleSqlTextSpan value, bool isEmpty)
    {
        public static readonly CachedSpan Empty = new(new(0, 0, 1, 1, 1, 1), isEmpty: true);
        public readonly GoogleSqlTextSpan Value = value;
        public readonly bool IsEmpty = isEmpty;
    }

    private CachedSpan? _spanCache;

    protected GoogleSqlNode() { }

    protected GoogleSqlNode(GoogleSqlNode original)
    {
        // Intentionally leave _spanCache = null so `with` copies recompute their span.
    }

    public virtual bool Equals(GoogleSqlNode? other) =>
        ReferenceEquals(this, other) || (other is not null && EqualityContract == other.EqualityContract);

    public override int GetHashCode() =>
        EqualityComparer<Type>.Default.GetHashCode(EqualityContract);

    /// <summary>Appends this node's direct child tokens and child nodes in exact source order.</summary>
    internal abstract void CollectChildren(List<object> children);

    /// <summary>Iteratively enumerates every descendant token in exact source order without call-stack recursion.</summary>
    public IEnumerable<GoogleSqlToken> DescendantTokens()
    {
        var stack = new Stack<object>();
        var buffer = new List<object>(16);
        stack.Push(this);
        while (stack.Count > 0)
        {
            var current = stack.Pop();
            if (current is GoogleSqlToken token)
            {
                yield return token;
            }
            else if (current is GoogleSqlNode node)
            {
                buffer.Clear();
                node.CollectChildren(buffer);
                for (var i = buffer.Count - 1; i >= 0; i--)
                    stack.Push(buffer[i]);
            }
        }
    }

    public string ToFullText()
    {
        var sb = new StringBuilder();
        foreach (var token in DescendantTokens())
            token.AppendFullText(sb);
        return sb.ToString();
    }

    /// <summary>
    /// Source span covering this node's first to last non-EOF token, computed iteratively
    /// by descending only first/last child chains and published via a single immutable reference
    /// cache on every visited node so per-node Span queries across deep expression chains run in
    /// O(1) amortized time and remain thread-safe on weakly ordered architectures (e.g. ARM64).
    /// </summary>
    public GoogleSqlTextSpan Span
    {
        get
        {
            var cached = Volatile.Read(ref _spanCache);
            return cached is not null ? cached.Value : EnsureSpan().Value;
        }
    }

    CachedSpan EnsureSpan()
    {
        var children = new List<object>(16);
        Stack<GoogleSqlNode>? stack = null;
        var current = this;

        while (true)
        {
            if (Volatile.Read(ref current._spanCache) is not null)
            {
                if (stack is null || stack.Count == 0)
                    return Volatile.Read(ref _spanCache) ?? CachedSpan.Empty;
                current = stack.Pop();
                continue;
            }

            children.Clear();
            current.CollectChildren(children);

            GoogleSqlNode? pendingFirst = null;
            GoogleSqlTextSpan firstSpan = default;
            var hasFirst = false;
            for (var i = 0; i < children.Count; i++)
            {
                if (children[i] is GoogleSqlToken tok)
                {
                    if (tok.Kind == GoogleSqlTokenKind.EndOfFile) continue;
                    var (el, ec) = EndPosition(tok);
                    firstSpan = new(tok.Start, tok.Length, tok.Line, tok.Column, el, ec);
                    hasFirst = true;
                    break;
                }
                if (children[i] is GoogleSqlNode child)
                {
                    var childCache = Volatile.Read(ref child._spanCache);
                    if (childCache is not null)
                    {
                        if (childCache.IsEmpty) continue;
                        firstSpan = childCache.Value;
                        hasFirst = true;
                        break;
                    }
                    pendingFirst = child;
                    break;
                }
            }

            if (pendingFirst is not null)
            {
                stack ??= new Stack<GoogleSqlNode>();
                stack.Push(current);
                current = pendingFirst;
                continue;
            }

            if (!hasFirst)
            {
                Volatile.Write(ref current._spanCache, CachedSpan.Empty);
                if (stack is null || stack.Count == 0)
                    return CachedSpan.Empty;
                current = stack.Pop();
                continue;
            }

            GoogleSqlNode? pendingLast = null;
            GoogleSqlTextSpan lastSpan = firstSpan;
            for (var i = children.Count - 1; i >= 0; i--)
            {
                if (children[i] is GoogleSqlToken tok)
                {
                    if (tok.Kind == GoogleSqlTokenKind.EndOfFile) continue;
                    var (el, ec) = EndPosition(tok);
                    lastSpan = new(tok.Start, tok.Length, tok.Line, tok.Column, el, ec);
                    break;
                }
                if (children[i] is GoogleSqlNode child)
                {
                    var childCache = Volatile.Read(ref child._spanCache);
                    if (childCache is not null)
                    {
                        if (childCache.IsEmpty) continue;
                        lastSpan = childCache.Value;
                        break;
                    }
                    pendingLast = child;
                    break;
                }
            }

            if (pendingLast is not null)
            {
                stack ??= new Stack<GoogleSqlNode>();
                stack.Push(current);
                current = pendingLast;
                continue;
            }

            var computed = new CachedSpan(
                new(
                    firstSpan.Start,
                    lastSpan.End - firstSpan.Start,
                    firstSpan.StartLine,
                    firstSpan.StartColumn,
                    lastSpan.EndLine,
                    lastSpan.EndColumn),
                isEmpty: false);
            Volatile.Write(ref current._spanCache, computed);

            if (stack is null || stack.Count == 0)
                return computed;
            current = stack.Pop();
        }
    }

    protected static void AddChild(List<object> children, object? child)
    {
        if (child is not null) children.Add(child);
    }

    protected static void AddChildren<T>(List<object> children, IReadOnlyList<T>? items) where T : class
    {
        if (items is null) return;
        for (var i = 0; i < items.Count; i++) children.Add(items[i]);
    }

    static (int Line, int Column) EndPosition(GoogleSqlToken token)
    {
        var line = token.Line;
        var col = token.Column;
        var text = token.Text;
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] == '\r')
            {
                if (i + 1 < text.Length && text[i + 1] == '\n') i++;
                line++;
                col = 1;
            }
            else if (text[i] == '\n')
            {
                line++;
                col = 1;
            }
            else
            {
                col++;
            }
        }
        return (line, col);
    }
}

/// <summary>Root CST node representing a parsed GoogleSQL script.</summary>
internal sealed record GoogleSqlScript(
    IReadOnlyList<GoogleSqlStatementNode> Statements,
    GoogleSqlToken EndOfFile,
    IReadOnlyList<GoogleSqlDiagnostic> Diagnostics) : GoogleSqlNode
{
    public bool HasErrors => Diagnostics.Count > 0;
    public bool HasUnparsedStatements => Statements.Any(s => s is GoogleSqlUnparsedStatement);

    internal override void CollectChildren(List<object> children)
    {
        AddChildren(children, Statements);
        children.Add(EndOfFile);
    }
}

/// <summary>A single segment of a dotted name (usually one identifier token, or an unquoted hyphenated GCP project ID).</summary>
internal sealed record GoogleSqlNameSegment(IReadOnlyList<GoogleSqlToken> Tokens) : GoogleSqlNode
{
    public string Text => Tokens.Count == 1 ? Tokens[0].Text : string.Concat(Tokens.Select(t => t.Text));

    internal override void CollectChildren(List<object> children) => AddChildren(children, Tokens);
}

/// <summary>A dotted identifier path such as <c>bigquery-public-data.samples.shakespeare</c> or <c>SAFE.PARSE_DATE</c>.</summary>
internal sealed record GoogleSqlNameNode(
    IReadOnlyList<GoogleSqlNameSegment> Segments,
    IReadOnlyList<GoogleSqlToken> Dots) : GoogleSqlNode
{
    /// <summary>Leading token of each dot-separated segment (convenient for single-token segments such as function names).</summary>
    public IReadOnlyList<GoogleSqlToken> Parts => Segments.Select(s => s.Tokens[0]).ToArray();

    internal override void CollectChildren(List<object> children)
    {
        for (var i = 0; i < Segments.Count; i++)
        {
            children.Add(Segments[i]);
            if (i < Dots.Count) children.Add(Dots[i]);
        }
    }
}

/// <summary>Optional <c>[AS] alias</c> clause.</summary>
internal sealed record GoogleSqlAliasClause(
    GoogleSqlToken? AsKeyword,
    GoogleSqlToken Alias) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, AsKeyword);
        children.Add(Alias);
    }
}

/// <summary>A single identifier item in a comma-separated list (e.g. <c>EXCEPT (a, b)</c>, <c>USING (id)</c>).</summary>
internal sealed record GoogleSqlIdentifierItem(
    GoogleSqlToken Identifier,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Identifier);
        AddChild(children, TrailingComma);
    }
}

/// <summary>A single expression item in a comma-separated list.</summary>
internal sealed record GoogleSqlExpressionItem(
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Expression);
        AddChild(children, TrailingComma);
    }
}

/// <summary>A label prefix such as <c>my_block:</c> before a scripting block.</summary>
internal sealed record GoogleSqlLabelPrefix(
    GoogleSqlToken Label,
    GoogleSqlToken ColonToken) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Label);
        children.Add(ColonToken);
    }
}

// ============================================================================
// Statements
// ============================================================================

/// <summary>Base class for top-level and block-level GoogleSQL statements.</summary>
internal abstract record GoogleSqlStatementNode(GoogleSqlToken? Semicolon) : GoogleSqlNode;

/// <summary>A bare semicolon statement.</summary>
internal sealed record GoogleSqlEmptyStatement(GoogleSqlToken SemicolonToken) : GoogleSqlStatementNode(SemicolonToken)
{
    internal override void CollectChildren(List<object> children) => children.Add(SemicolonToken);
}

/// <summary>Fail-closed fallback when a statement has syntax errors, exceeds limits, or uses unsupported grammar.</summary>
internal sealed record GoogleSqlUnparsedStatement(
    IReadOnlyList<GoogleSqlToken> Tokens,
    GoogleSqlToken? Semicolon,
    GoogleSqlDiagnostic Reason) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        AddChildren(children, Tokens);
        AddChild(children, Semicolon);
    }
}

/// <summary>A query statement (<c>SELECT</c>, <c>WITH</c>, <c>FROM ... |&gt;</c>, or set operation).</summary>
internal sealed record GoogleSqlQueryStatement(
    GoogleSqlQueryExpression Query,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Query);
        AddChild(children, Semicolon);
    }
}

/// <summary><c>INSERT [INTO] target [(cols)] VALUES (...) | query</c>.</summary>
internal sealed record GoogleSqlInsertStatement(
    GoogleSqlToken InsertKeyword,
    GoogleSqlToken? IntoKeyword,
    GoogleSqlNameNode Target,
    GoogleSqlToken? OpenColumnsParen,
    IReadOnlyList<GoogleSqlIdentifierItem> Columns,
    GoogleSqlToken? CloseColumnsParen,
    GoogleSqlToken? ValuesKeyword,
    IReadOnlyList<GoogleSqlValuesRow> ValuesRows,
    GoogleSqlQueryExpression? SourceQuery,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(InsertKeyword);
        AddChild(children, IntoKeyword);
        children.Add(Target);
        AddChild(children, OpenColumnsParen);
        AddChildren(children, Columns);
        AddChild(children, CloseColumnsParen);
        AddChild(children, ValuesKeyword);
        AddChildren(children, ValuesRows);
        AddChild(children, SourceQuery);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlValuesRow(
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlExpressionItem> Values,
    GoogleSqlToken CloseParen,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        AddChildren(children, Values);
        children.Add(CloseParen);
        AddChild(children, TrailingComma);
    }
}

/// <summary>A <c>target = value</c> assignment in <c>UPDATE SET</c>, <c>MERGE</c>, or pipe <c>|&gt; SET</c>.</summary>
internal sealed record GoogleSqlAssignmentItem(
    GoogleSqlExpressionNode Target,
    GoogleSqlToken EqualsToken,
    GoogleSqlExpressionNode Value,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Target);
        children.Add(EqualsToken);
        children.Add(Value);
        AddChild(children, TrailingComma);
    }
}

/// <summary><c>UPDATE target [[AS] alias] SET ... [FROM ...] [WHERE ...]</c>.</summary>
internal sealed record GoogleSqlUpdateStatement(
    GoogleSqlToken UpdateKeyword,
    GoogleSqlNameNode Target,
    GoogleSqlAliasClause? Alias,
    GoogleSqlToken SetKeyword,
    IReadOnlyList<GoogleSqlAssignmentItem> Assignments,
    GoogleSqlFromClause? FromClause,
    GoogleSqlWhereClause? WhereClause,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(UpdateKeyword);
        children.Add(Target);
        AddChild(children, Alias);
        children.Add(SetKeyword);
        AddChildren(children, Assignments);
        AddChild(children, FromClause);
        AddChild(children, WhereClause);
        AddChild(children, Semicolon);
    }
}

/// <summary><c>DELETE [FROM] target [[AS] alias] [WHERE ...]</c>.</summary>
internal sealed record GoogleSqlDeleteStatement(
    GoogleSqlToken DeleteKeyword,
    GoogleSqlToken? FromKeyword,
    GoogleSqlNameNode Target,
    GoogleSqlAliasClause? Alias,
    GoogleSqlWhereClause? WhereClause,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(DeleteKeyword);
        AddChild(children, FromKeyword);
        children.Add(Target);
        AddChild(children, Alias);
        AddChild(children, WhereClause);
        AddChild(children, Semicolon);
    }
}

/// <summary><c>MERGE [INTO] target USING source ON cond WHEN ...</c>.</summary>
internal sealed record GoogleSqlMergeStatement(
    GoogleSqlToken MergeKeyword,
    GoogleSqlToken? IntoKeyword,
    GoogleSqlNameNode Target,
    GoogleSqlAliasClause? TargetAlias,
    GoogleSqlToken UsingKeyword,
    GoogleSqlTableExpression Source,
    GoogleSqlToken OnKeyword,
    GoogleSqlExpressionNode JoinCondition,
    IReadOnlyList<GoogleSqlMergeWhenClause> WhenClauses,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(MergeKeyword);
        AddChild(children, IntoKeyword);
        children.Add(Target);
        AddChild(children, TargetAlias);
        children.Add(UsingKeyword);
        children.Add(Source);
        children.Add(OnKeyword);
        children.Add(JoinCondition);
        AddChildren(children, WhenClauses);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlMergeWhenClause(
    GoogleSqlToken WhenKeyword,
    GoogleSqlToken? NotKeyword,
    GoogleSqlToken MatchedKeyword,
    GoogleSqlToken? ByKeyword,
    GoogleSqlToken? ByScopeKeyword,
    GoogleSqlToken? AndKeyword,
    GoogleSqlExpressionNode? Condition,
    GoogleSqlToken ThenKeyword,
    GoogleSqlMergeActionNode Action) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(WhenKeyword);
        AddChild(children, NotKeyword);
        children.Add(MatchedKeyword);
        AddChild(children, ByKeyword);
        AddChild(children, ByScopeKeyword);
        AddChild(children, AndKeyword);
        AddChild(children, Condition);
        children.Add(ThenKeyword);
        children.Add(Action);
    }
}

internal abstract record GoogleSqlMergeActionNode : GoogleSqlNode;

internal sealed record GoogleSqlMergeUpdateAction(
    GoogleSqlToken UpdateKeyword,
    GoogleSqlToken SetKeyword,
    IReadOnlyList<GoogleSqlAssignmentItem> Assignments) : GoogleSqlMergeActionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(UpdateKeyword);
        children.Add(SetKeyword);
        AddChildren(children, Assignments);
    }
}

internal sealed record GoogleSqlMergeDeleteAction(GoogleSqlToken DeleteKeyword) : GoogleSqlMergeActionNode
{
    internal override void CollectChildren(List<object> children) => children.Add(DeleteKeyword);
}

internal sealed record GoogleSqlMergeInsertAction(
    GoogleSqlToken InsertKeyword,
    GoogleSqlToken? OpenColumnsParen,
    IReadOnlyList<GoogleSqlIdentifierItem> Columns,
    GoogleSqlToken? CloseColumnsParen,
    GoogleSqlToken? RowKeyword,
    GoogleSqlToken? ValuesKeyword,
    GoogleSqlValuesRow? ValuesRow) : GoogleSqlMergeActionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(InsertKeyword);
        AddChild(children, OpenColumnsParen);
        AddChildren(children, Columns);
        AddChild(children, CloseColumnsParen);
        AddChild(children, RowKeyword);
        AddChild(children, ValuesKeyword);
        AddChild(children, ValuesRow);
    }
}

// ============================================================================
// DDL Statements & Clauses
// ============================================================================

/// <summary>Object kind created by a <see cref="GoogleSqlCreateStatement"/>.</summary>
internal enum GoogleSqlCreateObjectKind : byte
{
    Table,
    View,
    MaterializedView,
    Function,
    TableFunction,
    Procedure,
    Schema,
    Other
}

/// <summary><c>CREATE [OR REPLACE] [TEMP|TEMPORARY] TABLE|VIEW|MATERIALIZED VIEW|FUNCTION|PROCEDURE ...</c>.</summary>
internal sealed record GoogleSqlCreateStatement(
    GoogleSqlToken CreateKeyword,
    IReadOnlyList<GoogleSqlToken> Modifiers,
    GoogleSqlCreateObjectKind ObjectKind,
    IReadOnlyList<GoogleSqlToken> ObjectKindKeywords,
    IReadOnlyList<GoogleSqlToken> IfNotExistsKeywords,
    GoogleSqlNameNode Name,
    IReadOnlyList<GoogleSqlNode> Clauses,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    public GoogleSqlColumnDefinitionList? Columns => Clauses.OfType<GoogleSqlColumnDefinitionList>().FirstOrDefault();
    public GoogleSqlRoutineParameterList? Parameters => Clauses.OfType<GoogleSqlRoutineParameterList>().FirstOrDefault();
    public GoogleSqlReturnsClause? ReturnsClause => Clauses.OfType<GoogleSqlReturnsClause>().FirstOrDefault();
    public GoogleSqlLanguageClause? LanguageClause => Clauses.OfType<GoogleSqlLanguageClause>().FirstOrDefault();
    public GoogleSqlPartitionByClause? PartitionBy => Clauses.OfType<GoogleSqlPartitionByClause>().FirstOrDefault();
    public GoogleSqlClusterByClause? ClusterBy => Clauses.OfType<GoogleSqlClusterByClause>().FirstOrDefault();
    public GoogleSqlOptionsClause? Options => Clauses.OfType<GoogleSqlOptionsClause>().FirstOrDefault();
    public GoogleSqlAsQueryClause? AsQuery => Clauses.OfType<GoogleSqlAsQueryClause>().FirstOrDefault();
    public GoogleSqlAsExpressionClause? AsExpression => Clauses.OfType<GoogleSqlAsExpressionClause>().FirstOrDefault();
    public GoogleSqlOpaqueBodyClause? OpaqueBody => Clauses.OfType<GoogleSqlOpaqueBodyClause>().FirstOrDefault();
    public GoogleSqlBeginEndStatement? ProcedureBody => Clauses.OfType<GoogleSqlBeginEndStatement>().FirstOrDefault();

    internal override void CollectChildren(List<object> children)
    {
        children.Add(CreateKeyword);
        AddChildren(children, Modifiers);
        AddChildren(children, ObjectKindKeywords);
        AddChildren(children, IfNotExistsKeywords);
        children.Add(Name);
        AddChildren(children, Clauses);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlColumnDefinitionList(
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlTableElementNode> Elements,
    GoogleSqlToken CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        AddChildren(children, Elements);
        children.Add(CloseParen);
    }
}

internal abstract record GoogleSqlTableElementNode : GoogleSqlNode;

internal sealed record GoogleSqlColumnDefinition(
    GoogleSqlToken Name,
    GoogleSqlTypeNode? Type,
    IReadOnlyList<GoogleSqlNode> ConstraintsAndOptions,
    GoogleSqlToken? TrailingComma) : GoogleSqlTableElementNode
{
    public GoogleSqlOptionsClause? Options => ConstraintsAndOptions.OfType<GoogleSqlOptionsClause>().FirstOrDefault();

    internal override void CollectChildren(List<object> children)
    {
        children.Add(Name);
        AddChild(children, Type);
        AddChildren(children, ConstraintsAndOptions);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlTableConstraint(
    IReadOnlyList<GoogleSqlToken> Tokens,
    GoogleSqlToken? TrailingComma) : GoogleSqlTableElementNode
{
    internal override void CollectChildren(List<object> children)
    {
        AddChildren(children, Tokens);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlNotNullConstraint(
    GoogleSqlToken NotKeyword,
    GoogleSqlToken NullKeyword) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(NotKeyword);
        children.Add(NullKeyword);
    }
}

internal sealed record GoogleSqlDefaultClause(
    GoogleSqlToken DefaultKeyword,
    GoogleSqlExpressionNode Value) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(DefaultKeyword);
        children.Add(Value);
    }
}

internal sealed record GoogleSqlRoutineParameterList(
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlRoutineParameter> Parameters,
    GoogleSqlToken CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        AddChildren(children, Parameters);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlRoutineParameter(
    GoogleSqlToken? ModeKeyword,
    GoogleSqlToken Name,
    GoogleSqlTypeNode? Type,
    GoogleSqlToken? AnyTypeKeyword,
    GoogleSqlToken? TypeKeyword,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, ModeKeyword);
        children.Add(Name);
        AddChild(children, Type);
        AddChild(children, AnyTypeKeyword);
        AddChild(children, TypeKeyword);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlReturnsClause(
    GoogleSqlToken ReturnsKeyword,
    GoogleSqlTypeNode? ReturnType,
    GoogleSqlToken? TableKeyword,
    GoogleSqlColumnDefinitionList? ReturnTableColumns) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ReturnsKeyword);
        AddChild(children, ReturnType);
        AddChild(children, TableKeyword);
        AddChild(children, ReturnTableColumns);
    }
}

internal sealed record GoogleSqlLanguageClause(
    GoogleSqlToken LanguageKeyword,
    GoogleSqlToken LanguageName) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(LanguageKeyword);
        children.Add(LanguageName);
    }
}

internal sealed record GoogleSqlPartitionByClause(
    GoogleSqlToken PartitionKeyword,
    GoogleSqlToken ByKeyword,
    GoogleSqlExpressionNode Expression) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(PartitionKeyword);
        children.Add(ByKeyword);
        children.Add(Expression);
    }
}

internal sealed record GoogleSqlClusterByClause(
    GoogleSqlToken ClusterKeyword,
    GoogleSqlToken ByKeyword,
    IReadOnlyList<GoogleSqlExpressionItem> Columns) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ClusterKeyword);
        children.Add(ByKeyword);
        AddChildren(children, Columns);
    }
}

internal sealed record GoogleSqlOptionsClause(
    GoogleSqlToken OptionsKeyword,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlOptionItem> Items,
    GoogleSqlToken CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OptionsKeyword);
        children.Add(OpenParen);
        AddChildren(children, Items);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlOptionItem(
    GoogleSqlToken Name,
    GoogleSqlToken EqualsToken,
    GoogleSqlExpressionNode Value,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Name);
        children.Add(EqualsToken);
        children.Add(Value);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlAsQueryClause(
    GoogleSqlToken AsKeyword,
    GoogleSqlQueryExpression Query) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(AsKeyword);
        children.Add(Query);
    }
}

internal sealed record GoogleSqlAsExpressionClause(
    GoogleSqlToken AsKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(AsKeyword);
        children.Add(OpenParen);
        children.Add(Expression);
        children.Add(CloseParen);
    }
}

/// <summary>Verbatim opaque routine body (e.g. <c>LANGUAGE js AS r"""..."""</c>).</summary>
internal sealed record GoogleSqlOpaqueBodyClause(
    GoogleSqlToken AsKeyword,
    string Language,
    GoogleSqlToken BodyToken,
    IReadOnlyList<GoogleSqlToken>? AdditionalBodyTokens = null) : GoogleSqlNode
{
    public GoogleSqlTokenSequenceView BodyTokens => new(BodyToken, AdditionalBodyTokens);

    internal override void CollectChildren(List<object> children)
    {
        children.Add(AsKeyword);
        children.Add(BodyToken);
        AddChildren(children, AdditionalBodyTokens);
    }
}

internal sealed record GoogleSqlDdlTokenClause(IReadOnlyList<GoogleSqlToken> Tokens) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children) => AddChildren(children, Tokens);
}

/// <summary>Structured DDL/utility statements such as <c>DROP</c>, <c>ALTER</c>, <c>TRUNCATE</c>, <c>EXPORT</c>, <c>LOAD</c>, <c>GRANT</c>, <c>REVOKE</c>, <c>ASSERT</c>.</summary>
internal sealed record GoogleSqlUtilityStatement(
    GoogleSqlToken LeadKeyword,
    IReadOnlyList<GoogleSqlToken> BodyTokens,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(LeadKeyword);
        AddChildren(children, BodyTokens);
        AddChild(children, Semicolon);
    }
}

// ============================================================================
// Scripting Statements
// ============================================================================

internal sealed record GoogleSqlDeclareStatement(
    GoogleSqlToken DeclareKeyword,
    IReadOnlyList<GoogleSqlIdentifierItem> Variables,
    GoogleSqlTypeNode? Type,
    GoogleSqlToken? DefaultKeyword,
    GoogleSqlExpressionNode? DefaultExpression,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(DeclareKeyword);
        AddChildren(children, Variables);
        AddChild(children, Type);
        AddChild(children, DefaultKeyword);
        AddChild(children, DefaultExpression);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlSetStatement(
    GoogleSqlToken SetKeyword,
    GoogleSqlExpressionNode Target,
    GoogleSqlToken EqualsToken,
    GoogleSqlExpressionNode Value,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(SetKeyword);
        children.Add(Target);
        children.Add(EqualsToken);
        children.Add(Value);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlBeginEndStatement(
    GoogleSqlLabelPrefix? Label,
    GoogleSqlToken BeginKeyword,
    IReadOnlyList<GoogleSqlStatementNode> Statements,
    GoogleSqlExceptionClause? ExceptionClause,
    GoogleSqlToken EndKeyword,
    GoogleSqlToken? EndLabel,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, Label);
        children.Add(BeginKeyword);
        AddChildren(children, Statements);
        AddChild(children, ExceptionClause);
        children.Add(EndKeyword);
        AddChild(children, EndLabel);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlExceptionClause(
    GoogleSqlToken ExceptionKeyword,
    GoogleSqlToken WhenKeyword,
    GoogleSqlToken ErrorKeyword,
    GoogleSqlToken ThenKeyword,
    IReadOnlyList<GoogleSqlStatementNode> Statements) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ExceptionKeyword);
        children.Add(WhenKeyword);
        children.Add(ErrorKeyword);
        children.Add(ThenKeyword);
        AddChildren(children, Statements);
    }
}

internal sealed record GoogleSqlTransactionStatement(
    GoogleSqlToken ActionKeyword,
    GoogleSqlToken? TransactionKeyword,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ActionKeyword);
        AddChild(children, TransactionKeyword);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlIfStatement(
    GoogleSqlToken IfKeyword,
    GoogleSqlExpressionNode Condition,
    GoogleSqlToken ThenKeyword,
    IReadOnlyList<GoogleSqlStatementNode> ThenStatements,
    IReadOnlyList<GoogleSqlElseIfClause> ElseIfClauses,
    GoogleSqlElseStatementClause? ElseClause,
    GoogleSqlToken EndKeyword,
    GoogleSqlToken EndIfKeyword,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(IfKeyword);
        children.Add(Condition);
        children.Add(ThenKeyword);
        AddChildren(children, ThenStatements);
        AddChildren(children, ElseIfClauses);
        AddChild(children, ElseClause);
        children.Add(EndKeyword);
        children.Add(EndIfKeyword);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlElseIfClause(
    GoogleSqlToken ElseIfKeyword,
    GoogleSqlExpressionNode Condition,
    GoogleSqlToken ThenKeyword,
    IReadOnlyList<GoogleSqlStatementNode> Statements) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ElseIfKeyword);
        children.Add(Condition);
        children.Add(ThenKeyword);
        AddChildren(children, Statements);
    }
}

internal sealed record GoogleSqlElseStatementClause(
    GoogleSqlToken ElseKeyword,
    IReadOnlyList<GoogleSqlStatementNode> Statements) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ElseKeyword);
        AddChildren(children, Statements);
    }
}

internal sealed record GoogleSqlLoopStatement(
    GoogleSqlLabelPrefix? Label,
    GoogleSqlToken LoopKeyword,
    IReadOnlyList<GoogleSqlStatementNode> Statements,
    GoogleSqlToken EndKeyword,
    GoogleSqlToken EndLoopKeyword,
    GoogleSqlToken? EndLabel,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, Label);
        children.Add(LoopKeyword);
        AddChildren(children, Statements);
        children.Add(EndKeyword);
        children.Add(EndLoopKeyword);
        AddChild(children, EndLabel);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlWhileStatement(
    GoogleSqlLabelPrefix? Label,
    GoogleSqlToken WhileKeyword,
    GoogleSqlExpressionNode Condition,
    GoogleSqlToken DoKeyword,
    IReadOnlyList<GoogleSqlStatementNode> Statements,
    GoogleSqlToken EndKeyword,
    GoogleSqlToken EndWhileKeyword,
    GoogleSqlToken? EndLabel,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, Label);
        children.Add(WhileKeyword);
        children.Add(Condition);
        children.Add(DoKeyword);
        AddChildren(children, Statements);
        children.Add(EndKeyword);
        children.Add(EndWhileKeyword);
        AddChild(children, EndLabel);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlForStatement(
    GoogleSqlLabelPrefix? Label,
    GoogleSqlToken ForKeyword,
    GoogleSqlToken VariableName,
    GoogleSqlToken InKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlQueryExpression Query,
    GoogleSqlToken CloseParen,
    GoogleSqlToken DoKeyword,
    IReadOnlyList<GoogleSqlStatementNode> Statements,
    GoogleSqlToken EndKeyword,
    GoogleSqlToken EndForKeyword,
    GoogleSqlToken? EndLabel,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, Label);
        children.Add(ForKeyword);
        children.Add(VariableName);
        children.Add(InKeyword);
        children.Add(OpenParen);
        children.Add(Query);
        children.Add(CloseParen);
        children.Add(DoKeyword);
        AddChildren(children, Statements);
        children.Add(EndKeyword);
        children.Add(EndForKeyword);
        AddChild(children, EndLabel);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlRepeatStatement(
    GoogleSqlLabelPrefix? Label,
    GoogleSqlToken RepeatKeyword,
    IReadOnlyList<GoogleSqlStatementNode> Statements,
    GoogleSqlToken UntilKeyword,
    GoogleSqlExpressionNode Condition,
    GoogleSqlToken EndKeyword,
    GoogleSqlToken EndRepeatKeyword,
    GoogleSqlToken? EndLabel,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, Label);
        children.Add(RepeatKeyword);
        AddChildren(children, Statements);
        children.Add(UntilKeyword);
        children.Add(Condition);
        children.Add(EndKeyword);
        children.Add(EndRepeatKeyword);
        AddChild(children, EndLabel);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlCallStatement(
    GoogleSqlToken CallKeyword,
    GoogleSqlNameNode ProcedureName,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlArgumentNode> Arguments,
    GoogleSqlToken CloseParen,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(CallKeyword);
        children.Add(ProcedureName);
        children.Add(OpenParen);
        AddChildren(children, Arguments);
        children.Add(CloseParen);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlExecuteImmediateStatement(
    GoogleSqlToken ExecuteKeyword,
    GoogleSqlToken ImmediateKeyword,
    GoogleSqlExpressionNode SqlExpression,
    GoogleSqlIntoClause? IntoClause,
    GoogleSqlUsingClause? UsingClause,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ExecuteKeyword);
        children.Add(ImmediateKeyword);
        children.Add(SqlExpression);
        AddChild(children, IntoClause);
        AddChild(children, UsingClause);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlIntoClause(
    GoogleSqlToken IntoKeyword,
    IReadOnlyList<GoogleSqlIdentifierItem> Targets) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(IntoKeyword);
        AddChildren(children, Targets);
    }
}

internal sealed record GoogleSqlUsingClause(
    GoogleSqlToken UsingKeyword,
    IReadOnlyList<GoogleSqlArgumentNode> Arguments) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(UsingKeyword);
        AddChildren(children, Arguments);
    }
}

internal sealed record GoogleSqlRaiseStatement(
    GoogleSqlToken RaiseKeyword,
    GoogleSqlToken? UsingKeyword,
    GoogleSqlToken? MessageKeyword,
    GoogleSqlToken? EqualsToken,
    GoogleSqlExpressionNode? MessageExpression,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(RaiseKeyword);
        AddChild(children, UsingKeyword);
        AddChild(children, MessageKeyword);
        AddChild(children, EqualsToken);
        AddChild(children, MessageExpression);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlCaseStatement(
    GoogleSqlToken CaseKeyword,
    GoogleSqlExpressionNode? InputExpression,
    IReadOnlyList<GoogleSqlWhenStatementClause> WhenClauses,
    GoogleSqlElseStatementClause? ElseClause,
    GoogleSqlToken EndKeyword,
    GoogleSqlToken EndCaseKeyword,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(CaseKeyword);
        AddChild(children, InputExpression);
        AddChildren(children, WhenClauses);
        AddChild(children, ElseClause);
        children.Add(EndKeyword);
        children.Add(EndCaseKeyword);
        AddChild(children, Semicolon);
    }
}

internal sealed record GoogleSqlWhenStatementClause(
    GoogleSqlToken WhenKeyword,
    GoogleSqlExpressionNode Condition,
    GoogleSqlToken ThenKeyword,
    IReadOnlyList<GoogleSqlStatementNode> Statements) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(WhenKeyword);
        children.Add(Condition);
        children.Add(ThenKeyword);
        AddChildren(children, Statements);
    }
}

internal sealed record GoogleSqlControlFlowStatement(
    GoogleSqlToken Keyword,
    GoogleSqlToken? TargetLabel,
    GoogleSqlToken? Semicolon) : GoogleSqlStatementNode(Semicolon)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Keyword);
        AddChild(children, TargetLabel);
        AddChild(children, Semicolon);
    }
}

// ============================================================================
// Query Expressions & Clauses
// ============================================================================

internal abstract record GoogleSqlQueryExpression : GoogleSqlNode;

internal sealed record GoogleSqlWithQueryExpression(
    GoogleSqlWithClause WithClause,
    GoogleSqlQueryExpression Body) : GoogleSqlQueryExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(WithClause);
        children.Add(Body);
    }
}

internal sealed record GoogleSqlWithClause(
    GoogleSqlToken WithKeyword,
    GoogleSqlToken? RecursiveKeyword,
    IReadOnlyList<GoogleSqlCteDefinition> Ctes) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(WithKeyword);
        AddChild(children, RecursiveKeyword);
        AddChildren(children, Ctes);
    }
}

internal sealed record GoogleSqlCteDefinition(
    GoogleSqlToken Name,
    GoogleSqlToken AsKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlQueryExpression Query,
    GoogleSqlToken CloseParen,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Name);
        children.Add(AsKeyword);
        children.Add(OpenParen);
        children.Add(Query);
        children.Add(CloseParen);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlSelectAsModifier(
    GoogleSqlToken AsKeyword,
    GoogleSqlToken TargetKeyword) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(AsKeyword);
        children.Add(TargetKeyword);
    }
}

internal sealed record GoogleSqlSelectExpression(
    GoogleSqlToken SelectKeyword,
    GoogleSqlToken? DistinctOrAll,
    GoogleSqlSelectAsModifier? AsModifier,
    IReadOnlyList<GoogleSqlSelectItem> Items,
    GoogleSqlFromClause? FromClause,
    GoogleSqlWhereClause? WhereClause,
    GoogleSqlGroupByClause? GroupByClause,
    GoogleSqlHavingClause? HavingClause,
    GoogleSqlQualifyClause? QualifyClause,
    GoogleSqlWindowClause? WindowClause,
    GoogleSqlOrderByClause? OrderByClause,
    GoogleSqlLimitClause? LimitClause) : GoogleSqlQueryExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(SelectKeyword);
        AddChild(children, DistinctOrAll);
        AddChild(children, AsModifier);
        AddChildren(children, Items);
        AddChild(children, FromClause);
        AddChild(children, WhereClause);
        AddChild(children, GroupByClause);
        AddChild(children, HavingClause);
        AddChild(children, QualifyClause);
        AddChild(children, WindowClause);
        AddChild(children, OrderByClause);
        AddChild(children, LimitClause);
    }
}

/// <summary>Pipe-syntax query beginning directly with <c>FROM table |&gt; ...</c>.</summary>
internal sealed record GoogleSqlFromQueryExpression(
    GoogleSqlFromClause FromClause) : GoogleSqlQueryExpression
{
    internal override void CollectChildren(List<object> children) => children.Add(FromClause);
}

/// <summary>
/// <c>left [INNER | [FULL | LEFT] [OUTER]] UNION|INTERSECT|EXCEPT [ALL | DISTINCT] [BY NAME [ON (cols)] | [STRICT]
/// CORRESPONDING [BY (cols)]] right</c>. <see cref="ModeKeywords"/> are the words before the operator,
/// <see cref="ColumnMatchKeywords"/> the column-matching words after it and <see cref="ColumnList"/> their column list.
/// </summary>
internal sealed record GoogleSqlSetOperationExpression(
    GoogleSqlQueryExpression Left,
    GoogleSqlToken OperatorKeyword,
    GoogleSqlToken? ModifierKeyword,
    IReadOnlyList<GoogleSqlToken> ColumnMatchKeywords,
    GoogleSqlQueryExpression Right,
    GoogleSqlOrderByClause? OrderByClause,
    GoogleSqlLimitClause? LimitClause,
    IReadOnlyList<GoogleSqlToken>? ModeKeywords = null,
    GoogleSqlSetOperationColumnList? ColumnList = null) : GoogleSqlQueryExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Left);
        if (ModeKeywords is not null) AddChildren(children, ModeKeywords);
        children.Add(OperatorKeyword);
        AddChild(children, ModifierKeyword);
        AddChildren(children, ColumnMatchKeywords);
        AddChild(children, ColumnList);
        children.Add(Right);
        AddChild(children, OrderByClause);
        AddChild(children, LimitClause);
    }
}

/// <summary>The <c>(a, b)</c> of a set operation's <c>BY NAME ON (...)</c> or <c>CORRESPONDING BY (...)</c>.</summary>
internal sealed record GoogleSqlSetOperationColumnList(
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlIdentifierItem> Columns,
    GoogleSqlToken CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        AddChildren(children, Columns);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlParenthesizedQueryExpression(
    GoogleSqlToken OpenParen,
    GoogleSqlQueryExpression Inner,
    GoogleSqlToken CloseParen,
    GoogleSqlOrderByClause? OrderByClause,
    GoogleSqlLimitClause? LimitClause) : GoogleSqlQueryExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        children.Add(Inner);
        children.Add(CloseParen);
        AddChild(children, OrderByClause);
        AddChild(children, LimitClause);
    }
}

/// <summary>GoogleSQL pipe syntax query: <c>input |&gt; stage1 |&gt; stage2 ...</c>.</summary>
internal sealed record GoogleSqlPipeQueryExpression(
    GoogleSqlQueryExpression Input,
    IReadOnlyList<GoogleSqlPipeStage> Stages) : GoogleSqlQueryExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Input);
        AddChildren(children, Stages);
    }
}

internal enum GoogleSqlPipeOperatorKind : byte
{
    Select,
    Extend,
    Set,
    Drop,
    Rename,
    As,
    Where,
    Limit,
    Aggregate,
    OrderBy,
    Join,
    SetOperation,
    Call,
    Distinct,
    Window,
    TableSample,
    Other
}

/// <summary>A single <c>|&gt; operator ...</c> stage in a GoogleSQL pipe query.</summary>
internal sealed record GoogleSqlPipeStage(
    GoogleSqlToken PipeToken,
    GoogleSqlPipeOperatorKind Kind,
    IReadOnlyList<GoogleSqlToken> OperatorKeywords,
    IReadOnlyList<GoogleSqlNode> PayloadNodes) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(PipeToken);
        AddChildren(children, OperatorKeywords);
        AddChildren(children, PayloadNodes);
    }
}

internal sealed record GoogleSqlPipeRenameItem(
    GoogleSqlToken OldName,
    GoogleSqlToken AsKeyword,
    GoogleSqlToken NewName,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OldName);
        children.Add(AsKeyword);
        children.Add(NewName);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlPipeTokenPayload(IReadOnlyList<GoogleSqlToken> Tokens) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children) => AddChildren(children, Tokens);
}

internal abstract record GoogleSqlSelectItem(GoogleSqlToken? TrailingComma) : GoogleSqlNode;

internal sealed record GoogleSqlStarSelectItem(
    GoogleSqlNameNode? Qualifier,
    GoogleSqlToken? DotToken,
    GoogleSqlToken StarToken,
    GoogleSqlExceptClause? ExceptClause,
    GoogleSqlReplaceClause? ReplaceClause,
    GoogleSqlToken? TrailingComma) : GoogleSqlSelectItem(TrailingComma)
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, Qualifier);
        AddChild(children, DotToken);
        children.Add(StarToken);
        AddChild(children, ExceptClause);
        AddChild(children, ReplaceClause);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlExceptClause(
    GoogleSqlToken ExceptKeyword,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlIdentifierItem> Columns,
    GoogleSqlToken CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ExceptKeyword);
        children.Add(OpenParen);
        AddChildren(children, Columns);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlReplaceClause(
    GoogleSqlToken ReplaceKeyword,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlReplaceItem> Items,
    GoogleSqlToken CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ReplaceKeyword);
        children.Add(OpenParen);
        AddChildren(children, Items);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlReplaceItem(
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken AsKeyword,
    GoogleSqlToken Alias,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Expression);
        children.Add(AsKeyword);
        children.Add(Alias);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlExpressionSelectItem(
    GoogleSqlExpressionNode Expression,
    GoogleSqlAliasClause? Alias,
    GoogleSqlToken? TrailingComma) : GoogleSqlSelectItem(TrailingComma)
{
    public bool IsUnaliasedOutput => Alias is null;

    internal override void CollectChildren(List<object> children)
    {
        children.Add(Expression);
        AddChild(children, Alias);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlFromClause(
    GoogleSqlToken FromKeyword,
    GoogleSqlTableExpression Source) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(FromKeyword);
        children.Add(Source);
    }
}

internal abstract record GoogleSqlTableExpression : GoogleSqlNode;

internal sealed record GoogleSqlTableReference(
    GoogleSqlNameNode Name,
    GoogleSqlForSystemTimeClause? ForSystemTime,
    GoogleSqlAliasClause? Alias,
    GoogleSqlWithOffsetClause? WithOffset,
    GoogleSqlTableSampleClause? TableSample,
    bool ForSystemTimeAfterAlias = false) : GoogleSqlTableExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Name);
        if (!ForSystemTimeAfterAlias) AddChild(children, ForSystemTime);
        AddChild(children, Alias);
        if (ForSystemTimeAfterAlias) AddChild(children, ForSystemTime);
        AddChild(children, WithOffset);
        AddChild(children, TableSample);
    }
}

internal sealed record GoogleSqlForSystemTimeClause(
    GoogleSqlToken ForKeyword,
    GoogleSqlToken SystemTimeKeyword,
    GoogleSqlToken AsKeyword,
    GoogleSqlToken OfKeyword,
    GoogleSqlExpressionNode TimestampExpression) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ForKeyword);
        children.Add(SystemTimeKeyword);
        children.Add(AsKeyword);
        children.Add(OfKeyword);
        children.Add(TimestampExpression);
    }
}

internal sealed record GoogleSqlTableSampleClause(
    GoogleSqlToken TableSampleKeyword,
    GoogleSqlToken SystemKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlExpressionNode Amount,
    GoogleSqlToken PercentKeyword,
    GoogleSqlToken CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(TableSampleKeyword);
        children.Add(SystemKeyword);
        children.Add(OpenParen);
        children.Add(Amount);
        children.Add(PercentKeyword);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlUnnestTableExpression(
    GoogleSqlToken UnnestKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken CloseParen,
    GoogleSqlAliasClause? Alias,
    GoogleSqlWithOffsetClause? WithOffset) : GoogleSqlTableExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(UnnestKeyword);
        children.Add(OpenParen);
        children.Add(Expression);
        children.Add(CloseParen);
        AddChild(children, Alias);
        AddChild(children, WithOffset);
    }
}

internal sealed record GoogleSqlWithOffsetClause(
    GoogleSqlToken WithKeyword,
    GoogleSqlToken OffsetKeyword,
    GoogleSqlAliasClause? Alias) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(WithKeyword);
        children.Add(OffsetKeyword);
        AddChild(children, Alias);
    }
}

internal sealed record GoogleSqlSubqueryTableExpression(
    GoogleSqlToken OpenParen,
    GoogleSqlQueryExpression Query,
    GoogleSqlToken CloseParen,
    GoogleSqlAliasClause? Alias) : GoogleSqlTableExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        children.Add(Query);
        children.Add(CloseParen);
        AddChild(children, Alias);
    }
}

internal sealed record GoogleSqlTableFunctionExpression(
    GoogleSqlNameNode Name,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlArgumentNode> Arguments,
    GoogleSqlToken CloseParen,
    GoogleSqlAliasClause? Alias) : GoogleSqlTableExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Name);
        children.Add(OpenParen);
        AddChildren(children, Arguments);
        children.Add(CloseParen);
        AddChild(children, Alias);
    }
}

internal sealed record GoogleSqlParenthesizedTableExpression(
    GoogleSqlToken OpenParen,
    GoogleSqlTableExpression Inner,
    GoogleSqlToken CloseParen,
    GoogleSqlAliasClause? Alias) : GoogleSqlTableExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        children.Add(Inner);
        children.Add(CloseParen);
        AddChild(children, Alias);
    }
}

/// <summary><c>source PIVOT (aggregate [AS alias], ... FOR input_column IN (pivot_column [AS alias], ...)) [AS alias]</c>.</summary>
internal sealed record GoogleSqlPivotTableExpression(
    GoogleSqlTableExpression Source,
    GoogleSqlToken PivotKeyword,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlPivotItem> Aggregates,
    GoogleSqlToken ForKeyword,
    GoogleSqlExpressionNode InputColumn,
    GoogleSqlToken InKeyword,
    GoogleSqlToken InOpenParen,
    IReadOnlyList<GoogleSqlPivotItem> PivotColumns,
    GoogleSqlToken InCloseParen,
    GoogleSqlToken CloseParen,
    GoogleSqlAliasClause? Alias) : GoogleSqlTableExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Source);
        children.Add(PivotKeyword);
        children.Add(OpenParen);
        AddChildren(children, Aggregates);
        children.Add(ForKeyword);
        children.Add(InputColumn);
        children.Add(InKeyword);
        children.Add(InOpenParen);
        AddChildren(children, PivotColumns);
        children.Add(InCloseParen);
        children.Add(CloseParen);
        AddChild(children, Alias);
    }
}

/// <summary>
/// <c>source MATCH_RECOGNIZE (...) [AS alias]</c>. The body (PARTITION BY, ORDER BY, MEASURES, PATTERN, DEFINE) is kept
/// as balanced tokens: its pattern syntax is not SQL, and its names are pattern variables, not the query's tables.
/// </summary>
internal sealed record GoogleSqlMatchRecognizeTableExpression(
    GoogleSqlTableExpression Source,
    GoogleSqlToken Keyword,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlToken> BodyTokens,
    GoogleSqlToken CloseParen,
    GoogleSqlAliasClause? Alias) : GoogleSqlTableExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Source);
        children.Add(Keyword);
        children.Add(OpenParen);
        AddChildren(children, BodyTokens);
        children.Add(CloseParen);
        AddChild(children, Alias);
    }
}

/// <summary>
/// <c>GRAPH_TABLE (graph MATCH ... COLUMNS (...)) [AS alias]</c>. The body is kept as balanced tokens: its graph pattern
/// syntax is not SQL, and its names are graph elements and pattern variables, not the query's tables.
/// </summary>
internal sealed record GoogleSqlGraphTableExpression(
    GoogleSqlToken Keyword,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlToken> BodyTokens,
    GoogleSqlToken CloseParen,
    GoogleSqlAliasClause? Alias) : GoogleSqlTableExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Keyword);
        children.Add(OpenParen);
        AddChildren(children, BodyTokens);
        children.Add(CloseParen);
        AddChild(children, Alias);
    }
}

internal sealed record GoogleSqlPivotItem(
    GoogleSqlExpressionNode Expression,
    GoogleSqlAliasClause? Alias,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Expression);
        AddChild(children, Alias);
        AddChild(children, TrailingComma);
    }
}

/// <summary>
/// <c>source UNPIVOT [{INCLUDE|EXCLUDE} NULLS] (values FOR name_column IN (columns [AS label], ...)) [AS alias]</c>, where
/// <c>values</c> and each IN entry are one column or a parenthesized column set.
/// </summary>
internal sealed record GoogleSqlUnpivotTableExpression(
    GoogleSqlTableExpression Source,
    GoogleSqlToken UnpivotKeyword,
    GoogleSqlToken? NullsModeKeyword,
    GoogleSqlToken? NullsKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlUnpivotColumnSet ValueColumns,
    GoogleSqlToken ForKeyword,
    GoogleSqlToken NameColumn,
    GoogleSqlToken InKeyword,
    GoogleSqlToken InOpenParen,
    IReadOnlyList<GoogleSqlUnpivotItem> Items,
    GoogleSqlToken InCloseParen,
    GoogleSqlToken CloseParen,
    GoogleSqlAliasClause? Alias) : GoogleSqlTableExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Source);
        children.Add(UnpivotKeyword);
        AddChild(children, NullsModeKeyword);
        AddChild(children, NullsKeyword);
        children.Add(OpenParen);
        children.Add(ValueColumns);
        children.Add(ForKeyword);
        children.Add(NameColumn);
        children.Add(InKeyword);
        children.Add(InOpenParen);
        AddChildren(children, Items);
        children.Add(InCloseParen);
        children.Add(CloseParen);
        AddChild(children, Alias);
    }
}

/// <summary>One column, or <c>(column, ...)</c> when <see cref="OpenParen"/> is set.</summary>
internal sealed record GoogleSqlUnpivotColumnSet(
    GoogleSqlToken? OpenParen,
    IReadOnlyList<GoogleSqlIdentifierItem> Columns,
    GoogleSqlToken? CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, OpenParen);
        AddChildren(children, Columns);
        AddChild(children, CloseParen);
    }
}

/// <summary>An UNPIVOT IN entry with its optional row label (a string or integer literal).</summary>
internal sealed record GoogleSqlUnpivotItem(
    GoogleSqlUnpivotColumnSet Columns,
    GoogleSqlToken? AsKeyword,
    GoogleSqlToken? Label,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Columns);
        AddChild(children, AsKeyword);
        AddChild(children, Label);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlJoinTableExpression(
    GoogleSqlTableExpression Left,
    IReadOnlyList<GoogleSqlToken> JoinModifiers,
    GoogleSqlToken? JoinKeyword,
    GoogleSqlToken? CommaToken,
    GoogleSqlTableExpression Right,
    GoogleSqlJoinCondition? Condition) : GoogleSqlTableExpression
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Left);
        AddChildren(children, JoinModifiers);
        AddChild(children, JoinKeyword);
        AddChild(children, CommaToken);
        children.Add(Right);
        AddChild(children, Condition);
    }
}

internal abstract record GoogleSqlJoinCondition : GoogleSqlNode;

internal sealed record GoogleSqlOnJoinCondition(
    GoogleSqlToken OnKeyword,
    GoogleSqlExpressionNode Predicate) : GoogleSqlJoinCondition
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OnKeyword);
        children.Add(Predicate);
    }
}

internal sealed record GoogleSqlUsingJoinCondition(
    GoogleSqlToken UsingKeyword,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlIdentifierItem> Columns,
    GoogleSqlToken CloseParen) : GoogleSqlJoinCondition
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(UsingKeyword);
        children.Add(OpenParen);
        AddChildren(children, Columns);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlWhereClause(
    GoogleSqlToken WhereKeyword,
    GoogleSqlExpressionNode Predicate) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(WhereKeyword);
        children.Add(Predicate);
    }
}

internal sealed record GoogleSqlGroupByClause(
    GoogleSqlToken GroupKeyword,
    GoogleSqlToken ByKeyword,
    GoogleSqlToken? AllKeyword,
    IReadOnlyList<GoogleSqlGroupByItem> Items) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(GroupKeyword);
        children.Add(ByKeyword);
        AddChild(children, AllKeyword);
        AddChildren(children, Items);
    }
}

internal abstract record GoogleSqlGroupByItem(GoogleSqlToken? TrailingComma) : GoogleSqlNode;

internal sealed record GoogleSqlGroupByExpressionItem(
    GoogleSqlExpressionNode Expression,
    GoogleSqlAliasClause? Alias,
    GoogleSqlToken? DirectionKeyword,
    GoogleSqlToken? NullsKeyword,
    GoogleSqlToken? NullsOrderKeyword,
    GoogleSqlToken? TrailingComma) : GoogleSqlGroupByItem(TrailingComma)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Expression);
        AddChild(children, Alias);
        AddChild(children, DirectionKeyword);
        AddChild(children, NullsKeyword);
        AddChild(children, NullsOrderKeyword);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlRollupGroupByItem(
    GoogleSqlToken RollupOrCubeKeyword,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlExpressionItem> Expressions,
    GoogleSqlToken CloseParen,
    GoogleSqlToken? TrailingComma) : GoogleSqlGroupByItem(TrailingComma)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(RollupOrCubeKeyword);
        children.Add(OpenParen);
        AddChildren(children, Expressions);
        children.Add(CloseParen);
        AddChild(children, TrailingComma);
    }
}

/// <summary>A single set inside <c>GROUP BY GROUPING SETS (...)</c>: either <c>(expr, ...)</c>, <c>()</c>, or a bare expression.</summary>
internal sealed record GoogleSqlGroupingSetElement(
    GoogleSqlToken? OpenParen,
    IReadOnlyList<GoogleSqlExpressionItem> Expressions,
    GoogleSqlToken? CloseParen,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, OpenParen);
        AddChildren(children, Expressions);
        AddChild(children, CloseParen);
        AddChild(children, TrailingComma);
    }
}

/// <summary><c>GROUPING SETS ((a, b), (a), ())</c> item in a <c>GROUP BY</c> clause.</summary>
internal sealed record GoogleSqlGroupingSetsGroupByItem(
    GoogleSqlToken GroupingKeyword,
    GoogleSqlToken SetsKeyword,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlGroupingSetElement> Sets,
    GoogleSqlToken CloseParen,
    GoogleSqlToken? TrailingComma) : GoogleSqlGroupByItem(TrailingComma)
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(GroupingKeyword);
        children.Add(SetsKeyword);
        children.Add(OpenParen);
        AddChildren(children, Sets);
        children.Add(CloseParen);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlHavingClause(
    GoogleSqlToken HavingKeyword,
    GoogleSqlExpressionNode Predicate) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(HavingKeyword);
        children.Add(Predicate);
    }
}

internal sealed record GoogleSqlQualifyClause(
    GoogleSqlToken QualifyKeyword,
    GoogleSqlExpressionNode Predicate) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(QualifyKeyword);
        children.Add(Predicate);
    }
}

internal sealed record GoogleSqlWindowClause(
    GoogleSqlToken WindowKeyword,
    IReadOnlyList<GoogleSqlNamedWindowDefinition> Definitions) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(WindowKeyword);
        AddChildren(children, Definitions);
    }
}

internal sealed record GoogleSqlNamedWindowDefinition(
    GoogleSqlToken Name,
    GoogleSqlToken AsKeyword,
    GoogleSqlWindowSpec Specification,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Name);
        children.Add(AsKeyword);
        children.Add(Specification);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlWindowPartitionByClause(
    GoogleSqlToken PartitionKeyword,
    GoogleSqlToken ByKeyword,
    IReadOnlyList<GoogleSqlExpressionItem> Expressions) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(PartitionKeyword);
        children.Add(ByKeyword);
        AddChildren(children, Expressions);
    }
}

internal sealed record GoogleSqlWindowSpec(
    GoogleSqlToken OpenParen,
    GoogleSqlToken? BaseWindowName,
    GoogleSqlWindowPartitionByClause? PartitionBy,
    GoogleSqlOrderByClause? OrderBy,
    GoogleSqlWindowFrameClause? Frame,
    GoogleSqlToken CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        AddChild(children, BaseWindowName);
        AddChild(children, PartitionBy);
        AddChild(children, OrderBy);
        AddChild(children, Frame);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlWindowFrameClause(
    GoogleSqlToken UnitKeyword,
    GoogleSqlToken? BetweenKeyword,
    GoogleSqlWindowFrameBound StartBound,
    GoogleSqlToken? AndKeyword,
    GoogleSqlWindowFrameBound? EndBound) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(UnitKeyword);
        AddChild(children, BetweenKeyword);
        children.Add(StartBound);
        AddChild(children, AndKeyword);
        AddChild(children, EndBound);
    }
}

internal sealed record GoogleSqlWindowFrameBound(
    GoogleSqlExpressionNode? OffsetExpression,
    IReadOnlyList<GoogleSqlToken> Keywords) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, OffsetExpression);
        AddChildren(children, Keywords);
    }
}

internal sealed record GoogleSqlOverClause(
    GoogleSqlToken OverKeyword,
    GoogleSqlToken? WindowName,
    GoogleSqlWindowSpec? Specification) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OverKeyword);
        AddChild(children, WindowName);
        AddChild(children, Specification);
    }
}

internal sealed record GoogleSqlOrderByClause(
    GoogleSqlToken OrderKeyword,
    GoogleSqlToken ByKeyword,
    IReadOnlyList<GoogleSqlOrderByItem> Items) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OrderKeyword);
        children.Add(ByKeyword);
        AddChildren(children, Items);
    }
}

internal sealed record GoogleSqlOrderByItem(
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken? DirectionKeyword,
    GoogleSqlToken? NullsKeyword,
    GoogleSqlToken? NullsOrderKeyword,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Expression);
        AddChild(children, DirectionKeyword);
        AddChild(children, NullsKeyword);
        AddChild(children, NullsOrderKeyword);
        AddChild(children, TrailingComma);
    }
}

internal sealed record GoogleSqlLimitClause(
    GoogleSqlToken LimitKeyword,
    GoogleSqlExpressionNode Count,
    GoogleSqlToken? OffsetKeyword,
    GoogleSqlExpressionNode? Offset) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(LimitKeyword);
        children.Add(Count);
        AddChild(children, OffsetKeyword);
        AddChild(children, Offset);
    }
}

// ============================================================================
// Type Specifications
// ============================================================================

internal abstract record GoogleSqlTypeNode : GoogleSqlNode;

internal sealed record GoogleSqlSimpleTypeNode(
    GoogleSqlToken TypeName,
    GoogleSqlTypeParameterList? Parameters,
    GoogleSqlCollateClause? Collate) : GoogleSqlTypeNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(TypeName);
        AddChild(children, Parameters);
        AddChild(children, Collate);
    }
}

internal sealed record GoogleSqlTypeParameterList(
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlExpressionItem> Arguments,
    GoogleSqlToken CloseParen) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        AddChildren(children, Arguments);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlCollateClause(
    GoogleSqlToken CollateKeyword,
    GoogleSqlToken CollationLiteral,
    IReadOnlyList<GoogleSqlToken>? AdditionalCollationTokens = null) : GoogleSqlNode
{
    public GoogleSqlTokenSequenceView CollationTokens => new(CollationLiteral, AdditionalCollationTokens);

    internal override void CollectChildren(List<object> children)
    {
        children.Add(CollateKeyword);
        children.Add(CollationLiteral);
        AddChildren(children, AdditionalCollationTokens);
    }
}

internal sealed record GoogleSqlArrayTypeNode(
    GoogleSqlToken ArrayKeyword,
    GoogleSqlToken LessThan,
    GoogleSqlTypeNode ElementType,
    GoogleSqlToken GreaterThan) : GoogleSqlTypeNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ArrayKeyword);
        children.Add(LessThan);
        children.Add(ElementType);
        children.Add(GreaterThan);
    }
}

internal sealed record GoogleSqlRangeTypeNode(
    GoogleSqlToken RangeKeyword,
    GoogleSqlToken LessThan,
    GoogleSqlTypeNode ElementType,
    GoogleSqlToken GreaterThan) : GoogleSqlTypeNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(RangeKeyword);
        children.Add(LessThan);
        children.Add(ElementType);
        children.Add(GreaterThan);
    }
}

internal sealed record GoogleSqlStructTypeNode(
    GoogleSqlToken StructKeyword,
    GoogleSqlToken LessThan,
    IReadOnlyList<GoogleSqlStructFieldType> Fields,
    GoogleSqlToken GreaterThan) : GoogleSqlTypeNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(StructKeyword);
        children.Add(LessThan);
        AddChildren(children, Fields);
        children.Add(GreaterThan);
    }
}

internal sealed record GoogleSqlStructFieldType(
    GoogleSqlToken? FieldName,
    GoogleSqlTypeNode FieldType,
    IReadOnlyList<GoogleSqlNode> ConstraintsAndOptions,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, FieldName);
        children.Add(FieldType);
        AddChildren(children, ConstraintsAndOptions);
        AddChild(children, TrailingComma);
    }
}

// ============================================================================
// Expressions
// ============================================================================

internal abstract record GoogleSqlExpressionNode : GoogleSqlNode;

/// <summary>A table-valued function's <c>MODEL name</c> or <c>TABLE name</c> argument (<c>ML.PREDICT(MODEL ds.m, TABLE ds.t)</c>).</summary>
internal sealed record GoogleSqlDescriptorArgumentExpression(
    GoogleSqlToken Keyword,
    GoogleSqlNameNode Name) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Keyword);
        children.Add(Name);
    }
}

internal sealed record GoogleSqlLiteralExpression(
    GoogleSqlToken Token,
    IReadOnlyList<GoogleSqlToken>? AdditionalTokens = null) : GoogleSqlExpressionNode
{
    public GoogleSqlTokenSequenceView Tokens => new(Token, AdditionalTokens);

    internal override void CollectChildren(List<object> children)
    {
        children.Add(Token);
        AddChildren(children, AdditionalTokens);
    }
}

internal sealed record GoogleSqlTypedLiteralExpression(
    GoogleSqlTypeNode Type,
    GoogleSqlToken LiteralToken,
    IReadOnlyList<GoogleSqlToken>? AdditionalLiteralTokens = null) : GoogleSqlExpressionNode
{
    public GoogleSqlTokenSequenceView LiteralTokens => new(LiteralToken, AdditionalLiteralTokens);

    internal override void CollectChildren(List<object> children)
    {
        children.Add(Type);
        children.Add(LiteralToken);
        AddChildren(children, AdditionalLiteralTokens);
    }
}

internal sealed record GoogleSqlIntervalExpression(
    GoogleSqlToken IntervalKeyword,
    GoogleSqlExpressionNode Value,
    GoogleSqlToken DatePart,
    GoogleSqlToken? ToKeyword,
    GoogleSqlToken? EndDatePart) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(IntervalKeyword);
        children.Add(Value);
        children.Add(DatePart);
        AddChild(children, ToKeyword);
        AddChild(children, EndDatePart);
    }
}

internal sealed record GoogleSqlIdentifierExpression(GoogleSqlToken Identifier) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children) => children.Add(Identifier);
}

internal sealed record GoogleSqlStarExpression(GoogleSqlToken StarToken) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children) => children.Add(StarToken);
}

internal sealed record GoogleSqlMemberAccessExpression(
    GoogleSqlExpressionNode Target,
    GoogleSqlToken DotToken,
    GoogleSqlToken Member) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Target);
        children.Add(DotToken);
        children.Add(Member);
    }
}

internal sealed record GoogleSqlSubscriptExpression(
    GoogleSqlExpressionNode Target,
    GoogleSqlToken OpenBracket,
    GoogleSqlExpressionNode Index,
    GoogleSqlToken CloseBracket) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Target);
        children.Add(OpenBracket);
        children.Add(Index);
        children.Add(CloseBracket);
    }
}

internal sealed record GoogleSqlUnaryExpression(
    GoogleSqlToken Operator,
    GoogleSqlExpressionNode Operand) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Operator);
        children.Add(Operand);
    }
}

internal sealed record GoogleSqlBinaryExpression(
    GoogleSqlExpressionNode Left,
    IReadOnlyList<GoogleSqlToken> Operators,
    GoogleSqlExpressionNode Right) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Left);
        AddChildren(children, Operators);
        children.Add(Right);
    }
}

internal sealed record GoogleSqlIsExpression(
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken IsKeyword,
    GoogleSqlToken? NotKeyword,
    GoogleSqlToken TargetKeyword) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Expression);
        children.Add(IsKeyword);
        AddChild(children, NotKeyword);
        children.Add(TargetKeyword);
    }
}

internal sealed record GoogleSqlBetweenExpression(
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken? NotKeyword,
    GoogleSqlToken BetweenKeyword,
    GoogleSqlExpressionNode Lower,
    GoogleSqlToken AndKeyword,
    GoogleSqlExpressionNode Upper) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Expression);
        AddChild(children, NotKeyword);
        children.Add(BetweenKeyword);
        children.Add(Lower);
        children.Add(AndKeyword);
        children.Add(Upper);
    }
}

internal sealed record GoogleSqlInExpression(
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken? NotKeyword,
    GoogleSqlToken InKeyword,
    GoogleSqlInTarget Target) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Expression);
        AddChild(children, NotKeyword);
        children.Add(InKeyword);
        children.Add(Target);
    }
}

internal abstract record GoogleSqlInTarget : GoogleSqlNode;

internal sealed record GoogleSqlInListTarget(
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlExpressionItem> Items,
    GoogleSqlToken CloseParen) : GoogleSqlInTarget
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        AddChildren(children, Items);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlInSubqueryTarget(
    GoogleSqlToken OpenParen,
    GoogleSqlQueryExpression Query,
    GoogleSqlToken CloseParen) : GoogleSqlInTarget
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        children.Add(Query);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlInUnnestTarget(
    GoogleSqlToken UnnestKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken CloseParen) : GoogleSqlInTarget
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(UnnestKeyword);
        children.Add(OpenParen);
        children.Add(Expression);
        children.Add(CloseParen);
    }
}

/// <summary><c>UNNEST(expr)</c> used as a quantifier target (e.g. <c>LIKE ANY UNNEST(...)</c>).</summary>
internal sealed record GoogleSqlUnnestExpression(
    GoogleSqlToken UnnestKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken CloseParen) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(UnnestKeyword);
        children.Add(OpenParen);
        children.Add(Expression);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlCaseExpression(
    GoogleSqlToken CaseKeyword,
    GoogleSqlExpressionNode? InputExpression,
    IReadOnlyList<GoogleSqlWhenExpressionClause> WhenClauses,
    GoogleSqlElseExpressionClause? ElseClause,
    GoogleSqlToken EndKeyword) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(CaseKeyword);
        AddChild(children, InputExpression);
        AddChildren(children, WhenClauses);
        AddChild(children, ElseClause);
        children.Add(EndKeyword);
    }
}

internal sealed record GoogleSqlWhenExpressionClause(
    GoogleSqlToken WhenKeyword,
    GoogleSqlExpressionNode Condition,
    GoogleSqlToken ThenKeyword,
    GoogleSqlExpressionNode Result) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(WhenKeyword);
        children.Add(Condition);
        children.Add(ThenKeyword);
        children.Add(Result);
    }
}

internal sealed record GoogleSqlElseExpressionClause(
    GoogleSqlToken ElseKeyword,
    GoogleSqlExpressionNode Result) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ElseKeyword);
        children.Add(Result);
    }
}

internal sealed record GoogleSqlCastExpression(
    GoogleSqlToken CastKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlExpressionNode Expression,
    GoogleSqlToken AsKeyword,
    GoogleSqlTypeNode TargetType,
    GoogleSqlCastFormatClause? FormatClause,
    GoogleSqlToken CloseParen) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(CastKeyword);
        children.Add(OpenParen);
        children.Add(Expression);
        children.Add(AsKeyword);
        children.Add(TargetType);
        AddChild(children, FormatClause);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlCastFormatClause(
    GoogleSqlToken FormatKeyword,
    GoogleSqlExpressionNode FormatExpression,
    GoogleSqlAtTimeZoneClause? AtTimeZone) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(FormatKeyword);
        children.Add(FormatExpression);
        AddChild(children, AtTimeZone);
    }
}

internal sealed record GoogleSqlAtTimeZoneClause(
    GoogleSqlToken AtKeyword,
    GoogleSqlToken TimeKeyword,
    GoogleSqlToken ZoneKeyword,
    GoogleSqlExpressionNode TimeZoneExpression) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(AtKeyword);
        children.Add(TimeKeyword);
        children.Add(ZoneKeyword);
        children.Add(TimeZoneExpression);
    }
}

internal sealed record GoogleSqlExtractExpression(
    GoogleSqlToken ExtractKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlToken DatePart,
    GoogleSqlToken? OpenPartParen,
    GoogleSqlToken? PartArgument,
    GoogleSqlToken? ClosePartParen,
    GoogleSqlToken FromKeyword,
    GoogleSqlExpressionNode Expression,
    GoogleSqlAtTimeZoneClause? AtTimeZone,
    GoogleSqlToken CloseParen) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ExtractKeyword);
        children.Add(OpenParen);
        children.Add(DatePart);
        AddChild(children, OpenPartParen);
        AddChild(children, PartArgument);
        AddChild(children, ClosePartParen);
        children.Add(FromKeyword);
        children.Add(Expression);
        AddChild(children, AtTimeZone);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlSubstringExpression(
    GoogleSqlToken SubstringKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlExpressionNode Source,
    GoogleSqlToken FromKeyword,
    GoogleSqlExpressionNode StartExpression,
    GoogleSqlToken? ForKeyword,
    GoogleSqlExpressionNode? LengthExpression,
    GoogleSqlToken CloseParen) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(SubstringKeyword);
        children.Add(OpenParen);
        children.Add(Source);
        children.Add(FromKeyword);
        children.Add(StartExpression);
        AddChild(children, ForKeyword);
        AddChild(children, LengthExpression);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlExistsExpression(
    GoogleSqlToken ExistsKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlQueryExpression Query,
    GoogleSqlToken CloseParen) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ExistsKeyword);
        children.Add(OpenParen);
        children.Add(Query);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlArgumentNode(
    GoogleSqlToken? Name,
    GoogleSqlToken? ArrowToken,
    GoogleSqlExpressionNode Expression,
    GoogleSqlAliasClause? Alias,
    GoogleSqlToken? TrailingComma) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, Name);
        AddChild(children, ArrowToken);
        children.Add(Expression);
        AddChild(children, Alias);
        AddChild(children, TrailingComma);
    }
}

/// <summary>Aggregate <c>HAVING MAX|MIN expr</c> modifier inside a function call such as <c>ANY_VALUE(x HAVING MAX y)</c>.</summary>
internal sealed record GoogleSqlHavingExtremeClause(
    GoogleSqlToken HavingKeyword,
    GoogleSqlToken ExtremeKeyword,
    GoogleSqlExpressionNode Expression) : GoogleSqlNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(HavingKeyword);
        children.Add(ExtremeKeyword);
        children.Add(Expression);
    }
}

internal sealed record GoogleSqlFunctionCallExpression(
    GoogleSqlNameNode Name,
    GoogleSqlToken OpenParen,
    GoogleSqlToken? DistinctKeyword,
    IReadOnlyList<GoogleSqlArgumentNode> Arguments,
    GoogleSqlToken? NullsHandlingKeyword,
    GoogleSqlToken? NullsKeyword,
    GoogleSqlHavingExtremeClause? HavingExtreme,
    GoogleSqlOrderByClause? InCallOrderBy,
    GoogleSqlLimitClause? InCallLimit,
    GoogleSqlToken CloseParen,
    GoogleSqlOverClause? OverClause) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Name);
        children.Add(OpenParen);
        AddChild(children, DistinctKeyword);
        AddChildren(children, Arguments);
        AddChild(children, NullsHandlingKeyword);
        AddChild(children, NullsKeyword);
        AddChild(children, HavingExtreme);
        AddChild(children, InCallOrderBy);
        AddChild(children, InCallLimit);
        children.Add(CloseParen);
        AddChild(children, OverClause);
    }
}

internal sealed record GoogleSqlStructConstructorExpression(
    GoogleSqlToken? StructKeyword,
    GoogleSqlStructTypeNode? ExplicitType,
    GoogleSqlToken OpenParen,
    IReadOnlyList<GoogleSqlArgumentNode> Fields,
    GoogleSqlToken CloseParen) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, StructKeyword);
        AddChild(children, ExplicitType);
        children.Add(OpenParen);
        AddChildren(children, Fields);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlArrayConstructorExpression(
    GoogleSqlToken? ArrayKeyword,
    GoogleSqlArrayTypeNode? ExplicitType,
    GoogleSqlToken OpenBracket,
    IReadOnlyList<GoogleSqlExpressionItem> Elements,
    GoogleSqlToken CloseBracket) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        AddChild(children, ArrayKeyword);
        AddChild(children, ExplicitType);
        children.Add(OpenBracket);
        AddChildren(children, Elements);
        children.Add(CloseBracket);
    }
}

internal sealed record GoogleSqlArraySubqueryExpression(
    GoogleSqlToken ArrayKeyword,
    GoogleSqlToken OpenParen,
    GoogleSqlQueryExpression Query,
    GoogleSqlToken CloseParen) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(ArrayKeyword);
        children.Add(OpenParen);
        children.Add(Query);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlParenthesizedExpression(
    GoogleSqlToken OpenParen,
    GoogleSqlExpressionNode Inner,
    GoogleSqlToken CloseParen) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        children.Add(Inner);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlSubqueryExpression(
    GoogleSqlToken OpenParen,
    GoogleSqlQueryExpression Query,
    GoogleSqlToken CloseParen) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(OpenParen);
        children.Add(Query);
        children.Add(CloseParen);
    }
}

internal sealed record GoogleSqlCollateExpression(
    GoogleSqlExpressionNode Expression,
    GoogleSqlCollateClause Collate) : GoogleSqlExpressionNode
{
    internal override void CollectChildren(List<object> children)
    {
        children.Add(Expression);
        children.Add(Collate);
    }
}
