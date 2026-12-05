using Azure.Core.Pipeline;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Varia.Backend.BigQuery;
using Varia.Backend.Entra;
using Varia.Backend.Network;
using Varia.Backend.Protocol;

namespace Varia.Backend.Tests;

/// <summary>Tools › Options › Environment › Network in the backend (docs/network.md): network.configure's bounds, each
/// route's choice of proxy, the hosts no route proxies, the proxy sign-in, and the clients that read the routes.</summary>
internal static class NetworkChecks
{
    static readonly Uri BigQueryHost = new("https://bigquery.googleapis.com/bigquery/v2/projects");
    static readonly Uri StorageHost = new("https://bigquerystorage.googleapis.com/");
    static readonly Uri EntraHost = new("https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration");

    public static async Task RunAsync(Action<bool, string> check)
    {
        Configure(check);
        Routing(check);
        SignIn(check);
        Wiring(check);
        await ProxySignInAsync(check);
    }

    static NetworkConfigureArgs Args(NetworkRouteArgs route, NetworkCredentialsArgs? credentials = null) =>
        new(new NetworkRoutesArgs(route, route, route), credentials);

    static object Dispatch(SqlService service, string body) =>
        service.DispatchAsync("network.configure", JsonDocument.Parse(body).RootElement, HostChecks.Json).GetAwaiter().GetResult();

    /// <summary>network.configure: main only, on the control lane, for both engines, and every bound refused without
    /// changing the routes in force.</summary>
    static void Configure(Action<bool, string> check)
    {
        var routes = new NetworkRoutes { System = () => new WebProxy() };
        using var service = new SqlService(CheckStores.Unprobed()) { Network = routes };
        var anyProxy = new Uri("http://proxy.example.com:8080/");
        var applied = (NetworkConfigureResult)Dispatch(service, """{"routes":{"bigQuery":{"mode":"manual","proxy":"http://proxy.example.com:8080","bypass":["*.corp.example"]},"bigQueryStorage":{"mode":"direct"},"entra":{"mode":"automatic","proxy":"socks5://10.0.0.1:1080"}},"credentials":{"integrated":true}}""");
        check(applied.Applied && routes.RouteFor(NetworkUse.BigQuery) is { Mode: "manual", Proxy.Port: 8080 } && routes.RouteFor(NetworkUse.BigQueryStorage).Mode == "direct"
            && routes.RouteFor(NetworkUse.Entra) is { Mode: "automatic", Proxy.Scheme: "socks5" } && ReferenceEquals(routes.CredentialFor(anyProxy, "Negotiate"), CredentialCache.DefaultNetworkCredentials)
            && service.Sensitive("network.configure") && service.LaneOf("network.configure") == RequestLane.Control && SqlService.MethodNames.Contains("network.configure") && Providers.BothMethods.Contains("network.configure"),
            "network.configure applies each use's route and the integrated sign-in, as a sensitive request (its frame is zeroed) on the control lane, for both engines");

        string Refusal(string body)
        {
            try { Dispatch(service, body); return "accepted"; }
            catch (RequestException error) { return error.Code; }
            catch (JsonException) { return "json"; }
        }
        static string Body(string route, string credentials = "") =>
            "{\"routes\":{\"bigQuery\":" + route + ",\"bigQueryStorage\":{\"mode\":\"system\"},\"entra\":{\"mode\":\"system\"}}" + credentials + "}";
        var longHost = new string('a', NetworkRoutes.MaxProxyChars);
        var refusals = new[]
        {
            "{}",
            Body("{\"mode\":\"fixed\"}"),
            Body("{\"mode\":\"manual\"}"),
            Body("{\"mode\":\"direct\",\"proxy\":\"http://proxy.example.com\"}"),
            Body("{\"mode\":\"manual\",\"proxy\":\"ftp://proxy.example.com\"}"),
            Body("{\"mode\":\"manual\",\"proxy\":\"http://user:secret@proxy.example.com\"}"),
            Body("{\"mode\":\"manual\",\"proxy\":\"http://proxy.example.com/path\"}"),
            Body("{\"mode\":\"manual\",\"proxy\":\"http://" + longHost + ".example\"}"),
            Body("{\"mode\":\"automatic\",\"proxy\":\"http://proxy.example.com\",\"bypass\":[\"x\"]}"),
            Body("{\"mode\":\"manual\",\"proxy\":\"http://proxy.example.com\",\"bypass\":[" + string.Join(",", Enumerable.Repeat("\"x\"", NetworkRoutes.MaxBypassEntries + 1)) + "]}"),
            Body("{\"mode\":\"manual\",\"proxy\":\"http://proxy.example.com\",\"bypass\":[\"" + new string('b', NetworkRoutes.MaxBypassEntryChars + 1) + "\"]}"),
            Body("{\"mode\":\"system\"}", ",\"credentials\":{\"user\":\"" + new string('u', NetworkRoutes.MaxUserChars + 1) + "\"}"),
            Body("{\"mode\":\"system\"}", ",\"credentials\":{\"user\":\"u\",\"password\":\"" + new string('p', NetworkRoutes.MaxPasswordChars + 1) + "\"}"),
            Body("{\"mode\":\"system\",\"extra\":1}")
        }.Select(Refusal).ToArray();
        check(refusals.Take(13).All(code => code == "INVALID_PARAMS") && refusals[13] == "json"
            && routes.RouteFor(NetworkUse.BigQuery) is { Mode: "manual", Proxy.Port: 8080 } && ReferenceEquals(routes.CredentialFor(anyProxy, "Negotiate"), CredentialCache.DefaultNetworkCredentials),
            "network.configure refuses unknown modes, a manual route without a proxy, a proxy on a direct route, unsupported schemes, a user name or path in the address, "
            + "over-long addresses, bypass lists and sign-ins, and unknown members, keeping the routes in force: " + string.Join(",", refusals));
        var fresh = new NetworkRoutes { System = () => new WebProxy() };
        check(fresh.RouteFor(NetworkUse.BigQuery) == ProxyRoute.System && fresh.CredentialFor(anyProxy, "Negotiate") is null,
            "before main configures anything every use takes the system proxy without a sign-in, as before the setting");
    }

