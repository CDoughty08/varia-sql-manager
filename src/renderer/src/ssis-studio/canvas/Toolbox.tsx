// Categorized SSIS Control Flow Toolbox with drag-and-drop & double-click insertion (PR 3A).
import { useMemo, useState } from 'react'
import {
  ssisControlFlowToolbox,
  type SsisExecutableKind,
  type SsisToolboxCategory,
  type SsisToolboxItem
} from '../../../../shared/ssis-studio/graph'
import Icon from '../../Icon'

export const SSIS_TOOLBOX_MIME = 'application/x-varia-ssis-kind'

export interface SsisToolboxProps {
  readonly onInsert: (kind: SsisExecutableKind) => void
  readonly disabled?: boolean
}

const categoryOrder: readonly SsisToolboxCategory[] = ['Common', 'Containers', 'Other Tasks']

export default function Toolbox({ onInsert, disabled }: SsisToolboxProps) {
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

  const toggleCategory = (cat: SsisToolboxCategory) => {
    setCollapsed(prev => ({ ...prev, [cat]: !prev[cat] }))
  }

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
          placeholder="Filter tasks & containers…"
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
      {grouped.length === 0 ? <div className="ssis-toolbox-empty">No matching tasks.</div> : grouped.map(group => {
        const isCollapsed = !query && !!collapsed[group.category]
        return <section key={group.category} className="ssis-toolbox-section">
          <button
            type="button"
            className="ssis-toolbox-cat"
            aria-expanded={!isCollapsed}
            onClick={() => toggleCategory(group.category)}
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
    </div>
  </aside>
}
