using System.Text;
using System.Text.RegularExpressions;

namespace Varia.Proof.Rows;

/// <summary>A column that a Derive adds, and the C# that works it out for each row, such as <c>row.Quantity * row.UnitPrice</c>.</summary>
public sealed record AddedBy(string Name, ColumnType Type, string Expression);

/// <summary>
/// A Derive step as a graph would hold it. <see cref="Source"/> makes the C# file that is compiled once. Nothing about extra
/// columns can go into that file, because a Derive has no place for them.
/// </summary>
/// <param name="Before">C# statements that run for each row before the expressions, or nothing.</param>
public sealed record DeriveStep(string Name, IReadOnlyList<UsedColumn> Uses, IReadOnlyList<AddedBy> Adds, string Before = "")
{
    /// <summary>The C# of the step. Compile errors name the place inside the expression, not in this file.</summary>
    public string Source()
    {
        string[] names = [Name, .. Uses.Select(column => column.Name), .. Adds.Select(column => column.Name)];
        if (names.FirstOrDefault(name => !IsIdentifier(name)) is { } odd) throw new ArgumentException($"{odd} cannot be a name in C#.");
        // These are names of the made row itself. Other letters, such as extra, are no clash in C#.
        if (Uses.FirstOrDefault(column => Regex.IsMatch(column.Name, "^(Extra|Row_|rows_|row_|used[0-9]+_)$")) is { } own) throw new ArgumentException($"A used column cannot be named {own.Name}.");
        if (names.Skip(1).GroupBy(name => name, StringComparer.OrdinalIgnoreCase).FirstOrDefault(group => group.Count() > 1) is { } twice) throw new ArgumentException($"{twice.Key} is used or added twice.");

        var text = new StringBuilder();
        text.AppendLine("#nullable enable");
        text.AppendLine("using System;").AppendLine("using System.Collections.Generic;").AppendLine("using System.Linq;").AppendLine("using Varia.Proof.Rows;").AppendLine();
        text.AppendLine($"public sealed class @{Name} : IRowStep").AppendLine("{");
        text.AppendLine($"    public IReadOnlyList<UsedColumn> Uses {{ get; }} = [{string.Join(", ", Uses.Select(column => $"new(\"{column.Name}\", {Code(column.Type)}, {(column.Nullable ? "true" : "false")})"))}];");
        text.AppendLine($"    public IReadOnlyList<ColumnInfo> Adds {{ get; }} = [{string.Join(", ", Adds.Select(column => $"new(\"{column.Name}\", {Code(column.Type)})"))}];").AppendLine();

        text.AppendLine("    public readonly struct Row_").AppendLine("    {");
        text.AppendLine("        private readonly StepBatch rows_;").AppendLine("        private readonly int row_;");
        for (int place = 0; place < Uses.Count; place++) text.AppendLine($"        private readonly Column<{Net(Uses[place].Type)}> used{place}_;");
        text.AppendLine($"        internal Row_(StepBatch rows, int row{string.Concat(Uses.Select((column, place) => $", Column<{Net(column.Type)}> used{place}"))})").AppendLine("        {");
        text.AppendLine("            rows_ = rows; row_ = row;");
        for (int place = 0; place < Uses.Count; place++) text.AppendLine($"            used{place}_ = used{place};");
        text.AppendLine("        }");
        text.AppendLine("        public ExtraColumns Extra => rows_.Extra(row_);");
        for (int place = 0; place < Uses.Count; place++)
        {
            UsedColumn column = Uses[place];
            string empty = column.Nullable ? "null" : $"throw new InvalidOperationException(\"{column.Name} is empty.\")";
            text.AppendLine($"        public {Net(column.Type)}{(column.Nullable ? "?" : "")} @{column.Name} => used{place}_.IsNull(row_) ? {empty} : used{place}_.Values[row_];");
        }
        text.AppendLine("    }").AppendLine();

        text.AppendLine("    public void Run(StepBatch rows_)").AppendLine("    {");
        for (int place = 0; place < Uses.Count; place++) text.AppendLine($"        var used{place}_ = rows_.Used<{Net(Uses[place].Type)}>({place});");
        for (int place = 0; place < Adds.Count; place++) text.AppendLine($"        var added{place}_ = rows_.Added<{Net(Adds[place].Type)}>({place});");
        text.AppendLine("        int row_ = 0;").AppendLine("        try").AppendLine("        {").AppendLine("            for (; row_ < rows_.Count; row_++)").AppendLine("            {");
        text.AppendLine($"                var row = new Row_(rows_, row_{string.Concat(Uses.Select((_, place) => $", used{place}_"))});");
        if (Before.Length > 0) text.AppendLine($"#line 1 \"{Name}\"").AppendLine(Before).AppendLine("#line default");
        for (int place = 0; place < Adds.Count; place++)
        {
            // Whole numbers that grow too large are an error and do not wrap round, as the design suggests.
            text.AppendLine($"                {Net(Adds[place].Type)}? value{place}_ = checked(");
            text.AppendLine($"#line 1 \"{Name}.{Adds[place].Name}\"").AppendLine(Adds[place].Expression).AppendLine("#line default").AppendLine("                );");
            text.AppendLine($"                if (value{place}_ is {{ }} given{place}_) added{place}_.Set(row_, given{place}_); else added{place}_.SetNull(row_);");
        }
        text.AppendLine("            }").AppendLine("        }");
        text.AppendLine("        catch (Exception error) when (error is not BadRowException) { throw new BadRowException(row_, error.Message, error); }");
        text.AppendLine("    }").AppendLine("}");
        return text.ToString().ReplaceLineEndings("\n");
    }

    private static bool IsIdentifier(string name) => name.Length > 0 && (char.IsAsciiLetter(name[0]) || name[0] == '_') && name.All(letter => char.IsAsciiLetterOrDigit(letter) || letter == '_');

    private static string Net(ColumnType type) => type.Kind == ColumnKind.Binary ? "ReadOnlyMemory<byte>" : type.NetType.Name;

    private static string Code(ColumnType type) => type.Kind switch
    {
        ColumnKind.Bit or ColumnKind.BigInt => $"ColumnType.{type.Kind}",
        ColumnKind.Decimal => $"ColumnType.Decimal({type.Precision}, {type.Scale})",
        ColumnKind.DateTime2 or ColumnKind.DateTimeOffset => $"ColumnType.{type.Kind}({type.Scale})",
        _ => $"ColumnType.{type.Kind}({(type.Length is { } length ? length : "null")})"
    };
}
