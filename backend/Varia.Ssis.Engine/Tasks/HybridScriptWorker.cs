using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.Engine.ControlFlow;

namespace Varia.Ssis.Engine.Tasks;

internal static class HybridScriptWorker
{
    // Both hosts receive the Windows snapshot. Read the generated proxy's pinned worker
    // without loading the .NET Framework assembly or staging any of its other resources.
    internal static IReadOnlyList<SsisScriptBinaryItem> LocalItems(
        SsisExecutionOptions options, string project, IReadOnlyList<SsisScriptBinaryItem> items)
    {
        if (!options.WorkspaceTrusted || options.HybridRemoteProxy is null || items.Count != 1
            || items[0].Name != project || items[0].Bytes.Length is 0 or > SsisScriptLimits.MaxBinaryBytes)
            return items;

        try
        {
            using var stream = new MemoryStream(items[0].Bytes, writable: false);
            using var pe = new PEReader(stream);
            if (!pe.HasMetadata) return items;
            var metadata = pe.GetMetadataReader();
            const string shim = TierAProjectStager.EmbeddedResourcePrefix + TierBProjectStager.ProxyShimFileName;
            var fileName = project + ".Worker.dll";
            var resourceName = "Varia.Worker." + fileName;
            var proxy = false;
            long? offset = null;
            foreach (var handle in metadata.ManifestResources)
            {
                var resource = metadata.GetManifestResource(handle);
                if (!resource.Implementation.IsNil) continue;
                if (metadata.StringComparer.Equals(resource.Name, shim)) proxy = true;
                if (!metadata.StringComparer.Equals(resource.Name, resourceName)) continue;
                if (offset is not null) throw new BadImageFormatException();
                offset = resource.Offset;
            }
            if (!proxy) return items; // Ordinary Tier A assemblies still use the facade.
            if (!metadata.IsAssembly || !metadata.StringComparer.Equals(metadata.GetAssemblyDefinition().Name, project)
                || offset is null || pe.PEHeaders.CorHeader?.ResourcesDirectory is not { } directory
                || directory.Size < sizeof(int) || offset.Value > directory.Size - sizeof(int))
                throw new BadImageFormatException();

            var section = pe.GetSectionData(directory.RelativeVirtualAddress);
            if (directory.Size > section.Length) throw new BadImageFormatException();
            var reader = section.GetReader((int)offset.Value, directory.Size - (int)offset.Value);
            var length = reader.ReadInt32();
            if (length is <= 0 or > SsisScriptLimits.MaxBinaryBytes || length > reader.RemainingBytes)
                throw new BadImageFormatException();
            var bytes = reader.ReadBytes(length);
            var digest = Convert.ToHexString(SHA256.HashData(bytes));
            if (!digest.Equals(ReadWorkerDigest(metadata, project), StringComparison.OrdinalIgnoreCase))
                throw new BadImageFormatException();
            return [new SsisScriptBinaryItem(fileName, bytes)];
        }
        catch (Exception error) when (error is BadImageFormatException or InvalidOperationException or ArgumentException or IOException)
        {
            throw new SsisEngineException(SsisEngineErrorCodes.ScriptLoadError,
                "Cannot verify the Hybrid Split script worker. Rebuild the script with a framework-dependent worker.", error);
        }
    }

    private static string ReadWorkerDigest(MetadataReader metadata, string project)
    {
        // VariaCaptureWorkerHash emits this literal for the Windows proxy before compilation.
        foreach (var handle in metadata.TypeDefinitions)
        {
            var type = metadata.GetTypeDefinition(handle);
            if (!metadata.StringComparer.Equals(type.Name, "VariaWorkerDigest")
                || !metadata.StringComparer.Equals(type.Namespace, project)) continue;
            foreach (var fieldHandle in type.GetFields())
            {
                var field = metadata.GetFieldDefinition(fieldHandle);
                if (!metadata.StringComparer.Equals(field.Name, "Sha256") || field.GetDefaultValue().IsNil) continue;
                var constant = metadata.GetConstant(field.GetDefaultValue());
                var value = metadata.GetBlobReader(constant.Value);
                if (constant.TypeCode == ConstantTypeCode.String && value.Length == 64 * sizeof(char))
                    return value.ReadUTF16(value.Length);
            }
        }
        throw new BadImageFormatException();
    }
}
