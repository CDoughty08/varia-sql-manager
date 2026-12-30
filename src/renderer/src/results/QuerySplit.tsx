import { useDeferredValue, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { queryDisplayName } from '../documents'
import { observeResize, windowOf } from '../core/windows'
import { focusOutput } from '../contributions/output-focus'
import Icon from '../Icon'
import OutputPane, { OutputAnnouncer } from './OutputPane'
import { QueryPrompts, useQueryPromptWaiting } from '../query-prompts'
import { promptStatusOf } from '../query-prompt-focus'
import type { OutputPosition } from './output-split'

/** The same constraints as .query-split. A short editor yields only after the output has shrunk to its toolbar. */
export function outputBounds(total: number, right: boolean, toolbar: number) {
  const max = Math.max(0, Math.min(total, Math.max(right ? 240 : toolbar, total - (right ? 240 : 120))))
  return { min: Math.min(max, right ? 240 : Math.max(100, toolbar)), max }
}

export function outputGeometry(element: HTMLElement) {
  const split = element.parentElement!
  const style = windowOf(split).getComputedStyle(split)
  // Before a popout's styles load, a plain block also reports 'row'. Don't pin this query's Right size yet.
  if (style.display !== 'flex') return
  const right = style.flexDirection === 'row'
  const slot = element.nextElementSibling as HTMLElement
  const total = right ? split.clientWidth - element.offsetWidth : split.clientHeight - element.offsetHeight
  if (total <= 0) return
  const bar = Number.parseFloat(windowOf(slot).getComputedStyle(slot).minHeight) || 0
  const { min, max } = outputBounds(total, right, bar)
  const axis: OutputPosition = right ? 'right' : 'below'
  return { min, max, axis, total, size: right ? slot.offsetWidth : slot.offsetHeight }
}

export function useOutputName(tabId: string): string {
  const { documents } = useWorkbench()
  return useServiceSelector(documents, ({ documents }) => queryDisplayName(documents, tabId))
}

export function OutputIndicator({ tabId }: { tabId: string }) {
  const workbench = useWorkbench()
  const state = useServiceSelector(workbench.output, () => workbench.output.get(tabId))
  const name = useOutputName(tabId)
  if (state.shown || !state.available.length) return null
  const label = 'Output Hidden. Show Output for ' + name + (state.unread ? ', new output' : '') + (state.error ? ', contains errors' : '')
  return <button type="button" className="ui-button query-bar-action output-indicator" data-unread={state.unread || undefined}
    data-error={state.error || undefined} aria-label={label} title={label}
    onClick={() => { if (workbench.output.reveal(tabId)) focusOutput(workbench, tabId, 'tab') }}>
    <Icon name={state.error ? 'error' : 'output'} /><span className="query-bar-label">Output Hidden</span>
  </button>
}

interface SplitProps {
  tabId: string
  visible: boolean
  /** Its editor group, whose editor it is drawn with. */
  place?: string
  cross: boolean
  activate(): void
  children: ReactNode
}

export default function QuerySplit({ tabId, visible, cross, activate, place, children }: SplitProps) {
  const { documents, output } = useWorkbench()
  const shown = useServiceSelector(output, () => output.get(tabId).shown)
  const outputVisible = useServiceSelector(output, () => output.get(tabId).visible)
  const preferred = useServiceSelector(output, () => cross ? 'below' : output.get(tabId).position)
  // This query's own prompt (safety, Run Mode or BigQuery cost) covers its editor and output, which wait behind it.
  const asking = !!useQueryPromptWaiting(tabId)
  // A tab shown again draws its editor first and its output (grids, drawers) in a task of its own: closing or switching a
  // tab already spends one on the editors. The slot keeps its size meanwhile, and `focusOutput` waits for the pane.
  const outputReady = useDeferredValue(visible)
  const name = useOutputName(tabId)
  const host = useRef<HTMLDivElement>(null), sash = useRef<HTMLDivElement>(null)
  // Its window's query prompt live region, there before any prompt speaks into it.
  useLayoutEffect(() => { if (visible && host.current) promptStatusOf(host.current.ownerDocument) }, [visible])
  useLayoutEffect(() => {
    if (visible && host.current) return output.mount(tabId, host.current.ownerDocument, host.current.closest<HTMLElement>('[data-query-popout-window]')?.dataset.queryPopoutWindow)
  }, [output, tabId, visible])
  const split = output.split(tabId)
  const [preview, setPreview] = useState<{ axis: OutputPosition; fraction: number }>()
  const drag = useRef<{ id: number; start: number; size: number; axis: OutputPosition } | undefined>(undefined)
  const [axis, setAxis] = useState<OutputPosition>('below')
  useLayoutEffect(() => {
    const element = sash.current
    if (!element || !shown) return
    const update = () => {
      const info = outputGeometry(element)
      if (!info) return
      split?.fraction(info.axis)
      setAxis(info.axis)
      element.setAttribute('aria-orientation', info.axis === 'right' ? 'vertical' : 'horizontal')
      element.setAttribute('aria-valuemin', String(info.min))
      element.setAttribute('aria-valuemax', String(info.max))
      element.setAttribute('aria-valuenow', String(info.size))
      element.setAttribute('aria-valuetext', info.size + ' pixels')
      element.setAttribute('aria-disabled', String(info.min === info.max))
    }
    update()
    const watch = observeResize([element.parentElement!, element.nextElementSibling!], update)
    return () => { watch.dispose(); drag.current = undefined; setPreview(undefined) }
  }, [visible, shown, preferred, tabId, split])
  const apply = (axis: OutputPosition, fraction?: number) => {
    if (fraction === undefined) split?.reset(axis)
    else split?.commit(axis, fraction)
    setPreview(undefined)
    // A reset need not change any other React state.
    redraw(n => n + 1)
  }
  const [, redraw] = useState(0)
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const info = outputGeometry(event.currentTarget)
    if (!info) return
    const { axis, min, max, total, size } = info
    const right = axis === 'right'
    if (event.key === 'Enter') { event.preventDefault(); apply(axis); return }
    const value = event.key === 'Home' ? min : event.key === 'End' ? max : event.key === (right ? 'ArrowLeft' : 'ArrowUp') ? size + 10
      : event.key === (right ? 'ArrowRight' : 'ArrowDown') ? size - 10 : undefined
    if (value === undefined) return
    event.preventDefault()
    if (min < max) apply(axis, Math.max(min, Math.min(value, max)) / total)
  }
  const move = (event: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    const start = drag.current
    if (!start || event.pointerId !== start.id) return
    const info = outputGeometry(event.currentTarget)
    if (!info || info.axis !== start.axis || info.min >= info.max) { drag.current = undefined; setPreview(undefined); return }
    const { axis, min, max, total } = info
    const delta = start.start - (axis === 'right' ? event.clientX : event.clientY)
    const fraction = Math.min(max, Math.max(min, start.size + delta)) / total
    if (commit) {
      drag.current = undefined
      if (delta) apply(axis, fraction)
      else setPreview(undefined)
    } else setPreview({ axis, fraction })
  }
  const fraction = (side: OutputPosition) => preview?.axis === side ? preview.fraction : split?.current(side)
  return <div className="query-split-host" ref={host} data-query-document={tabId}>
    <div className="query-split" data-position={preferred} inert={visible && asking ? true : undefined} style={shown ? {
      '--below': fraction('below'), '--right': preferred === 'right' ? fraction('right') : undefined
    } as CSSProperties : undefined}>
      {children}
      {shown && <div ref={sash} className="output-sash" role="separator" tabIndex={0} aria-label={'Resize output for ' + name}
        onKeyDown={key} onDoubleClick={event => {
          const info = outputGeometry(event.currentTarget)
          if (info) apply(info.axis)
        }}
        onPointerDown={event => {
          if (event.button || !event.isPrimary) return
          // The press leaves focus where it is (keepFocusOnChrome): in another group's query, unless it moves here with the active query.
          const elsewhere = documents.getSnapshot().activeId !== tabId
          activate()
          if (elsewhere) documents.focusActive()
          const info = outputGeometry(event.currentTarget)
          if (!info || info.min >= info.max) return
          const { axis, size } = info
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { id: event.pointerId, axis, size, start: axis === 'right' ? event.clientX : event.clientY }
        }} onPointerMove={event => move(event, false)} onPointerUp={event => move(event, true)}
        onLostPointerCapture={() => { drag.current = undefined; setPreview(undefined) }} />}
      {shown && <div className="query-output-slot">
        {visible && outputReady && <OutputPane tabId={tabId} name={name} cross={cross} axis={axis} activate={activate} />}
      </div>}
    </div>
    {visible && outputVisible && <OutputAnnouncer tabId={tabId} name={name} />}
    {visible && <QueryPrompts tabId={tabId} name={name} host={host} place={place} />}
  </div>
}