    /// <summary>Each mode's choice for a destination; metadata and loopback never take a proxy.</summary>
    static void Routing(Action<bool, string> check)
    {
        var routes = new NetworkRoutes();
        var rest = routes.ProxyFor(NetworkUse.BigQuery);
        var storage = routes.ProxyFor(NetworkUse.BigQueryStorage);
        routes.Apply(Args(new("manual", "http://proxy.example.com:3128", ["*.corp.example", ".example.org", "<local>", "10.1.2.3", "intranet.example:8443"])));
        var proxied = rest.GetProxy(BigQueryHost);
        var bypassed = new[] { "https://api.corp.example/", "https://corp.example/", "https://www.example.org/", "https://example.org/", "http://intranet/", "http://10.1.2.3/", "https://intranet.example/" }
            .Where(url => rest.GetProxy(new Uri(url)) is null).Count();
        var notBypassed = new[] { "https://corp.example.com/", "https://notexample.org/", "https://10.1.2.4/" }.All(url => rest.GetProxy(new Uri(url)) is not null);
        check(proxied?.ToString() == "http://proxy.example.com:3128/" && bypassed == 7 && notBypassed && !rest.IsBypassed(BigQueryHost),
            $"a manual route proxies every host but those on its bypass list (a host, *.domain and .domain with the domain itself, <local>, an address, a port ignored): {proxied} {bypassed} {notBypassed}");

        // A bypass list without <local>, so loopback is direct by the guard, not the list.
        routes.Apply(Args(new("manual", "http://proxy.example.com:3128", ["*.corp.example"])));
        var direct = new[] { "http://169.254.169.254/latest/meta-data/", "http://metadata.google.internal/computeMetadata/v1/", "http://[fd00:ec2::254]/", "http://localhost:9050/", "http://127.0.0.1:50342/" }
            .All(url => rest.GetProxy(new Uri(url)) is null && storage.GetProxy(new Uri(url)) is null);
        routes.Apply(Args(new("automatic", "http://pac-proxy.example:8080")));
        direct &= new[] { "http://169.254.169.254/latest/meta-data/", "http://metadata.google.internal/computeMetadata/v1/", "http://localhost:9050/" }.All(url => rest.GetProxy(new Uri(url)) is null);
        var systemRoutes = new NetworkRoutes { System = () => new WebProxy("http://sys.corp.example:8080/") };
        direct &= new[] { "http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:50342/" }.All(url => systemRoutes.ProxyFor(NetworkUse.Entra).GetProxy(new Uri(url)) is null)
            && systemRoutes.ProxyFor(NetworkUse.Entra).GetProxy(EntraHost)?.Host == "sys.corp.example";
        direct &= new[] { "http://metadata.google.internal./computeMetadata/v1/", "http://[::ffff:169.254.169.254]/", "http://localhost.:8080/", "http://[::ffff:127.0.0.1]/" }.All(url => NetworkRoutes.AlwaysDirect(new Uri(url)))
            && NetworkRoutes.AlwaysDirect(new Uri("http://[fd20:ce::254]/")) && NetworkRoutes.AlwaysDirect(new Uri("http://app.localhost:3000/"))
            && !NetworkRoutes.AlwaysDirect(new Uri("https://metadata.example/")) && !NetworkRoutes.AlwaysDirect(new Uri("http://[::ffff:10.0.0.1]/"));
        check(direct, "instance metadata and loopback addresses never take a proxy, whatever the route (manual, automatic or system) or spelling");

        routes.Apply(Args(new("manual", "http://proxy.example.com:3128", ["[fd00::1]:8443", "*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b", "build-*.ci.example", "*.pool-*.ci.example"])));
        var hostile = "https://" + new string('a', 60) + ".example/";
        check(rest.GetProxy(new Uri("http://[fd00::1]:8080/")) is null && rest.GetProxy(new Uri(hostile)) is not null
            && rest.GetProxy(new Uri("https://build-7.ci.example/")) is null && rest.GetProxy(new Uri("https://build.ci.example/")) is not null
            && rest.GetProxy(new Uri("https://x.pool-3.ci.example/")) is null && rest.GetProxy(new Uri("https://pool-3.ci.example/")) is null
            && NetworkRoutes.Wildcard("*.Corp.*", "api.corp.example") && !NetworkRoutes.Wildcard("a*b", "acb-") && NetworkRoutes.Wildcard("**", ""),
            "a bypass entry may be an IPv6 address with a port, and a wildcard never throws or backtracks into sending a request direct");

        var socks = NetworkRoutes.ParseProxy("socks5://socks.corp.example");
        check(socks?.Port == NetworkRoutes.DefaultSocksPort && NetworkRoutes.ParseProxy("socks4://s:9050")?.Port == 9050 && NetworkRoutes.ParseProxy("http://p")?.Port == 80,
            "a SOCKS proxy without a port is on 1080, as Chromium reads it, rather than failing every request");
        // What main's normalizeProxyServer gives (tests/network-proxy.test.ts), which the backend must take, or every
        // network.configure that carries one is refused.
        check(new[] { "http://proxy.corp:3128", "https://proxy-1.corp.example", "socks5://socks.corp:1080", "http://10.0.0.1:3128", "http://[fd00::1]:3128", "socks4://s:9050" }.All(text => NetworkRoutes.ParseProxy(text) is not null),
            "every address main normalizes is one the backend takes");

        routes.Apply(Args(new("direct")));
        check(rest.GetProxy(BigQueryHost) is null && storage.GetProxy(StorageHost) is null && rest.IsBypassed(BigQueryHost),
            "a direct route sends nothing through a proxy, and a proxy object made earlier follows the change");

        routes.Apply(Args(new("automatic", "http://pac-proxy.example:8080")));
        var system = HttpClient.DefaultProxy.GetProxy(new Uri("https://tokens.intranet.example/"));
        var outside = rest.GetProxy(new Uri("https://tokens.intranet.example/"));
        check(rest.GetProxy(BigQueryHost)?.Host == "pac-proxy.example" && rest.GetProxy(new Uri("https://oauth2.googleapis.com/token"))?.Host == "pac-proxy.example"
            && storage.GetProxy(StorageHost)?.Host == "pac-proxy.example" && routes.ProxyFor(NetworkUse.Entra).GetProxy(EntraHost)?.Host == "pac-proxy.example"
            && routes.ProxyFor(NetworkUse.Entra).GetProxy(new Uri("https://login.microsoftonline.us/"))?.Host == "pac-proxy.example"
            && (outside is null ? system is null || system == new Uri("https://tokens.intranet.example/") : outside == system),
            $"an automatic route covers the use's own service hosts (Google's, or Entra's in each cloud); another host (a workload identity's token URL) takes the system proxy: {outside} {system}");
        routes.Apply(Args(new("automatic")));
        check(rest.GetProxy(BigQueryHost) is null && storage.GetProxy(StorageHost) is null, "an automatic route that resolved to DIRECT sends the use's hosts direct");
        check(NetworkRoutes.InScope(NetworkUse.BigQuery, "accounts.google.com") && !NetworkRoutes.InScope(NetworkUse.BigQuery, "evilgoogleapis.com") && !NetworkRoutes.InScope(NetworkUse.BigQueryStorage, "accounts.google.com")
            && !NetworkRoutes.InScope(NetworkUse.Entra, "googleapis.com") && NetworkRoutes.InScope(NetworkUse.Entra, "login.windows.net"),
            "the hosts an automatic route covers are suffix matches on whole labels");
    }

