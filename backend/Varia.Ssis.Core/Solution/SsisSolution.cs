using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace Varia.Ssis.Core;

public enum SsisSolutionFormat
{
    Sln = 0,
    Slnx = 1,
}

public sealed class SsisSolutionProject
{
    public const string SsisProjectTypeGuidLegacy = "159641D6-6404-4A2A-AE62-294DE0FE8301";
    public const string SsisProjectTypeGuidModern = "C9674DCB-5085-4A16-B785-4C70DD1589BD";

    public required string Name { get; set; }
    public required string RelativePath { get; set; }
    public string TypeGuid { get; set; } = SsisProjectTypeGuidModern;
    public string ProjectGuid { get; set; } = string.Empty;
    public string? FolderPath { get; set; }
    public List<string> RawInnerLines { get; init; } = [];
    public Dictionary<string, string> ExtraAttributes { get; init; } = new(StringComparer.Ordinal);
    public List<XNode> ChildNodes { get; init; } = [];

    public bool IsSsisProject =>
        RelativePath.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase)
        || string.Equals(NormalizeGuid(TypeGuid), SsisProjectTypeGuidLegacy, StringComparison.OrdinalIgnoreCase)
        || string.Equals(NormalizeGuid(TypeGuid), SsisProjectTypeGuidModern, StringComparison.OrdinalIgnoreCase);

    internal static string NormalizeGuid(string guid) => guid.Trim().Trim('{', '}').ToUpperInvariant();
}

public sealed class SsisSolutionFolder
{
    public required string Name { get; set; }
    public Dictionary<string, string> ExtraAttributes { get; init; } = new(StringComparer.Ordinal);
    public List<XNode> ExtraNodes { get; init; } = [];
}

public sealed class SsisSolution
{
    public SsisSolutionFormat Format { get; set; } = SsisSolutionFormat.Sln;
    public string FormatVersion { get; set; } = "12.00";
    public List<string> HeaderLines { get; init; } = [];
    public List<SsisSolutionProject> Projects { get; init; } = [];
    public List<SsisSolutionFolder> Folders { get; init; } = [];
    public List<string> GlobalLines { get; init; } = [];
    public List<XNode> UnknownSlnxNodes { get; init; } = [];

    public IReadOnlyList<SsisSolutionProject> SsisProjects => [.. Projects.Where(project => project.IsSsisProject)];
}

public static partial class SsisSolutionSerializer
{
    [GeneratedRegex("^Project\\(\"\\{([^}]+)\\}\"\\)\\s*=\\s*\"([^\"]*)\"\\s*,\\s*\"([^\"]*)\"\\s*,\\s*\"\\{([^}]+)\\}\"\\s*$", RegexOptions.CultureInvariant)]
    private static partial Regex SlnProjectHeader();

    public const long MaxSolutionBytes = 16L * 1024 * 1024;

    public static SsisSolution LoadFile(string rootPath, string candidatePath, SsisXmlLimits? limits = null)
    {
        var resolved = SsisPathGuard.ResolveContainedPath(rootPath, candidatePath);
        var info = new FileInfo(resolved);
        if (!info.Exists)
        {
            throw new FileNotFoundException("Solution file does not exist.", resolved);
        }
        if (info.Length > MaxSolutionBytes)
        {
            throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, $"Solution file exceeds the maximum size of {MaxSolutionBytes} bytes.");
        }

