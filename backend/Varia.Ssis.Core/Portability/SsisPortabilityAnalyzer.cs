using System.Diagnostics;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Core.Scripts;

namespace Varia.Ssis.Core.Portability;

/// <summary>
/// Cross-platform, offline (&lt; 50 ms), zero-COM SSIS Portability Analyzer.
/// Classifies package protection levels, connections, Control Flow tasks, Data Flow components,
/// scripts (Tier A vs Tier B + <see cref="IlPortabilityScanner"/>), transactions, and cross-OS paths
/// across the 4 portability tiers, and evaluates target-specific verdicts against
/// <see cref="SsisExecutionTargetCapabilities"/>.
/// </summary>
public static partial class SsisPortabilityAnalyzer
{
    public const int MaxFindings = 1_000;
    public const int MaxWalkDepth = 32;

    private static readonly HashSet<string> SqlServerOleDbProviders = new(StringComparer.OrdinalIgnoreCase)
    {
        "MSOLEDBSQL",
        "MSOLEDBSQL.1",
        "MSOLEDBSQL19",
        "MSOLEDBSQL19.1",
        "SQLNCLI11",
        "SQLNCLI11.1",
        "SQLNCLI10",
        "SQLNCLI10.1",
        "SQLNCLI",
        "SQLOLEDB",
        "SQLOLEDB.1",
    };

    private static readonly string[] WindowsOnlyOleDbPrefixes =
    [
        "Microsoft.ACE.OLEDB",
        "Microsoft.Jet.OLEDB",
        "MSOLAP",
        "OraOLEDB",
        "MSDAORA",
        "IBMDADB2",
        "VFPOLEDB",
        "ADSDSOObject",
    ];

