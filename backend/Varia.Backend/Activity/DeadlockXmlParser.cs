using System.Globalization;
using System.Text.RegularExpressions;
using System.Xml;

namespace Varia.Backend.Activity;

/// <summary>XXE-hardened, strictly bounded parser for SQL Server deadlock XML (<c>.xdl</c>, <c>&lt;deadlock&gt;</c>,
/// <c>&lt;deadlock-list&gt;</c>, and <c>system_health</c> <c>xml_deadlock_report</c> XE payloads).
/// Always sets <see cref="DtdProcessing.Prohibit"/> and <c>XmlResolver = null</c>; never logs SQL or object names.</summary>
internal static partial class DeadlockXmlParser
{
    public const int MaxXmlChars = 4_194_304;
    public const int MaxDepth = 128;
    public const int MaxElements = 20_000;
    public const int MaxProcesses = 256;
    public const int MaxResources = 512;
    public const int MaxEdges = 2_048;
    public const int MaxFrames = 64;
    public const int MaxInputBufferChars = 32_768;
    public const int MaxFrameTextChars = 8_192;
    public const int MaxTextFieldChars = 512;
    public const int MaxIdChars = 256;
    public const int MaxNotices = 32;

    [GeneratedRegex(@"<!\s*(?:DOCTYPE|ENTITY)\b", RegexOptions.IgnoreCase)]
    private static partial Regex DtdPattern();

    [GeneratedRegex(@"<event\b[^>]*\bname\s*=\s*[""']xml_deadlock_report[""'][^>]*>[\s\S]*?</event>", RegexOptions.IgnoreCase)]
    private static partial Regex CompleteDeadlockEventPattern();

    private static XmlReaderSettings CreateSafeSettings(long maxChars = MaxXmlChars) => new()
    {
        DtdProcessing = DtdProcessing.Prohibit,
        XmlResolver = null,
        MaxCharactersInDocument = maxChars,
        MaxCharactersFromEntities = 1024,
        IgnoreComments = true,
        IgnoreProcessingInstructions = true,
        IgnoreWhitespace = false
    };

