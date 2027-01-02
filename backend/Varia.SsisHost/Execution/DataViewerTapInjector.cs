using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Xml;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Execution;

/// <summary>Metadata about one spliced Data Viewer tap component and its rewritten upstream/downstream paths.</summary>
internal sealed class InjectedTapRecord
{
    public InjectedTapRecord(
        string viewerId,
        string taskId,
        string originalPathId,
        string originalPathName,
        string? sourceComponentName,
        string? destComponentName,
        string tapComponentName,
        string upstreamPathId,
        string upstreamPathName,
        string downstreamPathId,
        string downstreamPathName,
        bool preservedIsSorted)
    {
        ViewerId = viewerId;
        TaskId = taskId;
        OriginalPathId = originalPathId;
        OriginalPathName = originalPathName;
        SourceComponentName = sourceComponentName;
        DestComponentName = destComponentName;
        TapComponentName = tapComponentName;
        UpstreamPathId = upstreamPathId;
        UpstreamPathName = upstreamPathName;
        DownstreamPathId = downstreamPathId;
        DownstreamPathName = downstreamPathName;
        PreservedIsSorted = preservedIsSorted;
    }

    public string ViewerId { get; }
    public string TaskId { get; }
    public string OriginalPathId { get; }
    public string OriginalPathName { get; }
    public string? SourceComponentName { get; }
    public string? DestComponentName { get; }
    public string TapComponentName { get; }
    public string UpstreamPathId { get; }
    public string UpstreamPathName { get; }
    public string DownstreamPathId { get; }
    public string DownstreamPathName { get; }
    public bool PreservedIsSorted { get; }
}

internal sealed class TapInjectionResult
{
    public TapInjectionResult(string patchedXml, IReadOnlyList<InjectedTapRecord> taps)
    {
        PatchedXml = patchedXml;
        Taps = taps;
    }

    public string PatchedXml { get; }
    public IReadOnlyList<InjectedTapRecord> Taps { get; }
}

/// <summary>
/// Pure in-memory XML / .ispac zip tap splicer for live SSIS Data Viewers (zero COM mutation, zero disk writes).
/// Splices &lt;component componentClassID="Microsoft.ManagedComponentHost" name="VariaTap_N"&gt; + &lt;path&gt;
/// strictly BEFORE LoadFromXml / Project.OpenProject so zero OnInputPathDetached callbacks fire and every
/// downstream component preserves 100% of its column mappings and IsSorted metadata.
/// </summary>
internal static partial class DataViewerTapInjector
{
    private const string DtsNamespace = "www.microsoft.com/SqlServer/Dts";
    private const int MaxDepth = 64;
    private const long MaxDocumentChars = 64L * 1024 * 1024;
    private const int MaxArchiveEntries = 1024;
    private const long MaxSingleEntryBytes = 64L * 1024 * 1024;
    private const long MaxCumulativeArchiveBytes = 128L * 1024 * 1024;

