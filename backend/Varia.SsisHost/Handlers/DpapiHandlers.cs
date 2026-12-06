using System;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Threading.Tasks;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost.Handlers;

/// <summary>Windows DPAPI UserKey (CurrentUser) protection handler on SensitiveMethods.</summary>
internal sealed class DpapiProtectHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.dpapi.protect";
    public const int MaxPlaintextBytes = 1024 * 1024;
    public const int MaxEntropyBytes = 1024;

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "dataBase64", "entropyBase64");
        context.Token.ThrowIfCancellationRequested();

        // Let oversized base64 strings reach DecodeBoundedBase64 so callers receive TOO_LARGE rather than INVALID_PARAMS.
        var dataBase64 = ParamValidation.RequireString(parameters, "dataBase64", 1, ProtocolLimits.RequestBody);
        var entropyBase64 = ParamValidation.OptionalString(parameters, "entropyBase64", 1, ProtocolLimits.RequestBody);

        byte[]? plain = null;
        byte[]? entropy = null;
        try
        {
            plain = ParamValidation.DecodeBoundedBase64(dataBase64, MaxPlaintextBytes, "dataBase64", requireNonEmpty: true);
            if (entropyBase64 is not null)
                entropy = ParamValidation.DecodeBoundedBase64(entropyBase64, MaxEntropyBytes, "entropyBase64", requireNonEmpty: true);
            var cipher = ProtectedData.Protect(plain, entropy, DataProtectionScope.CurrentUser);
            var result = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["protectedBase64"] = Convert.ToBase64String(cipher)
            };
            return Task.FromResult<object>(result);
        }
        catch (CryptographicException)
        {
            throw new RequestException("DPAPI_ERROR", "Windows DPAPI could not protect the data under the current user key.");
        }
        finally
        {
            SecureBuffer.Zero(plain);
            SecureBuffer.Zero(entropy);
        }
    }
}

/// <summary>Windows DPAPI UserKey (CurrentUser) unprotection handler on SensitiveMethods (both request and response frames zeroed).</summary>
internal sealed class DpapiUnprotectHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.dpapi.unprotect";
    public const int MaxCiphertextBytes = 2 * 1024 * 1024;
    public const int MaxEntropyBytes = 1024;

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => true;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "protectedBase64", "entropyBase64");
        context.Token.ThrowIfCancellationRequested();

        // Let oversized base64 strings reach DecodeBoundedBase64 so callers receive TOO_LARGE rather than INVALID_PARAMS.
        var protectedBase64 = ParamValidation.RequireString(parameters, "protectedBase64", 1, ProtocolLimits.RequestBody);
        var entropyBase64 = ParamValidation.OptionalString(parameters, "entropyBase64", 1, ProtocolLimits.RequestBody);

        byte[]? cipher = null;
        byte[]? entropy = null;
        byte[]? plain = null;
        try
        {
            cipher = ParamValidation.DecodeBoundedBase64(protectedBase64, MaxCiphertextBytes, "protectedBase64", requireNonEmpty: true);
            if (entropyBase64 is not null)
                entropy = ParamValidation.DecodeBoundedBase64(entropyBase64, MaxEntropyBytes, "entropyBase64", requireNonEmpty: true);
            plain = ProtectedData.Unprotect(cipher, entropy, DataProtectionScope.CurrentUser);
            var result = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["dataBase64"] = Convert.ToBase64String(plain)
            };
            return Task.FromResult<object>(result);
        }
        catch (CryptographicException)
        {
            throw new RequestException("DPAPI_ERROR", "Windows DPAPI could not unprotect the data under the current user key.");
        }
        finally
        {
            SecureBuffer.Zero(cipher);
            SecureBuffer.Zero(entropy);
            SecureBuffer.Zero(plain);
        }
    }
}
