// Cross-Server SQL Server Agent Job Compare document (QOL-20, docs/sql-server-agent.md).
// Zero-shift layout: fixed toolbar + 2-column side headers + section bar above the structured
// General / Steps (with inline Monaco Diff Editor for command text) / Schedules / Notifications & Alerts views.
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { agentLimits } from '../../../shared/agent/catalog.ts'
import {
  agentPlatformShortLabels, type JobDiffFieldRow, type JobDiffStatus, type JobStepDiffItem
} from '../../../shared/agent/job-promote.ts'
import type { StatusTone } from '../../../shared/theme/tones'
import { onUnexpectedError } from '../core/errors'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import EnvironmentTag from '../EnvironmentTag'
import { editorFontFamily } from '../fonts'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import ResizableSplit from '../kit/ResizableSplit'
import StatusPill from '../kit/StatusPill'
import { settingsDocumentOptions } from '../services/documents'
import type { JobDiffSection, JobDiffSideState, JobDiffView } from './JobDiffService'

const statusPillOf = (status: JobDiffStatus): { readonly label: string; readonly tone: StatusTone } => {
  switch (status) {
    case 'same': return { label: 'Same', tone: 'neutral' }
    case 'modified': return { label: 'Modified', tone: 'warning' }
    case 'leftOnly': return { label: 'Left only', tone: 'info' }
    case 'rightOnly': return { label: 'Right only', tone: 'info' }
  }
}

function SideHeader({ side, roleLabel }: { readonly side: JobDiffSideState; readonly roleLabel: 'Left' | 'Right' }) {
  const { target, model } = side
  return <div className="object-diff-side-header" data-diff-side={roleLabel.toLowerCase()}>
    <div className="object-diff-side-top">
      <span className="object-diff-side-role">{roleLabel}</span>
      <span className="object-diff-side-server" title={target.serverLabel}>{target.serverLabel}</span>
      <EnvironmentTag environment={target.environment} place="query" about={target.serverLabel} />
      {model && <StatusPill size="small" tone="neutral" variant="tag" label={agentPlatformShortLabels[model.platform]} />}
      {model?.job && <StatusPill size="small" tone={model.job.enabled ? 'success' : 'neutral'} label={model.job.enabled ? 'Enabled' : 'Disabled'} />}
      {side.stale && <StatusPill size="small" tone="warning" label="Stale" title={side.error} />}
      {side.status === 'notFound' && <StatusPill size="small" tone="warning" label="Not found" title={side.error} />}
      {side.status === 'error' && <StatusPill size="small" tone="critical" label="Error" title={side.error} />}
    </div>
    <div className="object-diff-side-object" title={target.jobName}>
      {target.jobName}
      {model?.job && <span className="agent-job-diff-ver"> · v{model.job.version}</span>}
    </div>
  </div>
}

