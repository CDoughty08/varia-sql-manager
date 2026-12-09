using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Varia.Backend.Protocol;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline parity, security, cancellation, and performance checks for the streaming single-pass
/// <see cref="DtsxHeaderScanner"/>, parallel <see cref="SsisProjectInspector.LoadProjectSummary"/>,
/// and streaming <see cref="ListConnectionsHandler"/>.
/// </summary>
internal static class SsisStudioPerfChecks
{
    public const string Argument = "--ssis-studio-perf-checks";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        await CheckLargeProjectParityAndPerfAsync(check, json);
        await CheckEncryptedProjectParityAsync(check, json);
        CheckHardenedSecurityParity(check);
        await CheckCancellationPropagationAsync(check, json);
    }

    private static async Task CheckLargeProjectParityAndPerfAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"varia-ssis-perf-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            const int packageCount = 100;
            const int projectConnCount = 4;
            var projectDir = Path.Combine(tempRoot, "LargeEtl");
            var layoutsDir = Path.Combine(projectDir, ".varia");
            var ignoredBinDir = Path.Combine(projectDir, "bin", "Development", ".varia");
            var ignoredObjDir = Path.Combine(projectDir, "obj", "Development", ".varia");
            Directory.CreateDirectory(layoutsDir);
            Directory.CreateDirectory(ignoredBinDir);
            Directory.CreateDirectory(ignoredObjDir);

            // Seed ignored .varia.json files inside bin/ and obj/ to verify ScanVariaLayouts skips build directories.
            File.WriteAllText(Path.Combine(ignoredBinDir, "ShouldSkipBin.varia.json"), "{\"nodes\":{}}", Encoding.UTF8);
            File.WriteAllText(Path.Combine(ignoredObjDir, "ShouldSkipObj.varia.json"), "{\"nodes\":{}}", Encoding.UTF8);

            var pkgElements = new StringBuilder();
            var connElements = new StringBuilder();
            for (var c = 0; c < projectConnCount; c++)
            {
                var connFile = $"ProjectConn_{c:D2}.conmgr";
                connElements.AppendLine($"          <SSIS:ConnectionManager SSIS:Name=\"{connFile}\" />");
                File.WriteAllText(Path.Combine(projectDir, connFile), BuildConmgrXml($"ProjectConn_{c:D2}", c), Encoding.UTF8);
            }

            var sampleIndices = new[] { 0, 1, 2, 17, 49, 99 };
            for (var i = 0; i < packageCount; i++)
            {
                var pkgFile = $"Pkg_{i:D4}.dtsx";
                var entryPoint = i == 0 ? "1" : "0";
                pkgElements.AppendLine($"          <SSIS:Package SSIS:Name=\"{pkgFile}\" SSIS:EntryPoint=\"{entryPoint}\" />");

                // Mix explicit ProtectionLevel and omitted ProtectionLevel (default EncryptSensitiveWithUserKey).
                var omitProtectionLevel = i == 2;
                var dtsxXml = BuildRealisticDtsxXml(i, omitProtectionLevel);
                File.WriteAllText(Path.Combine(projectDir, pkgFile), dtsxXml, Encoding.UTF8);
                if (i % 5 == 0)
                {
                    File.WriteAllText(Path.Combine(layoutsDir, $"Pkg_{i:D4}.dtsx.varia.json"), "{\"nodes\":{}}", Encoding.UTF8);
                }
            }

            var dtprojPath = Path.Combine(projectDir, "LargeEtl.dtproj");
            File.WriteAllText(dtprojPath, BuildDtprojXml("LargeEtl", "DontSaveSensitive", pkgElements.ToString(), connElements.ToString()), Encoding.UTF8);
            File.WriteAllText(Path.Combine(projectDir, "Project.params"), BuildProjectParamsXml(), Encoding.UTF8);

            // Warmup JIT on a single header scan so timings reflect steady-state performance.
            _ = DtsxHeaderScanner.ScanResolvedFile(Path.Combine(projectDir, "Pkg_0000.dtsx"), new DtsxHeaderScanOptions(ExtractConnections: true));

            var swLoad = Stopwatch.StartNew();
            var summary = SsisProjectInspector.LoadProjectSummary(
                "perf-session",
                tempRoot,
                dtprojPath,
                "perf-project-key",
                password: null);
            swLoad.Stop();

            check(!summary.Locked, "100-package unencrypted project loads unlocked");
            check(summary.Packages.Count == packageCount, $"100-package LoadProjectSummary returns {packageCount} packages");
            check(summary.ConnectionManagers.Count == projectConnCount, $"LoadProjectSummary returns {projectConnCount} project connections");
            check(summary.VariaLayouts.Count == packageCount / 5, "ScanVariaLayouts finds real layouts and skips bin/obj");
            check(summary.VariaLayouts.All(l => !l.RelativePath.Contains("ShouldSkip", StringComparison.OrdinalIgnoreCase)),
                "ScanVariaLayouts excludes bin/ and obj/ artifacts");
            check(summary.Packages[0].RelativePath == "Pkg_0000.dtsx" && summary.Packages[^1].RelativePath == "Pkg_0099.dtsx",
                "Parallel LoadProjectSummary preserves deterministic .dtproj package order");

            // Exact metadata parity vs full DOM DtsxSerializer.Parse on sampled packages.
            foreach (var idx in sampleIndices)
            {
                var pkgPath = Path.Combine(projectDir, $"Pkg_{idx:D4}.dtsx");
                var fullPkg = DtsxSerializer.Parse(File.ReadAllText(pkgPath, Encoding.UTF8));
                var scanned = summary.Packages[idx];
                check(string.Equals(scanned.DtsId, fullPkg.DtsId, StringComparison.OrdinalIgnoreCase),
                    $"Pkg_{idx:D4} DtsId parity matches DtsxSerializer.Parse");
                check(string.Equals(scanned.ProtectionLevel, fullPkg.ProtectionLevel.ToString(), StringComparison.Ordinal),
                    $"Pkg_{idx:D4} ProtectionLevel parity ({scanned.ProtectionLevel} == {fullPkg.ProtectionLevel})");
                check(scanned.ExecutableCount == fullPkg.Executables.Count,
                    $"Pkg_{idx:D4} direct ExecutableCount parity ({scanned.ExecutableCount} == {fullPkg.Executables.Count})");
                check(scanned.HasLayoutSidecar == (idx % 5 == 0),
                    $"Pkg_{idx:D4} HasLayoutSidecar parity");
            }
            check(summary.Packages[2].ProtectionLevel == SsisProtectionLevel.EncryptSensitiveWithUserKey.ToString(),
                "Omitted ProtectionLevel defaults to EncryptSensitiveWithUserKey matching DtsxSerializer.Parse");

            // Streaming ListConnectionsHandler parity & perf.
            using var state = new SsisStudioWorkspaceState();
            var listHandler = new ListConnectionsHandler(state);
            var listParams = JsonSerializer.SerializeToElement(new
            {
                solutionSessionId = "perf-session",
                rootPath = tempRoot,
                projectPath = dtprojPath,
                projectKey = "perf-project-key"
            }, json);

            var swConns = Stopwatch.StartNew();
            var listObj = await listHandler.HandleAsync(listParams, json, CancellationToken.None);
            swConns.Stop();
            var listed = (SsisStudioListConnectionsResult)listObj;

            // Expected: 4 project connections + 2 package connections per package = 204 connections.
            var expectedConns = projectConnCount + packageCount * 2;
            check(listed.Connections.Count == expectedConns,
                $"Streaming ListConnectionsHandler returns all {expectedConns} connections (got {listed.Connections.Count})");
            check(listed.Connections[0].Scope == "project" && listed.Connections[projectConnCount].Scope == "package",
                "ListConnectionsHandler preserves deterministic project-then-package order");

            // Verify package-scoped connection field parity against DtsxSerializer.Parse.
            var sample0Pkg = DtsxSerializer.Parse(File.ReadAllText(Path.Combine(projectDir, "Pkg_0000.dtsx"), Encoding.UTF8));
            var sample0Listed = listed.Connections.Where(c => c.PackageRelativePath == "Pkg_0000.dtsx").ToArray();
            check(sample0Listed.Length == sample0Pkg.ConnectionManagers.Count, "Pkg_0000 connection count parity");
            for (var j = 0; j < sample0Pkg.ConnectionManagers.Count; j++)
            {
                check(sample0Listed[j].Name == sample0Pkg.ConnectionManagers[j].ObjectName,
                    $"Pkg_0000 connection[{j}] Name parity");
                check(sample0Listed[j].CreationName == sample0Pkg.ConnectionManagers[j].CreationName,
                    $"Pkg_0000 connection[{j}] CreationName parity");
            }

            // Generous CI-safe perf budgets (typically <250ms locally; 10,000ms avoids flakes on 2-vCPU CI runners under AV/6-lane load while catching catastrophic regressions).
            check(swLoad.ElapsedMilliseconds < 10_000,
                $"100-package LoadProjectSummary completes within 10,000ms CI budget (actual: {swLoad.ElapsedMilliseconds}ms)");
            check(swConns.ElapsedMilliseconds < 10_000,
                $"100-package ListConnectionsHandler completes within 10,000ms CI budget (actual: {swConns.ElapsedMilliseconds}ms)");
        }
        finally
        {
            TryDeleteDir(tempRoot);
        }
    }

    private static async Task CheckEncryptedProjectParityAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"varia-ssis-perf-enc-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            const string password = "PerfCheckPassword!2026";
            var crypto = new SsisPasswordCryptoProvider();

            // Case 1: EncryptSensitiveWithPassword project with encrypted connection string inside .dtsx.
            var sensDir = Path.Combine(tempRoot, "EncSensitive");
            Directory.CreateDirectory(sensDir);
            var sensRawPkg = BuildRealisticDtsxXml(0, omitProtectionLevel: false, protectionLevel: "EncryptSensitiveWithPassword", includeSensitivePassword: true);
            var sensEncryptedPkg = crypto.EncryptPackageXml(sensRawPkg, password.AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword);
            File.WriteAllText(Path.Combine(sensDir, "Pkg_0000.dtsx"), sensEncryptedPkg, Encoding.UTF8);
            var sensDtproj = Path.Combine(sensDir, "EncSensitive.dtproj");
            File.WriteAllText(sensDtproj, BuildDtprojXml(
                "EncSensitive",
                "EncryptSensitiveWithPassword",
                "          <SSIS:Package SSIS:Name=\"Pkg_0000.dtsx\" SSIS:EntryPoint=\"1\" />\n",
                string.Empty), Encoding.UTF8);

            var lockedSummary = SsisProjectInspector.LoadProjectSummary("enc-session", tempRoot, sensDtproj, "enc-sens", password: null, crypto: crypto);
            check(lockedSummary.Locked && lockedSummary.RequiresPassword, "EncryptSensitiveWithPassword loads locked without password");

            var wrongPwFailed = false;
            try
            {
                _ = SsisProjectInspector.LoadProjectSummary("enc-session", tempRoot, sensDtproj, "enc-sens", password: "WrongPassword!", crypto: crypto);
            }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.InvalidPassword)
            {
                wrongPwFailed = true;
            }
            check(wrongPwFailed, "EncryptSensitiveWithPassword fails closed with INVALID_PASSWORD on wrong password");

            var unlockedSummary = SsisProjectInspector.LoadProjectSummary("enc-session", tempRoot, sensDtproj, "enc-sens", password: password, crypto: crypto);
            check(!unlockedSummary.Locked && unlockedSummary.Packages.Count == 1 && unlockedSummary.Packages[0].ExecutableCount == 3,
                "EncryptSensitiveWithPassword unlocks and extracts exact package metadata");

            using var state = new SsisStudioWorkspaceState();
            var listHandler = new ListConnectionsHandler(state);
            var listParams = JsonSerializer.SerializeToElement(new
            {
                solutionSessionId = "enc-session",
                rootPath = tempRoot,
                projectPath = sensDtproj,
                projectKey = "enc-sens"
            }, json);

            // Locked listConnections returns PERMISSION_DENIED.
            var lockedDenied = false;
            try
            {
                _ = await listHandler.HandleAsync(listParams, json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "PERMISSION_DENIED")
            {
                lockedDenied = true;
            }
            check(lockedDenied, "ListConnectionsHandler fails closed with PERMISSION_DENIED when encrypted project is locked");

            // Unlock in session state and verify streaming connection decryption without leaking plaintext password.
            state.SetProjectPassword("enc-session", "enc-sens", password);
            var unlockedConns = (SsisStudioListConnectionsResult)await listHandler.HandleAsync(listParams, json, CancellationToken.None);
            check(unlockedConns.Connections.Count == 2,
                $"Unlocked EncryptSensitiveWithPassword ListConnectionsHandler returns decrypted connections (got {unlockedConns.Connections.Count})");
            check(unlockedConns.Connections.All(c => !c.SanitizedConnectionString.Contains("SuperSecretSqlPass", StringComparison.Ordinal)),
                "Unlocked streaming ListConnectionsHandler never exposes plaintext connection password");

            // Case 2: EncryptAllWithPassword full-package encryption.
            var allDir = Path.Combine(tempRoot, "EncAll");
            Directory.CreateDirectory(allDir);
            var allRawPkg = BuildRealisticDtsxXml(1, omitProtectionLevel: false, protectionLevel: "EncryptAllWithPassword");
            var allEncryptedPkg = crypto.EncryptPackageXml(allRawPkg, password.AsSpan(), SsisProtectionLevel.EncryptAllWithPassword);
            File.WriteAllText(Path.Combine(allDir, "Pkg_0001.dtsx"), allEncryptedPkg, Encoding.UTF8);
            var allDtproj = Path.Combine(allDir, "EncAll.dtproj");
            File.WriteAllText(allDtproj, BuildDtprojXml(
                "EncAll",
                "EncryptAllWithPassword",
                "          <SSIS:Package SSIS:Name=\"Pkg_0001.dtsx\" SSIS:EntryPoint=\"1\" />\n",
                string.Empty), Encoding.UTF8);

            var allUnlocked = SsisProjectInspector.LoadProjectSummary("enc-session", tempRoot, allDtproj, "enc-all", password: password, crypto: crypto);
            check(!allUnlocked.Locked && allUnlocked.Packages.Count == 1 && allUnlocked.Packages[0].ExecutableCount == 3,
                "EncryptAllWithPassword unlocks and extracts exact metadata");
            state.SetProjectPassword("enc-session", "enc-all", password);
            var allListParams = JsonSerializer.SerializeToElement(new
            {
                solutionSessionId = "enc-session",
                rootPath = tempRoot,
                projectPath = allDtproj,
                projectKey = "enc-all"
            }, json);
            var allConns = (SsisStudioListConnectionsResult)await listHandler.HandleAsync(allListParams, json, CancellationToken.None);
            check(allConns.Connections.Count == 2,
                $"Unlocked EncryptAllWithPassword ListConnectionsHandler returns package connections (got {allConns.Connections.Count})");

            // Case 3: Deterministic per-package verification when .dtproj + Pkg_0 use password P1 but Pkg_1 uses P2.
            const string pw1 = "PrimaryPassword!2026";
            const string pw2 = "DifferentPackagePass!2026";
            var mismatchDir = Path.Combine(tempRoot, "EncMismatch");
            Directory.CreateDirectory(mismatchDir);
            var pkg0Raw = BuildRealisticDtsxXml(0, omitProtectionLevel: false, protectionLevel: "EncryptSensitiveWithPassword", includeSensitivePassword: true);
            var pkg1Raw = BuildRealisticDtsxXml(1, omitProtectionLevel: false, protectionLevel: "EncryptSensitiveWithPassword", includeSensitivePassword: true);
            File.WriteAllText(Path.Combine(mismatchDir, "Pkg_0000.dtsx"),
                crypto.EncryptPackageXml(pkg0Raw, pw1.AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword), Encoding.UTF8);
            File.WriteAllText(Path.Combine(mismatchDir, "Pkg_0001.dtsx"),
                crypto.EncryptPackageXml(pkg1Raw, pw2.AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword), Encoding.UTF8);
            var rawMismatchDtproj = BuildDtprojXml(
                "EncMismatch",
                "EncryptSensitiveWithPassword",
                "          <SSIS:Package SSIS:Name=\"Pkg_0000.dtsx\" SSIS:EntryPoint=\"1\" />\n          <SSIS:Package SSIS:Name=\"Pkg_0001.dtsx\" SSIS:EntryPoint=\"0\" />\n",
                string.Empty);
            var encryptedMismatchDtproj = crypto.EncryptDtprojXml(rawMismatchDtproj, pw1.AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword);
            var mismatchDtprojPath = Path.Combine(mismatchDir, "EncMismatch.dtproj");
            File.WriteAllText(mismatchDtprojPath, encryptedMismatchDtproj, Encoding.UTF8);

            var mismatchRejected = false;
            try
            {
                _ = SsisProjectInspector.LoadProjectSummary("enc-session", tempRoot, mismatchDtprojPath, "enc-mismatch", password: pw1, crypto: crypto);
            }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.InvalidPassword)
            {
                mismatchRejected = true;
            }
            check(mismatchRejected, "EncryptSensitiveWithPassword fails closed deterministically when Pkg_1 uses a different password even after .dtproj + Pkg_0 verify");
        }
        finally
        {
            TryDeleteDir(tempRoot);
        }
    }

    private static void CheckHardenedSecurityParity(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"varia-ssis-perf-sec-{Guid.NewGuid():N}");
        var outsideDir = Path.Combine(Path.GetTempPath(), $"varia-ssis-perf-out-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        Directory.CreateDirectory(outsideDir);
        try
        {
            var canonicalRoot = SsisPathGuard.CanonicalizeRoot(tempRoot);

            // 1. DTD / XXE rejected with XmlSecurityViolation.
            var xxePath = Path.Combine(tempRoot, "xxe.dtsx");
            File.WriteAllText(xxePath,
                "<?xml version=\"1.0\"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"&xxe;\" />",
                Encoding.UTF8);
            var xxeRejected = false;
            try { _ = DtsxHeaderScanner.ScanFileFromCanonicalRoot(canonicalRoot, "xxe.dtsx"); }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.XmlSecurityViolation) { xxeRejected = true; }
            check(xxeRejected, "DtsxHeaderScanner prohibits DTD/XXE with XmlSecurityViolation");

            // 2. Depth bomb (> MaxDepth) rejected with XmlDepthExceeded.
            var bombDepth = SsisXmlLimits.DefaultMaxDepth + 16;
            var depthSb = new StringBuilder();
            depthSb.Append("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\">");
            for (var d = 0; d < bombDepth; d++) depthSb.Append("<n>");
            for (var d = 0; d < bombDepth; d++) depthSb.Append("</n>");
            depthSb.Append("</DTS:Executable>");
            var depthPath = Path.Combine(tempRoot, "depth.dtsx");
            File.WriteAllText(depthPath, depthSb.ToString(), Encoding.UTF8);
            var depthRejected = false;
            try { _ = DtsxHeaderScanner.ScanFileFromCanonicalRoot(canonicalRoot, "depth.dtsx"); }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.XmlDepthExceeded) { depthRejected = true; }
            check(depthRejected, "DtsxHeaderScanner rejects XML depth bomb with XmlDepthExceeded");

            // 3. Oversized file rejected via MaxCharacters limit.
            var smallLimit = new SsisXmlLimits(MaxCharacters: 128, MaxDepth: 64);
            var bigPath = Path.Combine(tempRoot, "big.dtsx");
            File.WriteAllText(bigPath, BuildRealisticDtsxXml(0, false), Encoding.UTF8);
            var sizeRejected = false;
            try { _ = DtsxHeaderScanner.ScanFileFromCanonicalRoot(canonicalRoot, "big.dtsx", new DtsxHeaderScanOptions(Limits: smallLimit)); }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.XmlTooLarge) { sizeRejected = true; }
            check(sizeRejected, "DtsxHeaderScanner enforces MaxCharacters ceiling with XmlTooLarge");

            // 3b. Root-encrypted <EncryptedData> drains full stream and rejects depth bombs & prohibited entities.
            var encDepthSb = new StringBuilder();
            encDepthSb.Append("<EncryptedData Type=\"http://www.w3.org/2001/04/xmlenc#Element\" xmlns=\"http://www.w3.org/2001/04/xmlenc#\">");
            for (var d = 0; d < bombDepth; d++) encDepthSb.Append("<n>");
            for (var d = 0; d < bombDepth; d++) encDepthSb.Append("</n>");
            encDepthSb.Append("</EncryptedData>");
            var encDepthPath = Path.Combine(tempRoot, "enc-depth.dtsx");
            File.WriteAllText(encDepthPath, encDepthSb.ToString(), Encoding.UTF8);
            var encDepthRejected = false;
            try { _ = DtsxHeaderScanner.ScanFileFromCanonicalRoot(canonicalRoot, "enc-depth.dtsx"); }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.XmlDepthExceeded) { encDepthRejected = true; }
            check(encDepthRejected, "Root <EncryptedData> drains XML stream and rejects depth bomb with XmlDepthExceeded");

            var encEntityPath = Path.Combine(tempRoot, "enc-entity.dtsx");
            File.WriteAllText(encEntityPath,
                "<EncryptedData Type=\"http://www.w3.org/2001/04/xmlenc#Element\" xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>&evil;</CipherValue></CipherData></EncryptedData>",
                Encoding.UTF8);
            var encEntityRejected = false;
            try { _ = DtsxHeaderScanner.ScanFileFromCanonicalRoot(canonicalRoot, "enc-entity.dtsx"); }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.XmlSecurityViolation) { encEntityRejected = true; }
            check(encEntityRejected, "Root <EncryptedData> drains XML stream and rejects prohibited entity reference with XmlSecurityViolation");

            // 4. Traversal (..) and .git rejected with PathViolation.
            var traversalRejected = false;
            try { _ = DtsxHeaderScanner.ScanFileFromCanonicalRoot(canonicalRoot, "../outside.dtsx"); }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.PathViolation) { traversalRejected = true; }
            check(traversalRejected, "DtsxHeaderScanner rejects parent traversal '..' with PathViolation");

            var gitDir = Path.Combine(tempRoot, ".git");
            Directory.CreateDirectory(gitDir);
            File.WriteAllText(Path.Combine(gitDir, "evil.dtsx"), "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" />", Encoding.UTF8);
            var gitRejected = false;
            try { _ = DtsxHeaderScanner.ScanFileFromCanonicalRoot(canonicalRoot, ".git/evil.dtsx"); }
            catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.PathViolation) { gitRejected = true; }
            check(gitRejected, "DtsxHeaderScanner rejects .git segment with PathViolation");

            // 5. Symlink escape (best-effort when OS permits symlink creation).
            var outsideFile = Path.Combine(outsideDir, "secret.dtsx");
            File.WriteAllText(outsideFile, "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" />", Encoding.UTF8);
            var symlinkPath = Path.Combine(tempRoot, "escape.dtsx");
            var createdLink = false;
            try
            {
                File.CreateSymbolicLink(symlinkPath, outsideFile);
                createdLink = true;
            }
            catch
            {
                // Unprivileged Windows without Developer Mode cannot create file symlinks; skip only symlink creation.
            }
            if (createdLink)
            {
                var symlinkRejected = false;
                try { _ = DtsxHeaderScanner.ScanFileFromCanonicalRoot(canonicalRoot, "escape.dtsx"); }
                catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.PathViolation) { symlinkRejected = true; }
                check(symlinkRejected, "DtsxHeaderScanner rejects escaping symlink with PathViolation");
            }
        }
        finally
        {
            TryDeleteDir(tempRoot);
            TryDeleteDir(outsideDir);
        }
    }

    private static async Task CheckCancellationPropagationAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"varia-ssis-perf-cancel-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            var dtprojPath = Path.Combine(tempRoot, "Cancel.dtproj");
            File.WriteAllText(Path.Combine(tempRoot, "Pkg_0000.dtsx"), BuildRealisticDtsxXml(0, false), Encoding.UTF8);
            File.WriteAllText(dtprojPath, BuildDtprojXml(
                "Cancel",
                "DontSaveSensitive",
                "          <SSIS:Package SSIS:Name=\"Pkg_0000.dtsx\" SSIS:EntryPoint=\"1\" />\n",
                string.Empty), Encoding.UTF8);

            using var cts = new CancellationTokenSource();
            cts.Cancel();

            var loadCancelled = false;
            try
            {
                _ = SsisProjectInspector.LoadProjectSummary("cancel-session", tempRoot, dtprojPath, "cancel-key", password: null, cancellationToken: cts.Token);
            }
            catch (OperationCanceledException)
            {
                loadCancelled = true;
            }
            check(loadCancelled, "LoadProjectSummary honors CancellationToken and throws OperationCanceledException");

            using var state = new SsisStudioWorkspaceState();
            var listHandler = new ListConnectionsHandler(state);
            var listParams = JsonSerializer.SerializeToElement(new
            {
                solutionSessionId = "cancel-session",
                rootPath = tempRoot,
                projectPath = dtprojPath,
                projectKey = "cancel-key"
            }, json);
            var listCancelled = false;
            try
            {
                _ = await listHandler.HandleAsync(listParams, json, cts.Token);
            }
            catch (OperationCanceledException)
            {
                listCancelled = true;
            }
            check(listCancelled, "ListConnectionsHandler honors CancellationToken and throws OperationCanceledException");
        }
        finally
        {
            TryDeleteDir(tempRoot);
        }
    }

    private static string BuildDtprojXml(string name, string protectionLevel, string packagesXml, string connectionsXml) =>
        $$"""
        <?xml version="1.0" encoding="utf-8"?>
        <Project xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
          <DeploymentModel>Project</DeploymentModel>
          <ProductVersion>17.0.1000.7</ProductVersion>
          <SchemaVersion>9.0.1.0</SchemaVersion>
          <ProjectGuid>{A1111111-1111-4111-8111-111111111111}</ProjectGuid>
          <Configurations>
            <Configuration>
              <Name>Development</Name>
              <Options>
                <TargetServerVersion>SQLServer2022</TargetServerVersion>
                <ProtectionLevel>{{protectionLevel}}</ProtectionLevel>
              </Options>
            </Configuration>
          </Configurations>
          <DeploymentModelSpecificContent>
            <Manifest>
              <SSIS:Project SSIS:ProtectionLevel="{{protectionLevel}}" xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="ID">{A1111111-1111-4111-8111-111111111111}</SSIS:Property>
                  <SSIS:Property SSIS:Name="Name">{{name}}</SSIS:Property>
                  <SSIS:Property SSIS:Name="TargetServerVersion">160</SSIS:Property>
                  <SSIS:Property SSIS:Name="FormatVersion">1</SSIS:Property>
                </SSIS:Properties>
                <SSIS:Packages>
        {{packagesXml}}        </SSIS:Packages>
                <SSIS:ConnectionManagers>
        {{connectionsXml}}        </SSIS:ConnectionManagers>
              </SSIS:Project>
            </Manifest>
          </DeploymentModelSpecificContent>
        </Project>
        """;

    private static string BuildProjectParamsXml() =>
        """
        <?xml version="1.0"?>
        <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
          <SSIS:Parameter SSIS:Name="BatchName">
            <SSIS:Properties>
              <SSIS:Property SSIS:Name="ID">{B1111111-1111-4111-8111-111111111111}</SSIS:Property>
              <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
              <SSIS:Property SSIS:Name="Value">NIGHTLY</SSIS:Property>
              <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
            </SSIS:Properties>
          </SSIS:Parameter>
        </SSIS:Parameters>
        """;

    private static string BuildConmgrXml(string name, int idx) =>
        $$"""
        <?xml version="1.0"?>
        <DTS:ConnectionManager xmlns:DTS="www.microsoft.com/SqlServer/Dts"
          DTS:ObjectName="{{name}}"
          DTS:DTSID="{C0000000-0000-4000-8000-{{idx:D12}}}"
          DTS:CreationName="OLEDB">
          <DTS:ObjectData>
            <DTS:ConnectionManager DTS:ConnectionString="Data Source=sql-prod-{{idx}}.contoso.local;Initial Catalog=Warehouse;Provider=MSOLEDBSQL.1;Integrated Security=SSPI;" />
          </DTS:ObjectData>
        </DTS:ConnectionManager>
        """;

    private static string BuildRealisticDtsxXml(
        int idx,
        bool omitProtectionLevel,
        string protectionLevel = "DontSaveSensitive",
        bool includeSensitivePassword = false)
    {
        var protAttr = omitProtectionLevel ? string.Empty : $" DTS:ProtectionLevel=\"{(protectionLevel == "DontSaveSensitive" ? "0" : protectionLevel == "EncryptSensitiveWithPassword" ? "2" : "3")}\"";
        var connStr = includeSensitivePassword
            ? $"Data Source=sql-{idx}.local;Initial Catalog=Sales;User ID=etl_user;Password=SuperSecretSqlPass_{idx};Provider=MSOLEDBSQL.1;"
            : $"Data Source=sql-{idx}.local;Initial Catalog=Sales;Provider=MSOLEDBSQL.1;Integrated Security=SSPI;";
        var sensitiveAttr = includeSensitivePassword ? " DTS:Sensitive=\"1\"" : string.Empty;

        var sb = new StringBuilder(140_000);
        sb.Append($$"""
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
              DTS:refId="Package"
              DTS:CreationName="Microsoft.Package"
              DTS:DTSID="{D0000000-0000-4000-8000-{{idx:D12}}}"
              DTS:ExecutableType="Microsoft.Package"
              DTS:ObjectName="Pkg_{{idx:D4}}"{{protAttr}}>
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager
                  DTS:refId="Package.ConnectionManagers[PkgSql_{{idx:D4}}]"
                  DTS:CreationName="OLEDB"
                  DTS:DTSID="{E1000000-0000-4000-8000-{{idx:D12}}}"
                  DTS:ObjectName="PkgSql_{{idx:D4}}">
                  <DTS:ObjectData>
                    <DTS:ConnectionManager{{sensitiveAttr}} DTS:ConnectionString="{{connStr}}" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
                <DTS:ConnectionManager
                  DTS:refId="Package.ConnectionManagers[PkgFlat_{{idx:D4}}]"
                  DTS:CreationName="FLATFILE"
                  DTS:DTSID="{E2000000-0000-4000-8000-{{idx:D12}}}"
                  DTS:ObjectName="PkgFlat_{{idx:D4}}">
                  <DTS:ObjectData>
                    <DTS:ConnectionManager DTS:ConnectionString="C:\data\extract_{{idx:D4}}.csv" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
              <DTS:Executables>
                <DTS:Executable
                  DTS:refId="Package\Prepare Stage"
                  DTS:CreationName="Microsoft.ExecuteSQLTask"
                  DTS:DTSID="{F1000000-0000-4000-8000-{{idx:D12}}}"
                  DTS:ExecutableType="Microsoft.ExecuteSQLTask"
                  DTS:ObjectName="Prepare Stage" />
                <DTS:Executable
                  DTS:refId="Package\Sequence Container"
                  DTS:CreationName="STOCK:SEQUENCE"
                  DTS:DTSID="{F2000000-0000-4000-8000-{{idx:D12}}}"
                  DTS:ExecutableType="STOCK:SEQUENCE"
                  DTS:ObjectName="Sequence Container">
                  <DTS:Executables>
                    <DTS:Executable
                      DTS:refId="Package\Sequence Container\Nested Child Task"
                      DTS:CreationName="Microsoft.ExecuteSQLTask"
                      DTS:DTSID="{F3000000-0000-4000-8000-{{idx:D12}}}"
                      DTS:ExecutableType="Microsoft.ExecuteSQLTask"
                      DTS:ObjectName="Nested Child Task" />
                  </DTS:Executables>
                </DTS:Executable>
                <DTS:Executable
                  DTS:refId="Package\Load Data Flow"
                  DTS:CreationName="Microsoft.Pipeline"
                  DTS:DTSID="{F4000000-0000-4000-8000-{{idx:D12}}}"
                  DTS:ExecutableType="Microsoft.Pipeline"
                  DTS:ObjectName="Load Data Flow">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" name="OLE DB Source" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" name="OLE DB Source Output">
                              <outputColumns>
            """);

        // Realistic ~120 KB pipeline metadata payload to test streaming skip performance.
        for (var col = 0; col < 500; col++)
        {
            sb.Append($"<outputColumn id=\"{100 + col}\" name=\"Col_{col:D3}\" dataType=\"wstr\" length=\"255\" lineageId=\"Package\\Load Data Flow\\OLE DB Source.Outputs[OLE DB Source Output].Columns[Col_{col:D3}]\" externalMetadataColumnId=\"{1000 + col}\" />\n");
        }

        sb.Append("""
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
              <DTS:DesignTimeProperties><![CDATA[<?xml version="1.0"?><Objects Version="8"><Package><LayoutInfo><GraphLayout Capacity="32" xmlns="clr-namespace:Microsoft.SqlServer.IntegrationServices.Designer.Model.Serialization;assembly=Microsoft.SqlServer.IntegrationServices.Graph"></GraphLayout></LayoutInfo></Package></Objects>]]></DTS:DesignTimeProperties>
            </DTS:Executable>
            """);
        return sb.ToString();
    }

    private static void TryDeleteDir(string path)
    {
        try
        {
            if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
        }
        catch
        {
            // Best-effort temp cleanup.
        }
    }
}
