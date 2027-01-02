using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text;
using System.Xml.Linq;

namespace Varia.Ssis.Core.Scripts;

public sealed record TierASharedLibraryInfo(
    string SourceRelativePath,
    string AssemblyName,
    string TargetFramework,
    string StagedProjectPath,
    int SourceFileCount);

public sealed record TierAStagingRequest(
    string SolutionRoot,
    string StagingRoot,
    string SourcePath,
    SsisTargetServerVersion TargetServerVersion,
    string? PackagePath = null,
    DtsxPackage? Package = null,
    string? TargetId = null,
    SsisReferenceDiscoveryOptions? ReferenceOptions = null,
    IReadOnlyList<string>? NuGetPackageSources = null,
    string? PreCachedILRepackExePath = null,
    string? VstaProjectNameOverride = null,
    SsisTargetServerVersion? TargetServerVersionOverride = null,
    VariaScriptBinding? ScriptBinding = null);

public sealed record TierAStagingResult(
    string StagingDir,
    string ProjectFilePath,
    string NuGetConfigPath,
    string OutputDir,
    string VstaProjectName,
    string TargetBand,
    string ReferenceSourceKind,
    IReadOnlyList<string> MissingReferences,
    IReadOnlyList<TierASharedLibraryInfo> SharedLibraries,
    bool UsesILRepack,
    IReadOnlyList<string> Warnings);

public sealed record SsisScriptBuildWarning(
    string Code,
    string Kind,
    string AssemblyName,
    string RelativePath,
    string Message);

public sealed record TierABuildInspectionResult(
    string OutputAssemblyPath,
    string AssemblyName,
    byte[] AssemblyBytes,
    IReadOnlyList<string> EmbeddedDependencies,
    IReadOnlyList<SsisScriptBuildWarning> Warnings);

