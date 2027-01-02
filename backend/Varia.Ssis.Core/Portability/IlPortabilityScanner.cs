using System.Buffers.Binary;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Runtime.InteropServices;

namespace Varia.Ssis.Core.Portability;

/// <summary>
/// Zero-execution, static portability classifier for compiled .NET assemblies (<c>net472</c> custom tasks,
/// embedded/staged Tier A script DLLs, and plugin binaries) built strictly on
/// <see cref="PEReader"/> + <see cref="MetadataReader"/>.
/// <para>
/// Safe even in Restricted (Untrusted) Mode: NEVER loads, maps, or executes target assemblies.
/// Note: this is a <b>static portability classifier</b>, NOT a security sandbox — dynamic reflection
/// escape hatches (<c>Type.GetType</c>, <c>Assembly.Load*</c>, <c>Reflection.Emit</c>, <c>Activator.CreateInstance</c>)
/// are surfaced explicitly as warnings.
/// </para>
/// </summary>
public static class IlPortabilityScanner
{
    public const int MaxInspectBytes = 32 * 1024 * 1024;
    public const int MaxFindings = 256;
    private const string ScriptEventsType = "Microsoft.SqlServer.Dts.Tasks.ScriptTask.EventsObjectWrapper";

    private static readonly string[] ForbiddenWindowsNamespacePrefixes =
    [
        "System.Windows.Forms",
        "System.Windows",
        "PresentationFramework",
        "PresentationCore",
        "WindowsBase",
        "System.Drawing",
        "Microsoft.Win32",
        "System.EnterpriseServices",
        "System.Management",
        "System.Data.OleDb",
        "System.Runtime.InteropServices.ComTypes",
        "System.DirectoryServices",
        "System.ServiceProcess",
        "System.Messaging",
        "Microsoft.SqlServer.Management.Smo",
    ];

    private static readonly HashSet<string> AllowedMicrosoftWin32Types = new(StringComparer.Ordinal)
    {
        "Microsoft.Win32.SafeHandles.SafeFileHandle",
        "Microsoft.Win32.SafeHandles.SafeWaitHandle",
        "Microsoft.Win32.SafeHandles.SafeHandleZeroOrMinusOneIsInvalid",
        "Microsoft.Win32.SafeHandles.SafeHandleMinusOneIsInvalid",
    };

    private static readonly HashSet<string> SupportedDtsFacadeTypes = new(StringComparer.Ordinal)
    {
        "Microsoft.SqlServer.Dts.Runtime.Task",
        "Microsoft.SqlServer.Dts.Runtime.DTSExecResult",
        "Microsoft.SqlServer.Dts.Runtime.DtsTaskAttribute",
        "Microsoft.SqlServer.Dts.Runtime.Variables",
        "Microsoft.SqlServer.Dts.Runtime.Variable",
        "Microsoft.SqlServer.Dts.Runtime.Connections",
        "Microsoft.SqlServer.Dts.Runtime.ConnectionManager",
        "Microsoft.SqlServer.Dts.Runtime.IDTSComponentEvents",
        "Microsoft.SqlServer.Dts.Runtime.IDTSInfoEvents",
        "Microsoft.SqlServer.Dts.Runtime.IDTSLogging",
        "Microsoft.SqlServer.Dts.Runtime.IDTSComponentPersist",
        "Microsoft.SqlServer.Dts.Runtime.DTSProductLevel",
        "Microsoft.SqlServer.Dts.Runtime.DTSProtectionLevel",
        "Microsoft.SqlServer.Dts.Runtime.DtsRuntimeException",
        "Microsoft.SqlServer.Dts.Runtime.VariableDispenser",
        "Microsoft.SqlServer.Dts.Runtime.Wrapper.IDTSVariables100",
        "Microsoft.SqlServer.Dts.Runtime.Wrapper.IDTSVariable100",
        "Microsoft.SqlServer.Dts.Runtime.Wrapper.IDTSVariableDispenser100",
        "Microsoft.SqlServer.Dts.Runtime.Wrapper.IDTSConnectionManager100",
        "Microsoft.SqlServer.Dts.Runtime.Wrapper.IDTSConnections100",
        "Microsoft.SqlServer.Dts.Pipeline.PipelineComponent",
        "Microsoft.SqlServer.Dts.Pipeline.PipelineBuffer",
        "Microsoft.SqlServer.Dts.Pipeline.DtsPipelineComponentAttribute",
        "Microsoft.SqlServer.Dts.Pipeline.SSISScriptComponentEntryPointAttribute",
        "Microsoft.SqlServer.Dts.Pipeline.OutputNameMap",
        "Microsoft.SqlServer.Dts.Pipeline.ScriptComponent",
        "Microsoft.SqlServer.Dts.Pipeline.ScriptBuffer",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSComponentMetaData100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSInput100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSInputCollection100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSOutput100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSOutputCollection100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSInputColumn100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSInputColumnCollection100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSOutputColumn100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSOutputColumnCollection100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSRuntimeConnection100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSRuntimeConnectionCollection100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSBufferManager100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSVirtualInput100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSCustomProperty100",
        "Microsoft.SqlServer.Dts.Pipeline.Wrapper.DTSValidationStatus",
        "Microsoft.SqlServer.Dts.Tasks.ScriptTask.SSISScriptTaskEntryPointAttribute",
        "Microsoft.SqlServer.Dts.Tasks.ScriptTask.VSTARTScriptObjectModelBase",
        "Microsoft.SqlServer.Dts.Tasks.ScriptTask.ScriptObjectModel",
        ScriptEventsType,
        "Microsoft.SqlServer.Dts.Tasks.ScriptTask.ScriptResults",
    };

