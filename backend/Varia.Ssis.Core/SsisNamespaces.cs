using System.Xml.Linq;

namespace Varia.Ssis.Core;

public static class SsisNamespaces
{
    public static readonly XNamespace Dts = "www.microsoft.com/SqlServer/Dts";
    public static readonly XNamespace Ssis = "www.microsoft.com/SqlServer/SSIS";
    public static readonly XNamespace SqlTask = "www.microsoft.com/sqlserver/dts/tasks/sqltask";
    public static readonly XNamespace Mssgle = "clr-namespace:Microsoft.SqlServer.Graph.LayoutEngine;assembly=Microsoft.SqlServer.Graph";
    public static readonly XNamespace Mssgm = "clr-namespace:Microsoft.SqlServer.Graph.Model;assembly=Microsoft.SqlServer.Graph";
    public static readonly XNamespace Xaml = "http://schemas.microsoft.com/winfx/2006/xaml";
    public static readonly XNamespace XmlEnc = "http://www.w3.org/2001/04/xmlenc#";
}
