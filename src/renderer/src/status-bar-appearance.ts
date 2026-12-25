import type { CSSProperties } from 'react'
import type { ConnectionTarget } from '../../shared/connection-targets'
import { environmentPreset } from '../../shared/environments'
import { connectionPresets } from '../../shared/theme/connection-colors'
import type { QueryTab } from './documents'
import { resolveMultiTargets } from './MultiTargetPopover'
import type { LiveConnection } from './services/connections'

const redPresetColor = connectionPresets.find(preset => preset.name === 'red')!.stored
const purplePresetColor = connectionPresets.find(preset => preset.name === 'purple')!.stored

/** Computes the status bar's accent color and PROD environment tag for single- or multi-target tabs. */
export function statusBarAppearance(
  tab: Pick<QueryTab, 'multiMode' | 'multiTargets'>,
  connection: Pick<LiveConnection, 'color' | 'displayName' | 'server' | 'options'> | undefined,
  connections: readonly LiveConnection[],
  rememberedTargets: readonly ConnectionTarget[]
): { readonly accentColor?: string; readonly environment?: string; readonly environmentAbout?: string } {
  if (!tab.multiMode) {
    return {
      accentColor: connection?.color,
      environment: connection?.options.environment,
      environmentAbout: connection?.displayName || connection?.server
    }
  }
  const multiEnabled = resolveMultiTargets(tab, connections, rememberedTargets).filter(item => item.target.enabled)
  const prodTargets = multiEnabled.filter(item => environmentPreset(item.environment) === 'Production')
  const prodTarget = prodTargets[0]
  const accentColor = prodTarget
    ? (prodTarget.color ?? redPresetColor)
    : tab.multiMode === 'cross'
      ? purplePresetColor
      : multiEnabled.find(item => item.color)?.color
  return {
    accentColor,
    environment: prodTargets.length > 0 ? 'Production' : undefined,
    environmentAbout: prodTargets.length > 0
      ? `${prodTargets.length} Production ${prodTargets.length === 1 ? 'target' : 'targets'}`
      : undefined
  }
}

/** A status bar's connection color. The stylesheet draws it over the bar, so a colored bar's contents stay where a plain one's are. */
export const connectionEdge = (accent: string | undefined): { readonly 'data-connection-accent'?: ''; readonly style?: CSSProperties } =>
  accent ? { 'data-connection-accent': '', style: { '--status-accent': accent } as CSSProperties } : {}
