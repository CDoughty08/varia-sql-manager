using System.Net;
using System.Net.Http.Headers;
using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
using Azure.Core.Pipeline;
using Microsoft.Identity.Client;
using Varia.Backend.Network;

namespace Varia.Backend.Entra;

/// <summary>
/// The HTTP clients MSAL and Azure.Identity sign in through, on the Entra route (Tools › Options › Environment ›
/// Network), shaped as MSAL's own: its main client answers a server's Negotiate challenge as the signed-in user, which
/// Integrated sign-in to a federated (AD FS) tenant needs; its WS-Trust clients never follow a redirect (a redirected
/// POST would carry a password elsewhere), and only the one MSAL asks for sends the signed-in user. MSAL's clients cap a
/// response at 1 MiB and wait at most 100 s, as MSAL's own do. Azure.Identity's transport is shaped as Azure.Core's own
/// (<see cref="Transport"/>). MSAL's managed identity sign-in has its own client, never through a proxy
/// (<see cref="ManagedIdentityHttp"/>); Default sign-in's managed identity step takes Azure.Identity's transport, where
/// its endpoints on this computer or at the metadata address are always direct.
/// </summary>
internal sealed class EntraHttp : IMsalHttpClientFactory, IMsalWsTrustHttpClientFactory
{
    public const int MaxResponseBytes = 1 << 20;
    public static readonly EntraHttp Shared = new(NetworkRoutes.Shared);

    private readonly HttpClient client, wsTrustAsUser, wsTrust, azure;

    public EntraHttp(NetworkRoutes routes)
    {
        Handler = NewHandler(routes, asUser: true, redirects: true);
        WsTrustAsUserHandler = NewHandler(routes, asUser: true, redirects: false);
        WsTrustHandler = NewHandler(routes, asUser: false, redirects: false);
        AzureHandler = NewHandler(routes, asUser: false, redirects: false);
        // Azure.Core keeps no cookies: one jar across identities would link their sign-ins.
        AzureHandler.UseCookies = false;
        client = NewClient(Handler);
        azure = new HttpClient(AzureHandler, disposeHandler: false) { Timeout = System.Threading.Timeout.InfiniteTimeSpan };
        wsTrustAsUser = NewClient(WsTrustAsUserHandler);
        wsTrust = NewClient(WsTrustHandler);
    }

    internal SocketsHttpHandler Handler { get; }
    internal SocketsHttpHandler WsTrustAsUserHandler { get; }
    internal SocketsHttpHandler WsTrustHandler { get; }
    internal SocketsHttpHandler AzureHandler { get; }
    internal HttpClient AzureClient => azure;

    public HttpClient GetHttpClient() => client;

    /// <summary>MSAL's WS-Trust requests to an AD FS endpoint: as the signed-in user for Integrated, without for Password.</summary>
    public HttpClient GetHttpClient(bool useDefaultCredentials) => useDefaultCredentials ? wsTrustAsUser : wsTrust;

    /// <summary>Azure.Identity's transport, shaped as Azure.Core's own: no server credentials (its chain reaches managed
    /// identity endpoints on the local network, which must never get an NTLM answer as the signed-in user), no redirects
    /// (a token request carries a client secret), and its own timeouts.</summary>
    public HttpPipelineTransport Transport() => new HttpClientTransport(azure);

    static SocketsHttpHandler NewHandler(NetworkRoutes routes, bool asUser, bool redirects) => new()
    {
        Proxy = routes.ProxyFor(NetworkUse.Entra),
        UseProxy = true,
        Credentials = asUser ? CredentialCache.DefaultCredentials : null,
        AllowAutoRedirect = redirects,
        ConnectTimeout = TimeSpan.FromSeconds(30),
        // A route change reaches pooled connections within this.
        PooledConnectionLifetime = TimeSpan.FromMinutes(5)
    };

    static HttpClient NewClient(SocketsHttpHandler handler)
    {
        var client = new HttpClient(handler, disposeHandler: false) { MaxResponseContentBufferSize = MaxResponseBytes, Timeout = TimeSpan.FromSeconds(100) };
        client.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        return client;
    }
}

/// <summary>
/// MSAL's managed identity client: never through a proxy. Its endpoints are on this computer, the cloud's instance metadata
/// address or a Service Fabric node, and each answers with an access token, so no route applies (docs/network.md). Shaped
/// as MSAL's own otherwise; Service Fabric's client checks the cluster's certificate with the callback MSAL gives. Default
/// sign-in on a Service Fabric node keeps Azure.Identity's own client (<see cref="MsalTokenSource.DefaultTakesEntraRoute"/>).
/// </summary>
internal sealed class ManagedIdentityHttp : IMsalHttpClientFactory, IMsalSFHttpClientFactory
{
    public static readonly ManagedIdentityHttp Shared = new();

    private readonly HttpClient client;
    public ManagedIdentityHttp()
    {
        Handler = NewHandler();
        client = NewClient(Handler);
    }

    internal SocketsHttpHandler Handler { get; }

    public HttpClient GetHttpClient() => client;

    public HttpClient GetHttpClient(Func<HttpRequestMessage, X509Certificate2, X509Chain, SslPolicyErrors, bool> validateServerCert)
    {
        if (validateServerCert is null) return client;
        // A client per call, as MSAL's own factory makes: MSAL passes a new callback each time, so there is none to reuse.
        return NewClient(new HttpClientHandler
        {
            UseProxy = false,
            ServerCertificateCustomValidationCallback = (request, certificate, chain, errors) => certificate is not null && chain is not null && validateServerCert(request, certificate, chain, errors)
        }, disposeHandler: true);
    }

    static SocketsHttpHandler NewHandler() => new() { UseProxy = false, ConnectTimeout = TimeSpan.FromSeconds(30), PooledConnectionLifetime = TimeSpan.FromMinutes(5) };

    static HttpClient NewClient(HttpMessageHandler handler, bool disposeHandler = false) =>
        new(handler, disposeHandler) { MaxResponseContentBufferSize = EntraHttp.MaxResponseBytes, Timeout = TimeSpan.FromSeconds(100) };
}
