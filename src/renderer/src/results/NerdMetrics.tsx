import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import Icon from '../Icon'
import type { Bar, BaselineRow, BytesFormat, Counter, IndexNerdModel, NerdMetricsModel, ResultLabel, ResultTarget, Segment, Tile } from './memory-details'

const width = (share: number) => ({ '--memory-share': `${Math.max(0, Math.min(1, share)) * 100}%` }) as CSSProperties

/** A bar of parts on one scale; `muted` draws the rows as read, the reference the memory below them is measured against. */
function Usage({ bar, bytes, muted }: { bar: Bar; bytes: BytesFormat; muted: boolean }) {
  const said = bar.segments.map(part => `${part.label} ${bytes(part.bytes)}`).join(', ')
  return <div className="memory-bar-row">
    <span>{bar.label}</span><span className="memory-figure">{bytes(bar.total)}</span>
    <div className="memory-bar" data-bar={muted ? 'read' : 'now'} role="img" aria-label={`${bar.label}: ${bytes(bar.total)}${said ? `. ${said}` : ''}`}>
      {bar.segments.map(part => <span key={part.part} data-part={part.part} style={width(part.share)} />)}
    </div>
  </div>
}

/** The Memory panel's Nerd metrics: a heading that opens and closes it, and while open (`children`, the details) what
 *  results hold as read and in memory, the largest results, the page codec's counters and the managed heap. The heading
 *  joins the tab order only while the panel is pinned: a preview opened by focus must not catch the next Tab (the panel
 *  follows the whole window in the page's order), and Enter or Space on the Memory control pins it. `trend` is the
 *  sparkline of what compression gave back, beside the heading rather than in it, so it stays out of the heading's name. */
export function NerdMetrics({ open, pinned, onToggle, trend, children }: { open: boolean; pinned: boolean; onToggle: () => void; trend?: ReactNode; children?: ReactNode }) {
  const body = useId()
  return <section className="memory-nerd" aria-label="Nerd metrics">
    <div className="memory-nerd-heading">
      <h3>
        <button type="button" className="memory-nerd-toggle" tabIndex={pinned ? undefined : -1} aria-expanded={open} aria-controls={body} onClick={onToggle}>
          <Icon name="chevron-right" /><span>Nerd metrics</span>
        </button>
      </h3>
      {trend}
    </div>
    <div id={body} className="memory-nerd-body" hidden={!open}>{open && children}</div>
  </section>
}

/** A result's name, its tab's part giving way first: tabs often share a long file name, and the Results caption after it
 *  ("Result 2") is what tells their rows apart. */
function ResultName({ name, label }: { name: string; label: ResultLabel }) {
  return <span className="memory-biggest-name" title={name}>
    {label.tab === undefined ? <span>{label.result}</span> : <><span className="memory-biggest-tab">{label.tab}</span><span>{` · ${label.result}`}</span></>}
  </span>
}

function Tiles({ tiles }: { tiles: readonly Tile[] }) {
  return <ul className="memory-tiles">
    {tiles.map(tile => <li key={tile.label} className="memory-tile" data-tone={tile.tone}>
      <span className="memory-tile-label">{tile.label}</span>
      <span className="memory-tile-value">{tile.value}{tile.unit && <small>{tile.unit}</small>}</span>
      <span className="memory-tile-note">{tile.note}</span>
    </li>)}
  </ul>
}

function Legend({ parts, bytes }: { parts: readonly Segment[]; bytes: BytesFormat }) {
  return <ul className="memory-legend">
    {parts.map(part => <li key={part.part}><span className="memory-swatch" data-part={part.part} aria-hidden="true" />{part.label}<span className="memory-figure">{bytes(part.bytes)}</span></li>)}
  </ul>
}

function Counters({ counters, label }: { counters: readonly Counter[]; label: string }) {
  return <dl className="memory-counters" aria-label={label}>
    {counters.map(counter => <div key={counter.label}><dt>{counter.label}</dt><dd>{counter.value}</dd></div>)}
  </dl>
}

export interface PinnedBaselinesProps {
  readonly baselines: readonly BaselineRow[]
  readonly usage?: string
  readonly pinned?: boolean
  readonly onRename?: (resultId: number, label: string) => void | { readonly error?: string } | Promise<void | { readonly error?: string } | unknown>
  readonly onRelease?: (resultId: number) => void | boolean | Promise<unknown>
  readonly onReleaseAll?: (resultIds: readonly number[]) => void | boolean | Promise<unknown>
  readonly onFocusFallback?: () => void
}

/** Dedicated Pinned Baselines section inside the Memory popover: always lists every pinned baseline (at most 8) from
 *  `ResultMemoryDetail.baselines` independently of `largest`, with inline Rename, Release, and Release All actions. */