    private static readonly HashSet<string> ForbiddenComMarshalMethods = new(StringComparer.Ordinal)
    {
        "System.Runtime.InteropServices.Marshal::GetActiveObject",
        "System.Type::GetTypeFromProgID",
        "System.Type::GetTypeFromCLSID",
    };

    private static readonly HashSet<string> DynamicReflectionMethods = new(StringComparer.Ordinal)
    {
        "System.Type::GetType",
        "System.Reflection.Assembly::Load",
        "System.Reflection.Assembly::LoadFrom",
        "System.Reflection.Assembly::LoadFile",
        "System.Reflection.Assembly::UnsafeLoadFrom",
        "System.Reflection.Assembly::LoadWithPartialName",
        "System.Activator::CreateInstance",
        "System.Runtime.InteropServices.NativeLibrary::Load",
        "System.Runtime.InteropServices.NativeLibrary::TryLoad",
    };

    public static IlPortabilityScanResult ScanFile(string filePath, string? displayName = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(filePath);
        var label = string.IsNullOrWhiteSpace(displayName) ? Path.GetFileName(filePath) : displayName;
        try
        {
            if (!File.Exists(filePath))
            {
                return ErrorResult(label, 0, "Assembly file does not exist.");
            }

            var attrs = File.GetAttributes(filePath);
            if ((attrs & (FileAttributes.Directory | FileAttributes.Device)) != 0)
            {
                return ErrorResult(label, 0, "Assembly path is not a regular file.");
            }

            using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (fs.CanSeek && fs.Length > MaxInspectBytes)
            {
                var msg = $"Assembly exceeds the {MaxInspectBytes / (1024 * 1024)} MiB static IL scan limit.";
                return ErrorResult(label, fs.Length, msg);
            }

            using var ms = new MemoryStream(fs.CanSeek ? (int)Math.Min(fs.Length, MaxInspectBytes) : 4096);
            var buffer = new byte[64 * 1024];
            long totalRead = 0;
            while (true)
            {
                var remaining = (MaxInspectBytes + 1) - totalRead;
                var toRead = (int)Math.Min(buffer.Length, remaining);
                if (toRead <= 0)
                {
                    break;
                }
                var read = fs.Read(buffer, 0, toRead);
                if (read <= 0)
                {
                    break;
                }
                totalRead += read;
                if (totalRead > MaxInspectBytes)
                {
                    var msg = $"Assembly exceeds the {MaxInspectBytes / (1024 * 1024)} MiB static IL scan limit.";
                    return ErrorResult(label, totalRead, msg);
                }
                ms.Write(buffer, 0, read);
            }

            return ScanBytes(new ReadOnlyMemory<byte>(ms.GetBuffer(), 0, (int)ms.Length), label);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return ErrorResult(label, 0, $"Could not read assembly file: {ex.Message}");
        }
    }

