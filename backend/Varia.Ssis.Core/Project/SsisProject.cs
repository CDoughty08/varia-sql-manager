using System.Xml.Linq;

namespace Varia.Ssis.Core;

public sealed class SsisProjectConfiguration
{
    public required string Name { get; set; }
    public SsisTargetServerVersion TargetServerVersion { get; set; } = SsisTargetServerVersion.SqlServer2022;
    public SsisProtectionLevel ProtectionLevel { get; set; } = SsisProtectionLevel.DontSaveSensitive;
    public Dictionary<string, string> ExtraOptions { get; init; } = new(StringComparer.Ordinal);
    public List<XElement> ExtraOptionElements { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];
}

public sealed class SsisProjectPackageEntry
{
    public required string Name { get; set; }
    public required string RelativePath { get; set; }
    public string? DtsId { get; set; }
    public bool EntryPoint { get; set; }
}

public sealed class SsisProjectConnectionEntry
{
    public required string Name { get; set; }
    public required string RelativePath { get; set; }
    public string? DtsId { get; set; }
}

public sealed class SsisProject
{
    public required string Name { get; set; }
    public string ProjectGuid { get; set; } = string.Empty;
    public SsisDeploymentModel DeploymentModel { get; set; } = SsisDeploymentModel.Project;
    public SsisTargetServerVersion TargetServerVersion { get; set; } = SsisTargetServerVersion.SqlServer2022;
    public SsisProtectionLevel ProtectionLevel { get; set; } = SsisProtectionLevel.DontSaveSensitive;
    public string ProductVersion { get; set; } = "16.0.5035.3";
    public string SchemaVersion { get; set; } = "9.0.1.0";
    public string ActiveConfiguration { get; set; } = "Development";
    public List<SsisProjectConfiguration> Configurations { get; init; } = [];
    public List<SsisProjectPackageEntry> Packages { get; init; } = [];
    public List<SsisProjectConnectionEntry> ConnectionManagers { get; init; } = [];
    public Dictionary<string, string> Properties { get; init; } = new(StringComparer.Ordinal);
    public Dictionary<string, Dictionary<XName, string>> PropertyAttributes { get; init; } = new(StringComparer.Ordinal);
    public Dictionary<string, XElement> RawPropertyElements { get; init; } = new(StringComparer.Ordinal);
    public XElement? EncryptedSsisProjectElement { get; set; }
    public Dictionary<XName, string> UnknownSsisProjectAttributes { get; init; } = [];
    public List<XElement> UnknownSsisProjectElements { get; init; } = [];
    public List<XElement> UnknownTopLevelElements { get; init; } = [];
}

public static class SsisProjectSerializer
{
    private static readonly XNamespace Xsi = "http://www.w3.org/2001/XMLSchema-instance";
    private static readonly XNamespace Xsd = "http://www.w3.org/2001/XMLSchema";

    public static SsisProject LoadFile(string rootPath, string dtprojPath, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.LoadFile(rootPath, dtprojPath, limits);
        return ParseDocument(doc, Path.GetFileNameWithoutExtension(dtprojPath));
    }

    public static SsisProject Parse(string xml, string? fallbackName = null, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.Parse(xml, limits);
        return ParseDocument(doc, fallbackName);
    }

    public static SsisProject Parse(XDocument document, string? fallbackName = null)
    {
        ArgumentNullException.ThrowIfNull(document);
        return ParseDocument(document, fallbackName);
    }

