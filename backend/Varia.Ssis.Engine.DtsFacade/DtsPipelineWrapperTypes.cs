using System.Collections;

namespace Microsoft.SqlServer.Dts.Pipeline.Wrapper;

public enum DTSValidationStatus
{
    VS_ISVALID = 0,
    VS_ISBROKEN = 1,
    VS_ISCORRUPT = 2,
    VS_NEEDSNEWMETADATA = 3,
}

public interface IDTSCustomProperty100
{
    int ID { get; }
    string Name { get; set; }
    string Description { get; set; }
    object? Value { get; set; }
    bool EncryptionRequired { get; set; }
}

public interface IDTSInputColumn100
{
    int ID { get; }
    int LineageID { get; set; }
    string Name { get; set; }
    string Description { get; set; }
    string DataType { get; }
    int Length { get; }
    int Precision { get; }
    int Scale { get; }
    int CodePage { get; }
}

public interface IDTSInputColumnCollection100 : IEnumerable
{
    int Count { get; }
    IDTSInputColumn100 this[object index] { get; }
}

public interface IDTSOutputColumn100
{
    int ID { get; }
    int LineageID { get; set; }
    string Name { get; set; }
    string Description { get; set; }
    string DataType { get; }
    int Length { get; }
    int Precision { get; }
    int Scale { get; }
    int CodePage { get; }
}

public interface IDTSOutputColumnCollection100 : IEnumerable
{
    int Count { get; }
    IDTSOutputColumn100 this[object index] { get; }
}

public interface IDTSVirtualInput100
{
    int InputID { get; }
}

public interface IDTSInput100
{
    int ID { get; }
    string Name { get; set; }
    string Description { get; set; }
    IDTSInputColumnCollection100 InputColumnCollection { get; }
    IDTSVirtualInput100 GetVirtualInput();
}

public interface IDTSInputCollection100 : IEnumerable
{
    int Count { get; }
    IDTSInput100 this[object index] { get; }
}

public interface IDTSOutput100
{
    int ID { get; }
    string Name { get; set; }
    string Description { get; set; }
    bool IsErrorOut { get; set; }
    int SynchronousInputID { get; set; }
    IDTSOutputColumnCollection100 OutputColumnCollection { get; }
}

public interface IDTSOutputCollection100 : IEnumerable
{
    int Count { get; }
    IDTSOutput100 this[object index] { get; }
}

public interface IDTSRuntimeConnection100
{
    int ID { get; }
    string Name { get; set; }
    string Description { get; set; }
    string ConnectionManagerID { get; set; }
    Runtime.Wrapper.IDTSConnectionManager100? ConnectionManager { get; set; }
}

public interface IDTSRuntimeConnectionCollection100 : IEnumerable
{
    int Count { get; }
    IDTSRuntimeConnection100 this[object index] { get; }
}

public interface IDTSBufferManager100
{
    int FindColumnByLineageID(int bufferType, int lineageID);
}

public interface IDTSComponentMetaData100
{
    int ID { get; }
    string Name { get; set; }
    string Description { get; set; }
    string ComponentClassID { get; set; }
    IDTSInputCollection100 InputCollection { get; }
    IDTSOutputCollection100 OutputCollection { get; }
    IDTSRuntimeConnectionCollection100 RuntimeConnectionCollection { get; }
    IReadOnlyList<IDTSCustomProperty100> CustomPropertyCollection { get; }
}
