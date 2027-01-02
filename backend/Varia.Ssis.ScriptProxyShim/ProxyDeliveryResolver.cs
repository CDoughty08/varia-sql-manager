using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;

namespace Varia.Ssis.ScriptProxyShim
{
    public enum ProxyDeliveryMode
    {
        /// <summary>Primary enterprise mode: pre-deployed read-only directory specified by <c>$Project::ProxyPath</c>.</summary>
        ProxyPath = 0,
        /// <summary>SHA-256 verified cache extraction into <c>VARIA_SSIS_PROXY_CACHE</c> with a CurrentUser-only Windows DACL.</summary>
        VerifiedCache = 1,
    }

    public sealed class ProxyDeliveryResult
    {
        public ProxyDeliveryResult(
            ProxyDeliveryMode mode,
            string workerAssemblyPath,
            string workerDirectory,
            string sha256Hex,
            bool fromCache)
        {
            Mode = mode;
            WorkerAssemblyPath = workerAssemblyPath;
            WorkerDirectory = workerDirectory;
            Sha256Hex = sha256Hex;
            FromCache = fromCache;
        }

        public ProxyDeliveryMode Mode { get; }
        public string WorkerAssemblyPath { get; }
        public string WorkerDirectory { get; }
        public string Sha256Hex { get; }
        public bool FromCache { get; }
    }

    /// <summary>
    /// Resolves Tier B proxy worker assemblies under both enterprise delivery modes:
    /// <list type="number">
    /// <item><c>$Project::ProxyPath</c>: pre-deployed read-only directory (WDAC/AppLocker &amp; SQL Agent friendly).</item>
    /// <item><c>VARIA_SSIS_PROXY_CACHE</c>: SHA-256 verified atomic extraction into a protected <c>CurrentUser</c>-only Windows DACL directory.</item>
    /// </list>
    /// </summary>
    public static class ProxyDeliveryResolver
    {
        public const string ProxyCacheEnvVar = "VARIA_SSIS_PROXY_CACHE";

        /// <summary>Computes lowercase SHA-256 hex digest of <paramref name="bytes"/>.</summary>
        public static string ComputeSha256Hex(byte[] bytes)
        {
            if (bytes == null) throw new ArgumentNullException(nameof(bytes));
            using (var sha = SHA256.Create())
            {
                return ToLowerHex(sha.ComputeHash(bytes));
            }
        }

        /// <summary>Computes lowercase SHA-256 hex digest of the file at <paramref name="filePath"/>.</summary>
        public static string ComputeFileSha256Hex(string filePath)
        {
            using (var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var sha = SHA256.Create())
            {
                return ToLowerHex(sha.ComputeHash(stream));
            }
        }