    private static IlPortabilityScanResult ErrorResult(string label, long scannedBytes, string message) =>
        new(
            AssemblyName: label,
            IsPureIl: false,
            IsCrossPlatformCompatible: false,
            HasDynamicReflectionWarnings: false,
            Findings: [new IlPortabilityFinding("corruptPe", "blocker", label, message)],
            ReferencedDtsTypes: [],
            ScannedBytes: scannedBytes,
            Error: message);

    // A staged package has no sidecar manifest. Identify the Script SDK contract on the
    // worker selected by Local .NET without loading code or trusting a filename alone.
    internal static bool ReferencesTierBComponent(byte[] bytes)
    {
        if (bytes.Length is 0 or > MaxInspectBytes) return false;
        try
        {
            using var stream = new MemoryStream(bytes, writable: false);
            using var pe = new PEReader(stream);
            if (!pe.HasMetadata) return false;
            var reader = pe.GetMetadataReader();
            foreach (var handle in reader.TypeReferences)
            {
                var type = reader.GetTypeReference(handle);
                if (type.ResolutionScope.Kind != HandleKind.AssemblyReference
                    || !reader.StringComparer.Equals(type.Namespace, "Varia.Ssis.ScriptSdk")
                    || reader.GetString(type.Name) is not ("VariaSourceComponent`1" or "VariaTransformComponent`1" or "VariaDestinationComponent`1")) continue;
                var assembly = reader.GetAssemblyReference((AssemblyReferenceHandle)type.ResolutionScope);
                if (reader.StringComparer.Equals(assembly.Name, "Varia.Ssis.ScriptSdk")) return true;
            }
        }
        catch (Exception ex) when (ex is BadImageFormatException or IOException or InvalidOperationException) { }
        return false;
    }

