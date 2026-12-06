using Microsoft.SqlServer.Dts.Pipeline.Wrapper;
using Microsoft.SqlServer.Dts.Runtime.Wrapper;

namespace Microsoft.SqlServer.Dts.Pipeline;

[AttributeUsage(AttributeTargets.Class, AllowMultiple = false, Inherited = false)]
public sealed class DtsPipelineComponentAttribute : Attribute
{
    public string DisplayName { get; set; } = string.Empty;
    public string Description { get; set; } = string.Empty;
    public int ComponentType { get; set; }
    public string UITypeName { get; set; } = string.Empty;
    public string IconResource { get; set; } = string.Empty;
    public int CurrentVersion { get; set; }
}

[AttributeUsage(AttributeTargets.Class, AllowMultiple = false, Inherited = false)]
public sealed class SSISScriptComponentEntryPointAttribute : Attribute
{
}

public sealed class OutputNameMap
{
    private readonly Dictionary<int, string> _byId = [];
    private readonly Dictionary<string, int> _byName = new(StringComparer.OrdinalIgnoreCase);

    public void Add(int id, string name)
    {
        _byId[id] = name;
        _byName[name] = id;
    }

    public string this[int id] => _byId[id];
    public int GetOutputId(string name) => _byName[name];
    public bool TryGetName(int id, out string? name) => _byId.TryGetValue(id, out name);
}

public class PipelineBuffer
{
    private readonly List<object?[]> _rows;
    private readonly int _columnCount;
    private int _currentIndex = -1;

    public PipelineBuffer(int columnCount, IEnumerable<object?[]>? initialRows = null)
    {
        if (columnCount < 0) throw new ArgumentOutOfRangeException(nameof(columnCount));
        _columnCount = columnCount;
        _rows = initialRows is not null ? [.. initialRows] : [];
    }

    public int ColumnCount => _columnCount;
    public int RowCount => _rows.Count;
    public bool EndOfRowset { get; private set; }
    public int? LastDirectedOutputId { get; private set; }

    public bool NextRow()
    {
        if (_currentIndex + 1 < _rows.Count)
        {
            _currentIndex++;
            return true;
        }
        return false;
    }

    public void AddRow()
    {
        _rows.Add(new object?[_columnCount]);
        _currentIndex = _rows.Count - 1;
    }

    public void SetEndOfRowset()
    {
        EndOfRowset = true;
    }

    public void DirectRow(int outputID)
    {
        LastDirectedOutputId = outputID;
    }

    public object? this[int columnIndex]
    {
        get => CurrentRow()[columnIndex];
        set => CurrentRow()[columnIndex] = value;
    }

    public bool IsNull(int columnIndex) => CurrentRow()[columnIndex] is null or DBNull;
    public void SetNull(int columnIndex) => CurrentRow()[columnIndex] = null;

    public string GetString(int columnIndex) => Convert.ToString(CurrentRow()[columnIndex]) ?? string.Empty;
    public void SetString(int columnIndex, string value) => CurrentRow()[columnIndex] = value;

    public int GetInt32(int columnIndex) => Convert.ToInt32(CurrentRow()[columnIndex]);
    public void SetInt32(int columnIndex, int value) => CurrentRow()[columnIndex] = value;

    public long GetInt64(int columnIndex) => Convert.ToInt64(CurrentRow()[columnIndex]);
    public void SetInt64(int columnIndex, long value) => CurrentRow()[columnIndex] = value;

    public double GetDouble(int columnIndex) => Convert.ToDouble(CurrentRow()[columnIndex]);
    public void SetDouble(int columnIndex, double value) => CurrentRow()[columnIndex] = value;

    public decimal GetDecimal(int columnIndex) => Convert.ToDecimal(CurrentRow()[columnIndex]);
    public void SetDecimal(int columnIndex, decimal value) => CurrentRow()[columnIndex] = value;

    public bool GetBoolean(int columnIndex) => Convert.ToBoolean(CurrentRow()[columnIndex]);
    public void SetBoolean(int columnIndex, bool value) => CurrentRow()[columnIndex] = value;

    public DateTime GetDateTime(int columnIndex) => Convert.ToDateTime(CurrentRow()[columnIndex]);
    public void SetDateTime(int columnIndex, DateTime value) => CurrentRow()[columnIndex] = value;

    public Guid GetGuid(int columnIndex) => CurrentRow()[columnIndex] is Guid g ? g : Guid.Parse(GetString(columnIndex));
    public void SetGuid(int columnIndex, Guid value) => CurrentRow()[columnIndex] = value;

    public byte[] GetBytes(int columnIndex) => CurrentRow()[columnIndex] as byte[] ?? [];
    public void SetBytes(int columnIndex, byte[] value) => CurrentRow()[columnIndex] = value;

    public IReadOnlyList<object?[]> SnapshotRows() => _rows;

    private object?[] CurrentRow()
    {
        if (_currentIndex < 0 || _currentIndex >= _rows.Count)
        {
            throw new InvalidOperationException("PipelineBuffer has no active current row; call NextRow() or AddRow() first.");
        }
        return _rows[_currentIndex];
    }
}

public abstract class PipelineComponent
{
    public IDTSComponentMetaData100? ComponentMetaData { get; set; }
    public IDTSVariableDispenser100? VariableDispenser { get; set; }
    public IDTSBufferManager100? BufferManager { get; set; }
    public IDTSConnections100? Connections { get; set; }

    public virtual void ProvideComponentProperties()
    {
    }

    public virtual void AcquireConnections(object? transaction)
    {
    }

    public virtual void ReleaseConnections()
    {
    }

    public virtual DTSValidationStatus Validate() => DTSValidationStatus.VS_ISVALID;

    public virtual void ReinitializeMetaData()
    {
    }

    public virtual void PreExecute()
    {
    }

    public virtual void PostExecute()
    {
    }

    public virtual void PrimeOutput(int outputs, int[] outputIDs, PipelineBuffer[] buffers)
    {
    }

    public virtual void ProcessInput(int inputID, PipelineBuffer buffer)
    {
    }
}

public class ScriptBuffer
{
    public PipelineBuffer Buffer { get; }
    public int[] BufferColumnIndexes { get; }
    public OutputNameMap OutputNameMap { get; }

    public ScriptBuffer(PipelineBuffer buffer, int[] bufferColumnIndexes, OutputNameMap? outputNameMap = null)
    {
        Buffer = buffer ?? throw new ArgumentNullException(nameof(buffer));
        BufferColumnIndexes = bufferColumnIndexes ?? [];
        OutputNameMap = outputNameMap ?? new OutputNameMap();
    }

    public bool NextRow() => Buffer.NextRow();
    public void AddRow() => Buffer.AddRow();
    public void SetEndOfRowset() => Buffer.SetEndOfRowset();
    public bool EndOfRowset() => Buffer.EndOfRowset;
    public bool IsNull(int index) => Buffer.IsNull(MapIndex(index));
    public void SetNull(int index) => Buffer.SetNull(MapIndex(index));
    public object? this[int index]
    {
        get => Buffer[MapIndex(index)];
        set => Buffer[MapIndex(index)] = value;
    }

    private int MapIndex(int index) =>
        index >= 0 && index < BufferColumnIndexes.Length ? BufferColumnIndexes[index] : index;
}

public abstract class ScriptComponent : PipelineComponent
{
    public virtual void CreateNewOutputRows()
    {
    }

    public virtual void FinishOutputs()
    {
    }
}
