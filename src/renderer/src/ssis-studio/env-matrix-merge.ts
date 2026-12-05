import {
  ssisEnvMatrixLimits,
  type SsisEnvMatrixCellView,
  type SsisEnvMatrixLoadView,
  type SsisEnvMatrixRowView,
  type SsisEnvMatrixSummaryView,
  type SsisEnvSelectionInput
} from '../../../shared/ssis-studio/env-matrix'

export interface SsisEnvServerColumnSpec {
  readonly key: string
  readonly connectionId: string
  readonly serverLabel: string
  readonly serverEnvironment?: string
  readonly serverColor?: string
  readonly folderName: string
  readonly projectName: string
  readonly environmentName: string
}

export interface SsisEnvLoadGroup {
  readonly groupKey: string
  readonly connectionId: string
  readonly folderName: string
  readonly projectName: string
  readonly selectedEnvironments: readonly SsisEnvSelectionInput[]
}

export interface SsisMultiServerColumnView {
  readonly key: string
  readonly connectionId: string
  readonly serverLabel: string
  readonly serverEnvironment?: string
  readonly serverColor?: string
  readonly folderName: string
  readonly projectName: string
  readonly environmentName: string
  readonly catalogDatabase: string
  readonly isReferenced: boolean
  readonly referenceType?: string | null
  readonly existsInCatalog: boolean
  readonly variableCount: number
  readonly projectDeployed: boolean
  readonly windowsAuthBlocked: boolean
  readonly windowsAuthMessage?: string | null
  readonly catalogError?: string | null
}

export interface SsisMultiServerCellView extends SsisEnvMatrixCellView {
  readonly columnKey: string
  readonly connectionId: string
  readonly serverLabel: string
  readonly projectName: string
  readonly catalogDatabase: string
  readonly projectDeployed: boolean
  readonly windowsAuthBlocked: boolean
  readonly windowsAuthMessage?: string | null
  readonly unavailableReason?: string | null
}

export interface SsisMultiServerRowView extends Omit<SsisEnvMatrixRowView, 'cells'> {
  readonly cells: readonly SsisMultiServerCellView[]
}

export interface SsisMultiServerMatrixView {
  readonly columns: readonly SsisMultiServerColumnView[]
  readonly rows: readonly SsisMultiServerRowView[]
  readonly summary: SsisEnvMatrixSummaryView
  readonly warnings: readonly string[]
}

export interface SsisProjectEnvPreview {
  readonly columnKey: string
  readonly envLabel: string
  readonly overrides: Readonly<Record<string, string>>
  readonly statuses: Readonly<Record<string, { readonly status: string; readonly detail: string }>>
}

/** Strict unique key for a multi-server environment column: (connectionId, folderName, environmentName). */
export function makeServerColumnKey(connectionId: string, folderName: string, environmentName: string): string {
  return `${connectionId}::${folderName.trim().toLowerCase()}/${environmentName.trim().toLowerCase()}`
}

/** Grouping key for batching `ssisStudio.envMatrix.load` calls per distinct (connectionId, folderName, projectName). */
export function makeLoadGroupKey(connectionId: string, folderName: string, projectName: string): string {
  return `${connectionId}::${folderName.trim().toLowerCase()}::${projectName.trim().toLowerCase()}`
}

/** Groups up to 8 multi-server column specs into minimal per-(connectionId, folderName, projectName) load requests. */
export function groupServerColumnSpecs(specs: readonly SsisEnvServerColumnSpec[]): readonly SsisEnvLoadGroup[] {
  const map = new Map<string, {
    readonly connectionId: string
    readonly folderName: string
    readonly projectName: string
    readonly envs: SsisEnvSelectionInput[]
    readonly seenEnv: Set<string>
  }>()

  for (const spec of specs.slice(0, ssisEnvMatrixLimits.maxSelectedEnvironments)) {
    const groupKey = makeLoadGroupKey(spec.connectionId, spec.folderName, spec.projectName)
    let entry = map.get(groupKey)
    if (!entry) {
      entry = {
        connectionId: spec.connectionId,
        folderName: spec.folderName,
        projectName: spec.projectName,
        envs: [],
        seenEnv: new Set<string>()
      }
      map.set(groupKey, entry)
    }
    const envKey = `${spec.folderName.toLowerCase()}/${spec.environmentName.toLowerCase()}`
    if (!entry.seenEnv.has(envKey)) {
      entry.seenEnv.add(envKey)
      entry.envs.push({ folderName: spec.folderName, environmentName: spec.environmentName })
    }
  }

  return [...map.entries()].map(([groupKey, entry]) => ({
    groupKey,
    connectionId: entry.connectionId,
    folderName: entry.folderName,
    projectName: entry.projectName,
    selectedEnvironments: entry.envs
  }))
}

