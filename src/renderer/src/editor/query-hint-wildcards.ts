import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import { showsHint, type HintView } from '../../../shared/query-hints/visibility'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { QuickInputService } from '../quickinput/QuickInputService'
import type { QueryHintAction } from './query-hint-actions'
import type { QueryHintLabel } from './query-hint-layout'
import { mappedConversions, stitchWildcardMappings, wildcardDetails } from './query-hint-wildcard-mappings'
import type { QueryHintStar, SqlQuickFixService } from './sql-quick-fixes'
import type { HintCacheBudget } from '../languages/HintCacheBudget'

interface Context {
  budget: HintCacheBudget
  editor: editor.IStandaloneCodeEditor
  model: editor.ITextModel
  facts: QueryHintsResult
  resolver: Pick<SqlQuickFixService, 'resolveQueryHintStars'>
  quickInput: QuickInputService
  current(): boolean
  beforeRefresh?(): void
  repaint(): void
}

type Family = 'starCount' | 'starAction' | 'starPreview'
type Span = { start: number, end: number }
const ordinalName = (count: number) => count === 1 ? '1 column' : count + ' columns'
const readable = (text: string, limit: number) => {
  const value = text.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, ' ')
  return value.length <= limit ? value : value.slice(0, /[\uD800-\uDBFF]/.test(value[limit - 2]) ? limit - 2 : limit - 1) + '…'
}

/** One hot-only expansion per visible set. Never retain a result past a binding, settings or graph change. */
export class WildcardHints {
  private stitched?: QueryHintsResult
  private pending = false
  get resolving() { return this.pending }
  get graph() { return this.stitched ?? this.context.facts }
  current(graph: QueryHintsResult, owner: QueryHintsResult | undefined) {
    return owner === this.context.facts && graph === this.graph
  }

  private sites: readonly (Omit<QueryHintStar, 'invoke'> & { writable: boolean; offered: boolean })[] = []
  private visible?: string
  private generation = 0
  private picker?: number
  private readonly statements = new Map<number, { id: number, span: Span }>()
  constructor(private readonly context: Context) {
    for (const item of context.facts.items) if (item.kind === 'scope') {
      const root = item.parent === undefined ? item : this.statements.get(item.parent)
      if (root) this.statements.set(item.id, root)
    }
  }

  dispose() {
    this.generation++
    this.context.budget.release(this)
    this.stitched = undefined
    this.pending = false
    this.sites = []
    this.closePicker()
  }

  closePicker() {
    const { quickInput } = this.context
    if (this.picker !== undefined && this.picker === quickInput.getSnapshot().session) quickInput.hide('blur')
    this.picker = undefined
  }

  /** Only a change of visible sites or mapping limit invalidates the current actions. */
  refresh(mappingLimit?: number): boolean {
    const { model, editor, facts, resolver, current, repaint } = this.context
    const ranges = editor.getVisibleRanges()
    const visible = new Set<number>()
    let range = 0
    const stars = facts.items.filter(node => node.kind === 'star').sort((a, b) => a.span.end - b.span.end)
    for (const node of stars) {
      if (node.source === undefined && !node.sources) continue
      const line = model.getPositionAt(node.span.end).lineNumber
      while (ranges[range]?.endLineNumber < line) range++
      if (!ranges[range]) break
      if (line >= ranges[range].startLineNumber) visible.add(node.id)
    }
    const key = [mappingLimit, ...visible].join(',')
    if (key === this.visible) { this.context.budget.touch(this); return false }
    if (this.visible !== undefined) this.context.beforeRefresh?.()
    this.visible = key
    const generation = ++this.generation
    this.context.budget.release(this)
    this.sites = []
    this.stitched = undefined
    this.pending = !!visible.size
    this.closePicker()
    if (!visible.size) return true
    const valid = () => generation === this.generation && current()
    void resolver.resolveQueryHintStars(model, facts, editor, valid, site => visible.has(site.id)).then(sites => {
      if (!valid()) return
      if (!sites.length) return
      const graph = mappingLimit === undefined ? facts : stitchWildcardMappings(facts, sites, mappingLimit, () => model.getValue())
      // Source paths and spans are inputs to stitching only. Keep just the preview
      // fields and the replacement SQL for checking a fresh ticket on click.
      const retained = sites.map(({ star, columns, qualified, invoke }) => ({
        star, qualified, writable: !!invoke, offered: false, columns: columns.map(({ name, type, sql }) => ({ name, type, sql }))
      }))
      // The scheduler already owns the input nodes. Charge the new outputs, their provenance
      // and the extra routes with the expansion, so none outlive a workbench cache eviction.
      const original = new Set(facts.items)
      const additions = graph === facts ? undefined : {
        items: graph.items.filter(item => !original.has(item)).map(item =>
          item.kind === 'output' ? { ...item, wildcard: wildcardDetails(item), conversions: mappedConversions(item) } : item),
        edges: graph.edges.slice(facts.edges.length)
      }
      if (!this.context.budget.retain(this, { retained, additions }, () => {
        this.sites = []
        this.stitched = undefined
        this.closePicker()
        repaint()
      })) return
      // The new entry may itself have retired the source graph.
      if (!valid()) { this.context.budget.release(this); return }
      this.sites = retained
      this.stitched = graph
    }).catch(() => { /* No passive retry or fallback to the foreground lookup path. */ }).finally(() => {
      if (valid()) { this.pending = false; repaint() }
    })
    return true
  }