/** Inline read-only Monaco Diff Editor for a selected job step's command text. */
function StepCommandDiffViewport({ step, sideBySide, ignoreWhitespace, version }: {
  readonly step: JobStepDiffItem
  readonly sideBySide: boolean
  readonly ignoreWhitespace: boolean
  readonly version: number
}) {
  const workbench = useWorkbench()
  const slotRef = useRef<HTMLDivElement>(null)
  const diffRef = useRef<editor.IStandaloneDiffEditor | undefined>(undefined)
  const modelsRef = useRef<{ readonly original: editor.ITextModel; readonly modified: editor.ITextModel } | undefined>(undefined)
  const langRef = useRef<string | undefined>(undefined)
  const latestRef = useRef({
    leftText: step.leftCommand,
    rightText: step.rightCommand,
    language: step.monacoLanguage,
    sideBySide,
    ignoreWhitespace,
    ariaLabel: `Command diff for ${step.title}`
  })
  latestRef.current = {
    leftText: step.leftCommand,
    rightText: step.rightCommand,
    language: step.monacoLanguage,
    sideBySide,
    ignoreWhitespace,
    ariaLabel: `Command diff for ${step.title}`
  }

  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!slot || typeof workbench.monaco?.editor?.createDiffEditor !== 'function') return
    let disposed = false
    const host = slot.ownerDocument.createElement('div')
    host.className = 'object-diff-monaco-host'
    slot.append(host)

    const snapshot = latestRef.current
    const initialOptions = workbench.editorOptions.monacoOptions()
    const diffEditor = workbench.monaco.editor.createDiffEditor(host, {
      ...initialOptions,
      theme: 'varia',
      fontFamily: editorFontFamily,
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      contextmenu: false,
      selectionClipboard: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderSideBySide: snapshot.sideBySide,
      ignoreTrimWhitespace: snapshot.ignoreWhitespace,
      renderIndicators: true,
      enableSplitViewResizing: true,
      ariaLabel: snapshot.ariaLabel
    })
    diffRef.current = diffEditor

    const unsubOptions = workbench.editorOptions.subscribe(() => {
      if (disposed) return
      const next = workbench.editorOptions.monacoOptions()
      diffEditor.updateOptions({
        ...next,
        readOnly: true,
        originalEditable: false,
        contextmenu: false,
        selectionClipboard: false,
        minimap: { enabled: false },
        scrollBeyondLastLine: false
      })
    })

    const modelOptions = settingsDocumentOptions(() => workbench.settings.getSnapshot().values).modelOptions()
    const stamp = crypto.randomUUID()
    let original: editor.ITextModel | undefined
    let modified: editor.ITextModel | undefined
    let attached = false
    try {
      original = workbench.monaco.editor.createModel(snapshot.leftText, snapshot.language, workbench.monaco.Uri.parse(`varia-jobdiff://left/${stamp}`))
      modified = workbench.monaco.editor.createModel(snapshot.rightText, snapshot.language, workbench.monaco.Uri.parse(`varia-jobdiff://right/${stamp}`))
      original.updateOptions(modelOptions)
      modified.updateOptions(modelOptions)
      diffEditor.setModel({ original, modified })
      modelsRef.current = { original, modified }
      langRef.current = snapshot.language
      attached = true
    } catch (error) {
      if (!attached) {
        try { original?.dispose() } catch { /* ignore cleanup error */ }
        try { modified?.dispose() } catch { /* ignore cleanup error */ }
      }
      onUnexpectedError(error)
    }

    return () => {
      disposed = true
      unsubOptions()
      const current = modelsRef.current
      modelsRef.current = undefined
      langRef.current = undefined
      diffRef.current = undefined
      try { diffEditor.setModel(null) } catch (error) { onUnexpectedError(error) }
      try { diffEditor.dispose() } catch (error) { onUnexpectedError(error) }
      if (current) {
        try { if (!current.original.isDisposed()) current.original.dispose() } catch (error) { onUnexpectedError(error) }
        try { if (!current.modified.isDisposed()) current.modified.dispose() } catch (error) { onUnexpectedError(error) }
      }
      host.remove()
    }
  }, [workbench])

  useLayoutEffect(() => {
    const current = modelsRef.current
    if (!current || !workbench.monaco) return
    try {
      if (!current.original.isDisposed() && current.original.getValue() !== step.leftCommand) {
        current.original.setValue(step.leftCommand)
      }
      if (!current.modified.isDisposed() && current.modified.getValue() !== step.rightCommand) {
        current.modified.setValue(step.rightCommand)
      }
      if (workbench.monaco.editor.setModelLanguage && langRef.current !== step.monacoLanguage) {
        if (!current.original.isDisposed()) workbench.monaco.editor.setModelLanguage(current.original, step.monacoLanguage)
        if (!current.modified.isDisposed()) workbench.monaco.editor.setModelLanguage(current.modified, step.monacoLanguage)
        langRef.current = step.monacoLanguage
      }
    } catch (error) {
      onUnexpectedError(error)
    }
  }, [workbench, step.leftCommand, step.rightCommand, step.monacoLanguage, version])

  useEffect(() => {
    diffRef.current?.updateOptions({
      renderSideBySide: sideBySide,
      ignoreTrimWhitespace: ignoreWhitespace,
      ariaLabel: `Command diff for ${step.title}`
    })
  }, [sideBySide, ignoreWhitespace, step.title])

  if (typeof workbench.monaco?.editor?.createDiffEditor !== 'function') {
    return <div className="agent-job-diff-command-fallback">
      <div className="agent-job-diff-command-col">
        <div className="agent-eyebrow">Left command</div>
        <pre className="agent-job-diff-code">{step.leftCommand || '(empty)'}</pre>
      </div>
      <div className="agent-job-diff-command-col">
        <div className="agent-eyebrow">Right command</div>
        <pre className="agent-job-diff-code">{step.rightCommand || '(empty)'}</pre>
      </div>
    </div>
  }

  return <div className="agent-job-diff-monaco" ref={slotRef} />
}

