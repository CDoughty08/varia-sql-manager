namespace Microsoft.SqlServer.Dts.Runtime.Wrapper;

public interface IDTSVariable100
{
    string Name { get; }
    string Namespace { get; }
    string QualifiedName { get; }
    bool ReadOnly { get; }
    object? Value { get; set; }
    string Description { get; set; }
    bool EvaluateAsExpression { get; set; }
    string Expression { get; set; }
}

public interface IDTSVariables100
{
    int Count { get; }
    bool Locked { get; }
    IDTSVariable100 this[object index] { get; }
    bool Contains(object index);
    void Unlock();
}

public interface IDTSVariableDispenser100
{
    bool Contains(object index);
    void LockForRead(string variable);
    void LockForWrite(string variable);
    void LockOneForRead(string variable, ref IDTSVariables100? variables);
    void LockOneForWrite(string variable, ref IDTSVariables100? variables);
    void GetVariables(ref IDTSVariables100? variables);
}

public interface IDTSConnectionManager100
{
    string ID { get; }
    string Name { get; set; }
    string CreationName { get; }
    string ConnectionString { get; set; }
    string Description { get; set; }
    object? AcquireConnection(object? txn);
    void ReleaseConnection(object? connection);
}

public interface IDTSConnections100
{
    int Count { get; }
    IDTSConnectionManager100 this[object index] { get; }
    bool Contains(object index);
}
