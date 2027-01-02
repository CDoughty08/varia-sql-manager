namespace Varia.Ssis.Core.DataFlow;

/// <summary>Resolves saved external metadata ids the same way for lineage and execution.</summary>
public sealed class ExternalColumnIndex
{
    private readonly Dictionary<string, DtsxPipelineColumn?> _exact = new(StringComparer.Ordinal);
    private readonly Dictionary<string, DtsxPipelineColumn?> _folded = new(StringComparer.OrdinalIgnoreCase);

    public ExternalColumnIndex(IEnumerable<DtsxPipelineColumn> columns)
    {
        foreach (var column in columns)
        {
            Add(column.Id, column);
            Add(column.RefId, column);
        }
    }

    public DtsxPipelineColumn? Resolve(string id, out bool ambiguous)
    {
        var found = _exact.TryGetValue(id, out var match) || _folded.TryGetValue(id, out match);
        ambiguous = found && match is null;
        return match;
    }

    private void Add(string id, DtsxPipelineColumn column)
    {
        if (string.IsNullOrWhiteSpace(id)) return;
        // An id and a refId can be aliases of one column. Only distinct owners make the key ambiguous.
        if (!_exact.TryAdd(id, column) && _exact[id] != column) _exact[id] = null;
        if (!_folded.TryAdd(id, column) && _folded[id] != column) _folded[id] = null;
    }
}