    public static IlPortabilityScanResult ScanBytes(ReadOnlyMemory<byte> peBytes, string assemblyLabel = "assembly.dll")
    {
        var label = string.IsNullOrWhiteSpace(assemblyLabel) ? "assembly.dll" : assemblyLabel;
        if (peBytes.Length == 0 || peBytes.Length > MaxInspectBytes)
        {
            var msg = peBytes.Length == 0
                ? "Assembly payload is empty."
                : $"Assembly payload exceeds the {MaxInspectBytes / (1024 * 1024)} MiB static IL scan limit.";
            return new IlPortabilityScanResult(
                AssemblyName: label,
                IsPureIl: false,
                IsCrossPlatformCompatible: false,
                HasDynamicReflectionWarnings: false,
                Findings: [new IlPortabilityFinding("corruptPe", "blocker", label, msg)],
                ReferencedDtsTypes: [],
                ScannedBytes: peBytes.Length,
                Error: msg);
        }

        var findings = new List<IlPortabilityFinding>();
        var seenSymbols = new HashSet<string>(StringComparer.Ordinal);
        var referencedDts = new SortedSet<string>(StringComparer.Ordinal);
        var assemblyName = label;
        var hasBlocker = false;
        var hasDynamicWarning = false;

        void AddFinding(string kind, string severity, string symbol, string message)
        {
            var isBlocker = string.Equals(severity, "blocker", StringComparison.Ordinal);
            if (isBlocker)
            {
                hasBlocker = true;
            }
            if (string.Equals(kind, "dynamicReflection", StringComparison.Ordinal))
            {
                hasDynamicWarning = true;
            }

            var key = $"{kind}:{symbol}";
            if (!seenSymbols.Add(key))
            {
                return;
            }

            if (findings.Count < MaxFindings)
            {
                findings.Add(new IlPortabilityFinding(kind, severity, symbol, message));
                return;
            }

            // Preserve blockers over lower-severity warnings when the finding list reaches MaxFindings.
            if (isBlocker)
            {
                var replaceIndex = findings.FindLastIndex(f => !string.Equals(f.Severity, "blocker", StringComparison.Ordinal));
                if (replaceIndex >= 0)
                {
                    findings[replaceIndex] = new IlPortabilityFinding(kind, severity, symbol, message);
                }
            }
        }

        try
        {
            using var stream = MemoryMarshal.TryGetArray(peBytes, out var segment) && segment.Array is not null
                ? new MemoryStream(segment.Array, segment.Offset, segment.Count, writable: false)
                : new MemoryStream(peBytes.ToArray(), writable: false);
            using var peReader = new PEReader(stream, PEStreamOptions.LeaveOpen);

            if (!peReader.HasMetadata || peReader.PEHeaders.CorHeader is null)
            {
                AddFinding("mixedMode", "blocker", label, "Binary is native-only (no .NET CLR metadata header) and cannot run on Varia.Ssis.Engine.");
                return BuildResult(assemblyName, isPureIl: false, hasBlocker, hasDynamicWarning, findings, referencedDts, peBytes.Length);
            }

            var corFlags = peReader.PEHeaders.CorHeader.Flags;
            var isPureIl = (corFlags & CorFlags.ILOnly) != 0;
            if (!isPureIl)
            {
                AddFinding("mixedMode", "blocker", label, "Assembly is mixed-mode (C++/CLI or native code) rather than pure IL.");
            }

            var reader = peReader.GetMetadataReader();
            if (reader.IsAssembly)
            {
                var def = reader.GetAssemblyDefinition();
                var parsedName = reader.GetString(def.Name);
                if (!string.IsNullOrWhiteSpace(parsedName))
                {
                    assemblyName = parsedName;
                }
            }

            // 1. Inspect every MethodDefinition for P/Invoke ([DllImport] / MethodAttributes.PinvokeImpl).
            foreach (var handle in reader.MethodDefinitions)
            {
                var method = reader.GetMethodDefinition(handle);
                if ((method.Attributes & MethodAttributes.PinvokeImpl) == 0)
                {
                    continue;
                }

                var methodName = reader.GetString(method.Name);
                var import = method.GetImport();
                var moduleName = import.Module.IsNil ? "unknown.dll" : reader.GetString(reader.GetModuleReference(import.Module).Name);
                var entryPoint = import.Name.IsNil ? methodName : reader.GetString(import.Name);
                var symbol = $"{moduleName}!{entryPoint}";
                AddFinding(
                    "pinvoke",
                    "blocker",
                    symbol,
                    $"Native P/Invoke call to '{symbol}' requires the Windows host runtime.");
            }

            // 1b. Inspect TypeDefinitions for [ComImport] COM CoClasses / embedded PIAs (TypeAttributes.Import).
            var checkResolver = false;
            foreach (var handle in reader.TypeDefinitions)
            {
                var typeDef = reader.GetTypeDefinition(handle);
                if (reader.StringComparer.Equals(typeDef.Name, "VariaAssemblyResolveBootstrapper")) checkResolver = true;
                if ((typeDef.Attributes & TypeAttributes.Import) == 0)
                {
                    continue;
                }

                var fullName = ResolveTypeDefinitionFullName(reader, handle);
                if (!SupportedDtsFacadeTypes.Contains(fullName))
                {
                    AddFinding(
                        "windowsApi",
                        "blocker",
                        fullName,
                        $"Defines [ComImport] COM interop type '{fullName}', which requires Windows COM.");
                }
            }

            // 2. Inspect TypeReferences (including nested TypeReferences) for Windows-only namespaces, Reflection.Emit, and DTS API surface.
            foreach (var handle in reader.TypeReferences)
            {
                var fullName = ResolveTypeReferenceFullName(reader, handle, out var topNamespace);

                if (topNamespace.Equals("System.Reflection.Emit", StringComparison.Ordinal)
                    || topNamespace.StartsWith("System.Reflection.Emit.", StringComparison.Ordinal))
                {
                    AddFinding(
                        "dynamicReflection",
                        "warning",
                        fullName,
                        $"Dynamic IL emission ('{fullName}') cannot be statically guaranteed cross-platform.");
                    continue;
                }

                if (IsForbiddenWindowsType(fullName))
                {
                    AddFinding(
                        "windowsApi",
                        "blocker",
                        fullName,
                        $"References Windows-only API '{fullName}' which is unavailable on cross-platform .NET.");
                    continue;
                }

                if (fullName.StartsWith("Microsoft.SqlServer.Dts.", StringComparison.Ordinal))
                {
                    referencedDts.Add(fullName);
                    if (!SupportedDtsFacadeTypes.Contains(fullName))
                    {
                        AddFinding(
                            "unsupportedDtsApi",
                            "blocker",
                            fullName,
                            $"References Microsoft SSIS type '{fullName}' outside Varia.Ssis.Engine.DtsFacade's supported allowlist.");
                    }
                }
            }

            // 3. Inspect member references, including the limited Script Task event surface.
            foreach (var handle in reader.MemberReferences)
            {
                var member = reader.GetMemberReference(handle);
                if (member.Parent.Kind != HandleKind.TypeReference)
                {
                    continue;
                }

                var parentFullName = ResolveTypeReferenceFullName(reader, (TypeReferenceHandle)member.Parent, out _);
                var memberName = reader.GetString(member.Name);
                var fullMember = $"{parentFullName}::{memberName}";

                if (parentFullName == ScriptEventsType && memberName is not ("FireInformation" or "FireWarning" or "FireError"))
                {
                    AddFinding("unsupportedDtsApi", "blocker", fullMember,
                        $"Local .NET supports Dts.Events.FireInformation, FireWarning and FireError. It cannot run '{fullMember}'.");
                }
                else if (ForbiddenComMarshalMethods.Contains(fullMember))
                {
                    AddFinding(
                        "windowsApi",
                        "blocker",
                        fullMember,
                        $"Uses Windows COM activation API '{fullMember}', which requires the Windows host runtime.");
                }
                else if (DynamicReflectionMethods.Contains(fullMember))
                {
                    if (checkResolver && fullMember == "System.Reflection.Assembly::Load")
                    {
                        checkResolver = false;
                        if (UsedOnlyByTierAResolver(peReader, reader, handle)) continue;
                    }
                    AddFinding(
                        "dynamicReflection",
                        "warning",
                        fullMember,
                        $"Uses dynamic reflection ('{fullMember}'); runtime cross-platform compatibility cannot be guaranteed statically.");
                }
            }

            return BuildResult(assemblyName, isPureIl, hasBlocker, hasDynamicWarning, findings, referencedDts, peBytes.Length);
        }
        catch (Exception ex) when (ex is BadImageFormatException or IOException or InvalidOperationException)
        {
            var msg = $"Could not parse PE/IL metadata: {ex.Message}";
            AddFinding("corruptPe", "blocker", label, msg);
            return new IlPortabilityScanResult(
                AssemblyName: assemblyName,
                IsPureIl: false,
                IsCrossPlatformCompatible: false,
                HasDynamicReflectionWarnings: false,
                Findings: findings,
                ReferencedDtsTypes: [.. referencedDts],
                ScannedBytes: peBytes.Length,
                Error: msg);
        }
    }