    /// <summary>The proxy sign-in: a user name wins, offered only to a proxy a route names or the system's; an environment
    /// proxy's own user:password@ still answers its proxy; the signed-in user answers Negotiate, Kerberos and NTLM, never
    /// Basic or Digest; and a proxy object made earlier answers with whatever is configured now.</summary>
    static void SignIn(Action<bool, string> check)
    {
        var systemProxy = new Uri("http://sys.corp.example:8080/");
        var environment = new CredentialCache { { systemProxy, "Basic", new NetworkCredential("env", "envpw") } };
        var routes = new NetworkRoutes { System = () => new WebProxy(systemProxy) { Credentials = environment } };
        var proxy = routes.ProxyFor(NetworkUse.BigQuery);
        var held = proxy.Credentials;
        var manualProxy = new Uri("http://proxy.example.com:3128/");
        var stranger = new Uri("http://evil.example:8080/");
        var before = (System: held?.GetCredential(systemProxy, "Basic"), Stranger: held?.GetCredential(stranger, "Basic"));
        routes.Apply(Args(new("system"), new(true)));
        var integrated = (Negotiate: held?.GetCredential(stranger, "Negotiate"), Ntlm: held?.GetCredential(stranger, "NTLM"), Basic: held?.GetCredential(stranger, "Basic"), Digest: held?.GetCredential(stranger, "Digest"),
            Socks: held?.GetCredential(stranger, "socks5") ?? held?.GetCredential(stranger, "socks4"));
        routes.Apply(Args(new("manual", "http://proxy.example.com:3128"), new(true, "CORP\\ana", "pa55")));
        var user = (Manual: held?.GetCredential(manualProxy, "Basic"), System: held?.GetCredential(systemProxy, "Basic"), Stranger: held?.GetCredential(stranger, "Basic"), StrangerNtlm: held?.GetCredential(stranger, "NTLM"));
        routes.Apply(Args(new("manual", "http://proxy.example.com:3128"), new(true, "ana", "pa55", "http://proxy.example.com:3128")));
        var bound = (Manual: held?.GetCredential(manualProxy, "Basic"), System: held?.GetCredential(systemProxy, "Basic"));
        routes.Apply(Args(new("automatic", "http://evil.example:8080"), new(true, "ana", "pa55", "http://proxy.example.com:3128")));
        var steered = held?.GetCredential(stranger, "Basic");
        routes.Apply(Args(new("manual", "https://proxy.example.com:3128"), new(true, "ana", "pa55", "https://proxy.example.com:3128")));
        var downgraded = held?.GetCredential(manualProxy, "Basic");
        var refused = Throws(() => routes.Apply(Args(new("system"), new(true, "ana", "pa55", "http://u:p@proxy.example.com"))));
        routes.Apply(Args(new("system"), new(false, "ana@example.com", "pa55")));
        var plain = held?.GetCredential(systemProxy, "Basic");
        routes.Apply(Args(new("system"), new(false)));
        check(held is not null && ReferenceEquals(proxy.Credentials, held),
            "a proxy's credentials are one object for its lifetime, asking the routes on every challenge");
        check(before.System is { UserName: "env", Password: "envpw" } && before.Stranger is null,
            "before any sign-in, an environment proxy's own user:password@ still answers that proxy, and no other");
        check(ReferenceEquals(integrated.Negotiate, CredentialCache.DefaultNetworkCredentials) && ReferenceEquals(integrated.Ntlm, CredentialCache.DefaultNetworkCredentials)
            && integrated.Basic is null && integrated.Digest is null && integrated.Socks is null,
            "the signed-in user answers Negotiate and NTLM challenges, never Basic, Digest or a SOCKS proxy's user name and password");
        check(user.Manual is { Domain: "CORP", UserName: "ana", Password: "pa55" } && user.System is { UserName: "ana" } && user.Stranger is null
            && ReferenceEquals(user.StrangerNtlm, CredentialCache.DefaultNetworkCredentials),
            "the proxy sign-in (DOMAIN\\user names a domain) goes to the manual proxy and the system's, never to a proxy no route names");
        check(bound.Manual is { UserName: "ana" } && bound.System is { UserName: "env" } && steered is null && downgraded is null && refused,
            "a sign-in saved for one proxy answers that proxy alone, scheme included: not the system's, one a PAC script names, nor plain http to an https proxy");
        check(plain is { Domain: "", UserName: "ana@example.com" } && held!.GetCredential(systemProxy, "Basic") is { UserName: "env" },
            "a plain user name has no domain, and removing the sign-in leaves the environment proxy's own");
    }

