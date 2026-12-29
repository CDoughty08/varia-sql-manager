// The three tasks: what the person reads, where each one starts, and how it has to end. Both programs start each task
// where the task before it ended, so a slip in one task does not spoil the next one.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ExtensionProcess } from '../app/extension-process.mjs'
import { launch, makeProject, remove, savedStep, steps } from '../project.mjs'

export const tasks = [
  { name: 'Pick and add', text: 'From an empty step, pick the connection "warehouse" and the table dbo.Orders, and add the rows. Columns with the same name go together.' },
  { name: 'Map and identity', text: 'Fill the column OrderNo from the incoming column order_no. Keep the incoming numbers in the identity column OrderId.' },
  { name: 'Change a finished step', text: 'Turn the table lock on, and change the batch size from 5000 to 20000.' }
]
export const incoming = [{ name: 'order_no', type: 'string' }, { name: 'CustomerId', type: 'int' }, { name: 'Amount', type: 'decimal' }, { name: 'Region', type: 'string' }, { name: 'OrderId', type: 'int' }]

// --- The new panel ---

const fixed = value => ({ mode: 'fixed', value })
const picked = { Target: fixed('warehouse'), Table: fixed('dbo.Orders') }, mapped = { ...picked, Map: fixed({ OrderNo: 'order_no' }), KeepIdentity: fixed(true) }
/** The values before each task, and after the last one. */
export const panelValues = [{}, picked, mapped, { ...mapped, TableLock: fixed(true), BatchSize: fixed('20000') }]

/** Makes the project of a task. The columns of the table are saved in it, as they are when somebody has worked in the step. */
export async function makePanelTask(folder, index, connections) {
  makeProject(folder, connections, incoming)
  if (index === 0) return
  const extension = new ExtensionProcess({ host: JSON.parse(launch(folder, 'write', connections).env.VARIA_PANEL_START).host, file: join(folder, 'extensions/SqlServer/SqlServer.dll') })
  try {
    const settings = { Target: { value: { name: 'warehouse', text: connections.warehouse } }, Table: { value: 'dbo.Orders' } }
    const answer = await extension.ask({ id: 1, step: steps.write, method: 'FindColumns', draft: { settings, described: {}, incoming: [] } })
    if (!answer.ok) throw new Error(answer.message)
    writeFileSync(join(folder, 'step.json'), JSON.stringify({ step: steps.write, values: panelValues[index], described: { Map: { for: '["warehouse","dbo.Orders"]', items: answer.result.items } } }))
  } finally { extension.stop() }
}

// --- SSIS Studio ---

