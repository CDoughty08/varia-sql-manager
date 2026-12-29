import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  formatSha256Fingerprint,
  parsePairingUri,
  type SsisRemoteHostPairInput,
  type SsisRemoteHostProfileView,
  type SsisRemoteHostsSnapshot,
  type SsisRemoteHostStatus,
  type SsisRemoteHostTestResult,
  type SsisRemoteHostTransport
} from '../../../shared/ssis-studio/remote-hosts'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import Segmented from '../kit/Segmented'
import DialogFooter from '../kit/DialogFooter'
import TabLabel from '../kit/TabLabel'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface RemoteHostsModalProps {
  readonly snapshot: SsisRemoteHostsSnapshot
  readonly busy: boolean
  readonly onRefresh: () => Promise<void>
  readonly onPair: (input: SsisRemoteHostPairInput) => Promise<SsisRemoteHostProfileView>
  readonly onTest: (hostId: string) => Promise<SsisRemoteHostTestResult>
  readonly onProbe: (hostId: string) => Promise<SsisRemoteHostProfileView>
  readonly onRenew: (hostId: string) => Promise<SsisRemoteHostProfileView>
  readonly onRemove: (hostId: string) => Promise<void>
  readonly onClose: () => void
}

function statusMeta(status: SsisRemoteHostStatus): { readonly label: string; readonly tone: 'ok' | 'warn' | 'err' | 'neutral' } {
  switch (status) {
    case 'connected': return { label: 'Connected', tone: 'ok' }
    case 'cert-expiring': return { label: 'Cert Expiring', tone: 'warn' }
    case 'revoked': return { label: 'Revoked', tone: 'err' }
    case 'offline': return { label: 'Offline', tone: 'err' }
    default: return { label: 'Paired', tone: 'neutral' }
  }
}

function formatExpiry(iso: string): string {
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return iso
  return dt.toLocaleDateString(undefined, { dateStyle: 'medium' })
}

function bandLabel(band?: string): string {
  if (band === '17.0') return 'SSIS 17.0 (SQL 2025)'
  if (band === '16.0') return 'SSIS 16.0 (SQL 2022)'
  if (band === '15.0') return 'SSIS 15.0 (SQL 2019)'
  return band ? `SSIS ${band}` : 'Not probed'
}

/**
 * Client Pairing & Host Management modal (`SSIS Studio › Remote Execution Hosts…`).
 * Manages paired Windows `Varia.SsisRemoteHost` endpoints (Direct mTLS or hardened OS-`ssh` loopback tunnel),
 * enforcing pinned server SHA-256 fingerprints and OS-encrypted client private keys.
 */