function FieldDiffTable({ rows, leftTitle, rightTitle, differencesOnly, ariaLabel }: {
  readonly rows: readonly JobDiffFieldRow[]
  readonly leftTitle: string
  readonly rightTitle: string
  readonly differencesOnly: boolean
  readonly ariaLabel: string
}) {
  const visible = differencesOnly ? rows.filter(row => row.changed) : rows
  if (visible.length === 0) {
    return <p className="field-note agent-job-diff-same">All fields in this section match between both servers.</p>
  }
  return <table className="agent-table agent-job-diff-table" aria-label={ariaLabel}>
    <thead>
      <tr>
        <th scope="col">Field</th>
        <th scope="col">{leftTitle}</th>
        <th scope="col">{rightTitle}</th>
        <th scope="col">Status</th>
      </tr>
    </thead>
    <tbody>
      {visible.map(row => (
        <tr key={row.id} data-changed={row.changed ? '' : undefined}>
          <th scope="row">{row.label}</th>
          <td className="agent-job-diff-val">{row.left}</td>
          <td className="agent-job-diff-val">{row.right}</td>
          <td><StatusPill size="small" tone={row.changed ? 'warning' : 'neutral'} label={row.changed ? 'Changed' : 'Same'} /></td>
        </tr>
      ))}
    </tbody>
  </table>
}

function StepsDiffView({ view, onSelectStep }: { readonly view: JobDiffView; readonly onSelectStep: (key: string) => void }) {
  const diff = view.diff!
  const steps = view.differencesOnly ? diff.steps.filter(step => step.status !== 'same' || step.commandTruncated) : diff.steps
  const selected = steps.find(step => step.key === view.selectedStepKey) ?? steps[0]

  if (steps.length === 0) {
    return <div className="agent-job-diff-scroll">
      <p className="field-note agent-job-diff-same">
        {diff.steps.length === 0
          ? 'Neither job has any steps.'
          : diff.truncated
            ? `First ${agentLimits.stepsPerJob} steps match; additional steps past ${agentLimits.stepsPerJob} were not compared.`
            : 'All job steps and commands match identically.'}
      </p>
    </div>
  }

  return <ResizableSplit
    className="agent-job-diff-steps-split"
    railClassName="agent-job-diff-steps-rail"
    mainClassName="agent-job-diff-steps-main"
    side="left"
    storageKey="agent.jobDiff.steps"
    defaultWidth={270}
    minWidth={210}
    maxWidth={420}
    minOtherWidth={360}
    label="Resize steps diff list"
    railLabel="Steps"
    rail={<ul className="agent-job-diff-step-list" aria-label="Compared job steps">
      {steps.map(step => {
        const pill = statusPillOf(step.status)
        const active = selected?.key === step.key
        return <li key={step.key}>
          <button
            type="button"
            className="agent-job-diff-step-btn"
            aria-pressed={active}
            data-status={step.status}
            onClick={() => onSelectStep(step.key)}
          >
            <span className="agent-job-diff-step-title">{step.title}</span>
            <span className="agent-job-diff-step-meta">
              <StatusPill size="small" tone={pill.tone} label={pill.label} />
              {step.moved && <StatusPill size="small" tone="info" variant="tag" label="Moved" />}
              {step.commandTruncated && <StatusPill size="small" tone="warning" variant="tag" label="Command was cut" />}
              {step.commandChanged && step.status === 'modified' && <span className="field-note">Command</span>}
              {step.metadataChanges > 0 && step.status === 'modified' && (
                <span className="field-note">{step.metadataChanges} {step.metadataChanges === 1 ? 'prop' : 'props'}</span>
              )}
            </span>
          </button>
        </li>
      })}
    </ul>}
  >
    {selected ? <div className="agent-job-diff-step-detail">
      <div className="agent-job-diff-step-meta-wrap">
        <div className="agent-job-diff-step-detail-head">
          <strong>{selected.title}</strong>
          <StatusPill size="small" tone={statusPillOf(selected.status).tone} label={statusPillOf(selected.status).label} />
          {selected.commandChanged
            ? <StatusPill size="small" tone="warning" variant="tag" label="Command differs" />
            : !selected.commandTruncated && <StatusPill size="small" tone="success" variant="tag" label="Command identical" />}
          {selected.commandTruncated && <StatusPill size="small" tone="warning" variant="tag" label="Command was cut" title={`Only the first ${agentLimits.stepCommandChars.toLocaleString('en-US')} characters of this step command were read; differences may exist past the cut.`} />}
        </div>
        <FieldDiffTable
          rows={selected.metadataRows}
          leftTitle={`Left (${view.left.target.serverLabel})`}
          rightTitle={`Right (${view.right.target.serverLabel})`}
          differencesOnly={view.differencesOnly}
          ariaLabel={`Step metadata differences for ${selected.title}`}
        />
      </div>
      <div className="agent-job-diff-command-pane">
        <div className="agent-job-diff-command-head">
          <strong>Step command diff</strong>
          <span className="field-note mono">{selected.monacoLanguage.toUpperCase()}</span>
        </div>
        <StepCommandDiffViewport
          step={selected}
          sideBySide={view.sideBySide}
          ignoreWhitespace={view.ignoreWhitespace}
          version={view.version}
        />
      </div>
    </div> : <p className="field-note agent-job-diff-same">Select a step to compare its metadata and command text.</p>}
  </ResizableSplit>
}

