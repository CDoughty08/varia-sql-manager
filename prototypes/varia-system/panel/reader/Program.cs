// Reads the compiled file of an extension as data and prints the description of its steps as JSON.
//   dotnet run --project reader -- <extension.dll>
// System.Reflection.Metadata only parses bytes. The file is never loaded, so none of its code can run.
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text.Encodings.Web;
using System.Text.Json;
using Panel.Reader;

using var file = new PEReader(File.OpenRead(args[0]));
try
{
    var description = new DescriptionReader(file.GetMetadataReader()).Read();
    // Names of columns and help can be in any language, and the file is for people to read too.
    Console.Out.Write(JsonSerializer.Serialize(description, new JsonSerializerOptions { WriteIndented = true, NewLine = "\n", Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));
    return 0;
}
catch (InvalidDescriptionException error)
{
    Console.Error.WriteLine(error.Message);
    return 1;
}
