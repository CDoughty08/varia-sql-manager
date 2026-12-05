// Calm Pro Data Flow Component Toolbox sidebar (Sources, Transforms, Destinations,
// plus dynamically discovered Installed Extensions) with drag-and-drop & click insertion (PR 3B + PR 3C-5).
import { useMemo, useState } from 'react'
import {
  ssisDataFlowToolbox,
  type SsisDataFlowComponentKind,
  type SsisDataFlowToolboxCategory,
  type SsisDataFlowToolboxItem
} from '../../../../shared/ssis-studio/dataflow'
import {
  isValidExtensionIconDataUrl,
  type SsisExtensionComponentRole,
  type SsisExtensionComponentView,
  type SsisExtensionsCatalogResult
} from '../../../../shared/ssis-studio/extensions'
import Icon from '../../Icon'
import SsisComponentIcon from '../SsisComponentIcon'

export const SSIS_DF_TOOLBOX_MIME = 'application/x-varia-ssis-df-toolbox'
export const SSIS_DF_TOOLBOX_EXT_MIME = 'application/x-varia-ssis-df-ext-comp'

export interface DataFlowToolboxProps {
  readonly disabled?: boolean
  readonly onInsert: (kind: SsisDataFlowComponentKind) => void
  readonly onInsertExtension?: (extension: SsisExtensionComponentView) => void
  readonly extensions?: SsisExtensionsCatalogResult | null
  readonly extensionsLoading?: boolean
  readonly extensionsError?: string
  readonly onScanExtensions?: (forceRefresh?: boolean) => void
}

const categories: readonly SsisDataFlowToolboxCategory[] = ['Sources', 'Transforms', 'Destinations']
const EXTENSIONS_SECTION_KEY = '__installed_extensions__'

function roleBadgeLabel(role: SsisExtensionComponentRole): string {
  if (role === 'source') return 'Source'
  if (role === 'destination') return 'Dest'
  return 'Transform'
}

function roleTone(role: SsisExtensionComponentRole): 'blue' | 'success' | 'accent' {
  if (role === 'source') return 'blue'
  if (role === 'destination') return 'success'
  return 'accent'
}

function extensionCompIcon(ext: SsisExtensionComponentView): 'cloud' | 'plug' {
  const vendor = (ext.vendor ?? '').toLowerCase()
  const name = ext.name.toLowerCase()
  if (vendor.includes('azure') || name.includes('azure') || name.includes('flexible file')) return 'cloud'
  return 'plug'
}