export function PinnedBaselinesSection({ baselines, usage, pinned = true, onRename, onRelease, onReleaseAll, onFocusFallback }: PinnedBaselinesProps) {
  const [editingId, setEditingId] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [renameError, setRenameError] = useState<string | undefined>()
  const renameButtonsRef = useRef(new Map<number, HTMLButtonElement>())
  const releaseButtonsRef = useRef(new Map<number, HTMLButtonElement>())
  const releaseAllRef = useRef<HTMLButtonElement>(null)
  const pendingFocusRef = useRef<{ readonly kind: 'row'; readonly removedId: number; readonly candidates: readonly number[] } | { readonly kind: 'all' } | null>(null)
  const tabIndex = pinned ? undefined : -1

  useLayoutEffect(() => {
    const pending = pendingFocusRef.current
    if (!pending) return
    if (pending.kind === 'row') {
      const removed = releaseButtonsRef.current.get(pending.removedId)
      if (removed && removed.isConnected && !removed.disabled) return
      pendingFocusRef.current = null
      for (const id of pending.candidates) {
        const next = releaseButtonsRef.current.get(id)
        if (next && next.isConnected && !next.disabled) { next.focus({ preventScroll: true }); return }
      }
      if (releaseAllRef.current && releaseAllRef.current.isConnected && !releaseAllRef.current.disabled) {
        releaseAllRef.current.focus({ preventScroll: true })
        return
      }
      onFocusFallback?.()
      return
    }
    if (releaseAllRef.current && releaseAllRef.current.isConnected && !releaseAllRef.current.disabled) return
    pendingFocusRef.current = null
    onFocusFallback?.()
  }, [baselines, onFocusFallback])

  if (baselines.length === 0) return null

  const startEdit = (row: BaselineRow) => {
    setRenameError(undefined)
    setEditingId(row.resultId)
    setDraft(row.label)
  }
  const restoreFocus = (resultId: number) => {
    queueMicrotask(() => renameButtonsRef.current.get(resultId)?.focus({ preventScroll: true }))
  }
  const commitEdit = async (resultId: number) => {
    const trimmed = draft.trim()
    setEditingId(null)
    restoreFocus(resultId)
    if (trimmed && onRename) {
      const outcome = await onRename(resultId, trimmed)
      if (outcome && typeof outcome === 'object' && 'error' in outcome && typeof outcome.error === 'string' && outcome.error) {
        setRenameError(outcome.error)
      } else {
        setRenameError(undefined)
      }
    }
  }
  const handleRelease = (resultId: number) => {
    setRenameError(undefined)
    const button = releaseButtonsRef.current.get(resultId)
    let pending: { readonly kind: 'row'; readonly removedId: number; readonly candidates: readonly number[] } | null = null
    if (button && button.ownerDocument.activeElement === button) {
      const ids = baselines.map(b => b.resultId)
      const at = ids.indexOf(resultId)
      const candidates = at === -1 ? [] : [...ids.slice(at + 1), ...ids.slice(0, at).reverse()]
      pending = { kind: 'row', removedId: resultId, candidates }
      pendingFocusRef.current = pending
    }
    const clearIfSame = () => { if (pending && pendingFocusRef.current === pending) pendingFocusRef.current = null }
    try {
      const result = onRelease?.(resultId)
      if (result === false) clearIfSame()
      else if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).then(value => { if (value === false) clearIfSame() }, clearIfSame)
      }
    } catch {
      clearIfSame()
    }
  }
  const handleReleaseAll = () => {
    setRenameError(undefined)
    let pending: { readonly kind: 'all' } | null = null
    if (releaseAllRef.current && releaseAllRef.current.ownerDocument.activeElement === releaseAllRef.current) {
      pending = { kind: 'all' }
      pendingFocusRef.current = pending
    }
    const clearIfSame = () => { if (pending && pendingFocusRef.current === pending) pendingFocusRef.current = null }
    try {
      const result = onReleaseAll?.(baselines.map(b => b.resultId))
      if (result === false) clearIfSame()
      else if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).then(value => { if (value === false) clearIfSame() }, clearIfSame)
      }
    } catch {
      clearIfSame()
    }
  }

  return <div className="memory-group memory-baselines-group">
    <h4>
      <span className="memory-baselines-title"><Icon name="pin" /><span>Pinned baselines</span></span>
      <span className="memory-group-aside">
        {usage && <span>{usage}</span>}
        {onReleaseAll && <button ref={releaseAllRef} type="button" className="memory-close-all" tabIndex={tabIndex} onClick={handleReleaseAll}>Release all</button>}
      </span>
    </h4>
    <ul className="memory-baselines" aria-label="Pinned baselines">
      {baselines.map(row => {
        const editing = editingId === row.resultId
        return <li key={row.resultId} className="memory-baseline-row">
          {editing ? <form className="memory-baseline-edit" onSubmit={event => { event.preventDefault(); void commitEdit(row.resultId) }}>
            <input type="text" className="memory-baseline-input" value={draft} maxLength={128} aria-label={`Rename baseline ${row.label}`} autoFocus
              onChange={event => setDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  setEditingId(null)
                  restoreFocus(row.resultId)
                }
              }} />
            <button type="submit" className="memory-baseline-action" aria-label="Save baseline name" title="Save"><Icon name="check" /></button>
            <button type="button" className="memory-baseline-action" aria-label="Cancel rename" title="Cancel" onClick={() => { setEditingId(null); restoreFocus(row.resultId) }}><Icon name="close" /></button>
          </form> : <>
            <div className="memory-baseline-info">
              <span className="memory-baseline-label" title={row.label}>{row.label}</span>
              <span className="memory-baseline-meta">{row.rows} · {row.stored} · {row.createdLabel}</span>
            </div>
            <span className="memory-state" data-state={row.state}>{row.stateLabel}</span>
            <span className="memory-baseline-actions">
              {onRename && <button ref={node => { if (node) renameButtonsRef.current.set(row.resultId, node); else renameButtonsRef.current.delete(row.resultId) }}
                type="button" className="memory-baseline-action" tabIndex={tabIndex} aria-label={`Rename baseline ${row.label}`} title={`Rename ${row.label}`} onClick={() => startEdit(row)}><Icon name="edit" /></button>}
              {onRelease && <button ref={node => { if (node) releaseButtonsRef.current.set(row.resultId, node); else releaseButtonsRef.current.delete(row.resultId) }}
                type="button" className="memory-baseline-action" tabIndex={tabIndex} aria-label={`Release baseline ${row.label}`} title={`Release ${row.label} to free memory`} onClick={() => handleRelease(row.resultId)}><Icon name="close" /></button>}
            </span>
          </>}
        </li>
      })}
    </ul>
    <p className="memory-baseline-note">A baseline reserves its full size on its own; while its source result is still open, those rows are counted twice.</p>
    <p className={renameError ? 'memory-baseline-error' : 'visually-hidden'} role="status">{renameError ?? ''}</p>
  </div>
}

