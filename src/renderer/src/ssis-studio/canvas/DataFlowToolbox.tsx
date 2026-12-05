// Calm Pro Data Flow Component Toolbox sidebar (Sources, Transforms, Destinations) with drag-and-drop & click/double-click insertion (PR 3B).
import { useMemo, useState } from 'react'
import {
  ssisDataFlowToolbox,
  type SsisDataFlowComponentKind,
  type SsisDataFlowToolboxCategory,
  type SsisDataFlowToolboxItem
} from '../../../../shared/ssis-studio/dataflow'
import Icon from '../../Icon'

export const SSIS_DF_TOOLBOX_MIME = 'application/x-varia-ssis-df-toolbox'

export interface DataFlowToolboxProps {
  readonly disabled?: boolean
  readonly onInsert: (kind: SsisDataFlowComponentKind) => void
}

const categories: readonly SsisDataFlowToolboxCategory[] = ['Sources', 'Transforms', 'Destinations']

export default function DataFlowToolbox({ disabled, onInsert }: DataFlowToolboxProps) {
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

  const toggleCategory = (cat: SsisDataFlowToolboxCategory) => {
    setCollapsed(prev => ({ ...prev, [cat]: !prev[cat] }))
  }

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
          placeholder="Filter components…"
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
      {grouped.length === 0 ? <div className="ssis-toolbox-empty">No matching Data Flow components.</div> : grouped.map(group => {
        const isCollapsed = !filter && !!collapsed[group.category]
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
    </div>
  </aside>
}
