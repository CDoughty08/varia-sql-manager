using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

/// <summary>
/// Calls one given copy of OpenSSL 3.5 for ML-KEM-1024 and ML-DSA-87. It uses no function with a variable number of
/// arguments, such as EVP_PKEY_Q_keygen: .NET cannot call those correctly on Apple silicon.
/// </summary>
sealed unsafe partial class OpenSslMethods : IMethods
{
    const string Library = "varia-openssl", Kem = "ML-KEM-1024", Dsa = "ML-DSA-87";
    static nint loaded;
    readonly nint context, signatureMethod;

    public OpenSslMethods(string path)
    {
        // The full path, so that the system does not look for a library of this name anywhere else.
        loaded = NativeLibrary.Load(path);
        NativeLibrary.SetDllImportResolver(Assembly.GetExecutingAssembly(), (name, _, _) => name == Library ? loaded : 0);
        // A context of its own shares no settings with another user of the library in this process.
        context = Pointer(OSSL_LIB_CTX_new());
        signatureMethod = Pointer(EVP_SIGNATURE_fetch(context, Dsa, null));
    }

    public static string Version => Marshal.PtrToStringUTF8(OpenSSL_version(FullVersion))!;

    /// <summary>The folder for settings that this copy was built with. Another copy of the same version has another one.</summary>
    public static string SettingsFolder => Marshal.PtrToStringUTF8(OpenSSL_version(Folder))!;

    /// <summary>Every function of OpenSSL that this class can call.</summary>
    public static string[] Functions => [.. typeof(OpenSslMethods).GetMethods(BindingFlags.Static | BindingFlags.NonPublic).Where(method => method.GetCustomAttribute<LibraryImportAttribute>()?.LibraryName == Library).Select(method => method.Name)];

    /// <summary>The file that the system says the code of a function is in. Only on a Mac.</summary>
    public static string FileOf(string function)
    {
        if (dladdr(NativeLibrary.GetExport(loaded, function), out var info) == 0) throw new InvalidOperationException($"The system does not know where {function} is.");
        return Marshal.PtrToStringUTF8(info.File)!;
    }

    /// <summary>Every libcrypto in this process, whoever loaded it. Only on a Mac.</summary>
    public static string[] LoadedCopies => [.. Enumerable.Range(0, (int)_dyld_image_count()).Select(index => Marshal.PtrToStringUTF8(_dyld_get_image_name((uint)index)) ?? "").Where(path => Path.GetFileName(path).StartsWith("libcrypto", StringComparison.Ordinal))];

    public (byte[] Public, byte[] Private) NewEncryptionKey() => NewKey(Kem);

    public (byte[] Public, byte[] Private) NewSigningKey() => NewKey(Dsa);

    public (byte[] Secret, byte[] Ciphertext) Encapsulate(byte[] publicKey) => WithPublicKey(Kem, publicKey, operation =>
    {
        Check(EVP_PKEY_encapsulate_init(operation, 0));
        nuint ciphertextLength = 0, secretLength = 0;
        Check(EVP_PKEY_encapsulate(operation, null, ref ciphertextLength, null, ref secretLength));
        byte[] ciphertext = new byte[ciphertextLength], secret = new byte[secretLength];
        Check(EVP_PKEY_encapsulate(operation, ciphertext, ref ciphertextLength, secret, ref secretLength));
        return (secret, ciphertext);
    });

    public byte[] Decapsulate(byte[] privateKey, byte[] ciphertext) => WithPrivateKey(Kem, privateKey, operation =>
    {
        Check(EVP_PKEY_decapsulate_init(operation, 0));
        nuint length = 0;
        Check(EVP_PKEY_decapsulate(operation, null, ref length, ciphertext, (nuint)ciphertext.Length));
        byte[] secret = new byte[length];
        Check(EVP_PKEY_decapsulate(operation, secret, ref length, ciphertext, (nuint)ciphertext.Length));
        return secret;
    });

