// The settings of the tasks that have no editor of their own (Expression, File System, Send Mail and Execute Package), read
// from and written to their <DTS:ObjectData> so that everything Varia does not know stays as it was.

import { SSIS_DTS_NS, localXmlName, parseXmlElement, serializeXmlElement, type XmlElementNode } from './editor-codecs.ts'
import type { SsisConnectionKind } from './connections.ts'
import { ssisGraphLimits, type SsisExecutableDto, type SsisExecutableKind } from './graph.ts'

export interface SsisTaskSettingSpec {
  /** The attribute or child element that holds the value. */
  readonly key: string
  /** The value is this attribute of a child element instead; `key` is still read where the child is missing. */
  readonly child?: { readonly element: string; readonly attribute: string }
  readonly label: string
  readonly type: 'string' | 'boolean' | 'enum'
  readonly defaultValue: string
  readonly options?: readonly string[]
  /** The value is a comma-separated set of flags, in any order. */
  readonly flags?: boolean
  /** The name of the runtime property it sets, which its property expression goes by; absent when it takes none. */
  readonly expressionName?: string
  /** The value is text of several lines. */
  readonly multiline?: boolean
  /** The value itself is an SSIS expression that assigns a variable. */
  readonly assignment?: boolean
  /** The value refers to a connection manager, always or only while another setting has the given value. */
  readonly connection?: { readonly kinds: readonly SsisConnectionKind[]; readonly when?: { readonly key: string; readonly value: string } }
  readonly description: string
}

interface TaskDataSpec {
  /** The element inside ObjectData as SSIS writes it. */
  readonly element: string
  readonly namespace?: string
  readonly storage: 'attribute' | 'element'
  readonly settings: readonly SsisTaskSettingSpec[]
}

/** Every combination of the file attributes the File System Task can set, spelled as SSIS writes them. */
const fileAttributeSets = ['Archive', 'Hidden', 'ReadOnly', 'System']
  .reduce<string[][]>((sets, name) => [...sets, ...sets.map(set => [...set, name])], [[]])
  .sort((a, b) => a.length - b.length)
  .map(set => set.join(', ') || 'Normal')