export interface NerdDetailsProps {
  readonly model: NerdMetricsModel
  readonly pinned?: boolean
  readonly targets?: ReadonlyMap<number, ResultTarget>
  readonly onRemove?: (resultId: number, target: ResultTarget) => boolean | void
  readonly canCloseAll?: boolean
  readonly onCloseAll?: () => void
  readonly onFocusFallback?: () => void
  readonly hideBaselines?: boolean
  readonly onRenameBaseline?: (resultId: number, label: string) => void | Promise<unknown>
  readonly onReleaseBaseline?: (resultId: number) => void | Promise<unknown>
  readonly onReleaseAllBaselines?: (resultIds: readonly number[]) => void | Promise<unknown>
}

export function NerdDetails({ model, pinned = true, targets, onRemove, canCloseAll = false, onCloseAll, onFocusFallback, hideBaselines = false, onRenameBaseline, onReleaseBaseline, onReleaseAllBaselines }: NerdDetailsProps) {
  const { bytes } = model
  const closeAllRef = useRef<HTMLButtonElement>(null)
  const rowButtonsRef = useRef(new Map<number, HTMLButtonElement>())
  const pendingFocusRef = useRef<{ readonly kind: 'row'; readonly removedId: number; readonly candidates: readonly number[] } | { readonly kind: 'all' } | null>(null)
  const tabIndex = pinned ? undefined : -1

  useLayoutEffect(() => {
    const pending = pendingFocusRef.current
    if (!pending) return
    if (pending.kind === 'row') {
      const removed = rowButtonsRef.current.get(pending.removedId)
      // Still mounted and enabled (e.g. removal declined): keep focus where it is.
      if (removed && removed.isConnected && !removed.disabled) return
      pendingFocusRef.current = null
      for (const id of pending.candidates) {
        const next = rowButtonsRef.current.get(id)
        if (next && next.isConnected && !next.disabled) { next.focus({ preventScroll: true }); return }
      }
      if (closeAllRef.current && closeAllRef.current.isConnected && !closeAllRef.current.disabled) {
        closeAllRef.current.focus({ preventScroll: true })
        return
      }
      onFocusFallback?.()
      return
    }
    if (closeAllRef.current && closeAllRef.current.isConnected && !closeAllRef.current.disabled) return
    pendingFocusRef.current = null
    onFocusFallback?.()
  }, [model.biggest, targets, canCloseAll, onFocusFallback])

  const handleRemove = (resultId: number, target: ResultTarget) => {
    if (target.running || !onRemove) return
    const button = rowButtonsRef.current.get(resultId)
    if (button && button.ownerDocument.activeElement === button) {
      const enabledIds = model.biggest
        .filter(item => { const candidate = targets?.get(item.resultId); return candidate && !candidate.running })
        .map(item => item.resultId)
      const at = enabledIds.indexOf(resultId)
      const candidates = at === -1 ? [] : [...enabledIds.slice(at + 1), ...enabledIds.slice(0, at).reverse()]
      pendingFocusRef.current = { kind: 'row', removedId: resultId, candidates }
    }
    if (onRemove(resultId, target) === false) pendingFocusRef.current = null
  }

  const handleCloseAll = () => {
    if (!canCloseAll || !onCloseAll) return
    if (closeAllRef.current && closeAllRef.current.ownerDocument.activeElement === closeAllRef.current)
      pendingFocusRef.current = { kind: 'all' }
    onCloseAll()
  }

  const hasActions = !!(targets && onRemove && model.biggest.some(row => targets.has(row.resultId)))
  return <>
    <Tiles tiles={model.tiles} />
    <div className="memory-group">
      <h4>Where it lives<span className="memory-group-aside">same scale</span></h4>
      {model.bars.map((bar, index) => <Usage key={bar.label} bar={bar} bytes={bytes} muted={index === 0} />)}
      <Legend parts={model.legend} bytes={bytes} />
    </div>
    <div className="memory-group">
      <h4>
        <span>Biggest results</span>
        <span className="memory-group-aside">
          rows <Icon name="arrow-right" /> stored
          {canCloseAll && onCloseAll && <button ref={closeAllRef} type="button" className="memory-close-all" tabIndex={tabIndex} onClick={handleCloseAll}>Close all</button>}
        </span>
      </h4>
      {model.biggest.length === 0 ? <p className="memory-nerd-empty">{model.biggestEmpty}</p> : <ul className={hasActions ? 'memory-biggest memory-biggest-actionable' : 'memory-biggest'} aria-label="Biggest results">
        {model.biggest.map(row => {
          const target = onRemove ? targets?.get(row.resultId) : undefined
          return <li key={row.resultId}>
            <ResultName name={row.name} label={row.label} />
            <span className="memory-mini" aria-hidden="true"><span style={width(row.logicalShare)} /><span data-state={row.state} style={width(row.storedShare)} /></span>
            <span className="memory-muted"><span className="visually-hidden">rows </span>{row.logical}</span>
            <span className="memory-stored"><span className="visually-hidden">stored </span>{row.stored}</span>
            <span className="memory-state" data-state={row.state}>{row.stateLabel}</span>
            {hasActions && (target ? <button ref={node => { if (node) rowButtonsRef.current.set(row.resultId, node); else rowButtonsRef.current.delete(row.resultId) }}
              type="button" className="memory-biggest-close" tabIndex={tabIndex} disabled={target.running}
              aria-label={`Close ${row.name} to free memory`} title={target.running ? 'Cannot close while query is running' : `Close ${row.name} to free memory`}
              onClick={() => handleRemove(row.resultId, target)}><Icon name="close" /></button> : <span className="memory-biggest-close-spacer" aria-hidden="true" />)}
          </li>
        })}
      </ul>}
    </div>
    {!hideBaselines && <PinnedBaselinesSection baselines={model.baselines} usage={model.baselineUsage} pinned={pinned}
      onRename={onRenameBaseline} onRelease={onReleaseBaseline} onReleaseAll={onReleaseAllBaselines} onFocusFallback={onFocusFallback} />}
    <div className="memory-group">
      <h4>Codec<span className="memory-group-aside">{model.codecOn ? 'since start' : 'off'}</span></h4>
      <Counters counters={model.counters} label="Codec counters" />
    </div>
    <footer className="memory-nerd-footer"><span>{model.heap}</span><span className="memory-cozy">{model.cozy.lead}{model.cozy.accent && <> <strong>{model.cozy.accent}</strong></>}</span></footer>
  </>
}

/** The Search Indexer's part of Nerd metrics, below the results': how much of its definitions is packed and what that saved,
 *  where its budget goes, and its pool's sharing. It shows the latest explorer.index.memory event; nothing here polls. */
export function IndexDetails({ model }: { model: IndexNerdModel }) {
  const { bytes } = model
  return <section className="memory-index" aria-label="Search Indexer metrics">
    <h4>Search Indexer<span className="memory-group-aside">{model.aside}</span></h4>
    <Tiles tiles={model.tiles} />
    <div className="memory-group">
      <Usage bar={model.bar} bytes={bytes} muted={false} />
      <Legend parts={model.bar.segments} bytes={bytes} />
    </div>
    <Counters counters={model.counters} label="Search Indexer counters" />
  </section>
}
