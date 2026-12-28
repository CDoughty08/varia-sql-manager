namespace Varia.Backend;

/// <summary>The comment Varia's background reads start with (Activity Monitor and the other live probes, Object Explorer, the
/// search index, Query Store, SSIS). The server's query statistics do not say which program ran a statement, so Recent
/// Expensive Queries tells Varia's own by it. It is constant, so it adds no plan of its own; what the user asks to run (query
/// tabs, object actions) never carries it.</summary>
internal static class OwnSql
{
    public const string Marker = "/* Varia SQL Manager */ ";
    /// <summary>LIKE patterns for the start of a marked text as sys.dm_exec_sql_text gives it: a batch, and one with parameters,
    /// whose declarations come first.</summary>
    public const string BatchPattern = Marker + "%", CallPattern = "(@%)" + Marker + "%";

    /// <summary>A statement run through sp_executesql inside a marked batch: its text is its own, so it carries the comment too.</summary>
    public static string Mark(string statement) => Marker + statement;
}