/// <summary>
/// Pure-.NET Tier A (<c>net472</c>) ephemeral project stager and post-build PE output inspector.
/// Never spawns <c>dotnet</c>/MSBuild or loads untrusted user assemblies into the backend CLR:
/// <c>ScriptBuildRunner</c> in Electron Main executes <c>dotnet restore</c>/<c>dotnet build</c>.
/// </summary>
public static class TierAProjectStager
{
    public const string NativeOrMixedDllWarningCode = "NATIVE_OR_MIXED_DLL_DETECTED";
    public const string EmbeddedResourcePrefix = "Varia.EmbeddedDeps.";

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    private static readonly HashSet<string> KnownNativeFileNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.Data.SqlClient.SNI.dll",
        "Microsoft.Data.SqlClient.SNI.x64.dll",
        "Microsoft.Data.SqlClient.SNI.x86.dll",
        "Microsoft.Data.SqlClient.SNI.arm64.dll",
        "e_sqlite3.dll",
        "libe_sqlite3.so",
        "libe_sqlite3.dylib",
        "SQLite.Interop.dll",
    };

    /// <summary>
    /// Stages an ephemeral, MSBuild-hardened Tier A (<c>net472</c>) build directory with explicit
    /// <c>NuGet.config</c>, Varia-generated <c>.csproj</c>, embedded-resource <c>AssemblyResolve</c>
    /// bootstrapper, regenerated wrapper files, and validated solution-local shared C# class libraries
    /// (<c>netstandard2.0</c> / <c>net472</c>).
    /// </summary>
    public static TierAStagingResult Stage(TierAStagingRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);

        var canonicalSolutionRoot = SsisPathGuard.CanonicalizeRoot(request.SolutionRoot);
        Directory.CreateDirectory(request.StagingRoot);
        var canonicalStagingRoot = SsisPathGuard.CanonicalizeRoot(request.StagingRoot);

        var (manifest, sources) = ExternalizedScriptStore.ReadExternalFolder(canonicalSolutionRoot, request.SourcePath);

        var effectiveBinding = request.ScriptBinding;
        if (effectiveBinding is null && request.Package is not null && !string.IsNullOrWhiteSpace(request.PackagePath) && !string.IsNullOrWhiteSpace(request.TargetId))
        {
            effectiveBinding = ExternalizedScriptStore.TryLoadScriptBinding(canonicalSolutionRoot, request.PackagePath, request.Package, request.TargetId);
        }

        DtsxExecutable? locatedTask = null;
        DtsxPipelineComponent? locatedComp = null;
        List<DtsxVariable>? locatedVars = null;
        string? packageVstaName = null;
        if (request.Package is not null && !string.IsNullOrWhiteSpace(request.TargetId))
        {
            (locatedTask, locatedComp, locatedVars) = ExternalizedScriptStore.LocateScriptTarget(request.Package, request.TargetId);
            if (locatedComp is not null)
            {
                packageVstaName = ScriptComponentCodec.Read(locatedComp).VstaProjectName;
            }
            else if (locatedTask is not null)
            {
                packageVstaName = ScriptTaskProjectCodec.Read(locatedTask).ProjectName;
            }
        }

        var effectiveVstaProjectName = !string.IsNullOrWhiteSpace(request.VstaProjectNameOverride)
            ? request.VstaProjectNameOverride!.Trim()
            : !string.IsNullOrWhiteSpace(packageVstaName)
                ? packageVstaName!
                : !string.IsNullOrWhiteSpace(effectiveBinding?.ProjectName)
                    ? effectiveBinding!.ProjectName
                    : manifest.VstaProjectName;
        SsisScriptManifestSerializer.ValidateVstaProjectName(effectiveVstaProjectName);

        var effectiveTargetVersion = request.TargetServerVersionOverride ?? request.TargetServerVersion;
        var isLinked = manifest.IsShared
            || effectiveBinding?.IsLinked == true
            || VariaLayoutSerializer.IsSharedScriptPath(request.SourcePath);

        // Discover SSIS reference assemblies (or configured ref-stub directory / synthetic stubs).
        var refs = SsisReferenceAssemblyLocator.Discover(effectiveTargetVersion, request.ReferenceOptions);
        var warnings = new List<string>();
        if (!refs.Complete)
        {
            warnings.Add($"Missing SSIS {refs.TargetBand} reference assemblies: {string.Join(", ", refs.Missing)}. Configure an SSIS Reference Assemblies directory or extract refs on Windows.");
        }

        // Create clean ephemeral staging folder inside StagingRoot.
        var stageId = $"{WrapperGenerator.SanitizeIdentifier(effectiveVstaProjectName!, "Script")}-{Guid.NewGuid():N}";
        var stagingDir = SsisPathGuard.ResolveContainedPath(canonicalStagingRoot, stageId);
        Directory.CreateDirectory(stagingDir);

        var nugetConfigPath = SsisPathGuard.ResolveContainedPath(stagingDir, "NuGet.config");
        WriteUtf8(nugetConfigPath, GenerateNuGetConfig(request.NuGetPackageSources));

        // Copy user script sources into staging/src/.
        var scriptSrcDir = SsisPathGuard.ResolveContainedPath(stagingDir, "src");
        Directory.CreateDirectory(scriptSrcDir);

        var willGenerateComponentWrappers = manifest.Kind == "scriptComponent"
            || sources.Any(s => s.RelativePath.Equals("BufferWrapper.g.cs", StringComparison.OrdinalIgnoreCase)
                || s.RelativePath.Equals("ComponentWrapper.g.cs", StringComparison.OrdinalIgnoreCase));

        var portableSources = new List<SsisScriptSourceItem>();
        var compileRelativePaths = new List<string>();
        foreach (var source in sources)
        {
            var rel = SsisPathGuard.NormalizeRelativeSsisPath(source.RelativePath);
            // Skip stray *.g.cs files from linked shared script folders; always regenerate per-package wrappers in staging.
            if (isLinked && rel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            // Skip legacy SSDT BufferWrapper.cs / ComponentWrapper.cs when Varia generates *.g.cs wrappers (avoids CS0101).
            if (willGenerateComponentWrappers && ExternalizedScriptStore.IsLegacySsdtWrapperFile(rel))
            {
                continue;
            }
            var dest = SsisPathGuard.ResolveContainedPath(scriptSrcDir, rel);
            var parent = Path.GetDirectoryName(dest);
            if (!string.IsNullOrEmpty(parent))
            {
                Directory.CreateDirectory(parent);
            }
            WriteUtf8(dest, source.Content);
            compileRelativePaths.Add("src/" + rel);
            portableSources.Add(source);
        }

        // Refresh generated wrappers if package context was provided.
        if (locatedComp is not null && locatedVars is not null)
        {
            var scProject = ScriptComponentCodec.Read(locatedComp);
            WriteAndTrackGenerated(scriptSrcDir, WrapperGenerator.GenerateDtsVariables(locatedVars, scProject.ReadOnlyVariables, scProject.ReadWriteVariables, effectiveVstaProjectName!, isScriptComponent: true), compileRelativePaths);
            foreach (var w in WrapperGenerator.GenerateScriptComponentWrappers(locatedComp, locatedVars, scProject, effectiveVstaProjectName!))
            {
                WriteAndTrackGenerated(scriptSrcDir, w, compileRelativePaths);
            }
        }
        else if (locatedTask is not null && locatedVars is not null)
        {
            var stProject = ScriptTaskProjectCodec.Read(locatedTask);
            WriteAndTrackGenerated(scriptSrcDir, WrapperGenerator.GenerateDtsVariables(locatedVars, stProject.ReadOnlyVariables, stProject.ReadWriteVariables, effectiveVstaProjectName!, isScriptComponent: false), compileRelativePaths);
        }

        // For linked shared scripts (or scripts declaring binding contracts), generate ephemeral ContractAdapter.g.cs.
        var scannedContract = ScriptContractScanner.Scan(manifest, portableSources);
        var shouldEmitContractAdapter = isLinked || (scannedContract.HasDeclaredContract && scannedContract.HasDeclaringType);
        if (shouldEmitContractAdapter && scannedContract.HasDeclaringType)
        {
            if (!scannedContract.DefinesContractAttributes)
            {
                WriteAndTrackGenerated(scriptSrcDir, WrapperGenerator.GenerateContractAttributes(), compileRelativePaths);
            }
            var adapter = manifest.Kind == "scriptComponent"
                ? WrapperGenerator.GenerateTierAScriptComponentContractAdapter(scannedContract, locatedComp, effectiveVstaProjectName!, effectiveBinding)
                : WrapperGenerator.GenerateTierAScriptTaskContractAdapter(scannedContract, effectiveVstaProjectName!, effectiveBinding);
            WriteAndTrackGenerated(scriptSrcDir, adapter, compileRelativePaths);
        }

        // Always emit zero-dependency embedded-resource AssemblyResolve bootstrapper.
        var bootstrapper = GenerateAssemblyResolveBootstrapper(effectiveVstaProjectName!);
        WriteAndTrackGenerated(scriptSrcDir, bootstrapper, compileRelativePaths);

        // Validate and stage solution-local shared C# class libraries strictly inside canonicalSolutionRoot!
        var stagedSharedLibs = new List<TierASharedLibraryInfo>();
        var sharedRootDir = SsisPathGuard.ResolveContainedPath(stagingDir, "shared");
        for (var i = 0; i < manifest.SharedLibraries.Count; i++)
        {
            var libRef = manifest.SharedLibraries[i];
            var staged = StageSharedLibrary(canonicalSolutionRoot, sharedRootDir, libRef, i, warnings);
            stagedSharedLibs.Add(staged);
        }

        // Optional ILRepack ONLY if opted-in AND pre-cached locally (air-gap safe; default is embedded-resource AssemblyResolve).
        var useILRepack = false;
        string? safeILRepackExe = null;
        if (manifest.UseILRepackIfCached)
        {
            if (!string.IsNullOrWhiteSpace(request.PreCachedILRepackExePath)
                && IsSafeILRepackExecutablePath(request.PreCachedILRepackExePath)
                && File.Exists(request.PreCachedILRepackExePath))
            {
                useILRepack = true;
                safeILRepackExe = request.PreCachedILRepackExePath;
            }
            else
            {
                warnings.Add("ILRepack was requested in varia.script.json but no valid pre-cached ILRepack binary was found; falling back to built-in embedded-resource AssemblyResolve bundling.");
            }
        }

        var outputDir = SsisPathGuard.ResolveContainedPath(stagingDir, "out");
        var projectFileName = WrapperGenerator.SanitizeIdentifier(effectiveVstaProjectName!, "Script") + ".csproj";
        var projectFilePath = SsisPathGuard.ResolveContainedPath(stagingDir, projectFileName);

        var csprojXml = GenerateMainTierACsproj(
            manifest,
            effectiveVstaProjectName!,
            compileRelativePaths.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(p => p, StringComparer.Ordinal).ToList(),
            refs.Resolved,
            stagedSharedLibs,
            outputDir,
            useILRepack,
            safeILRepackExe);
        WriteUtf8(projectFilePath, csprojXml);

        return new TierAStagingResult(
            stagingDir,
            projectFilePath,
            nugetConfigPath,
            outputDir,
            effectiveVstaProjectName!,
            refs.TargetBand,
            refs.SourceKind,
            refs.Missing,
            stagedSharedLibs,
            useILRepack,
            warnings);
    }

    /// <summary>
    /// Inspects a completed Tier A build output directory purely via <see cref="PEReader"/> (zero
    /// <c>Assembly.Load</c> of untrusted binaries), detecting native &amp; mixed-mode DLLs and reading
    /// the compiled script assembly bytes and embedded dependency manifest.
    /// </summary>
    public static TierABuildInspectionResult InspectBuildOutput(string outputDir, string vstaProjectName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(outputDir);
        ArgumentException.ThrowIfNullOrWhiteSpace(vstaProjectName);

        var canonicalOut = SsisPathGuard.CanonicalizeRoot(outputDir);
        var expectedDllName = vstaProjectName.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)
            ? vstaProjectName
            : vstaProjectName + ".dll";
        var outputAssemblyPath = SsisPathGuard.ResolveContainedPath(canonicalOut, expectedDllName);
        if (!File.Exists(outputAssemblyPath))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Expected compiled script assembly '{expectedDllName}' was not produced in output directory.");
        }

        var mainInfo = new FileInfo(outputAssemblyPath);
        if (mainInfo.Length > SsisScriptLimits.MaxBinaryBytes)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Compiled script assembly '{expectedDllName}' exceeds maximum allowed size of {SsisScriptLimits.MaxBinaryBytes} bytes.");
        }

        var assemblyBytes = File.ReadAllBytes(outputAssemblyPath);
        var embeddedDeps = ReadEmbeddedDependencyNames(assemblyBytes);
        var warnings = DetectNativeAndMixedModeBinaries(canonicalOut);

        return new TierABuildInspectionResult(
            outputAssemblyPath,
            Path.GetFileNameWithoutExtension(expectedDllName),
            assemblyBytes,
            embeddedDeps,
            warnings);
    }

    /// <summary>
    /// Scans <paramref name="outputDir"/> recursively (staying strictly inside <paramref name="outputDir"/> via
    /// <see cref="SsisPathGuard"/>) and emits structured warnings for every native or mixed-mode DLL/shared library.
    /// </summary>
    public static IReadOnlyList<SsisScriptBuildWarning> DetectNativeAndMixedModeBinaries(string outputDir)
    {
        var canonicalOut = SsisPathGuard.CanonicalizeRoot(outputDir);
        var warnings = new List<SsisScriptBuildWarning>();

        foreach (var file in EnumerateContainedFiles(canonicalOut, canonicalOut, depth: 0, skipBuildFolders: false))
        {
            var rel = SsisPathGuard.NormalizeRelativeSsisPath(Path.GetRelativePath(canonicalOut, file));
            var fileName = Path.GetFileName(file);
            var ext = Path.GetExtension(fileName);

            if (ext.Equals(".so", StringComparison.OrdinalIgnoreCase) || ext.Equals(".dylib", StringComparison.OrdinalIgnoreCase))
            {
                warnings.Add(new SsisScriptBuildWarning(
                    NativeOrMixedDllWarningCode,
                    "native",
                    Path.GetFileNameWithoutExtension(fileName),
                    rel,
                    $"Native library '{fileName}' cannot be embedded into a Tier A net472 SSIS script via AssemblyResolve. Use Tier B (.NET Core Script Proxy) or deploy the native binary to the SSIS server."));
                continue;
            }

            if (!ext.Equals(".dll", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var classification = ClassifyPeBinary(file, fileName, rel);
            if (classification == PeBinaryKind.Native)
            {
                warnings.Add(new SsisScriptBuildWarning(
                    NativeOrMixedDllWarningCode,
                    "native",
                    Path.GetFileNameWithoutExtension(fileName),
                    rel,
                    $"Native DLL '{fileName}' cannot be bundled via Tier A embedded-resource AssemblyResolve. Use Tier B (.NET Core Script Proxy) or deploy '{fileName}' to the SSIS server."));
            }
            else if (classification == PeBinaryKind.MixedMode)
            {
                warnings.Add(new SsisScriptBuildWarning(
                    NativeOrMixedDllWarningCode,
                    "mixedMode",
                    Path.GetFileNameWithoutExtension(fileName),
                    rel,
                    $"Mixed-mode (C++/CLI) DLL '{fileName}' cannot be loaded from an in-memory Tier A embedded resource. Use Tier B (.NET Core Script Proxy) or deploy '{fileName}' to the SSIS server."));
            }
        }

        return warnings.OrderBy(w => w.RelativePath, StringComparer.Ordinal).ToList();
    }

    internal enum PeBinaryKind
    {
        PureManaged = 0,
        MixedMode = 1,
        Native = 2,
    }

    internal static PeBinaryKind ClassifyPeBinary(string filePath, string fileName, string relativePath)
    {
        if (KnownNativeFileNames.Contains(fileName)
            || fileName.EndsWith(".SNI.dll", StringComparison.OrdinalIgnoreCase)
            || relativePath.Contains("/native/", StringComparison.OrdinalIgnoreCase))
        {
            return PeBinaryKind.Native;
        }

        try
        {
            using var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
            using var pe = new PEReader(stream);
            if (!pe.HasMetadata || pe.PEHeaders.CorHeader is null)
            {
                return PeBinaryKind.Native;
            }

            var flags = pe.PEHeaders.CorHeader.Flags;
            if ((flags & CorFlags.ILOnly) == 0)
            {
                return PeBinaryKind.MixedMode;
            }

            return PeBinaryKind.PureManaged;
        }
        catch (Exception error) when (error is BadImageFormatException or InvalidOperationException or IOException)
        {
            return PeBinaryKind.Native;
        }
    }

    /// <summary>
    /// Generates the zero-dependency <c>VariaAssemblyResolveBootstrapper.g.cs</c> compiled directly into
    /// Tier A script assemblies so bundled NuGet and solution-local shared library DLLs resolve from
    /// embedded manifest resources without external repackagers or SQL Server GAC installs.
    /// </summary>
    public static GeneratedScriptFile GenerateAssemblyResolveBootstrapper(string @namespace)
    {
        var safeNs = WrapperGenerator.SanitizeNamespace(@namespace);
        var code = $$"""
            // <auto-generated by Varia SSIS Studio — Tier A embedded-resource AssemblyResolve bootstrapper />
            #nullable disable
            using System;
            using System.Collections.Concurrent;
            using System.Collections.Generic;
            using System.IO;
            using System.Reflection;
            using System.Runtime.CompilerServices;
            using System.Threading;

            namespace System.Runtime.CompilerServices
            {
                [AttributeUsage(AttributeTargets.Method, Inherited = false)]
                internal sealed class ModuleInitializerAttribute : Attribute
                {
                }
            }

            namespace {{safeNs}}
            {
                internal static class VariaAssemblyResolveBootstrapper
                {
                    private const string ResourcePrefix = "{{EmbeddedResourcePrefix}}";
                    private static readonly ConcurrentDictionary<string, Lazy<Assembly>> Cache =
                        new ConcurrentDictionary<string, Lazy<Assembly>>(StringComparer.OrdinalIgnoreCase);
                    private static readonly Lazy<Dictionary<string, string>> ResourceMap =
                        new Lazy<Dictionary<string, string>>(BuildResourceMap, LazyThreadSafetyMode.ExecutionAndPublication);
                    private static int _installed;

                    [ModuleInitializer]
                    internal static void EnsureInstalled()
                    {
                        if (Interlocked.Exchange(ref _installed, 1) == 0)
                        {
                            AppDomain.CurrentDomain.AssemblyResolve += OnAssemblyResolve;
                        }
                    }

                    private static Dictionary<string, string> BuildResourceMap()
                    {
                        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                        var hostAssembly = typeof(VariaAssemblyResolveBootstrapper).Assembly;
                        foreach (var name in hostAssembly.GetManifestResourceNames())
                        {
                            if (name.StartsWith(ResourcePrefix, StringComparison.OrdinalIgnoreCase)
                                && name.EndsWith(".dll", StringComparison.OrdinalIgnoreCase))
                            {
                                var simpleName = name.Substring(ResourcePrefix.Length, name.Length - ResourcePrefix.Length - 4);
                                if (!string.IsNullOrEmpty(simpleName) && !map.ContainsKey(simpleName))
                                {
                                    map[simpleName] = name;
                                }
                            }
                        }
                        return map;
                    }

                    private static Assembly OnAssemblyResolve(object sender, ResolveEventArgs args)
                    {
                        if (string.IsNullOrEmpty(args?.Name))
                        {
                            return null;
                        }

                        string simpleName;
                        try
                        {
                            simpleName = new AssemblyName(args.Name).Name;
                        }
                        catch (Exception)
                        {
                            return null;
                        }

                        if (string.IsNullOrEmpty(simpleName) || !ResourceMap.Value.TryGetValue(simpleName, out var exactResourceName))
                        {
                            return null;
                        }

                        var lazy = Cache.GetOrAdd(
                            simpleName,
                            _ => new Lazy<Assembly>(() => LoadEmbeddedAssembly(exactResourceName), LazyThreadSafetyMode.ExecutionAndPublication));
                        return lazy.Value;
                    }

                    private static Assembly LoadEmbeddedAssembly(string exactResourceName)
                    {
                        var hostAssembly = typeof(VariaAssemblyResolveBootstrapper).Assembly;
                        using (var stream = hostAssembly.GetManifestResourceStream(exactResourceName))
                        {
                            if (stream == null)
                            {
                                return null;
                            }

                            using (var buffer = new MemoryStream())
                            {
                                stream.CopyTo(buffer);
                                return Assembly.Load(buffer.ToArray());
                            }
                        }
                    }
                }
            }
            """.Replace("\r\n", "\n") + "\n";

        return new GeneratedScriptFile("VariaAssemblyResolveBootstrapper.g.cs", code);
    }

    private static TierASharedLibraryInfo StageSharedLibrary(
        string canonicalSolutionRoot,
        string sharedRootDir,
        ScriptSharedLibraryRef libRef,
        int index,
        List<string> warnings)
    {
        // Strictly validate the shared library path inside the trusted solution root via SsisPathGuard!
        var normalizedRel = SsisPathGuard.NormalizeRelativeSsisPath(libRef.Path);
        var resolvedTarget = SsisPathGuard.ResolveContainedPath(canonicalSolutionRoot, normalizedRel);

        string csprojPath;
        string libDir;
        if (File.Exists(resolvedTarget) && resolvedTarget.EndsWith(".csproj", StringComparison.OrdinalIgnoreCase))
        {
            csprojPath = resolvedTarget;
            libDir = Path.GetDirectoryName(csprojPath)
                ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Could not resolve shared library directory.");
        }
        else if (Directory.Exists(resolvedTarget))
        {
            libDir = resolvedTarget;
            var csprojs = Directory.GetFiles(libDir, "*.csproj", SearchOption.TopDirectoryOnly)
                .OrderBy(p => p, StringComparer.Ordinal)
                .ToArray();
            if (csprojs.Length != 1)
            {
                throw new SsisCoreException(
                    SsisErrorCodes.ScriptFormatError,
                    $"Shared library folder '{normalizedRel}' must contain exactly one .csproj file (found {csprojs.Length}).");
            }
            csprojPath = SsisPathGuard.ResolveContainedPath(canonicalSolutionRoot, csprojs[0]);
        }
        else
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, $"Shared library '{normalizedRel}' was not found inside the solution root.");
        }

        // Re-verify the library directory stays strictly inside canonicalSolutionRoot.
        var canonicalLibDir = SsisPathGuard.ResolveContainedPath(canonicalSolutionRoot, libDir);

        // Parse the shared library .csproj using hardened SsisXml.LoadFile (DTD prohibited, bounded size/depth).
        // NEVER import or execute user MSBuild targets/imports — extract ONLY safe metadata + .cs files!
        var projDoc = SsisXml.LoadFile(canonicalSolutionRoot, csprojPath);
        var root = projDoc.Root
            ?? throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Shared library '{normalizedRel}' has an empty .csproj.");

        var declaredTfms = ExtractDeclaredTargetFrameworks(root);
        var selectedTfm = SelectSharedLibraryTfm(declaredTfms, libRef.TargetFramework, normalizedRel);

        var fallbackAsmName = Path.GetFileNameWithoutExtension(csprojPath);
        var assemblyName = root.Descendants().FirstOrDefault(e => e.Name.LocalName == "AssemblyName")?.Value?.Trim();
        if (string.IsNullOrWhiteSpace(assemblyName) || assemblyName.IndexOfAny(['$', '@', '%']) >= 0)
        {
            assemblyName = fallbackAsmName;
        }
        var safeAsmName = WrapperGenerator.SanitizeIdentifier(assemblyName, $"SharedLib{index}");

        var rawRootNamespace = root.Descendants().FirstOrDefault(e => e.Name.LocalName == "RootNamespace")?.Value?.Trim();
        string? rootNamespace = null;
        if (!string.IsNullOrWhiteSpace(rawRootNamespace))
        {
            if (rawRootNamespace.IndexOfAny(['$', '@', '%', '(', ')', ';', '"', '\'', '\r', '\n', '\0']) >= 0)
            {
                warnings.Add($"Shared library '{normalizedRel}' contained an unsafe <RootNamespace> expression; ignored for MSBuild hardening.");
            }
            else
            {
                rootNamespace = WrapperGenerator.SanitizeNamespace(rawRootNamespace);
            }
        }

        // Report stripped/ignored user MSBuild elements so users are informed transparently.
        var strippedKinds = new List<string>();
        if (root.Descendants().Any(e => e.Name.LocalName == "Target")) strippedKinds.Add("<Target>");
        if (root.Descendants().Any(e => e.Name.LocalName == "Import")) strippedKinds.Add("<Import>");
        if (root.Descendants().Any(e => e.Name.LocalName == "ProjectReference")) strippedKinds.Add("<ProjectReference>");
        if (strippedKinds.Count > 0)
        {
            warnings.Add($"Shared library '{normalizedRel}' contained {string.Join(", ", strippedKinds)} elements that were stripped by Tier A MSBuild hardening.");
        }

        var pkgRefs = ExtractPackageReferences(root);

        // Collect all safe .cs files inside canonicalLibDir (excluding bin/obj/.git and validating every file via SsisPathGuard).
        Directory.CreateDirectory(sharedRootDir);
        var stagedLibDir = SsisPathGuard.ResolveContainedPath(sharedRootDir, $"lib{index}_{safeAsmName}");
        Directory.CreateDirectory(stagedLibDir);
        var stagedLibSrcDir = SsisPathGuard.ResolveContainedPath(stagedLibDir, "src");
        Directory.CreateDirectory(stagedLibSrcDir);

        var compileItems = new List<string>();
        long totalChars = 0;

        foreach (var csFile in EnumerateContainedFiles(canonicalSolutionRoot, canonicalLibDir, depth: 0)
            .Where(f => f.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
            .OrderBy(f => f, StringComparer.Ordinal))
        {
            if (compileItems.Count >= SsisScriptLimits.MaxSourceItems)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Shared library '{normalizedRel}' exceeds maximum source file limit.");
            }

            var relInLib = SsisPathGuard.NormalizeRelativeSsisPath(Path.GetRelativePath(canonicalLibDir, csFile));
            var content = ExternalizedScriptStore.ReadBoundedUtf8Text(csFile, SsisScriptLimits.MaxSourceFileChars, $"Shared library file '{relInLib}'").Replace("\r\n", "\n");
            totalChars += content.Length;
            if (totalChars > SsisScriptLimits.MaxTotalSourceChars)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Shared library '{normalizedRel}' exceeds total source size limit.");
            }

            var destFile = SsisPathGuard.ResolveContainedPath(stagedLibSrcDir, relInLib);
            var parent = Path.GetDirectoryName(destFile);
            if (!string.IsNullOrEmpty(parent))
            {
                Directory.CreateDirectory(parent);
            }
            WriteUtf8(destFile, content);
            compileItems.Add("src/" + relInLib);
        }

        // Write clean Varia-hardened .csproj for the shared library (zero user MSBuild targets/imports).
        var stagedCsprojPath = SsisPathGuard.ResolveContainedPath(stagedLibDir, safeAsmName + ".csproj");
        var libCsprojXml = GenerateHardenedSharedLibCsproj(safeAsmName, rootNamespace, selectedTfm, compileItems, pkgRefs);
        WriteUtf8(stagedCsprojPath, libCsprojXml);

        return new TierASharedLibraryInfo(
            normalizedRel,
            safeAsmName,
            selectedTfm,
            stagedCsprojPath,
            compileItems.Count);
    }

    private static List<string> ExtractDeclaredTargetFrameworks(XElement projectRoot)
    {
        var tfms = new List<string>();
        foreach (var el in projectRoot.Descendants())
        {
            if (el.Name.LocalName is "TargetFramework" or "TargetFrameworks")
            {
                foreach (var part in el.Value.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                {
                    if (!tfms.Contains(part, StringComparer.OrdinalIgnoreCase))
                    {
                        tfms.Add(part);
                    }
                }
            }
        }
        return tfms;
    }

    private static string SelectSharedLibraryTfm(IReadOnlyList<string> declared, string? preferred, string libPath)
    {
        if (!string.IsNullOrWhiteSpace(preferred))
        {
            if (!SsisScriptManifestSerializer.IsAllowedTierASharedTfm(preferred))
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptUnsupportedTfm, $"Shared library '{libPath}' target framework '{preferred}' is unsupported for Tier A (allowed: netstandard2.0, net472).");
            }
            if (declared.Count == 0 || declared.Any(d => d.Equals(preferred, StringComparison.OrdinalIgnoreCase)))
            {
                return preferred.ToLowerInvariant();
            }
            throw new SsisCoreException(SsisErrorCodes.ScriptUnsupportedTfm, $"Shared library '{libPath}' does not declare requested target framework '{preferred}'.");
        }

        if (declared.Any(d => d.Equals("net472", StringComparison.OrdinalIgnoreCase)))
        {
            return "net472";
        }
        if (declared.Any(d => d.Equals("netstandard2.0", StringComparison.OrdinalIgnoreCase)))
        {
            return "netstandard2.0";
        }

        throw new SsisCoreException(
            SsisErrorCodes.ScriptUnsupportedTfm,
            $"Shared library '{libPath}' targets [{string.Join(", ", declared)}] which is incompatible with Tier A (requires netstandard2.0 or net472).");
    }

    private static List<ScriptNuGetPackageRef> ExtractPackageReferences(XElement projectRoot)
    {
        var refs = new List<ScriptNuGetPackageRef>();
        foreach (var el in projectRoot.Descendants().Where(e => e.Name.LocalName == "PackageReference"))
        {
            var id = el.Attribute("Include")?.Value?.Trim();
            var version = el.Attribute("Version")?.Value?.Trim()
                ?? el.Elements().FirstOrDefault(c => c.Name.LocalName == "Version")?.Value?.Trim();
            if (!string.IsNullOrWhiteSpace(id) && !string.IsNullOrWhiteSpace(version))
            {
                if (refs.Count >= SsisScriptLimits.MaxPackageReferences)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Shared library exceeds maximum PackageReference count.");
                }
                if (id.Length > 128 || version.Length > 64
                    || id.Any(ch => !char.IsLetterOrDigit(ch) && ch is not ('.' or '_' or '-'))
                    || version.Any(ch => !char.IsLetterOrDigit(ch) && ch is not ('.' or '-' or '+')))
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Shared library PackageReference '{id}' has an invalid id or version.");
                }
                refs.Add(new ScriptNuGetPackageRef(id, version));
            }
        }
        return refs;
    }

    private static string GenerateNuGetConfig(IReadOnlyList<string>? sources)
    {
        var sourcesEl = new XElement("packageSources", new XElement("clear"));
        if (sources is { Count: > 0 })
        {
            for (var i = 0; i < sources.Count; i++)
            {
                var src = ValidateNuGetSource(sources[i]);
                if (src.Length == 0) continue;
                sourcesEl.Add(new XElement("add", new XAttribute("key", $"varia-source-{i + 1}"), new XAttribute("value", src)));
            }
        }

        var config = new XElement(
            "configuration",
            sourcesEl,
            new XElement("fallbackPackageFolders", new XElement("clear")),
            new XElement("disabledPackageSources", new XElement("clear")));

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(config));
    }

    public static string ValidateNuGetSource(string rawSource)
    {
        var trimmed = rawSource.Trim();
        if (trimmed.Length == 0)
        {
            return string.Empty;
        }
        if (trimmed.Length > SsisPathGuard.MaxPathLength)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "NuGet package source exceeds maximum length.");
        }
        foreach (var ch in trimmed)
        {
            if (ch == '\0' || ch < 0x20 || ch == 0x7F)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "NuGet package source contains forbidden control characters.");
            }
        }
        if (trimmed.IndexOfAny(['$', '%', '"', '\'']) >= 0)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "NuGet package source contains forbidden interpolation or quote characters.");
        }

        if (Uri.TryCreate(trimmed, UriKind.Absolute, out var uri))
        {
            if (uri.Scheme.Equals("https", StringComparison.OrdinalIgnoreCase)
                || uri.Scheme.Equals("http", StringComparison.OrdinalIgnoreCase))
            {
                return trimmed;
            }
            if (uri.Scheme.Equals("file", StringComparison.OrdinalIgnoreCase))
            {
                throw new SsisCoreException(SsisErrorCodes.PathViolation, "NuGet file:// URIs are prohibited; specify a validated local directory path instead.");
            }
        }

        if (Path.IsPathFullyQualified(trimmed))
        {
            // Canonicalize local NuGet feed directory (refuses UNC shares, NT device paths, traversal, and symlinks to unsafe targets).
            return SsisPathGuard.CanonicalizeRoot(trimmed);
        }

        throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported NuGet package source '{trimmed}'. Only https/http URLs and existing local directories are allowed.");
    }

    private static string GenerateHardenedSharedLibCsproj(
        string assemblyName,
        string? rootNamespace,
        string targetFramework,
        IReadOnlyList<string> compileItems,
        IReadOnlyList<ScriptNuGetPackageRef> packageReferences)
    {
        var propGroup = new XElement(
            "PropertyGroup",
            new XElement("TargetFramework", targetFramework),
            new XElement("AssemblyName", assemblyName),
            new XElement("LangVersion", "latest"),
            new XElement("Nullable", "enable"),
            new XElement("Deterministic", "true"),
            new XElement("EnableDefaultCompileItems", "false"),
            new XElement("EnableDefaultEmbeddedResourceItems", "false"),
            new XElement("ImportDirectoryBuildProps", "false"),
            new XElement("ImportDirectoryBuildTargets", "false"),
            new XElement("ImportDirectoryPackagesProps", "false"),
            new XElement("ManagePackageVersionsCentrally", "false"),
            new XElement("RunAnalyzers", "false"),
            new XElement("RunAnalyzersDuringBuild", "false"),
            new XElement("UseSharedCompilation", "false"));

        if (!string.IsNullOrWhiteSpace(rootNamespace))
        {
            propGroup.Add(new XElement("RootNamespace", rootNamespace));
        }

        var root = new XElement("Project", new XAttribute("Sdk", "Microsoft.NET.Sdk"), propGroup);

        var compileGroup = new XElement("ItemGroup");
        foreach (var item in compileItems)
        {
            compileGroup.Add(new XElement("Compile", new XAttribute("Include", item.Replace('/', '\\'))));
        }
        root.Add(compileGroup);

        var pkgGroup = new XElement("ItemGroup");
        if (targetFramework.Equals("net472", StringComparison.OrdinalIgnoreCase))
        {
            pkgGroup.Add(new XElement(
                "PackageReference",
                new XAttribute("Include", "Microsoft.NETFramework.ReferenceAssemblies.net472"),
                new XAttribute("Version", "1.0.3"),
                new XAttribute("PrivateAssets", "all")));
        }
        foreach (var pkg in packageReferences)
        {
            pkgGroup.Add(new XElement(
                "PackageReference",
                new XAttribute("Include", pkg.Id),
                new XAttribute("Version", pkg.Version)));
        }
        if (pkgGroup.HasElements)
        {
            root.Add(pkgGroup);
        }

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
    }

    private static string GenerateMainTierACsproj(
        SsisScriptManifest manifest,
        string assemblyName,
        IReadOnlyList<string> compileRelativePaths,
        IReadOnlyList<SsisReferenceAssemblyInfo> ssisReferences,
        IReadOnlyList<TierASharedLibraryInfo> sharedLibraries,
        string outputDir,
        bool useILRepack,
        string? preCachedILRepackExePath)
    {
        var propGroup = new XElement(
            "PropertyGroup",
            new XElement("TargetFramework", "net472"),
            new XElement("AssemblyName", assemblyName),
            new XElement("LangVersion", "latest"),
            new XElement("GenerateAssemblyInfo", "false"),
            new XElement("Deterministic", "true"),
            new XElement("AppendTargetFrameworkToOutputPath", "false"),
            new XElement("OutputPath", outputDir),
            new XElement("CopyLocalLockFileAssemblies", "true"),
            new XElement("EnableDefaultCompileItems", "false"),
            new XElement("EnableDefaultEmbeddedResourceItems", "false"),
            new XElement("ImportDirectoryBuildProps", "false"),
            new XElement("ImportDirectoryBuildTargets", "false"),
            new XElement("ImportDirectoryPackagesProps", "false"),
            new XElement("ManagePackageVersionsCentrally", "false"),
            new XElement("RunAnalyzers", "false"),
            new XElement("RunAnalyzersDuringBuild", "false"),
            new XElement("UseSharedCompilation", "false"));

        var root = new XElement("Project", new XAttribute("Sdk", "Microsoft.NET.Sdk"), propGroup);

        // Explicit Compile items only.
        var compileGroup = new XElement("ItemGroup");
        foreach (var path in compileRelativePaths)
        {
            compileGroup.Add(new XElement("Compile", new XAttribute("Include", path.Replace('/', '\\'))));
        }
        root.Add(compileGroup);

        // The same fixed names are embedded as metadata in ScriptLangHost. VSTA HintPath
        // values and MSBuild expressions never become part of this project.
        var frameworkReferences = typeof(TierAProjectStager).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .Single(m => m.Key == "TierAFramework").Value!.Split(';', StringSplitOptions.RemoveEmptyEntries);
        root.Add(new XElement("ItemGroup", frameworkReferences.Select(name =>
            new XElement("Reference", new XAttribute("Include", name), new XElement("Private", "false")))));

        // Explicit SSIS reference assemblies (Private=false so Microsoft.SqlServer.* runtime assemblies are never bundled).
        if (ssisReferences.Count > 0)
        {
            var refGroup = new XElement("ItemGroup");
            foreach (var r in ssisReferences)
            {
                refGroup.Add(new XElement(
                    "Reference",
                    new XAttribute("Include", r.AssemblyName),
                    new XElement("HintPath", r.FilePath),
                    new XElement("Private", "false"),
                    new XElement("SpecificVersion", "false")));
            }
            root.Add(refGroup);
        }

        // NuGet PackageReferences (including Microsoft.NETFramework.ReferenceAssemblies.net472 for cross-platform SDK builds).
        var pkgGroup = new XElement("ItemGroup");
        pkgGroup.Add(new XElement(
            "PackageReference",
            new XAttribute("Include", "Microsoft.NETFramework.ReferenceAssemblies.net472"),
            new XAttribute("Version", "1.0.3"),
            new XAttribute("PrivateAssets", "all")));
        foreach (var pkg in manifest.Packages)
        {
            pkgGroup.Add(new XElement(
                "PackageReference",
                new XAttribute("Include", pkg.Id),
                new XAttribute("Version", pkg.Version)));
        }
        root.Add(pkgGroup);

        // Staged solution-local shared C# class libraries (hardened Varia-generated .csproj).
        if (sharedLibraries.Count > 0)
        {
            var projRefGroup = new XElement("ItemGroup");
            foreach (var lib in sharedLibraries)
            {
                projRefGroup.Add(new XElement("ProjectReference", new XAttribute("Include", lib.StagedProjectPath)));
            }
            root.Add(projRefGroup);
        }

        // Default bundling: zero-dependency embedded-resource AssemblyResolve (air-gap safe, zero SQL Server GAC installs).
        if (!useILRepack)
        {
            var embedTarget = new XElement(
                "Target",
                new XAttribute("Name", "VariaEmbedManagedDependencies"),
                new XAttribute("AfterTargets", "ResolveReferences"),
                new XAttribute("BeforeTargets", "CoreCompile"),
                new XElement(
                    "ItemGroup",
                    new XElement(
                        "EmbeddedResource",
                        new XAttribute("Include", "@(ReferenceCopyLocalPaths)"),
                        new XAttribute("Condition", "'%(ReferenceCopyLocalPaths.Extension)' == '.dll' and '%(ReferenceCopyLocalPaths.DestinationSubDirectory)' == '' and !$([System.String]::Copy('%(ReferenceCopyLocalPaths.Filename)').StartsWith('Microsoft.SqlServer.')) and !$([System.String]::Copy('%(ReferenceCopyLocalPaths.Filename)').EndsWith('.SNI')) and '%(ReferenceCopyLocalPaths.Filename)' != 'e_sqlite3' and '%(ReferenceCopyLocalPaths.Filename)' != 'SQLite.Interop'"),
                        new XElement("LogicalName", EmbeddedResourcePrefix + "%(ReferenceCopyLocalPaths.Filename).dll"))));
            root.Add(embedTarget);
        }
        else if (!string.IsNullOrWhiteSpace(preCachedILRepackExePath))
        {
            var repackTarget = new XElement(
                "Target",
                new XAttribute("Name", "VariaOptionalILRepack"),
                new XAttribute("AfterTargets", "Build"),
                new XElement(
                    "ItemGroup",
                    new XElement(
                        "_VariaMergeInputs",
                        new XAttribute("Include", "$(TargetPath)")),
                    new XElement(
                        "_VariaMergeInputs",
                        new XAttribute("Include", "@(ReferenceCopyLocalPaths)"),
                        new XAttribute("Condition", "'%(ReferenceCopyLocalPaths.Extension)' == '.dll' and !$([System.String]::Copy('%(ReferenceCopyLocalPaths.Filename)').StartsWith('Microsoft.SqlServer.'))"))),
                new XElement(
                    "Exec",
                    new XAttribute("Command", $"\"{preCachedILRepackExePath}\" /internalize /out:\"$(TargetPath)\" @(_VariaMergeInputs->'\"%(FullPath)\"', ' ')")));
            root.Add(repackTarget);
        }

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
    }

    private static List<string> ReadEmbeddedDependencyNames(byte[] assemblyBytes)
    {
        var deps = new List<string>();
        try
        {
            using var ms = new MemoryStream(assemblyBytes, writable: false);
            using var pe = new PEReader(ms);
            if (!pe.HasMetadata)
            {
                return deps;
            }
            var reader = pe.GetMetadataReader();
            foreach (var handle in reader.ManifestResources)
            {
                var resource = reader.GetManifestResource(handle);
                var name = reader.GetString(resource.Name);
                if (name.StartsWith(EmbeddedResourcePrefix, StringComparison.Ordinal))
                {
                    deps.Add(name[EmbeddedResourcePrefix.Length..]);
                }
            }
        }
        catch (Exception error) when (error is BadImageFormatException or InvalidOperationException)
        {
            // Non-PE test fixture or corrupt output handled by caller.
        }
        deps.Sort(StringComparer.Ordinal);
        return deps;
    }

    public static bool IsSafeILRepackExecutablePath(string path)
    {
        if (path.Length == 0 || path.Length > SsisPathGuard.MaxPathLength || !Path.IsPathFullyQualified(path))
        {
            return false;
        }
        // Refuse UNC shares and Win32/NT device prefixes before any OS/File.Exists call (prevents outbound SMB/NTLM leaks).
        if (path.StartsWith(@"\\", StringComparison.Ordinal)
            || path.StartsWith("//", StringComparison.Ordinal)
            || path.StartsWith(@"\??\", StringComparison.Ordinal)
            || path.StartsWith("/??/", StringComparison.Ordinal)
            || path.StartsWith(@"\/", StringComparison.Ordinal)
            || path.StartsWith(@"/\", StringComparison.Ordinal))
        {
            return false;
        }
        foreach (var ch in path)
        {
            if (ch < 0x20 || ch == 0x7F)
            {
                return false;
            }
        }
        // Refuse colons past optional Windows drive prefix (NTFS Alternate Data Streams).
        var colonStart = (path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' && path[2] is '\\' or '/') ? 3 : 0;
        if (path.IndexOf(':', colonStart) >= 0)
        {
            return false;
        }
        // Block POSIX shell, MSBuild, and Windows cmd.exe metacharacters (% ^ ! ( ) etc.).
        if (path.IndexOfAny(['"', '\'', '&', '|', ';', '$', '`', '<', '>', '%', '^', '!', '(', ')', '@']) >= 0)
        {
            return false;
        }
        var fileName = Path.GetFileName(path);
        return fileName.Equals("ILRepack.exe", StringComparison.OrdinalIgnoreCase)
            || fileName.Equals("ilrepack", StringComparison.OrdinalIgnoreCase);
    }

    private static IEnumerable<string> EnumerateContainedFiles(string canonicalRoot, string currentDir, int depth, bool skipBuildFolders = true)
    {
        if (depth > ExternalizedScriptStore.MaxDirectoryDepth)
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, $"Directory nesting exceeds maximum depth of {ExternalizedScriptStore.MaxDirectoryDepth}.");
        }

        foreach (var entry in Directory.EnumerateFileSystemEntries(currentDir))
        {
            var name = Path.GetFileName(entry);
            if (name.Equals(".git", StringComparison.OrdinalIgnoreCase)
                || (skipBuildFolders && (name.Equals("bin", StringComparison.OrdinalIgnoreCase)
                    || name.Equals("obj", StringComparison.OrdinalIgnoreCase))))
            {
                continue;
            }

            // SsisPathGuard enforces symlink/reparse containment inside canonicalRoot!
            var resolved = SsisPathGuard.ResolveContainedPath(canonicalRoot, entry);
            var attrs = File.GetAttributes(resolved);
            if ((attrs & FileAttributes.Directory) != 0)
            {
                foreach (var nested in EnumerateContainedFiles(canonicalRoot, resolved, depth + 1, skipBuildFolders))
                {
                    yield return nested;
                }
            }
            else
            {
                yield return resolved;
            }
        }
    }

    private static void WriteAndTrackGenerated(string scriptSrcDir, GeneratedScriptFile file, List<string> compilePaths)
    {
        var rel = SsisPathGuard.NormalizeRelativeSsisPath(file.RelativePath);
        var dest = SsisPathGuard.ResolveContainedPath(scriptSrcDir, rel);
        WriteUtf8(dest, file.Content);
        var stagedRel = "src/" + rel;
        if (!compilePaths.Contains(stagedRel, StringComparer.OrdinalIgnoreCase))
        {
            compilePaths.Add(stagedRel);
        }
    }

    private static void WriteUtf8(string path, string content) =>
        SsisAtomicFile.WriteUtf8Atomic(path, content);
}