    public byte[] Sign(byte[] privateKey, byte[] data, byte[] context) => WithPrivateKey(Dsa, privateKey, operation => WithContext(context, parameters =>
    {
        Check(EVP_PKEY_sign_message_init(operation, signatureMethod, parameters));
        nuint length = 0;
        Check(EVP_PKEY_sign(operation, null, ref length, data, (nuint)data.Length));
        byte[] signature = new byte[length];
        Check(EVP_PKEY_sign(operation, signature, ref length, data, (nuint)data.Length));
        return signature;
    }));

    public bool Verify(byte[] publicKey, byte[] data, byte[] signature, byte[] context) => WithPublicKey(Dsa, publicKey, operation => WithContext(context, parameters =>
    {
        Check(EVP_PKEY_verify_message_init(operation, signatureMethod, parameters));
        int result = EVP_PKEY_verify(operation, signature, (nuint)signature.Length, data, (nuint)data.Length);
        // 0 means that the signature is wrong. Below 0 it was not checked at all, which must not look the same.
        if (result < 0) throw Error();
        ERR_clear_error();
        return result == 1;
    }));

    (byte[] Public, byte[] Private) NewKey(string method)
    {
        nint operation = Pointer(EVP_PKEY_CTX_new_from_name(context, method, null)), key = 0;
        try
        {
            Check(EVP_PKEY_keygen_init(operation));
            Check(EVP_PKEY_generate(operation, ref key));
            nuint publicLength = 0, privateLength = 0;
            Check(EVP_PKEY_get_raw_public_key(key, null, ref publicLength));
            Check(EVP_PKEY_get_raw_private_key(key, null, ref privateLength));
            byte[] publicKey = new byte[publicLength], privateKey = new byte[privateLength];
            Check(EVP_PKEY_get_raw_public_key(key, publicKey, ref publicLength));
            Check(EVP_PKEY_get_raw_private_key(key, privateKey, ref privateLength));
            return (publicKey, privateKey);
        }
        finally
        {
            EVP_PKEY_free(key);
            EVP_PKEY_CTX_free(operation);
        }
    }

    T WithPublicKey<T>(string method, byte[] key, Func<nint, T> use) => WithKey(EVP_PKEY_new_raw_public_key_ex(context, method, null, key, (nuint)key.Length), use);

    T WithPrivateKey<T>(string method, byte[] key, Func<nint, T> use) => WithKey(EVP_PKEY_new_raw_private_key_ex(context, method, null, key, (nuint)key.Length), use);

    T WithKey<T>(nint key, Func<nint, T> use)
    {
        Pointer(key);
        nint operation = 0;
        try
        {
            operation = Pointer(EVP_PKEY_CTX_new_from_pkey(context, key, null));
            return use(operation);
        }
        finally
        {
            EVP_PKEY_CTX_free(operation);
            EVP_PKEY_free(key);
        }
    }

    /// <summary>Passes on what a signature is for, as the standard's own "context".</summary>
    static T WithContext<T>(byte[] context, Func<nint, T> use)
    {
        fixed (byte* name = "context-string\0"u8, value = context)
        {
            // The second one, all zero, ends the list.
            var parameters = stackalloc Parameter[2];
            parameters[0] = new Parameter { Key = name, Type = OctetString, Data = value, Size = (nuint)context.Length, ReturnSize = nuint.MaxValue };
            parameters[1] = default;
            return use((nint)parameters);
        }
    }

    static void Check(int result) { if (result != 1) throw Error(); }

    static nint Pointer(nint value) => value != 0 ? value : throw Error();

    static CryptographicException Error()
    {
        byte[] text = new byte[256];
        ERR_error_string_n(ERR_get_error(), text, (nuint)text.Length);
        ERR_clear_error();
        return new CryptographicException($"OpenSSL: {System.Text.Encoding.UTF8.GetString(text).TrimEnd('\0')}");
    }

    const int Folder = 4, FullVersion = 7;
    const uint OctetString = 5;