    public static string Write(SsisProject project)
    {
        ArgumentNullException.ThrowIfNull(project);

        var root = new XElement(
            "Project",
            new XAttribute(XNamespace.Xmlns + "xsd", Xsd.NamespaceName),
            new XAttribute(XNamespace.Xmlns + "xsi", Xsi.NamespaceName));

        root.Add(new XElement("DeploymentModel", project.DeploymentModel.ToString()));
        root.Add(new XElement("ProductVersion", project.ProductVersion));
        root.Add(new XElement("SchemaVersion", project.SchemaVersion));
        if (!string.IsNullOrWhiteSpace(project.ProjectGuid))
        {
            var trimmedGuid = project.ProjectGuid.Trim().Trim('{', '}');
            if (!string.IsNullOrEmpty(trimmedGuid))
            {
                root.Add(new XElement("ProjectGuid", "{" + trimmedGuid + "}"));
            }
        }

        // Configurations
        var configurations = project.Configurations.Count > 0
            ? project.Configurations
            : [new SsisProjectConfiguration
            {
                Name = string.IsNullOrWhiteSpace(project.ActiveConfiguration) ? "Development" : project.ActiveConfiguration,
                TargetServerVersion = project.TargetServerVersion,
                ProtectionLevel = project.ProtectionLevel,
            }];

        var configsEl = new XElement("Configurations");
        foreach (var config in configurations)
        {
            var optionsEl = new XElement(
                "Options",
                new XElement("TargetServerVersion", config.TargetServerVersion.ToDtprojString()),
                new XElement("ProtectionLevel", config.ProtectionLevel.ToString()));

            var emittedElementNames = new HashSet<string>(
                config.ExtraOptionElements.Select(e => e.Name.LocalName),
                StringComparer.Ordinal);
            foreach (var (key, value) in config.ExtraOptions.OrderBy(pair => pair.Key, StringComparer.Ordinal))
            {
                if (!emittedElementNames.Contains(key))
                {
                    optionsEl.Add(new XElement(key, value));
                }
            }

            foreach (var optEl in config.ExtraOptionElements)
            {
                optionsEl.Add(new XElement(optEl));
            }

            var cfgEl = new XElement(
                "Configuration",
                new XElement("Name", config.Name),
                optionsEl);
            foreach (var unknownCfgChild in config.UnknownElements)
            {
                cfgEl.Add(new XElement(unknownCfgChild));
            }
            configsEl.Add(cfgEl);
        }
        root.Add(configsEl);

        if (project.DeploymentModel == SsisDeploymentModel.Project)
        {
            if (project.EncryptedSsisProjectElement is not null)
            {
                // Preserve root-encrypted <SSIS:Project> shell + ciphertext verbatim (EncryptAllWithPassword / EncryptAllWithUserKey)
                // instead of overwriting it with empty synthetic <SSIS:Properties>/<SSIS:Packages>/<SSIS:ConnectionManagers>.
                var preservedModelSpecific = new XElement(
                    "DeploymentModelSpecificContent",
                    new XElement("Manifest", new XElement(project.EncryptedSsisProjectElement)));
                root.Add(preservedModelSpecific);
            }
            else
            {
                var ssisProject = new XElement(
                    SsisNamespaces.Ssis + "Project",
                    new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName),
                    new XAttribute(SsisNamespaces.Ssis + "ProtectionLevel", project.ProtectionLevel.ToString()));

                var propsEl = new XElement(SsisNamespaces.Ssis + "Properties");
                var effectiveProps = new Dictionary<string, string>(project.Properties, StringComparer.Ordinal)
                {
                    ["Name"] = project.Name,
                    ["ProtectionLevel"] = project.ProtectionLevel.ToString(),
                };
                foreach (var (key, value) in effectiveProps.OrderBy(pair => pair.Key, StringComparer.Ordinal))
                {
                    if (key is not ("Name" or "ProtectionLevel")
                        && project.RawPropertyElements.TryGetValue(key, out var rawPropEl)
                        && string.Equals(value, rawPropEl.Value, StringComparison.Ordinal))
                    {
                        propsEl.Add(new XElement(rawPropEl));
                        continue;
                    }

                    var propEl = new XElement(
                        SsisNamespaces.Ssis + "Property",
                        new XAttribute(SsisNamespaces.Ssis + "Name", key));

                    if (project.PropertyAttributes.TryGetValue(key, out var savedAttrs))
                    {
                        foreach (var (attrName, attrValue) in savedAttrs.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
                        {
                            if (attrName.LocalName == "Name" || propEl.Attribute(attrName) is not null)
                            {
                                continue;
                            }
                            propEl.Add(new XAttribute(attrName, attrValue));
                        }
                    }

                    propEl.Value = value;
                    propsEl.Add(propEl);
                }
                ssisProject.Add(propsEl);

                var packagesEl = new XElement(SsisNamespaces.Ssis + "Packages");
                foreach (var pkg in project.Packages)
                {
                    var pkgEl = new XElement(
                        SsisNamespaces.Ssis + "Package",
                        new XAttribute(SsisNamespaces.Ssis + "Name", pkg.RelativePath.Replace('/', '\\')),
                        new XAttribute(SsisNamespaces.Ssis + "EntryPoint", pkg.EntryPoint ? "1" : "0"));
                    if (!string.IsNullOrWhiteSpace(pkg.DtsId))
                    {
                        pkgEl.Add(new XAttribute(SsisNamespaces.Ssis + "ID", pkg.DtsId));
                    }
                    packagesEl.Add(pkgEl);
                }
                ssisProject.Add(packagesEl);

                var connsEl = new XElement(SsisNamespaces.Ssis + "ConnectionManagers");
                foreach (var conn in project.ConnectionManagers)
                {
                    var connEl = new XElement(
                        SsisNamespaces.Ssis + "ConnectionManager",
                        new XAttribute(SsisNamespaces.Ssis + "Name", conn.RelativePath.Replace('/', '\\')));
                    if (!string.IsNullOrWhiteSpace(conn.DtsId))
                    {
                        connEl.Add(new XAttribute(SsisNamespaces.Ssis + "ID", conn.DtsId));
                    }
                    connsEl.Add(connEl);
                }
                ssisProject.Add(connsEl);

                foreach (var (attrName, attrValue) in project.UnknownSsisProjectAttributes)
                {
                    if (ssisProject.Attribute(attrName) is null)
                    {
                        ssisProject.Add(new XAttribute(attrName, attrValue));
                    }
                }

                foreach (var unknownChild in project.UnknownSsisProjectElements)
                {
                    ssisProject.Add(new XElement(unknownChild));
                }

                var modelSpecific = new XElement(
                    "DeploymentModelSpecificContent",
                    new XElement("Manifest", ssisProject));
                root.Add(modelSpecific);
            }
        }
        else
        {
            var packagesEl = new XElement("DTSPackages");
            foreach (var pkg in project.Packages)
            {
                var pkgEl = new XElement(
                    "DtsPackage",
                    new XElement("Name", pkg.Name),
                    new XElement("FullPath", pkg.RelativePath.Replace('/', '\\')));
                if (!string.IsNullOrWhiteSpace(pkg.DtsId))
                {
                    pkgEl.Add(new XElement("ID", pkg.DtsId));
                }
                packagesEl.Add(pkgEl);
            }
            root.Add(packagesEl);

            var connsEl = new XElement("ConnectionManagers");
            foreach (var conn in project.ConnectionManagers)
            {
                var connEl = new XElement(
                    "ConnectionManager",
                    new XElement("Name", conn.Name),
                    new XElement("FullPath", conn.RelativePath.Replace('/', '\\')));
                if (!string.IsNullOrWhiteSpace(conn.DtsId))
                {
                    connEl.Add(new XElement("ID", conn.DtsId));
                }
                connsEl.Add(connEl);
            }
            root.Add(connsEl);
        }

        foreach (var unknown in project.UnknownTopLevelElements)
        {
            root.Add(new XElement(unknown));
        }

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
    }

