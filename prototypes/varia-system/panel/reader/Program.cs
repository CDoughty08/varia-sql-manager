// Reads the compiled file of an extension as data and prints the description of its steps as JSON.
//   dotnet run --project reader -- <extension.dll>
// System.Reflection.Metadata only parses bytes. The file is never loaded, so none of its code can run.
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Panel.Reader;

using var file = new PEReader(File.OpenRead(args[0]));
try
{
    var description = new DescriptionReader(file.GetMetadataReader()).Read();
    // Labels and help can be in any language, the console of Windows has its own encoding, and people read the file too.
    using var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    output.Write(JsonSerializer.Serialize(description, new JsonSerializerOptions { WriteIndented = true, NewLine = "\n", Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));
    return 0;
}
catch (InvalidDescriptionException error)
{
    Console.Error.WriteLine(error.Message);
    return 1;
}
