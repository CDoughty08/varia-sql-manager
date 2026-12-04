namespace Varia.Ssis.Core.Crypto;

/// <summary>
/// Deterministic, structured error codes produced by SSIS password protection cryptography.
/// </summary>
public static class SsisCryptoErrorCodes
{
    public const string InvalidPassword = SsisErrorCodes.InvalidPassword;
    public const string UnsupportedProtectionLevel = SsisErrorCodes.UnsupportedProtectionLevel;
    public const string InvalidEncryptedPayload = SsisErrorCodes.InvalidEncryptedPayload;
    public const string UnsupportedAlgorithm = "SSIS_UNSUPPORTED_ALGORITHM";
    public const string InvalidSalt = "SSIS_INVALID_SALT";
    public const string InvalidIv = "SSIS_INVALID_IV";
}