    // TierAProjectStager emits Assembly.Load(byte[]) for embedded resources. The compiler can share that
    // MemberRef with user code. Keep the warning if the token occurs anywhere outside the generated method,
    // including a delegate reference. A coincidental byte match also conservatively keeps the warning.
    private static bool UsedOnlyByTierAResolver(PEReader pe, MetadataReader reader, MemberReferenceHandle handle)
    {
        Span<byte> token = stackalloc byte[4];
        BinaryPrimitives.WriteInt32LittleEndian(token, MetadataTokens.GetToken(handle));
        var found = false;
        var remaining = MaxInspectBytes;
        foreach (var methodHandle in reader.MethodDefinitions)
        {
            var method = reader.GetMethodDefinition(methodHandle);
            if (method.RelativeVirtualAddress == 0) continue;
            if ((method.ImplAttributes & MethodImplAttributes.CodeTypeMask) != MethodImplAttributes.IL) return false;
            var body = pe.GetMethodBody(method.RelativeVirtualAddress);
            // Overlapping method bodies in a malformed image must not turn this into an unbounded scan.
            if (body.Size > remaining) return false;
            remaining -= body.Size;
            var il = body.GetILContent().AsSpan();
            var offset = il.IndexOf(token);
            if (offset < 0) continue;
            if (found || offset == 0 || il[offset - 1] != (byte)ILOpCode.Call
                || il[(offset + token.Length)..].IndexOf(token) >= 0
                || !reader.StringComparer.Equals(method.Name, "LoadEmbeddedAssembly")
                || (method.Attributes & (MethodAttributes.MemberAccessMask | MethodAttributes.Static))
                    != (MethodAttributes.Private | MethodAttributes.Static))
                return false;
            var owner = reader.GetTypeDefinition(method.GetDeclaringType());
            if (!reader.StringComparer.Equals(owner.Name, "VariaAssemblyResolveBootstrapper")
                || (owner.Attributes & (TypeAttributes.Abstract | TypeAttributes.Sealed)) != (TypeAttributes.Abstract | TypeAttributes.Sealed)
                || !owner.GetFields().Any(h => reader.StringComparer.Equals(reader.GetFieldDefinition(h).Name, "ResourcePrefix"))
                || !owner.GetMethods().Any(h => reader.StringComparer.Equals(reader.GetMethodDefinition(h).Name, "EnsureInstalled")))
                return false;
            found = true;
        }
        return found;
    }

