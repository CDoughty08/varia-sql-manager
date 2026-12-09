// Categorized SSIS Control Flow Toolbox with drag-and-drop, double-click insertion,
// and dynamically discovered Installed Extensions (PR 3A + PR 3C-5).
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  ssisControlFlowToolbox,
  type SsisExecutableKind,
  type SsisToolboxCategory,
  type SsisToolboxItem
} from '../../../../shared/ssis-studio/graph'
import type {
  SsisExtensionsCatalogResult,
  SsisExtensionTaskView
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

export const SSIS_TOOLBOX_MIME = 'application/x-varia-ssis-kind'
export const SSIS_TOOLBOX_EXT_MIME = 'application/x-varia-ssis-ext-task'
export const SSIS_TOOLBOX_SHARED_SCRIPT_MIME = 'application/x-varia-ssis-shared-script'
export const SSIS_TOOLBOX_BLUEPRINT_MIME = 'application/x-varia-ssis-blueprint'

export interface SsisToolboxProps {
  readonly onInsert: (kind: SsisExecutableKind) => void
  readonly onInsertExtension?: (extension: SsisExtensionTaskView) => void
  readonly onInsertSharedScript?: (entry: SsisSharedScriptIndexEntry, mode: SsisLibraryInsertMode) => void
  readonly onInsertBlueprint?: (blueprint: SsisBlueprintSummaryView) => void
  readonly sharedScripts?: readonly SsisSharedScriptIndexEntry[]
  readonly blueprints?: readonly SsisBlueprintSummaryView[]
  readonly onRefreshLibrary?: () => void
  readonly extensions?: SsisExtensionsCatalogResult | null
  readonly extensionsLoading?: boolean
  readonly extensionsError?: string
  readonly onScanExtensions?: (forceRefresh?: boolean) => void
  readonly disabled?: boolean
  readonly width?: number
}

const categoryOrder: readonly SsisToolboxCategory[] = ['Common', 'Containers', 'Other Tasks']
const SOLUTION_LIBRARY_SECTION_KEY = '__solution_library__'
const EXTENSIONS_SECTION_KEY = '__installed_extensions__'

function extensionIconFor(item: SsisExtensionTaskView): 'cloud' | 'plug' {
  const vendor = (item.vendor ?? '').toLowerCase()
  const name = item.name.toLowerCase()
  if (vendor.includes('azure') || name.includes('azure') || name.includes('flexible file')) return 'cloud'
  return 'plug'
}

const Toolbox = memo(function Toolbox({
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
  disabled,
  width
}: SsisToolboxProps) {
  const gestures = useOptionalWorkbench()?.gestures ?? gesturesFor('win32')
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Readonly<Record<string, boolean>>>({})
  const [searchCollapsed, setSearchCollapsed] = useState<Readonly<Record<string, boolean>>>({})
  const [openPopoverKey, setOpenPopoverKey] = useState<string | null>(null)
  const asideRef = useRef<HTMLElement>(null)

  const trimmedQuery = query.trim()

  useEffect(() => {
    setSearchCollapsed({})
  }, [trimmedQuery])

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
    const q = query.trim().toLowerCase()
    const map = new Map<SsisToolboxCategory, SsisToolboxItem[]>()
    for (const cat of categoryOrder) map.set(cat, [])
    for (const item of ssisControlFlowToolbox) {
      if (
        q
        && !item.label.toLowerCase().includes(q)
        && !item.description.toLowerCase().includes(q)
        && !item.category.toLowerCase().includes(q)
        && !item.creationName.toLowerCase().includes(q)
        && !item.kind.toLowerCase().includes(q)
      ) continue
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

  const filteredSharedScripts = useMemo(() => {
    const cfScripts = sharedScripts.filter(s => s.kind === 'scriptTask')
    const q = query.trim().toLowerCase()
    if (!q) return cfScripts
    return cfScripts.filter(s =>
      s.name.toLowerCase().includes(q)
      || s.sourcePath.toLowerCase().includes(q)
      || s.usageSummary.toLowerCase().includes(q)
    )
  }, [sharedScripts, query])

  const filteredBlueprints = useMemo(() => {
    const cfBlueprints = blueprints.filter(b => b.kind === 'controlFlow')
    const q = query.trim().toLowerCase()
    if (!q) return cfBlueprints
    return cfBlueprints.filter(b =>
      b.name.toLowerCase().includes(q)
      || b.description.toLowerCase().includes(q)
      || b.version.toLowerCase().includes(q)
    )
  }, [blueprints, query])

  const toggleSection = (key: string) => {
    if (trimmedQuery) {
      setSearchCollapsed(prev => ({ ...prev, [key]: !prev[key] }))
    } else {
      setCollapsed(prev => ({ ...prev, [key]: !prev[key] }))
    }
  }

  const isSectionCollapsed = (key: string): boolean => (
    trimmedQuery ? !!searchCollapsed[key] : !!collapsed[key]
  )

  // M-14: Only show Solution Library when Control Flow supports inserting shared scripts or blueprints (hidden on Event Handlers).
  const showLibrarySection = onInsertSharedScript !== undefined || onInsertBlueprint !== undefined
  const libraryCount = filteredSharedScripts.length + filteredBlueprints.length
  const libraryCollapsed = isSectionCollapsed(SOLUTION_LIBRARY_SECTION_KEY)
  const showExtensionsSection = onScanExtensions !== undefined || extensions !== undefined
  const extCollapsed = isSectionCollapsed(EXTENSIONS_SECTION_KEY)
  const hasAnyMatches = grouped.length > 0 || filteredExtensions.length > 0 || libraryCount > 0

  return <aside
    ref={asideRef}
    className="ssis-toolbox"
    aria-label="SSIS Toolbox"
    style={width !== undefined ? { width: `${width}px` } : undefined}
    onKeyDown={event => {
      if (event.key === 'Escape' && openPopoverKey) {
        event.stopPropagation()
        setOpenPopoverKey(null)
      }
    }}
  >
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
          placeholder="Filter tasks, library & extensions…"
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
      {!hasAnyMatches && trimmedQuery && <div className="ssis-toolbox-empty">No matching tasks, library items, or extensions.</div>}

      {showLibrarySection && (!trimmedQuery || libraryCount > 0) && <section className="ssis-toolbox-section ssis-toolbox-library" aria-label="Solution Library">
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
            <span>Right-click tasks or containers and choose Save as Blueprint, or share a Script Task in shared-scripts/.</span>
          </div>}

          {filteredSharedScripts.length > 0 && <div className="ssis-toolbox-subhead">
            <Icon name="references" />
            <span>Shared Scripts</span>
            <span className="ssis-toolbox-subhint" title="Hold Shift while dragging to Insert as Copy (Template)">Shift = Copy</span>
          </div>}

          {filteredSharedScripts.map(script => {
            const canInsert = !disabled && !!onInsertSharedScript
            const popoverKey = `script:${script.sourcePath}`
            const popoverOpen = openPopoverKey === popoverKey
            return <div key={popoverKey} className="ssis-toolbox-lib-wrap">
              <div
                className={`ssis-toolbox-item ssis-toolbox-lib-item${!canInsert ? ' is-disabled' : ''}`}
                role="listitem"
                tabIndex={canInsert ? 0 : -1}
                draggable={canInsert}
                data-ssis-toolbox-shared-script={script.sourcePath}
                title={`${script.name} (${script.sourcePath}) — Drag or double-click to Insert Linked, or Shift-drag to Insert as Copy (Template).`}
                onDragStart={event => {
                  if (!canInsert) { event.preventDefault(); return }
                  const payload: SsisSharedScriptDragPayload = {
                    name: script.name,
                    sourcePath: script.sourcePath,
                    kind: script.kind,
                    tier: script.tier,
                    mode: gestures.matches('ssisLibrary.insertCopy', event) ? 'copy' : 'linked'
                  }
                  event.dataTransfer.setData(SSIS_TOOLBOX_SHARED_SCRIPT_MIME, JSON.stringify(payload))
                  event.dataTransfer.setData('text/plain', script.name)
                  event.dataTransfer.effectAllowed = 'copy'
                }}
                onDoubleClick={event => { if (canInsert) onInsertSharedScript!(script, gestures.matches('ssisLibrary.insertCopy', event) ? 'copy' : 'linked') }}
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
            <span>Blueprints</span>
          </div>}

          {filteredBlueprints.map(bp => {
            const canInsert = !disabled && !!onInsertBlueprint
            const slotCount = bp.slots.connections.length + bp.slots.parameters.length + bp.slots.variables.length
            return <div
              key={`bp:${bp.name}`}
              className={`ssis-toolbox-item ssis-toolbox-lib-item${!canInsert ? ' is-disabled' : ''}`}
              role="listitem"
              tabIndex={canInsert ? 0 : -1}
              draggable={canInsert}
              data-ssis-toolbox-blueprint={bp.name}
              title={`${bp.name} (v${bp.version})${bp.description ? ` — ${bp.description}` : ''}. Drag onto canvas or double-click to bind slots and insert.`}
              onDragStart={event => {
                if (!canInsert) { event.preventDefault(); return }
                const payload: SsisBlueprintDragPayload = {
                  name: bp.name,
                  kind: bp.kind,
                  version: bp.version
                }
                event.dataTransfer.setData(SSIS_TOOLBOX_BLUEPRINT_MIME, JSON.stringify(payload))
                event.dataTransfer.setData('text/plain', bp.name)
                event.dataTransfer.effectAllowed = 'copy'
              }}
              onDoubleClick={() => { if (canInsert) onInsertBlueprint!(bp) }}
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
                  <span className="ssis-toolbox-vendor-badge">v{bp.version}</span>
                </span>
                <span className="ssis-toolbox-desc">
                  {bp.description || `${bp.nodeCount} ${bp.nodeCount === 1 ? 'node' : 'nodes'}${slotCount > 0 ? ` · ${slotCount} ${slotCount === 1 ? 'slot' : 'slots'}` : ''}`}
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

      {showExtensionsSection && (!trimmedQuery || filteredExtensions.length > 0) && <section className="ssis-toolbox-section" aria-label="Installed Extensions">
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
            <span>{trimmedQuery ? 'No matching installed extensions.' : 'No additional installed tasks found.'}</span>
          </div>}

          {extensions?.installed && filteredExtensions.map(ext => {
            const canInsert = !disabled && !!onInsertExtension
            const iconName = extensionIconFor(ext)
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
              <span className={`ssis-toolbox-ic ${ext.isThirdParty ? 'tone-blue' : 'tone-muted'}`} aria-hidden="true">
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
})

export default Toolbox
