// Calm Pro Data Flow Component Toolbox sidebar (Sources, Transforms, Destinations,
// plus dynamically discovered Installed Extensions) with drag-and-drop & click insertion (PR 3B + PR 3C-5).
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  ssisDataFlowToolbox,
  type SsisDataFlowComponentKind,
  type SsisDataFlowToolboxCategory,
  type SsisDataFlowToolboxItem
} from '../../../../shared/ssis-studio/dataflow'
import type {
  SsisExtensionComponentRole,
  SsisExtensionComponentView,
  SsisExtensionsCatalogResult
} from '../../../../shared/ssis-studio/extensions'
import type { SsisSharedScriptIndexEntry } from '../../../../shared/ssis-studio/scripts'
import type {
  SsisBlueprintDragPayload,
  SsisBlueprintSummaryView,
  SsisLibraryInsertMode,
  SsisSharedScriptDragPayload
} from '../../../../shared/ssis-studio/blueprints'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import { gesturesFor } from '../../core/gestures'
import Icon from '../../Icon'
import SsisComponentIcon from '../SsisComponentIcon'

export const SSIS_DF_TOOLBOX_MIME = 'application/x-varia-ssis-df-toolbox'
export const SSIS_DF_TOOLBOX_EXT_MIME = 'application/x-varia-ssis-df-ext-comp'
export const SSIS_DF_TOOLBOX_SHARED_SCRIPT_MIME = 'application/x-varia-ssis-df-shared-script'
export const SSIS_DF_TOOLBOX_BLUEPRINT_MIME = 'application/x-varia-ssis-df-blueprint'

export interface DataFlowToolboxProps {
  readonly disabled?: boolean
  readonly onInsert: (kind: SsisDataFlowComponentKind) => void
  readonly onInsertExtension?: (extension: SsisExtensionComponentView) => void
  readonly onInsertSharedScript?: (entry: SsisSharedScriptIndexEntry, mode: SsisLibraryInsertMode) => void
  readonly onInsertBlueprint?: (blueprint: SsisBlueprintSummaryView) => void
  readonly sharedScripts?: readonly SsisSharedScriptIndexEntry[]
  readonly blueprints?: readonly SsisBlueprintSummaryView[]
  readonly onRefreshLibrary?: () => void
  readonly extensions?: SsisExtensionsCatalogResult | null
  readonly extensionsLoading?: boolean
  readonly extensionsError?: string
  readonly onScanExtensions?: (forceRefresh?: boolean) => void
  readonly width?: number
}

const categories: readonly SsisDataFlowToolboxCategory[] = ['Sources', 'Transforms', 'Destinations']
const SOLUTION_LIBRARY_SECTION_KEY = '__solution_library__'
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

