using System.Security.Cryptography;
using System.Text;

/// <summary>A key, a signature or a password that someone changed, or that is for something else.</summary>
sealed class RefusedException(string message) : Exception(message);

/// <summary>What a server hands out: its encryption key, signed with its signing key.</summary>
/// <remarks>In the design a desktop remembers the signing key from the first sign-in. This proof does not: it takes the one that comes with the key.</remarks>
sealed record SignedKey(string Server, byte[] SigningKey, byte[] EncryptionKey, byte[] Signature)
{
    const int SigningKeyLength = 2592, EncryptionKeyLength = 1568, SignatureLength = 4627;
    // What the signature is for. One that the same key made for something else is refused.
    static readonly byte[] Purpose = Encoding.UTF8.GetBytes("Varia: encryption key of a server");

    public static (SignedKey Key, byte[] Private) Make(IMethods methods, string server, byte[]? purpose = null)
    {
        var signing = methods.NewSigningKey();
        var encryption = methods.NewEncryptionKey();
        return (new(server, signing.Public, encryption.Public, methods.Sign(signing.Private, Covered(server, encryption.Public), purpose ?? Purpose)), encryption.Private);
    }

    /// <summary>The only way to an encryption key that a password may be encrypted with.</summary>
    public byte[] Checked(IMethods methods)
    {
        if (SigningKey.Length != SigningKeyLength || EncryptionKey.Length != EncryptionKeyLength || Signature.Length != SignatureLength) throw new RefusedException("A part of the key has the wrong length.");
        if (!methods.Verify(SigningKey, Covered(Server, EncryptionKey), Signature, Purpose)) throw new RefusedException("The signature does not belong to this key.");
        return EncryptionKey;
    }

    static byte[] Covered(string server, byte[] key) => [.. BitConverter.GetBytes(Encoding.UTF8.GetByteCount(server)), .. Encoding.UTF8.GetBytes(server), .. key];
}

/// <summary>A password on its way: the ciphertext of ML-KEM-1024, then AES-256-GCM with the secret that only the server can get from it.</summary>
sealed record SentPassword(string Server, byte[] Ciphertext, byte[] Nonce, byte[] Tag, byte[] Text)
{
    const int CiphertextLength = 1568, NonceLength = 12, TagLength = 16;

    public static SentPassword Encrypt(IMethods methods, SignedKey key, string password)
    {
        var (secret, ciphertext) = methods.Encapsulate(key.Checked(methods));
        byte[] nonce = RandomNumberGenerator.GetBytes(NonceLength), tag = new byte[TagLength], plain = Encoding.UTF8.GetBytes(password), text = new byte[plain.Length];
        using var aes = new AesGcm(secret, TagLength);
        aes.Encrypt(nonce, plain, text, tag, Encoding.UTF8.GetBytes(key.Server));
        return new(key.Server, ciphertext, nonce, tag, text);
    }

    public string Open(IMethods methods, byte[] privateKey)
    {
        if (Ciphertext.Length != CiphertextLength || Nonce.Length != NonceLength || Tag.Length != TagLength) throw new RefusedException("A part of the password has the wrong length.");
        // A changed ciphertext gives another secret here and no error, as the standard wants. AES-GCM then refuses it.
        byte[] secret = methods.Decapsulate(privateKey, Ciphertext), plain = new byte[Text.Length];
        using var aes = new AesGcm(secret, TagLength);
        try { aes.Decrypt(Nonce, Text, Tag, plain, Encoding.UTF8.GetBytes(Server)); }
        catch (AuthenticationTagMismatchException) { throw new RefusedException("The password was changed, or is for another server."); }
        return Encoding.UTF8.GetString(plain);
    }
}
