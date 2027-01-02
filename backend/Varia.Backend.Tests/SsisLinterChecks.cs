using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Microsoft.Data.SqlClient;
using Varia.Backend;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Diagnostics;
using Varia.Ssis.Core.Packaging;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.Engine.Connections;

namespace Varia.Backend.Tests;

internal static class SsisLinterChecks
{
    public const string Argument = "--ssis-linter";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        CheckRule001SelectStar(check);
        CheckRule002DelayValidation(check);
        CheckRule003RetainSameConnectionConcurrency(check);
        CheckRule004UnusedVariablesAndConnections(check);
        CheckRule005HardcodedConnectionLiterals(check);
        CheckRule006MissingOnErrorHandler(check);
        CheckRule007ProtectionLevelDrift(check);
        CheckRule008LineageUnconnectedErrorAndNarrowing(check);
        CheckRule009OleDbDestinationFastLoad(check);
        CheckRule010TierANativeDependencies(check);
        CheckRule011LookupBestPractices(check);
        CheckRule012DisabledExecutables(check);
        CheckRule013ExecuteSqlBindings(check);
        CheckLinterConfigOverridesAndCaps(check);
        CheckZeroSecretLeakage(check);
        await CheckBackendDiagnosticsHandlersAsync(check, json);
    }

    private static void CheckRule001SelectStar(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""SelectStarPkg"" DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.Pipeline"" DTS:ObjectName=""Load Sales"" DTS:DTSID=""{11111111-1111-1111-1111-111111111101}"" DTS:refId=""Package\Load Sales"">
      <DTS:ObjectData>
        <pipeline version=""1"">
          <components>
            <component id=""1"" refId=""Package\Load Sales\OLE DB Source"" componentClassID=""Microsoft.OLEDBSource"" name=""OLE DB Source"">
              <properties>
                <property name=""SqlCommand"">SELECT TOP 100 * FROM dbo.Orders</property>
              </properties>
            </component>
            <component id=""2"" refId=""Package\Load Sales\Clean Source"" componentClassID=""Microsoft.ADONETSource"" name=""Clean Source"">
              <properties>
                <property name=""SqlCommand"">-- SELECT * in comment
SELECT OrderId, 'SELECT * FROM fake' AS Note FROM dbo.Orders</property>
              </properties>
            </component>
          </components>
        </pipeline>
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>");

        var res = SsisPackageLinter.Lint(pkg);
        var hits = res.Diagnostics.Where(d => d.Code == "SSIS001").ToList();
        check(hits.Count == 1, $"SSIS001 flags SELECT * source once without false-positiving comments/literals (got {hits.Count})");
        check(hits[0].ObjectName == "OLE DB Source" && hits[0].Surface == "dataFlow" && hits[0].ParentTaskId == "{11111111-1111-1111-1111-111111111101}",
            "SSIS001 maps component name, dataFlow surface, and parentTaskId");
    }

    private static void CheckRule002DelayValidation(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""DelayValPkg"" DTS:ProtectionLevel=""0"">
  <DTS:ConnectionManagers>
    <DTS:ConnectionManager DTS:ObjectName=""DynamicSql"" DTS:DTSID=""{22222222-2222-2222-2222-222222222201}"" DTS:CreationName=""OLEDB"">
      <DTS:PropertyExpression DTS:Name=""ConnectionString"">@[$Project::TargetConn]</DTS:PropertyExpression>
      <DTS:ObjectData>
        <DTS:ConnectionManager DTS:ConnectionString=""Data Source=.;Initial Catalog=Temp;"" />
      </DTS:ObjectData>
    </DTS:ConnectionManager>
  </DTS:ConnectionManagers>
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""Run Query"" DTS:DTSID=""{22222222-2222-2222-2222-222222222202}"">
      <DTS:ObjectData>
        <SQLTask:SqlTaskData xmlns:SQLTask=""www.microsoft.com/sqlserver/dts/tasks/sqltask"" SQLTask:Connection=""{22222222-2222-2222-2222-222222222201}"" SQLTask:SqlStatementSource=""SELECT 1"" />
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>");

        var res = SsisPackageLinter.Lint(pkg);
        var hits = res.Diagnostics.Where(d => d.Code == "SSIS002").ToList();
        check(hits.Count == 2, $"SSIS002 flags both expression-driven Connection Manager and referencing task (got {hits.Count})");
        check(hits.Any(h => h.Surface == "connections" && h.ObjectName == "DynamicSql"), "SSIS002 flags Connection Manager");
        check(hits.Any(h => h.Surface == "controlFlow" && h.ObjectName == "Run Query"), "SSIS002 flags referencing task");

        // Enabling DelayValidation clears both warnings.
        pkg.ConnectionManagers[0].DelayValidation = true;
        pkg.Executables[0].DelayValidation = true;
        var clean = SsisPackageLinter.Lint(pkg);
        check(!clean.Diagnostics.Any(d => d.Code == "SSIS002"), "SSIS002 clears when DelayValidation = True");
    }

    private static void CheckRule003RetainSameConnectionConcurrency(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""RetainPkg"" DTS:ProtectionLevel=""0"">
  <DTS:ConnectionManagers>
    <DTS:ConnectionManager DTS:ObjectName=""SharedConn"" DTS:DTSID=""{33333333-3333-3333-3333-333333333301}"" DTS:CreationName=""OLEDB"">
      <DTS:ObjectData>
        <DTS:ConnectionManager DTS:RetainSameConnection=""True"" DTS:ConnectionString=""Provider=MSOLEDBSQL;"" />
      </DTS:ObjectData>
    </DTS:ConnectionManager>
  </DTS:ConnectionManagers>
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""Task A"" DTS:refId=""Package\Task A"" DTS:DTSID=""{33333333-3333-3333-3333-333333333302}"">
      <DTS:ObjectData>
        <SQLTask:SqlTaskData xmlns:SQLTask=""www.microsoft.com/sqlserver/dts/tasks/sqltask"" SQLTask:Connection=""{33333333-3333-3333-3333-333333333301}"" SQLTask:SqlStatementSource=""SELECT 1"" />
      </DTS:ObjectData>
    </DTS:Executable>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""Task B"" DTS:refId=""Package\Task B"" DTS:DTSID=""{33333333-3333-3333-3333-333333333303}"">
      <DTS:ObjectData>
        <SQLTask:SqlTaskData xmlns:SQLTask=""www.microsoft.com/sqlserver/dts/tasks/sqltask"" SQLTask:Connection=""{33333333-3333-3333-3333-333333333301}"" SQLTask:SqlStatementSource=""SELECT 2"" />
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>");

        var parallelRes = SsisPackageLinter.Lint(pkg);
        check(parallelRes.Diagnostics.Count(d => d.Code == "SSIS003") == 1, "SSIS003 flags concurrent tasks sharing RetainSameConnection=True");

        // Serializing Task A -> Task B clears SSIS003.
        pkg.PrecedenceConstraints.Add(new DtsxPrecedenceConstraint { From = @"Package\Task A", To = @"Package\Task B" });
        var serialRes = SsisPackageLinter.Lint(pkg);
        check(!serialRes.Diagnostics.Any(d => d.Code == "SSIS003"), "SSIS003 clears when tasks are serialized by a Precedence Constraint");
    }

    private static void CheckRule004UnusedVariablesAndConnections(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""UnusedPkg"" DTS:ProtectionLevel=""0"">
  <DTS:Variables>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""UsedVar"" DTS:DTSID=""{44444444-0000-0000-0000-000000000001}"">
      <DTS:VariableValue DTS:DataType=""8"">ok</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""OrphanVar"" DTS:DTSID=""{44444444-0000-0000-0000-000000000002}"">
      <DTS:VariableValue DTS:DataType=""8"">unused</DTS:VariableValue>
    </DTS:Variable>
  </DTS:Variables>
  <DTS:ConnectionManagers>
    <DTS:ConnectionManager DTS:ObjectName=""UsedConn"" DTS:DTSID=""{44444444-0000-0000-0000-000000000003}"" DTS:CreationName=""OLEDB"" />
    <DTS:ConnectionManager DTS:ObjectName=""OrphanConn"" DTS:DTSID=""{44444444-0000-0000-0000-000000000004}"" DTS:CreationName=""OLEDB"" />
  </DTS:ConnectionManagers>
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""SQL"" DTS:DTSID=""{44444444-0000-0000-0000-000000000005}"">
      <DTS:PropertyExpression DTS:Name=""Description"">@[User::UsedVar]</DTS:PropertyExpression>
      <DTS:ObjectData>
        <SQLTask:SqlTaskData xmlns:SQLTask=""www.microsoft.com/sqlserver/dts/tasks/sqltask"" SQLTask:Connection=""{44444444-0000-0000-0000-000000000003}"" SQLTask:SqlStatementSource=""SELECT 1"" />
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>");

        var res = SsisPackageLinter.Lint(pkg);
        var hits = res.Diagnostics.Where(d => d.Code == "SSIS004").ToList();
        check(hits.Count == 2, $"SSIS004 flags exactly 1 unused variable and 1 unused connection (got {hits.Count})");
        check(hits.Any(h => h.ObjectName == "User::OrphanVar" && h.Surface == "variables"), "SSIS004 identifies unused variable");
        check(hits.Any(h => h.ObjectName == "OrphanConn" && h.Surface == "connections"), "SSIS004 identifies unused connection");
    }

    private static void CheckRule005HardcodedConnectionLiterals(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""HardcodedPkg"" DTS:ProtectionLevel=""0"">
  <DTS:ConnectionManagers>
    <DTS:ConnectionManager DTS:ObjectName=""HardcodedDb"" DTS:DTSID=""{55555555-0000-0000-0000-000000000001}"" DTS:CreationName=""OLEDB"">
      <DTS:ObjectData>
        <DTS:ConnectionManager DTS:ConnectionString=""Data Source=PROD-SQL-01;Initial Catalog=SalesDW;Integrated Security=SSPI;"" />
      </DTS:ObjectData>
    </DTS:ConnectionManager>
    <DTS:ConnectionManager DTS:ObjectName=""ParamDb"" DTS:DTSID=""{55555555-0000-0000-0000-000000000002}"" DTS:CreationName=""OLEDB"" DTS:DelayValidation=""True"">
      <DTS:PropertyExpression DTS:Name=""ConnectionString"">@[$Project::SalesDwConn]</DTS:PropertyExpression>
      <DTS:ObjectData>
        <DTS:ConnectionManager DTS:ConnectionString=""Data Source=DEV-SQL;Initial Catalog=SalesDW;"" />
      </DTS:ObjectData>
    </DTS:ConnectionManager>
  </DTS:ConnectionManagers>
</DTS:Executable>");

        var res = SsisPackageLinter.Lint(pkg);
        var hits = res.Diagnostics.Where(d => d.Code == "SSIS005").ToList();
        check(hits.Count == 1 && hits[0].ObjectName == "HardcodedDb", "SSIS005 flags hardcoded server/catalog and skips expression-parameterized connection");
    }

    private static void CheckRule006MissingOnErrorHandler(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""MultiTaskPkg"" DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""Step 1"" DTS:DTSID=""{66666666-0000-0000-0000-000000000001}"" />
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""Step 2"" DTS:DTSID=""{66666666-0000-0000-0000-000000000002}"" />
  </DTS:Executables>
</DTS:Executable>");

        var res = SsisPackageLinter.Lint(pkg);
        var hits = res.Diagnostics.Where(d => d.Code == "SSIS006").ToList();
        check(hits.Count == 1 && hits[0].Severity == "info", "SSIS006 emits Info diagnostic on multi-task package without OnError handler");

        pkg.EventHandlers.Add(new DtsxEventHandler { EventName = "OnError", RefId = "Package.EventHandlers[OnError]" });
        var clean = SsisPackageLinter.Lint(pkg);
        check(!clean.Diagnostics.Any(d => d.Code == "SSIS006"), "SSIS006 clears when package defines enabled OnError handler");
    }

    private static void CheckRule007ProtectionLevelDrift(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""DriftPkg"" DTS:ProtectionLevel=""0"" />");

        var driftRes = SsisPackageLinter.Lint(pkg, new SsisLintContext(ProjectProtectionLevel: SsisProtectionLevel.EncryptSensitiveWithPassword));
        check(driftRes.Diagnostics.Count(d => d.Code == "SSIS007") == 1, "SSIS007 flags protection-level drift against .dtproj");

        var matchRes = SsisPackageLinter.Lint(pkg, new SsisLintContext(ProjectProtectionLevel: SsisProtectionLevel.DontSaveSensitive));
        check(!matchRes.Diagnostics.Any(d => d.Code == "SSIS007"), "SSIS007 clears when package and project protection levels match");
    }

    private static void CheckRule008LineageUnconnectedErrorAndNarrowing(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""LineagePkg"" DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.Pipeline"" DTS:ObjectName=""DFT"" DTS:DTSID=""{88888888-0000-0000-0000-000000000001}"" DTS:refId=""Package\DFT"">
      <DTS:ObjectData>
        <pipeline version=""1"">
          <components>
            <component id=""1"" refId=""Package\DFT\Src"" componentClassID=""Microsoft.OLEDBSource"" name=""Src"">
              <outputs>
                <output id=""10"" refId=""Package\DFT\Src.Outputs[Out]"" name=""Out"">
                  <outputColumns>
                    <outputColumn id=""11"" name=""Name"" lineageId=""100"" dataType=""wstr"" length=""200"" />
                  </outputColumns>
                </output>
                <output id=""12"" refId=""Package\DFT\Src.Outputs[Err]"" name=""Err"" isErrorOut=""true"" />
              </outputs>
            </component>
            <component id=""2"" refId=""Package\DFT\Dst"" componentClassID=""Microsoft.OLEDBDestination"" name=""Dst"">
              <properties>
                <property name=""AccessMode"">3</property>
              </properties>
              <inputs>
                <input id=""20"" refId=""Package\DFT\Dst.Inputs[In]"" name=""In"" errorRowDisposition=""RD_RedirectRow"">
                  <inputColumns>
                    <inputColumn id=""21"" name=""Name"" lineageId=""100"" dataType=""wstr"" length=""50"" />
                    <inputColumn id=""22"" name=""Ghost"" lineageId=""999"" dataType=""i4"" />
                  </inputColumns>
                </input>
              </inputs>
              <outputs>
                <output id=""23"" refId=""Package\DFT\Dst.Outputs[Err]"" name=""Err"" isErrorOut=""true"" />
              </outputs>
            </component>
          </components>
          <paths>
            <path id=""30"" name=""P1"" startId=""Package\DFT\Src.Outputs[Out]"" endId=""Package\DFT\Dst.Inputs[In]"" />
          </paths>
        </pipeline>
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>");

        var res = SsisPackageLinter.Lint(pkg);
        var hits = res.Diagnostics.Where(d => d.Code == "SSIS008").ToList();
        check(hits.Any(h => h.Message.Contains("BROKEN_LINEAGE_ID") && h.Severity == "error"), "SSIS008 reports broken lineageId as error");
        check(hits.Any(h => h.Message.Contains("TYPE_NARROWING") && h.Severity == "warning"), "SSIS008 reports type narrowing as warning");
        check(hits.Any(h => h.Message.Contains("RD_RedirectRow")), "SSIS008 reports unconnected redirected error output");
    }

    private static void CheckRule009OleDbDestinationFastLoad(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""FastLoadPkg"" DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.Pipeline"" DTS:ObjectName=""DFT"" DTS:DTSID=""{99999999-0000-0000-0000-000000000001}"">
      <DTS:ObjectData>
        <pipeline version=""1"">
          <components>
            <component id=""1"" refId=""Package\DFT\SlowDest"" componentClassID=""Microsoft.OLEDBDestination"" name=""SlowDest"">
              <properties><property name=""AccessMode"">0</property></properties>
            </component>
            <component id=""2"" refId=""Package\DFT\FastDest"" componentClassID=""Microsoft.OLEDBDestination"" name=""FastDest"">
              <properties><property name=""AccessMode"">3</property></properties>
            </component>
          </components>
        </pipeline>
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>");

        var res = SsisPackageLinter.Lint(pkg);
        var hits = res.Diagnostics.Where(d => d.Code == "SSIS009").ToList();
        check(hits.Count == 1 && hits[0].ObjectName == "SlowDest", "SSIS009 flags non-Fast-Load AccessMode=0 and allows FastLoad AccessMode=3");
    }

    private static void CheckRule010TierANativeDependencies(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-linter-s10-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            var pkgPath = Path.Combine(tempRoot, "ScriptPkg.dtsx");
            var pkgXml = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""ScriptPkg"" DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ScriptTask"" DTS:ObjectName=""Parse Data"" DTS:DTSID=""{10101010-0000-0000-0000-000000000001}"" DTS:refId=""Package\Parse Data"">
      <DTS:ObjectData>
        <ScriptProject Name=""ST_1234567890abcdef"" VSTAMajorVersion=""17"" VSTAMinorVersion=""0"" Language=""CSharp"" />
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>";
            File.WriteAllText(pkgPath, pkgXml, Encoding.UTF8);

            // Externalize layout binding + varia.script.json declaring native NuGet & a local native DLL stub.
            var scriptRel = "scripts/ScriptPkg/Parse_Data";
            var scriptDir = Path.Combine(tempRoot, "scripts", "ScriptPkg", "Parse_Data");
            Directory.CreateDirectory(scriptDir);
            File.WriteAllText(Path.Combine(scriptDir, "ScriptMain.cs"), "public class ScriptMain {}", Encoding.UTF8);
            File.WriteAllBytes(Path.Combine(scriptDir, "e_sqlite3.dll"), [0x4D, 0x5A, 0x00, 0x00]); // Native/non-managed bytes
            var manifest = new SsisScriptManifest
            {
                Kind = "scriptTask",
                VstaProjectName = "ST_1234567890abcdef",
                Tier = "tierA",
                Packages = [new ScriptNuGetPackageRef("Microsoft.Data.SqlClient.SNI", "5.2.0")],
            };
            File.WriteAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(manifest), Encoding.UTF8);

            var sidecarDir = Path.Combine(tempRoot, ".varia");
            Directory.CreateDirectory(sidecarDir);
            var sidecarPath = Path.Combine(sidecarDir, "ScriptPkg.dtsx.varia.json");
            var sidecar = new VariaLayoutSidecar
            {
                PackageName = "ScriptPkg",
                Scripts = new SortedDictionary<string, VariaScriptBinding>(StringComparer.Ordinal)
                {
                    ["{10101010-0000-0000-0000-000000000001}"] = new VariaScriptBinding(
                        Kind: "scriptTask",
                        TargetId: "{10101010-0000-0000-0000-000000000001}",
                        ProjectName: "ST_1234567890abcdef",
                        SourcePath: scriptRel,
                        Tier: "tierA"),
                },
            };
            VariaLayoutSerializer.SaveFile(tempRoot, pkgPath, sidecar);

            var pkg = DtsxSerializer.Parse(pkgXml);
            var res = SsisPackageLinter.Lint(pkg, new SsisLintContext(SolutionRoot: tempRoot, PackageFullPath: pkgPath));
            var hits = res.Diagnostics.Where(d => d.Code == "SSIS010").ToList();
            check(hits.Count == 2, $"SSIS010 flags both native NuGet package and local native .dll asset (got {hits.Count})");
            check(hits.Any(h => h.Message.Contains("Microsoft.Data.SqlClient.SNI")), "SSIS010 identifies native NuGet package");
            check(hits.Any(h => h.Message.Contains("e_sqlite3.dll")), "SSIS010 identifies local native DLL asset");

            // Switching to tierB clears SSIS010.
            manifest.Tier = "tierB";
            manifest.TargetFramework = "net11.0";
            File.WriteAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(manifest), Encoding.UTF8);
            var tierBRes = SsisPackageLinter.Lint(pkg, new SsisLintContext(SolutionRoot: tempRoot, PackageFullPath: pkgPath));
            check(!tierBRes.Diagnostics.Any(d => d.Code == "SSIS010"), "SSIS010 does not fire for Tier B scripts");
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    private static void CheckRule011LookupBestPractices(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""LookupPkg"" DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.Pipeline"" DTS:ObjectName=""DFT"" DTS:DTSID=""{11111111-1111-1111-1111-111111111111}"">
      <DTS:ObjectData>
        <pipeline version=""1"">
          <components>
            <component id=""1"" refId=""Package\DFT\Lkp"" componentClassID=""Microsoft.Lookup"" name=""Lkp"">
              <properties>
                <property name=""CacheType"">0</property>
                <property name=""NoMatchBehavior"">1</property>
                <property name=""SqlCommand"">SELECT * FROM dbo.DimCustomer</property>
              </properties>
              <outputs>
                <output id=""10"" refId=""Package\DFT\Lkp.Outputs[Lookup Match Output]"" name=""Lookup Match Output"" />
                <output id=""11"" refId=""Package\DFT\Lkp.Outputs[Lookup No Match Output]"" name=""Lookup No Match Output"" />
              </outputs>
            </component>
          </components>
        </pipeline>
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>");

        var res = SsisPackageLinter.Lint(pkg);
        var hits = res.Diagnostics.Where(d => d.Code == "SSIS011").ToList();
        check(hits.Count == 2, $"SSIS011 flags both FullCache SELECT * and unconnected No Match Output (got {hits.Count})");
    }

    private static void CheckRule013ExecuteSqlBindings(Action<bool, string> check)
    {
        var sql = XNamespace.Get("www.microsoft.com/sqlserver/dts/tasks/sqltask");
        XElement Binding(string name, string kind = "ParameterBinding") =>
            new(sql + kind, new XAttribute(sql + "DtsVariableName", name));
        var task = new DtsxExecutable
        {
            CreationName = "Microsoft.ExecuteSQLTask", ObjectName = "Count Customers", DtsId = "count",
            Variables = [new() { ObjectName = "Local" }],
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData", new XElement(sql + "SqlTaskData",
                Binding("User::Package"), Binding("User::Handler"), Binding("Audit::Container"), Binding("User::Local"),
                Binding("System::ErrorCode"), Binding("$Project::Name"), Binding("$Package::Id"),
                Binding("User::Missing"), Binding("User::Sibling", "ResultBinding"), Binding("User::package"),
                new XElement(sql + "ResultBinding", new XAttribute("Sensitive", "-1"), new XAttribute("DtsVariableName", "User::Secret"))))
        };
        var package = new DtsxPackage
        {
            ObjectName = "Example", Variables = [new() { ObjectName = "Package" }],
            Executables = [new() { ObjectName = "Sequence", CreationName = "STOCK:SEQUENCE",
                Variables = [new() { Namespace = "Audit", ObjectName = "Container" }],
                Executables = [new() { ObjectName = "Other", CreationName = "STOCK:SEQUENCE", Variables = [new() { ObjectName = "Sibling" }] }],
                EventHandlers = [new() { EventName = "OnError", Variables = [new() { ObjectName = "Handler" }], Executables = [task] }] }]
        };
        var problems = SsisPackageLinter.Lint(package).Diagnostics.Where(d => d.Code == "SSIS013").ToList();
        check(problems.Count == 3 && problems.All(d => d.NodeId == "count" && d.Surface == "eventHandlers")
            && problems.Any(d => d.Message.Contains("User::Missing", StringComparison.Ordinal))
            && problems.Any(d => d.Message.Contains("User::package", StringComparison.Ordinal))
            && problems.Any(d => d.Message.Contains("User::Sibling", StringComparison.Ordinal)),
            "UI-677 Problems names missing parameter and result variables only in the task's visible scopes");
    }

    private static void CheckRule012DisabledExecutables(Action<bool, string> check)
    {
        var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""DisabledPkg"" DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""Legacy Step"" DTS:Disabled=""True"" DTS:DTSID=""{12121212-0000-0000-0000-000000000001}"" />
  </DTS:Executables>
</DTS:Executable>");

        var res = SsisPackageLinter.Lint(pkg);
        var hits = res.Diagnostics.Where(d => d.Code == "SSIS012").ToList();
        check(hits.Count == 1 && hits[0].Severity == "info" && hits[0].ObjectName == "Legacy Step", "SSIS012 flags disabled task with Info severity");
    }

    private static void CheckLinterConfigOverridesAndCaps(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-linter-cfg-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.Combine(tempRoot, ".varia"));
        try
        {
            var cfgPath = Path.Combine(tempRoot, ".varia", "linter.json");
            File.WriteAllText(cfgPath, @"{ ""rules"": { ""SSIS012"": ""error"", ""SSIS006"": ""off"" } }", Encoding.UTF8);

            var loaded = LinterConfig.LoadFromFile(tempRoot);
            check(loaded.ConfigLoaded, "LinterConfig loads .varia/linter.json");
            check(loaded.ResolveSeverity("SSIS012", LinterSeverity.Info) == LinterSeverity.Error, "LinterConfig overrides SSIS012 to error");
            check(loaded.ResolveSeverity("SSIS006", LinterSeverity.Info) == LinterSeverity.Off, "LinterConfig disables SSIS006");

            var pkg = DtsxSerializer.Parse(@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""CfgPkg"" DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""T1"" DTS:DTSID=""{00000001-0000-0000-0000-000000000001}"" />
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""T2"" DTS:DTSID=""{00000001-0000-0000-0000-000000000002}"" />
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""T3"" DTS:Disabled=""True"" DTS:DTSID=""{00000001-0000-0000-0000-000000000003}"" />
  </DTS:Executables>
</DTS:Executable>");
            var res = SsisPackageLinter.Lint(pkg, new SsisLintContext(SolutionRoot: tempRoot));
            check(res.ConfigLoaded, "SsisPackageLinter reports ConfigLoaded=true");
            check(!res.Diagnostics.Any(d => d.Code == "SSIS006"), "Overridden 'off' suppresses SSIS006");
            check(res.Diagnostics.Any(d => d.Code == "SSIS012" && d.Severity == "error"), "Overridden 'error' promotes SSIS012");

            // Pre-read > 32 KiB file cap.
            File.WriteAllText(cfgPath, new string(' ', 33 * 1024), Encoding.UTF8);
            var oversizedRejected = false;
            try { _ = LinterConfig.LoadFromFile(tempRoot); }
            catch (SsisCoreException ex) when (ex.Code == "TOO_LARGE") { oversizedRejected = true; }
            check(oversizedRejected, "LinterConfig rejects .varia/linter.json > 32 KiB before reading");

            // MaxDepth = 16 cap.
            var deepJson = new string('{', 20).Replace("{", "{\"a\":") + "1" + new string('}', 20);
            var deepRejected = false;
            try { _ = LinterConfig.Parse(deepJson); }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.InvalidFormat) { deepRejected = true; }
            check(deepRejected, "LinterConfig rejects JSON exceeding MaxDepth = 16");

            // Path traversal refusal via SsisPathGuard.
            var traversalRejected = false;
            try { _ = LinterConfig.LoadFromFile(tempRoot, "../escape.json"); }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.PathViolation) { traversalRejected = true; }
            check(traversalRejected, "LinterConfig refuses out-of-root path traversal via SsisPathGuard");
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    private static void CheckZeroSecretLeakage(Action<bool, string> check)
    {
        const string secretPwd = "S3cr3tP@ssw0rd_LinterTest";
        const string secretKey = "TopSecretAccountKey_987654";
        const string secretVar = "SuperSecretVariableVal_XYZ";

        var pkg = DtsxSerializer.Parse($@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""SecretPkg"" DTS:ProtectionLevel=""0"">
  <DTS:Variables>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""ApiSecret"" DTS:DTSID=""{{77777777-0000-0000-0000-000000000001}}"">
      <DTS:VariableValue DTS:DataType=""8"" DTS:Sensitive=""1"">{secretVar}</DTS:VariableValue>
    </DTS:Variable>
  </DTS:Variables>
  <DTS:ConnectionManagers>
    <DTS:ConnectionManager DTS:ObjectName=""SqlConn"" DTS:DTSID=""{{77777777-0000-0000-0000-000000000002}}"" DTS:CreationName=""OLEDB"">
      <DTS:ObjectData>
        <DTS:ConnectionManager DTS:ConnectionString=""Data Source=prod.local;Initial Catalog=Finance;User ID=sa;Password={secretPwd};AccountKey={secretKey};"" />
      </DTS:ObjectData>
    </DTS:ConnectionManager>
  </DTS:ConnectionManagers>
</DTS:Executable>");

        var res = SsisPackageLinter.Lint(pkg);
        check(res.Diagnostics.Count >= 2, "Secret-bearing test package still emits linter diagnostics");
        foreach (var d in res.Diagnostics)
        {
            check(!d.Message.Contains(secretPwd, StringComparison.Ordinal)
                && !d.Message.Contains(secretKey, StringComparison.Ordinal)
                && !d.Message.Contains(secretVar, StringComparison.Ordinal),
                $"Linter diagnostic {d.Code} leaks zero secrets");
        }
    }

    private static async Task CheckRunConnectionPasswordsAsync(Action<bool, string> check, JsonSerializerOptions json,
        SsisStudioDispatcher dispatcher, string root, string session)
    {
        const string key = "password-project";
        const string id = "{ABCD0001-0000-0000-0000-000000000017}";
        const string sql = "Provider=MSOLEDBSQL;Data Source=invalid.example;User ID=fixture;";
        var projectDir = Directory.CreateDirectory(Path.Combine(root, "Credentials")).FullName;
        var projectPath = Path.Combine(projectDir, "Credentials.dtproj");
        var packagePath = Path.Combine(Directory.CreateDirectory(Path.Combine(projectDir, "Nested")).FullName, "Load.dtsx");
        var connectionPath = Path.Combine(projectDir, "Db.conmgr");
        File.WriteAllText(projectPath, """
            <Project xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
              <DeploymentModel>Project</DeploymentModel>
              <DeploymentModelSpecificContent><Manifest>
                <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="EncryptSensitiveWithPassword">
                  <SSIS:Properties><SSIS:Property SSIS:Name="Name">Credentials</SSIS:Property></SSIS:Properties>
                  <SSIS:Packages><SSIS:Package SSIS:Name="Nested\Load.dtsx" SSIS:EntryPoint="1" /></SSIS:Packages>
                  <SSIS:ConnectionManagers><SSIS:ConnectionManager SSIS:Name="Db.conmgr" /></SSIS:ConnectionManagers>
                </SSIS:Project>
              </Manifest></DeploymentModelSpecificContent>
            </Project>
            """);
        var projectPassword = Guid.NewGuid().ToString("N");
        var saved = Guid.NewGuid().ToString("N");
        var typed = Guid.NewGuid().ToString("N") + ";a=\"b\"";
        var packageOnly = Guid.NewGuid().ToString("N");
        var standalone = "\t" + Guid.NewGuid().ToString("N") + "\u00a0";
        var unrelated = Guid.NewGuid().ToString("N");
        var projectConnection = new ConnectionManagerDocument
        {
            DtsId = id, ObjectName = "Db", CreationName = "OLEDB", ConnectionString = sql + "Pwd=" + saved + ";"
        };
        var encrypted = SsisPasswordCryptoProvider.Instance.EncryptConnectionManagerXml(
            ConnectionManagerSerializer.Write(projectConnection), projectPassword, SsisProtectionLevel.EncryptSensitiveWithPassword);
        if (encrypted.Contains(saved, StringComparison.Ordinal)) throw new InvalidOperationException("Unencrypted fixture.");
        File.WriteAllText(connectionPath, encrypted);
        // Deliberately reuse the project manager's ID. A package slot is scoped to its project-relative path.
        var package = new DtsxPackage { ObjectName = "Load", ProtectionLevel = SsisProtectionLevel.DontSaveSensitive };
        package.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = id, ObjectName = "Local", CreationName = "OLEDB", ConnectionString = sql
        });
        var source = DtsxSerializer.Write(package);
        File.WriteAllText(packagePath, source);
        dispatcher.State.SetProjectPassword(session, key, projectPassword);
        void Set(string projectKey, string? relativePackagePath, string value) =>
            dispatcher.State.SetSecret(session, projectKey, "connectionPassword",
                SsisConnectionSecretHelper.SecretSlotOwnerId(relativePackagePath is null ? "project" : "package", id, relativePackagePath),
                "Password", value);
        Set(key, "Nested/Load.dtsx", packageOnly);
        Set("standalone:load", "Credentials/Nested/Load.dtsx", standalone);

        static async Task<string> SqlPassword(ConnectionManagerDocument connection)
        {
            await using var manager = new SsisEngineConnectionManager([connection]);
            var resolved = manager.Resolve(connection.ObjectName);
            return new SqlConnectionStringBuilder(resolved.ConnectionString).Password;
        }

        async Task<(string Project, string Package)> Build(bool live, bool forLocalDotNet)
        {
            var args = JsonSerializer.SerializeToElement(new
            {
                rootPath = root, packagePath, projectPath, solutionSessionId = session, projectKey = key, forLocalDotNet,
                compiledScripts = Array.Empty<SsisStudioCompiledScriptRefDto>(), useConnectionPasswords = live
            }, json);
            var result = (SsisStudioBuildValidationProjectStreamResult)await dispatcher.DispatchAsync(
                "ssisStudio.diagnostics.buildValidationProjectStream", args, json, CancellationToken.None);
            using var zip = new ZipArchive(new MemoryStream(Convert.FromBase64String(result.IspacBase64!)), ZipArchiveMode.Read);
            string Read(string entry)
            {
                using var reader = new StreamReader(zip.GetEntry(entry)!.Open());
                return reader.ReadToEnd();
            }
            var xml = Read("Load.dtsx");
            check(!xml.Contains(unrelated, StringComparison.Ordinal),
                "Restoring a SQL password does not restore unrelated credentials or sensitive parameters");
            return (await SqlPassword(ConnectionManagerSerializer.Parse(Read("Db.conmgr"))),
                await SqlPassword(DtsxSerializer.Parse(xml).ConnectionManagers.Single()));
        }

        var local = await Build(live: true, forLocalDotNet: true);
        check(local.Project == saved, "Run restores the decrypted OLE DB password in the SQL client connection");
        check(local.Package == packageOnly, "Run restores a session-only package password under its nested path");
        Set(key, null, typed);
        var windows = await Build(live: true, forLocalDotNet: false);
        check(windows.Project == typed && windows.Package == packageOnly,
            "Windows Run prefers the current quoted password without overwriting the package slot");
        var editor = await Build(live: false, forLocalDotNet: false);
        check(editor == ("", ""), "Editor project streams retain ServerStorage credential stripping");

        async Task<string> ReadStandalone(string projectKey, bool live)
        {
            var args = JsonSerializer.SerializeToElement(new
            {
                rootPath = root, packagePath, solutionSessionId = session, projectKey,
                compiledScripts = Array.Empty<SsisStudioCompiledScriptRefDto>(), useConnectionPasswords = live
            }, json);
            var result = (SsisStudioReadPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.readPackageXml", args, json, CancellationToken.None);
            return await SqlPassword(DtsxSerializer.Parse(result.PackageXml).ConnectionManagers.Single());
        }
        check(await ReadStandalone("standalone:load", live: true) == standalone,
            "Standalone Run preserves leading and trailing whitespace in its own session password");
        check(await ReadStandalone(key, live: true) == "" && await ReadStandalone("standalone:load", live: false) == "",
            "A different project or an editor read cannot pick up a standalone password");
        check(File.ReadAllText(connectionPath) == encrypted && File.ReadAllText(packagePath) == source
            && !Directory.Exists(Path.Combine(projectDir, "bin")), "Run keeps credentials off disk");

        // SSIS stores several credentials as DTS:Password elements, distinguished by DTS:Name.
        // The first one here is an access token. It must never become a SQL login password.
        package.ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithPassword;
        package.ConnectionManagers[0].DtsId = "{ABCD0001-0000-0000-0000-000000000018}";
        package.ConnectionManagers[0].ConnectionString = sql + "AccessToken=" + unrelated + ";Password=" + saved + ";";
        package.PackageParameters.Add(new DtsxPackageParameter { ObjectName = "Private", Sensitive = true, Value = unrelated });
        var protectedXml = SsisPasswordCryptoProvider.Instance.EncryptPackageXml(
            DtsxSerializer.Write(package), projectPassword, package.ProtectionLevel);
        if (protectedXml.Contains(saved, StringComparison.Ordinal) || protectedXml.Contains(unrelated, StringComparison.Ordinal))
            throw new InvalidOperationException("Unencrypted fixture.");
        File.WriteAllText(packagePath, protectedXml);
        var unlocked = await Build(live: true, forLocalDotNet: true);
        check(unlocked.Package == saved, "Run restores only the primary password from the unlocked package");
        using var output = new MemoryStream();
        IspacBuilder.BuildToStream(new IspacBuildRequest(root, projectPath, SourcePassword: projectPassword,
            ProtectionLevelOverride: SsisProtectionLevel.ServerStorage), output);
        output.Position = 0;
        using var export = new ZipArchive(output, ZipArchiveMode.Read);
        foreach (var entry in export.Entries)
        {
            using var reader = new StreamReader(entry.Open());
            var text = reader.ReadToEnd();
            check(!text.Contains(saved, StringComparison.Ordinal) && !text.Contains(unrelated, StringComparison.Ordinal),
                "Ordinary ServerStorage builds still exclude credentials from every entry");
        }
    }

    private static async Task CheckRunScriptsAsync(Action<bool, string> check, JsonSerializerOptions json,
        SsisStudioDispatcher dispatcher, string root, string projectPath, string packagePath)
    {
        const string name = "ST_8c77ef920384441fa19a61815f446af9";
        const string id = "{6352C22E-8458-41A6-8AD6-FB6165FC78E8}";
        const string source = """
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="Main" DTS:ProtectionLevel="0">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.ScriptTask" DTS:ObjectName="Check outcome" DTS:DTSID="{6352C22E-8458-41A6-8AD6-FB6165FC78E8}">
                  <DTS:ObjectData><ScriptProject Name="ST_8c77ef920384441fa19a61815f446af9" Language="CSharp" /></DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;
        File.WriteAllText(packagePath, source);
        var assembly = Path.Combine(root, name + ".dll");
        byte[] payload = [0x4d, 0x5a, 0x12, 0x34];
        File.WriteAllBytes(assembly, payload);
        var compiled = new SsisStudioCompiledScriptRefDto("Main.dtsx", id, assembly, "TierA", name,
            AssemblySha256: Convert.ToHexStringLower(SHA256.HashData(payload)));

        async Task<string> Snapshot(bool project, SsisStudioCompiledScriptRefDto[] inputs, bool forLocalDotNet = false,
            bool expectIsolation = true, bool? expectChild = null)
        {
            if (!project)
            {
                var args = JsonSerializer.SerializeToElement(new { rootPath = root, packagePath, forLocalDotNet, compiledScripts = inputs }, json);
                var read = (SsisStudioReadPackageXmlResult)await dispatcher.DispatchAsync(
                    "ssisStudio.readPackageXml", args, json, CancellationToken.None);
                check(read.RequiresIsolatedWindowsHost == expectIsolation,
                    $"Standalone snapshot identifies whether to start a fresh Windows host ({expectIsolation})");
                return read.PackageXml;
            }
            var build = JsonSerializer.SerializeToElement(new { rootPath = root, packagePath, projectPath, forLocalDotNet, compiledScripts = inputs }, json);
            var result = (SsisStudioBuildValidationProjectStreamResult)await dispatcher.DispatchAsync(
                "ssisStudio.diagnostics.buildValidationProjectStream", build, json, CancellationToken.None);
            check(result.RequiresIsolatedWindowsHost == expectIsolation,
                $"Project snapshot identifies whether to start a fresh Windows host ({expectIsolation})");
            using var zip = new ZipArchive(new MemoryStream(Convert.FromBase64String(result.IspacBase64!)), ZipArchiveMode.Read);
            if (expectChild is { } included)
                check((zip.GetEntry("Child.dtsx") is not null) == included,
                    $"The Windows snapshot includes the scripted sibling only when called ({included})");
            using var reader = new StreamReader(zip.GetEntry("Main.dtsx")!.Open());
            return reader.ReadToEnd();
        }

        foreach (var project in new[] { true, false })
        {
            var kind = project ? "project" : "standalone";
            var refused = false;
            try { await Snapshot(project, []); }
            catch (RequestException e) when (e.Message.Contains("Check outcome", StringComparison.Ordinal)) { refused = true; }
            check(refused, $"Run and Validate refuse a {kind} Script Task without a binary and identify the task");
            var snapshot = DtsxSerializer.Parse(await Snapshot(project, [compiled]));
            var script = ScriptTaskProjectCodec.Read(snapshot.Executables.Single());
            check(script.BinaryItems.SingleOrDefault()?.Bytes.SequenceEqual(payload) == true,
                $"Run and Validate inject the compiled assembly into the {kind} snapshot");
            check(script.ProjectItems.Any(item => !string.IsNullOrWhiteSpace(item.Content)),
                $"The {kind} snapshot includes a project item so ManagedDTS actually invokes the Script Task");
            check(File.ReadAllText(packagePath) == source, $"Preparing a {kind} script does not change the Clean Git package");
        }

        File.WriteAllBytes(assembly, [1, 2, 3]);
        try
        {
            await Snapshot(true, [compiled]);
            check(false, "A replaced DLL cannot enter the project snapshot");
        }
        catch (RequestException e)
        {
            check(e.Message.Contains("changed", StringComparison.Ordinal), "The snapshot checks the bytes read, including concurrent replacements");
        }
        File.WriteAllBytes(assembly, payload);

        // Hybrid Split starts with a Windows snapshot, then dispatches portable tasks locally.
        var overridden = XDocument.Parse(source);
        overridden.Descendants().Single(e => e.Name.LocalName == "ScriptProject").SetAttributeValue("TierBAssemblyPath", "old.dll");
        File.WriteAllText(packagePath, overridden.ToString());
        try
        {
            await Snapshot(true, [compiled]);
            check(false, "An explicit DLL override must not replace the compiled script in a hybrid run");
        }
        catch (RequestException e)
        {
            check(e.Message.Contains("TierBAssemblyPath", StringComparison.Ordinal), "Hybrid Split identifies conflicting script assembly overrides");
        }
        File.WriteAllText(packagePath, source);

        // A broken external manifest must not turn an old Mixed Team assembly into the current build.
        var mixed = await Snapshot(false, [compiled]);
        File.WriteAllText(packagePath, mixed);
        check((await Snapshot(false, [])).Contains("BinaryItem", StringComparison.Ordinal),
            "An embedded Script Task with no external source can still run");

        // An in-process child can run a script in its event handler even if the entry package
        // has no script and no external DLLs were passed to either snapshot handler.
        var safe = new DtsxPackage { ObjectName = "Main" };
        File.WriteAllText(packagePath, DtsxSerializer.Write(safe));
        await Snapshot(false, [], expectIsolation: false);
        await Snapshot(true, [], expectIsolation: false);
        var child = new DtsxPackage { ObjectName = "Child" };
        child.EventHandlers.Add(new DtsxEventHandler
        {
            EventName = "OnPostExecute",
            Executables = [DtsxSerializer.Parse(mixed).Executables.Single()]
        });
        var childPath = Path.Combine(Path.GetDirectoryName(packagePath)!, "Child.dtsx");
        File.WriteAllText(childPath, DtsxSerializer.Write(child, DtsxSaveMode.MixedTeam));
        var originalProject = File.ReadAllText(projectPath);
        var manifest = XDocument.Parse(originalProject);
        var entry = manifest.Descendants().Single(e => e.Name.LocalName == "Package");
        var ns = entry.Name.Namespace;
        entry.AddAfterSelf(new XElement(entry.Name, new XAttribute(ns + "Name", "Child.dtsx"), new XAttribute(ns + "EntryPoint", "0")));
        File.WriteAllText(projectPath, manifest.ToString());
        await Snapshot(true, [], expectIsolation: false, expectChild: false);
        await Snapshot(false, [], expectIsolation: false);

        // Check the handler alone as well. An Execute Package Task itself requires isolation.
        File.WriteAllText(packagePath, File.ReadAllText(childPath));
        await Snapshot(false, []);
        var caller = new DtsxPackage { ObjectName = "Main" };
        caller.Executables.Add(new DtsxExecutable
        {
            ObjectName = "Run child", CreationName = "Microsoft.ExecutePackageTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                new XElement("ExecutePackageTask", new XAttribute("UseProjectReference", "True"),
                    new XAttribute("PackageName", "Child.dtsx")))
        });
        File.WriteAllText(packagePath, DtsxSerializer.Write(caller));
        await Snapshot(true, [], expectChild: true);
        File.WriteAllText(projectPath, originalProject);
        File.Delete(childPath);

        // The editor's graph traversal stops after 32 containers, but the runtime can go deeper.
        var nested = safe.Executables;
        for (var depth = 0; depth < 36; depth++)
        {
            var sequence = new DtsxExecutable { ObjectName = $"Level {depth}", CreationName = "STOCK:SEQUENCE" };
            nested.Add(sequence);
            nested = sequence.Executables;
        }
        nested.Add(new DtsxExecutable { ObjectName = "Run external child", CreationName = "Microsoft.ExecutePackageTask" });
        File.WriteAllText(packagePath, DtsxSerializer.Write(safe));
        await Snapshot(false, []);

        var component = new DtsxPipelineComponent
        {
            Id = "4", RefId = @"Package\Flow\Script", Name = "Script", ComponentClassId = "Microsoft.ManagedComponentHost"
        };
        const string componentName = "SC_8c77ef920384441fa19a61815f446af9";
        var scriptComponent = new ScriptComponentProject { VstaProjectName = componentName, Language = "CSharp" };
        scriptComponent.BinaryItems.Add(new SsisScriptBinaryItem(componentName + ".dll", payload));
        ScriptComponentCodec.Write(component, scriptComponent);
        var flow = new DtsxExecutable
        {
            ObjectName = "Flow", CreationName = "Microsoft.Pipeline", ExecutableType = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Components = [component] }
        };
        var pipeline = new DtsxPackage { ObjectName = "Main", Executables = [flow] };
        File.WriteAllText(packagePath, DtsxSerializer.Write(pipeline, DtsxSaveMode.MixedTeam));
        await Snapshot(false, []);

        var unrelated = XDocument.Parse(mixed);
        unrelated.Descendants().Single(e => e.Name.LocalName == "BinaryItem").SetAttributeValue("Name", "Helper.dll");
        unrelated.Descendants().Single(e => e.Name.LocalName == "ProjectItem").Remove();
        File.WriteAllText(packagePath, unrelated.ToString());
        check((await Snapshot(true, [], forLocalDotNet: true)).Contains("Helper.dll", StringComparison.Ordinal),
            "Local .NET can load a legacy script from a separately named embedded DLL without VSTA sources");
        try
        {
            await Snapshot(false, []);
            check(false, "An unrelated assembly is not a valid Script Task");
        }
        catch (RequestException e)
        {
            check(e.Message.Contains("Check outcome", StringComparison.Ordinal), "A helper DLL alone does not satisfy the Script Task preflight");
        }
        File.WriteAllText(packagePath, mixed);
        var layout = new VariaLayoutSidecar { PackageName = "Main" };
        layout.Scripts[id] = new VariaScriptBinding("scriptTask", id, name, "scripts/Main/Check outcome");
        VariaLayoutSerializer.SaveFile(root, packagePath, layout);
        try
        {
            await Snapshot(true, []);
            check(false, "A missing external manifest must not run the stale embedded assembly");
        }
        catch (RequestException e)
        {
            check(e.Message.Contains("Check outcome", StringComparison.Ordinal), "A missing script manifest identifies the task instead of running its old assembly");
        }
        File.Delete(VariaLayoutSerializer.GetSidecarContainedPath(root, packagePath));
        File.WriteAllText(packagePath, source);
        var read = JsonSerializer.SerializeToElement(new { rootPath = root, packagePath }, json);
        var original = (SsisStudioReadPackageXmlResult)await dispatcher.DispatchAsync(
            "ssisStudio.readPackageXml", read, json, CancellationToken.None);
        check(!original.PackageXml.Contains("BinaryItem", StringComparison.Ordinal), "Script-free editor reads still allow an unfinished Script Task");
    }

    private static async Task CheckExecutionPackagesAsync(Action<bool, string> check, JsonSerializerOptions json,
        SsisStudioDispatcher dispatcher, string root, string projectTemplate)
    {
        var dir = Path.Combine(root, "ProjectCalls");
        Directory.CreateDirectory(dir);
        var projectPath = Path.Combine(dir, "Calls.dtproj");
        var packagePath = Path.Combine(dir, "Main.dtsx");
        File.WriteAllText(projectPath, File.ReadAllText(projectTemplate).Replace("</SSIS:Packages>", """
            <SSIS:Package SSIS:Name="Child.dtsx" SSIS:EntryPoint="0" />
            <SSIS:Package SSIS:Name="Leaf.dtsx" SSIS:EntryPoint="0" />
            <SSIS:Package SSIS:Name="Unrelated.dtsx" SSIS:EntryPoint="0" />
            </SSIS:Packages>
            """, StringComparison.Ordinal));
        static string Call(string name, string extra = "") => $"""
            <DTS:Executable DTS:CreationName="Microsoft.ExecutePackageTask" DTS:ObjectName="Call">
              {extra}
              <DTS:ObjectData><ExecutePackageTask UseProjectReference="True" PackageName="{name}"/></DTS:ObjectData>
            </DTS:Executable>
            """;
        void Save(string name, string body) => File.WriteAllText(Path.Combine(dir, name + ".dtsx"), $"""
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="{name}" DTS:ProtectionLevel="0">
              <DTS:Executables>{body}</DTS:Executables>
            </DTS:Executable>
            """);
        Save("Main", Call("CHILD.dtsx") + """
            <DTS:Executable DTS:CreationName="Microsoft.ExecutePackageTask" DTS:ObjectName="External">
              <DTS:ObjectData><ExecutePackageTask><Connection>FileCM</Connection></ExecutePackageTask></DTS:ObjectData>
            </DTS:Executable>
            """);
        Save("Child", $"""
            <DTS:Executable DTS:CreationName="STOCK:SEQUENCE" DTS:ObjectName="Container">
              <DTS:EventHandlers><DTS:EventHandler DTS:EventName="OnError">
                <DTS:Executables>{Call("Leaf.dtsx")}</DTS:Executables>
              </DTS:EventHandler></DTS:EventHandlers>
            </DTS:Executable>
            """);
        Save("Leaf", Call("Main.dtsx")); // discovery terminates on a cycle
        Save("Unrelated", """
            <DTS:Executable DTS:ExecutableType="Microsoft.ScriptTask" DTS:ObjectName="Broken" DTS:DTSID="{A8233E90-4455-411B-B234-8A65792900DF}">
              <DTS:ObjectData><ScriptProject Name="ST_broken" Language="CSharp"/></DTS:ObjectData>
            </DTS:Executable>
            """);
        var inspect = (SsisStudioScriptsInspectResult)await dispatcher.DispatchAsync("ssisStudio.scripts.inspect",
            JsonSerializer.SerializeToElement(new { rootPath = root, packagePath }, json), json, CancellationToken.None);
        check(inspect.ProjectCalls is ["CHILD.dtsx"], "Script inspection includes project calls from packages with no scripts");
        async Task<ZipArchive> Snapshot(bool forLocalDotNet)
        {
            var args = JsonSerializer.SerializeToElement(new { rootPath = root, packagePath, projectPath, forLocalDotNet,
                compiledScripts = Array.Empty<SsisStudioCompiledScriptRefDto>() }, json);
            var result = (SsisStudioBuildValidationProjectStreamResult)await dispatcher.DispatchAsync(
                "ssisStudio.diagnostics.buildValidationProjectStream", args, json, CancellationToken.None);
            return new ZipArchive(new MemoryStream(Convert.FromBase64String(result.IspacBase64!)), ZipArchiveMode.Read);
        }
        foreach (var local in new[] { false, true })
        {
            using var zip = await Snapshot(local);
            check(zip.GetEntry("Main.dtsx") is not null && zip.GetEntry("Child.dtsx") is not null
                && zip.GetEntry("Leaf.dtsx") is not null && zip.GetEntry("Unrelated.dtsx") is null,
                $"Execution snapshot follows transitive calls in event handlers, excluding a broken sibling (Local .NET: {local})");
        }
        foreach (var call in new[] { Call("Unrelated.dtsx"), Call("Main.dtsx", """<DTS:PropertyExpression DTS:Name="PackageName">@[User::Chosen]</DTS:PropertyExpression>""") })
        {
            Save("Leaf", call);
            var refused = false;
            try { using var zip = await Snapshot(true); }
            catch (RequestException e) when (e.Message.Contains("Broken", StringComparison.Ordinal)) { refused = true; }
            check(refused, "An explicitly called or dynamically reachable package still requires the correct compiled script");
        }
    }

    private static async Task CheckBackendDiagnosticsHandlersAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-diag-rpc-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            using var dispatcher = new SsisStudioDispatcher();
            var sessionId = dispatcher.State.CreateOrGetSession("diag-session-1");

            // 1. Create a standard project (DontSaveSensitive) and verify lintPackage + buildValidationProjectStream.
            var projDir = Path.Combine(tempRoot, "DemoProj");
            Directory.CreateDirectory(projDir);
            var dtprojPath = Path.Combine(projDir, "DemoProj.dtproj");
            var pkgPath = Path.Combine(projDir, "Main.dtsx");

            File.WriteAllText(dtprojPath, @"<?xml version=""1.0"" encoding=""utf-8""?>
<Project xmlns=""http://schemas.microsoft.com/developer/msbuild/2003"">
  <DeploymentModel>Project</DeploymentModel>
  <DeploymentModelSpecificContent>
    <Manifest>
      <SSIS:Project xmlns:SSIS=""www.microsoft.com/SqlServer/SSIS"" SSIS:ProtectionLevel=""EncryptSensitiveWithUserKey"">
        <SSIS:Properties>
          <SSIS:Property SSIS:Name=""ID"">{ABCD0001-0000-0000-0000-000000000001}</SSIS:Property>
          <SSIS:Property SSIS:Name=""Name"">DemoProj</SSIS:Property>
          <SSIS:Property SSIS:Name=""TargetServerVersion"">160</SSIS:Property>
        </SSIS:Properties>
        <SSIS:Packages>
          <SSIS:Package SSIS:Name=""Main.dtsx"" SSIS:EntryPoint=""1"" />
        </SSIS:Packages>
        <SSIS:ConnectionManagers />
      </SSIS:Project>
    </Manifest>
  </DeploymentModelSpecificContent>
</Project>", Encoding.UTF8);

            File.WriteAllText(pkgPath, @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""Main"" DTS:DTSID=""{ABCD0001-0000-0000-0000-000000000002}"" DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""T1"" DTS:Disabled=""True"" DTS:DTSID=""{ABCD0001-0000-0000-0000-000000000003}"" />
  </DTS:Executables>
</DTS:Executable>", Encoding.UTF8);

            // Lint package via RPC (works in Restricted Mode without trust!).
            var lintParams = JsonSerializer.SerializeToElement(new
            {
                rootPath = tempRoot,
                projectPath = dtprojPath,
                packagePath = pkgPath,
                solutionSessionId = sessionId,
                projectKey = "demo-key"
            }, json);
            var lintObj = (SsisStudioLintPackageResult)await dispatcher.DispatchAsync("ssisStudio.diagnostics.lintPackage", lintParams, json, CancellationToken.None);
            check(lintObj.PackageName == "Main", "ssisStudio.diagnostics.lintPackage returns packageName");
            check(lintObj.Diagnostics.Any(d => d.Code == "SSIS007"), "RPC lintPackage detects SSIS007 protection-level drift");
            check(lintObj.Diagnostics.Any(d => d.Code == "SSIS012"), "RPC lintPackage detects SSIS012 disabled task");

            // Build in-memory validation project stream: handles default SSDT EncryptSensitiveWithUserKey project without secrets and writes ZERO files to bin/!
            var buildParams = JsonSerializer.SerializeToElement(new
            {
                rootPath = tempRoot,
                projectPath = dtprojPath,
                packagePath = pkgPath,
                solutionSessionId = sessionId,
                projectKey = "demo-key"
            }, json);
            var streamRes = (SsisStudioBuildValidationProjectStreamResult)await dispatcher.DispatchAsync(
                "ssisStudio.diagnostics.buildValidationProjectStream", buildParams, json, CancellationToken.None);
            check(!streamRes.Chunked && !string.IsNullOrEmpty(streamRes.IspacBase64), "Inline validation project stream returned base64 .ispac");
            check(!Directory.Exists(Path.Combine(projDir, "bin")), "buildValidationProjectStream writes ZERO bin/ artifacts to disk");
            var ispacBytes = Convert.FromBase64String(streamRes.IspacBase64!);
            check(Convert.ToHexStringLower(SHA256.HashData(ispacBytes)) == streamRes.Sha256, "Inline stream SHA-256 matches");
            using (var ms = new MemoryStream(ispacBytes))
            using (var zip = new ZipArchive(ms, ZipArchiveMode.Read))
            {
                var manifestEntry = zip.GetEntry("@Project.manifest");
                check(manifestEntry is not null, "Validation .ispac contains @Project.manifest");
                using var sr = new StreamReader(manifestEntry!.Open(), Encoding.UTF8);
                var manifestXml = sr.ReadToEnd();
                check(manifestXml.Contains("ServerStorage", StringComparison.Ordinal), "Validation .ispac uses ProtectionLevelOverride=ServerStorage");
                check(zip.GetEntry("Main.dtsx") is not null, "Validation .ispac contains Main.dtsx");
            }

            await CheckRunScriptsAsync(check, json, dispatcher, tempRoot, dtprojPath, pkgPath);
            await CheckRunConnectionPasswordsAsync(check, json, dispatcher, tempRoot, sessionId);
            await CheckExecutionPackagesAsync(check, json, dispatcher, tempRoot, dtprojPath);

            // 2. Test bounded chunked-read sibling by padding a package past the minimum 64 KiB inline threshold.
            var paddedPkg = Path.Combine(projDir, "Main.dtsx");
            var largeDesc = new string('A', 90_000);
            File.WriteAllText(paddedPkg, $@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""Main"" DTS:Description=""{largeDesc}"" DTS:DTSID=""{{ABCD0001-0000-0000-0000-000000000002}}"" DTS:ProtectionLevel=""0"" />", Encoding.UTF8);

            // Note: deflate compresses repeated 'A' tightly, so use pseudo-random deterministic base64 text to exceed 64 KiB compressed!
            var rngBytes = new byte[80_000];
            new Random(42).NextBytes(rngBytes);
            var incompressibleDesc = Convert.ToBase64String(rngBytes);
            File.WriteAllText(paddedPkg, $@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""Main"" DTS:Description=""{incompressibleDesc}"" DTS:DTSID=""{{ABCD0001-0000-0000-0000-000000000002}}"" DTS:ProtectionLevel=""0"" />", Encoding.UTF8);

            var chunkedBuildParams = JsonSerializer.SerializeToElement(new
            {
                rootPath = tempRoot,
                projectPath = dtprojPath,
                packagePath = paddedPkg,
                solutionSessionId = sessionId,
                projectKey = "demo-key",
                inlineMaxBytes = 64 * 1024
            }, json);
            var chunkedRes = (SsisStudioBuildValidationProjectStreamResult)await dispatcher.DispatchAsync(
                "ssisStudio.diagnostics.buildValidationProjectStream", chunkedBuildParams, json, CancellationToken.None);
            check(chunkedRes.Chunked && !string.IsNullOrEmpty(chunkedRes.StreamId) && chunkedRes.ChunkCount >= 1,
                "buildValidationProjectStream returns chunked handle when stream exceeds inlineMaxBytes");

            using var assembled = new MemoryStream();
            for (var i = 0; i < chunkedRes.ChunkCount!.Value; i++)
            {
                var chunkParams = JsonSerializer.SerializeToElement(new { streamId = chunkedRes.StreamId, chunkIndex = i }, json);
                var chunk = (SsisStudioReadValidationStreamChunkResult)await dispatcher.DispatchAsync(
                    "ssisStudio.diagnostics.readValidationProjectStreamChunk", chunkParams, json, CancellationToken.None);
                var bytes = Convert.FromBase64String(chunk.DataBase64);
                assembled.Write(bytes, 0, bytes.Length);
            }
            var assembledBytes = assembled.ToArray();
            check(assembledBytes.Length == chunkedRes.TotalBytes
                && Convert.ToHexStringLower(SHA256.HashData(assembledBytes)) == chunkedRes.Sha256,
                "Chunked validation stream reassembles with exact byte length and SHA-256");

            // After reading all chunks, stream is auto-evicted & zeroed (subsequent read returns NOT_FOUND).
            var evicted = false;
            try
            {
                var replayParams = JsonSerializer.SerializeToElement(new { streamId = chunkedRes.StreamId, chunkIndex = 0 }, json);
                await dispatcher.DispatchAsync("ssisStudio.diagnostics.readValidationProjectStreamChunk", replayParams, json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "NOT_FOUND") { evicted = true; }
            check(evicted, "Chunked validation stream is auto-zeroed and evicted after final chunk");

            // 3. Fail closed on actual DPAPI UserKey <EncryptedData> payload via EnsureNoDpapiPayload.
            File.WriteAllText(paddedPkg, @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""Main"" DTS:ProtectionLevel=""1"">
  <DTS:ConnectionManagers>
    <DTS:ConnectionManager DTS:ObjectName=""DpapiConn"" DTS:CreationName=""OLEDB"">
      <DTS:ObjectData>
        <DTS:ConnectionManager DTS:ConnectionString=""Data Source=srv;"">
          <DTS:Password DTS:Sensitive=""1""><EncryptedData><CipherData><CipherValue>AAAA</CipherValue></CipherData></EncryptedData></DTS:Password>
        </DTS:ConnectionManager>
      </DTS:ObjectData>
    </DTS:ConnectionManager>
  </DTS:ConnectionManagers>
</DTS:Executable>", Encoding.UTF8);

            var dpapiBlocked = false;
            try
            {
                await dispatcher.DispatchAsync("ssisStudio.diagnostics.buildValidationProjectStream", buildParams, json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel) { dpapiBlocked = true; }
            check(dpapiBlocked, "buildValidationProjectStream fails closed on actual DPAPI <EncryptedData> payload");

            // 4. Fail closed on locked password-protected project, and succeed once unlocked in SsisStudioWorkspaceState!
            const string projPwd = "UnlockValidation#2026!";
            var encryptedPkg = SsisPasswordCryptoProvider.Instance.EncryptPackageXml(
                @"<?xml version=""1.0""?><DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""Main"" DTS:ProtectionLevel=""3"" />",
                projPwd.AsSpan(),
                SsisProtectionLevel.EncryptAllWithPassword);
            File.WriteAllText(paddedPkg, encryptedPkg, Encoding.UTF8);

            var lockedBlocked = false;
            try
            {
                await dispatcher.DispatchAsync("ssisStudio.diagnostics.buildValidationProjectStream", buildParams, json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == IspacLimits.LockedProjectErrorCode) { lockedBlocked = true; }
            check(lockedBlocked, "buildValidationProjectStream fails closed on locked password-protected project");

            dispatcher.State.SetProjectPassword(sessionId, "demo-key", projPwd);
            var unlockedRes = (SsisStudioBuildValidationProjectStreamResult)await dispatcher.DispatchAsync(
                "ssisStudio.diagnostics.buildValidationProjectStream", buildParams, json, CancellationToken.None);
            check(!string.IsNullOrEmpty(unlockedRes.IspacBase64), "buildValidationProjectStream decrypts unlocked password project via SsisStudioWorkspaceState");

            // 5. Offline lintPackage handles a DPAPI EncryptAllWithUserKey <EncryptedData> .dtproj gracefully without throwing.
            File.WriteAllText(dtprojPath, @"<?xml version=""1.0""?><EncryptedData Type=""http://www.w3.org/2001/04/xmlenc#Element"" xmlns=""http://www.w3.org/2001/04/xmlenc#""><CipherData><CipherValue>DPAPI_USERKEY_BYTES</CipherValue></CipherData></EncryptedData>", Encoding.UTF8);
            File.WriteAllText(paddedPkg, @"<?xml version=""1.0""?><DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""Main"" DTS:ProtectionLevel=""0"" />", Encoding.UTF8);
            var dpapiLintRes = (SsisStudioLintPackageResult)await dispatcher.DispatchAsync(
                "ssisStudio.diagnostics.lintPackage", lintParams, json, CancellationToken.None);
            check(dpapiLintRes.PackageName == "Main", "lintPackage succeeds gracefully when owning .dtproj is DPAPI EncryptAllWithUserKey <EncryptedData>");
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }
}
