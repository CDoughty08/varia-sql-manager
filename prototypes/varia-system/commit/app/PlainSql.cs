using Microsoft.SqlServer.TransactSql.ScriptDom;

/// <summary>What the text of T-SQL says. Why: the reason to mark it, or null if every statement in it is plain. Tables: every table it names.
/// Writes and OnlyAdds are about its own statements. CannotTell: it writes somewhere that a look at its tables does not find. Hides: it calls a
/// procedure or has TRY ... CATCH, so its error does not say what it did before.</summary>
sealed record PlainSql(string? Why, IReadOnlyList<string> Tables, bool Writes, bool OnlyAdds, string? CannotTell = null, bool Hides = false)
{
    /// <summary>It lists what is plain and not what is dangerous, so anything that nobody thought of is marked too.</summary>
    public static PlainSql Read(string sql)
    {
        var tree = new TSql180Parser(initialQuotedIdentifiers: true).Parse(new StringReader(sql), out var errors);
        if (errors.Count > 0 || tree is null) return new PlainSql("it cannot be read", [], true, false);
        var visitor = new Visitor();
        tree.Accept(visitor);
        return new PlainSql(visitor.Why, [.. visitor.Tables.Select(Quoted).Distinct()], visitor.Adds || visitor.Changes, !visitor.Changes, visitor.CannotTell, visitor.Hides);
    }

