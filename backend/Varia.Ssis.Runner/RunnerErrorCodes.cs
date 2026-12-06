using System.Security.Cryptography;

namespace Varia.Ssis.Runner;

public static class RunnerErrorCodes
{
    public const string InvalidRequest = "INVALID_REQUEST";
    public const string InvalidParams = "INVALID_PARAMS";
    public const string MethodNotFound = "METHOD_NOT_FOUND";
    public const string Busy = "BUSY";
    public const string Cancelled = "CANCELLED";
    public const string Timeout = "TIMEOUT";
    public const string TooLarge = "TOO_LARGE";
    public const string ResponseTooLarge = "RESPONSE_TOO_LARGE";
    public const string NotFound = "NOT_FOUND";
    public const string BackendError = "BACKEND_ERROR";
    public const string UntrustedWorkspace = "SSIS_UNTRUSTED_WORKSPACE";
    public const string UnsupportedProtectionLevel = "SSIS_UNSUPPORTED_PROTECTION_LEVEL";
    public const string PasswordRequired = "SSIS_PASSWORD_REQUIRED";
    public const string InvalidPassword = "SSIS_INVALID_PASSWORD";
}

public sealed class RunnerRequestException : Exception
{
    public RunnerRequestException(string code, string message, Exception? inner = null)
        : base(message, inner)
    {
        Code = code;
    }

    public string Code { get; }
}

internal static class RunnerSecureBuffer
{
    public static void Zero(byte[]? buffer)
    {
        if (buffer is { Length: > 0 })
        {
            CryptographicOperations.ZeroMemory(buffer);
        }
    }
}
