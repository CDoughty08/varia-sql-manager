import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { isProductionEnvironment, safetyCategoryLabel } from '../../../shared/safety/guardrails'
import { focusToReturn, returnFocusTo } from '../core/focus'
import type { Workbench } from '../core/workbench'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import SubDialog from '../dialogs/SubDialog'
import EnvironmentTag from '../EnvironmentTag'
import { useQueryPromptFocus } from '../query-prompt-focus'
import { safetyPromptNoticeKey } from '../services/cost-prompt-notices'
import { promptTurnLockFor } from '../services/bigquery-cost-prompt'
import type { PendingSafetyPrompt } from '../services/safety-prompts'

function focusCandidate(): HTMLElement | null {
  const candidate = focusToReturn()
  return candidate && candidate !== candidate.ownerDocument.body && !candidate.closest('[aria-modal="true"]') ? candidate : null
}

/**
 * Environment-aware execution confirmation (QOL-02) for a run whose tab cannot show it over its own editor: a modal over the
 * main window. A query tab's confirmation is `QuerySafetyPrompt`, over that query's editor in its window.
 * Focuses Cancel by default on Production connections, lists flagged statements with line numbers and
 * classification badges, and enforces typed database/project confirmation when configured.
 */
export default function SafetyGuardDialog() {
  const { safetyPrompts, costPrompts, commands, dialogWindows } = useWorkbench()
  if (!safetyPrompts) return null
  return <SafetyGuardDialogInner safetyPrompts={safetyPrompts} costPrompts={costPrompts} commands={commands} dialogWindows={!!dialogWindows} />
}

function SafetyGuardDialogInner({
  safetyPrompts,
  costPrompts,
  commands,
  dialogWindows
}: {
  readonly safetyPrompts: Workbench['safetyPrompts']
  readonly costPrompts: Workbench['costPrompts']
  readonly commands: Workbench['commands']
  readonly dialogWindows: boolean
}) {
  const { pending } = useServiceSnapshot(safetyPrompts)
  const turnLock = promptTurnLockFor(costPrompts)
  const turnOwner = useServiceSnapshot(turnLock)
  const hasPending = !!pending
  const returnFocus = useRef<HTMLElement | null>(null)
  const wasOpen = useRef(false)
  const needsRevalidate = !wasOpen.current && hasPending && turnOwner === 'safety' && !safetyPrompts.headStillValid()
  const isOpen = hasPending && turnOwner === 'safety' && !needsRevalidate
  if (isOpen && !wasOpen.current) {
    returnFocus.current = focusCandidate()
  }
  wasOpen.current = isOpen

  useLayoutEffect(() => {
    if (needsRevalidate) safetyPrompts.revalidate()
  }, [safetyPrompts, needsRevalidate, pending?.id])

  useEffect(() => {
    if (!isOpen) return
    return () => {
      const target = returnFocus.current
      returnFocus.current = null
      returnFocusTo(target)
    }
  }, [isOpen])

  useEffect(() => {
    if (hasPending) {
      turnLock.claim('safety')
      return () => { turnLock.release('safety') }
    }
    turnLock.release('safety')
    return undefined
  }, [turnLock, hasPending])

  if (!isOpen || !pending) return null

  return <ActiveSafetyPrompt id={pending.id} request={pending.request} dialogWindows={dialogWindows} commands={commands} safetyPrompts={safetyPrompts} returnFocus={returnFocus} />
}

const noPrompts = { subscribe: () => () => {}, getSnapshot: () => undefined }

/** The safety confirmation shown for this query tab, if any (`QuerySafetyPrompt` draws it; the editor waits behind it). */
export function useTabSafetyPrompt(tabId: string): PendingSafetyPrompt | undefined {
  const { safetyPrompts } = useWorkbench()
  return useServiceSelector<ReturnType<Workbench['safetyPrompts']['getSnapshot']> | undefined, PendingSafetyPrompt | undefined>(safetyPrompts ?? noPrompts, snapshot => snapshot?.tabs?.get(tabId))
}

const titleOf = (prompt: PendingSafetyPrompt) => prompt.request.groups.some(group => isProductionEnvironment(group.environment)) ? 'Confirm Production Execution' : 'Confirm Guarded Execution'

/**
 * A query tab's safety confirmation (docs/popout-windows.md), drawn over that query's editor and output in whichever
 * window holds it (main, or an OS query window), so it always shows with its query and each query asks on its own. It is
 * not a modal; its focus follows `useQueryPromptFocus`, which puts it on Cancel. `host` is the query's
 * `.query-split-host`, whose `.query-split` the caller makes inert while a prompt shows.
 */
export function QuerySafetyPrompt({ tabId, name, host, place }: { readonly tabId: string; readonly name: string; readonly host: RefObject<HTMLElement | null>; readonly place?: string }) {
  const { safetyPrompts, commands, dialogWindows } = useWorkbench()
  const shown = useTabSafetyPrompt(tabId)
  const spoken = useQueryPromptFocus({
    tabId, host, place, shownId: shown?.id, memory: safetyPrompts, noticeKey: safetyPromptNoticeKey(tabId),
    announce: () => shown ? `${name}: ${titleOf(shown)}. Waiting for safety confirmation.` : ''
  })
  return <>
    {spoken}
    {shown && safetyPrompts && <ActiveSafetyPrompt key={shown.id} id={shown.id} request={shown.request} dialogWindows={!!dialogWindows} commands={commands} safetyPrompts={safetyPrompts} inline labelPrefix={name} />}
  </>
}