    internal static SsisProject ParseDocument(XDocument doc, string? fallbackName)
    {
        var root = doc.Root;
        if (root is null || !root.Name.LocalName.Equals("Project", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .dtproj file must be <Project>.");
        }

        var deploymentModelText = ElementValue(root, "DeploymentModel");
        var deploymentModel = SsisDeploymentModel.Project;
        if (!string.IsNullOrWhiteSpace(deploymentModelText)
            && !SsisEnumParsing.TryParseDeploymentModel(deploymentModelText, out deploymentModel))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Unsupported DeploymentModel '{deploymentModelText}' in .dtproj.");
        }

        var project = new SsisProject
        {
            Name = fallbackName ?? "SsisProject",
            DeploymentModel = deploymentModel,
            ProductVersion = ElementValue(root, "ProductVersion") ?? "16.0.5035.3",
            SchemaVersion = ElementValue(root, "SchemaVersion") ?? "9.0.1.0",
            ProjectGuid = ElementValue(root, "ProjectGuid") ?? string.Empty,
        };

        var knownTopLevel = new HashSet<string>(StringComparer.Ordinal)
        {
            "DeploymentModel", "ProductVersion", "SchemaVersion", "ProjectGuid",
            "Configurations", "DeploymentModelSpecificContent", "DTSPackages", "ConnectionManagers",
        };

        // Parse Configurations
        var configsEl = FindLocalElement(root, "Configurations");
        if (configsEl is not null)
        {
            foreach (var cfgEl in configsEl.Elements().Where(e => e.Name.LocalName == "Configuration"))
            {
                var cfgName = ElementValue(cfgEl, "Name") ?? "Development";
                var optionsEl = FindLocalElement(cfgEl, "Options");
                var targetVersion = SsisTargetServerVersion.SqlServer2022;
                var protectionLevel = SsisProtectionLevel.DontSaveSensitive;
                var cfg = new SsisProjectConfiguration { Name = cfgName };

                if (optionsEl is not null)
                {
                    foreach (var opt in optionsEl.Elements())
                    {
                        if (opt.Name.LocalName == "TargetServerVersion")
                        {
                            if (SsisEnumParsing.TryParseTargetServerVersion(opt.Value, out var parsedVersion))
                            {
                                targetVersion = parsedVersion;
                            }
                            else
                            {
                                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Unsupported TargetServerVersion '{opt.Value}' in .dtproj.");
                            }
                        }
                        else if (opt.Name.LocalName == "ProtectionLevel")
                        {
                            if (SsisEnumParsing.TryParseProtectionLevel(opt.Value, out var parsedLevel))
                            {
                                protectionLevel = parsedLevel;
                            }
                        }
                        else if (opt.HasElements || opt.HasAttributes)
                        {
                            cfg.ExtraOptionElements.Add(new XElement(opt));
                        }
                        else
                        {
                            cfg.ExtraOptions[opt.Name.LocalName] = opt.Value;
                        }
                    }
                }

                foreach (var cfgChild in cfgEl.Elements())
                {
                    if (cfgChild.Name.LocalName is not ("Name" or "Options"))
                    {
                        cfg.UnknownElements.Add(new XElement(cfgChild));
                    }
                }

                cfg.TargetServerVersion = targetVersion;
                cfg.ProtectionLevel = protectionLevel;
                project.Configurations.Add(cfg);
            }
        }

        if (project.Configurations.Count > 0)
        {
            project.ActiveConfiguration = project.Configurations[0].Name;
            project.TargetServerVersion = project.Configurations[0].TargetServerVersion;
            project.ProtectionLevel = project.Configurations[0].ProtectionLevel;
        }

        // Parse Project Deployment Model manifest
        var modelSpecific = FindLocalElement(root, "DeploymentModelSpecificContent");
        var manifest = modelSpecific is not null ? FindLocalElement(modelSpecific, "Manifest") : null;
        var ssisProject = manifest?.Elements().FirstOrDefault(e => e.Name.LocalName == "Project");

        if (ssisProject is null)
        {
            var directEncryptedManifest = manifest?.Elements()
                .FirstOrDefault(e => e.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase));
            if (directEncryptedManifest is not null)
            {
                project.EncryptedSsisProjectElement = new XElement(directEncryptedManifest);
            }
        }
        else
        {
            var protAttr = FindLocalAttribute(ssisProject, "ProtectionLevel");
            if (SsisEnumParsing.TryParseProtectionLevel(protAttr, out var manifestProt))
            {
                project.ProtectionLevel = manifestProt;
            }

            if (IsRootEncryptedSsisProject(ssisProject, project.ProtectionLevel))
            {
                project.EncryptedSsisProjectElement = new XElement(ssisProject);
            }
            else
            {
                var propsEl = FindLocalElement(ssisProject, "Properties");
                if (propsEl is not null)
                {
                    foreach (var prop in propsEl.Elements().Where(e => e.Name.LocalName == "Property"))
                    {
                        var propName = FindLocalAttribute(prop, "Name");
                        if (string.IsNullOrWhiteSpace(propName))
                        {
                            continue;
                        }
                        project.Properties[propName] = prop.Value;

                        var extraAttrs = new Dictionary<XName, string>();
                        foreach (var attr in prop.Attributes())
                        {
                            if (attr.IsNamespaceDeclaration || attr.Name.LocalName == "Name")
                            {
                                continue;
                            }
                            extraAttrs[attr.Name] = attr.Value;
                        }
                        if (extraAttrs.Count > 0)
                        {
                            project.PropertyAttributes[propName] = extraAttrs;
                        }
                        if (prop.HasElements)
                        {
                            project.RawPropertyElements[propName] = new XElement(prop);
                        }

                        if (propName == "Name" && !string.IsNullOrWhiteSpace(prop.Value))
                        {
                            project.Name = prop.Value;
                        }
                        else if (propName == "ProtectionLevel" && SsisEnumParsing.TryParseProtectionLevel(prop.Value, out var propProt))
                        {
                            project.ProtectionLevel = propProt;
                        }
                    }
                }

                var packagesEl = FindLocalElement(ssisProject, "Packages");
                if (packagesEl is not null)
                {
                    foreach (var pkgEl in packagesEl.Elements().Where(e => e.Name.LocalName == "Package"))
                    {
                        var rel = (FindLocalAttribute(pkgEl, "Name") ?? string.Empty).Replace('\\', '/');
                        if (string.IsNullOrWhiteSpace(rel))
                        {
                            continue;
                        }
                        var entryPointAttr = FindLocalAttribute(pkgEl, "EntryPoint")?.Trim();
                        var entryPoint = entryPointAttr is not null && (entryPointAttr is "1" or "-1" || entryPointAttr.Equals("true", StringComparison.OrdinalIgnoreCase));
                        var id = FindLocalAttribute(pkgEl, "ID");
                        project.Packages.Add(new SsisProjectPackageEntry
                        {
                            Name = Path.GetFileName(rel),
                            RelativePath = rel,
                            DtsId = id,
                            EntryPoint = entryPoint,
                        });
                    }
                }

                var connsEl = FindLocalElement(ssisProject, "ConnectionManagers");
                if (connsEl is not null)
                {
                    foreach (var connEl in connsEl.Elements().Where(e => e.Name.LocalName == "ConnectionManager"))
                    {
                        var rel = (FindLocalAttribute(connEl, "Name") ?? string.Empty).Replace('\\', '/');
                        if (string.IsNullOrWhiteSpace(rel))
                        {
                            continue;
                        }
                        var id = FindLocalAttribute(connEl, "ID");
                        project.ConnectionManagers.Add(new SsisProjectConnectionEntry
                        {
                            Name = Path.GetFileName(rel),
                            RelativePath = rel,
                            DtsId = id,
                        });
                    }
                }

                foreach (var attr in ssisProject.Attributes())
                {
                    if (attr.IsNamespaceDeclaration || attr.Name.LocalName == "ProtectionLevel")
                    {
                        continue;
                    }
                    project.UnknownSsisProjectAttributes[attr.Name] = attr.Value;
                }

                foreach (var child in ssisProject.Elements())
                {
                    if (child.Name.LocalName is not ("Properties" or "Packages" or "ConnectionManagers"))
                    {
                        project.UnknownSsisProjectElements.Add(new XElement(child));
                    }
                }
            }
        }

