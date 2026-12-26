using System.Text.Json;

namespace Varia.Proof.Extensions;

/// <summary>What the compile program is asked to do. It gets this as a JSON file.</summary>
public sealed record CompileRequest
{
    /// <summary>The name of the extension and of its assembly.</summary>
    public required string Name { get; init; }
    public required string[] Sources { get; init; }
    /// <summary>A folder that is new or empty. The extension is complete once <c>extension.json</c> is in it.</summary>
    public required string Output { get; init; }
    /// <summary>The project.assets.json that a restore wrote, or null without packages. See Packages.RestoreAsync.</summary>
    public string? Packages { get; init; }
    /// <summary>The folders of the compiled extensions that this one builds on, and of those that they build on.</summary>
    public string[] BuildsOn { get; init; } = [];
    /// <summary>Files with types that the program that loads the extension shares with it.</summary>
    public string[] Shared { get; init; } = [];
    /// <summary>Without optimization, for a debugger. The .pdb file is always written.</summary>
    public bool Debug { get; init; }
}

/// <summary>The answer of the compile program. There is none if it crashed.</summary>
/// <param name="Notes">What the author should know although it compiled, such as a library that the base extension replaced.</param>
/// <param name="PeakBytes">The most memory that the process had, or 0 where the system does not say.</param>
public sealed record CompileAnswer(bool Succeeded, string[] Errors, string[] Notes, long PeakBytes);

/// <summary>The file extension.json beside a compiled extension.</summary>
public sealed record Manifest(string Name, string[] BuildsOn, string[] Shared)
{
    public const string FileName = "extension.json";

    public static Manifest Read(string folder)
    {
        string path = Path.Combine(folder, FileName);
        if (!File.Exists(path)) throw new FileNotFoundException($"{folder} holds no compiled extension: {FileName} is missing.", path);
        return JsonSerializer.Deserialize<Manifest>(File.ReadAllText(path))!;
    }
}
