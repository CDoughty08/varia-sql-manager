// Which columns the cards of a Data Flow show, worked out as the backend's DataFlowLineageEngine does, so that a card has its
// final height at the edit and not only once a save answers.
// tests/fixtures/ssis/column-flow.json holds the two together: change both.
import type { SsisDataFlowColumnDetailDto, SsisDataFlowColumnDto, SsisDataFlowComponentDto, SsisDataFlowPathDto } from '../../../../shared/ssis-studio/dataflow'

function lineageIdOf(col: SsisDataFlowColumnDetailDto, ownerRef: string): string {
  return (col.lineageId || col.refId || col.id || `${ownerRef}.Columns[${col.name}]`).trim()
}

function formatInitialDataType(
  dataType?: string,
  length?: number,
  precision?: number,
  scale?: number
): string {
  const dt = dataType?.trim()
  if (!dt) return 'unknown'
  const lower = dt.toLowerCase()
  if (length !== undefined && length > 0 && (lower === 'wstr' || lower === 'str' || lower === 'bytes')) {
    return `${dt}(${length})`
  }
  if (precision !== undefined && precision > 0 && (lower === 'numeric' || lower === 'decimal')) {
    return scale !== undefined && scale >= 0 ? `${dt}(${precision},${scale})` : `${dt}(${precision})`
  }
  if (scale !== undefined && scale > 0 && lower === 'dbtimestamp2') {
    return `${dt}(${scale})`
  }
  return dt
}

/**
 * The columns a card shows, listed as the backend's DataFlowLineageEngine lists them, so that a save does not change its height:
 * those of its data outputs, of its error outputs and then of its inputs. `known` has what is known of a column by its lineage id.
 */
