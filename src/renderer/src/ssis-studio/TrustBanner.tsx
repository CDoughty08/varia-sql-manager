import Icon from '../Icon'

export interface TrustBannerProps {
  /** Compact variant sits inside the Solution Explorer sidebar; full variant sits in the main workspace surface. */
  readonly compact?: boolean
  readonly folderLabel: string
  readonly busy?: boolean
  readonly onTrust: () => void
}

/**
 * Restricted Mode banner shown for newly opened SSIS workspaces and external `.dtproj` roots until explicitly trusted.
 * Active operations (builds, C# script compilation, local runs, COM editors, deployments) stay blocked in Restricted Mode.
 */
export default function TrustBanner({ compact = false, folderLabel, busy = false, onTrust }: TrustBannerProps) {
  return <div className={`ssis-trust-banner${compact ? ' is-compact' : ''}`} role="region" aria-label="Workspace trust notice">
    <div className="ssis-trust-banner-row">
      <span className="ssis-trust-banner-icon" aria-hidden="true"><Icon name="warning" /></span>
      <div className="ssis-trust-banner-copy">
        <strong>Restricted Mode</strong>
        <span>
          {compact
            ? 'Builds, runs, deployments, and connection tests are blocked until this folder is trusted.'
            : `Workspace "${folderLabel}" is untrusted. Viewing metadata is safe, while builds, C# script compilation, COM editors, local runs, and deployments stay disabled until you trust this folder.`}
        </span>
      </div>
    </div>
    <button
      type="button"
      className="ui-button ssis-trust-action"
      data-control-variant="secondary"
      disabled={busy}
      // A second click belongs to whatever was under the pointer for the first one, before this banner moved there.
      onClick={event => { if (event.detail <= 1) onTrust() }}
    >
      <Icon name="workspace-trusted" />
      <span>Trust Folder</span>
    </button>
  </div>
}
