import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  formatShortSha256,
  type SsisPluginEntry,
  type SsisPluginExternalToolProbe,
  type SsisPluginsInstallInput,
  type SsisPluginsPinInput,
  type SsisPluginsProbeToolsInput,
  type SsisPluginsRemoveInput,
  type SsisPluginsSnapshot
} from '../../../shared/ssis-studio/plugins'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface PluginManagerModalProps {
  readonly snapshot: SsisPluginsSnapshot
  readonly busy: boolean
  readonly onRefresh: () => Promise<void>
  readonly onInstall: (input?: SsisPluginsInstallInput) => Promise<SsisPluginEntry | null>
  readonly onPin: (input: SsisPluginsPinInput) => Promise<SsisPluginEntry>
  readonly onRemove: (input: SsisPluginsRemoveInput) => Promise<void>
  readonly onProbeTools: (input?: SsisPluginsProbeToolsInput) => Promise<void>
  readonly onTrustWorkspace?: () => void
  readonly onClose: () => void
}

function pinBadgeMeta(pinStatus: string): { readonly label: string; readonly tone: 'ok' | 'warn' | 'err' | 'neutral'; readonly icon: 'pinned' | 'pin' | 'error' } {
  if (pinStatus === 'pinned') return { label: 'Pinned (.varia/plugins.lock.json)', tone: 'ok', icon: 'pinned' }
  if (pinStatus === 'tampered') return { label: 'Lockfile Digest Mismatch', tone: 'err', icon: 'error' }
  return { label: 'Unpinned', tone: 'warn', icon: 'pin' }
}

function signatureBadgeMeta(sigStatus: string, publisher?: string): { readonly label: string; readonly tone: 'ok' | 'warn' | 'err' | 'neutral' } {
  if (sigStatus === 'verified') return { label: publisher ? `Ed25519 Verified · ${publisher}` : 'Ed25519 Verified', tone: 'ok' }
  if (sigStatus === 'selfSigned') return { label: 'Self-Signed (Unverified Key)', tone: 'warn' }
  if (sigStatus === 'invalid') return { label: 'Invalid Signature', tone: 'err' }
  return { label: 'Unsigned', tone: 'neutral' }
}

function ilVerdictMeta(plugin: SsisPluginEntry): { readonly label: string; readonly tone: 'ok' | 'warn' | 'err' } {
  if (!plugin.ilPortability.isCrossPlatformCompatible) {
    return { label: 'IL Scan Blocked', tone: 'err' }
  }
  if (plugin.ilPortability.hasDynamicReflectionWarnings) {
    return { label: 'Pure-IL · Reflection Warning', tone: 'warn' }
  }
  return { label: 'Pure-IL Verified', tone: 'ok' }
}

function toolProbeBadgeMeta(
  probe: SsisPluginExternalToolProbe | undefined,
  workspaceTrusted: boolean
): { readonly label: string; readonly tone: 'ok' | 'warn' | 'err' | 'neutral' } {
  if (!workspaceTrusted) {
    return { label: 'Blocked (Restricted Mode)', tone: 'warn' }
  }
  if (!probe) {
    return { label: 'Not Probed', tone: 'neutral' }
  }
  if (probe.available) {
    return { label: probe.detectedVersion ? `Available v${probe.detectedVersion}` : 'Available', tone: 'ok' }
  }
  if (probe.status === 'versionTooOld') {
    return { label: probe.detectedVersion ? `v${probe.detectedVersion} < ${probe.minVersion ?? ''}` : 'Version Too Old', tone: 'err' }
  }
  if (probe.status === 'timeout') {
    return { label: 'Timed Out', tone: 'err' }
  }
  if (probe.status === 'blockedUntrusted') {
    return { label: 'Blocked (Restricted Mode)', tone: 'warn' }
  }
  if (probe.status === 'blockedUnverified') {
    return { label: 'Blocked (Unverified)', tone: 'err' }
  }
  return { label: 'Missing', tone: 'err' }
}

/**
 * Cross-Platform SSIS Plugin Bundle Manager (`SSIS Studio › Plugins…`).
 * Manages hardened `.varia-ssis-pkg.zip` bundles in `~/.varia/ssis-plugins/`, workspace
 * `.varia/plugins.lock.json` SHA-256 pins, zero-execution `PEReader` IL portability verdicts,
 * and Workspace-Trust-gated `externalTools` probes.
 */
