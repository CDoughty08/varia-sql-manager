using System.Net;
using System.Net.Http;
using Varia.Backend.BigQuery;
using Varia.Backend.Protocol;

namespace Varia.Backend.Network;

/// <summary>What the backend reaches over the network, each with its own route (Tools › Options › Environment › Network).</summary>
internal enum NetworkUse { BigQuery, BigQueryStorage, Entra }

/// <summary>
/// How one use reaches the network (docs/network.md). System: .NET's system proxy (HttpClient.DefaultProxy), the route
/// before main configures one. Direct: no proxy. Manual: <see cref="Proxy"/> except for hosts on <see cref="Bypass"/>.
/// Automatic: what main's Chromium resolved for the use's endpoint (PAC, WPAD, the desktop's settings), <see cref="Proxy"/>
/// null for direct; it covers the use's own service hosts (<see cref="NetworkRoutes.InScope"/>), and any other host (a
/// workload identity's token URL) takes the system proxy, as before.
/// </summary>
internal sealed record ProxyRoute(string Mode, Uri? Proxy = null, IReadOnlyList<string>? Bypass = null)
{
    public static readonly ProxyRoute System = new("system");
}

/// <summary>
/// The routes main last sent (network.configure), read on every request, so a change applies to the next request without
/// rebuilding clients; connections that are open keep the route they were opened through until they close. Cloud instance
/// metadata and loopback addresses never take a proxy, whatever the route. Nothing here is logged: proxy addresses and the
/// proxy password stay in memory.
/// </summary>
internal sealed class NetworkRoutes
{
    public const int MaxProxyChars = 512, MaxBypassEntries = 1024, MaxBypassEntryChars = 253, MaxUserChars = 256, MaxPasswordChars = 1024;
    public static readonly string[] Modes = ["system", "direct", "manual", "automatic"];
    private static readonly string[] Schemes = ["http", "https", "socks4", "socks5"];

    /// <summary>The routes every production client reads.</summary>
    public static readonly NetworkRoutes Shared = new();

    /// <summary>Each use's service endpoint: the system proxy for these is one the proxy sign-in may be offered to.</summary>
    private static readonly Uri[] Endpoints = [new("https://bigquery.googleapis.com/"), new("https://bigquerystorage.googleapis.com/"), new("https://login.microsoftonline.com/")];

    private volatile Snapshot current = new(new Dictionary<NetworkUse, ProxyRoute>(), null, null, false);

    /// <summary><paramref name="For"/> is the proxy the sign-in was saved for; null offers it to the proxies routes and the system name.</summary>
    private sealed record Snapshot(IReadOnlyDictionary<NetworkUse, ProxyRoute> Routes, NetworkCredential? User, Uri? For, bool Integrated);

    /// <summary>.NET's system proxy (the checks give their own): the system route, Automatic's other hosts, and the
    /// credentials an environment proxy's address carries.</summary>
    internal Func<IWebProxy> System { get; init; } = () => HttpClient.DefaultProxy;

    public ProxyRoute RouteFor(NetworkUse use) => current.Routes.TryGetValue(use, out var route) ? route : ProxyRoute.System;

    /// <summary>
    /// What a proxy's challenge is answered with: the proxy sign-in, offered only to a proxy a route names or the system's
    /// proxy for a use's endpoint (never to any proxy that asks); else the credentials the system proxy has for that proxy
    /// (an environment proxy's <c>user:password@</c>); else, with the integrated sign-in on, the signed-in user, to Negotiate,
    /// Kerberos and NTLM only; else nothing, and the 407 stands.
    /// </summary>
    internal NetworkCredential? CredentialFor(Uri proxy, string authType)
    {
        var snapshot = current;
        if (snapshot.User is { } user && Offered(snapshot, proxy)) return user;
        var system = System().Credentials?.GetCredential(proxy, authType);
        if (system is not null && !ReferenceEquals(system, CredentialCache.DefaultNetworkCredentials)) return system;
        // Only the schemes that sign in without a password: never Basic or Digest, nor a SOCKS proxy's user name and password.
        var integrated = authType.Equals("Negotiate", StringComparison.OrdinalIgnoreCase) || authType.Equals("NTLM", StringComparison.OrdinalIgnoreCase) || authType.Equals("Kerberos", StringComparison.OrdinalIgnoreCase);
        return snapshot.Integrated && integrated ? CredentialCache.DefaultNetworkCredentials : null;
    }

