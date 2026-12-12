import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { isProductionEnvironment, safetyCategoryLabel } from '../../../shared/safety/guardrails'
import { focusToReturn, returnFocusTo } from '../core/focus'
import type { Workbench } from '../core/workbench'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import SubDialog from '../dialogs/SubDialog'
import EnvironmentTag from '../EnvironmentTag'
import { promptTurnLockFor } from '../services/bigquery-cost-prompt'

function focusCandidate(): HTMLElement | null {
  const candidate = focusToReturn()
  return candidate && candidate !== candidate.ownerDocument.body && !candidate.closest('[aria-modal="true"]') ? candidate : null
}

/**
 * Environment-aware execution confirmation modal (QOL-02).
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

function ActiveSafetyPrompt({
  id,
  request,
  dialogWindows,
  commands,
  safetyPrompts,
  returnFocus
}: {
  readonly id: number
  readonly request: NonNullable<ReturnType<ReturnType<typeof useWorkbench>['safetyPrompts']['getSnapshot']>['pending']>['request']
  readonly dialogWindows: boolean
  readonly commands: ReturnType<typeof useWorkbench>['commands']
  readonly safetyPrompts: ReturnType<typeof useWorkbench>['safetyPrompts']
  readonly returnFocus: React.MutableRefObject<HTMLElement | null>
}) {
  const describedBy = useId()
  const confirmId = useId()
  const bodyRef = useRef<HTMLDivElement>(null)
  const [typedName, setTypedName] = useState('')
  const hasProduction = request.groups.some(group => isProductionEnvironment(group.environment))
  const required = request.requireTypedName?.trim()
  const okDisabled = !!required && typedName.trim() !== required

  useEffect(() => {
    setTypedName('')
    if (!hasProduction) return
    const form = bodyRef.current?.closest('form')
    const buttons = form ? [...form.querySelectorAll<HTMLButtonElement>('.dialog-footer button[type="button"]')] : []
    buttons.at(-1)?.focus()
  }, [id, hasProduction])

  const openSettings = () => {
    const doc = bodyRef.current?.ownerDocument ?? document
    flushSync(() => { safetyPrompts.answer(id, false) })
    const source = dialogWindows || doc.querySelector('[aria-modal="true"]') ? 'api' : 'toolbar'
    void commands.execute('preferences.options', { setting: 'queryExecution.safety.enabled' }, source)
  }

  const totalStatements = request.groups.reduce((sum, group) => sum + group.statements.length, 0)
  const title = hasProduction ? 'Confirm Production Execution' : 'Confirm Guarded Execution'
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
      onBeforeInitialFocus={() => {
        if (!returnFocus.current) returnFocus.current = focusCandidate()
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
              onChange={event => setTypedName(event.target.value)}
            />
          </div>
        )}
      </div>
    </SubDialog>
  )
}