const manager = '{C1111111-1111-4111-8111-111111111111}', types = { string: 'dataType="wstr" length="40"', int: 'dataType="i4"', decimal: 'dataType="numeric" precision="12" scale="2"' }
const xml = text => text.replace(/[&<>"]/g, sign => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[sign])
/** What the destination of each task holds before it, and after the last one. `to` has the target of each incoming column. */
const byName = Object.fromEntries(incoming.map(({ name }) => [name, name])), byHand = { ...byName, order_no: 'OrderNo' }
export const studioValues = [
  { connection: false, table: '', keepIdentity: false, lock: undefined, rows: undefined, to: {} },
  { connection: true, table: 'Orders', keepIdentity: false, lock: false, rows: '5000', to: byName },
  { connection: true, table: 'Orders', keepIdentity: true, lock: false, rows: '5000', to: byHand },
  { connection: true, table: 'Orders', keepIdentity: true, lock: true, rows: '20000', to: byHand }
]

function flow(index) {
  const { connection, table, keepIdentity, lock, rows, to } = studioValues[index], base = 'Package\\Load', source = `${base}\\Rows ${index + 1}`, target = `${base}\\Task ${index + 1}`
  const input = `${target}.Inputs[OLE DB Destination Input]`, output = `${source}.Outputs[OLE DB Source Output]`, lineage = name => `${output}.Columns[${name}]`, external = name => `${input}.ExternalColumns[${name}]`
  const properties = { AccessMode: ['Int32', 3], OpenRowset: ['String', table], FastLoadKeepIdentity: ['Boolean', keepIdentity], ...rows && { FastLoadOptions: ['String', `${lock ? 'TABLOCK,' : ''}CHECK_CONSTRAINTS,ROWS_PER_BATCH = ${rows}`] } }
  const component = `
            <component refId="${source}" name="Rows ${index + 1}" componentClassID="Microsoft.OLEDBSource">
              <outputs><output refId="${output}" name="OLE DB Source Output"><outputColumns>
                ${incoming.map(({ name, type }) => `<outputColumn refId="${lineage(name)}" lineageId="${lineage(name)}" name="${name}" ${types[type]} />`).join('\n                ')}
              </outputColumns></output></outputs>
            </component>
            <component refId="${target}" name="Task ${index + 1}" componentClassID="Microsoft.OLEDBDestination">
              <properties>
                ${Object.entries(properties).map(([name, [type, value]]) => `<property name="${name}" dataType="System.${type}">${xml(String(value))}</property>`).join('\n                ')}
              </properties>${connection ? `
              <connections><connection refId="${target}.Connections[OleDbConnection]" name="OleDbConnection" connectionManagerID="Package.ConnectionManagers[warehouse]" connectionManagerRefId="Package.ConnectionManagers[warehouse]" /></connections>` : ''}
              <inputs><input refId="${input}" name="OLE DB Destination Input" hasSideEffects="true"><inputColumns>
                ${Object.entries(to).map(([from, name]) => `<inputColumn refId="${input}.Columns[${from}]" cachedName="${from}" lineageId="${lineage(from)}" externalMetadataColumnId="${external(name)}" />`).join('\n                ')}
              </inputColumns><externalMetadataColumns isUsed="True">
                ${Object.entries(to).map(([from, name]) => `<externalMetadataColumn refId="${external(name)}" name="${name}" ${types[incoming.find(item => item.name === from).type]} />`).join('\n                ')}
              </externalMetadataColumns></input></inputs>
            </component>`
  return { component, path: `<path refId="${base}.Paths[Rows ${index + 1}]" name="Rows ${index + 1}" startId="${output}" endId="${input}" />` }
}

/** One package with one data flow. Its three destinations are called Task 1, Task 2 and Task 3, and stand where those tasks start. */
export function makeStudioPackage(folder, { server, database }) {
  remove(folder)
  mkdirSync(folder, { recursive: true })
  const flows = tasks.map((_, index) => flow(index)), file = join(folder, 'LoadOrders.dtsx')
  writeFileSync(file, `<?xml version="1.0"?>
<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:CreationName="Microsoft.Package" DTS:DTSID="{D1111111-1111-4111-8111-111111111111}" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="LoadOrders" DTS:PackageFormatVersion="8" DTS:ProtectionLevel="0">
  <DTS:ConnectionManagers>
    <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[warehouse]" DTS:CreationName="OLEDB" DTS:DTSID="${manager}" DTS:ObjectName="warehouse">
      <DTS:ObjectData>
        <DTS:ConnectionManager DTS:ConnectionString="${xml(`Data Source=${server};Initial Catalog=${database};Provider=MSOLEDBSQL.1;Integrated Security=SSPI;`)}" />
      </DTS:ObjectData>
    </DTS:ConnectionManager>
  </DTS:ConnectionManagers>
  <DTS:Executables>
    <DTS:Executable DTS:refId="Package\\Load" DTS:CreationName="Microsoft.Pipeline" DTS:DTSID="{E2222222-2222-4222-8222-222222222222}" DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Load">
      <DTS:ObjectData>
        <pipeline version="1">
          <components>${flows.map(item => item.component).join('')}
          </components>
          <paths>
            ${flows.map(item => item.path).join('\n            ')}
          </paths>
        </pipeline>
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>
`)
  return file
}

/** What the saved package says about the destination of a task, in the shape of `studioValues`. */
export function studioSaved(file, index) {
  const text = readFileSync(file, 'utf8'), attribute = (tag, name) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1], start = tag => tag.slice(0, tag.indexOf('>'))
  // Whoever types into the first field of the editor gives the box another name, and its refId goes with it. The line that
  // leads to it keeps its own name.
  const line = text.match(/<path\b[^>]*>/g)?.find(tag => attribute(tag, 'name') === `Rows ${index + 1}`), box = line && attribute(line, 'endId')?.split('.Inputs[')[0]
  const component = text.match(/<component\b[\s\S]*?<\/component>/g)?.find(item => box ? attribute(start(item), 'refId') === box : attribute(start(item), 'name') === `Task ${index + 1}`)
  if (!component) throw new Error(`the box of task ${index + 1} is not in the package any more.`)
  const property = name => component.match(new RegExp(`<property\\b[^>]*\\bname="${name}"[^>]*>([^<]*)</property>`))?.[1] ?? '', options = property('FastLoadOptions')
  const names = new Map([...component.matchAll(/<externalMetadataColumn\b[^>]*>/g)].map(([tag]) => [attribute(tag, 'refId'), attribute(tag, 'name')]))
  return {
    connection: /connectionManager(?:ID|RefId)="[^"]*warehouse/.test(component), table: property('OpenRowset'), keepIdentity: property('FastLoadKeepIdentity') === 'true',
    lock: options.includes('TABLOCK'), rows: options.match(/ROWS_PER_BATCH\s*=\s*(\d+)/)?.[1],
    to: Object.fromEntries([...component.matchAll(/<inputColumn\b[^>]*>/g)].map(([tag]) => [attribute(tag, 'cachedName'), names.get(attribute(tag, 'externalMetadataColumnId'))]))
  }
}

