using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;

namespace Varia.Backend.Tests;

internal static class SsisCryptoChecks
{
    public const string Argument = "--ssis-crypto-checks";

    private const string FixturePassword = "FixturePass!2026";
    private const string FixtureLongUnicodePassword = "LongUnicodePass_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz_\u00E9\u65E5\u672C\u8A9E_2026!";

    public static void Run(Action<bool, string> check)
    {
        var crypto = SsisPasswordCryptoProvider.Instance;
        var fixtureDir = Path.Combine(GoldenText.Repository(), "tests", "fixtures", "ssis", "encrypted");

        CheckDefaultWiring(check);
        CheckGoldenDtsxFixtures(check, crypto, fixtureDir);
        CheckGoldenProjectFixtures(check, crypto, fixtureDir);
        CheckSensitiveValueAndPasswordEdgeCases(check, crypto, fixtureDir);
        CheckErrorCodesAndTamperMatrix(check, crypto, fixtureDir);
        CheckDecryptedPayloadXmlHardening(check);
        CheckCanonicalPreservationAndCleanGit(check, crypto);
        CheckAdversarialEdgeCases(check, crypto, fixtureDir);
    }

    private static void CheckDefaultWiring(Action<bool, string> check)
    {
        check(SsisPasswordCrypto.Default.IsImplemented
            && SsisPasswordCrypto.Default is SsisPasswordCryptoProvider,
            "SsisPasswordCrypto.Default is wired to the built-in cross-platform SsisPasswordCryptoProvider");
    }

    private static void CheckGoldenDtsxFixtures(Action<bool, string> check, SsisPasswordCryptoProvider crypto, string fixtureDir)
    {
        var cases = new (string FileName, string Password, SsisProtectionLevel Level, SsisCipherAlgorithm Algorithm)[]
        {
            ("dtsx-sensitive-aes256.dtsx", FixturePassword, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc),
            ("dtsx-all-aes256.dtsx", FixturePassword, SsisProtectionLevel.EncryptAllWithPassword, SsisCipherAlgorithm.Aes256Cbc),
            ("dtsx-sensitive-3des.dtsx", FixturePassword, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.TripleDesCbc),
            ("dtsx-all-3des.dtsx", FixturePassword, SsisProtectionLevel.EncryptAllWithPassword, SsisCipherAlgorithm.TripleDesCbc),
            ("dtsx-unicode-aes256.dtsx", FixtureLongUnicodePassword, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc),
            ("dtsx-unicode-3des.dtsx", FixtureLongUnicodePassword, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.TripleDesCbc),
        };

        foreach (var (fileName, password, level, algorithm) in cases)
        {
            var path = Path.Combine(fixtureDir, fileName);
            check(File.Exists(path), $"golden fixture exists: {fileName}");
            var encryptedXml = File.ReadAllText(path, Encoding.UTF8);

            // Ciphertext fixture must not expose plaintext sensitive values.
            check(!encryptedXml.Contains("DummyOleDbPass!2026", StringComparison.Ordinal)
                && !encryptedXml.Contains("DummyHttpPass!2026", StringComparison.Ordinal)
                && !encryptedXml.Contains("DummyPkgParam!2026", StringComparison.Ordinal)
                && !encryptedXml.Contains("482910", StringComparison.Ordinal),
                $"golden fixture {fileName} does not contain plaintext secrets");

            var decryptedXml = crypto.DecryptPackageXml(encryptedXml, password);
            var pkg = DtsxSerializer.Parse(decryptedXml);
            var apiParam = pkg.PackageParameters.SingleOrDefault(p => p.ObjectName == "SecretApiKey");
            var pinParam = pkg.PackageParameters.SingleOrDefault(p => p.ObjectName == "SecretPin");
            var batchParam = pkg.PackageParameters.SingleOrDefault(p => p.ObjectName == "BatchLabel");

            check(!decryptedXml.Contains("\r\n", StringComparison.Ordinal)
                && pkg.ProtectionLevel == level
                && apiParam is { Sensitive: true, Value: "DummyPkgParam!2026&<tag>", RawEncryptedElement: null }
                && pinParam is { Sensitive: true, Value: "482910", RawEncryptedElement: null }
                && batchParam is { Sensitive: false, Value: "2026-Q4" }
                && decryptedXml.Contains("DummyOleDbPass!2026", StringComparison.Ordinal)
                && decryptedXml.Contains("DummyHttpPass!2026", StringComparison.Ordinal),
                $"golden fixture {fileName} decrypts cleanly and exposes all sensitive parameters and connection passwords");

            // Round-trip re-encrypt with a fresh password using the same protection level & algorithm, then decrypt back.
            const string rotatedPassword = "RotatedRoundTrip!2026";
            var reEncrypted = crypto.EncryptPackageXml(decryptedXml, rotatedPassword, level, algorithm);
            check(!reEncrypted.Contains("\r\n", StringComparison.Ordinal)
                && !reEncrypted.Contains("DummyOleDbPass!2026", StringComparison.Ordinal)
                && !reEncrypted.Contains("DummyHttpPass!2026", StringComparison.Ordinal)
                && !reEncrypted.Contains("DummyPkgParam!2026", StringComparison.Ordinal)
                && !reEncrypted.Contains("482910", StringComparison.Ordinal)
                && reEncrypted.Contains(algorithm == SsisCipherAlgorithm.Aes256Cbc ? "#aes256-cbc" : "#tripledes-cbc", StringComparison.Ordinal),
                $"re-encrypted {fileName} hides all secrets with expected algorithm URI and LF endings");

            var roundTripped = crypto.DecryptPackageXml(reEncrypted, rotatedPassword);
            check(roundTripped == decryptedXml,
                $"re-encrypt/decrypt round-trip of {fileName} is byte-for-byte deterministic");
        }
    }

