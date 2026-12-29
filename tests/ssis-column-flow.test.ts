// The columns on the cards and paths of a Data Flow, held to those of the backend's DataFlowLineageEngine (SsisLineageChecks.cs):
// a difference changes the height of a card on save, which moves components.
import { describe, expect, it } from 'vitest'
import { withArrivingColumns } from '../src/renderer/src/ssis-studio/canvas/column-flow'
import { replaceDataFlowComponent, type DataFlowModelState } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import type { SsisDataFlowColumnDetailDto, SsisDataFlowComponentDto, SsisDataFlowPathDto } from '../src/shared/ssis-studio/dataflow'
import fixture from './fixtures/ssis/column-flow.json'

interface Flow {
  readonly name: string
  readonly components: readonly {
    readonly name: string
    readonly classId: string
    readonly inputs: readonly { readonly name: string; readonly columns: readonly SsisDataFlowColumnDetailDto[] }[]
    readonly outputs: readonly { readonly name: string; readonly error?: boolean; readonly through?: string; readonly columns: readonly SsisDataFlowColumnDetailDto[] }[]
  }[]
  readonly paths: readonly (readonly string[])[]
  readonly cards: Readonly<Record<string, readonly string[]>>
  readonly carried: readonly (readonly string[])[]
}

const at = (component: string) => `Package\\Load\\${component}`
const input = (component: string, name: string) => `${at(component)}.Inputs[${name}]`, output = (component: string, name: string) => `${at(component)}.Outputs[${name}]`

function componentOf({ name, classId, inputs, outputs }: Flow['components'][number]): SsisDataFlowComponentDto {
  const inputDetails = inputs.map(item => ({ id: input(name, item.name), refId: input(name, item.name), name: item.name, inputColumns: item.columns, externalMetadataColumns: [] }))
  const outputDetails = outputs.map(item => ({
    id: output(name, item.name), refId: output(name, item.name), name: item.name, isErrorOut: item.error ?? false, ...(item.through ? { synchronousInputId: input(name, item.through) } : {}), outputColumns: item.columns, externalMetadataColumns: []
  }))
  return {
    id: at(name), refId: at(name), name, componentClassId: classId, kind: 'CustomSource', role: inputs.length === 0 ? 'Source' : outputs.length === 0 ? 'Destination' : 'Transform', displayLabel: name, columns: [], inputDetails, outputDetails,
    inputs: inputDetails.map(({ id, refId, name, inputColumns }) => ({ id, refId, name, isErrorOut: false, columnCount: inputColumns.length })),
    outputs: outputDetails.map(({ outputColumns, externalMetadataColumns: _external, ...item }) => ({ ...item, columnCount: outputColumns.length }))
  }
}

describe('the columns the canvas works out before a save', () => {
  it.each(fixture.flows as unknown as readonly Flow[])('UI-018: are those the backend answers for $name', flow => {
    const components = flow.components.map(componentOf)
    // As after an edit in each component's editor, with the paths drawn last.
    const edited = components.reduce<DataFlowModelState>(replaceDataFlowComponent, { components, paths: [], layout: { nodes: {}, annotations: [] } })
    const paths = flow.paths.map(([from, out, to, into], index): SsisDataFlowPathDto => ({
      id: `p${index}`, refId: '', name: `p${index}`, startId: output(from!, out!), endId: input(to!, into!), sourceComponentId: at(from!), sourceOutputId: output(from!, out!), sourceOutputName: out!,
      targetComponentId: at(to!), targetInputId: input(to!, into!), targetInputName: into!, isErrorOutput: flow.components.find(item => item.name === from)!.outputs.find(item => item.name === out)!.error ?? false, carriedLineageIds: []
    }))
    const drawn = withArrivingColumns(edited, { components: edited.components, paths })
    expect(Object.fromEntries(drawn.components.map(comp => [comp.name, comp.columns.map(col =>
      [col.lineageId, col.name, col.formattedType, col.originComponentName, col.isErrorColumn ? 'error' : 'data', ...(col.originalName ? [col.originalName] : [])].join(' | '))]))).toEqual(flow.cards)
    expect(drawn.paths.map(path => path.carriedLineageIds)).toEqual(flow.carried)
  })
})