        /// <summary>
        /// Resolves a pre-deployed Tier B worker assembly from <c>$Project::ProxyPath</c>.
        /// Enforces safe filename containment and optional SHA-256 integrity verification.
        /// </summary>
        public static ProxyDeliveryResult ResolveFromProxyPath(
            string proxyDirectory,
            string entryAssemblyFileName,
            string? expectedSha256Hex = null)
        {
            if (string.IsNullOrWhiteSpace(proxyDirectory))
            {
                throw new ArgumentException("ProxyPath directory cannot be empty.", nameof(proxyDirectory));
            }
            ValidateSafeFileName(entryAssemblyFileName);

            var fullDir = Path.GetFullPath(proxyDirectory.Trim());
            if (!Directory.Exists(fullDir))
            {
                throw new DirectoryNotFoundException($"Tier B ProxyPath directory does not exist: '{fullDir}'.");
            }

            var candidate = Path.GetFullPath(Path.Combine(fullDir, entryAssemblyFileName));
            EnsurePathInsideDirectory(fullDir, candidate);
            if (!File.Exists(candidate))
            {
                throw new FileNotFoundException($"Tier B worker assembly '{entryAssemblyFileName}' was not found in ProxyPath '{fullDir}'.", candidate);
            }

            var actualHash = ComputeFileSha256Hex(candidate);
            if (!string.IsNullOrWhiteSpace(expectedSha256Hex)
                && !string.Equals(actualHash, expectedSha256Hex!.Trim(), StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException(
                    $"SHA-256 mismatch for pre-deployed Tier B worker '{entryAssemblyFileName}': expected {expectedSha256Hex}, actual {actualHash}.");
            }

            return new ProxyDeliveryResult(
                ProxyDeliveryMode.ProxyPath,
                candidate,
                fullDir,
                actualHash,
                fromCache: true);
        }

        /// <summary>Reads the local build's worker files without loading them into the SSIS AppDomain.</summary>
        public static ProxyDeliveryResult ExtractEmbeddedWorker(
            Assembly proxy, string entryAssemblyFileName, string expectedEntrySha256Hex, string? cacheRootOverride = null)
        {
            const string prefix = "Varia.Worker.";
            const int maxPayloadBytes = 32 * 1024 * 1024;
            var files = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
            long remaining = maxPayloadBytes;
            foreach (var resource in proxy.GetManifestResourceNames())
            {
                if (!resource.StartsWith(prefix, StringComparison.Ordinal)) continue;
                var name = resource.Substring(prefix.Length);
                ValidateSafeFileName(name);
                using (var stream = proxy.GetManifestResourceStream(resource)
                    ?? throw new InvalidDataException("Missing Tier B worker resource."))
                {
                    if (files.Count >= 256 || stream.Length > remaining)
                        throw new InvalidDataException("Tier B worker exceeds the local proxy resource limit.");
                    remaining -= stream.Length;
                    using (var reader = new BinaryReader(stream))
                    {
                        var bytes = reader.ReadBytes((int)stream.Length);
                        if (bytes.Length != stream.Length) throw new EndOfStreamException("Incomplete Tier B worker resource.");
                        files.Add(name, bytes);
                    }
                }
            }

            return ExtractToVerifiedCache(entryAssemblyFileName, files, expectedEntrySha256Hex, cacheRootOverride);
        }

        /// <summary>
        /// Extracts a set of embedded Tier B worker files (entry DLL + runtimeconfig/deps/dependencies) into
        /// <c>VARIA_SSIS_PROXY_CACHE</c> (or <paramref name="cacheRootOverride"/>), protecting the cache root with
        /// an explicit <c>CurrentUser</c>-only Windows <see cref="DirectorySecurity"/> DACL, verifying the SHA-256
        /// digest of the entry assembly BEFORE extraction AND on every cache hit, and publishing atomically via
        /// unique temp file + rename so concurrent Data Flow threads cannot race verification.
        /// </summary>
        public static ProxyDeliveryResult ExtractToVerifiedCache(
            string entryAssemblyFileName,
            IReadOnlyDictionary<string, byte[]> files,
            string expectedEntrySha256Hex,
            string? cacheRootOverride = null)
        {
            ValidateSafeFileName(entryAssemblyFileName);
            if (files == null || files.Count == 0)
            {
                throw new ArgumentException("At least one worker file must be provided for cache extraction.", nameof(files));
            }
            if (string.IsNullOrWhiteSpace(expectedEntrySha256Hex))
            {
                throw new ArgumentException("Expected SHA-256 digest is required for verified cache extraction.", nameof(expectedEntrySha256Hex));
            }

            var normalizedExpected = expectedEntrySha256Hex.Trim().ToLowerInvariant();
            if (normalizedExpected.Length != 64 || !IsLowerHex(normalizedExpected))
            {
                throw new ArgumentException("Expected SHA-256 digest must be 64 hexadecimal characters.", nameof(expectedEntrySha256Hex));
            }

            if (!files.TryGetValue(entryAssemblyFileName, out var entryBytes) || entryBytes == null || entryBytes.Length == 0)
            {
                throw new ArgumentException($"Entry assembly '{entryAssemblyFileName}' was not present in payload dictionary.", nameof(files));
            }

            var payloadHash = ComputeSha256Hex(entryBytes);
            if (!string.Equals(payloadHash, normalizedExpected, StringComparison.Ordinal))
            {
                throw new InvalidDataException(
                    $"Embedded Tier B worker payload failed SHA-256 verification before extraction: expected {normalizedExpected}, actual {payloadHash}.");
            }

            var cacheRoot = ResolveCacheRoot(cacheRootOverride);
            EnsureNotReparsePoint(cacheRoot);
            EnsureCurrentUserOnlyDirectory(cacheRoot);

            var versionDir = Path.GetFullPath(Path.Combine(cacheRoot, normalizedExpected));
            EnsurePathInsideDirectory(cacheRoot, versionDir);
            EnsureNotReparsePoint(versionDir);
            EnsureCurrentUserOnlyDirectory(versionDir);

            var entryTargetPath = Path.GetFullPath(Path.Combine(versionDir, entryAssemblyFileName));
            EnsurePathInsideDirectory(versionDir, entryTargetPath);
            EnsureNotReparsePoint(entryTargetPath);

            // Fast-path cache hit: re-verify entry assembly SHA-256 AND SHA-256 of EVERY companion file!
            if (File.Exists(entryTargetPath)
                && string.Equals(ComputeFileSha256Hex(entryTargetPath), normalizedExpected, StringComparison.Ordinal)
                && AllCompanionFilesVerified(versionDir, files))
            {
                return new ProxyDeliveryResult(
                    ProxyDeliveryMode.VerifiedCache,
                    entryTargetPath,
                    versionDir,
                    normalizedExpected,
                    fromCache: true);
            }

            // Write companion files first atomically with SHA-256 post-write verification, then atomically publish
            // the entry assembly last so readers checking entryTargetPath never observe partial/tampered companions.
            foreach (var pair in files)
            {
                if (string.Equals(pair.Key, entryAssemblyFileName, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                ValidateSafeFileName(pair.Key);
                var companionBytes = pair.Value ?? Array.Empty<byte>();
                var companionExpectedHash = ComputeSha256Hex(companionBytes);
                var target = Path.GetFullPath(Path.Combine(versionDir, pair.Key));
                EnsurePathInsideDirectory(versionDir, target);
                EnsureNotReparsePoint(target);
                WriteFileAtomically(target, companionBytes, companionExpectedHash);
            }

            WriteFileAtomically(entryTargetPath, entryBytes, normalizedExpected);

            // Re-verify entry assembly on disk after atomic publish.
            EnsureNotReparsePoint(entryTargetPath);
            var verifiedDiskHash = ComputeFileSha256Hex(entryTargetPath);
            if (!string.Equals(verifiedDiskHash, normalizedExpected, StringComparison.Ordinal))
            {
                throw new InvalidDataException(
                    $"Extracted Tier B worker '{entryAssemblyFileName}' failed post-write SHA-256 verification.");
            }

            return new ProxyDeliveryResult(
                ProxyDeliveryMode.VerifiedCache,
                entryTargetPath,
                versionDir,
                normalizedExpected,
                fromCache: false);
        }

        /// <summary>
        /// Creates <paramref name="directoryPath"/> if missing and applies an explicit protected
        /// <c>CurrentUser</c>-only Windows <see cref="DirectorySecurity"/> DACL (no inheritance, no <c>Deny Everyone</c>).
        /// </summary>
        public static DirectorySecurity CreateCurrentUserOnlyDirectorySecurity()
        {
            using (var identity = WindowsIdentity.GetCurrent())
            {
                var currentUser = identity?.User
                    ?? throw new InvalidOperationException("Unable to resolve current Windows user SID for cache directory DACL.");

                var security = new DirectorySecurity();
                security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
                security.AddAccessRule(new FileSystemAccessRule(
                    currentUser,
                    FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None,
                    AccessControlType.Allow));
                return security;
            }
        }

        public static void EnsureCurrentUserOnlyDirectory(string directoryPath)
        {
            var fullPath = Path.GetFullPath(directoryPath);
            EnsureNotReparsePoint(fullPath);
            if (Environment.OSVersion.Platform == PlatformID.Win32NT)
            {
                var security = CreateCurrentUserOnlyDirectorySecurity();
                if (!Directory.Exists(fullPath))
                {
                    Directory.CreateDirectory(fullPath, security);
                }
                else
                {
                    EnsureNotReparsePoint(fullPath);
                    Directory.SetAccessControl(fullPath, security);
                }
            }
            else
            {
                Directory.CreateDirectory(fullPath);
            }
        }

        public static string ResolveCacheRoot(string? overridePath = null)
        {
            if (!string.IsNullOrWhiteSpace(overridePath))
            {
                return Path.GetFullPath(overridePath!.Trim());
            }
            var fromEnv = Environment.GetEnvironmentVariable(ProxyCacheEnvVar)?.Trim();
            if (!string.IsNullOrEmpty(fromEnv))
            {
                return Path.GetFullPath(fromEnv);
            }
            var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(localAppData))
            {
                localAppData = Path.GetTempPath();
            }
            return Path.GetFullPath(Path.Combine(localAppData, "Varia", "SsisProxyCache"));
        }

        private static void EnsureNotReparsePoint(string path)
        {
            if (Directory.Exists(path) || File.Exists(path))
            {
                var attrs = File.GetAttributes(path);
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new UnauthorizedAccessException($"Refusing to use symlink or junction reparse point at '{path}'.");
                }
            }
        }

        private static bool AllCompanionFilesVerified(string versionDir, IReadOnlyDictionary<string, byte[]> files)
        {
            foreach (var pair in files)
            {
                ValidateSafeFileName(pair.Key);
                var full = Path.GetFullPath(Path.Combine(versionDir, pair.Key));
                EnsurePathInsideDirectory(versionDir, full);
                EnsureNotReparsePoint(full);
                if (!File.Exists(full)) return false;
                var expectedHash = ComputeSha256Hex(pair.Value ?? Array.Empty<byte>());
                if (!string.Equals(ComputeFileSha256Hex(full), expectedHash, StringComparison.Ordinal))
                {
                    return false;
                }
            }
            return true;
        }

        private static void WriteFileAtomically(string targetPath, byte[] bytes, string expectedSha256Hex)
        {
            EnsureNotReparsePoint(targetPath);
            var dir = Path.GetDirectoryName(targetPath)
                ?? throw new InvalidOperationException("Target file path has no parent directory.");
            var tempPath = Path.Combine(dir, "." + Path.GetFileName(targetPath) + "." + Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                using (var fs = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(flushToDisk: true);
                }

                if (File.Exists(targetPath))
                {
                    // Another concurrent Data Flow thread may have just published the exact same content-addressed file.
                    try
                    {
                        File.Replace(tempPath, targetPath, destinationBackupFileName: null, ignoreMetadataErrors: true);
                    }
                    catch (IOException)
                    {
                        if (!File.Exists(targetPath))
                        {
                            throw;
                        }
                        EnsureNotReparsePoint(targetPath);
                        var lockedHash = ComputeFileSha256Hex(targetPath);
                        if (!string.Equals(lockedHash, expectedSha256Hex, StringComparison.Ordinal))
                        {
                            throw new InvalidDataException(
                                $"Existing locked cache file '{Path.GetFileName(targetPath)}' failed SHA-256 verification (expected {expectedSha256Hex}, actual {lockedHash}).");
                        }
                    }
                }
                else
                {
                    try
                    {
                        File.Move(tempPath, targetPath);
                    }
                    catch (IOException)
                    {
                        if (!File.Exists(targetPath))
                        {
                            throw;
                        }
                        EnsureNotReparsePoint(targetPath);
                        var lockedHash = ComputeFileSha256Hex(targetPath);
                        if (!string.Equals(lockedHash, expectedSha256Hex, StringComparison.Ordinal))
                        {
                            throw new InvalidDataException(
                                $"Existing locked cache file '{Path.GetFileName(targetPath)}' failed SHA-256 verification (expected {expectedSha256Hex}, actual {lockedHash}).");
                        }
                    }
                }

                // Post-write verification for every published file (entry and companion).
                EnsureNotReparsePoint(targetPath);
                var actualHash = ComputeFileSha256Hex(targetPath);
                if (!string.Equals(actualHash, expectedSha256Hex, StringComparison.Ordinal))
                {
                    throw new InvalidDataException(
                        $"Cached proxy file '{Path.GetFileName(targetPath)}' failed post-write SHA-256 verification (expected {expectedSha256Hex}, actual {actualHash}).");
                }
            }
            finally
            {
                if (File.Exists(tempPath))
                {
                    try { File.Delete(tempPath); } catch (IOException) { } catch (UnauthorizedAccessException) { }
                }
            }
        }

        private static void ValidateSafeFileName(string fileName)
        {
            if (string.IsNullOrWhiteSpace(fileName)
                || fileName.IndexOfAny(new[] { '/', '\\', ':', '\0' }) >= 0
                || fileName == "."
                || fileName == ".."
                || fileName.Contains(".."))
            {
                throw new ArgumentException($"Unsafe proxy file name '{fileName}'.", nameof(fileName));
            }
        }

        private static void EnsurePathInsideDirectory(string rootDir, string candidatePath)
        {
            var normRoot = rootDir.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal)
                ? rootDir
                : rootDir + Path.DirectorySeparatorChar;
            if (!candidatePath.StartsWith(normRoot, StringComparison.OrdinalIgnoreCase))
            {
                throw new UnauthorizedAccessException($"Path '{candidatePath}' escapes directory '{rootDir}'.");
            }
        }

        private static string ToLowerHex(byte[] hash)
        {
            var chars = new char[hash.Length * 2];
            const string hex = "0123456789abcdef";
            for (var i = 0; i < hash.Length; i++)
            {
                chars[i * 2] = hex[hash[i] >> 4];
                chars[i * 2 + 1] = hex[hash[i] & 0x0F];
            }
            return new string(chars);
        }

        private static bool IsLowerHex(string value)
        {
            for (var i = 0; i < value.Length; i++)
            {
                var c = value[i];
                var ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
                if (!ok) return false;
            }
            return true;
        }
    }
}