    private static void CheckGoldenProjectFixtures(Action<bool, string> check, SsisPasswordCryptoProvider crypto, string fixtureDir)
    {
        var projects = new (string BaseName, SsisProtectionLevel Level, SsisCipherAlgorithm Algorithm)[]
        {
            ("project-sensitive-aes256", SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc),
            ("project-all-aes256", SsisProtectionLevel.EncryptAllWithPassword, SsisCipherAlgorithm.Aes256Cbc),
            ("project-sensitive-3des", SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.TripleDesCbc),
            ("project-all-3des", SsisProtectionLevel.EncryptAllWithPassword, SsisCipherAlgorithm.TripleDesCbc),
        };

        foreach (var (baseName, level, algorithm) in projects)
        {
            var ispacPath = Path.Combine(fixtureDir, baseName + ".ispac");
            var subDir = Path.Combine(fixtureDir, baseName);
            check(File.Exists(ispacPath) && Directory.Exists(subDir), $"golden project fixture exists: {baseName}");

            // 1. Decrypt full .ispac archive
            SsisDecryptedIspac decryptedIspac;
            using (var fs = File.OpenRead(ispacPath))
            {
                decryptedIspac = crypto.DecryptIspac(fs, FixturePassword);
            }

            var ppDoc = ProjectParamsSerializer.Parse(decryptedIspac.ProjectParamsXml!);
            var secretProjParam = ppDoc.Parameters.SingleOrDefault(p => p.Name == "WarehouseSecretToken");
            var plainProjParam = ppDoc.Parameters.SingleOrDefault(p => p.Name == "EnvironmentName");
            var pkg = DtsxSerializer.Parse(decryptedIspac.Packages["MainLoad.dtsx"]);

            check(secretProjParam is { Sensitive: true, Value: "DummyProjSecret$2026&<xml>" }
                && plainProjParam is { Sensitive: false, Value: "Staging" }
                && decryptedIspac.ConnectionManagers["WarehouseDb.conmgr"].Contains("DummyProjConnPass%2026", StringComparison.Ordinal)
                && pkg.PackageParameters.Single(p => p.ObjectName == "SecretApiKey").Value == "DummyPkgParam!2026&<tag>"
                && decryptedIspac.Packages["MainLoad.dtsx"].Contains("DummyOleDbPass!2026", StringComparison.Ordinal),
                $"golden .ispac {baseName} decrypts manifest, Project.params, WarehouseDb.conmgr, and MainLoad.dtsx");

            // 2. Loose Project.params, WarehouseDb.conmgr, @Project.manifest, and .dtproj files
            var rawParamsXml = File.ReadAllText(Path.Combine(subDir, "Project.params"), Encoding.UTF8);
            var rawConmgrXml = File.ReadAllText(Path.Combine(subDir, "WarehouseDb.conmgr"), Encoding.UTF8);
            var rawManifestXml = File.ReadAllText(Path.Combine(subDir, "@Project.manifest"), Encoding.UTF8);
            var rawDtprojXml = File.ReadAllText(Path.Combine(subDir, baseName + ".dtproj"), Encoding.UTF8);

            check(!rawParamsXml.Contains("DummyProjSecret", StringComparison.Ordinal)
                && !rawConmgrXml.Contains("DummyProjConnPass", StringComparison.Ordinal)
                && !rawManifestXml.Contains("DummyPkgParam", StringComparison.Ordinal)
                && !rawDtprojXml.Contains("DummyPkgParam", StringComparison.Ordinal),
                $"loose encrypted project files for {baseName} do not expose plaintext secrets");

            // For EncryptSensitiveWithPassword, also verify ProjectParamsSerializer -> DecryptSensitiveValue(Value, pw, Salt, IV)
            if (level == SsisProtectionLevel.EncryptSensitiveWithPassword)
            {
                var parsedEncryptedParams = ProjectParamsSerializer.Parse(rawParamsXml);
                var encParam = parsedEncryptedParams.Parameters.Single(p => p.Name == "WarehouseSecretToken");
                var decryptedVal = crypto.DecryptSensitiveValue(encParam.Value!, FixturePassword, encParam.Salt, encParam.Iv);
                check(decryptedVal == "DummyProjSecret$2026&<xml>",
                    $"ProjectParamsSerializer + DecryptSensitiveValue recovers sensitive parameter for {baseName}");
            }

            var decParams = crypto.DecryptProjectParamsXml(rawParamsXml, FixturePassword);
            var decConmgr = crypto.DecryptConnectionManagerXml(rawConmgrXml, FixturePassword);
            var decManifest = crypto.DecryptProjectManifestXml(rawManifestXml, FixturePassword);
            var decDtproj = crypto.DecryptDtprojXml(rawDtprojXml, FixturePassword);

            check(ProjectParamsSerializer.Parse(decParams).Parameters.Single(p => p.Name == "WarehouseSecretToken").Value == "DummyProjSecret$2026&<xml>"
                && decConmgr.Contains("DummyProjConnPass%2026", StringComparison.Ordinal)
                && decManifest.Contains("DummyPkgParam!2026&amp;&lt;tag&gt;", StringComparison.Ordinal)
                && decDtproj.Contains("DummyPkgParam!2026&amp;&lt;tag&gt;", StringComparison.Ordinal)
                && crypto.TryVerifyProjectPassword(rawManifestXml, FixturePassword)
                && crypto.TryVerifyProjectPassword(rawDtprojXml, FixturePassword)
                && !crypto.TryVerifyProjectPassword(rawManifestXml, "WrongPassword!999")
                && !crypto.TryVerifyProjectPassword(rawDtprojXml, "WrongPassword!999"),
                $"loose Project.params, .conmgr, @Project.manifest, and .dtproj decrypt and verify passwords for {baseName}");

            // 3. Re-encrypt .dtproj and .ispac round-trip with new password
            const string newProjectPw = "NewProjectPass#2026";
            var reEncDtproj = crypto.EncryptDtprojXml(decDtproj, newProjectPw, level, algorithm);
            check(!reEncDtproj.Contains("DummyPkgParam", StringComparison.Ordinal)
                && crypto.TryVerifyProjectPassword(reEncDtproj, newProjectPw)
                && !crypto.TryVerifyProjectPassword(reEncDtproj, FixturePassword)
                && crypto.DecryptDtprojXml(reEncDtproj, newProjectPw).Contains("DummyPkgParam!2026&amp;&lt;tag&gt;", StringComparison.Ordinal),
                $".dtproj encrypt/decrypt/verify round-trip passes for {baseName}");

            using var outIspac = new MemoryStream();
            crypto.CreateEncryptedIspac(decryptedIspac, outIspac, newProjectPw, level, algorithm);
            outIspac.Position = 0;
            var reDecryptedIspac = crypto.DecryptIspac(outIspac, newProjectPw);
            check(ProjectParamsSerializer.Parse(reDecryptedIspac.ProjectParamsXml!).Parameters.Single(p => p.Name == "WarehouseSecretToken").Value == "DummyProjSecret$2026&<xml>"
                && reDecryptedIspac.ConnectionManagers["WarehouseDb.conmgr"].Contains("DummyProjConnPass%2026", StringComparison.Ordinal)
                && DtsxSerializer.Parse(reDecryptedIspac.Packages["MainLoad.dtsx"]).PackageParameters.Single(p => p.ObjectName == "SecretApiKey").Value == "DummyPkgParam!2026&<tag>",
                $".ispac CreateEncryptedIspac -> DecryptIspac round-trip passes for {baseName}");
        }
    }

    private static void CheckSensitiveValueAndPasswordEdgeCases(Action<bool, string> check, SsisPasswordCryptoProvider crypto, string fixtureDir)
    {
        string[] plaintexts =
        [
            "",
            "simple-secret",
            "xml-chars <&>\"' !@#$%^&*()",
            "unicode-\u00E9-\u65E5\u672C\u8A9E-\U0001F510",
            "line1\r\nline2\nline3",
            new string('A', 4096),
        ];

        string[] passwords =
        [
            "x",
            new string('p', 64),
            new string('q', 65),
            new string('z', 256),
            FixtureLongUnicodePassword,
        ];

        foreach (var algorithm in new[] { SsisCipherAlgorithm.Aes256Cbc, SsisCipherAlgorithm.TripleDesCbc })
        {
            foreach (var pt in plaintexts)
            {
                var enc1 = crypto.EncryptSensitiveValue(pt, FixturePassword, algorithm);
                var enc2 = crypto.EncryptSensitiveValue(pt, FixturePassword, algorithm);
                var dec1 = crypto.DecryptSensitiveValue(enc1.CiphertextBase64, FixturePassword, enc1.SaltBase64, enc1.IvBase64);
                var dec2 = crypto.DecryptSensitiveValue(enc2.CiphertextBase64, FixturePassword, enc2.SaltBase64, enc2.IvBase64);

                check(enc1.Algorithm == algorithm
                    && dec1 == pt
                    && dec2 == pt
                    && enc1.SaltBase64 != enc2.SaltBase64
                    && enc1.IvBase64 != enc2.IvBase64
                    && enc1.CiphertextBase64 != enc2.CiphertextBase64,
                    $"EncryptSensitiveValue/DecryptSensitiveValue round-trip ({algorithm}, len={pt.Length}) with fresh Salt/IV");
            }

            foreach (var pw in passwords)
            {
                var enc = crypto.EncryptSensitiveValue("edge-secret-value", pw, algorithm);
                var dec = crypto.DecryptSensitiveValue(enc.CiphertextBase64, pw, enc.SaltBase64, enc.IvBase64);
                check(dec == "edge-secret-value", $"password edge case (len={pw.Length}, {algorithm}) round-trips cleanly");
            }
        }

        // Verify DecryptSensitiveValue accepts XML snippets (<EncryptedData> and <SSIS:Property> / <DTS:Password>).
        var dtsxDoc = SsisXml.Parse(File.ReadAllText(Path.Combine(fixtureDir, "dtsx-sensitive-aes256.dtsx"), Encoding.UTF8));
        var encDataNode = dtsxDoc.Descendants(SsisNamespaces.XmlEnc + "EncryptedData").First();
        var decFromEncData = crypto.DecryptSensitiveValue(encDataNode.ToString(SaveOptions.DisableFormatting), FixturePassword);
        check(!string.IsNullOrEmpty(decFromEncData)
            && (decFromEncData == "DummyOleDbPass!2026" || decFromEncData == "DummyHttpPass!2026" || decFromEncData == "DummyPkgParam!2026&<tag>"),
            "DecryptSensitiveValue directly decrypts an <EncryptedData> XML element");

        var paramsDoc = SsisXml.Parse(File.ReadAllText(Path.Combine(fixtureDir, "project-sensitive-aes256", "Project.params"), Encoding.UTF8));
        var ssisPropNode = paramsDoc.Descendants(SsisNamespaces.Ssis + "Property")
            .First(e => e.Attribute(SsisNamespaces.Ssis + "Name")?.Value == "Value" && e.Attribute(SsisNamespaces.Ssis + "Sensitive")?.Value == "1");
        check(crypto.DecryptSensitiveValue(ssisPropNode.ToString(SaveOptions.DisableFormatting), FixturePassword) == "DummyProjSecret$2026&<xml>",
            "DecryptSensitiveValue directly decrypts an <SSIS:Property> XML element");

        var conmgrDoc = SsisXml.Parse(File.ReadAllText(Path.Combine(fixtureDir, "project-sensitive-3des", "WarehouseDb.conmgr"), Encoding.UTF8));
        var dtsPwNode = conmgrDoc.Descendants(SsisNamespaces.Dts + "Password").First();
        check(crypto.DecryptSensitiveValue(dtsPwNode.ToString(SaveOptions.DisableFormatting), FixturePassword) == "DummyProjConnPass%2026",
            "DecryptSensitiveValue directly decrypts a 3DES <DTS:Password> XML element");
    }