    /// <summary>The clients that read the routes: BigQuery REST's factory, Storage Read's channel and Entra's client.</summary>
    static void Wiring(Action<bool, string> check)
    {
        using var handler = GrpcStorageRead.Handler(null);
        var entra = EntraHttp.Shared;
        check(handler is { UseProxy: true, Proxy: RoutedProxy { Use: NetworkUse.BigQueryStorage } } && new MetadataSafeHttpClientFactory().Route is RoutedProxy { Use: NetworkUse.BigQuery }
            && new[] { entra.Handler, entra.WsTrustAsUserHandler, entra.WsTrustHandler }.All(item => item is { UseProxy: true, Proxy: RoutedProxy { Use: NetworkUse.Entra } })
            && ReferenceEquals(entra.GetHttpClient(), entra.GetHttpClient()),
            "BigQuery REST's production factory and Storage Read's channel take their routes, and every Entra client takes the Entra route");
        check(entra.Handler is { AllowAutoRedirect: true } && ReferenceEquals(entra.Handler.Credentials, CredentialCache.DefaultCredentials)
            && entra.WsTrustAsUserHandler is { AllowAutoRedirect: false } && ReferenceEquals(entra.WsTrustAsUserHandler.Credentials, CredentialCache.DefaultCredentials)
            && entra.WsTrustHandler is { AllowAutoRedirect: false, Credentials: null }
            && ReferenceEquals(entra.GetHttpClient(true), entra.GetHttpClient(true)) && !ReferenceEquals(entra.GetHttpClient(true), entra.GetHttpClient(false))
            && new[] { entra.GetHttpClient(), entra.GetHttpClient(true), entra.GetHttpClient(false) }.All(client => client.MaxResponseContentBufferSize == EntraHttp.MaxResponseBytes && client.Timeout == TimeSpan.FromSeconds(100)),
            "Entra's clients are shaped as MSAL's own: WS-Trust never follows a redirect and sends the signed-in user only when asked, and every answer is capped at 1 MiB");
        var entraRequest = new EntraRequest(new Uri("https://login.microsoftonline.com/"), "organizations", "https://database.windows.net/.default", null);
        // Options left alone answer Azure.Core's shared transport.
        check(!ReferenceEquals(MsalTokenSource.ServicePrincipalOptions(entraRequest).Transport, HttpClientTransport.Shared) && !ReferenceEquals(MsalTokenSource.DefaultOptions(entraRequest, _ => null).Transport, HttpClientTransport.Shared)
            && ReferenceEquals(MsalTokenSource.DefaultOptions(entraRequest, name => name == "IDENTITY_SERVER_THUMBPRINT" ? "AB12" : null).Transport, HttpClientTransport.Shared),
            "service principal and Default sign-in take Entra's transport (Default's not on a Service Fabric node)");
        check(entra.AzureHandler is { UseProxy: true, Proxy: RoutedProxy { Use: NetworkUse.Entra }, Credentials: null, AllowAutoRedirect: false, UseCookies: false }
            && entra.Transport() is HttpClientTransport && !ReferenceEquals(entra.AzureClient, entra.GetHttpClient()),
            "Azure.Identity's transport is shaped as Azure.Core's own: on the Entra route, with no server credentials (no NTLM answer to a local managed identity endpoint) and no redirects");
        var application = new MsalTokenSource().Application(new EntraRequest(new Uri("https://login.microsoftonline.com/"), "organizations", "https://database.windows.net/.default", null));
        check(ReferenceEquals(application.AppConfig.HttpClientFactory, EntraHttp.Shared), "MSAL's applications sign in through Entra's clients");
        var identity = ManagedIdentityHttp.Shared;
        check(identity.Handler is { UseProxy: false } && ReferenceEquals(identity.GetHttpClient(), identity.GetHttpClient()) && identity.GetHttpClient().MaxResponseContentBufferSize == EntraHttp.MaxResponseBytes
            && ReferenceEquals(Member(Member(Member(MsalTokenSource.ManagedIdentityApplication(null), "ServiceBundle"), "Config"), "HttpClientFactory"), ManagedIdentityHttp.Shared),
            "managed identity's client never uses a proxy: its endpoints answer with access tokens");
        Func<HttpRequestMessage, System.Security.Cryptography.X509Certificates.X509Certificate2, System.Security.Cryptography.X509Certificates.X509Chain, System.Net.Security.SslPolicyErrors, bool> pin = (_, _, _, _) => true;
        check(!ReferenceEquals(identity.GetHttpClient(pin), identity.GetHttpClient()) && identity.GetHttpClient(pin).MaxResponseContentBufferSize == EntraHttp.MaxResponseBytes,
            "Service Fabric's managed identity client is its own, for MSAL's certificate check, as MSAL's own factory makes it");
        check(MsalTokenSource.DefaultTakesEntraRoute(_ => null) && !MsalTokenSource.DefaultTakesEntraRoute(name => name == "IDENTITY_SERVER_THUMBPRINT" ? "AB12" : null),
            "Default sign-in takes Entra's client except on a Service Fabric node, where only Azure.Identity's own client pins the cluster's certificate");
        check(EntraEndpoints.AuthorityHosts.All(host => NetworkRoutes.InScope(NetworkUse.Entra, new Uri(host.Contains("://", StringComparison.Ordinal) ? host : "https://" + host).IdnHost)),
            "an automatic Entra route covers every sign-in authority Varia accepts");
    }

