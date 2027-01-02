using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Backend.Protocol;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Search;

namespace Varia.Backend.Tests;

internal static class SsisPropertiesChecks
{
    public const string Argument = "--ssis-properties-checks";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        CheckLanesAndSensitivity(check);
        await CheckPackageGraphAndEventHandlerPropertiesRoundTripAsync(check, json);
        await CheckClosedPackagePropertiesAndSaveModesAsync(check, json);
        await CheckProjectPropertiesRoundTripAndUnknownXmlAsync(check, json);
        await CheckProtectionLevelCascadeAndFailClosedAsync(check, json);
        await CheckConnectionPasswordsAsync(check, json);
        await CheckSearchCacheIsolationAndBoundsAsync(check, json);
    }

    private static void CheckLanesAndSensitivity(Action<bool, string> check)
    {
        string[] methods =
        [
            "ssisStudio.getProjectProperties",
            "ssisStudio.saveProjectProperties",
            "ssisStudio.getPackageProperties",
            "ssisStudio.savePackageProperties"
        ];
        using var service = new SqlService(CheckStores.Unprobed());
        foreach (var method in methods)
        {
            check(SqlService.MethodNames.Contains(method), $"MethodNames contains {method}");
            check(service.LaneOf(method) == RequestLane.SsisStudio, $"{method} routes to RequestLane.SsisStudio");
            check(Providers.Of(method).SequenceEqual([Providers.SqlServer]), $"{method} is SQL-Server-only in Providers.cs");
            check(!service.SensitiveResponse(method), $"{method} is not SensitiveResponse");
        }
        check(service.Sensitive("ssisStudio.saveProjectProperties"), "saveProjectProperties is Sensitive (optional write-only password)");
        check(!service.Sensitive("ssisStudio.getProjectProperties"), "getProjectProperties is not Sensitive");
        check(!service.Sensitive("ssisStudio.getPackageProperties"), "getPackageProperties is not Sensitive");
        check(!service.Sensitive("ssisStudio.savePackageProperties"), "savePackageProperties is not Sensitive");
    }

    private static async Task CheckPackageGraphAndEventHandlerPropertiesRoundTripAsync(
        Action<bool, string> check,
        JsonSerializerOptions json)
    {
        var dir = CreateTempDir("pkg-graph-props");
        try
        {
            var pkgPath = Path.Combine(dir, "LoadSales.dtsx");
            var rawXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
                  DTS:refId="Package"
                  DTS:CreationDate="1/1/2026 12:00:00 PM"
                  DTS:CreationName="Microsoft.Package"
                  DTS:CreatorComputerName="BUILD-HOST"
                  DTS:CreatorName="CORP\etl_dev"
                  DTS:Description="Initial package description"
                  DTS:DTSID="{11111111-1111-1111-1111-111111111111}"
                  DTS:ExecutableType="Microsoft.Package"
                  DTS:LocaleID="1033"
                  DTS:MaxConcurrentExecutables="2"
                  DTS:MaxErrorCount="3"
                  DTS:ObjectName="LoadSales"
                  DTS:ProtectionLevel="0"
                  DTS:VersionBuild="7"
                  DTS:VersionGUID="{22222222-2222-2222-2222-222222222222}"
                  DTS:CustomInitial="KeepMe">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:PropertyExpression DTS:Name="Description">"Dynamic"</DTS:PropertyExpression>
                  <DTS:Executables />
                  <DTS:EventHandlers>
                    <DTS:EventHandler
                      DTS:refId="Package.EventHandlers[OnError]"
                      DTS:CreationName="Microsoft.EventHandler"
                      DTS:DTSID="{33333333-3333-3333-3333-333333333333}"
                      DTS:EventID="100"
                      DTS:EventName="OnError"
                      DTS:DelayValidation="True"
                      DTS:MaxErrorCount="5"
                      DTS:EhExtra="PreservedEh">
                      <DTS:PropertyExpression DTS:Name="Disable">@[User::SkipErr]</DTS:PropertyExpression>
                      <DTS:Executables />
                    </DTS:EventHandler>
                  </DTS:EventHandlers>
                  <DTS:CustomUnknownNode foo="bar">keep-unknown</DTS:CustomUnknownNode>
                </DTS:Executable>
                """;
            File.WriteAllText(pkgPath, rawXml, new UTF8Encoding(false));

            using var dispatcher = new SsisStudioDispatcher();
            var loaded = (SsisStudioLoadPackageGraphResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadPackageGraph",
                JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(dir, pkgPath), json),
                json,
                CancellationToken.None);

            check(loaded.PackageProperties is not null, "loadPackageGraph returns PackageProperties");
            check(loaded.PackageProperties!.ObjectName == "LoadSales", "PackageProperties.ObjectName matches");
            check(loaded.PackageProperties.Description == "Initial package description", "PackageProperties.Description matches");
            check(loaded.PackageProperties.LocaleId == 1033, "PackageProperties.LocaleId matches");
            check(loaded.PackageProperties.VersionBuild == 7, "PackageProperties.VersionBuild matches");
            check(loaded.PackageProperties.VersionGuid == "{22222222-2222-2222-2222-222222222222}", "PackageProperties.VersionGuid matches");
            check(loaded.PackageProperties.CreatorName == @"CORP\etl_dev", "PackageProperties.CreatorName matches");
            check(loaded.PackageProperties.MaxConcurrentExecutables == 2, "PackageProperties.MaxConcurrentExecutables matches");
            check(loaded.PackageProperties.PropertyExpressions.Count == 1 && loaded.PackageProperties.PropertyExpressions[0].Name == "Description",
                "PackageProperties.PropertyExpressions loaded");
            check(loaded.PackageProperties.Attributes is not null
                && loaded.PackageProperties.Attributes.GetValueOrDefault("DTS:MaxErrorCount") == "3"
                && loaded.PackageProperties.Attributes.GetValueOrDefault("DTS:CustomInitial") == "KeepMe",
                "PackageProperties.Attributes exports non-sensitive custom and execution attrs");

            check(loaded.EventHandlers.Count == 1, "EventHandler loaded");
            var eh = loaded.EventHandlers[0];
            check(eh.DelayValidation == true, "EventHandler.DelayValidation loaded");
            check(eh.PropertyExpressions?.Count == 1 && eh.PropertyExpressions[0].Name == "Disable",
                "EventHandler.PropertyExpressions loaded");
            check(eh.Attributes?.GetValueOrDefault("DTS:MaxErrorCount") == "5"
                && eh.Attributes?.GetValueOrDefault("DTS:EhExtra") == "PreservedEh",
                "EventHandler.Attributes loaded");

            // Save mutated PackageProperties + EventHandler properties, and attempt to tamper with read-only fields.
            var updatedPkgProps = loaded.PackageProperties with
            {
                Description = "Updated package description",
                LocaleId = 2057,
                VersionBuild = 8,
                VersionGuid = "{TAMPERED-GUID}",
                CreatorName = "EVIL",
                CreationDate = "TAMPERED",
                DelayValidation = true,
                DisableEventHandlers = true,
                MaxConcurrentExecutables = 4,
                PropertyExpressions =
                [
                    new SsisStudioPropertyExpressionDto("MaxConcurrentExecutables", "@[$Project::Concurrency]"),
                    new SsisStudioPropertyExpressionDto("Description", "\"Updated\"")
                ],
                Attributes = new Dictionary<string, string>
                {
                    ["DTS:MaxErrorCount"] = "10",
                    ["DTS:FailPackageOnFailure"] = "True",
                    ["DTS:TransactionOption"] = "2",
                    ["DTS:IsolationLevel"] = "4096",
                    ["DTS:CustomTag"] = "RoundTripped"
                }
            };

            var updatedEh = eh with
            {
                Disabled = true,
                DelayValidation = false,
                PropertyExpressions = [new SsisStudioPropertyExpressionDto("MaximumErrorCount", "9")],
                Attributes = new Dictionary<string, string>
                {
                    ["DTS:MaxErrorCount"] = "9",
                    ["DTS:ForceExecutionResult"] = "0",
                    ["DTS:EhCustom"] = "KeptOnSave"
                }
            };

            var saved = (SsisStudioSavePackageGraphResult)await dispatcher.DispatchAsync(
                "ssisStudio.savePackageGraph",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                    RootPath: dir,
                    PackagePath: pkgPath,
                    Executables: loaded.Executables,
                    PrecedenceConstraints: loaded.PrecedenceConstraints,
                    EventHandlers: [updatedEh],
                    PackageProperties: updatedPkgProps), json),
                json,
                CancellationToken.None);

            check(saved.Saved && saved.ProtectionLevel == "DontSaveSensitive", "savePackageGraph persisted updated packageProperties");

            var reloaded = (SsisStudioLoadPackageGraphResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadPackageGraph",
                JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(dir, pkgPath), json),
                json,
                CancellationToken.None);

            check(reloaded.PackageProperties.Description == "Updated package description", "Reloaded Description persisted");
            check(reloaded.PackageProperties.LocaleId == 2057, "Reloaded LocaleId persisted");
            check(reloaded.PackageProperties.VersionBuild == 8, "Reloaded VersionBuild persisted");
            check(reloaded.PackageProperties.VersionGuid == "{22222222-2222-2222-2222-222222222222}", "Read-only VersionGuid not tampered");
            check(reloaded.PackageProperties.CreatorName == @"CORP\etl_dev", "Read-only CreatorName not tampered");
            check(reloaded.PackageProperties.CreationDate == "1/1/2026 12:00:00 PM", "Read-only CreationDate not tampered");
            check(reloaded.PackageProperties.DelayValidation, "Reloaded DelayValidation persisted");
            check(reloaded.PackageProperties.DisableEventHandlers, "Reloaded DisableEventHandlers persisted");
            check(reloaded.PackageProperties.MaxConcurrentExecutables == 4, "Reloaded MaxConcurrentExecutables persisted");
            check(reloaded.PackageProperties.PropertyExpressions.Count == 2, "Reloaded PropertyExpressions persisted");
            check(reloaded.PackageProperties.Attributes?.GetValueOrDefault("DTS:MaxErrorCount") == "10"
                && reloaded.PackageProperties.Attributes?.GetValueOrDefault("DTS:TransactionOption") == "2"
                && reloaded.PackageProperties.Attributes?.GetValueOrDefault("DTS:CustomTag") == "RoundTripped",
                "Reloaded PackageProperties.Attributes persisted");

            var reloadedEh = reloaded.EventHandlers[0];
            check(reloadedEh.Disabled && reloadedEh.DelayValidation == false, "Reloaded EventHandler Disabled & DelayValidation persisted");
            check(reloadedEh.PropertyExpressions?.Count == 1 && reloadedEh.PropertyExpressions[0].Name == "MaximumErrorCount",
                "Reloaded EventHandler.PropertyExpressions persisted");
            check(reloadedEh.Attributes?.GetValueOrDefault("DTS:MaxErrorCount") == "9"
                && reloadedEh.Attributes?.GetValueOrDefault("DTS:ForceExecutionResult") == "0"
                && reloadedEh.Attributes?.GetValueOrDefault("DTS:EhCustom") == "KeptOnSave",
                "Reloaded EventHandler.Attributes persisted");

            var diskText = File.ReadAllText(pkgPath);
            check(diskText.Contains("DTS:CustomUnknownNode", StringComparison.Ordinal) && diskText.Contains("keep-unknown", StringComparison.Ordinal),
                "Unknown XML element on root package preserved losslessly");

            // Attempting to mutate read-only package ObjectName fails closed and leaves disk byte-identical.
            var beforeRenameBytes = File.ReadAllBytes(pkgPath);
            var renameRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.savePackageGraph",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                        RootPath: dir,
                        PackagePath: pkgPath,
                        Executables: reloaded.Executables,
                        PrecedenceConstraints: reloaded.PrecedenceConstraints,
                        EventHandlers: reloaded.EventHandlers,
                        PackageProperties: reloaded.PackageProperties with { ObjectName = "RenamedPackage" }), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                renameRejected = ex.Code == "INVALID_PARAMS";
            }
            check(renameRejected, "savePackageGraph rejects mutating read-only PackageProperties.ObjectName");
            check(File.ReadAllBytes(pkgPath).SequenceEqual(beforeRenameBytes),
                "Rejected PackageProperties.ObjectName rename leaves .dtsx byte-identical on disk");
        }
        finally
        {
            TryDeleteDir(dir);
        }
    }

    private static async Task CheckClosedPackagePropertiesAndSaveModesAsync(
        Action<bool, string> check,
        JsonSerializerOptions json)
    {
        var dir = CreateTempDir("closed-pkg-props");
        try
        {
            var pkgPath = Path.Combine(dir, "ClosedPkg.dtsx");
            var pkg = new DtsxPackage
            {
                ObjectName = "ClosedPkg",
                DtsId = "{44444444-4444-4444-4444-444444444444}",
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
                Description = "Before",
                RawDesignTimeProperties = new XElement(SsisNamespaces.Dts + "DesignTimeProperties", "layout-blob"),
            };
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.MixedTeam), new UTF8Encoding(false));

            using var dispatcher = new SsisStudioDispatcher();
            var fetched = (SsisStudioGetPackagePropertiesResult)await dispatcher.DispatchAsync(
                "ssisStudio.getPackageProperties",
                JsonSerializer.SerializeToElement(new SsisStudioGetPackagePropertiesArgs(dir, pkgPath), json),
                json,
                CancellationToken.None);
            check(fetched.PackageName == "ClosedPkg" && fetched.Properties.Description == "Before",
                "getPackageProperties loads closed .dtsx without full graph");

            // Save in MixedTeam mode (cleanGitMode: false) -> DesignTimeProperties preserved.
            var savedMixed = (SsisStudioSavePackagePropertiesResult)await dispatcher.DispatchAsync(
                "ssisStudio.savePackageProperties",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                    RootPath: dir,
                    PackagePath: pkgPath,
                    PackageProperties: fetched.Properties with { Description = "MixedEdit", MaxConcurrentExecutables = 8 },
                    CleanGitMode: false), json),
                json,
                CancellationToken.None);
            check(savedMixed.Saved && savedMixed.Properties.Description == "MixedEdit" && savedMixed.Properties.MaxConcurrentExecutables == 8,
                "savePackageProperties updates closed .dtsx in MixedTeam mode");
            check(File.ReadAllText(pkgPath).Contains("DesignTimeProperties", StringComparison.Ordinal),
                "MixedTeam mode preserves DesignTimeProperties");

            // Save in CleanGit mode -> DesignTimeProperties stripped.
            var savedClean = (SsisStudioSavePackagePropertiesResult)await dispatcher.DispatchAsync(
                "ssisStudio.savePackageProperties",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                    RootPath: dir,
                    PackagePath: pkgPath,
                    PackageProperties: savedMixed.Properties with { Description = "CleanEdit" },
                    CleanGitMode: true), json),
                json,
                CancellationToken.None);
            check(savedClean.Saved && savedClean.Properties.Description == "CleanEdit",
                "savePackageProperties updates closed .dtsx in CleanGit mode");
            check(!File.ReadAllText(pkgPath).Contains("DesignTimeProperties", StringComparison.Ordinal),
                "CleanGit mode strips DesignTimeProperties");

            // Fail closed on switching closed package to DPAPI UserKey.
            var userKeyRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.savePackageProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                        RootPath: dir,
                        PackagePath: pkgPath,
                        PackageProperties: savedClean.Properties with { ProtectionLevel = "EncryptSensitiveWithUserKey" }), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                userKeyRejected = ex.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel;
            }
            check(userKeyRejected, "savePackageProperties fails closed on DPAPI UserKey protection level");

            // Reject mutating read-only ObjectName on closed package and leave disk unchanged.
            var beforeClosedRename = File.ReadAllBytes(pkgPath);
            var closedRenameRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.savePackageProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                        RootPath: dir,
                        PackagePath: pkgPath,
                        PackageProperties: savedClean.Properties with { ObjectName = "DifferentName" }), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                closedRenameRejected = ex.Code == "INVALID_PARAMS";
            }
            check(closedRenameRejected, "savePackageProperties rejects mutating read-only ObjectName");
            check(File.ReadAllBytes(pkgPath).SequenceEqual(beforeClosedRename),
                "Rejected closed-package ObjectName rename leaves .dtsx byte-identical");

            // Password-encrypted closed package round-trip: fails closed without session password, stays encrypted when unlocked.
            const string pkgPassword = "PkgSecret#2026!";
            var encPkgPath = Path.Combine(dir, "EncPkg.dtsx");
            var encPkg = new DtsxPackage
            {
                ObjectName = "EncPkg",
                DtsId = "{44444444-5555-6666-7777-888888888888}",
                ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithPassword,
                Description = "EncryptedBefore",
            };
            encPkg.Variables.Add(new DtsxVariable
            {
                DtsId = "{99999999-1111-2222-3333-444444444444}",
                ObjectName = "ApiToken",
                Namespace = "User",
                DataType = 8,
                Sensitive = true,
                Value = "TOP-SECRET-TOKEN",
            });
            var encProvider = (SsisPasswordCryptoProvider)dispatcher.State.PasswordCrypto;
            var encXml = encProvider.EncryptPackageXml(
                DtsxSerializer.Write(encPkg, DtsxSaveMode.CleanGit),
                pkgPassword.AsSpan(),
                SsisProtectionLevel.EncryptSensitiveWithPassword);
            File.WriteAllText(encPkgPath, encXml, new UTF8Encoding(false));

            var encBytesBefore = File.ReadAllBytes(encPkgPath);

            // Both getPackageProperties and savePackageProperties MUST fail closed without an unlocked session password!
            var encGetNoPwRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.getPackageProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioGetPackagePropertiesArgs(dir, encPkgPath), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                encGetNoPwRejected = ex.Code == SsisCryptoErrorCodes.InvalidPassword;
            }
            check(encGetNoPwRejected, "getPackageProperties on EncryptSensitiveWithPassword fails closed without session password");

            var encNoPwRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.savePackageProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                        RootPath: dir,
                        PackagePath: encPkgPath,
                        PackageProperties: new SsisStudioPackagePropertiesDto(
                            "EncPkg", "ShouldNotWrite", 1033, 1, null, null, null, null,
                            "{44444444-5555-6666-7777-888888888888}", "EncryptSensitiveWithPassword", false, false, -1, [])), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                encNoPwRejected = ex.Code == SsisCryptoErrorCodes.InvalidPassword;
            }
            check(encNoPwRejected, "savePackageProperties on EncryptSensitiveWithPassword fails closed without session password");
            check(File.ReadAllBytes(encPkgPath).SequenceEqual(encBytesBefore),
                "Failed password-missing savePackageProperties leaves encrypted .dtsx byte-identical");

            // Unlock in session, fetch & save Description, verify encrypted XML + sensitive secret preserved!
            var encSessionId = dispatcher.State.CreateOrGetSession();
            dispatcher.State.SetProjectPassword(encSessionId, "enc-proj", pkgPassword);
            var encFetched = (SsisStudioGetPackagePropertiesResult)await dispatcher.DispatchAsync(
                "ssisStudio.getPackageProperties",
                JsonSerializer.SerializeToElement(new SsisStudioGetPackagePropertiesArgs(dir, encPkgPath, encSessionId, "enc-proj"), json),
                json,
                CancellationToken.None);
            check(encFetched.Properties.ProtectionLevel == "EncryptSensitiveWithPassword"
                && encFetched.Properties.Description == "EncryptedBefore",
                "getPackageProperties succeeds on unlocked EncryptSensitiveWithPassword package");
            var encSaved = (SsisStudioSavePackagePropertiesResult)await dispatcher.DispatchAsync(
                "ssisStudio.savePackageProperties",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                    RootPath: dir,
                    PackagePath: encPkgPath,
                    PackageProperties: encFetched.Properties with { Description = "EncryptedAfter" },
                    SolutionSessionId: encSessionId,
                    ProjectKey: "enc-proj"), json),
                json,
                CancellationToken.None);
            check(encSaved.Saved && encSaved.Properties.Description == "EncryptedAfter",
                "savePackageProperties succeeds on unlocked EncryptSensitiveWithPassword package");
            var encRawAfter = File.ReadAllText(encPkgPath);
            check(SsisProjectInspector.HasEncryptedXml(SsisXml.LoadFile(dir, encPkgPath))
                && !encRawAfter.Contains("TOP-SECRET-TOKEN", StringComparison.Ordinal),
                "Encrypted closed package stays encrypted on disk with zero plaintext secret leak");
            var decryptedAfter = SsisStudioExpressionHelpers.LoadPackage(dispatcher.State, dir, encPkgPath, pkgPassword);
            check(decryptedAfter.Description == "EncryptedAfter"
                && decryptedAfter.Variables.First(v => v.ObjectName == "ApiToken").Value == "TOP-SECRET-TOKEN",
                "Encrypted closed package decrypts with updated Description and preserved sensitive variable");
        }
        finally
        {
            TryDeleteDir(dir);
        }
    }

    private static async Task CheckProjectPropertiesRoundTripAndUnknownXmlAsync(
        Action<bool, string> check,
        JsonSerializerOptions json)
    {
        var dir = CreateTempDir("proj-props");
        try
        {
            var dtprojPath = Path.Combine(dir, "SalesEtl.dtproj");
            var dtprojXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <Project xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
                  <DeploymentModel>Project</DeploymentModel>
                  <ProductVersion>16.0.5035.3</ProductVersion>
                  <SchemaVersion>9.0.1.0</SchemaVersion>
                  <ProjectGuid>{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}</ProjectGuid>
                  <Configurations>
                    <Configuration>
                      <Name>Development</Name>
                      <Options>
                        <TargetServerVersion>SQLServer2022</TargetServerVersion>
                        <ProtectionLevel>DontSaveSensitive</ProtectionLevel>
                        <Run64BitRuntime>true</Run64BitRuntime>
                      </Options>
                    </Configuration>
                    <Configuration>
                      <Name>Production</Name>
                      <Options>
                        <TargetServerVersion>SQLServer2019</TargetServerVersion>
                        <ProtectionLevel>DontSaveSensitive</ProtectionLevel>
                        <Run64BitRuntime>false</Run64BitRuntime>
                      </Options>
                    </Configuration>
                  </Configurations>
                  <DeploymentModelSpecificContent>
                    <Manifest>
                      <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive">
                        <SSIS:Properties>
                          <SSIS:Property SSIS:Name="ID">{12345678-1234-1234-1234-1234567890AB}</SSIS:Property>
                          <SSIS:Property SSIS:Name="FormatVersion">1</SSIS:Property>
                          <SSIS:Property SSIS:Name="CreationDate">1/2/2026 3:04:05 PM</SSIS:Property>
                          <SSIS:Property SSIS:Name="CreatorName">CORP\author</SSIS:Property>
                          <SSIS:Property SSIS:Name="Name">SalesEtl</SSIS:Property>
                          <SSIS:Property SSIS:Name="ProtectionLevel">DontSaveSensitive</SSIS:Property>
                          <SSIS:Property SSIS:Name="TargetServerVersion">160</SSIS:Property>
                          <SSIS:Property SSIS:Name="Description">Original project</SSIS:Property>
                          <SSIS:Property SSIS:Name="TeamOwner">DataPlatform</SSIS:Property>
                          <SSIS:Property SSIS:Name="PasswordVerifier">TOP-SECRET-VERIFIER</SSIS:Property>
                          <SSIS:Property SSIS:Name="CustomSecretKey">NEVER-LEAK</SSIS:Property>
                        </SSIS:Properties>
                        <SSIS:Packages />
                        <SSIS:ConnectionManagers />
                        <SSIS:UnknownManifestChild attr="1">keep-manifest-child</SSIS:UnknownManifestChild>
                      </SSIS:Project>
                    </Manifest>
                  </DeploymentModelSpecificContent>
                  <UnknownTopLevel>keep-top-level</UnknownTopLevel>
                </Project>
                """;
            File.WriteAllText(dtprojPath, dtprojXml, new UTF8Encoding(false));

            using var dispatcher = new SsisStudioDispatcher();
            var sessionId = dispatcher.State.CreateOrGetSession();
            const string projectKey = "sales-etl";

            var fetched = (SsisStudioProjectPropertiesDto)await dispatcher.DispatchAsync(
                "ssisStudio.getProjectProperties",
                JsonSerializer.SerializeToElement(new SsisStudioGetProjectPropertiesArgs(sessionId, dir, dtprojPath, projectKey), json),
                json,
                CancellationToken.None);

            check(fetched.Name == "SalesEtl", "Project.Name loaded");
            check(fetched.ProjectGuid == "{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}", "Project.ProjectGuid loaded");
            check(fetched.Description == "Original project", "Project.Description loaded");
            check(fetched.DeploymentModel == "Project", "Project.DeploymentModel loaded");
            check(fetched.TargetServerVersion == "SQLServer2022", "Project.TargetServerVersion loaded");
            check(fetched.ActiveConfiguration == "Development", "Project.ActiveConfiguration loaded");
            check(fetched.Configurations.Count == 2, "Project.Configurations count == 2");
            check(fetched.Properties.GetValueOrDefault("TeamOwner") == "DataPlatform", "Custom non-sensitive property loaded");
            check(!fetched.Properties.ContainsKey("PasswordVerifier") && !fetched.Properties.ContainsKey("CustomSecretKey")
                && !fetched.Properties.ContainsKey("Name") && !fetched.Properties.ContainsKey("ProtectionLevel")
                && !fetched.Properties.ContainsKey("TargetServerVersion")
                && !fetched.Properties.ContainsKey("ID") && !fetched.Properties.ContainsKey("FormatVersion")
                && !fetched.Properties.ContainsKey("CreationDate") && !fetched.Properties.ContainsKey("CreatorName"),
                "Sensitive, managed (including TargetServerVersion), and manifest properties filtered out of getProjectProperties.Properties");
            check(fetched.ManifestProperties is not null
                && fetched.ManifestProperties.GetValueOrDefault("ID") == "{12345678-1234-1234-1234-1234567890AB}"
                && fetched.ManifestProperties.GetValueOrDefault("FormatVersion") == "1"
                && fetched.ManifestProperties.GetValueOrDefault("CreationDate") == "1/2/2026 3:04:05 PM"
                && fetched.ManifestProperties.GetValueOrDefault("CreatorName") == @"CORP\author",
                "Standard manifest keys exposed read-only in ManifestProperties");

            // Save updated Description, TargetServerVersion -> SQLServer2025, and custom props (omitting manifest keys).
            var saved = (SsisStudioSaveProjectPropertiesResult)await dispatcher.DispatchAsync(
                "ssisStudio.saveProjectProperties",
                JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                    SolutionSessionId: sessionId,
                    RootPath: dir,
                    ProjectPath: dtprojPath,
                    ProjectKey: projectKey,
                    Description: "Updated project description",
                    TargetServerVersion: "SQLServer2025",
                    Properties: new Dictionary<string, string>
                    {
                        ["TeamOwner"] = "Analytics",
                        ["CostCenter"] = "CC-42"
                    }), json),
                json,
                CancellationToken.None);

            check(saved.Properties.Description == "Updated project description", "Saved Project.Description");
            check(saved.Properties.ActiveConfiguration == "Development", "ActiveConfiguration remains Development (order preserved)");
            check(saved.Properties.TargetServerVersion == "SQLServer2025", "Saved Project.TargetServerVersion");
            check(saved.Properties.Configurations.All(c => c.TargetServerVersion == "SQLServer2025"),
                "TargetServerVersion updated across ALL build configurations");
            check(saved.Properties.Properties.GetValueOrDefault("TeamOwner") == "Analytics"
                && saved.Properties.Properties.GetValueOrDefault("CostCenter") == "CC-42",
                "Saved custom project properties");

            // Reload from disk and verify lossless preservation of unknown XML, extra config options, manifest keys, and sensitive props.
            var diskXml = File.ReadAllText(dtprojPath);
            check(diskXml.Contains("<SSIS:Property SSIS:Name=\"TargetServerVersion\">170</SSIS:Property>", StringComparison.Ordinal),
                "Existing SSIS:Property TargetServerVersion stays synced to numeric code 170 on SQLServer2025 save");
            check(diskXml.Contains("UnknownTopLevel", StringComparison.Ordinal) && diskXml.Contains("keep-top-level", StringComparison.Ordinal),
                "UnknownTopLevel element preserved losslessly");
            check(diskXml.Contains("UnknownManifestChild", StringComparison.Ordinal) && diskXml.Contains("keep-manifest-child", StringComparison.Ordinal),
                "UnknownSsisProjectElements preserved losslessly");
            check(diskXml.Contains("<Run64BitRuntime>true</Run64BitRuntime>", StringComparison.Ordinal)
                && diskXml.Contains("<Run64BitRuntime>false</Run64BitRuntime>", StringComparison.Ordinal),
                "Configuration ExtraOptions preserved losslessly across all configurations");
            check(diskXml.Contains("TOP-SECRET-VERIFIER", StringComparison.Ordinal)
                && diskXml.Contains("NEVER-LEAK", StringComparison.Ordinal),
                "Sensitive project properties preserved on disk while withheld from renderer");
            check(diskXml.Contains("{12345678-1234-1234-1234-1234567890AB}", StringComparison.Ordinal)
                && diskXml.Contains(@"CORP\author", StringComparison.Ordinal)
                && diskXml.Contains("1/2/2026 3:04:05 PM", StringComparison.Ordinal),
                "Standard manifest keys preserved on disk even when omitted from args.Properties");

            var reloaded = (SsisStudioProjectPropertiesDto)await dispatcher.DispatchAsync(
                "ssisStudio.getProjectProperties",
                JsonSerializer.SerializeToElement(new SsisStudioGetProjectPropertiesArgs(sessionId, dir, dtprojPath, projectKey), json),
                json,
                CancellationToken.None);
            check(reloaded.ActiveConfiguration == "Development"
                && reloaded.Configurations.Count == 2
                && reloaded.Configurations[0].Name == "Development"
                && reloaded.Configurations[1].Name == "Production"
                && reloaded.Configurations.All(c => c.TargetServerVersion == "SQLServer2025"),
                "Reloaded .dtproj preserves configuration order and updates TargetServerVersion across all configs");

            // Reject mutating read-only DeploymentModel, ActiveConfiguration, and manifest keys, leaving disk unchanged.
            var diskBytesBeforeRejects = File.ReadAllBytes(dtprojPath);

            var deployModelRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                        SolutionSessionId: sessionId,
                        RootPath: dir,
                        ProjectPath: dtprojPath,
                        ProjectKey: projectKey,
                        DeploymentModel: "Package"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                deployModelRejected = ex.Code == "INVALID_PARAMS";
            }
            check(deployModelRejected, "saveProjectProperties rejects changing read-only DeploymentModel");

            var activeCfgChangeRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                        SolutionSessionId: sessionId,
                        RootPath: dir,
                        ProjectPath: dtprojPath,
                        ProjectKey: projectKey,
                        ActiveConfiguration: "Production"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                activeCfgChangeRejected = ex.Code == "INVALID_PARAMS";
            }
            check(activeCfgChangeRejected, "saveProjectProperties rejects changing read-only ActiveConfiguration");

            var manifestKeyRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                        SolutionSessionId: sessionId,
                        RootPath: dir,
                        ProjectPath: dtprojPath,
                        ProjectKey: projectKey,
                        Properties: new Dictionary<string, string> { ["ID"] = "{EVIL}" }), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                manifestKeyRejected = ex.Code == "INVALID_PARAMS";
            }
            check(manifestKeyRejected, "saveProjectProperties rejects submitting manifest key in args.Properties");
            check(File.ReadAllBytes(dtprojPath).SequenceEqual(diskBytesBeforeRejects),
                "Rejected DeploymentModel, ActiveConfiguration, and manifest key saves leave .dtproj byte-identical");
        }
        finally
        {
            TryDeleteDir(dir);
        }
    }

    private static async Task CheckConnectionPasswordsAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var dir = CreateTempDir("connection-passwords");
        try
        {
            using var dispatcher = new SsisStudioDispatcher();
            async Task<T> Send<T>(string method, object args) =>
                (T)await dispatcher.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json, CancellationToken.None);
            var project = await Send<SsisStudioCreateProjectResult>("ssisStudio.createProject", new SsisStudioCreateProjectArgs(
                dir, "Scope", "Project", "SQLServer2022", "DontSaveSensitive", CleanGitMode: true, SolutionName: "Scope"));
            var session = project.SolutionSessionId;
            var key = project.ProjectGuid;
            var root = Path.GetDirectoryName(project.ProjectPath)!;
            const string package = "Package.dtsx";
            var pkgPath = Path.Combine(root, package);
            var conPath = Path.Combine(root, "Shared.conmgr");
            const string pkgSecret = "fixture;local";
            const string projectSecret = "fixture;shared";
            const string passphrase = "fixture-project-key";
            const string connection = "Provider=MSOLEDBSQL.1;Data Source=localhost;User ID=fixture;";
            foreach (var (scope, name, secret) in new[] { ("package", "Local", pkgSecret), ("project", "Shared", projectSecret) })
            {
                dispatcher.State.SetSecret(session, key, "connectionPassword", "draft", "Password", secret);
                await Send<SsisStudioSaveConnectionResult>("ssisStudio.saveConnection", new SsisStudioSaveConnectionArgs(
                    session, dir, project.ProjectPath, key, scope, name, "OLEDB", false, false, connection, [],
                    PackageRelativePath: scope == "package" ? package : null, SecretSlotOwnerId: "draft"));
            }
            check(!File.ReadAllText(pkgPath).Contains(pkgSecret) && !File.ReadAllText(conPath).Contains(projectSecret),
                "DontSaveSensitive keeps both connection passwords in the session");
            object Change(string protectionLevel, bool includeSessionPasswords = false, string? confirmedPasswordRemoval = null) => new
            {
                solutionSessionId = session, rootPath = dir, project.ProjectPath, projectKey = key, protectionLevel,
                password = protectionLevel == "DontSaveSensitive" ? null : passphrase, cascadeProtectionLevel = true,
                includeSessionPasswords, confirmedPasswordRemoval
            };
            static string? Password(ConnectionManagerDocument doc) =>
                SsisConnectionSecretHelper.ExtractPassword(doc.ConnectionString, doc.RawObjectData);
            var crypto = (SsisPasswordCryptoProvider)dispatcher.State.PasswordCrypto;
            var shared = ConnectionManagerSerializer.Parse(File.ReadAllText(conPath));
            shared.RawObjectData!.Element(SsisNamespaces.Dts + "ConnectionManager")!
                .SetAttributeValue(SsisNamespaces.Dts + "Password", "fixture-old");
            File.WriteAllText(conPath, ConnectionManagerSerializer.Write(shared), new UTF8Encoding(false));
            await Send<SsisStudioSaveProjectPropertiesResult>("ssisStudio.saveProjectProperties", Change("EncryptSensitiveWithPassword", true));
            var pkgXml = File.ReadAllText(pkgPath);
            var conXml = File.ReadAllText(conPath);
            check(!pkgXml.Contains(pkgSecret) && !conXml.Contains(projectSecret),
                "Protection upgrade never writes either password in clear text");
            check(Password(DtsxSerializer.Parse(crypto.DecryptPackageXml(pkgXml, passphrase)).ConnectionManagers.Single()) == pkgSecret
                && Password(ConnectionManagerSerializer.Parse(crypto.DecryptConnectionManagerXml(conXml, passphrase))) == projectSecret,
                "Opting in encrypts the saved session passwords in their respective package and project managers");

            async Task<string?> Ask(string method, object args)
            {
                try { await Send<object>(method, args); }
                catch (RequestException ex) when (ex.Code == "SSIS_PASSWORD_REMOVAL") { return ex.Message; }
                return null;
            }
            const string save = "ssisStudio.saveProjectProperties";
            var projectBefore = File.ReadAllText(project.ProjectPath);
            var downgrade = await Ask(save, Change("DontSaveSensitive"));
            check(downgrade is not null && downgrade.Contains("Local") && downgrade.Contains("Shared")
                && !downgrade.Contains("fixture") && File.ReadAllText(project.ProjectPath) == projectBefore
                && File.ReadAllText(pkgPath) == pkgXml && File.ReadAllText(conPath) == conXml,
                "Downgrading asks about package and project passwords before writing any members");
            await Send<SsisStudioSaveProjectPropertiesResult>(save, Change("DontSaveSensitive", confirmedPasswordRemoval: downgrade));
            await Send<SsisStudioSaveProjectPropertiesResult>(save, Change("EncryptAllWithPassword"));
            check(Password(DtsxSerializer.Parse(crypto.DecryptPackageXml(File.ReadAllText(pkgPath), passphrase)).ConnectionManagers.Single()) is null
                && Password(ConnectionManagerSerializer.Parse(crypto.DecryptConnectionManagerXml(File.ReadAllText(conPath), passphrase))) is null,
                "Leaving the option unchecked keeps both passwords out of the encrypted files");

            // Adding a manager rewrites the entire standalone package, including extension XML.
            var path = Path.Combine(dir, "Inline.dtsx");
            var inline = new DtsxPackage { ObjectName = "Inline", ProtectionLevel = SsisProtectionLevel.DontSaveSensitive };
            foreach (var name in new[] { "Source", "Destination" })
                inline.ConnectionManagers.Add(new ConnectionManagerDocument
                {
                    ObjectName = name, CreationName = "OLEDB", DtsId = Guid.NewGuid().ToString("B"),
                    ConnectionString = connection + "Pwd=fixture-inline;"
                });
            var extension = new ConnectionManagerDocument { ObjectName = "Extension", CreationName = "CUSTOM", DtsId = Guid.NewGuid().ToString("B") };
            extension.UnknownElements.Add(new XElement(SsisNamespaces.Dts + "Password", "fixture-inline"));
            inline.ConnectionManagers.Add(extension);
            var text = DtsxSerializer.Write(inline, DtsxSaveMode.CleanGit, stripSensitive: false);
            File.WriteAllText(path, text, new UTF8Encoding(false));
            check(text.Contains("fixture-inline"), "The standalone fixture contains inline credentials");
            object Add(string? confirmedPasswordRemoval = null) => new
            {
                solutionSessionId = session, rootPath = dir, projectPath = path, projectKey = key, isStandalone = true,
                scope = "package", packageRelativePath = "Inline.dtsx", name = "Files", creationName = "FILE",
                delayValidation = false, retainSameConnection = false, connectionString = "fixture", propertyExpressions = Array.Empty<object>(),
                confirmedPasswordRemoval
            };
            var warning = await Ask("ssisStudio.saveConnection", Add());
            check(warning is not null && warning.Contains("Source") && warning.Contains("Destination") && warning.Contains("Extension")
                && !warning.Contains("fixture-inline") && File.ReadAllText(path) == text,
                "A save names all affected connections without writing or revealing passwords before consent");
            if (warning is null) return;
            check(await Ask("ssisStudio.saveConnection", Add("Source")) == warning && File.ReadAllText(path) == text,
                "A changed list of connection names requires fresh approval");
            var deleting = await Ask("ssisStudio.deleteConnection", new SsisStudioDeleteConnectionArgs(
                session, dir, path, key, "package", IsStandalone: true, DtsId: inline.ConnectionManagers[0].DtsId));
            check(deleting is not null && deleting.Contains("Destination") && !deleting.Contains("Source") && File.ReadAllText(path) == text,
                "Deleting a package connection first warns about any sibling passwords the rewrite would strip");
            await Send<SsisStudioSaveConnectionResult>("ssisStudio.saveConnection", Add(warning));
            check(!File.ReadAllText(path).Contains("fixture-inline") && DtsxSerializer.Parse(File.ReadAllText(path)).ConnectionManagers.Count == 4,
                "Only after consent does the save strip inline passwords and add the new connection");

            // A task description edit, like the other designers, rewrites every package connection.
            const string flow = @"Package\Read", script = @"Package\Transform";
            var packageEdit = DtsxSerializer.Parse(text);
            packageEdit.Executables.Add(new DtsxExecutable
            {
                ObjectName = "Read", RefId = flow, DtsId = Guid.NewGuid().ToString("B"),
                CreationName = "Microsoft.Pipeline", ExecutableType = "Microsoft.Pipeline",
                DataFlow = new DtsxDataFlowPipeline
                {
                    Components = { new DtsxPipelineComponent { RefId = "Source", Name = "Source", ComponentClassId = "Microsoft.OLEDBSource" } }
                }
            });
            packageEdit.Executables.Add(new DtsxExecutable
            {
                ObjectName = "Transform", RefId = script, DtsId = Guid.NewGuid().ToString("B"),
                CreationName = "Microsoft.ScriptTask", ExecutableType = "Microsoft.ScriptTask"
            });
            text = DtsxSerializer.Write(packageEdit, DtsxSaveMode.CleanGit, stripSensitive: false);
            File.WriteAllText(path, text, new UTF8Encoding(false));
            var graph = await Send<SsisStudioLoadPackageGraphResult>("ssisStudio.loadPackageGraph", new SsisStudioLoadPackageGraphArgs(dir, path));
            var edit = new SsisStudioSavePackageGraphArgs(dir, path,
                [graph.Executables[0] with { Description = "Read orders" }, graph.Executables[1]], [], [], Layout: graph.Layout, BaseSha256: graph.FileSha256);
            var filesBefore = Directory.GetFiles(dir, "*", SearchOption.AllDirectories).Order().ToArray();
            var properties = new SsisStudioSavePackagePropertiesArgs(dir, path, graph.PackageProperties with { Description = "Orders" });
            const string saveGraph = "ssisStudio.savePackageGraph";
            (string Method, object Args)[] writes =
            [
                (saveGraph, edit),
                (saveGraph, edit with { ConfirmedPasswordRemoval = "Source" }),
                ("ssisStudio.savePackageProperties", properties),
                ("ssisStudio.savePackageProperties", properties with { PackageProperties = graph.PackageProperties with { ProtectionLevel = "ServerStorage" } }),
                ("ssisStudio.savePackageVariables", new SsisStudioSavePackageVariablesArgs(session, dir, path, null, null, [])),
                ("ssisStudio.saveDataFlow", new SsisStudioSaveDataFlowArgs(dir, path, flow, [], [])),
                ("ssisStudio.refreshMetadata", new SsisStudioRefreshMetadataArgs(dir, path, flow, Trusted: true, ComponentId: "Source", PersistToDisk: true)),
                ("ssisStudio.scripts.ensureExternalized", new SsisStudioScriptsEnsureExternalizedArgs(dir, path, script)),
                ("ssisStudio.applyPackageXml", new SsisStudioApplyPackageXmlArgs(dir, path, PackageXml: DtsxSerializer.Write(packageEdit)))
            ];
            foreach (var (method, args) in writes)
            {
                var names = await Ask(method, args);
                check(names == warning && File.ReadAllText(path) == text
                    && Directory.GetFiles(dir, "*", SearchOption.AllDirectories).Order().SequenceEqual(filesBefore),
                    $"{method} requires current password-removal consent before writing the package, layout or script files");
            }
            var savedEdit = await Send<SsisStudioSavePackageGraphResult>(saveGraph, edit with { ConfirmedPasswordRemoval = warning });
            var updated = File.ReadAllText(path);
            check(savedEdit.Saved && savedEdit.LayoutSaved && !updated.Contains("fixture-inline")
                && DtsxSerializer.Parse(updated).Executables.Single(t => t.RefId == flow).Description == "Read orders",
                "Confirming a description edit saves that edit and strips all inline passwords");
            check(await Ask(saveGraph, edit with { BaseSha256 = savedEdit.FileSha256 }) is null,
                "Later edits do not prompt for passwords that are no longer on disk");
        }
        finally { TryDeleteDir(dir); }
    }

    private static async Task CheckProtectionLevelCascadeAndFailClosedAsync(
        Action<bool, string> check,
        JsonSerializerOptions json)
    {
        var dir = CreateTempDir("proj-cascade");
        try
        {
            var dtprojPath = Path.Combine(dir, "SecureEtl.dtproj");
            var pkgPath = Path.Combine(dir, "Package1.dtsx");
            var conmgrPath = Path.Combine(dir, "SqlDest.conmgr");
            var paramsPath = Path.Combine(dir, "Project.params");

            var project = new SsisProject
            {
                Name = "SecureEtl",
                ProjectGuid = "{55555555-5555-5555-5555-555555555555}",
                DeploymentModel = SsisDeploymentModel.Project,
                TargetServerVersion = SsisTargetServerVersion.SqlServer2022,
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
            };
            project.Packages.Add(new SsisProjectPackageEntry { Name = "Package1.dtsx", RelativePath = "Package1.dtsx", EntryPoint = true });
            project.ConnectionManagers.Add(new SsisProjectConnectionEntry { Name = "SqlDest.conmgr", RelativePath = "SqlDest.conmgr" });
            File.WriteAllText(dtprojPath, SsisProjectSerializer.Write(project), new UTF8Encoding(false));

            var pkg = new DtsxPackage
            {
                ObjectName = "Package1",
                DtsId = "{66666666-6666-6666-6666-666666666666}",
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
            };
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), new UTF8Encoding(false));

            var conmgr = new ConnectionManagerDocument
            {
                DtsId = "{77777777-7777-7777-7777-777777777777}",
                ObjectName = "SqlDest",
                CreationName = "OLEDB",
                ConnectionString = "Data Source=localhost;Initial Catalog=Sales;Provider=MSOLEDBSQL.1;",
            };
            File.WriteAllText(conmgrPath, ConnectionManagerSerializer.Write(conmgr, stripSensitive: true), new UTF8Encoding(false));

            var paramsDoc = new ProjectParamsDocument();
            paramsDoc.Parameters.Add(new SsisProjectParameter
            {
                Id = "{88888888-8888-8888-8888-888888888888}",
                Name = "EnvName",
                DataType = 18,
                Sensitive = false,
                Value = "Dev",
            });
            File.WriteAllText(paramsPath, ProjectParamsSerializer.Write(paramsDoc, stripSensitive: true), new UTF8Encoding(false));

            using var dispatcher = new SsisStudioDispatcher();
            var sessionId = dispatcher.State.CreateOrGetSession();
            const string projectKey = "secure-etl";
            const string pass = "VariaPass#2026!";

            // 1. Switching to EncryptAllWithPassword WITHOUT password fails closed.
            var missingPwRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                        SolutionSessionId: sessionId,
                        RootPath: dir,
                        ProjectPath: dtprojPath,
                        ProjectKey: projectKey,
                        ProtectionLevel: "EncryptAllWithPassword",
                        CascadeProtectionLevel: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                missingPwRejected = ex.Code == "INVALID_PARAMS";
            }
            check(missingPwRejected, "Switching to EncryptAllWithPassword without password fails closed");

            // 1b. Changing ProtectionLevel WITHOUT CascadeProtectionLevel=true fails closed and leaves all files byte-identical.
            var preNoCascadeDtproj = File.ReadAllBytes(dtprojPath);
            var preNoCascadePkg = File.ReadAllBytes(pkgPath);
            var preNoCascadeCon = File.ReadAllBytes(conmgrPath);
            var preNoCascadeParams = File.ReadAllBytes(paramsPath);
            var nonCascadeRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                        SolutionSessionId: sessionId,
                        RootPath: dir,
                        ProjectPath: dtprojPath,
                        ProjectKey: projectKey,
                        ProtectionLevel: "EncryptAllWithPassword",
                        CascadeProtectionLevel: false,
                        Password: pass), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                nonCascadeRejected = ex.Code == "INVALID_PARAMS";
            }
            check(nonCascadeRejected, "Changing ProtectionLevel without CascadeProtectionLevel=true fails closed");
            check(File.ReadAllBytes(dtprojPath).SequenceEqual(preNoCascadeDtproj)
                && File.ReadAllBytes(pkgPath).SequenceEqual(preNoCascadePkg)
                && File.ReadAllBytes(conmgrPath).SequenceEqual(preNoCascadeCon)
                && File.ReadAllBytes(paramsPath).SequenceEqual(preNoCascadeParams),
                "Rejected non-cascade ProtectionLevel change leaves all project files byte-identical");

            // 2. Switching to EncryptAllWithPassword WITH password cascades atomically to Project.params, .dtsx, .conmgr, and .dtproj.
            var cascaded = (SsisStudioSaveProjectPropertiesResult)await dispatcher.DispatchAsync(
                "ssisStudio.saveProjectProperties",
                JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                    SolutionSessionId: sessionId,
                    RootPath: dir,
                    ProjectPath: dtprojPath,
                    ProjectKey: projectKey,
                    ProtectionLevel: "EncryptAllWithPassword",
                    CascadeProtectionLevel: true,
                    Password: pass), json),
                json,
                CancellationToken.None);

            check(cascaded.Properties.ProtectionLevel == "EncryptAllWithPassword" && cascaded.Properties.RequiresPassword
                && cascaded.ProtectionChanged && cascaded.PasswordChanged,
                "Project migrated to EncryptAllWithPassword and reports ProtectionChanged + PasswordChanged");
            check(cascaded.CascadedPackages == 1 && cascaded.CascadedConnections == 1 && cascaded.CascadedProjectParams,
                "Cascade counts report 1 package, 1 connection, and Project.params");
            check(SsisProjectInspector.HasEncryptedXml(SsisXml.LoadFile(dir, dtprojPath)), ".dtproj encrypted on disk");
            check(SsisProjectInspector.HasEncryptedXml(SsisXml.LoadFile(dir, pkgPath)), "Member .dtsx encrypted on disk");
            check(SsisProjectInspector.HasEncryptedXml(SsisXml.LoadFile(dir, conmgrPath)), "Member .conmgr encrypted on disk");
            check(SsisProjectInspector.HasEncryptedXml(SsisXml.LoadFile(dir, paramsPath)), "Project.params encrypted on disk");
            check(dispatcher.State.TryGetProjectPassword(sessionId, projectKey, out var cached) && cached == pass,
                "Session password cached after successful cascade");

            // 3. Subsequent non-security edit keeps .dtproj encrypted (never downgrades to plaintext!).
            var descEdit = (SsisStudioSaveProjectPropertiesResult)await dispatcher.DispatchAsync(
                "ssisStudio.saveProjectProperties",
                JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                    SolutionSessionId: sessionId,
                    RootPath: dir,
                    ProjectPath: dtprojPath,
                    ProjectKey: projectKey,
                    Description: "Still encrypted"), json),
                json,
                CancellationToken.None);
            check(descEdit.Properties.Description == "Still encrypted"
                && !descEdit.ProtectionChanged && !descEdit.PasswordChanged,
                "Description updated on encrypted project with ProtectionChanged=false and PasswordChanged=false");
            check(SsisProjectInspector.HasEncryptedXml(SsisXml.LoadFile(dir, dtprojPath)),
                "Encrypted .dtproj stays encrypted after non-security property edit");

            // 3b. Rotating password on an already password-encrypted project without cascade fails closed to prevent split-brain desync.
            var splitBrainRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                        SolutionSessionId: sessionId,
                        RootPath: dir,
                        ProjectPath: dtprojPath,
                        ProjectKey: projectKey,
                        Password: "RotatedPass#2026!",
                        CascadeProtectionLevel: false), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                splitBrainRejected = ex.Code == "INVALID_PARAMS";
            }
            check(splitBrainRejected, "Rotating password on encrypted project without cascade fails closed");

            // 3c. Successful password rotation WITH cascade=true re-encrypts every file with new password; old password fails!
            const string rotatedPass = "RotatedPass#2026!";
            var rotated = (SsisStudioSaveProjectPropertiesResult)await dispatcher.DispatchAsync(
                "ssisStudio.saveProjectProperties",
                JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                    SolutionSessionId: sessionId,
                    RootPath: dir,
                    ProjectPath: dtprojPath,
                    ProjectKey: projectKey,
                    ProtectionLevel: "EncryptAllWithPassword",
                    CascadeProtectionLevel: true,
                    Password: rotatedPass), json),
                json,
                CancellationToken.None);
            check(rotated.CascadedPackages == 1 && rotated.CascadedConnections == 1 && rotated.CascadedProjectParams
                && rotated.PasswordChanged && !rotated.ProtectionChanged,
                "Password rotation cascades to all project members and reports PasswordChanged=true, ProtectionChanged=false");
            check(dispatcher.State.TryGetProjectPassword(sessionId, projectKey, out var rotatedCached) && rotatedCached == rotatedPass,
                "Session password updated to rotated password");

            var pwdCrypto = (SsisPasswordCryptoProvider)dispatcher.State.PasswordCrypto;
            check(pwdCrypto.TryVerifyProjectPassword(File.ReadAllText(dtprojPath), rotatedPass.AsSpan())
                && !pwdCrypto.TryVerifyProjectPassword(File.ReadAllText(dtprojPath), pass.AsSpan()),
                "Rotated .dtproj verifies with new password and fails with old password");
            var canonicalDir = SsisPathGuard.CanonicalizeRoot(dir);
            _ = SsisStudioExpressionHelpers.LoadPackage(dispatcher.State, canonicalDir, pkgPath, rotatedPass);
            var pkgFailsOld = false;
            try
            {
                _ = SsisStudioExpressionHelpers.LoadPackage(dispatcher.State, canonicalDir, pkgPath, pass);
            }
            catch (SsisCoreException ex) { pkgFailsOld = ex.Code == SsisCryptoErrorCodes.InvalidPassword; }
            check(pkgFailsOld, "Rotated member .dtsx decrypts with new password and fails with old password");

            _ = SsisConnectionProjectIo.LoadConmgr(dispatcher.State, canonicalDir, "SqlDest.conmgr", rotatedPass);
            var conFailsOld = false;
            try
            {
                _ = SsisConnectionProjectIo.LoadConmgr(dispatcher.State, canonicalDir, "SqlDest.conmgr", pass);
            }
            catch (SsisCoreException ex) { conFailsOld = ex.Code == SsisCryptoErrorCodes.InvalidPassword; }
            check(conFailsOld, "Rotated member .conmgr decrypts with new password and fails with old password");

            _ = SsisStudioExpressionHelpers.LoadProjectParams(dispatcher.State, canonicalDir, true, rotatedPass);
            var paramsFailsOld = false;
            try
            {
                _ = SsisStudioExpressionHelpers.LoadProjectParams(dispatcher.State, canonicalDir, true, pass);
            }
            catch (SsisCoreException ex) { paramsFailsOld = ex.Code == SsisCryptoErrorCodes.InvalidPassword; }
            check(paramsFailsOld, "Rotated Project.params decrypts with new password and fails with old password");

            // 3d. Mid-plan write failure rollback: failing on the final file restores earlier overwritten files byte-for-byte!
            var preFailDtproj = File.ReadAllBytes(dtprojPath);
            var preFailPkg = File.ReadAllBytes(pkgPath);
            var preFailCon = File.ReadAllBytes(conmgrPath);
            var preFailParams = File.ReadAllBytes(paramsPath);

            if (OperatingSystem.IsWindows())
            {
                var midPlanFailed = false;
                File.SetAttributes(dtprojPath, FileAttributes.ReadOnly);
                try
                {
                    await dispatcher.DispatchAsync(
                        "ssisStudio.saveProjectProperties",
                        JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                            SolutionSessionId: sessionId,
                            RootPath: dir,
                            ProjectPath: dtprojPath,
                            ProjectKey: projectKey,
                            ProtectionLevel: "DontSaveSensitive",
                            CascadeProtectionLevel: true), json),
                        json,
                        CancellationToken.None);
                }
                catch
                {
                    midPlanFailed = true;
                }
                finally
                {
                    File.SetAttributes(dtprojPath, FileAttributes.Normal);
                }
                check(midPlanFailed, "Mid-plan write failure on read-only .dtproj aborts cascade");
                check(File.ReadAllBytes(dtprojPath).SequenceEqual(preFailDtproj)
                    && File.ReadAllBytes(pkgPath).SequenceEqual(preFailPkg)
                    && File.ReadAllBytes(conmgrPath).SequenceEqual(preFailCon)
                    && File.ReadAllBytes(paramsPath).SequenceEqual(preFailParams),
                    "Mid-plan write failure rolls back Project.params, .dtsx, and .conmgr byte-for-byte");
                check(dispatcher.State.TryGetProjectPassword(sessionId, projectKey, out var stillRotated) && stillRotated == rotatedPass,
                    "Failed mid-plan cascade does not alter cached session password");
            }

            // Cross-platform deterministic rollback verification on ExecuteAtomicWritePlan directly.
            var rollbackFileA = Path.Combine(dir, "rb-a.xml");
            var rollbackFileB = Path.Combine(dir, "rb-b.xml");
            File.WriteAllText(rollbackFileA, "<orig-a/>", new UTF8Encoding(false));
            File.WriteAllText(rollbackFileB, "<orig-b/>", new UTF8Encoding(false));
            var directRollbackThrew = false;
            try
            {
                SsisProjectProtectionCascade.ExecuteAtomicWritePlan(
                    [(rollbackFileA, "<mutated-a/>"), (rollbackFileB, "<mutated-b/>")],
                    (path, xml) =>
                    {
                        if (path == rollbackFileB) throw new IOException("Simulated mid-plan write error");
                        SsisAtomicFile.WriteUtf8Atomic(path, xml);
                    });
            }
            catch (IOException)
            {
                directRollbackThrew = true;
            }
            check(directRollbackThrew && File.ReadAllText(rollbackFileA) == "<orig-a/>" && File.ReadAllText(rollbackFileB) == "<orig-b/>",
                "ExecuteAtomicWritePlan rolls back already-written files on mid-plan write failure");

            // 4. Locked project (fresh session with no cached password) refuses saveProjectProperties fail-closed.
            var lockedSessionId = dispatcher.State.CreateOrGetSession();
            var lockedGet = (SsisStudioProjectPropertiesDto)await dispatcher.DispatchAsync(
                "ssisStudio.getProjectProperties",
                JsonSerializer.SerializeToElement(new SsisStudioGetProjectPropertiesArgs(lockedSessionId, dir, dtprojPath, projectKey), json),
                json,
                CancellationToken.None);
            check(lockedGet.Locked && lockedGet.RequiresPassword, "Locked project reports locked=true on getProjectProperties");

            var lockedSaveRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                        SolutionSessionId: lockedSessionId,
                        RootPath: dir,
                        ProjectPath: dtprojPath,
                        ProjectKey: projectKey,
                        Description: "Should fail"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                lockedSaveRejected = ex.Code == SsisCryptoErrorCodes.InvalidPassword;
            }
            check(lockedSaveRejected, "Locked project refuses saveProjectProperties fail-closed");

            // 5. Cascade back to DontSaveSensitive using unlocked session.
            var downgraded = (SsisStudioSaveProjectPropertiesResult)await dispatcher.DispatchAsync(
                "ssisStudio.saveProjectProperties",
                JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                    SolutionSessionId: sessionId,
                    RootPath: dir,
                    ProjectPath: dtprojPath,
                    ProjectKey: projectKey,
                    ProtectionLevel: "DontSaveSensitive",
                    CascadeProtectionLevel: true), json),
                json,
                CancellationToken.None);
            check(downgraded.Properties.ProtectionLevel == "DontSaveSensitive" && !downgraded.Properties.RequiresPassword
                && downgraded.ProtectionChanged,
                "Project cascaded back to DontSaveSensitive and reports ProtectionChanged=true");
            check(!SsisProjectInspector.HasEncryptedXml(SsisXml.LoadFile(dir, pkgPath)),
                "Member .dtsx decrypted/stripped after cascade to DontSaveSensitive");
            check(!dispatcher.State.TryGetProjectPassword(sessionId, projectKey, out _),
                "Session password scrubbed after cascading off password-encrypted protection level");

            // 6. Fail-closed atomicity: UserKey DPAPI encrypted member blocks cascade BEFORE touching .dtproj!
            var userKeyPkgXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
                  DTS:ObjectName="Package1"
                  DTS:ProtectionLevel="1">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:Variables>
                    <DTS:Variable DTS:ObjectName="SecretVar" DTS:Namespace="User" DTS:Sensitive="True">
                      <DTS:VariableValue DTS:DataType="8" DTS:Sensitive="1" DTS:Salt="AAAA" DTS:IV="BBBB">
                        <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>DPAPI</CipherValue></CipherData></EncryptedData>
                      </DTS:VariableValue>
                    </DTS:Variable>
                  </DTS:Variables>
                </DTS:Executable>
                """;
            File.WriteAllText(pkgPath, userKeyPkgXml, new UTF8Encoding(false));
            var dtprojBefore = File.ReadAllText(dtprojPath);
            var userKeyCascadeBlocked = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                        SolutionSessionId: sessionId,
                        RootPath: dir,
                        ProjectPath: dtprojPath,
                        ProjectKey: projectKey,
                        ProtectionLevel: "EncryptSensitiveWithPassword",
                        CascadeProtectionLevel: true,
                        Password: pass), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                userKeyCascadeBlocked = ex.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel;
            }
            check(userKeyCascadeBlocked, "Cascade fails closed when a member .dtsx contains DPAPI UserKey encrypted payload");
            check(File.ReadAllText(dtprojPath) == dtprojBefore,
                "Failed UserKey cascade leaves .dtproj byte-identical on disk (atomic two-phase prepare)");
        }
        finally
        {
            TryDeleteDir(dir);
        }
    }

    private static async Task CheckSearchCacheIsolationAndBoundsAsync(
        Action<bool, string> check,
        JsonSerializerOptions json)
    {
        var dir = CreateTempDir("props-bounds");
        try
        {
            var dtprojPath = Path.Combine(dir, "Bounds.dtproj");
            var pkgPath = Path.Combine(dir, "Pkg.dtsx");
            var project = new SsisProject { Name = "Bounds" };
            File.WriteAllText(dtprojPath, SsisProjectSerializer.Write(project), new UTF8Encoding(false));
            var pkg = new DtsxPackage { ObjectName = "Pkg", ProtectionLevel = SsisProtectionLevel.DontSaveSensitive };
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg), new UTF8Encoding(false));

            using var dispatcher = new SsisStudioDispatcher();
            var s1 = dispatcher.State.CreateOrGetSession();
            var s2 = dispatcher.State.CreateOrGetSession();
            var snap1 = new SsisSolutionSearchSnapshot("k1", [], [], 0, false, DateTimeOffset.UtcNow);
            var snap2 = new SsisSolutionSearchSnapshot("k2", [], [], 0, false, DateTimeOffset.UtcNow);
            dispatcher.State.SetSearchSnapshot(s1, snap1);
            dispatcher.State.SetSearchSnapshot(s2, snap2);

            // Read-only getProjectProperties / getPackageProperties MUST NOT bust search snapshots.
            await dispatcher.DispatchAsync(
                "ssisStudio.getProjectProperties",
                JsonSerializer.SerializeToElement(new SsisStudioGetProjectPropertiesArgs(s1, dir, dtprojPath, "p1"), json),
                json,
                CancellationToken.None);
            await dispatcher.DispatchAsync(
                "ssisStudio.getPackageProperties",
                JsonSerializer.SerializeToElement(new SsisStudioGetPackagePropertiesArgs(dir, pkgPath, s1, "p1"), json),
                json,
                CancellationToken.None);
            check(dispatcher.State.TryGetSearchSnapshot(s1, "k1", out _) && dispatcher.State.TryGetSearchSnapshot(s2, "k2", out _),
                "Read-only getProjectProperties and getPackageProperties preserve search cache snapshots");

            // Mutating savePackageProperties invalidates ONLY s1, preserving sibling solution s2!
            await dispatcher.DispatchAsync(
                "ssisStudio.savePackageProperties",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                    RootPath: dir,
                    PackagePath: pkgPath,
                    PackageProperties: new SsisStudioPackagePropertiesDto(
                        "Pkg", "Changed", 1033, 1, null, null, null, null, "", "DontSaveSensitive", false, false, -1, []),
                    SolutionSessionId: s1,
                    ProjectKey: "p1"), json),
                json,
                CancellationToken.None);
            check(!dispatcher.State.TryGetSearchSnapshot(s1, "k1", out _) && dispatcher.State.TryGetSearchSnapshot(s2, "k2", out _),
                "savePackageProperties invalidates only its own solutionSessionId search cache");

            // Path traversal rejection via SsisPathGuard.
            var traversalBlocked = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.getProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioGetProjectPropertiesArgs(s1, dir, Path.Combine(dir, "..", "escape.dtproj"), "p1"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                traversalBlocked = ex.Code == SsisErrorCodes.PathViolation;
            }
            check(traversalBlocked, "getProjectProperties rejects path traversal via SsisPathGuard");

            // Invalid XML attribute name rejection.
            var invalidAttrRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.savePackageProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                        RootPath: dir,
                        PackagePath: pkgPath,
                        PackageProperties: new SsisStudioPackagePropertiesDto(
                            "Pkg", null, 1033, 1, null, null, null, null, "", "DontSaveSensitive", false, false, -1, [],
                            new Dictionary<string, string> { ["123 bad attr"] = "x" })), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                invalidAttrRejected = ex.Code == "INVALID_PARAMS";
            }
            check(invalidAttrRejected, "savePackageProperties rejects invalid XML attribute names via VerifyNCName");

            // Clark-notation xmlns injection is silently ignored and never emitted as an attribute.
            await dispatcher.DispatchAsync(
                "ssisStudio.savePackageProperties",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                    RootPath: dir,
                    PackagePath: pkgPath,
                    PackageProperties: new SsisStudioPackagePropertiesDto(
                        "Pkg", null, 1033, 1, null, null, null, null, "", "DontSaveSensitive", false, false, -1, [],
                        new Dictionary<string, string> { ["{http://www.w3.org/2000/xmlns/}evil"] = "urn:evil" })), json),
                json,
                CancellationToken.None);
            check(!File.ReadAllText(pkgPath).Contains("urn:evil", StringComparison.Ordinal),
                "Clark-notation xmlns attribute injection is blocked");

            // Clark-notation DTS attribute hitting a reserved/known attribute is rejected fail-closed.
            var clarkDtsReservedRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.savePackageProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                        RootPath: dir,
                        PackagePath: pkgPath,
                        PackageProperties: new SsisStudioPackagePropertiesDto(
                            "Pkg", null, 1033, 1, null, null, null, null, "", "DontSaveSensitive", false, false, -1, [],
                            new Dictionary<string, string> { ["{www.microsoft.com/SqlServer/Dts}ObjectName"] = "Tampered" })), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                clarkDtsReservedRejected = ex.Code == "INVALID_PARAMS";
            }
            check(clarkDtsReservedRejected, "Clark-notation DTS key targeting reserved ObjectName is rejected");

            // Duplicate collision between DTS:MaxErrorCount and {www.microsoft.com/SqlServer/Dts}MaxErrorCount is rejected.
            var clarkDtsDupRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.savePackageProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                        RootPath: dir,
                        PackagePath: pkgPath,
                        PackageProperties: new SsisStudioPackagePropertiesDto(
                            "Pkg", null, 1033, 1, null, null, null, null, "", "DontSaveSensitive", false, false, -1, [],
                            new Dictionary<string, string>
                            {
                                ["DTS:MaxErrorCount"] = "2",
                                ["{www.microsoft.com/SqlServer/Dts}MaxErrorCount"] = "9"
                            })), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                clarkDtsDupRejected = ex.Code == "INVALID_PARAMS";
            }
            check(clarkDtsDupRejected, "Duplicate collision between DTS: and Clark-DTS attribute keys is rejected");

            // Out-of-bounds MaxConcurrentExecutables rejection.
            var boundsRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.savePackageProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackagePropertiesArgs(
                        RootPath: dir,
                        PackagePath: pkgPath,
                        PackageProperties: new SsisStudioPackagePropertiesDto(
                            "Pkg", null, 1033, 1, null, null, null, null, "", "DontSaveSensitive", false, false, -5, [])), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                boundsRejected = ex.Code == "INVALID_PARAMS";
            }
            check(boundsRejected, "savePackageProperties rejects out-of-range MaxConcurrentExecutables");

            // Sensitive custom property key rejection on saveProjectProperties.
            var sensitivePropRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                        SolutionSessionId: s1,
                        RootPath: dir,
                        ProjectPath: dtprojPath,
                        ProjectKey: "p1",
                        Properties: new Dictionary<string, string> { ["ApiPassword"] = "leak" }), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                sensitivePropRejected = ex.Code == "INVALID_PARAMS";
            }
            check(sensitivePropRejected, "saveProjectProperties rejects sensitive property keys");

            // Non-.dtproj extension rejection on getProjectProperties.
            var badExtRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.getProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioGetProjectPropertiesArgs(s1, dir, pkgPath, "p1"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                badExtRejected = ex.Code == "INVALID_PARAMS";
            }
            check(badExtRejected, "getProjectProperties rejects non-.dtproj file extensions");

            // Unknown ActiveConfiguration rejection.
            var projectWithCfg = new SsisProject { Name = "Bounds" };
            projectWithCfg.Configurations.Add(new SsisProjectConfiguration { Name = "Development" });
            File.WriteAllText(dtprojPath, SsisProjectSerializer.Write(projectWithCfg), new UTF8Encoding(false));
            var badConfigRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveProjectProperties",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveProjectPropertiesArgs(
                        SolutionSessionId: s1,
                        RootPath: dir,
                        ProjectPath: dtprojPath,
                        ProjectKey: "p1",
                        ActiveConfiguration: "NonExistentConfig"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex)
            {
                badConfigRejected = ex.Code == "INVALID_PARAMS";
            }
            check(badConfigRejected, "saveProjectProperties rejects non-existent ActiveConfiguration");
        }
        finally
        {
            TryDeleteDir(dir);
        }
    }

    private static string CreateTempDir(string prefix)
    {
        var path = Path.Combine(Path.GetTempPath(), $"varia-ssis-props-{prefix}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(path);
        return SsisPathGuard.CanonicalizeRoot(path);
    }

    private static void TryDeleteDir(string path)
    {
        try
        {
            if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
        }
        catch
        {
            // Best-effort cleanup
        }
    }
}