        var content = File.ReadAllText(resolved, Encoding.UTF8);
        return resolved.EndsWith(".slnx", StringComparison.OrdinalIgnoreCase)
            ? ParseSlnx(content, limits)
            : ParseSln(content);
    }

    public static SsisSolution ParseSln(string content)
    {
        ArgumentNullException.ThrowIfNull(content);

        var normalized = content.TrimStart('\uFEFF').Replace("\r\n", "\n").Replace('\r', '\n');
        var lines = normalized.Split('\n');

        var solution = new SsisSolution { Format = SsisSolutionFormat.Sln };
        var sawHeader = false;
        var inGlobal = false;
        SsisSolutionProject? currentProject = null;

        for (var i = 0; i < lines.Length; i++)
        {
            var line = lines[i];
            if (i == lines.Length - 1 && line.Length == 0)
            {
                break;
            }

            if (currentProject is not null)
            {
                if (line.Trim().Equals("EndProject", StringComparison.Ordinal))
                {
                    solution.Projects.Add(currentProject);
                    currentProject = null;
                }
                else
                {
                    currentProject.RawInnerLines.Add(line);
                }
                continue;
            }

            if (inGlobal)
            {
                solution.GlobalLines.Add(line);
                if (line.Trim().Equals("EndGlobal", StringComparison.Ordinal))
                {
                    inGlobal = false;
                }
                continue;
            }

            const string formatPrefix = "Microsoft Visual Studio Solution File, Format Version ";
            if (line.StartsWith(formatPrefix, StringComparison.Ordinal))
            {
                sawHeader = true;
                solution.FormatVersion = line[formatPrefix.Length..].Trim();
                continue;
            }

            if (line.StartsWith("Project(", StringComparison.Ordinal))
            {
                var match = SlnProjectHeader().Match(line);
                if (!match.Success)
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Malformed .sln Project declaration at line {i + 1}.");
                }

                currentProject = new SsisSolutionProject
                {
                    TypeGuid = match.Groups[1].Value.Trim().ToUpperInvariant(),
                    Name = match.Groups[2].Value,
                    RelativePath = match.Groups[3].Value.Replace('\\', '/'),
                    ProjectGuid = match.Groups[4].Value.Trim().ToUpperInvariant(),
                };
                continue;
            }

            if (line.Trim().Equals("Global", StringComparison.Ordinal))
            {
                inGlobal = true;
                solution.GlobalLines.Add(line);
                continue;
            }

            if (solution.Projects.Count == 0 && solution.GlobalLines.Count == 0)
            {
                if (line.Length > 0 || sawHeader)
                {
                    solution.HeaderLines.Add(line);
                }
            }
        }

        if (!sawHeader)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Missing Visual Studio .sln format version header.");
        }

        if (currentProject is not null)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Unterminated Project block in .sln file.");
        }

        if (inGlobal)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Unterminated Global block in .sln file.");
        }

        // Trim leading/trailing blank header lines so formatting stays deterministic.
        while (solution.HeaderLines.Count > 0 && string.IsNullOrEmpty(solution.HeaderLines[0]))
        {
            solution.HeaderLines.RemoveAt(0);
        }
        while (solution.HeaderLines.Count > 0 && string.IsNullOrEmpty(solution.HeaderLines[^1]))
        {
            solution.HeaderLines.RemoveAt(solution.HeaderLines.Count - 1);
        }

        return solution;
    }

    public static string WriteSln(SsisSolution solution)
    {
        ArgumentNullException.ThrowIfNull(solution);

        var sb = new StringBuilder(1024);
        sb.Append("Microsoft Visual Studio Solution File, Format Version ")
          .Append(string.IsNullOrWhiteSpace(solution.FormatVersion) ? "12.00" : solution.FormatVersion.Trim())
          .Append('\n');

        foreach (var header in solution.HeaderLines)
        {
            sb.Append(header).Append('\n');
        }

        var resolvedGuids = new List<string>(solution.Projects.Count);
        foreach (var project in solution.Projects)
        {
            var typeGuid = SsisSolutionProject.NormalizeGuid(string.IsNullOrWhiteSpace(project.TypeGuid)
                ? SsisSolutionProject.SsisProjectTypeGuidModern
                : project.TypeGuid);
            var projectGuid = SsisSolutionProject.NormalizeGuid(string.IsNullOrWhiteSpace(project.ProjectGuid)
                ? DeriveDeterministicProjectGuid(project.Name, project.RelativePath)
                : project.ProjectGuid);
            resolvedGuids.Add(projectGuid);
            var slnPath = project.RelativePath.Replace('/', '\\');

            sb.Append("Project(\"{")
              .Append(typeGuid)
              .Append("}\") = \"")
              .Append(project.Name)
              .Append("\", \"")
              .Append(slnPath)
              .Append("\", \"{")
              .Append(projectGuid)
              .Append("}\"\n");

            foreach (var inner in project.RawInnerLines)
            {
                sb.Append(inner).Append('\n');
            }

            sb.Append("EndProject\n");
        }

        if (solution.GlobalLines.Count > 0)
        {
            foreach (var globalLine in solution.GlobalLines)
            {
                sb.Append(globalLine).Append('\n');
            }
        }
        else
        {
            sb.Append("Global\n");
            sb.Append("\tGlobalSection(SolutionConfigurationPlatforms) = preSolution\n");
            sb.Append("\t\tDevelopment|Default = Development|Default\n");
            sb.Append("\tEndGlobalSection\n");
            sb.Append("\tGlobalSection(ProjectConfigurationPlatforms) = postSolution\n");
            foreach (var projectGuid in resolvedGuids)
            {
                sb.Append("\t\t{").Append(projectGuid).Append("}.Development|Default.ActiveCfg = Development\n");
                sb.Append("\t\t{").Append(projectGuid).Append("}.Development|Default.Build.0 = Development\n");
            }
            sb.Append("\tEndGlobalSection\n");
            sb.Append("EndGlobal\n");
        }

        return sb.ToString();
    }

    public static SsisSolution ParseSlnx(string xml, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.Parse(xml, limits);
        var root = doc.Root;
        if (root is null || !root.Name.LocalName.Equals("Solution", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .slnx file must be <Solution>.");
        }

        var solution = new SsisSolution { Format = SsisSolutionFormat.Slnx };

        foreach (var node in root.Nodes())
        {
            if (node is XElement element)
            {
                if (element.Name.LocalName.Equals("Project", StringComparison.Ordinal))
                {
                    solution.Projects.Add(ParseSlnxProject(element, folderPath: null));
                }
                else if (element.Name.LocalName.Equals("Folder", StringComparison.Ordinal))
                {
                    var folderName = element.Attribute("Name")?.Value ?? string.Empty;
                    var folder = new SsisSolutionFolder { Name = folderName };
                    foreach (var attr in element.Attributes())
                    {
                        if (!attr.IsNamespaceDeclaration && !attr.Name.LocalName.Equals("Name", StringComparison.Ordinal))
                        {
                            folder.ExtraAttributes[attr.Name.LocalName] = attr.Value;
                        }
                    }

                    foreach (var childNode in element.Nodes())
                    {
                        if (childNode is XElement child)
                        {
                            if (child.Name.LocalName.Equals("Project", StringComparison.Ordinal))
                            {
                                solution.Projects.Add(ParseSlnxProject(child, folderName));
                            }
                            else
                            {
                                folder.ExtraNodes.Add(new XElement(child));
                            }
                        }
                        else if (childNode is XComment childComment)
                        {
                            folder.ExtraNodes.Add(new XComment(childComment));
                        }
                    }

                    solution.Folders.Add(folder);
                }
                else
                {
                    solution.UnknownSlnxNodes.Add(new XElement(element));
                }
            }
            else if (node is XComment comment)
            {
                solution.UnknownSlnxNodes.Add(new XComment(comment));
            }
        }

        return solution;
    }

    public static string WriteSlnx(SsisSolution solution)
    {
        ArgumentNullException.ThrowIfNull(solution);

        var root = new XElement("Solution");

        foreach (var project in solution.Projects.Where(p => string.IsNullOrEmpty(p.FolderPath)))
        {
            root.Add(BuildSlnxProjectElement(project));
        }

        var projectsByFolder = solution.Projects
            .Where(p => !string.IsNullOrEmpty(p.FolderPath))
            .GroupBy(p => p.FolderPath!, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

        var emittedFolders = new HashSet<string>(StringComparer.Ordinal);
        foreach (var folder in solution.Folders)
        {
            emittedFolders.Add(folder.Name);
            var folderElement = new XElement("Folder", new XAttribute("Name", folder.Name));
            foreach (var (attrKey, attrVal) in folder.ExtraAttributes.OrderBy(pair => pair.Key, StringComparer.Ordinal))
            {
                folderElement.Add(new XAttribute(attrKey, attrVal));
            }
            if (projectsByFolder.TryGetValue(folder.Name, out var folderProjects))
            {
                foreach (var project in folderProjects)
                {
                    folderElement.Add(BuildSlnxProjectElement(project));
                }
            }
            foreach (var extraNode in folder.ExtraNodes)
            {
                folderElement.Add(CloneNode(extraNode));
            }
            root.Add(folderElement);
        }

        foreach (var (folderName, folderProjects) in projectsByFolder)
        {
            if (emittedFolders.Contains(folderName))
            {
                continue;
            }
            var folderElement = new XElement("Folder", new XAttribute("Name", folderName));
            foreach (var project in folderProjects)
            {
                folderElement.Add(BuildSlnxProjectElement(project));
            }
            root.Add(folderElement);
        }

        foreach (var unknown in solution.UnknownSlnxNodes)
        {
            root.Add(CloneNode(unknown));
        }

        var doc = new XDocument(root);
        return SsisXml.WriteCanonical(doc, omitXmlDeclaration: true);
    }

    private static SsisSolutionProject ParseSlnxProject(XElement element, string? folderPath)
    {
        var path = element.Attribute("Path")?.Value;
        if (string.IsNullOrWhiteSpace(path))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "<Project> element in .slnx is missing a Path attribute.");
        }

        var normalizedPath = path.Replace('\\', '/');
        var name = Path.GetFileNameWithoutExtension(normalizedPath);
        var type = element.Attribute("Type")?.Value ?? (normalizedPath.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase)
            ? SsisSolutionProject.SsisProjectTypeGuidModern
            : string.Empty);
        var id = element.Attribute("Id")?.Value ?? string.Empty;

        var project = new SsisSolutionProject
        {
            Name = name,
            RelativePath = normalizedPath,
            TypeGuid = type.Trim('{', '}'),
            ProjectGuid = id.Trim('{', '}'),
            FolderPath = folderPath,
        };

        foreach (var attr in element.Attributes())
        {
            if (attr.Name.LocalName is "Path" or "Type" or "Id")
            {
                continue;
            }
            project.ExtraAttributes[attr.Name.LocalName] = attr.Value;
        }

        foreach (var childNode in element.Nodes())
        {
            if (childNode is XElement or XComment)
            {
                project.ChildNodes.Add(CloneNode(childNode));
            }
        }

        return project;
    }

    private static XElement BuildSlnxProjectElement(SsisSolutionProject project)
    {
        var el = new XElement("Project", new XAttribute("Path", project.RelativePath.Replace('\\', '/')));
        if (!string.IsNullOrWhiteSpace(project.TypeGuid))
        {
            el.Add(new XAttribute("Type", project.TypeGuid));
        }
        if (!string.IsNullOrWhiteSpace(project.ProjectGuid))
        {
            el.Add(new XAttribute("Id", project.ProjectGuid));
        }
        foreach (var (key, value) in project.ExtraAttributes.OrderBy(pair => pair.Key, StringComparer.Ordinal))
        {
            el.Add(new XAttribute(key, value));
        }
        foreach (var child in project.ChildNodes)
        {
            el.Add(CloneNode(child));
        }
        return el;
    }

    private static string DeriveDeterministicProjectGuid(string name, string relativePath)
    {
        var key = (name ?? string.Empty) + "\0" + (relativePath ?? string.Empty).Replace('\\', '/').ToUpperInvariant();
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(key));
        Span<byte> bytes = stackalloc byte[16];
        hash.AsSpan(0, 16).CopyTo(bytes);
        bytes[6] = (byte)((bytes[6] & 0x0F) | 0x50);
        bytes[8] = (byte)((bytes[8] & 0x3F) | 0x80);
        return new Guid(bytes).ToString("D").ToUpperInvariant();
    }

    private static XNode CloneNode(XNode node) => node switch
    {
        XElement element => new XElement(element),
        XComment comment => new XComment(comment),
        _ => node,
    };
}