const taskDataSpecs: Partial<Record<SsisExecutableKind, TaskDataSpec>> = {
  ExpressionTask: {
    element: 'ExpressionTask',
    storage: 'attribute',
    settings: [
      { key: 'Expression', label: 'Expression', type: 'string', multiline: true, defaultValue: '', assignment: true, description: 'SSIS expression this task evaluates, usually an assignment such as @[User::Counter] = @[User::Counter] + 1.' }
    ]
  },
  FileSystem: {
    element: 'FileSystemData',
    storage: 'attribute',
    settings: [
      { key: 'TaskOperationType', label: 'Operation', type: 'enum', defaultValue: 'CopyFile', options: ['CopyFile', 'MoveFile', 'RenameFile', 'DeleteFile', 'CreateDirectory', 'CopyDirectory', 'MoveDirectory', 'DeleteDirectory', 'DeleteDirectoryContent', 'SetAttributes'], expressionName: 'Operation', description: 'What the task does with the source file or folder.' },
      { key: 'TaskIsSourceVariable', label: 'IsSourcePathVariable', type: 'boolean', defaultValue: 'False', expressionName: 'IsSourcePathVariable', description: 'When True, Source names a variable that holds the path; otherwise it names a file connection manager.' },
      { key: 'TaskSourcePath', label: 'Source', type: 'string', defaultValue: '', connection: { kinds: ['file'], when: { key: 'TaskIsSourceVariable', value: 'False' } }, expressionName: 'Source', description: 'Source file connection manager, or the variable that holds the source path.' },
      { key: 'TaskIsDestinationVariable', label: 'IsDestinationPathVariable', type: 'boolean', defaultValue: 'False', expressionName: 'IsDestinationPathVariable', description: 'When True, Destination names a variable that holds the path; otherwise it names a file connection manager.' },
      { key: 'TaskDestinationPath', label: 'Destination', type: 'string', defaultValue: '', connection: { kinds: ['file'], when: { key: 'TaskIsDestinationVariable', value: 'False' } }, expressionName: 'Destination', description: 'Destination file connection manager, or the variable that holds the destination path. Delete and create operations do not use it.' },
      { key: 'TaskOverwriteDestFile', label: 'OverwriteDestination', type: 'boolean', defaultValue: 'False', expressionName: 'OverwriteDestinationFile', description: 'Overwrites files that already exist at the destination.' },
      { key: 'TaskFileAttributes', label: 'Attributes', type: 'enum', defaultValue: 'Normal', options: fileAttributeSets, flags: true, expressionName: 'Attributes', description: 'Attributes the SetAttributes operation gives the source file. The other operations do not use them.' }
    ]
  },
  SendMail: {
    element: 'SendMailTask:SendMailTaskData',
    namespace: 'www.microsoft.com/sqlserver/dts/tasks/sendmailtask',
    storage: 'attribute',
    settings: [
      { key: 'SMTPServer', label: 'SmtpConnection', type: 'string', defaultValue: '', connection: { kinds: ['smtp'] }, expressionName: 'SmtpConnection', description: 'SMTP connection manager that sends the message.' },
      { key: 'From', label: 'From', type: 'string', defaultValue: '', expressionName: 'FromLine', description: 'E-mail address of the sender.' },
      { key: 'To', label: 'To', type: 'string', defaultValue: '', expressionName: 'ToLine', description: 'E-mail addresses of the recipients, separated by semicolons.' },
      { key: 'CC', label: 'Cc', type: 'string', defaultValue: '', expressionName: 'CCLine', description: 'E-mail addresses that receive a copy, separated by semicolons.' },
      { key: 'BCC', label: 'Bcc', type: 'string', defaultValue: '', expressionName: 'BCCLine', description: 'E-mail addresses that receive a blind copy, separated by semicolons.' },
      { key: 'Subject', label: 'Subject', type: 'string', defaultValue: '', expressionName: 'Subject', description: 'Subject line of the message.' },
      { key: 'MessageSourceType', label: 'MessageSourceType', type: 'enum', defaultValue: 'DirectInput', options: ['DirectInput', 'FileConnection', 'Variable'], expressionName: 'MessageSourceType', description: 'Whether MessageSource is the text itself, a file connection manager or a variable.' },
      { key: 'MessageSource', label: 'MessageSource', type: 'string', multiline: true, defaultValue: '', connection: { kinds: ['file'], when: { key: 'MessageSourceType', value: 'FileConnection' } }, expressionName: 'MessageSource', description: 'Message text, or the file connection manager or variable that holds it.' },
      { key: 'Priority', label: 'Priority', type: 'enum', defaultValue: 'Normal', options: ['Low', 'Normal', 'High'], expressionName: 'Priority', description: 'Priority of the message.' },
      { key: 'FileAttachments', child: { element: 'Attachments', attribute: 'FileName' }, label: 'Attachments', type: 'string', defaultValue: '', expressionName: 'FileAttachments', description: 'Files to attach, separated by vertical bars.' }
    ]
  },
  ExecutePackage: {
    element: 'ExecutePackageTask',
    storage: 'element',
    settings: [
      { key: 'UseProjectReference', label: 'UseProjectReference', type: 'boolean', defaultValue: 'False', expressionName: 'UseProjectReference', description: 'When True, PackageName is a package of this project; otherwise the package comes from Connection.' },
      { key: 'ExecuteOutOfProcess', label: 'ExecuteOutOfProcess', type: 'boolean', defaultValue: 'False', expressionName: 'ExecuteOutOfProcess', description: 'Runs the child package in a process of its own. Varia\'s own engine always runs it in the same process.' },
      { key: 'PackageName', label: 'PackageName', type: 'string', defaultValue: '', expressionName: 'PackageName', description: 'Package to run, such as LoadDimensions.dtsx.' },
      { key: 'Connection', label: 'Connection', type: 'string', defaultValue: '', connection: { kinds: ['file', 'oledb'] }, expressionName: 'Connection', description: 'Connection manager of the package when it is not a package of this project.' }
    ]
  }
}

