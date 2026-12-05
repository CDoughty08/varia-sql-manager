// Renders a runtime-extracted component-registered PNG icon (data:image/png;base64,...) with instant fallback
// to Varia's built-in Calm Pro <Icon /> whenever no icon is defined, validation fails, or image decode fails (PR 3C-6).
import { useEffect, useState } from 'react'
import type { IconId } from '../../../shared/icons'
import { isValidExtensionIconDataUrl } from '../../../shared/ssis-studio/extensions'
import Icon from '../Icon'

export interface SsisComponentIconProps {
  readonly iconDataUrl?: string
  readonly fallback: IconId
  readonly size?: number
  readonly className?: string
}

export default function SsisComponentIcon({
  iconDataUrl,
  fallback,
  size = 16,
  className
}: SsisComponentIconProps) {
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [iconDataUrl])

  if (!failed && isValidExtensionIconDataUrl(iconDataUrl)) {
    return <img
      src={iconDataUrl}
      alt=""
      width={size}
      height={size}
      className={className ? `ssis-comp-icon-img ${className}` : 'ssis-comp-icon-img'}
      draggable={false}
      decoding="async"
      onError={() => setFailed(true)}
    />
  }

  return <Icon name={fallback} />
}