    private static string? Bound(string? value, int max = MaxTextFieldChars)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var trimmed = value.Trim();
        return trimmed.Length <= max ? trimmed : trimmed[..(max - 1)] + "…";
    }

    private static int? ParseInt(string? value) =>
        int.TryParse(value?.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;

    private static long? ParseLong(string? value) =>
        long.TryParse(value?.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;

    /// <summary>Extracts the active rollover .xel file path from system_health's event_file target_data XML.</summary>
    public static string? ExtractEventFilePath(string? targetDataXml)
    {
        if (string.IsNullOrWhiteSpace(targetDataXml) || targetDataXml.Length > 65_536 || DtdPattern().IsMatch(targetDataXml))
            return null;
        try
        {
            using var sr = new StringReader(targetDataXml);
            using var reader = XmlReader.Create(sr, CreateSafeSettings(65_536));
            var elements = 0;
            while (reader.Read())
            {
                if (reader.NodeType != XmlNodeType.Element) continue;
                if (++elements > 256 || reader.Depth > 16) return null;
                if (string.Equals(reader.LocalName, "File", StringComparison.OrdinalIgnoreCase))
                {
                    var name = reader.GetAttribute("name")?.Trim();
                    if (!string.IsNullOrEmpty(name) && name.Length <= 1024 && !name.Contains('*') && !name.Contains('?'))
                        return name;
                }
            }
        }
        catch (XmlException)
        {
            return null;
        }
        return null;
    }

    /// <summary>Extracts (timestampUtc, deadlockXml) pairs from system_health's ring_buffer XML. When
    /// <paramref name="allowTruncatedSalvage"/> is true (after SQL Server's 4 MB XML truncation), salvages every
    /// complete <c>&lt;event name="xml_deadlock_report"&gt;...&lt;/event&gt;</c> block individually.</summary>
    public static List<(string TimestampUtc, string DeadlockXml)> ExtractRingBufferEvents(string? ringXml, bool allowTruncatedSalvage, int maxEvents)
    {
        var results = new List<(string TimestampUtc, string DeadlockXml)>();
        if (string.IsNullOrWhiteSpace(ringXml) || DtdPattern().IsMatch(ringXml)) return results;

        if (!allowTruncatedSalvage)
        {
            try
            {
                using var sr = new StringReader(ringXml);
                using var reader = XmlReader.Create(sr, CreateSafeSettings(MaxXmlChars));
                var elements = 0;
                while (reader.Read() && results.Count < maxEvents)
                {
                    if (reader.NodeType != XmlNodeType.Element) continue;
                    if (++elements > MaxElements * 4 || reader.Depth > MaxDepth) break;
                    if (string.Equals(reader.LocalName, "event", StringComparison.OrdinalIgnoreCase)
                        && string.Equals(reader.GetAttribute("name"), "xml_deadlock_report", StringComparison.OrdinalIgnoreCase))
                    {
                        var eventXml = reader.ReadOuterXml();
                        if (ExtractDeadlockFromEventXml(eventXml) is { } extracted)
                            results.Add(extracted);
                    }
                }
                return results;
            }
            catch (XmlException)
            {
                // Fall through to bounded complete-event salvage when ring_buffer truncated mid-XML.
            }
        }

        // Salvage complete <event name="xml_deadlock_report">...</event> blocks from a truncated 4 MB ring_buffer.
        var matches = CompleteDeadlockEventPattern().Matches(ringXml);
        for (var i = matches.Count - 1; i >= 0 && results.Count < maxEvents; i--)
        {
            var chunk = matches[i].Value;
            if (chunk.Length > MaxXmlChars || DtdPattern().IsMatch(chunk)) continue;
            if (ExtractDeadlockFromEventXml(chunk) is { } extracted)
                results.Add(extracted);
        }
        return results;
    }

    /// <summary>Extracts (timestampUtc, deadlockXml) from a single XE <c>xml_deadlock_report</c> event payload.</summary>
    public static (string TimestampUtc, string DeadlockXml)? ExtractDeadlockFromEventXml(string? eventXml)
    {
        if (string.IsNullOrWhiteSpace(eventXml) || eventXml.Length > MaxXmlChars || DtdPattern().IsMatch(eventXml))
            return null;
        try
        {
            using var sr = new StringReader(eventXml);
            using var reader = XmlReader.Create(sr, CreateSafeSettings(MaxXmlChars));
            string timestamp = "";
            var elements = 0;
            while (reader.Read())
            {
                if (reader.NodeType != XmlNodeType.Element) continue;
                if (++elements > MaxElements || reader.Depth > MaxDepth) return null;
                var local = reader.LocalName;
                if (string.Equals(local, "event", StringComparison.OrdinalIgnoreCase) && string.IsNullOrEmpty(timestamp))
                {
                    timestamp = Bound(reader.GetAttribute("timestamp"), 64) ?? "";
                }
                else if (string.Equals(local, "deadlock-list", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(local, "deadlock", StringComparison.OrdinalIgnoreCase))
                {
                    var inner = reader.ReadOuterXml();
                    if (!string.IsNullOrWhiteSpace(inner) && inner.Length <= MaxXmlChars)
                        return (timestamp, inner);
                }
                else if (string.Equals(local, "value", StringComparison.OrdinalIgnoreCase))
                {
                    if (reader.IsEmptyElement) continue;
                    var valueDepth = reader.Depth;
                    while (reader.Read())
                    {
                        if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == valueDepth) break;
                        if (reader.NodeType == XmlNodeType.Element
                            && (string.Equals(reader.LocalName, "deadlock", StringComparison.OrdinalIgnoreCase)
                                || string.Equals(reader.LocalName, "deadlock-list", StringComparison.OrdinalIgnoreCase)))
                        {
                            var inner = reader.ReadOuterXml();
                            if (!string.IsNullOrWhiteSpace(inner) && inner.Length <= MaxXmlChars)
                                return (timestamp, inner);
                        }
                        else if (reader.NodeType is XmlNodeType.Text or XmlNodeType.CDATA)
                        {
                            var text = reader.Value.Trim();
                            if (text.StartsWith('<') && text.Length <= MaxXmlChars && !DtdPattern().IsMatch(text))
                                return (timestamp, text);
                        }
                    }
                }
            }
        }
        catch (XmlException)
        {
            return null;
        }
        return null;
    }

    /// <summary>Parses deadlock XML into a structured, bounded <see cref="DeadlockGraphDto"/>. Prohibits DTD/XXE.</summary>
    public static DeadlockGraphDto ParseGraph(string xml)
    {
        if (string.IsNullOrWhiteSpace(xml))
            throw new RequestException("INVALID_PARAMS", "The deadlock XML is empty.");
        if (xml.Length > MaxXmlChars)
            throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the 4 MiB character limit.");
        if (DtdPattern().IsMatch(xml))
            throw new RequestException("INVALID_PARAMS", "XML DOCTYPE and entity declarations are prohibited in deadlock graphs.");

        // If wrapped in an XE <event> envelope, unwrap first.
        if (xml.TrimStart().StartsWith("<event", StringComparison.OrdinalIgnoreCase))
        {
            var unwrapped = ExtractDeadlockFromEventXml(xml);
            if (unwrapped is not null) xml = unwrapped.Value.DeadlockXml;
        }

        var victimSet = new HashSet<string>(StringComparer.Ordinal);
        var victimIds = new List<string>();
        var processes = new List<DeadlockProcessDto>();
        var resources = new List<DeadlockResourceDto>();
        var edges = new List<DeadlockEdgeDto>();
        var notices = new List<string>();
        var truncated = false;

        void AddNotice(string message)
        {
            truncated = true;
            if (notices.Count < MaxNotices && !notices.Contains(message)) notices.Add(message);
        }

        try
        {
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, CreateSafeSettings(MaxXmlChars));
            var elements = 0;
            var foundDeadlock = false;

            while (reader.Read())
            {
                if (reader.NodeType != XmlNodeType.Element) continue;
                if (++elements > MaxElements)
                    throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the element limit.");
                if (reader.Depth > MaxDepth)
                    throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the nesting depth limit.");

                if (string.Equals(reader.LocalName, "deadlock", StringComparison.OrdinalIgnoreCase))
                {
                    foundDeadlock = true;
                    var legacyVictim = Bound(reader.GetAttribute("victim"), MaxIdChars);
                    if (legacyVictim is not null && victimSet.Add(legacyVictim)) victimIds.Add(legacyVictim);
                    ParseDeadlockElement(reader, ref elements, victimSet, victimIds, processes, resources, edges, AddNotice);
                    break;
                }
            }

            if (!foundDeadlock)
                throw new RequestException("INVALID_PARAMS", "XML does not contain a <deadlock> element.");
        }
        catch (RequestException)
        {
            throw;
        }
        catch (XmlException)
        {
            throw new RequestException("INVALID_PARAMS", "The deadlock XML is malformed or contains prohibited declarations.");
        }

        // Reconcile isVictim flag in case <victim-list> appeared after <process-list>.
        for (var i = 0; i < processes.Count; i++)
        {
            var isVictim = victimSet.Contains(processes[i].Id);
            if (processes[i].IsVictim != isVictim)
                processes[i] = processes[i] with { IsVictim = isVictim };
        }

        return new DeadlockGraphDto(victimIds, processes, resources, edges, notices, truncated ? true : null);
    }

    private static void ParseDeadlockElement(
        XmlReader reader,
        ref int elements,
        HashSet<string> victimSet,
        List<string> victimIds,
        List<DeadlockProcessDto> processes,
        List<DeadlockResourceDto> resources,
        List<DeadlockEdgeDto> edges,
        Action<string> addNotice)
    {
        if (reader.IsEmptyElement) return;
        var rootDepth = reader.Depth;
        while (reader.Read())
        {
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == rootDepth) break;
            if (reader.NodeType != XmlNodeType.Element) continue;
            if (++elements > MaxElements) throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the element limit.");
            if (reader.Depth > MaxDepth) throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the nesting depth limit.");

            var name = reader.LocalName;
            if (string.Equals(name, "victim-list", StringComparison.OrdinalIgnoreCase))
            {
                ReadVictimList(reader, ref elements, victimSet, victimIds);
            }
            else if (string.Equals(name, "process-list", StringComparison.OrdinalIgnoreCase))
            {
                ReadProcessList(reader, ref elements, victimSet, processes, addNotice);
            }
            else if (string.Equals(name, "resource-list", StringComparison.OrdinalIgnoreCase))
            {
                ReadResourceList(reader, ref elements, resources, edges, addNotice);
            }
        }
    }

    private static void ReadVictimList(XmlReader reader, ref int elements, HashSet<string> victimSet, List<string> victimIds)
    {
        if (reader.IsEmptyElement) return;
        var depth = reader.Depth;
        while (reader.Read())
        {
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == depth) break;
            if (reader.NodeType != XmlNodeType.Element) continue;
            if (++elements > MaxElements) throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the element limit.");
            if (string.Equals(reader.LocalName, "victimProcess", StringComparison.OrdinalIgnoreCase))
            {
                var id = Bound(reader.GetAttribute("id"), MaxIdChars);
                if (id is not null && victimIds.Count < MaxProcesses && victimSet.Add(id))
                    victimIds.Add(id);
            }
        }
    }

    private static void ReadProcessList(
        XmlReader reader,
        ref int elements,
        HashSet<string> victimSet,
        List<DeadlockProcessDto> processes,
        Action<string> addNotice)
    {
        if (reader.IsEmptyElement) return;
        var listDepth = reader.Depth;
        while (reader.Read())
        {
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == listDepth) break;
            if (reader.NodeType != XmlNodeType.Element) continue;
            if (++elements > MaxElements) throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the element limit.");
            if (!string.Equals(reader.LocalName, "process", StringComparison.OrdinalIgnoreCase)) continue;
            if (processes.Count >= MaxProcesses)
            {
                addNotice($"Process list capped at {MaxProcesses} processes.");
                SkipSubtree(reader);
                continue;
            }

            var attrs = ReadAttributes(reader);
            var id = Bound(GetAttr(attrs, "id"), MaxIdChars) ?? $"process-{processes.Count + 1}";
            var frames = new List<DeadlockFrameDto>();
            string? inputBuffer = null;

            if (!reader.IsEmptyElement)
            {
                var procDepth = reader.Depth;
                while (reader.Read())
                {
                    if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == procDepth) break;
                    if (reader.NodeType != XmlNodeType.Element) continue;
                    if (++elements > MaxElements) throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the element limit.");
                    if (string.Equals(reader.LocalName, "executionStack", StringComparison.OrdinalIgnoreCase) && !reader.IsEmptyElement)
                    {
                        var stackDepth = reader.Depth;
                        while (reader.Read())
                        {
                            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == stackDepth) break;
                            if (reader.NodeType != XmlNodeType.Element) continue;
                            if (++elements > MaxElements) throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the element limit.");
                            if (!string.Equals(reader.LocalName, "frame", StringComparison.OrdinalIgnoreCase)) continue;
                            if (frames.Count >= MaxFrames)
                            {
                                addNotice($"Execution stack capped at {MaxFrames} frames for {id}.");
                                SkipSubtree(reader);
                                continue;
                            }
                            var fAttrs = ReadAttributes(reader);
                            var fText = reader.IsEmptyElement ? null : Bound(ReadElementText(reader), MaxFrameTextChars);
                            frames.Add(new DeadlockFrameDto(
                                ProcName: Bound(GetAttr(fAttrs, "procname")),
                                Line: ParseInt(GetAttr(fAttrs, "line")),
                                StmtStart: ParseInt(GetAttr(fAttrs, "stmtstart")),
                                StmtEnd: ParseInt(GetAttr(fAttrs, "stmtend")),
                                SqlHandle: Bound(GetAttr(fAttrs, "sqlhandle")),
                                Text: fText));
                        }
                    }
                    else if (string.Equals(reader.LocalName, "inputbuf", StringComparison.OrdinalIgnoreCase) && !reader.IsEmptyElement)
                    {
                        inputBuffer = Bound(ReadElementText(reader), MaxInputBufferChars);
                    }
                }
            }

            processes.Add(new DeadlockProcessDto(
                Id: id,
                IsVictim: victimSet.Contains(id),
                Frames: frames,
                Spid: ParseInt(GetAttr(attrs, "spid")),
                Ecid: ParseInt(GetAttr(attrs, "ecid")),
                TaskPriority: ParseInt(GetAttr(attrs, "taskpriority")),
                LogUsed: ParseLong(GetAttr(attrs, "logused")),
                WaitResource: Bound(GetAttr(attrs, "waitresource")),
                WaitTimeMs: ParseLong(GetAttr(attrs, "waittime")),
                OwnerId: Bound(GetAttr(attrs, "ownerId")),
                TransactionName: Bound(GetAttr(attrs, "transactionname")),
                LastTranStarted: Bound(GetAttr(attrs, "lasttranstarted")),
                Xdes: Bound(GetAttr(attrs, "XDES")),
                LockMode: Bound(GetAttr(attrs, "lockMode")),
                Status: Bound(GetAttr(attrs, "status")),
                Priority: ParseInt(GetAttr(attrs, "priority")),
                TranCount: ParseInt(GetAttr(attrs, "trancount")),
                ClientApp: Bound(GetAttr(attrs, "clientapp")),
                HostName: Bound(GetAttr(attrs, "hostname")),
                HostPid: ParseInt(GetAttr(attrs, "hostpid")),
                LoginName: Bound(GetAttr(attrs, "loginname")),
                IsolationLevel: Bound(GetAttr(attrs, "isolationlevel")),
                CurrentDb: ParseInt(GetAttr(attrs, "currentdb")),
                CurrentDbName: Bound(GetAttr(attrs, "currentdbname")),
                LastBatchStarted: Bound(GetAttr(attrs, "lastbatchstarted")),
                LastBatchCompleted: Bound(GetAttr(attrs, "lastbatchcompleted")),
                InputBuffer: inputBuffer));
        }
    }

    private static void ReadResourceList(
        XmlReader reader,
        ref int elements,
        List<DeadlockResourceDto> resources,
        List<DeadlockEdgeDto> edges,
        Action<string> addNotice)
    {
        if (reader.IsEmptyElement) return;
        var listDepth = reader.Depth;
        while (reader.Read())
        {
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == listDepth) break;
            if (reader.NodeType != XmlNodeType.Element) continue;
            if (++elements > MaxElements) throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the element limit.");
            if (reader.Depth != listDepth + 1) continue;
            if (resources.Count >= MaxResources)
            {
                addNotice($"Resource list capped at {MaxResources} resources.");
                SkipSubtree(reader);
                continue;
            }

            var rawKind = Bound(reader.LocalName, 128) ?? "resource";
            var kind = ClassifyResourceKind(rawKind);
            var attrs = ReadAttributes(reader);
            var resId = $"res-{resources.Count}";
            var (displayName, detail) = BuildResourceDisplay(kind, rawKind, attrs);

            resources.Add(new DeadlockResourceDto(
                Id: resId,
                Kind: kind,
                RawKind: rawKind,
                DisplayName: displayName,
                Detail: detail,
                ObjectName: Bound(GetAttr(attrs, "objectname")),
                IndexName: Bound(GetAttr(attrs, "indexname")),
                DbId: ParseInt(GetAttr(attrs, "dbid")),
                HobtId: Bound(GetAttr(attrs, "hobtid"), 64),
                AssociatedObjectId: Bound(GetAttr(attrs, "associatedObjectId"), 64),
                FileId: Bound(GetAttr(attrs, "fileid"), 32),
                PageId: Bound(GetAttr(attrs, "pageid"), 32),
                Subresource: Bound(GetAttr(attrs, "subresource"), 128),
                LockPartition: Bound(GetAttr(attrs, "lockPartition"), 64),
                Mode: Bound(GetAttr(attrs, "mode"), 32)));

            if (!reader.IsEmptyElement)
            {
                var resDepth = reader.Depth;
                var resMode = Bound(GetAttr(attrs, "mode"), 32);
                while (reader.Read())
                {
                    if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == resDepth) break;
                    if (reader.NodeType != XmlNodeType.Element) continue;
                    if (++elements > MaxElements) throw new RequestException("INVALID_PARAMS", "The deadlock XML exceeds the element limit.");

                    var edgeKind = string.Equals(reader.LocalName, "owner", StringComparison.OrdinalIgnoreCase) ? "owner"
                        : string.Equals(reader.LocalName, "waiter", StringComparison.OrdinalIgnoreCase) ? "waiter"
                        : null;
                    if (edgeKind is null) continue;

                    var eAttrs = ReadAttributes(reader);
                    var procId = Bound(GetAttr(eAttrs, "id"), MaxIdChars);
                    if (procId is null) continue;
                    if (edges.Count >= MaxEdges)
                    {
                        addNotice($"Lock edge list capped at {MaxEdges} edges.");
                        continue;
                    }
                    edges.Add(new DeadlockEdgeDto(
                        Id: $"edge-{edges.Count}",
                        Kind: edgeKind,
                        ProcessId: procId,
                        ResourceId: resId,
                        Mode: Bound(GetAttr(eAttrs, "mode"), 32) ?? (edgeKind == "owner" ? resMode ?? "?" : "?"),
                        RequestType: Bound(GetAttr(eAttrs, "requestType"), 32)));
                }
            }
        }
    }

    /// <summary>Reads the text/CDATA inside the current non-empty element and stops ON its EndElement
    /// so the caller's outer <c>while (reader.Read())</c> loop never skips a closing parent tag.</summary>
    private static string ReadElementText(XmlReader reader)
    {
        if (reader.IsEmptyElement) return "";
        var depth = reader.Depth;
        var sb = new System.Text.StringBuilder();
        while (reader.Read())
        {
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == depth) break;
            if (reader.NodeType is XmlNodeType.Text or XmlNodeType.CDATA or XmlNodeType.Whitespace or XmlNodeType.SignificantWhitespace)
                sb.Append(reader.Value);
        }
        return sb.ToString();
    }

    /// <summary>Consumes the current element's subtree and stops ON its EndElement.</summary>
    private static void SkipSubtree(XmlReader reader)
    {
        if (reader.IsEmptyElement) return;
        var depth = reader.Depth;
        while (reader.Read())
        {
            if (reader.NodeType == XmlNodeType.EndElement && reader.Depth == depth) break;
        }
    }

    private static Dictionary<string, string> ReadAttributes(XmlReader reader)
    {
        var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (!reader.MoveToFirstAttribute()) return dict;
        do
        {
            dict.TryAdd(reader.LocalName, reader.Value);
        } while (reader.MoveToNextAttribute());
        reader.MoveToElement();
        return dict;
    }

    private static string? GetAttr(Dictionary<string, string> attrs, string name) =>
        attrs.TryGetValue(name, out var value) ? value : null;

    private static string ClassifyResourceKind(string rawKind) => rawKind.ToLowerInvariant() switch
    {
        "keylock" => "keylock",
        "pagelock" => "pagelock",
        "objectlock" => "objectlock",
        "hoblock" or "hobtlock" => "hoblock",
        "ridlock" => "ridlock",
        "exchangeevent" or "exchangelock" => "exchangelock",
        "metadatalock" => "metadatalock",
        "applicationlock" => "applicationlock",
        "threadpool" => "threadpool",
        _ => "other"
    };

    private static string ResourceKindLabel(string kind, string rawKind) => kind switch
    {
        "keylock" => "Key Lock",
        "pagelock" => "Page Lock",
        "objectlock" => "Object Lock",
        "hoblock" => "HoBT Lock",
        "ridlock" => "RID Lock",
        "exchangelock" => "Exchange",
        "metadatalock" => "Metadata Lock",
        "applicationlock" => "App Lock",
        "threadpool" => "Threadpool",
        _ => string.IsNullOrEmpty(rawKind) ? "Lock Resource" : rawKind
    };

    private static (string DisplayName, string? Detail) BuildResourceDisplay(string kind, string rawKind, Dictionary<string, string> attrs)
    {
        var objectName = Bound(GetAttr(attrs, "objectname"));
        var indexName = Bound(GetAttr(attrs, "indexname"));
        var hobtId = Bound(GetAttr(attrs, "hobtid"), 64);
        var fileId = Bound(GetAttr(attrs, "fileid"), 32);
        var pageId = Bound(GetAttr(attrs, "pageid"), 32);
        var subresource = Bound(GetAttr(attrs, "subresource"), 128);
        var dbId = Bound(GetAttr(attrs, "dbid"), 32);
        var nodeId = Bound(GetAttr(attrs, "nodeId"), 64);

        var display = objectName ?? "";
        if (!string.IsNullOrEmpty(display) && !string.IsNullOrEmpty(indexName)) display = $"{display} ({indexName})";
        else if (string.IsNullOrEmpty(display) && !string.IsNullOrEmpty(indexName)) display = indexName;
        else if (string.IsNullOrEmpty(display) && kind == "exchangelock") display = nodeId is not null ? $"Exchange Node {nodeId}" : "Parallel Exchange";
        else if (string.IsNullOrEmpty(display) && fileId is not null && pageId is not null) display = $"Page {fileId}:{pageId}";
        else if (string.IsNullOrEmpty(display) && hobtId is not null) display = $"HoBT {hobtId}";
        else if (string.IsNullOrEmpty(display) && subresource is not null) display = subresource;
        else if (string.IsNullOrEmpty(display)) display = ResourceKindLabel(kind, rawKind);

        var parts = new List<string> { ResourceKindLabel(kind, rawKind) };
        if (fileId is not null && pageId is not null) parts.Add($"Page {fileId}:{pageId}");
        else if (hobtId is not null) parts.Add($"HoBT {hobtId}");
        if (subresource is not null) parts.Add(subresource);
        if (dbId is not null) parts.Add($"DB {dbId}");
        return (Bound(display) ?? "Resource", Bound(string.Join(" · ", parts)));
    }

    public static string SummarizeGraph(DeadlockGraphDto graph)
    {
        var victims = graph.Processes.Where(p => p.IsVictim).ToList();
        var survivors = graph.Processes.Where(p => !p.IsVictim).ToList();
        static string SpidOf(DeadlockProcessDto p) => p.Spid is { } spid ? $"SPID {spid}" : p.Id;
        var head = victims.Count > 0
            ? $"{string.Join(", ", victims.Select(SpidOf))} (victim)" + (survivors.Count > 0 ? $" vs {string.Join(", ", survivors.Take(3).Select(SpidOf))}" : "")
            : graph.Processes.Count > 0 ? string.Join(" vs ", graph.Processes.Take(4).Select(SpidOf)) : "Deadlock";
        var first = graph.Resources.FirstOrDefault();
        return Bound(first is not null ? $"{head} · {first.DisplayName}" : head) ?? "Deadlock";
    }
}
