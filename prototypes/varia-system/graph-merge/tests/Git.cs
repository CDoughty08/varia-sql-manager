using System.Diagnostics;

namespace Varia.Proofs.GraphMerge.Tests;

/// <summary>git merge-file on the same three files. It needs no repository, and what a person has set for Git is not read.</summary>
static class Git
{
    public static (string Text, bool Asks) Merge(string origin, string yours, string theirs, string? algorithm = null)
    {
        var folder = Directory.CreateTempSubdirectory("varia-graph-merge-");
        try
        {
            string Write(string name, string text) { var path = Path.Combine(folder.FullName, name); File.WriteAllText(path, text); return path; }
            string[] files = [Write("yours", yours), Write("base", origin), Write("theirs", theirs)];
            var (code, text) = Run(folder.FullName, ["merge-file", "-p", .. algorithm == null ? Array.Empty<string>() : [$"--diff-algorithm={algorithm}"], .. files]);
            // Git gives the number of conflicts, and more than 127 if it could not run.
            if (code is < 0 or > 127) throw new InvalidOperationException($"git merge-file ended with {code}");
            return (text, code > 0);
        }
        finally { folder.Delete(true); }
    }

    public static string Version => Run(Path.GetTempPath(), ["--version"]).Text.Trim();

    static (int Code, string Text) Run(string folder, string[] arguments)
    {
        var start = new ProcessStartInfo("git", arguments) { WorkingDirectory = folder, RedirectStandardOutput = true, StandardOutputEncoding = System.Text.Encoding.UTF8 };
        start.Environment["GIT_CONFIG_NOSYSTEM"] = "1";
        start.Environment["GIT_CONFIG_GLOBAL"] = Path.Combine(folder, "no-settings");
        start.Environment["GIT_CEILING_DIRECTORIES"] = Path.GetDirectoryName(folder);
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Git did not start");
        var text = process.StandardOutput.ReadToEnd();
        process.WaitForExit();
        return (process.ExitCode, text);
    }
}