export interface SsisTaskSetting {
  readonly spec: SsisTaskSettingSpec
  readonly value: string
}

export interface SsisTaskSettings {
  readonly settings: readonly SsisTaskSetting[]
  /** Child package parameters an Execute Package Task sets, as `Parameter = Variable`. */
  readonly parameterAssignments: readonly string[]
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
/** A set of flags in one order and case, to compare it with another. */
const flagsKey = (value: string) => value.toLowerCase().split(',').map(flag => flag.trim()).sort().join()
const attributeKey = (node: XmlElementNode, local: string) => Object.keys(node.attributes).find(key => !key.startsWith('xmlns') && same(localXmlName(key), local))
const childNamed = (node: XmlElementNode, local: string) => node.children.find(child => same(localXmlName(child.name), local))

function locate(root: XmlElementNode | null, spec: TaskDataSpec): XmlElementNode | undefined {
  const local = localXmlName(spec.element)
  return root ? (same(localXmlName(root.name), local) ? root : childNamed(root, local)) : undefined
}

/** The task's settings, or null when the task has none Varia knows or they cannot be read. */
export function readTaskSettings(exec: Pick<SsisExecutableDto, 'kind' | 'objectDataXml' | 'hasProtectedObjectData'>): SsisTaskSettings | null {
  const spec = taskDataSpecs[exec.kind]
  if (!spec || exec.hasProtectedObjectData) return null
  let data: XmlElementNode | undefined
  try {
    data = locate(parseXmlElement(exec.objectDataXml ?? ''), spec)
  } catch {
    return null
  }
  const valueOf = (node: XmlElementNode | undefined, key: string): string | undefined => {
    if (!node) return undefined
    const attribute = attributeKey(node, key)
    return childNamed(node, key)?.text ?? (attribute === undefined ? undefined : node.attributes[attribute])
  }
  const read = (setting: SsisTaskSettingSpec): string => {
    const { child, flags, options, defaultValue } = setting
    const value = (child && data && valueOf(childNamed(data, child.element), child.attribute)) ?? valueOf(data, setting.key) ?? defaultValue
    return (flags && options?.find(option => flagsKey(option) === flagsKey(value))) || value
  }
  return {
    settings: spec.settings.map(setting => ({ spec: setting, value: read(setting) })),
    parameterAssignments: exec.kind !== 'ExecutePackage' ? [] : (data?.children ?? [])
      .filter(child => same(localXmlName(child.name), 'ParameterAssignment'))
      .map(child => `${valueOf(child, 'ParameterName') ?? ''} = ${valueOf(child, 'BindedVariableOrParameterName') ?? ''}`)
  }
}

/** The node with `child` replaced by, or without one extended with, `next`; comments and order are kept. */
function withChild(node: XmlElementNode, child: XmlElementNode | undefined, next: XmlElementNode, before?: XmlElementNode): XmlElementNode {
  const place = <T>(items: readonly T[], isNode: (item: T, target: XmlElementNode) => boolean, wrap: (element: XmlElementNode) => T): readonly T[] => {
    if (child) return items.map(item => isNode(item, child) ? wrap(next) : item)
    const at = before ? items.findIndex(item => isNode(item, before)) : -1
    return at < 0 ? [...items, wrap(next)] : [...items.slice(0, at), wrap(next), ...items.slice(at)]
  }
  return {
    ...node,
    children: place(node.children, (item, target) => item === target, element => element),
    ...(node.content ? { content: place(node.content, (item, target) => item.kind === 'element' && item.element === target, element => ({ kind: 'element' as const, element })) } : {})
  }
}

function withValue(data: XmlElementNode, spec: TaskDataSpec, setting: SsisTaskSettingSpec, value: string): XmlElementNode | null {
  const attribute = attributeKey(data, setting.key)
  const prefix = data.name.includes(':') ? `${data.name.slice(0, data.name.indexOf(':'))}:` : ''
  if (setting.child) {
    const holder = childNamed(data, setting.child.element)
    const name = (holder && attributeKey(holder, setting.child.attribute)) ?? `${prefix}${setting.child.attribute}`
    const current = holder?.attributes[name] ?? (attribute === undefined ? undefined : data.attributes[attribute])
    if ((current ?? setting.defaultValue) === value) return null
    const next = holder ?? { name: `${prefix}${setting.child.element}`, attributes: {}, children: [], text: '' }
    // SSIS does not read the attribute, so the value moves to where it does.
    const attributes = Object.fromEntries(Object.entries(data.attributes).filter(([key]) => key !== attribute))
    return withChild({ ...data, attributes }, holder, { ...next, attributes: { ...next.attributes, [name]: value } })
  }
  const child = childNamed(data, setting.key)
  if (child) return child.text === value ? null : withChild(data, child, { name: child.name, attributes: child.attributes, children: [], text: value })
  if (attribute !== undefined) return data.attributes[attribute] === value ? null : { ...data, attributes: { ...data.attributes, [attribute]: value } }
  if (value === setting.defaultValue) return null
  if (spec.storage === 'attribute') return { ...data, attributes: { ...data.attributes, [`${prefix}${setting.key}`]: value } }
  // In the order SSIS writes them, before the first later one that is there.
  const later = spec.settings.slice(spec.settings.indexOf(setting) + 1).map(item => childNamed(data, item.key)).find(Boolean) ?? childNamed(data, 'ParameterAssignment')
  return withChild(data, undefined, { name: `${prefix}${setting.key}`, attributes: {}, children: [], text: value }, later)
}

/** The task's <DTS:ObjectData> with one setting changed; null when nothing changes or the value is not one of the setting's. */
function taskDataWith(exec: SsisExecutableDto, key: string, nextValue: string | undefined): string | null {
  const spec = taskDataSpecs[exec.kind]
  const setting = spec?.settings.find(item => item.key === key)
  if (!spec || !setting || !readTaskSettings(exec)) return null
  const value = nextValue ?? setting.defaultValue
  if (setting.type === 'boolean' && value !== 'True' && value !== 'False') return null
  if (setting.type === 'enum' && !setting.options?.includes(value)) return null
  const root = parseXmlElement(exec.objectDataXml ?? '')
  const data = locate(root, spec)
  const prefix = spec.element.includes(':') ? spec.element.slice(0, spec.element.indexOf(':')) : ''
  const next = withValue(data ?? { name: spec.element, attributes: prefix ? { [`xmlns:${prefix}`]: spec.namespace! } : {}, children: [], text: '' }, spec, setting, value)
  if (!next) return null
  const objectData: XmlElementNode = data === root && root ? next
    : withChild(root ?? { name: 'DTS:ObjectData', attributes: { 'xmlns:DTS': SSIS_DTS_NS }, children: [], text: '' }, data, next)
  return serializeXmlElement(objectData)
}

/** The task with one setting changed (`undefined` is its default); the same object when nothing changes or the value is not allowed. */
export function writeTaskSetting(exec: SsisExecutableDto, key: string, nextValue: string | undefined): SsisExecutableDto {
  const objectDataXml = taskDataWith(exec, key, nextValue)
  return objectDataXml === null || objectDataXml.length > ssisGraphLimits.maxObjectDataXmlChars ? exec : { ...exec, objectDataXml }
}

// The longest a character gets in XML, and more than enough for the elements around the value.
const longestEscape = 6, wrapperChars = 4_096

/** Whether `writeTaskSetting` leaves the task as it is because the value makes its data too large to save. */
export function taskSettingTooLarge(exec: SsisExecutableDto, key: string, nextValue: string | undefined): boolean {
  // Asked on each keystroke, so what cannot be too large is not written out.
  if (((exec.objectDataXml?.length ?? 0) + (nextValue?.length ?? 0)) * longestEscape + wrapperChars <= ssisGraphLimits.maxObjectDataXmlChars) return false
  return (taskDataWith(exec, key, nextValue)?.length ?? 0) > ssisGraphLimits.maxObjectDataXmlChars
}
