import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { gibibytes } from '../../shared/bigquery/dry-run'
import { focusToReturn, returnFocusTo } from './core/focus'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import SubDialog from './dialogs/SubDialog'
import EnvironmentTag from './EnvironmentTag'
import type { CostOptOutScope, CostPromptRequest } from './services/bigquery-cost'
import { costPromptNoticeKey } from './services/cost-prompt-notices'
import { useQueryPromptFocus } from './query-prompt-focus'
import { costPromptText, multiCostPromptText, promptTurnLockFor, type CostOptOutScopes, type CostPromptSnapshot, type MultiProjectCostPromptRequest, type QueuedCostPrompt } from './services/bigquery-cost-prompt'

const noopSubscribe = () => () => {}
const noopSnapshot = () => undefined

type ActiveCostPrompt =
  | { readonly kind: 'single'; readonly id: number; readonly request: CostPromptRequest }
  | { readonly kind: 'multi'; readonly id: number; readonly request: MultiProjectCostPromptRequest }

/** Don't ask again: a checkbox, and for a query tab's threshold prompt a scope dropdown (in this tab, or the connection's)
 *  that waits for the box, with a note saying how long the chosen scope lasts. */
function OptOut({ label, scopes, checked, scope, onChecked, onScope }: {
  readonly label: string; readonly scopes: CostOptOutScopes | undefined; readonly checked: boolean; readonly scope: CostOptOutScope
  readonly onChecked: (checked: boolean) => void; readonly onScope: (scope: CostOptOutScope) => void
}) {
  const noteId = useId()
  const described = scopes ? { 'aria-describedby': noteId } : {}
  const box = <label className="checkbox-label"><input type="checkbox" checked={checked} onChange={event => onChecked(event.target.checked)} {...described} /> <span>{label}</span></label>
  if (!scopes) return box
  return <>
    <div className="bigquery-cost-opt-out">
      {box}
      <select aria-label="Where Don't ask again applies" aria-describedby={noteId} disabled={!checked} value={scope} onChange={event => onScope(event.target.value === 'connection' ? 'connection' : 'tab')}>
        <option value="tab">{scopes.tab}</option>
        <option value="connection">{scopes.connection}</option>
      </select>
    </div>
    <p id={noteId} className="field-note bigquery-cost-opt-out-note">
      <span>{scopes.notes[scope]}</span>
      <span aria-hidden="true">{scopes.notes[scope === 'tab' ? 'connection' : 'tab']}</span>
    </p>
  </>
}

function focusCandidate(): HTMLElement | null {
  const candidate = focusToReturn()
  return candidate && candidate !== candidate.ownerDocument.body && !candidate.closest('[aria-modal="true"]') ? candidate : null
}

const noPrompts = { subscribe: noopSubscribe, getSnapshot: noopSnapshot }

/** The cost prompt shown for this query tab, if any (`QueryCostPrompt` draws it; the tab and its editor wait behind it). */
export function useTabCostPrompt(tabId: string): QueuedCostPrompt | undefined {
  const { costPrompts } = useWorkbench()
  return useServiceSelector<CostPromptSnapshot | undefined, QueuedCostPrompt | undefined>(costPrompts ?? noPrompts, snapshot => snapshot?.tabs?.get(tabId))
}

const activeOf = (item: QueuedCostPrompt): ActiveCostPrompt => item.kind === 'single'
  ? { kind: 'single', id: item.id, request: item.request }
  : { kind: 'multi', id: item.id, request: item.request }

/**
 * The cost prompt for BigQuery work that belongs to no query tab (docs/bigquery.md, Cost): Script As, a definition, the
 * index's billed build. It shows over the main window, as a modal. A query tab's prompt is `QueryCostPrompt`, over its
 * own editor. Supports both single-project prompts and aggregated multi-project Cross-Engine prompts so multiple projects
 * never stack N sequential modals. Opens with focus on Cancel and is announced as an alert dialog; Cost Settings… opens
 * Tools › Options there.
 */
