# Network and proxies

Tools › Options › Environment › Network decides how Varia SQL Manager reaches services on the internet: BigQuery (its
REST API and Google's sign-in and token endpoints), BigQuery Storage Read (gRPC over HTTP/2), Microsoft Entra sign-in,
and update checks. SQL Server connections are TCP to the server and never use a proxy. docs/settings.md lists the
settings themselves.

## Routes

**Proxy** is the default route for all four uses; each use's own setting under **Per use** can override it:

- **Automatic (system settings)**, the default. For update checks, Chromium follows the system's settings (PAC scripts,
  WPAD, and on Linux the desktop's settings or `HTTPS_PROXY`/`NO_PROXY`). For the backend's uses, main asks Chromium for
  the use's endpoint (`bigquery.googleapis.com`, `bigquerystorage.googleapis.com`, `login.microsoftonline.com`) and the
  backend uses that answer for the use's own service hosts: Google's for BigQuery, and Entra's in each cloud
  (`NetworkRoutes.InScope`). Any other host, such as a workload identity federation's token URL, takes .NET's system
  proxy. If Chromium gives no usable answer, the whole use falls back to .NET's system proxy. Chromium's answers are
  reused for 30 seconds. After that, the next connection asks again, and so does resuming from sleep. An answer that
  takes more than 4 seconds counts as no usable answer. The backend takes only the first proxy of a list, Chromium's or
  the system's: a PAC answer such as `PROXY a:8080; DIRECT` does not fall back to the next entry when `a` is down.
- **None (connect directly)**: no proxy.
- **Proxy server below**: the **Proxy server** (`http://`, `https://`, `socks4://` or `socks5://`, plus host and port;
  `http` when no scheme is given), except for hosts on **Bypass proxy for**. That list is separated by semicolons and
  takes host names, `*.domain` or `.domain` (the domain and its subdomains), addresses, and `<local>` for names
  without a dot; a port on an entry is ignored. Update checks read the list the same way. A SOCKS server without a port
  uses 1080. If the server field is empty, this choice behaves as Automatic.

Whatever the route, nothing sends cloud instance metadata (169.254.x, `metadata.google.internal`, `fd00:ec2::254`,
`fd20:ce::254`) or loopback addresses through a proxy, however they are spelled: they answer with credentials, or they
are this computer. Managed identity sign-in never uses a proxy at all.

A change applies to the next request: a request to a different proxy opens a new connection. A changed sign-in reaches
a connection already open to the same proxy when that connection closes (Entra's within five minutes).

## Proxy sign-in

- **Sign in to the proxy as the signed-in user** (default on): BigQuery and Entra answer a proxy's Negotiate, Kerberos
  or NTLM challenge as the user signed in to the computer. They answer no other challenge: not Basic, Digest or SOCKS.
- **Proxy sign-in**: a user name (`DOMAIN\user` names a Windows domain) and password for a proxy that asks for them.
  Save and Remove act at once, not on OK. Only main reads the sign-in. It is stored as operating-system-protected
  ciphertext in `proxy-credentials.json` in the user-data folder, sealed with a check over the plaintext, never in
  `settings.json`. Without a key store (Linux with no keyring) it is kept in memory until Varia quits. A file that does
  not decrypt to a sealed sign-in is quarantined, and Options says so; one that waits for a locked key store can still
  be removed, and one another program holds is read again at the next connection. If its file cannot be deleted, Remove fails and the sign-in stays in force, as it would come back at the
  next start.
- **The sign-in is for one proxy**: the Proxy server typed when it was saved, if a route uses Proxy server below then.
  The backend answers that proxy alone with it (scheme, host and port), whatever a route, a PAC script or the system names, and main does not send it at all while a route on Proxy
  server below names another proxy (`signInApplies`). A saved password moves to another proxy only when it is typed
  again, so changing Proxy server never sends it elsewhere, and Options says when the sign-in is not sent to the Proxy
  server shown. A sign-in saved while no route uses Proxy server below answers the proxies the routes name (Chromium's
  answer on Automatic) and the system proxy for a use's own endpoint. A changed user name needs its password typed.
- **Which credentials answer a proxy**, in order: the proxy sign-in, as above; then a user name and password in the
  system proxy's own address (`HTTPS_PROXY=http://user:pw@host`); then the signed-in user, when that setting is on.
- **Update checks** run in Chromium, which answers Negotiate and NTLM challenges itself. Electron does not pass a
  main-process fetch's proxy sign-in prompt to the app, so a proxy that wants a user name and password fails update checks
  with the `proxyAuth` error (docs/updates.md).

## How it works

- Main (`src/main/network-proxy.ts`, `NetworkProxy`) builds `network.configure` (docs/ipc.md) from the settings,
  Chromium's answers (a `varia-network` session that follows the system's settings) and the sign-in. It sends this to
  each backend generation when the generation becomes ready, when the settings or the sign-in change, and before every
  `bigquery.account` and `bigquery.projects`, and every `connections.connect` and `connections.databases` for BigQuery or
  Entra authentication (`usesNetworkRoutes`). Those requests wait up to 8 seconds for a backend that is starting to apply
  its routes, so the first connection never goes out on the routes from before the settings were applied. Other SQL
  Server connections never wait, and nothing waits for a backend that has failed or stopped. Of the settings, only a network setting's change
  makes main ask Chromium again.
- The backend (`backend/Varia.Backend/Network/NetworkRoutes.cs`) holds the routes in memory and reads them on every
  request through one `RoutedProxy` per use. The BigQuery REST client factory (`MetadataSafeHttpClientFactory`), the
  Storage Read channel (`GrpcStorageRead.Handler`) and the clients shared by MSAL and Azure.Identity (`EntraHttp`) all
  take one. `EntraHttp` is shaped as MSAL's own clients: its WS-Trust clients (AD FS) never follow a redirect and send
  the signed-in user only for Integrated sign-in, and every MSAL client caps a response at 1 MiB and waits at most
  100 s. Azure.Identity's transport is shaped as Azure.Core's own: no server credentials, so nothing answers a server's
  NTLM challenge as the signed-in user, and no redirects.
  Each proxy's credentials are a single object that answers each challenge with the sign-in configured at that moment,
  because a handler reads its proxy's credentials only once. Managed identity has its own client (`ManagedIdentityHttp`),
  which never uses a proxy: its endpoints are on this computer, at the instance metadata address or on a Service Fabric
  node. Default sign-in's managed identity step goes on Azure.Identity's transport, where those endpoints are direct
  except a Service Fabric node's; on a Service Fabric node (`IDENTITY_SERVER_THUMBPRINT` set), Default sign-in keeps
  Azure.Identity's own client and the system proxy, as only that client pins the cluster's certificate
  (`DefaultTakesEntraRoute`).
- Update checks set their own session's proxy (`updaterProxyConfig`: `system`, `direct` or `fixed_servers`, with the
  Bypass list as Chromium rules from `chromiumBypass`) and wait for the latest one before each request.
- Nothing logs a proxy address, a bypass list or the sign-in. `network.configure` can carry the proxy password, so it
  is a sensitive request.

## Checks

- `tests/network-proxy.test.ts`: normalizing addresses and agreeing with the setting's pattern, Chromium's answers,
  override precedence, the params, which requests wait, the update session's proxy, the sender (generations, waits, a
  failed backend, staleness, retries), the sign-in store (ciphertext, a restart, session-only storage, a tampered file, a
  file that cannot be deleted) and text settings in Options.
- `NetworkChecks` (offline .NET suite `Network`): `network.configure`'s bounds, each mode's choice of proxy, bypass
  rules, Automatic's scope, metadata and loopback, which credentials answer which proxy and challenge, the clients'
  wiring (including MSAL's factory and every Entra authority host in scope), and a real local proxy that
  receives CONNECT and a Basic 407 answered with a sign-in set after the client was made.