        // Parse Package Deployment Model elements
        var dtsPackagesEl = FindLocalElement(root, "DTSPackages");
        if (dtsPackagesEl is not null)
        {
            foreach (var pkgEl in dtsPackagesEl.Elements().Where(e => e.Name.LocalName == "DtsPackage"))
            {
                var rel = (ElementValue(pkgEl, "FullPath") ?? ElementValue(pkgEl, "Name") ?? string.Empty).Replace('\\', '/');
                if (string.IsNullOrWhiteSpace(rel))
                {
                    continue;
                }
                project.Packages.Add(new SsisProjectPackageEntry
                {
                    Name = ElementValue(pkgEl, "Name") ?? Path.GetFileName(rel),
                    RelativePath = rel,
                    DtsId = ElementValue(pkgEl, "ID"),
                });
            }
        }

        var topConnsEl = FindLocalElement(root, "ConnectionManagers");
        if (topConnsEl is not null)
        {
            foreach (var connEl in topConnsEl.Elements().Where(e => e.Name.LocalName == "ConnectionManager"))
            {
                var rel = (ElementValue(connEl, "FullPath") ?? ElementValue(connEl, "Name") ?? string.Empty).Replace('\\', '/');
                if (string.IsNullOrWhiteSpace(rel))
                {
                    continue;
                }
                project.ConnectionManagers.Add(new SsisProjectConnectionEntry
                {
                    Name = ElementValue(connEl, "Name") ?? Path.GetFileName(rel),
                    RelativePath = rel,
                    DtsId = ElementValue(connEl, "ID"),
                });
            }
        }

