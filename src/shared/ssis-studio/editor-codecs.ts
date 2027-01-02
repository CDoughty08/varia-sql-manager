// Pure canonical XML & DTO round-trip codecs for PR 3C-1 Native Calm Pro SSIS Control Flow & Data Flow Editors.
// Zero DOM / browser dependencies so Vitest, Node, and the sandboxed renderer share the exact same lossless serialization.

import type {
  SsisDataFlowColumnDetailDto,
  SsisDataFlowColumnDto,
  SsisDataFlowComponentDto,
  SsisDataFlowConnectionRefDto,
  SsisDataFlowEndpointDto,
  SsisDataFlowInputDetailDto,
  SsisDataFlowOutputDetailDto,
  SsisDataFlowPropertyDto,
  SsisDataFlowRole
} from './dataflow.ts'
import type {
  SsisConstraintEvalOp,
  SsisConstraintValue,
  SsisExecutableDto,
  SsisPrecedenceConstraintDto,
  SsisPropertyExpressionDto
} from './graph.ts'

export const SSIS_DTS_NS = 'www.microsoft.com/SqlServer/Dts'
export const SSIS_SQLTASK_NS = 'www.microsoft.com/sqlserver/dts/tasks/sqltask'

// ============================================================================
// Lightweight Lossless XML Node Tree (strictly forbids DTD/ENTITY)
// ============================================================================

export type XmlChildContent =
  | { readonly kind: 'element'; readonly element: XmlElementNode }
  | { readonly kind: 'comment'; readonly text: string }
  | { readonly kind: 'text'; readonly text: string }

export interface XmlElementNode {
  readonly name: string
  readonly attributes: Readonly<Record<string, string>>
  readonly children: readonly XmlElementNode[]
  readonly text: string
  /** Preserved ordered children (elements, comments, mixed text) when comments or mixed content are present. */
  readonly content?: readonly XmlChildContent[]
}

const MAX_XML_DEPTH = 64

export function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\r', '&#xD;')
    .replaceAll('\n', '&#xA;')
    .replaceAll('\t', '&#x9;')
}

export function escapeXmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

export function unescapeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
    if (entity === 'amp') return '&'
    if (entity === 'lt') return '<'
    if (entity === 'gt') return '>'
    if (entity === 'quot') return '"'
    if (entity === 'apos') return '\''
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    }
    return ''
  })
}

export function localXmlName(name: string): string {
  const idx = name.indexOf(':')
  return idx >= 0 ? name.slice(idx + 1) : name
}

/** Parses a well-formed XML fragment into a lossless element tree. Rejects DTD/ENTITY declarations outside attributes, CDATA, and comments. */
export function parseXmlElement(xml: string): XmlElementNode | null {
  const src = xml.trim()
  if (!src) return null

  let pos = 0
  const len = src.length

  const assertNotDtdOrEntity = () => {
    if (/^<!\s*(DOCTYPE|ENTITY)\b/i.test(src.slice(pos))) {
      throw new Error('XML DTD and ENTITY declarations are prohibited.')
    }
  }

  const skipWsAndProlog = () => {
    while (pos < len) {
      while (pos < len && /\s/.test(src[pos]!)) pos++
      if (src.startsWith('<?', pos)) {
        const end = src.indexOf('?>', pos + 2)
        if (end < 0) throw new Error('Unterminated XML processing instruction.')
        pos = end + 2
        continue
      }
      if (src.startsWith('<!--', pos)) {
        const end = src.indexOf('-->', pos + 4)
        if (end < 0) throw new Error('Unterminated XML comment.')
        pos = end + 3
        continue
      }
      if (src.startsWith('<!', pos)) {
        assertNotDtdOrEntity()
      }
      break
    }
  }

  const readName = (): string => {
    const start = pos
    while (pos < len && /[A-Za-z0-9_.:-]/.test(src[pos]!)) pos++
    if (pos === start) throw new Error(`Expected XML name at offset ${pos}.`)
    return src.slice(start, pos)
  }

  const parseNode = (depth: number): XmlElementNode => {
    if (depth > MAX_XML_DEPTH) throw new Error('XML nesting exceeds maximum depth.')
    skipWsAndProlog()
    if (src.startsWith('<!', pos)) {
      assertNotDtdOrEntity()
    }
    if (src[pos] !== '<' || src[pos + 1] === '/' || src[pos + 1] === '!') {
      throw new Error(`Expected opening XML tag at offset ${pos}.`)
    }
    pos++ // '<'
    const name = readName()
    const attributes: Record<string, string> = {}

    while (pos < len) {
      while (pos < len && /\s/.test(src[pos]!)) pos++
      if (src.startsWith('/>', pos)) {
        pos += 2
        return { name, attributes, children: [], text: '' }
      }
      if (src[pos] === '>') {
        pos++
        break
      }
      const attrName = readName()
      while (pos < len && /\s/.test(src[pos]!)) pos++
      if (src[pos] !== '=') throw new Error(`Expected '=' after attribute '${attrName}'.`)
      pos++
      while (pos < len && /\s/.test(src[pos]!)) pos++
      const quote = src[pos]
      if (quote !== '"' && quote !== '\'') throw new Error(`Expected quoted value for attribute '${attrName}'.`)
      pos++
      const valStart = pos
      while (pos < len && src[pos] !== quote) pos++
      if (pos >= len) throw new Error(`Unterminated attribute value for '${attrName}'.`)
      attributes[attrName] = unescapeXml(src.slice(valStart, pos))
      pos++
    }

    const children: XmlElementNode[] = []
    const content: XmlChildContent[] = []
    let textParts = ''
    let hasComment = false
    let hasSignificantText = false

    while (pos < len) {
      if (src.startsWith('</', pos)) {
        pos += 2
        const closeName = readName()
        while (pos < len && /\s/.test(src[pos]!)) pos++
        if (src[pos] !== '>') throw new Error(`Expected '>' in closing tag '</${closeName}'.`)
        pos++
        if (closeName !== name) throw new Error(`Mismatched XML closing tag '</${closeName}>' for '<${name}>'.`)
        const isMixed = children.length > 0 && hasSignificantText
        const filteredContent = (hasComment || isMixed)
          ? content.filter(part => part.kind !== 'text' || part.text.trim().length > 0 || (children.length === 0 && !hasComment))
          : undefined
        return {
          name,
          attributes,
          children,
          text: textParts,
          ...(filteredContent && filteredContent.length > 0 ? { content: filteredContent } : {})
        }
      }
      if (src.startsWith('<!--', pos)) {
        const end = src.indexOf('-->', pos + 4)
        if (end < 0) throw new Error('Unterminated XML comment.')
        hasComment = true
        content.push({ kind: 'comment', text: src.slice(pos + 4, end) })
        pos = end + 3
        continue
      }
      if (src.startsWith('<![CDATA[', pos)) {
        const end = src.indexOf(']]>', pos + 9)
        if (end < 0) throw new Error('Unterminated CDATA section.')
        const cdata = src.slice(pos + 9, end)
        textParts += cdata
        if (cdata.trim().length > 0) hasSignificantText = true
        content.push({ kind: 'text', text: cdata })
        pos = end + 3
        continue
      }
      if (src.startsWith('<!', pos)) {
        assertNotDtdOrEntity()
        throw new Error(`Unexpected XML declaration at offset ${pos}.`)
      }
      if (src[pos] === '<') {
        const child = parseNode(depth + 1)
        children.push(child)
        content.push({ kind: 'element', element: child })
        continue
      }
      const nextTag = src.indexOf('<', pos)
      if (nextTag < 0) throw new Error(`Unterminated XML element '<${name}>'.`)
      const chunk = src.slice(pos, nextTag)
      const decoded = unescapeXml(chunk)
      if (chunk.trim().length > 0) hasSignificantText = true
      if (children.length === 0 || chunk.trim().length > 0) {
        textParts += decoded
      }
      content.push({ kind: 'text', text: decoded })
      pos = nextTag
    }

    throw new Error(`Unexpected EOF while parsing '<${name}>'.`)
  }

  skipWsAndProlog()
  if (pos >= len) return null
  const root = parseNode(0)
  skipWsAndProlog()
  if (pos < len) {
    assertNotDtdOrEntity()
  }
  return root
}

