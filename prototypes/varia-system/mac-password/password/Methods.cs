using System.Security.Cryptography;

/// <summary>The two methods that .NET 11 does not have on a Mac. Keys, signatures and ciphertexts are the plain bytes of the standards.</summary>
interface IMethods
{
    (byte[] Public, byte[] Private) NewEncryptionKey();
    (byte[] Secret, byte[] Ciphertext) Encapsulate(byte[] publicKey);
    byte[] Decapsulate(byte[] privateKey, byte[] ciphertext);
    (byte[] Public, byte[] Private) NewSigningKey();
    byte[] Sign(byte[] privateKey, byte[] data, byte[] context);
    bool Verify(byte[] publicKey, byte[] data, byte[] signature, byte[] context);
}

/// <summary>.NET's own classes, which use Windows here.</summary>
sealed class DotNetMethods : IMethods
{
    public DotNetMethods()
    {
        if (!MLKem.IsSupported || !MLDsa.IsSupported) throw new PlatformNotSupportedException(".NET has no ML-KEM or no ML-DSA here. It needs Windows 11 24H2, Windows Server 2025, or OpenSSL 3.5 on Linux.");
    }

    public (byte[] Public, byte[] Private) NewEncryptionKey()
    {
        using var key = MLKem.GenerateKey(MLKemAlgorithm.MLKem1024);
        return (key.ExportEncapsulationKey(), key.ExportDecapsulationKey());
    }

    public (byte[] Secret, byte[] Ciphertext) Encapsulate(byte[] publicKey)
    {
        using var key = MLKem.ImportEncapsulationKey(MLKemAlgorithm.MLKem1024, publicKey);
        key.Encapsulate(out byte[] ciphertext, out byte[] secret);
        return (secret, ciphertext);
    }

    public byte[] Decapsulate(byte[] privateKey, byte[] ciphertext)
    {
        using var key = MLKem.ImportDecapsulationKey(MLKemAlgorithm.MLKem1024, privateKey);
        return key.Decapsulate(ciphertext);
    }

    public (byte[] Public, byte[] Private) NewSigningKey()
    {
        using var key = MLDsa.GenerateKey(MLDsaAlgorithm.MLDsa87);
        return (key.ExportMLDsaPublicKey(), key.ExportMLDsaPrivateKey());
    }

    public byte[] Sign(byte[] privateKey, byte[] data, byte[] context)
    {
        using var key = MLDsa.ImportMLDsaPrivateKey(MLDsaAlgorithm.MLDsa87, privateKey);
        return key.SignData(data, context);
    }

    public bool Verify(byte[] publicKey, byte[] data, byte[] signature, byte[] context)
    {
        using var key = MLDsa.ImportMLDsaPublicKey(MLDsaAlgorithm.MLDsa87, publicKey);
        return key.VerifyData(data, signature, context);
    }
}
