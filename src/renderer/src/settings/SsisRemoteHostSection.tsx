import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import {
  formatSha256Fingerprint,
  type SsisLocalRemoteHostPairingCode,
  type SsisLocalRemoteHostStatus,
  type SsisRemoteHostMode
} from '../../../shared/ssis-studio/remote-hosts'
import Icon from '../Icon'
import RadioCards from '../kit/RadioCards'
import Switch from '../kit/Switch'

interface SsisRemoteHostSectionProps {
  readonly platform: string
}

function formatIsoShort(iso: string): string {
  if (!iso) return 'Unknown'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/**
 * Windows Remote Execution Host setup & administration panel mounted inside
 * `Tools › Options › SQL Server Integration Services › Remote Execution Host`.
 * All policy & pairing operations flow through strictly validated main-process IPC (`Varia.SsisRemoteHost.exe`).
 */
export function SsisRemoteHostSection({ platform }: SsisRemoteHostSectionProps) {
  const [status, setStatus] = useState<SsisLocalRemoteHostStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmRevokeThumbprint, setConfirmRevokeThumbprint] = useState<string | null>(null)
  const statusLoadedRef = useRef(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pairingCode, setPairingCode] = useState<SsisLocalRemoteHostPairingCode | null>(null)
  const [copiedKey, setCopiedKey] = useState<'uri' | 'fp' | null>(null)

  // Local policy draft state
  const [enabled, setEnabled] = useState(false)
  const [mode, setMode] = useState<SsisRemoteHostMode>('userSession')
  const [serviceAccount, setServiceAccount] = useState('')
  const [bindAddress, setBindAddress] = useState('127.0.0.1')
  const [port, setPort] = useState('47921')
  const [allowLanBind, setAllowLanBind] = useState(false)
  const [allowWinForms, setAllowWinForms] = useState(false)
  const [allowExecuteProcess, setAllowExecuteProcess] = useState(false)
  const [maxConcurrentRuns, setMaxConcurrentRuns] = useState('2')
  const [maxRunDurationSeconds, setMaxRunDurationSeconds] = useState('1800')
  const [allowedRoots, setAllowedRoots] = useState<string[]>([])
  const [newRoot, setNewRoot] = useState('')
  const [executablePath, setExecutablePath] = useState('')

  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const page = useRef<HTMLDivElement>(null)
  const rootInput = useRef<HTMLInputElement>(null)
  const acted = useRef<{ readonly from: HTMLElement; readonly otherwise?: () => HTMLElement | null | undefined } | null>(null)
  const working = busy || refreshing

  /** Before the page is disabled for an action: what has the focus gets it back afterwards, or `otherwise` once it is gone. */
  const keepFocus = (otherwise?: () => HTMLElement | null | undefined) => {
    const from = page.current?.ownerDocument.activeElement as HTMLElement | null | undefined
    acted.current = from && page.current?.contains(from) ? { from, otherwise } : null
  }
  useEffect(() => {
    if (working || !acted.current) return
    const { from, otherwise } = acted.current
    acted.current = null
    // Whoever moved on to another control meanwhile stays there.
    if (from.ownerDocument.activeElement?.matches('button, input, select, textarea, [tabindex="0"]')) return
    ;(from.isConnected && !from.matches(':disabled') ? from : otherwise?.())?.focus()
  }, [working])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const hydrateFromStatus = useCallback((next: SsisLocalRemoteHostStatus) => {
    statusLoadedRef.current = true
    setStatus(next)
    setEnabled(next.enabled)
    setMode(next.policy.mode)
    setBindAddress(next.policy.bindAddress)
    setPort(String(next.policy.port))
    setAllowLanBind(next.policy.allowLanBind)
    setAllowWinForms(next.policy.allowRemoteWinForms)
    setAllowExecuteProcess(next.policy.allowExecuteProcess)
    setMaxConcurrentRuns(String(next.policy.maxConcurrentRuns))
    setMaxRunDurationSeconds(String(next.policy.maxRunDurationSeconds))
    setAllowedRoots([...next.policy.allowedRoots])
    setExecutablePath(next.executablePath ?? '')
  }, [])

  const loadStatus = useCallback(async (opts?: { readonly preserveDrafts?: boolean }) => {
    const seq = ++requestSeqRef.current
    const isInitial = !statusLoadedRef.current
    if (isInitial) setLoading(true)
    else setRefreshing(true)
    setError('')
    try {
      const fn = window.varia?.ssisStudio?.getLocalRemoteHostStatus
      if (!fn) {
        if (!mountedRef.current || requestSeqRef.current !== seq) return
        statusLoadedRef.current = true
        setStatus({
          supported: platform === 'win32',
          reason: platform === 'win32' ? 'binary-missing' : 'windows-only',
          enabled: false,
          installed: false,
          running: false,
          pairingArmed: false,
          policy: {
            bindAddress: '127.0.0.1',
            port: 47921,
            mode: 'userSession',
            allowLanBind: false,
            allowRemoteWinForms: false,
            allowExecuteProcess: false,
            maxConcurrentRuns: 2,
            maxRunDurationSeconds: 1800,
            allowedRoots: []
          },
          pairedClients: [],
          revokedCount: 0,
          message: platform === 'win32'
            ? 'Remote Execution Host IPC is unavailable in this environment.'
            : 'Hosting Varia.SsisRemoteHost requires Windows with SQL Server Integration Services installed.'
        })
        return
      }
      const res = await fn()
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      if (!res.ok) {
        setError(res.error)
      } else if (opts?.preserveDrafts && !isInitial) {
        setStatus(res.value)
      } else {
        hydrateFromStatus(res.value)
      }
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Could not load Remote Execution Host status.')
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [hydrateFromStatus, platform])

  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  const handleSavePolicy = async () => {
    const fn = window.varia?.ssisStudio?.updateLocalRemoteHostPolicy
    if (!fn) return
    const parsedPort = Number(port)
    const parsedRuns = Number(maxConcurrentRuns)
    const parsedDuration = Number(maxRunDurationSeconds)
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError('Port must be an integer between 1 and 65535.')
      return
    }
    if (!Number.isInteger(parsedRuns) || parsedRuns < 1 || parsedRuns > 16) {
      setError('Max concurrent runs must be between 1 and 16.')
      return
    }
    if (!Number.isInteger(parsedDuration) || parsedDuration < 1 || parsedDuration > 86400) {
      setError('Max run duration must be between 1 and 86,400 seconds.')
      return
    }
    const seq = ++requestSeqRef.current
    keepFocus()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await fn({
        enabled,
        mode,
        bindAddress: bindAddress.trim() || '127.0.0.1',
        port: parsedPort,
        allowLanBind,
        allowRemoteWinForms: allowWinForms,
        allowExecuteProcess,
        maxConcurrentRuns: parsedRuns,
        maxRunDurationSeconds: parsedDuration,
        allowedRoots
      })
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      if (!res.ok) {
        setError(res.error)
      } else {
        hydrateFromStatus(res.value)
        setNotice('Saved remote-host.policy.json cleanly.')
      }
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Could not update policy.')
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setBusy(false)
      }
    }
  }

  const handlePickExecutable = async () => {
    const fn = window.varia?.ssisStudio?.pickLocalRemoteHostExecutable
    if (!fn) return
    const seq = ++requestSeqRef.current
    keepFocus()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await fn()
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      if (!res.ok) {
        setError(res.error)
      } else if (res.value) {
        hydrateFromStatus(res.value)
        setNotice('Configured Varia.SsisRemoteHost.exe cleanly.')
      }
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Could not select Varia.SsisRemoteHost.exe.')
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setBusy(false)
      }
    }
  }

  const handleInstallToggle = async (nextEnabled: boolean) => {
    const previousEnabled = enabled
    const installFn = window.varia?.ssisStudio?.installLocalRemoteHost
    const uninstallFn = window.varia?.ssisStudio?.uninstallLocalRemoteHost
    if (!status?.installed || (nextEnabled ? !installFn : !uninstallFn)) {
      setEnabled(previousEnabled)
      return
    }
    const seq = ++requestSeqRef.current
    setEnabled(nextEnabled)
    keepFocus()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = nextEnabled
        ? await installFn!({ mode, ...(mode === 'windowsService' && serviceAccount.trim() ? { account: serviceAccount.trim() } : {}) })
        : await uninstallFn!(mode)
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      if (!res.ok) {
        setEnabled(previousEnabled)
        setError(res.error)
      } else {
        hydrateFromStatus(res.value)
        setNotice(nextEnabled
          ? `Registered Varia.SsisRemoteHost (${mode === 'windowsService' ? 'Windows Service' : 'User-Session Auto-Start'}).`
          : 'Disabled Varia.SsisRemoteHost auto-start.')
      }
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setEnabled(previousEnabled)
      setError(err instanceof Error ? err.message : 'Host service update failed.')
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setBusy(false)
      }
    }
  }

  const handleArmPairing = async () => {
    const fn = window.varia?.ssisStudio?.armLocalRemoteHostPairing
    if (!fn) return
    const seq = ++requestSeqRef.current
    // The first code replaces the button that made it.
    keepFocus(() => page.current?.querySelector('.ssis-rhost-pairing-box .ui-button.primary'))
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await fn(10)
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      if (!res.ok) {
        setError(res.error)
      } else {
        setPairingCode(res.value)
        setNotice('Single-use pairing code armed for 10 minutes (auto-burns after 1 pairing or 5 failed attempts).')
        await loadStatus({ preserveDrafts: true })
      }
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Could not generate pairing code.')
    } finally {
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  const handleRevokeClient = async (thumbprint: string) => {
    const fn = window.varia?.ssisStudio?.revokeLocalRemoteHostClient
    if (!fn) return
    const seq = ++requestSeqRef.current
    // Its question goes: the client's own Revoke when it is still paired, else the nearest client's, else the button that pairs one.
    const rows = () => [...page.current?.querySelectorAll<HTMLElement>('.ssis-rhost-client-row') ?? []]
    const at = rows().findIndex(row => row.contains(row.ownerDocument.activeElement))
    keepFocus(() => (rows()[at] ?? rows().at(-1) ?? page.current?.querySelector('.ssis-rhost-pairing-box'))?.querySelector<HTMLElement>('.ui-button:not(:disabled)'))
    setConfirmRevokeThumbprint(null)
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await fn(thumbprint)
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      if (!res.ok) {
        setError(res.error)
      } else {
        setStatus(res.value)
        setNotice(`Revoked client certificate ${thumbprint.slice(0, 12).toUpperCase()} immediately.`)
      }
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : 'Could not revoke client.')
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setBusy(false)
      }
    }
  }

  const copyText = async (value: string, key: 'uri' | 'fp') => {
    try {
      const res = await window.varia?.writeClipboardText(value)
      if (!res?.ok || !mountedRef.current) return
      setCopiedKey(key)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        if (mountedRef.current) {
          setCopiedKey(current => current === key ? null : current)
        }
      }, 1800)
    } catch { /* ignore */ }
  }

  const addAllowedRoot = () => {
    const trimmed = newRoot.trim()
    if (!trimmed) return
    if (!allowedRoots.includes(trimmed)) {
      setAllowedRoots(prev => [...prev, trimmed])
    }
    setNewRoot('')
    // Add Root is disabled again without a path, so the field for the next one has the focus.
    rootInput.current?.focus()
  }
  /** The button goes with its row: the next root's has the focus, else the one before, else the field. */
  const removeAllowedRoot = (root: string, button: HTMLElement) => {
    const buttons = [...button.closest('ul')?.querySelectorAll('button') ?? []], at = buttons.indexOf(button as HTMLButtonElement)
    ;(buttons[at + 1] ?? buttons[at - 1] ?? rootInput.current)?.focus()
    setAllowedRoots(prev => prev.filter(r => r !== root))
  }
  /** Revoke and its question take each other's place: the last button there now (Cancel, or Revoke again) has the focus. */
  const askRevoke = (thumbprint: string | null, button: HTMLElement) => {
    const row = button.closest('.ssis-rhost-client-row')
    flushSync(() => setConfirmRevokeThumbprint(thumbprint))
    ;[...row?.querySelectorAll('button') ?? []].at(-1)?.focus()
  }

  if (loading) {
    return <div className="ssis-rhost-opts-loading" role="status">
      <Icon name="loading" spin />
      <span>Checking local Varia.SsisRemoteHost status…</span>
    </div>
  }

  if (!status?.supported) {
    return <div className="ssis-rhost-opts" data-testid="ssis-remote-host-options">
      <div className="ssis-rhost-banner is-info" role="note">
        <Icon name="remote" />
        <div>
          <strong>Windows Host Component</strong>
          <p>{status?.message ?? 'Hosting Varia.SsisRemoteHost requires Windows with SQL Server Integration Services installed. To connect this workstation to a Windows host, open Tools › SSIS Remote Execution Hosts…'}</p>
        </div>
      </div>
    </div>
  }

  const activeFingerprint = pairingCode?.serverFingerprintSha256 ?? status.serverFingerprintSha256 ?? ''

  return <div ref={page} className="ssis-rhost-opts" data-testid="ssis-remote-host-options">
    {error && <p className="connect-error" role="alert">{error}</p>}
    {notice && <div className="ssis-rhost-banner is-ok" role="status"><Icon name="pass" /><span>{notice}</span></div>}

    <section className="options-group ssis-rhost-card" role="group" aria-label="Remote Execution Host Service">
      <div className="options-section-head">
        <h4 className="options-category">Host Status &amp; Activation (Opt-In)</h4>
        <p className="options-section-description">
          Paired clients execute SSIS packages with the full privileges of the configured Windows account. Varia never installs or starts this service automatically.
        </p>
      </div>

      <div className="options-form-row">
        <div className="options-row-meta">
          <div className="options-row-title">
            <label className="options-label" htmlFor="ssis-rhost-enable">Enable Remote Execution Host on this Windows machine</label>
            <span className={`ssis-rhost-pill ${status.installed ? (enabled ? 'is-ok' : 'is-neutral') : 'is-warn'}`}>
              {!status.installed ? 'Binary Not Configured' : enabled ? 'Enabled' : 'Disabled'}
            </span>
          </div>
          <p className="options-row-desc">
            Listens over TLS 1.3 + mandatory Mutual TLS (mTLS) HTTP/2. Binding loopback (127.0.0.1) requires zero admin privileges.
          </p>
        </div>
        <div className="options-row-controls">
          <Switch
            id="ssis-rhost-enable"
            checked={enabled}
            disabled={busy || !status.installed}
            onChange={checked => void handleInstallToggle(checked)}
          />
        </div>
      </div>

      <RadioCards label="Host run mode" className="ssis-rhost-mode-group" value={mode} disabled={busy} onChange={setMode} cards={[
        { value: 'userSession', className: `ssis-rhost-mode-card${mode === 'userSession' ? ' is-selected' : ''}`, content: <>
          <div className="ssis-rhost-mode-head">
            <Icon name="person" />
            <strong>User-Session Auto-Start</strong>
            <span className="options-badge">Personal Dev Box</span>
          </div>
          <p>Runs under your logged-in Windows account (HKCU logon task). Preserves 1-hop Windows Auth / Kerberos, user shares, and interactive desktop access.</p>
        </> },
        { value: 'windowsService', className: `ssis-rhost-mode-card${mode === 'windowsService' ? ' is-selected' : ''}`, content: <>
          <div className="ssis-rhost-mode-head">
            <Icon name="server" />
            <strong>Windows Service (Unattended)</strong>
            <span className="options-badge">Shared Runner</span>
          </div>
          <p>Runs unattended under an explicit user account or gMSA (Session 0). Hard-refuses NT AUTHORITY\SYSTEM at startup.</p>
        </> }
      ]} />

      {mode === 'windowsService' && <div className="options-form-row">
        <div className="options-row-meta">
          <label className="options-label" htmlFor="ssis-rhost-account">Service Log On As account (DOMAIN\user or gMSA)</label>
          <p className="options-row-desc">Required for Windows Service installation. NT AUTHORITY\SYSTEM is always refused.</p>
        </div>
        <div className="options-row-controls">
          <input
            id="ssis-rhost-account"
            type="text"
            className="ui-field options-control options-text"
            placeholder="DOMAIN\svc-ssis$"
            value={serviceAccount}
            disabled={busy}
            onChange={e => setServiceAccount(e.target.value)}
          />
        </div>
      </div>}

      <div className="options-form-row">
        <div className="options-row-meta">
          <label className="options-label" htmlFor="ssis-rhost-exe">Varia.SsisRemoteHost.exe path</label>
          <p className="options-row-desc">Standalone Windows release bundle (varia-remote-host-win-x64.zip). Select via OS file picker.</p>
        </div>
        <div className="options-row-controls">
          <input
            id="ssis-rhost-exe"
            type="text"
            readOnly
            className="ui-field ssis-rhost-path-input"
            placeholder="%LOCALAPPDATA%\Varia\RemoteHost\Varia.SsisRemoteHost.exe"
            value={executablePath}
            aria-readonly="true"
          />
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={busy}
            data-testid="ssis-rhost-pick-exe-btn"
            onClick={() => void handlePickExecutable()}
          >
            <Icon name="folder-opened" />
            <span>Browse…</span>
          </button>
        </div>
      </div>
    </section>

    <section className="options-group ssis-rhost-card" role="group" aria-label="Network and Policy">
      <div className="options-section-head">
        <h4 className="options-category">Network Binding &amp; Policy Containment</h4>
        <p className="options-section-description">
          Stored in remote-host.policy.json. Child Varia.SsisHost.exe processes receive AllowedRoots strictly via trusted startup config.
        </p>
      </div>

      <div className="ssis-rhost-policy-grid">
        <label className="ssis-rhost-field">
          <span>Bind address</span>
          <input
            type="text"
            className="ui-field"
            value={bindAddress}
            disabled={busy}
            onChange={e => setBindAddress(e.target.value)}
          />
        </label>
        <label className="ssis-rhost-field">
          <span>TLS 1.3 Port</span>
          <input
            type="number"
            className="ui-field"
            min={1}
            max={65535}
            value={port}
            disabled={busy}
            onChange={e => setPort(e.target.value)}
          />
        </label>
        <label className="ssis-rhost-field">
          <span>Max concurrent runs</span>
          <input
            type="number"
            className="ui-field"
            min={1}
            max={16}
            value={maxConcurrentRuns}
            disabled={busy}
            onChange={e => setMaxConcurrentRuns(e.target.value)}
          />
        </label>
        <label className="ssis-rhost-field">
          <span>Max run duration (sec)</span>
          <input
            type="number"
            className="ui-field"
            min={1}
            max={86400}
            value={maxRunDurationSeconds}
            disabled={busy}
            onChange={e => setMaxRunDurationSeconds(e.target.value)}
          />
        </label>
      </div>

      <div className="ssis-rhost-toggles">
        <div className="options-form-row">
          <div className="options-row-meta">
            <label className="options-label" htmlFor="ssis-rhost-lan">Allow LAN interface binding (non-loopback)</label>
          </div>
          <div className="options-row-controls">
            <Switch id="ssis-rhost-lan" checked={allowLanBind} disabled={busy} onChange={setAllowLanBind} />
          </div>
        </div>
        <div className="options-form-row">
          <div className="options-row-meta">
            <label className="options-label" htmlFor="ssis-rhost-wf">Allow Remote WinForms streaming (User-Session / RDS only)</label>
          </div>
          <div className="options-row-controls">
            <Switch id="ssis-rhost-wf" checked={allowWinForms} disabled={busy} onChange={setAllowWinForms} />
          </div>
        </div>
        <div className="options-form-row">
          <div className="options-row-meta">
            <label className="options-label" htmlFor="ssis-rhost-proc">Allow Execute Process tasks</label>
          </div>
          <div className="options-row-controls">
            <Switch id="ssis-rhost-proc" checked={allowExecuteProcess} disabled={busy} onChange={setAllowExecuteProcess} />
          </div>
        </div>
      </div>

      <div className="ssis-rhost-roots">
        <label className="options-label" htmlFor="ssis-rhost-root-input">Allowed file roots (AllowedRoots)</label>
        <div className="ssis-rhost-root-add">
          <input
            id="ssis-rhost-root-input"
            ref={rootInput}
            type="text"
            className="ui-field"
            placeholder="C:\ETL\Staging"
            value={newRoot}
            disabled={busy}
            onChange={e => setNewRoot(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addAllowedRoot() } }}
          />
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy || !newRoot.trim()} onClick={addAllowedRoot}>
            <Icon name="add" />
            <span>Add Root</span>
          </button>
        </div>
        {allowedRoots.length > 0 && <ul className="ssis-rhost-root-list">
          {allowedRoots.map(root => <li key={root}>
            <code>{root}</code>
            <button type="button" className="ui-button icon-button" disabled={busy} aria-label={`Remove allowed root ${root}`} onClick={event => removeAllowedRoot(root, event.currentTarget)}>
              <Icon name="close" />
            </button>
          </li>)}
        </ul>}
      </div>

      <div className="ssis-rhost-actions-row">
        <button type="button" className="ui-button primary" disabled={busy || refreshing} onClick={() => void handleSavePolicy()}>
          <Icon name="save" />
          <span>Save Policy</span>
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy || refreshing} onClick={() => { keepFocus(); void loadStatus() }}>
          <Icon name={refreshing ? 'loading' : 'refresh'} spin={refreshing} />
          <span>Refresh Status</span>
        </button>
      </div>
    </section>

    <section className="options-group ssis-rhost-card" role="group" aria-label="Out-of-Band Client Pairing">
      <div className="options-section-head">
        <h4 className="options-category">Live Pairing Code &amp; Host Fingerprint</h4>
        <p className="options-section-description">
          Generate a single-use 192-bit pairing URI valid for 10 minutes. Paste it into SSIS Studio › Remote Execution Hosts… on your macOS, Linux, or remote Windows client.
        </p>
      </div>

      <div className="ssis-rhost-pairing-box">
        {activeFingerprint && <div className="ssis-rhost-fp-row">
          <span className="ssis-rhost-fp-label">Host TLS SHA-256</span>
          <code className="ssis-rhost-fp-value">{formatSha256Fingerprint(activeFingerprint)}</code>
          <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={() => void copyText(activeFingerprint, 'fp')}>
            <Icon name={copiedKey === 'fp' ? 'check' : 'copy'} />
            <span>{copiedKey === 'fp' ? 'Copied' : 'Copy'}</span>
          </button>
        </div>}

        {pairingCode ? <div className="ssis-rhost-uri-card">
          <div className="ssis-rhost-uri-meta">
            <span className="ssis-rhost-pill is-ok">Pairing Armed</span>
            <span>Expires {formatIsoShort(pairingCode.expiresAtUtc)} · Single-use</span>
          </div>
          <code className="ssis-rhost-uri-code" data-testid="ssis-rhost-pairing-uri">{pairingCode.pairingUri}</code>
          <div className="ssis-rhost-actions-row">
            <button type="button" className="ui-button primary" onClick={() => void copyText(pairingCode.pairingUri, 'uri')}>
              <Icon name={copiedKey === 'uri' ? 'check' : 'copy'} />
              <span>{copiedKey === 'uri' ? 'Copied URI' : 'Copy Pairing URI'}</span>
            </button>
            <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy || !status.installed} onClick={() => void handleArmPairing()}>
              <Icon name="refresh" />
              <span>Rotate Code</span>
            </button>
          </div>
        </div> : <div className="ssis-rhost-actions-row">
          <button type="button" className="ui-button primary" disabled={busy || !status.installed} onClick={() => void handleArmPairing()} data-testid="ssis-rhost-arm-pair-btn">
            <Icon name="key" />
            <span>Generate Pairing Code</span>
          </button>
          {!status.installed && <span className="ssis-rhost-hint">Configure Varia.SsisRemoteHost.exe path above to generate pairing codes.</span>}
        </div>}
      </div>
    </section>

    <section className="options-group ssis-rhost-card" role="group" aria-label="Paired Clients">
      <div className="options-section-head">
        <h4 className="options-category">Paired Clients ({status.pairedClients.length})</h4>
        <p className="options-section-description">
          Revoking a client certificate immediately disconnects and blocks future requests without restarting the host ({status.revokedCount} revoked).
        </p>
      </div>

      {status.pairedClients.length === 0 ? <div className="ssis-rhost-empty">
        <Icon name="shield" />
        <span>No client workstations are currently paired with this host.</span>
      </div> : <div className="ssis-rhost-client-list" role="list" aria-label="Paired remote clients">
        {status.pairedClients.map(client => <div key={client.thumbprintSha256} className="ssis-rhost-client-row" role="listitem">
          <span className="ssis-rhost-client-icon" aria-hidden="true"><Icon name="verified" /></span>
          <div className="ssis-rhost-client-copy">
            <strong>{client.label}</strong>
            <span className="ssis-rhost-client-meta">
              <code>{client.thumbprintSha256.slice(0, 16).toUpperCase()}</code>
              <span>Expires {formatIsoShort(client.expiresAtUtc)}</span>
            </span>
          </div>
          {confirmRevokeThumbprint === client.thumbprintSha256 ? <div className="ssis-rhost-actions-row">
            <button
              type="button"
              className="ui-button primary"
              data-control-size="dense"
              disabled={busy}
              data-testid={`ssis-rhost-confirm-revoke-${client.thumbprintSha256}`}
              onClick={() => void handleRevokeClient(client.thumbprintSha256)}
            >
              <Icon name="circle-slash" />
              <span>Confirm Revoke</span>
            </button>
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              data-control-size="dense"
              disabled={busy}
              onClick={event => askRevoke(null, event.currentTarget)}
            >
              Cancel
            </button>
          </div> : <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            data-control-size="dense"
            disabled={busy}
            data-testid={`ssis-rhost-revoke-${client.thumbprintSha256}`}
            onClick={event => askRevoke(client.thumbprintSha256, event.currentTarget)}
          >
            <Icon name="circle-slash" />
            <span>Revoke</span>
          </button>}
        </div>)}
      </div>}
    </section>
  </div>
}
