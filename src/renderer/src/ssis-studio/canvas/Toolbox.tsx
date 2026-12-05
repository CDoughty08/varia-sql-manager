// Categorized SSIS Control Flow Toolbox with drag-and-drop, double-click insertion,
// and dynamically discovered Installed Extensions (PR 3A + PR 3C-5).
import { useMemo, useState } from 'react'
import {
  ssisControlFlowToolbox,
  type SsisExecutableKind,
  type SsisToolboxCategory,
  type SsisToolboxItem
} from '../../../../shared/ssis-studio/graph'
import {
  isValidExtensionIconDataUrl,
  type SsisExtensionsCatalogResult,
  type SsisExtensionTaskView
} from '../../../../shared/ssis-studio/extensions'
import Icon from '../../Icon'
import SsisComponentIcon from '../SsisComponentIcon'

export const SSIS_TOOLBOX_MIME = 'application/x-varia-ssis-kind'
export const SSIS_TOOLBOX_EXT_MIME = 'application/x-varia-ssis-ext-task'

export interface SsisToolboxProps {
  readonly onInsert: (kind: SsisExecutableKind) => void
  readonly onInsertExtension?: (extension: SsisExtensionTaskView) => void
  readonly extensions?: SsisExtensionsCatalogResult | null
  readonly extensionsLoading?: boolean
  readonly extensionsError?: string
  readonly onScanExtensions?: (forceRefresh?: boolean) => void
  readonly disabled?: boolean
}

const categoryOrder: readonly SsisToolboxCategory[] = ['Common', 'Containers', 'Other Tasks']
const EXTENSIONS_SECTION_KEY = '__installed_extensions__'

function extensionIconFor(item: SsisExtensionTaskView): 'cloud' | 'plug' {
  const vendor = (item.vendor ?? '').toLowerCase()
  const name = item.name.toLowerCase()
  if (vendor.includes('azure') || name.includes('azure') || name.includes('flexible file')) return 'cloud'
  return 'plug'
}