export default function BigQueryCostPrompt() {
  const { costPrompts } = useWorkbench()
  const { pending, pendingMulti } = useServiceSnapshot(costPrompts)
  const turnLock = promptTurnLockFor(costPrompts)
  const turnOwner = useServiceSnapshot(turnLock)
  const active: ActiveCostPrompt | undefined = pending
    ? { kind: 'single', id: pending.id, request: pending.request }
    : pendingMulti
      ? { kind: 'multi', id: pendingMulti.id, request: pendingMulti.request }
      : undefined
  const hasPending = !!active
  const returnFocus = useRef<HTMLElement | null>(null)
  const wasOpen = useRef(false)
  const needsRevalidate = !wasOpen.current && hasPending && turnOwner === 'cost' && !costPrompts.headStillValid()
  const isOpen = hasPending && turnOwner === 'cost' && !needsRevalidate
  if (isOpen && !wasOpen.current) {
    // Ignore elements inside a closing modal (e.g. MultiExecuteDialog unmounting in the same render);
    // ActivePrompt re-captures focus via onBeforeInitialFocus once the closing modal's cleanup restores it.
    returnFocus.current = focusCandidate()
  }
  wasOpen.current = isOpen

  useLayoutEffect(() => {
    if (needsRevalidate) costPrompts.revalidate()
  }, [costPrompts, needsRevalidate, active?.id])

  useEffect(() => {
    if (!isOpen) return
    return () => {
      const target = returnFocus.current
      returnFocus.current = null
      returnFocusTo(target)
    }
  }, [isOpen])

  // Declared after returnFocus cleanup so focus returns to the underlying surface before handing the turn to a waiting peer.
  useEffect(() => {
    if (hasPending) {
      turnLock.claim('cost')
      return () => { turnLock.release('cost') }
    }
    turnLock.release('cost')
    return undefined
  }, [turnLock, hasPending])

  if (!isOpen || !active) return null
  return (
    <ActivePrompt
      active={active}
      onBeforeInitialFocus={() => {
        if (!returnFocus.current?.isConnected) {
          const candidate = focusCandidate()
          if (candidate) returnFocus.current = candidate
        }
      }}
    />
  )
}

/**
 * A query tab's cost prompt (docs/bigquery.md, Cost), drawn over that query's editor and output in whichever window holds
 * it (main, or an OS query window), so it always shows with its query and each query asks on its own. It is not a modal:
 * the rest of the window, other queries and other windows stay usable, and the Query Bar's Cancel stops the run. Its focus,
 * announcement and notice follow `useQueryPromptFocus`. `host` is the query's `.query-split-host`, whose `.query-split`
 * the caller makes inert while a prompt shows.
 */
export function QueryCostPrompt({ tabId, name, host, place }: { readonly tabId: string; readonly name: string; readonly host: RefObject<HTMLElement | null>; readonly place?: string }) {
  const { costPrompts } = useWorkbench()
  const shown = useTabCostPrompt(tabId)
  const spoken = useQueryPromptFocus({
    tabId, host, place, shownId: shown?.id, memory: costPrompts, noticeKey: costPromptNoticeKey(tabId),
    announce: () => !shown ? '' : `${name}: ${shown.kind === 'single' ? costPromptText(shown.request).title : multiCostPromptText(shown.request).title} Waiting for cost confirmation.`
  })
  return <>
    {spoken}
    {shown && <ActivePrompt active={activeOf(shown)} inline takeFocus={false} labelPrefix={name} onBeforeInitialFocus={() => {}} />}
  </>
}

/** Keeps one SubDialog mounted across back-to-back queued prompts so focus never drops to document.body between items.
 *  `inline`: a query tab's prompt, drawn over its editor (`QueryCostPrompt`). */