/**
 * Merges per-server `SsisEnvMatrixLoadView` payloads into a single side-by-side multi-server matrix
 * keyed strictly by `(connectionId, folderName, environmentName)` for columns and `rowId` for parameter rows.
 */
export function mergeMultiServerEnvMatrices(
  specs: readonly SsisEnvServerColumnSpec[],
  resultsByGroupKey: Readonly<Record<string, SsisEnvMatrixLoadView>>
): SsisMultiServerMatrixView {
  const capped = specs.slice(0, ssisEnvMatrixLimits.maxSelectedEnvironments)
  const columns: SsisMultiServerColumnView[] = []
  const warningSet = new Set<string>()
  const rowOrder: string[] = []
  const rowMetaById = new Map<string, Omit<SsisEnvMatrixRowView, 'cells'>>()
  const cellByRowAndCol = new Map<string, Map<string, SsisMultiServerCellView>>()

  for (const spec of capped) {
    const groupKey = makeLoadGroupKey(spec.connectionId, spec.folderName, spec.projectName)
    const view = resultsByGroupKey[groupKey]

    if (view) {
      for (const w of view.warnings) {
        warningSet.add(`${spec.serverLabel}: ${w}`)
      }
    }

    const matchedCol = view?.catalogAvailable
      ? view.columns.find(
          c => c.folderName.toLowerCase() === spec.folderName.toLowerCase()
            && c.environmentName.toLowerCase() === spec.environmentName.toLowerCase()
        )
      : undefined

    const colView: SsisMultiServerColumnView = {
      key: spec.key,
      connectionId: spec.connectionId,
      serverLabel: spec.serverLabel,
      serverEnvironment: spec.serverEnvironment,
      serverColor: spec.serverColor,
      folderName: spec.folderName,
      projectName: view?.projectName || spec.projectName,
      environmentName: spec.environmentName,
      catalogDatabase: view?.catalogDatabase || 'SSISDB',
      isReferenced: matchedCol?.isReferenced ?? false,
      referenceType: matchedCol?.referenceType ?? null,
      existsInCatalog: matchedCol?.existsInCatalog ?? false,
      variableCount: matchedCol?.variableCount ?? 0,
      projectDeployed: view?.projectDeployed ?? false,
      windowsAuthBlocked: view?.windowsAuthBlocked ?? false,
      windowsAuthMessage: view?.windowsAuthMessage ?? null,
      catalogError: view && !view.catalogAvailable ? (view.catalogError || 'SSIS Catalog unavailable.') : null
    }
    columns.push(colView)

    if (!view?.catalogAvailable || !matchedCol) continue

    for (const row of view.rows) {
      if (!rowMetaById.has(row.rowId)) {
        rowOrder.push(row.rowId)
        const { cells: _cells, ...meta } = row
        rowMetaById.set(row.rowId, meta)
      }
      const sourceCell = row.cells.find(c => c.columnId.toLowerCase() === matchedCol.columnId.toLowerCase())
      if (!sourceCell) continue

      let rowCells = cellByRowAndCol.get(row.rowId)
      if (!rowCells) {
        rowCells = new Map()
        cellByRowAndCol.set(row.rowId, rowCells)
      }
      rowCells.set(spec.key, {
        ...sourceCell,
        columnKey: spec.key,
        connectionId: spec.connectionId,
        serverLabel: spec.serverLabel,
        projectName: colView.projectName,
        catalogDatabase: colView.catalogDatabase,
        projectDeployed: colView.projectDeployed,
        windowsAuthBlocked: colView.windowsAuthBlocked,
        windowsAuthMessage: colView.windowsAuthMessage
      })
    }
  }

  // Sort parameter rows before orphan rows, matching comparer ordering.
  rowOrder.sort((aId, bId) => {
    const a = rowMetaById.get(aId)!
    const b = rowMetaById.get(bId)!
    if (a.rowKind !== b.rowKind) return a.rowKind === 'parameter' ? -1 : 1
    if (a.objectType !== b.objectType) return a.objectType - b.objectType
    const objCmp = a.objectName.localeCompare(b.objectName, 'en', { sensitivity: 'base' })
    if (objCmp !== 0) return objCmp
    return a.parameterName.localeCompare(b.parameterName, 'en', { sensitivity: 'base' })
  })

  let totalParameterRows = 0
  let totalOrphanRows = 0
  let matchedCells = 0
  let overrideActiveCells = 0
  let missingRequiredCells = 0
  let typeMismatchCells = 0
  let sensitivityMismatchCells = 0
  let unreferencedLocalParamCells = 0
  let orphanEnvVariableCells = 0

  const rows: SsisMultiServerRowView[] = rowOrder.map(rowId => {
    const meta = rowMetaById.get(rowId)!
    if (meta.rowKind === 'orphanEnvVariable') totalOrphanRows++
    else totalParameterRows++

    const rowCellsMap = cellByRowAndCol.get(rowId)
    const cells: SsisMultiServerCellView[] = columns.map(col => {
      const existing = rowCellsMap?.get(col.key)
      if (existing) {
        switch (existing.status) {
          case 'Matched': matchedCells++; break
          case 'OverrideActive': overrideActiveCells++; break
          case 'MissingRequired': missingRequiredCells++; break
          case 'TypeMismatch': typeMismatchCells++; break
          case 'SensitivityMismatch': sensitivityMismatchCells++; break
          case 'UnreferencedLocalParam': unreferencedLocalParamCells++; break
          case 'OrphanEnvVariable':
            if (existing.hasVariable) orphanEnvVariableCells++
            break
        }
        return existing
      }

      if (meta.rowKind === 'orphanEnvVariable') {
        return {
          columnId: `${col.folderName}/${col.environmentName}`,
          columnKey: col.key,
          connectionId: col.connectionId,
          serverLabel: col.serverLabel,
          projectName: col.projectName,
          catalogDatabase: col.catalogDatabase,
          projectDeployed: col.projectDeployed,
          windowsAuthBlocked: col.windowsAuthBlocked,
          windowsAuthMessage: col.windowsAuthMessage,
          folderName: col.folderName,
          environmentName: col.environmentName,
          status: 'OrphanEnvVariable',
          variableName: null,
          variableDataType: null,
          variableSensitive: null,
          displayValue: null,
          isBoundReference: false,
          hasVariable: false,
          needsBinding: false,
          detail: col.catalogError || `Not present in ${col.serverLabel} (${col.folderName}/${col.environmentName}).`,
          unavailableReason: col.catalogError
        }
      }

      const fallbackStatus = meta.required ? 'MissingRequired' : 'UnreferencedLocalParam'
      if (!col.catalogError) {
        if (fallbackStatus === 'MissingRequired') missingRequiredCells++
        else unreferencedLocalParamCells++
      }
      return {
        columnId: `${col.folderName}/${col.environmentName}`,
        columnKey: col.key,
        connectionId: col.connectionId,
        serverLabel: col.serverLabel,
        projectName: col.projectName,
        catalogDatabase: col.catalogDatabase,
        projectDeployed: col.projectDeployed,
        windowsAuthBlocked: col.windowsAuthBlocked,
        windowsAuthMessage: col.windowsAuthMessage,
        folderName: col.folderName,
        environmentName: col.environmentName,
        status: fallbackStatus,
        variableName: null,
        variableDataType: null,
        variableSensitive: null,
        displayValue: null,
        isBoundReference: false,
        hasVariable: false,
        needsBinding: true,
        detail: col.catalogError || `Not defined in ${col.serverLabel} (${col.folderName}/${col.environmentName}).`,
        unavailableReason: col.catalogError
      }
    })

    return { ...meta, cells }
  })

  return {
    columns,
    rows,
    summary: {
      totalParameterRows,
      totalOrphanRows,
      matchedCells,
      overrideActiveCells,
      missingRequiredCells,
      typeMismatchCells,
      sensitivityMismatchCells,
      unreferencedLocalParamCells,
      orphanEnvVariableCells
    },
    warnings: [...warningSet]
  }
}