    /// <summary>
    /// Splices all requested Data Viewer taps into standalone package XML strictly in memory.
    /// Detects EncryptAllWithPassword root &lt;EncryptedData&gt; (invoking optional in-memory decrypt-reserialize
    /// callback or failing closed with <c>SSIS_TAP_ENCRYPTED_PACKAGE</c>).
    /// </summary>
    public static TapInjectionResult InjectIntoPackageXml(
        string packageXml,
        IReadOnlyList<DataViewerTapSpec> taps,
        string userComponentTypeName,
        Func<string, string?>? decryptEncryptAllXml = null)
    {
        if (string.IsNullOrWhiteSpace(packageXml))
            throw new RequestException("INVALID_PARAMS", "Package XML must not be empty.");
        if (string.IsNullOrWhiteSpace(userComponentTypeName))
            throw new RequestException("INVALID_PARAMS", "UserComponentTypeName must not be empty.");
        if (taps is null || taps.Count == 0)
            return new TapInjectionResult(packageXml, Array.Empty<InjectedTapRecord>());

        var workingXml = EnsureUnencryptedPipelineXml(packageXml, decryptEncryptAllXml);
        var doc = LoadHardenedXml(workingXml);
        var root = doc.DocumentElement;
        if (root is null)
            throw new RequestException("INVALID_PARAMS", "Package XML has no root element.");

        if (string.Equals(root.LocalName, "EncryptedData", StringComparison.OrdinalIgnoreCase))
        {
            throw new RequestException(
                "SSIS_TAP_ENCRYPTED_PACKAGE",
                "Cannot attach live Data Viewers to an EncryptAllWithPassword package because its pipeline XML is encrypted.");
        }

        if (!string.Equals(root.LocalName, "Executable", StringComparison.Ordinal))
            throw new RequestException("INVALID_PARAMS", "Package XML root element must be DTS:Executable.");

        // Recursively collect every Data Flow executable across root, Sequence, ForLoop, and ForEachLoop containers.
        var dataFlows = new List<DataFlowXmlTarget>();
        CollectDataFlows(root, dataFlows, depth: 0);

        var injected = new List<InjectedTapRecord>(taps.Count);
        var patchedPaths = new HashSet<XmlElement>();
        var tapOrdinal = 1;

        foreach (var tap in taps)
        {
            var df = ResolveDataFlow(dataFlows, tap.TaskId);
            if (df is null)
            {
                throw new RequestException(
                    "NOT_FOUND",
                    $"Data Flow task '{tap.TaskId}' was not found in package XML while attaching Data Viewer '{tap.ViewerId}'.");
            }

            var pathElem = ResolvePathElement(df, tap);
            if (pathElem is null)
            {
                throw new RequestException(
                    "NOT_FOUND",
                    $"Data Flow path '{tap.PathName}' ('{tap.PathId}') was not found in Data Flow '{df.ObjectName ?? df.RefId ?? df.DtsId}'.");
            }

            if (!patchedPaths.Add(pathElem))
            {
                throw new RequestException(
                    "INVALID_PARAMS",
                    $"Multiple Data Viewers cannot be attached to the same Data Flow path '{tap.PathName}'.");
            }

            var record = SpliceTapOnPath(doc, df, pathElem, tap, userComponentTypeName, ref tapOrdinal);
            injected.Add(record);
        }

        var settings = new XmlWriterSettings
        {
            Encoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false),
            Indent = false,
            OmitXmlDeclaration = !workingXml.TrimStart().StartsWith("<?xml", StringComparison.OrdinalIgnoreCase),
            CloseOutput = false
        };
        var sb = new StringBuilder(workingXml.Length + injected.Count * 1024);
        using (var sw = new Utf8StringWriter(sb))
        using (var writer = XmlWriter.Create(sw, settings))
        {
            doc.Save(writer);
        }