const DataFlowToolbox = memo(function DataFlowToolbox({
  disabled,
  onInsert,
  onInsertExtension,
  onInsertSharedScript,
  onInsertBlueprint,
  sharedScripts = [],
  blueprints = [],
  onRefreshLibrary,
  extensions,
  extensionsLoading = false,
  extensionsError = '',
  onScanExtensions,
  width
}: DataFlowToolboxProps) {
  const gestures = useOptionalWorkbench()?.gestures ?? gesturesFor('win32')
  const [filter, setFilter] = useState('')
  const [collapsed, setCollapsed] = useState<Readonly<Record<string, boolean>>>({})
  const [searchCollapsed, setSearchCollapsed] = useState<Readonly<Record<string, boolean>>>({})
  const [openPopoverKey, setOpenPopoverKey] = useState<string | null>(null)
  const asideRef = useRef<HTMLElement>(null)

  const trimmedFilter = filter.trim()

  useEffect(() => {
    setSearchCollapsed({})
  }, [trimmedFilter])

  useEffect(() => {
    if (!openPopoverKey) return
    const doc = asideRef.current?.ownerDocument ?? document
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('.ssis-toolbox-mode-popover') || target?.closest('.ssis-toolbox-lib-mode-btn')) return
      setOpenPopoverKey(null)
    }
    doc.addEventListener('pointerdown', onPointerDown)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown)
    }
  }, [openPopoverKey])

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase()
    const items = q
      ? ssisDataFlowToolbox.filter(item =>
          item.label.toLowerCase().includes(q)
          || item.description.toLowerCase().includes(q)
          || item.category.toLowerCase().includes(q)
          || item.componentClassId.toLowerCase().includes(q)
          || item.kind.toLowerCase().includes(q)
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

  const filteredSharedScripts = useMemo(() => {
    const dfScripts = sharedScripts.filter(s => s.kind === 'scriptComponent')
    const q = filter.trim().toLowerCase()
    if (!q) return dfScripts
    return dfScripts.filter(s =>
      s.name.toLowerCase().includes(q)
      || s.sourcePath.toLowerCase().includes(q)
      || s.usageSummary.toLowerCase().includes(q)
    )
  }, [sharedScripts, filter])

  const filteredBlueprints = useMemo(() => {
    const dfBlueprints = blueprints.filter(b => b.kind === 'dataFlow')
    const q = filter.trim().toLowerCase()
    if (!q) return dfBlueprints
    return dfBlueprints.filter(b =>
      b.name.toLowerCase().includes(q)
      || b.description.toLowerCase().includes(q)
      || b.version.toLowerCase().includes(q)
    )
  }, [blueprints, filter])

  const toggleSection = (key: string) => {
    if (trimmedFilter) {
      setSearchCollapsed(prev => ({ ...prev, [key]: !prev[key] }))
    } else {
      setCollapsed(prev => ({ ...prev, [key]: !prev[key] }))
    }
  }

  const isSectionCollapsed = (key: string): boolean => (
    trimmedFilter ? !!searchCollapsed[key] : !!collapsed[key]
  )

  const showLibrarySection = onInsertSharedScript !== undefined || onInsertBlueprint !== undefined
  const libraryCount = filteredSharedScripts.length + filteredBlueprints.length
  const libraryCollapsed = isSectionCollapsed(SOLUTION_LIBRARY_SECTION_KEY)
  const showExtensionsSection = onScanExtensions !== undefined || extensions !== undefined
  const extCollapsed = isSectionCollapsed(EXTENSIONS_SECTION_KEY)
  const hasAnyMatches = grouped.length > 0 || filteredExtensions.length > 0 || libraryCount > 0

  return <aside
    ref={asideRef}
    className="ssis-toolbox"
    aria-label="SSIS Data Flow Toolbox"
    style={width !== undefined ? { width: `${width}px` } : undefined}
    onKeyDown={event => {
      if (event.key === 'Escape' && openPopoverKey) {
        event.stopPropagation()
        setOpenPopoverKey(null)
      }
    }}
  >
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
          placeholder="Filter components, library & extensions…"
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
      {!hasAnyMatches && trimmedFilter && <div className="ssis-toolbox-empty">No matching Data Flow components, library items, or extensions.</div>}

      {showLibrarySection && (!trimmedFilter || libraryCount > 0) && <section className="ssis-toolbox-section ssis-toolbox-library" aria-label="Solution Library">
        <div className="ssis-toolbox-cat-row">
          <button
            type="button"
            className="ssis-toolbox-cat"
            aria-expanded={!libraryCollapsed}
            onClick={() => toggleSection(SOLUTION_LIBRARY_SECTION_KEY)}
          >
            <Icon name={libraryCollapsed ? 'chevron-right' : 'chevron-down'} />
            <span>Solution Library</span>
            <span className="ssis-toolbox-count">{libraryCount}</span>
          </button>
          {onRefreshLibrary && <button
            type="button"
            className="ui-button icon-button ssis-toolbox-ext-scan"
            title="Refresh Solution Library (shared scripts & blueprints)"
            aria-label="Refresh Solution Library"
            onClick={() => onRefreshLibrary()}
          >
            <Icon name="refresh" />
          </button>}
        </div>

        {!libraryCollapsed && <>
          {libraryCount === 0 && <div className="ssis-toolbox-ext-note">
            <span>Right-click Data Flow transforms and choose Save as Blueprint, or share a Script Component in shared-scripts/.</span>
          </div>}

          {filteredSharedScripts.length > 0 && <div className="ssis-toolbox-subhead">
            <Icon name="references" />
            <span>Shared Script Components</span>
            <span className="ssis-toolbox-subhint" title="Hold Shift while dragging to Insert as Copy (Template)">Shift = Copy</span>
          </div>}

          {filteredSharedScripts.map(script => {
            const canInsert = !disabled && !!onInsertSharedScript
            const popoverKey = `df-script:${script.sourcePath}`
            const popoverOpen = openPopoverKey === popoverKey
            return <div key={popoverKey} className="ssis-toolbox-lib-wrap">
              <div
                className={`ssis-toolbox-item ssis-toolbox-lib-item${!canInsert ? ' is-disabled' : ''}`}
                role="listitem"
                tabIndex={canInsert ? 0 : -1}
                draggable={canInsert}
                data-ssis-df-toolbox-shared-script={script.sourcePath}
                title={`${script.name} (${script.sourcePath}) — Drag or click to Insert Linked, or Shift-drag to Insert as Copy (Template).`}
                onDragStart={event => {
                  if (!canInsert) { event.preventDefault(); return }
                  const payload: SsisSharedScriptDragPayload = {
                    name: script.name,
                    sourcePath: script.sourcePath,
                    kind: script.kind,
                    tier: script.tier,
                    mode: gestures.matches('ssisLibrary.insertCopy', event) ? 'copy' : 'linked'
                  }
                  event.dataTransfer.setData(SSIS_DF_TOOLBOX_SHARED_SCRIPT_MIME, JSON.stringify(payload))
                  event.dataTransfer.setData('text/plain', script.name)
                  event.dataTransfer.effectAllowed = 'copy'
                }}
                onClick={event => { if (canInsert) onInsertSharedScript!(script, gestures.matches('ssisLibrary.insertCopy', event) ? 'copy' : 'linked') }}
                onKeyDown={event => {
                  if ((event.target as HTMLElement | null)?.closest('button')) return
                  if (canInsert && (event.key === 'Enter' || event.key === ' ')) {
                    event.preventDefault()
                    onInsertSharedScript!(script, gestures.matches('ssisLibrary.insertCopy', event) ? 'copy' : 'linked')
                  }
                }}
              >
                <span className="ssis-toolbox-ic tone-purple" aria-hidden="true">
                  <Icon name="link" />
                </span>
                <span className="ssis-toolbox-copy">
                  <span className="ssis-toolbox-ext-head">
                    <span className="ssis-toolbox-name">{script.name}</span>
                    <span className="ssis-toolbox-vendor-badge">Linked</span>
                  </span>
                  <span className="ssis-toolbox-desc">{script.usageSummary}</span>
                </span>
                {canInsert && <button
                  type="button"
                  className="ui-button icon-button ssis-toolbox-lib-mode-btn"
                  aria-label={`Insert mode for ${script.name}`}
                  aria-expanded={popoverOpen}
                  title="Choose Insert Linked or Insert as Copy (Template)"
                  onKeyDown={ev => {
                    if (ev.key === 'Enter' || ev.key === ' ') ev.stopPropagation()
                  }}
                  onClick={ev => {
                    ev.stopPropagation()
                    setOpenPopoverKey(prev => (prev === popoverKey ? null : popoverKey))
                  }}
                >
                  <Icon name="ellipsis" />
                </button>}
              </div>
              {popoverOpen && canInsert && <div className="ssis-toolbox-mode-popover" role="group" aria-label={`Insert options for ${script.name}`}>
                <button
                  type="button"
                  className="ssis-toolbox-mode-opt"
                  onClick={() => { setOpenPopoverKey(null); onInsertSharedScript!(script, 'linked') }}
                >
                  <Icon name="link" />
                  <span>Insert Linked (Default)</span>
                </button>
                <button
                  type="button"
                  className="ssis-toolbox-mode-opt"
                  onClick={() => { setOpenPopoverKey(null); onInsertSharedScript!(script, 'copy') }}
                >
                  <Icon name="copy" />
                  <span>Insert as Copy (Template)</span>
                </button>
              </div>}
            </div>
          })}

          {filteredBlueprints.length > 0 && <div className="ssis-toolbox-subhead">
            <Icon name="layers" />
            <span>Data Flow Blueprints</span>
          </div>}

          {filteredBlueprints.map(bp => {
            const canInsert = !disabled && !!onInsertBlueprint
            const slotCount = bp.slots.connections.length + bp.slots.parameters.length + bp.slots.variables.length + bp.slots.inputColumns.length
            return <div
              key={`df-bp:${bp.name}`}
              className={`ssis-toolbox-item ssis-toolbox-lib-item${!canInsert ? ' is-disabled' : ''}`}
              role="listitem"
              tabIndex={canInsert ? 0 : -1}
              draggable={canInsert}
              data-ssis-df-toolbox-blueprint={bp.name}
              title={`${bp.name} (v${bp.version})${bp.description ? ` — ${bp.description}` : ''}. Drag onto canvas or click to bind input columns and insert.`}
              onDragStart={event => {
                if (!canInsert) { event.preventDefault(); return }
                const payload: SsisBlueprintDragPayload = {
                  name: bp.name,
                  kind: bp.kind,
                  version: bp.version
                }
                event.dataTransfer.setData(SSIS_DF_TOOLBOX_BLUEPRINT_MIME, JSON.stringify(payload))
                event.dataTransfer.setData('text/plain', bp.name)
                event.dataTransfer.effectAllowed = 'copy'
              }}
              onClick={() => { if (canInsert) onInsertBlueprint!(bp) }}
              onKeyDown={event => {
                if (canInsert && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault()
                  onInsertBlueprint!(bp)
                }
              }}
            >
              <span className="ssis-toolbox-ic tone-accent" aria-hidden="true">
                <Icon name="layers" />
              </span>
              <span className="ssis-toolbox-copy">
                <span className="ssis-toolbox-ext-head">
                  <span className="ssis-toolbox-name">{bp.name}</span>
                  <span className="ssis-toolbox-role-badge tone-accent">v{bp.version}</span>
                </span>
                <span className="ssis-toolbox-desc">
                  {bp.description || `${bp.nodeCount} ${bp.nodeCount === 1 ? 'component' : 'components'}${slotCount > 0 ? ` · ${slotCount} ${slotCount === 1 ? 'slot' : 'slots'}` : ''}`}
                </span>
              </span>
            </div>
          })}
        </>}
      </section>}

      {grouped.map(group => {
        const isCollapsed = isSectionCollapsed(group.category)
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

      {showExtensionsSection && (!trimmedFilter || filteredExtensions.length > 0) && <section className="ssis-toolbox-section" aria-label="Installed Extensions">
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
            <span>{trimmedFilter ? 'No matching installed components.' : 'No additional installed components found.'}</span>
          </div>}

          {extensions?.installed && filteredExtensions.map(ext => {
            const canInsert = !disabled && !!onInsertExtension
            const tone = roleTone(ext.role)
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
              <span className={`ssis-toolbox-ic tone-${tone}`} aria-hidden="true">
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
})

export default DataFlowToolbox