/** Deterministic canonical XML serialization (LF line endings, sorted xmlns + attributes, preserves comments & mixed content). */
export function serializeXmlElement(node: XmlElementNode, indent = 0): string {
  const pad = '  '.repeat(indent)
  const attrEntries = Object.entries(node.attributes).sort(([a], [b]) => {
    const aNs = a === 'xmlns' || a.startsWith('xmlns:')
    const bNs = b === 'xmlns' || b.startsWith('xmlns:')
    if (aNs !== bNs) return aNs ? -1 : 1
    return a.localeCompare(b)
  })
  const attrStr = attrEntries.map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`).join('')

  if (node.content && node.content.length > 0) {
    const hasMixedText = node.content.some(part => part.kind === 'text' && part.text.trim().length > 0)
    if (hasMixedText) {
      const inline = node.content.map(part => {
        if (part.kind === 'text') return escapeXmlText(part.text)
        if (part.kind === 'comment') return `<!--${part.text}-->`
        return serializeXmlElement(part.element, 0)
      }).join('')
      return `${pad}<${node.name}${attrStr}>${inline}</${node.name}>`
    }
    const childPad = '  '.repeat(indent + 1)
    const lines = node.content
      .filter(part => part.kind !== 'text')
      .map(part => part.kind === 'comment'
        ? `${childPad}<!--${part.text}-->`
        : serializeXmlElement(part.element, indent + 1))
    if (lines.length === 0) return `${pad}<${node.name}${attrStr} />`
    return `${pad}<${node.name}${attrStr}>\n${lines.join('\n')}\n${pad}</${node.name}>`
  }

  if (node.children.length === 0) {
    if (!node.text) return `${pad}<${node.name}${attrStr} />`
    return `${pad}<${node.name}${attrStr}>${escapeXmlText(node.text)}</${node.name}>`
  }

  const inner = node.children.map(child => serializeXmlElement(child, indent + 1)).join('\n')
  return `${pad}<${node.name}${attrStr}>\n${inner}\n${pad}</${node.name}>`
}

function getAttrByLocal(attrs: Readonly<Record<string, string>>, localName: string): string | undefined {
  const lower = localName.toLowerCase()
  for (const [k, v] of Object.entries(attrs)) {
    if (localXmlName(k).toLowerCase() === lower) return v
  }
  return undefined
}

function omitAttrsByLocal(attrs: Readonly<Record<string, string>>, locals: readonly string[]): Record<string, string> {
  const omit = new Set(locals.map(l => l.toLowerCase()))
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(attrs)) {
    if (!omit.has(localXmlName(k).toLowerCase())) out[k] = v
  }
  return out
}

// ============================================================================
// 1. Execute SQL Task Codec (<DTS:ObjectData><SQLTask:SqlTaskData ...>)
// ============================================================================

export const sqlSourceTypes = ['DirectInput', 'FileConnection', 'Variable'] as const
export type SqlSourceType = typeof sqlSourceTypes[number]

export const sqlResultSetModes = ['None', 'SingleRow', 'FullResultSet', 'XML'] as const
export type SqlResultSetMode = typeof sqlResultSetModes[number]

export const sqlParameterDirections = ['Input', 'Output', 'ReturnValue'] as const
export type SqlParameterDirection = typeof sqlParameterDirections[number]

export const sqlOleDbDataTypes: readonly { readonly code: string; readonly label: string }[] = [
  { code: '3', label: 'LONG (Int32 / 3)' },
  { code: '20', label: 'LARGE_INTEGER (Int64 / 20)' },
  { code: '130', label: 'NVARCHAR (WStr / 130)' },
  { code: '129', label: 'VARCHAR (Str / 129)' },
  { code: '11', label: 'VARIANT_BOOL (Boolean / 11)' },
  { code: '131', label: 'NUMERIC / DECIMAL (131)' },
  { code: '5', label: 'DOUBLE (Float / 5)' },
  { code: '7', label: 'DATE (DateTime / 7)' },
  { code: '135', label: 'DBTIMESTAMP (135)' },
  { code: '72', label: 'GUID (72)' },
  { code: '128', label: 'BINARY (128)' }
]

export interface ExecuteSqlParameterMapping {
  readonly id: string
  readonly variableName: string
  readonly direction: SqlParameterDirection
  readonly dataType: string
  readonly parameterName: string
  readonly parameterSize: string
  readonly unknownAttributes?: Readonly<Record<string, string>>
}

export interface ExecuteSqlResultMapping {
  readonly id: string
  readonly resultName: string
  readonly variableName: string
  readonly unknownAttributes?: Readonly<Record<string, string>>
}

export interface ExecuteSqlConfig {
  readonly connection: string
  readonly sqlSourceType: SqlSourceType
  readonly sqlStatementSource: string
  readonly resultSet: SqlResultSetMode
  readonly timeOut: number
  readonly bypassPrepare: boolean
  readonly parameterMappings: readonly ExecuteSqlParameterMapping[]
  readonly resultMappings: readonly ExecuteSqlResultMapping[]
  /** Preserved lossless unknown attributes on `<SQLTask:SqlTaskData>`. */
  readonly unknownTaskAttributes?: Readonly<Record<string, string>>
  /** Preserved lossless unknown child elements inside `<SQLTask:SqlTaskData>`. */
  readonly unknownTaskChildren?: readonly XmlElementNode[]
  /** Preserved lossless sibling elements inside `<DTS:ObjectData>`. */
  readonly extraObjectDataChildren?: readonly XmlElementNode[]
  /** Preserved attributes on `<DTS:ObjectData>`. */
  readonly objectDataAttributes?: Readonly<Record<string, string>>
  /** Set when `<DTS:ObjectData>` failed to parse; `rawObjectDataXml` is preserved untouched on save. */
  readonly parseError?: string
  readonly rawObjectDataXml?: string
}

export type ParseExecuteSqlResult =
  | { readonly ok: true; readonly config: ExecuteSqlConfig }
  | { readonly ok: false; readonly error: string; readonly rawXml: string; readonly config: ExecuteSqlConfig }

function xmlResultTypeToMode(raw: string | undefined): SqlResultSetMode {
  switch ((raw ?? '').trim()) {
    case 'ResultSetType_SingleRow':
    case 'SingleRow':
      return 'SingleRow'
    case 'ResultSetType_Rowset':
    case 'FullResultSet':
      return 'FullResultSet'
    case 'ResultSetType_XML':
    case 'XML':
      return 'XML'
    default:
      return 'None'
  }
}

function modeToXmlResultType(mode: SqlResultSetMode): string {
  switch (mode) {
    case 'SingleRow': return 'ResultSetType_SingleRow'
    case 'FullResultSet': return 'ResultSetType_Rowset'
    case 'XML': return 'ResultSetType_XML'
    default: return 'ResultSetType_None'
  }
}

function normalizeSqlSourceType(raw: string | undefined): SqlSourceType {
  if (raw === 'FileConnection' || raw === 'Variable') return raw
  return 'DirectInput'
}

function normalizeParamDirection(raw: string | undefined): SqlParameterDirection {
  if (raw === 'Output' || raw === 'ReturnValue') return raw
  return 'Input'
}

export function parseExecuteSqlConfigResult(objectDataXml?: string): ParseExecuteSqlResult {
  const empty: ExecuteSqlConfig = {
    connection: '',
    sqlSourceType: 'DirectInput',
    sqlStatementSource: '',
    resultSet: 'None',
    timeOut: 0,
    bypassPrepare: true,
    parameterMappings: [],
    resultMappings: []
  }
  if (!objectDataXml?.trim()) return { ok: true, config: empty }

  let root: XmlElementNode | null = null
  try {
    root = parseXmlElement(objectDataXml)
  } catch (err) {
    const error = err instanceof Error ? err.message : 'Failed to parse Execute SQL XML payload.'
    return {
      ok: false,
      error,
      rawXml: objectDataXml,
      config: { ...empty, parseError: error, rawObjectDataXml: objectDataXml }
    }
  }
  if (!root) return { ok: true, config: empty }

  const isWrapper = localXmlName(root.name) === 'ObjectData'
  const sqlTaskNode = isWrapper
    ? root.children.find(c => localXmlName(c.name) === 'SqlTaskData')
    : (localXmlName(root.name) === 'SqlTaskData' ? root : undefined)

  if (!sqlTaskNode) {
    return {
      ok: true,
      config: {
        ...empty,
        ...(isWrapper ? { extraObjectDataChildren: root.children, objectDataAttributes: root.attributes } : {})
      }
    }
  }

  const extraObjectDataChildren = isWrapper
    ? root.children.filter(c => c !== sqlTaskNode)
    : []

  const knownSqlAttrs = ['Connection', 'SqlStmtSourceType', 'SqlStatementSource', 'ResultType', 'TimeOut', 'BypassPrepare']
  const unknownTaskAttributes = omitAttrsByLocal(sqlTaskNode.attributes, [...knownSqlAttrs, 'SQLTask'])

  const parameterMappings: ExecuteSqlParameterMapping[] = []
  const resultMappings: ExecuteSqlResultMapping[] = []
  const unknownTaskChildren: XmlElementNode[] = []

  sqlTaskNode.children.forEach((child, idx) => {
    const local = localXmlName(child.name)
    if (local === 'ParameterBinding') {
      parameterMappings.push({
        id: `param-${idx}`,
        parameterName: getAttrByLocal(child.attributes, 'ParameterName') ?? String(parameterMappings.length),
        variableName: getAttrByLocal(child.attributes, 'DtsVariableName') ?? '',
        direction: normalizeParamDirection(getAttrByLocal(child.attributes, 'ParameterDirection')),
        dataType: getAttrByLocal(child.attributes, 'DataType') ?? '130',
        parameterSize: getAttrByLocal(child.attributes, 'ParameterSize') ?? '-1',
        unknownAttributes: omitAttrsByLocal(child.attributes, ['ParameterName', 'DtsVariableName', 'ParameterDirection', 'DataType', 'ParameterSize'])
      })
    } else if (local === 'ResultBinding') {
      resultMappings.push({
        id: `result-${idx}`,
        resultName: getAttrByLocal(child.attributes, 'ResultName') ?? String(resultMappings.length),
        variableName: getAttrByLocal(child.attributes, 'DtsVariableName') ?? '',
        unknownAttributes: omitAttrsByLocal(child.attributes, ['ResultName', 'DtsVariableName'])
      })
    } else {
      unknownTaskChildren.push(child)
    }
  })

  const rawTimeout = Number.parseInt(getAttrByLocal(sqlTaskNode.attributes, 'TimeOut') ?? '0', 10)
  const rawBypass = getAttrByLocal(sqlTaskNode.attributes, 'BypassPrepare')

  return {
    ok: true,
    config: {
      connection: getAttrByLocal(sqlTaskNode.attributes, 'Connection') ?? '',
      sqlSourceType: normalizeSqlSourceType(getAttrByLocal(sqlTaskNode.attributes, 'SqlStmtSourceType')),
      sqlStatementSource: getAttrByLocal(sqlTaskNode.attributes, 'SqlStatementSource') ?? '',
      resultSet: xmlResultTypeToMode(getAttrByLocal(sqlTaskNode.attributes, 'ResultType')),
      timeOut: Number.isFinite(rawTimeout) && rawTimeout >= 0 ? rawTimeout : 0,
      bypassPrepare: rawBypass === undefined ? true : rawBypass.toLowerCase() !== 'false',
      parameterMappings,
      resultMappings,
      ...(Object.keys(unknownTaskAttributes).length > 0 ? { unknownTaskAttributes } : {}),
      ...(unknownTaskChildren.length > 0 ? { unknownTaskChildren } : {}),
      ...(extraObjectDataChildren.length > 0 ? { extraObjectDataChildren } : {}),
      ...(isWrapper && Object.keys(root.attributes).length > 0 ? { objectDataAttributes: root.attributes } : {})
    }
  }
}

export function parseExecuteSqlConfig(objectDataXml?: string): ExecuteSqlConfig {
  return parseExecuteSqlConfigResult(objectDataXml).config
}

export function serializeExecuteSqlConfig(config: ExecuteSqlConfig): string {
  if (config.parseError && config.rawObjectDataXml !== undefined) {
    return config.rawObjectDataXml
  }
  const sqlAttrs: Record<string, string> = {
    ...(config.unknownTaskAttributes ?? {}),
    'xmlns:SQLTask': SSIS_SQLTASK_NS
  }
  if (config.connection) sqlAttrs['SQLTask:Connection'] = config.connection
  if (config.sqlSourceType !== 'DirectInput') sqlAttrs['SQLTask:SqlStmtSourceType'] = config.sqlSourceType
  sqlAttrs['SQLTask:SqlStatementSource'] = config.sqlStatementSource
  if (config.resultSet !== 'None') sqlAttrs['SQLTask:ResultType'] = modeToXmlResultType(config.resultSet)
  if (config.timeOut > 0) sqlAttrs['SQLTask:TimeOut'] = String(Math.floor(config.timeOut))
  if (!config.bypassPrepare) sqlAttrs['SQLTask:BypassPrepare'] = 'False'

  const sqlChildren: XmlElementNode[] = [
    ...config.parameterMappings.map(p => ({
      name: 'SQLTask:ParameterBinding',
      attributes: {
        ...(p.unknownAttributes ?? {}),
        'SQLTask:ParameterName': p.parameterName,
        'SQLTask:DtsVariableName': p.variableName,
        'SQLTask:ParameterDirection': p.direction,
        'SQLTask:DataType': p.dataType,
        'SQLTask:ParameterSize': p.parameterSize || '-1'
      },
      children: [],
      text: ''
    })),
    ...config.resultMappings.map(r => ({
      name: 'SQLTask:ResultBinding',
      attributes: {
        ...(r.unknownAttributes ?? {}),
        'SQLTask:ResultName': r.resultName,
        'SQLTask:DtsVariableName': r.variableName
      },
      children: [],
      text: ''
    })),
    ...(config.unknownTaskChildren ?? [])
  ]

  const sqlTaskNode: XmlElementNode = {
    name: 'SQLTask:SqlTaskData',
    attributes: sqlAttrs,
    children: sqlChildren,
    text: ''
  }

  const objAttrs: Record<string, string> = {
    ...(config.objectDataAttributes ?? {}),
    'xmlns:DTS': SSIS_DTS_NS
  }

  const wrapper: XmlElementNode = {
    name: 'DTS:ObjectData',
    attributes: objAttrs,
    children: [sqlTaskNode, ...(config.extraObjectDataChildren ?? [])],
    text: ''
  }

  return serializeXmlElement(wrapper)
}

// ============================================================================
// 2. For Loop & ForEach Loop Codecs
// ============================================================================

export interface ForLoopConfig {
  readonly initExpression: string
  readonly evalExpression: string
  readonly assignExpression: string
}

export function parseForLoopConfig(attributes?: Readonly<Record<string, string>>): ForLoopConfig {
  const attrs = attributes ?? {}
  return {
    initExpression: getAttrByLocal(attrs, 'InitExpression') ?? '',
    evalExpression: getAttrByLocal(attrs, 'EvalExpression') ?? '',
    assignExpression: getAttrByLocal(attrs, 'AssignExpression') ?? ''
  }
}

export function applyForLoopConfig(
  baseAttributes: Readonly<Record<string, string>> | undefined,
  config: ForLoopConfig
): Readonly<Record<string, string>> {
  const next = omitAttrsByLocal(baseAttributes ?? {}, ['InitExpression', 'EvalExpression', 'AssignExpression'])
  if (config.initExpression.trim()) next['DTS:InitExpression'] = config.initExpression
  if (config.evalExpression.trim()) next['DTS:EvalExpression'] = config.evalExpression
  if (config.assignExpression.trim()) next['DTS:AssignExpression'] = config.assignExpression
  return next
}

export const forEachEnumeratorKinds = ['File', 'ADO', 'Variable', 'Item', 'Nodelist'] as const
export type ForEachStandardEnumeratorKind = typeof forEachEnumeratorKinds[number]
export type ForEachEnumeratorKind = ForEachStandardEnumeratorKind | 'Custom'

export const forEachFileRetrieveModes = ['FullyQualified', 'NameAndExtension', 'NameOnly'] as const
export type ForEachFileRetrieveMode = typeof forEachFileRetrieveModes[number]

export interface ForEachVariableMapping {
  readonly id: string
  readonly variableName: string
  readonly valueIndex: number
  readonly dtsId?: string
  readonly objectName?: string
  readonly unknownAttributes?: Readonly<Record<string, string>>
  readonly unknownChildren?: readonly XmlElementNode[]
}

export interface ForEachLoopConfig {
  readonly enumeratorKind: ForEachEnumeratorKind
  readonly creationName: string
  readonly directory: string
  readonly fileSpec: string
  readonly retrieveFileName: ForEachFileRetrieveMode
  readonly traverseSubfolders: boolean
  readonly adoSourceVariable: string
  readonly adoEnumerationMode: 'RowsInFirstTable' | 'RowsInAllTables' | 'AllTables'
  readonly fromVariableName: string
  readonly nodelistSourceVariable: string
  readonly nodelistXPath: string
  /** Keep native source types until the user replaces a source or XPath in the editor. */
  readonly nodelistOriginal?: { readonly source: string; readonly xpath: string }
  readonly variableMappings: readonly ForEachVariableMapping[]
  readonly enumeratorDtsId?: string
  readonly enumeratorObjectName?: string
  readonly enumeratorPropertyExpressions?: readonly SsisPropertyExpressionDto[]
  readonly unknownEnumeratorAttributes?: Readonly<Record<string, string>>
  readonly unknownEnumeratorChildren?: readonly XmlElementNode[]
  readonly enumeratorObjectDataAttributes?: Readonly<Record<string, string>>
  readonly fileEnumeratorAttributes?: Readonly<Record<string, string>>
  readonly unknownFileEnumeratorChildren?: readonly XmlElementNode[]
  readonly adoUnknownAttributes?: Readonly<Record<string, string>>
  readonly adoUnknownChildren?: readonly XmlElementNode[]
  readonly varUnknownAttributes?: Readonly<Record<string, string>>
  readonly varUnknownChildren?: readonly XmlElementNode[]
  readonly nodelistUnknownAttributes?: Readonly<Record<string, string>>
  readonly nodelistUnknownChildren?: readonly XmlElementNode[]
  readonly variableMappingsAttributes?: Readonly<Record<string, string>>
  readonly unknownVariableMappingsChildren?: readonly XmlElementNode[]
  readonly rootAttributes?: Readonly<Record<string, string>>
  readonly extraRootChildren?: readonly XmlElementNode[]
  readonly preservedEnumeratorObjectData?: readonly XmlElementNode[]
  readonly customEnumerator?: { readonly node: XmlElementNode; readonly expressions: readonly SsisPropertyExpressionDto[] }
  /** Set when incoming Foreach XML failed to parse; `rawForEachXml` is preserved untouched on save. */
  readonly parseError?: string
  readonly rawForEachXml?: string
}

export type ParseForEachLoopResult =
  | { readonly ok: true; readonly config: ForEachLoopConfig; readonly hasLegacyNames?: boolean }
  | { readonly ok: false; readonly error: string; readonly rawXml: string; readonly config: ForEachLoopConfig }

const enumeratorCreationNames: Readonly<Record<ForEachStandardEnumeratorKind, string>> = {
  File: 'Microsoft.ForEachFileEnumerator',
  ADO: 'Microsoft.ForEachADOEnumerator',
  Variable: 'Microsoft.ForEachFromVarEnumerator',
  Item: 'Microsoft.ForEachItemEnumerator',
  Nodelist: 'Microsoft.ForEachNodeListEnumerator'
}

function classifyForEachEnumerator(creationName: string): ForEachEnumeratorKind {
  const lower = creationName.trim().toLowerCase()
  if (!lower) return 'File'
  // Only the built-in names select an editable codec. ForEachBlobFsFileEnumerator
  // and third-party enumerators can end with the same words as a built-in.
  switch (lower.replace(/^microsoft\./, '')) {
    case 'file': case 'fileenumerator': case 'foreachfileenumerator': return 'File'
    case 'ado': case 'adoenumerator': case 'foreachadoenumerator': return 'ADO'
    case 'variable': case 'fromvar': case 'foreachfromvarenumerator': case 'foreachvariableenumerator': return 'Variable'
    case 'item': case 'itemenumerator': case 'foreachitemenumerator': return 'Item'
    case 'nodelist': case 'nodelistenumerator': case 'foreachnodelistenumerator': return 'Nodelist'
    default: return 'Custom'
  }
}

function parseRetrieveMode(raw: string | undefined): ForEachFileRetrieveMode {
  if (raw === '1' || raw === 'NameAndExtension') return 'NameAndExtension'
  if (raw === '2' || raw === 'NameOnly') return 'NameOnly'
  return 'FullyQualified'
}

function serializeRetrieveMode(mode: ForEachFileRetrieveMode): string {
  if (mode === 'NameAndExtension') return '1'
  if (mode === 'NameOnly') return '2'
  return '0'
}

export function defaultForEachCreationName(kind: ForEachEnumeratorKind): string {
  if (kind === 'Custom') return ''
  return enumeratorCreationNames[kind]
}

export function parseForEachLoopConfigResult(forEachXml?: string): ParseForEachLoopResult {
  const empty: ForEachLoopConfig = {
    enumeratorKind: 'File',
    creationName: enumeratorCreationNames.File,
    directory: '',
    fileSpec: '*.*',
    retrieveFileName: 'FullyQualified',
    traverseSubfolders: false,
    adoSourceVariable: '',
    adoEnumerationMode: 'RowsInFirstTable',
    fromVariableName: '',
    nodelistSourceVariable: '',
    nodelistXPath: '',
    variableMappings: []
  }
  if (!forEachXml?.trim()) return { ok: true, config: empty }

  let root: XmlElementNode | null = null
  try {
    root = parseXmlElement(forEachXml)
  } catch (err) {
    const error = err instanceof Error ? err.message : 'Failed to parse Foreach Loop XML payload.'
    return {
      ok: false,
      error,
      rawXml: forEachXml,
      config: { ...empty, parseError: error, rawForEachXml: forEachXml }
    }
  }
  if (!root) return { ok: true, config: empty }

  const rootIsEnum = localXmlName(root.name) === 'ForEachEnumerator'
  const enumNode = rootIsEnum
    ? root
    : root.children.find(c => localXmlName(c.name) === 'ForEachEnumerator')
  const mappingsContainer = rootIsEnum
    ? undefined
    : root.children.find(c => localXmlName(c.name) === 'ForEachVariableMappings')
  const extraRootChildren = rootIsEnum
    ? []
    : root.children.filter(c => c !== enumNode && c !== mappingsContainer)
  const rootAttributes = rootIsEnum
    ? {}
    : omitAttrsByLocal(root.attributes, ['DTS'])

  const creationName = (enumNode ? getAttrByLocal(enumNode.attributes, 'CreationName') : undefined) || enumeratorCreationNames.File
  const enumeratorKind = classifyForEachEnumerator(creationName)
  const enumObjData = enumNode?.children.find(c => localXmlName(c.name) === 'ObjectData')
  const enumeratorPropertyExpressions: SsisPropertyExpressionDto[] = []
  const unknownEnumeratorChildren: XmlElementNode[] = []
  if (enumNode) {
    for (const child of enumNode.children) {
      if (child === enumObjData) continue
      if (localXmlName(child.name) === 'PropertyExpression') {
        const peName = (getAttrByLocal(child.attributes, 'Name') ?? '').trim()
        if (peName) {
          enumeratorPropertyExpressions.push({ name: peName, expression: child.text })
        }
      } else {
        unknownEnumeratorChildren.push(child)
      }
    }
  }
  const enumeratorObjectDataAttributes = enumObjData ? { ...enumObjData.attributes } : {}

  let directory = ''
  let fileSpec = '*.*'
  let retrieveFileName: ForEachFileRetrieveMode = 'FullyQualified'
  let traverseSubfolders = false
  let adoSourceVariable = ''
  let adoEnumerationMode: ForEachLoopConfig['adoEnumerationMode'] = 'RowsInFirstTable'
  let fromVariableName = ''
  let nodelistSourceVariable = ''
  let nodelistXPath = ''
  let nodelistOriginal: ForEachLoopConfig['nodelistOriginal']
  let hasLegacyNames = false
  let preservedEnumeratorObjectData: XmlElementNode[] = []
  let fileEnumeratorAttributes: Record<string, string> = {}
  const unknownFileEnumeratorChildren: XmlElementNode[] = []
  let adoUnknownAttributes: Record<string, string> = {}
  let adoUnknownChildren: XmlElementNode[] = []
  let varUnknownAttributes: Record<string, string> = {}
  let varUnknownChildren: XmlElementNode[] = []
  let nodelistUnknownAttributes: Record<string, string> = {}
  let nodelistUnknownChildren: XmlElementNode[] = []

  if (enumObjData) {
    if (enumeratorKind === 'Custom') {
      preservedEnumeratorObjectData = [...enumObjData.children]
    } else {
      const fileProps = enumeratorKind === 'File'
        ? enumObjData.children.find(c => localXmlName(c.name) === 'ForEachFileEnumeratorProperties')
        : undefined
      if (fileProps) {
        fileEnumeratorAttributes = { ...fileProps.attributes }
        let nativeRetrieval: string | undefined
        let legacyRetrieval: string | undefined
        for (const prop of fileProps.children) {
          // Real SSDT emits attribute-keyed <FEFEProperty Folder="..." /> / <FEFEProperty FileSpec="..." /> /
          // <FEFEProperty FileNameRetrievalType="0" /> / <FEFEProperty Recurse="-1" /> (no Name/Value attrs).
          const folderAttr = getAttrByLocal(prop.attributes, 'Folder') ?? getAttrByLocal(prop.attributes, 'Directory')
          const fileSpecAttr = getAttrByLocal(prop.attributes, 'FileSpec')
          const legacyFormat = getAttrByLocal(prop.attributes, 'FileNameRetrievalFormat')
          const retrieveAttr = getAttrByLocal(prop.attributes, 'FileNameRetrievalType')
          const recurseAttr = getAttrByLocal(prop.attributes, 'Recurse') ?? getAttrByLocal(prop.attributes, 'TraverseSubfolders')

          let matched = false
          if (folderAttr !== undefined) { directory = folderAttr; matched = true }
          if (fileSpecAttr !== undefined) { fileSpec = fileSpecAttr; matched = true }
          if (retrieveAttr !== undefined) { nativeRetrieval = retrieveAttr; matched = true }
          if (legacyFormat !== undefined) { legacyRetrieval = legacyFormat; matched = true }
          if (recurseAttr !== undefined) {
            const norm = recurseAttr.trim().toLowerCase()
            traverseSubfolders = norm === '-1' || norm === '1' || norm === 'true'
            matched = true
          }

          if (!matched) {
            const name = getAttrByLocal(prop.attributes, 'Name') ?? localXmlName(prop.name)
            const val = getAttrByLocal(prop.attributes, 'Value') ?? prop.text
            if (name === 'Directory' || name === 'Folder') { directory = val; matched = true }
            else if (name === 'FileSpec') { fileSpec = val; matched = true }
            else if (name === 'FileNameRetrievalFormat' || name === 'FileNameRetrievalType') { legacyRetrieval = val; matched = true }
            else if (name === 'Recurse' || name === 'TraverseSubfolders') {
              const norm = val.trim().toLowerCase()
              traverseSubfolders = norm === '-1' || norm === '1' || norm === 'true'
              matched = true
            }
          }
          if (!matched) {
            unknownFileEnumeratorChildren.push(prop)
          }
        }
        hasLegacyNames = legacyRetrieval !== undefined
        retrieveFileName = parseRetrieveMode(nativeRetrieval ?? legacyRetrieval)
      }
      const adoProps = enumeratorKind === 'ADO'
        ? enumObjData.children.find(c => localXmlName(c.name) === 'FEEADO')
        : undefined
      if (adoProps) {
        adoSourceVariable = getAttrByLocal(adoProps.attributes, 'VarName') ?? ''
        const modeRaw = getAttrByLocal(adoProps.attributes, 'EnumType') ?? 'EnumerateRowsInFirstTable'
        hasLegacyNames = modeRaw === 'EnumerateRowsInAllTables' || modeRaw === 'EnumerateAllTables'
        adoEnumerationMode = modeRaw === 'EnumerateAllRows' || modeRaw === 'EnumerateRowsInAllTables'
          ? 'RowsInAllTables'
          : modeRaw === 'EnumerateTables' || modeRaw === 'EnumerateAllTables'
            ? 'AllTables'
            : 'RowsInFirstTable'
        adoUnknownAttributes = omitAttrsByLocal(adoProps.attributes, ['VarName', 'EnumType'])
        adoUnknownChildren = [...adoProps.children]
      }
      const varProps = enumeratorKind === 'Variable'
        ? enumObjData.children.find(c => localXmlName(c.name) === 'FEEFVE')
        : undefined
      if (varProps) {
        fromVariableName = getAttrByLocal(varProps.attributes, 'VariableName') ?? ''
        varUnknownAttributes = omitAttrsByLocal(varProps.attributes, ['VariableName'])
        varUnknownChildren = [...varProps.children]
      }
      const nlProps = enumeratorKind === 'Nodelist'
        ? enumObjData.children.find(c => localXmlName(c.name) === 'FEENODELIST')
        : undefined
      const legacyNl = enumeratorKind === 'Nodelist'
        ? enumObjData.children.find(c => localXmlName(c.name) === 'FEENodeList')
        : undefined
      if (nlProps || legacyNl) {
        // Older edits of native packages added FEENodeList beside the untouched original. Its blank
        // fields were editor defaults. Keep the original values there and take the actual edits.
        const original = (nlProps ?? legacyNl)!.attributes
        const edited = legacyNl?.attributes ?? {}
        const attrs = { ...original, ...edited }
        hasLegacyNames = !!legacyNl || ['SourceData', 'OuterXPathStringSourceType', 'InnerXPathStringSourceType']
          .some(key => getAttrByLocal(attrs, key) !== undefined)
        nodelistOriginal = {
          source: getAttrByLocal(original, 'SourceDocument') ?? getAttrByLocal(original, 'SourceData') ?? '',
          xpath: getAttrByLocal(original, 'OuterXPathString') ?? ''
        }
        nodelistSourceVariable = getAttrByLocal(edited, 'SourceData') || nodelistOriginal.source
        nodelistXPath = getAttrByLocal(edited, 'OuterXPathString') || nodelistOriginal.xpath
        nodelistUnknownAttributes = omitAttrsByLocal(attrs, ['SourceDocument', 'SourceData', 'OuterXPathString'])
        nodelistUnknownChildren = [...(nlProps?.children ?? []), ...(legacyNl?.children ?? [])]
      }
      preservedEnumeratorObjectData = enumObjData.children.filter(c =>
        c !== fileProps && c !== adoProps && c !== varProps && c !== nlProps && c !== legacyNl
      )
    }
  }

  const variableMappings: ForEachVariableMapping[] = []
  const unknownVariableMappingsChildren: XmlElementNode[] = []
  const variableMappingsAttributes = mappingsContainer ? { ...mappingsContainer.attributes } : {}
  if (mappingsContainer) {
    mappingsContainer.children.forEach((m, idx) => {
      if (localXmlName(m.name) !== 'ForEachVariableMapping') {
        unknownVariableMappingsChildren.push(m)
        return
      }
      const rawIndex = Number.parseInt(getAttrByLocal(m.attributes, 'ValueIndex') ?? String(idx), 10)
      const unknownAttrs = omitAttrsByLocal(m.attributes, ['VariableName', 'ValueIndex', 'DTSID', 'ObjectName', 'CreationName'])
      variableMappings.push({
        id: `fem-${idx}`,
        variableName: getAttrByLocal(m.attributes, 'VariableName') ?? '',
        valueIndex: Number.isFinite(rawIndex) && rawIndex >= 0 ? rawIndex : idx,
        dtsId: getAttrByLocal(m.attributes, 'DTSID'),
        objectName: getAttrByLocal(m.attributes, 'ObjectName'),
        ...(Object.keys(unknownAttrs).length > 0 ? { unknownAttributes: unknownAttrs } : {}),
        ...(m.children.length > 0 ? { unknownChildren: m.children } : {})
      })
    })
  }

  const unknownEnumeratorAttributes = enumNode
    ? omitAttrsByLocal(enumNode.attributes, ['CreationName', 'DTSID', 'ObjectName'])
    : {}

  return {
    ok: true,
    ...(hasLegacyNames ? { hasLegacyNames } : {}),
    config: {
      enumeratorKind,
      creationName,
      ...(enumeratorKind === 'Custom' && enumNode ? { customEnumerator: { node: enumNode, expressions: enumeratorPropertyExpressions } } : {}),
      directory,
      fileSpec,
      retrieveFileName,
      traverseSubfolders,
      adoSourceVariable,
      adoEnumerationMode,
      fromVariableName,
      nodelistSourceVariable,
      nodelistXPath,
      ...(nodelistOriginal ? { nodelistOriginal } : {}),
      variableMappings,
      enumeratorDtsId: enumNode ? getAttrByLocal(enumNode.attributes, 'DTSID') : undefined,
      enumeratorObjectName: enumNode ? getAttrByLocal(enumNode.attributes, 'ObjectName') : undefined,
      ...(enumeratorPropertyExpressions.length > 0 ? { enumeratorPropertyExpressions } : {}),
      ...(Object.keys(unknownEnumeratorAttributes).length > 0 ? { unknownEnumeratorAttributes } : {}),
      ...(unknownEnumeratorChildren.length > 0 ? { unknownEnumeratorChildren } : {}),
      ...(Object.keys(enumeratorObjectDataAttributes).length > 0 ? { enumeratorObjectDataAttributes } : {}),
      ...(Object.keys(fileEnumeratorAttributes).length > 0 ? { fileEnumeratorAttributes } : {}),
      ...(unknownFileEnumeratorChildren.length > 0 ? { unknownFileEnumeratorChildren } : {}),
      ...(Object.keys(adoUnknownAttributes).length > 0 ? { adoUnknownAttributes } : {}),
      ...(adoUnknownChildren.length > 0 ? { adoUnknownChildren } : {}),
      ...(Object.keys(varUnknownAttributes).length > 0 ? { varUnknownAttributes } : {}),
      ...(varUnknownChildren.length > 0 ? { varUnknownChildren } : {}),
      ...(Object.keys(nodelistUnknownAttributes).length > 0 ? { nodelistUnknownAttributes } : {}),
      ...(nodelistUnknownChildren.length > 0 ? { nodelistUnknownChildren } : {}),
      ...(Object.keys(variableMappingsAttributes).length > 0 ? { variableMappingsAttributes } : {}),
      ...(unknownVariableMappingsChildren.length > 0 ? { unknownVariableMappingsChildren } : {}),
      ...(Object.keys(rootAttributes).length > 0 ? { rootAttributes } : {}),
      ...(extraRootChildren.length > 0 ? { extraRootChildren } : {}),
      ...(preservedEnumeratorObjectData.length > 0 ? { preservedEnumeratorObjectData } : {})
    }
  }
}

export function parseForEachLoopConfig(forEachXml?: string): ForEachLoopConfig {
  return parseForEachLoopConfigResult(forEachXml).config
}

export function serializeForEachLoopConfig(config: ForEachLoopConfig): string {
  if (config.parseError && config.rawForEachXml !== undefined) {
    return config.rawForEachXml
  }
  const creationName = config.creationName.trim() || (config.enumeratorKind === 'Custom' ? '' : enumeratorCreationNames[config.enumeratorKind])
  const objDataChildren: XmlElementNode[] = []

  if (config.enumeratorKind === 'File') {
    objDataChildren.push({
      name: 'ForEachFileEnumeratorProperties',
      attributes: { ...(config.fileEnumeratorAttributes ?? {}) },
      children: [
        { name: 'FEFEProperty', attributes: { Folder: config.directory }, children: [], text: '' },
        { name: 'FEFEProperty', attributes: { FileSpec: config.fileSpec || '*.*' }, children: [], text: '' },
        { name: 'FEFEProperty', attributes: { FileNameRetrievalType: serializeRetrieveMode(config.retrieveFileName) }, children: [], text: '' },
        { name: 'FEFEProperty', attributes: { Recurse: config.traverseSubfolders ? '-1' : '0' }, children: [], text: '' },
        ...(config.unknownFileEnumeratorChildren ?? [])
      ],
      text: ''
    })
  } else if (config.enumeratorKind === 'ADO') {
    const enumType = config.adoEnumerationMode === 'RowsInAllTables'
      ? 'EnumerateAllRows'
      : config.adoEnumerationMode === 'AllTables'
        ? 'EnumerateTables'
        : 'EnumerateRowsInFirstTable'
    objDataChildren.push({
      name: 'FEEADO',
      attributes: { ...(config.adoUnknownAttributes ?? {}), EnumType: enumType, VarName: config.adoSourceVariable },
      children: [...(config.adoUnknownChildren ?? [])],
      text: ''
    })
  } else if (config.enumeratorKind === 'Variable') {
    objDataChildren.push({
      name: 'FEEFVE',
      attributes: { ...(config.varUnknownAttributes ?? {}), VariableName: config.fromVariableName },
      children: [...(config.varUnknownChildren ?? [])],
      text: ''
    })
  } else if (config.enumeratorKind === 'Nodelist') {
    // A single field accepts either a variable or literal XML. Keep untouched native file connections.
    const { OuterXPathStringSourceType, InnerXPathStringSourceType, ...attrs } = config.nodelistUnknownAttributes ?? {}
    const source = config.nodelistSourceVariable.trimStart()
    let sourceType = attrs.SourceType ?? 'Variable'
    if (!attrs.SourceType || config.nodelistOriginal?.source !== config.nodelistSourceVariable) {
      if (source.startsWith('<')) sourceType = 'DirectInput'
      else if (source.includes('::')) sourceType = 'Variable'
    }
    let outerType = attrs.OuterXPathSourceType ?? OuterXPathStringSourceType
    if (!outerType || config.nodelistOriginal?.xpath !== config.nodelistXPath) {
      const xpath = config.nodelistXPath.trimStart()
      if (/^(User|System)::/i.test(xpath)) outerType = 'Variable'
      else if (outerType !== 'FileConnection' || xpath.includes('/') || xpath.startsWith('.')) outerType = 'DirectInput'
    }
    objDataChildren.push({
      name: 'FEENODELIST',
      attributes: {
        EnumerationType: 'NodeText',
        InnerElementType: 'NodeText',
        InnerXPathSourceType: InnerXPathStringSourceType ?? 'DirectInput',
        InnerXPathString: '',
        ...attrs,
        OuterXPathSourceType: outerType,
        OuterXPathString: config.nodelistXPath,
        SourceType: sourceType,
        SourceDocument: config.nodelistSourceVariable
      },
      children: [...(config.nodelistUnknownChildren ?? [])],
      text: ''
    })
  }

  if (config.preservedEnumeratorObjectData && config.preservedEnumeratorObjectData.length > 0) {
    objDataChildren.push(...config.preservedEnumeratorObjectData)
  }

  const enumAttrs: Record<string, string> = {
    ...(config.unknownEnumeratorAttributes ?? {}),
    'DTS:CreationName': creationName
  }
  if (config.enumeratorDtsId) enumAttrs['DTS:DTSID'] = config.enumeratorDtsId
  if (config.enumeratorObjectName) enumAttrs['DTS:ObjectName'] = config.enumeratorObjectName

  const enumPropExprNodes: XmlElementNode[] = (config.enumeratorPropertyExpressions ?? [])
    .filter(pe => pe.name.trim().length > 0 && pe.expression.trim().length > 0)
    .map(pe => ({
      name: 'DTS:PropertyExpression',
      attributes: { 'DTS:Name': pe.name.trim() },
      children: [],
      text: pe.expression
    }))

  const enumeratorNode: XmlElementNode = {
    name: 'DTS:ForEachEnumerator',
    attributes: enumAttrs,
    children: [
      ...enumPropExprNodes,
      {
        name: 'DTS:ObjectData',
        attributes: { ...(config.enumeratorObjectDataAttributes ?? {}) },
        children: objDataChildren,
        text: ''
      },
      ...(config.unknownEnumeratorChildren ?? [])
    ],
    text: ''
  }

  // Mapping edits are siblings of the enumerator. Keep the entire extension-owned
  // subtree, including the order of unknown children and any missing ObjectData.
  const original = config.enumeratorKind === 'Custom' ? config.customEnumerator : undefined
  const expressions = config.enumeratorPropertyExpressions ?? []
  const unchanged = original && creationName === getAttrByLocal(original.node.attributes, 'CreationName')?.trim()
    && expressions.length === original.expressions.length
    && expressions.every((expr, i) => expr.name === original.expressions[i].name && expr.expression === original.expressions[i].expression)
  const children: XmlElementNode[] = [unchanged ? original.node : enumeratorNode]

  if (config.variableMappings.length > 0 || (config.unknownVariableMappingsChildren && config.unknownVariableMappingsChildren.length > 0)) {
    children.push({
      name: 'DTS:ForEachVariableMappings',
      attributes: { ...(config.variableMappingsAttributes ?? {}) },
      children: [
        ...config.variableMappings.map((m, idx) => {
          const attrs: Record<string, string> = {
            ...(m.unknownAttributes ?? {}),
            'DTS:CreationName': '',
            'DTS:ValueIndex': String(Math.max(0, Math.floor(m.valueIndex))),
            'DTS:VariableName': m.variableName
          }
          if (m.dtsId) attrs['DTS:DTSID'] = m.dtsId
          if (m.objectName) attrs['DTS:ObjectName'] = m.objectName
          else attrs['DTS:ObjectName'] = `Mapping ${idx}`
          return {
            name: 'DTS:ForEachVariableMapping',
            attributes: attrs,
            children: [...(m.unknownChildren ?? [])],
            text: ''
          }
        }),
        ...(config.unknownVariableMappingsChildren ?? [])
      ],
      text: ''
    })
  }

  if (config.extraRootChildren && config.extraRootChildren.length > 0) {
    children.push(...config.extraRootChildren)
  }

  return serializeXmlElement({
    name: 'DTS:ForEachConfig',
    attributes: { ...(config.rootAttributes ?? {}), 'xmlns:DTS': SSIS_DTS_NS },
    children,
    text: ''
  })
}

// ============================================================================
// 3. Precedence Constraint Codec
// ============================================================================

export interface ConstraintEditorConfig {
  readonly objectName: string
  readonly evalOp: SsisConstraintEvalOp
  readonly value: SsisConstraintValue
  readonly expression: string
  readonly logicalAnd: boolean
  readonly disabled: boolean
}

export function parseConstraintConfig(pc: SsisPrecedenceConstraintDto): ConstraintEditorConfig {
  return {
    objectName: pc.objectName,
    evalOp: pc.evalOp,
    value: pc.value,
    expression: pc.expression ?? '',
    logicalAnd: pc.logicalAnd,
    disabled: pc.disabled
  }
}

export function applyConstraintConfig(
  pc: SsisPrecedenceConstraintDto,
  config: ConstraintEditorConfig
): SsisPrecedenceConstraintDto {
  const needsExpr = config.evalOp !== 'Constraint'
  const expr = needsExpr ? config.expression : ''
  return {
    ...pc,
    objectName: config.objectName.trim() || pc.objectName,
    evalOp: config.evalOp,
    value: config.value,
    ...(expr ? { expression: expr } : { expression: undefined }),
    logicalAnd: config.logicalAnd,
    disabled: config.disabled
  }
}

// ============================================================================
// 4. Generic Property Grid Helpers (Control Flow & Data Flow)
// ============================================================================

export interface GenericPropertyDescriptor {
  readonly key: string
  readonly label: string
  readonly category: 'General' | 'Execution' | 'Transactions' | 'Custom Attributes' | 'Component Properties'
  readonly type: 'string' | 'boolean' | 'number' | 'enum'
  readonly options?: readonly string[]
  readonly value: string
  readonly readOnly?: boolean
  readonly sensitive?: boolean
  readonly description?: string
}

export interface StandardExecutableAttributeSpec {
  readonly key: string
  readonly label: string
  readonly category: GenericPropertyDescriptor['category']
  readonly type: GenericPropertyDescriptor['type']
  readonly options?: readonly string[]
  readonly defaultValue: string
  readonly description: string
  readonly expressionName?: string
  readonly min?: number
  readonly max?: number
}

export const standardExecutableAttributes: readonly StandardExecutableAttributeSpec[] = [
  { key: 'DTS:MaxErrorCount', label: 'MaximumErrorCount', category: 'Execution', type: 'number', defaultValue: '1', description: 'Maximum errors before the executable fails.', expressionName: 'MaximumErrorCount', min: 0, max: 2_147_483_647 },
  { key: 'DTS:FailPackageOnFailure', label: 'FailPackageOnFailure', category: 'Execution', type: 'boolean', defaultValue: 'False', description: 'Fail the parent package when this executable fails.', expressionName: 'FailPackageOnFailure' },
  { key: 'DTS:FailParentOnFailure', label: 'FailParentOnFailure', category: 'Execution', type: 'boolean', defaultValue: 'False', description: 'Fail the immediate parent container on failure.', expressionName: 'FailParentOnFailure' },
  { key: 'DTS:ForceExecutionResult', label: 'ForceExecutionResult', category: 'Execution', type: 'enum', options: ['-1 (None)', '0 (Success)', '1 (Failure)', '2 (Completion)'], defaultValue: '-1 (None)', description: 'Optionally force the execution result for testing.', expressionName: 'ForceExecutionResult' },
  { key: 'DTS:TransactionOption', label: 'TransactionOption', category: 'Transactions', type: 'enum', options: ['0 (NotSupported)', '1 (Supported)', '2 (Required)'], defaultValue: '1 (Supported)', description: 'MSDTC transaction participation mode.' },
  { key: 'DTS:ISOLevel', label: 'IsolationLevel', category: 'Transactions', type: 'enum', options: ['1048576 (Serializable)', '65536 (RepeatableRead)', '4096 (ReadCommitted)', '256 (ReadUncommitted)', '16777216 (Snapshot)'], defaultValue: '1048576 (Serializable)', description: 'Transaction isolation level.' }
]

export function extractGenericExecutableState(exec: SsisExecutableDto): {
  readonly objectName: string
  readonly description: string
  readonly disabled: boolean
  readonly delayValidation: boolean
  readonly attributes: Readonly<Record<string, string>>
  readonly propertyExpressions: readonly SsisPropertyExpressionDto[]
} {
  return {
    objectName: exec.objectName,
    description: exec.description ?? '',
    disabled: exec.disabled,
    delayValidation: exec.delayValidation,
    attributes: { ...(exec.attributes ?? {}) },
    propertyExpressions: [...exec.propertyExpressions]
  }
}

export function applyGenericExecutableState(
  exec: SsisExecutableDto,
  next: {
    readonly objectName: string
    readonly description: string
    readonly disabled: boolean
    readonly delayValidation: boolean
    readonly attributes: Readonly<Record<string, string>>
    readonly propertyExpressions: readonly SsisPropertyExpressionDto[]
  }
): SsisExecutableDto {
  const cleanedAttrs: Record<string, string> = {}
  for (const [k, v] of Object.entries(next.attributes)) {
    if (k.trim() && v !== undefined) cleanedAttrs[k.trim()] = v
  }
  return {
    ...exec,
    objectName: next.objectName.trim() || exec.objectName,
    ...(next.description ? { description: next.description } : { description: undefined }),
    disabled: next.disabled,
    delayValidation: next.delayValidation,
    attributes: cleanedAttrs,
    propertyExpressions: next.propertyExpressions
      .filter(pe => pe.name.trim().length > 0 && pe.expression.trim().length > 0)
      .map(pe => ({ name: pe.name.trim(), expression: pe.expression }))
  }
}

// ============================================================================
// 5. Data Flow Component Property Helpers & Codecs
// ============================================================================

export const ssisDataTypes: readonly { readonly code: string; readonly label: string; readonly hasLength?: boolean; readonly hasPrecision?: boolean; readonly hasScale?: boolean; readonly hasCodePage?: boolean }[] = [
  { code: 'wstr', label: 'DT_WSTR (Unicode String)', hasLength: true },
  { code: 'str', label: 'DT_STR (ANSI String)', hasLength: true, hasCodePage: true },
  { code: 'i4', label: 'DT_I4 (Four-Byte Signed Int)' },
  { code: 'i8', label: 'DT_I8 (Eight-Byte Signed Int)' },
  { code: 'i2', label: 'DT_I2 (Two-Byte Signed Int)' },
  { code: 'ui1', label: 'DT_UI1 (One-Byte Unsigned Int)' },
  { code: 'bool', label: 'DT_BOOL (Boolean)' },
  { code: 'numeric', label: 'DT_NUMERIC (Numeric)', hasPrecision: true, hasScale: true },
  { code: 'decimal', label: 'DT_DECIMAL (Decimal)', hasScale: true },
  { code: 'cy', label: 'DT_CY (Currency)' },
  { code: 'r8', label: 'DT_R8 (Double-Precision Float)' },
  { code: 'r4', label: 'DT_R4 (Single-Precision Float)' },
  { code: 'dbDate', label: 'DT_DBDATE (Database Date)' },
  { code: 'dbTimeStamp', label: 'DT_DBTIMESTAMP (Timestamp)' },
  { code: 'dbTimeStamp2', label: 'DT_DBTIMESTAMP2 (Timestamp2)', hasScale: true },
  { code: 'dbTimeStampOffset', label: 'DT_DBTIMESTAMPOFFSET', hasScale: true },
  { code: 'guid', label: 'DT_GUID (Unique Identifier)' },
  { code: 'bytes', label: 'DT_BYTES (Binary)', hasLength: true },
  { code: 'nText', label: 'DT_NTEXT (Unicode Text Stream)' },
  { code: 'text', label: 'DT_TEXT (ANSI Text Stream)', hasCodePage: true }
]

export function ssisDataTypeFacetMeta(code: string | undefined): {
  readonly hasLength?: boolean
  readonly hasPrecision?: boolean
  readonly hasScale?: boolean
  readonly hasCodePage?: boolean
  readonly maxLength?: number
} {
  const dt = (code ?? '').trim()
  if (dt === 'wstr') return { hasLength: true, maxLength: 4000 }
  if (dt === 'str') return { hasLength: true, hasCodePage: true, maxLength: 8000 }
  if (dt === 'bytes') return { hasLength: true, maxLength: 8000 }
  if (dt === 'text') return { hasCodePage: true }
  if (dt === 'numeric') return { hasPrecision: true, hasScale: true }
  if (dt === 'decimal' || dt === 'dbTimeStamp2' || dt === 'dbTimeStampOffset' || dt === 'dbTime2') {
    return { hasScale: true }
  }
  return {}
}

export function formatSsisDataTypeOptionLabel(code: string): string {
  const known = ssisDataTypes.find(d => d.code === code)
  if (known) return known.label
  const trimmed = code.trim()
  return trimmed ? `DT_${trimmed.toUpperCase()} (${trimmed})` : 'Unknown'
}

export function isCanonicalLineageId(lineageId: string | undefined, columnName: string): boolean {
  const trimmed = (lineageId ?? '').trim()
  if (!trimmed) return false
  if (trimmed !== columnName.trim()) return true
  return /^\d+$/.test(trimmed) || trimmed.includes('.Columns[') || trimmed.includes('\\')
}

export const ssisErrorDispositions = ['FailComponent', 'IgnoreFailure', 'RedirectRow'] as const
export type SsisErrorDisposition = typeof ssisErrorDispositions[number]

function findDfProp(props: readonly SsisDataFlowPropertyDto[] | undefined, name: string): SsisDataFlowPropertyDto | undefined {
  const lower = name.toLowerCase()
  return props?.find(p => p.name.toLowerCase() === lower)
}

function getDfPropVal(props: readonly SsisDataFlowPropertyDto[] | undefined, name: string, fallback = ''): string {
  return findDfProp(props, name)?.value ?? fallback
}

function upsertDfProps(
  existing: readonly SsisDataFlowPropertyDto[] | undefined,
  updates: Readonly<Record<string, { readonly value: string | undefined; readonly dataType?: string }>>
): readonly SsisDataFlowPropertyDto[] {
  const result: SsisDataFlowPropertyDto[] = [...(existing ?? [])]
  for (const [name, spec] of Object.entries(updates)) {
    const idx = result.findIndex(p => p.name.toLowerCase() === name.toLowerCase())
    if (idx >= 0) {
      const prev = result[idx]!
      if (prev.isSensitive || prev.isReadOnly) continue
      result[idx] = {
        ...prev,
        ...(spec.dataType && !prev.dataType ? { dataType: spec.dataType } : {}),
        value: spec.value ?? ''
      }
    } else if (spec.value !== undefined) {
      result.push({
        name,
        value: spec.value,
        ...(spec.dataType ? { dataType: spec.dataType } : {})
      })
    }
  }
  return result
}

export function formatDfConnectionManagerId(conn: {
  readonly dtsId?: string
  readonly scope: 'project' | 'package'
  readonly name: string
}): string {
  const id = conn.dtsId?.trim()
  if (id && conn.scope === 'project') return `${id}:external`
  return `${conn.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${conn.name}]`
}

// Older Varia files can pair a package reference with the manager's DTSID.
// SSIS resolves both pipeline connection attributes by the package reference.
function dfConnectionId(ref: string, id?: string): string {
  return ref.startsWith('Package.ConnectionManagers[') ? ref : id || ref
}

function upsertDfConnection(
  existing: readonly SsisDataFlowConnectionRefDto[] | undefined,
  connName: string,
  connectionManagerRef: string,
  connectionManagerId?: string
): readonly SsisDataFlowConnectionRefDto[] {
  const list = [...(existing ?? [])]
  const idx = list.findIndex(c => c.name.toLowerCase() === connName.toLowerCase())
  if (!connectionManagerRef.trim()) {
    if (idx >= 0) {
      list[idx] = { ...list[idx]!, connectionManagerId: undefined, connectionManagerRefId: undefined }
    }
    return list
  }
  const explicitId = connectionManagerId?.trim()
  const existingItem = idx >= 0 ? list[idx]! : undefined
  const preservedId = existingItem && existingItem.connectionManagerRefId === connectionManagerRef && existingItem.connectionManagerId
    ? existingItem.connectionManagerId
    : undefined
  const nextId = dfConnectionId(connectionManagerRef, explicitId || preservedId)
  if (idx >= 0) {
    list[idx] = {
      ...list[idx]!,
      connectionManagerRefId: connectionManagerRef,
      connectionManagerId: nextId
    }
  } else {
    list.push({
      name: connName,
      connectionManagerId: nextId,
      connectionManagerRefId: connectionManagerRef
    })
  }
  return list
}

function ensureInputDetail(comp: SsisDataFlowComponentDto): SsisDataFlowInputDetailDto {
  if (comp.inputDetails && comp.inputDetails.length > 0) return comp.inputDetails[0]!
  const ep = comp.inputs[0]
  return {
    id: ep?.id ?? `${comp.refId || comp.id}.Inputs[${comp.displayLabel} Input]`,
    refId: ep?.refId ?? `${comp.refId || comp.id}.Inputs[${comp.displayLabel} Input]`,
    name: ep?.name ?? `${comp.displayLabel} Input`,
    inputColumns: [],
    externalMetadataColumns: []
  }
}

function ensurePrimaryOutputDetail(comp: SsisDataFlowComponentDto): SsisDataFlowOutputDetailDto {
  const existing = comp.outputDetails?.find(o => !o.isErrorOut)
  if (existing) return existing
  const ep = comp.outputs.find(o => !o.isErrorOut)
  return {
    id: ep?.id ?? `${comp.refId || comp.id}.Outputs[${comp.displayLabel} Output]`,
    refId: ep?.refId ?? `${comp.refId || comp.id}.Outputs[${comp.displayLabel} Output]`,
    name: ep?.name ?? `${comp.displayLabel} Output`,
    isErrorOut: false,
    ...(ep?.synchronousInputId ? { synchronousInputId: ep.synchronousInputId } : {}),
    outputColumns: comp.columns.filter(c => !c.isErrorColumn).map(c => ({
      name: c.name,
      lineageId: c.lineageId,
      ...(c.dataType ? { dataType: c.dataType } : {}),
      ...(c.length !== undefined ? { length: c.length } : {}),
      ...(c.precision !== undefined ? { precision: c.precision } : {}),
      ...(c.scale !== undefined ? { scale: c.scale } : {}),
      ...(c.codePage !== undefined ? { codePage: c.codePage } : {})
    })),
    externalMetadataColumns: []
  }
}

function formatColType(dt?: string, length?: number, precision?: number, scale?: number): string {
  if (!dt) return 'wstr(50)'
  if (length && (dt === 'wstr' || dt === 'str' || dt === 'bytes')) return `${dt}(${length})`
  if (precision && (dt === 'numeric' || dt === 'decimal')) return scale !== undefined ? `${dt}(${precision},${scale})` : `${dt}(${precision})`
  return dt
}

// ============================================================================
// 5A. Derived Column Codec
// ============================================================================

export interface DerivedColumnEntry {
  readonly id: string
  readonly name: string
  readonly action: 'add' | 'replace'
  readonly replaceColumnLineageId?: string
  readonly replaceColumnName?: string
  readonly expression: string
  readonly dataType: string
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
  readonly codePage?: number
  readonly errorRowDisposition: SsisErrorDisposition
  readonly truncationRowDisposition: SsisErrorDisposition
  readonly lineageId?: string
}

export interface DerivedColumnConfig {
  readonly name: string
  readonly description: string
  readonly entries: readonly DerivedColumnEntry[]
}

function normalizeDisposition(raw: string | undefined): SsisErrorDisposition {
  if (raw === 'IgnoreFailure' || raw === 'RedirectRow') return raw
  return 'FailComponent'
}

export function parseDerivedColumnConfig(comp: SsisDataFlowComponentDto): DerivedColumnConfig {
  const entries: DerivedColumnEntry[] = []
  const primaryOut = comp.outputDetails?.find(o => !o.isErrorOut)
  const primaryIn = comp.inputDetails?.[0]

  if (primaryOut) {
    primaryOut.outputColumns.forEach((col, idx) => {
      const expr = getDfPropVal(col.properties, 'FriendlyExpression') || getDfPropVal(col.properties, 'Expression')
      entries.push({
        id: `dc-add-${idx}`,
        name: col.name,
        action: 'add',
        expression: expr,
        dataType: col.dataType ?? 'wstr',
        ...(col.length !== undefined ? { length: col.length } : {}),
        ...(col.precision !== undefined ? { precision: col.precision } : {}),
        ...(col.scale !== undefined ? { scale: col.scale } : {}),
        ...(col.codePage !== undefined ? { codePage: col.codePage } : {}),
        errorRowDisposition: normalizeDisposition(col.errorRowDisposition),
        truncationRowDisposition: normalizeDisposition(col.truncationRowDisposition),
        lineageId: col.lineageId
      })
    })
  }

  if (primaryIn) {
    primaryIn.inputColumns.forEach((col, idx) => {
      if (col.usageType?.toLowerCase() !== 'readwrite') return
      const expr = getDfPropVal(col.properties, 'FriendlyExpression') || getDfPropVal(col.properties, 'Expression')
      const colName = col.cachedName || col.name
      entries.push({
        id: `dc-rep-${idx}`,
        name: colName,
        action: 'replace',
        replaceColumnLineageId: col.lineageId,
        replaceColumnName: colName,
        expression: expr,
        dataType: col.dataType ?? 'wstr',
        ...(col.length !== undefined ? { length: col.length } : {}),
        ...(col.precision !== undefined ? { precision: col.precision } : {}),
        ...(col.scale !== undefined ? { scale: col.scale } : {}),
        ...(col.codePage !== undefined ? { codePage: col.codePage } : {}),
        errorRowDisposition: normalizeDisposition(col.errorRowDisposition),
        truncationRowDisposition: normalizeDisposition(col.truncationRowDisposition),
        lineageId: col.lineageId
      })
    })
  }

  return {
    name: comp.name,
    description: comp.description ?? '',
    entries
  }
}

export interface DerivedColumnFacets {
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
  readonly codePage?: number
}

export function normalizeDerivedColumnFacets(
  dataType: string,
  facets: DerivedColumnFacets,
  applyDefaults = false
): DerivedColumnFacets {
  const dt = (dataType || 'wstr').trim()
  if (dt === 'wstr' || dt === 'bytes') {
    const length = facets.length !== undefined ? facets.length : (applyDefaults ? 50 : undefined)
    return length !== undefined ? { length } : {}
  }
  if (dt === 'str') {
    const length = facets.length !== undefined ? facets.length : (applyDefaults ? 50 : undefined)
    const codePage = facets.codePage !== undefined ? facets.codePage : 1252
    return { ...(length !== undefined ? { length } : {}), codePage }
  }
  if (dt === 'text') {
    const codePage = facets.codePage !== undefined ? facets.codePage : 1252
    return { codePage }
  }
  if (dt === 'numeric') {
    const precision = facets.precision !== undefined ? facets.precision : (applyDefaults ? 18 : undefined)
    const scale = facets.scale !== undefined ? facets.scale : (applyDefaults ? 0 : undefined)
    return {
      ...(precision !== undefined ? { precision } : {}),
      ...(scale !== undefined ? { scale } : {})
    }
  }
  if (dt === 'decimal' || dt === 'dbTimeStamp2' || dt === 'dbTimeStampOffset' || dt === 'dbTime2') {
    const scale = facets.scale !== undefined ? facets.scale : (applyDefaults ? 0 : undefined)
    return scale !== undefined ? { scale } : {}
  }
  return {}
}

function resolvePreservedExpression(
  existingProps: readonly SsisDataFlowPropertyDto[] | undefined,
  editedExpression: string
): { readonly expression: string; readonly friendlyExpression: string } {
  const existingExpr = getDfPropVal(existingProps, 'Expression')
  const existingFriendly = getDfPropVal(existingProps, 'FriendlyExpression')
  if (existingExpr && existingFriendly && editedExpression === existingFriendly) {
    return { expression: existingExpr, friendlyExpression: editedExpression }
  }
  return { expression: editedExpression, friendlyExpression: editedExpression }
}

function dropDfProps(
  existing: readonly SsisDataFlowPropertyDto[] | undefined,
  names: readonly string[]
): readonly SsisDataFlowPropertyDto[] {
  if (!existing || existing.length === 0) return []
  const drop = new Set(names.map(n => n.toLowerCase()))
  return existing.filter(p => !drop.has(p.name.toLowerCase()))
}

export function applyDerivedColumnConfig(
  comp: SsisDataFlowComponentDto,
  config: DerivedColumnConfig
): SsisDataFlowComponentDto {
  const baseIn = ensureInputDetail(comp)
  const baseOut = ensurePrimaryOutputDetail(comp)
  const otherOutputs = (comp.outputDetails ?? []).filter(o => o.id !== baseOut.id)
  const outRef = baseOut.refId || baseOut.id

  const existingOutByLid = new Map<string, SsisDataFlowColumnDetailDto>()
  const existingOutByName = new Map<string, SsisDataFlowColumnDetailDto>()
  for (const col of baseOut.outputColumns) {
    if (col.lineageId) existingOutByLid.set(col.lineageId, col)
    existingOutByName.set(col.name.toLowerCase(), col)
  }

  const existingInByLid = new Map<string, SsisDataFlowColumnDetailDto>()
  const existingInByName = new Map<string, SsisDataFlowColumnDetailDto>()
  for (const col of baseIn.inputColumns) {
    if (col.lineageId) existingInByLid.set(col.lineageId, col)
    existingInByName.set((col.cachedName || col.name).toLowerCase(), col)
  }

  const addCols: SsisDataFlowColumnDetailDto[] = config.entries
    .filter(e => e.action === 'add' && e.name.trim().length > 0)
    .map(e => {
      const colName = e.name.trim()
      // Guard against leaking an upstream input lineageId into a newly added output column
      // (e.g. when a Replace entry is switched to Add as new column).
      const candidateLid = e.lineageId && (!existingInByLid.has(e.lineageId) || existingOutByLid.has(e.lineageId))
        ? e.lineageId
        : undefined
      const existing = (candidateLid ? existingOutByLid.get(candidateLid) : undefined)
        ?? existingOutByName.get(colName.toLowerCase())
      const colRef = existing?.refId || `${outRef}.Columns[${colName}]`
      const dt = e.dataType || 'wstr'
      const facets = normalizeDerivedColumnFacets(dt, e)
      const exprs = resolvePreservedExpression(existing?.properties, e.expression)
      const nextProps = upsertDfProps(existing?.properties, {
        Expression: { value: exprs.expression, dataType: 'System.String' },
        FriendlyExpression: { value: exprs.friendlyExpression, dataType: 'System.String' }
      })
      const baseWithoutFacets: SsisDataFlowColumnDetailDto = {
        ...(existing ?? {}),
        id: existing?.id || colRef,
        refId: colRef,
        name: colName,
        lineageId: candidateLid || existing?.lineageId || colRef,
        dataType: dt,
        length: facets.length,
        precision: facets.precision,
        scale: facets.scale,
        codePage: facets.codePage,
        errorRowDisposition: e.errorRowDisposition,
        truncationRowDisposition: e.truncationRowDisposition,
        properties: nextProps
      }
      const cleaned: Record<string, unknown> = { ...baseWithoutFacets }
      if (facets.length === undefined) delete cleaned.length
      if (facets.precision === undefined) delete cleaned.precision
      if (facets.scale === undefined) delete cleaned.scale
      if (facets.codePage === undefined) delete cleaned.codePage
      return cleaned as unknown as SsisDataFlowColumnDetailDto
    })

  const replaceEntries = config.entries.filter(e => e.action === 'replace' && (e.replaceColumnLineageId || e.replaceColumnName))
  const seenReplaceLids = new Set<string>()
  const replaceInputs: SsisDataFlowColumnDetailDto[] = []
  for (const e of replaceEntries) {
    const colName = e.replaceColumnName || e.name
    const existing = (e.replaceColumnLineageId ? existingInByLid.get(e.replaceColumnLineageId) : undefined)
      ?? (e.lineageId ? existingInByLid.get(e.lineageId) : undefined)
      ?? existingInByName.get(colName.toLowerCase())
    const lid = e.replaceColumnLineageId || e.lineageId || existing?.lineageId || colName
    const lidKey = lid.toLowerCase()
    if (seenReplaceLids.has(lidKey)) continue
    seenReplaceLids.add(lidKey)
    if (existing?.lineageId) seenReplaceLids.add(existing.lineageId.toLowerCase())
    if (existing && !existing.lineageId) seenReplaceLids.add((existing.cachedName || existing.name).toLowerCase())
    const colRef = existing?.refId || `${baseIn.refId || baseIn.id}.Columns[${colName}]`
    const dt = e.dataType || 'wstr'
    const facets = normalizeDerivedColumnFacets(dt, e)
    const exprs = resolvePreservedExpression(existing?.properties, e.expression)
    const nextProps = upsertDfProps(existing?.properties, {
      Expression: { value: exprs.expression, dataType: 'System.String' },
      FriendlyExpression: { value: exprs.friendlyExpression, dataType: 'System.String' }
    })
    const baseWithoutFacets: SsisDataFlowColumnDetailDto = {
      ...(existing ?? {}),
      id: existing?.id || colRef,
      refId: colRef,
      name: colName,
      cachedName: existing?.cachedName || colName,
      lineageId: lid,
      usageType: 'readWrite',
      dataType: dt,
      length: facets.length,
      precision: facets.precision,
      scale: facets.scale,
      codePage: facets.codePage,
      errorRowDisposition: e.errorRowDisposition,
      truncationRowDisposition: e.truncationRowDisposition,
      properties: nextProps
    }
    const cleaned: Record<string, unknown> = { ...baseWithoutFacets }
    if (facets.length === undefined) delete cleaned.length
    if (facets.precision === undefined) delete cleaned.precision
    if (facets.scale === undefined) delete cleaned.scale
    if (facets.codePage === undefined) delete cleaned.codePage
    replaceInputs.push(cleaned as unknown as SsisDataFlowColumnDetailDto)
  }

  const seenReadOnlyLids = new Set<string>()
  const existingReadOnlyInputs = baseIn.inputColumns.filter(c => {
    if (c.usageType?.toLowerCase() === 'readwrite') return false
    const key = (c.lineageId || c.cachedName || c.name).toLowerCase()
    if (seenReplaceLids.has(key) || seenReadOnlyLids.has(key)) return false
    seenReadOnlyLids.add(key)
    return true
  })

  const updatedInput: SsisDataFlowInputDetailDto = {
    ...baseIn,
    inputColumns: [...existingReadOnlyInputs, ...replaceInputs]
  }
  const updatedOut: SsisDataFlowOutputDetailDto = {
    ...baseOut,
    outputColumns: addCols
  }
  const nextColumns: SsisDataFlowColumnDto[] = [
    ...comp.columns.filter(c => c.isErrorColumn),
    ...addCols.map(c => ({
      lineageId: c.lineageId || c.name,
      name: c.name,
      dataType: c.dataType,
      ...(c.length !== undefined ? { length: c.length } : {}),
      ...(c.precision !== undefined ? { precision: c.precision } : {}),
      ...(c.scale !== undefined ? { scale: c.scale } : {}),
      ...(c.codePage !== undefined ? { codePage: c.codePage } : {}),
      formattedType: formatColType(c.dataType, c.length, c.precision, c.scale),
      componentId: comp.id,
      componentName: config.name.trim() || comp.name,
      originComponentId: comp.id,
      originComponentName: config.name.trim() || comp.name,
      expression: getDfPropVal(c.properties, 'FriendlyExpression'),
      isErrorColumn: false,
      isRenamed: false,
      hasBrokenLineage: false
    }))
  ]

  return {
    ...comp,
    name: config.name.trim() || comp.name,
    ...(config.description ? { description: config.description } : { description: undefined }),
    inputDetails: [updatedInput, ...(comp.inputDetails?.slice(1) ?? [])],
    outputDetails: [updatedOut, ...otherOutputs],
    columns: nextColumns
  }
}

// ============================================================================
// 5B. Lookup Codec
// ============================================================================

export const lookupCacheModes = ['Full', 'Partial', 'None'] as const
export type LookupCacheMode = typeof lookupCacheModes[number]

export const lookupConnectionTypes = ['OLE DB', 'Cache'] as const
export type LookupConnectionType = typeof lookupConnectionTypes[number]

export const lookupNoMatchBehaviors = [
  'FailComponent',
  'IgnoreFailure',
  'RedirectRowsToErrorOutput',
  'RedirectRowsToNoMatchOutput'
] as const
export type LookupNoMatchBehavior = typeof lookupNoMatchBehaviors[number]

export interface LookupJoinMapping {
  readonly id: string
  readonly inputColumnLineageId: string
  readonly inputColumnName: string
  readonly lookupColumnName: string
}

export interface LookupOutputMapping {
  readonly id: string
  readonly colId?: string
  readonly refId?: string
  readonly lineageId?: string
  readonly lookupColumnName: string
  readonly mode: 'add' | 'replace'
  readonly outputAlias: string
  readonly replaceColumnLineageId?: string
  readonly dataType: string
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
  readonly codePage?: number
  readonly errorRowDisposition?: string
  readonly truncationRowDisposition?: string
}

export interface LookupConfig {
  readonly name: string
  readonly description: string
  readonly cacheMode: LookupCacheMode
  readonly connectionType: LookupConnectionType
  readonly connectionManagerRef: string
  readonly connectionManagerId?: string
  readonly queryMode: 'sql' | 'table'
  readonly sqlCommand: string
  readonly tableName: string
  readonly noMatchBehavior: LookupNoMatchBehavior
  readonly joins: readonly LookupJoinMapping[]
  readonly outputs: readonly LookupOutputMapping[]
}

function lookupMatchOutput<T extends { readonly name: string; readonly isErrorOut: boolean }>(outputs?: readonly T[]): T | undefined {
  return outputs?.find(o => !o.isErrorOut && o.name.toLowerCase() === 'lookup match output')
    ?? outputs?.find(o => !o.isErrorOut && !o.name.toLowerCase().includes('no match'))
}

export function parseLookupConfig(comp: SsisDataFlowComponentDto): LookupConfig {
  const cacheRaw = getDfPropVal(comp.properties, 'CacheType', '0')
  const cacheMode: LookupCacheMode = cacheRaw === '1' ? 'Partial' : cacheRaw === '2' ? 'None' : 'Full'
  const connTypeRaw = getDfPropVal(comp.properties, 'ConnectionType', '0')
  const connectionType: LookupConnectionType = connTypeRaw === '1' ? 'Cache' : 'OLE DB'
  const noMatchRaw = getDfPropVal(comp.properties, 'NoMatchBehavior', '0')
  const primaryIn = comp.inputDetails?.[0]
  const matchOut = lookupMatchOutput(comp.outputDetails)
  // SSIS stores this on the match output. Recover the choice from an older Varia input
  // only when the native setting is missing, then repair the input on Apply.
  const disposition = matchOut?.errorRowDisposition ?? primaryIn?.errorRowDisposition
  const noMatchBehavior: LookupNoMatchBehavior = noMatchRaw === '1'
    ? 'RedirectRowsToNoMatchOutput'
    : disposition === 'IgnoreFailure'
      ? 'IgnoreFailure'
      : disposition === 'RedirectRow'
        ? 'RedirectRowsToErrorOutput'
        : 'FailComponent'

  const sqlCommand = getDfPropVal(comp.properties, 'SqlCommand') || comp.sqlCommand || ''
  const tableMatch = /^\s*select\s+\*\s+from\s+([^\s;]+)\s*;?\s*$/i.exec(sqlCommand)
  const connName = connectionType === 'Cache' ? 'CacheConnection' : 'OleDbConnection'
  const matchedConn = comp.connections?.find(c => c.name.toLowerCase() === connName.toLowerCase()) ?? comp.connections?.[0]
  const connRef = matchedConn?.connectionManagerRefId
    ?? comp.connectionManagerRef
    ?? ''
  const connId = matchedConn?.connectionManagerId

  const joins: LookupJoinMapping[] = []
  const outputs: LookupOutputMapping[] = []

  if (primaryIn) {
    primaryIn.inputColumns.forEach((col, idx) => {
      const joinCol = getDfPropVal(col.properties, 'JoinToReferenceColumn')
      if (joinCol) {
        joins.push({
          id: `lkp-join-${idx}`,
          inputColumnLineageId: col.lineageId ?? col.name,
          inputColumnName: col.cachedName || col.name,
          lookupColumnName: joinCol
        })
      }
      const copyRef = getDfPropVal(col.properties, 'CopyFromReferenceColumn')
      if (copyRef && col.usageType?.toLowerCase() === 'readwrite') {
        outputs.push({
          id: `lkp-rep-${idx}`,
          lookupColumnName: copyRef,
          mode: 'replace',
          outputAlias: col.cachedName || col.name,
          replaceColumnLineageId: col.lineageId,
          dataType: col.dataType ?? 'wstr',
          ...(col.length !== undefined ? { length: col.length } : {}),
          ...(col.precision !== undefined ? { precision: col.precision } : {}),
          ...(col.scale !== undefined ? { scale: col.scale } : {}),
          ...(col.codePage !== undefined ? { codePage: col.codePage } : {}),
          ...(col.errorRowDisposition ? { errorRowDisposition: col.errorRowDisposition } : {}),
          ...(col.truncationRowDisposition ? { truncationRowDisposition: col.truncationRowDisposition } : {})
        })
      }
    })
  }

  if (matchOut) {
    matchOut.outputColumns.forEach((col, idx) => {
      const copyRef = getDfPropVal(col.properties, 'CopyFromReferenceColumn') || col.name
      outputs.push({
        id: `lkp-add-${idx}`,
        ...(col.id ? { colId: col.id } : {}),
        ...(col.refId ? { refId: col.refId } : {}),
        ...(col.lineageId ? { lineageId: col.lineageId } : {}),
        lookupColumnName: copyRef,
        mode: 'add',
        outputAlias: col.name,
        dataType: col.dataType ?? 'wstr',
        ...(col.length !== undefined ? { length: col.length } : {}),
        ...(col.precision !== undefined ? { precision: col.precision } : {}),
        ...(col.scale !== undefined ? { scale: col.scale } : {}),
        ...(col.codePage !== undefined ? { codePage: col.codePage } : {}),
        ...(col.errorRowDisposition ? { errorRowDisposition: col.errorRowDisposition } : {}),
        ...(col.truncationRowDisposition ? { truncationRowDisposition: col.truncationRowDisposition } : {})
      })
    })
  }

  return {
    name: comp.name,
    description: comp.description ?? '',
    cacheMode,
    connectionType,
    connectionManagerRef: connRef,
    ...(connId ? { connectionManagerId: connId } : {}),
    queryMode: tableMatch && !sqlCommand.includes('\n') ? 'table' : 'sql',
    sqlCommand,
    tableName: tableMatch ? tableMatch[1]! : '',
    noMatchBehavior,
    joins,
    outputs
  }
}

export function applyLookupConfig(comp: SsisDataFlowComponentDto, config: LookupConfig): SsisDataFlowComponentDto {
  const saved = parseLookupConfig(comp)
  const matchOut = lookupMatchOutput(comp.outputDetails)
  const behaviorChanged = config.noMatchBehavior !== saved.noMatchBehavior
  const repairInput = comp.inputDetails?.[0]?.errorRowDisposition !== undefined
  const noMatchCode = config.noMatchBehavior === 'RedirectRowsToNoMatchOutput' ? '1' : '0'
  const withDisposition = (output: SsisDataFlowOutputDetailDto): SsisDataFlowOutputDetailDto => {
    if (!behaviorChanged && (!repairInput || output.errorRowDisposition !== undefined || noMatchCode === '1')) return output
    const { errorRowDisposition: _previous, ...rest } = output
    if (noMatchCode === '1') return rest
    return { ...rest, errorRowDisposition: config.noMatchBehavior === 'RedirectRowsToErrorOutput' ? 'RedirectRow' : config.noMatchBehavior }
  }
  const cleanInput = (input: SsisDataFlowInputDetailDto) => {
    const { errorRowDisposition: _legacy, ...rest } = input
    return rest
  }

  // A saved Lookup can have SQL formatting, connection metadata and column properties
  // outside this editor. Changing only the disposition must leave all of those alone.
  if (JSON.stringify({ ...config, noMatchBehavior: saved.noMatchBehavior }) === JSON.stringify(saved)) {
    if (!behaviorChanged && !repairInput) return comp
    if (matchOut) {
      return {
        ...comp,
        ...(behaviorChanged && noMatchCode !== getDfPropVal(comp.properties, 'NoMatchBehavior') ? { properties: upsertDfProps(comp.properties, {
          NoMatchBehavior: { value: noMatchCode, dataType: 'System.Int32' }
        }) } : {}),
        ...(repairInput ? { inputDetails: comp.inputDetails?.map(cleanInput) } : {}),
        outputDetails: comp.outputDetails?.map(o => o === matchOut ? withDisposition(o) : o)
      }
    }
  }

  const effectiveSql = config.queryMode === 'table' && config.tableName.trim()
    ? `select * from ${config.tableName.trim()}`
    : config.sqlCommand
  const cacheCode = config.cacheMode === 'Partial' ? '1' : config.cacheMode === 'None' ? '2' : '0'
  const connTypeCode = config.connectionType === 'Cache' ? '1' : '0'
  const connName = config.connectionType === 'Cache' ? 'CacheConnection' : 'OleDbConnection'
  const oppositeConnName = config.connectionType === 'Cache' ? 'OleDbConnection' : 'CacheConnection'

  const nextProps = upsertDfProps(comp.properties, {
    CacheType: { value: cacheCode, dataType: 'System.Int32' },
    ConnectionType: { value: connTypeCode, dataType: 'System.Int32' },
    NoMatchBehavior: { value: noMatchCode, dataType: 'System.Int32' },
    SqlCommand: { value: effectiveSql, dataType: 'System.String' }
  })
  const prunedConns = (comp.connections ?? []).filter(c => c.name.toLowerCase() !== oppositeConnName.toLowerCase())
  const nextConns = upsertDfConnection(prunedConns, connName, config.connectionManagerRef, config.connectionManagerId)

  const baseIn = ensureInputDetail(comp)
  const inRef = baseIn.refId || baseIn.id

  const existingInByLid = new Map<string, SsisDataFlowColumnDetailDto[]>()
  for (const col of baseIn.inputColumns) {
    const key = col.lineageId || col.cachedName || col.name
    const arr = existingInByLid.get(key)
    if (arr) arr.push(col)
    else existingInByLid.set(key, [col])
  }

  const joinsByLid = new Map<string, LookupJoinMapping[]>()
  for (const j of config.joins) {
    if (j.inputColumnName.trim() && j.lookupColumnName.trim()) {
      const key = j.inputColumnLineageId || j.inputColumnName
      const list = joinsByLid.get(key)
      if (list) list.push(j)
      else joinsByLid.set(key, [j])
    }
  }
  const repByLid = new Map<string, LookupOutputMapping>()
  for (const o of config.outputs) {
    if (o.mode === 'replace' && o.lookupColumnName.trim()) {
      repByLid.set(o.replaceColumnLineageId || o.outputAlias, o)
    }
  }

  const allKeys = new Set([...joinsByLid.keys(), ...repByLid.keys()])
  const nextInputCols: SsisDataFlowColumnDetailDto[] = []
  const applyLookupColumnFacets = (
    existing: SsisDataFlowColumnDetailDto | undefined,
    dataType: string | undefined,
    source: { readonly length?: number; readonly precision?: number; readonly scale?: number; readonly codePage?: number }
  ): DerivedColumnFacets => {
    const dt = dataType || existing?.dataType
    if (!dt) return {}
    const typeChanged = Boolean(dataType && existing?.dataType && dataType !== existing.dataType)
    if (!typeChanged && existing) {
      return {
        ...(source.length !== undefined ? { length: source.length } : existing.length !== undefined ? { length: existing.length } : {}),
        ...(source.precision !== undefined ? { precision: source.precision } : existing.precision !== undefined ? { precision: existing.precision } : {}),
        ...(source.scale !== undefined ? { scale: source.scale } : existing.scale !== undefined ? { scale: existing.scale } : {}),
        ...(source.codePage !== undefined ? { codePage: source.codePage } : existing.codePage !== undefined ? { codePage: existing.codePage } : {})
      }
    }
    return normalizeDerivedColumnFacets(dt, source)
  }

  const stripUndefinedFacets = (
    col: SsisDataFlowColumnDetailDto,
    facets: DerivedColumnFacets
  ): SsisDataFlowColumnDetailDto => {
    const next: Record<string, unknown> = {
      ...col,
      length: facets.length,
      precision: facets.precision,
      scale: facets.scale,
      codePage: facets.codePage
    }
    if (facets.length === undefined) delete next.length
    if (facets.precision === undefined) delete next.precision
    if (facets.scale === undefined) delete next.scale
    if (facets.codePage === undefined) delete next.codePage
    return next as unknown as SsisDataFlowColumnDetailDto
  }

  // Preserve read-only pass-through input columns that are neither join keys nor replaced columns.
  const preservedPassThroughCols = baseIn.inputColumns.filter(col => {
    const key = col.lineageId || col.cachedName || col.name
    if (allKeys.has(key)) return false
    const hasJoin = getDfPropVal(col.properties, 'JoinToReferenceColumn').trim().length > 0
    const hasCopy = getDfPropVal(col.properties, 'CopyFromReferenceColumn').trim().length > 0
    return !hasJoin && !hasCopy && col.usageType?.toLowerCase() !== 'readwrite'
  })
  nextInputCols.push(...preservedPassThroughCols)

  for (const key of allKeys) {
    const joins = joinsByLid.get(key) ?? []
    const rep = repByLid.get(key)
    const existingList = existingInByLid.get(key) ?? []

    if (joins.length <= 1) {
      const j = joins[0]
      const existing = existingList[0]
      const colName = j?.inputColumnName || rep?.outputAlias || existing?.cachedName || existing?.name || key
      const baseProps = dropDfProps(existing?.properties, ['JoinToReferenceColumn', 'CopyFromReferenceColumn'])
      const propUpdates: Record<string, { readonly value: string; readonly dataType: string }> = {}
      if (j) propUpdates.JoinToReferenceColumn = { value: j.lookupColumnName.trim(), dataType: 'System.String' }
      if (rep) propUpdates.CopyFromReferenceColumn = { value: rep.lookupColumnName.trim(), dataType: 'System.String' }
      const colRef = existing?.refId || `${inRef}.Columns[${colName}]`
      const baseCol: SsisDataFlowColumnDetailDto = {
        ...(existing ?? {}),
        id: existing?.id || colRef,
        refId: colRef,
        name: colName,
        cachedName: existing?.cachedName || colName,
        lineageId: key,
        ...(rep?.dataType ? { dataType: rep.dataType } : {}),
        ...(rep?.errorRowDisposition ? { errorRowDisposition: rep.errorRowDisposition } : {}),
        ...(rep?.truncationRowDisposition ? { truncationRowDisposition: rep.truncationRowDisposition } : {}),
        usageType: rep ? 'readWrite' : 'readOnly',
        properties: upsertDfProps(baseProps, propUpdates)
      }
      nextInputCols.push(rep ? stripUndefinedFacets(baseCol, applyLookupColumnFacets(existing, rep.dataType, rep)) : baseCol)
    } else {
      const usedExisting = new Set<SsisDataFlowColumnDetailDto>()
      const matchedByJoin: (SsisDataFlowColumnDetailDto | undefined)[] = joins.map(j => {
        const targetRef = j.lookupColumnName.trim().toLowerCase()
        const exact = existingList.find(c => !usedExisting.has(c) && getDfPropVal(c.properties, 'JoinToReferenceColumn').toLowerCase() === targetRef)
        if (exact) usedExisting.add(exact)
        return exact
      })
      for (let i = 0; i < joins.length; i++) {
        if (!matchedByJoin[i]) {
          const fallback = existingList.find(c => !usedExisting.has(c))
          if (fallback) {
            usedExisting.add(fallback)
            matchedByJoin[i] = fallback
          }
        }
      }
      const usedRefs = new Set<string>()
      joins.forEach((j, idx) => {
        const existing = matchedByJoin[idx]
        const attachRep = idx === 0 ? rep : undefined
        const colName = j.inputColumnName || attachRep?.outputAlias || existing?.cachedName || existing?.name || key
        const baseProps = dropDfProps(existing?.properties, ['JoinToReferenceColumn', 'CopyFromReferenceColumn'])
        const propUpdates: Record<string, { readonly value: string; readonly dataType: string }> = {
          JoinToReferenceColumn: { value: j.lookupColumnName.trim(), dataType: 'System.String' }
        }
        if (attachRep) propUpdates.CopyFromReferenceColumn = { value: attachRep.lookupColumnName.trim(), dataType: 'System.String' }
        let colRef = existing?.refId || (idx === 0 ? `${inRef}.Columns[${colName}]` : `${inRef}.Columns[${colName}_${idx + 1}]`)
        if (usedRefs.has(colRef)) {
          let suffix = idx + 1
          while (usedRefs.has(`${inRef}.Columns[${colName}_${suffix}]`)) suffix++
          colRef = `${inRef}.Columns[${colName}_${suffix}]`
        }
        usedRefs.add(colRef)
        const baseCol: SsisDataFlowColumnDetailDto = {
          ...(existing ?? {}),
          id: existing?.id && !usedRefs.has(`id:${existing.id}`) ? existing.id : colRef,
          refId: colRef,
          name: colName,
          cachedName: existing?.cachedName || colName,
          lineageId: key,
          ...(attachRep?.dataType ? { dataType: attachRep.dataType } : {}),
          ...(attachRep?.errorRowDisposition ? { errorRowDisposition: attachRep.errorRowDisposition } : {}),
          ...(attachRep?.truncationRowDisposition ? { truncationRowDisposition: attachRep.truncationRowDisposition } : {}),
          usageType: attachRep ? 'readWrite' : 'readOnly',
          properties: upsertDfProps(baseProps, propUpdates)
        }
        nextInputCols.push(attachRep ? stripUndefinedFacets(baseCol, applyLookupColumnFacets(existing, attachRep.dataType, attachRep)) : baseCol)
        if (existing?.id) usedRefs.add(`id:${existing.id}`)
      })
    }
  }

  const updatedIn: SsisDataFlowInputDetailDto = {
    ...cleanInput(baseIn),
    inputColumns: nextInputCols
  }

  const endpoint = lookupMatchOutput(comp.outputs)
  const baseMatchOut = matchOut ?? ensurePrimaryOutputDetail({
    ...comp, displayLabel: 'Lookup Match', outputDetails: [], outputs: endpoint ? [endpoint] : []
  })
  const outRef = baseMatchOut.refId || baseMatchOut.id

  const existingMatchByLid = new Map<string, SsisDataFlowColumnDetailDto>()
  const existingMatchById = new Map<string, SsisDataFlowColumnDetailDto>()
  const existingMatchByName = new Map<string, SsisDataFlowColumnDetailDto>()
  for (const col of baseMatchOut.outputColumns) {
    if (col.lineageId) existingMatchByLid.set(col.lineageId, col)
    if (col.id) existingMatchById.set(col.id, col)
    existingMatchByName.set(col.name.toLowerCase(), col)
  }

  const nextMatchCols: SsisDataFlowColumnDetailDto[] = config.outputs
    .filter(o => o.mode === 'add' && o.lookupColumnName.trim().length > 0)
    .map(o => {
      const alias = (o.outputAlias.trim() || o.lookupColumnName.trim())
      const existing = (o.lineageId ? existingMatchByLid.get(o.lineageId) : undefined)
        ?? (o.colId ? existingMatchById.get(o.colId) : undefined)
        ?? existingMatchByName.get(alias.toLowerCase())
      const fallbackRef = `${outRef}.Columns[${alias}]`
      const colRef = o.refId || existing?.refId || fallbackRef
      const nextColProps = upsertDfProps(existing?.properties, {
        CopyFromReferenceColumn: { value: o.lookupColumnName.trim(), dataType: 'System.String' }
      })
      const nextDataType = o.dataType || existing?.dataType || 'wstr'
      const facets = applyLookupColumnFacets(existing, nextDataType, o)
      const nextErrDisp = o.errorRowDisposition ?? existing?.errorRowDisposition
      const nextTruncDisp = o.truncationRowDisposition ?? existing?.truncationRowDisposition
      return stripUndefinedFacets({
        ...(existing ?? {}),
        id: o.colId || existing?.id || colRef,
        refId: colRef,
        name: alias,
        lineageId: o.lineageId || existing?.lineageId || colRef,
        dataType: nextDataType,
        ...(nextErrDisp ? { errorRowDisposition: nextErrDisp } : {}),
        ...(nextTruncDisp ? { truncationRowDisposition: nextTruncDisp } : {}),
        properties: nextColProps
      }, facets)
    })

  const updatedMatchOut: SsisDataFlowOutputDetailDto = {
    ...withDisposition(baseMatchOut),
    outputColumns: nextMatchCols
  }

  const nextName = config.name.trim() || comp.name
  const nextColumns: SsisDataFlowColumnDto[] = [
    ...comp.columns.filter(c => c.isErrorColumn),
    ...nextMatchCols.map(c => ({
      lineageId: c.lineageId || c.name,
      name: c.name,
      dataType: c.dataType,
      ...(c.length !== undefined ? { length: c.length } : {}),
      ...(c.precision !== undefined ? { precision: c.precision } : {}),
      ...(c.scale !== undefined ? { scale: c.scale } : {}),
      ...(c.codePage !== undefined ? { codePage: c.codePage } : {}),
      formattedType: formatColType(c.dataType, c.length, c.precision, c.scale),
      componentId: comp.id,
      componentName: nextName,
      originComponentId: comp.id,
      originComponentName: nextName,
      isErrorColumn: false,
      isRenamed: false,
      hasBrokenLineage: false
    }))
  ]

  return {
    ...comp,
    name: nextName,
    ...(config.description ? { description: config.description } : { description: undefined }),
    connectionManagerRef: config.connectionManagerRef || undefined,
    sqlCommand: effectiveSql || undefined,
    properties: nextProps,
    connections: nextConns,
    inputDetails: [updatedIn, ...(comp.inputDetails?.slice(1) ?? [])],
    outputDetails: matchOut
      ? comp.outputDetails?.map(o => o === matchOut ? updatedMatchOut : o)
      : [updatedMatchOut, ...(comp.outputDetails ?? [])],
    columns: nextColumns
  }
}

// ============================================================================
// 5C. Conditional Split Codec
// ============================================================================

export interface ConditionalSplitBranch {
  readonly id: string
  readonly refId?: string
  readonly outputName: string
  readonly condition: string
}

export interface ConditionalSplitConfig {
  readonly name: string
  readonly description: string
  readonly branches: readonly ConditionalSplitBranch[]
  readonly defaultOutputName: string
  readonly defaultOutputId?: string
  readonly defaultOutputRefId?: string
}

export function parseConditionalSplitConfig(comp: SsisDataFlowComponentDto): ConditionalSplitConfig {
  const outputs = comp.outputDetails ?? []
  const defaultOut = outputs.find(o => !o.isErrorOut && getDfPropVal(o.properties, 'IsDefaultOut').toLowerCase() === 'true')
  const branchOutputs = outputs
    .filter(o => !o.isErrorOut && o !== defaultOut)
    .map((o, idx) => ({
      output: o,
      order: Number.parseInt(getDfPropVal(o.properties, 'EvaluationOrder', String(idx)), 10)
    }))
    .sort((a, b) => (Number.isFinite(a.order) ? a.order : 0) - (Number.isFinite(b.order) ? b.order : 0))

  return {
    name: comp.name,
    description: comp.description ?? '',
    branches: branchOutputs.map(({ output }, idx) => ({
      id: output.id || `cs-branch-${idx}`,
      refId: output.refId,
      outputName: output.name,
      condition: getDfPropVal(output.properties, 'FriendlyExpression') || getDfPropVal(output.properties, 'Expression')
    })),
    defaultOutputName: defaultOut?.name ?? 'Conditional Split Default Output',
    defaultOutputId: defaultOut?.id,
    defaultOutputRefId: defaultOut?.refId
  }
}

export function applyConditionalSplitConfig(
  comp: SsisDataFlowComponentDto,
  config: ConditionalSplitConfig
): SsisDataFlowComponentDto {
  const compRef = comp.refId || comp.id
  const syncInputId = comp.inputs[0]?.refId ?? comp.inputs[0]?.id ?? `${compRef}.Inputs[Conditional Split Input]`
  const existingOutputs = comp.outputDetails ?? []
  const errorOutputs = existingOutputs.filter(o => o.isErrorOut)
  const existingDefault = existingOutputs.find(o => !o.isErrorOut && getDfPropVal(o.properties, 'IsDefaultOut').toLowerCase() === 'true')
  const existingById = new Map<string, SsisDataFlowOutputDetailDto>()
  const existingByRefId = new Map<string, SsisDataFlowOutputDetailDto>()
  for (const out of existingOutputs) {
    if (out.isErrorOut || out === existingDefault) continue
    if (out.id) existingById.set(out.id, out)
    if (out.refId) existingByRefId.set(out.refId, out)
  }

  const branchOutputs: SsisDataFlowOutputDetailDto[] = config.branches
    .filter(b => b.outputName.trim().length > 0)
    .map((b, idx) => {
      const name = b.outputName.trim()
      const existing = (b.refId ? existingByRefId.get(b.refId) : undefined)
        ?? (b.id ? existingById.get(b.id) : undefined)
      const refId = existing?.refId || b.refId || `${compRef}.Outputs[${name}]`
      const id = existing?.id || refId
      const exprs = resolvePreservedExpression(existing?.properties, b.condition)
      const nextProps = upsertDfProps(existing?.properties, {
        Expression: { value: exprs.expression, dataType: 'System.String' },
        FriendlyExpression: { value: exprs.friendlyExpression, dataType: 'System.String' },
        EvaluationOrder: { value: String(idx), dataType: 'System.Int32' }
      })
      return {
        ...(existing ?? {}),
        id,
        refId,
        name,
        isErrorOut: false,
        synchronousInputId: existing?.synchronousInputId || syncInputId,
        exclusionGroup: existing?.exclusionGroup ?? 1,
        properties: nextProps,
        outputColumns: existing?.outputColumns ?? [],
        externalMetadataColumns: existing?.externalMetadataColumns ?? []
      }
    })

  const defaultName = config.defaultOutputName.trim() || 'Conditional Split Default Output'
  const defaultRefId = config.defaultOutputRefId || existingDefault?.refId || `${compRef}.Outputs[${defaultName}]`
  const defaultId = config.defaultOutputId || existingDefault?.id || defaultRefId
  const defaultProps = upsertDfProps(existingDefault?.properties, {
    IsDefaultOut: { value: 'true', dataType: 'System.Boolean' }
  })
  const defaultOutput: SsisDataFlowOutputDetailDto = {
    ...(existingDefault ?? {}),
    id: defaultId,
    refId: defaultRefId,
    name: defaultName,
    isErrorOut: false,
    synchronousInputId: existingDefault?.synchronousInputId || syncInputId,
    exclusionGroup: existingDefault?.exclusionGroup ?? 1,
    properties: defaultProps,
    outputColumns: existingDefault?.outputColumns ?? [],
    externalMetadataColumns: existingDefault?.externalMetadataColumns ?? []
  }

  const allOutputs = [...branchOutputs, defaultOutput, ...errorOutputs]

  return {
    ...comp,
    name: config.name.trim() || comp.name,
    ...(config.description ? { description: config.description } : { description: undefined }),
    outputs: allOutputs.map(o => ({
      id: o.id,
      refId: o.refId || o.id,
      name: o.name,
      isErrorOut: o.isErrorOut,
      ...(o.synchronousInputId ? { synchronousInputId: o.synchronousInputId } : {}),
      columnCount: o.outputColumns.length
    })),
    outputDetails: allOutputs
  }
}

// ============================================================================
// 5D. OLE DB Source & OLE DB Destination Codecs
// ============================================================================

export const oleDbSourceAccessModes = [
  'OpenRowset',
  'OpenRowsetFromVariable',
  'SqlCommand',
  'SqlCommandFromVariable'
] as const
export type OleDbSourceAccessMode = typeof oleDbSourceAccessModes[number]

export interface OleDbSourceConfig {
  readonly name: string
  readonly description: string
  readonly connectionManagerRef: string
  readonly connectionManagerId?: string
  readonly accessMode: OleDbSourceAccessMode
  readonly openRowset: string
  readonly openRowsetVariable: string
  readonly sqlCommand: string
  readonly sqlCommandVariable: string
  readonly commandTimeout: number
  readonly outputColumns: readonly SsisDataFlowColumnDetailDto[]
}

function parseOleDbSourceAccessMode(raw: string): OleDbSourceAccessMode {
  if (raw === '1') return 'OpenRowsetFromVariable'
  if (raw === '2') return 'SqlCommand'
  if (raw === '3') return 'SqlCommandFromVariable'
  return 'OpenRowset'
}

function serializeOleDbSourceAccessMode(mode: OleDbSourceAccessMode): string {
  if (mode === 'OpenRowsetFromVariable') return '1'
  if (mode === 'SqlCommand') return '2'
  if (mode === 'SqlCommandFromVariable') return '3'
  return '0'
}

export function parseOleDbSourceConfig(comp: SsisDataFlowComponentDto): OleDbSourceConfig {
  const accessRaw = getDfPropVal(comp.properties, 'AccessMode', comp.sqlCommand ? '2' : '0')
  const timeoutRaw = Number.parseInt(getDfPropVal(comp.properties, 'CommandTimeout', '0'), 10)
  const primaryOut = ensurePrimaryOutputDetail(comp)
  return {
    name: comp.name,
    description: comp.description ?? '',
    connectionManagerRef: comp.connections?.[0]?.connectionManagerRefId ?? comp.connectionManagerRef ?? '',
    ...(comp.connections?.[0]?.connectionManagerId ? { connectionManagerId: comp.connections[0].connectionManagerId } : {}),
    accessMode: parseOleDbSourceAccessMode(accessRaw),
    openRowset: getDfPropVal(comp.properties, 'OpenRowset') || comp.openRowset || '',
    openRowsetVariable: getDfPropVal(comp.properties, 'OpenRowsetVariable'),
    sqlCommand: getDfPropVal(comp.properties, 'SqlCommand') || comp.sqlCommand || '',
    sqlCommandVariable: getDfPropVal(comp.properties, 'SqlCommandVariable'),
    commandTimeout: Number.isFinite(timeoutRaw) && timeoutRaw >= 0 ? timeoutRaw : 0,
    outputColumns: primaryOut.outputColumns
  }
}

export function applyOleDbSourceConfig(comp: SsisDataFlowComponentDto, config: OleDbSourceConfig): SsisDataFlowComponentDto {
  const nextProps = upsertDfProps(comp.properties, {
    AccessMode: { value: serializeOleDbSourceAccessMode(config.accessMode), dataType: 'System.Int32' },
    OpenRowset: { value: config.openRowset, dataType: 'System.String' },
    OpenRowsetVariable: { value: config.openRowsetVariable, dataType: 'System.String' },
    SqlCommand: { value: config.sqlCommand, dataType: 'System.String' },
    SqlCommandVariable: { value: config.sqlCommandVariable, dataType: 'System.String' },
    CommandTimeout: { value: String(Math.max(0, Math.floor(config.commandTimeout))), dataType: 'System.Int32' }
  })
  const nextConns = upsertDfConnection(comp.connections, 'OleDbConnection', config.connectionManagerRef, config.connectionManagerId)
  const baseOut = ensurePrimaryOutputDetail(comp)
  const otherOutputs = (comp.outputDetails ?? []).filter(o => o.id !== baseOut.id)
  const updatedOut: SsisDataFlowOutputDetailDto = { ...baseOut, outputColumns: config.outputColumns }

  return {
    ...comp,
    name: config.name.trim() || comp.name,
    ...(config.description ? { description: config.description } : { description: undefined }),
    connectionManagerRef: config.connectionManagerRef || undefined,
    openRowset: config.openRowset || undefined,
    sqlCommand: config.sqlCommand || undefined,
    properties: nextProps,
    connections: nextConns,
    outputDetails: [updatedOut, ...otherOutputs]
  }
}

export const oleDbDestAccessModes = [
  'OpenRowset',
  'OpenRowsetFromVariable',
  'SqlCommand',
  'FastLoad',
  'OpenRowsetFromVariableFastLoad'
] as const
export type OleDbDestAccessMode = typeof oleDbDestAccessModes[number]

function parseOleDbDestAccessMode(raw: string): OleDbDestAccessMode {
  if (raw === '0') return 'OpenRowset'
  if (raw === '1') return 'OpenRowsetFromVariable'
  if (raw === '2') return 'SqlCommand'
  if (raw === '4') return 'OpenRowsetFromVariableFastLoad'
  return 'FastLoad'
}

function serializeOleDbDestAccessMode(mode: OleDbDestAccessMode): string {
  if (mode === 'OpenRowset') return '0'
  if (mode === 'OpenRowsetFromVariable') return '1'
  if (mode === 'SqlCommand') return '2'
  if (mode === 'OpenRowsetFromVariableFastLoad') return '4'
  return '3'
}

export interface DestinationColumnMapping {
  readonly id: string
  readonly inputColumnLineageId: string
  readonly inputColumnName: string
  readonly externalColumnId: string
  readonly externalColumnName: string
}

export interface OleDbDestinationConfig {
  readonly name: string
  readonly description: string
  readonly connectionManagerRef: string
  readonly connectionManagerId?: string
  readonly accessMode: OleDbDestAccessMode
  readonly openRowset: string
  readonly openRowsetVariable?: string
  readonly sqlCommand?: string
  readonly commandTimeout: number
  readonly fastLoadKeepIdentity: boolean
  readonly fastLoadKeepNulls: boolean
  readonly fastLoadTableLock: boolean
  readonly fastLoadCheckConstraints: boolean
  readonly fastLoadRowsPerBatch: string
  readonly fastLoadMaxInsertCommitSize: number
  readonly mappings: readonly DestinationColumnMapping[]
  readonly externalColumns: readonly SsisDataFlowColumnDetailDto[]
}

export function parseFastLoadOptions(raw: string): {
  readonly tableLock: boolean
  readonly checkConstraints: boolean
  readonly rowsPerBatch: string
  readonly extraTokens: readonly string[]
} {
  let tableLock = false
  let checkConstraints = false
  let rowsPerBatch = ''
  const extraTokens: string[] = []
  for (const part of raw.split(',').map(p => p.trim()).filter(Boolean)) {
    const upper = part.toUpperCase()
    if (upper === 'TABLOCK') tableLock = true
    else if (upper === 'CHECK_CONSTRAINTS') checkConstraints = true
    else if (upper.startsWith('ROWS_PER_BATCH')) {
      const m = /=\s*(\d+)/.exec(part)
      if (m) rowsPerBatch = m[1]!
    } else {
      extraTokens.push(part)
    }
  }
  return { tableLock, checkConstraints, rowsPerBatch, extraTokens }
}

export function serializeFastLoadOptions(opts: {
  readonly tableLock: boolean
  readonly checkConstraints: boolean
  readonly rowsPerBatch: string
  readonly extraTokens?: readonly string[]
}): string {
  const parts: string[] = []
  if (opts.tableLock) parts.push('TABLOCK')
  if (opts.checkConstraints) parts.push('CHECK_CONSTRAINTS')
  const rpb = Number.parseInt(opts.rowsPerBatch.trim(), 10)
  if (Number.isFinite(rpb) && rpb > 0) parts.push(`ROWS_PER_BATCH = ${rpb}`)
  if (opts.extraTokens) parts.push(...opts.extraTokens)
  return parts.join(',')
}

// Imported mappings may use either ID. Display an exact match first, but Auto-Map
// needs an unambiguous match in the local engine's case-insensitive lookup.
export function destinationColumnReferences(columns: readonly SsisDataFlowColumnDetailDto[]) {
  type Index = Map<string, SsisDataFlowColumnDetailDto | undefined>
  const exact: Index = new Map(), folded: Index = new Map()
  const add = (index: Index, key: string, column: SsisDataFlowColumnDetailDto) => {
    if (!index.has(key)) index.set(key, column)
    else if (index.get(key) !== column) index.set(key, undefined)
  }
  for (const column of columns) {
    for (const id of [column.refId || column.id || column.name, column.id]) {
      if (!id) continue
      add(exact, id, column)
      add(folded, id.toLowerCase(), column)
    }
  }
  const unambiguous = (id: string) => folded.get(id.toLowerCase())
  return { unambiguous, resolve: (id: string) => exact.get(id) ?? unambiguous(id) }
}

function mergeDestinationInputColumns(
  baseIn: SsisDataFlowInputDetailDto,
  mappings: readonly DestinationColumnMapping[],
  externalColumns: readonly SsisDataFlowColumnDetailDto[]
): { readonly inputColumns: readonly SsisDataFlowColumnDetailDto[]; readonly externalMetadataColumns: readonly SsisDataFlowColumnDetailDto[] } {
  const inRef = baseIn.refId || baseIn.id
  const existingByLid = new Map<string, SsisDataFlowColumnDetailDto>()
  const existingByName = new Map<string, SsisDataFlowColumnDetailDto | undefined>()
  const usedRefs = new Set<string>()
  for (const col of baseIn.inputColumns) {
    if (col.refId) usedRefs.add(col.refId.toLowerCase())
    if (col.id) usedRefs.add(col.id.toLowerCase())
    if (col.lineageId) existingByLid.set(col.lineageId, col)
    const key = (col.cachedName || col.name).toLowerCase()
    existingByName.set(key, existingByName.has(key) ? undefined : col)
  }
  // Reserve existing input identities for their lineage. A case-folded name alone cannot
  // distinguish e.g. ID and id, or two columns from a merge with the same cached name.
  const mappedNames = new Set<string>()
  for (const mapping of mappings) {
    const key = mapping.inputColumnName.trim().toLowerCase()
    if (mappedNames.has(key)) existingByName.delete(key)
    mappedNames.add(key)
    const claimed = existingByLid.get(mapping.inputColumnLineageId)
    if (claimed) existingByName.delete((claimed.cachedName || claimed.name).toLowerCase())
  }

  const extCols: SsisDataFlowColumnDetailDto[] = [...externalColumns]
  const nextInputCols: SsisDataFlowColumnDetailDto[] = mappings
    .filter(m => m.inputColumnName.trim() && m.externalColumnName.trim())
    .map(m => {
      // Only a manually entered destination name needs an ID. Preserve imported references even if stale.
      let extRef = m.externalColumnId
      if (!extRef) {
        const extName = m.externalColumnName.trim()
        const matched = extCols.find(c => c.name === extName) ?? extCols.find(c => c.name.toLowerCase() === extName.toLowerCase())
        extRef = matched?.refId || matched?.id || `${inRef}.ExternalColumns[${extName}]`
        if (!matched) extCols.push({ id: extRef, refId: extRef, name: extName })
      }
      const inColName = m.inputColumnName.trim()
      const existing = (m.inputColumnLineageId ? existingByLid.get(m.inputColumnLineageId) : undefined)
        ?? existingByName.get(inColName.toLowerCase())
      let colRef = existing?.refId || `${inRef}.Columns[${inColName}]`
      if (!existing?.refId && existing?.id !== colRef) {
        // Use the same suffixes as DataFlowNativeMetadata.AllocateRef, regardless of input order.
        for (let n = 1; usedRefs.has(colRef.toLowerCase()); n++) colRef = `${inRef}.Columns[${inColName}_${n}]`
        usedRefs.add(colRef.toLowerCase())
      }
      return {
        ...(existing ?? {}),
        id: existing?.id || colRef,
        refId: colRef,
        name: inColName,
        cachedName: inColName,
        lineageId: m.inputColumnLineageId || existing?.lineageId || inColName,
        externalMetadataColumnId: extRef
      }
    })
  return { inputColumns: nextInputCols, externalMetadataColumns: extCols }
}

/** The fields that identify the target whose columns a destination carries. */
export function oleDbDestinationTarget(comp: SsisDataFlowComponentDto) {
  const accessRaw = getDfPropVal(comp.properties, 'AccessMode', '3')
  return {
    connectionManagerRef: comp.connections?.[0]?.connectionManagerRefId ?? comp.connectionManagerRef ?? '',
    ...(comp.connections?.[0]?.connectionManagerId ? { connectionManagerId: comp.connections[0].connectionManagerId } : {}),
    accessMode: parseOleDbDestAccessMode(accessRaw),
    openRowset: getDfPropVal(comp.properties, 'OpenRowset') || comp.openRowset || '',
    openRowsetVariable: getDfPropVal(comp.properties, 'OpenRowsetVariable'),
    sqlCommand: getDfPropVal(comp.properties, 'SqlCommand') || comp.sqlCommand || ''
  }
}

export type OleDbDestinationTarget = ReturnType<typeof oleDbDestinationTarget>

export function parseOleDbDestinationConfig(comp: SsisDataFlowComponentDto): OleDbDestinationConfig {
  const timeoutRaw = Number.parseInt(getDfPropVal(comp.properties, 'CommandTimeout', '0'), 10)
  const commitRaw = Number.parseInt(getDfPropVal(comp.properties, 'FastLoadMaxInsertCommitSize', '2147483647'), 10)
  const flOpts = parseFastLoadOptions(getDfPropVal(comp.properties, 'FastLoadOptions', 'TABLOCK,CHECK_CONSTRAINTS'))
  const baseIn = ensureInputDetail(comp)
  const references = destinationColumnReferences(baseIn.externalMetadataColumns)

  const mappings: DestinationColumnMapping[] = baseIn.inputColumns.map((col, idx) => {
    const ext = col.externalMetadataColumnId ? references.resolve(col.externalMetadataColumnId) : undefined
    return {
      id: `od-map-${idx}`,
      inputColumnLineageId: col.lineageId ?? col.name,
      inputColumnName: col.cachedName || col.name,
      externalColumnId: col.externalMetadataColumnId ?? '',
      externalColumnName: ext?.name ?? (col.externalMetadataColumnId ? col.externalMetadataColumnId.replace(/^.*\[([^\]]+)\]$/, '$1') : '')
    }
  })

  return {
    name: comp.name,
    description: comp.description ?? '',
    ...oleDbDestinationTarget(comp),
    commandTimeout: Number.isFinite(timeoutRaw) && timeoutRaw >= 0 ? timeoutRaw : 0,
    fastLoadKeepIdentity: getDfPropVal(comp.properties, 'FastLoadKeepIdentity', 'false').toLowerCase() === 'true',
    fastLoadKeepNulls: getDfPropVal(comp.properties, 'FastLoadKeepNulls', 'false').toLowerCase() === 'true',
    fastLoadTableLock: flOpts.tableLock,
    fastLoadCheckConstraints: flOpts.checkConstraints,
    fastLoadRowsPerBatch: flOpts.rowsPerBatch,
    fastLoadMaxInsertCommitSize: Number.isFinite(commitRaw) && commitRaw >= 0 ? commitRaw : 2147483647,
    mappings,
    externalColumns: baseIn.externalMetadataColumns
  }
}

export function applyOleDbDestinationConfig(
  comp: SsisDataFlowComponentDto,
  config: OleDbDestinationConfig
): SsisDataFlowComponentDto {
  const prevExtra = parseFastLoadOptions(getDfPropVal(comp.properties, 'FastLoadOptions')).extraTokens
  const fastLoadOptions = serializeFastLoadOptions({
    tableLock: config.fastLoadTableLock,
    checkConstraints: config.fastLoadCheckConstraints,
    rowsPerBatch: config.fastLoadRowsPerBatch,
    extraTokens: prevExtra
  })

  const propUpdates: Record<string, { readonly value: string | undefined; readonly dataType?: string }> = {
    AccessMode: { value: serializeOleDbDestAccessMode(config.accessMode), dataType: 'System.Int32' },
    OpenRowset: { value: config.openRowset, dataType: 'System.String' },
    CommandTimeout: { value: String(Math.max(0, Math.floor(config.commandTimeout))), dataType: 'System.Int32' },
    FastLoadKeepIdentity: { value: config.fastLoadKeepIdentity ? 'true' : 'false', dataType: 'System.Boolean' },
    FastLoadKeepNulls: { value: config.fastLoadKeepNulls ? 'true' : 'false', dataType: 'System.Boolean' },
    FastLoadOptions: { value: fastLoadOptions, dataType: 'System.String' },
    FastLoadMaxInsertCommitSize: { value: String(Math.max(0, Math.floor(config.fastLoadMaxInsertCommitSize))), dataType: 'System.Int32' }
  }
  const needsRowsetVar = config.accessMode === 'OpenRowsetFromVariable'
    || config.accessMode === 'OpenRowsetFromVariableFastLoad'
    || Boolean(findDfProp(comp.properties, 'OpenRowsetVariable'))
    || Boolean(config.openRowsetVariable)
  if (config.openRowsetVariable !== undefined && needsRowsetVar) {
    propUpdates.OpenRowsetVariable = { value: config.openRowsetVariable, dataType: 'System.String' }
  }
  const needsSqlCmd = config.accessMode === 'SqlCommand'
    || Boolean(findDfProp(comp.properties, 'SqlCommand'))
    || Boolean(config.sqlCommand)
  if (config.sqlCommand !== undefined && needsSqlCmd) {
    propUpdates.SqlCommand = { value: config.sqlCommand, dataType: 'System.String' }
  }

  const nextProps = upsertDfProps(comp.properties, propUpdates)
  const nextConns = upsertDfConnection(comp.connections, 'OleDbConnection', config.connectionManagerRef, config.connectionManagerId)
  const baseIn = ensureInputDetail(comp)
  const merged = mergeDestinationInputColumns(baseIn, config.mappings, config.externalColumns)

  const updatedIn: SsisDataFlowInputDetailDto = {
    ...baseIn,
    inputColumns: merged.inputColumns,
    externalMetadataColumns: merged.externalMetadataColumns
  }

  const nextSqlCommand = config.sqlCommand !== undefined
    ? (config.sqlCommand || undefined)
    : comp.sqlCommand

  return {
    ...comp,
    name: config.name.trim() || comp.name,
    ...(config.description ? { description: config.description } : { description: undefined }),
    connectionManagerRef: config.connectionManagerRef || undefined,
    openRowset: config.openRowset || undefined,
    sqlCommand: nextSqlCommand,
    properties: nextProps,
    connections: nextConns,
    inputDetails: [updatedIn, ...(comp.inputDetails?.slice(1) ?? [])]
  }
}

// ============================================================================
// 5E. Flat File Source & Flat File Destination Codecs
// ============================================================================

export interface FlatFileSourceConfig {
  readonly name: string
  readonly description: string
  readonly connectionManagerRef: string
  readonly connectionManagerId?: string
  readonly retainNulls: boolean
  readonly fileNameColumnName: string
  readonly outputColumns: readonly SsisDataFlowColumnDetailDto[]
}

export function parseFlatFileSourceConfig(comp: SsisDataFlowComponentDto): FlatFileSourceConfig {
  const primaryOut = ensurePrimaryOutputDetail(comp)
  return {
    name: comp.name,
    description: comp.description ?? '',
    connectionManagerRef: comp.connections?.[0]?.connectionManagerRefId ?? comp.connectionManagerRef ?? '',
    ...(comp.connections?.[0]?.connectionManagerId ? { connectionManagerId: comp.connections[0].connectionManagerId } : {}),
    retainNulls: getDfPropVal(comp.properties, 'RetainNulls', 'false').toLowerCase() === 'true',
    fileNameColumnName: getDfPropVal(comp.properties, 'FileNameColumnName'),
    outputColumns: primaryOut.outputColumns
  }
}

export function applyFlatFileSourceConfig(comp: SsisDataFlowComponentDto, config: FlatFileSourceConfig): SsisDataFlowComponentDto {
  const nextProps = upsertDfProps(comp.properties, {
    RetainNulls: { value: config.retainNulls ? 'true' : 'false', dataType: 'System.Boolean' },
    FileNameColumnName: { value: config.fileNameColumnName, dataType: 'System.String' }
  })
  const nextConns = upsertDfConnection(comp.connections, 'FlatFileConnection', config.connectionManagerRef, config.connectionManagerId)
  const baseOut = ensurePrimaryOutputDetail(comp)
  const otherOutputs = (comp.outputDetails ?? []).filter(o => o.id !== baseOut.id)
  const updatedOut: SsisDataFlowOutputDetailDto = { ...baseOut, outputColumns: config.outputColumns }

  return {
    ...comp,
    name: config.name.trim() || comp.name,
    ...(config.description ? { description: config.description } : { description: undefined }),
    connectionManagerRef: config.connectionManagerRef || undefined,
    properties: nextProps,
    connections: nextConns,
    outputDetails: [updatedOut, ...otherOutputs]
  }
}

export interface FlatFileDestinationConfig {
  readonly name: string
  readonly description: string
  readonly connectionManagerRef: string
  readonly connectionManagerId?: string
  readonly overwrite: boolean
  readonly header: string
  readonly mappings: readonly DestinationColumnMapping[]
  readonly externalColumns: readonly SsisDataFlowColumnDetailDto[]
}

export function parseFlatFileDestinationConfig(comp: SsisDataFlowComponentDto): FlatFileDestinationConfig {
  const baseIn = ensureInputDetail(comp)
  const references = destinationColumnReferences(baseIn.externalMetadataColumns)
  const mappings: DestinationColumnMapping[] = baseIn.inputColumns.map((col, idx) => {
    const ext = col.externalMetadataColumnId ? references.resolve(col.externalMetadataColumnId) : undefined
    return {
      id: `ff-map-${idx}`,
      inputColumnLineageId: col.lineageId ?? col.name,
      inputColumnName: col.cachedName || col.name,
      externalColumnId: col.externalMetadataColumnId ?? '',
      externalColumnName: ext?.name ?? (col.externalMetadataColumnId ? col.externalMetadataColumnId.replace(/^.*\[([^\]]+)\]$/, '$1') : '')
    }
  })

  return {
    name: comp.name,
    description: comp.description ?? '',
    connectionManagerRef: comp.connections?.[0]?.connectionManagerRefId ?? comp.connectionManagerRef ?? '',
    ...(comp.connections?.[0]?.connectionManagerId ? { connectionManagerId: comp.connections[0].connectionManagerId } : {}),
    overwrite: getDfPropVal(comp.properties, 'Overwrite', 'true').toLowerCase() !== 'false',
    header: getDfPropVal(comp.properties, 'Header'),
    mappings,
    externalColumns: baseIn.externalMetadataColumns
  }
}

export function applyFlatFileDestinationConfig(
  comp: SsisDataFlowComponentDto,
  config: FlatFileDestinationConfig
): SsisDataFlowComponentDto {
  const nextProps = upsertDfProps(comp.properties, {
    Overwrite: { value: config.overwrite ? 'true' : 'false', dataType: 'System.Boolean' },
    Header: { value: config.header, dataType: 'System.String' }
  })
  const nextConns = upsertDfConnection(comp.connections, 'FlatFileConnection', config.connectionManagerRef, config.connectionManagerId)
  const baseIn = ensureInputDetail(comp)
  const merged = mergeDestinationInputColumns(baseIn, config.mappings, config.externalColumns)

  const updatedIn: SsisDataFlowInputDetailDto = {
    ...baseIn,
    inputColumns: merged.inputColumns,
    externalMetadataColumns: merged.externalMetadataColumns
  }

  return {
    ...comp,
    name: config.name.trim() || comp.name,
    ...(config.description ? { description: config.description } : { description: undefined }),
    connectionManagerRef: config.connectionManagerRef || undefined,
    properties: nextProps,
    connections: nextConns,
    inputDetails: [updatedIn, ...(comp.inputDetails?.slice(1) ?? [])]
  }
}

// ============================================================================
// 6. Canonical Data Flow Component XML Serializer (for round-trip tests & inspection)
// ============================================================================

function serializeDfPropsXml(props: readonly SsisDataFlowPropertyDto[] | undefined): XmlElementNode | null {
  if (!props || props.length === 0) return null
  return {
    name: 'properties',
    attributes: {},
    children: props.map(p => ({
      name: 'property',
      attributes: {
        name: p.name,
        ...(p.dataType ? { dataType: p.dataType } : {}),
        ...(p.description ? { description: p.description } : {})
      },
      children: [],
      text: p.isSensitive ? '' : (p.value ?? '')
    })),
    text: ''
  }
}

function serializeDfColumnXml(tag: string, col: SsisDataFlowColumnDetailDto): XmlElementNode {
  const attrs: Record<string, string> = {}
  if (col.refId) attrs.refId = col.refId
  if (col.id) attrs.id = col.id
  if (col.name) attrs.name = col.name
  if (col.lineageId) attrs.lineageId = col.lineageId
  if (col.cachedName) attrs.cachedName = col.cachedName
  if (col.dataType) attrs.dataType = col.dataType
  if (col.length !== undefined) attrs.length = String(col.length)
  if (col.precision !== undefined) attrs.precision = String(col.precision)
  if (col.scale !== undefined) attrs.scale = String(col.scale)
  if (col.codePage !== undefined) attrs.codePage = String(col.codePage)
  if (col.externalMetadataColumnId) attrs.externalMetadataColumnId = col.externalMetadataColumnId
  if (col.usageType) attrs.usageType = col.usageType
  if (col.errorRowDisposition) attrs.errorRowDisposition = col.errorRowDisposition
  if (col.truncationRowDisposition) attrs.truncationRowDisposition = col.truncationRowDisposition
  const propsNode = serializeDfPropsXml(col.properties)
  return { name: tag, attributes: attrs, children: propsNode ? [propsNode] : [], text: '' }
}

export function serializeDataFlowComponentXml(comp: SsisDataFlowComponentDto): string {
  const attrs: Record<string, string> = {
    componentClassID: comp.componentClassId,
    name: comp.name
  }
  if (comp.refId) attrs.refId = comp.refId
  if (comp.id) attrs.id = comp.id
  if (comp.description) attrs.description = comp.description

  const children: XmlElementNode[] = []
  const propsNode = serializeDfPropsXml(comp.properties)
  if (propsNode) children.push(propsNode)

  if (comp.connections && comp.connections.length > 0) {
    children.push({
      name: 'connections',
      attributes: {},
      children: comp.connections.map(c => ({
        name: 'connection',
        attributes: {
          name: c.name,
          ...(c.id ? { id: c.id } : {}),
          ...(c.refId ? { refId: c.refId } : {}),
          ...(c.connectionManagerId ? { connectionManagerID: c.connectionManagerId } : {}),
          ...(c.connectionManagerRefId ? { connectionManagerRefId: c.connectionManagerRefId } : {}),
          ...(c.description ? { description: c.description } : {})
        },
        children: [],
        text: ''
      })),
      text: ''
    })
  }

  if (comp.inputDetails && comp.inputDetails.length > 0) {
    children.push({
      name: 'inputs',
      attributes: {},
      children: comp.inputDetails.map(inp => {
        const inChildren: XmlElementNode[] = []
        if (inp.inputColumns.length > 0) {
          inChildren.push({
            name: 'inputColumns',
            attributes: {},
            children: inp.inputColumns.map(c => serializeDfColumnXml('inputColumn', c)),
            text: ''
          })
        }
        if (inp.externalMetadataColumns.length > 0) {
          inChildren.push({
            name: 'externalMetadataColumns',
            attributes: {},
            children: inp.externalMetadataColumns.map(c => serializeDfColumnXml('externalMetadataColumn', c)),
            text: ''
          })
        }
        return {
          name: 'input',
          attributes: {
            id: inp.id,
            name: inp.name,
            ...(inp.refId ? { refId: inp.refId } : {}),
            ...(inp.hasSideEffects ? { hasSideEffects: 'true' } : {}),
            ...(inp.errorRowDisposition ? { errorRowDisposition: inp.errorRowDisposition } : {}),
            ...(inp.errorOrTruncationOperation ? { errorOrTruncationOperation: inp.errorOrTruncationOperation } : {})
          },
          children: inChildren,
          text: ''
        }
      }),
      text: ''
    })
  }

  if (comp.outputDetails && comp.outputDetails.length > 0) {
    children.push({
      name: 'outputs',
      attributes: {},
      children: comp.outputDetails.map(out => {
        const outChildren: XmlElementNode[] = []
        const outProps = serializeDfPropsXml(out.properties)
        if (outProps) outChildren.push(outProps)
        if (out.outputColumns.length > 0) {
          outChildren.push({
            name: 'outputColumns',
            attributes: {},
            children: out.outputColumns.map(c => serializeDfColumnXml('outputColumn', c)),
            text: ''
          })
        }
        if (out.externalMetadataColumns.length > 0) {
          outChildren.push({
            name: 'externalMetadataColumns',
            attributes: {},
            children: out.externalMetadataColumns.map(c => serializeDfColumnXml('externalMetadataColumn', c)),
            text: ''
          })
        }
        return {
          name: 'output',
          attributes: {
            id: out.id,
            name: out.name,
            ...(out.refId ? { refId: out.refId } : {}),
            ...(out.isErrorOut ? { isErrorOut: 'true' } : {}),
            ...(out.errorRowDisposition ? { errorRowDisposition: out.errorRowDisposition } : {}),
            ...(out.synchronousInputId ? { synchronousInputId: out.synchronousInputId } : {}),
            ...(out.exclusionGroup !== undefined ? { exclusionGroup: String(out.exclusionGroup) } : {})
          },
          children: outChildren,
          text: ''
        }
      }),
      text: ''
    })
  }

  return serializeXmlElement({ name: 'component', attributes: attrs, children, text: '' })
}

// ============================================================================
// 7. Script Task XML Codec (<DTS:ObjectData><ScriptProject ...>)
// ============================================================================

export function parseScriptVariableCsv(csv: string | undefined): readonly string[] {
  if (!csv || !csv.trim()) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of csv.split(',')) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

export function formatScriptVariableCsv(variables: readonly string[]): string {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of variables) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out.join(',')
}

export interface ScriptTaskConfig {
  readonly projectName: string
  readonly language: string
  readonly entryPoint: string
  readonly readOnlyVariables: readonly string[]
  readonly readWriteVariables: readonly string[]
  readonly vstaMajorVersion: number
  readonly vstaMinorVersion: number
  readonly hasInlineSource: boolean
  readonly hasInlineBinary: boolean
  readonly projectItemCount: number
  readonly binaryItemCount: number
  /** Preserved lossless unknown attributes on `<ScriptProject>`. */
  readonly unknownScriptAttributes?: Readonly<Record<string, string>>
  /** Preserved lossless child elements (`<ProjectItem>`, `<BinaryItem>`, unknown elements) inside `<ScriptProject>`. */
  readonly preservedScriptChildren?: readonly XmlElementNode[]
  /** Preserved ordered child content (elements, comments, mixed text) inside `<ScriptProject>`. */
  readonly preservedScriptContent?: readonly XmlChildContent[]
  /** Preserved lossless sibling elements inside `<DTS:ObjectData>`. */
  readonly extraObjectDataChildren?: readonly XmlElementNode[]
  /** Preserved attributes on `<DTS:ObjectData>`. */
  readonly objectDataAttributes?: Readonly<Record<string, string>>
  /** Preserved `<DTS:ObjectData>` tag name. */
  readonly objectDataTagName?: string
  /** Preserved `<ScriptProject>` tag name. */
  readonly scriptProjectTagName?: string
  /** Set when `<DTS:ObjectData>` failed to parse; `rawObjectDataXml` is preserved untouched on save. */
  readonly parseError?: string
  readonly rawObjectDataXml?: string
}

export type ParseScriptTaskResult =
  | { readonly ok: true; readonly config: ScriptTaskConfig }
  | { readonly ok: false; readonly error: string; readonly rawXml: string; readonly config: ScriptTaskConfig }

const knownScriptProjectAttrs = [
  'Name',
  'VSTAMajorVersion',
  'VSTAMinorVersion',
  'Language',
  'EntryPoint',
  'ReadOnlyVariables',
  'ReadWriteVariables'
] as const

export function parseScriptTaskConfigResult(objectDataXml?: string): ParseScriptTaskResult {
  const empty: ScriptTaskConfig = {
    projectName: '',
    language: 'CSharp',
    entryPoint: 'Main',
    readOnlyVariables: [],
    readWriteVariables: [],
    vstaMajorVersion: 17,
    vstaMinorVersion: 0,
    hasInlineSource: false,
    hasInlineBinary: false,
    projectItemCount: 0,
    binaryItemCount: 0
  }
  if (!objectDataXml?.trim()) return { ok: true, config: empty }

  let root: XmlElementNode | null = null
  try {
    root = parseXmlElement(objectDataXml)
  } catch (err) {
    const error = err instanceof Error ? err.message : 'Failed to parse Script Task XML payload.'
    return {
      ok: false,
      error,
      rawXml: objectDataXml,
      config: { ...empty, parseError: error, rawObjectDataXml: objectDataXml }
    }
  }
  if (!root) return { ok: true, config: empty }

  const isWrapper = localXmlName(root.name) === 'ObjectData'
  const scriptNode = isWrapper
    ? root.children.find(c => localXmlName(c.name) === 'ScriptProject')
    : (localXmlName(root.name) === 'ScriptProject' ? root : undefined)

  if (!scriptNode) {
    return {
      ok: true,
      config: {
        ...empty,
        ...(isWrapper ? {
          extraObjectDataChildren: root.children,
          objectDataAttributes: root.attributes,
          objectDataTagName: root.name
        } : {})
      }
    }
  }

  const extraObjectDataChildren = isWrapper
    ? root.children.filter(c => c !== scriptNode)
    : []

  const unknownScriptAttributes = omitAttrsByLocal(scriptNode.attributes, knownScriptProjectAttrs)
  const rawMajor = Number.parseInt(getAttrByLocal(scriptNode.attributes, 'VSTAMajorVersion') ?? '', 10)
  const rawMinor = Number.parseInt(getAttrByLocal(scriptNode.attributes, 'VSTAMinorVersion') ?? '', 10)
  const rawLang = (getAttrByLocal(scriptNode.attributes, 'Language') ?? '').trim()
  const rawEntry = (getAttrByLocal(scriptNode.attributes, 'EntryPoint') ?? '').trim()

  let projectItemCount = 0
  let binaryItemCount = 0
  for (const child of scriptNode.children) {
    const local = localXmlName(child.name)
    if (local === 'ProjectItem') projectItemCount++
    else if (local === 'BinaryItem') binaryItemCount++
  }

  return {
    ok: true,
    config: {
      projectName: (getAttrByLocal(scriptNode.attributes, 'Name') ?? '').trim(),
      language: rawLang || 'CSharp',
      entryPoint: rawEntry || 'Main',
      readOnlyVariables: parseScriptVariableCsv(getAttrByLocal(scriptNode.attributes, 'ReadOnlyVariables')),
      readWriteVariables: parseScriptVariableCsv(getAttrByLocal(scriptNode.attributes, 'ReadWriteVariables')),
      vstaMajorVersion: Number.isFinite(rawMajor) && rawMajor >= 0 ? rawMajor : 17,
      vstaMinorVersion: Number.isFinite(rawMinor) && rawMinor >= 0 ? rawMinor : 0,
      hasInlineSource: projectItemCount > 0,
      hasInlineBinary: binaryItemCount > 0,
      projectItemCount,
      binaryItemCount,
      ...(Object.keys(unknownScriptAttributes).length > 0 ? { unknownScriptAttributes } : {}),
      ...(scriptNode.children.length > 0 ? { preservedScriptChildren: scriptNode.children } : {}),
      ...(scriptNode.content && scriptNode.content.length > 0 ? { preservedScriptContent: scriptNode.content } : {}),
      ...(extraObjectDataChildren.length > 0 ? { extraObjectDataChildren } : {}),
      ...(isWrapper && Object.keys(root.attributes).length > 0 ? { objectDataAttributes: root.attributes } : {}),
      ...(isWrapper ? { objectDataTagName: root.name } : {}),
      scriptProjectTagName: scriptNode.name
    }
  }
}

export function parseScriptTaskConfig(objectDataXml?: string): ScriptTaskConfig {
  return parseScriptTaskConfigResult(objectDataXml).config
}

export function serializeScriptTaskConfig(config: ScriptTaskConfig, existingObjectDataXml?: string): string {
  if (config.parseError && config.rawObjectDataXml !== undefined) {
    return config.rawObjectDataXml
  }

  let fallback: ScriptTaskConfig | undefined
  if (existingObjectDataXml?.trim()) {
    const parsedExisting = parseScriptTaskConfigResult(existingObjectDataXml)
    if (parsedExisting.ok) {
      fallback = parsedExisting.config
    }
  }

  const unknownScriptAttributes = config.unknownScriptAttributes ?? fallback?.unknownScriptAttributes
  const preservedScriptChildren = config.preservedScriptChildren ?? fallback?.preservedScriptChildren
  const preservedScriptContent = config.preservedScriptContent ?? fallback?.preservedScriptContent
  const extraObjectDataChildren = config.extraObjectDataChildren ?? fallback?.extraObjectDataChildren
  const objectDataAttributes = config.objectDataAttributes ?? fallback?.objectDataAttributes
  const objectDataTagName = config.objectDataTagName ?? fallback?.objectDataTagName ?? 'DTS:ObjectData'
  const scriptProjectTagName = config.scriptProjectTagName ?? fallback?.scriptProjectTagName ?? 'ScriptProject'

  const scriptAttrs: Record<string, string> = {
    ...(unknownScriptAttributes ? omitAttrsByLocal(unknownScriptAttributes, knownScriptProjectAttrs) : {})
  }
  const projectName = config.projectName.trim()
  if (projectName) scriptAttrs.Name = projectName
  scriptAttrs.VSTAMajorVersion = String(Number.isFinite(config.vstaMajorVersion) && config.vstaMajorVersion >= 0 ? Math.floor(config.vstaMajorVersion) : 17)
  scriptAttrs.VSTAMinorVersion = String(Number.isFinite(config.vstaMinorVersion) && config.vstaMinorVersion >= 0 ? Math.floor(config.vstaMinorVersion) : 0)
  scriptAttrs.Language = config.language.trim() || 'CSharp'
  scriptAttrs.EntryPoint = config.entryPoint.trim() || 'Main'

  const roCsv = formatScriptVariableCsv(config.readOnlyVariables)
  if (roCsv) scriptAttrs.ReadOnlyVariables = roCsv
  const rwCsv = formatScriptVariableCsv(config.readWriteVariables)
  if (rwCsv) scriptAttrs.ReadWriteVariables = rwCsv

  const scriptNode: XmlElementNode = {
    name: scriptProjectTagName,
    attributes: scriptAttrs,
    children: preservedScriptChildren ? [...preservedScriptChildren] : [],
    text: '',
    ...(preservedScriptContent && preservedScriptContent.length > 0 ? { content: preservedScriptContent } : {})
  }

  const objAttrs: Record<string, string> = {
    ...(objectDataAttributes ?? {})
  }
  if (objectDataTagName.startsWith('DTS:') && !('xmlns:DTS' in objAttrs)) {
    objAttrs['xmlns:DTS'] = SSIS_DTS_NS
  }

  const wrapper: XmlElementNode = {
    name: objectDataTagName,
    attributes: objAttrs,
    children: [scriptNode, ...(extraObjectDataChildren ?? [])],
    text: ''
  }

  return serializeXmlElement(wrapper)
}

// ============================================================================
// 8. Data Flow Script Component Codec (never clobbers array code properties)
// ============================================================================

export type ScriptComponentInputUsage = 'readOnly' | 'readWrite'

export interface ScriptComponentInputColumnConfig {
  readonly id: string
  readonly colId?: string
  readonly refId?: string
  readonly lineageId: string
  readonly name: string
  readonly cachedName?: string
  readonly usageType: ScriptComponentInputUsage
  readonly dataType?: string
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
  readonly codePage?: number
}

export interface ScriptComponentOutputColumnConfig {
  readonly id: string
  readonly colId?: string
  readonly refId?: string
  readonly lineageId?: string
  readonly name: string
  readonly dataType: string
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
  readonly codePage?: number
  readonly errorRowDisposition?: string
  readonly truncationRowDisposition?: string
}

export interface ScriptComponentOutputConfig {
  readonly id: string
  readonly refId?: string
  readonly name: string
  readonly isSynchronous: boolean
  readonly synchronousInputId?: string
  readonly exclusionGroup?: number
  readonly columns: readonly ScriptComponentOutputColumnConfig[]
}

export interface ScriptComponentConnectionConfig {
  readonly id?: string
  readonly refId?: string
  readonly name: string
  readonly connectionManagerId?: string
  readonly connectionManagerRefId: string
  readonly description?: string
}

export interface ScriptComponentConfig {
  readonly name: string
  readonly description: string
  readonly role: SsisDataFlowRole
  readonly userComponentTypeName: string
  readonly vstaProjectName: string
  readonly language: string
  readonly readOnlyVariables: readonly string[]
  readonly readWriteVariables: readonly string[]
  readonly inputColumns: readonly ScriptComponentInputColumnConfig[]
  readonly outputs: readonly ScriptComponentOutputConfig[]
  readonly connections: readonly ScriptComponentConnectionConfig[]
}

function normalizeScriptInputUsage(raw: string | undefined): ScriptComponentInputUsage {
  return raw?.trim().toLowerCase() === 'readwrite' ? 'readWrite' : 'readOnly'
}

function normalizeSyncInputId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed || trimmed === '0') return undefined
  return trimmed
}

function inferScriptComponentRole(comp: SsisDataFlowComponentDto): SsisDataFlowRole {
  const inputCount = comp.inputDetails ? comp.inputDetails.length : comp.inputs.length
  const dataOutputCount = comp.outputDetails
    ? comp.outputDetails.filter(o => !o.isErrorOut).length
    : comp.outputs.filter(o => !o.isErrorOut).length
  if (inputCount === 0 && dataOutputCount > 0) return 'Source'
  if (inputCount > 0 && dataOutputCount === 0) return 'Destination'
  if (inputCount > 0 && dataOutputCount > 0) return 'Transform'
  return comp.role
}

export function extractScriptComponentConfig(comp: SsisDataFlowComponentDto): ScriptComponentConfig {
  const primaryIn = comp.inputDetails?.[0]
  const inputColumns: ScriptComponentInputColumnConfig[] = (primaryIn?.inputColumns ?? []).map((col, idx) => ({
    id: col.id || col.refId || col.lineageId || `sc-in-${idx}`,
    ...(col.id ? { colId: col.id } : {}),
    ...(col.refId ? { refId: col.refId } : {}),
    lineageId: col.lineageId ?? col.name,
    name: col.cachedName || col.name,
    ...(col.cachedName ? { cachedName: col.cachedName } : {}),
    usageType: normalizeScriptInputUsage(col.usageType),
    ...(col.dataType ? { dataType: col.dataType } : {}),
    ...(col.length !== undefined ? { length: col.length } : {}),
    ...(col.precision !== undefined ? { precision: col.precision } : {}),
    ...(col.scale !== undefined ? { scale: col.scale } : {}),
    ...(col.codePage !== undefined ? { codePage: col.codePage } : {})
  }))

  const rawDataOutputs: readonly SsisDataFlowOutputDetailDto[] = comp.outputDetails
    ? comp.outputDetails.filter(o => !o.isErrorOut)
    : comp.outputs.filter(o => !o.isErrorOut).map(ep => ({
        id: ep.id,
        refId: ep.refId,
        name: ep.name,
        isErrorOut: false,
        ...(ep.synchronousInputId ? { synchronousInputId: ep.synchronousInputId } : {}),
        outputColumns: [],
        externalMetadataColumns: []
      }))

  const outputs: ScriptComponentOutputConfig[] = rawDataOutputs.map((out, outIdx) => {
    const syncId = normalizeSyncInputId(out.synchronousInputId)
    return {
      id: out.id || out.refId || `sc-out-${outIdx}`,
      ...(out.refId ? { refId: out.refId } : {}),
      name: out.name,
      isSynchronous: Boolean(syncId),
      ...(syncId ? { synchronousInputId: syncId } : {}),
      ...(out.exclusionGroup !== undefined ? { exclusionGroup: out.exclusionGroup } : {}),
      columns: out.outputColumns.map((col, colIdx) => ({
        id: col.id || col.refId || col.lineageId || `sc-out-${outIdx}-col-${colIdx}`,
        ...(col.id ? { colId: col.id } : {}),
        ...(col.refId ? { refId: col.refId } : {}),
        ...(col.lineageId ? { lineageId: col.lineageId } : {}),
        name: col.name,
        dataType: col.dataType ?? 'wstr',
        ...(col.length !== undefined ? { length: col.length } : {}),
        ...(col.precision !== undefined ? { precision: col.precision } : {}),
        ...(col.scale !== undefined ? { scale: col.scale } : {}),
        ...(col.codePage !== undefined ? { codePage: col.codePage } : {}),
        ...(col.errorRowDisposition ? { errorRowDisposition: col.errorRowDisposition } : {}),
        ...(col.truncationRowDisposition ? { truncationRowDisposition: col.truncationRowDisposition } : {})
      }))
    }
  })

  const connections: ScriptComponentConnectionConfig[] = (comp.connections ?? []).map(c => ({
    ...(c.id ? { id: c.id } : {}),
    ...(c.refId ? { refId: c.refId } : {}),
    name: c.name,
    ...(c.connectionManagerId ? { connectionManagerId: c.connectionManagerId } : {}),
    connectionManagerRefId: c.connectionManagerRefId ?? c.connectionManagerId ?? '',
    ...(c.description ? { description: c.description } : {})
  }))

  return {
    name: comp.name,
    description: comp.description ?? '',
    role: inferScriptComponentRole(comp),
    userComponentTypeName: getDfPropVal(comp.properties, 'UserComponentTypeName', 'Microsoft.ScriptComponentHost') || 'Microsoft.ScriptComponentHost',
    vstaProjectName: getDfPropVal(comp.properties, 'VSTAProjectName', ''),
    language: getDfPropVal(comp.properties, 'ScriptLanguage', 'CSharp') || 'CSharp',
    readOnlyVariables: parseScriptVariableCsv(getDfPropVal(comp.properties, 'ReadOnlyVariables', '')),
    readWriteVariables: parseScriptVariableCsv(getDfPropVal(comp.properties, 'ReadWriteVariables', '')),
    inputColumns,
    outputs,
    connections
  }
}

export function applyScriptComponentConfig(
  comp: SsisDataFlowComponentDto,
  config: ScriptComponentConfig
): SsisDataFlowComponentDto {
  const nextName = config.name.trim() || comp.name
  const compRef = comp.refId || comp.id

  // Update ONLY scalar properties; never touch SourceCode, BinaryCode, BreakpointCollection, or unknown properties.
  const propUpdates: Record<string, { readonly value: string | undefined; readonly dataType?: string }> = {
    UserComponentTypeName: {
      value: config.userComponentTypeName.trim() || 'Microsoft.ScriptComponentHost',
      dataType: 'System.String'
    },
    ScriptLanguage: {
      value: config.language.trim() || 'CSharp',
      dataType: 'System.String'
    },
    ReadOnlyVariables: {
      value: formatScriptVariableCsv(config.readOnlyVariables),
      dataType: 'System.String'
    },
    ReadWriteVariables: {
      value: formatScriptVariableCsv(config.readWriteVariables),
      dataType: 'System.String'
    }
  }
  const trimmedVsta = config.vstaProjectName.trim()
  if (trimmedVsta) {
    propUpdates.VSTAProjectName = { value: trimmedVsta, dataType: 'System.String' }
  }
  const nextProps = upsertDfProps(comp.properties, propUpdates)

  // Inputs & input column selections (ReadOnly / ReadWrite).
  let nextInputDetails: SsisDataFlowInputDetailDto[]
  if (config.role === 'Source') {
    nextInputDetails = []
  } else {
    const existingPrimaryIn = comp.inputDetails?.[0]
    const epIn = comp.inputs[0]
    const baseIn: SsisDataFlowInputDetailDto = existingPrimaryIn ?? {
      id: epIn?.id ?? `${compRef}.Inputs[Input 0]`,
      refId: epIn?.refId ?? `${compRef}.Inputs[Input 0]`,
      name: epIn?.name ?? 'Input 0',
      inputColumns: [],
      externalMetadataColumns: []
    }
    const inRef = baseIn.refId || baseIn.id
    const existingInByLid = new Map<string, SsisDataFlowColumnDetailDto>()
    const existingInByName = new Map<string, SsisDataFlowColumnDetailDto>()
    for (const col of baseIn.inputColumns) {
      if (col.lineageId) existingInByLid.set(col.lineageId, col)
      existingInByName.set((col.cachedName || col.name).toLowerCase(), col)
    }

    const seenInKeys = new Set<string>()
    const nextInCols: SsisDataFlowColumnDetailDto[] = []
    for (const item of config.inputColumns) {
      const colName = item.name.trim()
      const lid = item.lineageId.trim() || colName
      if (!colName || !lid) continue
      const dedupeKey = lid.toLowerCase()
      if (seenInKeys.has(dedupeKey)) continue
      seenInKeys.add(dedupeKey)

      const existing = existingInByLid.get(lid) ?? existingInByName.get(colName.toLowerCase())
      const colRef = existing?.refId || item.refId || `${inRef}.Columns[${colName}]`
      const dt = item.dataType ?? existing?.dataType
      const facets = dt ? normalizeDerivedColumnFacets(dt, {
        length: item.length ?? existing?.length,
        precision: item.precision ?? existing?.precision,
        scale: item.scale ?? existing?.scale,
        codePage: item.codePage ?? existing?.codePage
      }) : {}

      const merged: Record<string, unknown> = {
        ...(existing ?? {}),
        id: existing?.id || item.colId || colRef,
        refId: colRef,
        name: colName,
        cachedName: item.cachedName || existing?.cachedName || colName,
        lineageId: lid,
        usageType: normalizeScriptInputUsage(item.usageType)
      }
      if (dt) merged.dataType = dt
      if (facets.length !== undefined) merged.length = facets.length
      else delete merged.length
      if (facets.precision !== undefined) merged.precision = facets.precision
      else delete merged.precision
      if (facets.scale !== undefined) merged.scale = facets.scale
      else delete merged.scale
      if (facets.codePage !== undefined) merged.codePage = facets.codePage
      else delete merged.codePage

      nextInCols.push(merged as unknown as SsisDataFlowColumnDetailDto)
    }

    const updatedBaseIn: SsisDataFlowInputDetailDto = {
      ...baseIn,
      inputColumns: nextInCols
    }
    nextInputDetails = [updatedBaseIn, ...(comp.inputDetails?.slice(1) ?? [])]
  }

  // Track existing lineage IDs to match Format-8 (RefId) or legacy numeric lineage allocation consistently with DerivedColumnEditor.
  const existingInputLids = new Set<string>()
  const existingOutputLids = new Set<string>()
  const allExistingLids: string[] = []
  for (const inp of comp.inputDetails ?? []) {
    for (const col of inp.inputColumns) {
      if (col.lineageId) {
        existingInputLids.add(col.lineageId)
        allExistingLids.push(col.lineageId)
      }
    }
  }
  for (const inp of nextInputDetails) {
    for (const col of inp.inputColumns) {
      if (col.lineageId) existingInputLids.add(col.lineageId)
    }
  }
  for (const out of comp.outputDetails ?? []) {
    for (const col of out.outputColumns) {
      if (col.lineageId) {
        existingOutputLids.add(col.lineageId)
        allExistingLids.push(col.lineageId)
      }
    }
  }
  for (const col of comp.columns) {
    if (col.lineageId) allExistingLids.push(col.lineageId)
  }

  const useNumericLineage = allExistingLids.length > 0 && allExistingLids.every(l => /^\d+$/.test(l))
  let nextNumericLineageId = useNumericLineage
    ? Math.max(...allExistingLids.map(l => Number.parseInt(l, 10))) + 1
    : 1
  const allocatedOutLids = new Set<string>()

  const errorOutputs = (comp.outputDetails ?? []).filter(o => o.isErrorOut)
  const existingDataOutputs = (comp.outputDetails ?? []).filter(o => !o.isErrorOut)
  const existingOutById = new Map<string, SsisDataFlowOutputDetailDto>()
  const existingOutByName = new Map<string, SsisDataFlowOutputDetailDto>()
  for (const out of existingDataOutputs) {
    if (out.id) existingOutById.set(out.id, out)
    if (out.refId) existingOutById.set(out.refId, out)
    existingOutByName.set(out.name.toLowerCase(), out)
  }

  const primaryInputId = nextInputDetails[0]?.refId || nextInputDetails[0]?.id
  const nextDataOutputs: SsisDataFlowOutputDetailDto[] = []

  if (config.role !== 'Destination') {
    for (const outCfg of config.outputs) {
      const outName = outCfg.name.trim()
      if (!outName) continue
      const existingOut = existingOutById.get(outCfg.id)
        ?? (outCfg.refId ? existingOutById.get(outCfg.refId) : undefined)
        ?? existingOutByName.get(outName.toLowerCase())
      const outRef = existingOut?.refId || outCfg.refId || `${compRef}.Outputs[${outName}]`
      const outId = existingOut?.id || (outCfg.id && !outCfg.id.startsWith('sc-out-') ? outCfg.id : outRef)

      const existingColByLid = new Map<string, SsisDataFlowColumnDetailDto>()
      const existingColByName = new Map<string, SsisDataFlowColumnDetailDto>()
      for (const c of existingOut?.outputColumns ?? []) {
        if (c.lineageId) existingColByLid.set(c.lineageId, c)
        existingColByName.set(c.name.toLowerCase(), c)
      }

      const nextOutCols: SsisDataFlowColumnDetailDto[] = []
      for (const colCfg of outCfg.columns) {
        const colName = colCfg.name.trim()
        if (!colName) continue
        const candidateLid = colCfg.lineageId && (!existingInputLids.has(colCfg.lineageId) || existingOutputLids.has(colCfg.lineageId))
          ? colCfg.lineageId
          : undefined
        const existingCol = (candidateLid ? existingColByLid.get(candidateLid) : undefined)
          ?? existingColByName.get(colName.toLowerCase())
        const colRef = existingCol?.refId || colCfg.refId || `${outRef}.Columns[${colName}]`

        let lineageId = candidateLid || existingCol?.lineageId
        if (!lineageId || allocatedOutLids.has(lineageId)) {
          if (useNumericLineage) {
            while (allocatedOutLids.has(String(nextNumericLineageId)) || existingInputLids.has(String(nextNumericLineageId))) {
              nextNumericLineageId++
            }
            lineageId = String(nextNumericLineageId++)
          } else {
            lineageId = colRef
            let suffix = 2
            while (allocatedOutLids.has(lineageId)) {
              lineageId = `${colRef}#${suffix++}`
            }
          }
        }
        allocatedOutLids.add(lineageId)

        const dt = colCfg.dataType || 'wstr'
        const facets = normalizeDerivedColumnFacets(dt, colCfg)
        const baseCol: Record<string, unknown> = {
          ...(existingCol ?? {}),
          id: existingCol?.id || colCfg.colId || colRef,
          refId: colRef,
          name: colName,
          lineageId,
          dataType: dt
        }
        if (facets.length !== undefined) baseCol.length = facets.length
        else delete baseCol.length
        if (facets.precision !== undefined) baseCol.precision = facets.precision
        else delete baseCol.precision
        if (facets.scale !== undefined) baseCol.scale = facets.scale
        else delete baseCol.scale
        if (facets.codePage !== undefined) baseCol.codePage = facets.codePage
        else delete baseCol.codePage
        if (colCfg.errorRowDisposition) baseCol.errorRowDisposition = colCfg.errorRowDisposition
        if (colCfg.truncationRowDisposition) baseCol.truncationRowDisposition = colCfg.truncationRowDisposition

        nextOutCols.push(baseCol as unknown as SsisDataFlowColumnDetailDto)
      }

      const resolvedSyncId = config.role === 'Source'
        ? undefined
        : outCfg.isSynchronous
          ? (normalizeSyncInputId(outCfg.synchronousInputId) ?? normalizeSyncInputId(existingOut?.synchronousInputId) ?? primaryInputId)
          : undefined

      const nextOut: SsisDataFlowOutputDetailDto = {
        ...(existingOut ?? {}),
        id: outId,
        refId: outRef,
        name: outName,
        isErrorOut: false,
        synchronousInputId: resolvedSyncId,
        ...(outCfg.exclusionGroup !== undefined
          ? { exclusionGroup: outCfg.exclusionGroup }
          : existingOut?.exclusionGroup !== undefined
            ? { exclusionGroup: existingOut.exclusionGroup }
            : {}),
        outputColumns: nextOutCols,
        externalMetadataColumns: existingOut?.externalMetadataColumns ?? []
      }
      if (resolvedSyncId === undefined) {
        const cleanedOut: Record<string, unknown> = { ...nextOut }
        delete cleanedOut.synchronousInputId
        nextDataOutputs.push(cleanedOut as unknown as SsisDataFlowOutputDetailDto)
      } else {
        nextDataOutputs.push(nextOut)
      }
    }
  }

  const nextOutputDetails: SsisDataFlowOutputDetailDto[] = [...nextDataOutputs, ...errorOutputs]

  // Component connection manager references (this.Connections.<Name>).
  const existingConnsByName = new Map<string, SsisDataFlowConnectionRefDto>()
  for (const conn of comp.connections ?? []) {
    existingConnsByName.set(conn.name.toLowerCase(), conn)
  }
  const nextConns: SsisDataFlowConnectionRefDto[] = []
  const seenConnNames = new Set<string>()
  for (const connCfg of config.connections) {
    const connName = connCfg.name.trim()
    if (!connName) continue
    const key = connName.toLowerCase()
    if (seenConnNames.has(key)) continue
    seenConnNames.add(key)

    const existingConn = existingConnsByName.get(key)
    const connRefId = connCfg.connectionManagerRefId.trim()
    const explicitId = connCfg.connectionManagerId?.trim()
    const preservedId = existingConn && existingConn.connectionManagerRefId === connRefId && existingConn.connectionManagerId
      ? existingConn.connectionManagerId
      : undefined
    const nextConnId = connRefId ? dfConnectionId(connRefId, explicitId || preservedId) : undefined

    nextConns.push({
      ...(existingConn ?? {}),
      ...(connCfg.id ? { id: connCfg.id } : existingConn?.id ? { id: existingConn.id } : {}),
      ...(connCfg.refId ? { refId: connCfg.refId } : existingConn?.refId ? { refId: existingConn.refId } : {}),
      name: connName,
      ...(connRefId ? { connectionManagerRefId: connRefId, connectionManagerId: nextConnId } : { connectionManagerRefId: undefined, connectionManagerId: undefined }),
      ...(connCfg.description !== undefined ? (connCfg.description ? { description: connCfg.description } : { description: undefined }) : {})
    })
  }

  const nextInputs: SsisDataFlowEndpointDto[] = nextInputDetails.map(inp => ({
    id: inp.id,
    refId: inp.refId || inp.id,
    name: inp.name,
    isErrorOut: false,
    columnCount: inp.inputColumns.length
  }))

  const nextOutputs: SsisDataFlowEndpointDto[] = nextOutputDetails.map(out => ({
    id: out.id,
    refId: out.refId || out.id,
    name: out.name,
    isErrorOut: out.isErrorOut,
    ...(out.synchronousInputId ? { synchronousInputId: out.synchronousInputId } : {}),
    columnCount: out.outputColumns.length
  }))

  const nextColumns: SsisDataFlowColumnDto[] = [
    ...comp.columns.filter(c => c.isErrorColumn),
    ...nextDataOutputs.flatMap(out => out.outputColumns.map(c => ({
      lineageId: c.lineageId || c.name,
      name: c.name,
      ...(c.dataType ? { dataType: c.dataType } : {}),
      ...(c.length !== undefined ? { length: c.length } : {}),
      ...(c.precision !== undefined ? { precision: c.precision } : {}),
      ...(c.scale !== undefined ? { scale: c.scale } : {}),
      ...(c.codePage !== undefined ? { codePage: c.codePage } : {}),
      formattedType: formatColType(c.dataType, c.length, c.precision, c.scale),
      componentId: comp.id,
      componentName: nextName,
      originComponentId: comp.id,
      originComponentName: nextName,
      isErrorColumn: false,
      isRenamed: false,
      hasBrokenLineage: false
    })))
  ]

  return {
    ...comp,
    name: nextName,
    role: config.role,
    ...(config.description ? { description: config.description } : { description: undefined }),
    connectionManagerRef: nextConns[0]?.connectionManagerRefId || undefined,
    properties: nextProps,
    connections: nextConns,
    inputs: nextInputs,
    outputs: nextOutputs,
    inputDetails: nextInputDetails,
    outputDetails: nextOutputDetails,
    columns: nextColumns
  }
}