        return new TapInjectionResult(sb.ToString(), injected);
    }

    /// <summary>
    /// Clones an in-memory <c>.ispac</c> zip archive into a new in-memory byte array, splicing Data Viewer taps
    /// strictly into the target <c>.dtsx</c> entry before <c>Project.OpenProject(MemoryStream, ...)</c>.
    /// Caller MUST zero the returned <c>PatchedBytes</c> via <see cref="SecureBuffer.Zero(byte[])"/> in <c>finally</c>.
    /// </summary>
    public static (byte[] PatchedBytes, TapInjectionResult Result) InjectIntoProjectArchive(
        byte[] rawIspacBytes,
        int rawLength,
        string packageEntryName,
        IReadOnlyList<DataViewerTapSpec> taps,
        string userComponentTypeName,
        Func<string, string?>? decryptEncryptAllXml = null)
    {
        if (rawIspacBytes is null || rawLength <= 0)
            throw new RequestException("INVALID_PARAMS", "Staged .ispac archive bytes must not be empty.");
        if (string.IsNullOrWhiteSpace(packageEntryName))
            throw new RequestException("INVALID_PARAMS", "Target packageEntryName is required.");

        using var inputMs = new MemoryStream(rawIspacBytes, 0, rawLength, writable: false);
        using var outputMs = new MemoryStream(Math.Max(rawLength + 4096, 4096));
        TapInjectionResult? injectionResult = null;

        try
        {
            using (var readArchive = new ZipArchive(inputMs, ZipArchiveMode.Read, leaveOpen: true))
            {
                if (readArchive.Entries.Count > MaxArchiveEntries)
                    throw new RequestException("TOO_LARGE", $"Staged .ispac archive exceeds maximum of {MaxArchiveEntries} entries.");

                using var writeArchive = new ZipArchive(outputMs, ZipArchiveMode.Create, leaveOpen: true);
                long cumulativeUncompressed = 0;

                foreach (var entry in readArchive.Entries)
                {
                    var fullName = entry.FullName.Replace('\\', '/').TrimStart('/');
                    var entryFileName = Path.GetFileName(fullName);
                    var isTarget = string.Equals(fullName, packageEntryName, StringComparison.OrdinalIgnoreCase)
                        || string.Equals(entryFileName, packageEntryName, StringComparison.OrdinalIgnoreCase);

                    if (entry.Length > MaxSingleEntryBytes)
                        throw new RequestException("TOO_LARGE", $"Archive entry '{entry.FullName}' exceeds {MaxSingleEntryBytes / (1024 * 1024)} MiB limit.");

                    var remainingBudget = MaxCumulativeArchiveBytes - cumulativeUncompressed;
                    if (remainingBudget <= 0 || entry.Length > remainingBudget)
                        throw new RequestException("TOO_LARGE", "Staged .ispac archive exceeds cumulative uncompressed limit.");

                    var destEntry = writeArchive.CreateEntry(entry.FullName, CompressionLevel.Fastest);

                    if (isTarget)
                    {
                        var originalXml = ReadEntryUtf8(entry, remainingBudget, out var bytesRead);
                        cumulativeUncompressed += bytesRead;

                        injectionResult = InjectIntoPackageXml(originalXml, taps, userComponentTypeName, decryptEncryptAllXml);
                        var patchedUtf8 = Encoding.UTF8.GetBytes(injectionResult.PatchedXml);
                        try
                        {
                            using var outStream = destEntry.Open();
                            outStream.Write(patchedUtf8, 0, patchedUtf8.Length);
                        }
                        finally
                        {
                            SecureBuffer.Zero(patchedUtf8);
                        }
                    }
                    else
                    {
                        using var inStream = entry.Open();
                        using var outStream = destEntry.Open();
                        var copied = CopyBounded(inStream, outStream, remainingBudget);
                        cumulativeUncompressed += copied;
                    }
                }
            }

            if (injectionResult is null)
            {
                throw new RequestException("NOT_FOUND", $"Package '{packageEntryName}' was not found inside the staged project archive.");
            }

            return (outputMs.ToArray(), injectionResult);
        }
        catch (RequestException)
        {
            throw;
        }
        catch (InvalidDataException ex)
        {
            throw new RequestException("INVALID_PARAMS", "Staged .ispac archive is invalid: " + ex.Message);
        }
        finally
        {
            if (outputMs.TryGetBuffer(out var seg) && seg.Array is not null)
                SecureBuffer.Zero(seg.Array);
        }
    }

    private static string EnsureUnencryptedPipelineXml(string packageXml, Func<string, string?>? decryptEncryptAllXml)
    {
        if (!LooksRootEncrypted(packageXml))
            return packageXml;

        if (decryptEncryptAllXml is not null)
        {
            var decrypted = decryptEncryptAllXml(packageXml);
            if (!string.IsNullOrWhiteSpace(decrypted) && !LooksRootEncrypted(decrypted!))
                return decrypted!;
        }

        throw new RequestException(
            "SSIS_TAP_ENCRYPTED_PACKAGE",
            "Cannot attach live Data Viewers to an EncryptAllWithPassword package. Unlock or switch to EncryptSensitiveWithPassword/DontSaveSensitive.");
    }

    internal static bool LooksRootEncrypted(string xml)
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = MaxDocumentChars,
            IgnoreComments = true,
            IgnoreProcessingInstructions = true
        };
        try
        {
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, settings);
            while (reader.Read())
            {
                if (reader.NodeType != XmlNodeType.Element) continue;
                return string.Equals(reader.LocalName, "EncryptedData", StringComparison.OrdinalIgnoreCase);
            }
        }
        catch (XmlException)
        {
            // Fall through to LoadHardenedXml which throws INVALID_PARAMS.
        }
        return false;
    }

    private static InjectedTapRecord SpliceTapOnPath(
        XmlDocument doc,
        DataFlowXmlTarget df,
        XmlElement existingPath,
        DataViewerTapSpec tap,
        string userComponentTypeName,
        ref int tapOrdinal)
    {
        var componentsElem = FindDirectChild(df.Pipeline, "components")
            ?? throw new RequestException("INVALID_PARAMS", "Data Flow <pipeline> is missing <components>.");
        var pathsElem = FindDirectChild(df.Pipeline, "paths")
            ?? throw new RequestException("INVALID_PARAMS", "Data Flow <pipeline> is missing <paths>.");

        var origStartId = existingPath.GetAttribute("startId");
        var origEndId = existingPath.GetAttribute("endId");
        if (string.IsNullOrWhiteSpace(origStartId) || string.IsNullOrWhiteSpace(origEndId))
        {
            throw new RequestException("INVALID_PARAMS", $"Target Data Flow path '{tap.PathName}' is missing startId or endId.");
        }

        var origPathRefId = existingPath.GetAttribute("refId");
        var origPathIdAttr = existingPath.GetAttribute("id");
        var origPathName = existingPath.GetAttribute("name");
        if (string.IsNullOrWhiteSpace(origPathName)) origPathName = tap.PathName;

        // Detect whether this pipeline uses Format-8 refId strings or legacy integer IDs.
        var usesRefId = !IsIntegerString(origStartId) && !IsIntegerString(origEndId);
        var usesNumericIds = df.HasNumericIds || !usesRefId;

        var existingNames = CollectComponentNames(componentsElem);
        string tapName;
        do
        {
            tapName = "VariaTap_" + tapOrdinal.ToString(CultureInfo.InvariantCulture);
            tapOrdinal++;
        }
        while (existingNames.Contains(tapName));

        var upstreamPathName = "VariaTapPath_" + (tapOrdinal - 1).ToString(CultureInfo.InvariantCulture);

        // Locate upstream <output> matching origStartId to check isSorted="true" and source component name.
        var (upstreamOutput, sourceComponent) = FindOutputAndComponent(componentsElem, origStartId);
        var destComponent = FindComponentOwningInput(componentsElem, origEndId);

        var isSorted = upstreamOutput is not null
            && string.Equals(upstreamOutput.GetAttribute("isSorted"), "true", StringComparison.OrdinalIgnoreCase);

        var pipelinePrefix = ResolvePipelinePrefix(df, origPathRefId, origStartId);

        var compIntId = ++df.MaxIntId;
        var inIntId = ++df.MaxIntId;
        var outIntId = ++df.MaxIntId;
        var propTypeIntId = ++df.MaxIntId;
        var propViewerIntId = ++df.MaxIntId;
        var newPathIntId = ++df.MaxIntId;

        var tapRefId = $"{pipelinePrefix}\\{tapName}";
        var tapInRefId = $"{tapRefId}.Inputs[Tap Input]";
        var tapOutRefId = $"{tapRefId}.Outputs[Tap Output]";
        var newPathRefId = $"{pipelinePrefix}.Paths[{upstreamPathName}]";

        var tapInLink = usesRefId ? tapInRefId : inIntId.ToString(CultureInfo.InvariantCulture);
        var tapOutLink = usesRefId ? tapOutRefId : outIntId.ToString(CultureInfo.InvariantCulture);

        // Build <component componentClassID="Microsoft.ManagedComponentHost" name="VariaTap_N">
        var compElem = doc.CreateElement("component");
        if (usesRefId) compElem.SetAttribute("refId", tapRefId);
        if (usesNumericIds) compElem.SetAttribute("id", compIntId.ToString(CultureInfo.InvariantCulture));
        compElem.SetAttribute("componentClassID", "Microsoft.ManagedComponentHost");
        compElem.SetAttribute("contactInfo", "Varia Live Data Viewer Tap");
        compElem.SetAttribute("description", "Varia Live Data Viewer Tap");
        compElem.SetAttribute("name", tapName);
        compElem.SetAttribute("version", "0");

        // <properties>
        var propsElem = doc.CreateElement("properties");

        var userTypeProp = doc.CreateElement("property");
        if (usesNumericIds) userTypeProp.SetAttribute("id", propTypeIntId.ToString(CultureInfo.InvariantCulture));
        userTypeProp.SetAttribute("dataType", "System.String");
        userTypeProp.SetAttribute("name", "UserComponentTypeName");
        userTypeProp.InnerText = userComponentTypeName;
        propsElem.AppendChild(userTypeProp);

        var viewerIdProp = doc.CreateElement("property");
        if (usesNumericIds) viewerIdProp.SetAttribute("id", propViewerIntId.ToString(CultureInfo.InvariantCulture));
        viewerIdProp.SetAttribute("dataType", "System.String");
        viewerIdProp.SetAttribute("name", "TapViewerId");
        viewerIdProp.InnerText = tap.ViewerId;
        propsElem.AppendChild(viewerIdProp);

        compElem.AppendChild(propsElem);

        // <inputs><input ...><inputColumns /><externalMetadataColumns isUsed="False" /></input></inputs>
        var inputsElem = doc.CreateElement("inputs");
        var inputElem = doc.CreateElement("input");
        if (usesRefId) inputElem.SetAttribute("refId", tapInRefId);
        if (usesNumericIds) inputElem.SetAttribute("id", inIntId.ToString(CultureInfo.InvariantCulture));
        inputElem.SetAttribute("name", "Tap Input");
        inputElem.AppendChild(doc.CreateElement("inputColumns"));
        var inExtCols = doc.CreateElement("externalMetadataColumns");
        inExtCols.SetAttribute("isUsed", "False");
        inputElem.AppendChild(inExtCols);
        inputsElem.AppendChild(inputElem);
        compElem.AppendChild(inputsElem);

        // <outputs><output ... synchronousInputId="..." [isSorted="true"]><outputColumns /><externalMetadataColumns isUsed="False" /></output></outputs>
        // IMPORTANT (live-verified §2.5): Copy ONLY isSorted="true" onto tap <output>; sortKeyPosition on
        // upstream <outputColumn> flows through automatically via synchronousInputId.
        var outputsElem = doc.CreateElement("outputs");
        var outputElem = doc.CreateElement("output");
        if (usesRefId) outputElem.SetAttribute("refId", tapOutRefId);
        if (usesNumericIds) outputElem.SetAttribute("id", outIntId.ToString(CultureInfo.InvariantCulture));
        outputElem.SetAttribute("name", "Tap Output");
        outputElem.SetAttribute("synchronousInputId", tapInLink);
        if (isSorted)
            outputElem.SetAttribute("isSorted", "true");
        outputElem.AppendChild(doc.CreateElement("outputColumns"));
        var outExtCols = doc.CreateElement("externalMetadataColumns");
        outExtCols.SetAttribute("isUsed", "False");
        outputElem.AppendChild(outExtCols);
        outputsElem.AppendChild(outputElem);
        compElem.AppendChild(outputsElem);

        componentsElem.AppendChild(compElem);

        // Rewrite existing <path startId="TapOutLink" /> in place (zero OnInputPathDetached!).
        existingPath.SetAttribute("startId", tapOutLink);

        // Append upstream <path startId="OrigStartId" endId="TapInLink" />.
        var newPathElem = doc.CreateElement("path");
        if (usesRefId) newPathElem.SetAttribute("refId", newPathRefId);
        if (usesNumericIds) newPathElem.SetAttribute("id", newPathIntId.ToString(CultureInfo.InvariantCulture));
        newPathElem.SetAttribute("name", upstreamPathName);
        newPathElem.SetAttribute("startId", origStartId);
        newPathElem.SetAttribute("endId", tapInLink);
        pathsElem.AppendChild(newPathElem);

        var originalPathKey = !string.IsNullOrWhiteSpace(origPathRefId)
            ? origPathRefId
            : !string.IsNullOrWhiteSpace(origPathIdAttr)
                ? origPathIdAttr
                : origPathName;

        return new InjectedTapRecord(
            viewerId: tap.ViewerId,
            taskId: tap.TaskId,
            originalPathId: originalPathKey,
            originalPathName: origPathName,
            sourceComponentName: sourceComponent?.GetAttribute("name"),
            destComponentName: destComponent?.GetAttribute("name"),
            tapComponentName: tapName,
            upstreamPathId: usesRefId ? newPathRefId : newPathIntId.ToString(CultureInfo.InvariantCulture),
            upstreamPathName: upstreamPathName,
            downstreamPathId: originalPathKey,
            downstreamPathName: origPathName,
            preservedIsSorted: isSorted);
    }

    private sealed class DataFlowXmlTarget
    {
        public DataFlowXmlTarget(XmlElement executable, XmlElement pipeline, string? dtsId, string? refId, string? objectName)
        {
            Executable = executable;
            Pipeline = pipeline;
            DtsId = dtsId;
            RefId = refId;
            ObjectName = objectName;
            ScanNumericIds(pipeline, out var maxId, out var hasNumeric);
            MaxIntId = maxId;
            HasNumericIds = hasNumeric;
        }

        public XmlElement Executable { get; }
        public XmlElement Pipeline { get; }
        public string? DtsId { get; }
        public string? RefId { get; }
        public string? ObjectName { get; }
        public int MaxIntId { get; set; }
        public bool HasNumericIds { get; }

        private static void ScanNumericIds(XmlElement pipeline, out int maxId, out bool hasNumeric)
        {
            var foundMax = 100;
            var foundAny = false;
            void Walk(XmlElement elem, int depth)
            {
                if (depth > 32) return;
                var idAttr = elem.GetAttribute("id");
                if (!string.IsNullOrEmpty(idAttr) && int.TryParse(idAttr, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed))
                {
                    foundAny = true;
                    if (parsed > foundMax) foundMax = parsed;
                }
                foreach (XmlNode child in elem.ChildNodes)
                {
                    if (child is XmlElement childElem) Walk(childElem, depth + 1);
                }
            }
            Walk(pipeline, 0);
            maxId = foundMax;
            hasNumeric = foundAny;
        }
    }

    private static void CollectDataFlows(XmlElement container, List<DataFlowXmlTarget> results, int depth)
    {
        if (depth > MaxDepth) return;

        // Check if this executable itself hosts a <pipeline> inside <DTS:ObjectData>.
        var objectData = FindDirectChild(container, "ObjectData");
        if (objectData is not null)
        {
            var pipeline = FindDirectChild(objectData, "pipeline");
            if (pipeline is not null)
            {
                results.Add(new DataFlowXmlTarget(
                    container,
                    pipeline,
                    GetDtsValue(container, "DTSID"),
                    GetDtsValue(container, "refId"),
                    GetDtsValue(container, "ObjectName")));
            }
        }

        // Recurse into nested Control Flow containers (Sequence, ForLoop, ForEachLoop) in both Format-8 and legacy XML.
        foreach (XmlNode child in container.ChildNodes)
        {
            if (child is not XmlElement elem) continue;
            if (string.Equals(elem.LocalName, "Executables", StringComparison.Ordinal))
            {
                foreach (XmlNode grand in elem.ChildNodes)
                {
                    if (grand is XmlElement execElem && string.Equals(execElem.LocalName, "Executable", StringComparison.Ordinal))
                        CollectDataFlows(execElem, results, depth + 1);
                }
            }
            else if (string.Equals(elem.LocalName, "Executable", StringComparison.Ordinal))
            {
                CollectDataFlows(elem, results, depth + 1);
            }
        }
    }

    private static DataFlowXmlTarget? ResolveDataFlow(List<DataFlowXmlTarget> dataFlows, string taskId)
    {
        if (dataFlows.Count == 0) return null;
        foreach (var df in dataFlows)
            if (MatchesId(df.DtsId, taskId)) return df;
        foreach (var df in dataFlows)
            if (MatchesId(df.RefId, taskId)) return df;
        foreach (var df in dataFlows)
            if (MatchesId(df.ObjectName, taskId)) return df;
        return null;
    }

    private static XmlElement? ResolvePathElement(DataFlowXmlTarget df, DataViewerTapSpec tap)
    {
        var pathsElem = FindDirectChild(df.Pipeline, "paths");
        if (pathsElem is null) return null;

        var candidates = new List<XmlElement>();
        foreach (XmlNode child in pathsElem.ChildNodes)
        {
            if (child is XmlElement elem && string.Equals(elem.LocalName, "path", StringComparison.Ordinal))
                candidates.Add(elem);
        }

        // 1. Exact refId or id match
        foreach (var p in candidates)
        {
            if (MatchesId(p.GetAttribute("refId"), tap.PathId) || MatchesId(p.GetAttribute("id"), tap.PathId))
                return p;
        }
        // 2. Exact (startId, endId) match
        if (!string.IsNullOrWhiteSpace(tap.StartId) && !string.IsNullOrWhiteSpace(tap.EndId))
        {
            foreach (var p in candidates)
            {
                if (MatchesId(p.GetAttribute("startId"), tap.StartId!) && MatchesId(p.GetAttribute("endId"), tap.EndId!))
                    return p;
            }
        }
        // 3. Name match
        foreach (var p in candidates)
        {
            if (MatchesId(p.GetAttribute("name"), tap.PathName) || MatchesId(p.GetAttribute("name"), tap.PathId))
                return p;
        }
        return null;
    }

    private static (XmlElement? Output, XmlElement? Component) FindOutputAndComponent(XmlElement componentsElem, string startId)
    {
        foreach (XmlNode compNode in componentsElem.ChildNodes)
        {
            if (compNode is not XmlElement comp || !string.Equals(comp.LocalName, "component", StringComparison.Ordinal))
                continue;
            var outputs = FindDirectChild(comp, "outputs");
            if (outputs is null) continue;
            foreach (XmlNode outNode in outputs.ChildNodes)
            {
                if (outNode is not XmlElement output || !string.Equals(output.LocalName, "output", StringComparison.Ordinal))
                    continue;
                if (MatchesId(output.GetAttribute("refId"), startId) || MatchesId(output.GetAttribute("id"), startId))
                    return (output, comp);
            }
        }
        return (null, null);
    }

    private static XmlElement? FindComponentOwningInput(XmlElement componentsElem, string endId)
    {
        foreach (XmlNode compNode in componentsElem.ChildNodes)
        {
            if (compNode is not XmlElement comp || !string.Equals(comp.LocalName, "component", StringComparison.Ordinal))
                continue;
            var inputs = FindDirectChild(comp, "inputs");
            if (inputs is null) continue;
            foreach (XmlNode inNode in inputs.ChildNodes)
            {
                if (inNode is not XmlElement input || !string.Equals(input.LocalName, "input", StringComparison.Ordinal))
                    continue;
                if (MatchesId(input.GetAttribute("refId"), endId) || MatchesId(input.GetAttribute("id"), endId))
                    return comp;
            }
        }
        return null;
    }

    private static HashSet<string> CollectComponentNames(XmlElement componentsElem)
    {
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (XmlNode child in componentsElem.ChildNodes)
        {
            if (child is XmlElement comp && string.Equals(comp.LocalName, "component", StringComparison.Ordinal))
            {
                var name = comp.GetAttribute("name");
                if (!string.IsNullOrWhiteSpace(name)) names.Add(name.Trim());
            }
        }
        return names;
    }

    private static string ResolvePipelinePrefix(DataFlowXmlTarget df, string? origPathRefId, string origStartId)
    {
        if (!string.IsNullOrWhiteSpace(origPathRefId))
        {
            var idx = origPathRefId!.IndexOf(".Paths[", StringComparison.OrdinalIgnoreCase);
            if (idx > 0) return origPathRefId.Substring(0, idx);
        }
        if (!string.IsNullOrWhiteSpace(df.RefId))
            return df.RefId!.Trim();
        var lastSlash = origStartId.LastIndexOf('\\');
        if (lastSlash > 0) return origStartId.Substring(0, lastSlash);
        return "Package\\" + (df.ObjectName ?? "Data Flow Task");
    }

    private static XmlDocument LoadHardenedXml(string xml)
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = MaxDocumentChars,
            IgnoreComments = false,
            IgnoreProcessingInstructions = false
        };
        var doc = new XmlDocument { XmlResolver = null, PreserveWhitespace = true };
        try
        {
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, settings);
            doc.Load(reader);
            return doc;
        }
        catch (XmlException ex)
        {
            throw new RequestException("INVALID_PARAMS", "Package XML is malformed: " + ex.Message);
        }
    }

    private static XmlElement? FindDirectChild(XmlElement parent, string localName)
    {
        foreach (XmlNode child in parent.ChildNodes)
        {
            if (child is XmlElement elem && string.Equals(elem.LocalName, localName, StringComparison.Ordinal))
                return elem;
        }
        return null;
    }

    private static string? GetDtsValue(XmlElement element, string name)
    {
        var attr = element.GetAttribute(name, DtsNamespace);
        if (!string.IsNullOrEmpty(attr)) return attr;
        attr = element.GetAttribute("DTS:" + name);
        if (!string.IsNullOrEmpty(attr)) return attr;
        attr = element.GetAttribute(name);
        if (!string.IsNullOrEmpty(attr)) return attr;

        foreach (XmlNode child in element.ChildNodes)
        {
            if (child is not XmlElement prop || !string.Equals(prop.LocalName, "Property", StringComparison.Ordinal))
                continue;
            var propName = prop.GetAttribute("Name", DtsNamespace);
            if (string.IsNullOrEmpty(propName)) propName = prop.GetAttribute("DTS:Name");
            if (string.IsNullOrEmpty(propName)) propName = prop.GetAttribute("Name");
            if (string.Equals(propName, name, StringComparison.OrdinalIgnoreCase))
                return prop.InnerText?.Trim();
        }
        return null;
    }

    private static bool MatchesId(string? candidate, string target)
    {
        if (string.IsNullOrWhiteSpace(candidate) || string.IsNullOrWhiteSpace(target)) return false;
        var a = candidate!.Trim();
        var b = target.Trim();
        if (string.Equals(a, b, StringComparison.OrdinalIgnoreCase)) return true;
        var ac = a.Trim('{', '}');
        var bc = b.Trim('{', '}');
        return ac.Length >= 32 && string.Equals(ac, bc, StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsIntegerString(string value) =>
        int.TryParse(value?.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out _);

    private static string ReadEntryUtf8(ZipArchiveEntry entry, long maxBytes, out long bytesRead)
    {
        using var stream = entry.Open();
        using var ms = new MemoryStream();
        var buffer = new byte[64 * 1024];
        try
        {
            long total = 0;
            int read;
            while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
            {
                total += read;
                if (total > maxBytes)
                    throw new RequestException("TOO_LARGE", $"Archive entry '{entry.Name}' exceeds uncompressed in-memory limit.");
                ms.Write(buffer, 0, read);
            }
            bytesRead = total;
            var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
            return text.Length > 0 && text[0] == '\uFEFF' ? text.Substring(1) : text;
        }
        finally
        {
            SecureBuffer.Zero(buffer);
            if (ms.TryGetBuffer(out var seg) && seg.Array is not null)
                SecureBuffer.Zero(seg.Array);
        }
    }

    private static long CopyBounded(Stream source, Stream destination, long maxBytes)
    {
        var buffer = new byte[64 * 1024];
        try
        {
            long total = 0;
            int read;
            while ((read = source.Read(buffer, 0, buffer.Length)) > 0)
            {
                total += read;
                if (total > maxBytes)
                    throw new RequestException("TOO_LARGE", "Staged .ispac archive exceeds cumulative uncompressed limit.");
                destination.Write(buffer, 0, read);
            }
            return total;
        }
        finally
        {
            SecureBuffer.Zero(buffer);
        }
    }
}
