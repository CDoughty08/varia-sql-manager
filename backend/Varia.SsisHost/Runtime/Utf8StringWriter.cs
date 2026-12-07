using System.Globalization;
using System.IO;
using System.Text;

namespace Varia.SsisHost.Runtime;

/// <summary>
/// A <see cref="StringWriter"/> that reports UTF-8 (without BOM) as its <see cref="Encoding"/> so
/// <see cref="System.Xml.XmlWriter.Create(TextWriter, System.Xml.XmlWriterSettings)"/> emits
/// <c>encoding="utf-8"</c> instead of <c>encoding="utf-16"</c> when serializing XML destined for UTF-8 byte streams.
/// </summary>
internal sealed class Utf8StringWriter : StringWriter
{
    private static readonly Encoding Utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);

    public Utf8StringWriter()
        : base(CultureInfo.InvariantCulture)
    {
    }

    public Utf8StringWriter(StringBuilder sb)
        : base(sb, CultureInfo.InvariantCulture)
    {
    }

    public override Encoding Encoding => Utf8NoBom;
}