    bool Offered(Snapshot snapshot, Uri proxy)
    {
        static bool Same(Uri? a, Uri b) => a is not null && a.Scheme == b.Scheme && a.IdnHost.Equals(b.IdnHost, StringComparison.OrdinalIgnoreCase) && a.Port == b.Port;
        // A sign-in saved for one proxy goes to that proxy alone, whatever a PAC script or the system names.
        if (snapshot.For is { } bound) return Same(bound, proxy);
        if (snapshot.Routes.Values.Any(route => Same(route.Proxy, proxy))) return true;
        var system = System();
        return Endpoints.Any(endpoint => !system.IsBypassed(endpoint) && Same(system.GetProxy(endpoint), proxy));
    }

    /// <summary>A proxy for one use, as HttpClient handlers take it.</summary>
    public IWebProxy ProxyFor(NetworkUse use) => new RoutedProxy(this, use);

    /// <summary>network.configure: validates everything first, so an invalid request changes nothing.</summary>
    public NetworkConfigureResult Apply(NetworkConfigureArgs args)
    {
        if (args.Routes is null) throw Invalid("Routes are required.");
        var routes = new Dictionary<NetworkUse, ProxyRoute>
        {
            [NetworkUse.BigQuery] = Parse(args.Routes.BigQuery, "bigQuery"),
            [NetworkUse.BigQueryStorage] = Parse(args.Routes.BigQueryStorage, "bigQueryStorage"),
            [NetworkUse.Entra] = Parse(args.Routes.Entra, "entra")
        };
        var credentials = args.Credentials;
        if (credentials is not null && (credentials.User is { Length: > MaxUserChars } || credentials.Password is { Length: > MaxPasswordChars }))
            throw Invalid($"A proxy user name is at most {MaxUserChars} characters and a password at most {MaxPasswordChars}.");
        Uri? bound = null;
        if (credentials?.Proxy is { } text) bound = ParseProxy(text) ?? throw Invalid($"The proxy sign-in's proxy must be an http, https, socks4 or socks5 address, at most {MaxProxyChars} characters.");
        var user = string.IsNullOrEmpty(credentials?.User) ? null : UserCredential(credentials.User, credentials.Password ?? "");
        current = new Snapshot(routes, user, user is null ? null : bound, credentials?.Integrated == true);
        return new NetworkConfigureResult(true);
    }

    /// <summary>DOMAIN\user signs in to a Windows proxy's domain; anything else is the user name as typed.</summary>
    internal static NetworkCredential UserCredential(string user, string password)
    {
        var slash = user.IndexOf('\\');
        return slash > 0 && slash < user.Length - 1 ? new NetworkCredential(user[(slash + 1)..], password, user[..slash]) : new NetworkCredential(user, password);
    }