    private static readonly HashSet<string> NativeControlFlowKinds = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.ExecuteSQLTask",
        "Microsoft.SqlServer.Dts.Tasks.ExecuteSQLTask.ExecuteSQLTask",
        "STOCK:SEQUENCE",
        "STOCK:FORLOOP",
        "STOCK:FOREACHLOOP",
        "Microsoft.Pipeline",
        "SSIS.Pipeline.3",
        "Microsoft.ExpressionTask",
        "Microsoft.SqlServer.Dts.Tasks.ExpressionTask.ExpressionTask",
        "Microsoft.FileSystemTask",
        "Microsoft.SqlServer.Dts.Tasks.FileSystemTask.FileSystemTask",
        "Microsoft.ExecuteProcess",
        "Microsoft.SqlServer.Dts.Tasks.ExecuteProcess.ExecuteProcess",
        "Microsoft.ExecutePackageTask",
        "Microsoft.SqlServer.Dts.Tasks.ExecutePackageTask.ExecutePackageTask",
        "Microsoft.FtpTask",
        "Microsoft.SqlServer.Dts.Tasks.FtpTask.FtpTask",
        "Microsoft.SendMailTask",
        "Microsoft.SqlServer.Dts.Tasks.SendMailTask.SendMailTask",
        "Microsoft.WebServiceTask",
        "Microsoft.SqlServer.Dts.Tasks.WebServiceTask.WebServiceTask",
    };

    private static readonly HashSet<string> WindowsOnlyControlFlowKinds = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.WmiDataReaderTask",
        "Microsoft.WmiEventWatcherTask",
        "Microsoft.MessageQueueTask",
        "Microsoft.TransferDatabaseTask",
        "Microsoft.TransferJobsTask",
        "Microsoft.TransferLoginsTask",
        "Microsoft.TransferMasterStoredProceduresTask",
        "Microsoft.TransferErrorMessagesTask",
        "Microsoft.TransferSqlServerObjectsTask",
        "Microsoft.ASExecuteDDLTask",
        "Microsoft.DTSProcessingTask",
        "Microsoft.DMQueryTask",
        "Microsoft.ActiveXScriptTask",
        "Microsoft.BulkInsertTask",
    };

    private static readonly HashSet<string> NativeDataFlowComponents = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.OLEDBSource",
        "Microsoft.OLEDBDestination",
        "Microsoft.OLEDBCommand",
        "Microsoft.ADONETSource",
        "Microsoft.ADONETDestination",
        "Microsoft.ODBCSource",
        "Microsoft.ODBCDestination",
        "Microsoft.FlatFileSource",
        "Microsoft.FlatFileDestination",
        "Microsoft.DerivedColumn",
        "Microsoft.ConditionalSplit",
        "Microsoft.DataConvert",
        "Microsoft.CopyColumn",
        "Microsoft.CharacterMap",
        "Microsoft.Audit",
        "Microsoft.RowCount",
        "Microsoft.Multicast",
        "Microsoft.UnionAll",
        "Microsoft.Sort",
        "Microsoft.Aggregate",
        "Microsoft.Merge",
        "Microsoft.MergeJoin",
        "Microsoft.Lookup",
    };

    private static readonly HashSet<string> NativeManagedDataFlowComponents = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.DataReaderSourceAdapter",
        "Microsoft.SqlServer.Dts.Pipeline.DataReaderSourceAdapter",
        "Microsoft.ADO_NET_Destination",
        "Microsoft.ADONETDestination",
        "Microsoft.SqlServer.Dts.Pipeline.ADONETDestination",
        "Microsoft.ADONETSource",
        "Microsoft.SqlServer.Dts.Pipeline.ADONETSource",
    };

    private static readonly HashSet<string> WindowsOnlyDataFlowComponents = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.ExcelSource",
        "Microsoft.ExcelDestination",
        "Microsoft.FuzzyLookup",
        "Microsoft.FuzzyGrouping",
        "Microsoft.TermExtraction",
        "Microsoft.TermLookup",
        "Microsoft.DataMiningQuery",
        "Microsoft.DimensionProcessing",
        "Microsoft.PartitionProcessing",
        "Microsoft.DQS",
        "Microsoft.RawSource",
        "Microsoft.RawDestination",
        "Microsoft.ODataSource",
        "Microsoft.SqlServer.IntegrationServices.OData.ODataSource",
        "Microsoft.XmlSourceAdapter",
        "Microsoft.SqlServer.Dts.Pipeline.XmlSourceAdapter",
        "Microsoft.CDCSource",
        "Microsoft.CDCSplitter",
    };

    private static readonly HashSet<string> WindowsOnlyConnectionKinds = new(StringComparer.OrdinalIgnoreCase)
    {
        "EXCEL",
        "MSMQ",
        "SMOSERVER",
        "WMI",
        "MSOLAP100",
        "ANALYSIS",
        "ODATA",
        "CACHE",
    };

    private static readonly HashSet<string> NativeConnectionKinds = new(StringComparer.OrdinalIgnoreCase)
    {
        "ADO.NET",
        "ODBC",
        "FLATFILE",
        "FILE",
        "MULTIFILE",
        "MULTIFLATFILE",
        "HTTP",
        "FTP",
        "SMTP",
    };

    [GeneratedRegex(@"(?:^|;)\s*Provider\s*=\s*(?:""([^""]+)""|'([^']+)'|([^;]+))", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex ProviderRegex();

    [GeneratedRegex(@"^[A-Za-z]:\\|^\\\\[^\\]+\\[^\\]+", RegexOptions.CultureInvariant)]
    private static partial Regex WindowsPathRegex();

    [GeneratedRegex(@"^[A-Za-z]:[\\/]", RegexOptions.CultureInvariant)]
    private static partial Regex LocalWindowsDrivePathRegex();

    [GeneratedRegex(@"^/(?:tmp|var|home|Users|opt|etc|mnt|srv|data|app)(?:/|$)", RegexOptions.CultureInvariant)]
    private static partial Regex LocalPosixPathRegex();

    [GeneratedRegex(@"(?:^|;)\s*Data\s+Source\s*=\s*(?:""([^""]+)""|'([^']+)'|([^;]+))", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex DataSourceRegex();

    [GeneratedRegex(@"\b(?:DllImport|LibraryImport|ComImport|SafeRegistryHandle|System\.Windows\.Forms|System\.Windows(?:\.[A-Za-z_]|;|\b)|PresentationFramework|PresentationCore|WindowsBase|System\.Drawing|Microsoft\.Win32(?!\.SafeHandles\b)|System\.EnterpriseServices|System\.Management|System\.Data\.OleDb|System\.Runtime\.InteropServices\.ComTypes|System\.DirectoryServices|System\.ServiceProcess|System\.Messaging|Microsoft\.SqlServer\.Management\.Smo|Marshal\.GetActiveObject|Type\.GetTypeFromProgID|Type\.GetTypeFromCLSID)\b", RegexOptions.CultureInvariant)]
    private static partial Regex TierAWindowsSourcePattern();

    [GeneratedRegex(@"\b(?:DllImport|LibraryImport|ComImport|SafeRegistryHandle|System\.Windows\.Forms|System\.Windows(?:\.[A-Za-z_]|;|\b)|PresentationFramework|PresentationCore|WindowsBase|System\.Drawing|Microsoft\.Win32(?!\.SafeHandles\b)|System\.EnterpriseServices|System\.Management|System\.Data\.OleDb|System\.Runtime\.InteropServices\.ComTypes|System\.DirectoryServices|System\.ServiceProcess|System\.Messaging|Microsoft\.SqlServer\.Management\.Smo|Marshal\.GetActiveObject|Type\.GetTypeFromProgID|Type\.GetTypeFromCLSID)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex TierAWindowsSourceIgnoreCasePattern();

    [GeneratedRegex(@"(?m)^\s*(?:Public|Private|Friend|Protected)?\s*Declare\s+(?:Auto\s+|Ansi\s+|Unicode\s+)?(?:Sub|Function)\s+\w+\s+Lib\s+""", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex VbDeclarePInvokePattern();

    private static int FindingPriority(SsisPortabilityTier tier, string ruleCode, string category, string surface)
    {
        if (ruleCode is "PORT000" or "PORT001") return 100;
        if (category == "externalTool") return 90;
        if (tier == SsisPortabilityTier.MissingDependency) return 80;
        if (tier == SsisPortabilityTier.WindowsRequired
            || (ruleCode == "PORT009" && category == "customExtension"))
        {
            return 60;
        }
        if (ruleCode == "PORT003" && surface == "connection") return 55;
        if (ruleCode == "PORT013") return 50;
        if (tier == SsisPortabilityTier.TranslatedCrossPlatform) return 40;
        return 20;
    }

    private static bool LooksLikePeBinary(string name, byte[] bytes)
    {
        if (bytes.Length < 2) return false;
        if (name.EndsWith(".pdb", StringComparison.OrdinalIgnoreCase)) return false;
        return (bytes[0] == (byte)'M' && bytes[1] == (byte)'Z')
            || name.EndsWith(".dll", StringComparison.OrdinalIgnoreCase);
    }

    public static SsisPortabilityReport Analyze(DtsxPackage package, SsisPortabilityContext? context = null)
    {
        ArgumentNullException.ThrowIfNull(package);
        var sw = Stopwatch.StartNew();
        var ctx = context ?? new SsisPortabilityContext();
        var findings = new List<SsisPortabilityFinding>();
        var nodeTiers = new Dictionary<string, SsisPortabilityTier>(StringComparer.OrdinalIgnoreCase);
        var executableNodeTiers = new Dictionary<string, SsisPortabilityTier>(StringComparer.OrdinalIgnoreCase);
        var walkedExecutables = new List<(DtsxExecutable Exe, string NodeId, bool IsContainer, string? TransactionalParentName, string? TransactionalParentOption)>();
        var execConnRefs = new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase);
        var hybridBlockedReasons = new List<string>();
        var hybridBlockedSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void AddHybridBlockedReason(string reason)
        {
            if (hybridBlockedSet.Add(reason))
            {
                hybridBlockedReasons.Add(reason);
            }
        }
        var truncated = false;
        var seq = 0;
        var overall = SsisPortabilityTier.NativeCrossPlatform;

        void AddFinding(
            string ruleCode,
            SsisPortabilityTier tier,
            string category,
            string surface,
            string nodeName,
            string title,
            string message,
            string? nodeId = null,
            string? dataFlowTaskId = null,
            string? providerOrComponent = null,
            SsisPortabilityRemediation? remediation = null)
        {
            overall = SsisPortabilityTierTokens.Combine(overall, tier);
            if (!string.IsNullOrEmpty(nodeId))
            {
                nodeTiers[nodeId] = nodeTiers.TryGetValue(nodeId, out var existing)
                    ? SsisPortabilityTierTokens.Combine(existing, tier)
                    : tier;
                if (executableNodeTiers.ContainsKey(nodeId))
                {
                    executableNodeTiers[nodeId] = SsisPortabilityTierTokens.Combine(executableNodeTiers[nodeId], tier);
                }
            }

            var entry = new SsisPortabilityFinding(
                Id: $"port-{++seq}",
                RuleCode: ruleCode,
                Tier: tier,
                Category: category,
                Surface: surface,
                NodeName: nodeName,
                Title: title,
                Message: message,
                NodeId: nodeId,
                DataFlowTaskId: dataFlowTaskId,
                ProviderOrComponent: providerOrComponent,
                Remediation: remediation);

            if (findings.Count < MaxFindings)
            {
                findings.Add(entry);
                return;
            }

            truncated = true;
            var incomingPriority = FindingPriority(tier, ruleCode, category, surface);
            var evictIndex = -1;
            var minPriority = incomingPriority;
            for (var i = findings.Count - 1; i >= 0; i--)
            {
                var candidatePriority = FindingPriority(
                    findings[i].Tier, findings[i].RuleCode, findings[i].Category, findings[i].Surface);
                if (candidatePriority < minPriority)
                {
                    minPriority = candidatePriority;
                    evictIndex = i;
                }
            }
            if (evictIndex >= 0)
            {
                findings[evictIndex] = entry;
            }
        }

        // 1. Protection level check (DPAPI UserKey at package OR project scope is rejected fail-closed across all modes).
        var effectiveProtection = package.ProtectionLevel;
        if (effectiveProtection is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            AddFinding(
                "PORT001",
                SsisPortabilityTier.MissingDependency,
                "package",
                "package",
                package.ObjectName,
                "DPAPI UserKey encryption is not supported",
                $"Package uses ProtectionLevel={effectiveProtection} (Windows user-profile DPAPI). Varia rejects UserKey packages fail-closed; re-save as EncryptSensitiveWithPassword or DontSaveSensitive.",
                nodeId: package.RefId,
                providerOrComponent: effectiveProtection.ToString(),
                remediation: new SsisPortabilityRemediation(
                    Kind: "changeProtectionLevel",
                    Label: "Change ProtectionLevel to EncryptSensitiveWithPassword",
                    NodeId: package.RefId));
        }
        else if (ctx.ProjectProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            var projProt = ctx.ProjectProtectionLevel.Value;
            effectiveProtection = projProt;
            AddFinding(
                "PORT001",
                SsisPortabilityTier.MissingDependency,
                "package",
                "package",
                package.ObjectName,
                "Project DPAPI UserKey encryption is not supported",
                $"Project (.dtproj) uses ProtectionLevel={projProt} (Windows user-profile DPAPI). Varia rejects UserKey projects fail-closed; re-save as EncryptSensitiveWithPassword or DontSaveSensitive.",
                nodeId: package.RefId,
                providerOrComponent: projProt.ToString(),
                remediation: new SsisPortabilityRemediation(
                    Kind: "changeProtectionLevel",
                    Label: "Change project ProtectionLevel to EncryptSensitiveWithPassword",
                    NodeId: package.RefId));
        }

        // 2. Package-level MSDTC TransactionOption check.
        if (HasRequiredTransaction(package.UnknownAttributes))
        {
            AddFinding(
                "PORT002",
                SsisPortabilityTier.WindowsRequired,
                "transaction",
                "package",
                package.ObjectName,
                "MSDTC distributed transaction required",
                "Package sets TransactionOption=Required, which depends on Windows MSDTC and requires native Windows execution.",
                nodeId: package.RefId,
                providerOrComponent: "MSDTC",
                remediation: new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: package.RefId));
            AddHybridBlockedReason("Package-level TransactionOption=Required cannot span local .NET and remote Windows hosts.");
        }

        // 3. Index and classify all Connection Managers (package + project scope).
        var allConnections = new List<ConnectionManagerDocument>();
        allConnections.AddRange(package.ConnectionManagers);
        if (ctx.ProjectConnectionManagers is not null)
        {
            allConnections.AddRange(ctx.ProjectConnectionManagers);
        }

        var connTiers = new Dictionary<string, (SsisPortabilityTier Tier, string Provider, bool IsOleDb, ConnectionManagerDocument Doc)>(StringComparer.OrdinalIgnoreCase);
        var retainSameConnRefs = new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase);

        foreach (var conn in allConnections)
        {
            var (tier, provider, isOleDb) = ClassifyConnection(conn, AddFinding);
            if (!string.IsNullOrEmpty(conn.DtsId)) connTiers[conn.DtsId] = (tier, provider, isOleDb, conn);
            if (!string.IsNullOrEmpty(conn.RefId)) connTiers[conn.RefId] = (tier, provider, isOleDb, conn);
            if (!string.IsNullOrEmpty(conn.ObjectName)) connTiers[conn.ObjectName] = (tier, provider, isOleDb, conn);
        }

        // 4. Correlate externalized script metadata when solutionRoot + packagePath are provided.
        var scriptByTargetId = new Dictionary<string, SsisPackageScriptEntry>(StringComparer.OrdinalIgnoreCase);
        if (!string.IsNullOrWhiteSpace(ctx.SolutionRoot) && !string.IsNullOrWhiteSpace(ctx.PackagePath))
        {
            try
            {
                var inspected = ExternalizedScriptStore.InspectPackageScripts(ctx.SolutionRoot, ctx.PackagePath, package);
                foreach (var entry in inspected)
                {
                    if (!string.IsNullOrWhiteSpace(entry.TargetId))
                    {
                        scriptByTargetId[entry.TargetId] = entry;
                    }
                }
            }
            catch (SsisCoreException)
            {
                // Keep static portability analysis resilient even if a sidecar file is missing or unreadable.
            }
        }

        // 5. Walk Control Flow executables & Event Handlers recursively.
        var depthLimitReported = false;
        void WalkExecutables(
            IReadOnlyList<DtsxExecutable> executables,
            int depth,
            string? transactionalParentName,
            string? transactionalParentOption)
        {
            if (depth > MaxWalkDepth)
            {
                truncated = true;
                if (!depthLimitReported)
                {
                    depthLimitReported = true;
                    AddFinding(
                        "PORT000",
                        SsisPortabilityTier.MissingDependency,
                        "package",
                        "controlFlow",
                        package.ObjectName,
                        "Maximum container nesting depth exceeded",
                        $"Control Flow nesting depth exceeded the {MaxWalkDepth}-level static analysis limit; failing closed.",
                        nodeId: package.RefId);
                }
                return;
            }
            foreach (var exe in executables)
            {
                if (exe.Disabled) continue;
                var nodeId = !string.IsNullOrWhiteSpace(exe.DtsId)
                    ? exe.DtsId
                    : !string.IsNullOrWhiteSpace(exe.RefId)
                        ? exe.RefId
                        : !string.IsNullOrWhiteSpace(exe.ObjectName)
                            ? exe.ObjectName
                            : $"exe-{++seq}";
                nodeTiers.TryAdd(nodeId, SsisPortabilityTier.NativeCrossPlatform);
                executableNodeTiers.TryAdd(nodeId, SsisPortabilityTier.NativeCrossPlatform);

                var txOption = ReadTransactionOption(exe.UnknownAttributes);
                var isNotSupported = string.Equals(txOption, "NotSupported", StringComparison.OrdinalIgnoreCase);
                var effectiveTxParent = isNotSupported ? null : transactionalParentName;
                var effectiveTxOption = isNotSupported ? null : transactionalParentOption;

                var isContainer = IsContainerExecutable(exe);
                walkedExecutables.Add((exe, nodeId, isContainer, effectiveTxParent, effectiveTxOption));

                if (string.Equals(txOption, "Required", StringComparison.OrdinalIgnoreCase))
                {
                    AddFinding(
                        "PORT002",
                        SsisPortabilityTier.WindowsRequired,
                        "transaction",
                        "controlFlow",
                        exe.ObjectName,
                        "MSDTC distributed transaction required",
                        $"Executable '{exe.ObjectName}' sets TransactionOption=Required (MSDTC).",
                        nodeId: nodeId,
                        providerOrComponent: "MSDTC",
                        remediation: new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: nodeId));
                    AddHybridBlockedReason($"Executable '{exe.ObjectName}' sets TransactionOption=Required (MSDTC), which cannot span hybrid split execution.");
                }

                ClassifyExecutable(exe, nodeId, connTiers, retainSameConnRefs, execConnRefs, scriptByTargetId, ctx, AddFinding);

                // M1: Start transactional propagation ONLY on Required; propagate through Supported/omitted; clear on NotSupported.
                var childTxParent = effectiveTxParent;
                var childTxOption = effectiveTxOption;
                if (isContainer)
                {
                    if (string.Equals(txOption, "Required", StringComparison.OrdinalIgnoreCase))
                    {
                        childTxParent = exe.ObjectName;
                        childTxOption = "Required";
                    }
                    else if (isNotSupported)
                    {
                        childTxParent = null;
                        childTxOption = null;
                    }
                }

                if (exe.Executables.Count > 0)
                {
                    WalkExecutables(exe.Executables, depth + 1, childTxParent, childTxOption);
                }

                foreach (var eh in exe.EventHandlers)
                {
                    if (!eh.Disabled && eh.Executables.Count > 0)
                    {
                        WalkExecutables(eh.Executables, depth + 1, childTxParent, childTxOption);
                    }
                }
            }
        }

        var pkgTxOption = ReadTransactionOption(package.UnknownAttributes);
        var pkgTxParent = string.Equals(pkgTxOption, "Required", StringComparison.OrdinalIgnoreCase) ? package.ObjectName : null;
        var pkgTxOptValue = pkgTxParent is not null ? "Required" : null;
        WalkExecutables(package.Executables, 0, pkgTxParent, pkgTxOptValue);
        foreach (var eh in package.EventHandlers)
        {
            if (!eh.Disabled && eh.Executables.Count > 0)
            {
                WalkExecutables(eh.Executables, 1, pkgTxParent, pkgTxOptValue);
            }
        }

        // 6. Evaluate Hybrid Split Guardrails (RetainSameConnection, Transactions, Object/DataTable vars,
        //    Unmapped local file paths, and Windows-only parent containers).
        // 6a. Shared RetainSameConnection=True involving any Windows-only executable (blocks hybrid split).
        foreach (var (connName, refNodeIds) in retainSameConnRefs)
        {
            var hasCrossPlatform = false;
            var hasWindowsOnly = false;
            var windowsRefCount = 0;
            foreach (var refId in refNodeIds)
            {
                var execTier = executableNodeTiers.TryGetValue(refId, out var t)
                    ? t
                    : SsisPortabilityTier.NativeCrossPlatform;
                if (execTier is SsisPortabilityTier.NativeCrossPlatform or SsisPortabilityTier.TranslatedCrossPlatform)
                {
                    hasCrossPlatform = true;
                }
                else if (execTier == SsisPortabilityTier.WindowsRequired)
                {
                    hasWindowsOnly = true;
                    windowsRefCount++;
                }
            }

            if (hasWindowsOnly && (hasCrossPlatform || windowsRefCount > 1))
            {
                var reason = $"Connection '{connName}' has RetainSameConnection=True shared across tasks including Windows-only execution.";
                AddHybridBlockedReason(reason);
                AddFinding(
                    "PORT012",
                    SsisPortabilityTier.WindowsRequired,
                    "hybridGuardrail",
                    "connection",
                    connName,
                    "Shared RetainSameConnection blocks Hybrid Split",
                    reason + " Run the full package on a Windows host instead of hybrid split.",
                    providerOrComponent: connName,
                    remediation: new SsisPortabilityRemediation("switchTarget", "Run full package on Windows Host"));
            }
        }

        // 6a-2. Explicit parent container transaction (TransactionOption=Required/Supported) wrapping a Windows-only leaf.
        foreach (var (exe, nodeId, isContainer, txParentName, txParentOpt) in walkedExecutables)
        {
            var execTier = executableNodeTiers.TryGetValue(nodeId, out var t)
                ? t
                : SsisPortabilityTier.NativeCrossPlatform;
            if (execTier != SsisPortabilityTier.WindowsRequired) continue;

            if (isContainer)
            {
                var reason = $"Container '{exe.ObjectName}' itself requires Windows execution; hybrid split only proxies Windows-only leaf tasks and never re-runs parent containers remotely.";
                AddHybridBlockedReason(reason);
                AddFinding(
                    "PORT017",
                    SsisPortabilityTier.WindowsRequired,
                    "hybridGuardrail",
                    "controlFlow",
                    exe.ObjectName,
                    "Parent container cannot be proxied in Hybrid Split",
                    reason + " Run the full package on a Windows host instead.",
                    nodeId: nodeId,
                    providerOrComponent: NormalizeShortType(exe.CreationName),
                    remediation: new SsisPortabilityRemediation("switchTarget", "Run full package on Windows Host", NodeId: nodeId));
            }
            else if (!string.IsNullOrEmpty(txParentName) && !string.IsNullOrEmpty(txParentOpt))
            {
                var reason = $"Windows-only leaf task '{exe.ObjectName}' runs inside parent container '{txParentName}' with TransactionOption={txParentOpt}, which cannot span local .NET and remote Windows hosts.";
                AddHybridBlockedReason(reason);
                AddFinding(
                    "PORT002",
                    SsisPortabilityTier.WindowsRequired,
                    "hybridGuardrail",
                    "controlFlow",
                    exe.ObjectName,
                    "Parent container transaction blocks Hybrid Split",
                    reason + " Run the full package on a Windows host instead.",
                    nodeId: nodeId,
                    providerOrComponent: $"TransactionOption={txParentOpt}",
                    remediation: new SsisPortabilityRemediation("switchTarget", "Run full package on Windows Host", NodeId: nodeId));
            }
        }

        // 6a-3. Non-serializable Object / DataTable / DataSet variables shared with or mutated by a Windows-only leaf.
        var objectVarNames = CollectObjectVariableNames(package, walkedExecutables);
        if (objectVarNames.Count > 0)
        {
            var objVarRefs = new Dictionary<string, List<(string NodeId, string ObjectName, bool IsWindowsOnly)>>(StringComparer.OrdinalIgnoreCase);
            foreach (var (exe, nodeId, _, _, _) in walkedExecutables)
            {
                var execTier = executableNodeTiers.TryGetValue(nodeId, out var t)
                    ? t
                    : SsisPortabilityTier.NativeCrossPlatform;
                var isWin = execTier == SsisPortabilityTier.WindowsRequired;
                foreach (var varName in FindReferencedObjectVariables(exe, objectVarNames))
                {
                    if (!objVarRefs.TryGetValue(varName, out var list))
                    {
                        list = [];
                        objVarRefs[varName] = list;
                    }
                    list.Add((nodeId, exe.ObjectName, isWin));
                }
            }

            foreach (var (varName, refs) in objVarRefs)
            {
                var winRef = refs.FirstOrDefault(r => r.IsWindowsOnly);
                if (string.IsNullOrEmpty(winRef.NodeId)) continue;
                var otherRef = refs.FirstOrDefault(r => !string.Equals(r.NodeId, winRef.NodeId, StringComparison.OrdinalIgnoreCase));
                if (!string.IsNullOrEmpty(otherRef.NodeId))
                {
                    var reason = $"Windows-only task '{winRef.ObjectName}' shares non-serializable Object/DataTable variable 'User::{varName}' with '{otherRef.ObjectName}'.";
                    AddHybridBlockedReason(reason);
                    AddFinding(
                        "PORT015",
                        SsisPortabilityTier.WindowsRequired,
                        "hybridGuardrail",
                        "controlFlow",
                        winRef.ObjectName,
                        $"Non-serializable Object variable (User::{varName}) blocks Hybrid Split",
                        reason + " Object/DataTable/DataSet variables cannot cross the local/remote boundary; run the full package on a Windows host.",
                        nodeId: winRef.NodeId,
                        providerOrComponent: $"User::{varName}",
                        remediation: new SsisPortabilityRemediation("switchTarget", "Run full package on Windows Host", NodeId: winRef.NodeId));
                }
            }
        }

        // 6a-4. Unmapped local file paths outside shared/staged bounds on Windows-only leaf tasks.
        var localPathsByNode = new Dictionary<string, List<(string Path, string ConnKind, string ConnName)>>(StringComparer.OrdinalIgnoreCase);
        foreach (var (exe, nodeId, _, _, _) in walkedExecutables)
        {
            var paths = CollectUnmappedLocalPathsForExecutable(exe, nodeId, execConnRefs, connTiers, ctx.SharedFileRoots);
            if (paths.Count > 0)
            {
                localPathsByNode[nodeId] = paths;
            }
        }

        foreach (var (exe, nodeId, isContainer, _, _) in walkedExecutables)
        {
            if (isContainer) continue;
            var execTier = executableNodeTiers.TryGetValue(nodeId, out var t)
                ? t
                : SsisPortabilityTier.NativeCrossPlatform;
            if (execTier != SsisPortabilityTier.WindowsRequired) continue;
            if (!localPathsByNode.TryGetValue(nodeId, out var winPaths)) continue;

            foreach (var (localPath, connKind, connName) in winPaths)
            {
                var isDirectFileConn = connKind.Equals("FILE", StringComparison.OrdinalIgnoreCase)
                    || connKind.Equals("FLATFILE", StringComparison.OrdinalIgnoreCase)
                    || connKind.Equals("MULTIFILE", StringComparison.OrdinalIgnoreCase)
                    || connKind.Equals("MULTIFLATFILE", StringComparison.OrdinalIgnoreCase)
                    || connKind.Equals("EXCEL", StringComparison.OrdinalIgnoreCase)
                    || connKind.Equals("FileSystemTask", StringComparison.OrdinalIgnoreCase);
                var hasSharedRootConstraint = ctx.SharedFileRoots is { Count: > 0 };
                var sharedWithCrossPlatform = walkedExecutables.Any(other =>
                    !string.Equals(other.NodeId, nodeId, StringComparison.OrdinalIgnoreCase)
                    && executableNodeTiers.GetValueOrDefault(other.NodeId, SsisPortabilityTier.NativeCrossPlatform) != SsisPortabilityTier.WindowsRequired
                    && localPathsByNode.TryGetValue(other.NodeId, out var otherPaths)
                    && otherPaths.Any(op => string.Equals(op.Path, localPath, StringComparison.OrdinalIgnoreCase)));

                if (isDirectFileConn || hasSharedRootConstraint || sharedWithCrossPlatform)
                {
                    var reason = $"Windows-only leaf task '{exe.ObjectName}' reads/writes unmapped local file path '{localPath}' ({connName}) outside shared/staged bounds.";
                    AddHybridBlockedReason(reason);
                    AddFinding(
                        "PORT016",
                        SsisPortabilityTier.WindowsRequired,
                        "hybridGuardrail",
                        "controlFlow",
                        exe.ObjectName,
                        "Unmapped local file path blocks Hybrid Split",
                        reason + " Use a shared UNC/staged path or run the full package on a Windows host.",
                        nodeId: nodeId,
                        providerOrComponent: connName,
                        remediation: new SsisPortabilityRemediation("switchTarget", "Run full package on Windows Host", NodeId: nodeId));
                    break;
                }
            }
        }

        // 6b. Record declared external tool requirements (checked against target capabilities in EvaluateForTarget).
        if (ctx.RequiredExternalTools is not null)
        {
            foreach (var tool in ctx.RequiredExternalTools
                .Where(t => !string.IsNullOrWhiteSpace(t))
                .Select(t => t.Trim())
                .Distinct(StringComparer.OrdinalIgnoreCase))
            {
                AddFinding(
                    "PORT014",
                    SsisPortabilityTier.NativeCrossPlatform,
                    "externalTool",
                    "package",
                    package.ObjectName,
                    $"Requires external tool '{tool}'",
                    $"Package or plugin declares dependency on external tool '{tool}', verified against target host capabilities.",
                    providerOrComponent: tool);
            }
        }

        // 7. Compute summary counts from executable node tiers + package-level blockers.
        int nativeCount = 0, translatedCount = 0, windowsCount = 0, missingCount = 0;

        foreach (var tier in executableNodeTiers.Values)
        {
            overall = SsisPortabilityTierTokens.Combine(overall, tier);
            switch (tier)
            {
                case SsisPortabilityTier.NativeCrossPlatform: nativeCount++; break;
                case SsisPortabilityTier.TranslatedCrossPlatform: translatedCount++; break;
                case SsisPortabilityTier.WindowsRequired: windowsCount++; break;
                case SsisPortabilityTier.MissingDependency: missingCount++; break;
            }
        }

        foreach (var tier in nodeTiers.Values)
        {
            overall = SsisPortabilityTierTokens.Combine(overall, tier);
        }

        foreach (var finding in findings)
        {
            overall = SsisPortabilityTierTokens.Combine(overall, finding.Tier);
        }

        var hybridLeafNodeIds = walkedExecutables
            .Where(w => !w.IsContainer
                && executableNodeTiers.TryGetValue(w.NodeId, out var t)
                && t == SsisPortabilityTier.WindowsRequired)
            .Select(w => w.NodeId)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

        // H5: Identify connections referenced EXCLUSIVELY by Windows-only leaf tasks (so POSIX PORT010 on local tasks stays blocked).
        var connRefByLocal = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var connRefByWindows = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (exe, nodeId, isContainer, _, _) in walkedExecutables)
        {
            if (!execConnRefs.TryGetValue(nodeId, out var refs)) continue;
            var isWinLeaf = !isContainer
                && executableNodeTiers.TryGetValue(nodeId, out var t)
                && t == SsisPortabilityTier.WindowsRequired;
            foreach (var cid in refs)
            {
                if (isWinLeaf) connRefByWindows.Add(cid);
                else connRefByLocal.Add(cid);
            }
        }
        var hybridRemoteOnlyConnectionIds = connRefByWindows
            .Where(cid => !connRefByLocal.Contains(cid))
            .ToList();

        var hasNonPathMissingFinding = findings.Any(f =>
            f.Tier == SsisPortabilityTier.MissingDependency && f.RuleCode != "PORT010");
        var hasWindowsLeaf = hybridLeafNodeIds.Count > 0;
        var hybridEligible = (nativeCount + translatedCount) > 0
            && windowsCount > 0
            && hasWindowsLeaf
            && missingCount == 0
            && !hasNonPathMissingFinding
            && !truncated
            && hybridBlockedReasons.Count == 0;

        sw.Stop();
        var summary = new SsisPortabilitySummary(
            OverallTier: overall,
            NativeCount: nativeCount,
            TranslatedCount: translatedCount,
            WindowsRequiredCount: windowsCount,
            MissingDependencyCount: missingCount,
            HybridEligible: hybridEligible,
            HybridBlockedReasons: hybridBlockedReasons,
            HybridLeafNodeIds: hybridLeafNodeIds,
            HybridRemoteOnlyConnectionIds: hybridRemoteOnlyConnectionIds);

        return new SsisPortabilityReport(
            PackageName: package.ObjectName,
            ProtectionLevel: effectiveProtection,
            OverallTier: overall,
            Summary: summary,
            Findings: findings,
            NodeTiers: nodeTiers,
            Truncated: truncated,
            ElapsedMs: sw.ElapsedMilliseconds);
    }

    /// <summary>
    /// Explicitly evaluates whether a package is eligible for Task-Level Hybrid Split Execution,
    /// returning the list of Windows-only leaf executable IDs eligible for remote proxying along with
    /// structured guardrail refusal reasons and diagnostics.
    /// </summary>
    public static SsisHybridEligibilityResult EvaluateHybridEligibility(
        DtsxPackage package,
        SsisPortabilityContext? context = null)
    {
        var report = Analyze(package, context);
        var leafIds = new List<string>();
        var containerIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void CollectContainers(IReadOnlyList<DtsxExecutable> list, int depth)
        {
            if (depth > MaxWalkDepth) return;
            foreach (var exe in list)
            {
                if (exe.Disabled) continue;
                var nid = !string.IsNullOrWhiteSpace(exe.DtsId)
                    ? exe.DtsId
                    : !string.IsNullOrWhiteSpace(exe.RefId) ? exe.RefId : exe.ObjectName;
                if (IsContainerExecutable(exe))
                {
                    if (!string.IsNullOrWhiteSpace(nid)) containerIds.Add(nid);
                }
                else if (!string.IsNullOrWhiteSpace(nid)
                    && report.NodeTiers.TryGetValue(nid, out var tier)
                    && tier == SsisPortabilityTier.WindowsRequired)
                {
                    leafIds.Add(nid);
                }

                if (exe.Executables.Count > 0) CollectContainers(exe.Executables, depth + 1);
                foreach (var eh in exe.EventHandlers)
                {
                    if (!eh.Disabled && eh.Executables.Count > 0) CollectContainers(eh.Executables, depth + 1);
                }
            }
        }

        CollectContainers(package.Executables, 0);
        foreach (var eh in package.EventHandlers)
        {
            if (!eh.Disabled && eh.Executables.Count > 0) CollectContainers(eh.Executables, 1);
        }

        var guardrailFindings = report.Findings
            .Where(f => string.Equals(f.Category, "hybridGuardrail", StringComparison.OrdinalIgnoreCase)
                || f.RuleCode is "PORT002" or "PORT012" or "PORT015" or "PORT016" or "PORT017")
            .ToList();

        return new SsisHybridEligibilityResult(
            Eligible: report.Summary.HybridEligible && leafIds.Count > 0,
            WindowsRequiredLeafNodeIds: leafIds,
            BlockedReasons: report.Summary.HybridBlockedReasons,
            GuardrailFindings: guardrailFindings);
    }

    public static bool IsContainerExecutable(DtsxExecutable exe)
    {
        if (exe.Executables.Count > 0) return true;
        var kind = NormalizeShortType(exe.CreationName);
        return kind.Equals("STOCK:SEQUENCE", StringComparison.OrdinalIgnoreCase)
            || kind.Equals("STOCK:FORLOOP", StringComparison.OrdinalIgnoreCase)
            || kind.Equals("STOCK:FOREACHLOOP", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// Evaluates a static <see cref="SsisPortabilityReport"/> against a concrete execution target's live
    /// <see cref="SsisExecutionTargetCapabilities"/> (Local .NET, Local Windows, or Remote Windows Host).
    /// </summary>
    public static SsisTargetPortabilityVerdict EvaluateForTarget(
        SsisPortabilityReport report,
        SsisExecutionTargetCapabilities target)
    {
        ArgumentNullException.ThrowIfNull(report);
        ArgumentNullException.ThrowIfNull(target);

        var blockers = new List<SsisPortabilityFinding>();
        var warnings = new List<SsisPortabilityFinding>();
        var infoNotes = new List<SsisPortabilityFinding>();
        var actions = new List<SsisPortabilityRemediation>();
        var seenActionKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void AddAction(SsisPortabilityRemediation? action)
        {
            if (action is null) return;
            var key = $"{action.Kind}:{action.NodeId}:{action.TargetId}:{action.ParameterName}";
            if (seenActionKeys.Add(key))
            {
                actions.Add(action);
            }
        }

        var isWindowsNativeTarget = string.Equals(target.Kind, "localWindows", StringComparison.OrdinalIgnoreCase)
            || string.Equals(target.Kind, "remoteWindows", StringComparison.OrdinalIgnoreCase);
        var isHybridSplitTarget = string.Equals(target.Kind, "hybridSplit", StringComparison.OrdinalIgnoreCase);
        var isPosix = !string.Equals(target.Os, "win32", StringComparison.OrdinalIgnoreCase);

        var installedProviders = target.InstalledProviders is not null
            ? target.InstalledProviders.Where(p => !string.IsNullOrWhiteSpace(p)).Select(p => p.Trim()).ToList()
            : null;
        var installedExtensions = target.InstalledExtensions is not null
            ? new HashSet<string>(
                target.InstalledExtensions.Where(e => !string.IsNullOrWhiteSpace(e)).Select(NormalizeShortType),
                StringComparer.OrdinalIgnoreCase)
            : null;
        var installedTools = target.InstalledTools is not null
            ? new HashSet<string>(
                target.InstalledTools.Where(t => !string.IsNullOrWhiteSpace(t)).Select(t => t.Trim()),
                StringComparer.OrdinalIgnoreCase)
            : null;

        foreach (var finding in report.Findings)
        {
            // DPAPI UserKey is rejected fail-closed on EVERY target.
            if (finding.RuleCode == "PORT001")
            {
                blockers.Add(finding);
                AddAction(finding.Remediation);
                continue;
            }

            // Dynamic reflection advisory warnings (non-blocking across all targets).
            if (finding.Category == "dynamicReflection")
            {
                warnings.Add(finding);
                continue;
            }

            // External tool requirement check across all targets.
            if (finding.Category == "externalTool")
            {
                if (installedTools is not null && !string.IsNullOrWhiteSpace(finding.ProviderOrComponent))
                {
                    if (!installedTools.Contains(finding.ProviderOrComponent))
                    {
                        blockers.Add(finding with
                        {
                            Tier = SsisPortabilityTier.MissingDependency,
                            Title = $"External tool '{finding.ProviderOrComponent}' not found on target",
                            Message = $"Target '{target.TargetId}' does not report required external tool '{finding.ProviderOrComponent}'.",
                        });
                    }
                    else
                    {
                        infoNotes.Add(finding with { Tier = SsisPortabilityTier.NativeCrossPlatform });
                    }
                }
                else if (finding.Tier == SsisPortabilityTier.MissingDependency)
                {
                    blockers.Add(finding);
                    AddAction(finding.Remediation);
                }
                else
                {
                    infoNotes.Add(finding);
                }
                continue;
            }

            if (isHybridSplitTarget)
            {
                if (finding.Category == "hybridGuardrail"
                    || finding.RuleCode is "PORT002" or "PORT012" or "PORT015" or "PORT016" or "PORT017")
                {
                    blockers.Add(finding);
                    AddAction(finding.Remediation);
                    continue;
                }

                if (finding.RuleCode == "PORT010")
                {
                    // H5: On POSIX, only downgrade PORT010 when the connection is exclusively referenced by Windows-only leaves;
                    // a literal Windows path used by a local cross-platform task remains a POSIX blocker.
                    var remoteOnlyConns = report.Summary.HybridRemoteOnlyConnectionIds;
                    var isRemoteOnlyConn = !string.IsNullOrWhiteSpace(finding.NodeId)
                        && remoteOnlyConns is not null
                        && remoteOnlyConns.Contains(finding.NodeId, StringComparer.OrdinalIgnoreCase);
                    if (isPosix && !isRemoteOnlyConn)
                    {
                        blockers.Add(finding);
                        AddAction(finding.Remediation);
                    }
                    else
                    {
                        infoNotes.Add(finding with { Tier = SsisPortabilityTier.NativeCrossPlatform });
                    }
                    continue;
                }

                if (finding.RuleCode == "PORT013")
                {
                    // H5: Preserve POSIX ODBC blocker when unixODBC is unavailable on the local cross-platform host.
                    if (isPosix && !target.SupportsUnixOdbc)
                    {
                        blockers.Add(finding with
                        {
                            Tier = SsisPortabilityTier.MissingDependency,
                            Title = "unixODBC driver manager required",
                            Message = $"ODBC connection '{finding.NodeName}' requires unixODBC on {target.Os} ({target.TargetId}).",
                        });
                        AddAction(finding.Remediation);
                    }
                    else
                    {
                        infoNotes.Add(finding);
                    }
                    continue;
                }

                if (finding.Tier == SsisPortabilityTier.MissingDependency)
                {
                    blockers.Add(finding);
                    AddAction(finding.Remediation);
                    continue;
                }

                if (finding.Tier == SsisPortabilityTier.WindowsRequired)
                {
                    infoNotes.Add(finding with
                    {
                        Tier = SsisPortabilityTier.TranslatedCrossPlatform,
                        Title = $"{finding.Title} (Proxied Remotely)",
                    });
                    continue;
                }

                if (finding.Tier == SsisPortabilityTier.TranslatedCrossPlatform)
                {
                    infoNotes.Add(finding);
                    continue;
                }
                continue;
            }

            if (isWindowsNativeTarget)
            {
                // Zero OLE DB translation on Windows/Remote hosts, but still verify concrete provider availability if probed.
                if (finding.RuleCode == "PORT003")
                {
                    if (installedProviders is not null
                        && !string.IsNullOrWhiteSpace(finding.ProviderOrComponent)
                        && !finding.ProviderOrComponent.Equals("OLEDB", StringComparison.OrdinalIgnoreCase)
                        && !installedProviders.Any(p => MatchesOleDbProvider(p, finding.ProviderOrComponent)))
                    {
                        var missing = finding with
                        {
                            Tier = SsisPortabilityTier.MissingDependency,
                            Title = $"Provider '{finding.ProviderOrComponent}' not installed on target",
                            Message = $"Target '{target.TargetId}' does not report SQL Server OLE DB provider '{finding.ProviderOrComponent}'.",
                        };
                        blockers.Add(missing);
                        AddAction(missing.Remediation);
                    }
                    continue;
                }

                // Check provider presence if capability list was probed.
                if (finding.RuleCode == "PORT004" && installedProviders is not null && !string.IsNullOrWhiteSpace(finding.ProviderOrComponent))
                {
                    var hasProvider = installedProviders.Any(p => MatchesOleDbProvider(p, finding.ProviderOrComponent));
                    if (!hasProvider)
                    {
                        var missing = finding with
                        {
                            Tier = SsisPortabilityTier.MissingDependency,
                            Title = $"Provider '{finding.ProviderOrComponent}' not installed on target",
                            Message = $"Target '{target.TargetId}' does not report OLE DB provider '{finding.ProviderOrComponent}'.",
                        };
                        blockers.Add(missing);
                        AddAction(missing.Remediation);
                    }
                    continue;
                }

                // Check custom extension availability if probed (normalized to short CLR/ProgID name).
                if (finding.RuleCode == "PORT009" && installedExtensions is not null && !string.IsNullOrWhiteSpace(finding.ProviderOrComponent))
                {
                    var normalizedExt = NormalizeShortType(finding.ProviderOrComponent);
                    if (!installedExtensions.Contains(normalizedExt))
                    {
                        blockers.Add(finding with
                        {
                            Tier = SsisPortabilityTier.MissingDependency,
                            Message = $"Custom extension '{normalizedExt}' is not installed on target '{target.TargetId}'.",
                        });
                    }
                    continue;
                }

                // Hardcoded Windows paths are valid on Windows targets.
                if (finding.RuleCode == "PORT010")
                {
                    continue;
                }

                // Windows-only tasks, MSDTC, scripts run natively on Windows targets.
                if (finding.Tier == SsisPortabilityTier.WindowsRequired)
                {
                    if (finding.RuleCode == "PORT002" && !target.SupportsMsdtc)
                    {
                        blockers.Add(finding with
                        {
                            Tier = SsisPortabilityTier.MissingDependency,
                            Message = $"Target '{target.TargetId}' does not have MSDTC enabled.",
                        });
                    }
                    continue;
                }

                if (finding.Tier == SsisPortabilityTier.MissingDependency)
                {
                    blockers.Add(finding);
                    AddAction(finding.Remediation);
                }
            }
            else
            {
                // Local Cross-Platform (.NET Varia.Ssis.Engine)
                if (finding.RuleCode == "PORT010")
                {
                    if (isPosix)
                    {
                        blockers.Add(finding);
                        AddAction(finding.Remediation);
                    }
                    else
                    {
                        infoNotes.Add(finding with { Tier = SsisPortabilityTier.NativeCrossPlatform });
                    }
                    continue;
                }

                if (finding.RuleCode == "PORT013" && !target.SupportsUnixOdbc && isPosix)
                {
                    blockers.Add(finding with
                    {
                        Tier = SsisPortabilityTier.MissingDependency,
                        Message = "ODBC connection requires unixODBC (libodbc) installed on this Linux/macOS host.",
                    });
                    continue;
                }

                if (finding.RuleCode == "PORT013")
                {
                    infoNotes.Add(finding);
                    continue;
                }

                if (finding.Tier is SsisPortabilityTier.WindowsRequired or SsisPortabilityTier.MissingDependency)
                {
                    blockers.Add(finding);
                    AddAction(finding.Remediation);
                }
                else if (finding.Tier == SsisPortabilityTier.TranslatedCrossPlatform)
                {
                    infoNotes.Add(finding);
                    AddAction(finding.Remediation);
                }
            }
        }

        // Fail closed when findings were truncated at MaxFindings AND priority-eviction could have omitted a relevant blocker.
        if (report.Truncated && blockers.Count == 0)
        {
            var mayHaveOmittedMissing = report.OverallTier == SsisPortabilityTier.MissingDependency
                && (report.Findings.Count == 0
                    || ((isPosix || report.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
                        && report.Findings.All(f => FindingPriority(f.Tier, f.RuleCode, f.Category, f.Surface) >= 80)));
            var mayHaveOmittedWindows = !isWindowsNativeTarget
                && report.OverallTier is SsisPortabilityTier.WindowsRequired or SsisPortabilityTier.MissingDependency
                && (report.Findings.Count == 0
                    || report.Findings.All(f => FindingPriority(f.Tier, f.RuleCode, f.Category, f.Surface) >= 60));
            var mayHaveOmittedOdbc = !isWindowsNativeTarget
                && isPosix
                && !target.SupportsUnixOdbc
                && (report.Findings.Count == 0
                    || report.Findings.All(f => FindingPriority(f.Tier, f.RuleCode, f.Category, f.Surface) >= 50));
            var mayHaveOmittedExternalTool = installedTools is not null
                && (report.Findings.Count == 0
                    || report.Findings.All(f => FindingPriority(f.Tier, f.RuleCode, f.Category, f.Surface) >= 90));
            var mayHaveOmittedWindowsCapability = isWindowsNativeTarget
                && (report.Findings.Count == 0
                    || (installedProviders is not null
                        && report.Findings.All(f => FindingPriority(f.Tier, f.RuleCode, f.Category, f.Surface) >= 55))
                    || ((installedExtensions is not null || !target.SupportsMsdtc)
                        && report.Findings.All(f => FindingPriority(f.Tier, f.RuleCode, f.Category, f.Surface) >= 60)));

            if (mayHaveOmittedMissing || mayHaveOmittedWindows || mayHaveOmittedOdbc || mayHaveOmittedExternalTool || mayHaveOmittedWindowsCapability)
            {
                var truncatedTier = report.OverallTier is SsisPortabilityTier.WindowsRequired or SsisPortabilityTier.MissingDependency
                    ? report.OverallTier
                    : SsisPortabilityTier.MissingDependency;
                blockers.Add(new SsisPortabilityFinding(
                    Id: "port-truncated",
                    RuleCode: "PORT000",
                    Tier: truncatedTier,
                    Category: "package",
                    Surface: "package",
                    NodeName: report.PackageName,
                    Title: "Portability findings truncated — blocking issues omitted",
                    Message: $"Package '{report.PackageName}' exceeded the {MaxFindings}-finding analysis cap with overall tier '{report.OverallTier.ToToken()}'. Failing closed until blockers are resolved."));
            }
        }

        // H5: Require report.Summary.HybridEligible on hybridSplit targets (reject 100%-local, 100%-Windows, or truncated packages).
        if (isHybridSplitTarget && !report.Summary.HybridEligible && blockers.Count == 0)
        {
            var reason = report.Summary.HybridBlockedReasons.Count > 0
                ? string.Join(" ", report.Summary.HybridBlockedReasons)
                : "Package must contain both cross-platform tasks and at least one Windows-only leaf task without blocking guardrails for Task-Level Hybrid Split Execution.";
            blockers.Add(new SsisPortabilityFinding(
                Id: "port-hybrid-ineligible",
                RuleCode: "PORT000",
                Tier: SsisPortabilityTier.WindowsRequired,
                Category: "hybridGuardrail",
                Surface: "package",
                NodeName: report.PackageName,
                Title: "Package not eligible for Hybrid Split Execution",
                Message: reason,
                Remediation: new SsisPortabilityRemediation("switchTarget", "Run on Local .NET or Remote Windows Host")));
        }

        var canExecute = blockers.Count == 0 && (!isHybridSplitTarget || report.Summary.HybridEligible);
        var effectiveTier = blockers.Any(b => b.Tier == SsisPortabilityTier.MissingDependency)
            ? SsisPortabilityTier.MissingDependency
            : blockers.Count > 0
                ? SsisPortabilityTier.WindowsRequired
                : infoNotes.Any(i => i.Tier == SsisPortabilityTier.TranslatedCrossPlatform)
                    ? SsisPortabilityTier.TranslatedCrossPlatform
                    : SsisPortabilityTier.NativeCrossPlatform;

        var summaryText = canExecute
            ? isHybridSplitTarget
                ? $"Ready for Hybrid Split on {target.TargetId} (cross-platform tasks local, Windows-only leaves proxied remotely)."
                : effectiveTier == SsisPortabilityTier.TranslatedCrossPlatform
                    ? $"Ready on {target.TargetId} ({infoNotes.Count} managed translation/facade note{(infoNotes.Count == 1 ? "" : "s")})."
                    : $"Ready on {target.TargetId} (100% native)."
            : $"{blockers.Count} blocker{(blockers.Count == 1 ? "" : "s")} on {target.TargetId}.";

        return new SsisTargetPortabilityVerdict(
            TargetId: target.TargetId,
            TargetKind: target.Kind,
            CanExecute: canExecute,
            EffectiveTier: effectiveTier,
            Summary: summaryText,
            Blockers: blockers,
            Warnings: warnings,
            InfoNotes: infoNotes,
            RecommendedActions: actions);
    }

    private static (SsisPortabilityTier Tier, string Provider, bool IsOleDb) ClassifyConnection(
        ConnectionManagerDocument conn,
        Action<string, SsisPortabilityTier, string, string, string, string, string, string?, string?, string?, SsisPortabilityRemediation?> addFinding)
    {
        var creation = NormalizeShortType(conn.CreationName);
        var connStr = conn.ConnectionString ?? string.Empty;
        var hasConnExpr = conn.PropertyExpressions.Any(e =>
            e.Name.Equals("ConnectionString", StringComparison.OrdinalIgnoreCase));

        if (creation.Equals("OLEDB", StringComparison.OrdinalIgnoreCase))
        {
            var provider = ExtractProvider(connStr);
            if (string.IsNullOrEmpty(provider) || SqlServerOleDbProviders.Contains(provider))
            {
                var provLabel = string.IsNullOrEmpty(provider) ? "OLEDB" : provider;
                addFinding(
                    "PORT003",
                    SsisPortabilityTier.TranslatedCrossPlatform,
                    "connection",
                    "connection",
                    conn.ObjectName,
                    $"{provLabel} → Microsoft.Data.SqlClient",
                    $"SQL Server OLE DB connection '{conn.ObjectName}' ({provLabel}) automatically maps to Microsoft.Data.SqlClient on Local .NET. Zero translation occurs on Windows/Remote hosts.",
                    conn.DtsId,
                    null,
                    provLabel,
                    null);
                return (SsisPortabilityTier.TranslatedCrossPlatform, provLabel, true);
            }

            if (WindowsOnlyOleDbPrefixes.Any(p => provider.StartsWith(p, StringComparison.OrdinalIgnoreCase)))
            {
                addFinding(
                    "PORT004",
                    SsisPortabilityTier.WindowsRequired,
                    "connection",
                    "connection",
                    conn.ObjectName,
                    $"Windows-only OLE DB provider ({provider})",
                    $"Connection '{conn.ObjectName}' uses COM/OLE DB provider '{provider}', which requires a Windows host.",
                    conn.DtsId,
                    null,
                    provider,
                    new SsisPortabilityRemediation("switchTarget", "Switch to Windows Host", NodeId: conn.DtsId));
                return (SsisPortabilityTier.WindowsRequired, provider, true);
            }

            addFinding(
                "PORT004",
                SsisPortabilityTier.WindowsRequired,
                "connection",
                "connection",
                conn.ObjectName,
                $"Unmapped OLE DB provider ({provider})",
                $"Connection '{conn.ObjectName}' uses OLE DB provider '{provider}', which is not auto-translated on cross-platform .NET.",
                conn.DtsId,
                null,
                provider,
                new SsisPortabilityRemediation("switchTarget", "Switch to Windows Host", NodeId: conn.DtsId));
            return (SsisPortabilityTier.WindowsRequired, provider, true);
        }

        if (creation.Equals("ODBC", StringComparison.OrdinalIgnoreCase))
        {
            addFinding(
                "PORT013",
                SsisPortabilityTier.NativeCrossPlatform,
                "connection",
                "connection",
                conn.ObjectName,
                "ODBC connection (requires unixODBC on POSIX)",
                $"Connection '{conn.ObjectName}' uses System.Data.Odbc; Linux/macOS targets require unixODBC (libodbc) + driver installed.",
                conn.DtsId,
                null,
                "ODBC",
                null);
            return (SsisPortabilityTier.NativeCrossPlatform, "ODBC", false);
        }

        if (creation.StartsWith("ADO.NET", StringComparison.OrdinalIgnoreCase)
            || NativeConnectionKinds.Contains(creation))
        {
            var isSingleFileConn = creation.Equals("FILE", StringComparison.OrdinalIgnoreCase)
                || creation.Equals("FLATFILE", StringComparison.OrdinalIgnoreCase);
            var isMultiFileConn = creation.Equals("MULTIFILE", StringComparison.OrdinalIgnoreCase)
                || creation.Equals("MULTIFLATFILE", StringComparison.OrdinalIgnoreCase);
            var hasHardcodedWindowsPath = !hasConnExpr && (
                (isSingleFileConn && WindowsPathRegex().IsMatch(connStr.Trim()))
                || (isMultiFileConn && connStr.Split('|', StringSplitOptions.RemoveEmptyEntries)
                    .Any(seg => WindowsPathRegex().IsMatch(seg.Trim()))));
            if (hasHardcodedWindowsPath)
            {
                addFinding(
                    "PORT010",
                    SsisPortabilityTier.MissingDependency,
                    "path",
                    "connection",
                    conn.ObjectName,
                    "Hardcoded Windows file path",
                    $"Connection '{conn.ObjectName}' uses a literal Windows drive or UNC path without an expression override; override via a parameter on Linux/macOS targets.",
                    conn.DtsId,
                    null,
                    creation,
                    new SsisPortabilityRemediation("overrideParameter", "Parameterize file path", NodeId: conn.DtsId));
                return (SsisPortabilityTier.MissingDependency, creation, false);
            }

            return (SsisPortabilityTier.NativeCrossPlatform, creation, false);
        }

        if (WindowsOnlyConnectionKinds.Contains(creation)
            || creation.StartsWith("AZURE", StringComparison.OrdinalIgnoreCase))
        {
            addFinding(
                "PORT005",
                SsisPortabilityTier.WindowsRequired,
                "connection",
                "connection",
                conn.ObjectName,
                $"Windows-only Connection Manager ({creation})",
                $"Connection '{conn.ObjectName}' ({creation}) requires native Windows SSIS runtime.",
                conn.DtsId,
                null,
                creation,
                new SsisPortabilityRemediation("switchTarget", "Switch to Windows Host", NodeId: conn.DtsId));
            return (SsisPortabilityTier.WindowsRequired, creation, false);
        }

        addFinding(
            "PORT005",
            SsisPortabilityTier.WindowsRequired,
            "connection",
            "connection",
            conn.ObjectName,
            $"Custom Connection Manager ({creation})",
            $"Connection '{conn.ObjectName}' uses custom type '{creation}' which requires a Windows host unless provided by a cross-platform plugin.",
            conn.DtsId,
            null,
            creation,
            new SsisPortabilityRemediation("switchTarget", "Switch to Windows Host", NodeId: conn.DtsId));
        return (SsisPortabilityTier.WindowsRequired, creation, false);
    }

    private static void ClassifyExecutable(
        DtsxExecutable exe,
        string nodeId,
        Dictionary<string, (SsisPortabilityTier Tier, string Provider, bool IsOleDb, ConnectionManagerDocument Doc)> connTiers,
        Dictionary<string, HashSet<string>> retainSameConnRefs,
        Dictionary<string, HashSet<string>> execConnRefs,
        Dictionary<string, SsisPackageScriptEntry> scriptByTargetId,
        SsisPortabilityContext ctx,
        Action<string, SsisPortabilityTier, string, string, string, string, string, string?, string?, string?, SsisPortabilityRemediation?> addFinding)
    {
        var shortKind = NormalizeShortType(exe.CreationName);

        // Check ForEachLoop enumerator portability (Windows-only SMO/WMI/custom enumerators mark the container WindowsRequired).
        if (shortKind.Equals("STOCK:FOREACHLOOP", StringComparison.OrdinalIgnoreCase))
        {
            var enumeratorEl = exe.UnknownElements.FirstOrDefault(e =>
                e.Name.LocalName.Equals("ForEachEnumerator", StringComparison.OrdinalIgnoreCase));
            var enumCreation = enumeratorEl?.Attribute(SsisNamespaces.Dts + "CreationName")?.Value
                ?? enumeratorEl?.Attribute("CreationName")?.Value
                ?? string.Empty;
            if (!string.IsNullOrWhiteSpace(enumCreation) && !IsSupportedCrossPlatformForEachEnumerator(enumCreation))
            {
                addFinding(
                    "PORT006",
                    SsisPortabilityTier.WindowsRequired,
                    "controlFlow",
                    "controlFlow",
                    exe.ObjectName,
                    $"Windows-only ForEach enumerator ({NormalizeShortType(enumCreation)})",
                    $"ForEach Loop container '{exe.ObjectName}' uses Windows-only enumerator '{NormalizeShortType(enumCreation)}'.",
                    nodeId,
                    null,
                    NormalizeShortType(enumCreation),
                    new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: nodeId));
            }
            return;
        }

        // Script Task
        if (IsScriptTask(shortKind))
        {
            ClassifyScriptNode(
                displayName: exe.ObjectName,
                nodeId: nodeId,
                dataFlowTaskId: null,
                surface: "controlFlow",
                scriptEntry: FindScriptEntry(scriptByTargetId, exe.DtsId, exe.RefId),
                rawObjectData: exe.RawObjectData,
                pipelineComponent: null,
                ctx: ctx,
                addFinding: addFinding);
            return;
        }

        // Data Flow Task
        if (exe.DataFlow is not null || shortKind.Equals("Microsoft.Pipeline", StringComparison.OrdinalIgnoreCase)
            || shortKind.StartsWith("SSIS.Pipeline", StringComparison.OrdinalIgnoreCase))
        {
            if (exe.DataFlow is not null)
            {
                ClassifyDataFlow(exe, nodeId, connTiers, retainSameConnRefs, execConnRefs, scriptByTargetId, ctx, addFinding);
            }
            return;
        }

        // Known built-in managed Control Flow tasks
        if (NativeControlFlowKinds.Contains(shortKind))
        {
            var connRefs = ExtractTaskConnectionRefs(exe.RawObjectData);
            foreach (var connRef in connRefs)
            {
                var lookupKey = ExtractConnectionRefKey(connRef);
                if (connTiers.TryGetValue(connRef, out var cInfo) || connTiers.TryGetValue(lookupKey, out cInfo))
                {
                    RecordExecutableConnectionRef(nodeId, cInfo.Doc, execConnRefs);
                    RecordRetainSameConnection(cInfo.Doc, nodeId, retainSameConnRefs);
                    if (cInfo.Tier == SsisPortabilityTier.WindowsRequired)
                    {
                        addFinding(
                            cInfo.IsOleDb ? "PORT004" : "PORT005",
                            SsisPortabilityTier.WindowsRequired,
                            "controlFlow",
                            "controlFlow",
                            exe.ObjectName,
                            $"Uses Windows-only connection ({cInfo.Provider})",
                            $"Task '{exe.ObjectName}' references Windows-only connection '{cInfo.Doc.ObjectName}' ({cInfo.Provider}).",
                            nodeId,
                            null,
                            cInfo.Provider,
                            new SsisPortabilityRemediation("switchTarget", "Switch to Windows Host", NodeId: nodeId));
                    }
                    else if (cInfo.Tier == SsisPortabilityTier.TranslatedCrossPlatform)
                    {
                        addFinding(
                            "PORT003",
                            SsisPortabilityTier.TranslatedCrossPlatform,
                            "controlFlow",
                            "controlFlow",
                            exe.ObjectName,
                            $"{cInfo.Provider} → Microsoft.Data.SqlClient",
                            $"Execute SQL Task '{exe.ObjectName}' runs via Microsoft.Data.SqlClient on Local .NET.",
                            nodeId,
                            null,
                            cInfo.Provider,
                            null);
                    }
                }
            }
            return;
        }

        // Known Windows-only built-in Control Flow tasks
        if (WindowsOnlyControlFlowKinds.Contains(shortKind)
            || shortKind.Contains("MaintenancePlan", StringComparison.OrdinalIgnoreCase))
        {
            addFinding(
                "PORT006",
                SsisPortabilityTier.WindowsRequired,
                "controlFlow",
                "controlFlow",
                exe.ObjectName,
                $"Windows-only SSIS task ({shortKind})",
                $"Task '{exe.ObjectName}' ({shortKind}) depends on native Windows SSIS/COM APIs.",
                nodeId,
                null,
                shortKind,
                new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: nodeId));
            return;
        }

        // Custom / 3rd-party Control Flow extension
        ClassifyCustomExtension(
            displayName: exe.ObjectName,
            surface: "controlFlow",
            nodeId: nodeId,
            dataFlowTaskId: null,
            rawTypeName: exe.CreationName,
            shortKind: shortKind,
            ctx: ctx,
            addFinding: addFinding);
    }

    private static void ClassifyCustomExtension(
        string displayName,
        string surface,
        string nodeId,
        string? dataFlowTaskId,
        string rawTypeName,
        string shortKind,
        SsisPortabilityContext ctx,
        Action<string, SsisPortabilityTier, string, string, string, string, string, string?, string?, string?, SsisPortabilityRemediation?> addFinding)
    {
        // 1. Check installed cross-platform .varia-ssis-pkg.zip plugin bundles matching CreationNames.
        if (ctx.InstalledPlugins is { Count: > 0 })
        {
            var matchedPlugin = FindMatchingInstalledPlugin(ctx.InstalledPlugins, rawTypeName, shortKind);
            if (matchedPlugin is not null)
            {
                var pluginLabel = $"{matchedPlugin.Manifest.Id}@{matchedPlugin.Manifest.Version}";

                if (!string.Equals(matchedPlugin.IntegrityStatus, "verified", StringComparison.Ordinal)
                    || string.Equals(matchedPlugin.PinStatus, "tampered", StringComparison.Ordinal)
                    || string.Equals(matchedPlugin.SignatureStatus, "invalid", StringComparison.Ordinal))
                {
                    addFinding(
                        "PORT009",
                        SsisPortabilityTier.MissingDependency,
                        "customExtension",
                        surface,
                        displayName,
                        $"Plugin verification failed ({pluginLabel})",
                        matchedPlugin.VerificationError
                            ?? $"Installed plugin '{pluginLabel}' failed SHA-256 digest, lockfile pin, or signature verification.",
                        nodeId,
                        dataFlowTaskId,
                        shortKind,
                        new SsisPortabilityRemediation("openPlugins", "Inspect in SSIS Plugin Manager…", NodeId: nodeId));
                    return;
                }

                if (!matchedPlugin.IsSupportedOnCurrentOs)
                {
                    addFinding(
                        "PORT009",
                        SsisPortabilityTier.WindowsRequired,
                        "customExtension",
                        surface,
                        displayName,
                        $"Plugin '{pluginLabel}' does not support this OS",
                        $"Installed plugin '{pluginLabel}' only declares support for [{string.Join(", ", matchedPlugin.Manifest.SupportedOs)}].",
                        nodeId,
                        dataFlowTaskId,
                        shortKind,
                        new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: nodeId));
                    return;
                }

                if (!matchedPlugin.IlScan.IsCrossPlatformCompatible)
                {
                    var firstReason = matchedPlugin.IlScan.Findings.FirstOrDefault(f => f.Severity == "blocker")?.Message
                        ?? "Failed static IL cross-platform scan.";
                    addFinding(
                        "PORT009",
                        SsisPortabilityTier.WindowsRequired,
                        "customExtension",
                        surface,
                        displayName,
                        $"Plugin '{pluginLabel}' requires Windows",
                        $"Installed plugin '{pluginLabel}' failed static PEReader IL scan: {firstReason}",
                        nodeId,
                        dataFlowTaskId,
                        shortKind,
                        new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: nodeId));
                    return;
                }

                addFinding(
                    "PORT009",
                    SsisPortabilityTier.TranslatedCrossPlatform,
                    "customExtension",
                    surface,
                    displayName,
                    $"Custom extension provided by plugin {pluginLabel}",
                    $"Extension '{displayName}' is backed by verified cross-platform plugin '{pluginLabel}' (DtsFacade ALC, pin={matchedPlugin.PinStatus}).",
                    nodeId,
                    dataFlowTaskId,
                    shortKind,
                    null);

                if (matchedPlugin.IlScan.HasDynamicReflectionWarnings)
                {
                    var dynSym = matchedPlugin.IlScan.Findings.FirstOrDefault(f => f.Kind == "dynamicReflection")?.Symbol ?? "dynamic reflection";
                    addFinding(
                        "PORT009",
                        SsisPortabilityTier.TranslatedCrossPlatform,
                        "dynamicReflection",
                        surface,
                        displayName,
                        $"Dynamic reflection warning ({pluginLabel})",
                        $"Plugin '{pluginLabel}' invokes '{dynSym}'; verify cross-platform behavior on target.",
                        nodeId,
                        dataFlowTaskId,
                        shortKind,
                        null);
                }

                if (matchedPlugin.Manifest.ExternalTools is { Count: > 0 })
                {
                    foreach (var tool in matchedPlugin.Manifest.ExternalTools)
                    {
                        ExternalToolProbeResult? probe = null;
                        if (ctx.ProbedExternalTools is not null)
                        {
                            ctx.ProbedExternalTools.TryGetValue(tool.Name, out probe);
                        }
                        probe ??= matchedPlugin.ExternalToolProbes?.FirstOrDefault(p =>
                            string.Equals(p.Name, tool.Name, StringComparison.OrdinalIgnoreCase));

                        if (probe is not null && !probe.Available && !string.Equals(probe.Status, "blockedUntrusted", StringComparison.Ordinal))
                        {
                            addFinding(
                                "PORT014",
                                SsisPortabilityTier.MissingDependency,
                                "externalTool",
                                surface,
                                displayName,
                                $"Missing external tool '{tool.Name}' ({tool.Command})",
                                probe.Error ?? $"Plugin '{pluginLabel}' requires external tool '{tool.Name}' ({tool.Command}).",
                                nodeId,
                                dataFlowTaskId,
                                tool.Name,
                                new SsisPortabilityRemediation("openPlugins", "Inspect plugin external tools…", NodeId: nodeId));
                        }
                        else
                        {
                            addFinding(
                                "PORT014",
                                SsisPortabilityTier.NativeCrossPlatform,
                                "externalTool",
                                surface,
                                displayName,
                                $"Requires external tool '{tool.Name}'",
                                probe is { Available: true }
                                    ? $"External tool '{tool.Name}' ({tool.Command}) verified{(probe.DetectedVersion is not null ? $" v{probe.DetectedVersion}" : string.Empty)}."
                                    : $"Plugin '{pluginLabel}' declares external tool '{tool.Name}' ({tool.Command}), verified against target host capabilities.",
                                nodeId,
                                dataFlowTaskId,
                                tool.Name,
                                null);
                        }
                    }
                }
                return;
            }
        }

        // 2. Check ad-hoc raw assembly bytes supplied by caller.
        if (ctx.CustomAssemblyBytes is not null
            && (ctx.CustomAssemblyBytes.TryGetValue(rawTypeName, out var asmBytes)
                || ctx.CustomAssemblyBytes.TryGetValue(shortKind, out asmBytes)))
        {
            var scan = IlPortabilityScanner.ScanBytes(asmBytes, shortKind);
            if (scan.IsCrossPlatformCompatible)
            {
                addFinding(
                    "PORT009",
                    SsisPortabilityTier.TranslatedCrossPlatform,
                    "customExtension",
                    surface,
                    displayName,
                    $"Custom extension verified pure-IL ({scan.AssemblyName})",
                    $"Custom extension '{displayName}' passed static PEReader IL scan for Varia.Ssis.Engine.DtsFacade.",
                    nodeId,
                    dataFlowTaskId,
                    shortKind,
                    null);
                if (scan.HasDynamicReflectionWarnings)
                {
                    var dynSym = scan.Findings.FirstOrDefault(f => f.Kind == "dynamicReflection")?.Symbol ?? "dynamic reflection";
                    addFinding(
                        "PORT009",
                        SsisPortabilityTier.TranslatedCrossPlatform,
                        "dynamicReflection",
                        surface,
                        displayName,
                        $"Dynamic reflection warning ({scan.AssemblyName})",
                        $"Custom extension '{displayName}' invokes '{dynSym}'; verify cross-platform behavior on target.",
                        nodeId,
                        dataFlowTaskId,
                        shortKind,
                        null);
                }
                return;
            }

            var firstReason = scan.Findings.FirstOrDefault(f => f.Severity == "blocker")?.Message
                ?? "Failed static IL cross-platform scan.";
            addFinding(
                "PORT009",
                SsisPortabilityTier.WindowsRequired,
                "customExtension",
                surface,
                displayName,
                $"Custom extension requires Windows ({scan.AssemblyName})",
                $"Custom extension '{displayName}' failed static IL portability scan: {firstReason}",
                nodeId,
                dataFlowTaskId,
                shortKind,
                new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: nodeId));
            return;
        }

        addFinding(
            "PORT009",
            SsisPortabilityTier.WindowsRequired,
            "customExtension",
            surface,
            displayName,
            $"Custom SSIS extension ({shortKind})",
            $"Extension '{displayName}' uses custom type '{shortKind}'. Pair a Windows host or install a cross-platform .varia-ssis-pkg.zip bundle.",
            nodeId,
            dataFlowTaskId,
            shortKind,
            new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: nodeId));
    }

    private static InstalledPluginInfo? FindMatchingInstalledPlugin(
        IReadOnlyList<InstalledPluginInfo> plugins,
        string rawTypeName,
        string shortKind)
    {
        var rawTrimmed = rawTypeName?.Trim() ?? string.Empty;
        InstalledPluginInfo? fallback = null;
        foreach (var plugin in plugins)
        {
            var matches = false;
            foreach (var declared in plugin.Manifest.CreationNames)
            {
                if (declared.Equals(rawTrimmed, StringComparison.OrdinalIgnoreCase)
                    || NormalizeShortType(declared).Equals(shortKind, StringComparison.OrdinalIgnoreCase))
                {
                    matches = true;
                    break;
                }
            }
            if (!matches) continue;
            if (plugin.IsVerifiedForExecution) return plugin;
            fallback ??= plugin;
        }
        return fallback;
    }

    private static void ClassifyDataFlow(
        DtsxExecutable dataFlowTask,
        string taskNodeId,
        Dictionary<string, (SsisPortabilityTier Tier, string Provider, bool IsOleDb, ConnectionManagerDocument Doc)> connTiers,
        Dictionary<string, HashSet<string>> retainSameConnRefs,
        Dictionary<string, HashSet<string>> execConnRefs,
        Dictionary<string, SsisPackageScriptEntry> scriptByTargetId,
        SsisPortabilityContext ctx,
        Action<string, SsisPortabilityTier, string, string, string, string, string, string?, string?, string?, SsisPortabilityRemediation?> addFinding)
    {
        var pipeline = dataFlowTask.DataFlow!;
        foreach (var comp in pipeline.Components)
        {
            var classId = NormalizeShortType(comp.ComponentClassId);

            // Classify the component itself, then ALWAYS walk comp.Connections below for RetainSameConnection & connection tier propagation.
            if (ScriptComponentCodec.IsScriptComponent(comp)
                || classId.Equals("Microsoft.ScriptComponent", StringComparison.OrdinalIgnoreCase)
                || classId.Equals("Microsoft.ScriptComponentHost", StringComparison.OrdinalIgnoreCase)
                || classId.Equals("Microsoft.SqlServer.Dts.Pipeline.ScriptComponentHost", StringComparison.OrdinalIgnoreCase))
            {
                ClassifyScriptNode(
                    displayName: comp.Name,
                    nodeId: taskNodeId,
                    dataFlowTaskId: taskNodeId,
                    surface: "dataFlow",
                    scriptEntry: FindScriptEntry(scriptByTargetId, comp.RefId, comp.Id),
                    rawObjectData: null,
                    pipelineComponent: comp,
                    ctx: ctx,
                    addFinding: addFinding);
            }
            else if (classId.Equals("Microsoft.ManagedComponentHost", StringComparison.OrdinalIgnoreCase))
            {
                var userCompType = comp.Properties.FirstOrDefault(p =>
                    p.Name.Equals("UserComponentTypeName", StringComparison.OrdinalIgnoreCase))?.Value ?? string.Empty;
                var shortUserType = NormalizeShortType(userCompType);

                if (WindowsOnlyDataFlowComponents.Contains(shortUserType))
                {
                    addFinding(
                        "PORT011",
                        SsisPortabilityTier.WindowsRequired,
                        "dataFlow",
                        "dataFlow",
                        comp.Name,
                        $"Windows-only Data Flow component ({shortUserType})",
                        $"Component '{comp.Name}' ({shortUserType}) in Data Flow '{dataFlowTask.ObjectName}' requires native Windows SSIS.",
                        taskNodeId,
                        taskNodeId,
                        shortUserType,
                        new SsisPortabilityRemediation("runHybrid", "Run Hybrid Split or Windows Host", NodeId: taskNodeId));
                }
                else if (!NativeManagedDataFlowComponents.Contains(shortUserType))
                {
                    var label = string.IsNullOrWhiteSpace(shortUserType) ? "Microsoft.ManagedComponentHost" : shortUserType;
                    ClassifyCustomExtension(
                        displayName: comp.Name,
                        surface: "dataFlow",
                        nodeId: taskNodeId,
                        dataFlowTaskId: taskNodeId,
                        rawTypeName: string.IsNullOrWhiteSpace(userCompType) ? comp.ComponentClassId : userCompType,
                        shortKind: label,
                        ctx: ctx,
                        addFinding: addFinding);
                }
            }
            else if (WindowsOnlyDataFlowComponents.Contains(classId))
            {
                addFinding(
                    "PORT011",
                    SsisPortabilityTier.WindowsRequired,
                    "dataFlow",
                    "dataFlow",
                    comp.Name,
                    $"Windows-only Data Flow component ({classId})",
                    $"Component '{comp.Name}' ({classId}) in Data Flow '{dataFlowTask.ObjectName}' requires native Windows SSIS COM.",
                    taskNodeId,
                    taskNodeId,
                    classId,
                    new SsisPortabilityRemediation("runHybrid", "Run Hybrid Split or Windows Host", NodeId: taskNodeId));
            }
            else if (!NativeDataFlowComponents.Contains(classId))
            {
                ClassifyCustomExtension(
                    displayName: comp.Name,
                    surface: "dataFlow",
                    nodeId: taskNodeId,
                    dataFlowTaskId: taskNodeId,
                    rawTypeName: comp.ComponentClassId,
                    shortKind: classId,
                    ctx: ctx,
                    addFinding: addFinding);
            }

            // Propagate connection tier & RetainSameConnection for EVERY component in the Data Flow.
            foreach (var c in comp.Connections)
            {
                var key = !string.IsNullOrWhiteSpace(c.ConnectionManagerId)
                    ? c.ConnectionManagerId
                    : c.ConnectionManagerRefId;
                if (string.IsNullOrWhiteSpace(key)) continue;

                // Handle "Package.ConnectionManagers[Name]" refIds as well as raw GUIDs/names.
                var lookupKey = ExtractConnectionRefKey(key);
                if (connTiers.TryGetValue(key, out var cInfo) || connTiers.TryGetValue(lookupKey, out cInfo))
                {
                    RecordExecutableConnectionRef(taskNodeId, cInfo.Doc, execConnRefs);
                    RecordRetainSameConnection(cInfo.Doc, taskNodeId, retainSameConnRefs);
                    if (cInfo.Tier == SsisPortabilityTier.WindowsRequired)
                    {
                        addFinding(
                            cInfo.IsOleDb ? "PORT004" : "PORT005",
                            SsisPortabilityTier.WindowsRequired,
                            "dataFlow",
                            "dataFlow",
                            comp.Name,
                            $"Uses Windows-only connection ({cInfo.Provider})",
                            $"Component '{comp.Name}' in '{dataFlowTask.ObjectName}' uses Windows-only connection '{cInfo.Doc.ObjectName}' ({cInfo.Provider}).",
                            taskNodeId,
                            taskNodeId,
                            cInfo.Provider,
                            new SsisPortabilityRemediation("runHybrid", "Run Hybrid Split or Windows Host", NodeId: taskNodeId));
                    }
                    else if (cInfo.Tier == SsisPortabilityTier.TranslatedCrossPlatform)
                    {
                        addFinding(
                            "PORT003",
                            SsisPortabilityTier.TranslatedCrossPlatform,
                            "dataFlow",
                            "dataFlow",
                            comp.Name,
                            $"{cInfo.Provider} → Microsoft.Data.SqlClient",
                            $"Component '{comp.Name}' in '{dataFlowTask.ObjectName}' maps {cInfo.Provider} to SqlClient / SqlBulkCopy on Local .NET.",
                            taskNodeId,
                            taskNodeId,
                            cInfo.Provider,
                            null);
                    }
                }
            }
        }
    }

    private static void ClassifyScriptNode(
        string displayName,
        string nodeId,
        string? dataFlowTaskId,
        string surface,
        SsisPackageScriptEntry? scriptEntry,
        XElement? rawObjectData,
        DtsxPipelineComponent? pipelineComponent,
        SsisPortabilityContext ctx,
        Action<string, SsisPortabilityTier, string, string, string, string, string, string?, string?, string?, SsisPortabilityRemediation?> addFinding)
    {
        if (scriptEntry?.Manifest is not null
            && scriptEntry.Manifest.Tier.Equals("tierB", StringComparison.OrdinalIgnoreCase))
        {
            return; // Tier B (.NET) runs natively cross-platform!
        }

        // Inspect embedded ScriptTask or ScriptComponent binary/source items if available.
        var hasWindowsApi = false;
        string? windowsDetail = null;
        var scriptLanguage = scriptEntry?.Manifest?.Language ?? scriptEntry?.Language ?? "CSharp";

        static bool TryMatchWindowsSource(string relativePath, string content, out string detail)
        {
            var isVb = relativePath.EndsWith(".vb", StringComparison.OrdinalIgnoreCase);
            var match = (isVb ? TierAWindowsSourceIgnoreCasePattern() : TierAWindowsSourcePattern()).Match(content);
            if (match.Success)
            {
                detail = $"Source file '{relativePath}' references Windows-only API '{match.Value}'.";
                return true;
            }
            if (isVb)
            {
                var vbMatch = VbDeclarePInvokePattern().Match(content);
                if (vbMatch.Success)
                {
                    detail = $"Visual Basic source file '{relativePath}' uses native P/Invoke 'Declare ... Lib'.";
                    return true;
                }
            }
            detail = string.Empty;
            return false;
        }

        if (rawObjectData is not null)
        {
            try
            {
                var scriptProj = ScriptTaskProjectCodec.ReadElement(rawObjectData);
                if (!string.IsNullOrWhiteSpace(scriptProj.Language))
                {
                    scriptLanguage = scriptProj.Language;
                }
                foreach (var bin in scriptProj.BinaryItems)
                {
                    if (LooksLikePeBinary(bin.Name, bin.Bytes))
                    {
                        var scan = IlPortabilityScanner.ScanBytes(bin.Bytes, bin.Name);
                        if (!scan.IsCrossPlatformCompatible)
                        {
                            hasWindowsApi = true;
                            windowsDetail = scan.Findings.FirstOrDefault(f => f.Severity == "blocker")?.Message
                                ?? "Compiled script binary references Windows-only APIs.";
                            break;
                        }
                    }
                }

                if (!hasWindowsApi)
                {
                    foreach (var src in scriptProj.ProjectItems)
                    {
                        if (TryMatchWindowsSource(src.RelativePath, src.Content, out var detail))
                        {
                            hasWindowsApi = true;
                            windowsDetail = detail;
                            break;
                        }
                    }
                }
            }
            catch (SsisCoreException)
            {
                // Ignore malformed embedded VSTA payloads during offline portability scan.
            }
        }
        else if (pipelineComponent is not null)
        {
            if (scriptEntry?.Manifest is null && !string.IsNullOrWhiteSpace(
                DataFlow.DataFlowComponentCatalog.GetPropertyValue(pipelineComponent, "TierBAssemblyPath"))) return;
            try
            {
                var compProj = ScriptComponentCodec.Read(pipelineComponent);
                if (scriptEntry?.Manifest is null)
                {
                    var worker = compProj.BinaryItems.FirstOrDefault(item =>
                        item.Name.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)
                        && !Path.GetFileName(item.Name.Replace('\\', '/')).Equals("Varia.Ssis.ScriptSdk.dll", StringComparison.OrdinalIgnoreCase));
                    if (worker is not null && IlPortabilityScanner.ReferencesTierBComponent(worker.Bytes)) return;
                }
                if (!string.IsNullOrWhiteSpace(compProj.Language))
                {
                    scriptLanguage = compProj.Language;
                }
                foreach (var bin in compProj.BinaryItems)
                {
                    if (LooksLikePeBinary(bin.Name, bin.Bytes))
                    {
                        var scan = IlPortabilityScanner.ScanBytes(bin.Bytes, bin.Name);
                        if (!scan.IsCrossPlatformCompatible)
                        {
                            hasWindowsApi = true;
                            windowsDetail = scan.Findings.FirstOrDefault(f => f.Severity == "blocker")?.Message
                                ?? "Compiled script component binary references Windows-only APIs.";
                            break;
                        }
                    }
                }

                if (!hasWindowsApi)
                {
                    foreach (var src in compProj.SourceItems)
                    {
                        if (TryMatchWindowsSource(src.RelativePath, src.Content, out var detail))
                        {
                            hasWindowsApi = true;
                            windowsDetail = detail;
                            break;
                        }
                    }
                }
            }
            catch (SsisCoreException)
            {
                // Ignore malformed embedded VSTA ScriptComponent payloads during offline portability scan.
            }
        }

        // Also scan externalized Tier A C# / VB source files safely via ExternalizedScriptStore (symlink-safe & bounded).
        if (!hasWindowsApi && scriptEntry is { Externalized: true } && !string.IsNullOrWhiteSpace(ctx.SolutionRoot))
        {
            try
            {
                var (extManifest, sources) = ExternalizedScriptStore.ReadExternalFolder(ctx.SolutionRoot, scriptEntry.SourcePath);
                if (!string.IsNullOrWhiteSpace(extManifest.Language))
                {
                    scriptLanguage = extManifest.Language;
                }
                foreach (var src in sources)
                {
                    if (!src.RelativePath.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)
                        && !src.RelativePath.EndsWith(".vb", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    if (TryMatchWindowsSource(src.RelativePath, src.Content, out var detail))
                    {
                        hasWindowsApi = true;
                        windowsDetail = detail;
                        break;
                    }
                }
            }
            catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
            {
                // Safe offline fallback (including symlink rejection in Restricted Mode).
            }
        }

        if (hasWindowsApi)
        {
            addFinding(
                "PORT007",
                SsisPortabilityTier.WindowsRequired,
                "script",
                surface,
                displayName,
                "Tier A script uses Windows-only APIs",
                $"Script '{displayName}' (net472) requires Windows: {windowsDetail}",
                nodeId,
                dataFlowTaskId,
                "TierA-Windows",
                new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: nodeId));
            return;
        }

        var isCSharp = string.Equals(scriptLanguage, "CSharp", StringComparison.OrdinalIgnoreCase);
        if (pipelineComponent is not null)
        {
            // The .NET facade can execute a Tier A Script Task, but Data Flow operators
            // invoke the Script SDK's Tier B component interface directly.
            addFinding("PORT007", SsisPortabilityTier.WindowsRequired, "script", surface, displayName,
                "Tier A Script Component requires Windows SSIS",
                $"Local .NET cannot run Tier A Script Component '{displayName}'. Use a Windows SSIS host or build a Tier B Script Component.",
                nodeId, dataFlowTaskId, "TierA-Component",
                isCSharp && scriptEntry?.Externalized == true
                    ? new SsisPortabilityRemediation("migrateTierB", "Migrate to Tier B (.NET)…", NodeId: nodeId, ScriptSourcePath: scriptEntry.SourcePath)
                    : new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: nodeId));
            return;
        }
        addFinding(
            "PORT008",
            SsisPortabilityTier.TranslatedCrossPlatform,
            "script",
            surface,
            displayName,
            isCSharp
                ? "Tier A (net472) script — eligible for Tier B (.NET) migration"
                : $"Tier A ({scriptLanguage}) script — runs via DtsFacade ALC",
            isCSharp
                ? $"Script '{displayName}' contains no Windows-only APIs. Runs via DtsFacade ALC or upgrades to native Tier B (.NET) with 1-click migration."
                : $"Visual Basic script '{displayName}' contains no detected Windows-only APIs. Runs via DtsFacade ALC or on a Windows host (1-click Tier B migration supports C# only).",
            nodeId,
            dataFlowTaskId,
            isCSharp ? "TierA-PureIL" : "TierA-VB",
            isCSharp
                ? new SsisPortabilityRemediation(
                    Kind: "migrateTierB",
                    Label: "Migrate to Tier B (.NET)…",
                    NodeId: nodeId,
                    ScriptSourcePath: scriptEntry?.SourcePath)
                : new SsisPortabilityRemediation("switchTarget", "Run on Windows Host", NodeId: nodeId));
    }

    private static bool HasRequiredTransaction(Dictionary<XName, string> attrs) =>
        string.Equals(ReadTransactionOption(attrs), "Required", StringComparison.OrdinalIgnoreCase);

    private static string? ReadTransactionOption(Dictionary<XName, string> attrs)
    {
        foreach (var (k, v) in attrs)
        {
            if (!k.LocalName.Equals("TransactionOption", StringComparison.OrdinalIgnoreCase)) continue;
            var trimmed = v?.Trim() ?? string.Empty;
            if (trimmed.Equals("Required", StringComparison.OrdinalIgnoreCase) || trimmed == "2") return "Required";
            if (trimmed.Equals("Supported", StringComparison.OrdinalIgnoreCase) || trimmed == "1") return "Supported";
            if (trimmed.Equals("NotSupported", StringComparison.OrdinalIgnoreCase) || trimmed == "0") return "NotSupported";
        }
        return null;
    }

    private static bool IsSupportedCrossPlatformForEachEnumerator(string creationName) =>
        creationName.Contains("ForEachFileEnumerator", StringComparison.OrdinalIgnoreCase)
        || creationName.Contains("Foreach File", StringComparison.OrdinalIgnoreCase)
        || creationName.Contains("ForEachItemEnumerator", StringComparison.OrdinalIgnoreCase)
        || creationName.Contains("Foreach Item", StringComparison.OrdinalIgnoreCase)
        || creationName.Contains("ForEachFromVarEnumerator", StringComparison.OrdinalIgnoreCase)
        || creationName.Contains("From Variable", StringComparison.OrdinalIgnoreCase)
        || creationName.Contains("ForEachADOEnumerator", StringComparison.OrdinalIgnoreCase)
        || creationName.Contains("ADO", StringComparison.OrdinalIgnoreCase);

    private static HashSet<string> CollectObjectVariableNames(
        DtsxPackage package,
        List<(DtsxExecutable Exe, string NodeId, bool IsContainer, string? TransactionalParentName, string? TransactionalParentOption)> walked)
    {
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void Scan(IEnumerable<DtsxVariable> vars)
        {
            foreach (var v in vars)
            {
                if (v.DataType == 13 && !string.IsNullOrWhiteSpace(v.ObjectName))
                {
                    names.Add(v.ObjectName.Trim());
                }
            }
        }
        Scan(package.Variables);
        foreach (var (exe, _, _, _, _) in walked)
        {
            Scan(exe.Variables);
        }
        return names;
    }

    private static IReadOnlyList<string> FindReferencedObjectVariables(DtsxExecutable exe, HashSet<string> objectVarNames)
    {
        var matched = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void ScanText(string? text)
        {
            if (string.IsNullOrWhiteSpace(text)) return;
            foreach (var name in objectVarNames)
            {
                if (text.Contains($"User::{name}", StringComparison.OrdinalIgnoreCase)
                    || text.Contains($"@{name}", StringComparison.OrdinalIgnoreCase)
                    || text.Equals(name, StringComparison.OrdinalIgnoreCase))
                {
                    matched.Add(name);
                }
            }
        }

        if (exe.RawObjectData is not null)
        {
            ScanText(exe.RawObjectData.ToString(SaveOptions.DisableFormatting));
            foreach (var attr in exe.RawObjectData.DescendantsAndSelf().SelectMany(e => e.Attributes()))
            {
                if (attr.Name.LocalName.Contains("Variable", StringComparison.OrdinalIgnoreCase)
                    || attr.Name.LocalName.Equals("DtsVariableName", StringComparison.OrdinalIgnoreCase))
                {
                    foreach (var part in attr.Value.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                    {
                        var bare = part.StartsWith("User::", StringComparison.OrdinalIgnoreCase) ? part[6..] : part;
                        if (objectVarNames.Contains(bare)) matched.Add(bare);
                    }
                }
            }
        }

        foreach (var el in exe.UnknownElements)
        {
            ScanText(el.ToString(SaveOptions.DisableFormatting));
            foreach (var attr in el.DescendantsAndSelf().SelectMany(e => e.Attributes()))
            {
                if (attr.Name.LocalName.Equals("VarName", StringComparison.OrdinalIgnoreCase)
                    || attr.Name.LocalName.Contains("Variable", StringComparison.OrdinalIgnoreCase))
                {
                    var bare = attr.Value.Trim();
                    if (bare.StartsWith("User::", StringComparison.OrdinalIgnoreCase)) bare = bare[6..];
                    if (objectVarNames.Contains(bare)) matched.Add(bare);
                }
            }
        }

        foreach (var pe in exe.PropertyExpressions)
        {
            ScanText(pe.Expression);
        }

        if (exe.DataFlow is not null)
        {
            foreach (var comp in exe.DataFlow.Components)
            {
                foreach (var prop in comp.Properties)
                {
                    if (prop.Name.Contains("Variable", StringComparison.OrdinalIgnoreCase))
                    {
                        foreach (var part in (prop.Value ?? string.Empty).Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                        {
                            var bare = part.StartsWith("User::", StringComparison.OrdinalIgnoreCase) ? part[6..] : part;
                            if (objectVarNames.Contains(bare)) matched.Add(bare);
                        }
                    }
                    else
                    {
                        ScanText(prop.Value);
                    }
                }
            }
        }

        return [.. matched];
    }

    private static List<(string Path, string ConnKind, string ConnName)> CollectUnmappedLocalPathsForExecutable(
        DtsxExecutable exe,
        string nodeId,
        Dictionary<string, HashSet<string>> execConnRefs,
        Dictionary<string, (SsisPortabilityTier Tier, string Provider, bool IsOleDb, ConnectionManagerDocument Doc)> connTiers,
        IReadOnlyList<string>? sharedFileRoots)
    {
        var results = new List<(string Path, string ConnKind, string ConnName)>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void TryAddPath(string? rawPath, string connKind, string connName)
        {
            if (string.IsNullOrWhiteSpace(rawPath)) return;
            var trimmed = rawPath.Trim().Trim('"', '\'');
            if (trimmed.Length == 0) return;
            // UNC shares (\\server\share) are considered shared network paths, not unmapped local disk paths.
            if (trimmed.StartsWith(@"\\", StringComparison.Ordinal)) return;
            if (!LocalWindowsDrivePathRegex().IsMatch(trimmed) && !LocalPosixPathRegex().IsMatch(trimmed)) return;
            if (IsPathWithinSharedRoots(trimmed, sharedFileRoots)) return;
            if (seen.Add(trimmed))
            {
                results.Add((trimmed, connKind, connName));
            }
        }

        if (execConnRefs.TryGetValue(nodeId, out var connIds))
        {
            foreach (var cid in connIds)
            {
                if (!connTiers.TryGetValue(cid, out var cInfo)) continue;
                var doc = cInfo.Doc;
                if (doc.PropertyExpressions.Any(pe => pe.Name.Equals("ConnectionString", StringComparison.OrdinalIgnoreCase)))
                    continue;
                var creation = NormalizeShortType(doc.CreationName);
                var cs = doc.ConnectionString ?? string.Empty;
                if (creation.Equals("FILE", StringComparison.OrdinalIgnoreCase)
                    || creation.Equals("FLATFILE", StringComparison.OrdinalIgnoreCase))
                {
                    TryAddPath(cs, creation, doc.ObjectName);
                }
                else if (creation.Equals("MULTIFILE", StringComparison.OrdinalIgnoreCase)
                    || creation.Equals("MULTIFLATFILE", StringComparison.OrdinalIgnoreCase))
                {
                    foreach (var seg in cs.Split('|', StringSplitOptions.RemoveEmptyEntries))
                        TryAddPath(seg, creation, doc.ObjectName);
                }
                else
                {
                    var dsMatch = DataSourceRegex().Match(cs);
                    if (dsMatch.Success)
                    {
                        var ds = dsMatch.Groups[1].Success ? dsMatch.Groups[1].Value
                            : dsMatch.Groups[2].Success ? dsMatch.Groups[2].Value
                            : dsMatch.Groups[3].Value;
                        TryAddPath(ds, creation, doc.ObjectName);
                    }
                }
            }
        }

        // Also scan FileSystemTask source/destination literal path attributes when not parameterized.
        if (exe.RawObjectData is not null)
        {
            foreach (var el in exe.RawObjectData.Descendants())
            {
                if (el.Name.LocalName.Equals("FileSystemData", StringComparison.OrdinalIgnoreCase))
                {
                    var src = el.Attribute("TaskSourcePath")?.Value;
                    var dst = el.Attribute("TaskDestinationPath")?.Value;
                    var isSrcVar = string.Equals(el.Attribute("TaskIsSourceVariable")?.Value, "True", StringComparison.OrdinalIgnoreCase);
                    var isDstVar = string.Equals(el.Attribute("TaskIsDestinationVariable")?.Value, "True", StringComparison.OrdinalIgnoreCase);
                    if (!isSrcVar) TryAddPath(src, "FileSystemTask", exe.ObjectName);
                    if (!isDstVar) TryAddPath(dst, "FileSystemTask", exe.ObjectName);
                }
            }
        }

        return results;
    }

    private static bool IsPathWithinSharedRoots(string path, IReadOnlyList<string>? sharedFileRoots)
    {
        if (sharedFileRoots is null || sharedFileRoots.Count == 0) return false;
        if (!TryNormalizeSafePath(path, out var normPath)) return false;
        foreach (var root in sharedFileRoots)
        {
            if (string.IsNullOrWhiteSpace(root)) continue;
            if (!TryNormalizeSafePath(root, out var normRoot)) continue;
            if (normPath.Equals(normRoot, StringComparison.OrdinalIgnoreCase)
                || normPath.StartsWith(normRoot + "/", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static bool TryNormalizeSafePath(string raw, out string normalized)
    {
        normalized = string.Empty;
        var trimmed = raw.Trim();
        if (trimmed.Length == 0) return false;
        var unified = trimmed.Replace('\\', '/');
        var segments = unified.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Length == 0) return false;
        foreach (var seg in segments)
        {
            // H5: Fail closed on any relative traversal segment ('.' or '..') so C:\Shared\..\Windows\System32 cannot bypass SharedFileRoots.
            if (seg == "." || seg == "..") return false;
        }
        var leadingSlash = unified.StartsWith("/", StringComparison.Ordinal);
        normalized = (leadingSlash ? "/" : string.Empty) + string.Join("/", segments);
        return true;
    }

    private static void RecordExecutableConnectionRef(
        string nodeId,
        ConnectionManagerDocument doc,
        Dictionary<string, HashSet<string>> execConnRefs)
    {
        var key = !string.IsNullOrWhiteSpace(doc.DtsId) ? doc.DtsId : doc.ObjectName;
        if (string.IsNullOrWhiteSpace(key)) return;
        if (!execConnRefs.TryGetValue(nodeId, out var set))
        {
            set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            execConnRefs[nodeId] = set;
        }
        set.Add(key);
    }

    private static IReadOnlyList<string> ExtractTaskConnectionRefs(XElement? rawObjectData)
    {
        if (rawObjectData is null) return [];
        var refs = new List<string>();
        foreach (var el in rawObjectData.Descendants())
        {
            if (el.Name.LocalName.Equals("SqlTaskData", StringComparison.OrdinalIgnoreCase))
            {
                foreach (var attr in el.Attributes())
                {
                    if (attr.Name.LocalName.Equals("Connection", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrWhiteSpace(attr.Value))
                    {
                        refs.Add(attr.Value);
                    }
                }
            }
            else if (el.Name.LocalName.Equals("FileSystemData", StringComparison.OrdinalIgnoreCase))
            {
                var src = el.Attribute("TaskSourcePath")?.Value;
                var dst = el.Attribute("TaskDestinationPath")?.Value;
                if (!string.IsNullOrWhiteSpace(src)) refs.Add(src);
                if (!string.IsNullOrWhiteSpace(dst)) refs.Add(dst);
            }
        }
        return refs;
    }

    private static string ExtractProvider(string connectionString)
    {
        if (string.IsNullOrWhiteSpace(connectionString)) return string.Empty;
        var m = ProviderRegex().Match(connectionString);
        if (!m.Success) return string.Empty;
        for (var i = 1; i <= 3; i++)
        {
            if (m.Groups[i].Success)
            {
                return m.Groups[i].Value.Trim();
            }
        }
        return string.Empty;
    }

    private static bool MatchesOleDbProvider(string installed, string required)
    {
        if (string.IsNullOrWhiteSpace(installed) || string.IsNullOrWhiteSpace(required))
        {
            return false;
        }
        var inst = installed.Trim();
        var req = required.Trim();
        if (inst.Equals(req, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        // Match version-qualified ProgIDs only when the suffix after the dot is a numeric version token
        // (e.g., "MSOLEDBSQL19.1" matches "MSOLEDBSQL19", while rejecting vague prefixes like "Microsoft" or "Microsoft.ACE").
        return (inst.StartsWith(req + ".", StringComparison.OrdinalIgnoreCase) && IsVersionSuffix(inst.AsSpan(req.Length + 1)))
            || (req.StartsWith(inst + ".", StringComparison.OrdinalIgnoreCase) && IsVersionSuffix(req.AsSpan(inst.Length + 1)));
    }

    private static bool IsVersionSuffix(ReadOnlySpan<char> suffix)
    {
        if (suffix.IsEmpty || !char.IsAsciiDigit(suffix[0]))
        {
            return false;
        }
        foreach (var ch in suffix)
        {
            if (!char.IsAsciiDigit(ch) && ch != '.')
            {
                return false;
            }
        }
        return true;
    }

    private static string NormalizeShortType(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
        var trimmed = raw.Trim();
        var comma = trimmed.IndexOf(',');
        return comma > 0 ? trimmed[..comma].Trim() : trimmed;
    }

    private static bool IsScriptTask(string shortKind) =>
        shortKind.Equals("Microsoft.ScriptTask", StringComparison.OrdinalIgnoreCase)
        || shortKind.Equals("Microsoft.SqlServer.Dts.Tasks.ScriptTask.ScriptTask", StringComparison.OrdinalIgnoreCase);

    private static string ExtractConnectionRefKey(string refValue)
    {
        var open = refValue.IndexOf('[');
        var close = refValue.LastIndexOf(']');
        if (open >= 0 && close > open + 1)
        {
            return refValue[(open + 1)..close];
        }
        return refValue;
    }

    private static SsisPackageScriptEntry? FindScriptEntry(
        Dictionary<string, SsisPackageScriptEntry> map,
        string? dtsId,
        string? refId)
    {
        if (!string.IsNullOrWhiteSpace(dtsId) && map.TryGetValue(dtsId, out var a)) return a;
        if (!string.IsNullOrWhiteSpace(refId) && map.TryGetValue(refId, out var b)) return b;
        return null;
    }

    private static void RecordRetainSameConnection(
        ConnectionManagerDocument doc,
        string executableNodeId,
        Dictionary<string, HashSet<string>> retainMap)
    {
        if (!doc.RetainSameConnection || string.IsNullOrWhiteSpace(executableNodeId)) return;
        if (!retainMap.TryGetValue(doc.ObjectName, out var set))
        {
            set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            retainMap[doc.ObjectName] = set;
        }
        set.Add(executableNodeId);
    }
}