    private static string Quoted(SchemaObjectName name) => string.Join('.', name.Identifiers.Select(part => part.Value == "" ? "" : $"[{part.Value.Replace("]", "]]")}]"));

    private sealed class Visitor : TSqlFragmentVisitor
    {
        public string? Why { get; private set; }
        public List<SchemaObjectName> Tables { get; } = [];
        // Names that the statement itself gave to something. The table behind it is in the list on its own.
        private readonly HashSet<TSqlFragment> _shortNames = [];
        public bool Adds { get; private set; }
        public bool Changes { get; private set; }
        public string? CannotTell { get; private set; }
        public bool Hides { get; private set; }

        private void Mark(TSqlFragment node) => Why ??= $"{node.GetType().Name} is not plain";

        public override void Visit(TSqlStatement node)
        {
            bool plain = node switch
            {
                SelectStatement or InsertStatement or UpdateStatement or DeleteStatement or MergeStatement => true,
                DeclareVariableStatement or DeclareTableVariableStatement or SetVariableStatement => true,
                // TRY ... CATCH is not here. A trigger can roll back, and SQL that catches its error goes on without a transaction.
                IfStatement or WhileStatement or BreakStatement or ContinueStatement or ReturnStatement => true,
                // BEGIN ATOMIC is a class below this one.
                BeginEndBlockStatement => node.GetType() == typeof(BeginEndBlockStatement),
                ThrowStatement or PrintStatement => true,
                // A message in the log of the server can start a job, whatever becomes of the transaction. One with a number may be set to go there.
                RaiseErrorStatement raise => !raise.RaiseErrorOptions.HasFlag(RaiseErrorOptions.Log) && raise.FirstParameter is StringLiteral,
                PredicateSetStatement set => set.Options == SetOptions.NoCount,
                WaitForStatement wait => wait.WaitForOption is WaitForOption.Delay or WaitForOption.Time && wait.Statement is null,
                _ => false
            };
            if (!plain) Mark(node);
            Adds |= node is InsertStatement;
            Changes |= node is UpdateStatement or DeleteStatement or MergeStatement;
            Hides |= node is ExecuteStatement or TryCatchStatement;
            // A trigger of the database can answer a new table, and few logins may see those.
            if (node is SelectStatement { Into: { } made } && !made.BaseIdentifier.Value.StartsWith('#')) (Adds, CannotTell) = (true, "SELECT ... INTO makes a table");
        }

        public override void Visit(DataModificationSpecification node)
        {
            WritesTo(node.Target);
            // The target can be a name from the FROM, and that one can be a function.
            if (node is UpdateDeleteSpecificationBase { FromClause: { } from }) WritesTo(from);
        }

        /// <summary>Writing through an inline table function changes the table behind it, and the text does not say which one.</summary>
        private void WritesTo(TSqlFragment part)
        {
            if (Found<SchemaObjectFunctionTableReference>.In(part).Count > 0) CannotTell ??= "it may write through a function";
        }

        /// <summary>What a plain statement reads from or writes to. A file, another server and a statement inside a statement are not here.</summary>
        public override void Visit(TableReference node)
        {
            bool plain = node is NamedTableReference or VariableTableReference or QueryDerivedTable or InlineDerivedTable or JoinTableReference or JoinParenthesisTableReference
                or SchemaObjectFunctionTableReference or GlobalFunctionTableReference or BuiltInFunctionTableReference or VariableMethodCallTableReference
                or PivotedTableReference or UnpivotedTableReference or OpenJsonTableReference;
            if (!plain) Mark(node);
            if (node is NamedTableReference named && !_shortNames.Contains(named) && !named.SchemaObject.BaseIdentifier.Value.StartsWith('#')) Tables.Add(named.SchemaObject);
        }

        /// <summary>Only a kind of value that is listed is plain. AI_GENERATE_EMBEDDINGS, for example, calls the address of its model.</summary>
        public override void Visit(ScalarExpression node)
        {
            bool plain = node is Literal or VariableReference or GlobalVariableExpression or ColumnReferenceExpression or ParenthesisExpression or UnaryExpression or BinaryExpression
                or CaseExpression or IIfCall or NullIfExpression or CoalesceExpression or CastCall or TryCastCall or ConvertCall or TryConvertCall or ParseCall or TryParseCall or AtTimeZoneCall
                or FunctionCall or LeftFunctionCall or RightFunctionCall or ParameterlessCall or PartitionFunctionCall or IdentityFunctionCall or JsonKeyValue or NextValueForExpression or ScalarSubquery;
            if (!plain) Mark(node);
        }

        /// <summary>Only the target of an UPDATE or DELETE can be a name from its own FROM. That of an INSERT or MERGE is a table with that name.</summary>
        public override void Visit(UpdateDeleteSpecificationBase node)
        {
            if (Single(node.Target) is { } name && node.FromClause?.TableReferences.Any(one => Gives(one, name)) == true) _shortNames.Add(node.Target);
        }

        /// <summary>The name of a WITH counts after it, and in the ones that follow. The case has to be the same, because a database may care.</summary>
        public override void Visit(StatementWithCtesAndXmlNamespaces node)
        {
            var with = node.WithCtesAndXmlNamespaces?.CommonTableExpressions;
            if (with is not { Count: > 0 }) return;
            var names = new HashSet<string>();
            var inside = new HashSet<TSqlFragment>();
            if (node is DataModificationStatement) foreach (var one in with) WritesTo(one);
            foreach (var one in with)
            {
                names.Add(one.ExpressionName.Value);
                foreach (var table in Found<NamedTableReference>.In(one)) if (inside.Add(table) && names.Contains(Single(table)!)) _shortNames.Add(table);
            }
            foreach (var table in Found<NamedTableReference>.In(node)) if (!inside.Contains(table) && names.Contains(Single(table)!)) _shortNames.Add(table);
        }

        private static string? Single(TableReference table) => table is NamedTableReference { SchemaObject: { Identifiers.Count: 1 } name } ? name.BaseIdentifier.Value : null;

        private static bool Gives(TableReference table, string name) => table switch
        {
            JoinTableReference join => Gives(join.FirstTableReference, name) || Gives(join.SecondTableReference, name),
            JoinParenthesisTableReference join => Gives(join.Join, name),
            TableReferenceWithAlias one => one.Alias?.Value == name,
            _ => false
        };

        public override void Visit(InsertSource node)
        {
            if (node is not (ValuesInsertSource or SelectInsertSource)) Mark(node);
            Hides |= node is ExecuteInsertSource;
        }

        public override void Visit(SchemaObjectName node)
        {
            if (node.ServerIdentifier is not null) Why ??= "it names another server";
        }
    }

    /// <summary>Every source of rows of one kind that a part of a statement names.</summary>
    private sealed class Found<T> : TSqlFragmentVisitor where T : TableReference
    {
        private readonly List<T> _found = [];
        public override void Visit(TableReference node) { if (node is T one) _found.Add(one); }
        public static List<T> In(TSqlFragment part) { var one = new Found<T>(); part.Accept(one); return one._found; }
    }
}