export default function Toolbox({
  onInsert,
  onInsertExtension,
  extensions,
  extensionsLoading = false,
  extensionsError = '',
  onScanExtensions,
  disabled
}: SsisToolboxProps) {
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Readonly<Record<string, boolean>>>({})

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase()
    const map = new Map<SsisToolboxCategory, SsisToolboxItem[]>()
    for (const cat of categoryOrder) map.set(cat, [])
    for (const item of ssisControlFlowToolbox) {
      if (q && !item.label.toLowerCase().includes(q) && !item.description.toLowerCase().includes(q)) continue
      map.get(item.category)!.push(item)
    }
    return categoryOrder
      .map(category => ({ category, items: map.get(category)! }))
      .filter(group => group.items.length > 0)
  }, [query])

  const filteredExtensions = useMemo(() => {
    const all = extensions?.tasks ?? []
    const q = query.trim().toLowerCase()
    if (!q) return all
    return all.filter(item =>
      item.name.toLowerCase().includes(q)
      || (item.description ?? '').toLowerCase().includes(q)
      || (item.vendor ?? '').toLowerCase().includes(q)
      || item.creationName.toLowerCase().includes(q)
    )
  }, [extensions?.tasks, query])

  const toggleSection = (key: string) => {
    setCollapsed(prev => ({ ...prev, [key]: !prev[key] }))
  }

  const showExtensionsSection = onScanExtensions !== undefined || extensions !== undefined
  const extCollapsed = !query && !!collapsed[EXTENSIONS_SECTION_KEY]
  const hasAnyMatches = grouped.length > 0 || filteredExtensions.length > 0

  return <aside className="ssis-toolbox" aria-label="SSIS Toolbox">
    <div className="ssis-toolbox-header">
      <span className="ssis-toolbox-title">SSIS Toolbox</span>
      <span className="ssis-toolbox-hint">Drag or double-click</span>
    </div>

    <div className="ssis-toolbox-search-row">
      <div className="ssis-search-box">
        <Icon name="search" />
        <input
          type="search"
          value={query}
          aria-label="Filter SSIS Toolbox"
          placeholder="Filter tasks & extensions…"
          onChange={event => setQuery(event.target.value)}
        />
        {query && <button
          type="button"
          className="ui-button icon-button ssis-search-clear"
          aria-label="Clear toolbox filter"
          onClick={() => setQuery('')}
        >
          <Icon name="close" />
        </button>}
      </div>
    </div>

    <div className="ssis-toolbox-scroll" role="list" aria-label="Control Flow tasks and containers">
      {!hasAnyMatches && query && <div className="ssis-toolbox-empty">No matching tasks or extensions.</div>}

      {grouped.map(group => {
        const isCollapsed = !query && !!collapsed[group.category]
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
          {!isCollapsed && group.items.map(item => <div
            key={item.kind}
            className={`ssis-toolbox-item${disabled ? ' is-disabled' : ''}`}
            role="listitem"
            tabIndex={disabled ? -1 : 0}
            draggable={!disabled}
            data-ssis-toolbox-kind={item.kind}
            title={`${item.label} — ${item.description}. Double-click or drag onto the canvas.`}
            onDragStart={event => {
              if (disabled) { event.preventDefault(); return }
              event.dataTransfer.setData(SSIS_TOOLBOX_MIME, item.kind)
              event.dataTransfer.setData('text/plain', item.kind)
              event.dataTransfer.effectAllowed = 'copy'
            }}
            onDoubleClick={() => { if (!disabled) onInsert(item.kind) }}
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

      {showExtensionsSection && (!query || filteredExtensions.length > 0) && <section className="ssis-toolbox-section" aria-label="Installed Extensions">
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
            title={extensions ? 'Rescan installed SSIS extensions' : 'Scan installed SSIS extensions'}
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
            <span>Scan local SQL Server SSIS for Azure Feature Pack & 3rd-party tasks.</span>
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
            <span>{query ? 'No matching installed extensions.' : 'No additional installed tasks found.'}</span>
          </div>}

          {extensions?.installed && filteredExtensions.map(ext => {
            const canInsert = !disabled && !!onInsertExtension
            const iconName = extensionIconFor(ext)
            const hasCustomIcon = isValidExtensionIconDataUrl(ext.iconDataUrl)
            return <div
              key={ext.id || ext.creationName}
              className={`ssis-toolbox-item${!canInsert ? ' is-disabled' : ''}`}
              role="listitem"
              tabIndex={canInsert ? 0 : -1}
              draggable={canInsert}
              data-ssis-toolbox-ext-task={ext.creationName}
              title={`${ext.name}${ext.description ? ` — ${ext.description}` : ''}. Double-click or drag onto the canvas.`}
              onDragStart={event => {
                if (!canInsert) { event.preventDefault(); return }
                const { iconDataUrl: _icon, ...dragPayload } = ext
                event.dataTransfer.setData(SSIS_TOOLBOX_EXT_MIME, JSON.stringify(dragPayload))
                event.dataTransfer.setData('text/plain', ext.name)
                event.dataTransfer.effectAllowed = 'copy'
              }}
              onDoubleClick={() => { if (canInsert) onInsertExtension!(ext) }}
              onKeyDown={event => {
                if (canInsert && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault()
                  onInsertExtension!(ext)
                }
              }}
            >
              <span className={`ssis-toolbox-ic ${ext.isThirdParty ? 'tone-blue' : 'tone-muted'}${hasCustomIcon ? ' has-custom-icon' : ''}`} aria-hidden="true">
                <SsisComponentIcon iconDataUrl={ext.iconDataUrl} fallback={iconName} size={16} />
              </span>
              <span className="ssis-toolbox-copy">
                <span className="ssis-toolbox-ext-head">
                  <span className="ssis-toolbox-name">{ext.name}</span>
                  {ext.isThirdParty && ext.vendor && <span className="ssis-toolbox-vendor-badge">
                    {ext.vendor === 'Azure Feature Pack' ? 'Azure' : ext.vendor}
                  </span>}
                </span>
                <span className="ssis-toolbox-desc">{ext.description || ext.vendor || 'Installed SSIS task'}</span>
              </span>
            </div>
          })}
        </>}
      </section>}
    </div>
  </aside>
}