function ActiveSafetyPrompt({
  id,
  request,
  dialogWindows,
  commands,
  safetyPrompts,
  returnFocus,
  inline,
  labelPrefix
}: {
  readonly id: number
  readonly request: PendingSafetyPrompt['request']
  readonly dialogWindows: boolean
  readonly commands: ReturnType<typeof useWorkbench>['commands']
  readonly safetyPrompts: ReturnType<typeof useWorkbench>['safetyPrompts']
  readonly returnFocus?: React.MutableRefObject<HTMLElement | null>
  /** A query tab's confirmation, drawn over its editor (`QuerySafetyPrompt`), which places focus. */
  readonly inline?: boolean
  /** Whose confirmation it is, for assistive technology (its query's name). */
  readonly labelPrefix?: string
}) {
  const describedBy = useId()
  const confirmId = useId()
  const bodyRef = useRef<HTMLDivElement>(null)
  // Kept by the service too, so a query moved to another window while it asks keeps what was typed.
  const [typedName, setTypedName] = useState(() => safetyPrompts.draft<string>(id) ?? '')
  const hasProduction = request.groups.some(group => isProductionEnvironment(group.environment))
  const required = request.requireTypedName?.trim()
  const okDisabled = !!required && typedName.trim() !== required

  useEffect(() => {
    setTypedName(safetyPrompts.draft<string>(id) ?? '')
    if (!hasProduction || inline) return
    const form = bodyRef.current?.closest('form')
    const buttons = form ? [...form.querySelectorAll<HTMLButtonElement>('.dialog-footer button[type="button"]')] : []
    buttons.at(-1)?.focus()
  }, [id, hasProduction, inline, safetyPrompts])

  const openSettings = () => {
    const doc = bodyRef.current?.ownerDocument ?? document
    flushSync(() => { safetyPrompts.answer(id, false) })
    const source = dialogWindows || doc.querySelector('[aria-modal="true"]') ? 'api' : 'toolbar'
    void commands.execute('preferences.options', { setting: 'queryExecution.safety.enabled' }, source)
  }

  const totalStatements = request.groups.reduce((sum, group) => sum + group.statements.length, 0)
  const title = titleOf({ id, request })
  const sentence = request.groups.length === 1
    ? `This script contains ${totalStatements === 1 ? 'a statement' : `${totalStatements} statements`} flagged by safety guardrails before running on ${request.groups[0]!.label}.`
    : `This script contains statements flagged by safety guardrails across ${request.groups.length} targets.`

  return (
    <SubDialog
      title={title}
      okLabel="Run Anyway"
      okDisabled={okDisabled}
      alert
      destructive={hasProduction}
      describedBy={describedBy}
      className="safety-guard-dialog"
      manageReturnFocus={false}
      inline={inline}
      takeFocus={!inline}
      labelPrefix={labelPrefix}
      onBeforeInitialFocus={() => {
        if (returnFocus && !returnFocus.current) returnFocus.current = focusCandidate()
      }}
      onOk={() => safetyPrompts.answer(id, true)}
      onCancel={() => safetyPrompts.answer(id, false)}
      status={<button type="button" className="link-button" onClick={openSettings}>Safety settings…</button>}
    >
      <div id={describedBy} ref={bodyRef} className="safety-guard-body">
        <p className="safety-guard-sentence">{sentence}</p>
        <div className="safety-guard-groups" role="region" aria-label="Flagged statements">
          {request.groups.map((group, index) => (
            <div key={group.targetKey ?? `${group.label}:${index}`} className="safety-guard-group">
              <div className="safety-guard-group-head">
                <span className="safety-guard-target">
                  <strong>{group.label}</strong>
                  {group.database && <span className="safety-guard-database"> ({group.database})</span>}
                </span>
                {group.environment && <EnvironmentTag environment={group.environment} place="list" about={group.label} />}
              </div>
              <ul className="safety-guard-list">
                {group.statements.map((stmt, sIdx) => (
                  <li key={`${stmt.startLine}:${stmt.kind}:${sIdx}`} className="safety-guard-item">
                    <span className="safety-guard-line">Line {stmt.startLine}</span>
                    <span className="safety-guard-badge" data-category={stmt.category}>{safetyCategoryLabel(stmt.category)}</span>
                    <span className="safety-guard-summary">{stmt.summary}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        {required && (
          <div className="safety-guard-confirm">
            <label htmlFor={confirmId}>
              Type <strong>{required}</strong> to confirm running on Production:
            </label>
            <input
              id={confirmId}
              className="ui-field"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={typedName}
              placeholder={required}
              onChange={event => { setTypedName(event.target.value); safetyPrompts.setDraft(id, event.target.value) }}
            />
          </div>
        )}
      </div>
    </SubDialog>
  )
}
