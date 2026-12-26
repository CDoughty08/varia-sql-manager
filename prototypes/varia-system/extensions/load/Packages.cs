using System.Diagnostics;
using System.Xml.Linq;

namespace Varia.Proof.Extensions;

/// <summary>
/// Fetches packages with NuGet, which runs nothing out of them. The .NET SDK does it here. Varia needs a way without it,
/// which this proof does not try.
/// </summary>
public static class Packages
{
    /// <param name="folder">A folder for this one restore.</param>
    /// <param name="packages">Exact versions. NuGet adds what they need.</param>
    /// <param name="source">A folder with more packages. They are then unpacked below <paramref name="folder"/>, not in the cache of the user.</param>
    /// <returns>The file for <see cref="CompileRequest.Packages"/>.</returns>
    public static async Task<string> RestoreAsync(string folder, IEnumerable<(string Name, string Version)> packages, string? source = null)
    {
        Directory.CreateDirectory(folder);
        var properties = new XElement("PropertyGroup", new XElement("TargetFramework", "net11.0"), new XElement("ManagePackageVersionsCentrally", "false"), new XElement("NuGetAudit", "false"));
        if (source is not null) properties.Add(new XElement("RestoreAdditionalProjectSources", source), new XElement("RestorePackagesPath", Path.Combine(folder, "unpacked")));
        // The build settings of a folder above must not count, so the imports are written out.
        var project = new XElement("Project",
            new XElement("PropertyGroup", new XElement("ImportDirectoryBuildProps", "false"), new XElement("ImportDirectoryBuildTargets", "false")),
            new XElement("Import", new XAttribute("Project", "Sdk.props"), new XAttribute("Sdk", "Microsoft.NET.Sdk")),
            properties,
            new XElement("ItemGroup", packages.Select(package => new XElement("PackageReference", new XAttribute("Include", package.Name), new XAttribute("Version", $"[{package.Version}]")))),
            new XElement("Import", new XAttribute("Project", "Sdk.targets"), new XAttribute("Sdk", "Microsoft.NET.Sdk")));
        string path = Path.Combine(folder, "Packages.csproj");
        await File.WriteAllTextAsync(path, project.ToString());

        using var process = Process.Start(new ProcessStartInfo("dotnet", ["restore", path, "--verbosity", "quiet"]) { RedirectStandardOutput = true, WorkingDirectory = folder })!;
        string output = await process.StandardOutput.ReadToEndAsync();
        await process.WaitForExitAsync();
        if (process.ExitCode != 0) throw new InvalidOperationException($"The packages could not be fetched: {output}");
        return Path.Combine(folder, "obj", "project.assets.json");
    }
}
