export interface SsisDataTypeOption {
  readonly code: number
  readonly name: string
  readonly ssisType: string
}

/** System.TypeCode values used in Project.params <SSIS:Property SSIS:Name="DataType">. */
export const ssisProjectParamTypes: readonly SsisDataTypeOption[] = [
  { code: 18, name: 'String', ssisType: 'DT_WSTR(4000)' },
  { code: 9, name: 'Int32', ssisType: 'DT_I4' },
  { code: 11, name: 'Int64', ssisType: 'DT_I8' },
  { code: 7, name: 'Int16', ssisType: 'DT_I2' },
  { code: 3, name: 'Boolean', ssisType: 'DT_BOOL' },
  { code: 16, name: 'DateTime', ssisType: 'DT_DBTIMESTAMP' },
  { code: 15, name: 'Decimal', ssisType: 'DT_DECIMAL(4)' },
  { code: 14, name: 'Double', ssisType: 'DT_R8' },
  { code: 13, name: 'Single', ssisType: 'DT_R4' },
  { code: 6, name: 'Byte', ssisType: 'DT_UI1' },
  { code: 5, name: 'SByte', ssisType: 'DT_I1' },
  { code: 8, name: 'UInt16', ssisType: 'DT_UI2' },
  { code: 10, name: 'UInt32', ssisType: 'DT_UI4' },
  { code: 12, name: 'UInt64', ssisType: 'DT_UI8' }
] as const

/** OLE Automation VARENUM values used in .dtsx <DTS:VariableValue DTS:DataType="...">. */
export const ssisVariableTypes: readonly SsisDataTypeOption[] = [
  { code: 8, name: 'String', ssisType: 'DT_WSTR(4000)' },
  { code: 3, name: 'Int32', ssisType: 'DT_I4' },
  { code: 20, name: 'Int64', ssisType: 'DT_I8' },
  { code: 2, name: 'Int16', ssisType: 'DT_I2' },
  { code: 11, name: 'Boolean', ssisType: 'DT_BOOL' },
  { code: 7, name: 'DateTime', ssisType: 'DT_DBTIMESTAMP' },
  { code: 14, name: 'Decimal', ssisType: 'DT_DECIMAL(4)' },
  { code: 5, name: 'Double', ssisType: 'DT_R8' },
  { code: 4, name: 'Single', ssisType: 'DT_R4' },
  { code: 17, name: 'Byte', ssisType: 'DT_UI1' },
  { code: 16, name: 'SByte', ssisType: 'DT_I1' },
  { code: 18, name: 'UInt16', ssisType: 'DT_UI2' },
  { code: 19, name: 'UInt32', ssisType: 'DT_UI4' },
  { code: 21, name: 'UInt64', ssisType: 'DT_UI8' },
  { code: 13, name: 'Object', ssisType: 'DT_UNKNOWN' }
] as const

/** Types only a package made elsewhere has, which the pane's type list leaves out. */
const foreignVariableTypes: readonly SsisDataTypeOption[] = [
  { code: 6, name: 'Decimal', ssisType: 'DT_CY' },
  { code: 72, name: 'Guid', ssisType: 'DT_GUID' }
]

const typeOf = (types: readonly SsisDataTypeOption[], code: number): SsisDataTypeOption =>
  types.find(type => type.code === code) ?? { ...types.find(type => type.name === 'String')!, code }

/** A variable's type by its VARENUM code; the backend reads an unknown code as String too. */
export const ssisVariableType = (code: number): SsisDataTypeOption => typeOf([...ssisVariableTypes, ...foreignVariableTypes], code)

/** A project parameter's type by its System.TypeCode; the backend reads an unknown code as String too. */
export const ssisProjectParamType = (code: number): SsisDataTypeOption => typeOf(ssisProjectParamTypes, code)