function ActivePrompt({ active, onBeforeInitialFocus, inline, takeFocus = true, labelPrefix }: { readonly active: ActiveCostPrompt; readonly onBeforeInitialFocus: () => void; readonly inline?: boolean; readonly takeFocus?: boolean; readonly labelPrefix?: string }) {
  const workbench = useWorkbench()
  const { costPrompts, commands, dialogWindows } = workbench
  const settingsSnap = useSyncExternalStore(
    workbench.settings?.subscribe ?? noopSubscribe,
    workbench.settings ? () => workbench.settings.getSnapshot() : noopSnapshot,
    workbench.settings ? () => workbench.settings.getSnapshot() : noopSnapshot
  )
  const connectionsSnap = useSyncExternalStore(
    workbench.connections?.subscribe ?? noopSubscribe,
    workbench.connections ? () => workbench.connections.getSnapshot() : noopSnapshot,
    workbench.connections ? () => workbench.connections.getSnapshot() : noopSnapshot
  )
  const costSnap = useSyncExternalStore(
    workbench.bigQueryCost?.subscribe ?? noopSubscribe,
    workbench.bigQueryCost ? () => workbench.bigQueryCost.getSnapshot() : noopSnapshot,
    workbench.bigQueryCost ? () => workbench.bigQueryCost.getSnapshot() : noopSnapshot
  )
  // The dropdown starts on the scope chosen last (this session), else "in this tab". The choice is kept by the service, so
  // a query's prompt keeps it when the query moves to another window (its editor is drawn again there).
  const [draft, setDraft] = useState(() => ({ id: active.id, checked: costPrompts.draft?.(active.id)?.checked ?? false, scope: costPrompts.draft?.(active.id)?.scope ?? costPrompts.lastScope }))
  const current = draft.id === active.id ? draft : { id: active.id, checked: costPrompts.draft?.(active.id)?.checked ?? false, scope: costPrompts.draft?.(active.id)?.scope ?? costPrompts.lastScope }
  const dontAsk = current.checked
  const scope = current.scope
  const change = (next: { readonly checked: boolean; readonly scope: CostOptOutScope }) => {
    setDraft({ id: active.id, ...next })
    costPrompts.setDraft?.(active.id, next)
  }
  const optOutProps = (label: string, scopes: CostOptOutScopes | undefined) => ({
    label, scopes, checked: dontAsk, scope,
    onChecked: (checked: boolean) => change({ checked, scope }),
    onScope: (next: CostOptOutScope) => change({ checked: dontAsk, scope: next })
  })
  const runAnswer = (scopes: CostOptOutScopes | undefined) => ({ run: true, dontAskAgain: dontAsk, ...dontAsk && scopes ? { scope } : {} })
  const describedBy = useId()
  const bodyRef = useRef<HTMLDivElement>(null)

  const liveActive = useMemo<ActiveCostPrompt>(() => {
    if (!settingsSnap) return active
    const livePrices = settingsSnap.values['queryExecution.bigQuery.showCost'] !== 'bytes'
    const defaultCap = gibibytes(settingsSnap.values['queryExecution.bigQuery.maximumBytesBilled'])
    const globalThresholdGiB = settingsSnap.values['queryExecution.bigQuery.costThreshold']
    const resolveTarget = (
      connectionId: string | undefined,
      prompt: CostPromptRequest['prompt'],
      fallbackThreshold: number,
      fallbackOwn: true | undefined
    ) => {
      const connection = connectionId ? workbench.connections?.get(connectionId) : undefined
      const ownCap = connection?.options.provider === 'bigquery' ? connection.options.maximumBytesBilled : undefined
      const cap = connectionId ? (ownCap ?? defaultCap) : defaultCap
      const ownThresholdGiB = connection && workbench.costOptOut ? workbench.costOptOut.threshold(connection) : undefined
      const liveThreshold = connection ? (gibibytes(ownThresholdGiB ?? globalThresholdGiB) ?? 0) : (fallbackOwn ? fallbackThreshold : (gibibytes(globalThresholdGiB) ?? fallbackThreshold))
      const liveOwn = connection ? (ownThresholdGiB !== undefined ? true as const : undefined) : fallbackOwn
      // Never produce mathematically false "X > Y" copy if Options raised threshold above prompt.bytes while already open.
      const keepOriginalThreshold = prompt.kind === 'threshold' && liveThreshold >= prompt.bytes
      const thresholdBytes = keepOriginalThreshold ? fallbackThreshold : liveThreshold
      const ownThreshold = keepOriginalThreshold ? fallbackOwn : liveOwn
      return { cap, thresholdBytes, ownThreshold }
    }
    if (active.kind === 'single') {
      const resolved = resolveTarget(active.request.connectionId, active.request.prompt, active.request.thresholdBytes, active.request.ownThreshold)
      const { cap: _oldCap, ownThreshold: _oldOwn, ...rest } = active.request
      return {
        kind: 'single',
        id: active.id,
        request: {
          ...rest,
          prices: livePrices,
          thresholdBytes: resolved.thresholdBytes,
          ...resolved.ownThreshold ? { ownThreshold: true as const } : {},
          ...resolved.cap !== undefined ? { cap: resolved.cap } : {}
        }
      }
    }
    return {
      kind: 'multi',
      id: active.id,
      request: {
        ...active.request,
        prices: livePrices,
        projects: active.request.projects.map(project => {
          const resolved = resolveTarget(project.connectionId, project.prompt, project.thresholdBytes, project.ownThreshold)
          const { cap: _oldCap, ownThreshold: _oldOwn, ...rest } = project
          return {
            ...rest,
            thresholdBytes: resolved.thresholdBytes,
            ...resolved.ownThreshold ? { ownThreshold: true as const } : {},
            ...resolved.cap !== undefined ? { cap: resolved.cap } : {}
          }
        })
      }
    }
  }, [active, settingsSnap, connectionsSnap, costSnap, workbench.connections, workbench.costOptOut])

  // Move focus back to Cancel whenever a queued prompt advances to a new id. A query's own prompt leaves focus to
  // QueryCostPrompt, which never takes it from other work.
  useEffect(() => {
    if (inline) return
    const form = bodyRef.current?.closest('form')
    const buttons = form ? [...form.querySelectorAll<HTMLButtonElement>('.dialog-footer button[type="button"]')] : []
    buttons.at(-1)?.focus()
  }, [active.id, inline])

  const settings = () => {
    const doc = bodyRef.current?.ownerDocument ?? document
    flushSync(() => { costPrompts.answer(active.id, { run: false }) })
    const source = dialogWindows || doc.querySelector('[aria-modal="true"]') ? 'api' : 'toolbar'
    void commands.execute('preferences.options', { setting: 'queryExecution.bigQuery.costPrompt' }, source)
  }

  if (liveActive.kind === 'single') {
    const text = costPromptText(liveActive.request)
    return <SubDialog title={text.title} okLabel="Run" alert describedBy={describedBy} className="bigquery-cost-prompt"
      manageReturnFocus={false} onBeforeInitialFocus={onBeforeInitialFocus} inline={inline} takeFocus={takeFocus} labelPrefix={labelPrefix}
      onOk={() => costPrompts.answer(active.id, runAnswer(text.scopes))} onCancel={() => costPrompts.answer(active.id, { run: false })}
      status={<button type="button" className="link-button" onClick={settings}>Cost Settings…</button>}>
      <div id={describedBy} ref={bodyRef} className="bigquery-cost-copy">
        <p className="bigquery-cost-sentence">{text.sentence}</p>
        <p className="field-note">{text.note}</p>
      </div>
      {!liveActive.request.hideOptOut && <OptOut {...optOutProps(text.optOut, text.scopes)} />}
    </SubDialog>
  }

  const text = multiCostPromptText(liveActive.request)
  return <SubDialog title={text.title} okLabel="Run" alert describedBy={describedBy} className="bigquery-cost-prompt bigquery-cost-prompt-multi"
    manageReturnFocus={false} onBeforeInitialFocus={onBeforeInitialFocus} inline={inline} takeFocus={takeFocus} labelPrefix={labelPrefix}
    onOk={() => costPrompts.answer(active.id, runAnswer(text.scopes))} onCancel={() => costPrompts.answer(active.id, { run: false })}
    status={<button type="button" className="link-button" onClick={settings}>Cost Settings…</button>}>
    <div id={describedBy} ref={bodyRef} className="bigquery-cost-copy">
      {text.sentence && <p className="bigquery-cost-sentence">{text.sentence}</p>}
      <ul className="bigquery-cost-project-list">
        {text.rows.map(row => <li key={row.connectionId} className="bigquery-cost-project-row">
          <div className="bigquery-cost-project-head">
            <span className="bigquery-cost-project-name" title={row.dataset ? `${row.label} (${row.dataset})` : row.label}>
              <strong>{row.label}</strong>
              {row.dataset && <span className="bigquery-cost-project-dataset"> ({row.dataset})</span>}
            </span>
            {row.environment && <EnvironmentTag environment={row.environment} place="list" about={row.label} />}
            <span className="bigquery-cost-project-figure">{row.figure}</span>
          </div>
          <div className="bigquery-cost-project-detail field-note">{row.detail}</div>
          {row.capText && <div className={row.exceedsCap ? 'bigquery-cost-project-cap is-exceeded' : 'bigquery-cost-project-cap field-note'}>{row.capText}</div>}
        </li>)}
      </ul>
      {text.totalText && <p className="bigquery-cost-total">{text.totalText}</p>}
      <p className="field-note">{text.note}</p>
    </div>
    <OptOut {...optOutProps(text.optOut, text.scopes)} />
  </SubDialog>
}
