using System.Diagnostics;
using System.IO.Compression;
using System.Text;
using System.Xml.Linq;
using Varia.Backend.Ssis;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Blueprints;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.DataFlow;
using Varia.Ssis.Core.Diagnostics;
using Varia.Ssis.Core.Diff;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Core.Packaging;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.Core.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Regression suite for PR 1 (Varia.Ssis.Core &amp; Varia.Backend/Ssis) audit findings:
/// P0-04, P1-49, P1-50, P1-51, P1-52, P1-53, P1-27, P1-28, P2-06, P1-36, P2-26, P2-28, and P2-34.
/// </summary>
internal static class SsisCoreAuditChecks
{
    public const string Argument = "--ssis-core-audit-checks";

    public static async Task RunAsync(Action<bool, string> check)
    {
        CheckP004ConnectionSanitizersAndCrypto(check);
        CheckP149InputColumnCachedAttributesOnly(check);
        CheckP150LosslessProjectSolutionAndParamsRoundtrip(check);
        CheckP151IspacBuilderAndExtractor(check);
        CheckP152CanonicalLineageAndBlueprintsAndVbScripts(check);
        CheckP153ExpressionEvaluatorFunctionsAndLexer(check);
        CheckP127SolutionSearchWholeWordAndProjectScope(check);
        CheckP128SemanticDiffEventHandlersVariablesOutputsConfigsAndEncryption(check);
        CheckP206PackageLinterPrecision(check);
        CheckP136AndP226LineageBoundedXmlAndTierBAdapter(check);
        await CheckP228ActionRaceOutputIdAndLineageTypeLeakageAsync(check);
        CheckP234TierBStagerEscapingModelsAndContractScanner(check);
    }

    private static XElement MakeColumnProperties(params (string Name, string Value)[] props) =>
        new("properties",
            props.Select(p => new XElement("property",
                new XAttribute("name", p.Name),
                new XAttribute("dataType", "System.String"),
                p.Value)));

    private static string? GetColumnProperty(DtsxPipelineColumn column, string name) =>
        column.UnknownElements
            .Where(e => e.Name.LocalName == "properties")
            .SelectMany(e => e.Elements())
            .FirstOrDefault(e => e.Name.LocalName == "property"
                && string.Equals(e.Attribute("name")?.Value, name, StringComparison.OrdinalIgnoreCase))
            ?.Value;

