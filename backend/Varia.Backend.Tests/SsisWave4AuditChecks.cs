using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Varia.Backend.Live;
using Varia.Backend.Ssis;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Blueprints;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Deployment;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Core.Packaging;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.Core.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline regression suite for Wave 4 (PR 4 — Core XML/ISPAC/Crypto, Backend Handlers, Per-Path Save Lock
/// &amp; SSISDB Live Perf): C-10, C-11, C-12, H-35, H-36, H-37, H-38, H-39, H-40, M-08, M-09, M-22, M-39, M-40.
/// </summary>
internal static class SsisWave4AuditChecks
{
    public const string Argument = "--ssis-wave4-audit-checks";
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        await CheckC10PerPathSaveLocksAsync(check, json);
        CheckC11IspacManifestVarEnumToTypeCode(check);
        await CheckC12Aes256AlgorithmRoundTripAsync(check, json);
        await CheckH35ServerStoragePasswordStrippingAsync(check, json);
        await CheckH36ProtectionLevelConsistencyAndRollbackAsync(check, json);
        await CheckH37ScriptInjectAndEncryptedHandlersAsync(check, json);
        await CheckH38EnvMatrixCrossNameAndCreateReferenceAsync(check);
        CheckH39ExpressionThreeValuedLogicNegationAndDateDiff(check);
        await CheckH40MetadataRefreshResolutionAsync(check);
        CheckM08ExecutionLiveSinglePassSql(check);
        CheckM09PerfAnalyzerDisambiguationAndLoopedSpans(check);
        await CheckM22SearchCacheKeyStandalonePasswordAndDiffDeployAsync(check, json);
        await CheckM39BracePasswordsBoundedReadsAndPluginSecurityAsync(check, json);
        CheckM40DataFlowWritePropertyWithRawElement(check);
    }

    private static string CreateTempDir(string prefix)
    {
        var dir = Path.Combine(Path.GetTempPath(), $"varia-wave4-{prefix}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static void TryDeleteDir(string dir)
    {
        try
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
        catch
        {
            // Best-effort temp cleanup.
        }
    }

    private static async Task CheckC10PerPathSaveLocksAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var state = new SsisStudioWorkspaceState();
        var root = CreateTempDir("c10");
        try
        {
            // 1. Multi-path opposite-order locking must never deadlock.
            var pathA = Path.Combine(root, "A.dtsx");
            var pathB = Path.Combine(root, "B.dtsx");
            var t1 = Task.Run(async () =>
            {
                for (var i = 0; i < 20; i++)
                {
                    using var lk = await state.AcquireFileLocksAsync([pathA, pathB], CancellationToken.None);
                    await Task.Delay(1);
                }
            });
            var t2 = Task.Run(async () =>
            {
                for (var i = 0; i < 20; i++)
                {
                    using var lk = await state.AcquireFileLocksAsync([pathB, pathA], CancellationToken.None);
                    await Task.Delay(1);
                }
            });
            var completed = await Task.WhenAll(t1, t2).WaitAsync(TimeSpan.FromSeconds(10)).ContinueWith(t => t.IsCompletedSuccessfully);
            check(completed, "C-10: sorted multi-path AcquireFileLocksAsync completes without deadlock under opposite lock order");

            // 2. Concurrent handler writes against the same .dtsx + .varia.json serialize cleanly with zero IOException.
            var dispatcher = new SsisStudioDispatcher(state);
            var createRes = (SsisStudioCreateProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.createProject",
                JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                    RootPath: root,
                    ProjectName: "LockProj",
                    DeploymentModel: "Project",
                    TargetServerVersion: "SQLServer2022",
                    ProtectionLevel: "DontSaveSensitive",
                    CleanGitMode: true), json),
                json,
                CancellationToken.None);

            var pkgRel = "LockProj/Package.dtsx";
            var tasks = new List<Task>();
            for (var i = 0; i < 8; i++)
            {
                var idx = i;
                tasks.Add(Task.Run(async () =>
                {
                    await dispatcher.DispatchAsync(
                        "ssisStudio.savePackageLayout",
                        JsonSerializer.SerializeToElement(new SsisStudioSavePackageLayoutArgs(
                            RootPath: root,
                            PackagePath: pkgRel,
                            Layout: new SsisStudioLayoutSidecarDto(
                                SchemaVersion: VariaLayoutSidecar.CurrentSchemaVersion,
                                PackageName: "Package",
                                SeededFromDesignTime: false,
                                ControlFlow: new SsisStudioCanvasLayoutDto(
                                    Nodes: new Dictionary<string, SsisStudioNodeGeometryDto>
                                    {
                                        [$"N{idx}"] = new(idx * 10, idx * 20, 120, 48, false),
                                    },
                                    Annotations: [],
                                    Viewport: new SsisStudioViewportDto(0, 0, 1.0)),
                                DataFlows: [],
                                EventHandlers: [])), json),
                        json,
                        CancellationToken.None);
                }));
                tasks.Add(Task.Run(async () =>
                {
                    await dispatcher.DispatchAsync(
                        "ssisStudio.savePackageVariables",
                        JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                            SolutionSessionId: createRes.SolutionSessionId,
                            RootPath: root,
                            PackagePath: pkgRel,
                            ProjectPath: createRes.ProjectPath,
                            ProjectKey: createRes.ProjectGuid,
                            Variables:
                            [
                                new SsisStudioVariableWriteDto(
                                    DtsId: null,
                                    ScopeId: "Package",
                                    Namespace: "User",
                                    Name: $"Var_{idx}",
                                    DataType: 8,
                                    Value: $"val-{idx}",
                                    Sensitive: false,
                                    ClearSecret: false,
                                    ReadOnly: false,
                                    RaiseChangedEvent: false,
                                    EvaluateAsExpression: false,
                                    Expression: null)
                            ]), json),
                        json,
                        CancellationToken.None);
                }));
            }

            var noExceptions = true;
            string? firstErr = null;
            try
            {
                await Task.WhenAll(tasks);
            }
            catch (Exception ex)
            {
                noExceptions = false;
                firstErr = $"{ex.GetType().Name}: {ex.Message}";
            }
            check(noExceptions, $"C-10: concurrent SavePackageLayout + SavePackageVariables on same package complete with zero IOException (err={firstErr})");

            var pkgAfter = DtsxSerializer.LoadFile(root, pkgRel);
            var sidecarAfter = VariaLayoutSerializer.LoadOrSeedFile(root, Path.Combine(root, pkgRel), pkgAfter, persistIfSeeded: false);
            check(pkgAfter.Variables.Count == 1 && sidecarAfter.ControlFlow.Nodes.Count == 1,
                "C-10: serialized concurrent writes leave valid parseable .dtsx and .varia.json on disk");

            // Regression check for SsisAtomicFile transient Windows File.Move contention retry & fast-fail guards.
            var normalTarget = Path.Combine(root, "retry-target.txt");
            var retryAttempts = 0;
            var sleepDelays = new List<int>();
            Varia.Ssis.Core.SsisAtomicFile.ReplaceFileCore(
                normalTarget + ".tmp",
                normalTarget,
                retryTransient: true,
                (_, _) =>
                {
                    retryAttempts++;
                    if (retryAttempts == 1) throw new UnauthorizedAccessException("AV scan handle lock");
                    if (retryAttempts == 2) throw new IOException("sharing", unchecked((int)0x80070020));
                    if (retryAttempts == 3) throw new IOException("lock", unchecked((int)0x80070021));
                },
                sleepDelays.Add);
            check(retryAttempts == 4 && sleepDelays.SequenceEqual([25, 50, 100]),
                "C-10: SsisAtomicFile retries transient UnauthorizedAccessException / sharing-violation File.Move with bounded backoff");

            var exhaustedAttempts = 0;
            var exhaustedSleepCount = 0;
            var exhaustedThrew = false;
            try
            {
                Varia.Ssis.Core.SsisAtomicFile.ReplaceFileCore(
                    normalTarget + ".tmp",
                    normalTarget,
                    retryTransient: true,
                    (_, _) =>
                    {
                        exhaustedAttempts++;
                        throw new UnauthorizedAccessException("persistent deny");
                    },
                    _ => exhaustedSleepCount++);
            }
            catch (UnauthorizedAccessException) { exhaustedThrew = true; }
            check(exhaustedThrew
                && exhaustedAttempts == Varia.Ssis.Core.SsisAtomicFile.MaxReplaceAttempts
                && exhaustedSleepCount == Varia.Ssis.Core.SsisAtomicFile.MaxReplaceAttempts - 1,
                "C-10: SsisAtomicFile bounds retries and rethrows permanent UnauthorizedAccessException");

            var readOnlyTarget = Path.Combine(root, "readonly-target.txt");
            File.WriteAllText(readOnlyTarget, "ro");
            File.SetAttributes(readOnlyTarget, FileAttributes.ReadOnly);
            try
            {
                var roAttempts = 0;
                var roSleeps = 0;
                var roThrew = false;
                try
                {
                    Varia.Ssis.Core.SsisAtomicFile.ReplaceFileCore(
                        readOnlyTarget + ".tmp",
                        readOnlyTarget,
                        retryTransient: true,
                        (_, _) =>
                        {
                            roAttempts++;
                            throw new UnauthorizedAccessException("read-only target");
                        },
                        _ => roSleeps++);
                }
                catch (UnauthorizedAccessException) { roThrew = true; }
                check(roThrew && roAttempts == 1 && roSleeps == 0,
                    "C-10: SsisAtomicFile does not retry UnauthorizedAccessException when destination has ReadOnly attribute");
            }
            finally
            {
                File.SetAttributes(readOnlyTarget, FileAttributes.Normal);
            }
        }
        finally
        {
            TryDeleteDir(root);
        }
    }

    private static void CheckC11IspacManifestVarEnumToTypeCode(Action<bool, string> check)
    {
        var root = CreateTempDir("c11");
        try
        {
            var projDir = Path.Combine(root, "TypeProj");
            Directory.CreateDirectory(projDir);
            var pkgDtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
            var project = new SsisProject
            {
                Name = "TypeProj",
                ProjectGuid = Guid.NewGuid().ToString("D").ToUpperInvariant(),
                DeploymentModel = SsisDeploymentModel.Project,
                TargetServerVersion = SsisTargetServerVersion.SqlServer2022,
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
            };
            project.Packages.Add(new SsisProjectPackageEntry { Name = "Pkg.dtsx", RelativePath = "Pkg.dtsx", DtsId = pkgDtsId, EntryPoint = true });
            var dtprojPath = Path.Combine(projDir, "TypeProj.dtproj");
            File.WriteAllText(dtprojPath, SsisProjectSerializer.Write(project), Utf8NoBom);
            File.WriteAllText(Path.Combine(projDir, "Project.params"), ProjectParamsSerializer.Write(new ProjectParamsDocument()), Utf8NoBom);

            var pkg = new DtsxPackage
            {
                ObjectName = "Pkg",
                DtsId = pkgDtsId,
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
                PackageFormatVersion = 8,
            };
            // VARENUM codes: 8=BSTR->18(String), 3=I4->9(Int32), 11=BOOL->3(Boolean), 7=DATE->16(DateTime),
            // 20=I8->11(Int64), 14=DECIMAL->15(Decimal), 5=R8->14(Double), 2=I2->7(Int16), 17=UI1->6(Byte).
            (string Name, int VarEnum, int ExpectedTypeCode)[] cases =
            [
                ("P_Str", 8, 18),
                ("P_Int32", 3, 9),
                ("P_Bool", 11, 3),
                ("P_Date", 7, 16),
                ("P_Int64", 20, 11),
                ("P_Dec", 14, 15),
                ("P_Dbl", 5, 14),
                ("P_Int16", 2, 7),
                ("P_Byte", 17, 6),
            ];
            foreach (var (name, varEnum, _) in cases)
            {
                pkg.PackageParameters.Add(new DtsxPackageParameter
                {
                    ObjectName = name,
                    DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
                    DataType = varEnum,
                    Value = "0",
                });
            }
            File.WriteAllText(Path.Combine(projDir, "Pkg.dtsx"), DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);

            var built = IspacBuilder.Build(new IspacBuildRequest(
                SolutionRoot: root,
                ProjectPath: dtprojPath));

            using var archive = ZipFile.OpenRead(built.IspacPath);
            var manifestEntry = archive.GetEntry("@Project.manifest");
            check(manifestEntry is not null, "C-11: built .ispac contains @Project.manifest");

            using var reader = new StreamReader(manifestEntry!.Open(), Encoding.UTF8);
            var manifestDoc = XDocument.Parse(reader.ReadToEnd());
            var actualByName = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (var paramEl in manifestDoc.Descendants(SsisNamespaces.Ssis + "Parameter"))
            {
                var pName = paramEl.Attribute(SsisNamespaces.Ssis + "Name")?.Value ?? string.Empty;
                var dtProp = paramEl.Descendants(SsisNamespaces.Ssis + "Property")
                    .FirstOrDefault(p => p.Attribute(SsisNamespaces.Ssis + "Name")?.Value == "DataType");
                if (dtProp is not null && int.TryParse(dtProp.Value.Trim(), out var code))
                    actualByName[pName] = code;
            }

            foreach (var (name, varEnum, expectedTypeCode) in cases)
            {
                check(actualByName.TryGetValue(name, out var got) && got == expectedTypeCode,
                    $"C-11: @Project.manifest maps package param '{name}' VARENUM {varEnum} -> System.TypeCode {expectedTypeCode} (got {got})");
            }
        }
        finally
        {
            TryDeleteDir(root);
        }
    }

    private static async Task CheckC12Aes256AlgorithmRoundTripAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var provider = new SsisPasswordCryptoProvider();
        var password = "Aes256-RoundTrip!Password#42";

        // 1. Project.params AES-256-CBC round-trip across ProjectParamsSerializer.Parse -> Write -> Decrypt
        var paramsDoc = new ProjectParamsDocument();
        paramsDoc.Parameters.Add(new SsisProjectParameter
        {
            Id = "{AAAA0001-0000-0000-0000-000000000001}",
            Name = "ApiSecret",
            DataType = 18,
            Sensitive = true,
            Value = "top-secret-aes256-value",
        });
        var rawParamsXml = ProjectParamsSerializer.Write(paramsDoc, stripSensitive: false);
        var encParamsXml = provider.EncryptProjectParamsXml(rawParamsXml, password.AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        const string aes256Uri = "http://www.w3.org/2001/04/xmlenc#aes256-cbc";
        check(encParamsXml.Contains(aes256Uri, StringComparison.Ordinal),
            "C-12: EncryptProjectParamsXml emits AES-256-CBC Algorithm URI attribute");

        var reparsedParams = ProjectParamsSerializer.Parse(encParamsXml);
        check(reparsedParams.Parameters[0].Algorithm == aes256Uri,
            "C-12: ProjectParamsSerializer.Parse preserves SSIS:Algorithm on sensitive parameter");
        var rewrittenParamsXml = ProjectParamsSerializer.Write(reparsedParams, stripSensitive: false);
        check(rewrittenParamsXml.Contains(aes256Uri, StringComparison.Ordinal),
            "C-12: ProjectParamsSerializer.Write preserves SSIS:Algorithm on round-trip");
        var decParamsXml = provider.DecryptProjectParamsXml(rewrittenParamsXml, password.AsSpan());
        var decParams = ProjectParamsSerializer.Parse(decParamsXml);
        check(decParams.Parameters[0].Value == "top-secret-aes256-value",
            "C-12: AES-256 encrypted Project.params decrypts cleanly after serializer round-trip");

        // 2. .dtsx package parameter + variable AES-256-CBC round-trip across DtsxSerializer.Parse -> Write -> Decrypt
        var pkg = new DtsxPackage
        {
            ObjectName = "AesPkg",
            DtsId = "{BBBB0001-0000-0000-0000-000000000001}",
            ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithPassword,
            PackageFormatVersion = 8,
        };
        pkg.PackageParameters.Add(new DtsxPackageParameter
        {
            ObjectName = "PkgToken",
            DtsId = "{BBBB0001-0000-0000-0000-000000000002}",
            DataType = 8,
            Sensitive = true,
            Value = "pkg-token-aes256",
        });
        pkg.Variables.Add(new DtsxVariable
        {
            ObjectName = "VarSecret",
            Namespace = "User",
            DtsId = "{BBBB0001-0000-0000-0000-000000000003}",
            DataType = 8,
            Sensitive = true,
            Value = "var-secret-aes256",
        });
        var rawPkgXml = DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit, stripSensitive: false);
        var encPkgXml = provider.EncryptPackageXml(rawPkgXml, password.AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        var reparsedPkg = DtsxSerializer.Parse(encPkgXml);
        check(reparsedPkg.PackageParameters[0].RawEncryptedElement is not null && reparsedPkg.Variables[0].RawEncryptedElement is not null,
            "C-12: DtsxSerializer.Parse preserves <EncryptedData> on AES-256 encrypted package parameters and variables");
        var rewrittenPkgXml = DtsxSerializer.Write(reparsedPkg, DtsxSaveMode.CleanGit, stripSensitive: false);
        var decPkgXml = provider.DecryptPackageXml(rewrittenPkgXml, password.AsSpan());
        var decPkg = DtsxSerializer.Parse(decPkgXml);
        check(decPkg.PackageParameters[0].Value == "pkg-token-aes256" && decPkg.Variables[0].Value == "var-secret-aes256",
            "C-12: AES-256 encrypted .dtsx package parameter and variable decrypt cleanly after serializer round-trip");

        // 2b. Attribute-form DTS:Salt / DTS:IV / DTS:Algorithm on .dtsx PackageParameter and Variable round-trips losslessly.
        var attrFormDtsx = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="AttrAesPkg" DTS:DTSID="{BBBB0002-0000-0000-0000-000000000001}" DTS:PackageFormatVersion="8" DTS:ProtectionLevel="2">
              <DTS:PackageParameters>
                <DTS:PackageParameter DTS:DataType="8" DTS:ObjectName="AttrParam" DTS:DTSID="{BBBB0002-0000-0000-0000-000000000002}" DTS:Sensitive="1">
                  <DTS:Property DTS:Name="ParameterValue" DTS:Sensitive="1" DTS:Salt="AAAA" DTS:IV="BBBB" DTS:Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc">CIPHERTEXT_PARAM</DTS:Property>
                </DTS:PackageParameter>
              </DTS:PackageParameters>
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="AttrVar" DTS:DTSID="{BBBB0002-0000-0000-0000-000000000003}" DTS:Sensitive="1">
                  <DTS:VariableValue DTS:DataType="8" DTS:Sensitive="1" DTS:Salt="CCCC" DTS:IV="DDDD" DTS:Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc">CIPHERTEXT_VAR</DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
            </DTS:Executable>
            """;
        var parsedAttrPkg = DtsxSerializer.Parse(attrFormDtsx);
        check(parsedAttrPkg.PackageParameters[0].Algorithm == aes256Uri && parsedAttrPkg.Variables[0].Algorithm == aes256Uri,
            "C-12: DtsxSerializer.Parse preserves attribute-form DTS:Algorithm on PackageParameter and Variable");
        var rewrittenAttrDtsx = DtsxSerializer.Write(parsedAttrPkg, DtsxSaveMode.CleanGit, stripSensitive: false);
        check(Regex.Matches(rewrittenAttrDtsx, Regex.Escape(aes256Uri)).Count == 2,
            "C-12: DtsxSerializer.Write preserves attribute-form DTS:Algorithm on both PackageParameter and Variable");

        // 2c. Non-sensitive DtsxVariable preserves UnknownValueAttributes on round-trip.
        var nonSensAttrDtsx = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="NonSensVarAttr" DTS:DTSID="{BBBB0003-0000-0000-0000-000000000001}" DTS:PackageFormatVersion="8" DTS:ProtectionLevel="0">
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="PlainVar" DTS:DTSID="{BBBB0003-0000-0000-0000-000000000002}">
                  <DTS:VariableValue DTS:DataType="8" DTS:CustomMeta="keep-me">hello</DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
            </DTS:Executable>
            """;
        var parsedNonSens = DtsxSerializer.Parse(nonSensAttrDtsx);
        var rewrittenNonSens = DtsxSerializer.Write(parsedNonSens, DtsxSaveMode.CleanGit);
        check(rewrittenNonSens.Contains("CustomMeta=\"keep-me\"", StringComparison.Ordinal),
            "C-12: DtsxSerializer.Write preserves UnknownValueAttributes on non-sensitive DtsxVariable");

        // 2d. BlueprintExporter clears Algorithm and UnknownValueAttributes on stripped sensitive variables.
        var bpPkg = DtsxSerializer.Parse("""
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="BpStripPkg" DTS:DTSID="{BBBB0004-0000-0000-0000-000000000001}" DTS:PackageFormatVersion="8" DTS:ProtectionLevel="2">
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\Seq" DTS:CreationName="STOCK:SEQUENCE" DTS:ExecutableType="STOCK:SEQUENCE" DTS:ObjectName="Seq" DTS:DTSID="{BBBB0004-0000-0000-0000-000000000002}">
                  <DTS:Variables>
                    <DTS:Variable DTS:Namespace="User" DTS:ObjectName="SecretVar" DTS:DTSID="{BBBB0004-0000-0000-0000-000000000003}" DTS:Sensitive="1">
                      <DTS:VariableValue DTS:DataType="8" DTS:Sensitive="1" DTS:Salt="AAAA" DTS:IV="BBBB" DTS:Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc" DTS:CustomEnc="meta">CIPHER</DTS:VariableValue>
                    </DTS:Variable>
                  </DTS:Variables>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """);
        var bpExported = BlueprintExporter.ExportControlFlow(
            bpPkg,
            ["{BBBB0004-0000-0000-0000-000000000002}"],
            new BlueprintExportOptions("StripCheck", "desc", "1.0.0"));
        check(!bpExported.FragmentXml.Contains("aes256-cbc", StringComparison.Ordinal)
            && !bpExported.FragmentXml.Contains("CustomEnc", StringComparison.Ordinal)
            && !bpExported.FragmentXml.Contains("CIPHER", StringComparison.Ordinal),
            "C-12: BlueprintExporter clears Algorithm, UnknownValueAttributes, and sensitive payload from exported blueprints");

        // 3. SavePackageVariablesHandler preserves Algorithm on an unchanged sensitive variable.
        var root = CreateTempDir("c12-handler");
        try
        {
            var pkgPath = Path.Combine(root, "AesPkg.dtsx");
            File.WriteAllText(pkgPath, encPkgXml, Utf8NoBom);
            var state = new SsisStudioWorkspaceState();
            var dispatcher = new SsisStudioDispatcher(state);
            var sessionId = state.CreateOrGetSession();
            var projPath = Path.Combine(root, "Dummy.dtproj");
            var dtproj = new SsisProject
            {
                Name = "Dummy",
                ProjectGuid = Guid.NewGuid().ToString("D").ToUpperInvariant(),
                DeploymentModel = SsisDeploymentModel.Project,
                ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithPassword,
            };
            dtproj.Packages.Add(new SsisProjectPackageEntry { Name = "AesPkg.dtsx", RelativePath = "AesPkg.dtsx", DtsId = pkg.DtsId });
            File.WriteAllText(projPath, provider.EncryptDtprojXml(SsisProjectSerializer.Write(dtproj), password.AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword), Utf8NoBom);
            File.WriteAllText(Path.Combine(root, "Project.params"), encParamsXml, Utf8NoBom);
            state.SetProjectPassword(sessionId, dtproj.ProjectGuid, password);

            await dispatcher.DispatchAsync(
                "ssisStudio.savePackageVariables",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackageVariablesArgs(
                    SolutionSessionId: sessionId,
                    RootPath: root,
                    PackagePath: "AesPkg.dtsx",
                    ProjectPath: "Dummy.dtproj",
                    ProjectKey: dtproj.ProjectGuid,
                    Variables:
                    [
                        new SsisStudioVariableWriteDto(pkg.Variables[0].DtsId, "Package", "User", "VarSecret", 8, null, true, false, false, false, false, null),
                        new SsisStudioVariableWriteDto(null, "Package", "User", "OtherVar", 8, "plain", false, false, false, false, false, null),
                    ]), json),
                json,
                CancellationToken.None);

            var diskXml = File.ReadAllText(pkgPath, Encoding.UTF8);
            var reDecPkg = DtsxSerializer.Parse(provider.DecryptPackageXml(diskXml, password.AsSpan()));
            check(reDecPkg.Variables.First(v => v.ObjectName == "VarSecret").Value == "var-secret-aes256",
                "C-12: SavePackageVariablesHandler preserves AES-256 encrypted sensitive variable cleanly");
        }
        finally
        {
            TryDeleteDir(root);
        }
    }

    private static async Task CheckH35ServerStoragePasswordStrippingAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // 1. Direct DtsxSerializer.Write default stripSensitive strips secrets for ServerStorage.
        var pkg = new DtsxPackage
        {
            ObjectName = "ServerPkg",
            DtsId = "{CCCC0001-0000-0000-0000-000000000001}",
            ProtectionLevel = SsisProtectionLevel.ServerStorage,
            PackageFormatVersion = 8,
        };
        pkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{CCCC0001-0000-0000-0000-000000000002}",
            RefId = "Package.ConnectionManagers[SqlDb]",
            ObjectName = "SqlDb",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=sql01;Initial Catalog=Sales;User ID=etl;Password=LeakedPassword123;",
        });
        var written = DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit);
        check(!written.Contains("LeakedPassword123", StringComparison.Ordinal),
            "H-35: DtsxSerializer.Write strips plaintext connection password by default on ServerStorage packages");

        // 2. SaveConnectionHandler on a standalone ServerStorage package never writes plaintext password to disk.
        var root = CreateTempDir("h35");
        try
        {
            var pkgPath = Path.Combine(root, "ServerPkg.dtsx");
            File.WriteAllText(pkgPath, written, Utf8NoBom);
            var state = new SsisStudioWorkspaceState();
            var dispatcher = new SsisStudioDispatcher(state);
            var sessionId = state.CreateOrGetSession();
            var ownerId = SsisConnectionSecretHelper.SecretSlotOwnerId("package", "{CCCC0001-0000-0000-0000-000000000002}", "ServerPkg.dtsx");
            state.SetSecret(sessionId, "standalone", "connectionPassword", ownerId, "Password", "SuperSecretServerPass!");

            await dispatcher.DispatchAsync(
                "ssisStudio.saveConnection",
                JsonSerializer.SerializeToElement(new SsisStudioSaveConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: root,
                    ProjectPath: "ServerPkg.dtsx",
                    ProjectKey: "standalone",
                    Scope: "package",
                    Name: "SqlDb",
                    CreationName: "OLEDB",
                    ConnectionString: "Data Source=sql02;Initial Catalog=Sales;User ID=etl;",
                    Description: "ServerStorage conn",
                    DelayValidation: false,
                    RetainSameConnection: false,
                    PropertyExpressions: [],
                    OriginalDtsId: "{CCCC0001-0000-0000-0000-000000000002}",
                    SecretSlotOwnerId: ownerId,
                    IsStandalone: true), json),
                json,
                CancellationToken.None);

            var diskText = File.ReadAllText(pkgPath, Encoding.UTF8);
            check(!diskText.Contains("SuperSecretServerPass!", StringComparison.Ordinal) && diskText.Contains("sql02", StringComparison.Ordinal),
                "H-35: SaveConnectionHandler updates ServerStorage package without leaking staged plaintext password to disk");

            // 3. IspacBuilder strips sensitive values across Project.params, .conmgr, and .dtsx when building ServerStorage .ispac.
            var projDir = Path.Combine(root, "ServerStorageProj");
            Directory.CreateDirectory(projDir);
            var pkgId = "{CCCC0002-0000-0000-0000-000000000001}";
            var cmId = "{CCCC0002-0000-0000-0000-000000000002}";
            var ssProj = new SsisProject
            {
                Name = "ServerStorageProj",
                ProjectGuid = Guid.NewGuid().ToString("D").ToUpperInvariant(),
                DeploymentModel = SsisDeploymentModel.Project,
                TargetServerVersion = SsisTargetServerVersion.SqlServer2022,
                ProtectionLevel = SsisProtectionLevel.ServerStorage,
            };
            ssProj.Packages.Add(new SsisProjectPackageEntry { Name = "Pkg.dtsx", RelativePath = "Pkg.dtsx", DtsId = pkgId, EntryPoint = true });
            ssProj.ConnectionManagers.Add(new SsisProjectConnectionEntry { Name = "Db.conmgr", RelativePath = "Db.conmgr", DtsId = cmId });
            var dtprojPath = Path.Combine(projDir, "ServerStorageProj.dtproj");
            File.WriteAllText(dtprojPath, SsisProjectSerializer.Write(ssProj), Utf8NoBom);

            var ppDoc = new ProjectParamsDocument();
            ppDoc.Parameters.Add(new SsisProjectParameter { Id = "{CCCC0002-0000-0000-0000-000000000003}", Name = "ApiKey", DataType = 18, Sensitive = true, Value = "PlainParamSecret!" });
            File.WriteAllText(Path.Combine(projDir, "Project.params"), ProjectParamsSerializer.Write(ppDoc, stripSensitive: false), Utf8NoBom);

            var cmDoc = new ConnectionManagerDocument { DtsId = cmId, RefId = "Project.ConnectionManagers[Db]", ObjectName = "Db", CreationName = "OLEDB", ConnectionString = "Data Source=sql01;User ID=sa;Password=PlainConmgrSecret!;" };
            File.WriteAllText(Path.Combine(projDir, "Db.conmgr"), ConnectionManagerSerializer.Write(cmDoc, stripSensitive: false), Utf8NoBom);

            var ssPkg = new DtsxPackage { ObjectName = "Pkg", DtsId = pkgId, ProtectionLevel = SsisProtectionLevel.ServerStorage, PackageFormatVersion = 8 };
            ssPkg.ConnectionManagers.Add(new ConnectionManagerDocument { DtsId = "{CCCC0002-0000-0000-0000-000000000004}", RefId = "Package.ConnectionManagers[Local]", ObjectName = "Local", CreationName = "OLEDB", ConnectionString = "Data Source=sql02;User ID=sa;Password=PlainPkgConnSecret!;" });
            ssPkg.Variables.Add(new DtsxVariable { ObjectName = "SecretVar", Namespace = "User", DtsId = "{CCCC0002-0000-0000-0000-000000000005}", DataType = 8, Sensitive = true, Value = "PlainVarSecret!" });
            File.WriteAllText(Path.Combine(projDir, "Pkg.dtsx"), DtsxSerializer.Write(ssPkg, DtsxSaveMode.CleanGit, stripSensitive: false), Utf8NoBom);

            var built = IspacBuilder.Build(new IspacBuildRequest(root, dtprojPath, ProtectionLevelOverride: SsisProtectionLevel.ServerStorage));
            using (var zip = ZipFile.OpenRead(built.IspacPath))
            {
                var allEntriesText = new StringBuilder();
                foreach (var entry in zip.Entries)
                {
                    using var sr = new StreamReader(entry.Open(), Encoding.UTF8);
                    allEntriesText.AppendLine(sr.ReadToEnd());
                }
                var combined = allEntriesText.ToString();
                check(!combined.Contains("PlainParamSecret!", StringComparison.Ordinal)
                    && !combined.Contains("PlainConmgrSecret!", StringComparison.Ordinal)
                    && !combined.Contains("PlainPkgConnSecret!", StringComparison.Ordinal)
                    && !combined.Contains("PlainVarSecret!", StringComparison.Ordinal),
                    "H-35: IspacBuilder strips plaintext secrets across Project.params, .conmgr, and .dtsx on ServerStorage builds");
            }

            // 4. IspacExtractor strips sensitive values when extracting ServerStorage/DontSaveSensitive .ispac with CleanGitMode=false.
            var tamperedIspac = Path.Combine(root, "tampered-serverstorage.ispac");
            using (var zip = ZipFile.Open(tamperedIspac, ZipArchiveMode.Create))
            {
                void WriteEntry(string name, string content)
                {
                    var e = zip.CreateEntry(name);
                    using var sw = new StreamWriter(e.Open(), Utf8NoBom);
                    sw.Write(content);
                }
                WriteEntry("[Content_Types].xml", "<?xml version=\"1.0\" encoding=\"utf-8\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"dtsx\" ContentType=\"text/xml\" /><Default Extension=\"conmgr\" ContentType=\"text/xml\" /><Default Extension=\"params\" ContentType=\"text/xml\" /><Default Extension=\"manifest\" ContentType=\"text/xml\" /></Types>");
                WriteEntry("@Project.manifest", "<?xml version=\"1.0\"?><SSIS:Project xmlns:SSIS=\"www.microsoft.com/SqlServer/SSIS\" SSIS:ProtectionLevel=\"ServerStorage\"><SSIS:Properties><SSIS:Property SSIS:Name=\"Name\">ExtractProj</SSIS:Property><SSIS:Property SSIS:Name=\"ProtectionLevel\">ServerStorage</SSIS:Property></SSIS:Properties><SSIS:Packages><SSIS:Package SSIS:Name=\"Pkg.dtsx\" SSIS:EntryPoint=\"1\" /></SSIS:Packages><SSIS:ConnectionManagers><SSIS:ConnectionManager SSIS:Name=\"Db.conmgr\" /></SSIS:ConnectionManagers></SSIS:Project>");
                WriteEntry("Project.params", ProjectParamsSerializer.Write(ppDoc, stripSensitive: false));
                WriteEntry("Db.conmgr", ConnectionManagerSerializer.Write(cmDoc, stripSensitive: false));
                WriteEntry("Pkg.dtsx", DtsxSerializer.Write(ssPkg, DtsxSaveMode.CleanGit, stripSensitive: false));
            }
            var extractDest = Path.Combine(root, "extracted");
            Directory.CreateDirectory(extractDest);
            var extracted = IspacExtractor.ImportToWorkspace(new IspacImportRequest(
                IspacPath: tamperedIspac,
                DestinationRoot: extractDest,
                ProjectNameOverride: "ExtractProj",
                CleanGitMode: false,
                ExtractScripts: false));
            var extractedDir = Path.GetDirectoryName(extracted.ProjectFilePath)!;
            var extParams = File.ReadAllText(Path.Combine(extractedDir, "Project.params"), Encoding.UTF8);
            var extConmgr = File.ReadAllText(Path.Combine(extractedDir, "Db.conmgr"), Encoding.UTF8);
            var extPkg = File.ReadAllText(Path.Combine(extractedDir, "Pkg.dtsx"), Encoding.UTF8);
            check(!extParams.Contains("PlainParamSecret!", StringComparison.Ordinal)
                && !extConmgr.Contains("PlainConmgrSecret!", StringComparison.Ordinal)
                && !extPkg.Contains("PlainPkgConnSecret!", StringComparison.Ordinal)
                && !extPkg.Contains("PlainVarSecret!", StringComparison.Ordinal),
                "H-35: IspacExtractor with CleanGitMode=false strips plaintext secrets on non-encrypted ServerStorage/DontSaveSensitive archives");
        }
        finally
        {
            TryDeleteDir(root);
        }
    }

    private static async Task CheckH36ProtectionLevelConsistencyAndRollbackAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var root = CreateTempDir("h36");
        try
        {
            var provider = new SsisPasswordCryptoProvider();
            var state = new SsisStudioWorkspaceState();
            var dispatcher = new SsisStudioDispatcher(state);

            // Part 1: EncryptDtprojXml updates existing <SSIS:Property SSIS:Name="ProtectionLevel"> (no stale level).
            var rawProj = new SsisProject
            {
                Name = "ProtProj",
                ProjectGuid = Guid.NewGuid().ToString("D").ToUpperInvariant(),
                DeploymentModel = SsisDeploymentModel.Project,
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
            };
            var rawDtprojXml = SsisProjectSerializer.Write(rawProj);
            var encSens = provider.EncryptDtprojXml(rawDtprojXml, "Pass#123".AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword);
            var parsedEncSens = SsisProjectSerializer.Parse(encSens, "ProtProj");
            check(parsedEncSens.ProtectionLevel == SsisProtectionLevel.EncryptSensitiveWithPassword,
                "H-36(1): EncryptDtprojXml(EncryptSensitiveWithPassword) updates <SSIS:Property SSIS:Name='ProtectionLevel'>");

            var encAll = provider.EncryptDtprojXml(rawDtprojXml, "Pass#123".AsSpan(), SsisProtectionLevel.EncryptAllWithPassword);
            var parsedEncAll = SsisProjectSerializer.Parse(encAll, "ProtProj");
            var decryptedEncAll = provider.DecryptDtprojXml(encAll, "Pass#123".AsSpan());
            var parsedDecryptedEncAll = SsisProjectSerializer.Parse(decryptedEncAll, "ProtProj");
            check(parsedEncAll.ProtectionLevel == SsisProtectionLevel.EncryptAllWithPassword
                && parsedDecryptedEncAll.ProtectionLevel == SsisProtectionLevel.EncryptAllWithPassword,
                "H-36(1): EncryptDtprojXml(EncryptAllWithPassword) updates both outer and decrypted inner <SSIS:Property SSIS:Name='ProtectionLevel'>");

            // Part 2: Package-Deployment + EncryptSensitiveWithPassword zero-secret create & unlock succeeds cleanly.
            var pkgModelRes = (SsisStudioCreateProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.createProject",
                JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                    RootPath: root,
                    ProjectName: "PkgModelEnc",
                    DeploymentModel: "Package",
                    TargetServerVersion: "SQLServer2022",
                    ProtectionLevel: "EncryptSensitiveWithPassword",
                    Password: "PkgModelPassword!1",
                    CleanGitMode: true), json),
                json,
                CancellationToken.None);

            check(pkgModelRes.Project.ProtectionLevel == "EncryptSensitiveWithPassword" && !pkgModelRes.Project.Locked,
                "H-36(2): CreateProject succeeds for Package-Deployment EncryptSensitiveWithPassword with zero secrets");

            var unlockRes = (SsisStudioProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.unlockProject",
                JsonSerializer.SerializeToElement(new SsisStudioUnlockProjectArgs(
                    SolutionSessionId: pkgModelRes.SolutionSessionId,
                    RootPath: root,
                    ProjectPath: pkgModelRes.ProjectPath,
                    ProjectKey: pkgModelRes.ProjectGuid,
                    Password: "PkgModelPassword!1"), json),
                json,
                CancellationToken.None);
            check(!unlockRes.Locked && unlockRes.ProtectionLevel == "EncryptSensitiveWithPassword",
                "H-36(2): UnlockProject succeeds for zero-secret Package-Deployment EncryptSensitiveWithPassword project");

            // Part 2 rollback: forced failure during CreateProject cleans up created directory (no orphaned files).
            var failState = new SsisStudioWorkspaceState(new FailingCryptoProvider());
            var failDispatcher = new SsisStudioDispatcher(failState);
            var threw = false;
            try
            {
                await failDispatcher.DispatchAsync(
                    "ssisStudio.createProject",
                    JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                        RootPath: root,
                        ProjectName: "OrphanCheckProj",
                        DeploymentModel: "Project",
                        TargetServerVersion: "SQLServer2022",
                        ProtectionLevel: "EncryptAllWithPassword",
                        Password: "Boom!Password",
                        CleanGitMode: true), json),
                    json,
                    CancellationToken.None);
            }
            catch
            {
                threw = true;
            }
            check(threw && !Directory.Exists(Path.Combine(root, "OrphanCheckProj")),
                "H-36(2): CreateProject rolls back and removes newly created project directory on failure");

            // Part 2 rollback into a PRE-EXISTING empty project directory must still remove created files!
            var preExistingEmptyDir = Path.Combine(root, "PreExistingEmptyProj");
            Directory.CreateDirectory(preExistingEmptyDir);
            var threwExisting = false;
            try
            {
                await failDispatcher.DispatchAsync(
                    "ssisStudio.createProject",
                    JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                        RootPath: root,
                        ProjectName: "PreExistingEmptyProj",
                        DeploymentModel: "Project",
                        TargetServerVersion: "SQLServer2022",
                        ProtectionLevel: "EncryptAllWithPassword",
                        Password: "Boom!Password",
                        CleanGitMode: true), json),
                    json,
                    CancellationToken.None);
            }
            catch
            {
                threwExisting = true;
            }
            check(threwExisting && Directory.Exists(preExistingEmptyDir) && !Directory.EnumerateFileSystemEntries(preExistingEmptyDir).Any(),
                "H-36(2): CreateProject rolls back all created files when projectDir already existed as an empty directory");

            // Part 3: SaveProjectParamsHandler protection level change propagates to .dtproj, Project.params, .dtsx, AND .conmgr.
            var projRes = (SsisStudioCreateProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.createProject",
                JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                    RootPath: root,
                    ProjectName: "SyncProtProj",
                    DeploymentModel: "Project",
                    TargetServerVersion: "SQLServer2022",
                    ProtectionLevel: "DontSaveSensitive",
                    CleanGitMode: true), json),
                json,
                CancellationToken.None);

            // Add a project connection manager (.conmgr).
            await dispatcher.DispatchAsync(
                "ssisStudio.saveConnection",
                JsonSerializer.SerializeToElement(new SsisStudioSaveConnectionArgs(
                    SolutionSessionId: projRes.SolutionSessionId,
                    RootPath: root,
                    ProjectPath: projRes.ProjectPath,
                    ProjectKey: projRes.ProjectGuid,
                    Scope: "project",
                    Name: "MainDb",
                    CreationName: "OLEDB",
                    ConnectionString: "Data Source=sql01;Initial Catalog=App;User ID=etl;",
                    Description: null,
                    DelayValidation: false,
                    RetainSameConnection: false,
                    PropertyExpressions: []), json),
                json,
                CancellationToken.None);

            // Set project password and upgrade protection level to EncryptAllWithPassword.
            state.SetProjectPassword(projRes.SolutionSessionId, projRes.ProjectGuid, "UpgradePass!99");
            await dispatcher.DispatchAsync(
                "ssisStudio.saveProjectParams",
                JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                    SolutionSessionId: projRes.SolutionSessionId,
                    RootPath: root,
                    ProjectPath: projRes.ProjectPath,
                    ProjectKey: projRes.ProjectGuid,
                    ProtectionLevel: "EncryptAllWithPassword",
                    Parameters:
                    [
                        new SsisStudioProjectParamWriteDto(null, "EnvName", null, 18, false, false, "Prod", false, "Env")
                    ]), json),
                json,
                CancellationToken.None);

            var syncDir = Path.Combine(root, "SyncProtProj");
            var dtprojAfter = File.ReadAllText(projRes.ProjectPath, Encoding.UTF8);
            var paramsAfter = File.ReadAllText(Path.Combine(syncDir, "Project.params"), Encoding.UTF8);
            var pkgAfter = File.ReadAllText(Path.Combine(syncDir, "Package.dtsx"), Encoding.UTF8);
            var conmgrAfter = File.ReadAllText(Path.Combine(syncDir, "MainDb.conmgr"), Encoding.UTF8);

            check(SsisProjectInspector.HasEncryptedXml(XDocument.Parse(dtprojAfter))
                && SsisProjectInspector.HasEncryptedXml(XDocument.Parse(paramsAfter))
                && SsisProjectInspector.HasEncryptedXml(XDocument.Parse(pkgAfter))
                && SsisProjectInspector.HasEncryptedXml(XDocument.Parse(conmgrAfter)),
                "H-36(3): SaveProjectParamsHandler propagates EncryptAllWithPassword to .dtproj, Project.params, .dtsx, and .conmgr");

            var decPkg = DtsxSerializer.Parse(provider.DecryptPackageXml(pkgAfter, "UpgradePass!99".AsSpan()));
            var decConmgr = ConnectionManagerSerializer.Parse(provider.DecryptConnectionManagerXml(conmgrAfter, "UpgradePass!99".AsSpan()));
            check(decPkg.ProtectionLevel == SsisProtectionLevel.EncryptAllWithPassword && decConmgr.ObjectName == "MainDb",
                "H-36(3): decrypted .dtsx package ProtectionLevel and .conmgr match upgraded project");

            // Downgrade back to DontSaveSensitive and confirm all 4 files decrypt cleanly on disk.
            await dispatcher.DispatchAsync(
                "ssisStudio.saveProjectParams",
                JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                    SolutionSessionId: projRes.SolutionSessionId,
                    RootPath: root,
                    ProjectPath: projRes.ProjectPath,
                    ProjectKey: projRes.ProjectGuid,
                    ProtectionLevel: "DontSaveSensitive",
                    Parameters:
                    [
                        new SsisStudioProjectParamWriteDto(null, "EnvName", null, 18, false, false, "Prod", false, "Env")
                    ]), json),
                json,
                CancellationToken.None);

            var pkgDowngraded = DtsxSerializer.LoadFile(root, Path.Combine(syncDir, "Package.dtsx"));
            var conmgrDowngraded = File.ReadAllText(Path.Combine(syncDir, "MainDb.conmgr"), Encoding.UTF8);
            check(pkgDowngraded.ProtectionLevel == SsisProtectionLevel.DontSaveSensitive
                && !SsisProjectInspector.HasEncryptedXml(XDocument.Parse(conmgrDowngraded)),
                "H-36(3): downgrading back to DontSaveSensitive decrypts .dtsx and .conmgr consistently");

            // Part 3 rollback: a mid-migration write failure on Package.dtsx restores Project.params to original bytes.
            if (OperatingSystem.IsWindows())
            {
                var origParamsBytes = File.ReadAllBytes(Path.Combine(syncDir, "Project.params"));
                var origDtprojBytes = File.ReadAllBytes(projRes.ProjectPath);
                var migrationFailed = false;
                using (new FileStream(Path.Combine(syncDir, "Package.dtsx"), FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                {
                    try
                    {
                        await dispatcher.DispatchAsync(
                            "ssisStudio.saveProjectParams",
                            JsonSerializer.SerializeToElement(new SsisStudioSaveProjectParamsArgs(
                                SolutionSessionId: projRes.SolutionSessionId,
                                RootPath: root,
                                ProjectPath: projRes.ProjectPath,
                                ProjectKey: projRes.ProjectGuid,
                                ProtectionLevel: "EncryptAllWithPassword",
                                Parameters:
                                [
                                    new SsisStudioProjectParamWriteDto(null, "EnvName", null, 18, false, false, "RolledBack", false, "Env")
                                ]), json),
                            json,
                            CancellationToken.None);
                    }
                    catch (IOException)
                    {
                        migrationFailed = true;
                    }
                    catch (UnauthorizedAccessException)
                    {
                        migrationFailed = true;
                    }
                }
                check(migrationFailed
                    && File.ReadAllBytes(Path.Combine(syncDir, "Project.params")).SequenceEqual(origParamsBytes)
                    && File.ReadAllBytes(projRes.ProjectPath).SequenceEqual(origDtprojBytes),
                    "H-36(3): SaveProjectParamsHandler rolls back already-written Project.params on mid-migration write failure");
            }
        }
        finally
        {
            TryDeleteDir(root);
        }
    }

    private sealed class FailingCryptoProvider : ISsisPasswordCrypto
    {
        public bool IsImplemented => true;
        public string DecryptSensitiveValue(string encryptedValue, ReadOnlySpan<char> password, string? saltBase64 = null, string? ivBase64 = null) => throw new InvalidOperationException("forced failure");
        public SsisEncryptedValue EncryptSensitiveValue(ReadOnlySpan<char> plaintext, ReadOnlySpan<char> password, SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc) => throw new InvalidOperationException("forced failure");
        public string DecryptPackageXml(string encryptedPackageXml, ReadOnlySpan<char> password) => throw new InvalidOperationException("forced failure");
        public string EncryptPackageXml(string packageXml, ReadOnlySpan<char> password, SsisProtectionLevel protectionLevel, SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc) => throw new InvalidOperationException("forced failure");
    }

    private static async Task CheckH37ScriptInjectAndEncryptedHandlersAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var root = CreateTempDir("h37");
        try
        {
            // Part 1: InjectCompiledScript preserves non-.cs/.vb items (.csproj, .resx, .settings).
            var taskId = "{DDDD0001-0000-0000-0000-000000000001}";
            var scriptModel = new ScriptTaskProject
            {
                ProjectName = "ST_preserve_items",
                Language = "CSharp",
                EntryPoint = "Main",
                ReadOnlyVariables = { "User::Input" },
                ProjectItems =
                {
                    new SsisScriptSourceItem("ScriptMain.cs", "public class ScriptMain {}", "UTF8"),
                    new SsisScriptSourceItem("ST_preserve_items.csproj", "<Project ToolsVersion=\"15.0\" />", "UTF8"),
                    new SsisScriptSourceItem("Properties/Resources.resx", "<root />", "UTF8"),
                    new SsisScriptSourceItem("Properties/Settings.settings", "<SettingsFile />", "UTF8"),
                },
            };
            var pkg = new DtsxPackage
            {
                ObjectName = "ScriptEncPkg",
                DtsId = "{DDDD0001-0000-0000-0000-000000000000}",
                ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithPassword,
                PackageFormatVersion = 8,
            };
            pkg.Variables.Add(new DtsxVariable
            {
                ObjectName = "SecretKey",
                Namespace = "User",
                DtsId = "{DDDD0001-0000-0000-0000-000000000002}",
                DataType = 8,
                Sensitive = true,
                Value = "enc-script-secret",
            });
            var scriptTask = new DtsxExecutable
            {
                DtsId = taskId,
                RefId = "Package\\Format Script",
                ObjectName = "Format Script",
                CreationName = "Microsoft.ScriptTask",
                ExecutableType = "Microsoft.ScriptTask",
            };
            ScriptTaskProjectCodec.Write(scriptTask, scriptModel);
            pkg.Executables.Add(scriptTask);

            ExternalizedScriptStore.InjectCompiledScript(
                pkg,
                taskId,
                [new SsisScriptSourceItem("ScriptMain.cs", "public class ScriptMain { /* updated */ }", "UTF8")],
                compiledAssemblyBytes: [0x4D, 0x5A, 0x90, 0x00],
                assemblyName: "ST_preserve_items.dll");

            var afterInject = ScriptTaskProjectCodec.Read(scriptTask);
            var itemNames = afterInject.ProjectItems
                .Select(i => i.RelativePath.Replace('\\', '/'))
                .ToHashSet(StringComparer.OrdinalIgnoreCase);
            check(itemNames.Contains("ScriptMain.cs")
                && itemNames.Contains("ST_preserve_items.csproj")
                && itemNames.Contains("Properties/Resources.resx")
                && itemNames.Contains("Properties/Settings.settings")
                && afterInject.BinaryItems.Count == 1,
                "H-37(1): InjectCompiledScript preserves .csproj, .resx, and .settings <ProjectItem>s while updating .cs and injecting binary");

            // Part 2: ScriptProjectHandlers work on encrypted packages when session is unlocked.
            var provider = new SsisPasswordCryptoProvider();
            var password = "ScriptPkgPass!77";
            var pkgRel = "ScriptEncPkg.dtsx";
            var encXml = provider.EncryptPackageXml(DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit, stripSensitive: false), password.AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword);
            File.WriteAllText(Path.Combine(root, pkgRel), encXml, Utf8NoBom);

            var state = new SsisStudioWorkspaceState();
            var dispatcher = new SsisStudioDispatcher(state);
            var sessionId = state.CreateOrGetSession();
            const string projKey = "enc-script-proj";
            state.SetProjectPassword(sessionId, projKey, password);

            var inspectRes = (SsisStudioScriptsInspectResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.inspect",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsInspectArgs(root, pkgRel, sessionId, projKey), json),
                json,
                CancellationToken.None);
            check(inspectRes.Scripts.Count == 1 && inspectRes.Scripts[0].VstaProjectName == "ST_preserve_items",
                "H-37(2): InspectPackageScriptsHandler decrypts and inspects password-encrypted package");

            var extractRes = (SsisStudioScriptsExtractResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.extract",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsExtractArgs(
                    RootPath: root,
                    PackagePath: pkgRel,
                    TargetId: taskId,
                    StripSourceBinaries: true,
                    WriteUpdatedPackage: true,
                    SolutionSessionId: sessionId,
                    ProjectKey: projKey), json),
                json,
                CancellationToken.None);
            check(extractRes.StrippedSourceBinary, "H-37(2): ExtractScriptHandler extracts and re-encrypts password-encrypted package");

            var diskAfterExtract = File.ReadAllText(Path.Combine(root, pkgRel), Encoding.UTF8);
            check(!diskAfterExtract.Contains("enc-script-secret", StringComparison.Ordinal),
                "H-37(2): rewritten encrypted package never leaks plaintext secret on disk");
            var decAfterExtract = DtsxSerializer.Parse(provider.DecryptPackageXml(diskAfterExtract, password.AsSpan()));
            check(decAfterExtract.Variables.First(v => v.ObjectName == "SecretKey").Value == "enc-script-secret",
                "H-37(2): rewritten encrypted package decrypts cleanly and preserves sensitive variables");
        }
        finally
        {
            TryDeleteDir(root);
        }
    }

    private static async Task CheckH38EnvMatrixCrossNameAndCreateReferenceAsync(Action<bool, string> check)
    {
        // 1. Project parameters (object_type == 20) merge even when local .dtproj name != SSISDB catalog project name.
        var comparison = SsisEnvMatrixComparer.Compare(
            projectFolderName: "ProdFolder",
            localParameters:
            [
                new SsisEnvLocalParam(20, "LocalProjectName", "TargetServer", "String", true, false, true, true, "sql-dev", "desc"),
            ],
            remoteParameters:
            [
                new SsisEnvRemoteParam(20, "DeployedCatalogName", "TargetServer", "String", false, true, "sql-dev", "sql-prod", "R", true, "TargetServer"),
            ],
            references: [new SsisEnvReference(1, "R", string.Empty, "ProdEnv", "V")],
            selectedEnvironments: [new SsisEnvSelection("ProdFolder", "ProdEnv", true)],
            environmentVariables: [new SsisEnvVariable("ProdFolder", "ProdEnv", "TargetServer", "String", false, "sql-prod", string.Empty)]);

        check(comparison.Rows.Count == 1
            && comparison.Rows[0].HasLocalDefinition
            && comparison.Rows[0].HasRemoteDefinition
            && comparison.Rows[0].Cells[0].Status == SsisEnvCellStatus.OverrideActive,
            "H-38(1): SsisEnvMatrixComparer merges object_type=20 project parameters when local .dtproj name != catalog project name");

        // 1b. Sorting keeps all object_type=20 project params in one alphabetical group by ParameterName regardless of ObjectName.
        var sortComp = SsisEnvMatrixComparer.Compare(
            projectFolderName: "ProdFolder",
            localParameters:
            [
                new SsisEnvLocalParam(20, "ZZZ_Local", "AlphaParam", "String", true, false, false, true, "1", string.Empty),
            ],
            remoteParameters:
            [
                new SsisEnvRemoteParam(20, "AAA_Remote", "BetaParam", "String", false, false, "2", "2", "V", true, null),
            ],
            references: [],
            selectedEnvironments: [],
            environmentVariables: []);
        check(sortComp.Rows.Count == 2 && sortComp.Rows[0].ParameterName == "AlphaParam" && sortComp.Rows[1].ParameterName == "BetaParam",
            "H-38(1b): SsisEnvMatrixComparer sorts object_type=20 rows by ParameterName without splitting by mismatched ObjectName");

        // 2. CreateEnvironmentReference script generation ('R' and 'A'), trimming, cross-folder 'R' refusal + lint + service dispatch.
        var scriptResult = SsisEnvSyncScriptGenerator.Generate(
            [
                new SsisEnvSyncOperation(
                    Kind: SsisEnvSyncOpKind.CreateEnvironmentReference,
                    FolderName: "ETL",
                    ProjectName: "SalesLoad",
                    EnvironmentName: "Prod",
                    ReferenceType: "R"),
                new SsisEnvSyncOperation(
                    Kind: SsisEnvSyncOpKind.CreateEnvironmentReference,
                    FolderName: "ETL",
                    ProjectName: "SalesLoad",
                    EnvironmentName: "SharedProd",
                    EnvironmentFolderName: "  SharedEnvs  ",
                    ReferenceType: "A"),
            ],
            "SSISDB");

        check(scriptResult.OperationCount == 2 && scriptResult.Refusals.Count == 0
            && scriptResult.Script.Contains("[catalog].[create_environment_reference]", StringComparison.Ordinal)
            && scriptResult.Script.Contains("@reference_type = 'R'", StringComparison.Ordinal)
            && scriptResult.Script.Contains("@environment_folder_name = NULL", StringComparison.Ordinal)
            && scriptResult.Script.Contains("@reference_type = 'A'", StringComparison.Ordinal)
            && scriptResult.Script.Contains("@environment_folder_name = N'SharedEnvs'", StringComparison.Ordinal),
            "H-38(2): CreateEnvironmentReference generates valid trimmed relative ('R') and absolute ('A') catalog.create_environment_reference T-SQL");

        var refusedCrossFolderR = SsisEnvSyncScriptGenerator.Generate(
            [
                new SsisEnvSyncOperation(
                    Kind: SsisEnvSyncOpKind.CreateEnvironmentReference,
                    FolderName: "ETL",
                    ProjectName: "SalesLoad",
                    EnvironmentName: "SharedProd",
                    EnvironmentFolderName: "OtherFolder",
                    ReferenceType: "R"),
            ],
            "SSISDB");
        check(refusedCrossFolderR.OperationCount == 0 && refusedCrossFolderR.Refusals.Any(r => r.Code == "INVALID_REFERENCE_TYPE"),
            "H-38(2): CreateEnvironmentReference refuses ReferenceType='R' when EnvironmentFolderName targets a different folder");

        var lintIssues = SsisEnvMatrixSql.LintAll();
        check(lintIssues.Count == 0,
            "H-38(2): SsisEnvMatrixSql.LintAll() passes with 0 issues after adding CreateEnvironmentReference: " + string.Join("; ", lintIssues));

        var service = new SsisEnvMatrixService(new SsisStudioWorkspaceState());
        var svcScript = await service.GenerateSyncScriptAsync(
            new SsisStudioEnvSyncScriptArgs(
                Operations:
                [
                    new SsisStudioEnvSyncOperationDto(
                        Kind: "createEnvironmentReference",
                        FolderName: "ETL",
                        EnvironmentName: "Prod",
                        ProjectName: "SalesLoad",
                        ReferenceType: "R")
                ],
                CatalogDatabase: "SSISDB"),
            CancellationToken.None);
        check(svcScript.OperationCount == 1 && svcScript.Refusals.Count == 0,
            "H-38(2): SsisEnvMatrixService.GenerateSyncScriptAsync supports 'createEnvironmentReference'");
    }

    private static void CheckH39ExpressionThreeValuedLogicNegationAndDateDiff(Action<bool, string> check)
    {
        var ctx = new SsisExpressionEvaluationContext();

        // 1. 3-valued boolean logic
        var r1 = SsisExpressionEngine.Evaluate("NULL(DT_BOOL) && FALSE", ctx);
        var r2 = SsisExpressionEngine.Evaluate("FALSE && NULL(DT_BOOL)", ctx);
        var r3 = SsisExpressionEngine.Evaluate("NULL(DT_BOOL) || TRUE", ctx);
        var r4 = SsisExpressionEngine.Evaluate("TRUE || NULL(DT_BOOL)", ctx);
        var r5 = SsisExpressionEngine.Evaluate("NULL(DT_BOOL) && TRUE", ctx);
        var r6 = SsisExpressionEngine.Evaluate("NULL(DT_BOOL) || FALSE", ctx);

        check(r1.Valid && r1.Value is { IsNull: false, RawValue: false }, "H-39(1): NULL(DT_BOOL) && FALSE evaluates to FALSE");
        check(r2.Valid && r2.Value is { IsNull: false, RawValue: false }, "H-39(1): FALSE && NULL(DT_BOOL) evaluates to FALSE");
        check(r3.Valid && r3.Value is { IsNull: false, RawValue: true }, "H-39(1): NULL(DT_BOOL) || TRUE evaluates to TRUE");
        check(r4.Valid && r4.Value is { IsNull: false, RawValue: true }, "H-39(1): TRUE || NULL(DT_BOOL) evaluates to TRUE");
        check(r5.Valid && r5.Value is { IsNull: true }, "H-39(1): NULL(DT_BOOL) && TRUE evaluates to NULL");
        check(r6.Valid && r6.Value is { IsNull: true }, "H-39(1): NULL(DT_BOOL) || FALSE evaluates to NULL");

        // 2. SSIS rejects unsigned negation even when a wider signed type could hold the result.
        foreach (var literal in new[] { "18446744073709551615UL", "9223372036854775808UL" })
        {
            var negated = SsisExpressionEngine.Evaluate($"-((DT_UI8){literal})", ctx);
            check(!negated.Valid && negated.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.TypeMismatch),
                $"H-39(2): unary negation of unsigned {literal} is invalid");
        }
        var negMinEdge = SsisExpressionEngine.Evaluate("-(DT_I8)9223372036854775807UL - 1L", ctx);
        check(negMinEdge.Valid && negMinEdge.Value is { IsNull: false, RawValue: long.MinValue },
            "H-39(2): signed arithmetic can still reach Int64.MinValue");
        var overflow = SsisExpressionEngine.Evaluate("-(DT_I8)\"-9223372036854775808\"", ctx);
        check(!overflow.Valid && overflow.Diagnostics.Any(d => d.Code == SsisExpressionDiagnosticCodes.ArithmeticOverflow),
            "H-39(2): negating Int64.MinValue emits an overflow diagnostic");

        // 3. SSIS truncates a precise clock difference to whole milliseconds.
        var msCross = SsisExpressionEngine.Evaluate(
            "DATEDIFF(\"ms\", (DT_DBTIMESTAMP2, 7)\"2026-01-01 00:00:00.0009000\", (DT_DBTIMESTAMP2, 7)\"2026-01-01 00:00:00.0011000\")",
            ctx);
        check(msCross.Valid && msCross.Value is { IsNull: false, RawValue: 0 },
            "H-39(3): DATEDIFF(\"ms\") truncates a 0.2 ms clock difference to zero");

        var mcsCross = SsisExpressionEngine.Evaluate(
            "DATEDIFF(\"microsecond\", (DT_DBTIMESTAMP2, 7)\"2026-01-01 00:00:00.0000009\", (DT_DBTIMESTAMP2, 7)\"2026-01-01 00:00:00.0000011\")",
            ctx);
        check(mcsCross.Valid && mcsCross.Value is { IsNull: false, RawValue: 1 },
            "H-39(3): DATEDIFF(\"microsecond\") counts microsecond boundary crossings (0.0000009 -> 0.0000011 == 1)");
    }

    private static async Task CheckH40MetadataRefreshResolutionAsync(Action<bool, string> check)
    {
        // 1. Substring collision rejected in MatchesConnectionRef
        var cmProd = new ConnectionManagerDocument { DtsId = "{11111111-1111-1111-1111-111111111111}", RefId = "Package.ConnectionManagers[Prod]", ObjectName = "Prod", CreationName = "OLEDB" };
        var refProdWarehouse = new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerRefId = "Package.ConnectionManagers[ProdWarehouse]" };
        var refProdExact = new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerRefId = "Package.ConnectionManagers[Prod]:external" };
        var refMismatchedGuid = new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = "{22222222-2222-2222-2222-222222222222}:external", ConnectionManagerRefId = "Project.ConnectionManagers[Prod]:external" };
        check(!SsisMetadataRefreshService.MatchesConnectionRef(cmProd, refProdWarehouse),
            "H-40(1): MatchesConnectionRef rejects substring collision ('ProdWarehouse' != 'Prod')");
        check(SsisMetadataRefreshService.MatchesConnectionRef(cmProd, refProdExact),
            "H-40(1): MatchesConnectionRef matches exact parsed ConnectionManagers[Prod] with :external suffix");
        check(!SsisMetadataRefreshService.MatchesConnectionRef(cmProd, refMismatchedGuid),
            "H-40(1): MatchesConnectionRef does not fall back to name match when both DTSIDs exist and differ");

        var root = CreateTempDir("h40");
        try
        {
            var projDir = Path.Combine(root, "EncMetaProj");
            Directory.CreateDirectory(projDir);
            var csvPath = Path.Combine(projDir, "orders.csv");
            File.WriteAllText(csvPath, "OrderId,Amount\n1,12.50\n2,99.00\n", Utf8NoBom);

            var password = "MetaEncPassword!88";
            var provider = new SsisPasswordCryptoProvider();
            var pkgConnId = "{E0000001-0000-0000-0000-000000000001}";
            var projFlatConnId = "{E0000001-0000-0000-0000-000000000002}";
            var pkgDtsId = "{E0000001-0000-0000-0000-000000000003}";
            var dfTaskId = "{E0000001-0000-0000-0000-000000000004}";

            // Create an EncryptAllWithPassword .dtproj with a project-level FlatFile .conmgr.
            var proj = new SsisProject
            {
                Name = "EncMetaProj",
                ProjectGuid = Guid.NewGuid().ToString("D").ToUpperInvariant(),
                DeploymentModel = SsisDeploymentModel.Project,
                ProtectionLevel = SsisProtectionLevel.EncryptAllWithPassword,
            };
            proj.Packages.Add(new SsisProjectPackageEntry { Name = "Load.dtsx", RelativePath = "Load.dtsx", DtsId = pkgDtsId });
            proj.ConnectionManagers.Add(new SsisProjectConnectionEntry { Name = "OrdersCsv.conmgr", RelativePath = "OrdersCsv.conmgr", DtsId = projFlatConnId });
            var dtprojPath = Path.Combine(projDir, "EncMetaProj.dtproj");
            File.WriteAllText(dtprojPath, provider.EncryptDtprojXml(SsisProjectSerializer.Write(proj), password.AsSpan(), SsisProtectionLevel.EncryptAllWithPassword), Utf8NoBom);

            var flatConmgr = new ConnectionManagerDocument
            {
                DtsId = projFlatConnId,
                RefId = "Project.ConnectionManagers[OrdersCsv]",
                ObjectName = "OrdersCsv",
                CreationName = "FLATFILE",
                ConnectionString = "EncMetaProj/orders.csv",
            };
            File.WriteAllText(Path.Combine(projDir, "OrdersCsv.conmgr"),
                provider.EncryptConnectionManagerXml(ConnectionManagerSerializer.Write(flatConmgr, stripSensitive: false), password.AsSpan(), SsisProtectionLevel.EncryptAllWithPassword),
                Utf8NoBom);

            var pkg = new DtsxPackage
            {
                ObjectName = "Load",
                DtsId = pkgDtsId,
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
                PackageFormatVersion = 8,
            };
            pkg.ConnectionManagers.Add(new ConnectionManagerDocument
            {
                DtsId = pkgConnId,
                RefId = "Package.ConnectionManagers[PkgSql]",
                ObjectName = "PkgSql",
                CreationName = "OLEDB",
                ConnectionString = "Data Source=sql-meta;Initial Catalog=Sales;User ID=etl;",
            });
            var dfTask = new DtsxExecutable
            {
                DtsId = dfTaskId,
                RefId = "Package\\DFT Load",
                ObjectName = "DFT Load",
                CreationName = "Microsoft.Pipeline",
                ExecutableType = "Microsoft.Pipeline",
                DataFlow = new DtsxDataFlowPipeline
                {
                    Version = "1",
                    Components =
                    {
                        new DtsxPipelineComponent
                        {
                            Id = "CompSql",
                            RefId = "Package\\DFT Load\\OLE DB Source",
                            Name = "OLE DB Source",
                            ComponentClassId = "Microsoft.OLEDBSource",
                            Properties = { new DtsxComponentProperty { Name = "SqlCommand", Value = "SELECT 1 AS Id" } },
                            Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = pkgConnId, ConnectionManagerRefId = "Package.ConnectionManagers[PkgSql]" } },
                            Outputs = { new DtsxComponentOutput { Id = "OutSql", Name = "OLE DB Source Output" } },
                        },
                        new DtsxPipelineComponent
                        {
                            Id = "CompFlat",
                            RefId = "Package\\DFT Load\\Flat File Source",
                            Name = "Flat File Source",
                            ComponentClassId = "Microsoft.FlatFileSource",
                            Connections = { new DtsxComponentConnection { Name = "FlatFileConnection", ConnectionManagerId = projFlatConnId + ":external", ConnectionManagerRefId = "Project.ConnectionManagers[OrdersCsv]:external" } },
                            Outputs = { new DtsxComponentOutput { Id = "OutFlat", Name = "Flat File Source Output" } },
                        },
                    },
                },
            };
            pkg.Executables.Add(dfTask);
            var pkgPath = Path.Combine(projDir, "Load.dtsx");
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);

            var state = new SsisStudioWorkspaceState();
            var sessionId = state.CreateOrGetSession();
            state.SetProjectPassword(sessionId, proj.ProjectGuid, password);
            var pkgOwner = SsisConnectionSecretHelper.SecretSlotOwnerId("package", pkgConnId, "Load.dtsx");
            state.SetSecret(sessionId, proj.ProjectGuid, "connectionPassword", pkgOwner, "Password", "PkgScopedPass!55");

            string? capturedConnStr = null;
            var svc = new SsisMetadataRefreshService(
                state,
                sqlDescriber: (connStr, _, _, _, _, _, _) =>
                {
                    capturedConnStr = connStr;
                    return Task.FromResult(new List<DescribedSqlColumn> { new("Id", "int", 4, 10, 0, false) });
                });

            // 2. Package-scoped session password resolves cleanly for SQL component.
            var sqlArgs = new SsisStudioRefreshMetadataArgs(
                RootPath: root,
                PackagePath: "EncMetaProj/Load.dtsx",
                TaskId: dfTaskId,
                Trusted: true,
                ComponentId: "CompSql",
                ProjectPath: "EncMetaProj/EncMetaProj.dtproj",
                SolutionSessionId: sessionId,
                ProjectKey: proj.ProjectGuid);
            var sqlRes = await svc.RefreshMetadataAsync(sqlArgs, CancellationToken.None);
            check(sqlRes.Ok && capturedConnStr is not null && capturedConnStr.Contains("PkgScopedPass!55", StringComparison.Ordinal),
                "H-40(2): RefreshMetadataAsync resolves package-scoped session password for SQL connection manager");

            // Native pipeline bindings can put a scoped path in both attributes instead of a DTSID.
            var sqlBinding = dfTask.DataFlow.Components[0].Connections.Single();
            foreach (var id in new[] { "Package.ConnectionManagers[PkgSql]", null })
            {
                sqlBinding.ConnectionManagerId = id;
                File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);
                capturedConnStr = null;
                var byPath = await svc.RefreshMetadataAsync(sqlArgs, CancellationToken.None);
                check(byPath.Ok && byPath.UpdatedColumnCount == 1
                    && capturedConnStr?.Contains("PkgScopedPass!55", StringComparison.Ordinal) == true,
                    $"UI-693: Auto refresh uses the package manager and its staged password (scoped ID = {id is not null})");
            }

            // 3. Project-scoped Flat File .conmgr inside EncryptAllWithPassword .dtproj resolves cleanly,
            //    even when a same-named package connection manager exists!
            pkg.ConnectionManagers.Add(new ConnectionManagerDocument
            {
                DtsId = "{E0000001-0000-0000-0000-000000000099}",
                RefId = "Package.ConnectionManagers[OrdersCsv]",
                ObjectName = "OrdersCsv",
                CreationName = "FLATFILE",
                ConnectionString = "EncMetaProj/nonexistent-wrong-pkg-file.csv",
            });
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);
            var flatArgs = sqlArgs with { ComponentId = "CompFlat" };
            var flatRes = await svc.RefreshMetadataAsync(flatArgs, CancellationToken.None);
            check(flatRes.Ok && flatRes.Engine == "flatfile" && flatRes.UpdatedColumnCount == 2,
                "H-40(3): RefreshMetadataAsync prefers project .conmgr for Project.ConnectionManagers[X]:external even when same-named package connection exists");

            var flatBinding = dfTask.DataFlow.Components[1].Connections.Single();
            flatBinding.ConnectionManagerId = "Project.ConnectionManagers[OrdersCsv]";
            flatBinding.ConnectionManagerRefId = null;
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);
            var byProjectPath = await svc.RefreshMetadataAsync(flatArgs, CancellationToken.None);
            check(byProjectPath.Ok && byProjectPath.UpdatedColumnCount == 2,
                "UI-693: a project path in connectionManagerID alone bypasses the same-named package manager");

            pkg.ConnectionManagers.RemoveAt(1);
            flatBinding.ConnectionManagerId = null;
            flatBinding.ConnectionManagerRefId = "Package.ConnectionManagers[OrdersCsv]";
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);
            try
            {
                await svc.RefreshMetadataAsync(flatArgs, CancellationToken.None);
                check(false, "UI-693: missing package binding must not fall through to a project manager");
            }
            catch (RequestException ex)
            {
                check(ex.Code == "INVALID_PARAMS" && ex.Message.Contains("Flat File path", StringComparison.Ordinal),
                    "UI-693: the stale package reference is refused before reading a project file");
            }
        }
        finally
        {
            TryDeleteDir(root);
        }
    }

    private static void CheckM08ExecutionLiveSinglePassSql(Action<bool, string> check)
    {
        var sql = LiveSql.ExecutionLive(SsisCatalog.Current);
        var problemsCommitted = LiveSql.Lint(LiveSql.CommittedPrologue + sql);
        var problemsUncommitted = LiveSql.Lint(LiveSql.UncommittedPrologue + sql);
        check(problemsCommitted.Count == 0 && problemsUncommitted.Count == 0,
            "M-08: unified ExecutionLive SQL passes LiveSql.Lint under both Committed and Uncommitted prologues");

        var stmts = sql.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var eventMsgScans = Regex.Matches(sql, @"\[catalog\]\.\[event_messages\]", RegexOptions.IgnoreCase).Count;
        check(stmts.Length == 5, $"M-08: ExecutionLive reduced from 7 statements to 5 statements (got {stmts.Length})");
        check(eventMsgScans == 2, $"M-08: ExecutionLive reduced [catalog].[event_messages] scans from 4 to 2 (got {eventMsgScans})");
        check(sql.Contains("GROUP BY GROUPING SETS", StringComparison.OrdinalIgnoreCase)
            && !sql.Contains("ROW_NUMBER()", StringComparison.OrdinalIgnoreCase)
            && sql.Contains("CASE WHEN MIN(CASE WHEN m.message_type = 30 THEN m.message_time END) IS NULL THEN 1 ELSE 0 END", StringComparison.OrdinalIgnoreCase),
            "M-08: ExecutionLive uses single-pass GROUP BY GROUPING SETS without ROW_NUMBER() sort and sorts NULL pre_time after active tasks");
    }

    private static void CheckM09PerfAnalyzerDisambiguationAndLoopedSpans(Action<bool, string> check)
    {
        // 1. Duplicate-named Data Flow tasks disambiguated by component names.
        var nodes = new List<SsisPerfIndexedNode>
        {
            new("{P0}", "{P0}", "Package", "Pkg", "Package", null, null, true, "controlFlow", null),
            new("{S1}", "{S1}", "Package\\SeqA", "SeqA", "Sequence", "{P0}", "Pkg", true, "controlFlow", null),
            new("{DF1}", "{DF1}", "Package\\SeqA\\Load Data", "Load Data", "DataFlow", "{S1}", "SeqA", false, "controlFlow", null),
            new("{DF1}:SrcCust", null, "Package\\SeqA\\Load Data\\SrcCustomers", "SrcCustomers", "DataFlowComponent", "{DF1}", "Load Data", false, "dataFlow", "{DF1}"),
            new("{DF1}:DstCust", null, "Package\\SeqA\\Load Data\\DstCustomers", "DstCustomers", "DataFlowComponent", "{DF1}", "Load Data", false, "dataFlow", "{DF1}"),
            new("{S2}", "{S2}", "Package\\SeqB", "SeqB", "Sequence", "{P0}", "Pkg", true, "controlFlow", null),
            new("{DF2}", "{DF2}", "Package\\SeqB\\Load Data", "Load Data", "DataFlow", "{S2}", "SeqB", false, "controlFlow", null),
            new("{DF2}:SrcOrd", null, "Package\\SeqB\\Load Data\\SrcOrders", "SrcOrders", "DataFlowComponent", "{DF2}", "Load Data", false, "dataFlow", "{DF2}"),
            new("{DF2}:DstOrd", null, "Package\\SeqB\\Load Data\\DstOrders", "DstOrders", "DataFlowComponent", "{DF2}", "Load Data", false, "dataFlow", "{DF2}"),
        };

        var t0 = new DateTimeOffset(2026, 6, 1, 0, 0, 0, TimeSpan.Zero);
        var model = new SsisExecutionModel(
            Overview: new SsisExecutionOverviewDto(101, "F", "P", "Pkg.dtsx", null, null, "sa", "sa", false, 7, t0.ToString("O"), t0.ToString("O"), t0.AddSeconds(5).ToString("O"), null, "srv", "mach", t0.AddSeconds(5).ToString("O")),
            Counts: [],
            Types: null,
            Source: null,
            Messages: [],
            Truncated: false,
            Tasks:
            [
                new SsisExecutionTaskDto("\\Pkg\\SeqA\\Load Data", "Load Data", t0.ToString("O"), t0.AddSeconds(2).ToString("O"), 2000, 1, false, null),
                new SsisExecutionTaskDto("\\Pkg\\SeqB\\Load Data", "Load Data", t0.AddSeconds(2).ToString("O"), t0.AddSeconds(5).ToString("O"), 3000, 1, false, null),
            ],
            TasksTruncated: false,
            Parameters: [],
            Runs: [],
            Newer: null,
            FirstError: null,
            DataFlows:
            [
                new SsisExecutionDataFlowDto("Load Data", "Path1", "SrcCustomers", "DstCustomers", 1_200, 2),
                new SsisExecutionDataFlowDto("Load Data", "Path2", "SrcOrders", "DstOrders", 4_500, 5),
            ]);

        var analyzed = SsisPerfAnalyzer.AnalyzeExecution(model, nodes);
        var df1Path = analyzed.DataFlowPaths.First(p => p.SourceComponent == "SrcCustomers");
        var df2Path = analyzed.DataFlowPaths.First(p => p.SourceComponent == "SrcOrders");
        check(df1Path.MatchedTaskId == "{DF1}" && df2Path.MatchedTaskId == "{DF2}",
            "M-09(1): duplicate-named Data Flow tasks are disambiguated onto their exact task via component names");

        // 2. Aggregated sequential looped spans (Runs=10) yield PeakParallelism=1 and accurate CriticalPathMs=10_000 (not idle wall).
        var seqLoopSpans = new List<SsisPerfRawSpan>
        {
            new("s1", "TaskA", "Loop1", StartedAtMs: 0, EndedAtMs: 10_000, DurationMs: 4_000, IsContainer: false, Runs: 10),
            new("s2", "TaskB", "Loop1", StartedAtMs: 400, EndedAtMs: 10_400, DurationMs: 6_000, IsContainer: false, Runs: 10),
        };
        var seqCrit = SsisPerfAnalyzer.ComputeCriticalPath(seqLoopSpans);
        var seqPar = SsisPerfAnalyzer.ComputePeakParallelism(seqLoopSpans);
        check(seqPar == 1, $"M-09(2): sequential aggregated looped tasks yield PeakParallelism=1 (got {seqPar})");
        check(seqCrit.CriticalPathMs == 10_000 && seqCrit.CriticalSpanIds.Contains("s1") && seqCrit.CriticalSpanIds.Contains("s2"),
            $"M-09(2): sequential aggregated looped tasks chain onto critical path with cumulative DurationMs=10000 (got {seqCrit.CriticalPathMs})");

        // 3. Aggregated parallel looped spans (Runs=10) yield PeakParallelism=2 and CriticalPathMs=6_000.
        var parLoopSpans = new List<SsisPerfRawSpan>
        {
            new("p1", "TaskA", "Loop1", StartedAtMs: 0, EndedAtMs: 10_000, DurationMs: 4_000, IsContainer: false, Runs: 10),
            new("p2", "TaskB", "Loop1", StartedAtMs: 0, EndedAtMs: 10_000, DurationMs: 6_000, IsContainer: false, Runs: 10),
        };
        var parCrit = SsisPerfAnalyzer.ComputeCriticalPath(parLoopSpans);
        var parPar = SsisPerfAnalyzer.ComputePeakParallelism(parLoopSpans);
        check(parPar == 2 && parCrit.CriticalPathMs == 6_000,
            $"M-09(3): parallel aggregated looped tasks yield PeakParallelism=2 and CriticalPathMs=6000 (got par={parPar}, crit={parCrit.CriticalPathMs})");

        // 4. Aggregated sub-millisecond looped tasks (Runs=10, DurationMs=0) do not inflate critical path or parallelism to wall time.
        var zeroMsLoopSpans = new List<SsisPerfRawSpan>
        {
            new("z1", "FastA", "Loop1", StartedAtMs: 0, EndedAtMs: 10_000, DurationMs: 0, IsContainer: false, Runs: 10),
            new("z2", "FastB", "Loop1", StartedAtMs: 0, EndedAtMs: 10_000, DurationMs: 0, IsContainer: false, Runs: 10),
        };
        var zeroCrit = SsisPerfAnalyzer.ComputeCriticalPath(zeroMsLoopSpans);
        var zeroPar = SsisPerfAnalyzer.ComputePeakParallelism(zeroMsLoopSpans);
        check(zeroCrit.CriticalPathMs == 0 && zeroPar == 1,
            $"M-09(4): looped sub-ms tasks (Runs=10, DurationMs=0) keep CriticalPathMs=0 and PeakParallelism=1 (got crit={zeroCrit.CriticalPathMs}, par={zeroPar})");
    }

    private static async Task CheckM22SearchCacheKeyStandalonePasswordAndDiffDeployAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var root = CreateTempDir("m22");
        try
        {
            // 1. ComputeCacheKey invalidates when a package file changes externally on disk.
            var pkgPath = Path.Combine(root, "SearchPkg.dtsx");
            var pkg = new DtsxPackage
            {
                ObjectName = "SearchPkg",
                DtsId = "{F0000001-0000-0000-0000-000000000001}",
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
                PackageFormatVersion = 8,
            };
            pkg.Variables.Add(new DtsxVariable { ObjectName = "NeedleBefore", Namespace = "User", DataType = 8, Value = "alpha" });
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);

            var standaloneSrc = new SsisSearchStandaloneSource(root, pkgPath, "SearchPkg.dtsx", Password: null, Locked: false);
            var key1 = SsisSolutionSearchEngine.ComputeCacheKey([], standaloneSrc);

            pkg.Variables.Add(new DtsxVariable { ObjectName = "NeedleAfterExternalEdit", Namespace = "User", DataType = 8, Value = "beta" });
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);
            File.SetLastWriteTimeUtc(pkgPath, DateTime.UtcNow.AddSeconds(5));

            var key2 = SsisSolutionSearchEngine.ComputeCacheKey([], standaloneSrc);
            check(!string.Equals(key1, key2, StringComparison.Ordinal),
                "M-22(1): SsisSolutionSearchEngine.ComputeCacheKey changes after external file edit");

            // 2. Standalone encrypted package search uses cached session password.
            var encPkgPath = Path.Combine(root, "EncStandalone.dtsx");
            var encPkg = new DtsxPackage
            {
                ObjectName = "EncStandalone",
                DtsId = "{F0000001-0000-0000-0000-000000000002}",
                ProtectionLevel = SsisProtectionLevel.EncryptAllWithPassword,
                PackageFormatVersion = 8,
            };
            encPkg.Variables.Add(new DtsxVariable { ObjectName = "HiddenSearchToken", Namespace = "User", DataType = 8, Value = "found-it" });
            var provider = new SsisPasswordCryptoProvider();
            var pw = "StandaloneSearch!Pass";
            File.WriteAllText(encPkgPath, provider.EncryptPackageXml(DtsxSerializer.Write(encPkg, DtsxSaveMode.CleanGit, stripSensitive: false), pw.AsSpan(), SsisProtectionLevel.EncryptAllWithPassword), Utf8NoBom);

            var state = new SsisStudioWorkspaceState();
            var dispatcher = new SsisStudioDispatcher(state);
            var sessionId = state.CreateOrGetSession();
            state.SetProjectPassword(sessionId, "standalone-key", pw);

            var searchRes = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync(
                "ssisStudio.search.query",
                JsonSerializer.SerializeToElement(new SsisStudioSearchQueryArgs(
                    SolutionSessionId: sessionId,
                    Pattern: "HiddenSearchToken",
                    Projects: [],
                    StandalonePackage: new SsisStudioSearchStandaloneTargetDto(root, "EncStandalone.dtsx", "EncStandalone.dtsx", Locked: false, ProjectKey: "standalone-key")), json),
                json,
                CancellationToken.None);
            check(searchRes.Matches.Count >= 1 && searchRes.LockedProjectsSkipped.Count == 0,
                "M-22(2): SsisSearchQueryHandler decrypts standalone encrypted package using cached session password");

            // 3. SsisDeployService.LoadCompiledScriptInputs loads real compiled script bytes for DiffDeploy/BuildIspac.
            var binDir = Path.Combine(root, "staged-bin");
            Directory.CreateDirectory(binDir);
            var asmFile = Path.Combine(binDir, "ST_1.dll");
            File.WriteAllBytes(asmFile, [0x4D, 0x5A, 0x90, 0x00, 0x03]);
            var loadedScripts = SsisDeployService.LoadCompiledScriptInputs(
                root,
                [new SsisStudioCompiledScriptRefDto("Pkg.dtsx", "target1", "staged-bin/ST_1.dll", "tierA", "ST_1.dll")]);
            check(loadedScripts is { Count: 1 }
                && loadedScripts[0].AssemblyName == "ST_1.dll"
                && loadedScripts[0].CompiledAssemblyBytes.Length == 5,
                "M-22(3): SsisDeployService.LoadCompiledScriptInputs loads compiled script assembly bytes end-to-end for DiffDeploy");
        }
        finally
        {
            TryDeleteDir(root);
        }
    }

    private static async Task CheckM39BracePasswordsBoundedReadsAndPluginSecurityAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // 1. Brace-quoted passwords with embedded ';' and escaped '}}'
        const string connStr = "Data Source=sql01;Initial Catalog=Sales;User ID=etl;Password={p@ss;w}}rd};TrustServerCertificate=True;";
        var extractedPw = SsisConnectionSecretHelper.ExtractPassword(connStr);
        check(extractedPw == "p@ss;w}rd", $"M-39(1): ExtractPassword unquotes brace-quoted password with ';' and '}}}}' (got '{extractedPw}')");

        var allSecrets = SsisConnectionSecretHelper.ExtractAllSecrets(connStr);
        check(allSecrets.Contains("p@ss;w}rd"), "M-39(1): ExtractAllSecrets extracts brace-quoted secret");

        var scrubbed = SsisConnectionSecretHelper.ScrubDiagnostics($"Login failed for {connStr}", connStr);
        check(!scrubbed.Contains("p@ss;w}rd", StringComparison.Ordinal) && !scrubbed.Contains("p@ss;w}}rd", StringComparison.Ordinal),
            "M-39(1): ScrubDiagnostics redacts brace-quoted password containing semicolons");

        var sqlClientStr = SsisConnectionSecretHelper.BuildSqlClientConnectionString(connStr, null, 15);
        check(sqlClientStr.Contains("p@ss;w}rd", StringComparison.Ordinal),
            "M-39(1): BuildSqlClientConnectionString preserves unescaped brace-quoted password value");

        // 2. Pre-read bounded source read rejects oversized .cs files before allocating full text
        var root = CreateTempDir("m39");
        try
        {
            var scriptDir = Path.Combine(root, "scripts", "Pkg", "HugeScript");
            Directory.CreateDirectory(scriptDir);
            var manifest = new SsisScriptManifest
            {
                VstaProjectName = "ST_huge",
                Kind = "scriptTask",
                Language = "CSharp",
                Tier = "tierA",
                EntryPoint = "Main",
            };
            File.WriteAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(manifest), Utf8NoBom);
            var hugePath = Path.Combine(scriptDir, "Huge.cs");
            using (var fs = new FileStream(hugePath, FileMode.Create, FileAccess.Write))
            {
                fs.SetLength(((long)SsisScriptLimits.MaxSourceFileChars * 4L) + 4096L);
            }
            var rejectedOversize = false;
            try
            {
                _ = ExternalizedScriptStore.ReadExternalFolder(root, "scripts/Pkg/HugeScript");
            }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.ScriptFormatError)
            {
                rejectedOversize = true;
            }
            check(rejectedOversize, "M-39(2): ExternalizedScriptStore.ReadExternalFolder rejects oversized source file before reading into RAM");

            // 3. RemovePluginHandler enforces Workspace Trust gate
            var state = new SsisStudioWorkspaceState();
            var dispatcher = new SsisStudioDispatcher(state);
            var untrustedBlocked = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.plugins.remove",
                    JsonSerializer.SerializeToElement(new SsisStudioPluginsRemoveArgs(
                        Id: "sample.plugin",
                        Version: "1.0.0",
                        WorkspaceRoot: root,
                        WorkspaceTrusted: false,
                        StoreRoot: Path.Combine(root, "plugins")), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == PluginErrorCodes.UntrustedWorkspace)
            {
                untrustedBlocked = true;
            }
            check(untrustedBlocked, "M-39(3): RemovePluginHandler blocks plugin removal when WorkspaceTrusted is false");

            // 4. PluginBundleStore.InstallFromArchive / ValidateLocalRegularFilePath rejects UNC, device, ADS, '..' and Windows reserved device names
            var badPaths = new[]
            {
                @"\\evil-server\share\plugin.zip",
                @"\\?\C:\temp\plugin.zip",
                Path.Combine(root, "plugin.zip:Zone.Identifier"),
                Path.Combine(root, "..", "escape.zip"),
                Path.Combine(root, "CON.zip"),
                Path.Combine(root, "NUL"),
                Path.Combine(root, "COM1.zip"),
                Path.Combine(root, "LPT1.zip"),
            };
            var allRejected = true;
            foreach (var bad in badPaths)
            {
                try
                {
                    _ = SsisPathGuard.ValidateLocalRegularFilePath(bad);
                    allRejected = false;
                }
                catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.PathViolation)
                {
                    // Expected
                }
            }
            check(allRejected, "M-39(4): SsisPathGuard.ValidateLocalRegularFilePath rejects UNC, device, ADS, '..', and Windows reserved device names");

            // 5. PluginBundleStore.RemovePlugin itself enforces UntrustedWorkspace defense-in-depth.
            var storeDirectBlocked = false;
            try
            {
                new PluginBundleStore(Path.Combine(root, "plugins")).RemovePlugin("sample.plugin", "1.0.0", root, workspaceTrusted: false);
            }
            catch (SsisCoreException ex) when (ex.Code == PluginErrorCodes.UntrustedWorkspace)
            {
                storeDirectBlocked = true;
            }
            check(storeDirectBlocked, "M-39(5): PluginBundleStore.RemovePlugin enforces UntrustedWorkspace defense-in-depth");
        }
        finally
        {
            TryDeleteDir(root);
        }
    }

    private static void CheckM40DataFlowWritePropertyWithRawElement(Action<bool, string> check)
    {
        var pkgXml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="M40Pkg" DTS:DTSID="{A0000001-0000-0000-0000-000000000001}" DTS:PackageFormatVersion="8" DTS:ProtectionLevel="0">
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\DFT" DTS:CreationName="Microsoft.Pipeline" DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT" DTS:DTSID="{A0000001-0000-0000-0000-000000000002}">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT\Comp" componentClassID="Microsoft.OLEDBSource" name="Comp">
                          <properties>
                            <property name="ArrayProp" dataType="System.String" description="orig" isArray="true">
                              <arrayElements arrayElementCount="1"><arrayElement dataType="System.String">A</arrayElement></arrayElements>
                            </property>
                          </properties>
                        </component>
                      </components>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(pkgXml);
        var prop = pkg.Executables[0].DataFlow!.Components[0].Properties[0];
        check(prop.RawElement is not null, "M-40: complex <property> parses with RawElement populated");

        // Case 1: Mutating metadata attributes while keeping RawElement (Value == null) persists attribute changes.
        prop.Description = "updated-desc";
        var written1 = XDocument.Parse(DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit));
        var propEl1 = written1.Descendants("property").First();
        check(propEl1.Attribute("description")?.Value == "updated-desc" && propEl1.Element("arrayElements") is not null,
            "M-40(1): WriteProperty syncs updated attributes onto cloned RawElement while preserving nested child XML");

        // Case 2: Mutating prop.Value to non-null serializes the updated scalar value instead of silently dropping it.
        prop.Value = "new-scalar-value";
        var written2 = XDocument.Parse(DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit));
        var propEl2 = written2.Descendants("property").First();
        check(propEl2.Value == "new-scalar-value" && !propEl2.HasElements,
            "M-40(2): WriteProperty emits mutated scalar Value instead of silently overwriting with stale RawElement");
    }
}