    struct Parameter
    {
        public byte* Key;
        public uint Type;
        public void* Data;
        public nuint Size, ReturnSize;
    }

    struct SymbolInfo
    {
        public nint File, Base, Name, Address;
    }

    [LibraryImport(Library)] private static partial nint OpenSSL_version(int type);
    [LibraryImport(Library)] private static partial nint OSSL_LIB_CTX_new();
    // unsigned long: 64 bits on a Mac.
    [LibraryImport(Library)] private static partial CULong ERR_get_error();
    [LibraryImport(Library)] private static partial void ERR_error_string_n(CULong error, [Out] byte[] text, nuint length);
    [LibraryImport(Library)] private static partial void ERR_clear_error();
    [LibraryImport(Library, StringMarshalling = StringMarshalling.Utf8)] private static partial nint EVP_SIGNATURE_fetch(nint context, string method, string? properties);
    [LibraryImport(Library, StringMarshalling = StringMarshalling.Utf8)] private static partial nint EVP_PKEY_CTX_new_from_name(nint context, string method, string? properties);
    [LibraryImport(Library, StringMarshalling = StringMarshalling.Utf8)] private static partial nint EVP_PKEY_CTX_new_from_pkey(nint context, nint key, string? properties);
    [LibraryImport(Library)] private static partial void EVP_PKEY_CTX_free(nint operation);
    [LibraryImport(Library)] private static partial void EVP_PKEY_free(nint key);
    [LibraryImport(Library)] private static partial int EVP_PKEY_keygen_init(nint operation);
    [LibraryImport(Library)] private static partial int EVP_PKEY_generate(nint operation, ref nint key);
    [LibraryImport(Library)] private static partial int EVP_PKEY_get_raw_public_key(nint key, [Out] byte[]? bytes, ref nuint length);
    [LibraryImport(Library)] private static partial int EVP_PKEY_get_raw_private_key(nint key, [Out] byte[]? bytes, ref nuint length);
    [LibraryImport(Library, StringMarshalling = StringMarshalling.Utf8)] private static partial nint EVP_PKEY_new_raw_public_key_ex(nint context, string method, string? properties, byte[] bytes, nuint length);
    [LibraryImport(Library, StringMarshalling = StringMarshalling.Utf8)] private static partial nint EVP_PKEY_new_raw_private_key_ex(nint context, string method, string? properties, byte[] bytes, nuint length);
    [LibraryImport(Library)] private static partial int EVP_PKEY_encapsulate_init(nint operation, nint parameters);
    [LibraryImport(Library)] private static partial int EVP_PKEY_encapsulate(nint operation, [Out] byte[]? ciphertext, ref nuint ciphertextLength, [Out] byte[]? secret, ref nuint secretLength);
    [LibraryImport(Library)] private static partial int EVP_PKEY_decapsulate_init(nint operation, nint parameters);
    [LibraryImport(Library)] private static partial int EVP_PKEY_decapsulate(nint operation, [Out] byte[]? secret, ref nuint secretLength, byte[] ciphertext, nuint ciphertextLength);
    [LibraryImport(Library)] private static partial int EVP_PKEY_sign_message_init(nint operation, nint method, nint parameters);
    [LibraryImport(Library)] private static partial int EVP_PKEY_sign(nint operation, [Out] byte[]? signature, ref nuint signatureLength, byte[] data, nuint dataLength);
    [LibraryImport(Library)] private static partial int EVP_PKEY_verify_message_init(nint operation, nint method, nint parameters);
    [LibraryImport(Library)] private static partial int EVP_PKEY_verify(nint operation, byte[] signature, nuint signatureLength, byte[] data, nuint dataLength);

    [LibraryImport("/usr/lib/libSystem.dylib")] private static partial int dladdr(nint address, out SymbolInfo info);
    [LibraryImport("/usr/lib/libSystem.dylib")] private static partial uint _dyld_image_count();
    [LibraryImport("/usr/lib/libSystem.dylib")] private static partial nint _dyld_get_image_name(uint index);
}