    // =========================================================================
    // P0-04: Unified brace-aware connection string sanitizer & crypto
    // =========================================================================
    private static void CheckP004ConnectionSanitizersAndCrypto(Action<bool, string> check)
    {
        const string braceConn = "Driver={SQL Server};Uid=sa;Pwd={my;sec}}ret;pass};AccessToken={tok;en}}1};ClientSecret=cs_123;SharedAccessKey=sak_456;BearerToken=bt_789;SharedAccessSignature=sig_012;Database=AppDb;";
        var stripped = ConnectionStringSanitizer.StripSensitiveKeys(braceConn);
        check(!stripped.Contains("my;sec", StringComparison.Ordinal)
            && !stripped.Contains("sec}}ret", StringComparison.Ordinal)
            && !stripped.Contains("pass}", StringComparison.Ordinal)
            && !stripped.Contains("tok;en", StringComparison.Ordinal)
            && !stripped.Contains("cs_123", StringComparison.Ordinal)
            && !stripped.Contains("sak_456", StringComparison.Ordinal)
            && !stripped.Contains("bt_789", StringComparison.Ordinal)
            && !stripped.Contains("sig_012", StringComparison.Ordinal)
            && stripped.Contains("Driver={SQL Server}", StringComparison.Ordinal)
            && stripped.Contains("Uid=sa", StringComparison.Ordinal)
            && stripped.Contains("Database=AppDb", StringComparison.Ordinal),
            "P0-04: ConnectionStringSanitizer.StripSensitiveKeys removes entire ODBC {...} brace-quoted secrets with ; and }} escapes and all sensitive keys");

        var redacted = ConnectionStringSanitizer.RedactSensitiveKeys(braceConn, "[Redacted]", out var anyRedacted);
        check(anyRedacted
            && !redacted.Contains("my;sec", StringComparison.Ordinal)
            && !redacted.Contains("pass}", StringComparison.Ordinal)
            && !redacted.Contains("tok;en", StringComparison.Ordinal)
            && redacted.Contains("Pwd=[Redacted]", StringComparison.Ordinal)
            && redacted.Contains("AccessToken=[Redacted]", StringComparison.Ordinal)
            && redacted.Contains("Database=AppDb", StringComparison.Ordinal),
            "P0-04: ConnectionStringSanitizer.RedactSensitiveKeys redacts brace-quoted secrets without leaking tails");

        var extractedOk = ConnectionStringSanitizer.TryExtractAndStripSensitiveKeys(braceConn, out var extracted, out var cleanAfterExtract);
        check(extractedOk
            && extracted.Any(p => p.Key.Equals("Pwd", StringComparison.OrdinalIgnoreCase) && p.Value == "my;sec}ret;pass")
            && extracted.Any(p => p.Key.Equals("AccessToken", StringComparison.OrdinalIgnoreCase) && p.Value == "tok;en}1")
            && !cleanAfterExtract.Contains("pass}", StringComparison.Ordinal)
            && !cleanAfterExtract.Contains("tok;en", StringComparison.Ordinal),
            "P0-04: TryExtractAndStripSensitiveKeys unescapes }} in {...} brace-quoted values and strips all sensitive keys");

        // Crypto: EncryptSensitiveWithPassword encrypts brace-quoted password & extra sensitive keys cleanly without leaking tail
        var crypto = SsisPasswordCryptoProvider.Instance;
        const string pw = "AuditPass!2026";
        var pkgWithBrace = $$"""
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:DTSID="{10000000-0000-0000-0000-000000000001}" DTS:ObjectName="BracePkg" DTS:ProtectionLevel="0">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[OdbcCm]" DTS:CreationName="ODBC" DTS:DTSID="{10000000-0000-0000-0000-000000000002}" DTS:ObjectName="OdbcCm">
                  <DTS:ObjectData>
                    <DTS:ConnectionManager DTS:ConnectionString="{{braceConn}}" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
            </DTS:Executable>
            """;
        var encryptedPkg = crypto.EncryptPackageXml(pkgWithBrace, pw, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        check(!encryptedPkg.Contains("my;sec", StringComparison.Ordinal)
            && !encryptedPkg.Contains("pass}", StringComparison.Ordinal)
            && !encryptedPkg.Contains("tok;en", StringComparison.Ordinal)
            && !encryptedPkg.Contains("cs_123", StringComparison.Ordinal)
            && !encryptedPkg.Contains("sak_456", StringComparison.Ordinal)
            && encryptedPkg.Contains("Driver={SQL Server}", StringComparison.Ordinal),
            "P0-04: EncryptPackageXml leaves zero plaintext tail from {...} brace-quoted passwords or sensitive keys");

        var decryptedPkg = crypto.DecryptPackageXml(encryptedPkg, pw);
        check(decryptedPkg.Contains("my;sec}ret;pass", StringComparison.Ordinal)
            && decryptedPkg.Contains("tok;en}1", StringComparison.Ordinal),
            "P0-04: DecryptPackageXml recovers full unescaped {...} brace-quoted secrets");

        // .conmgr encryption & DontSaveSensitive stripping of ServerPassword/ProxyPassword/FtpPassword/SmtpPassword
        const string conmgrXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:ConnectionManager xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="FtpCm" DTS:DTSID="{10000000-0000-0000-0000-000000000003}" DTS:CreationName="FTP">
              <DTS:ObjectData>
                <DTS:FtpConnection DTS:ServerName="ftp.example.com" DTS:ServerUserName="u" DTS:ServerPassword="FtpServerSecret!1" DTS:ProxyPassword="ProxySecret!2" DTS:FtpPassword="FtpSecret!3" DTS:SmtpPassword="SmtpSecret!4">
                  <DTS:ServerPassword>ElemServerSecret!5</DTS:ServerPassword>
                  <DTS:ProxyPassword>ElemProxySecret!6</DTS:ProxyPassword>
                  <DTS:FtpPassword>ElemFtpSecret!7</DTS:FtpPassword>
                  <DTS:SmtpPassword>ElemSmtpSecret!8</DTS:SmtpPassword>
                </DTS:FtpConnection>
              </DTS:ObjectData>
            </DTS:ConnectionManager>
            """;
        var encConmgr = crypto.EncryptConnectionManagerXml(conmgrXml, pw, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        check(!encConmgr.Contains("FtpServerSecret!1", StringComparison.Ordinal)
            && !encConmgr.Contains("ProxySecret!2", StringComparison.Ordinal)
            && !encConmgr.Contains("FtpSecret!3", StringComparison.Ordinal)
            && !encConmgr.Contains("SmtpSecret!4", StringComparison.Ordinal)
            && !encConmgr.Contains("ElemServerSecret!5", StringComparison.Ordinal)
            && !encConmgr.Contains("ElemProxySecret!6", StringComparison.Ordinal)
            && !encConmgr.Contains("ElemFtpSecret!7", StringComparison.Ordinal)
            && !encConmgr.Contains("ElemSmtpSecret!8", StringComparison.Ordinal),
            "P0-04: EncryptConnectionManagerXml encrypts both ServerPassword/ProxyPassword/FtpPassword/SmtpPassword attributes and elements");
        var decConmgr = crypto.DecryptConnectionManagerXml(encConmgr, pw);
        check(decConmgr.Contains("FtpServerSecret!1", StringComparison.Ordinal)
            && decConmgr.Contains("ProxySecret!2", StringComparison.Ordinal)
            && decConmgr.Contains("FtpSecret!3", StringComparison.Ordinal)
            && decConmgr.Contains("SmtpSecret!4", StringComparison.Ordinal)
            && !decConmgr.Contains("ElemServerSecret!5", StringComparison.Ordinal)
            && !decConmgr.Contains("ElemProxySecret!6", StringComparison.Ordinal)
            && !decConmgr.Contains("ElemFtpSecret!7", StringComparison.Ordinal)
            && !decConmgr.Contains("ElemSmtpSecret!8", StringComparison.Ordinal),
            "P0-04 / UI-510: DecryptConnectionManagerXml recovers updated ServerPassword, ProxyPassword, FtpPassword, and SmtpPassword attribute secrets");

        // Attribute-only sensitive password attributes on .conmgr and package-level .dtsx FTP/HTTP/SMTP connections
        const string attrOnlyConmgrXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:ConnectionManager xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="AttrFtpCm" DTS:DTSID="{10000000-0000-0000-0000-000000000033}" DTS:CreationName="FTP">
              <DTS:ObjectData>
                <DTS:FtpConnection DTS:ServerName="ftp.example.com" DTS:ServerUserName="u" DTS:ServerPassword="AttrServerSecret!1" DTS:ProxyPassword="AttrProxySecret!2" DTS:FtpPassword="AttrFtpSecret!3" DTS:SmtpPassword="AttrSmtpSecret!4" />
              </DTS:ObjectData>
            </DTS:ConnectionManager>
            """;
        var encAttrConmgr = crypto.EncryptConnectionManagerXml(attrOnlyConmgrXml, pw, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        var decAttrConmgr = crypto.DecryptConnectionManagerXml(encAttrConmgr, pw);
        check(!encAttrConmgr.Contains("AttrServerSecret!1", StringComparison.Ordinal)
            && !encAttrConmgr.Contains("AttrProxySecret!2", StringComparison.Ordinal)
            && !encAttrConmgr.Contains("AttrFtpSecret!3", StringComparison.Ordinal)
            && !encAttrConmgr.Contains("AttrSmtpSecret!4", StringComparison.Ordinal)
            && decAttrConmgr.Contains("AttrServerSecret!1", StringComparison.Ordinal)
            && decAttrConmgr.Contains("AttrProxySecret!2", StringComparison.Ordinal)
            && decAttrConmgr.Contains("AttrFtpSecret!3", StringComparison.Ordinal)
            && decAttrConmgr.Contains("AttrSmtpSecret!4", StringComparison.Ordinal),
            "P0-04: EncryptConnectionManagerXml extracts, encrypts, and decrypts attribute-only ServerPassword/ProxyPassword/FtpPassword/SmtpPassword");

        const string pkgAttrFtpXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:DTSID="{10000000-0000-0000-0000-000000000034}" DTS:ObjectName="PkgFtp" DTS:ProtectionLevel="0">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[PkgFtpCm]" DTS:CreationName="FTP" DTS:DTSID="{10000000-0000-0000-0000-000000000035}" DTS:ObjectName="PkgFtpCm">
                  <DTS:ObjectData>
                    <DTS:FtpConnection DTS:ServerName="ftp.internal" DTS:ServerPassword="PkgAttrServer!1" DTS:ProxyPassword="PkgAttrProxy!2" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
            </DTS:Executable>
            """;
        var encPkgAttrFtp = crypto.EncryptPackageXml(pkgAttrFtpXml, pw, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        var decPkgAttrFtp = crypto.DecryptPackageXml(encPkgAttrFtp, pw);
        check(!encPkgAttrFtp.Contains("PkgAttrServer!1", StringComparison.Ordinal)
            && !encPkgAttrFtp.Contains("PkgAttrProxy!2", StringComparison.Ordinal)
            && decPkgAttrFtp.Contains("PkgAttrServer!1", StringComparison.Ordinal)
            && decPkgAttrFtp.Contains("PkgAttrProxy!2", StringComparison.Ordinal),
            "P0-04: EncryptPackageXml extracts, encrypts, and decrypts package-level connection password attributes");

        var strippedConmgr = ConnectionManagerSerializer.Write(ConnectionManagerSerializer.Parse(conmgrXml), stripSensitive: true);
        check(!strippedConmgr.Contains("FtpServerSecret!1", StringComparison.Ordinal)
            && !strippedConmgr.Contains("ProxySecret!2", StringComparison.Ordinal)
            && !strippedConmgr.Contains("FtpSecret!3", StringComparison.Ordinal)
            && !strippedConmgr.Contains("SmtpSecret!4", StringComparison.Ordinal)
            && !strippedConmgr.Contains("ElemServerSecret!5", StringComparison.Ordinal)
            && !strippedConmgr.Contains("ElemProxySecret!6", StringComparison.Ordinal)
            && !strippedConmgr.Contains("ElemFtpSecret!7", StringComparison.Ordinal)
            && !strippedConmgr.Contains("ElemSmtpSecret!8", StringComparison.Ordinal)
            && strippedConmgr.Contains("ftp.example.com", StringComparison.Ordinal),
            "P0-04: ConnectionManagerDocument.StripSensitive strips sensitive password attributes and elements");

        // Diff, Search, and BlueprintExporter all redact/strip brace-quoted secrets & expanded keys
        var diffRes = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtsx, null, pkgWithBrace, "BracePkg.dtsx");
        var diffDump = string.Join("\n", diffRes.Items.SelectMany(i => i.Properties).Select(p => $"{p.BeforeValue}|{p.AfterValue}"));
        check(!diffDump.Contains("my;sec", StringComparison.Ordinal)
            && !diffDump.Contains("pass}", StringComparison.Ordinal)
            && !diffDump.Contains("bt_789", StringComparison.Ordinal)
            && !diffDump.Contains("sig_012", StringComparison.Ordinal),
            "P0-04: SsisSemanticDiffEngine redacts {...} brace-quoted passwords and BearerToken/SharedAccessSignature");

        var searchRedacted = SsisSolutionSearchEngine.RedactInlineConnectionSecrets($"Conn: {braceConn}");
        check(!searchRedacted.Contains("my;sec", StringComparison.Ordinal)
            && !searchRedacted.Contains("pass}", StringComparison.Ordinal)
            && !searchRedacted.Contains("bt_789", StringComparison.Ordinal)
            && !searchRedacted.Contains("sig_012", StringComparison.Ordinal),
            "P0-04: SsisSolutionSearchEngine.RedactInlineConnectionSecrets redacts {...} brace-quoted secrets and expanded keys");

        var bpPkg = DtsxSerializer.Parse(pkgWithBrace);
        var bpTask = new DtsxExecutable
        {
            DtsId = "{10000000-0000-0000-0000-000000000009}",
            RefId = "Package\\SqlTask",
            ObjectName = "SqlTask",
            CreationName = "Microsoft.ExecuteSQLTask",
            ExecutableType = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                new XElement("Custom",
                    new XAttribute("ProxyPassword", "BpProxySecret!1"),
                    new XAttribute("ConnStr", braceConn),
                    new XElement(SsisNamespaces.Dts + "Property", new XAttribute(SsisNamespaces.Dts + "Name", "Password"), "NamespacedPropSecret!9"),
                    new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "ClientSecret"), "SsisPropSecret!10"))),
        };
        bpPkg.Executables.Add(bpTask);
        var bpExport = BlueprintExporter.ExportControlFlow(bpPkg, [bpTask.DtsId], new BlueprintExportOptions("BraceBp", "Test", "1.0.0"));
        check(!bpExport.FragmentXml.Contains("my;sec", StringComparison.Ordinal)
            && !bpExport.FragmentXml.Contains("pass}", StringComparison.Ordinal)
            && !bpExport.FragmentXml.Contains("BpProxySecret!1", StringComparison.Ordinal)
            && !bpExport.FragmentXml.Contains("bt_789", StringComparison.Ordinal)
            && !bpExport.FragmentXml.Contains("sig_012", StringComparison.Ordinal)
            && !bpExport.FragmentXml.Contains("NamespacedPropSecret!9", StringComparison.Ordinal)
            && !bpExport.FragmentXml.Contains("SsisPropSecret!10", StringComparison.Ordinal),
            "P0-04: BlueprintExporter strips {...} brace-quoted secrets, ProxyPassword/BearerToken/SharedAccessSignature, and namespaced DTS/SSIS sensitive Property elements");
    }

    // =========================================================================
    // P1-49: Exclusive cached* attributes on <inputColumn>
    // =========================================================================
    private static void CheckP149InputColumnCachedAttributesOnly(Action<bool, string> check)
    {
        var pkg = new DtsxPackage
        {
            ObjectName = "CachedAttrPkg",
            DtsId = "{20000000-0000-0000-0000-000000000001}",
        };
        var src = new DtsxPipelineComponent
        {
            Id = "1",
            RefId = "Package\\DFT\\Src",
            Name = "Src",
            ComponentClassId = "Microsoft.OLEDBSource",
            Outputs =
            [
                new DtsxComponentOutput
                {
                    Id = "10",
                    RefId = "Package\\DFT\\Src.Outputs[Out]",
                    Name = "Out",
                    OutputColumns =
                    [
                        new DtsxPipelineColumn
                        {
                            Id = "100",
                            RefId = "Package\\DFT\\Src.Outputs[Out].Columns[CustomerName]",
                            Name = "CustomerName",
                            LineageId = "100",
                            DataType = "wstr",
                            Length = 250,
                            CodePage = 1252,
                        },
                    ],
                },
            ],
        };
        var dest = new DtsxPipelineComponent
        {
            Id = "2",
            RefId = "Package\\DFT\\Dest",
            Name = "Dest",
            ComponentClassId = "Microsoft.OLEDBDestination",
            Inputs =
            [
                new DtsxComponentInput
                {
                    Id = "20",
                    RefId = "Package\\DFT\\Dest.Inputs[In]",
                    Name = "In",
                    InputColumns =
                    [
                        new DtsxPipelineColumn
                        {
                            Id = "200",
                            RefId = "Package\\DFT\\Dest.Inputs[In].Columns[CustomerName]",
                            Name = "CustomerName",
                            LineageId = "100",
                            DataType = "wstr",
                            Length = 50,
                            Precision = 10,
                            Scale = 2,
                            CodePage = 1252,
                            UnknownAttributes = new Dictionary<XName, string>
                            {
                                ["dataType"] = "wstr",
                                ["length"] = "50",
                            },
                        },
                    ],
                },
            ],
        };
        var df = new DtsxDataFlowPipeline
        {
            Components = [src, dest],
            Paths =
            [
                new DtsxPipelinePath
                {
                    Id = "30",
                    RefId = "Package\\DFT.Paths[P1]",
                    Name = "P1",
                    StartId = "Package\\DFT\\Src.Outputs[Out]",
                    EndId = "Package\\DFT\\Dest.Inputs[In]",
                },
            ],
        };
        var dfTask = new DtsxExecutable
        {
            DtsId = "{20000000-0000-0000-0000-000000000002}",
            RefId = "Package\\DFT",
            ObjectName = "DFT",
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            DataFlow = df,
        };
        pkg.Executables.Add(dfTask);

        var plan = DataFlowSchemaPropagator.Plan(df, src.RefId);
        var selectedIds = plan.Changes.Where(c => c.CanApply).Select(c => c.ChangeId).ToList();
        _ = DataFlowSchemaPropagator.Apply(df, plan, selectedIds);

        var writtenXml = DtsxSerializer.Write(pkg);
        var doc = SsisXml.Parse(writtenXml);
        var inColEl = doc.Descendants("inputColumn").Single();
        check(inColEl.Attribute("cachedDataType")?.Value == "wstr"
            && inColEl.Attribute("cachedLength")?.Value == "250"
            && inColEl.Attribute("dataType") is null
            && inColEl.Attribute("length") is null
            && inColEl.Attribute("precision") is null
            && inColEl.Attribute("scale") is null
            && inColEl.Attribute("codePage") is null,
            "P1-49: <inputColumn> serializes exclusively cached* type attributes and never bare dataType/length/precision/scale/codePage");
    }

    // =========================================================================
    // P1-50: Lossless .dtproj, .slnx, and Project.params roundtrip
    // =========================================================================
    private static void CheckP150LosslessProjectSolutionAndParamsRoundtrip(Action<bool, string> check)
    {
        const string dtprojXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <Project xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
              <DeploymentModel>Project</DeploymentModel>
              <ProductVersion>16.0.5035.3</ProductVersion>
              <SchemaVersion>9.0.1.0</SchemaVersion>
              <State>
                <Name>Development</Name>
              </State>
              <Configurations>
                <Configuration>
                  <Name>Development</Name>
                  <Options>
                    <OutputPath>bin\Development</OutputPath>
                    <TargetServerVersion>SQLServer2022</TargetServerVersion>
                    <ProtectionLevel>DontSaveSensitive</ProtectionLevel>
                    <ParameterConfigurationValues>
                      <ConfigurationSetting>
                        <Id>ParamA</Id>
                        <Name>ParamA</Name>
                        <Value xsi:type="xsd:string">DevOverride</Value>
                      </ConfigurationSetting>
                    </ParameterConfigurationValues>
                  </Options>
                  <CustomConfigTag>KeepMe</CustomConfigTag>
                </Configuration>
              </Configurations>
              <DeploymentModelSpecificContent>
                <Manifest>
                  <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive" SSIS:CustomProjAttr="KeepAttr">
                    <SSIS:Properties>
                      <SSIS:Property SSIS:Name="ID">{30000000-0000-0000-0000-000000000001}</SSIS:Property>
                      <SSIS:Property SSIS:Name="Name">LosslessProj</SSIS:Property>
                    </SSIS:Properties>
                    <SSIS:Packages>
                      <SSIS:Package SSIS:Name="Main.dtsx" SSIS:EntryPoint="1" />
                    </SSIS:Packages>
                    <SSIS:ConnectionManagers />
                    <SSIS:DeploymentInfo>
                      <SSIS:ProjectConnectionParameters />
                      <SSIS:PackageInfo />
                    </SSIS:DeploymentInfo>
                    <SSIS:CustomProjectChild>KeepChild</SSIS:CustomProjectChild>
                  </SSIS:Project>
                </Manifest>
              </DeploymentModelSpecificContent>
            </Project>
            """;
        var parsedProj = SsisProjectSerializer.Parse(dtprojXml, "LosslessProj");
        var writtenProj = SsisProjectSerializer.Write(parsedProj);
        check(writtenProj.Contains("<ParameterConfigurationValues>", StringComparison.Ordinal)
            && writtenProj.Contains("DevOverride", StringComparison.Ordinal)
            && writtenProj.Contains("<CustomConfigTag>KeepMe</CustomConfigTag>", StringComparison.Ordinal)
            && writtenProj.Contains("CustomProjAttr=\"KeepAttr\"", StringComparison.Ordinal)
            && writtenProj.Contains("CustomProjectChild>KeepChild</", StringComparison.Ordinal),
            "P1-50: .dtproj roundtrip preserves <ParameterConfigurationValues>, unknown <Configuration> elements, and unknown <SSIS:Project> attrs/children");

        const string slnxXml = """
            <Solution>
              <Folder Name="/Solution Items/">
                <File Path="README.md" />
              </Folder>
              <Folder Name="/EmptyFolder/" />
              <Project Path="Etl/Etl.dtproj">
                <BuildDependency Project="Shared/Shared.dtproj" />
                <Build Project="false" />
              </Project>
            </Solution>
            """;
        var parsedSlnx = SsisSolutionSerializer.ParseSlnx(slnxXml);
        var writtenSlnx = SsisSolutionSerializer.WriteSlnx(parsedSlnx);
        check(writtenSlnx.Contains("<File Path=\"README.md\"", StringComparison.Ordinal)
            && writtenSlnx.Contains("Name=\"/EmptyFolder/\"", StringComparison.Ordinal)
            && writtenSlnx.Contains("<BuildDependency Project=\"Shared/Shared.dtproj\"", StringComparison.Ordinal)
            && writtenSlnx.Contains("<Build Project=\"false\"", StringComparison.Ordinal),
            "P1-50: .slnx roundtrip preserves <Folder>/<File>, empty folders, and <Project> child elements");

        const string paramsXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Parameter SSIS:Name="DebugParam">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="ID">{30000000-0000-0000-0000-000000000002}</SSIS:Property>
                  <SSIS:Property SSIS:Name="CreationName"></SSIS:Property>
                  <SSIS:Property SSIS:Name="Description"></SSIS:Property>
                  <SSIS:Property SSIS:Name="IncludeInDebugDump">1</SSIS:Property>
                  <SSIS:Property SSIS:Name="Required">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">hello</SSIS:Property>
                  <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
            </SSIS:Parameters>
            """;
        var parsedParams = ProjectParamsSerializer.Parse(paramsXml);
        var writtenParams = ProjectParamsSerializer.Write(parsedParams);
        check(parsedParams.Parameters.Single().IncludeInDebugDump
            && writtenParams.Contains("IncludeInDebugDump\">1</SSIS:Property>", StringComparison.Ordinal),
            "P1-50: Project.params roundtrips IncludeInDebugDump=1");
    }

    // =========================================================================
    // P1-51: ISPAC builder & extractor fidelity
    // =========================================================================
    private static void CheckP151IspacBuilderAndExtractor(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-audit-p151-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            var projDir = Path.Combine(tempRoot, "SalesEtl");
            Directory.CreateDirectory(projDir);
            const string pw = "IspacAudit!2026";

            const string pkgXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:DTSID="{40000000-0000-0000-0000-000000000001}" DTS:ObjectName="LoadSales" DTS:ProtectionLevel="0" DTS:VersionMajor="3" DTS:VersionMinor="7" DTS:VersionBuild="42" DTS:VersionComments="Release candidate">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:PackageParameters>
                    <DTS:PackageParameter DTS:DataType="8" DTS:DTSID="{40000000-0000-0000-0000-000000000002}" DTS:ObjectName="ApiSecret" DTS:Sensitive="1">
                      <DTS:Property DTS:DataType="8" DTS:Name="ParameterValue">PkgParamSecret!99</DTS:Property>
                    </DTS:PackageParameter>
                  </DTS:PackageParameters>
                </DTS:Executable>
                """;
            File.WriteAllText(Path.Combine(projDir, "LoadSales.dtsx"), pkgXml, new UTF8Encoding(false));

            const string helperPkgXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:DTSID="{40000000-0000-0000-0000-000000000003}" DTS:ObjectName="Helper" DTS:ProtectionLevel="0">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                </DTS:Executable>
                """;
            File.WriteAllText(Path.Combine(projDir, "Helper.dtsx"), helperPkgXml, new UTF8Encoding(false));

            const string dtprojXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <Project xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
                  <DeploymentModel>Project</DeploymentModel>
                  <ProductVersion>16.0.5035.3</ProductVersion>
                  <SchemaVersion>9.0.1.0</SchemaVersion>
                  <State><Name>Development</Name></State>
                  <Configurations>
                    <Configuration>
                      <Name>Development</Name>
                      <Options>
                        <OutputPath>bin\Development</OutputPath>
                        <TargetServerVersion>SQLServer2019</TargetServerVersion>
                        <ProtectionLevel>DontSaveSensitive</ProtectionLevel>
                      </Options>
                    </Configuration>
                    <Configuration>
                      <Name>Release</Name>
                      <Options>
                        <OutputPath>bin\Release</OutputPath>
                        <TargetServerVersion>SQLServer2022</TargetServerVersion>
                        <ProtectionLevel>EncryptSensitiveWithPassword</ProtectionLevel>
                      </Options>
                    </Configuration>
                  </Configurations>
                  <DeploymentModelSpecificContent>
                    <Manifest>
                      <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive">
                        <SSIS:Properties>
                          <SSIS:Property SSIS:Name="ID">{40000000-0000-0000-0000-000000000010}</SSIS:Property>
                          <SSIS:Property SSIS:Name="Name">SalesEtl</SSIS:Property>
                        </SSIS:Properties>
                        <SSIS:Packages>
                          <SSIS:Package SSIS:Name="LoadSales.dtsx" SSIS:EntryPoint="1" />
                          <SSIS:Package SSIS:Name="Helper.dtsx" SSIS:EntryPoint="0" />
                        </SSIS:Packages>
                        <SSIS:ConnectionManagers />
                        <SSIS:DeploymentInfo>
                          <SSIS:ProjectConnectionParameters />
                          <SSIS:PackageInfo />
                        </SSIS:DeploymentInfo>
                      </SSIS:Project>
                    </Manifest>
                  </DeploymentModelSpecificContent>
                </Project>
                """;
            var dtprojPath = Path.Combine(projDir, "SalesEtl.dtproj");
            File.WriteAllText(dtprojPath, dtprojXml, new UTF8Encoding(false));

            // 1. Build with Configuration="Release" honors SQLServer2022 + EncryptSensitiveWithPassword, emits real version metadata, encrypts sensitive package param in @Project.manifest
            var buildRes = IspacBuilder.Build(new IspacBuildRequest(
                SolutionRoot: tempRoot,
                ProjectPath: dtprojPath,
                Configuration: "Release",
                ProtectionLevelOverride: null,
                Password: pw,
                SourcePassword: null));
            check(buildRes.TargetServerVersion == SsisTargetServerVersion.SqlServer2022
                && buildRes.ProtectionLevel == SsisProtectionLevel.EncryptSensitiveWithPassword,
                "P1-51: IspacBuilder honors request.Configuration (Release -> SQLServer2022 + EncryptSensitiveWithPassword)");

            string rawManifestXml;
            using (var zip = ZipFile.OpenRead(buildRes.IspacPath))
            {
                using var sr = new StreamReader(zip.GetEntry("@Project.manifest")!.Open(), Encoding.UTF8);
                rawManifestXml = sr.ReadToEnd();
            }
            var decManifestXml = SsisPasswordCryptoProvider.Instance.DecryptProjectManifestXml(rawManifestXml, pw);
            check(!rawManifestXml.Contains("PkgParamSecret!99", StringComparison.Ordinal)
                && decManifestXml.Contains("PkgParamSecret!99", StringComparison.Ordinal)
                && decManifestXml.Contains("VersionMajor\">3</SSIS:Property>", StringComparison.Ordinal)
                && decManifestXml.Contains("VersionMinor\">7</SSIS:Property>", StringComparison.Ordinal)
                && decManifestXml.Contains("VersionBuild\">42</SSIS:Property>", StringComparison.Ordinal)
                && decManifestXml.Contains("VersionComments\">Release candidate</SSIS:Property>", StringComparison.Ordinal),
                "P1-51: @Project.manifest emits real package VersionMajor/Minor/Build/Comments and encrypts sensitive package params");

            // 2. Extract with CleanGitMode=false encrypts .dtproj with PasswordVerifier and preserves EntryPoint="0"
            var importDir = Path.Combine(tempRoot, "ImportedEncrypted");
            var importRes = IspacExtractor.ImportToWorkspace(new IspacImportRequest(
                IspacPath: buildRes.IspacPath,
                DestinationRoot: importDir,
                Password: pw,
                CleanGitMode: false));
            var importedDtprojXml = File.ReadAllText(importRes.ProjectFilePath, Encoding.UTF8);
            var decImportedDtproj = SsisPasswordCryptoProvider.Instance.DecryptDtprojXml(importedDtprojXml, pw);
            var importedProj = SsisProjectSerializer.Parse(decImportedDtproj, "SalesEtl");
            check(importedDtprojXml.Contains("PasswordVerifier", StringComparison.Ordinal)
                && importedProj.Packages.Single(p => p.RelativePath == "LoadSales.dtsx").EntryPoint
                && !importedProj.Packages.Single(p => p.RelativePath == "Helper.dtsx").EntryPoint,
                "P1-51: IspacExtractor encrypts .dtproj via EncryptDtprojXml when preserving password encryption and preserves EntryPoint=0");

            // 3. Duplicate package basenames across subdirectories throw structured SSIS_ARCHIVE_DUPLICATE_ENTRY
            var dupDir = Path.Combine(tempRoot, "DupProj");
            Directory.CreateDirectory(Path.Combine(dupDir, "a"));
            Directory.CreateDirectory(Path.Combine(dupDir, "b"));
            File.WriteAllText(Path.Combine(dupDir, "a", "Same.dtsx"), helperPkgXml, new UTF8Encoding(false));
            File.WriteAllText(Path.Combine(dupDir, "b", "Same.dtsx"), helperPkgXml, new UTF8Encoding(false));
            var dupDtproj = Path.Combine(dupDir, "DupProj.dtproj");
            File.WriteAllText(dupDtproj, dtprojXml
                .Replace("LoadSales.dtsx", @"a\Same.dtsx")
                .Replace("Helper.dtsx", @"b\Same.dtsx"), new UTF8Encoding(false));
            string? dupCode = null;
            try
            {
                IspacBuilder.Build(new IspacBuildRequest(tempRoot, dupDtproj, "Development"));
            }
            catch (SsisCoreException ex)
            {
                dupCode = ex.Code;
            }
            check(dupCode == IspacLimits.DuplicateEntryErrorCode,
                "P1-51: IspacBuilder throws structured SSIS_ARCHIVE_DUPLICATE_ENTRY on duplicate package basenames");

            // 4. OPC archive with percent-encoded package name + _rels/.rels + docProps/core.xml extracts cleanly, while %2f is rejected
            var opcPath = Path.Combine(tempRoot, "opc-encoded.ispac");
            using (var fs = File.Create(opcPath))
            using (var zip = new ZipArchive(fs, ZipArchiveMode.Create))
            {
                void AddEntry(string name, string text)
                {
                    using var sw = new StreamWriter(zip.CreateEntry(name).Open(), new UTF8Encoding(false));
                    sw.Write(text);
                }
                AddEntry("[Content_Types].xml", IspacLimits.OpcContentTypesXml);
                AddEntry("_rels/.rels", """<?xml version="1.0" encoding="utf-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships" />""");
                AddEntry("docProps/core.xml", """<?xml version="1.0" encoding="utf-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" />""");
                AddEntry("@Project.manifest", """
                    <?xml version="1.0" encoding="utf-8"?>
                    <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive">
                      <SSIS:Properties>
                        <SSIS:Property SSIS:Name="ID">{40000000-0000-0000-0000-000000000020}</SSIS:Property>
                        <SSIS:Property SSIS:Name="Name">OpcProj</SSIS:Property>
                      </SSIS:Properties>
                      <SSIS:Packages>
                        <SSIS:Package SSIS:Name="My Package.dtsx" SSIS:EntryPoint="1" />
                      </SSIS:Packages>
                      <SSIS:ConnectionManagers />
                    </SSIS:Project>
                    """);
                AddEntry("My%20Package.dtsx", helperPkgXml);
            }
            var opcImportDir = Path.Combine(tempRoot, "OpcImported");
            var opcImportRes = IspacExtractor.ImportToWorkspace(new IspacImportRequest(opcPath, opcImportDir, CleanGitMode: true));
            check(File.Exists(Path.Combine(opcImportDir, "OpcProj", "My Package.dtsx"))
                && opcImportRes.ImportedPackages.Contains("My Package.dtsx"),
                "P1-51: IspacExtractor URI-unescapes percent-encoded OPC entries and tolerates _rels/.rels and docProps/core.xml");

            using (var opcFs = File.OpenRead(opcPath))
            {
                var decOpc = SsisPasswordCryptoProvider.Instance.DecryptIspac(opcFs, string.Empty);
                check(decOpc.Packages.ContainsKey("My Package.dtsx") && !decOpc.Packages.ContainsKey("My%20Package.dtsx"),
                    "P1-51: DecryptIspac URI-unescapes percent-encoded OPC entries (My%20Package.dtsx -> My Package.dtsx) and tolerates _rels/docProps");
            }

            var evilOpcPath = Path.Combine(tempRoot, "opc-evil.ispac");
            using (var fs = File.Create(evilOpcPath))
            using (var zip = new ZipArchive(fs, ZipArchiveMode.Create))
            {
                void AddEntry(string name, string text)
                {
                    using var sw = new StreamWriter(zip.CreateEntry(name).Open(), new UTF8Encoding(false));
                    sw.Write(text);
                }
                AddEntry("[Content_Types].xml", IspacLimits.OpcContentTypesXml);
                AddEntry("@Project.manifest", """<?xml version="1.0" encoding="utf-8"?><SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive"><SSIS:Properties><SSIS:Property SSIS:Name="Name">Evil</SSIS:Property></SSIS:Properties></SSIS:Project>""");
                AddEntry("..%2fEscape.dtsx", helperPkgXml);
            }
            var evilRejected = false;
            try
            {
                IspacExtractor.ImportToWorkspace(new IspacImportRequest(evilOpcPath, Path.Combine(tempRoot, "EvilImported"), CleanGitMode: true));
            }
            catch (SsisCoreException)
            {
                evilRejected = true;
            }
            var decryptEvilRejected = false;
            using (var evilFs = File.OpenRead(evilOpcPath))
            {
                try
                {
                    _ = SsisPasswordCryptoProvider.Instance.DecryptIspac(evilFs, string.Empty);
                }
                catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.PathViolation)
                {
                    decryptEvilRejected = true;
                }
            }
            check(evilRejected && decryptEvilRejected, "P1-51: Both IspacExtractor and DecryptIspac reject percent-encoded path traversal (%2f) in OPC archive entries");

            // 5. DecryptIspac with empty password succeeds for unencrypted DontSaveSensitive & ServerStorage .ispac archives,
            //    and fails closed with InvalidPassword ("SSIS protection password cannot be empty.") for encrypted archives (#23).
            using (var plainDontSaveMs = new MemoryStream())
            {
                IspacBuilder.BuildToStream(
                    new IspacBuildRequest(tempRoot, dtprojPath, "Development", SsisProtectionLevel.DontSaveSensitive),
                    plainDontSaveMs);
                plainDontSaveMs.Position = 0;
                var decDontSave = SsisPasswordCryptoProvider.Instance.DecryptIspac(plainDontSaveMs, string.Empty);
                check(decDontSave.Packages.ContainsKey("LoadSales.dtsx") && decDontSave.Packages.ContainsKey("Helper.dtsx"),
                    "P1-51: DecryptIspac reads unencrypted DontSaveSensitive .ispac with empty password");
            }

            using (var plainServerStorageMs = new MemoryStream())
            {
                IspacBuilder.BuildToStream(
                    new IspacBuildRequest(tempRoot, dtprojPath, "Development", SsisProtectionLevel.ServerStorage),
                    plainServerStorageMs);
                plainServerStorageMs.Position = 0;
                var decServerStorage = SsisPasswordCryptoProvider.Instance.DecryptIspac(plainServerStorageMs, string.Empty);
                check(decServerStorage.Packages.ContainsKey("LoadSales.dtsx") && decServerStorage.Packages.ContainsKey("Helper.dtsx"),
                    "P1-51: DecryptIspac reads unencrypted ServerStorage .ispac with empty password");
            }

            using (var encFs = File.OpenRead(buildRes.IspacPath))
            {
                string? emptyPwCode = null;
                string? emptyPwMsg = null;
                try
                {
                    _ = SsisPasswordCryptoProvider.Instance.DecryptIspac(encFs, string.Empty);
                }
                catch (SsisCoreException ex)
                {
                    emptyPwCode = ex.Code;
                    emptyPwMsg = ex.Message;
                }
                check(emptyPwCode == SsisCryptoErrorCodes.InvalidPassword
                    && emptyPwMsg is not null
                    && emptyPwMsg.Contains("SSIS protection password cannot be empty.", StringComparison.Ordinal),
                    "P1-51: DecryptIspac fails closed on password-encrypted .ispac when password is empty");
            }
        }
        finally
        {
            if (Directory.Exists(tempRoot)) Directory.Delete(tempRoot, recursive: true);
        }
    }