    static ProxyRoute Parse(NetworkRouteArgs? route, string name)
    {
        if (route?.Mode is not { } mode || !Modes.Contains(mode, StringComparer.Ordinal)) throw Invalid($"The {name} route needs a mode: system, direct, manual or automatic.");
        if (mode is "system" or "direct")
        {
            if (route.Proxy is not null || route.Bypass is not null) throw Invalid($"The {name} route's {mode} mode takes no proxy.");
            return new ProxyRoute(mode);
        }
        Uri? proxy = null;
        if (route.Proxy is { } text) proxy = ParseProxy(text) ?? throw Invalid($"The {name} route's proxy must be an http, https, socks4 or socks5 address with a host and an optional port, at most {MaxProxyChars} characters.");
        else if (mode == "manual") throw Invalid($"The {name} route's manual mode needs a proxy.");
        var bypass = route.Bypass ?? [];
        if (mode == "automatic" && bypass.Count > 0) throw Invalid($"The {name} route's automatic mode takes no bypass list.");
        if (bypass.Count > MaxBypassEntries || bypass.Any(entry => string.IsNullOrWhiteSpace(entry) || entry.Length > MaxBypassEntryChars))
            throw Invalid($"A bypass list holds at most {MaxBypassEntries} entries of 1 to {MaxBypassEntryChars} characters.");
        return new ProxyRoute(mode, proxy, [.. bypass.Select(entry => entry.Trim())]);
    }

    public const int DefaultSocksPort = 1080;

    /// <summary>A proxy address: one of the schemes .NET's handler speaks, a host, an optional port and nothing else (no
    /// user name in it: the sign-in fields carry that).</summary>
    internal static Uri? ParseProxy(string text)
    {
        if (text.Length is 0 or > MaxProxyChars || !Uri.TryCreate(text, UriKind.Absolute, out var uri)) return null;
        if (!Schemes.Contains(uri.Scheme, StringComparer.Ordinal) || uri.Host.Length == 0 || uri.UserInfo.Length > 0 || uri.PathAndQuery is not ("/" or "") || uri.Fragment.Length > 0) return null;
        // A SOCKS address without a port has none to .NET (-1), which fails every request: 1080, as Chromium reads it.
        return uri.Port < 0 ? new UriBuilder(uri) { Port = DefaultSocksPort }.Uri : uri;
    }

    /// <summary>Whether <paramref name="host"/> is one of the use's own service hosts, which an automatic route covers.</summary>
    internal static bool InScope(NetworkUse use, string host) => use switch
    {
        NetworkUse.BigQuery => Under(host, "googleapis.com") || Under(host, "google.com"),
        NetworkUse.BigQueryStorage => Under(host, "googleapis.com"),
        NetworkUse.Entra => Under(host, "microsoftonline.com") || Under(host, "microsoftonline.us") || Under(host, "chinacloudapi.cn") || Under(host, "microsoftonline.cn") || Under(host, "windows.net")
            || Under(host, "login.microsoft.com"),
        _ => false
    };

    static bool Under(string host, string domain) =>
        host.Equals(domain, StringComparison.OrdinalIgnoreCase) || host.EndsWith("." + domain, StringComparison.OrdinalIgnoreCase);

