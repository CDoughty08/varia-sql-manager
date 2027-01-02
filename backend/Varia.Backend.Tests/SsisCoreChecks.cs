using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Expressions;

namespace Varia.Backend.Tests;

internal static class SsisCoreChecks
{
    public const string Argument = "--ssis-core-checks";

    public static void Run(Action<bool, string> check)
    {
        CheckDtsxRoundTripAndThirdPartyPreservation(check);
        CheckCleanGitVsMixedTeamAndSidecarSeeding(check);
        CheckXmlHardeningAndBombs(check);
        CheckPathGuardAttackMatrix(check);
        CheckSolutionAndProjectRoundTrips(check);
        CheckProjectParamsAndConmgrAndDontSaveSensitive(check);
        CheckPasswordCryptoSeam(check);
        CheckSsdtNestedLayoutTranslationAndNegativeOneBooleans(check);
        CheckUi539AndUi542Regressions(check);
    }

    private static void CheckUi539AndUi542Regressions(Action<bool, string> check)
    {
        // 1. UI-539 (#1767): SsisProjectSerializer preserves <SSIS:Property> crypto attributes (SSIS:Salt/IV/Algorithm/Sensitive)
        //    and preserves root-encrypted <SSIS:Project> ciphertext for EncryptAllWithPassword .dtproj round-trips.
        var crypto = new SsisPasswordCryptoProvider();
        const string pw = "DtprojRoundTrip!2026";

        var baseProject = new SsisProject
        {
            Name = "EncryptedRoundTripProj",
            ProjectGuid = "{AABBCCDD-1111-2222-3333-444455556666}",
            DeploymentModel = SsisDeploymentModel.Project,
            TargetServerVersion = SsisTargetServerVersion.SqlServer2022,
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
            Packages = { new SsisProjectPackageEntry { Name = "Main.dtsx", RelativePath = "Main.dtsx", DtsId = "{11111111-1111-1111-1111-111111111111}", EntryPoint = true } },
            ConnectionManagers = { new SsisProjectConnectionEntry { Name = "Db.conmgr", RelativePath = "Db.conmgr", DtsId = "{22222222-2222-2222-2222-222222222222}" } },
        };
        var plainDtproj = SsisProjectSerializer.Write(baseProject);

        // EncryptSensitiveWithPassword .dtproj round-trip
        var encSensDtproj = crypto.EncryptDtprojXml(plainDtproj, pw, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        var parsedSens = SsisProjectSerializer.Parse(encSensDtproj);
        var roundTrippedSens = SsisProjectSerializer.Write(parsedSens);
        check(parsedSens.PropertyAttributes.ContainsKey("PasswordVerifier")
            && roundTrippedSens.Contains("SSIS:Salt=", StringComparison.Ordinal)
            && roundTrippedSens.Contains("SSIS:IV=", StringComparison.Ordinal)
            && roundTrippedSens.Contains("SSIS:Algorithm=", StringComparison.Ordinal)
            && crypto.TryVerifyProjectPassword(roundTrippedSens, pw)
            && !crypto.TryVerifyProjectPassword(roundTrippedSens, "WrongPass!999"),
            "UI-539: EncryptSensitiveWithPassword .dtproj round-trip preserves PasswordVerifier SSIS:Salt/IV/Algorithm attributes and verifies cleanly");
        var decSensDtproj = crypto.DecryptDtprojXml(roundTrippedSens, pw);
        check(SsisProjectSerializer.Parse(decSensDtproj).Packages.Count == 1,
            "UI-539: Round-tripped EncryptSensitiveWithPassword .dtproj decrypts cleanly");

        // EncryptAllWithPassword .dtproj round-trip
        var encAllDtproj = crypto.EncryptDtprojXml(plainDtproj, pw, SsisProtectionLevel.EncryptAllWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        var parsedAll = SsisProjectSerializer.Parse(encAllDtproj);
        var roundTrippedAll = SsisProjectSerializer.Write(parsedAll);
        check(parsedAll.EncryptedSsisProjectElement is not null
            && crypto.TryVerifyProjectPassword(roundTrippedAll, pw)
            && !crypto.TryVerifyProjectPassword(roundTrippedAll, "WrongPass!999"),
            "UI-539: EncryptAllWithPassword .dtproj round-trip preserves <SSIS:Project> ciphertext and verifies password cleanly");
        var decAllDtproj = crypto.DecryptDtprojXml(roundTrippedAll, pw);
        var decAllModel = SsisProjectSerializer.Parse(decAllDtproj);
        check(decAllModel.Name == "EncryptedRoundTripProj"
            && decAllModel.Packages.Count == 1
            && decAllModel.ConnectionManagers.Count == 1,
            "UI-539: Round-tripped EncryptAllWithPassword .dtproj decrypts back to full package & connection manifest");

        // Direct <Manifest><EncryptedData ...>...</EncryptedData></Manifest> round-trip
        const string directEncDtproj = """
            <?xml version="1.0" encoding="utf-8"?>
            <Project xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
              <DeploymentModel>Project</DeploymentModel>
              <ProductVersion>16.0.5035.3</ProductVersion>
              <SchemaVersion>9.0.1.0</SchemaVersion>
              <Configurations>
                <Configuration>
                  <Name>Development</Name>
                  <Options>
                    <TargetServerVersion>SQLServer2022</TargetServerVersion>
                    <ProtectionLevel>EncryptAllWithPassword</ProtectionLevel>
                  </Options>
                </Configuration>
              </Configurations>
              <DeploymentModelSpecificContent>
                <Manifest>
                  <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#" Salt="AAAA" IV="BBBB">
                    <CipherData><CipherValue>DIRECT_MANIFEST_CIPHERTEXT</CipherValue></CipherData>
                  </EncryptedData>
                </Manifest>
              </DeploymentModelSpecificContent>
            </Project>
            """;
        var parsedDirectEnc = SsisProjectSerializer.Parse(directEncDtproj, "DirectEnc");
        var writtenDirectEnc = SsisProjectSerializer.Write(parsedDirectEnc);
        check(parsedDirectEnc.EncryptedSsisProjectElement is not null
            && writtenDirectEnc.Contains("DIRECT_MANIFEST_CIPHERTEXT", StringComparison.Ordinal)
            && !writtenDirectEnc.Contains("<SSIS:Project", StringComparison.Ordinal),
            "UI-539: Direct <Manifest><EncryptedData/></Manifest> round-trips verbatim without overwriting with empty <SSIS:Project>");

        // 2. UI-542 (#1770): DtsxDataFlow.StripSensitive & Write(stripSensitive: true) scrub Algorithm attribute
        //    and ServerPassword/ProxyPassword/FtpPassword/SmtpPassword elements consistently with ConnectionManagerDocument.
        const string dfSecretDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" DTS:refId="Package" DTS:ObjectName="DfScrubPkg" DTS:ProtectionLevel="0">
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\DFT" DTS:CreationName="Microsoft.Pipeline" DTS:ObjectName="DFT">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" componentClassID="Vendor.Custom" name="CustomComp">
                          <properties>
                            <property name="SecretProp" dataType="System.String" state="encrypted" Salt="c2FsdA==" IV="aXY=" Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc">prop-secret-val</property>
                          </properties>
                          <DTS:ServerPassword>comp-srv-pw</DTS:ServerPassword>
                          <DTS:ProxyPassword>comp-proxy-pw</DTS:ProxyPassword>
                          <DTS:FtpPassword>comp-ftp-pw</DTS:FtpPassword>
                          <DTS:SmtpPassword>comp-smtp-pw</DTS:SmtpPassword>
                          <SSIS:ServerPassword>ssis-srv-pw</SSIS:ServerPassword>
                        </component>
                      </components>
                      <DTS:ServerPassword>pipe-srv-pw</DTS:ServerPassword>
                      <DTS:ProxyPassword>pipe-proxy-pw</DTS:ProxyPassword>
                      <DTS:FtpPassword>pipe-ftp-pw</DTS:FtpPassword>
                      <DTS:SmtpPassword>pipe-smtp-pw</DTS:SmtpPassword>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var dfPkgWrite = DtsxSerializer.Parse(dfSecretDtsx);
        var strippedWriteXml = DtsxSerializer.Write(dfPkgWrite, DtsxSaveMode.CleanGit, stripSensitive: true);
        var dfPkgInPlace = DtsxSerializer.Parse(dfSecretDtsx);
        dfPkgInPlace.Executables[0].DataFlow!.StripSensitive();
        var strippedInPlaceXml = DtsxSerializer.Write(dfPkgInPlace, DtsxSaveMode.CleanGit, stripSensitive: false);

        foreach (var (modeName, xml) in new[] { ("Write(stripSensitive:true)", strippedWriteXml), ("StripSensitive()", strippedInPlaceXml) })
        {
            check(!xml.Contains("Algorithm=", StringComparison.OrdinalIgnoreCase)
                && !xml.Contains("aes256-cbc", StringComparison.OrdinalIgnoreCase)
                && !xml.Contains("prop-secret-val", StringComparison.Ordinal)
                && !xml.Contains("comp-srv-pw", StringComparison.Ordinal)
                && !xml.Contains("comp-proxy-pw", StringComparison.Ordinal)
                && !xml.Contains("comp-ftp-pw", StringComparison.Ordinal)
                && !xml.Contains("comp-smtp-pw", StringComparison.Ordinal)
                && !xml.Contains("ssis-srv-pw", StringComparison.Ordinal)
                && !xml.Contains("pipe-srv-pw", StringComparison.Ordinal)
                && !xml.Contains("pipe-proxy-pw", StringComparison.Ordinal)
                && !xml.Contains("pipe-ftp-pw", StringComparison.Ordinal)
                && !xml.Contains("pipe-smtp-pw", StringComparison.Ordinal),
                $"UI-542: DtsxDataFlow {modeName} strips Algorithm attribute and ServerPassword/ProxyPassword/FtpPassword/SmtpPassword elements");
        }
    }

    private static void CheckDtsxRoundTripAndThirdPartyPreservation(Action<bool, string> check)
    {
        const string sampleDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable
              xmlns:DTS="www.microsoft.com/SqlServer/Dts"
              xmlns:Vendor="urn:vendor:custom-ssis"
              DTS:refId="Package"
              DTS:CreationDate="1/15/2026 10:00:00 AM"
              DTS:CreationName="Microsoft.Package"
              DTS:CreatorComputerName="BUILDHOST"
              DTS:CreatorName="CORP\etl"
              DTS:Description="Sales nightly load"
              DTS:DTSID="{11111111-1111-1111-1111-111111111111}"
              DTS:ExecutableType="Microsoft.Package"
              DTS:LocaleID="1033"
              DTS:ObjectName="LoadSales"
              DTS:PackageType="5"
              DTS:ProtectionLevel="0"
              DTS:VersionBuild="7"
              DTS:VersionGUID="{22222222-2222-2222-2222-222222222222}">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager
                  DTS:refId="Package.ConnectionManagers[StageDb]"
                  DTS:CreationName="OLEDB"
                  DTS:DTSID="{33333333-3333-3333-3333-333333333333}"
                  DTS:ObjectName="StageDb">
                  <DTS:PropertyExpression DTS:Name="ConnectionString">@[$Project::StageConn]</DTS:PropertyExpression>
                  <DTS:ObjectData>
                    <DTS:ConnectionManager
                      DTS:RetainSameConnection="True"
                      DTS:ConnectionString="Data Source=sql01;Initial Catalog=Stage;Provider=MSOLEDBSQL.1;Integrated Security=SSPI;" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
              <DTS:PackageParameters>
                <DTS:PackageParameter
                  DTS:CreationName=""
                  DTS:DataType="8"
                  DTS:DTSID="{44444444-4444-4444-4444-444444444444}"
                  DTS:ObjectName="BatchDate"
                  DTS:Required="True">
                  <DTS:Property DTS:DataType="8" DTS:Name="ParameterValue">2026-01-15</DTS:Property>
                </DTS:PackageParameter>
              </DTS:PackageParameters>
              <DTS:Variables>
                <DTS:Variable
                  DTS:CreationName=""
                  DTS:DTSID="{55555555-5555-5555-5555-555555555555}"
                  DTS:EvaluateAsExpression="True"
                  DTS:Expression="@[$Package::BatchDate]"
                  DTS:Namespace="User"
                  DTS:ObjectName="EffectiveDate">
                  <DTS:VariableValue DTS:DataType="8">2026-01-15</DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
              <DTS:Executables>
                <DTS:Executable
                  DTS:refId="Package\Sequence Container"
                  DTS:CreationName="STOCK:SEQUENCE"
                  DTS:DTSID="{66666666-6666-6666-6666-666666666666}"
                  DTS:ExecutableType="STOCK:SEQUENCE"
                  DTS:ObjectName="Sequence Container">
                  <DTS:Executables>
                    <DTS:Executable
                      DTS:refId="Package\Sequence Container\Execute SQL Task"
                      DTS:CreationName="Microsoft.ExecuteSQLTask"
                      DTS:DTSID="{77777777-7777-7777-7777-777777777777}"
                      DTS:ExecutableType="Microsoft.ExecuteSQLTask"
                      DTS:ObjectName="Execute SQL Task">
                      <DTS:ObjectData>
                        <SQLTask:SqlTaskData
                          xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask"
                          SQLTask:Connection="{33333333-3333-3333-3333-333333333333}"
                          SQLTask:SqlStatementSource="TRUNCATE TABLE stg.Sales;" />
                      </DTS:ObjectData>
                    </DTS:Executable>
                    <DTS:Executable
                      DTS:refId="Package\Sequence Container\Third Party Task"
                      DTS:CreationName="Vendor.CustomSuperTask, Vendor.Ssis, Version=3.0.0.0"
                      DTS:DTSID="{88888888-8888-8888-8888-888888888888}"
                      DTS:ObjectName="Third Party Task">
                      <DTS:ObjectData>
                        <Vendor:SuperConfig mode="fast" retries="3">
                          <!-- Vendor comment preserved -->
                          <Vendor:Endpoint>https://api.example.invalid/v2</Vendor:Endpoint>
                          <Vendor:Expression><![CDATA[a < b && c > d]]></Vendor:Expression>
                        </Vendor:SuperConfig>
                      </DTS:ObjectData>
                    </DTS:Executable>
                    <DTS:Executable
                      DTS:refId="Package\Sequence Container\Data Flow Task"
                      DTS:CreationName="Microsoft.Pipeline"
                      DTS:DTSID="{99999999-9999-9999-9999-999999999999}"
                      DTS:ExecutableType="Microsoft.Pipeline"
                      DTS:ObjectName="Data Flow Task">
                      <DTS:ObjectData>
                        <pipeline version="1" defaultBufferMaxRows="10000" defaultBufferSize="10485760">
                          <components>
                            <component refId="Package\Sequence Container\Data Flow Task\OLE DB Source" id="10" componentClassID="Microsoft.OLEDBSource" name="OLE DB Source" version="7">
                              <properties>
                                <property name="SqlCommand" dataType="System.String">SELECT Id, Amount FROM dbo.Sales</property>
                                <property name="CustomBlob" dataType="System.Object">
                                  <Vendor:ExtraMeta tag="preserve-me" />
                                </property>
                              </properties>
                              <connections>
                                <connection refId="Package\Sequence Container\Data Flow Task\OLE DB Source.Connections[OleDbConnection]" id="11" name="OleDbConnection" connectionManagerID="Package.ConnectionManagers[StageDb]" />
                              </connections>
                              <outputs>
                                <output refId="Package\Sequence Container\Data Flow Task\OLE DB Source.Outputs[OLE DB Source Output]" id="12" name="OLE DB Source Output">
                                  <outputColumns>
                                    <outputColumn refId="Package\Sequence Container\Data Flow Task\OLE DB Source.Outputs[OLE DB Source Output].Columns[Id]" id="13" name="Id" lineageId="13" dataType="i4" />
                                  </outputColumns>
                                </output>
                                <output refId="Package\Sequence Container\Data Flow Task\OLE DB Source.Outputs[OLE DB Source Error Output]" id="14" name="OLE DB Source Error Output" isErrorOut="true" />
                              </outputs>
                            </component>
                            <component refId="Package\Sequence Container\Data Flow Task\OLE DB Destination" id="20" componentClassID="Microsoft.OLEDBDestination" name="OLE DB Destination" version="4">
                              <inputs>
                                <input refId="Package\Sequence Container\Data Flow Task\OLE DB Destination.Inputs[OLE DB Destination Input]" id="21" name="OLE DB Destination Input" hasSideEffects="true">
                                  <inputColumns>
                                    <inputColumn refId="Package\Sequence Container\Data Flow Task\OLE DB Destination.Inputs[OLE DB Destination Input].Columns[Id]" id="22" lineageId="13" cachedName="Id" usageType="readOnly" />
                                  </inputColumns>
                                </input>
                              </inputs>
                            </component>
                          </components>
                          <paths>
                            <path refId="Package\Sequence Container\Data Flow Task.Paths[OLE DB Source Output]" id="30" name="OLE DB Source Output" startId="Package\Sequence Container\Data Flow Task\OLE DB Source.Outputs[OLE DB Source Output]" endId="Package\Sequence Container\Data Flow Task\OLE DB Destination.Inputs[OLE DB Destination Input]" />
                          </paths>
                        </pipeline>
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                  <DTS:PrecedenceConstraints>
                    <DTS:PrecedenceConstraint
                      DTS:refId="Package\Sequence Container.PrecedenceConstraints[Constraint]"
                      DTS:DTSID="{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}"
                      DTS:EvalOp="3"
                      DTS:Expression="@[User::EffectiveDate] != &quot;&quot;"
                      DTS:From="Package\Sequence Container\Execute SQL Task"
                      DTS:LogicalAnd="True"
                      DTS:ObjectName="Constraint"
                      DTS:To="Package\Sequence Container\Data Flow Task"
                      DTS:Value="0" />
                  </DTS:PrecedenceConstraints>
                </DTS:Executable>
              </DTS:Executables>
              <DTS:EventHandlers>
                <DTS:EventHandler
                  DTS:refId="Package.EventHandlers[OnError]"
                  DTS:CreationName="OnError"
                  DTS:DTSID="{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}"
                  DTS:EventID="1001"
                  DTS:EventName="OnError">
                  <DTS:Executables>
                    <DTS:Executable
                      DTS:refId="Package.EventHandlers[OnError]\Log Error"
                      DTS:CreationName="Microsoft.ExecuteSQLTask"
                      DTS:DTSID="{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}"
                      DTS:ObjectName="Log Error" />
                  </DTS:Executables>
                </DTS:EventHandler>
              </DTS:EventHandlers>
            </DTS:Executable>
            """;

        var pkg1 = DtsxSerializer.Parse(sampleDtsx);
        check(pkg1.ObjectName == "LoadSales" && pkg1.PackageFormatVersion == 8 && pkg1.DtsId == "{11111111-1111-1111-1111-111111111111}",
            "dtsx parses package metadata, format version 8, and DTSID");
        check(pkg1.Executables.Count == 1 && pkg1.Executables[0].Executables.Count == 3
            && pkg1.Executables[0].PrecedenceConstraints.Count == 1
            && pkg1.Executables[0].PrecedenceConstraints[0].EvalOp == 3
            && pkg1.Executables[0].PrecedenceConstraints[0].LogicalAnd == true,
            "dtsx parses nested containers, child tasks, and expression precedence constraints");
        check(pkg1.EventHandlers.Count == 1 && pkg1.EventHandlers[0].EventName == "OnError"
            && pkg1.EventHandlers[0].Executables.Count == 1,
            "dtsx parses package event handlers");

        var dfTask = pkg1.Executables[0].Executables[2];
        check(dfTask.DataFlow is not null && dfTask.DataFlow.Components.Count == 2 && dfTask.DataFlow.Paths.Count == 1
            && dfTask.DataFlow.Components[0].Outputs.Count == 2 && dfTask.DataFlow.Components[0].Outputs[1].IsErrorOut
            && dfTask.DataFlow.Components[1].Inputs[0].InputColumns[0].LineageId == "13",
            "dtsx parses Data Flow pipeline components, error outputs, columns, and paths");

        var thirdParty = pkg1.Executables[0].Executables[1];
        var vendorNs = XNamespace.Get("urn:vendor:custom-ssis");
        check(thirdParty.RawObjectData is not null
            && thirdParty.RawObjectData.Element(vendorNs + "SuperConfig") is { } vendorCfg
            && vendorCfg.Attribute("mode")?.Value == "fast"
            && vendorCfg.Nodes().OfType<XComment>().Any(c => c.Value.Contains("Vendor comment preserved", StringComparison.Ordinal))
            && vendorCfg.Element(vendorNs + "Expression")?.Nodes().OfType<XCData>().Any(cd => cd.Value == "a < b && c > d") == true,
            "dtsx preserves unknown 3rd-party DTS:ObjectData XML, namespaces, comments, and CDATA");

        var canonical1 = DtsxSerializer.Write(pkg1, DtsxSaveMode.CleanGit);
        var pkg2 = DtsxSerializer.Parse(canonical1);
        var canonical2 = DtsxSerializer.Write(pkg2, DtsxSaveMode.CleanGit);
        check(canonical1 == canonical2 && !canonical1.Contains("\r\n", StringComparison.Ordinal),
            "dtsx canonical serialization is deterministic byte-for-byte with LF line endings");
        check(canonical2.Contains("{88888888-8888-8888-8888-888888888888}", StringComparison.Ordinal)
            && canonical2.Contains("Vendor:SuperConfig", StringComparison.Ordinal)
            && canonical2.Contains("Vendor:ExtraMeta", StringComparison.Ordinal)
            && canonical2.Contains("Vendor comment preserved", StringComparison.Ordinal)
            && canonical2.Contains("<![CDATA[a < b && c > d]]>", StringComparison.Ordinal),
            "dtsx round-trip preserves DTSIDs, 3rd-party ObjectData payloads, and custom pipeline property XML losslessly");
    }

    private static void CheckCleanGitVsMixedTeamAndSidecarSeeding(Action<bool, string> check)
    {
        const string dtsxWithDesignTime = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:DTSID="{10000000-0000-0000-0000-000000000001}" DTS:ObjectName="LayoutPkg" DTS:ProtectionLevel="0">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\Seq" DTS:CreationName="STOCK:SEQUENCE" DTS:DTSID="{10000000-0000-0000-0000-000000000002}" DTS:ObjectName="Seq" />
                <DTS:Executable DTS:refId="Package\DFT" DTS:CreationName="Microsoft.Pipeline" DTS:DTSID="{10000000-0000-0000-0000-000000000003}" DTS:ObjectName="DFT" />
              </DTS:Executables>
              <DTS:DesignTimeProperties><![CDATA[<?xml version="1.0"?>
            <Objects Version="8">
              <Package design-time-name="Package">
                <LayoutInfo>
                  <GraphLayout Capacity="4" xmlns="clr-namespace:Microsoft.SqlServer.IntegrationServices.Designer.Model.Serialization;assembly=Microsoft.SqlServer.IntegrationServices.Graph">
                    <NodeLayout Size="150,42" Id="Package\DFT" TopLeft="120,80" />
                    <ContainerLayout HeaderHeight="43" IsExpanded="False" PanelSize="240,120" Size="240,163" Id="Package\Seq" TopLeft="360,80" />
                    <AnnotationLayout Text="Seeded note" Size="180,48" Id="ann-1" TopLeft="40,20" />
                    <AnnotationLayout Text="No id note" Size="120,40" TopLeft="10,20" />
                  </GraphLayout>
                </LayoutInfo>
              </Package>
              <TaskHost design-time-name="Package\DFT">
                <LayoutInfo>
                  <GraphLayout Capacity="4" xmlns="clr-namespace:Microsoft.SqlServer.IntegrationServices.Designer.Model.Serialization;assembly=Microsoft.SqlServer.IntegrationServices.Graph">
                    <NodeLayout Size="150,42" Id="Package\DFT\Source" TopLeft="50,30" />
                  </GraphLayout>
                </LayoutInfo>
              </TaskHost>
            </Objects>]]></DTS:DesignTimeProperties>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(dtsxWithDesignTime);

        var cleanXml = DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit);
        check(!cleanXml.Contains("DesignTimeProperties", StringComparison.Ordinal),
            "Clean Git Mode strips DTS:DesignTimeProperties");

        var mixedXml1 = DtsxSerializer.Write(pkg, DtsxSaveMode.MixedTeam);
        var mixedPkg2 = DtsxSerializer.Parse(mixedXml1);
        var mixedXml2 = DtsxSerializer.Write(mixedPkg2, DtsxSaveMode.MixedTeam);
        check(mixedXml1.Contains("DesignTimeProperties", StringComparison.Ordinal)
            && mixedXml1.Contains("TopLeft=\"120,80\"", StringComparison.Ordinal)
            && mixedXml1 == mixedXml2,
            "Mixed-Team Mode preserves existing DTS:DesignTimeProperties deterministically");

        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-ssis-layout-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            var pkgRel = "Packages/LayoutPkg.dtsx";
            Directory.CreateDirectory(Path.Combine(tempRoot, "Packages"));
            File.WriteAllText(Path.Combine(tempRoot, "Packages", "LayoutPkg.dtsx"), dtsxWithDesignTime, Encoding.UTF8);

            check(VariaLayoutSerializer.GetSidecarRelativePath(pkgRel) == "Packages/.varia/LayoutPkg.dtsx.varia.json",
                "sidecar path maps to .varia/<Package>.dtsx.varia.json");

            // First open seeds once and persists sidecar (including deterministic fallback ID for annotations missing Id).
            var seeded = VariaLayoutSerializer.LoadOrSeedFile(tempRoot, pkgRel, pkg, persistIfSeeded: true);
            var seededAgain = VariaLayoutSerializer.SeedFromDesignTimeProperties(pkg);
            check(seeded.SeededFromDesignTime
                && seeded.ControlFlow.Nodes.TryGetValue(@"Package\DFT", out var dftGeom) && dftGeom == new VariaNodeGeometry(120, 80, 150, 42, false)
                && seeded.ControlFlow.Nodes.TryGetValue(@"Package\Seq", out var seqGeom) && seqGeom == new VariaNodeGeometry(360, 80, 240, 163, true)
                && seeded.ControlFlow.Annotations.Count == 2 && seeded.ControlFlow.Annotations[0].Text == "Seeded note"
                && seeded.ControlFlow.Annotations[1].Id == "annotation-2"
                && VariaLayoutSerializer.WriteJson(seeded) == VariaLayoutSerializer.WriteJson(seededAgain)
                && seeded.DataFlows.TryGetValue(@"Package\DFT", out var dfCanvas)
                && dfCanvas.Nodes.TryGetValue(@"Package\DFT\Source", out var srcGeom) && srcGeom == new VariaNodeGeometry(50, 30, 150, 42, false),
                "varia.json sidecar seeds control flow, collapsed containers, deterministic annotation IDs, and data flow geometry from DesignTimeProperties");

            var sidecarFile = VariaLayoutSerializer.GetSidecarContainedPath(tempRoot, pkgRel);
            check(File.Exists(sidecarFile), "persisted varia.json sidecar exists on disk");

            // A directory planted at the sidecar file path must be refused with SSIS_PATH_VIOLATION.
            var dirPkgRel = "Packages/DirSidecarPkg.dtsx";
            File.WriteAllText(Path.Combine(tempRoot, "Packages", "DirSidecarPkg.dtsx"), dtsxWithDesignTime, Encoding.UTF8);
            var plantedSidecarDir = VariaLayoutSerializer.GetSidecarContainedPath(tempRoot, dirPkgRel);
            Directory.CreateDirectory(plantedSidecarDir);
            check(ThrowsPathViolation(() => VariaLayoutSerializer.LoadOrSeedFile(tempRoot, dirPkgRel, pkg)),
                "varia.json LoadOrSeedFile refuses a directory planted at the sidecar file path");

            // Mutate saved sidecar coordinates; reloading with different DesignTimeProperties must NOT overwrite existing sidecar!
            seeded.ControlFlow.Nodes[@"Package\DFT"] = new VariaNodeGeometry(999, 777, 150, 42, false);
            var json1 = VariaLayoutSerializer.WriteJson(seeded);
            File.WriteAllText(sidecarFile, json1, new UTF8Encoding(false));

            var reloaded = VariaLayoutSerializer.LoadOrSeedFile(tempRoot, pkgRel, pkg, persistIfSeeded: true);
            var json2 = VariaLayoutSerializer.WriteJson(reloaded);
            check(reloaded.ControlFlow.Nodes[@"Package\DFT"].X == 999
                && reloaded.ControlFlow.Nodes[@"Package\DFT"].Y == 777
                && json1 == json2
                && !json1.Contains("\r\n", StringComparison.Ordinal),
                "existing varia.json sidecar is preserved on subsequent opens and serialized deterministically with LF");
        }
        finally
        {
            SafeDeleteDirectory(tempRoot);
        }
    }

    private static void CheckXmlHardeningAndBombs(Action<bool, string> check)
    {
        const string xxePayload = """
            <?xml version="1.0" encoding="utf-8"?>
            <!DOCTYPE foo [
              <!ENTITY xxe SYSTEM "file:///etc/passwd">
            ]>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="&xxe;" />
            """;

        const string billionLaughs = """
            <?xml version="1.0" encoding="utf-8"?>
            <!DOCTYPE lolz [
              <!ENTITY lol "lol">
              <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
              <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
              <!ENTITY lol4 "&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;">
            ]>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="&lol4;" />
            """;

        const string parameterEntityXxe = """
            <?xml version="1.0" encoding="utf-8"?>
            <!DOCTYPE foo [
              <!ENTITY % pe SYSTEM "http://127.0.0.1:9/evil.dtd">
              %pe;
            ]>
            <Project />
            """;

        static bool ThrowsCode(Action act, string expectedCode)
        {
            try
            {
                act();
                return false;
            }
            catch (SsisCoreException error)
            {
                return error.Code == expectedCode;
            }
        }

        check(ThrowsCode(() => DtsxSerializer.Parse(xxePayload), SsisErrorCodes.XmlSecurityViolation),
            "XXE external entity DTD in .dtsx is refused");
        check(ThrowsCode(() => DtsxSerializer.Parse(billionLaughs), SsisErrorCodes.XmlSecurityViolation),
            "Billion laughs DTD entity expansion in .dtsx is refused");
        check(ThrowsCode(() => SsisProjectSerializer.Parse(parameterEntityXxe), SsisErrorCodes.XmlSecurityViolation),
            "Parameter entity XXE in .dtproj is refused");
        check(ThrowsCode(() => SsisSolutionSerializer.ParseSlnx("<!DOCTYPE s [<!ENTITY a 'x'>]><Solution/>"), SsisErrorCodes.XmlSecurityViolation),
            "DTD in .slnx is refused");
        check(ThrowsCode(() => ProjectParamsSerializer.Parse("<!DOCTYPE p [<!ENTITY a 'x'>]><SSIS:Parameters xmlns:SSIS='www.microsoft.com/SqlServer/SSIS'/>"), SsisErrorCodes.XmlSecurityViolation),
            "DTD in Project.params is refused");
        check(ThrowsCode(() => ConnectionManagerSerializer.Parse("<!DOCTYPE c [<!ENTITY a 'x'>]><DTS:ConnectionManager xmlns:DTS='www.microsoft.com/SqlServer/Dts'/>"), SsisErrorCodes.XmlSecurityViolation),
            "DTD in .conmgr is refused");

        // XXE nested inside <DTS:DesignTimeProperties> CDATA must ALSO be refused during sidecar seeding.
        const string cdataXxeDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="EvilLayout">
              <DTS:DesignTimeProperties><![CDATA[<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><Objects>&e;</Objects>]]></DTS:DesignTimeProperties>
            </DTS:Executable>
            """;
        var cdataPkg = DtsxSerializer.Parse(cdataXxeDtsx);
        check(ThrowsCode(() => VariaLayoutSerializer.SeedFromDesignTimeProperties(cdataPkg), SsisErrorCodes.XmlSecurityViolation),
            "XXE inside DTS:DesignTimeProperties CDATA is refused during sidecar seeding");

        // Excessive element nesting depth must be refused.
        var deepSb = new StringBuilder();
        for (var i = 0; i < 40; i++) deepSb.Append("<a>");
        for (var i = 0; i < 40; i++) deepSb.Append("</a>");
        check(ThrowsCode(() => SsisXml.Parse(deepSb.ToString(), new SsisXmlLimits(MaxDepth: 16)), SsisErrorCodes.XmlDepthExceeded),
            "XML nesting depth beyond MaxDepth is refused");

        // Excessive character count must be refused for both Parse(string) and Load(Stream), independent of UI locale.
        var bigXml = "<Root>" + new string('x', 4096) + "</Root>";
        check(ThrowsCode(() => SsisXml.Parse(bigXml, new SsisXmlLimits(MaxCharacters: 1024)), SsisErrorCodes.XmlTooLarge),
            "XML exceeding MaxCharacters via Parse(string) is refused");

        using (var bigStream = new MemoryStream(Encoding.UTF8.GetBytes(bigXml)))
        {
            check(ThrowsCode(() => SsisXml.Load(bigStream, new SsisXmlLimits(MaxCharacters: 1024)), SsisErrorCodes.XmlTooLarge),
                "XML exceeding MaxCharacters via Load(Stream) is refused");
        }

        // Verify locale-independent classification under a non-English UI culture.
        var prevUiCulture = Thread.CurrentThread.CurrentUICulture;
        try
        {
            Thread.CurrentThread.CurrentUICulture = CultureInfo.GetCultureInfo("fr-FR");
            check(ThrowsCode(() => DtsxSerializer.Parse(xxePayload), SsisErrorCodes.XmlSecurityViolation)
                && ThrowsCode(() => SsisXml.Load(new MemoryStream(Encoding.UTF8.GetBytes(bigXml)), new SsisXmlLimits(MaxCharacters: 1024)), SsisErrorCodes.XmlTooLarge),
                "XML security and size classifications are independent of UI culture");
        }
        finally
        {
            Thread.CurrentThread.CurrentUICulture = prevUiCulture;
        }

        // Benign '<!DOCTYPE' and '&...;' text inside XML comments, CDATA, and Processing Instructions must NOT trigger false XmlSecurityViolation.
        const string benignCommentAndPiXml = "<?xml version=\"1.0\" encoding=\"utf-8\"?><?xml-stylesheet href=\"a.xsl?x=1&y=2;\"?><?custom-pi <!DOCTYPE harmless ?>\n<!-- <!DOCTYPE harmless> --><Root><![CDATA[<!DOCTYPE harmless>&notanentity;]]></Root>";
        var benignDoc = SsisXml.Parse(benignCommentAndPiXml);
        check(benignDoc.Root?.Name.LocalName == "Root",
            "benign <!DOCTYPE and &...; text inside comments, CDATA, and Processing Instructions is allowed");

        // Long custom entity reference (> 64 chars) must still be classified as XmlSecurityViolation (never InvalidXml).
        var longEntityXml = "<Root>&" + new string('a', 75) + ";</Root>";
        check(ThrowsCode(() => SsisXml.Parse(longEntityXml), SsisErrorCodes.XmlSecurityViolation),
            "long custom entity reference (> 64 chars) is refused with XmlSecurityViolation");
    }

    private static void CheckPathGuardAttackMatrix(Action<bool, string> check)
    {
        var baseTmp = Path.Combine(Path.GetTempPath(), "varia-ssis-guard-" + Guid.NewGuid().ToString("N"));
        var root = Path.Combine(baseTmp, "workspace");
        var siblingPrefixRoot = Path.Combine(baseTmp, "workspace2");
        var outside = Path.Combine(baseTmp, "outside");
        Directory.CreateDirectory(root);
        Directory.CreateDirectory(Path.Combine(root, "sub"));
        Directory.CreateDirectory(siblingPrefixRoot);
        Directory.CreateDirectory(outside);

        var validPkg = Path.Combine(root, "sub", "Load.dtsx");
        var outsideFile = Path.Combine(outside, "secret.dtsx");
        var siblingFile = Path.Combine(siblingPrefixRoot, "clash.dtsx");
        File.WriteAllText(validPkg, "<ok/>");
        File.WriteAllText(outsideFile, "<secret/>");
        File.WriteAllText(siblingFile, "<sibling/>");

        var createdLinks = new List<string>();
        try
        {
            var canonicalRoot = SsisPathGuard.CanonicalizeRoot(root);

            // Valid contained paths (both relative with Windows backslash and forward slash, absolute inside root, existing and new files).
            var resolved1 = SsisPathGuard.ResolveContainedPath(root, @"sub\Load.dtsx");
            var resolved2 = SsisPathGuard.ResolveContainedPath(root, "sub/Load.dtsx");
            var resolvedAbs = SsisPathGuard.ResolveContainedPath(root, validPkg);
            var resolvedNew = SsisPathGuard.ResolveContainedPath(root, "sub/.varia/Load.dtsx.varia.json");
            check(resolved1 == resolved2 && resolved1 == resolvedAbs
                && resolved1.StartsWith(canonicalRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
                && resolvedNew.StartsWith(canonicalRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase),
                "SsisPathGuard allows valid contained relative and absolute paths including .varia sidecars");

            check(SsisPathGuard.NormalizeRelativeSsisPath(@"Packages\Sub\Load.dtsx") == "Packages/Sub/Load.dtsx",
                "NormalizeRelativeSsisPath normalizes Windows separators to canonical forward slashes");
            check(ThrowsPathViolation(() => SsisPathGuard.NormalizeRelativeSsisPath(@"..\Outside\Load.dtsx"))
                && ThrowsPathViolation(() => SsisPathGuard.NormalizeRelativeSsisPath(@"C:\Abs\Load.dtsx"))
                && ThrowsPathViolation(() => SsisPathGuard.NormalizeRelativeSsisPath("Packages/.git/config")),
                "NormalizeRelativeSsisPath refuses traversal, rooted paths, and .git");

            // LoadFile APIs enforce SsisPathGuard containment.
            check(ThrowsPathViolation(() => DtsxSerializer.LoadFile(root, "../outside/secret.dtsx"))
                && ThrowsPathViolation(() => SsisProjectSerializer.LoadFile(root, "../outside/secret.dtsx"))
                && ThrowsPathViolation(() => SsisSolutionSerializer.LoadFile(root, "../outside/secret.dtsx"))
                && ThrowsPathViolation(() => ProjectParamsSerializer.LoadFile(root, "../outside/secret.dtsx"))
                && ThrowsPathViolation(() => ConnectionManagerSerializer.LoadFile(root, "../outside/secret.dtsx")),
                "all LoadFile entry points refuse paths escaping workspace root");

            // Attack vector matrix: every one of these MUST be refused with SSIS_PATH_VIOLATION.
            string[] attacks =
            [
                "",
                "   ",
                "../outside/secret.dtsx",
                @"..\outside\secret.dtsx",
                "sub/../../outside/secret.dtsx",
                "sub/../sub/Load.dtsx",
                siblingFile,
                outsideFile,
                @"\\attacker\share\pkg.dtsx",
                "//attacker/share/pkg.dtsx",
                @"\\?\UNC\attacker\share\pkg.dtsx",
                @"\\?\C:\Windows\System32\cmd.exe",
                @"\\.\PhysicalDrive0",
                @"\??\C:\Windows\win.ini",
                "//?/C:/Windows/win.ini",
                "//./COM1",
                "C:relative.dtsx",
                "Load.dtsx:secret",
                "sub/Load.dtsx:$DATA",
                "folder:ads/Load.dtsx",
                "CON",
                "con.dtsx",
                "PRN",
                "prn.conmgr",
                "AUX",
                "NUL",
                "nul.txt",
                "COM1",
                "COM9.dtsx",
                "LPT1",
                "LPT9.xml",
                "sub/NUL.dtsx",
                "sub/CON .dtsx",
                "sub/Load.dtsx.",
                "sub/Load.dtsx ",
                ".git",
                ".git/config",
                @".GIT\HEAD",
                "sub/.git/hooks/pre-commit",
                "sub/bad\0name.dtsx",
                "sub/bad\nname.dtsx",
                "sub/bad\x7fname.dtsx",
                "sub/wild*card.dtsx",
            ];

            foreach (var attack in attacks)
            {
                var ok = SsisPathGuard.TryResolveContainedPath(root, attack, out _, out var code);
                check(!ok && code == SsisErrorCodes.PathViolation, $"SsisPathGuard refuses attack vector: {attack.Replace("\0", "\\0").Replace("\n", "\\n")}");
            }

            // Root itself is refused unless allowRoot=true.
            check(!SsisPathGuard.TryResolveContainedPath(root, ".", out _, out var rootErr) && rootErr == SsisErrorCodes.PathViolation
                && SsisPathGuard.TryResolveContainedPath(root, ".", out var allowRootResolved, out _, allowRoot: true)
                && allowRootResolved == canonicalRoot,
                "SsisPathGuard refuses root itself by default and allows it only when allowRoot=true");

            // Benign ancestor folder named '.git' ABOVE workspace root must not break absolute paths inside root,
            // while '<root>/.git/config' and trailing-dot segments inside root are still refused.
            var gitParentWorkspace = Path.Combine(baseTmp, ".git", "workspace");
            Directory.CreateDirectory(Path.Combine(gitParentWorkspace, "sub"));
            var nestedFile = Path.Combine(gitParentWorkspace, "sub", "Pkg.dtsx");
            File.WriteAllText(nestedFile, "<ok/>");
            var resolvedUnderGitParent = SsisPathGuard.ResolveContainedPath(gitParentWorkspace, nestedFile);
            var resolvedUnderGitParentRel = SsisPathGuard.ResolveContainedPath(gitParentWorkspace, "sub/Pkg.dtsx");
            check(resolvedUnderGitParent == resolvedUnderGitParentRel
                && ThrowsPathViolation(() => SsisPathGuard.ResolveContainedPath(gitParentWorkspace, Path.Combine(gitParentWorkspace, ".git", "config")))
                && ThrowsPathViolation(() => SsisPathGuard.ResolveContainedPath(gitParentWorkspace, Path.Combine(gitParentWorkspace, "sub", "Pkg.dtsx."))),
                "SsisPathGuard allows absolute paths under benign ancestor '.git' while still refusing '.git' and trailing dots inside workspace root");

            // Symlink / junction escape tests (real filesystem).
            var escapeDirLink = Path.Combine(root, "escape_dir");
            if (TryCreateDirectoryLinkOrJunction(escapeDirLink, outside))
            {
                createdLinks.Add(escapeDirLink);
                var escaped = SsisPathGuard.TryResolveContainedPath(root, "escape_dir/secret.dtsx", out _, out var escCode);
                check(!escaped && escCode == SsisErrorCodes.PathViolation,
                    "SsisPathGuard refuses directory symlink/junction escaping workspace root");
            }

            // Symlink / junction pointing to .git inside root must also be refused.
            var gitDir = Path.Combine(root, ".git");
            Directory.CreateDirectory(gitDir);
            File.WriteAllText(Path.Combine(gitDir, "config"), "[core]");
            var gitAliasLink = Path.Combine(root, "not_git");
            if (TryCreateDirectoryLinkOrJunction(gitAliasLink, gitDir))
            {
                createdLinks.Add(gitAliasLink);
                var gitEscaped = SsisPathGuard.TryResolveContainedPath(root, "not_git/config", out _, out var gitCode);
                check(!gitEscaped && gitCode == SsisErrorCodes.PathViolation,
                    "SsisPathGuard refuses symlink/junction aliasing .git inside root");
            }

            // Valid symlink / junction staying strictly inside workspace root must succeed.
            var safeAliasLink = Path.Combine(root, "safe_alias");
            if (TryCreateDirectoryLinkOrJunction(safeAliasLink, Path.Combine(root, "sub")))
            {
                createdLinks.Add(safeAliasLink);
                var okInside = SsisPathGuard.TryResolveContainedPath(root, "safe_alias/Load.dtsx", out var resolvedAlias, out _);
                check(okInside && string.Equals(resolvedAlias, resolved1, StringComparison.OrdinalIgnoreCase),
                    "SsisPathGuard allows symlink/junction whose canonical target stays strictly inside root");
            }

            // File symlink escaping root + dangling symlink (tested when OS allows creating file symlinks).
            var escapeFileLink = Path.Combine(root, "escape_file.dtsx");
            if (TryCreateFileSymlink(escapeFileLink, outsideFile))
            {
                createdLinks.Add(escapeFileLink);
                var fileEscaped = SsisPathGuard.TryResolveContainedPath(root, "escape_file.dtsx", out _, out var fileCode);
                check(!fileEscaped && fileCode == SsisErrorCodes.PathViolation,
                    "SsisPathGuard refuses file symlink escaping workspace root");
            }

            var danglingLink = Path.Combine(root, "dangling.dtsx");
            if (TryCreateFileSymlink(danglingLink, Path.Combine(root, "does-not-exist.dtsx")))
            {
                createdLinks.Add(danglingLink);
                var danglingOk = SsisPathGuard.TryResolveContainedPath(root, "dangling.dtsx", out _, out var danglingCode);
                check(!danglingOk && danglingCode == SsisErrorCodes.PathViolation,
                    "SsisPathGuard refuses dangling symbolic links");
            }
        }
        finally
        {
            foreach (var link in createdLinks)
            {
                try
                {
                    if (Directory.Exists(link)) Directory.Delete(link, recursive: false);
                    else if (File.Exists(link)) File.Delete(link);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            SafeDeleteDirectory(baseTmp);
        }
    }

    private static void CheckSolutionAndProjectRoundTrips(Action<bool, string> check)
    {
        const string sampleSln = """
            Microsoft Visual Studio Solution File, Format Version 12.00
            # Visual Studio Version 17
            VisualStudioVersion = 17.10.35013.160
            MinimumVisualStudioVersion = 10.0.40219.1
            Project("{C9674DCB-5085-4A16-B785-4C70DD1589BD}") = "WarehouseEtl", "WarehouseEtl\WarehouseEtl.dtproj", "{12345678-1234-1234-1234-1234567890AB}"
            EndProject
            Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "HelperLib", "HelperLib\HelperLib.csproj", "{ABCDEFAB-CDEF-ABCD-EFAB-CDEFABCDEF01}"
            EndProject
            Global
            	GlobalSection(SolutionConfigurationPlatforms) = preSolution
            		Development|Default = Development|Default
            	EndGlobalSection
            EndGlobal
            """;

        var sln1 = SsisSolutionSerializer.ParseSln(sampleSln);
        check(sln1.Format == SsisSolutionFormat.Sln && sln1.Projects.Count == 2
            && sln1.SsisProjects.Count == 1 && sln1.SsisProjects[0].Name == "WarehouseEtl"
            && sln1.SsisProjects[0].RelativePath == "WarehouseEtl/WarehouseEtl.dtproj",
            ".sln parses SSIS and non-SSIS projects");

        var slnOut1 = SsisSolutionSerializer.WriteSln(sln1);
        var slnOut2 = SsisSolutionSerializer.WriteSln(SsisSolutionSerializer.ParseSln(slnOut1));
        check(slnOut1 == slnOut2 && !slnOut1.Contains("\r\n", StringComparison.Ordinal)
            && slnOut1.Contains("WarehouseEtl\\WarehouseEtl.dtproj", StringComparison.Ordinal),
            ".sln round-trip is deterministic and preserves Global sections");

        // Writing a new .sln without explicit ProjectGuid must still be deterministic and match GlobalSection.
        var noGuidSln = new SsisSolution
        {
            Format = SsisSolutionFormat.Sln,
            Projects = [new SsisSolutionProject { Name = "AutoGuidProj", RelativePath = "AutoGuidProj/AutoGuidProj.dtproj" }],
        };
        var autoSln1 = SsisSolutionSerializer.WriteSln(noGuidSln);
        var autoSln2 = SsisSolutionSerializer.WriteSln(noGuidSln);
        var parsedAuto = SsisSolutionSerializer.ParseSln(autoSln1);
        check(autoSln1 == autoSln2
            && !string.IsNullOrWhiteSpace(parsedAuto.Projects[0].ProjectGuid)
            && autoSln1.Contains("{" + parsedAuto.Projects[0].ProjectGuid + "}.Development|Default.ActiveCfg", StringComparison.Ordinal),
            ".sln writer derives deterministic matching GUIDs when ProjectGuid is omitted");

        const string sampleSlnx = """
            <Solution>
              <Project Path="WarehouseEtl/WarehouseEtl.dtproj" Type="C9674DCB-5085-4A16-B785-4C70DD1589BD" Id="12345678-1234-1234-1234-1234567890AB" />
              <Folder Name="/Legacy/">
                <Project Path="LegacyEtl/LegacyEtl.dtproj" Type="159641D6-6404-4A2A-AE62-294DE0FE8301" Id="22345678-1234-1234-1234-1234567890AB" />
              </Folder>
            </Solution>
            """;

        var slnx1 = SsisSolutionSerializer.ParseSlnx(sampleSlnx);
        check(slnx1.Format == SsisSolutionFormat.Slnx && slnx1.SsisProjects.Count == 2
            && slnx1.Projects[1].FolderPath == "/Legacy/",
            ".slnx parses root and folder-nested SSIS projects");

        var slnxOut1 = SsisSolutionSerializer.WriteSlnx(slnx1);
        var slnxOut2 = SsisSolutionSerializer.WriteSlnx(SsisSolutionSerializer.ParseSlnx(slnxOut1));
        check(slnxOut1 == slnxOut2 && !slnxOut1.Contains("\r\n", StringComparison.Ordinal),
            ".slnx round-trip is deterministic");

        // .dtproj Project Deployment Model across SQL 2019 / 2022 / 2025
        foreach (var version in new[] { SsisTargetServerVersion.SqlServer2019, SsisTargetServerVersion.SqlServer2022, SsisTargetServerVersion.SqlServer2025 })
        {
            var project = new SsisProject
            {
                Name = "SalesDwh",
                ProjectGuid = "{12345678-1234-1234-1234-1234567890AB}",
                DeploymentModel = SsisDeploymentModel.Project,
                TargetServerVersion = version,
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
                Configurations =
                [
                    new SsisProjectConfiguration
                    {
                        Name = "Development",
                        TargetServerVersion = version,
                        ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
                    },
                ],
                Packages =
                [
                    new SsisProjectPackageEntry { Name = "LoadSales.dtsx", RelativePath = "LoadSales.dtsx", EntryPoint = true, DtsId = "{AAAA0000-0000-0000-0000-000000000001}" },
                ],
                ConnectionManagers =
                [
                    new SsisProjectConnectionEntry { Name = "Stage.conmgr", RelativePath = "Stage.conmgr", DtsId = "{BBBB0000-0000-0000-0000-000000000001}" },
                ],
            };

            var xml1 = SsisProjectSerializer.Write(project);
            var parsed = SsisProjectSerializer.Parse(xml1);
            var xml2 = SsisProjectSerializer.Write(parsed);
            check(parsed.DeploymentModel == SsisDeploymentModel.Project
                && parsed.TargetServerVersion == version
                && parsed.Packages.Count == 1 && parsed.Packages[0].EntryPoint
                && parsed.ConnectionManagers.Count == 1
                && xml1 == xml2,
                $".dtproj Project model round-trip deterministic for {version.ToDtprojString()}");
        }

        // .dtproj Package Deployment Model
        var pkgModelProject = new SsisProject
        {
            Name = "LegacyPkgModel",
            ProjectGuid = "{99999999-1234-1234-1234-1234567890AB}",
            DeploymentModel = SsisDeploymentModel.Package,
            TargetServerVersion = SsisTargetServerVersion.SqlServer2019,
            ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithPassword,
            Packages = [new SsisProjectPackageEntry { Name = "Daily.dtsx", RelativePath = "Daily.dtsx" }],
            ConnectionManagers = [new SsisProjectConnectionEntry { Name = "Db.conmgr", RelativePath = "Db.conmgr" }],
        };
        var pkgXml1 = SsisProjectSerializer.Write(pkgModelProject);
        var pkgParsed = SsisProjectSerializer.Parse(pkgXml1);
        var pkgXml2 = SsisProjectSerializer.Write(pkgParsed);
        check(pkgParsed.DeploymentModel == SsisDeploymentModel.Package
            && pkgParsed.TargetServerVersion == SsisTargetServerVersion.SqlServer2019
            && pkgParsed.ProtectionLevel == SsisProtectionLevel.EncryptSensitiveWithPassword
            && pkgParsed.Packages.Count == 1 && pkgParsed.ConnectionManagers.Count == 1
            && pkgXml1 == pkgXml2,
            ".dtproj Package deployment model round-trip is deterministic");

        // Half-braced ProjectGuid input is normalized cleanly with both braces.
        var halfBraced = new SsisProject
        {
            Name = "HalfBraced",
            ProjectGuid = "{12345678-1234-1234-1234-1234567890AB",
            DeploymentModel = SsisDeploymentModel.Project,
        };
        var halfBracedXml = SsisProjectSerializer.Write(halfBraced);
        check(halfBracedXml.Contains("<ProjectGuid>{12345678-1234-1234-1234-1234567890AB}</ProjectGuid>", StringComparison.Ordinal),
            ".dtproj normalizes half-braced ProjectGuid values");
    }

    private static void CheckProjectParamsAndConmgrAndDontSaveSensitive(Action<bool, string> check)
    {
        const string sampleParams = """
            <?xml version="1.0" encoding="utf-8"?>
            <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Parameter SSIS:Name="ServerName">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="ID">{11111111-2222-3333-4444-555555555555}</SSIS:Property>
                  <SSIS:Property SSIS:Name="CreationName"></SSIS:Property>
                  <SSIS:Property SSIS:Name="Description">Target SQL host</SSIS:Property>
                  <SSIS:Property SSIS:Name="IncludeInDebugDump">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Required">1</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">sql-prod-01</SSIS:Property>
                  <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
              <SSIS:Parameter SSIS:Name="ApiSecret">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="ID">{66666666-7777-8888-9999-AAAAAAAAAAAA}</SSIS:Property>
                  <SSIS:Property SSIS:Name="CreationName"></SSIS:Property>
                  <SSIS:Property SSIS:Name="Description">Sensitive token</SSIS:Property>
                  <SSIS:Property SSIS:Name="IncludeInDebugDump">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Required">TRUE</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">TRUE</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value" SSIS:Sensitive="TRUE" SSIS:Salt="c2FsdA==" SSIS:IV="aXY=">top-secret-marker</SSIS:Property>
                  <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
                  <SSIS:Property SSIS:Name="VendorExtra" SSIS:Sensitive="1">param-unknown-prop-secret</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
              <UnknownParamsBlock>
                <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#">params-doc-unknown-secret</EncryptedData>
              </UnknownParamsBlock>
            </SSIS:Parameters>
            """;

        var paramsDoc = ProjectParamsSerializer.Parse(sampleParams);
        check(paramsDoc.Parameters.Count == 2
            && !paramsDoc.Parameters[0].Sensitive && paramsDoc.Parameters[0].Value == "sql-prod-01"
            && paramsDoc.Parameters[1].Sensitive && paramsDoc.Parameters[1].Salt == "c2FsdA==" && paramsDoc.Parameters[1].Iv == "aXY=",
            "Project.params parses sensitive and non-sensitive parameters with Salt/IV metadata");

        // Redacted snapshot never exposes sensitive plaintext.
        var redacted = paramsDoc.ToRedactedSnapshots();
        check(redacted[0].NonSensitiveValue == "sql-prod-01" && redacted[1].Sensitive && redacted[1].HasValue && redacted[1].NonSensitiveValue is null,
            "Project.params redacted snapshot never exposes sensitive parameter values");

        // Round-trip preserving sensitive metadata
        var paramsRound1 = ProjectParamsSerializer.Write(paramsDoc, stripSensitive: false);
        var paramsRound2 = ProjectParamsSerializer.Write(ProjectParamsSerializer.Parse(paramsRound1), stripSensitive: false);
        check(paramsRound1 == paramsRound2 && paramsRound1.Contains("SSIS:Salt=\"c2FsdA==\"", StringComparison.Ordinal),
            "Project.params round-trip is deterministic");

        // DontSaveSensitive stripping (write-time and in-place parity across Value, UnknownProperties, and UnknownElements)
        var strippedParamsXml = ProjectParamsSerializer.Write(paramsDoc, stripSensitive: true);
        check(strippedParamsXml.Contains("sql-prod-01", StringComparison.Ordinal)
            && !strippedParamsXml.Contains("top-secret-marker", StringComparison.Ordinal)
            && !strippedParamsXml.Contains("c2FsdA==", StringComparison.Ordinal)
            && !strippedParamsXml.Contains("SSIS:IV", StringComparison.Ordinal)
            && !strippedParamsXml.Contains("param-unknown-prop-secret", StringComparison.Ordinal)
            && !strippedParamsXml.Contains("params-doc-unknown-secret", StringComparison.Ordinal),
            "Project.params DontSaveSensitive strips sensitive values, Salt, IV, UnknownProperties, and UnknownElements while keeping non-sensitive values");
        var inPlaceParams = ProjectParamsSerializer.Parse(sampleParams);
        inPlaceParams.StripSensitive();
        check(ProjectParamsSerializer.Write(inPlaceParams, stripSensitive: false) == strippedParamsXml,
            "ProjectParamsDocument.StripSensitive() matches write-time DontSaveSensitive stripping identically");

        // .conmgr parsing, round-trip, and DontSaveSensitive stripping
        const string sampleConmgr = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:ConnectionManager
              xmlns:DTS="www.microsoft.com/SqlServer/Dts"
              DTS:refId="Package.ConnectionManagers[AppDb]"
              DTS:CreationName="OLEDB"
              DTS:DTSID="{DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD}"
              DTS:ObjectName="AppDb">
              <DTS:ObjectData>
                <DTS:ConnectionManager
                  DTS:RetainSameConnection="True"
                  DTS:ConnectionString="Data Source=db01;User ID=etl;Password=&quot;p;a;s;s&quot;;Initial Catalog=App;Pwd=backup-secret;" >
                  <DTS:Password DTS:Sensitive="1">encrypted-password-blob</DTS:Password>
                </DTS:ConnectionManager>
              </DTS:ObjectData>
              <UnknownConmgrBlock>
                <DTS:Password DTS:Sensitive="1">conmgr-unknown-secret</DTS:Password>
              </UnknownConmgrBlock>
            </DTS:ConnectionManager>
            """;

        var conmgr = ConnectionManagerSerializer.Parse(sampleConmgr);
        var conmgrRound1 = ConnectionManagerSerializer.Write(conmgr, stripSensitive: false);
        var conmgrRound2 = ConnectionManagerSerializer.Write(ConnectionManagerSerializer.Parse(conmgrRound1), stripSensitive: false);
        check(conmgr.ObjectName == "AppDb" && conmgr.RetainSameConnection && conmgrRound1 == conmgrRound2,
            ".conmgr round-trip is deterministic");

        var strippedConmgrXml = ConnectionManagerSerializer.Write(conmgr, stripSensitive: true);
        check(strippedConmgrXml.Contains("Data Source=db01", StringComparison.Ordinal)
            && strippedConmgrXml.Contains("Initial Catalog=App", StringComparison.Ordinal)
            && !strippedConmgrXml.Contains("p;a;s;s", StringComparison.Ordinal)
            && !strippedConmgrXml.Contains("backup-secret", StringComparison.Ordinal)
            && !strippedConmgrXml.Contains("encrypted-password-blob", StringComparison.Ordinal)
            && !strippedConmgrXml.Contains("conmgr-unknown-secret", StringComparison.Ordinal)
            && !strippedConmgrXml.Contains("DTS:Password", StringComparison.Ordinal),
            ".conmgr DontSaveSensitive strips quoted/unquoted Password/Pwd keys, DTS:Password, and UnknownElements");
        var inPlaceConmgr = ConnectionManagerSerializer.Parse(sampleConmgr);
        inPlaceConmgr.StripSensitive();
        check(ConnectionManagerSerializer.Write(inPlaceConmgr, stripSensitive: false) == strippedConmgrXml,
            "ConnectionManagerDocument.StripSensitive() matches write-time DontSaveSensitive stripping identically");

        // Clearing ConnectionString to null on a parsed .conmgr removes the stale attribute inside RawObjectData.
        var clearedConmgr = ConnectionManagerSerializer.Parse(sampleConmgr);
        clearedConmgr.ConnectionString = null;
        var clearedConmgrXml = ConnectionManagerSerializer.Write(clearedConmgr, stripSensitive: false);
        check(!clearedConmgrXml.Contains("DTS:ConnectionString", StringComparison.Ordinal),
            ".conmgr serializer removes stale inner DTS:ConnectionString when ConnectionString is set to null");

        // .dtsx DontSaveSensitive strips sensitive package parameters, encrypted variables, DataFlow sensitive/encrypted
        // properties, ExtraObjectDataElements, UnknownElements, and case-insensitive sensitive="TRUE" elements;
        // while preserving encrypted DTS:VariableValue metadata when stripSensitive is false.
        const string sensitiveDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="SecretPkg" DTS:ProtectionLevel="0">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[SecDb]" DTS:CreationName="OLEDB" DTS:ObjectName="SecDb">
                  <DTS:ObjectData>
                    <DTS:ConnectionManager DTS:ConnectionString="Data Source=db01;User ID=sa;Password=dtsx-secret-pw;Initial Catalog=Sales;">
                      <DTS:Password DTS:Sensitive="1">blob-secret</DTS:Password>
                      <VendorSecret sensitive="TRUE">case-insensitive-secret</VendorSecret>
                    </DTS:ConnectionManager>
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
              <DTS:PackageParameters>
                <DTS:PackageParameter DTS:DataType="8" DTS:ObjectName="Token" DTS:Sensitive="True">
                  <DTS:Property DTS:DataType="8" DTS:Name="ParameterValue" DTS:Sensitive="1" DTS:Salt="c2FsdA==">param-secret-value</DTS:Property>
                </DTS:PackageParameter>
                <DTS:PackageParameter DTS:DataType="8" DTS:ObjectName="NonSensParam">
                  <DTS:Property DTS:DataType="8" DTS:Name="ParameterValue">safe-param</DTS:Property>
                  <UnknownParamBlock>
                    <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#">pkg-param-unknown-secret</EncryptedData>
                  </UnknownParamBlock>
                </DTS:PackageParameter>
              </DTS:PackageParameters>
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="EncryptedVar">
                  <DTS:VariableValue DTS:DataType="8" DTS:Sensitive="1" DTS:Salt="dmFyU2FsdA==" DTS:IV="dmFySVY="><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>dmFyQ2lwaGVy</CipherValue></CipherData></EncryptedData></DTS:VariableValue>
                </DTS:Variable>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="PlainVarWithSecretUnknown">
                  <DTS:VariableValue DTS:DataType="8">safe-var</DTS:VariableValue>
                  <UnknownVarBlock>
                    <DTS:Password DTS:Sensitive="1">var-unknown-secret</DTS:Password>
                  </UnknownVarBlock>
                </DTS:Variable>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="SafeObjectVar">
                  <DTS:VariableValue DTS:DataType="13" DTS:DataSubType="ManagedSerializable"><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema"><SOAP-ENV:Body><xsd:anyType id="ref-1" /></SOAP-ENV:Body></SOAP-ENV:Envelope></DTS:VariableValue>
                </DTS:Variable>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="UnmarkedEncryptedObjVar">
                  <DTS:VariableValue DTS:DataType="13"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#">unmarked-var-encrypted-secret</EncryptedData></DTS:VariableValue>
                </DTS:Variable>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="UnmarkedNestedSecretObjVar">
                  <DTS:VariableValue DTS:DataType="13"><ObjectPayload><SafeTag>keep-me-payload</SafeTag><DTS:Password DTS:Sensitive="1">nested-obj-secret</DTS:Password><Inner DTS:ConnectionString="Data Source=db02;Password=nested-conn-secret;" /></ObjectPayload></DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\DFT" DTS:CreationName="Microsoft.Pipeline" DTS:ObjectName="DFT">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" componentClassID="Vendor.ApiSource" name="ApiSource">
                          <properties>
                            <property name="ApiPassword" dataType="System.String" state="encrypted">df-encrypted-secret</property>
                            <property name="ApiToken" dataType="System.String" sensitive="TRUE">df-sensitive-token</property>
                            <property name="Endpoint" dataType="System.String">https://safe.example.invalid</property>
                          </properties>
                        </component>
                      </components>
                    </pipeline>
                    <ExtraSecret DTS:Sensitive="1">extra-objdata-secret</ExtraSecret>
                  </DTS:ObjectData>
                  <UnknownExecBlock>
                    <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#">exec-unknown-secret</EncryptedData>
                  </UnknownExecBlock>
                </DTS:Executable>
              </DTS:Executables>
              <DTS:EventHandlers>
                <DTS:EventHandler DTS:refId="Package.EventHandlers[OnError]" DTS:EventName="OnError">
                  <UnknownHandlerBlock>
                    <DTS:Password DTS:Sensitive="1">handler-unknown-secret</DTS:Password>
                  </UnknownHandlerBlock>
                </DTS:EventHandler>
              </DTS:EventHandlers>
            </DTS:Executable>
            """;

        var secPkg = DtsxSerializer.Parse(sensitiveDtsx);
        // Verify encrypted VariableValue metadata is preserved losslessly when stripSensitive is false.
        var preservedDtsx = DtsxSerializer.Write(secPkg, DtsxSaveMode.CleanGit, stripSensitive: false);
        check(secPkg.Variables[0].Sensitive
            && secPkg.Variables[0].Salt == "dmFyU2FsdA=="
            && secPkg.Variables[0].Iv == "dmFySVY="
            && secPkg.Variables[0].RawEncryptedElement is not null
            && preservedDtsx.Contains("dmFyU2FsdA==", StringComparison.Ordinal)
            && preservedDtsx.Contains("dmFyQ2lwaGVy", StringComparison.Ordinal),
            ".dtsx preserves DTS:VariableValue Sensitive/Salt/IV and child EncryptedData when not stripping");

        // Verify DontSaveSensitive write strips all sensitive surfaces cleanly.
        var strippedDtsx = DtsxSerializer.Write(secPkg, DtsxSaveMode.CleanGit);
        check(strippedDtsx.Contains("Data Source=db01", StringComparison.Ordinal)
            && strippedDtsx.Contains("https://safe.example.invalid", StringComparison.Ordinal)
            && strippedDtsx.Contains("DTS:DataSubType=\"ManagedSerializable\"", StringComparison.Ordinal)
            && strippedDtsx.Contains("SOAP-ENV:Envelope", StringComparison.Ordinal)
            && strippedDtsx.Contains("keep-me-payload", StringComparison.Ordinal)
            && strippedDtsx.Contains("Data Source=db02", StringComparison.Ordinal)
            && !strippedDtsx.Contains("dtsx-secret-pw", StringComparison.Ordinal)
            && !strippedDtsx.Contains("blob-secret", StringComparison.Ordinal)
            && !strippedDtsx.Contains("case-insensitive-secret", StringComparison.Ordinal)
            && !strippedDtsx.Contains("param-secret-value", StringComparison.Ordinal)
            && !strippedDtsx.Contains("pkg-param-unknown-secret", StringComparison.Ordinal)
            && !strippedDtsx.Contains("var-unknown-secret", StringComparison.Ordinal)
            && !strippedDtsx.Contains("unmarked-var-encrypted-secret", StringComparison.Ordinal)
            && !strippedDtsx.Contains("nested-obj-secret", StringComparison.Ordinal)
            && !strippedDtsx.Contains("nested-conn-secret", StringComparison.Ordinal)
            && !strippedDtsx.Contains("c2FsdA==", StringComparison.Ordinal)
            && !strippedDtsx.Contains("dmFyU2FsdA==", StringComparison.Ordinal)
            && !strippedDtsx.Contains("dmFyQ2lwaGVy", StringComparison.Ordinal)
            && !strippedDtsx.Contains("df-encrypted-secret", StringComparison.Ordinal)
            && !strippedDtsx.Contains("df-sensitive-token", StringComparison.Ordinal)
            && !strippedDtsx.Contains("extra-objdata-secret", StringComparison.Ordinal)
            && !strippedDtsx.Contains("exec-unknown-secret", StringComparison.Ordinal)
            && !strippedDtsx.Contains("handler-unknown-secret", StringComparison.Ordinal),
            ".dtsx DontSaveSensitive strips sensitive parameters, variables (including unmarked nested object secrets), DataFlow properties, ExtraObjectData, UnknownElements, and case-insensitive sensitive elements while preserving safe ManagedSerializable object payloads");

        // Verify in-place StripSensitive() matches write-time stripping.
        var emptyObject = DtsxSerializer.Parse(strippedDtsx).Variables.Single(v => v.ObjectName == "UnmarkedEncryptedObjVar");
        check(emptyObject.DataSubType == "ManagedSerializable"
            && emptyObject.RawEncryptedElement?.Name == XName.Get("Envelope", "http://schemas.xmlsoap.org/soap/envelope/"),
            "Stripping an unmarked encrypted Object leaves an empty native Object envelope");
        secPkg.StripSensitive();
        var afterInPlaceStrip = DtsxSerializer.Write(secPkg, DtsxSaveMode.CleanGit, stripSensitive: false);
        check(afterInPlaceStrip == strippedDtsx,
            "DtsxPackage.StripSensitive() matches write-time DontSaveSensitive stripping identically");
    }

    private static bool ThrowsPathViolation(Action act)
    {
        try
        {
            act();
            return false;
        }
        catch (SsisCoreException error)
        {
            return error.Code == SsisErrorCodes.PathViolation;
        }
    }

    private static void CheckPasswordCryptoSeam(Action<bool, string> check)
    {
        SsisPasswordCrypto.ResetDefault();
        try
        {
            const string secretMarker = "never-leak-this-password";
            check(SsisPasswordCrypto.Default.IsImplemented, "SsisPasswordCrypto.Default reports IsImplemented=true by default");

            static bool ThrowsWithoutSecret(Action act, string expectedCode, string secret)
            {
                try
                {
                    act();
                    return false;
                }
                catch (SsisCoreException error)
                {
                    return error.Code == expectedCode
                        && !error.Message.Contains(secret, StringComparison.Ordinal);
                }
            }

            var enc = SsisPasswordCrypto.Default.EncryptSensitiveValue("seam-value", secretMarker);
            check(SsisPasswordCrypto.Default.DecryptSensitiveValue(enc.CiphertextBase64, secretMarker, enc.SaltBase64, enc.IvBase64) == "seam-value"
                && ThrowsWithoutSecret(() => SsisPasswordCrypto.Default.DecryptSensitiveValue(enc.CiphertextBase64, "wrong-" + secretMarker, enc.SaltBase64, enc.IvBase64), SsisErrorCodes.InvalidPassword, secretMarker),
                "SsisPasswordCrypto.Default performs real password crypto and never leaks password on errors");

            var fake = new StubCrypto();
            SsisPasswordCrypto.Default = fake;
            check(SsisPasswordCrypto.Default.IsImplemented
                && SsisPasswordCrypto.Default.DecryptPackageXml("enc", "pw") == "dec:enc"
                && SsisPasswordCrypto.Default.EncryptSensitiveValue("val", "pw").Algorithm == SsisCipherAlgorithm.Aes256Cbc,
                "SsisPasswordCrypto.Default seam allows plugging in an ISsisPasswordCrypto implementation");
        }
        finally
        {
            SsisPasswordCrypto.ResetDefault();
        }

        // Regression check (PR 6C live matrix): Data Flow <externalMetadataColumns isUsed="True"|"False"> must round-trip
        // losslessly so ManagedDTS/DTExec/SSISDB do not fail with 0xC001001C on FlatFile/OLEDB adapters after IspacBuilder.
        const string extMetaDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="ExtMetaPkg" DTS:ProtectionLevel="0">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\DFT" DTS:CreationName="Microsoft.Pipeline" DTS:ObjectName="DFT">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component refId="Package\DFT\Src" componentClassID="Microsoft.FlatFileSource" name="Src">
                          <outputs>
                            <output refId="Package\DFT\Src.Outputs[Out]" name="Out">
                              <outputColumns>
                                <outputColumn refId="Package\DFT\Src.Outputs[Out].Columns[ColA]" name="ColA" lineageId="Package\DFT\Src.Outputs[Out].Columns[ColA]" externalMetadataColumnId="Package\DFT\Src.Outputs[Out].ExternalColumns[ColA]" dataType="wstr" length="50" />
                              </outputColumns>
                              <externalMetadataColumns isUsed="True">
                                <externalMetadataColumn refId="Package\DFT\Src.Outputs[Out].ExternalColumns[ColA]" name="ColA" dataType="wstr" length="50" />
                              </externalMetadataColumns>
                            </output>
                            <output refId="Package\DFT\Src.Outputs[Err]" name="Err" isErrorOut="true">
                              <externalMetadataColumns isUsed="False" />
                            </output>
                          </outputs>
                        </component>
                        <component refId="Package\DFT\Dst" componentClassID="Microsoft.FlatFileDestination" name="Dst">
                          <inputs>
                            <input refId="Package\DFT\Dst.Inputs[In]" name="In">
                              <inputColumns>
                                <inputColumn refId="Package\DFT\Dst.Inputs[In].Columns[ColA]" cachedName="ColA" lineageId="Package\DFT\Src.Outputs[Out].Columns[ColA]" externalMetadataColumnId="Package\DFT\Dst.Inputs[In].ExternalColumns[ColA]" />
                              </inputColumns>
                              <externalMetadataColumns isUsed="True">
                                <externalMetadataColumn refId="Package\DFT\Dst.Inputs[In].ExternalColumns[ColA]" name="ColA" dataType="wstr" length="50" />
                              </externalMetadataColumns>
                            </input>
                          </inputs>
                        </component>
                      </components>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;
        var parsedExtMeta = DtsxSerializer.Parse(extMetaDtsx);
        var srcOutMeta = parsedExtMeta.Executables[0].DataFlow!.Components[0].Outputs[0];
        var srcErrMeta = parsedExtMeta.Executables[0].DataFlow!.Components[0].Outputs[1];
        var dstInMeta = parsedExtMeta.Executables[0].DataFlow!.Components[1].Inputs[0];
        var rewrittenExtMeta = DtsxSerializer.Write(parsedExtMeta, DtsxSaveMode.CleanGit);
        check(srcOutMeta.ExternalMetadataColumnsIsUsed == true
            && srcErrMeta.ExternalMetadataColumnsIsUsed == false
            && dstInMeta.ExternalMetadataColumnsIsUsed == true
            && rewrittenExtMeta.Contains("<externalMetadataColumns isUsed=\"True\">", StringComparison.Ordinal)
            && rewrittenExtMeta.Contains("<externalMetadataColumns isUsed=\"False\" />", StringComparison.Ordinal),
            "DtsxDataFlow preserves externalMetadataColumns isUsed=True/False across DtsxSerializer round-trip");
    }

    private static bool TryCreateDirectoryLinkOrJunction(string linkPath, string targetPath)
    {
        try
        {
            Directory.CreateSymbolicLink(linkPath, targetPath);
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            if (!OperatingSystem.IsWindows())
            {
                return false;
            }
        }

        // Unprivileged Windows supports NTFS directory junctions (reparse points) via cmd /c mklink /J.
        try
        {
            using var proc = Process.Start(new ProcessStartInfo("cmd.exe", $"/c mklink /J \"{linkPath}\" \"{targetPath}\"")
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            });
            proc?.WaitForExit(5000);
            return proc is { ExitCode: 0 } && Directory.Exists(linkPath);
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool TryCreateFileSymlink(string linkPath, string targetPath)
    {
        try
        {
            File.CreateSymbolicLink(linkPath, targetPath);
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    private static void SafeDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
            {
                Directory.Delete(path, recursive: true);
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private static void CheckSsdtNestedLayoutTranslationAndNegativeOneBooleans(Action<bool, string> check)
    {
        // 1. SSDT multi-level nested containers serialized child-before-parent + GroupLayout + collapsed PanelSize + AnnotationLayout ParentId + EventHandler + DataFlow.
        const string nestedSsdtDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable
              xmlns:DTS="www.microsoft.com/SqlServer/Dts"
              DTS:refId="Package"
              DTS:CreationName="Microsoft.Package"
              DTS:DTSID="{A1A1A1A1-1111-1111-1111-111111111111}"
              DTS:ExecutableType="Microsoft.Package"
              DTS:ObjectName="NestedSsdtLayout"
              DTS:ProtectionLevel="0"
              DTS:DelayValidation="-1">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:PackageParameters>
                <DTS:PackageParameter DTS:DataType="11" DTS:DTSID="{B1B1B1B1-1111-1111-1111-111111111111}" DTS:ObjectName="RunFullLoad" DTS:Required="-1" DTS:Sensitive="-1">
                  <DTS:Property DTS:DataType="11" DTS:Name="ParameterValue">-1</DTS:Property>
                </DTS:PackageParameter>
              </DTS:PackageParameters>
              <DTS:Variables>
                <DTS:Variable DTS:DTSID="{C1C1C1C1-1111-1111-1111-111111111111}" DTS:EvaluateAsExpression="-1" DTS:Expression="TRUE" DTS:Namespace="User" DTS:ObjectName="Flag" DTS:ReadOnly="-1">
                  <DTS:VariableValue DTS:DataType="11">-1</DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
              <DTS:DesignTimeProperties><![CDATA[<?xml version="1.0"?>
            <Objects Version="8">
              <Package design-time-name="Package">
                <LayoutInfo>
                  <GraphLayout Capacity="16" xmlns="clr-namespace:Microsoft.SqlServer.IntegrationServices.Designer.Model.Serialization;assembly=Microsoft.SqlServer.IntegrationServices.Graph">
                    <NodeLayout Size="150,42" Id="Package\Outer\Inner\LeafTask" TopLeft="20,15" />
                    <ContainerLayout HeaderHeight="43" IsExpanded="True" PanelSize="240,120" Size="240,163" Id="Package\Outer\Inner" TopLeft="15,10" />
                    <ContainerLayout HeaderHeight="50" IsExpanded="True" PanelSize="340,240" Size="340,290" Id="Package\Outer" TopLeft="100,80" />
                    <ContainerLayout HeaderHeight="43" IsExpanded="False" PanelSize="310,210" Size="200,43" Id="Package\CollapsedSeq" TopLeft="480,80" />
                    <NodeLayout Size="150,42" Id="Package\GroupOne\GroupedTask" TopLeft="12,14" />
                    <GroupLayout HeaderHeight="30" IsExpanded="True" Size="220,120" Id="Package\GroupOne" TopLeft="480,220">
                      <NodeLayout Size="150,42" Id="Package\VisualGroupedTask" TopLeft="25,16" />
                    </GroupLayout>
                    <AnnotationLayout Text="Inside outer note" ParentId="Package\Outer" Size="160,40" Id="ann-inner" TopLeft="10,5" />
                    <AnnotationLayout Text="Package note" ParentId="Package" Size="160,40" Id="ann-root" TopLeft="20,10" />
                  </GraphLayout>
                </LayoutInfo>
              </Package>
              <TaskHost design-time-name="Package\Outer\Inner\DFT Load">
                <LayoutInfo>
                  <GraphLayout Capacity="4" xmlns="clr-namespace:Microsoft.SqlServer.IntegrationServices.Designer.Model.Serialization;assembly=Microsoft.SqlServer.IntegrationServices.Graph">
                    <NodeLayout Size="150,42" Id="Package\Outer\Inner\DFT Load\OLE DB Source" TopLeft="180,30" />
                    <NodeLayout Size="150,42" Id="Package\Outer\Inner\DFT Load\OLE DB Destination" TopLeft="180,115" />
                  </GraphLayout>
                </LayoutInfo>
              </TaskHost>
              <DtsEventHandler design-time-name="Package.EventHandlers[OnError]">
                <LayoutInfo>
                  <GraphLayout Capacity="4" xmlns="clr-namespace:Microsoft.SqlServer.IntegrationServices.Designer.Model.Serialization;assembly=Microsoft.SqlServer.IntegrationServices.Graph">
                    <NodeLayout Size="150,42" Id="Package.EventHandlers[OnError]\ErrSeq\LogErr" TopLeft="18,22" />
                    <ContainerLayout HeaderHeight="43" IsExpanded="True" Size="220,120" Id="Package.EventHandlers[OnError]\ErrSeq" TopLeft="60,40" />
                  </GraphLayout>
                </LayoutInfo>
              </DtsEventHandler>
            </Objects>]]></DTS:DesignTimeProperties>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(nestedSsdtDtsx);
        check(pkg.DelayValidation, "DtsxSerializer.Parse parses DTS:DelayValidation='-1' as true");
        check(pkg.PackageParameters.Count == 1 && pkg.PackageParameters[0].Required && pkg.PackageParameters[0].Sensitive,
            "DtsxSerializer.Parse parses DTS:Required='-1' and DTS:Sensitive='-1' as true");
        check(pkg.Variables.Count == 1 && pkg.Variables[0].EvaluateAsExpression && pkg.Variables[0].ReadOnly,
            "DtsxSerializer.Parse parses DTS:EvaluateAsExpression='-1' and DTS:ReadOnly='-1' as true");

        var sidecar = VariaLayoutSerializer.SeedFromDesignTimeProperties(pkg);
        check(sidecar.SeededFromDesignTime, "SeedFromDesignTimeProperties seeded nested SSDT layout");

        // Outer at (100, 80) header 50 -> Inner at (100+15, 80+50+10) = (115, 140) header 43 -> LeafTask at (115+20, 140+43+15) = (135, 198)
        var outerGeom = sidecar.ControlFlow.Nodes["Package\\Outer"];
        var innerGeom = sidecar.ControlFlow.Nodes["Package\\Outer\\Inner"];
        var leafGeom = sidecar.ControlFlow.Nodes["Package\\Outer\\Inner\\LeafTask"];
        check(outerGeom.X == 100 && outerGeom.Y == 80, $"Outer container stays at (100,80), got ({outerGeom.X},{outerGeom.Y})");
        check(innerGeom.X == 115 && innerGeom.Y == 140, $"Inner container translated to (115,140), got ({innerGeom.X},{innerGeom.Y})");
        check(leafGeom.X == 135 && leafGeom.Y == 198, $"Child-before-parent LeafTask translated to (135,198), got ({leafGeom.X},{leafGeom.Y})");

        // Collapsed container retains Collapsed=true AND expanded PanelSize + HeaderHeight (310, 210 + 43 = 253)
        var collapsedGeom = sidecar.ControlFlow.Nodes["Package\\CollapsedSeq"];
        check(collapsedGeom.Collapsed && collapsedGeom.Width == 310 && collapsedGeom.Height == 253,
            $"Collapsed container preserves PanelSize+HeaderHeight 310x253 (got collapsed={collapsedGeom.Collapsed}, {collapsedGeom.Width}x{collapsedGeom.Height})");

        // GroupLayout child offset (both \ prefix and XML-nested visual group without prefix):
        // (480+12, 220+30+14) = (492, 264) and (480+25, 220+30+16) = (505, 266)
        var groupedGeom = sidecar.ControlFlow.Nodes["Package\\GroupOne\\GroupedTask"];
        check(groupedGeom.X == 492 && groupedGeom.Y == 264, $"GroupLayout child translated to (492,264), got ({groupedGeom.X},{groupedGeom.Y})");
        var visualGroupedGeom = sidecar.ControlFlow.Nodes["Package\\VisualGroupedTask"];
        check(visualGroupedGeom.X == 505 && visualGroupedGeom.Y == 266,
            $"XML-nested GroupLayout child without refId prefix translated to (505,266), got ({visualGroupedGeom.X},{visualGroupedGeom.Y})");

        // Container-scoped AnnotationLayout ParentId="Package\Outer": (100+10, 80+50+5) = (110, 135) + ParentId preserved
        var innerAnn = sidecar.ControlFlow.Annotations.Single(a => a.Id == "ann-inner");
        var rootAnn = sidecar.ControlFlow.Annotations.Single(a => a.Id == "ann-root");
        check(innerAnn.X == 110 && innerAnn.Y == 135 && innerAnn.ParentId == "Package\\Outer",
            $"Container-scoped annotation translated to (110,135) with ParentId='Package\\Outer', got ({innerAnn.X},{innerAnn.Y}, parent='{innerAnn.ParentId}')");
        check(rootAnn.X == 20 && rootAnn.Y == 10 && rootAnn.ParentId is null,
            $"Root annotation stays at (20,10) with null ParentId, got ({rootAnn.X},{rootAnn.Y}, parent='{rootAnn.ParentId}')");

        // EventHandler nested container offset: (60+18, 40+43+22) = (78, 105)
        var ehLayout = sidecar.EventHandlers["Package.EventHandlers[OnError]"];
        var ehLeaf = ehLayout.Nodes["Package.EventHandlers[OnError]\\ErrSeq\\LogErr"];
        check(ehLeaf.X == 78 && ehLeaf.Y == 105, $"EventHandler child translated to (78,105), got ({ehLeaf.X},{ehLeaf.Y})");

        // DataFlow section seeded cleanly
        check(sidecar.DataFlows.ContainsKey("Package\\Outer\\Inner\\DFT Load")
            && sidecar.DataFlows["Package\\Outer\\Inner\\DFT Load"].Nodes.Count == 2,
            "DataFlow TaskHost section seeded with 2 components");

        // 2. Non-CDATA direct child <DTS:DesignTimeProperties> fallback
        const string nonCdataDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="NonCdata" DTS:ProtectionLevel="0">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:DesignTimeProperties>
                <Objects Version="8">
                  <Package design-time-name="Package">
                    <LayoutInfo>
                      <GraphLayout>
                        <NodeLayout Size="150,42" Id="Package\DirectTask" TopLeft="44,88" />
                      </GraphLayout>
                    </LayoutInfo>
                  </Package>
                </Objects>
              </DTS:DesignTimeProperties>
            </DTS:Executable>
            """;
        var nonCdataSidecar = VariaLayoutSerializer.SeedFromDesignTimeProperties(DtsxSerializer.Parse(nonCdataDtsx));
        check(nonCdataSidecar.SeededFromDesignTime
            && nonCdataSidecar.ControlFlow.Nodes.TryGetValue("Package\\DirectTask", out var directGeom)
            && directGeom.X == 44 && directGeom.Y == 88,
            "Non-CDATA <DTS:DesignTimeProperties> direct child XML seeds layout accurately");

        // 3. Issue #10: -1 boolean parsing across ProjectParams, ConnectionManager, SsisProject, and SsisExpressionTypes
        const string negOneParamsXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Parameter SSIS:Name="EnableFeature">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="ID">{11111111-1111-1111-1111-111111111111}</SSIS:Property>
                  <SSIS:Property SSIS:Name="DataType">3</SSIS:Property>
                  <SSIS:Property SSIS:Name="Required">-1</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">-1</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">-1</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
            </SSIS:Parameters>
            """;
        var parsedNegParams = ProjectParamsSerializer.Parse(negOneParamsXml);
        check(parsedNegParams.Parameters.Count == 1 && parsedNegParams.Parameters[0].Required && parsedNegParams.Parameters[0].Sensitive,
            "ProjectParamsSerializer parses '-1' Required and Sensitive as true");

        const string negOneConmgrXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:ConnectionManager xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="Db" DTS:DTSID="{22222222-2222-2222-2222-222222222222}" DTS:CreationName="OLEDB" DTS:DelayValidation="-1">
              <DTS:ObjectData><DTS:ConnectionManager DTS:RetainSameConnection="-1" DTS:ConnectionString="Data Source=.;" /></DTS:ObjectData>
            </DTS:ConnectionManager>
            """;
        var parsedNegConn = ConnectionManagerSerializer.Parse(negOneConmgrXml);
        check(parsedNegConn.DelayValidation && parsedNegConn.RetainSameConnection,
            "ConnectionManagerSerializer parses '-1' DelayValidation and RetainSameConnection as true");

        check(SsisValue.TryParseDesignValue("-1", SsisDataType.Bool, out var boolNegOne) && boolNegOne.RawValue is true,
            "SsisValue.TryParseDesignValue parses '-1' as boolean true");

        // Round 1 Finding #5: Consistent '-1' Boolean parsing in Expression Evaluator, EnvSyncScriptGenerator, and Crypto Sensitive="-1"
        var evalNegOne = Varia.Ssis.Core.Expressions.SsisExpressionEngine.Evaluate("(DT_BOOL) \"-1\"");
        check(evalNegOne.Valid && evalNegOne.Value?.RawValue is true,
            $"SsisExpressionEngine casts \"-1\" to DT_BOOL true (got {evalNegOne.Value?.RawValue})");

        const string negOneSensitivePkg = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="NegOneSens" DTS:ProtectionLevel="2">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:PackageParameters>
                <DTS:PackageParameter DTS:DataType="8" DTS:DTSID="{33333333-3333-3333-3333-333333333333}" DTS:ObjectName="ApiSecret" DTS:Sensitive="-1">
                  <DTS:Property DTS:DataType="8" DTS:Name="ParameterValue" DTS:Sensitive="-1">TopSecretValue123</DTS:Property>
                </DTS:PackageParameter>
              </DTS:PackageParameters>
            </DTS:Executable>
            """;
        var encNegOneSens = SsisPasswordCrypto.Default.EncryptPackageXml(negOneSensitivePkg, "Pass!234".AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword);
        check(!encNegOneSens.Contains("TopSecretValue123", StringComparison.Ordinal) && encNegOneSens.Contains("EncryptedData", StringComparison.Ordinal),
            "SsisPasswordCrypto encrypts DTS:Sensitive='-1' nodes cleanly");
    }

    private sealed class StubCrypto : ISsisPasswordCrypto
    {
        public bool IsImplemented => true;
        public string DecryptPackageXml(string encryptedPackageXml, ReadOnlySpan<char> password) => "dec:" + encryptedPackageXml;
        public string EncryptPackageXml(string packageXml, ReadOnlySpan<char> password, SsisProtectionLevel protectionLevel, SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc) => "enc:" + packageXml;
        public string DecryptSensitiveValue(string encryptedValue, ReadOnlySpan<char> password, string? saltBase64 = null, string? ivBase64 = null) => "dec:" + encryptedValue;
        public SsisEncryptedValue EncryptSensitiveValue(ReadOnlySpan<char> plaintext, ReadOnlySpan<char> password, SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc) => new("Y2lwaGVy", "c2FsdA==", "aXY=", algorithm);
    }
}