export default function PluginManagerModal({
  snapshot,
  busy,
  onRefresh,
  onInstall,
  onPin,
  onRemove,
  onProbeTools,
  onTrustWorkspace,
  onClose
}: PluginManagerModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const [activeAction, setActiveAction] = useState<{ readonly key: string; readonly op: 'pin' | 'probe' | 'remove' } | null>(null)
  const [confirmRemoveKey, setConfirmRemoveKey] = useState<string | null>(null)
  const [installing, setInstalling] = useState(false)
  const [probingAll, setProbingAll] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [localError, setLocalError] = useState('')
  const [localNotice, setLocalNotice] = useState('')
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

  const isBusy = busy || installing || probingAll || refreshing || activeAction !== null

  const close = () => {
    if (isBusy) return
    setConfirmRemoveKey(null)
    onClose()
    returnFocusTo(returnFocus)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
    if (event.key === 'Escape' && confirmRemoveKey !== null && !isBusy) {
      event.preventDefault()
      event.stopPropagation()
      setConfirmRemoveKey(null)
      return
    }
    if ((event.key === 'Escape' || closesDialogWindow(event, platform)) && !isBusy) {
      event.preventDefault()
      event.stopPropagation()
      close()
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
        setLocalError(err instanceof Error ? err.message : 'Could not refresh installed SSIS plugins.')
      }
    } finally {
      if (mountedRef.current) setRefreshing(false)
    }
  }

  const handleInstall = async () => {
    setLocalError('')
    setLocalNotice('')
    setInstalling(true)
    try {
      const installed = await onInstall({ pinToWorkspace: snapshot.hasWorkspace })
      if (mountedRef.current && installed) {
        setLocalNotice(`Installed ${installed.displayName} (${installed.id}@${installed.version}).`)
      }
    } catch (err) {
      if (mountedRef.current) {
        setLocalError(err instanceof Error ? err.message : 'Could not install plugin bundle.')
      }
    } finally {
      if (mountedRef.current) setInstalling(false)
    }
  }

  const handleProbeAll = async () => {
    setLocalError('')
    setLocalNotice('')
    setProbingAll(true)
    try {
      await onProbeTools()
      if (mountedRef.current) {
        setLocalNotice('Completed external tool probes for verified installed plugins.')
      }
    } catch (err) {
      if (mountedRef.current) {
        setLocalError(err instanceof Error ? err.message : 'Could not probe external tools.')
      }
    } finally {
      if (mountedRef.current) setProbingAll(false)
    }
  }

  const runPluginAction = async (key: string, op: 'pin' | 'probe' | 'remove', fn: () => Promise<void>) => {
    setLocalError('')
    setLocalNotice('')
    setConfirmRemoveKey(null)
    setActiveAction({ key, op })
    try {
      await fn()
    } catch (err) {
      if (mountedRef.current) {
        setLocalError(err instanceof Error ? err.message : 'Plugin operation failed.')
      }
    } finally {
      if (mountedRef.current) setActiveAction(null)
    }
  }

  const pinnedCount = snapshot.plugins.filter(p => p.pinStatus === 'pinned').length
  const pureIlCount = snapshot.plugins.filter(p => p.ilPortability.isCrossPlatformCompatible && p.integrityStatus === 'verified').length
  const totalToolsCount = snapshot.plugins.reduce((sum, p) => sum + p.externalTools.length, 0)
  const verifiedToolsCount = snapshot.plugins
    .filter(p => p.integrityStatus === 'verified' && p.pinStatus !== 'tampered' && p.signatureStatus !== 'invalid')
    .reduce((sum, p) => sum + p.externalTools.length, 0)

  return <DialogWindow kind="ssisPlugins" title="SSIS Cross-Platform Plugins" onClose={close}>
    <div
      ref={dialogRef}
      className="connection-modal ssis-modal ssis-plugins-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-plugins-title"
      data-testid="ssis-plugins-modal"
      onKeyDown={onKeyDown}
    >
      <DialogHeading
        id="ssis-plugins-title"
        icon="package"
        title="SSIS Cross-Platform Plugins"
        closeLabel="Close SSIS Cross-Platform Plugins"
        disabled={isBusy}
        onClose={close}
      />

      <div className="connection-scroll ssis-plugins-body">
        <p className="ssis-plugins-subtitle">
          Hardened <code>.varia-ssis-pkg.zip</code> bundles · SHA-256 lockfile pinning · Clean-room <code>ManagedDTS</code> ALC facade
        </p>
        {!snapshot.workspaceTrusted && <div className="ssis-plugins-restricted-banner" role="alert" data-testid="ssis-plugins-restricted-banner">
          <Icon name="lock" />
          <div className="ssis-plugins-restricted-copy">
            <strong>Restricted Mode — Plugin Execution &amp; Tool Probes Disabled</strong>
            <span>
              {snapshot.hasWorkspace
                ? 'This workspace is untrusted. Static SHA-256 verification and PEReader IL scans remain visible, but installing bundles, pinning .varia/plugins.lock.json, loading plugin DLLs, and probing externalTools are blocked.'
                : 'Open and trust an SSIS workspace to install plugin bundles, pin SHA-256 digests in .varia/plugins.lock.json, or probe external CLI tools.'}
            </span>
          </div>
          {snapshot.hasWorkspace && onTrustWorkspace && <button
            type="button"
            className="ui-button primary"
            disabled={isBusy}
            data-testid="ssis-plugins-trust-btn"
            onClick={onTrustWorkspace}
          >
            <Icon name="workspace-trusted" />
            <span>Trust Workspace</span>
          </button>}
        </div>}

        <div className="ssis-plugins-summary-bar" aria-label="Plugin inventory summary">
          <div className="ssis-plugins-stat">
            <span>Installed</span>
            <strong>{snapshot.plugins.length}</strong>
          </div>
          <div className="ssis-plugins-stat">
            <span>SHA-256 Pinned</span>
            <strong>{pinnedCount}</strong>
          </div>
          <div className="ssis-plugins-stat">
            <span>Pure-IL Verified</span>
            <strong>{pureIlCount}</strong>
          </div>
          <div className="ssis-plugins-stat">
            <span>External Tools</span>
            <strong>{totalToolsCount}</strong>
          </div>
          <div className="ssis-plugins-toolbar">
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={isBusy || !snapshot.workspaceTrusted || verifiedToolsCount === 0}
              data-testid="ssis-plugins-probe-all-btn"
              title={!snapshot.workspaceTrusted ? 'Trust the workspace to run externalTools probes' : verifiedToolsCount === 0 ? 'No verified plugins declare external tools' : 'Probe declared external CLI tools'}
              onClick={() => void handleProbeAll()}
            >
              <Icon name={probingAll ? 'loading' : 'tools'} spin={probingAll} />
              <span>{probingAll ? 'Probing…' : 'Probe Tools'}</span>
            </button>
            <button
              type="button"
              className="ui-button primary"
              disabled={isBusy || !snapshot.workspaceTrusted}
              data-testid="ssis-plugins-install-btn"
              title={!snapshot.workspaceTrusted ? 'Trust the workspace to install plugin bundles' : 'Install a .varia-ssis-pkg.zip plugin bundle'}
              onClick={() => void handleInstall()}
            >
              <Icon name={installing ? 'loading' : 'add'} spin={installing} />
              <span>{installing ? 'Installing…' : 'Install Bundle…'}</span>
            </button>
          </div>
        </div>

        {localError && <div className="ssis-plugins-banner err" role="alert">
          <Icon name="error" />
          <span>{localError}</span>
        </div>}

        {localNotice && <div className="ssis-plugins-banner ok" role="status">
          <Icon name="check" />
          <span>{localNotice}</span>
        </div>}

        {snapshot.plugins.length === 0 ? <div className="ssis-plugins-empty" data-testid="ssis-plugins-empty">
          <Icon name="package" />
          <h3>No Cross-Platform SSIS Plugins Installed</h3>
          <p>
            Install a hardened <code>.varia-ssis-pkg.zip</code> bundle to run pure-IL custom SSIS tasks
            natively on Windows, Linux, and macOS via the clean-room <code>ManagedDTS</code> facade.
          </p>
        </div> : <div className="ssis-plugins-list" role="list" aria-label="Installed SSIS plugins">
          {snapshot.plugins.map(plugin => {
            const key = `${plugin.id}@${plugin.version}`
            const pinning = activeAction?.key === key && activeAction.op === 'pin'
            const probing = activeAction?.key === key && activeAction.op === 'probe'
            const removing = activeAction?.key === key && activeAction.op === 'remove'
            const confirmingRemove = confirmRemoveKey === key
            const pinMeta = pinBadgeMeta(plugin.pinStatus)
            const sigMeta = signatureBadgeMeta(plugin.signatureStatus, plugin.publisher)
            const ilMeta = ilVerdictMeta(plugin)
            const integrityOk = plugin.integrityStatus === 'verified'
            const pluginVerified = integrityOk && plugin.pinStatus !== 'tampered' && plugin.signatureStatus !== 'invalid'
            const canPin = snapshot.workspaceTrusted && snapshot.hasWorkspace && integrityOk && plugin.signatureStatus !== 'invalid' && plugin.pinStatus !== 'pinned'
            const canProbe = snapshot.workspaceTrusted && pluginVerified && plugin.externalTools.length > 0

            return <article key={key} role="listitem" className={`ssis-plugin-card${!integrityOk || plugin.pinStatus === 'tampered' ? ' is-tampered' : ''}`} data-testid={`ssis-plugin-card-${plugin.id}`}>
              <div className="ssis-plugin-card-head">
                <div className="ssis-plugin-card-title">
                  <div className="ssis-plugin-title-row">
                    <strong>{plugin.displayName}</strong>
                    <code className="ssis-plugin-slug">{key}</code>
                    <span className={`ssis-pill ${pinMeta.tone}`} data-testid={`ssis-plugin-pin-${plugin.id}`}>
                      <Icon name={pinMeta.icon} />
                      <span>{pinMeta.label}</span>
                    </span>
                    <span className={`ssis-pill ${integrityOk ? 'ok' : 'err'}`}>
                      <Icon name={integrityOk ? 'verified' : 'error'} />
                      <span>{integrityOk ? 'SHA-256 Verified' : 'Integrity Tampered'}</span>
                    </span>
                    <span className={`ssis-pill ${sigMeta.tone}`}>
                      <span>{sigMeta.label}</span>
                    </span>
                    <span className={`ssis-pill ${ilMeta.tone}`} data-testid={`ssis-plugin-il-${plugin.id}`}>
                      <Icon name={ilMeta.tone === 'ok' ? 'check' : ilMeta.tone === 'warn' ? 'warning' : 'error'} />
                      <span>{ilMeta.label}</span>
                    </span>
                  </div>
                  {plugin.description && <p className="ssis-plugin-desc">{plugin.description}</p>}
                </div>

                <div className="ssis-plugin-card-actions">
                  {canPin && <button
                    type="button"
                    className="ui-button"
                    data-control-variant="secondary"
                    disabled={isBusy}
                    data-testid={`ssis-plugin-pin-btn-${plugin.id}`}
                    onClick={() => void runPluginAction(key, 'pin', async () => {
                      await onPin({ id: plugin.id, version: plugin.version })
                      if (mountedRef.current) setLocalNotice(`Pinned ${key} to workspace .varia/plugins.lock.json.`)
                    })}
                  >
                    <Icon name={pinning ? 'loading' : 'pin'} spin={pinning} />
                    <span>Pin</span>
                  </button>}
                  {plugin.externalTools.length > 0 && <button
                    type="button"
                    className="ui-button"
                    data-control-variant="secondary"
                    disabled={isBusy || !canProbe}
                    title={!snapshot.workspaceTrusted ? 'Trust workspace to probe external tools' : !pluginVerified ? 'Cannot probe tools for tampered or invalid-signature plugin' : 'Probe external tools for this plugin'}
                    onClick={() => void runPluginAction(key, 'probe', async () => {
                      await onProbeTools({ id: plugin.id, version: plugin.version })
                      if (mountedRef.current) setLocalNotice(`Probed external tools for ${key}.`)
                    })}
                  >
                    <Icon name={probing ? 'loading' : 'tools'} spin={probing} />
                    <span>Probe</span>
                  </button>}
                  {confirmingRemove ? <>
                    <button
                      type="button"
                      className="ui-button primary"
                      disabled={isBusy}
                      data-testid={`ssis-plugin-confirm-remove-btn-${plugin.id}`}
                      onClick={() => void runPluginAction(key, 'remove', async () => {
                        await onRemove({ id: plugin.id, version: plugin.version })
                        if (mountedRef.current) setLocalNotice(`Removed plugin ${key}.`)
                      })}
                    >
                      <Icon name={removing ? 'loading' : 'trash'} spin={removing} />
                      <span>Confirm Remove</span>
                    </button>
                    <button
                      type="button"
                      className="ui-button"
                      data-control-variant="secondary"
                      disabled={isBusy}
                      onClick={() => setConfirmRemoveKey(null)}
                    >
                      Cancel
                    </button>
                  </> : <button
                    type="button"
                    className="ui-button"
                    data-control-variant="secondary"
                    disabled={isBusy}
                    data-testid={`ssis-plugin-remove-btn-${plugin.id}`}
                    onClick={() => setConfirmRemoveKey(key)}
                  >
                    <Icon name={removing ? 'loading' : 'trash'} spin={removing} />
                    <span>Remove</span>
                  </button>}
                </div>
              </div>

              {plugin.verificationError && <div className="ssis-plugins-banner err ssis-plugin-inline-alert" role="alert">
                <Icon name="error" />
                <span>{plugin.verificationError}</span>
              </div>}

              <div className="ssis-plugin-meta-grid">
                <div className="ssis-plugin-meta-item">
                  <span className="ssis-plugin-meta-label">Entry Assembly</span>
                  <code>{plugin.entryAssembly}</code>
                </div>
                <div className="ssis-plugin-meta-item">
                  <span className="ssis-plugin-meta-label">Bundle SHA-256</span>
                  <code title={plugin.bundleSha256}>{formatShortSha256(plugin.bundleSha256)}</code>
                </div>
                <div className="ssis-plugin-meta-item">
                  <span className="ssis-plugin-meta-label">Entry DLL SHA-256</span>
                  <code title={plugin.entryAssemblySha256}>{formatShortSha256(plugin.entryAssemblySha256)}</code>
                </div>
                <div className="ssis-plugin-meta-item">
                  <span className="ssis-plugin-meta-label">Supported OS</span>
                  <div className="ssis-plugin-chip-row">
                    {plugin.supportedOs.map(os => <span key={os} className={`ssis-pill ${os === 'any' || os === snapshot.currentOs ? 'info' : 'neutral'}`}>{os}</span>)}
                  </div>
                </div>
              </div>

              <div className="ssis-plugin-section">
                <span className="ssis-plugin-meta-label">Declared CreationNames</span>
                <div className="ssis-plugin-chip-row">
                  {plugin.creationNames.map(cn => <code key={cn} className="ssis-plugin-creation-chip">{cn}</code>)}
                </div>
              </div>

              {plugin.ilPortability.findings.length > 0 && <div className="ssis-plugin-section">
                <span className="ssis-plugin-meta-label">PEReader Static IL Findings</span>
                <ul className="ssis-plugin-findings-list">
                  {plugin.ilPortability.findings.slice(0, 6).map((f, idx) => <li key={`${f.kind}-${f.symbol}-${idx}`} className={`ssis-plugin-finding severity-${f.severity}`}>
                    <Icon name={f.severity === 'blocker' ? 'error' : 'warning'} />
                    <code>{f.symbol}</code>
                    <span>{f.message}</span>
                  </li>)}
                  {plugin.ilPortability.findings.length > 6 && (
                    <li className="ssis-plugin-finding is-more">
                      <span>+{plugin.ilPortability.findings.length - 6} more</span>
                    </li>
                  )}
                </ul>
              </div>}

              {plugin.externalTools.length > 0 && <div className="ssis-plugin-section" data-testid={`ssis-plugin-tools-${plugin.id}`}>
                <span className="ssis-plugin-meta-label">External Tools</span>
                <div className="ssis-plugin-tools-grid">
                  {plugin.externalTools.map(tool => {
                    const probe = plugin.externalToolProbes?.find(p => p.name.toLowerCase() === tool.name.toLowerCase())
                    const meta = toolProbeBadgeMeta(probe, snapshot.workspaceTrusted)
                    return <div key={tool.name} className="ssis-plugin-tool-row">
                      <div className="ssis-plugin-tool-info">
                        <strong>{tool.name}</strong>
                        <code>{tool.command}{tool.probeArgs?.length ? ` ${tool.probeArgs.join(' ')}` : ''}</code>
                        {tool.minVersion && <span className="ssis-plugin-tool-min">min v{tool.minVersion}</span>}
                      </div>
                      <span className={`ssis-pill ${meta.tone}`} title={probe?.error ?? probe?.outputSnippet ?? ''}>
                        <Icon name={meta.tone === 'ok' ? 'check' : meta.tone === 'warn' ? 'lock' : meta.tone === 'err' ? 'error' : 'info'} />
                        <span>{meta.label}</span>
                      </span>
                    </div>
                  })}
                </div>
              </div>}
            </article>
          })}
        </div>}
      </div>

      <DialogFooter
        leading={<div className="ssis-plugins-footer-leading">
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={isBusy} onClick={() => void handleRefresh()}>
            <Icon name={refreshing ? 'loading' : 'refresh'} spin={refreshing} />
            <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
          </button>
          {snapshot.storeRoot && <span className="ssis-plugins-store-hint" title={snapshot.storeRoot}>
            Store: <code>~/.varia/ssis-plugins</code> · OS: <code>{snapshot.currentOs}</code>
          </span>}
        </div>}
        trailing={<button ref={setCloseBtnEl} className="ui-button" data-control-variant="secondary" type="button" disabled={isBusy} onClick={close}>Close</button>}
      />
    </div>
  </DialogWindow>
}
