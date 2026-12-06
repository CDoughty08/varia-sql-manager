namespace Varia.Ssis.Core;

public static class SsisErrorCodes
{
    public const string PathViolation = "SSIS_PATH_VIOLATION";
    public const string XmlSecurityViolation = "SSIS_XML_SECURITY_VIOLATION";
    public const string XmlDepthExceeded = "SSIS_XML_DEPTH_EXCEEDED";
    public const string XmlTooLarge = "SSIS_XML_TOO_LARGE";
    public const string InvalidXml = "SSIS_INVALID_XML";
    public const string InvalidFormat = "SSIS_INVALID_FORMAT";
    public const string NotImplemented = "NOT_IMPLEMENTED";
    public const string InvalidPassword = "SSIS_INVALID_PASSWORD";
    public const string UnsupportedProtectionLevel = "SSIS_UNSUPPORTED_PROTECTION_LEVEL";
    public const string InvalidEncryptedPayload = "SSIS_INVALID_ENCRYPTED_PAYLOAD";
    public const string ScriptFormatError = "SSIS_SCRIPT_FORMAT_ERROR";
    public const string ScriptRefsMissing = "SSIS_SCRIPT_REFS_MISSING";
    public const string ScriptUnsupportedTfm = "SSIS_SCRIPT_UNSUPPORTED_TFM";
}

public sealed class SsisCoreException : Exception
{
    public SsisCoreException(string code, string message, Exception? innerException = null)
        : base(message, innerException)
    {
        Code = code;
    }

    public string Code { get; }
}
