import { useEffect, useReducer, useRef, type RefObject } from 'react'
import { QueryCostPrompt, useTabCostPrompt } from './BigQueryCostPrompt'
import { useServiceSelector, useWorkbench } from './core/WorkbenchContext'
import { mainDocument } from './core/windows'
import { focusQueryPrompt, promptLayerOf } from './query-prompt-focus'
import { QueryRunModePrompt, useTabRunModePrompt } from './dialogs/MultiExecuteDialog'
import { QuerySafetyPrompt, useTabSafetyPrompt } from './safety/SafetyGuardDialog'

/** Where a query's prompt queue keeps what the prompt's notice needs (`TabPromptQueue`, `CostPromptService`). */
interface PromptMemory {
  requestFocus(id: number): void
  noteSeen(id: number): void
  wasSeen(id: number): boolean
}

interface QueryPrompt {
  /** The label of the tab's mark. */
  readonly waiting: string
  /** What the hidden-prompt notice says it waits for. */
  readonly notice: string
  /** Unique across this query's prompts of every kind. */
  readonly key: string
  readonly id: number
  readonly memory: PromptMemory | undefined
}

/** The prompt this query waits at, if any. */
function useQueryPrompt(tabId: string): QueryPrompt | undefined {
  const { safetyPrompts, multiExecutePrompts, costPrompts } = useWorkbench()
  const safety = useTabSafetyPrompt(tabId)
  const runMode = useTabRunModePrompt(tabId)
  const cost = useTabCostPrompt(tabId)
  return safety ? { waiting: 'Waiting for safety confirmation', notice: 'is waiting for safety confirmation', key: `safety:${safety.id}`, id: safety.id, memory: safetyPrompts }
    : runMode ? { waiting: 'Waiting for Run Mode choice', notice: 'is waiting for its Run Mode choice', key: `runMode:${runMode.id}`, id: runMode.id, memory: multiExecutePrompts }
      : cost ? { waiting: 'Waiting for cost confirmation', notice: 'is waiting for cost confirmation', key: `cost:${cost.id}`, id: cost.id, memory: costPrompts }
        : undefined
}

/**
 * What this query's run is waiting for, if it waits at one of its own prompts (docs/popout-windows.md, Query output
 * travels with its tab): the label of the tab's mark, and while it is set the query's editor and output wait, inert,
 * behind the prompt. A run asks for safety confirmation first, then its Run Mode or its cost.
 */
export function useQueryPromptWaiting(tabId: string): string | undefined {
  return useQueryPrompt(tabId)?.waiting
}

const noWorkspace = { subscribe: () => () => {}, getSnapshot: () => undefined }

/**
 * A query's prompt is drawn only while its query shows. One that opens while the query is hidden (the user moved to
 * another tab, or to SSIS Studio, before the run asked) says so once in a toast, whose Show query brings the query
 * forward with focus on the prompt; the toast goes when the prompt shows or ends. A prompt the user has seen raises none.
 */
export function useHiddenQueryPromptNotice(tabId: string, name: string, visible: boolean, host: RefObject<HTMLElement | null>): void {
  const { notifications, documents, editorGroups, workspace, live } = useWorkbench()
  const prompt = useQueryPrompt(tabId)
  const sqlShown = useServiceSelector(workspace ?? noWorkspace, snapshot => !snapshot || snapshot.active === 'sql')
  const toastKey = `query-prompt-hidden:${tabId}`
  // The prompt the toast is about. Whether a prompt was seen is kept in its queue, so a query drawn again (moved to
  // another window) knows.
  const notified = useRef<string | undefined>(undefined)
  // A minimized window hides its prompt too. The main window says so through its page (LiveService's), which also knows
  // when main is minimized with query windows open (its document then stays visible); a query window through its
  // document. Watched only while the query waits, so other queries never draw again on a minimize.
  const [, windowShownOrHidden] = useReducer((count: number) => count + 1, 0)
  const waits = !!prompt
  useEffect(() => {
    const doc = host.current?.ownerDocument
    if (!doc || !waits) return
    if (doc === mainDocument()) return live?.page.subscribe(windowShownOrHidden)
    doc.addEventListener('visibilitychange', windowShownOrHidden)
    return () => doc.removeEventListener('visibilitychange', windowShownOrHidden)
  }, [host, waits, live])
  useEffect(() => {
    // The main window's SQL Workbench hides behind SSIS Studio; any window hides when minimized.
    const doc = host.current?.ownerDocument
    const inMain = !doc || doc === mainDocument()
    const windowHidden = inMain ? !!live?.page.hidden() : doc.visibilityState === 'hidden'
    const shown = visible && (!inMain || sqlShown) && !windowHidden
    const key = prompt?.key
    if (prompt && shown) prompt.memory?.noteSeen(prompt.id)
    if (notified.current && (notified.current !== key || shown)) {
      notified.current = undefined
      notifications.dismissByKey(toastKey, { silent: true })
    }
    if (!key || !prompt || shown || prompt.memory?.wasSeen(prompt.id) || notified.current === key) return
    notified.current = key
    notifications.notify({
      key: toastKey,
      severity: 'info',
      message: `${name} ${prompt.notice}.`,
      actions: [{
        label: 'Show query',
        run: () => {
          // A prompt not drawn yet takes focus when it is (useQueryPromptFocus); one drawn already is focused below, or when
          // the SQL Workbench comes back (App), so it is never left a request to act on later.
          if (!promptLayerOf(host.current)) prompt.memory?.requestFocus(prompt.id)
          // Behind SSIS Studio the prompt is drawn but inert until the switch is: App focuses it then.
          if (inMain && workspace && workspace.active !== 'sql') workspace.switchTo('sql', { focus: () => focusQueryPrompt(host.current) })
          // A minimized main window: its page's own focus cannot restore it.
          if (inMain && live?.page.hidden()) void window.varia?.raiseMainWindow?.().catch(() => {})
          documents.activate(tabId)
          editorGroups?.revealDocument(tabId)
          // Lands on the prompt (SqlEditorHost.focusText), bringing its window forward.
          documents.focusActive()
        }
      }]
    })
  })
  useEffect(() => () => {
    if (notified.current) notifications.dismissByKey(toastKey, { silent: true })
  }, [notifications, toastKey])
}

/** A query's own prompts, drawn over its editor and output in its `.query-split-host` (`host`). */
export function QueryPrompts({ tabId, name, host }: { readonly tabId: string; readonly name: string; readonly host: RefObject<HTMLElement | null> }) {
  return <>
    <QuerySafetyPrompt tabId={tabId} name={name} host={host} />
    <QueryRunModePrompt tabId={tabId} name={name} host={host} />
    <QueryCostPrompt tabId={tabId} name={name} host={host} />
  </>
}
