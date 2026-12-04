namespace Varia.Ssis.Core.Crypto;

public sealed record SsisEncryptedValue(
    string CiphertextBase64,
    string SaltBase64,
    string IvBase64,
    SsisCipherAlgorithm Algorithm);

/// <summary>
/// Pluggable password protection cryptography interface for SSIS <c>EncryptSensitiveWithPassword</c> and
/// <c>EncryptAllWithPassword</c> packages and project parameters. PR 1B-2 provides the SSDT-verified
/// 3DES-CBC / AES-256-CBC implementation via <see cref="SsisPasswordCrypto.Default"/>.
/// </summary>
public interface ISsisPasswordCrypto
{
    bool IsImplemented { get; }

    string DecryptPackageXml(string encryptedPackageXml, ReadOnlySpan<char> password);

    string EncryptPackageXml(
        string packageXml,
        ReadOnlySpan<char> password,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc);

    string DecryptSensitiveValue(
        string encryptedValue,
        ReadOnlySpan<char> password,
        string? saltBase64 = null,
        string? ivBase64 = null);

    SsisEncryptedValue EncryptSensitiveValue(
        ReadOnlySpan<char> plaintext,
        ReadOnlySpan<char> password,
        SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc);
}

public static class SsisPasswordCrypto
{
    private static readonly ISsisPasswordCrypto Stub = new NotImplementedSsisPasswordCrypto();
    private static ISsisPasswordCrypto _default = Stub;

    public static ISsisPasswordCrypto Default
    {
        get => Volatile.Read(ref _default);
        set
        {
            ArgumentNullException.ThrowIfNull(value);
            Volatile.Write(ref _default, value);
        }
    }

    public static void ResetDefault() => Volatile.Write(ref _default, Stub);

    private sealed class NotImplementedSsisPasswordCrypto : ISsisPasswordCrypto
    {
        public bool IsImplemented => false;

        public string DecryptPackageXml(string encryptedPackageXml, ReadOnlySpan<char> password) =>
            throw CreateNotImplemented();

        public string EncryptPackageXml(
            string packageXml,
            ReadOnlySpan<char> password,
            SsisProtectionLevel protectionLevel,
            SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc) =>
            throw CreateNotImplemented();

        public string DecryptSensitiveValue(
            string encryptedValue,
            ReadOnlySpan<char> password,
            string? saltBase64 = null,
            string? ivBase64 = null) =>
            throw CreateNotImplemented();

        public SsisEncryptedValue EncryptSensitiveValue(
            ReadOnlySpan<char> plaintext,
            ReadOnlySpan<char> password,
            SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc) =>
            throw CreateNotImplemented();

        private static SsisCoreException CreateNotImplemented() =>
            new(SsisErrorCodes.NotImplemented, "SSIS password protection cryptography is not implemented.");
    }
}