export default function JobDiffDocument({ documentId }: { readonly documentId: string }) {
  const { jobDiff } = useWorkbench()
  const view = useServiceSelector(jobDiff, snapshot => snapshot.views[documentId])

  if (!view) {
    return <div className="object-diff-document agent-job-diff-document" data-agent-job-diff={documentId}>
      <EmptyState icon="git-compare" title="Job comparison unavailable" detail="This job comparison is no longer open." />
    </div>
  }

  const busy = view.status === 'loading' || view.refreshing
  const diff = view.diff
  const hasDiff = view.status === 'ready' && !!diff
  // Enabled whenever the left model is loaded (including when the right job is notFound so a new copy can be created).
  const canPromote = !busy && !!view.left.model && view.right.target.connectionId !== ''
  const isUpdateExisting = view.right.status === 'ready'
    && !!view.right.model?.job
    && view.left.target.jobName.trim().toLowerCase() === view.right.target.jobName.trim().toLowerCase()
  const leftCol = `Left (${view.left.target.serverLabel})`
  const rightCol = `Right (${view.right.target.serverLabel})`

  const sections: readonly { readonly id: JobDiffSection; readonly label: string; readonly diffs: number }[] = [
    { id: 'general', label: 'General', diffs: diff?.generalDifferences ?? 0 },
    { id: 'steps', label: 'Steps', diffs: diff?.stepDifferences ?? 0 },
    { id: 'schedules', label: 'Schedules', diffs: diff?.scheduleDifferences ?? 0 },
    { id: 'notifications', label: 'Notifications & Alerts', diffs: (diff?.notificationDifferences ?? 0) + (diff?.alertDifferences ?? 0) }
  ]

  return <div className="object-diff-document agent-job-diff-document" data-agent-job-diff={documentId}>
    <div className="object-diff-toolbar" role="toolbar" aria-label="Job diff actions">
      <div className="object-diff-toolbar-status">
        {busy && <StatusPill size="small" tone="running" label={view.refreshing ? 'Refreshing…' : 'Loading…'} />}
        {!busy && view.status === 'error' && <StatusPill size="small" tone="critical" label="Failed" />}
        {!busy && diff && (
          diff.identical
            ? <StatusPill size="small" tone="success" label="Identical" />
            : diff.truncated && diff.totalDifferences === 0
              ? <StatusPill
                  size="small"
                  tone="warning"
                  label={(diff.leftStepsTruncated || diff.rightStepsTruncated) && diff.stepCommandsTruncated
                    ? 'Truncated (steps & commands cut)'
                    : diff.stepCommandsTruncated
                      ? 'Truncated (step command was cut)'
                      : `Truncated (first ${agentLimits.stepsPerJob} steps match)`}
                  title={(diff.leftStepsTruncated || diff.rightStepsTruncated) && diff.stepCommandsTruncated
                    ? `One or both jobs exceed ${agentLimits.stepsPerJob} steps and one or more step commands were cut at ${agentLimits.stepCommandChars.toLocaleString('en-US')} characters; differences may exist past the cuts.`
                    : diff.stepCommandsTruncated
                      ? `One or more step commands were cut at ${agentLimits.stepCommandChars.toLocaleString('en-US')} characters; differences may exist past the cut.`
                      : `One or both jobs exceed ${agentLimits.stepsPerJob} steps; differences may exist after step ${agentLimits.stepsPerJob}.`}
                />
              : <StatusPill size="small" tone="warning" label={`${diff.totalDifferences} ${diff.totalDifferences === 1 ? 'difference' : 'differences'}${diff.truncated ? ' (truncated)' : ''}`} />
        )}
      </div>
      <div className="object-diff-toolbar-actions">
        <button type="button" className="object-diff-btn" disabled={busy} onClick={() => jobDiff.swapSides(documentId)} title="Swap left and right servers" aria-label="Swap Sides">
          <Icon name="arrow-swap" /><span>Swap Sides</span>
        </button>
        <button type="button" className="object-diff-btn" disabled={busy} onClick={() => void jobDiff.refresh(documentId)} title="Re-describe both jobs from their servers" aria-label="Refresh">
          <Icon name="refresh" /><span>Refresh</span>
        </button>
        <button type="button" className="object-diff-btn" disabled={!hasDiff} onClick={() => void jobDiff.copyDiffSummary(documentId)} title="Copy structured job diff summary to clipboard" aria-label="Copy Diff Summary">
          <Icon name="copy" /><span>Copy Diff Summary</span>
        </button>
        <span className="object-diff-sep" aria-hidden="true" />
        <button
          type="button"
          className="object-diff-btn agent-job-diff-promote-btn"
          disabled={!canPromote}
          onClick={() => jobDiff.promoteLeftToRight(documentId)}
          title={isUpdateExisting
            ? `Open "${view.right.target.jobName}" on ${view.right.target.serverLabel} with changes from ${view.left.target.serverLabel} applied as an editable draft (with destination preflight, STALE guard, and Production confirmation)`
            : `Open a New Job draft on ${view.right.target.serverLabel} prefilled from ${view.left.target.jobName} with destination preflight checks`}
          aria-label={isUpdateExisting ? 'Update Job on Right Server' : 'Copy Job to Right Server'}
        >
          <Icon name="export" /><span>{isUpdateExisting ? 'Update Right Job…' : 'Copy Job to Right Server…'}</span>
        </button>
      </div>
    </div>

    <div className="object-diff-headers">
      <SideHeader side={view.left} roleLabel="Left" />
      <SideHeader side={view.right} roleLabel="Right" />
    </div>

    <div className="agent-job-diff-subbar">
      <div
        className="agent-job-diff-tabs"
        role="tablist"
        aria-label="Job diff sections"
        onKeyDown={event => {
          if (!hasDiff || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
          const idx = sections.findIndex(sec => sec.id === view.section)
          if (idx < 0) return
          const next = event.key === 'ArrowRight' ? (idx + 1) % sections.length
            : event.key === 'ArrowLeft' ? (idx - 1 + sections.length) % sections.length
            : event.key === 'Home' ? 0
            : event.key === 'End' ? sections.length - 1
            : undefined
          if (next === undefined) return
          event.preventDefault()
          event.stopPropagation()
          jobDiff.setSection(documentId, sections[next]!.id)
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
        }}
      >
        {sections.map(sec => (
          <button
            key={sec.id}
            type="button"
            role="tab"
            className="agent-job-diff-tab"
            aria-selected={view.section === sec.id}
            tabIndex={view.section === sec.id ? 0 : -1}
            disabled={!hasDiff}
            onClick={() => jobDiff.setSection(documentId, sec.id)}
          >
            <span>{sec.label}</span>
            {hasDiff && sec.diffs > 0 && <span className="agent-job-diff-badge">{sec.diffs}</span>}
          </button>
        ))}
      </div>
      <div className="agent-job-diff-subtools">
        <button
          type="button"
          className={view.differencesOnly ? 'object-diff-btn object-diff-btn-active' : 'object-diff-btn'}
          aria-pressed={view.differencesOnly}
          disabled={!hasDiff}
          onClick={() => jobDiff.toggleDifferencesOnly(documentId)}
          title="Show only fields and items that differ between the two servers"
        >
          <Icon name="filter" /><span>Differences only</span>
        </button>
        {view.section === 'steps' && <>
          <button
            type="button"
            className={view.ignoreWhitespace ? 'object-diff-btn object-diff-btn-active' : 'object-diff-btn'}
            aria-pressed={view.ignoreWhitespace}
            disabled={!hasDiff}
            onClick={() => jobDiff.toggleIgnoreWhitespace(documentId)}
            title="Ignore leading and trailing whitespace differences in step commands"
          >
            <Icon name="whitespace" /><span>Ignore Whitespace</span>
          </button>
          <button
            type="button"
            className="object-diff-btn"
            aria-pressed={!view.sideBySide}
            disabled={!hasDiff}
            onClick={() => jobDiff.toggleSideBySide(documentId)}
            title={view.sideBySide ? 'Switch command diff to inline view' : 'Switch command diff to side-by-side view'}
          >
            <Icon name={view.sideBySide ? 'list-flat' : 'split-horizontal'} />
            <span>{view.sideBySide ? 'Inline' : 'Side-by-Side'}</span>
          </button>
        </>}
      </div>
    </div>

    <div className="object-diff-body">
      {view.status === 'loading' && <div className="object-diff-empty">
        <EmptyState icon="loading" title="Describing jobs…" detail="Reading job properties, steps, schedules, and notifications from both servers." />
      </div>}

      {view.status === 'error' && <div className="object-diff-empty">
        <InlineError message={view.error ?? 'Could not describe one or both jobs.'} actions={[{ label: 'Retry', run: () => void jobDiff.refresh(documentId) }]} />
      </div>}

      {hasDiff && view.section === 'general' && <div className="agent-job-diff-scroll">
        <FieldDiffTable rows={diff.general} leftTitle={leftCol} rightTitle={rightCol} differencesOnly={view.differencesOnly} ariaLabel="General job property differences" />
      </div>}

      {hasDiff && view.section === 'steps' && <StepsDiffView view={view} onSelectStep={key => jobDiff.selectStep(documentId, key)} />}

      {hasDiff && view.section === 'schedules' && <div className="agent-job-diff-scroll">
        {(() => {
          const items = view.differencesOnly ? diff.schedules.filter(item => item.status !== 'same') : diff.schedules
          if (items.length === 0) {
            return <p className="field-note agent-job-diff-same">{diff.schedules.length === 0 ? 'Neither job has any schedules.' : 'All schedules match between both servers.'}</p>
          }
          return <div className="agent-job-diff-cards">
            {items.map(item => {
              const pill = statusPillOf(item.status)
              return <section key={item.key} className="agent-job-diff-card" aria-label={`Schedule ${item.name}`}>
                <div className="agent-job-diff-card-head">
                  <strong>{item.name}</strong>
                  <StatusPill size="small" tone={pill.tone} label={pill.label} />
                </div>
                <FieldDiffTable rows={item.rows} leftTitle={leftCol} rightTitle={rightCol} differencesOnly={view.differencesOnly} ariaLabel={`Schedule ${item.name} differences`} />
              </section>
            })}
          </div>
        })()}
      </div>}

      {hasDiff && view.section === 'notifications' && <div className="agent-job-diff-scroll">
        <div className="agent-eyebrow">Operator Notifications &amp; Cleanup</div>
        <FieldDiffTable rows={diff.notifications} leftTitle={leftCol} rightTitle={rightCol} differencesOnly={view.differencesOnly} ariaLabel="Notification differences" />
        <div className="agent-eyebrow agent-job-diff-section-eyebrow">Alerts</div>
        {(() => {
          const items = view.differencesOnly ? diff.alerts.filter(item => item.status !== 'same') : diff.alerts
          if (items.length === 0) {
            return <p className="field-note agent-job-diff-same">{diff.alerts.length === 0 ? 'Neither job has attached alerts (or alerts are unsupported on both platforms).' : 'All alerts match between both servers.'}</p>
          }
          return <table className="agent-table agent-job-diff-table" aria-label="Alert differences">
            <thead>
              <tr>
                <th scope="col">Alert</th>
                <th scope="col">{leftCol}</th>
                <th scope="col">{rightCol}</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map(item => {
                const pill = statusPillOf(item.status)
                return <tr key={item.key} data-changed={item.status !== 'same' ? '' : undefined}>
                  <th scope="row">{item.name}</th>
                  <td>{item.leftSummary}</td>
                  <td>{item.rightSummary}</td>
                  <td><StatusPill size="small" tone={pill.tone} label={pill.label} /></td>
                </tr>
              })}
            </tbody>
          </table>
        })()}
      </div>}
    </div>
  </div>
}