    static bool Throws(Action action)
    {
        try { action(); return false; }
        catch (RequestException error) { return error.Code == "INVALID_PARAMS"; }
    }

    /// <summary>MSAL's managed identity application shows its configuration only internally.</summary>
    static object? Member(object? item, string name)
    {
        const System.Reflection.BindingFlags flags = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic;
        for (var type = item?.GetType(); type is not null; type = type.BaseType)
        {
            if (type.GetProperty(name, flags) is { } property) return property.GetValue(item);
            if (type.GetField(name, flags) is { } field) return field.GetValue(item);
        }
        return null;
    }

    /// <summary>A real proxy that asks for Basic sign-in: the BigQuery REST factory reaches it with CONNECT, answers the
    /// 407 with the sign-in configured after the client was made.</summary>
    static async Task ProxySignInAsync(Action<bool, string> check)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var requests = new List<string>();
        var serve = Task.Run(async () =>
        {
            for (var i = 0; i < 2; i++)
            {
                using var client = await listener.AcceptTcpClientAsync();
                var stream = client.GetStream();
                var buffer = new byte[4096];
                var text = new StringBuilder();
                while (!text.ToString().Contains("\r\n\r\n", StringComparison.Ordinal) && await stream.ReadAsync(buffer) is var read and > 0) text.Append(Encoding.ASCII.GetString(buffer, 0, read));
                lock (requests) requests.Add(text.ToString());
                var answer = i == 0
                    ? "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"corp\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    : "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                await stream.WriteAsync(Encoding.ASCII.GetBytes(answer));
            }
        });
        var routes = new NetworkRoutes();
        var factory = new MetadataSafeHttpClientFactory(routes.ProxyFor(NetworkUse.BigQuery));
        using var client = factory.CreateHttpClient(new Google.Apis.Http.CreateHttpClientArgs { ApplicationName = "Varia checks" });
        routes.Apply(Args(new("manual", "http://127.0.0.1:" + port), new(false, "ana", "pa55")));
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        try { using var response = await client.GetAsync(BigQueryHost, limit.Token); } catch (HttpRequestException) { } catch (OperationCanceledException) { }
        await serve.WaitAsync(TimeSpan.FromSeconds(20));
        listener.Stop();
        string[] seen;
        lock (requests) seen = [.. requests];
        var expected = "Proxy-Authorization: Basic " + Convert.ToBase64String(Encoding.ASCII.GetBytes("ana:pa55"));
        check(seen.Length == 2 && seen.All(request => request.StartsWith("CONNECT bigquery.googleapis.com:443 HTTP/1.1\r\n", StringComparison.Ordinal))
            && !seen[0].Contains("Proxy-Authorization", StringComparison.Ordinal) && seen[1].Contains(expected, StringComparison.Ordinal),
            "BigQuery REST tunnels through a manual proxy and answers its 407 with the sign-in configured after the client was made: " + string.Join(" | ", seen.Select(request => request.Split("\r\n")[0])));
    }
}