export default function DataFlowToolbox({
  disabled,
  onInsert,
  onInsertExtension,
  extensions,
  extensionsLoading = false,
  extensionsError = '',
  onScanExtensions
}: DataFlowToolboxProps) {
  const [filter, setFilter] = useState('')
  const [collapsed, setCollapsed] = useState<Readonly<Record<string, boolean>>>({})

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase()
    const items = q
      ? ssisDataFlowToolbox.filter(item =>
          item.label.toLowerCase().includes(q)
          || item.description.toLowerCase().includes(q)
          || item.category.toLowerCase().includes(q)
        )
      : ssisDataFlowToolbox
    return categories
      .map(category => ({
        category,
        items: items.filter(item => item.category === category)
      }))
      .filter(group => group.items.length > 0)
  }, [filter])

  const filteredExtensions = useMemo(() => {
    const all = extensions?.components ?? []
    const q = filter.trim().toLowerCase()
    if (!q) return all
    return all.filter(item =>
      item.name.toLowerCase().includes(q)
      || (item.description ?? '').toLowerCase().includes(q)
      || (item.vendor ?? '').toLowerCase().includes(q)
      || item.role.toLowerCase().includes(q)
      || item.creationName.toLowerCase().includes(q)
    )
  }, [extensions?.components, filter])

  const toggleSection = (key: string) => {
    setCollapsed(prev => ({ ...prev, [key]: !prev[key] }))
  }

  const showExtensionsSection = onScanExtensions !== undefined || extensions !== undefined
  const extCollapsed = !filter && !!collapsed[EXTENSIONS_SECTION_KEY]
  const hasAnyMatches = grouped.length > 0 || filteredExtensions.length > 0

  return <aside className="ssis-toolbox" aria-label="SSIS Data Flow Toolbox">
    <div className="ssis-toolbox-header">
      <span className="ssis-toolbox-title">Data Flow Toolbox</span>
      <span className="ssis-toolbox-hint">Drag or click</span>
    </div>

    <div className="ssis-toolbox-search-row">
      <div className="ssis-search-box">
        <Icon name="search" />
        <input
          type="search"
          value={filter}
          placeholder="Filter components & extensions…"
          aria-label="Filter Data Flow components"
          onChange={event => setFilter(event.target.value)}
        />
        {filter && <button
          type="button"
          className="ui-button icon-button ssis-search-clear"
          aria-label="Clear filter"
          onClick={() => setFilter('')}
        >
          <Icon name="close" />
        </button>}
      </div>
    </div>

    <div className="ssis-toolbox-scroll" role="list" aria-label="Data Flow sources, transforms, and destinations">
      {!hasAnyMatches && filter && <div className="ssis-toolbox-empty">No matching Data Flow components or extensions.</div>}

      {grouped.map(group => {
        const isCollapsed = !filter && !!collapsed[group.category]
        return <section key={group.category} className="ssis-toolbox-section">
          <button
            type="button"
            className="ssis-toolbox-cat"
            aria-expanded={!isCollapsed}
            onClick={() => toggleSection(group.category)}
          >
            <Icon name={isCollapsed ? 'chevron-right' : 'chevron-down'} />
            <span>{group.category}</span>
            <span className="ssis-toolbox-count">{group.items.length}</span>
          </button>
          {!isCollapsed && group.items.map((item: SsisDataFlowToolboxItem) => <div
            key={item.kind}
            className={`ssis-toolbox-item${disabled ? ' is-disabled' : ''}`}
            role="listitem"
            tabIndex={disabled ? -1 : 0}
            draggable={!disabled}
            data-ssis-df-toolbox-kind={item.kind}
            title={`Drag onto Data Flow canvas or click to add ${item.label}`}
            onDragStart={event => {
              if (disabled) { event.preventDefault(); return }
              event.dataTransfer.setData(SSIS_DF_TOOLBOX_MIME, item.kind)
              event.dataTransfer.setData('text/plain', item.kind)
              event.dataTransfer.effectAllowed = 'copy'
            }}
            onClick={() => { if (!disabled) onInsert(item.kind) }}
            onKeyDown={event => {
              if (!disabled && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault()
                onInsert(item.kind)
              }
            }}
          >
            <span className={`ssis-toolbox-ic tone-${item.accent}`} aria-hidden="true">
              <Icon name={item.icon} />
            </span>
            <span className="ssis-toolbox-copy">
              <span className="ssis-toolbox-name">{item.label}</span>
              <span className="ssis-toolbox-desc">{item.description}</span>
            </span>
          </div>)}
        </section>
      })}

      {showExtensionsSection && (!filter || filteredExtensions.length > 0) && <section className="ssis-toolbox-section" aria-label="Installed Extensions">
        <div className="ssis-toolbox-cat-row">
          <button
            type="button"
            className="ssis-toolbox-cat"
            aria-expanded={!extCollapsed}
            onClick={() => toggleSection(EXTENSIONS_SECTION_KEY)}
          >
            <Icon name={extCollapsed ? 'chevron-right' : 'chevron-down'} />
            <span>Installed Extensions</span>
            {extensions?.installed && <span className="ssis-toolbox-count">{filteredExtensions.length}</span>}
          </button>
          {onScanExtensions && <button
            type="button"
            className="ui-button icon-button ssis-toolbox-ext-scan"
            title={extensions ? 'Rescan installed SSIS Data Flow extensions' : 'Scan installed SSIS Data Flow extensions'}
            aria-label="Scan Installed Extensions"
            disabled={extensionsLoading}
            onClick={() => onScanExtensions(!!extensions)}
          >
            <Icon name={extensionsLoading ? 'loading' : 'refresh'} spin={extensionsLoading} />
          </button>}
        </div>

        {!extCollapsed && <>
          {extensionsLoading && !extensions && <div className="ssis-toolbox-ext-note" role="status">
            <Icon name="loading" spin />
            <span>Scanning local SSIS runtime…</span>
          </div>}

          {!extensionsLoading && extensionsError && <div className="ssis-toolbox-ext-note is-error" role="alert">
            <span>{extensionsError}</span>
          </div>}

          {!extensionsLoading && !extensions && !extensionsError && onScanExtensions && <div className="ssis-toolbox-ext-note">
            <span>Scan local SQL Server SSIS for Azure Feature Pack & 3rd-party components.</span>
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              onClick={() => onScanExtensions(false)}
            >
              <Icon name="refresh" />
              <span>Scan Extensions</span>
            </button>
          </div>}

          {extensions && !extensions.supported && <div className="ssis-toolbox-ext-note">
            <span>Requires Windows with local SQL Server SSIS runtime.</span>
          </div>}

          {extensions && extensions.supported && !extensions.installed && <div className="ssis-toolbox-ext-note">
            <span>{extensions.message || 'No local SQL Server SSIS runtime detected.'}</span>
          </div>}

          {extensions?.installed && filteredExtensions.length === 0 && <div className="ssis-toolbox-ext-note">
            <span>{filter ? 'No matching installed components.' : 'No additional installed components found.'}</span>
          </div>}

          {extensions?.installed && filteredExtensions.map(ext => {
            const canInsert = !disabled && !!onInsertExtension
            const tone = roleTone(ext.role)
            const hasCustomIcon = isValidExtensionIconDataUrl(ext.iconDataUrl)
            return <div
              key={ext.id || ext.creationName}
              className={`ssis-toolbox-item${!canInsert ? ' is-disabled' : ''}`}
              role="listitem"
              tabIndex={canInsert ? 0 : -1}
              draggable={canInsert}
              data-ssis-df-toolbox-ext={ext.creationName}
              title={`Drag onto Data Flow canvas or click to add ${ext.name}${ext.description ? ` — ${ext.description}` : ''}`}
              onDragStart={event => {
                if (!canInsert) { event.preventDefault(); return }
                const { iconDataUrl: _icon, ...dragPayload } = ext
                event.dataTransfer.setData(SSIS_DF_TOOLBOX_EXT_MIME, JSON.stringify(dragPayload))
                event.dataTransfer.setData('text/plain', ext.name)
                event.dataTransfer.effectAllowed = 'copy'
              }}
              onClick={() => { if (canInsert) onInsertExtension!(ext) }}
              onKeyDown={event => {
                if (canInsert && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault()
                  onInsertExtension!(ext)
                }
              }}
            >
              <span className={`ssis-toolbox-ic tone-${tone}${hasCustomIcon ? ' has-custom-icon' : ''}`} aria-hidden="true">
                <SsisComponentIcon iconDataUrl={ext.iconDataUrl} fallback={extensionCompIcon(ext)} size={16} />
              </span>
              <span className="ssis-toolbox-copy">
                <span className="ssis-toolbox-ext-head">
                  <span className="ssis-toolbox-name">{ext.name}</span>
                  <span className={`ssis-toolbox-role-badge tone-${tone}`}>{roleBadgeLabel(ext.role)}</span>
                </span>
                <span className="ssis-toolbox-desc">{ext.description || ext.vendor || 'Installed Data Flow component'}</span>
              </span>
            </div>
          })}
        </>}
      </section>}
    </div>
  </aside>
}