export function columnsOnCard(
  comp: Pick<SsisDataFlowComponentDto, 'id' | 'name' | 'inputDetails' | 'outputDetails'>,
  known: ReadonlyMap<string, SsisDataFlowColumnDto> = new Map()
): readonly SsisDataFlowColumnDto[] {
  const columns = new Map<string, SsisDataFlowColumnDto>()
  const add = (col: SsisDataFlowColumnDetailDto, ownerRef: string, origin: 'output' | 'errorOutput' | 'input') => {
    const lineageId = lineageIdOf(col, ownerRef)
    const key = lineageId.toLowerCase()
    if (columns.has(key)) return
    const from = known.get(key)
    const type = col.dataType ? col : from ?? col
    const name = col.name || col.cachedName || from?.name || lineageId
    const originalName = origin === 'input' ? from?.originalName ?? from?.name : undefined
    const isRenamed = originalName !== undefined && originalName.toLowerCase() !== name.toLowerCase()
    const property = (wanted: string) => col.properties?.find(item => item.name.toLowerCase() === wanted)?.value?.trim()
    const expression = property('friendlyexpression') || property('expression') || from?.expression
    const cachedName = col.cachedName ?? from?.cachedName
    // Until the save says so, the lineage id tells where a column that nothing is known of comes from.
    const source = origin === 'input' ? from?.originComponentId ?? /^(.+)\.Outputs\[/i.exec(lineageId)?.[1] : undefined
    columns.set(key, {
      lineageId,
      name,
      ...(cachedName ? { cachedName } : {}),
      ...(type.dataType ? { dataType: type.dataType } : {}),
      ...(type.length !== undefined ? { length: type.length } : {}),
      ...(type.precision !== undefined ? { precision: type.precision } : {}),
      ...(type.scale !== undefined ? { scale: type.scale } : {}),
      ...(type.codePage !== undefined ? { codePage: type.codePage } : {}),
      formattedType: formatInitialDataType(type.dataType, type.length, type.precision, type.scale),
      componentId: comp.id,
      componentName: comp.name,
      originComponentId: source ?? comp.id,
      originComponentName: source === undefined ? comp.name : from?.originComponentName ?? source.slice(source.lastIndexOf('\\') + 1),
      ...(expression ? { expression } : {}),
      ...(origin === 'input' && col.usageType ? { usageType: col.usageType } : {}),
      isErrorColumn: origin === 'errorOutput' || (origin === 'input' && (from?.isErrorColumn ?? false)),
      isRenamed,
      ...(isRenamed ? { originalName } : {}),
      hasBrokenLineage: from?.componentId === comp.id && from.hasBrokenLineage
    })
  }
  for (const isErrorOut of [false, true]) {
    for (const out of comp.outputDetails ?? []) {
      if (out.isErrorOut === isErrorOut) for (const col of out.outputColumns) add(col, out.refId || out.id, isErrorOut ? 'errorOutput' : 'output')
    }
  }
  for (const input of comp.inputDetails ?? []) for (const col of input.inputColumns) add(col, input.refId || input.id, 'input')
  return [...columns.values()]
}

/** Columns by their lineage id in lower case, in the order in which they arrive. */
type Columns = ReadonlyMap<string, SsisDataFlowColumnDto>

/** A column under the name and type that a component gives it in place. */
function changedInPlace(col: SsisDataFlowColumnDto, change: SsisDataFlowColumnDetailDto): SsisDataFlowColumnDto {
  const { originalName: earlier, dataType, length, precision, scale, codePage, ...rest } = col
  const originalName = earlier ?? col.name
  const isRenamed = originalName.toLowerCase() !== change.name.toLowerCase()
  const type = change.dataType ? change : { dataType, length, precision, scale, codePage }
  return {
    ...rest,
    name: change.name,
    cachedName: col.name,
    ...(type.dataType ? { dataType: type.dataType } : {}),
    ...(type.length !== undefined ? { length: type.length } : {}),
    ...(type.precision !== undefined ? { precision: type.precision } : {}),
    ...(type.scale !== undefined ? { scale: type.scale } : {}),
    ...(type.codePage !== undefined ? { codePage: type.codePage } : {}),
    formattedType: formatInitialDataType(type.dataType, type.length, type.precision, type.scale),
    isRenamed,
    ...(isRenamed ? { originalName } : {})
  }
}

interface ArrivingColumns {
  /** What each component that declares no columns shows instead: the columns that arrive over its paths. */
  readonly shown: ReadonlyMap<string, readonly SsisDataFlowColumnDto[]>
  /** The lineage ids of the columns that leave by the output a path starts at. */
  readonly carried: (path: SsisDataFlowPathDto) => readonly string[] | undefined
}

function arrivingColumns(components: readonly SsisDataFlowComponentDto[], paths: readonly SsisDataFlowPathDto[]): ArrivingColumns {
  const inputsOf = (comp: SsisDataFlowComponentDto) => comp.inputDetails ?? comp.inputs
  const outputsOf = (comp: SsisDataFlowComponentDto) => comp.outputDetails ?? comp.outputs
  type Endpoint = { readonly comp: SsisDataFlowComponentDto; readonly id: string }
  const inputs = new Map<string, Endpoint>(), outputs = new Map<string, Endpoint>()
  for (const comp of components) {
    for (const [ends, list] of [[inputs, inputsOf(comp)], [outputs, outputsOf(comp)]] as const) {
      for (const { id, refId } of list) for (const key of [id, refId]) if (key && !ends.has(key.toLowerCase())) ends.set(key.toLowerCase(), { comp, id })
    }
  }

  /** The input whose rows an output passes on. A package can give it as a number, and only the paths say which input has that number. */
  const inputByNumber = new Map(paths.map(path => [path.endId.toLowerCase(), path.targetInputId.toLowerCase()]))
  const passedThrough = (comp: SsisDataFlowComponentDto, output: { readonly synchronousInputId?: string }) => {
    const id = output.synchronousInputId?.trim().toLowerCase()
    if (!id || id === '0') return undefined
    const input = inputs.get(id) ?? inputs.get(inputByNumber.get(id) ?? '')
    if (input) return input.comp === comp ? input : undefined
    const [only, ...others] = inputsOf(comp)
    return only && others.length === 0 ? { comp, id: only.id } : undefined
  }

  const startOf = (path: SsisDataFlowPathDto) => outputs.get(path.sourceOutputId.toLowerCase()) ?? outputs.get(path.startId.toLowerCase())
  const incoming = new Map<string, string[]>(), targets = new Map<string, SsisDataFlowComponentDto[]>()
  for (const path of paths) {
    const from = startOf(path), to = inputs.get(path.targetInputId.toLowerCase()) ?? inputs.get(path.endId.toLowerCase())
    if (!from || !to) continue
    incoming.set(to.id, [...incoming.get(to.id) ?? [], from.id])
    targets.set(from.comp.id, [...targets.get(from.comp.id) ?? [], to.comp])
  }

  // A component comes after all it gets columns from. Where they go round in a circle, a second pass brings the rest.
  const order: SsisDataFlowComponentDto[] = [], state = new Map<string, 'open' | 'done'>()
  let circular = false
  const visit = (comp: SsisDataFlowComponentDto) => {
    state.set(comp.id, 'open')
    for (const next of targets.get(comp.id) ?? []) {
      if (state.get(next.id) === 'open') circular = true
      else if (!state.has(next.id)) visit(next)
    }
    state.set(comp.id, 'done')
    order.push(comp)
  }
  for (const comp of components) if (!state.has(comp.id)) visit(comp)
  order.reverse()

  const leaving = new Map<string, Columns>(), shown = new Map<string, readonly SsisDataFlowColumnDto[]>()
  for (let pass = circular ? 2 : 1; pass > 0; pass--) {
    for (const comp of order) {
      const arriving = new Map<string, Columns>()
      for (const input of inputsOf(comp)) {
        const columns = new Map<string, SsisDataFlowColumnDto>()
        for (const output of incoming.get(input.id) ?? []) for (const [key, col] of leaving.get(output) ?? []) if (!columns.has(key)) columns.set(key, col)
        arriving.set(input.id, columns)
      }
      const declared = new Map(columnsOnCard(comp, new Map(comp.columns.map(col => [col.lineageId.toLowerCase(), col]))).map(col => [col.lineageId.toLowerCase(), col]))
      for (const output of outputsOf(comp)) {
        const columns = new Map<string, SsisDataFlowColumnDto>()
        const through = passedThrough(comp, output)
        if (through) {
          const changes = new Map<string, SsisDataFlowColumnDetailDto>()
          for (const col of comp.inputDetails?.find(input => input.id === through.id)?.inputColumns ?? []) {
            const key = col.lineageId?.trim().toLowerCase()
            if (key && col.name && !changes.has(key)) changes.set(key, col)
          }
          for (const [key, col] of arriving.get(through.id) ?? []) columns.set(key, changes.has(key) ? changedInPlace(col, changes.get(key)!) : col)
        }
        if ('outputColumns' in output) {
          for (const col of output.outputColumns) {
            const key = lineageIdOf(col, output.refId || output.id).toLowerCase()
            columns.set(key, declared.get(key)!)
          }
        } else {
          for (const col of comp.columns) if (col.originComponentId === comp.id && col.isErrorColumn === output.isErrorOut) columns.set(col.lineageId.toLowerCase(), col)
        }
        leaving.set(output.id, columns)
      }
      if (!comp.inputDetails || !comp.outputDetails || declared.size > 0) continue
      const all = new Map<string, SsisDataFlowColumnDto>()
      for (const columns of arriving.values()) for (const [key, col] of columns) if (!all.has(key)) all.set(key, col)
      shown.set(comp.id, [...all.values()].map(({ usageType: _usage, ...col }) => ({ ...col, componentId: comp.id, componentName: comp.name, hasBrokenLineage: false })))
    }
  }
  return {
    shown,
    carried: path => {
      const columns = leaving.get(startOf(path)?.id ?? '')
      return columns && [...columns.values()].map(col => col.lineageId)
    }
  }
}

function sameColumns(a: readonly SsisDataFlowColumnDto[], b: readonly SsisDataFlowColumnDto[]): boolean {
  return a.length === b.length && a.every((col, index) => {
    const other = b[index]!
    return col.lineageId === other.lineageId && col.name === other.name && col.formattedType === other.formattedType
      && col.originComponentName === other.originComponentName && col.isErrorColumn === other.isErrorColumn && col.originalName === other.originalName
  })
}

interface ColumnFlow {
  readonly components: readonly SsisDataFlowComponentDto[]
  readonly paths: readonly SsisDataFlowPathDto[]
}

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, index) => id === b[index])