/** Extracts a `ProjectParamsTab`-ready live override preview for a single pinned column. */
export function buildProjectEnvPreview(
  matrix: SsisMultiServerMatrixView,
  columnKey: string
): SsisProjectEnvPreview | undefined {
  const col = matrix.columns.find(c => c.key === columnKey)
  if (!col || col.catalogError) return undefined
  const overrides: Record<string, string> = {}
  const statuses: Record<string, { readonly status: string; readonly detail: string }> = {}
  for (const row of matrix.rows) {
    if (row.rowKind !== 'parameter' || row.objectType !== 20) continue
    const cell = row.cells.find(c => c.columnKey === columnKey)
    if (!cell || cell.unavailableReason) continue
    statuses[row.parameterName] = { status: cell.status, detail: cell.detail }
    if (cell.displayValue !== null && cell.displayValue !== undefined) {
      overrides[row.parameterName] = row.sensitive ? '[SSISDB Sensitive]' : cell.displayValue
    }
  }
  const hasMultipleServers = new Set(matrix.columns.map(c => c.connectionId)).size > 1
  const envLabel = hasMultipleServers
    ? `${col.serverLabel} · ${col.folderName}/${col.environmentName}`
    : `${col.folderName}/${col.environmentName}`
  return { columnKey, envLabel, overrides, statuses }
}
