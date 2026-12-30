import type { ReactNode } from 'react'
import Icon from '../Icon'

export interface TrustBannerProps {
  /** Compact variant sits inside the Solution Explorer sidebar; full variant sits in the main workspace surface. */
  readonly compact?: boolean
  /** What is untrusted, named in front of the message. */
  readonly folderLabel?: string
  readonly heading?: string
  readonly message?: ReactNode
  readonly busy?: boolean
  readonly onTrust?: () => void
  readonly extraActions?: ReactNode
  readonly role?: 'region' | 'status' | 'alert'
  readonly className?: string
  readonly testId?: string
  readonly trustButtonTestId?: string
}

/**
 * Shared Restricted Mode notice shown for untrusted SSIS workspaces and external `.dtproj` roots until explicitly trusted.
 * Active operations (builds, C# script compilation, local runs, COM editors, deployments) stay blocked in Restricted Mode.
 */
export default function TrustBanner({
  compact = false,
  folderLabel,
  heading = 'Restricted Mode',
  message,
  busy = false,
  onTrust,
  extraActions,
  role = 'region',
  className,
  testId,
  trustButtonTestId
}: TrustBannerProps) {
  const label = folderLabel?.trim()
  const defaultMessage = compact
    ? `${label ? `"${label}" is untrusted. ` : ''}Builds, runs, deployments, and connection tests are blocked until this folder is trusted.`
    : `${label ? `Workspace "${label}"` : 'This workspace'} is untrusted. Viewing metadata is safe, while builds, C# script compilation, COM editors, local runs, and deployments stay disabled until you trust this folder.`
  const classes = `ssis-trust-banner${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`
  const hasActions = Boolean(onTrust || extraActions)

  return <div
    className={classes}
    role={role}
    aria-label={role === 'region' ? 'Workspace trust notice' : undefined}
    data-testid={testId}
  >
    <div className="ssis-trust-banner-row">
      <span className="ssis-trust-banner-icon" aria-hidden="true"><Icon name="warning" /></span>
      <div className="ssis-trust-banner-copy">
        <strong>{heading}</strong>
        <span>{message ? <>{label ? `"${label}" is untrusted. ` : ''}{message}</> : defaultMessage}</span>
      </div>
    </div>
    {hasActions && <div className="ssis-trust-banner-actions">
      {onTrust && <button
        type="button"
        className="ui-button ssis-trust-action"
        data-control-variant="secondary"
        disabled={busy}
        data-testid={trustButtonTestId}
        // A second click belongs to whatever was under the pointer for the first one, before this banner moved there.
        onClick={event => { if (event.detail <= 1) onTrust() }}
      >
        <Icon name="workspace-trusted" />
        <span>Trust Folder</span>
      </button>}
      {extraActions}
    </div>}
  </div>
}
