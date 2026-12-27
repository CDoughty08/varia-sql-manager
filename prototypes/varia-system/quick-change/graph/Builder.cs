using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using Varia.Proof.Core;
using Varia.Proof.Extensions;
using Varia.Proof.Rows;

namespace Varia.Proof.QuickChange;

/// <param name="Folders">The compiled extension of each part. Empty if there is an error.</param>
/// <param name="Compiled">The parts that were compiled now, and the process that did it. The others were there already.</param>
public sealed record Build(IReadOnlyDictionary<string, string> Folders, IReadOnlyList<(string Part, int ProcessId)> Compiled, IReadOnlyList<string> Errors);

/// <summary>
/// Compiles the parts whose C# has changed. A part lies in a folder that is named after the hash of everything that goes into it.
/// So changed text can never find the old file, and text that is the same finds what was made from it.
/// </summary>
public sealed class Builder(string folder, Func<CompileRequest, Task<CompileResult>> compile)
{
    private static readonly string[] Shared = [typeof(IRowStep).Assembly.Location, typeof(Scope).Assembly.Location];
    // The parts are compiled against these two, and by this compiler.
    private static readonly string Around = string.Join(" ", new[] { typeof(IRowStep), typeof(Scope), typeof(CompileRequest) }.Select(type => type.Module.ModuleVersionId));

    public async Task<Build> BuildAsync(IReadOnlyList<Part> parts)
    {
        Dictionary<string, string> folders = parts.ToDictionary(part => part.Name, part => Path.Combine(folder, "parts", $"{part.Name}-{Hash(part)}"));
        Part[] missing = [.. parts.Where(part => !File.Exists(Path.Combine(folders[part.Name], Manifest.FileName)))];
        CompileResult[] made = await Task.WhenAll(missing.Select(part => CompileAsync(part, folders[part.Name])));
        string[] errors = [.. missing.Zip(made).SelectMany(one => one.Second.Errors.Select(error => LoadOrders.ErrorOf(one.First, error)))];
        return new(errors.Length == 0 ? folders : new(), [.. missing.Zip(made, (part, result) => (part.Name, result.ProcessId))], errors);
    }

    private async Task<CompileResult> CompileAsync(Part part, string output)
    {
        // A compile that was killed can leave a folder that is not complete.
        if (Directory.Exists(output)) Directory.Delete(output, recursive: true);
        string sources = Path.Combine(folder, "sources");
        Directory.CreateDirectory(sources);
        string file = Path.Combine(sources, $"{Path.GetFileName(output)}.cs");
        await File.WriteAllTextAsync(file, part.Source);
        return await compile(new CompileRequest { Name = part.Name, Sources = [file], Output = output, Shared = Shared });
    }

    private static string Hash(Part part) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{Around}\n{part.Name}\n{part.Source}")))[..24];
}