// --- What is still missing, in words. Only what the tasks ask for: whatever else somebody changed is their own business. ---

const sentences = found => found.filter(Boolean), sameName = (one, other) => one?.toLowerCase() === other.toLowerCase()
/** Both programs take a table without its schema, and with brackets, as the same one. Each name has its own brackets: a table
 * could also be called "dbo.Orders". */
const isOrders = table => /^(?:(?:dbo|\[dbo\])\.)?(?:orders|\[orders\])$/i.test(String(table).trim())
/** A number as the panel takes it, and not `2e4`, which it shows as an error. */
const isNumber = (value, wanted) => /^\d+$/.test(String(value).trim()) && Number(value) === wanted
/** For the new panel, from its saved step. Columns count by what fills them, by hand or by name. */
export function panelMissing(index, { values, described }) {
  const now = (name, otherwise) => values[name]?.mode === 'fixed' ? values[name].value : otherwise, map = now('Map', {})
  /** What is wrong with a setting. A variable or C# has no value before the step runs, so nobody can say that it is right. */
  const wrong = (name, label, otherwise, isRight, says) => (values[name]?.mode ?? 'fixed') !== 'fixed' ? `${label} has no fixed value.` : !isRight(now(name, otherwise)) && says
  const from = name => { const key = Object.keys(map).find(key => sameName(key, name)); return key === undefined ? incoming.find(item => sameName(item.name, name))?.name : map[key] }
  const wanted = Object.entries(index ? { OrderNo: 'order_no', OrderId: 'OrderId' } : {}).concat(['CustomerId', 'Amount', 'Region'].map(name => [name, name]))
  return sentences([
    wrong('Target', 'Connection', '', value => value === 'warehouse', 'The connection is not warehouse.'),
    wrong('Table', 'Table', '', isOrders, 'The table is not dbo.Orders.'),
    wrong('Mode', 'How to load', 'Add', value => value === 'Add', 'How to load is not Add.'),
    !described?.Map && 'The columns of the table have not been read.',
    ...wrong('Map', 'Column mappings', {}, () => true) ? ['The column mappings have no fixed value.'] : wanted.map(([to, name]) => from(to) !== name && `${to} is not filled by ${name}.`),
    index >= 1 && wrong('KeepIdentity', 'Keep identity', false, value => value === true, 'Keep identity is not on.'),
    index >= 2 && wrong('TableLock', 'Table lock', false, value => value === true, 'Table lock is not on.'),
    index >= 2 && wrong('BatchSize', 'Batch size', 5000, value => isNumber(value, 20000), 'The batch size is not 20000.')
  ])
}
/** For SSIS Studio, from what `studioSaved` found in the package. */
export function studioMissing(index, { connection, table, keepIdentity, lock, rows, to }) {
  const wanted = studioValues[index + 1], names = Object.entries(wanted.to).filter(([from]) => index || from !== 'order_no' && from !== 'OrderId')
  return sentences([
    !connection && 'The connection is not warehouse.',
    !isOrders(table) && 'The table is not Orders.',
    ...names.map(([from, name]) => !sameName(to[from], name) && `${from} does not go to ${name}. ${to[from] ? `It goes to ${to[from]}.` : 'It goes nowhere.'}`),
    index >= 1 && !keepIdentity && 'Keep identity is not on.',
    index >= 2 && !lock && 'Table lock is not on.',
    index >= 2 && rows !== wanted.rows && `The rows per batch are not ${wanted.rows}.`
  ])
}

const changedAt = file => existsSync(file) ? statSync(file).mtimeMs : undefined
/** What is left of a task in the window of the new panel, from now on. */
export function panelLeft(folder, index) {
  const file = join(folder, 'step.json'), before = changedAt(file)
  // What stands in the window can be right, so a list of what is missing would only be odd.
  return () => changedAt(file) === before ? ['Nothing was applied in the window.'] : panelMissing(index, savedStep(folder))
}
/** The same in SSIS Studio. */
export function studioLeft(file, index) {
  const before = changedAt(file)
  // It can be right without that, if somebody did the next task too and saved both.
  return () => { const missing = studioMissing(index, studioSaved(file, index)); return missing.length && changedAt(file) === before ? ['The package was not saved since this task began.'] : missing }
}
