using Microsoft.SqlServer.TransactSql.ScriptDom;

/// <summary>What the text of T-SQL says. Why: the reason to mark it, or null if every statement in it is plain. Tables: every table it names,
/// with those that may only be a short name inside the SQL. Writes and OnlyAdds are about its own statements.</summary>
sealed record PlainSql(string? Why, IReadOnlyList<(string Name, bool MayBeAlias)> Tables, bool Writes, bool OnlyAdds)
{
    /// <summary>It lists what is plain and not what is dangerous, so anything that nobody thought of is marked too.</summary>
    public static PlainSql Read(string sql)
    {
        var tree = new TSql180Parser(initialQuotedIdentifiers: true).Parse(new StringReader(sql), out var errors);
        if (errors.Count > 0 || tree is null) return new PlainSql("it cannot be read", [], true, false);
        var visitor = new Visitor();
        tree.Accept(visitor);
        var tables = visitor.Tables.Select(table => (Quoted(table), table.Identifiers.Count == 1 && visitor.Aliases.Contains(table.BaseIdentifier.Value))).Distinct();
        return new PlainSql(visitor.Why, [.. tables], visitor.Adds || visitor.Changes, !visitor.Changes);
    }

    private static string Quoted(SchemaObjectName name) => string.Join('.', name.Identifiers.Select(part => part.Value == "" ? "" : $"[{part.Value.Replace("]", "]]")}]"));

    private sealed class Visitor : TSqlFragmentVisitor
    {
        public string? Why { get; private set; }
        public List<SchemaObjectName> Tables { get; } = [];
        public HashSet<string> Aliases { get; } = new(StringComparer.OrdinalIgnoreCase);
        public bool Adds { get; private set; }
        public bool Changes { get; private set; }

        private void Mark(TSqlFragment node) => Why ??= $"{node.GetType().Name} is not plain";

        public override void Visit(TSqlStatement node)
        {
            bool plain = node switch
            {
                SelectStatement or InsertStatement or UpdateStatement or DeleteStatement or MergeStatement => true,
                DeclareVariableStatement or DeclareTableVariableStatement or SetVariableStatement => true,
                IfStatement or WhileStatement or BreakStatement or ContinueStatement or ReturnStatement or TryCatchStatement => true,
                // BEGIN ATOMIC is a class below this one.
                BeginEndBlockStatement => node.GetType() == typeof(BeginEndBlockStatement),
                ThrowStatement or RaiseErrorStatement or PrintStatement => true,
                PredicateSetStatement set => set.Options == SetOptions.NoCount,
                WaitForStatement wait => wait.WaitForOption is WaitForOption.Delay or WaitForOption.Time && wait.Statement is null,
                _ => false
            };
            if (!plain) Mark(node);
            Adds |= node is InsertStatement;
            Changes |= node is UpdateStatement or DeleteStatement or MergeStatement;
        }

        /// <summary>What a plain statement reads from or writes to. A file, another server and a statement inside a statement are not here.</summary>
        public override void Visit(TableReference node)
        {
            bool plain = node is NamedTableReference or VariableTableReference or QueryDerivedTable or InlineDerivedTable or JoinTableReference or JoinParenthesisTableReference
                or SchemaObjectFunctionTableReference or GlobalFunctionTableReference or BuiltInFunctionTableReference or VariableMethodCallTableReference
                or PivotedTableReference or UnpivotedTableReference or OpenJsonTableReference;
            if (!plain) Mark(node);
            if (node is TableReferenceWithAlias { Alias.Value: { } alias }) Aliases.Add(alias);
            if (node is NamedTableReference named && !named.SchemaObject.BaseIdentifier.Value.StartsWith('#')) Tables.Add(named.SchemaObject);
        }

        public override void Visit(CommonTableExpression node) => Aliases.Add(node.ExpressionName.Value);

        public override void Visit(InsertSource node)
        {
            if (node is not (ValuesInsertSource or SelectInsertSource)) Mark(node);
        }

        public override void Visit(SchemaObjectName node)
        {
            if (node.ServerIdentifier is not null) Why ??= "it names another server";
        }
    }
}