        foreach (var child in root.Elements())
        {
            if (!knownTopLevel.Contains(child.Name.LocalName))
            {
                project.UnknownTopLevelElements.Add(new XElement(child));
            }
        }

        return project;
    }

    private static bool IsRootEncryptedSsisProject(XElement ssisProject, SsisProtectionLevel protectionLevel)
    {
        if (!ssisProject.HasElements && !string.IsNullOrWhiteSpace(ssisProject.Value))
        {
            if (protectionLevel is SsisProtectionLevel.EncryptAllWithPassword or SsisProtectionLevel.EncryptAllWithUserKey)
            {
                return true;
            }
            if (ssisProject.Attributes().Any(a =>
                    !a.IsNamespaceDeclaration
                    && (a.Name.LocalName.Equals("Salt", StringComparison.OrdinalIgnoreCase)
                        || a.Name.LocalName.Equals("IV", StringComparison.OrdinalIgnoreCase)
                        || a.Name.LocalName.Equals("Algorithm", StringComparison.OrdinalIgnoreCase)
                        || (a.Name.LocalName.Equals("Encrypted", StringComparison.OrdinalIgnoreCase)
                            && (a.Value == "1" || a.Value.Equals("true", StringComparison.OrdinalIgnoreCase))))))
            {
                return true;
            }
        }

        return ssisProject.Elements().Any(e => e.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
            && FindLocalElement(ssisProject, "Properties") is null
            && FindLocalElement(ssisProject, "Packages") is null;
    }

    private static XElement? FindLocalElement(XElement parent, string localName) =>
        parent.Elements().FirstOrDefault(e => e.Name.LocalName == localName);

    private static string? ElementValue(XElement parent, string localName) =>
        FindLocalElement(parent, localName)?.Value;

    private static string? FindLocalAttribute(XElement element, string localName) =>
        element.Attributes().FirstOrDefault(a => a.Name.LocalName == localName)?.Value;
}