/**
 * The components and paths after an edit, where the components without columns of their own show what arrives now, and the paths
 * carry it. The edit leaves all others as they are.
 */
export function withArrivingColumns(before: ColumnFlow, after: ColumnFlow): ColumnFlow {
  const was = arrivingColumns(before.components, before.paths), now = arrivingColumns(after.components, after.paths)
  let componentsChanged = false, pathsChanged = false
  const components = after.components.map(comp => {
    const columns = now.shown.get(comp.id), earlier = was.shown.get(comp.id)
    if (!columns || (earlier && sameColumns(earlier, columns)) || sameColumns(comp.columns, columns)) return comp
    componentsChanged = true
    return { ...comp, columns }
  })
  const drawnBefore = new Map(before.paths.map(path => [path.id, path]))
  const paths = after.paths.map(path => {
    const drawn = drawnBefore.get(path.id), carriedLineageIds = now.carried(path), earlier = drawn && was.carried(drawn)
    if (!carriedLineageIds || (earlier && sameIds(earlier, carriedLineageIds)) || sameIds(path.carriedLineageIds, carriedLineageIds)) return path
    pathsChanged = true
    return { ...path, carriedLineageIds }
  })
  return { components: componentsChanged ? components : after.components, paths: pathsChanged ? paths : after.paths }
}
