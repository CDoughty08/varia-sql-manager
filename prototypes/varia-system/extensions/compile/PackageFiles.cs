using System.Text.Json;

namespace Varia.Proof.Extensions;

/// <summary>
/// The files of the restored packages, as project.assets.json lists them. Only references, libraries and native files are
/// read. Build scripts, analyzers and generators are listed there too, or found beside them, and are left alone.
/// </summary>
/// <param name="References">What the compiler reads.</param>
/// <param name="Files">What the extension needs when it runs: the source, and the place in the folder of the extension.</param>
internal sealed record PackageFiles(IReadOnlyList<string> References, IReadOnlyList<(string Source, string Place)> Files)
{
    public static PackageFiles Read(string? assets)
    {
        if (assets is null) return new([], []);
        using JsonDocument document = JsonDocument.Parse(File.ReadAllText(assets));
        JsonElement root = document.RootElement;
        string[] folders = [.. root.GetProperty("packageFolders").EnumerateObject().Select(folder => folder.Name)];
        List<string> references = [];
        List<(string, string)> files = [];
        // One target: the restored project names one framework and no system, so files for every system are listed.
        foreach (JsonProperty package in root.GetProperty("targets").EnumerateObject().Single().Value.EnumerateObject())
        {
            JsonElement library = root.GetProperty("libraries").GetProperty(package.Name);
            if (library.GetProperty("type").GetString() != "package") continue;
            string inFolder = library.GetProperty("path").GetString()!;
            string home = folders.Select(folder => Path.Combine(folder, inFolder)).First(Directory.Exists);
            foreach ((string file, _) in Listed(package.Value, "compile")) references.Add(Path.Combine(home, file));
            foreach ((string file, _) in Listed(package.Value, "runtime")) files.Add((Path.Combine(home, file), $"lib/{Path.GetFileName(file)}"));
            foreach ((string file, JsonElement about) in Listed(package.Value, "resource")) files.Add((Path.Combine(home, file), $"lib/{about.GetProperty("locale").GetString()}/{Path.GetFileName(file)}"));
            foreach ((string file, JsonElement about) in Listed(package.Value, "runtimeTargets"))
            {
                string system = about.GetProperty("rid").GetString()!;
                if (!IsOurs(system)) continue;
                string kind = about.GetProperty("assetType").GetString() == "native" ? "native" : "lib";
                files.Add((Path.Combine(home, file), $"runtimes/{system}/{kind}/{Path.GetFileName(file)}"));
            }
        }
        return new(references, files);
    }

    private static IEnumerable<(string File, JsonElement About)> Listed(JsonElement package, string kind) =>
        package.TryGetProperty(kind, out JsonElement group)
            ? group.EnumerateObject().Where(file => Path.GetFileName(file.Name) != "_._").Select(file => (file.Name, file.Value))
            : [];

    // Packages also bring files for phones and browsers.
    private static bool IsOurs(string system) => system.Split('-')[0] is "win" or "linux" or "osx" or "unix";
}