    /// <summary>A manual route's bypass list: a host, a <c>*.domain</c> or <c>.domain</c> suffix (the domain itself too), an
    /// address, or <c>&lt;local&gt;</c> for names without a dot, as Windows and Chromium read them.</summary>
    internal static bool Bypassed(IReadOnlyList<string> bypass, string host)
    {
        foreach (var entry in bypass)
        {
            var rule = entry.Trim();
            if (rule.Length == 0) continue;
            if (rule.Equals("<local>", StringComparison.OrdinalIgnoreCase)) { if (!host.Contains('.') && !host.Contains(':')) return true; continue; }
            // A port on the rule is ignored: the list names hosts. An IPv6 address carries one only after its brackets.
            var colon = rule.LastIndexOf(':');
            if (rule.StartsWith('[')) { var close = rule.IndexOf(']'); if (close > 0) rule = rule[1..close]; }
            else if (colon > 0 && rule.IndexOf(':') == colon && int.TryParse(rule.AsSpan(colon + 1), out _)) rule = rule[..colon];
            if (rule.StartsWith("*.", StringComparison.Ordinal)) rule = rule[1..];
            if (rule.StartsWith('.')) { var rest = rule[1..]; if (rest.Contains('*') ? Wildcard("*." + rest, host) || Wildcard(rest, host) : Under(host, rest)) return true; continue; }
            if (rule.Contains('*')) { if (Wildcard(rule, host)) return true; continue; }
            if (host.Equals(rule, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    /// <summary>
    /// Whether <paramref name="host"/> matches <paramref name="pattern"/>, where <c>*</c> is any run of characters, case
    /// ignored. It never throws, unlike a regex with a timeout, which a handler would read as "no proxy".
    /// </summary>
    internal static bool Wildcard(string pattern, string host)
    {
        int p = 0, h = 0, star = -1, resume = 0;
        while (h < host.Length)
        {
            if (p < pattern.Length && pattern[p] == '*') { star = p++; resume = h; }
            else if (p < pattern.Length && char.ToUpperInvariant(pattern[p]) == char.ToUpperInvariant(host[h])) { p++; h++; }
            else if (star >= 0) { p = star + 1; h = ++resume; }
            else return false;
        }
        while (p < pattern.Length && pattern[p] == '*') p++;
        return p == pattern.Length;
    }

    /// <summary>Hosts no route sends through a proxy: cloud instance metadata (plain http answering with credentials) and
    /// this computer (a managed identity's local endpoint, the BigQuery emulator).</summary>
    static readonly IPAddress ComputeMetadataV6 = IPAddress.Parse("fd20:ce::254");

    internal static bool AlwaysDirect(Uri destination)
    {
        if (MetadataDirectProxy.IsMetadata(destination) || destination.IsLoopback) return true;
        // Other spellings of the same hosts: a trailing dot, or an IPv4 address inside IPv6.
        var host = destination.IdnHost.TrimEnd('.');
        if (host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase)
            || host.Equals("metadata.google.internal", StringComparison.OrdinalIgnoreCase)) return true;
        if (IPAddress.TryParse(host.Trim('[', ']'), out var address))
        {
            if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
            // Compute Engine's IPv6 metadata address too.
            return IPAddress.IsLoopback(address) || address.ToString().StartsWith("169.254.", StringComparison.Ordinal) || address.Equals(ComputeMetadataV6);
        }
        return false;
    }

    static RequestException Invalid(string message) => new("INVALID_PARAMS", message);
}

/// <summary>One use's proxy as an <see cref="IWebProxy"/>: its route is read on every request.</summary>
internal sealed class RoutedProxy(NetworkRoutes routes, NetworkUse use) : IWebProxy
{
    private readonly LiveCredentials credentials = new(routes);

    public NetworkUse Use => use;

    /// <summary>One object for the proxy's lifetime that asks the routes on every challenge (<see cref="NetworkRoutes.CredentialFor"/>):
    /// a handler reads its proxy's credentials once, when it is made, so a changed sign-in must not need a new handler.</summary>
    public ICredentials? Credentials { get => credentials; set { } }

    private sealed class LiveCredentials(NetworkRoutes routes) : ICredentials
    {
        public NetworkCredential? GetCredential(Uri uri, string authType) => routes.CredentialFor(uri, authType);
    }

    public Uri? GetProxy(Uri destination)
    {
        if (NetworkRoutes.AlwaysDirect(destination)) return null;
        var route = routes.RouteFor(use);
        return route.Mode switch
        {
            "direct" => null,
            "manual" => NetworkRoutes.Bypassed(route.Bypass ?? [], destination.IdnHost) ? null : route.Proxy,
            "automatic" => NetworkRoutes.InScope(use, destination.IdnHost) ? route.Proxy : SystemProxy(destination),
            _ => SystemProxy(destination)
        };
    }

    public bool IsBypassed(Uri host) => GetProxy(host) is null;

    Uri? SystemProxy(Uri destination)
    {
        var system = routes.System();
        if (system.IsBypassed(destination)) return null;
        var proxy = system.GetProxy(destination);
        // Some platforms answer the destination itself for "no proxy".
        return proxy is null || proxy == destination ? null : proxy;
    }
}