export default function RemoteHostsModal({
  snapshot,
  busy,
  onRefresh,
  onPair,
  onTest,
  onProbe,
  onRenew,
  onRemove,
  onClose
}: RemoteHostsModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const [view, setView] = useState<'list' | 'pair'>('list')
  const [activeHostAction, setActiveHostAction] = useState<{ readonly hostId: string; readonly op: 'test' | 'probe' | 'renew' | 'remove' } | null>(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)
  const [showPairingUri, setShowPairingUri] = useState(false)
  const [localError, setLocalError] = useState('')
  const [localNotice, setLocalNotice] = useState('')

  // Pair New Host form state
  const [transport, setTransport] = useState<SsisRemoteHostTransport>('mtls')
  const [label, setLabel] = useState('')
  const [pairingUri, setPairingUri] = useState('')
  const [manualMode, setManualMode] = useState(false)
  const [host, setHost] = useState('')
  const [port, setPort] = useState('47921')
  const [fingerprint, setFingerprint] = useState('')
  const [token, setToken] = useState('')
  const [sshHost, setSshHost] = useState('')
  const [sshPort, setSshPort] = useState('22')
  const [sshUser, setSshUser] = useState('')
  const [sshIdentityFile, setSshIdentityFile] = useState('')
  const [sshKnownHostsFile, setSshKnownHostsFile] = useState('')
  const [pairing, setPairing] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  const dialogRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const [closeBtnEl, setCloseBtnEl] = useState<HTMLButtonElement | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    closeBtnEl?.focus()
  }, [closeBtnEl])

  const parsedUriPreview = useMemo(() => {
    if (!pairingUri.trim()) return { ok: false as const, error: undefined }
    try {
      return { ok: true as const, parsed: parsePairingUri(pairingUri) }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : 'Invalid pairing URI.' }
    }
  }, [pairingUri])

  const close = () => {
    setPairingUri('')
    setToken('')
    setConfirmRemoveId(null)
    setShowPairingUri(false)
    onClose()
    returnFocusTo(returnFocus)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
    if (event.key === 'Escape' && confirmRemoveId !== null && !isBusy) {
      event.preventDefault()
      event.stopPropagation()
      setConfirmRemoveId(null)
      return
    }
    if ((event.key === 'Escape' || closesDialogWindow(event, platform)) && !isBusy) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  const runHostOp = async (hostId: string, op: 'test' | 'probe' | 'renew' | 'remove', fn: () => Promise<void>) => {
    setLocalError('')
    setLocalNotice('')
    setConfirmRemoveId(null)
    setActiveHostAction({ hostId, op })
    try {
      await fn()
    } catch (err) {
      if (mountedRef.current) {
        setLocalError(err instanceof Error ? err.message : 'Remote host operation failed.')
      }
    } finally {
      if (mountedRef.current) setActiveHostAction(null)
    }
  }

  const handleRefresh = async () => {
    setLocalError('')
    setLocalNotice('')
    setRefreshing(true)
    try {
      await onRefresh()
    } catch (err) {
      if (mountedRef.current) {
        setLocalError(err instanceof Error ? err.message : 'Failed to refresh remote execution hosts.')
      }
    } finally {
      if (mountedRef.current) setRefreshing(false)
    }
  }

  const parseStrictPort = (raw: string): number | null => {
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const value = Number(trimmed)
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null
  }

  const parsedManualPort = parseStrictPort(port)
  const parsedManualSshPort = parseStrictPort(sshPort)
  const manualPortInvalid = manualMode && parsedManualPort === null
  const sshPortInvalid = transport === 'ssh-tunnel' && parsedManualSshPort === null

  const isBusy = busy || pairing || refreshing || activeHostAction !== null
  const hasValidPairTarget = !manualMode
    ? parsedUriPreview.ok
    : (host.trim().length > 0 && parsedManualPort !== null && fingerprint.trim().length > 0 && token.trim().length > 0)
  const hasValidSsh = transport !== 'ssh-tunnel' || (sshHost.trim().length > 0 && parsedManualSshPort !== null)
  const canSubmitPair = !isBusy && snapshot.secretStorageAvailable && hasValidPairTarget && hasValidSsh

  const handlePairSubmit = async () => {
    if (!canSubmitPair) return
    setLocalError('')
    setLocalNotice('')
    if (!snapshot.secretStorageAvailable) {
      setLocalError('OS credential storage is unavailable. Cannot store client private key safely.')
      return
    }
    if (manualMode && parsedManualPort === null) {
      setLocalError('Remote host port must be an integer between 1 and 65535.')
      return
    }
    if (transport === 'ssh-tunnel' && parsedManualSshPort === null) {
      setLocalError('SSH port must be an integer between 1 and 65535.')
      return
    }
    const input: SsisRemoteHostPairInput = {
      ...(label.trim() ? { label: label.trim() } : {}),
      transport,
      ...(!manualMode && pairingUri.trim()
        ? { pairingUri: pairingUri.trim() }
        : {
            host: host.trim(),
            port: parsedManualPort!,
            serverFingerprintSha256: fingerprint.trim(),
            token: token.trim()
          }),
      ...(transport === 'ssh-tunnel' ? {
        ssh: {
          sshHost: sshHost.trim(),
          sshPort: parsedManualSshPort!,
          ...(sshUser.trim() ? { sshUser: sshUser.trim() } : {}),
          ...(sshIdentityFile.trim() ? { identityFile: sshIdentityFile.trim() } : {}),
          ...(sshKnownHostsFile.trim() ? { knownHostsFile: sshKnownHostsFile.trim() } : {})
        }
      } : {})
    }

    setPairing(true)
    try {
      const created = await onPair(input)
      if (!mountedRef.current) return
      setLocalNotice(`Paired "${created.label}" (${created.transport === 'ssh-tunnel' ? 'SSH Tunnel + mTLS' : 'Direct mTLS'}). Now available in the Run Bar Target picker.`)
      setPairingUri('')
      setToken('')
      setLabel('')
      setView('list')
    } catch (err) {
      if (!mountedRef.current) return
      setLocalError(err instanceof Error ? err.message : 'Could not pair with remote execution host.')
    } finally {
      if (mountedRef.current) setPairing(false)
    }
  }

  return <DialogWindow kind="ssisRemoteHosts" title="SSIS Remote Execution Hosts" onClose={() => { if (!isBusy) close() }}>
    <div
      ref={dialogRef}
      className="connection-modal ssis-modal ssis-rhosts-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-rhosts-title"
      data-testid="ssis-remote-hosts-modal"
      onKeyDown={onKeyDown}
    >
      <DialogHeading
        id="ssis-rhosts-title"
        title="SSIS Remote Execution Hosts"
        icon="remote"
        closeLabel="Close SSIS Remote Execution Hosts"
        disabled={isBusy}
        onClose={close}
      />

      <div className="ssis-rhosts-tabs" role="tablist" aria-label="Remote hosts views">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'list'}
          className="page-tab"
          onClick={() => { setView('list'); setLocalError('') }}
        >
          <Icon name="server" />
          <TabLabel text={`Paired Hosts (${snapshot.hosts.length})`} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'pair'}
          className="page-tab"
          onClick={() => { setView('pair'); setLocalError('') }}
        >
          <Icon name="add" />
          <TabLabel text="Pair New Host" />
        </button>
      </div>

      <div className="connection-scroll ssis-modal-body ssis-rhosts-body">
        <div className={`ssis-vault-status ${snapshot.secretStorageAvailable ? 'is-ok' : 'is-warn'}`}>
          <Icon name={snapshot.secretStorageAvailable ? 'workspace-trusted' : 'warning'} />
          <span>
            {snapshot.secretStorageAvailable
              ? 'TLS 1.3 + mTLS client private keys are sealed in your OS credential store (never stored plaintext).'
              : 'OS credential storage is unavailable. Pairing is blocked until a secure OS keyring is available.'}
          </span>
        </div>

        {localError && <p className="connect-error" role="alert">{localError}</p>}
        {localNotice && <div className="ssis-rhost-banner is-ok" role="status"><Icon name="pass" /><span>{localNotice}</span></div>}

        {view === 'list' ? <>
          {snapshot.hosts.length === 0 ? <EmptyState
            icon="remote"
            title="No paired remote Windows hosts"
            detail="Pair a Windows workstation or server running Varia.SsisRemoteHost to execute, validate, refresh metadata, and inspect custom SSIS extensions from any OS."
            actions={[{ label: 'Pair New Host', primary: true, run: () => setView('pair') }]}
          /> : <div className="ssis-rhosts-list" role="list" aria-label="Paired remote execution hosts">
            {snapshot.hosts.map(item => {
              const st = statusMeta(item.status)
              const testing = activeHostAction?.hostId === item.id && activeHostAction.op === 'test'
              const probing = activeHostAction?.hostId === item.id && activeHostAction.op === 'probe'
              const renewing = activeHostAction?.hostId === item.id && activeHostAction.op === 'renew'
              const removing = activeHostAction?.hostId === item.id && activeHostAction.op === 'remove'
              const confirmingRemove = confirmRemoveId === item.id
              const modeLabel = item.capabilities?.mode === 'windowsService' ? 'Windows Service (Session 0)' : 'User-Session'
              const osLabel = item.capabilities ? `${item.capabilities.os} ${item.capabilities.arch}` : 'windows x64'
              return <div key={item.id} className="ssis-rhosts-card" role="listitem" data-testid={`ssis-remote-host-${item.id}`}>
                <div className="ssis-rhosts-card-head">
                  <div className="ssis-rhosts-card-title">
                    <Icon name={item.transport === 'ssh-tunnel' ? 'lock' : 'remote'} />
                    <strong>{item.label}</strong>
                    <span className={`ssis-rhost-pill is-${st.tone}`}>{st.label}</span>
                    {item.lastLatencyMs !== undefined && <span className="ssis-rhosts-latency">{item.lastLatencyMs} ms</span>}
                  </div>
                  <div className="ssis-rhosts-card-endpoint">
                    <code>{item.host}:{item.port}</code>
                    <span>{item.transport === 'ssh-tunnel' ? `via ssh ${item.ssh?.sshUser ? `${item.ssh.sshUser}@` : ''}${item.ssh?.sshHost ?? ''}` : 'Direct TLS 1.3 mTLS'}</span>
                  </div>
                </div>

                <div className="ssis-rhosts-meta-grid">
                  <div><span>OS / Arch</span><strong>{osLabel}</strong></div>
                  <div><span>SSIS Band</span><strong>{bandLabel(item.capabilities?.highestSsisBand)}</strong></div>
                  <div><span>Host Mode</span><strong>{modeLabel}</strong></div>
                  <div><span>Cert Expires</span><strong>{formatExpiry(item.certExpiresAtUtc)}</strong></div>
                </div>

                <div className="ssis-rhosts-fp-strip">
                  <span>Pinned SHA-256:</span>
                  <code>{formatSha256Fingerprint(item.serverFingerprintSha256).slice(0, 39)}…</code>
                  {item.capabilities && item.capabilities.installedOleDbProviders.length > 0 && <span className="ssis-rhosts-cap-pill">
                    {item.capabilities.installedOleDbProviders.length} OLE DB drivers
                  </span>}
                  {item.capabilities && item.capabilities.remoteWinFormsModes.length > 0 && <span className="ssis-rhosts-cap-pill">
                    WinForms Interactive
                  </span>}
                </div>

                {item.lastError && <p className="ssis-inline-warning" role="status">{item.lastError}</p>}

                <div className="ssis-rhosts-card-actions">
                  <button
                    type="button"
                    className="ui-button"
                    data-control-variant="secondary"
                    data-control-size="dense"
                    disabled={isBusy}
                    onClick={() => void runHostOp(item.id, 'test', async () => {
                      const res = await onTest(item.id)
                      if (!mountedRef.current) return
                      if (res.ok) setLocalNotice(res.message)
                      else setLocalError(res.message)
                    })}
                  >
                    <Icon name={testing ? 'loading' : 'plug'} spin={testing} />
                    <span>Test Connection</span>
                  </button>
                  <button
                    type="button"
                    className="ui-button"
                    data-control-variant="secondary"
                    data-control-size="dense"
                    disabled={isBusy}
                    onClick={() => void runHostOp(item.id, 'probe', async () => {
                      const updated = await onProbe(item.id)
                      if (!mountedRef.current) return
                      setLocalNotice(`Re-probed capabilities on ${updated.label} (${bandLabel(updated.capabilities?.highestSsisBand)}).`)
                    })}
                  >
                    <Icon name={probing ? 'loading' : 'refresh'} spin={probing} />
                    <span>Re-Probe Capabilities</span>
                  </button>
                  <button
                    type="button"
                    className="ui-button"
                    data-control-variant="secondary"
                    data-control-size="dense"
                    disabled={isBusy}
                    onClick={() => void runHostOp(item.id, 'renew', async () => {
                      const updated = await onRenew(item.id)
                      if (!mountedRef.current) return
                      setLocalNotice(`Renewed mTLS client certificate for ${updated.label} (valid until ${formatExpiry(updated.certExpiresAtUtc)}).`)
                    })}
                  >
                    <Icon name={renewing ? 'loading' : 'key'} spin={renewing} />
                    <span>Renew Cert</span>
                  </button>
                  {confirmingRemove ? <>
                    <button
                      type="button"
                      className="ui-button primary ssis-rhosts-remove-btn"
                      data-control-size="dense"
                      disabled={isBusy}
                      data-testid={`ssis-remote-host-confirm-remove-${item.id}`}
                      onClick={() => void runHostOp(item.id, 'remove', async () => {
                        await onRemove(item.id)
                        if (!mountedRef.current) return
                        setLocalNotice(`Removed remote host "${item.label}" and deleted its local key.`)
                      })}
                    >
                      <Icon name={removing ? 'loading' : 'trash'} spin={removing} />
                      <span>Confirm Remove</span>
                    </button>
                    <button
                      type="button"
                      className="ui-button"
                      data-control-variant="secondary"
                      data-control-size="dense"
                      disabled={isBusy}
                      onClick={() => setConfirmRemoveId(null)}
                    >
                      Cancel
                    </button>
                  </> : <button
                    type="button"
                    className="ui-button ssis-rhosts-remove-btn"
                    data-control-variant="secondary"
                    data-control-size="dense"
                    disabled={isBusy}
                    data-testid={`ssis-remote-host-remove-${item.id}`}
                    onClick={() => setConfirmRemoveId(item.id)}
                  >
                    <Icon name={removing ? 'loading' : 'trash'} spin={removing} />
                    <span>Remove</span>
                  </button>}
                </div>
              </div>
            })}
          </div>}
        </> : <div className="ssis-rhosts-pair-form" data-testid="ssis-remote-hosts-pair-form">
          <div className="ssis-rhost-mode-group" role="radiogroup" aria-label="Connection transport">
            <button
              type="button"
              role="radio"
              aria-checked={transport === 'mtls'}
              className={`ssis-rhost-mode-card${transport === 'mtls' ? ' is-selected' : ''}`}
              disabled={isBusy}
              onClick={() => setTransport('mtls')}
            >
              <div className="ssis-rhost-mode-head">
                <Icon name="shield" />
                <strong>Direct mTLS (TLS 1.3 HTTP/2)</strong>
              </div>
              <p>Connects directly to Varia.SsisRemoteHost over LAN or VPN with pinned SHA-256 host verification.</p>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={transport === 'ssh-tunnel'}
              className={`ssis-rhost-mode-card${transport === 'ssh-tunnel' ? ' is-selected' : ''}`}
              disabled={isBusy}
              onClick={() => setTransport('ssh-tunnel')}
            >
              <div className="ssis-rhost-mode-head">
                <Icon name="lock" />
                <strong>Hardened OS-ssh Loopback Tunnel</strong>
              </div>
              <p>Forwards a local ephemeral port to 127.0.0.1 on the Windows host via OS ssh (zero LAN firewall rules, mTLS still enforced end-to-end).</p>
            </button>
          </div>

          <div className="ssis-form-field">
            <label htmlFor="ssis-pair-label">Display Label (optional)</label>
            <input
              id="ssis-pair-label"
              type="text"
              className="ui-field"
              placeholder="WIN-ETL-01 (SQL 2025)"
              value={label}
              disabled={isBusy}
              onChange={e => setLabel(e.target.value)}
            />
          </div>

          <div className="ssis-rhosts-pair-mode-toggle">
            <Segmented id="ssis-pair-mode" label="Pairing details" value={manualMode ? 'manual' : 'uri'} onChange={value => setManualMode(value === 'manual')}
              segments={[{ value: 'uri', label: 'Paste Pairing URI' }, { value: 'manual', label: 'Enter Fields Manually' }]} />
          </div>

          {!manualMode ? <div className="ssis-form-field">
            <label htmlFor="ssis-pair-uri">Single-Use Pairing URI (from Windows host Tools › Options › Remote Execution Host)</label>
            <div className="ssis-password-row">
              <input
                id="ssis-pair-uri"
                type={showPairingUri ? 'text' : 'password'}
                className="ui-field"
                autoComplete="off"
                spellCheck={false}
                placeholder="varia-pair://10.0.1.25:47921?fp=…&token=…"
                value={pairingUri}
                disabled={isBusy}
                onChange={e => setPairingUri(e.target.value)}
              />
              <button
                type="button"
                className="ui-button ssis-password-toggle"
                data-control-variant="secondary"
                disabled={isBusy}
                aria-pressed={showPairingUri}
                onClick={() => setShowPairingUri(v => !v)}
              >
                <Icon name={showPairingUri ? 'lock' : 'eye'} />
                <span>{showPairingUri ? 'Hide' : 'Show'}</span>
              </button>
            </div>
            {pairingUri.trim() && (parsedUriPreview.ok ? <div className="ssis-rhosts-uri-preview is-ok">
              <Icon name="verified" />
              <span>Host <code>{parsedUriPreview.parsed.host}:{parsedUriPreview.parsed.port}</code> · Pin <code>{parsedUriPreview.parsed.serverFingerprintSha256.slice(0, 16).toUpperCase()}…</code></span>
            </div> : <div className="ssis-rhosts-uri-preview is-err">
              <Icon name="warning" />
              <span>{parsedUriPreview.error}</span>
            </div>)}
          </div> : <div className="ssis-rhost-policy-grid">
            <div className="ssis-form-field">
              <label htmlFor="ssis-pair-host">Host / IP</label>
              <input id="ssis-pair-host" type="text" className="ui-field" placeholder="127.0.0.1" value={host} disabled={isBusy} onChange={e => setHost(e.target.value)} />
            </div>
            <div className="ssis-form-field">
              <label htmlFor="ssis-pair-port">Port</label>
              <input id="ssis-pair-port" type="number" className="ui-field" min={1} max={65535} step={1} value={port} disabled={isBusy} aria-invalid={manualPortInvalid} onChange={e => setPort(e.target.value)} />
              {manualPortInvalid && <span className="ssis-rhosts-uri-preview is-err" role="alert">Port must be an integer between 1 and 65535.</span>}
            </div>
            <div className="ssis-form-field ssis-rhost-field-wide">
              <label htmlFor="ssis-pair-fp">Server SHA-256 Fingerprint (64 hex chars)</label>
              <input id="ssis-pair-fp" type="text" className="ui-field" autoComplete="off" spellCheck={false} placeholder="SHA-256 fingerprint" value={fingerprint} disabled={isBusy} onChange={e => setFingerprint(e.target.value)} />
            </div>
            <div className="ssis-form-field ssis-rhost-field-wide">
              <label htmlFor="ssis-pair-token">Single-Use Pairing Token</label>
              <input id="ssis-pair-token" type="password" className="ui-field" autoComplete="off" spellCheck={false} placeholder="Paste single-use token" value={token} disabled={isBusy} onChange={e => setToken(e.target.value)} />
            </div>
          </div>}

          {transport === 'ssh-tunnel' && <div className="ssis-rhosts-ssh-box">
            <h5>Hardened OS-ssh Tunnel Settings</h5>
            <div className="ssis-rhost-policy-grid">
              <div className="ssis-form-field">
                <label htmlFor="ssis-pair-ssh-host">SSH Host / Bastion</label>
                <input id="ssis-pair-ssh-host" type="text" className="ui-field" placeholder="win-etl-01.corp.local" value={sshHost} disabled={isBusy} onChange={e => setSshHost(e.target.value)} />
              </div>
              <div className="ssis-form-field">
                <label htmlFor="ssis-pair-ssh-port">SSH Port</label>
                <input id="ssis-pair-ssh-port" type="number" className="ui-field" min={1} max={65535} step={1} value={sshPort} disabled={isBusy} aria-invalid={sshPortInvalid} onChange={e => setSshPort(e.target.value)} />
                {sshPortInvalid && <span className="ssis-rhosts-uri-preview is-err" role="alert">SSH port must be an integer between 1 and 65535.</span>}
              </div>
              <div className="ssis-form-field">
                <label htmlFor="ssis-pair-ssh-user">SSH Username</label>
                <input id="ssis-pair-ssh-user" type="text" className="ui-field" placeholder="etl-admin" value={sshUser} disabled={isBusy} onChange={e => setSshUser(e.target.value)} />
              </div>
              <div className="ssis-form-field">
                <label htmlFor="ssis-pair-ssh-identity">Identity File (optional, IdentitiesOnly=yes)</label>
                <input id="ssis-pair-ssh-identity" type="text" className="ui-field" placeholder="~/.ssh/id_ed25519" value={sshIdentityFile} disabled={isBusy} onChange={e => setSshIdentityFile(e.target.value)} />
              </div>
              <div className="ssis-form-field ssis-rhost-field-wide">
                <label htmlFor="ssis-pair-ssh-known-hosts">Known Hosts File (optional, StrictHostKeyChecking=yes)</label>
                <input id="ssis-pair-ssh-known-hosts" type="text" className="ui-field" placeholder="~/.ssh/known_hosts" value={sshKnownHostsFile} disabled={isBusy} onChange={e => setSshKnownHostsFile(e.target.value)} />
              </div>
            </div>
          </div>}
        </div>}
      </div>

      <DialogFooter
        leading={view === 'list' ? <button type="button" className="ui-button" data-control-variant="secondary" disabled={isBusy} onClick={() => void handleRefresh()}>
          <Icon name={refreshing ? 'loading' : 'refresh'} spin={refreshing} />
          <span>Refresh</span>
        </button> : undefined}
        trailing={<>
          {view === 'pair' && <button
            type="button"
            className="ui-button primary"
            disabled={!canSubmitPair}
            data-testid="ssis-remote-hosts-submit-pair"
            onClick={() => void handlePairSubmit()}
          >
            <Icon name={pairing ? 'loading' : 'key'} spin={pairing} />
            <span>{pairing ? 'Pairing…' : 'Pair & Verify Host'}</span>
          </button>}
          <button ref={setCloseBtnEl} className="ui-button" data-control-variant="secondary" type="button" disabled={isBusy} onClick={close}>Close</button>
        </>}
      />
    </div>
  </DialogWindow>
}