  hasExpansion(span: Span) {
    // A resolved preview can lack an edit, or its local statement may be outside the action scope.
    return this.sites.some(site => site.offered && site.star.span.start === span.start && site.star.span.end === span.end)
  }

  labels(settings: SettingsValues, view: HintView, caret: number, selections: readonly Span[], actions: QueryHintAction[]) {
    const result: QueryHintLabel[] = []
    const { model, current } = this.context
    const hasSelection = selections.some(s => s.start < s.end)
    const scopes = Array.from(this.statements.values())
    const active = scopes.find(({ span }) => span.start <= caret && caret < span.end) ?? scopes.find(({ span }) => caret === span.end)
    for (const site of this.sites) {
      const { star, columns, qualified } = site
      if (!columns.length) continue
      const { start, end } = star.span
      const scope = this.statements.get(star.scope)
      if (!scope) continue
      const statement = scope === active
      const selected = hasSelection && selections.some(s => s.start < s.end && s.start < end && s.end > start)
      const visible = (id: Family) => settings[`textEditor.queryHints.${id}.${qualified ? 'qualified' : 'bare'}`] &&
        showsHint(settings, id, view, { smart: true, current: statement, selected, hasSelection })
      const at = model.getPositionAt(end)
      const duplicates = new Set(columns.map(col => view.provider === 'bigquery' ? col.name.toLowerCase() : col.name)).size !== columns.length
      const count = ordinalName(columns.length)
      const add = (id: Family, label: string, evidence: string, run?: QueryHintAction) => {
        const action = run ? actions.push(() => { if (current() && this.sites.includes(site)) return run() }) - 1 : undefined
        result.push({ kind: id, line: at.lineNumber, column: at.column, label, evidence, action, statement: !!run,
          icon: action !== undefined && settings['textEditor.queryHints.appearance.icons'] ? id === 'starPreview' ? 'eye' : 'replace' : undefined,
          ...(id === 'starCount' && { projection: star.scope, statementScope: scope.id }),
          priority: settings[`textEditor.queryHints.${id}.priority`] })
      }
      if (visible('starCount')) {
        const note = duplicates && settings['textEditor.queryHints.starCount.duplicates'] ? ' · duplicate names' : ''
        const prefix = settings['textEditor.queryHints.starCount.detail'] === 'detailed' ? 'Wildcard · ' : ''
        add('starCount', prefix + count + note, 'Complete projection from Expand *')
      }
      if (visible('starPreview')) {
        const preview = columns.slice(0, settings['textEditor.queryHints.starPreview.maxColumns'])
        const note = duplicates && settings['textEditor.queryHints.starPreview.duplicates'] ? ' · duplicate names' : ''
        const extra = columns.length - preview.length
        const title = 'Preview columns' + (extra ? ` · first ${preview.length} of ${columns.length}` : '') + note
        const label = settings['textEditor.queryHints.starPreview.detail'] === 'detailed'
          ? columns.length === 1 ? 'Preview 1 Column' : `Preview ${columns.length} Columns`
          : 'Preview Columns'
        const detail = (col: typeof columns[number]) => col.type && settings['textEditor.queryHints.starPreview.typeDetail'] ? ' · ' + col.type : ''
        const evidence = settings['textEditor.queryHints.starPreview.hover']
          ? readable(preview.map(col => col.name + detail(col)).join(', ') + (extra ? ', …' : '') + note, 200) : title
        add('starPreview', label, evidence, () => {
          const { quickInput } = this.context
          quickInput.show({
            purpose: 'queryHints', ariaLabel: title, title, placeholder: 'Filter columns', noun: 'columns', sort: 'none',
            items: preview.map((col, index) => ({
              id: String(index), label: readable(col.name, 500), description: readable(`Column ${index + 1}` + detail(col), 230)
            })),
            onDidHide: () => { this.picker = undefined },
            onDidAccept: () => { if (current()) this.context.editor.focus() }
          })
          this.picker = quickInput.getSnapshot().session
        })
      }
      site.offered = site.writable && visible('starAction')
      if (site.offered) {
        const detail = settings['textEditor.queryHints.starAction.detail'] === 'detailed'
        add('starAction', detail ? 'Expand * · ' + count : 'Expand *', 'Replace this wildcard using the Expand * Quick Fix', async () => {
          // Authorize at invocation. The displayed count may outlive the Quick Fix ticket.
          const { editor, facts, resolver } = this.context
          const valid = () => current() && this.sites.includes(site)
          const [fresh] = await resolver.resolveQueryHintStars(model, facts, editor, valid, candidate => candidate === star)
          if (valid() && fresh?.star === star && fresh.columns.length === columns.length &&
            columns.every((col, i) => col.sql === fresh.columns[i].sql)) await fresh.invoke?.()
        })
      }
    }
    return result
  }
}
