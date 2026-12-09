# Remote SSIS Execution Host (`VariaRemoteHostService`)

`Varia.SsisRemoteHost` (`VariaRemoteHostService`) is an **opt-in standalone Windows host service** that lets Varia SQL Manager on **macOS, Linux, or SSIS-less Windows workstations** execute, validate, refresh metadata, test Windows-only connections (OLE DB, ACE/Excel, COM), discover installed SSIS extensions and icons, and edit 3rd-party custom extensions on a paired Windows host running native Microsoft `ManagedDTS` (`15.0` / `16.0` / `17.0`).

Varia never embeds or exposes a custom SSH server, and `Varia.SsisRemoteHost` is never bundled inside Varia Desktop installers or auto-updates. It ships strictly as a separate optional Windows GitHub Release archive (`varia-remote-host-<version>-win-x64.zip`) that includes a self-sufficient `ssis-host/Varia.SsisHost.exe` copy so it can run on headless Windows servers without Varia Desktop installed.

---

## Security & Trust Model

- **Explicit execution authority:** Pairing a client certificate grants that client **full SSIS execution authority as the Windows identity running `Varia.SsisRemoteHost`**. Only pair trusted workstations and treat `allowExecuteProcess: false` as a defense-in-depth convenience guard (not an isolation sandbox against arbitrary Script Tasks or COM components).
- **Hard refusal of `NT AUTHORITY\SYSTEM`:** `Varia.SsisRemoteHost` checks its process identity at startup and refuses to run as `LocalSystem` (`NT AUTHORITY\SYSTEM`, exit code `3`). Always run either in User-Session mode under your own developer account or as a Windows Service under an explicit low-privilege domain/local user or Group Managed Service Account (gMSA).
- **Workspace Trust gate on client:** Varia Desktop refuses to dispatch execution, validation, metadata refresh, connection tests, or extension edits to any remote host from an untrusted (**Restricted Mode**) workspace.
- **Zero translation on remote Windows:** Unlike the local `.NET` cross-platform engine (`Varia.Ssis.Engine`), `VariaRemoteHostService` passes staged packages directly to native `Varia.SsisHost.exe` (`net48`) with zero OLE DB → `SqlClient` translation.
- **DPAPI `UserKey` security boundary:** Packages using `EncryptSensitiveWithUserKey` (`ProtectionLevel=1`), `EncryptAllWithUserKey` (`ProtectionLevel=4`), or omitted default `ProtectionLevel` remain rejected fail-closed on **Tier 2A embedded streaming** and all **service-hosted remote RPCs** (`validate`, `execute`, `metadataRefresh`, `extensionInspect`). Only **Tier 2B verified Windows Server RDS RemoteApp** (where `Varia.SsisHost.exe` launches inside the authenticated Windows AD user's own RDS session and passes exact SID verification on the ACL'd Named Pipe) may opt into `allowUserKey: true` over the mTLS session payload (never written to `.rdp` files or logs), with strict no-downgrade DPAPI preservation on save and clear secret-scrubbed DPAPI mismatch errors (`0x8009000B`) when opened under a different account or non-roaming key. For portable team execution, prefer `EncryptSensitiveWithPassword` (unlocked via Varia's OS-encrypted vault) or `DontSaveSensitive`.

---

## Host Installation Modes

Download and extract `varia-remote-host-<version>-win-x64.zip` on the Windows host (which must have SQL Server Integration Services `15.0` / `16.0` / `17.0` installed).

### 1. User-Session Auto-Start Mode (Personal Dev Workstation)

Runs under your logged-in Windows user account (`mode: "userSession"`):

- **Zero Admin UAC required for loopback binding** (`127.0.0.1:47921`, ideal with the optional OS-`ssh` tunnel). Binding a LAN IP requires setting `allowLanBind: true` and creating a one-time Windows Firewall inbound rule.
- Inherits **1-hop Windows Integrated Authentication (`SSPI`/Kerberos)** to SQL Server and `SSISDB`, user network shares, user-installed drivers, and interactive desktop access for **Tier 2A** embedded WinForms streaming.

Install from **Tools › Options › SQL Server Integration Services › Remote Execution Host** on Windows, or via CLI:

```powershell
# Register a per-user Windows Task Scheduler logon task (schtasks.exe /SC ONLOGON /RL LIMITED)
.\Varia.SsisRemoteHost.exe --install-user-session [--policy C:\path\to\remote-host.policy.json]

# Or run interactively in the current console
.\Varia.SsisRemoteHost.exe --serve [--policy C:\path\to\remote-host.policy.json]

# Remove the logon task
.\Varia.SsisRemoteHost.exe --uninstall-user-session
```

### 2. Windows Service Mode (Unattended Workstation or Team Runner)

Runs unattended in Session 0 even when no user is logged in (`mode: "windowsService"`):

- Configure with `--account <DOMAIN\user>` (preserving 1-hop Windows Auth/Kerberos on a dedicated box; multi-hop Kerberos delegation requires standard Active Directory Constrained Delegation) or a dedicated low-privilege service account / gMSA (`DOMAIN\svc_ssis$`).
- **Hard-refuses `NT AUTHORITY\SYSTEM`.**
- Because Session 0 has no interactive `WinSta0` desktop, **Tier 1 Reflected Extension Editing** works natively while **Tier 2A** embedded WinForms streaming is unavailable (and **Tier 2B** requires verified Windows Server RDS / `TSAppAllowList`).

```powershell
# Install as a Windows Service under a dedicated user or gMSA (never LocalSystem)
.\Varia.SsisRemoteHost.exe --install-service --account DOMAIN\svc_ssis$ --policy C:\ProgramData\Varia\remote-host.policy.json

# Check status and detected SSIS runtime capabilities
.\Varia.SsisRemoteHost.exe --status --policy C:\ProgramData\Varia\remote-host.policy.json

# Uninstall the Windows Service
.\Varia.SsisRemoteHost.exe --uninstall-service
```

---

## Transport, Pairing & PKI Lifecycle

### Direct TLS 1.3 + Mutual TLS (mTLS) over HTTP/2

`Varia.SsisRemoteHost` serves Kestrel **TLS 1.3 + mandatory mTLS** over HTTP/2, exposing authenticated management endpoints (`GET /v2/health`, `GET /v2/capabilities`, `POST /v2/renew`), out-of-band pairing (`POST /v2/pair`; `/pair` and `/renew` are retained as backwards-compatible aliases), RemoteApp handoff endpoints (`POST /v2/winforms/remoteapp/sessions`, `POST /v2/winforms/remoteapp/await`), and bidirectional binary session streams (`POST /v2/session?band=<15.0|16.0|17.0>`, `Content-Type: application/x-varia-protocol-v2`) carrying intact Protocol v2 MessagePack frames with zero protocol translation:

- **Per-connection TLS handshake enforcement:** Kestrel configures a per-connection `ServerOptionsSelectionCallback` that rejects `cert == null` at TLS handshake time whenever pairing is disarmed.
- **Fail-closed route middleware:** Unconditional ASP.NET Core authentication middleware requires a valid, non-revoked pinned client certificate on every non-`/v2/pair` route (preventing reuse of an unauthenticated HTTP/2 connection opened while pairing was temporarily armed). `/v2/pair` (and `/pair`) returns `404` whenever disarmed.

### Out-of-Band Single-Use Pairing (`varia-pair://`)

1. On the Windows host, click **Generate Pairing Code** in **Tools › Options › SQL Server Integration Services › Remote Execution Host**, or run:
   ```powershell
   .\Varia.SsisRemoteHost.exe --pair [--ttl-minutes 15] [--policy C:\path\to\remote-host.policy.json]
   ```
   This emits a single-use URI: `varia-pair://<host>:<port>?fp=<sha256>&token=<192-bit base64url>` (default `15`-minute TTL, configurable `1`–`60` minutes, constant-time token comparison, auto-burned after 5 failed attempts, per-IP rate limited).
2. On your macOS, Linux, or Windows Varia Desktop client, open **SSIS Studio › Remote Execution Hosts…** (`Tools › SSIS Remote Execution Hosts…`), switch to **Pair New Host**, choose **Direct mTLS** or **Hardened OS-ssh Loopback Tunnel**, paste the URI, and click **Pair & Verify Host**.
3. Varia Desktop generates an ECDSA P-256 keypair in memory, pins the host's SHA-256 TLS certificate fingerprint on **both** `/v2/pair` and every subsequent mTLS connection, and submits a CSR.
4. `Varia.SsisRemoteHost` **strips all client-supplied CSR extensions** and issues a leaf client certificate strictly forcing `CA=false`, `EKU=clientAuth`, and bounded validity `<= 180 days`.
5. Varia Desktop seals the client private key strictly via OS credential storage (`safeStorageCipher`), failing closed whenever a secure OS keyring is unavailable (never falling back to plaintext or `basic_text`).

### Renewal & Instant Revocation

- Renew expiring certificates from **Remote Execution Hosts… › Renew Cert** (over the authenticated `POST /v2/renew` mTLS endpoint).
- Revoke a compromised or retired client immediately on the host (hot-reloaded without restarting the service):
  ```powershell
  .\Varia.SsisRemoteHost.exe --revoke-client <64-char-sha256-thumbprint> [--policy C:\path\to\remote-host.policy.json]
  ```

### Optional OS-`ssh` Bastion Loopback Tunnel (Zero LAN Firewall Ports)

For hosts behind a corporate SSH bastion or already running Windows OpenSSH Server (`AllowTcpForwarding yes`), select **Hardened OS-ssh Loopback Tunnel** in **Remote Execution Hosts…**:

- Keep `Varia.SsisRemoteHost` bound strictly to loopback (`"bindAddress": "127.0.0.1"`, `"allowLanBind": false`) with zero inbound LAN firewall rules.
- Varia Desktop invokes the client OS's absolute `ssh` binary directly via `spawn` (`shell: false`, `windowsHide: true`, scrubbed environment, rejecting any `host`/`user` starting with `-` or containing whitespace/control characters) with hardened flags (`buildHardenedSshArgs`):
  ```text
  ssh -N -T -o BatchMode=yes -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes \
      -o ClearAllForwardings=yes -o ForwardAgent=no -o ForwardX11=no -o PermitLocalCommand=no \
      -o ControlMaster=no -o ControlPath=none -o ControlPersist=no -o IdentitiesOnly=yes \
      -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=15 \
      -p <sshPort> -L 127.0.0.1:<ephemeral>:127.0.0.1:<remotePort> -- <user>@<host>
  ```
- Full TLS 1.3 + mTLS and SHA-256 server fingerprint pinning remain enforced end-to-end inside the forwarded tunnel, and active `ssh` tunnel child processes tear down cleanly on disconnect and app `will-quit`.

---

## Policy Configuration (`remote-host.policy.json`)

Default location: `%LOCALAPPDATA%\Varia\RemoteHost\remote-host.policy.json` (override with `--policy <path>`).

```json
{
  "bindAddress": "127.0.0.1",
  "port": 47921,
  "mode": "userSession",
  "allowLanBind": false,
  "allowedRoots": [
    "D:\\SsisData\\Staging",
    "D:\\SsisData\\Archive"
  ],
  "maxConcurrentRuns": 2,
  "maxStagedPayloadBytes": 67108864,
  "maxRunDurationSeconds": 1800,
  "idleTimeoutSeconds": 300,
  "allow32BitRuntime": false,
  "allowRemoteWinForms": false,
  "allowExecuteProcess": false,
  "allowPrivateTargetHosts": false,
  "blockedTargetHosts": [],
  "mappedUserSid": "S-1-5-21-1234567890-123456789-123456789-1001",
  "clientUserSidMap": {},
  "remoteAppAlias": "VariaSsisHost",
  "rdpHost": "rds-ssis-01.corp.example",
  "rdpPort": 3389
}
```

| Field | Default | Bounds / Notes |
| --- | --- | --- |
| `bindAddress` | `"127.0.0.1"` | Non-loopback addresses are rejected unless `allowLanBind` is `true`. |
| `port` | `47921` | TCP port (`0`–`65535`). |
| `mode` | `"userSession"` | `"userSession"` or `"windowsService"`. |
| `allowLanBind` | `false` | Must be explicitly `true` to bind a non-loopback interface. |
| `allowedRoots` | `[]` | Canonical realpath containment roots for host-side file connection tests and file access (`allowedFileRoots` accepted as an alias). Rejects `..`, device paths (`\\?\`, `\\.\`), NTFS ADS (`:`), and symlink/junction escapes (including dangling links). |
| `maxConcurrentRuns` | `2` | `1`–`16`; enforced per host by the frame-aware `RemoteSessionBridge`. |
| `maxStagedPayloadBytes` | `67108864` (64 MiB) | `1024`–`67108864`; bounds staged package/project payloads and ephemeral file sync. |
| `maxRunDurationSeconds` | `1800` (30 min) | `1`–`86400`; cancels and terminates overdue sessions. |
| `idleTimeoutSeconds` | `300` (5 min) | `1`–`86400`; reclaims idle session bridges and child `Varia.SsisHost.exe` processes. |
| `allow32BitRuntime` | `false` | Advertises whether 32-bit SSIS runtime execution is permitted on this host. |
| `allowRemoteWinForms` | `false` | Opt-in gate for Tier 2 remote WinForms editing (2A PNG-tile stream / 2B RDS RemoteApp). |
| `allowExecuteProcess` | `false` | Defense-in-depth policy flag passed to child `Varia.SsisHost.exe` via trusted environment config. |
| `allowPrivateTargetHosts` | `false` | Controls whether `ConnectionTestHandler` permits non-metadata private targets (`blockedTargetHosts` always take precedence). |
| `blockedTargetHosts` | `[]` | Explicit hostname/IP denylist for remote `ConnectionTestHandler` probes. |
| `mappedUserSid` | `null` | Specific Windows user SID (`S-1-5-21-...`) required for Tier 2B RDS RemoteApp Named Pipe verification. Strictly rejects `Everyone` (`S-1-1-0`), `Authenticated Users` (`S-1-5-11`), `SYSTEM` (`S-1-5-18`), and built-in groups. |
| `clientUserSidMap` | `{}` | Optional per-client map of `64-char SHA-256 client cert thumbprint` → specific `S-1-5-21-...` Windows user SID for multi-user RDS hosts (overrides `mappedUserSid`). |
| `remoteAppAlias` / `rdpHost` / `rdpPort` | `"VariaSsisHost"` / `null` / `3389` | Published Windows Server RDS `TSAppAllowList` RemoteApp alias and RDP endpoint for Tier 2B. |
| `ssisHostExecutablePath` | `ssis-host\Varia.SsisHost.exe` | Optional explicit path override to `Varia.SsisHost.exe` (defaults to the bundled `ssis-host\Varia.SsisHost.exe` beside `Varia.SsisRemoteHost.exe`). |
| `dataDirectory` | `%LOCALAPPDATA%\Varia\RemoteHost` | Directory storing the host TLS keypair, paired/revoked client registry, and `<DataDirectory>\audit.jsonl`. |

---

## Process Containment, DNS-SSRF Protection & Audit Logging

- **1-Session-to-1-Job-Object isolation:** Each open `/v2/session` HTTP/2 stream spawns one dedicated `Varia.SsisHost.exe` bound to its own `WindowsJobObject` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`). Client disconnect, cancellation, or timeout terminates only that session's Job Object (including any Tier B `ScriptProxy` child processes) without affecting concurrent sessions.
- **Frame-aware proxy & memory zeroing:** `RemoteSessionBridge` inspects outer Protocol v2 headers to enforce payload, concurrency, and duration quotas and zeroes sensitive frame buffers via `CryptographicOperations.ZeroMemory`. Decrypted packages and credentials stay in memory (`StageStore`) and never persist to disk.
- **TOCTOU-free DNS-SSRF protection:** Policy flags pass into child `Varia.SsisHost.exe` strictly via trusted startup environment variables (`VARIA_SSIS_REMOTE_HOST_POLICY=1`, never client-supplied RPC parameters). `ConnectionTestHandler` resolves DNS once, unwraps IPv4-mapped IPv6 addresses (`MapToIPv4()`), unconditionally rejects cloud/link-local metadata ranges (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`), and connects directly to the validated `IPAddress` (using direct `TcpClient` + `SslStream` HTTP `HEAD` probes rather than double-DNS `HttpWebRequest`).
- **Bounded in-memory chunked staging & path guards:** Staged `.dtsx` / `.ispac` payloads transfer strictly in memory (`ssisHost.stage.*` into zeroed `StageStore`, never persisted to temp files). `RemoteSessionBridge` enforces the `<= 64 MiB` `maxStagedPayloadBytes` ceiling on `ssisHost.stage.begin` / `stage.upload` and validates any supplied `relativePath` via `ValidatedRemotePolicy.ValidateConfinedRelativePath` (rejecting `..`, rooted/UNC paths, drive letters, NTFS ADS `:`, and control characters), while host-side file connections stay strictly confined to canonical `allowedRoots`.
- **Immutable audit log:** `RemoteAuditLogger` appends structured JSONL records (`<DataDirectory>\audit.jsonl`) recording UTC timestamp, client cert CN/thumbprint, remote IP, RPC method, package name, staged payload SHA-256, start/end timestamps, exit code, and cancellation reason — never logging secrets, connection strings, SQL text, or Data Viewer rows.

---

## Remote Custom Extension Editing (Tier 1 vs. Tier 2A / Tier 2B)

When editing 3rd-party SSIS tasks or Data Flow components from macOS or Linux against a paired Windows host:

| Tier | Host Requirement | How It Works | Security & Fidelity Notes |
| --- | --- | --- | --- |
| **Tier 1 · Reflected Editor (Default)** | Any `VariaRemoteHostService` (User-Session **or** Session 0 Windows Service) | Reflects runtime `TaskHost.Properties` / `IDTSCustomProperty100` (`ssisHost.extensions.inspect`), renders typed categories + Monaco code editing in Varia's native `DialogWindow`, then runs headless `SetValue`/`SetComponentProperty`, `ReinitializeMetaData()`, `Validate()`, and `SaveToXML()` (`ssisHost.extensions.applyAndValidate`). | Zero latency, Session 0 safe, wire-zeroed (`IsSensitiveRequest` + `IsSensitiveResponse`), redacts `[PasswordPropertyText]` & `EncryptionRequired`. Covers ~95–100% of Visual Studio's Properties Window, though WinForms-only code-behind pickers/OAuth popups require Tier 2. |
| **Tier 2A · Embedded PNG-Tile Stream** | `mode: "userSession"`, `allowRemoteWinForms: true`, unlocked interactive Windows desktop | Opens the native `IDtsTaskUI`/`IDtsComponentUI` modal on the host's `[STAThread]`, captures dirty-rect GDI+ PNG tiles (`<= 192 KiB` per event, JPEG fallback for photographic regions) + owned child popups, renders onto a `<canvas>` in Varia, and forwards keyboard/mouse/clipboard via wire-zeroed RPCs. | Checks `OpenInputDesktop` + `WTSQuerySessionInformation` upfront (refusing locked desktops cleanly instead of streaming black frames). Warns visibly that the modal is displayed on the host's interactive desktop. |
| **Tier 2B · Verified RDS RemoteApp** | Windows Server RDS with `TSAppAllowList`, `allowRemoteWinForms: true`, exact `mappedUserSid` or `clientUserSidMap` configured | Allocates an atomically single-use opaque `sessionId` (`60 s` TTL) over mTLS (`POST /v2/winforms/remoteapp/sessions`, with optional `allowUserKey: true` for DPAPI `UserKey` packages), writes a hardened `.rdp` file in a `0700`/`0600` temp directory (disabling drive/printer/clipboard/COM redirection, omitting secrets/`allowUserKey`, and rejecting `\r\n\0`), launches Windows App (macOS), `xfreerdp3` (Linux), or `mstsc.exe` (Windows), and correlates `Varia.SsisHost.exe --remote-winforms-session <sessionId>` over an ACL'd local Named Pipe verifying the **exact mapped Windows user SID** before streaming mutated `.dtsx` XML back on `POST /v2/winforms/remoteapp/await`. | Rejected on Windows Home and Windows Pro (where RDP disconnects the local console user). Runs inside the authenticated Windows AD user's own RDS session, enabling safe DPAPI `UserKey` (`ProtectionLevel=1/4`) WinForms round-trips with no-downgrade save checks while Tier 2A and service-hosted RPCs remain fail-closed. No bearer secret ever appears on the command line, and exact SID enforcement prevents multi-user RDS Event 4688 `sessionId` hijacking. |

When a paired host runs as a Session 0 Windows Service without RDS RemoteApp configured (`remoteWinFormsModes` is empty), the Tier 1 editor remains fully usable and disables the **Open Native WinForms Editor…** button with an explicit explanatory tooltip.