    private static bool IsForbiddenWindowsType(string fullName)
    {
        if (AllowedMicrosoftWin32Types.Contains(fullName))
        {
            return false;
        }

        foreach (var prefix in ForbiddenWindowsNamespacePrefixes)
        {
            if (fullName.Equals(prefix, StringComparison.Ordinal)
                || fullName.StartsWith(prefix + ".", StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }

    private static string ResolveTypeDefinitionFullName(MetadataReader reader, TypeDefinitionHandle handle)
    {
        const int maxNestingDepth = 16;
        var names = new List<string>(4);
        var current = handle;
        var topNamespace = string.Empty;

        for (var depth = 0; depth < maxNestingDepth; depth++)
        {
            var typeDef = reader.GetTypeDefinition(current);
            names.Add(reader.GetString(typeDef.Name));
            var declaring = typeDef.GetDeclaringType();
            if (!declaring.IsNil)
            {
                current = declaring;
                continue;
            }

            topNamespace = reader.GetString(typeDef.Namespace);
            break;
        }

        names.Reverse();
        var nestedName = string.Join("+", names);
        return string.IsNullOrEmpty(topNamespace) ? nestedName : $"{topNamespace}.{nestedName}";
    }

    private static string ResolveTypeReferenceFullName(
        MetadataReader reader,
        TypeReferenceHandle handle,
        out string topNamespace)
    {
        const int maxNestingDepth = 16;
        var names = new List<string>(4);
        var current = handle;
        topNamespace = string.Empty;

        for (var depth = 0; depth < maxNestingDepth; depth++)
        {
            var typeRef = reader.GetTypeReference(current);
            names.Add(reader.GetString(typeRef.Name));
            if (typeRef.ResolutionScope.Kind == HandleKind.TypeReference)
            {
                current = (TypeReferenceHandle)typeRef.ResolutionScope;
                continue;
            }

            topNamespace = reader.GetString(typeRef.Namespace);
            break;
        }

        names.Reverse();
        var nestedName = string.Join("+", names);
        return string.IsNullOrEmpty(topNamespace) ? nestedName : $"{topNamespace}.{nestedName}";
    }

    private static IlPortabilityScanResult BuildResult(
        string assemblyName,
        bool isPureIl,
        bool hasBlocker,
        bool hasDynamicWarning,
        List<IlPortabilityFinding> findings,
        SortedSet<string> referencedDts,
        long scannedBytes)
    {
        return new IlPortabilityScanResult(
            AssemblyName: assemblyName,
            IsPureIl: isPureIl,
            IsCrossPlatformCompatible: isPureIl && !hasBlocker,
            HasDynamicReflectionWarnings: hasDynamicWarning,
            Findings: findings,
            ReferencedDtsTypes: [.. referencedDts],
            ScannedBytes: scannedBytes);
    }
}