    // =========================================================================
    // P1-52: Canonical lineage props, literal-safe remap, BlueprintUpdater, .vb
    // =========================================================================
    private static void CheckP152CanonicalLineageAndBlueprintsAndVbScripts(Action<bool, string> check)
    {
        var extractedIds = DataFlowComponentCatalog.ExtractExpressionLineageIds("\"Order #123\" + (DT_WSTR,10)#{456} + \"#789\"");
        check(extractedIds.Count == 1 && extractedIds[0] == "456",
            "P1-52: ExtractExpressionLineageIds skips #123/#789 inside string literals and extracts real #{456}");

        var remap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { ["123"] = "999", ["456"] = "888" };
        var remappedExpr = DataFlowComponentCatalog.RemapExpressionLineageIds("\"Order #123\" + (DT_WSTR,10)#{456}", remap);
        check(remappedExpr == "\"Order #123\" + (DT_WSTR,10)#{888}",
            "P1-52: RemapExpressionLineageIds skips #123 inside string literals and remaps #{456}");

        check(DataFlowComponentCatalog.LineageBearingPropertyNames.Contains("AggregationColumnId")
            && DataFlowComponentCatalog.LineageBearingPropertyNames.Contains("InputColumnLineageID")
            && DataFlowComponentCatalog.LineageBearingPropertyNames.Contains("SortColumnId")
            && DataFlowComponentCatalog.LineageBearingPropertyNames.Contains("CopyColumnId")
            && DataFlowComponentCatalog.LineageBearingPropertyNames.Contains("DestinationColumn")
            && DataFlowComponentCatalog.LineageBearingPropertyNames.Contains("InputColumnID"),
            "P1-52: DataFlowComponentCatalog shares canonical LineageBearingPropertyNames across engines");

        var bpTempRoot = Path.Combine(Path.GetTempPath(), "varia-audit-p152-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(bpTempRoot);
        try
        {
            var bpPkg = new DtsxPackage { ObjectName = "BpSrc", DtsId = "{50000000-0000-0000-0000-000000000001}" };
            var compA = new DtsxPipelineComponent
            {
                Id = "1",
                RefId = "Package\\DFT\\AggComp",
                Name = "AggComp",
                ComponentClassId = "Microsoft.Aggregate",
                Inputs =
                [
                    new DtsxComponentInput
                    {
                        Id = "11",
                        RefId = "Package\\DFT\\AggComp.Inputs[In]",
                        Name = "In",
                        InputColumns =
                        [
                            new DtsxPipelineColumn { Id = "111", RefId = "Package\\DFT\\AggComp.Inputs[In].Columns[Amount]", Name = "Amount", LineageId = "100", DataType = "i4" },
                        ],
                    },
                ],
                Outputs =
                [
                    new DtsxComponentOutput
                    {
                        Id = "12",
                        RefId = "Package\\DFT\\AggComp.Outputs[Out]",
                        Name = "Out",
                        OutputColumns =
                        [
                            new DtsxPipelineColumn
                            {
                                Id = "121",
                                RefId = "Package\\DFT\\AggComp.Outputs[Out].Columns[Total]",
                                Name = "Total",
                                LineageId = "200",
                                DataType = "i8",
                                UnknownElements =
                                [
                                    MakeColumnProperties(
                                        ("AggregationColumnId", "#{100}"),
                                        ("Expression", "\"Ref #100\" + (DT_WSTR,10)#{100}")),
                                ],
                            },
                        ],
                    },
                ],
            };
            var bpDfTask = new DtsxExecutable
            {
                DtsId = "{50000000-0000-0000-0000-000000000002}",
                RefId = "Package\\DFT",
                ObjectName = "DFT",
                CreationName = "Microsoft.Pipeline",
                ExecutableType = "Microsoft.Pipeline",
                DataFlow = new DtsxDataFlowPipeline { Components = [compA] },
            };
            bpPkg.Executables.Add(bpDfTask);

            var exported = BlueprintExporter.ExportDataFlow(bpPkg, bpDfTask, [compA.RefId], new BlueprintExportOptions("AggBp", "Desc", "1.0.0"));
            _ = BlueprintStore.SaveBlueprint(bpTempRoot, exported.Manifest, exported.FragmentXml, exported.Layout, exported.EmbeddedScriptFiles);
            var savedBp = BlueprintStore.LoadBlueprint(bpTempRoot, "AggBp");

            // Instantiate into a target package with an upstream source & downstream consumer referencing the blueprint output
            var targetPkg = new DtsxPackage { ObjectName = "Target", DtsId = "{50000000-0000-0000-0000-000000000010}" };
            var upstreamSrc = new DtsxPipelineComponent
            {
                Id = "1",
                RefId = "Package\\DFT\\Src",
                Name = "Src",
                ComponentClassId = "Microsoft.OLEDBSource",
                Outputs =
                [
                    new DtsxComponentOutput
                    {
                        Id = "10",
                        RefId = "Package\\DFT\\Src.Outputs[Out]",
                        Name = "Out",
                        OutputColumns =
                        [
                            new DtsxPipelineColumn { Id = "101", RefId = "Package\\DFT\\Src.Outputs[Out].Columns[Amt]", Name = "Amt", LineageId = "500", DataType = "i4" },
                        ],
                    },
                ],
            };
            var targetDf = new DtsxDataFlowPipeline { Components = [upstreamSrc] };
            var targetDfTask = new DtsxExecutable
            {
                DtsId = "{50000000-0000-0000-0000-000000000011}",
                RefId = "Package\\DFT",
                ObjectName = "DFT",
                CreationName = "Microsoft.Pipeline",
                ExecutableType = "Microsoft.Pipeline",
                DataFlow = targetDf,
            };
            targetPkg.Executables.Add(targetDfTask);
            var sidecar = new VariaLayoutSidecar { PackageName = "Target.dtsx" };
            var slotKey = savedBp.Manifest.Slots.InputColumns[0].Name;

            var inst = BlueprintInstantiator.InstantiateDataFlow(
                targetPkg,
                targetDfTask,
                savedBp,
                new BlueprintInstantiationOptions
                {
                    InputColumnBindings = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase)
                    {
                        [slotKey] = new BlueprintInputColumnBinding(upstreamSrc.RefId, upstreamSrc.Outputs[0].RefId, "500", "Amt", "i4"),
                    },
                },
                sidecar,
                bpTempRoot);
            var instComp = targetDf.Components.Single(c => c.RefId != upstreamSrc.RefId);
            var instOutCol = instComp.Outputs[0].OutputColumns[0];
            var aggProp = GetColumnProperty(instOutCol, "AggregationColumnId");
            var exprProp = GetColumnProperty(instOutCol, "Expression");
            check(aggProp == "#{500}" && exprProp == "\"Ref #100\" + (DT_WSTR,10)#{500}",
                "P1-52: BlueprintInstantiator remaps AggregationColumnId while preserving #100 inside string literal");

            // Verify P1-49 on BlueprintInstantiator rebound <inputColumn> too
            var instXml = DtsxSerializer.Write(targetPkg);
            var instInColEl = SsisXml.Parse(instXml).Descendants("inputColumn").Single();
            check(instInColEl.Attribute("cachedDataType")?.Value == "i4"
                && instInColEl.Attribute("dataType") is null,
                "P1-49: BlueprintInstantiator rebound <inputColumn> emits exclusively cached* attributes");

            // Rename instComp, add a downstream DerivedColumn referencing instOutCol.LineageId, bump blueprint to v1.1.0, and reapply
            var oldOutLineage = instOutCol.LineageId!;
            instComp.Name = "AggCompRenamed";
            var downstream = new DtsxPipelineComponent
            {
                Id = "90",
                RefId = "Package\\DFT\\Downstream",
                Name = "Downstream",
                ComponentClassId = "Microsoft.DerivedColumn",
                Inputs =
                [
                    new DtsxComponentInput
                    {
                        Id = "91",
                        RefId = "Package\\DFT\\Downstream.Inputs[In]",
                        Name = "In",
                        InputColumns =
                        [
                            new DtsxPipelineColumn { Id = "911", RefId = "Package\\DFT\\Downstream.Inputs[In].Columns[Total]", Name = "Total", LineageId = oldOutLineage, DataType = "i8" },
                        ],
                    },
                ],
                Outputs =
                [
                    new DtsxComponentOutput
                    {
                        Id = "92",
                        RefId = "Package\\DFT\\Downstream.Outputs[Out]",
                        Name = "Out",
                        SynchronousInputId = "Package\\DFT\\Downstream.Inputs[In]",
                        OutputColumns =
                        [
                            new DtsxPipelineColumn
                            {
                                Id = "921",
                                RefId = "Package\\DFT\\Downstream.Outputs[Out].Columns[Doubled]",
                                Name = "Doubled",
                                LineageId = "9999",
                                DataType = "i8",
                                UnknownElements =
                                [
                                    MakeColumnProperties(("Expression", $"#{{{oldOutLineage}}} * 2")),
                                ],
                            },
                        ],
                    },
                ],
            };
            targetDf.Components.Add(downstream);
            targetDf.Paths.Add(new DtsxPipelinePath
            {
                Id = "95",
                RefId = "Package\\DFT.Paths[ToDownstream]",
                Name = "ToDownstream",
                StartId = instComp.Outputs[0].RefId,
                EndId = downstream.Inputs[0].RefId,
            });

            // Save v1.1.0 of blueprint into store and reapply via BlueprintUpdater
            exported.Manifest.Version = "1.1.0";
            _ = BlueprintStore.SaveBlueprint(bpTempRoot, exported.Manifest, exported.FragmentXml, exported.Layout, exported.EmbeddedScriptFiles);

            var reapply = BlueprintUpdater.ReapplyInMemory(bpTempRoot, targetPkg, sidecar, inst.InstanceId);
            var updatedDf = reapply.UpdatedPackage.Executables.Single(e => e.RefId == "Package\\DFT").DataFlow!;
            var newInstComp = updatedDf.Components.Single(c => c.RefId != upstreamSrc.RefId && c.RefId != downstream.RefId);
            var updatedDownstream = updatedDf.Components.Single(c => c.RefId == downstream.RefId);
            var newOutLineage = newInstComp.Outputs[0].OutputColumns[0].LineageId!;
            var dsExpr = GetColumnProperty(updatedDownstream.Outputs[0].OutputColumns[0], "Expression");
            check(reapply.Summary.LatestVersion == "1.1.0"
                && updatedDownstream.Inputs[0].InputColumns[0].LineageId == newOutLineage
                && dsExpr == $"#{{{newOutLineage}}} * 2",
                "P1-52: BlueprintUpdater handles renamed component and remaps downstream column lineageId AND expressions");

            // ExternalizedScriptStore.ReadExternalFolder includes .vb alongside .cs
            var vbDir = Path.Combine(bpTempRoot, "scripts", "vbscript");
            Directory.CreateDirectory(vbDir);
            var vbManifest = new SsisScriptManifest
            {
                Kind = "scriptTask",
                Tier = "tierA",
                Language = "VisualBasic",
                VstaProjectName = "ST_VbSample",
            };
            File.WriteAllText(Path.Combine(vbDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(vbManifest), new UTF8Encoding(false));
            File.WriteAllText(Path.Combine(vbDir, "ScriptMain.vb"), "Public Class ScriptMain\nEnd Class\n", new UTF8Encoding(false));
            File.WriteAllText(Path.Combine(vbDir, "Helper.cs"), "public class Helper {}\n", new UTF8Encoding(false));
            var (_, files) = ExternalizedScriptStore.ReadExternalFolder(bpTempRoot, "scripts/vbscript");
            check(files.Any(f => f.RelativePath.Equals("ScriptMain.vb", StringComparison.OrdinalIgnoreCase))
                && files.Any(f => f.RelativePath.Equals("Helper.cs", StringComparison.OrdinalIgnoreCase)),
                "P1-52: ExternalizedScriptStore includes .vb files alongside .cs");
        }
        finally
        {
            if (Directory.Exists(bpTempRoot)) Directory.Delete(bpTempRoot, recursive: true);
        }
    }

    // =========================================================================
    // P1-53: Expression Evaluator, Functions, and Lexer fixes
    // =========================================================================
    private static void CheckP153ExpressionEvaluatorFunctionsAndLexer(Action<bool, string> check)
    {
        var ctx = new SsisExpressionEvaluationContext();
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "Count", new SsisValue(new SsisDataType(SsisDataTypeKind.I4), 7)));
        ctx.AddBinding(new SsisExpressionVariableBinding("$Project", "Env", new SsisValue(new SsisDataType(SsisDataTypeKind.Wstr, 50), "Prod")));
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "TimeA", new SsisValue(new SsisDataType(SsisDataTypeKind.DbTime), new TimeSpan(12, 0, 0))));
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "TimeB", new SsisValue(new SsisDataType(SsisDataTypeKind.DbTime), new TimeSpan(8, 0, 0))));
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "DtoA", new SsisValue(new SsisDataType(SsisDataTypeKind.DbTimestampOffset), new DateTimeOffset(2026, 1, 1, 12, 0, 0, TimeSpan.FromHours(2)))));
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "DtoB", new SsisValue(new SsisDataType(SsisDataTypeKind.DbTimestampOffset), new DateTimeOffset(2026, 1, 1, 10, 0, 0, TimeSpan.Zero))));
        ctx.AddBinding(new SsisExpressionVariableBinding("User", "HighU64", new SsisValue(new SsisDataType(SsisDataTypeKind.UI8), 0x8000_0000_0000_0001UL)));

        // 1. TimeSpan comparison for DT_DBTIME/DT_DBTIME2
        var timeNeq = SsisExpressionEngine.Evaluate("@[User::TimeA] != @[User::TimeB] && @[User::TimeA] > @[User::TimeB]", ctx);
        check(timeNeq.Diagnostics.Count == 0 && Equals(timeNeq.Value?.RawValue, true),
            "P1-53: DT_DBTIME uses TimeSpan comparison (12:00:00 != 08:00:00 and > 08:00:00)");

        // 2. Timezone-aware DateTimeOffset comparison
        var dtoEq = SsisExpressionEngine.Evaluate("@[User::DtoA] == @[User::DtoB]", ctx);
        check(dtoEq.Diagnostics.Count == 0 && Equals(dtoEq.Value?.RawValue, true),
            "P1-53: DT_DBTIMESTAMPOFFSET compares timezone-adjusted instants (12:00+02:00 == 10:00+00:00)");

        // 3. SSIS 17 preserves the high bit and typed NULL with unsigned operands, but rejects signed literals.
        var u64Bit = SsisExpressionEngine.Evaluate("@[User::HighU64] | (DT_UI8)2", ctx);
        var u64NullBit = SsisExpressionEngine.Evaluate("NULL(DT_UI8) | (DT_UI8)1", ctx);
        check(u64Bit.Diagnostics.Count == 0 && u64Bit.Value is { DataType.Kind: SsisDataTypeKind.UI8, RawValue: 0x8000_0000_0000_0003UL }
            && u64NullBit.Diagnostics.Count == 0 && u64NullBit.Value is { DataType.Kind: SsisDataTypeKind.UI8, IsNull: true },
            "P1-53: DT_UI8 bitwise OR preserves the high bit and a typed NULL");
        check(SsisExpressionEngine.Evaluate("NULL(DT_UI8) | 1", ctx).Diagnostics.Count > 0,
            "SSIS rejects mixed signed and DT_UI8 bitwise operands even for NULL");

        // 4. ROUND with int.MinValue does not throw DivideByZeroException or OverflowException
        var roundMin = SsisExpressionEngine.Evaluate("ROUND(123.45, -2147483648L)", ctx);
        check(roundMin.Diagnostics.Count == 0 && Convert.ToDecimal(roundMin.Value?.RawValue) == 0m,
            "P1-53: ROUND(123.45, int.MinValue) guards overflow and returns 0 cleanly");

        // 5. DATEDIFF("wk", 0001-01-01, 0001-01-08) does not throw ArgumentOutOfRangeException
        var diffWk = SsisExpressionEngine.Evaluate("DATEDIFF(\"wk\", (DT_DBDATE)\"0001-01-01\", (DT_DBDATE)\"0001-01-08\")", ctx);
        check(!diffWk.Valid && diffWk.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.ArithmeticOverflow),
            "P1-53: DATEDIFF reports an out-of-range date without throwing on year 0001");
        var firstWeek = SsisExpressionEngine.Evaluate("DATEDIFF(\"wk\", (DT_DBDATE)\"1753-01-01\", (DT_DBDATE)\"1753-01-08\")", ctx);
        check(firstWeek.Valid && Equals(firstWeek.Value?.RawValue, 1),
            "P1-53: DATEDIFF counts the first week of the SQL datetime range");

        // 6. DATEADD("qq", int.MaxValue, ...) returns structured overflow diagnostic (never unhandled OverflowException)
        var addOverflow = SsisExpressionEngine.Evaluate("DATEADD(\"qq\", 2147483647, (DT_DBTIMESTAMP)\"2026-01-01 00:00:00\")", ctx);
        check(addOverflow.Diagnostics.Count > 0,
            "P1-53: DATEADD(\"qq\", int.MaxValue, ...) reports structured overflow diagnostic");

        // 7. Width-matched HEX for negative signed integers
        var hexI4 = SsisExpressionEngine.Evaluate("HEX((DT_I4)-1)", ctx);
        var hexI2 = SsisExpressionEngine.Evaluate("HEX((DT_I2)-1)", ctx);
        var hexI1 = SsisExpressionEngine.Evaluate("HEX((DT_I1)-1)", ctx);
        check(Equals(hexI4.Value?.RawValue, "FFFFFFFF")
            && Equals(hexI2.Value?.RawValue, "FFFF")
            && Equals(hexI1.Value?.RawValue, "FF"),
            "P1-53: HEX emits width-matched hex for negative DT_I4/DT_I2/DT_I1");

        // 8. Unbracketed @User::Var and @$Project::Param
        var unbracketed = SsisExpressionEngine.Evaluate("@$Project::Env + \"-\" + (DT_WSTR,10)@User::Count", ctx);
        check(unbracketed.Diagnostics.Count == 0 && Equals(unbracketed.Value?.RawValue, "Prod-7"),
            "P1-53: Lexer supports unbracketed @User::Var and @$Project::Param syntax");
    }

    // =========================================================================
    // P1-27: Solution Search WholeWord, UseRegex, ProjectKey, Resilience
    // =========================================================================
    private static void CheckP127SolutionSearchWholeWordAndProjectScope(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-audit-p127-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            var projA = Path.Combine(tempRoot, "ProjA");
            var projB = Path.Combine(tempRoot, "ProjB");
            Directory.CreateDirectory(projA);
            Directory.CreateDirectory(projB);

            const string pkgAXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:DTSID="{60000000-0000-0000-0000-000000000001}" DTS:ObjectName="PkgA" DTS:ProtectionLevel="0">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:ConnectionManagers>
                    <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[SharedDb]" DTS:CreationName="OLEDB" DTS:DTSID="{60000000-0000-0000-0000-000000000002}" DTS:ObjectName="SharedDb">
                      <DTS:ObjectData>
                        <DTS:ConnectionManager DTS:ConnectionString="Data Source=srvA;Initial Catalog=DbA;" />
                      </DTS:ObjectData>
                    </DTS:ConnectionManager>
                  </DTS:ConnectionManagers>
                  <DTS:Variables>
                    <DTS:Variable DTS:DTSID="{60000000-0000-0000-0000-000000000003}" DTS:Namespace="User" DTS:ObjectName="QueryExpr" DTS:EvaluateAsExpression="True" DTS:Expression="@[$Project::Env] + &quot; &quot; + @[$Project::EnvSuffix] + &quot; [dbo].[Orders] @[User::Id]&quot;">
                      <DTS:VariableValue DTS:DataType="8" />
                    </DTS:Variable>
                  </DTS:Variables>
                  <DTS:Executables>
                    <DTS:Executable DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:DTSID="{60000000-0000-0000-0000-000000000004}" DTS:ObjectName="RunA">
                      <DTS:ObjectData>
                        <SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:Connection="{60000000-0000-0000-0000-000000000002}" SQLTask:SqlStatementSource="SELECT * FROM [dbo].[Orders]" />
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """;
            const string pkgBXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:DTSID="{60000000-0000-0000-0000-000000000011}" DTS:ObjectName="PkgB" DTS:ProtectionLevel="0">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:ConnectionManagers>
                    <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[SharedDb]" DTS:CreationName="OLEDB" DTS:DTSID="{60000000-0000-0000-0000-000000000012}" DTS:ObjectName="SharedDb">
                      <DTS:ObjectData>
                        <DTS:ConnectionManager DTS:ConnectionString="Data Source=srvB;Initial Catalog=DbB;" />
                      </DTS:ObjectData>
                    </DTS:ConnectionManager>
                  </DTS:ConnectionManagers>
                  <DTS:Executables>
                    <DTS:Executable DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:DTSID="{60000000-0000-0000-0000-000000000014}" DTS:ObjectName="RunB">
                      <DTS:ObjectData>
                        <SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:Connection="{60000000-0000-0000-0000-000000000012}" SQLTask:SqlStatementSource="SELECT 1" />
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """;

            File.WriteAllText(Path.Combine(projA, "PkgA.dtsx"), pkgAXml, new UTF8Encoding(false));
            File.WriteAllText(Path.Combine(projB, "PkgB.dtsx"), pkgBXml, new UTF8Encoding(false));

            // Include a malformed traversal package entry in ProjA .dtproj to ensure BuildSnapshot doesn't abort indexing PkgA.dtsx
            const string dtprojA = """
                <?xml version="1.0" encoding="utf-8"?>
                <Project><DeploymentModel>Project</DeploymentModel><DeploymentModelSpecificContent><Manifest>
                  <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive">
                    <SSIS:Properties><SSIS:Property SSIS:Name="Name">ProjA</SSIS:Property></SSIS:Properties>
                    <SSIS:Packages>
                      <SSIS:Package SSIS:Name="..\Outside.dtsx" SSIS:EntryPoint="1" />
                      <SSIS:Package SSIS:Name="PkgA.dtsx" SSIS:EntryPoint="1" />
                    </SSIS:Packages>
                    <SSIS:ConnectionManagers />
                  </SSIS:Project>
                </Manifest></DeploymentModelSpecificContent></Project>
                """;
            const string dtprojB = """
                <?xml version="1.0" encoding="utf-8"?>
                <Project><DeploymentModel>Project</DeploymentModel><DeploymentModelSpecificContent><Manifest>
                  <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive">
                    <SSIS:Properties><SSIS:Property SSIS:Name="Name">ProjB</SSIS:Property></SSIS:Properties>
                    <SSIS:Packages>
                      <SSIS:Package SSIS:Name="PkgB.dtsx" SSIS:EntryPoint="1" />
                    </SSIS:Packages>
                    <SSIS:ConnectionManagers />
                  </SSIS:Project>
                </Manifest></DeploymentModelSpecificContent></Project>
                """;
            var dtprojAPath = Path.Combine(projA, "ProjA.dtproj");
            var dtprojBPath = Path.Combine(projB, "ProjB.dtproj");
            File.WriteAllText(dtprojAPath, dtprojA, new UTF8Encoding(false));
            File.WriteAllText(dtprojBPath, dtprojB, new UTF8Encoding(false));

            var snapshot = SsisSolutionSearchEngine.BuildSnapshot(
                "audit-p127",
                [
                    new SsisSearchProjectSource("projA", "ProjA", tempRoot, "ProjA/ProjA.dtproj", null),
                    new SsisSearchProjectSource("projB", "ProjB", tempRoot, "ProjB/ProjB.dtproj", null),
                ]);

            // 1. Malformed entry did not abort indexing PkgA.dtsx
            check(snapshot.Entries.Any(e => string.Equals(e.PackageName, "PkgA", StringComparison.OrdinalIgnoreCase)
                || string.Equals(e.PackageName, "PkgA.dtsx", StringComparison.OrdinalIgnoreCase)),
                "P1-27: BuildSnapshot catches SsisCoreException per project entry and indexes remaining packages");

            // 2. WholeWord works on $Project::Env, @[User::Id], [dbo].[Orders] without matching $Project::EnvSuffix
            var wwDollar = SsisSolutionSearchEngine.Search(snapshot, new SsisSolutionSearchQuery("$Project::Env", WholeWord: true));
            var wwBracket = SsisSolutionSearchEngine.Search(snapshot, new SsisSolutionSearchQuery("[dbo].[Orders]", WholeWord: true));
            var wwAtVar = SsisSolutionSearchEngine.Search(snapshot, new SsisSolutionSearchQuery("@[User::Id]", WholeWord: true));
            var wwRegex = SsisSolutionSearchEngine.Search(snapshot, new SsisSolutionSearchQuery(@"\[dbo\]\.\[Orders\]", WholeWord: true, UseRegex: true));
            check(wwDollar.Matches.Count == 1
                && wwBracket.Matches.Count >= 1
                && wwAtVar.Matches.Count == 1
                && wwRegex.Matches.Count >= 1,
                "P1-27: WholeWord matches $Project::*, @[User::*], [dbo].[*] (both literal and UseRegex) without matching EnvSuffix");

            // 3. FindAllReferences scoped to projA does not include ProjB's identically named SharedDb connection
            var refsA = SsisSolutionSearchEngine.FindAllReferences(
                snapshot,
                new SsisFindReferencesQuery(SymbolName: "SharedDb", SymbolKind: SsisSymbolKinds.Connection, ProjectKey: "projA"));
            check(refsA.Matches.Count > 0 && refsA.Matches.All(m => m.ProjectKey == "projA"),
                "P1-27: FindAllReferences scopes connection/component identity resolution strictly by ProjectKey");
        }
        finally
        {
            if (Directory.Exists(tempRoot)) Directory.Delete(tempRoot, recursive: true);
        }
    }

    // =========================================================================
    // P1-28: Semantic Diff EventHandlers, scoped Variables, Outputs, Configs, Crypto
    // =========================================================================
    private static void CheckP128SemanticDiffEventHandlersVariablesOutputsConfigsAndEncryption(Action<bool, string> check)
    {
        const string beforeDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:DTSID="{70000000-0000-0000-0000-000000000001}" DTS:ObjectName="DiffPkg" DTS:ProtectionLevel="0">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="STOCK:SEQUENCE" DTS:DTSID="{70000000-0000-0000-0000-000000000002}" DTS:ObjectName="Seq1">
                  <DTS:Variables>
                    <DTS:Variable DTS:DTSID="{70000000-0000-0000-0000-000000000003}" DTS:Namespace="User" DTS:ObjectName="ScopedVar">
                      <DTS:VariableValue DTS:DataType="8">oldVal</DTS:VariableValue>
                    </DTS:Variable>
                  </DTS:Variables>
                </DTS:Executable>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:DTSID="{70000000-0000-0000-0000-000000000004}" DTS:ObjectName="DFT">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT\Split" name="Split" componentClassID="Microsoft.ConditionalSplit">
                          <outputs>
                            <output id="10" refId="Package\DFT\Split.Outputs[HighValue]" name="HighValue">
                              <properties>
                                <property name="FriendlyExpression" dataType="System.String">Amount &gt; 100</property>
                              </properties>
                            </output>
                          </outputs>
                        </component>
                      </components>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
              <DTS:EventHandlers>
                <DTS:EventHandler DTS:DTSID="{70000000-0000-0000-0000-000000000005}" DTS:EventName="OnError" DTS:ObjectName="OnError">
                  <DTS:Executables>
                    <DTS:Executable DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:DTSID="{70000000-0000-0000-0000-000000000006}" DTS:ObjectName="LogErr">
                      <DTS:ObjectData>
                        <SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:SqlStatementSource="INSERT INTO err VALUES (1)" />
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:EventHandler>
              </DTS:EventHandlers>
            </DTS:Executable>
            """;

        var afterDtsx = beforeDtsx
            .Replace("oldVal", "newVal")
            .Replace("Amount &gt; 100", "Amount &gt; 500")
            .Replace("INSERT INTO err VALUES (1)", "INSERT INTO err VALUES (2)");

        var diffDtsx = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtsx, beforeDtsx, afterDtsx, "DiffPkg.dtsx");
        check(diffDtsx.Items.Any(i => i.Category == "variable" && i.Name.Contains("ScopedVar", StringComparison.Ordinal))
            && diffDtsx.Items.Any(i => i.Category == "eventHandler" || i.Id.Contains("eventHandler", StringComparison.OrdinalIgnoreCase))
            && diffDtsx.Items.Any(i => i.Category == "dataFlowComponent" && i.Properties.Any(p => p.Path.Contains("HighValue", StringComparison.Ordinal) && p.Path.Contains("FriendlyExpression", StringComparison.Ordinal))),
            "P1-28: SsisSemanticDiffEngine diffs container-scoped variables, <DTS:EventHandlers>, and Conditional Split <output><properties>");

        // Multiple <Configuration> blocks keyed by name in .dtproj
        const string beforeDtproj = """
            <Project><DeploymentModel>Project</DeploymentModel><Configurations>
              <Configuration><Name>Development</Name><Options><TargetServerVersion>SQLServer2019</TargetServerVersion></Options></Configuration>
              <Configuration><Name>Release</Name><Options><TargetServerVersion>SQLServer2019</TargetServerVersion></Options></Configuration>
            </Configurations></Project>
            """;
        const string afterDtproj = """
            <Project><DeploymentModel>Project</DeploymentModel><Configurations>
              <Configuration><Name>Development</Name><Options><TargetServerVersion>SQLServer2019</TargetServerVersion></Options></Configuration>
              <Configuration><Name>Release</Name><Options><TargetServerVersion>SQLServer2022</TargetServerVersion></Options></Configuration>
            </Configurations></Project>
            """;
        var diffDtproj = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtproj, beforeDtproj, afterDtproj, "P.dtproj");
        check(diffDtproj.Items.Any(i => i.Name.Contains("Release", StringComparison.Ordinal) && i.Properties.Any(p => p.AfterValue == "SQLServer2022")),
            "P1-28: SsisSemanticDiffEngine diffs all .dtproj <Configuration> blocks keyed by name");

        // Child package <SSIS:Property SSIS:Name="Description"> must not leak into Project Settings metadata,
        // and EncryptAllWithPassword .dtproj must throw ENCRYPTED_PACKAGE_LOCKED without password and decrypt with password.
        const string dtprojWithChildPkgDescA = """
            <?xml version="1.0" encoding="utf-8"?>
            <Project>
              <DeploymentModel>Project</DeploymentModel>
              <DeploymentModelSpecificContent>
                <Manifest>
                  <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive">
                    <SSIS:Properties>
                      <SSIS:Property SSIS:Name="Name">ChildMetaProj</SSIS:Property>
                    </SSIS:Properties>
                    <SSIS:Packages>
                      <SSIS:Package SSIS:Name="Pkg1.dtsx" SSIS:EntryPoint="1" />
                    </SSIS:Packages>
                    <SSIS:DeploymentInfo>
                      <SSIS:PackageInfo>
                        <SSIS:PackageMetaData SSIS:Name="Pkg1.dtsx">
                          <SSIS:Properties>
                            <SSIS:Property SSIS:Name="Description">ChildPkgDescOld</SSIS:Property>
                          </SSIS:Properties>
                        </SSIS:PackageMetaData>
                      </SSIS:PackageInfo>
                    </SSIS:DeploymentInfo>
                  </SSIS:Project>
                </Manifest>
              </DeploymentModelSpecificContent>
            </Project>
            """;
        var dtprojWithChildPkgDescB = dtprojWithChildPkgDescA.Replace("ChildPkgDescOld", "ChildPkgDescNew");
        var diffChildMeta = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtproj, dtprojWithChildPkgDescA, dtprojWithChildPkgDescB, "ChildMetaProj.dtproj");
        check(!diffChildMeta.Items.Any(i => i.Category == "project" && i.Properties.Any(p => p.Path == "Description")),
            "P1-28: ExtractDtprojMetadata reads only top-level <SSIS:Project>/<SSIS:Properties> and does not leak child package Description");

        var crypto = SsisPasswordCryptoProvider.Instance;
        const string pw = "DiffEnc!2026";
        var encDtprojA = crypto.EncryptDtprojXml(dtprojWithChildPkgDescA, pw, SsisProtectionLevel.EncryptAllWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        var encDtprojB = crypto.EncryptDtprojXml(
            dtprojWithChildPkgDescA.Replace("Pkg1.dtsx", "Pkg2.dtsx"),
            pw,
            SsisProtectionLevel.EncryptAllWithPassword,
            SsisCipherAlgorithm.Aes256Cbc);
        string? lockedDtprojCode = null;
        try { _ = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtproj, encDtprojA, encDtprojB, "ChildMetaProj.dtproj"); }
        catch (SsisCoreException ex) { lockedDtprojCode = ex.Code; }
        var diffDtprojUnlocked = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtproj, encDtprojA, encDtprojB, "ChildMetaProj.dtproj", password: pw);
        check(lockedDtprojCode == "ENCRYPTED_PACKAGE_LOCKED"
            && diffDtprojUnlocked.WasEncrypted
            && diffDtprojUnlocked.Items.Any(i => i.Category == "package" && i.Name == "Pkg2.dtsx"),
            "P1-28: SsisSemanticDiffEngine throws ENCRYPTED_PACKAGE_LOCKED for locked EncryptAllWithPassword .dtproj and decrypts when unlocked");

        // EncryptAllWithPassword detection/decryption for Project.params and .conmgr
        const string plainParams = """
            <?xml version="1.0" encoding="utf-8"?>
            <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Parameter SSIS:Name="EnvName">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="ID">{70000000-0000-0000-0000-000000000020}</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">Dev</SSIS:Property>
                  <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
            </SSIS:Parameters>
            """;
        var encParamsA = crypto.EncryptProjectParamsXml(plainParams, pw, SsisProtectionLevel.EncryptAllWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        var encParamsB = crypto.EncryptProjectParamsXml(plainParams.Replace(">Dev<", ">Prod<"), pw, SsisProtectionLevel.EncryptAllWithPassword, SsisCipherAlgorithm.Aes256Cbc);

        string? lockedParamsCode = null;
        try { _ = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Params, encParamsA, encParamsB, "Project.params"); }
        catch (SsisCoreException ex) { lockedParamsCode = ex.Code; }
        var diffParamsUnlocked = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Params, encParamsA, encParamsB, "Project.params", password: pw);
        check(lockedParamsCode == "ENCRYPTED_PACKAGE_LOCKED"
            && diffParamsUnlocked.WasEncrypted
            && diffParamsUnlocked.Items.Any(i => i.Name == "$Project::EnvName" && i.Properties.Any(p => p.BeforeValue == "Dev" && p.AfterValue == "Prod")),
            "P1-28: SsisSemanticDiffEngine detects and decrypts EncryptAllWithPassword Project.params");

        const string plainConmgr = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:ConnectionManager xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="AppDb" DTS:DTSID="{70000000-0000-0000-0000-000000000021}" DTS:CreationName="OLEDB">
              <DTS:ObjectData>
                <DTS:ConnectionManager DTS:ConnectionString="Data Source=sql1;Initial Catalog=Db1;" />
              </DTS:ObjectData>
            </DTS:ConnectionManager>
            """;
        var encConmgrA = crypto.EncryptConnectionManagerXml(plainConmgr, pw, SsisProtectionLevel.EncryptAllWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        var encConmgrB = crypto.EncryptConnectionManagerXml(plainConmgr.Replace("sql1", "sql2"), pw, SsisProtectionLevel.EncryptAllWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        string? lockedConmgrCode = null;
        try { _ = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Conmgr, encConmgrA, encConmgrB, "AppDb.conmgr"); }
        catch (SsisCoreException ex) { lockedConmgrCode = ex.Code; }
        var diffConmgrUnlocked = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Conmgr, encConmgrA, encConmgrB, "AppDb.conmgr", password: pw);
        check(lockedConmgrCode == "ENCRYPTED_PACKAGE_LOCKED"
            && diffConmgrUnlocked.WasEncrypted
            && diffConmgrUnlocked.ModifiedCount > 0,
            "P1-28: SsisSemanticDiffEngine detects and decrypts EncryptAllWithPassword .conmgr");
    }

    // =========================================================================
    // P2-06: Package Linter SSIS001, SSIS004, SSIS005, SSIS011
    // =========================================================================
    private static void CheckP206PackageLinterPrecision(Action<bool, string> check)
    {
        const string lintDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:DTSID="{80000000-0000-0000-0000-000000000001}" DTS:ObjectName="LintPkg" DTS:ProtectionLevel="0">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[LogConn]" DTS:CreationName="FILE" DTS:DTSID="{80000000-0000-0000-0000-000000000002}" DTS:ObjectName="LogConn">
                  <DTS:ObjectData><DTS:ConnectionManager DTS:ConnectionString="C:\logs\ssis.log" /></DTS:ObjectData>
                </DTS:ConnectionManager>
                <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[PartialExprConn]" DTS:CreationName="OLEDB" DTS:DTSID="{80000000-0000-0000-0000-000000000003}" DTS:ObjectName="PartialExprConn">
                  <DTS:PropertyExpression DTS:Name="ServerName">@[$Project::Server]</DTS:PropertyExpression>
                  <DTS:ObjectData>
                    <DTS:ConnectionManager DTS:ConnectionString="Data Source=hardcoded.local;Initial Catalog=HardcodedDb;" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
              <DTS:LogProviders>
                <DTS:LogProvider DTS:ConfigString="LogConn" DTS:CreationName="Microsoft.LogProviderTextFile" DTS:DTSID="{80000000-0000-0000-0000-000000000004}" DTS:ObjectName="TextLog" />
              </DTS:LogProviders>
              <DTS:Variables>
                <DTS:Variable DTS:DTSID="{80000000-0000-0000-0000-000000000005}" DTS:Namespace="User" DTS:ObjectName="UsedInEventHandler">
                  <DTS:VariableValue DTS:DataType="8">ok</DTS:VariableValue>
                </DTS:Variable>
                <DTS:Variable DTS:DTSID="{80000000-0000-0000-0000-000000000006}" DTS:Namespace="User" DTS:ObjectName="UsedInCondSplit">
                  <DTS:VariableValue DTS:DataType="3">10</DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:DTSID="{80000000-0000-0000-0000-000000000007}" DTS:ObjectName="DFT">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT\SrcExists" name="SrcExists" componentClassID="Microsoft.OLEDBSource">
                          <properties>
                            <property name="AccessMode" dataType="System.Int32">2</property>
                            <property name="SqlCommand" dataType="System.String">SELECT Id FROM dbo.A WHERE EXISTS (SELECT * FROM dbo.B WHERE dbo.B.Id = dbo.A.Id)</property>
                          </properties>
                          <connections><connection id="10" refId="Package\DFT\SrcExists.Connections[OleDbConnection]" connectionManagerID="Package.ConnectionManagers[PartialExprConn]" name="OleDbConnection" /></connections>
                        </component>
                        <component id="2" refId="Package\DFT\SrcTableMode" name="SrcTableMode" componentClassID="Microsoft.OLEDBSource">
                          <properties>
                            <property name="AccessMode" dataType="System.Int32">0</property>
                            <property name="OpenRowset" dataType="System.String">[dbo].[Orders]</property>
                            <property name="SqlCommand" dataType="System.String">SELECT * FROM dbo.StaleUnusedQuery</property>
                          </properties>
                        </component>
                        <component id="3" refId="Package\DFT\CacheLookup" name="CacheLookup" componentClassID="Microsoft.Lookup">
                          <properties>
                            <property name="ConnectionType" dataType="System.Int32">1</property>
                            <property name="SqlCommand" dataType="System.String">SELECT * FROM dbo.StaleLookupSql</property>
                          </properties>
                        </component>
                        <component id="4" refId="Package\DFT\Split" name="Split" componentClassID="Microsoft.ConditionalSplit">
                          <outputs>
                            <output id="40" refId="Package\DFT\Split.Outputs[Match]" name="Match">
                              <properties>
                                <property name="FriendlyExpression" dataType="System.String">@[User::UsedInCondSplit] &gt; 0</property>
                              </properties>
                            </output>
                          </outputs>
                        </component>
                      </components>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
              <DTS:EventHandlers>
                <DTS:EventHandler DTS:DTSID="{80000000-0000-0000-0000-000000000008}" DTS:EventName="OnError" DTS:ObjectName="OnError">
                  <DTS:PropertyExpression DTS:Name="Description">@[User::UsedInEventHandler]</DTS:PropertyExpression>
                </DTS:EventHandler>
              </DTS:EventHandlers>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(lintDtsx);
        var result = SsisPackageLinter.Lint(pkg);
        var diags = result.Diagnostics;

        check(!diags.Any(d => d.Code == "SSIS001"),
            "P2-06: SSIS001 ignores EXISTS (SELECT * ...) and stale SqlCommand under AccessMode=0");
        check(!diags.Any(d => d.Code == "SSIS011"),
            "P2-06: SSIS011 ignores Cache Connection Manager (ConnectionType=1)");
        check(!diags.Any(d => d.Code == "SSIS004"
            && (d.Message.Contains("UsedInEventHandler", StringComparison.Ordinal)
                || d.Message.Contains("UsedInCondSplit", StringComparison.Ordinal)
                || d.Message.Contains("LogConn", StringComparison.Ordinal))),
            "P2-06: SSIS004 recognizes usage in EventHandlers, Conditional Split <output> expressions, and <DTS:LogProvider>");
        check(diags.Any(d => d.Code == "SSIS005"
                && d.Message.Contains("PartialExprConn", StringComparison.Ordinal)
                && d.Message.Contains("Initial Catalog", StringComparison.Ordinal)
                && !d.Message.Contains("Data Source", StringComparison.Ordinal)),
            "P2-06: SSIS005 still flags hardcoded Initial Catalog when only ServerName has a PropertyExpression");
    }

    // =========================================================================
    // P1-36 & P2-26: Lineage includeTraces:false, BoundedXmlTextReader, Tier B Adapter
    // =========================================================================
    private static void CheckP136AndP226LineageBoundedXmlAndTierBAdapter(Action<bool, string> check)
    {
        // 1. DataFlowLineageEngine includeTraces:false matches diagnostics with empty traces
        var df = new DtsxDataFlowPipeline
        {
            Components =
            [
                new DtsxPipelineComponent
                {
                    Id = "1",
                    RefId = "Package\\DFT\\Src",
                    Name = "Src",
                    ComponentClassId = "Microsoft.OLEDBSource",
                    Outputs =
                    [
                        new DtsxComponentOutput
                        {
                            Id = "10",
                            RefId = "Package\\DFT\\Src.Outputs[Out]",
                            Name = "Out",
                            OutputColumns =
                            [
                                new DtsxPipelineColumn { Id = "100", RefId = "Package\\DFT\\Src.Outputs[Out].Columns[A]", Name = "A", LineageId = "100", DataType = "i4" },
                            ],
                        },
                    ],
                },
                new DtsxPipelineComponent
                {
                    Id = "2",
                    RefId = "Package\\DFT\\Dest",
                    Name = "Dest",
                    ComponentClassId = "Microsoft.OLEDBDestination",
                    Inputs =
                    [
                        new DtsxComponentInput
                        {
                            Id = "20",
                            RefId = "Package\\DFT\\Dest.Inputs[In]",
                            Name = "In",
                            InputColumns =
                            [
                                new DtsxPipelineColumn { Id = "200", RefId = "Package\\DFT\\Dest.Inputs[In].Columns[Missing]", Name = "Missing", LineageId = "999", DataType = "i4" },
                            ],
                        },
                    ],
                },
            ],
            Paths =
            [
                new DtsxPipelinePath { Id = "30", RefId = "Package\\DFT.Paths[P1]", Name = "P1", StartId = "Package\\DFT\\Src.Outputs[Out]", EndId = "Package\\DFT\\Dest.Inputs[In]" },
            ],
        };
        var full = DataFlowLineageEngine.Analyze(df, includeTraces: true);
        var diagOnly = DataFlowLineageEngine.Analyze(df, includeTraces: false);
        check(full.TracesByLineageId.Count > 0
            && diagOnly.TracesByLineageId.Count == 0
            && diagOnly.Diagnostics.Count == full.Diagnostics.Count
            && diagOnly.Diagnostics.Select(d => d.Code).SequenceEqual(full.Diagnostics.Select(d => d.Code)),
            "P1-36: DataFlowLineageEngine.Analyze(df, includeTraces:false) returns identical diagnostics with empty traces");

        // 2. BoundedXmlTextReader circular ring buffer security invariants
        const string goodXml = """<?xml version="1.0" encoding="utf-8"?><!-- comment --><?pi target?><Root a="1 &amp; 2 &lt; 3 &gt; 4 &quot;5&quot; &apos;6&apos; &#65; &#x42;"><![CDATA[<!DOCTYPE fake>&fake;]]></Root>""";
        var parsedGood = SsisXml.Parse(goodXml);
        check(parsedGood.Root?.Attribute("a")?.Value == "1 & 2 < 3 > 4 \"5\" '6' A B"
            && parsedGood.Root?.Value == "<!DOCTYPE fake>&fake;",
            "P2-26: BoundedXmlTextReader preserves comments, PIs, standard/numeric entities, and CDATA");

        static bool ThrowsSecurity(string xml)
        {
            try { _ = SsisXml.Parse(xml); return false; }
            catch (SsisCoreException ex) { return ex.Code is SsisErrorCodes.XmlSecurityViolation or SsisErrorCodes.XmlTooLarge; }
        }
        check(ThrowsSecurity("""<!DOCTYPE foo><Root />""")
            && ThrowsSecurity("""<!ENTITY x "y"><Root />""")
            && ThrowsSecurity("""<Root>&customEntity;</Root>"""),
            "P2-26: BoundedXmlTextReader circular ring buffer still rejects DOCTYPE, ENTITY, and custom entity references");

        // 3. WrapperGenerator caches mapped row schema/name map in PreExecute and wraps outputBuffer when OutputColumnBindings is non-empty
        var sourceContract = new ScannedScriptContract(
            new SsisScriptContract
            {
                OutputColumns = [new ScriptContractColumnSlot("OutSlot", "string")],
            },
            "SharedNs",
            "MySource",
            ScriptContractEntryKind.TierBSource,
            "void",
            false,
            [],
            []);
        var srcBinding = new VariaScriptBinding(
            Kind: "scriptComponent",
            TargetId: "c1",
            ProjectName: "VstaSrc",
            SourcePath: "scripts/src",
            Tier: "tierB",
            SyncBinaryToSourceDtsx: false,
            IsLinked: true,
            InputColumnBindings: new SortedDictionary<string, string>(),
            OutputColumnBindings: new SortedDictionary<string, string> { ["OutSlot"] = "ConcreteOut" });
        var generatedSource = WrapperGenerator.GenerateTierBContractAdapter(sourceContract, "VstaSrc", "scriptComponent", srcBinding);

        var asyncTransformContract = new ScannedScriptContract(
            new SsisScriptContract
            {
                InputColumns = [new ScriptContractColumnSlot("InSlot", "string")],
                OutputColumns = [new ScriptContractColumnSlot("OutSlot", "string")],
            },
            "SharedNs",
            "MyAsyncTransform",
            ScriptContractEntryKind.TierBTransform,
            "void",
            true,
            [],
            []);
        var asyncBinding = srcBinding with
        {
            InputColumnBindings = new SortedDictionary<string, string> { ["InSlot"] = "SharedConcreteId" },
            OutputColumnBindings = new SortedDictionary<string, string> { ["OutSlot"] = "SharedConcreteId" },
        };
        var generatedAsync = WrapperGenerator.GenerateTierBContractAdapter(asyncTransformContract, "VstaAsync", "scriptComponent", asyncBinding);

        check(generatedSource.Content.Contains("CopyOutputBatch", StringComparison.Ordinal)
            && generatedSource.Content.Contains("VariaOutputBuffer<SsisRow>", StringComparison.Ordinal)
            && generatedAsync.Content.Contains("CopyOutputBatch", StringComparison.Ordinal)
            && generatedAsync.Content.Contains("_inputConcreteToSlot", StringComparison.Ordinal)
            && generatedAsync.Content.Contains("isAsync ? InputColumnMap.Count > 0", StringComparison.Ordinal)
            && generatedAsync.Content.Contains("_mappedRowSchema", StringComparison.Ordinal)
            && generatedAsync.Content.Contains("_mappedRowNameMap", StringComparison.Ordinal),
            "P2-26: WrapperGenerator caches separate input/merged maps in PreExecute, uses _inputConcreteToSlot for async rows (avoiding concrete-name collisions), and wraps outputBuffer");
    }

    // =========================================================================
    // P2-28: SsisActionService race, DataFlowPipelineEditor OutputId, LineageEngine
    // =========================================================================
    private static async Task CheckP228ActionRaceOutputIdAndLineageTypeLeakageAsync(Action<bool, string> check)
    {
        // 1. SsisActionService.AwaitJobOutcomeAsync: committed job ALWAYS runs AfterStopAsync even when Forgotten && token cancelled
        using var reads = new SsisService(new SsisChecks.FakeHost());
        using var actionService = new SsisActionService(new SsisChecks.FakeHost(), reads);
        var progress = new SsisActionService.JobProgress();
        progress.Commit();
        var cleanupOutcome = new SsisExecuteResult(
            [new ActionStepDto("done", "Remove the incomplete catalog", Compensates: true)],
            ElapsedMs: 1,
            Error: SsisErrors.Create(SsisCatalog.Current, "CANCELLED", "Cleaned up"));
        var jobTcs = new TaskCompletionSource<SsisExecuteResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var requestCts = new CancellationTokenSource();
        using var sourceCts = CancellationTokenSource.CreateLinkedTokenSource(requestCts.Token);

        var awaitTask = actionService.AwaitJobOutcomeAsync(
            jobTcs.Task,
            progress,
            isForgotten: () => true,
            sourceCts.Token,
            requestCts.Token,
            Stopwatch.StartNew());

        // Trigger simultaneous Stop + Forget race
        requestCts.Cancel();
        jobTcs.SetResult(cleanupOutcome);

        var raceResult = await awaitTask;
        check(raceResult.Steps.Count == 1 && raceResult.Steps[0].Compensates == true && raceResult.Error?.Code == "CANCELLED",
            "P2-28: SsisActionService committed job enters AfterStopAsync even when both Forgotten and requestToken are cancelled");

        // 2. DataFlowPipelineEditor.ApplyOutputColumnUpdates honors OutputId
        var multiOutComp = new DtsxPipelineComponent
        {
            Id = "1",
            RefId = "Package\\DFT\\Split",
            Name = "Split",
            ComponentClassId = "Microsoft.ConditionalSplit",
            Outputs =
            [
                new DtsxComponentOutput
                {
                    Id = "10",
                    RefId = "Package\\DFT\\Split.Outputs[OutA]",
                    Name = "OutA",
                    OutputColumns = [new DtsxPipelineColumn { Id = "100", RefId = "Package\\DFT\\Split.Outputs[OutA].Columns[Col]", Name = "Col", LineageId = "100", DataType = "i4" }],
                },
                new DtsxComponentOutput
                {
                    Id = "20",
                    RefId = "Package\\DFT\\Split.Outputs[OutB]",
                    Name = "OutB",
                    OutputColumns = [new DtsxPipelineColumn { Id = "200", RefId = "Package\\DFT\\Split.Outputs[OutB].Columns[Col]", Name = "Col", LineageId = "200", DataType = "i4" }],
                },
            ],
        };
        var editDf = new DtsxDataFlowPipeline { Components = [multiOutComp] };
        var editDfTask = new DtsxExecutable
        {
            DtsId = "{91000000-0000-0000-0000-000000000001}",
            RefId = "Package\\DFT",
            ObjectName = "DFT",
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            DataFlow = editDf,
        };
        DataFlowPipelineEditor.MergePipelineEdits(
            editDfTask,
            [
                new DataFlowComponentEdit(
                    Id: "1",
                    RefId: multiOutComp.RefId,
                    Name: multiOutComp.Name,
                    ComponentClassId: multiOutComp.ComponentClassId,
                    Description: null,
                    OutputColumns:
                    [
                        new DataFlowColumnEdit(LineageId: "200", Name: "ColUpdated", DataType: "wstr", Length: 64, Precision: null, Scale: null, CodePage: null, OutputId: "20"),
                    ]),
            ],
            []);
        check(multiOutComp.Outputs[0].OutputColumns[0].Name == "Col"
            && multiOutComp.Outputs[0].OutputColumns[0].DataType == "i4"
            && multiOutComp.Outputs[1].OutputColumns[0].Name == "ColUpdated"
            && multiOutComp.Outputs[1].OutputColumns[0].DataType == "wstr"
            && multiOutComp.Outputs[1].OutputColumns[0].Length == 64,
            "P2-28: DataFlowPipelineEditor.ApplyOutputColumnUpdates honors OutputId when component has multiple outputs");

        // 3. DataFlowLineageEngine ignores #999 inside string literals and does not leak upstream Length when DataType changes
        var lineageDf = new DtsxDataFlowPipeline
        {
            Components =
            [
                new DtsxPipelineComponent
                {
                    Id = "1",
                    RefId = "Package\\DFT\\Src",
                    Name = "Src",
                    ComponentClassId = "Microsoft.OLEDBSource",
                    Outputs =
                    [
                        new DtsxComponentOutput
                        {
                            Id = "10",
                            RefId = "Package\\DFT\\Src.Outputs[Out]",
                            Name = "Out",
                            OutputColumns =
                            [
                                new DtsxPipelineColumn { Id = "100", RefId = "Package\\DFT\\Src.Outputs[Out].Columns[TextCol]", Name = "TextCol", LineageId = "100", DataType = "wstr", Length = 100 },
                            ],
                        },
                    ],
                },
                new DtsxPipelineComponent
                {
                    Id = "2",
                    RefId = "Package\\DFT\\Conv",
                    Name = "Conv",
                    ComponentClassId = "Microsoft.DataConvert",
                    Inputs =
                    [
                        new DtsxComponentInput
                        {
                            Id = "20",
                            RefId = "Package\\DFT\\Conv.Inputs[In]",
                            Name = "In",
                            InputColumns =
                            [
                                new DtsxPipelineColumn { Id = "200", RefId = "Package\\DFT\\Conv.Inputs[In].Columns[TextCol]", Name = "TextCol", LineageId = "100", DataType = "wstr", Length = 100 },
                            ],
                        },
                    ],
                    Outputs =
                    [
                        new DtsxComponentOutput
                        {
                            Id = "21",
                            RefId = "Package\\DFT\\Conv.Outputs[Out]",
                            Name = "Out",
                            SynchronousInputId = "Package\\DFT\\Conv.Inputs[In]",
                            OutputColumns =
                            [
                                new DtsxPipelineColumn
                                {
                                    Id = "210",
                                    RefId = "Package\\DFT\\Conv.Outputs[Out].Columns[IntCol]",
                                    Name = "IntCol",
                                    LineageId = "210",
                                    DataType = "i4",
                                    UnknownElements =
                                    [
                                        MakeColumnProperties(
                                            ("SourceInputColumnLineageID", "#{100}"),
                                            ("Expression", "\"Order #999\" + #{100}")),
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
            Paths =
            [
                new DtsxPipelinePath { Id = "30", RefId = "Package\\DFT.Paths[P1]", Name = "P1", StartId = "Package\\DFT\\Src.Outputs[Out]", EndId = "Package\\DFT\\Conv.Inputs[In]" },
            ],
        };
        var graph = DataFlowLineageEngine.Analyze(lineageDf);
        var convCols = graph.ComponentColumns.Values.SelectMany(v => v).Where(c => c.LineageId == "210").ToList();
        var intColTrace = graph.TracesByLineageId["210"];
        check(!graph.Diagnostics.Any(d => d.Message.Contains("999", StringComparison.Ordinal))
            && convCols.Count > 0
            && convCols.All(c => string.Equals(c.DataType, "i4", StringComparison.OrdinalIgnoreCase) && c.Length is null)
            && !intColTrace.FormattedType.Contains("100", StringComparison.Ordinal),
            "P2-28: DataFlowLineageEngine skips #999 inside string literal and does not leak upstream wstr(100) Length onto i4 column");
    }

    // =========================================================================
    // P2-34: TierBProjectStager connections/multi-I/O/escaping, ScriptModels, Scanner
    // =========================================================================
    private static void CheckP234TierBStagerEscapingModelsAndContractScanner(Action<bool, string> check)
    {
        var manifest = new SsisScriptManifest
        {
            Kind = "scriptComponent",
            Tier = "tierB",
            Language = "csharp",
            VstaProjectName = "ProxyComp",
            ReadOnlyVariables = ["User::A"],
            ReadWriteVariables = ["User::B"],
            ProxyPathParameter = "$Project::ProxyPath",
        };
        var glue = TierBProjectStager.GenerateComponentProxyGlue(
            manifest,
            safeNamespace: "ProxyComp",
            workerAssemblyFileName: "ProxyComp.Worker.dll",
            deliveryMode: "verifiedCache",
            proxyPathParameter: "$Project::ProxyPath",
            batchSize: 1000);
        check(glue.Content.Contains("CaptureConnections()", StringComparison.Ordinal)
            && glue.Content.Contains("_asyncOutputBuffers", StringComparison.Ordinal)
            && glue.Content.Contains("HasSynchronousOutput", StringComparison.Ordinal)
            && glue.Content.Contains("_completedInputs.Clear()", StringComparison.Ordinal)
            && glue.Content.Contains("var deferEndOfRowset = expectedInputs > 1;", StringComparison.Ordinal)
            && glue.Content.Contains("if (!_deferEndOfRowset)", StringComparison.Ordinal),
            "P2-34: TierBProjectStager component proxy glue emits CaptureConnections(), clears _completedInputs in PreExecute, and defers SetEndOfRowset on multi-input async transforms");

        // EscapeCSharpString escapes \r, \n, \u0085, \u2028, \u2029, and ScriptModels rejects them in manifest fields
        var newlineRejected = false;
        try
        {
            var badManifest = new SsisScriptManifest
            {
                Kind = "scriptComponent",
                Tier = "tierB",
                Language = "csharp",
                VstaProjectName = "ProxyComp",
                ReadOnlyVariables = ["User::A\u2028Injected"],
            };
            _ = SsisScriptManifestSerializer.Write(badManifest);
        }
        catch (SsisCoreException)
        {
            newlineRejected = true;
        }
        var proxyPathRejected = false;
        try
        {
            var badProxy = new SsisScriptManifest
            {
                Kind = "scriptComponent",
                Tier = "tierB",
                Language = "csharp",
                VstaProjectName = "ProxyComp",
                ProxyPathParameter = "$Project::Proxy\u2029Path",
            };
            _ = SsisScriptManifestSerializer.Write(badProxy);
        }
        catch (SsisCoreException)
        {
            proxyPathRejected = true;
        }
        check(newlineRejected && proxyPathRejected,
            "P2-34: SsisScriptManifestSerializer rejects Unicode line separators (\\u2028/\\u2029) in variable names and ProxyPathParameter");

        // ScriptContractScanner handles @"C:\path\" verbatim strings without eating subsequent [SsisInput]
        const string verbatimContractCs = """
            using Varia.Ssis.ScriptSdk;

            namespace Demo;

            public sealed class VerbatimContractTransform : ISsisTransform
            {
                private const string PathA = @"C:\data\folder\";
                private const string PathB = $@"C:\data\""quoted""\";

                [SsisInput("EnvVar")]
                public string EnvVar { get; set; } = "";

                [InputColumn("CustomerId")]
                public int CustomerId { get; set; }

                [OutputColumn("Label")]
                public string Label { get; set; } = "";

                public void ProcessRow(SsisRow row, SsisContext context) { }
            }
            """;
        var scanned = ScriptContractScanner.Scan(manifest, [new SsisScriptSourceItem("VerbatimContractTransform.cs", verbatimContractCs)]);
        check(scanned.Contract.Inputs.Any(i => i.Name == "EnvVar")
            && scanned.Contract.InputColumns.Any(c => c.Name == "CustomerId")
            && scanned.Contract.OutputColumns.Any(c => c.Name == "Label"),
            "P2-34: ScriptContractScanner handles @\"C:\\path\\\" verbatim strings without swallowing subsequent [SsisInput]/[InputColumn]/[OutputColumn] attributes");
    }
}