    private static void CheckErrorCodesAndTamperMatrix(Action<bool, string> check, SsisPasswordCryptoProvider crypto, string fixtureDir)
    {
        const string secretMarker = "NEVER_LEAK_WRONG_PW_987654";
        var sensAes = File.ReadAllText(Path.Combine(fixtureDir, "dtsx-sensitive-aes256.dtsx"), Encoding.UTF8);
        var allAes = File.ReadAllText(Path.Combine(fixtureDir, "dtsx-all-aes256.dtsx"), Encoding.UTF8);
        var all3Des = File.ReadAllText(Path.Combine(fixtureDir, "dtsx-all-3des.dtsx"), Encoding.UTF8);
        var paramsAes = File.ReadAllText(Path.Combine(fixtureDir, "project-sensitive-aes256", "Project.params"), Encoding.UTF8);

        // 1. Empty password rejected deterministically on all methods
        check(ThrowsCode(() => crypto.DecryptPackageXml(sensAes, ""), SsisCryptoErrorCodes.InvalidPassword, secretMarker)
            && ThrowsCode(() => crypto.EncryptPackageXml("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"/>", "", SsisProtectionLevel.EncryptAllWithPassword), SsisCryptoErrorCodes.InvalidPassword, secretMarker)
            && ThrowsCode(() => crypto.DecryptSensitiveValue("AAAA", "", "c2FsdA==", "MTIzNDU2Nzg="), SsisCryptoErrorCodes.InvalidPassword, secretMarker)
            && ThrowsCode(() => crypto.EncryptSensitiveValue("plain", ""), SsisCryptoErrorCodes.InvalidPassword, secretMarker)
            && ThrowsCode(() => crypto.DecryptProjectParamsXml(paramsAes, ""), SsisCryptoErrorCodes.InvalidPassword, secretMarker),
            "empty password throws deterministic SSIS_INVALID_PASSWORD across all crypto APIs");

        // 2. Wrong password rejected with SSIS_INVALID_PASSWORD without leaking password or secrets
        check(ThrowsCode(() => crypto.DecryptPackageXml(sensAes, secretMarker), SsisCryptoErrorCodes.InvalidPassword, secretMarker, "DummyOleDbPass")
            && ThrowsCode(() => crypto.DecryptPackageXml(allAes, secretMarker), SsisCryptoErrorCodes.InvalidPassword, secretMarker, "DummyOleDbPass")
            && ThrowsCode(() => crypto.DecryptPackageXml(all3Des, secretMarker), SsisCryptoErrorCodes.InvalidPassword, secretMarker, "DummyOleDbPass")
            && ThrowsCode(() => crypto.DecryptProjectParamsXml(paramsAes, secretMarker), SsisCryptoErrorCodes.InvalidPassword, secretMarker, "DummyProjSecret"),
            "wrong password throws deterministic SSIS_INVALID_PASSWORD without leaking password or plaintext");

        // 3. Tampered ciphertext, salt, IV, and padding rejection
        var encVal = crypto.EncryptSensitiveValue("tamper-target-secret", FixturePassword, SsisCipherAlgorithm.Aes256Cbc);
        var ctBytes = Convert.FromBase64String(encVal.CiphertextBase64);
        ctBytes[^1] ^= 0x01; // flip padding byte
        var tamperedPadCt = Convert.ToBase64String(ctBytes);
        var ctBytes2 = Convert.FromBase64String(encVal.CiphertextBase64);
        ctBytes2[0] ^= 0x80; // flip first block byte
        var tamperedFirstBlockCt = Convert.ToBase64String(ctBytes2);
        var saltBytes = Convert.FromBase64String(encVal.SaltBase64);
        saltBytes[0] ^= 0xFF;
        var tamperedSalt = Convert.ToBase64String(saltBytes);
        var ivBytes = Convert.FromBase64String(encVal.IvBase64);
        ivBytes[0] ^= 0xFF;
        var tamperedIv = Convert.ToBase64String(ivBytes);

        check(ThrowsCode(() => crypto.DecryptSensitiveValue(tamperedPadCt, FixturePassword, encVal.SaltBase64, encVal.IvBase64), SsisCryptoErrorCodes.InvalidPassword, "tamper-target")
            && ThrowsCode(() => crypto.DecryptSensitiveValue(tamperedFirstBlockCt, FixturePassword, encVal.SaltBase64, encVal.IvBase64), SsisCryptoErrorCodes.InvalidPassword, "tamper-target")
            && ThrowsCode(() => crypto.DecryptSensitiveValue(tamperedSalt, FixturePassword, encVal.SaltBase64, encVal.IvBase64), SsisCryptoErrorCodes.InvalidEncryptedPayload)
            && ThrowsCode(() => crypto.DecryptSensitiveValue(encVal.CiphertextBase64, FixturePassword, tamperedSalt, encVal.IvBase64), SsisCryptoErrorCodes.InvalidPassword, "tamper-target")
            && ThrowsCode(() => crypto.DecryptSensitiveValue(encVal.CiphertextBase64, FixturePassword, encVal.SaltBase64, tamperedIv), SsisCryptoErrorCodes.InvalidPassword, "tamper-target"),
            "tampered padding, ciphertext block, salt, and IV are deterministically rejected");

        // 4. Missing/invalid Salt, IV, and Ciphertext structural errors
        check(ThrowsCode(() => crypto.DecryptSensitiveValue(encVal.CiphertextBase64, FixturePassword, null, encVal.IvBase64), SsisCryptoErrorCodes.InvalidSalt)
            && ThrowsCode(() => crypto.DecryptSensitiveValue(encVal.CiphertextBase64, FixturePassword, "!!!not-base64!!!", encVal.IvBase64), SsisCryptoErrorCodes.InvalidSalt)
            && ThrowsCode(() => crypto.DecryptSensitiveValue(encVal.CiphertextBase64, FixturePassword, encVal.SaltBase64, null), SsisCryptoErrorCodes.InvalidIv)
            && ThrowsCode(() => crypto.DecryptSensitiveValue(encVal.CiphertextBase64, FixturePassword, encVal.SaltBase64, Convert.ToBase64String(new byte[12])), SsisCryptoErrorCodes.InvalidIv)
            && ThrowsCode(() => crypto.DecryptSensitiveValue("not-base64!!!", FixturePassword, encVal.SaltBase64, encVal.IvBase64), SsisCryptoErrorCodes.InvalidEncryptedPayload)
            && ThrowsCode(() => crypto.DecryptSensitiveValue(Convert.ToBase64String(new byte[10]), FixturePassword, encVal.SaltBase64, encVal.IvBase64), SsisCryptoErrorCodes.InvalidEncryptedPayload),
            "missing/malformed Salt, IV, and ciphertext produce deterministic structured error codes");

        // 5. Mismatched IV attribute vs embedded IV prefix in <EncryptedData>
        var mismatchDoc = SsisXml.Parse(allAes);
        var fakeIv = Convert.ToBase64String(new byte[16]);
        mismatchDoc.Root!.SetAttributeValue("IV", fakeIv);
        check(ThrowsCode(() => crypto.DecryptPackageXml(mismatchDoc.ToString(), FixturePassword), SsisCryptoErrorCodes.InvalidIv),
            "<EncryptedData> rejects IV attribute that mismatches CipherValue IV prefix");

        // 6. Unsupported algorithm URI and enum
        var badAlgDoc = SsisXml.Parse(allAes);
        badAlgDoc.Root!.Element(SsisNamespaces.XmlEnc + "EncryptionMethod")!.SetAttributeValue("Algorithm", "http://www.w3.org/2001/04/xmlenc#aes128-cbc");
        check(ThrowsCode(() => crypto.DecryptPackageXml(badAlgDoc.ToString(), FixturePassword), SsisCryptoErrorCodes.UnsupportedAlgorithm)
            && ThrowsCode(() => crypto.EncryptSensitiveValue("secret", FixturePassword, (SsisCipherAlgorithm)99), SsisCryptoErrorCodes.UnsupportedAlgorithm),
            "unsupported cipher algorithm URI and enum throw deterministic SSIS_UNSUPPORTED_ALGORITHM");

        // 7. Unsupported protection levels (DontSaveSensitive, UserKey, ServerStorage, and DPAPI markers)
        const string plainMinimal = """<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="0" />""";
        const string syntheticUserKeyAll = """<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="4" Encrypted="1">U1lOVEhFVElDX0RQQRBJ</DTS:Executable>""";
        const string syntheticUserKeySens = """<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"><DTS:Property DTS:Name="ParameterValue" Encrypted="1">U1lOVEhFVElDX0RQQRBJ</DTS:Property></DTS:Executable>""";
        check(ThrowsCode(() => crypto.EncryptPackageXml(plainMinimal, FixturePassword, SsisProtectionLevel.DontSaveSensitive), SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            && ThrowsCode(() => crypto.EncryptPackageXml(plainMinimal, FixturePassword, SsisProtectionLevel.EncryptSensitiveWithUserKey), SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            && ThrowsCode(() => crypto.EncryptPackageXml(plainMinimal, FixturePassword, SsisProtectionLevel.EncryptAllWithUserKey), SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            && ThrowsCode(() => crypto.EncryptPackageXml(plainMinimal, FixturePassword, SsisProtectionLevel.ServerStorage), SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            && ThrowsCode(() => crypto.DecryptPackageXml(syntheticUserKeyAll, FixturePassword), SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            && ThrowsCode(() => crypto.DecryptPackageXml(syntheticUserKeySens, FixturePassword), SsisCryptoErrorCodes.UnsupportedProtectionLevel),
            "non-password and DPAPI UserKey protection levels throw deterministic SSIS_UNSUPPORTED_PROTECTION_LEVEL");

        // 8. VerifyProjectPassword rejects manifests without PasswordVerifier or encrypted body
        const string unencryptedManifest = """<SSIS:Project SSIS:ProtectionLevel="EncryptSensitiveWithPassword" xmlns:SSIS="www.microsoft.com/SqlServer/SSIS"><SSIS:Properties><SSIS:Property SSIS:Name="Name">NoVerifier</SSIS:Property></SSIS:Properties></SSIS:Project>""";
        check(ThrowsCode(() => crypto.VerifyProjectPassword(unencryptedManifest, FixturePassword), SsisCryptoErrorCodes.InvalidEncryptedPayload),
            "VerifyProjectPassword refuses manifests missing PasswordVerifier");

        // 9. .ispac ZIP traversal & corrupt archive refusal
        using (var traversalZip = new MemoryStream())
        {
            using (var archive = new ZipArchive(traversalZip, ZipArchiveMode.Create, leaveOpen: true))
            {
                var entry = archive.CreateEntry("../escape.dtsx");
                using var sw = new StreamWriter(entry.Open());
                sw.Write("<x/>");
            }
            traversalZip.Position = 0;
            check(ThrowsCode(() => crypto.DecryptIspac(traversalZip, FixturePassword), SsisErrorCodes.PathViolation),
                "DecryptIspac refuses ZIP path traversal entries");
        }

        using (var corruptZip = new MemoryStream(Encoding.UTF8.GetBytes("not-a-zip-archive")))
        {
            check(ThrowsCode(() => crypto.DecryptIspac(corruptZip, FixturePassword), SsisErrorCodes.InvalidFormat),
                "DecryptIspac refuses corrupt non-ZIP streams");
        }

        using (var dupZip = new MemoryStream())
        {
            using (var archive = new ZipArchive(dupZip, ZipArchiveMode.Create, leaveOpen: true))
            {
                var e1 = archive.CreateEntry("@Project.manifest");
                using (var sw = new StreamWriter(e1.Open())) sw.Write(unencryptedManifest);
                var e2 = archive.CreateEntry("@project.manifest");
                using (var sw = new StreamWriter(e2.Open())) sw.Write(unencryptedManifest);
            }
            dupZip.Position = 0;
            check(ThrowsCode(() => crypto.DecryptIspac(dupZip, FixturePassword), SsisErrorCodes.InvalidFormat),
                "DecryptIspac refuses duplicate archive entries");
        }

        // 10. Double-encryption refusal (already-encrypted XML must be decrypted before re-encrypting)
        var rawConmgr = File.ReadAllText(Path.Combine(fixtureDir, "project-sensitive-aes256", "WarehouseDb.conmgr"), Encoding.UTF8);
        var rawManifest = File.ReadAllText(Path.Combine(fixtureDir, "project-sensitive-aes256", "@Project.manifest"), Encoding.UTF8);
        check(ThrowsCode(() => crypto.EncryptPackageXml(sensAes, FixturePassword, SsisProtectionLevel.EncryptSensitiveWithPassword), SsisCryptoErrorCodes.InvalidEncryptedPayload)
            && ThrowsCode(() => crypto.EncryptProjectParamsXml(paramsAes, FixturePassword, SsisProtectionLevel.EncryptSensitiveWithPassword), SsisCryptoErrorCodes.InvalidEncryptedPayload)
            && ThrowsCode(() => crypto.EncryptConnectionManagerXml(rawConmgr, FixturePassword, SsisProtectionLevel.EncryptSensitiveWithPassword), SsisCryptoErrorCodes.InvalidEncryptedPayload)
            && ThrowsCode(() => crypto.EncryptProjectManifestXml(rawManifest, FixturePassword, SsisProtectionLevel.EncryptSensitiveWithPassword), SsisCryptoErrorCodes.InvalidEncryptedPayload),
            "encrypt methods refuse already-encrypted SSIS XML instead of mixing ciphertexts");
    }

    private static void CheckDecryptedPayloadXmlHardening(Action<bool, string> check)
    {
        var strictCrypto = new SsisPasswordCryptoProvider(new SsisXmlLimits(MaxCharacters: 4096, MaxDepth: 16, MaxCharactersFromEntities: 1));
        const string pw = "HardeningPass!2026";

        // Helper that crafts a validly encrypted AES-256 <EncryptedData> and raw PKCS7 payload around arbitrary inner XML.
        static (string EncDataXml, string CtBase64, string SaltBase64, string IvBase64) CraftValidAesPayloads(string rawInnerXml, string password)
        {
            var pwBytes = Encoding.UTF8.GetBytes(password);
            var salt = RandomNumberGenerator.GetBytes(8);
            var iv = RandomNumberGenerator.GetBytes(16);
            var key = Rfc2898DeriveBytes.Pbkdf2(pwBytes, salt, 1000, HashAlgorithmName.SHA1, 32);

            // 1. ISO 10126 for <EncryptedData>
            var plainBytes = Encoding.UTF8.GetBytes(rawInnerXml);
            var padLen = 16 - (plainBytes.Length % 16);
            var paddedIso = new byte[plainBytes.Length + padLen];
            plainBytes.CopyTo(paddedIso, 0);
            paddedIso[^1] = (byte)padLen;
            var ctIso = new byte[paddedIso.Length];
            using (var aes = Aes.Create())
            {
                aes.Key = key;
                aes.EncryptCbc(paddedIso, iv, ctIso, PaddingMode.None);
            }
            var cv = new byte[iv.Length + ctIso.Length];
            iv.CopyTo(cv, 0);
            ctIso.CopyTo(cv, iv.Length);
            var saltB64 = Convert.ToBase64String(salt);
            var ivB64 = Convert.ToBase64String(iv);
            var encData = $"""<EncryptedData Type="http://www.w3.org/2001/04/xmlenc#Element" Salt="{saltB64}" IV="{ivB64}" xmlns="http://www.w3.org/2001/04/xmlenc#"><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc" /><CipherData><CipherValue>{Convert.ToBase64String(cv)}</CipherValue></CipherData></EncryptedData>""";

            // 2. PKCS7 for DecryptSensitiveValue
            var ctPkcs7 = new byte[paddedIso.Length];
            using (var aes = Aes.Create())
            {
                aes.Key = key;
                aes.EncryptCbc(plainBytes, iv, ctPkcs7, PaddingMode.PKCS7);
            }

            return (encData, Convert.ToBase64String(ctPkcs7), saltB64, ivB64);
        }

        // 1. Smuggled XXE DOCTYPE inside valid ciphertext
        const string xxePayload = """<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><DTS:Password xmlns:DTS="www.microsoft.com/SqlServer/Dts">&xxe;</DTS:Password>""";
        var xxe = CraftValidAesPayloads(xxePayload, pw);
        check(ThrowsCode(() => strictCrypto.DecryptPackageXml(xxe.EncDataXml, pw), SsisErrorCodes.XmlSecurityViolation)
            && ThrowsCode(() => strictCrypto.DecryptSensitiveValue(xxe.CtBase64, pw, xxe.SaltBase64, xxe.IvBase64), SsisErrorCodes.XmlSecurityViolation),
            "XXE DOCTYPE smuggled inside valid encrypted payload is refused with SSIS_XML_SECURITY_VIOLATION");

        // 2. Smuggled custom entity reference inside valid ciphertext
        const string entityPayload = """<DTS:Password xmlns:DTS="www.microsoft.com/SqlServer/Dts">&evil;</DTS:Password>""";
        var entity = CraftValidAesPayloads(entityPayload, pw);
        check(ThrowsCode(() => strictCrypto.DecryptSensitiveValue(entity.CtBase64, pw, entity.SaltBase64, entity.IvBase64), SsisErrorCodes.XmlSecurityViolation),
            "custom entity reference smuggled inside valid encrypted payload is refused with SSIS_XML_SECURITY_VIOLATION");

        // 3. Smuggled XML depth bomb inside valid ciphertext
        var deepSb = new StringBuilder();
        for (var i = 0; i < 24; i++) deepSb.Append("<a>");
        deepSb.Append("boom");
        for (var i = 0; i < 24; i++) deepSb.Append("</a>");
        var deep = CraftValidAesPayloads(deepSb.ToString(), pw);
        check(ThrowsCode(() => strictCrypto.DecryptPackageXml(deep.EncDataXml, pw), SsisErrorCodes.XmlDepthExceeded)
            && ThrowsCode(() => strictCrypto.DecryptSensitiveValue(deep.CtBase64, pw, deep.SaltBase64, deep.IvBase64), SsisErrorCodes.XmlDepthExceeded),
            "XML depth bomb smuggled inside valid encrypted payload is refused with SSIS_XML_DEPTH_EXCEEDED");

        // 4. Smuggled oversized XML payload exceeding MaxCharacters
        var hugePayload = "<DTS:Password xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\">" + new string('X', 5000) + "</DTS:Password>";
        var huge = CraftValidAesPayloads(hugePayload, pw);
        check(ThrowsCode(() => strictCrypto.DecryptSensitiveValue(huge.CtBase64, pw, huge.SaltBase64, huge.IvBase64), SsisErrorCodes.XmlTooLarge),
            "oversized XML smuggled inside valid encrypted payload is refused with SSIS_XML_TOO_LARGE");
    }

    private static void CheckCanonicalPreservationAndCleanGit(Action<bool, string> check, SsisPasswordCryptoProvider crypto)
    {
        const string sampleDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable
              xmlns:DTS="www.microsoft.com/SqlServer/Dts"
              xmlns:Vendor="urn:vendor:custom-ssis"
              DTS:refId="Package"
              DTS:CreationName="Microsoft.Package"
              DTS:DTSID="{11111111-1111-1111-1111-111111111111}"
              DTS:ExecutableType="Microsoft.Package"
              DTS:ObjectName="VendorAndLayoutPkg"
              DTS:ProtectionLevel="0">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager
                  DTS:refId="Package.ConnectionManagers[InlineCredDb]"
                  DTS:CreationName="OLEDB"
                  DTS:DTSID="{22222222-2222-2222-2222-222222222222}"
                  DTS:ObjectName="InlineCredDb">
                  <DTS:ObjectData>
                    <DTS:ConnectionManager
                      DTS:ConnectionString="Data Source=sql.example.invalid;User ID=etl;Password=&quot;Inline;Secret!42&quot;;Initial Catalog=Stage;Provider=MSOLEDBSQL.1;" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
              <DTS:PackageParameters>
                <DTS:PackageParameter
                  DTS:DataType="8"
                  DTS:DTSID="{33333333-3333-3333-3333-333333333333}"
                  DTS:ObjectName="Token"
                  DTS:Sensitive="True">
                  <DTS:Property DTS:DataType="8" DTS:Name="ParameterValue">TokenSecret!99</DTS:Property>
                </DTS:PackageParameter>
              </DTS:PackageParameters>
              <DTS:Executables>
                <DTS:Executable
                  DTS:refId="Package\ThirdPartyTask"
                  DTS:CreationName="Vendor.SuperTask"
                  DTS:DTSID="{44444444-4444-4444-4444-444444444444}"
                  DTS:ExecutableType="Vendor.SuperTask"
                  DTS:ObjectName="ThirdPartyTask">
                  <DTS:ObjectData>
                    <Vendor:SuperConfig mode="fast">
                      <!-- Keep vendor comment -->
                      <Vendor:Formula><![CDATA[x < y && z > 0]]></Vendor:Formula>
                    </Vendor:SuperConfig>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
              <DTS:DesignTimeProperties><![CDATA[<Objects Version="8" />]]></DTS:DesignTimeProperties>
            </DTS:Executable>
            """;

        foreach (var level in new[] { SsisProtectionLevel.EncryptSensitiveWithPassword, SsisProtectionLevel.EncryptAllWithPassword })
        {
            var enc = crypto.EncryptPackageXml(sampleDtsx, "PreservePass!2026", level, SsisCipherAlgorithm.Aes256Cbc);
            check(!enc.Contains("Inline;Secret!42", StringComparison.Ordinal)
                && !enc.Contains("TokenSecret!99", StringComparison.Ordinal),
                $"inline connection password and sensitive parameter are encrypted ({level})");

            var dec = crypto.DecryptPackageXml(enc, "PreservePass!2026");
            var pkg = DtsxSerializer.Parse(dec);
            var cleanGit = DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit, stripSensitive: false);
            var mixedTeam = DtsxSerializer.Write(pkg, DtsxSaveMode.MixedTeam, stripSensitive: false);

            check(dec.Contains("Inline;Secret!42", StringComparison.Ordinal)
                && pkg.PackageParameters.Single(p => p.ObjectName == "Token").Value == "TokenSecret!99"
                && cleanGit.Contains("Vendor:SuperConfig", StringComparison.Ordinal)
                && cleanGit.Contains("Keep vendor comment", StringComparison.Ordinal)
                && cleanGit.Contains("<![CDATA[x < y && z > 0]]>", StringComparison.Ordinal)
                && cleanGit.Contains("{44444444-4444-4444-4444-444444444444}", StringComparison.Ordinal)
                && !cleanGit.Contains("DesignTimeProperties", StringComparison.Ordinal)
                && mixedTeam.Contains("DesignTimeProperties", StringComparison.Ordinal)
                && cleanGit == DtsxSerializer.Write(DtsxSerializer.Parse(cleanGit), DtsxSaveMode.CleanGit, stripSensitive: false),
                $"encrypt/decrypt preserves inline passwords, unknown 3rd-party DTS:ObjectData, Clean Git Mode, and Mixed-Team Mode ({level})");
        }
    }

    private static void CheckAdversarialEdgeCases(Action<bool, string> check, SsisPasswordCryptoProvider crypto, string fixtureDir)
    {
        const string pw = "AdversarialPass!2026";

        // 1. Sensitive child ParameterValue without parent DTS:Sensitive, sensitive DTS:Variable / VariableValue,
        //    inline Password= alongside existing DTS:Password, and extraction/encryption of AccountKey (P0-04).
        const string edgeDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:DTSID="{11111111-0000-0000-0000-000000000001}" DTS:ObjectName="EdgePkg" DTS:ProtectionLevel="0">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[DualPwCm]" DTS:CreationName="OLEDB" DTS:DTSID="{11111111-0000-0000-0000-000000000002}" DTS:ObjectName="DualPwCm">
                  <DTS:ObjectData>
                    <DTS:ConnectionManager DTS:ConnectionString="Data Source=sql.invalid;User ID=u;Password=InlineLeak!1;AccountKey=KeepAccountKey!77;Initial Catalog=Db;">
                      <DTS:Password DTS:Name="Password" Sensitive="1">ExistingNodePass!2</DTS:Password>
                    </DTS:ConnectionManager>
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
                <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[AccountKeyCm]" DTS:CreationName="OLEDB" DTS:DTSID="{11111111-0000-0000-0000-000000000003}" DTS:ObjectName="AccountKeyCm">
                  <DTS:ObjectData>
                    <DTS:ConnectionManager DTS:ConnectionString="Data Source=sql.invalid;User ID=u;Pwd=ExtractedPwd!3;AccountKey=KeepAccountKey!88;" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
              <DTS:PackageParameters>
                <DTS:PackageParameter DTS:DataType="8" DTS:DTSID="{11111111-0000-0000-0000-000000000004}" DTS:ObjectName="ChildOnlySensitiveParam">
                  <DTS:Property DTS:DataType="8" DTS:Name="ParameterValue" DTS:Sensitive="1">ChildSensParamSecret!4</DTS:Property>
                </DTS:PackageParameter>
              </DTS:PackageParameters>
              <DTS:Variables>
                <DTS:Variable DTS:DTSID="{11111111-0000-0000-0000-000000000005}" DTS:Namespace="User" DTS:ObjectName="ParentSensVar" DTS:Sensitive="True">
                  <DTS:VariableValue DTS:DataType="8">ParentSensVarSecret!5</DTS:VariableValue>
                </DTS:Variable>
                <DTS:Variable DTS:DTSID="{11111111-0000-0000-0000-000000000006}" DTS:Namespace="User" DTS:ObjectName="ChildSensVar">
                  <DTS:VariableValue DTS:DataType="8" DTS:Sensitive="1">ChildSensVarSecret!6</DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
            </DTS:Executable>
            """;

        var encSens = crypto.EncryptPackageXml(edgeDtsx, pw, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        check(!encSens.Contains("InlineLeak!1", StringComparison.Ordinal)
            && !encSens.Contains("ExistingNodePass!2", StringComparison.Ordinal)
            && !encSens.Contains("ExtractedPwd!3", StringComparison.Ordinal)
            && !encSens.Contains("ChildSensParamSecret!4", StringComparison.Ordinal)
            && !encSens.Contains("ParentSensVarSecret!5", StringComparison.Ordinal)
            && !encSens.Contains("ChildSensVarSecret!6", StringComparison.Ordinal)
            && !encSens.Contains("KeepAccountKey!77", StringComparison.Ordinal)
            && !encSens.Contains("KeepAccountKey!88", StringComparison.Ordinal)
            && encSens.Contains("Initial Catalog=Db", StringComparison.Ordinal)
            && encSens.Contains("User ID=u", StringComparison.Ordinal),
            "EncryptSensitiveWithPassword encrypts child-sensitive parameters, sensitive variables, inline passwords, and AccountKey without stripping non-sensitive keys");

        var decSens = crypto.DecryptPackageXml(encSens, pw);
        var decPkg = DtsxSerializer.Parse(decSens);
        check(decSens.Contains("InlineLeak!1", StringComparison.Ordinal)
            && !decSens.Contains("ExistingNodePass!2", StringComparison.Ordinal)
            && decSens.Contains("ExtractedPwd!3", StringComparison.Ordinal)
            && decSens.Contains("KeepAccountKey!77", StringComparison.Ordinal)
            && decSens.Contains("KeepAccountKey!88", StringComparison.Ordinal)
            && decSens.Contains("Initial Catalog=Db", StringComparison.Ordinal)
            && decPkg.PackageParameters.Single(p => p.ObjectName == "ChildOnlySensitiveParam") is { Sensitive: true, Value: "ChildSensParamSecret!4" }
            && decPkg.Variables.Single(v => v.ObjectName == "ParentSensVar") is { Sensitive: true, Value: "ParentSensVarSecret!5", RawEncryptedElement: null }
            && decPkg.Variables.Single(v => v.ObjectName == "ChildSensVar") is { Sensitive: true, Value: "ChildSensVarSecret!6", RawEncryptedElement: null },
            "DecryptPackageXml recovers child-sensitive parameters, sensitive variables, and updated inline connection secrets");

        // 2. Nested <EncryptedData> inside a wrapper carrying DTS:Salt/DTS:IV (per DtsxPackage.cs:849-855) decrypts cleanly
        var wrappedDoc = SsisXml.Parse(encSens);
        var varValWrapper = wrappedDoc.Descendants(SsisNamespaces.Dts + "VariableValue").First();
        varValWrapper.SetAttributeValue(SsisNamespaces.Dts + "Salt", "d3JhcFNhbHQ=");
        varValWrapper.SetAttributeValue(SsisNamespaces.Dts + "IV", "d3JhcElWMDEyMzQ1Njc4OQ==");
        var decWrapped = crypto.DecryptPackageXml(wrappedDoc.ToString(), pw);
        var decWrappedPkg = DtsxSerializer.Parse(decWrapped);
        check(decWrappedPkg.Variables.Single(v => v.ObjectName == "ParentSensVar") is { Sensitive: true, Value: "ParentSensVarSecret!5", Salt: null, Iv: null, RawEncryptedElement: null },
            "DecryptPackageXml decrypts <EncryptedData> nested inside a DTS:Salt/DTS:IV wrapper without failing");

        // 3. Manifest without <SSIS:Properties> gets <SSIS:Properties> + PasswordVerifier created on encrypt
        const string minimalManifest = """<SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS"><SSIS:Packages /></SSIS:Project>""";
        var encMinimalManifest = crypto.EncryptProjectManifestXml(minimalManifest, pw, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        check(crypto.TryVerifyProjectPassword(encMinimalManifest, pw)
            && !crypto.TryVerifyProjectPassword(encMinimalManifest, "WrongPass!999"),
            "EncryptProjectManifestXml creates <SSIS:Properties> and PasswordVerifier when manifest omits <SSIS:Properties>");

        // 4. .ispac entry validation (reserved device names, .git, trailing dot/space, wildcards, control chars, duplicate keys, missing manifest)
        foreach (var badEntry in new[] { ".git/config", "CON.dtsx", "CON .dtsx", "COM0.dtsx", "LPT0.dtsx", "bad*name.dtsx", "sub/aux.conmgr", "pkg.dtsx ", "pkg.dtsx.", "sub /pkg.dtsx", "sub./pkg.dtsx", "bad\0name.dtsx", "bad\nname.dtsx", "dir/", "sub/." })
        {
            var badContent = new SsisDecryptedIspac(
                minimalManifest,
                null,
                new Dictionary<string, string>(),
                new Dictionary<string, string> { [badEntry] = edgeDtsx });
            using var msBad = new MemoryStream();
            check(ThrowsCode(() => crypto.CreateEncryptedIspac(badContent, msBad, pw, SsisProtectionLevel.EncryptSensitiveWithPassword), SsisErrorCodes.PathViolation),
                $"CreateEncryptedIspac rejects unsafe entry name '{badEntry.Replace("\0", "\\0").Replace("\n", "\\n")}'");
        }

        // Case-insensitive duplicate key in CreateEncryptedIspac
        var dupContent = new SsisDecryptedIspac(
            minimalManifest,
            null,
            new Dictionary<string, string>(StringComparer.Ordinal) { ["Conn.conmgr"] = "<DTS:ConnectionManager xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" />", ["conn.conmgr"] = "<DTS:ConnectionManager xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" />" },
            new Dictionary<string, string>());
        using (var msDup = new MemoryStream())
        {
            check(ThrowsCode(() => crypto.CreateEncryptedIspac(dupContent, msDup, pw, SsisProtectionLevel.EncryptSensitiveWithPassword), SsisErrorCodes.InvalidFormat),
                "CreateEncryptedIspac rejects case-insensitive duplicate entry names");
        }

        // EncryptIspac requires @Project.manifest and normalizes backslash entry names
        using (var noManifestZip = new MemoryStream())
        {
            using (var archive = new ZipArchive(noManifestZip, ZipArchiveMode.Create, leaveOpen: true))
            {
                var entry = archive.CreateEntry("OnlyPkg.dtsx");
                using var sw = new StreamWriter(entry.Open());
                sw.Write(edgeDtsx);
            }
            noManifestZip.Position = 0;
            using var outMs = new MemoryStream();
            check(ThrowsCode(() => crypto.EncryptIspac(noManifestZip, outMs, pw, SsisProtectionLevel.EncryptSensitiveWithPassword), SsisErrorCodes.InvalidFormat),
                "EncryptIspac refuses source archives missing @Project.manifest");
        }

        using (var backslashZip = new MemoryStream())
        {
            using (var archive = new ZipArchive(backslashZip, ZipArchiveMode.Create, leaveOpen: true))
            {
                using (var sw = new StreamWriter(archive.CreateEntry("@Project.manifest").Open())) sw.Write(minimalManifest);
                using (var sw = new StreamWriter(archive.CreateEntry(@"sub\Pkg.dtsx").Open())) sw.Write(edgeDtsx);
            }
            backslashZip.Position = 0;
            using var encOut = new MemoryStream();
            crypto.EncryptIspac(backslashZip, encOut, pw, SsisProtectionLevel.EncryptSensitiveWithPassword);
            encOut.Position = 0;
            using (var verifyZip = new ZipArchive(encOut, ZipArchiveMode.Read, leaveOpen: true))
            {
                check(verifyZip.Entries.Any(e => e.FullName == "sub/Pkg.dtsx"),
                    "EncryptIspac normalizes entry names to forward slashes");
            }
            encOut.Position = 0;
            var decBackslash = crypto.DecryptIspac(encOut, pw);
            check(decBackslash.Packages.ContainsKey("sub/Pkg.dtsx"),
                "EncryptIspac -> DecryptIspac round-trips normalized subpath packages");
        }

        // 5. Unpaired UTF-16 surrogate password & invalid XML 1.0 characters in EncryptSensitiveValue
        check(ThrowsCode(() => crypto.EncryptSensitiveValue("ok", "\uD800"), SsisCryptoErrorCodes.InvalidPassword)
            && ThrowsCode(() => crypto.EncryptSensitiveValue("secret\0null", pw), SsisErrorCodes.InvalidFormat, "secret")
            && ThrowsCode(() => crypto.EncryptSensitiveValue("secret\x01ctrl", pw), SsisErrorCodes.InvalidFormat, "secret")
            && ThrowsCode(() => crypto.EncryptSensitiveValue("secret\uD800surr", pw), SsisErrorCodes.InvalidFormat, "secret"),
            "invalid surrogate passwords throw SSIS_INVALID_PASSWORD and invalid XML 1.0 chars throw SSIS_INVALID_FORMAT without leaking plaintext");

        // 6. DecryptSensitiveValue mismatch checks on non-<EncryptedData> XML snippets & DPAPI Encrypted="True" refusal
        var paramsDoc = SsisXml.Parse(File.ReadAllText(Path.Combine(fixtureDir, "project-sensitive-aes256", "Project.params"), Encoding.UTF8));
        var ssisPropXml = paramsDoc.Descendants(SsisNamespaces.Ssis + "Property")
            .First(e => e.Attribute(SsisNamespaces.Ssis + "Name")?.Value == "Value" && e.Attribute(SsisNamespaces.Ssis + "Sensitive")?.Value == "1")
            .ToString(SaveOptions.DisableFormatting);
        var mismatchedSalt = Convert.ToBase64String(new byte[8]);
        var mismatchedIv = Convert.ToBase64String(new byte[16]);
        check(ThrowsCode(() => crypto.DecryptSensitiveValue(ssisPropXml, FixturePassword, mismatchedSalt, null), SsisCryptoErrorCodes.InvalidSalt)
            && ThrowsCode(() => crypto.DecryptSensitiveValue(ssisPropXml, FixturePassword, null, mismatchedIv), SsisCryptoErrorCodes.InvalidIv),
            "DecryptSensitiveValue rejects mismatched caller Salt/IV on non-<EncryptedData> XML snippets");

        const string dpapiTrueXml = """<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="4" Encrypted="True">U1lOVEhFVElDX0RQQRBJ</DTS:Executable>""";
        check(ThrowsCode(() => crypto.DecryptPackageXml(dpapiTrueXml, pw), SsisCryptoErrorCodes.UnsupportedProtectionLevel),
            "HasDpapiEncryptedMarker rejects Encrypted=\"True\" with SSIS_UNSUPPORTED_PROTECTION_LEVEL");

        // 7. Line-wrapped base64 ciphertext accepted in DecryptSensitiveValue
        var encWrapped = crypto.EncryptSensitiveValue("line-wrapped-base64-secret-value-0123456789", pw, SsisCipherAlgorithm.Aes256Cbc);
        var folded = string.Join("\r\n", Enumerable.Range(0, (encWrapped.CiphertextBase64.Length + 31) / 32)
            .Select(i => encWrapped.CiphertextBase64.Substring(i * 32, Math.Min(32, encWrapped.CiphertextBase64.Length - i * 32))));
        check(crypto.DecryptSensitiveValue(folded, pw, encWrapped.SaltBase64, encWrapped.IvBase64) == "line-wrapped-base64-secret-value-0123456789",
            "DecryptSensitiveValue accepts line-wrapped base64 ciphertext cleanly");

        // 8. UI-510 (#1738): Newly edited inline connection passwords and sensitive attributes replace existing <DTS:Password>/sensitive children instead of being discarded
        const string pkgWithStaleAndEditedInlinePw = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="InlinePwEditPkg" DTS:ProtectionLevel="0">
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager DTS:ObjectName="OleDbConn" DTS:CreationName="OLEDB" DTS:DTSID="{10101010-1010-1010-1010-101010101010}">
                  <DTS:ObjectData>
                    <DTS:ConnectionManager DTS:ConnectionString="Data Source=sql.example;User ID=sa;Password=FreshInlinePass!2026;Initial Catalog=AppDb;">
                      <DTS:Password DTS:Name="Password" Sensitive="1">StaleOldPass!1999</DTS:Password>
                      <DTS:Password DTS:Name="ProxyPassword" Sensitive="1">KeepSiblingProxy!77</DTS:Password>
                    </DTS:ConnectionManager>
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
                <DTS:ConnectionManager DTS:ObjectName="FtpAndHttpConn" DTS:CreationName="FTP" DTS:DTSID="{20202020-2020-2020-2020-202020202020}">
                  <DTS:ObjectData>
                    <DTS:FtpConnection DTS:ServerName="ftp.example" DTS:ServerPassword="FreshFtpPass!2026">
                      <DTS:ServerPassword DTS:Name="ServerPassword" Sensitive="1">StaleFtpPass!1999</DTS:ServerPassword>
                    </DTS:FtpConnection>
                    <DTS:HttpConnection DTS:ServerURL="https://api.example" DTS:Password="FreshHttpPass!2026">
                      <DTS:Password DTS:Name="Password" Sensitive="1">StaleHttpPass!1999</DTS:Password>
                      <DTS:Password DTS:Name="ProxyPassword" Sensitive="1">KeepHttpProxy!88</DTS:Password>
                    </DTS:HttpConnection>
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
            </DTS:Executable>
            """;

        var encEditedPkg = crypto.EncryptPackageXml(pkgWithStaleAndEditedInlinePw, pw, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        check(!encEditedPkg.Contains("FreshInlinePass!2026", StringComparison.Ordinal)
            && !encEditedPkg.Contains("StaleOldPass!1999", StringComparison.Ordinal)
            && !encEditedPkg.Contains("FreshFtpPass!2026", StringComparison.Ordinal)
            && !encEditedPkg.Contains("StaleFtpPass!1999", StringComparison.Ordinal)
            && !encEditedPkg.Contains("FreshHttpPass!2026", StringComparison.Ordinal)
            && !encEditedPkg.Contains("StaleHttpPass!1999", StringComparison.Ordinal),
            "UI-510: EncryptPackageXml leaves zero plaintext inline or stale secrets in ciphertext");

        var decEditedPkg = crypto.DecryptPackageXml(encEditedPkg, pw);
        var decEditedDoc = SsisXml.Parse(decEditedPkg);
        var decOleDbInner = decEditedDoc.Descendants(SsisNamespaces.Dts + "ConnectionManager")
            .First(e => e.Attribute(SsisNamespaces.Dts + "ObjectName")?.Value == "OleDbConn")
            .Descendants(SsisNamespaces.Dts + "ConnectionManager").First();
        var decPrimaryPwNodes = decOleDbInner.Elements(SsisNamespaces.Dts + "Password")
            .Where(e => string.Equals(e.Attribute(SsisNamespaces.Dts + "Name")?.Value, "Password", StringComparison.OrdinalIgnoreCase)).ToList();
        var decProxyPwNode = decOleDbInner.Elements(SsisNamespaces.Dts + "Password")
            .FirstOrDefault(e => string.Equals(e.Attribute(SsisNamespaces.Dts + "Name")?.Value, "ProxyPassword", StringComparison.OrdinalIgnoreCase));
        check(decPrimaryPwNodes.Count == 1
            && decPrimaryPwNodes[0].Value == "FreshInlinePass!2026"
            && decProxyPwNode?.Value == "KeepSiblingProxy!77"
            && !decEditedPkg.Contains("StaleOldPass!1999", StringComparison.Ordinal),
            "UI-510: Newly edited inline ConnectionString password replaces existing <DTS:Password> while preserving sibling ProxyPassword");

        var decFtpNode = decEditedDoc.Descendants(SsisNamespaces.Dts + "FtpConnection").First();
        var decFtpPwNodes = decFtpNode.Elements(SsisNamespaces.Dts + "ServerPassword").ToList();
        var decHttpNode = decEditedDoc.Descendants(SsisNamespaces.Dts + "HttpConnection").First();
        var decHttpPrimaryPw = decHttpNode.Elements(SsisNamespaces.Dts + "Password")
            .Where(e => string.Equals(e.Attribute(SsisNamespaces.Dts + "Name")?.Value, "Password", StringComparison.OrdinalIgnoreCase)).ToList();
        var decHttpProxyPw = decHttpNode.Elements(SsisNamespaces.Dts + "Password")
            .FirstOrDefault(e => string.Equals(e.Attribute(SsisNamespaces.Dts + "Name")?.Value, "ProxyPassword", StringComparison.OrdinalIgnoreCase));
        check(decFtpPwNodes.Count == 1
            && decFtpPwNodes[0].Value == "FreshFtpPass!2026"
            && decHttpPrimaryPw.Count == 1
            && decHttpPrimaryPw[0].Value == "FreshHttpPass!2026"
            && decHttpProxyPw?.Value == "KeepHttpProxy!88"
            && !decEditedPkg.Contains("StaleFtpPass!1999", StringComparison.Ordinal)
            && !decEditedPkg.Contains("StaleHttpPass!1999", StringComparison.Ordinal),
            "UI-510: Newly edited sensitive attributes replace existing child elements while preserving unrelated sibling secrets");

        const string conmgrWithStaleAndEditedPw = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:ConnectionManager xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="SharedDb" DTS:CreationName="OLEDB" DTS:DTSID="{30303030-3030-3030-3030-303030303030}">
              <DTS:ObjectData>
                <DTS:ConnectionManager DTS:ConnectionString="Data Source=sql.example;User ID=sa;Pwd=FreshConmgrPass!55;">
                  <DTS:Password DTS:Name="Password" Sensitive="1">StaleConmgrPass!11</DTS:Password>
                </DTS:ConnectionManager>
              </DTS:ObjectData>
            </DTS:ConnectionManager>
            """;
        var encEditedConmgr = crypto.EncryptConnectionManagerXml(conmgrWithStaleAndEditedPw, pw, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        var decEditedConmgr = crypto.DecryptConnectionManagerXml(encEditedConmgr, pw);
        var decConmgrPwNodes = SsisXml.Parse(decEditedConmgr).Descendants(SsisNamespaces.Dts + "Password").ToList();
        check(decConmgrPwNodes.Count == 1
            && decConmgrPwNodes[0].Value == "FreshConmgrPass!55"
            && !decEditedConmgr.Contains("StaleConmgrPass!11", StringComparison.Ordinal),
            "UI-510: EncryptConnectionManagerXml replaces stale <DTS:Password> when inline Pwd= is edited");

        const string mixedCaseAttrXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:ConnectionManager xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="MixedFtp" DTS:CreationName="FTP" DTS:DTSID="{40404040-4040-4040-4040-404040404040}">
              <DTS:ObjectData>
                <DTS:FtpConnection DTS:ServerName="ftp.example" DTS:serverPassword="MixedCaseFtp!2026">
                  <DTS:ServerPassword DTS:Name="ServerPassword" Sensitive="1">OldMixedFtp!1999</DTS:ServerPassword>
                </DTS:FtpConnection>
              </DTS:ObjectData>
            </DTS:ConnectionManager>
            """;
        var encMixed = crypto.EncryptConnectionManagerXml(mixedCaseAttrXml, pw, SsisProtectionLevel.EncryptSensitiveWithPassword, SsisCipherAlgorithm.Aes256Cbc);
        var decMixed = crypto.DecryptConnectionManagerXml(encMixed, pw);
        var decMixedFtpNodes = SsisXml.Parse(decMixed).Descendants(SsisNamespaces.Dts + "ServerPassword").ToList();
        check(decMixedFtpNodes.Count == 1
            && decMixedFtpNodes[0].Value == "MixedCaseFtp!2026"
            && !decMixed.Contains("OldMixedFtp!1999", StringComparison.Ordinal),
            "UI-510: Mixed-case DTS:serverPassword emits canonical <DTS:ServerPassword> and replaces stale child");
    }

    private static bool ThrowsCode(Action action, string expectedCode, params string[] forbiddenSubstrings)
    {
        try
        {
            action();
            return false;
        }
        catch (SsisCoreException error)
        {
            if (error.Code != expectedCode)
            {
                return false;
            }
            foreach (var forbidden in forbiddenSubstrings)
            {
                if (error.Message.Contains(forbidden, StringComparison.Ordinal))
                {
                    return false;
                }
            }
            return true;
        }
    }
}
