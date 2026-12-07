namespace Varia.Ssis.Engine;

/// <summary>
/// Exception thrown by <c>Varia.Ssis.Engine</c> with a machine-readable error code and safe diagnostic message
/// (never containing passwords, tokens, or raw connection strings).
/// </summary>
public sealed class SsisEngineException : Exception
{
    public string Code { get; }

    public SsisEngineException(string code, string message, Exception? innerException = null)
        : base(message, innerException)
    {
        Code = code;
    }
}

public static class SsisEngineErrorCodes
{
    public const string UnsupportedProtectionLevel = "SSIS_UNSUPPORTED_PROTECTION_LEVEL";
    public const string InvalidPackage = "SSIS_INVALID_PACKAGE";
    public const string UnsupportedProvider = "SSIS_UNSUPPORTED_PROVIDER";
    public const string ConnectionNotFound = "SSIS_CONNECTION_NOT_FOUND";
    public const string OdbcDriverMissing = "SSIS_ODBC_DRIVER_MISSING";
    public const string ExpressionError = "SSIS_EXPRESSION_ERROR";
    public const string TaskFailed = "SSIS_TASK_FAILED";
    public const string UnsupportedTask = "SSIS_UNSUPPORTED_TASK";
    public const string ScriptLoadError = "SSIS_SCRIPT_LOAD_ERROR";
    public const string RecursionDepthExceeded = "SSIS_RECURSION_DEPTH_EXCEEDED";
    public const string PathSecurityError = "SSIS_PATH_SECURITY_ERROR";
    public const string Cancelled = "SSIS_EXECUTION_CANCELLED";
    public const string DataFlowFailed = "SSIS_DATAFLOW_FAILED";
    public const string UnsupportedComponent = "SSIS_UNSUPPORTED_COMPONENT";
    public const string UnknownCodePage = "SSIS_UNKNOWN_CODEPAGE";
    public const string SpillQuotaExceeded = "SSIS_SPILL_QUOTA_EXCEEDED";
    public const string SpillCorrupted = "SSIS_SPILL_CORRUPTED";
    public const string UntrustedWorkspace = "SSIS_UNTRUSTED_WORKSPACE";
    public const string MemoryBudgetExceeded = "SSIS_MEMORY_BUDGET_EXCEEDED";
}
