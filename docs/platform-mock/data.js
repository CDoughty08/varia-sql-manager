// What several screens share: the example company, its numbers, the side bars and their menus. Everything is invented.
'use strict'
const NOW = 'Wed 23 Dec 2026, 08:42'
const KIND = { graph: 'type-hierarchy', blueprint: 'layers', function: 'symbol-function', cs: 'step-tsql', sql: 'database', types: 'symbol-structure', fixture: 'beaker', project: 'settings-gear', targets: 'server', template: 'file-code', csv: 'table', txt: 'file' }

/* ---- the files of acme-data ---- */
/** One file: {path, name, dir, project, kind, git ('M' or 'A'), run ([state, text, go] of an execution on rune-prod), test ('passed'), go (the screen that opens it), uses (names of connections and parameters)}. */
const REPO_FILES = (() => {
  const F = (path, go = '', uses = '', o = {}) => ({ path, name: path.split('/').pop(), dir: path.split('/').slice(0, -1).join('/'), project: path.split('/')[0], kind: path.split('.').pop(), go: go || (/\.(graph|blueprint)$/.test(path) ? `graph/canvas?g=${path.split('/').pop().replace(/\.\w+$/, '')}&sel=` : `shell/file?f=${path}`), uses, ...o })
  const many = (dir, names, uses) => names.split(' ').map(n => { const [name, more = ''] = n.split('+'); return F(`finance/${dir}/${name}.graph`, '', [uses, ...more.split(',')].join(' ').trim()) }), passed = { test: 'passed' }
  return [
    F('finance/rune.project', 'shell/project-settings', '', { git: 'M' }),
    F('finance/orders/load-orders.graph', 'graph/canvas', 'sales warehouse landing mail batchSize', { git: 'M', run: ['bad', '1234 failed', 'runs/execution'] }), F('finance/orders/refresh-prices.graph', 'graph/wires?sel=&wire=', 'sales warehouse mail'), F('finance/orders/price-line.function', 'code/function-editor', '', { git: 'M' }), F('finance/orders/changed-orders.sql', '', 'sales'), F('finance/orders/save-loaded-to.sql', '', 'warehouse'), F('finance/orders/did-it-save.sql', '', 'warehouse'), F('finance/orders/order.types', 'code/type-editor'), F('finance/orders/region-totals.function', 'code/function-flow?which=totals&sel=setr'), F('finance/orders/keep-order-history.graph', 'graph/canvas?g=history&sel=', 'warehouse'),
    F('finance/orders/tests/late-orders.fixture', 'code/tests?open=late', '', { git: 'A', ...passed }), F('finance/orders/tests/no-discount.fixture', 'code/tests?open=no-discount', '', passed), F('finance/orders/tests/repeated-discount.fixture', 'code/tests?open=repeated', '', passed),
    F('finance/settlement/settle-cards.graph', 'graph/call-and-tell', 'warehouse bank slack mail', { run: ['unk', '1238 unknown', 'runs/unknown'] }), F('finance/settlement/report-card-fees.graph', 'graph/call-and-tell?g=fees&sel=start', 'warehouse slack mail'), F('finance/settlement/match-payments.graph', '', 'warehouse'), F('finance/settlement/close-day.graph', 'graph/run-sql', 'warehouse'),
    F('finance/settlement/charge-card.function', 'code/function-effects?tab=lost', 'bank'), F('finance/settlement/card-payments.sql', '', 'warehouse'), F('finance/settlement/mark-settled.sql', '', 'warehouse'), F('finance/settlement/post-settlement.sql', '', 'bank'), F('finance/settlement/tests/refused-card.fixture', 'code/tests?open=card', '', passed),
    F('finance/invoices/import-invoices.graph', 'rows/text-file', 'landing warehouse mail keepRejectsDays', { run: ['run', '1261 running', 'runs/live?no=1261'] }), F('finance/invoices/add-invoices.sql', '', 'warehouse'), F('finance/invoices/tests/import-two-files.fixture', '', '', passed),
    F('finance/full-load/full-load-sales.graph', 'graph/sequence', 'sales warehouse ssis batchSize'), F('finance/full-load/copy-tables.graph', 'rows/create-table?kind=many', 'sales warehouse'), F('finance/full-load/create-staging.sql', '', 'warehouse'), F('finance/full-load/sales-of-month.sql', '', 'sales'), F('finance/full-load/check-totals.sql', '', 'warehouse'), F('finance/full-load/load-rates.blueprint', '', 'warehouse'),
    ...many('ledger', 'close-month+mail,slack,closeDay open-month+closeDay post-journals post-accruals+closeDay import-bank-lines+landing match-bank-lines revalue-currency load-exchange-rates load-budget depreciate-assets+ssis load-assets+ssis eliminate-intercompany trial-balance+slack vat-return+mail,taxTable', 'warehouse'),
    ...many('returns', 'load-returns+sales price-returns+sales refund-cards+bank restock-returns match-return-labels returns-by-reason+sales close-returns', 'warehouse'), ...many('suppliers', 'load-suppliers+landing load-iban+landing,keepRejectsDays check-iban pay-suppliers+bank,slack remit-advice+mail match-purchase-orders load-price-lists+landing,sales supplier-scores', 'warehouse'),
    F('finance/shared/clean-address.blueprint', 'code/blueprint-editor'), F('finance/shared/format-phone.blueprint'), F('finance/shared/load-registers.graph', 'graph/rearrange', 'sales warehouse batchSize'), F('finance/shared/copy-customers.graph', '', 'sales warehouse'), F('finance/shared/load-and-archive.graph', 'rows/stage?st=ask', 'landing warehouse'), F('finance/shared/nightly-dw.graph', 'rows/files-and-programs?step=ssis', 'warehouse'), F('finance/shared/Discounts.cs', 'code/script-editor?which=discounts'), F('finance/shared/TaxRules.cs', 'code/script-editor'),
    F('finance/shared/tests/clean-address-norway.fixture', 'code/tests?open=clean', '', passed), F('finance/shared/tests/clean-address-sweden.fixture', 'code/tests?open=clean-se', '', passed),
    F('logistics/rune.project'), F('logistics/stock/stage-stock.graph', 'graph/branches?g=stock', 'sales warehouse stageParts'), F('logistics/stock/stage-all-stores.graph', 'graph/large-graph', 'warehouse landing mail slack'), F('logistics/stock/stage-deps.graph', '', 'sales warehouse stageParts'), F('logistics/stock/stage-combo.graph', '', 'warehouse slack'), F('logistics/stock/keep-stock.graph', 'rows/changes', 'sales warehouse'),
    F('logistics/carriers/track-parcels.graph', 'graph/branches', 'nordpost-api partners warehouse', { run: ['wait', '1257 waiting', 'runs/waiting'] }), F('logistics/carriers/parcel-delivered.function', 'code/function-flow?which=delivered', 'warehouse'), F('logistics/carriers/parse-tracking.function', 'code/function-flow?which=parse'), F('logistics/carriers/unpack-bundle.function', 'code/function-flow?which=unpack'), F('logistics/carriers/ask-carriers.function', 'code/function-flow?which=ask&sel=par', 'nordpost-api'), F('logistics/carriers/save-status-lines.blueprint', '', 'warehouse'), F('logistics/carriers/tracking.types', 'code/type-editor?file=tracking&sel=TrackingEvent'), F('logistics/carriers/ReadScan.cs', 'code/script-editor?which=native'),
    F('logistics/carriers/tests/broken-message.fixture', 'code/tests?open=broken', '', passed), F('logistics/carriers/tests/every-status.fixture', 'code/tests?open=status', '', passed),
    F('customers/rune.project'), F('customers/exports/export-partners.graph', 'graph/wait-approval', 'warehouse landing partners mail', { run: ['wait', '1240 waiting', 'runs/waiting'] }), F('customers/exports/mirror-exports.graph', 'rows/files-and-programs?step=program', 'landing partners'), F('customers/exports/partner-file.blueprint', '', 'warehouse landing'), F('customers/exports/mark-sent.sql', '', 'warehouse'),
    F('customers/loyalty/sync-loyalty.graph', 'rows/web-api', 'loyalty-api crm warehouse'), F('customers/loyalty/changed-members.sql', '', 'crm'), F('customers/quality/check-customers.graph', 'rows/check-table', 'warehouse mail'), F('customers/quality/compare-customers.graph', 'rows/compare', 'crm warehouse'), F('customers/prices/take-price-changes.graph', 'graph/for-each?g=queue&sel=take', 'warehouse'),
    F('platform-ops/rune.project'), F('platform-ops/shop/roll-out-shop.graph', 'graph/for-each-target', 'ssh-deploy slack', { run: ['run', '1260 running', 'hosts/rollout-live'] }), F('platform-ops/shop/switch-shop.blueprint', 'code/blueprint-editor?file=switch', 'ssh-deploy'), F('platform-ops/shop/frontend.targets'), F('platform-ops/hosts/patch-hosts.graph', 'graph/wait-approval?g=patch&sel=ask&vals=prod', 'ssh-deploy win-deploy', { run: ['wait', '1250 waiting', 'runs/waiting?kind=patch'] }), F('platform-ops/hosts/base-setup.blueprint', '', 'ssh-deploy'), F('platform-ops/hosts/check-databases.graph', 'graph/many-servers', 'warehouse mail'), F('platform-ops/hosts/update-servers.function', 'code/function-flow?which=update&sel=each', 'ssh-deploy'), F('platform-ops/hosts/nginx.conf.tmpl', 'hosts/template', '', { kind: 'template' }), F('platform-ops/hosts/sshd_config.tmpl', 'hosts/template?doc=sshd', '', { kind: 'template' }), F('platform-ops/hosts/host-steps.graph', 'hosts/step-panels', 'ssh-deploy win-deploy'), F('platform-ops/price-tags/switch-price-tags.blueprint', 'hosts/change-settings?kind=config', 'win-deploy'), F('platform-ops/carrier-api/set-up-carrier-api.blueprint', 'hosts/change-settings?kind=env', 'ssh-deploy'),
    F('address-tools/rune.project'), F('address-tools/PostalCodes.cs', 'code/script-editor?which=postal&dock=used'), F('address-tools/postal-codes.csv'), F('company-rules/rune.project'), ...['JobHasAlert', 'LoadErrorPath', 'NoWholeDelete', 'StepNames'].map(n => F(`company-rules/${n}.cs`)),
    F('messaging/rune.project'), F('messaging/send-slack-message.blueprint', 'code/blueprint-editor?file=slack&dock=used', 'slack'), F('partition-tools/rune.project'), F('partition-tools/SwitchPartition.cs', 'code/extension-editor', 'warehouse'), F('partition-tools/Catalog.cs', 'code/extension-editor?file=catalog', 'warehouse'), F('partition-tools/SwitchSql.cs', 'code/extension-editor?file=sql', 'warehouse')
  ]
})()
/* ---- the working copy: what became of the files since the mock was opened ---- */
/** The files as the commit and the four changes of this morning left them. REPO_FILES is made from them again for every picture, see filesNow(). */
const BASE_FILES = [...REPO_FILES], BASE_GIT = new Map(REPO_FILES.map(f => [f.path, f.git]))
/**
 * by: what each open document made or changed, [{s, id, key, marks: {path: 'M' | 'A' | 'D'}, stamp}]. ops: moved, renamed and deleted files, [{from, to ('' deleted), refs: [paths]}].
 * git: what Git was asked, {ahead, out: names that are committed, merged, push, pull, ...} in the words of shell/git. at: when the last commit was made. tests: results by the key of a test, when they are not those of data.js. options: what was chosen in Options.
 */
/** What the parameters of the projects are for. Every page that lists them says it with these words. */
const PARAM_DOC = { batchSize: 'Rows sent to Warehouse at a time', closeDay: 'First day of the month on which it can be closed', keepRejectsDays: 'Days to keep files of refused rows', taxTable: 'Table with the tax rates', stageParts: 'Parts that load at the same time' }
/** The same parameters as a graph shows them: type, default, allowed, Test, Production. */
const PARAM_FACTS = { closeDay: ['int', '5', '1 to 28', '5', '5'], keepRejectsDays: ['int', '30', 'any', '7', '90'], taxTable: ['string', 'dbo.TaxRate', 'any', '', ''], stageParts: ['int', '4', '1 to 64', '', '12'] }
const WORK = {}
/** live: the problems of every file that was opened, as it is now. base: the text of a file as it was committed here. rule: the changed rule of the pull has run. ruleOk: what it found is ignored with a reason. */
/** Where a run on this computer pauses: path of a file, then step, then {when, off}. It belongs to the computer, so it is in no file, and Undo does not touch it. */
const DOTS = new Map(), DOTS0 = { 'finance/orders/load-orders.graph': { priceAndLoad: { when: 'part == 4' } }, 'finance/orders/price-line.function': { run: {} } }
const dotsOf = path => { if (!DOTS.has(path)) DOTS.set(path, new Map(Object.entries(DOTS0[path] || {}).map(([k, x]) => [k, { ...x }]))); return DOTS.get(path) }
const workClear = () => Object.assign((DOTS.clear(), WORK), { swept: null, sweptAt: '', by: [], ops: [], folders: [], git: {}, sigs: new Map(), at: '', tests: {}, taken: new Set(), options: {}, fix: '', asked: {}, src: new Map(), checked: new Map(), live: new Map(), base: new Map(), commits: new Map(), same: new Map(), mine: null, rule: '', ruleOk: '', at58: null, scripts: new Map() })
workClear()
// scripts: the C# files that were made here, path: which starter they came from.
/** The name of a file in the list of Git: rune.project of another project than finance keeps its folder. */
const gitName = path => { const [project, ...rest] = path.split('/'), name = rest.at(-1); return /^rune\./.test(name) && project !== 'finance' ? `${project}/${name}` : name }
const sigOf = path => WORK.src.has(path) ? 'text ' + WORK.src.get(path) : [...new Set(WORK.by.filter(r => r.marks[path]).map(r => r.stamp))].join('|') + '#' + WORK.ops.filter(o => o.to === path || o.refs?.includes(path)).length
/** Reads REPO_FILES anew: new, moved, renamed, changed, deleted and committed files. deletedFiles() counts what a commit would remove. */
let goneFiles = [], reading = false
/** A committed file that was opened again and says what the commit says is not changed. Its text is read once for each state of its pages. */
const asCommitted = (f, sig) => {
  const had = WORK.base.get(f.path), kept = WORK.same.get(f.path); if (had === undefined || reading) return false; if (kept?.[0] === sig && kept[1] === had) return kept[2]
  reading = true; let same = false; try { same = PANELS.textNow(f) === had } catch { /* Its page says what is wrong. */ } finally { reading = false }
  WORK.same.set(f.path, [sig, had, same]); return same
}
/** New files stand in the order they were made, so a row of the tree does not move under a second press. */
const BORN = new Map()
function filesNow() {
  const files = new Map(BASE_FILES.map(f => [f.path, Object.assign(f, { git: BASE_GIT.get(f.path) })])), out = WORK.git.clean ? BASE_FILES.map(f => gitName(f.path)) : String(WORK.git.out || '').split('|').filter(Boolean); goneFiles = []
  const undone = String(WORK.git.undone || '').split('|').filter(Boolean); out.push(...undone)
  const mark = path => { const f = files.get(path); if (f) f.git ||= 'M' }, drop = path => { if (files.get(path)?.git !== 'A') goneFiles.push(path); files.delete(path) }
  for (const { from, to, refs = [] } of WORK.ops) {
    const f = files.get(from); if (!from) refs.forEach(mark); if (!f) continue
    if (to) { const own = newFile(to), rows = [...files]; rows.splice(rows.findIndex(r => r[0] === from), 1, [to, { ...f, path: to, name: own.name, dir: own.dir, project: own.project, git: f.git === 'A' ? 'A' : 'M', was: f.was || from }]); files.clear(); for (const r of rows) files.set(...r) } else drop(from)
    refs.forEach(mark)
  }
  for (const path of WORK.src.keys()) mark(pathNow(path))
  for (const path of WORK.scripts.keys()) if (!files.has(path)) { BORN.has(path) || BORN.set(path, BORN.size); files.set(path, newFile(path)) }
  for (const { marks } of WORK.by) for (const [old, as] of Object.entries(marks)) { const path = pathNow(old); if (path.startsWith('samples/')) continue; as === 'D' ? drop(path) : files.has(path) ? mark(path) : goneFiles.includes(path) || (BORN.has(path) || BORN.set(path, BORN.size), files.set(path, newFile(path))) }
  for (const [path, f] of files) if (f.git && out.includes(gitName(path))) { const now = sigOf(path); if (!WORK.sigs.has(path)) WORK.sigs.set(path, now); if (WORK.sigs.get(path) === now || asCommitted(f, now)) { if (f.git === 'A' && undone.includes(gitName(path))) files.delete(path); f.git = undefined } else if (!undone.includes(gitName(path))) f.git = 'M' } else WORK.sigs.delete(path)
  const born = f => BORN.get(f.path) ?? -1; REPO_FILES.splice(0, 1e9, ...[...files.values()].sort((a, b) => born(a) - born(b)))
}
/** Where a file is now that had this path before it was moved or renamed, and the path it had first. */
/** Whether a test passes with the files as they are now: repeated-discount fails until Discounts.cs counts a code once, or its number is changed. */
const testOk = key => PANELS.testNow ? PANELS.testNow(key) : key !== 'repeated'
const pathNow = path => WORK.ops.reduce((p, o) => o.from === p && o.to ? o.to : p, path), pathFirst = path => REPO_FILES.find(f => f.path === path)?.was || path
/** How many files Git calls changed now. */
const changedFiles = () => REPO_FILES.filter(isChanged).length + goneFiles.length
/** A layout file is committed with its graph and is not counted beside it. */
const isChanged = f => !!f.git && f.kind !== 'layout'
const REPO_LIBRARIES = { 'address-tools': 'used by finance, customers', 'company-rules': 'used by every project', messaging: 'used by every project', 'partition-tools': 'extension, used by finance' }
const REPO_KINDS = [['graph', 'Graphs'], ['blueprint', 'Blueprints'], ['function', 'Functions'], ['cs', 'C#'], ['sql', 'SQL'], ['types', 'Types'], ['fixture', 'Tests'], ['targets', 'Lists of targets'], ['template', 'Templates'], ['csv', 'Other files'], ['project', 'Connections and values']]
/** Numbers of the repository: graphsOf('finance') is 43, graphsOf() is all of them. checkSays() is what a check of the whole workspace answers. */
const graphsOf = project => REPO_FILES.filter(f => f.kind === 'graph' && (!project || f.project === project)).length
const checkSays = () => `rune check: ${plural(frameOf().errors, 'error')}, ${plural(frameOf().warnings, 'warning')} in ${graphsOf()} graphs`
/** The file with this name or path: fileNamed('TaxRules.cs'), fileNamed('finance/orders/order.types'). The name of a graph may stand without .graph. */
const fileNamed = (name, list = REPO_FILES) => list.find(f => f.path === name) || list.find(f => f.name === name) || list.find(f => f.name === name + '.graph') || list.find(f => f.was && (f.was === name || f.was.endsWith('/' + name)))
/** Where a file that was just made opens, when it has a page: path: address. */
const MADE_GO = new Map()
/** A file that somebody just made and has not committed: newFile('finance/orders/new-function.function'). For extra.add of engineTree() and sideEngine(). */
const scriptGo = path => { const at = path.lastIndexOf('/'); return `code/script-editor?which=own&kind=${WORK.scripts.get(path)}&ownat=${path.slice(0, at)}&ownfile=${path.slice(at + 1)}&dock=used` }
/** The file that was made here from this starter for a Script, when it is still there. */
const scriptAt = kind => [...WORK.scripts].find(([path, k]) => k === kind && REPO_FILES.some(f => f.path === path))?.[0]
const newFile = path => ({ path, made: true, name: path.split('/').pop(), dir: path.split('/').slice(0, -1).join('/'), project: path.split('/')[0], kind: path.split('.').pop(), go: WORK.scripts.has(path) ? scriptGo(path) : MADE_GO.get(path), uses: '', git: 'A' })

/** The name of a new file: what was typed in the field id, when it can be a name and is free. The file, its tab and its row in the tree follow. */
const takeFileName = (s, id, first, ext) => { const now = String(FIELDS.get(id)?.value ?? CHOSEN.get(chosenKey(id))?.now ?? s.fname ?? first).trim(); if (now !== (s.fname || first) && /^[a-z][a-z0-9-]*$/.test(now) && !BASE_FILES.some(f => f.name === now + ext)) { s.fname = now; queueMicrotask(render) } return s.fname || first }
/** Files that exist only on the screens where somebody makes them. As sel they appear in the tree by themselves. */
const NEW_FILES = { 'new-types.types': 'finance/orders/new-types.types', 'new-graph.graph': 'finance/orders/new-graph.graph', 'new-function.function': 'finance/orders/new-function.function', 'new-blueprint.blueprint': 'finance/shared/new-blueprint.blueprint' }

/* ---- side bars: what is open, chosen and typed in them ---- */
/** One place for all side bars, so a folder that is opened on one screen is still open on the next. Not part of the address of a screen. */
const SIDE = { q: '', group: 'folder', changed: false, open: new Set(['finance', 'finance/orders', 'finance/shared']), shown: new Set(), shut: new Set(), sel: '', sq: '', off: new Set(['test', 'dev']), dq: '', db: new Set(['SALES01', 'SALES01/Sales', 'SALES01/Sales/Tables', 'DWH01', 'DWH01/Warehouse']), dsel: null, dshut: new Set(), dlast: '', pq: '', parts: new Set(['LegacyETL', 'packages']) }
const sideKeys = () => { if (typeof BUILT === 'undefined' || BUILT.$sb) return; BUILT.$nosearch = (s, name) => { const had = SAVED.get('searches') || []; SAVED.set('searches', had.filter(x => x[0] !== name)); BUILT.$research = () => { SAVED.set('searches', had) }; toast(`"${name}" is removed`, 'ok', { act: ['Undo', { do: '$research' }] }) }; BUILT.$sb = (s, arg) => { const at = arg.indexOf(':'), what = at < 0 ? arg : arg.slice(0, at), key = at < 0 ? '' : arg.slice(at + 1); sideDo(what, key, s) }; BUILT.$tests = (s, at) => { const list = REPO_FILES.filter(f => f.kind === 'fixture' && f.path.startsWith(at + '/')), bad = list.filter(testFails), name = at.split('/').pop(); bad.length ? toast(`${list.length - bad.length} of ${list.length} tests in ${name} pass, ${bad.map(f => f.name.replace('.fixture', '')).join(' and ')} fail${bad.length > 1 ? '' : 's'}`, 'warn', { act: ['Open it', { go: bad[0].go }] }) : toast(list.length === 1 ? `The test in ${name} passes` : `${list.length} tests in ${name} pass`, 'ok') }; BUILT.$tree = (s, arg) => { sideDo(arg ? 'file' : 'closeall', arg, s) } }
function sideDo(what, key, s = {}) {
  const flip = (set, x) => { set.has(x) ? set.delete(x) : set.add(x) }
  if (what === 'file') { const open = key.startsWith('found:') ? !SIDE.shut.has(key) : sideOpen(SIDE.sel, s.$open).has(key) || key.startsWith('kind:') && !SIDE.shut.has(key) && 'kind:' + fileNamed(SIDE.sel)?.kind === key; SIDE.open[open ? 'delete' : 'add'](key); SIDE.shut[open ? 'add' : 'delete'](key); if (open && s.$open) s.$open = s.$open.filter(x => x !== key && x !== key.split('/').pop()) }
  if (what === 'closeall') { SIDE.open.clear(); SIDE.shown.clear(); if (s.$open) s.$open = []; for (const f of REPO_FILES) { const parts = f.dir.split('/'); parts.forEach((_, k) => SIDE.shut.add(parts.slice(0, k + 1).join('/'))) } }
  if (what === 'group') SIDE.group = key
  if (what === 'changed') SIDE.changed = !SIDE.changed
  if (what === 'clear') { SIDE[key] = ''; if (key === 'q') SIDE.changed = false }
  if (what === 'type') { SIDE.q = key; SIDE.changed = false }
  if (what === 'server') flip(SIDE.off, key)
  if (what === 'servers') { SIDE.off = new Set(['prod', 'rune-prod', 'rune-dev', 'test', 'dev']) }
  if (what === 'db') { const open = sideDb(SIDE.dlast).has(key); SIDE.db[open ? 'delete' : 'add'](key); SIDE.dshut[open ? 'add' : 'delete'](key); SIDE.dsel = key }
  if (what === 'pick') SIDE.dsel = key
  if (what === 'catalogs') { for (const k of ['SSIS01', 'SSIS01/catalogs']) { SIDE.db.add(k); SIDE.dshut.delete(k) } SIDE.dsel = 'SSIS01/catalogs/SSISDB'; SIDE.dq = '' }
  if (what === 'part') flip(SIDE.parts, key)
}
const upOf = path => path.split('/').slice(0, -1).map((_, k, all) => all.slice(0, k + 1).join('/'))
/** Folders that are open while sel is the open document: those the person opened, those a screen asks for, and the way to sel. */
function sideOpen(sel, more, list) {
  const file = sel && fileNamed(sel, list), way = file ? upOf(file.path) : REPO_LIBRARIES[sel] ? [sel] : []
  if (SIDE.sel !== (sel || '')) { SIDE.sel = sel || ''; SIDE.newdir = ''; way.forEach(x => SIDE.shut.delete(x)) }
  const dirs = [...new Set(REPO_FILES.flatMap(f => upOf(f.path)))], asked = (more || []).flatMap(x => dirs.filter(d => d === x || d.endsWith('/' + x)))
  // What was opened to show a file stays open, so that the list does not move under the pointer when another file is pressed.
  for (const x of [...way, ...asked, ...way.some(x => REPO_LIBRARIES[x]) ? ['Libraries'] : [], ...file ? ['kind:' + file.kind] : []]) SIDE.shown.add(x)
  return new Set([...SIDE.open, ...SIDE.shown].filter(x => !SIDE.shut.has(x)))
}
const sideFound = f => { const q = SIDE.q.trim().toLowerCase(); return (!SIDE.changed || f.git) && (!q || (q.startsWith('kind:') ? f.kind.startsWith(q.slice(5)) || (REPO_KINDS.find(k => k[0] === f.kind)?.[1] || '').toLowerCase().startsWith(q.slice(5)) : q.startsWith('uses:') ? q.length > 5 && PANELS.usedBy(q.slice(5).trim()).has(f.path) : f.name.toLowerCase().includes(q))) }
const sideGit = g => g ? `<b class="${g === 'A' ? 'ok' : 'warn'}" title="${g === 'A' ? 'New, not committed' : 'Changed, not committed'}">${g}</b>` : ''
const testFails = f => f.kind === 'fixture' && f.test && !testOk(f.go?.match(/open=([\w-]+)/)?.[1])
/** What the executions of a graph say now: [state, '1238 unknown', its page] while one runs or waits, or when its last one failed. One that a person stopped says nothing. */
const graphRun = f => {
  if (f.kind !== 'graph') return null
  const name = (f.path || '').split('/').pop().replace('.graph', ''), jobs = [...GRAPH_FACTS[name]?.jobs || [], f.run && EXECS.find(e => e[0] === parseInt(f.run[1]))?.[1]], list = EXECS.filter(e => jobs.includes(e[1]) && e[5] !== 'stop')
  const e = list.findLast(e => ['run', 'wait', 'unk'].includes(e[5])) || [list.at(-1)].find(e => e?.[5] === 'bad')
  return e ? [e[5], `${e[0]} ${{ run: 'running', wait: 'waiting', unk: 'unknown', bad: 'failed' }[e[5]]}`, runPage(e[0])] : null
}
const sideRun = (f, run = graphRun(f)) => testFails(f) ? `<span class="bad row g4" title="Failed on this computer today 08:29">${icon('error', 's')}</span>` : run ? `<span role="button" class="row g4 ${{ bad: 'bad', unk: 'warn' }[run[0]] || 'info'}" title="Execution ${run[1]} on rune-prod, Production" data-go="${run[2]}">${icon(stateOf(run[0])[2], 's')}${run[1].split(' ')[1]}</span>` : f.test ? `<span class="ok row g4" title="Passed on this computer today 08:29">${icon('pass', 's')}</span>` : ''
/**
 * Rows of the projects, for tree() or sideTree(). sel is a file's name, a path or a library. extra.open: folders by name or path that are open too.
 * extra.add: paths of new files, extra.gone: paths that are deleted.
 * A row: {d, i, l, go or do, sel, open, tag, n, sub, path, ctx}.
 */
function engineTree(sel, extra = {}) { return engineRows(sel, extra) }
function engineRows(sel, extra) {
  const clean = frameOf().changed === 0, every = [...REPO_FILES.filter(f => !extra.gone?.includes(f.path)), ...[...extra.add || [], ...NEW_FILES[sel] ? [NEW_FILES[sel]] : []].filter(x => !REPO_FILES.some(f => f.path === x)).map(newFile)], files = every.filter(f => !/^(lock|layout)$/.test(f.kind) && sideFound(f)), found = SIDE.q || SIDE.changed, open = sideOpen(sel, extra.open, every), has = key => found ? !SIDE.shut.has('found:' + key) : open.has(key), on = sel && fileNamed(sel, every), rows = []
  const fold = key => '$sb:file:' + (found ? 'found:' + key : key), sum = list => list.filter(f => f.kind === 'graph').length
  const file = (f, d) => ({ d, i: KIND[f.kind] || 'file', l: f.name, do: '$peek:' + f.path, sel: on === f, path: f.path, tag: sideRun(f) + (clean ? '' : sideGit(f.git)), ctx: '$file:' + f.path })
  if (SIDE.group === 'kind') {
    for (const [kind, label] of REPO_KINDS) { const list = files.filter(f => f.kind === kind), key = 'kind:' + kind; if (!list.length) continue; const is = found ? has(key) : open.has(key) || (on?.kind === kind && !SIDE.shut.has(key)); rows.push({ d: 0, l: label, hd: true, open: is, do: fold(key), n: list.length }); if (is) for (const f of list) rows.push({ ...file(f, 1), sub: f.dir.replace(/\//g, ' / ') }) }
    return rows
  }
  const inside = (dir, d) => {
    const made = found ? [] : WORK.folders || [], own = files.filter(f => f.dir === dir), below = [...new Set([...made.filter(x => !every.some(f => (f.dir + '/').startsWith(x + '/'))), ...files.map(f => f.dir)].filter(x => x.startsWith(dir + '/')).map(x => x.slice(dir.length + 1).split('/')[0]))], tests = below.filter(x => x === 'tests')
    for (const f of own.filter(f => f.kind === 'project')) rows.push(file(f, d))
    for (const x of [...below.filter(x => x !== 'tests'), ...tests]) { const key = `${dir}/${x}`, is = has(key), all = files.filter(f => (f.dir + '/').startsWith(key + '/')), busy = !is && all.find(graphRun); rows.push({ d, i: is ? 'folder-opened' : 'folder', l: x, open: is, do: fold(key), path: key, sel: SIDE.newdir === key, ctx: '$folder:' + key, tag: busy ? sideRun(busy) : x === 'tests' && all.some(testFails) ? `<span class="bad row g4" title="${all.filter(testFails).map(f => f.name.replace('.fixture', '')).join(', ')} failed on this computer today 08:29">${icon('error', 's')}${all.filter(testFails).length} failed</span>` : '', n: is || busy ? undefined : x === 'tests' ? all.length : sum(all) || undefined }); if (is) inside(key, d + 1) }
    for (const f of own.filter(f => f.kind !== 'project')) rows.push(file(f, d))
  }
  const project = (p, d) => { if (!files.some(f => f.project === p)) return; const is = has(p), n = clean ? 0 : p === (frameOf().project || 'finance') && changedNow(sel, extra) > every.filter(isChanged).length ? changedNow(sel, extra) : every.filter(f => f.project === p && isChanged(f)).length; rows.push({ d, i: REPO_LIBRARIES[p] ? 'package' : 'project', l: p, hd: !d, open: is, do: fold(p), path: p, ctx: '$project:' + p, sel: sel === p, sub: REPO_LIBRARIES[p], n: n ? `${n} changed` : undefined }); if (is) inside(p, d + 1) }
  for (const p of [...new Set(['finance', 'logistics', 'customers', 'platform-ops', ...every.map(f => f.project)])]) if (!REPO_LIBRARIES[p]) project(p, 0)
  const libs = Object.keys(REPO_LIBRARIES).filter(p => files.some(f => f.project === p))
  if (libs.length) { const is = has('Libraries'); rows.push({ d: 0, i: 'folder-library', l: 'Libraries', hd: true, open: is, do: fold('Libraries') }); if (is) for (const p of libs) project(p, 1) }
  return rows
}
/** Like tree(), with an arrow of its own: fold is what a press on the arrow does, a press on the row does the rest. The part of the name that is typed in q is underlined. */
const sideTree = (rows, q = '') => { const part = q.includes(':') ? '' : q.trim().toLowerCase(), mark = text => { const at = part ? text.toLowerCase().indexOf(part) : -1; return at < 0 ? esc(text) : `${esc(text.slice(0, at))}<span class="acc b" style="text-decoration:underline">${esc(text.slice(at, at + part.length))}</span>${esc(text.slice(at + part.length))}` }; return `<div class="tree" role="tree">${each(rows, r => { const flat = r.hd && !['go', 'set', 'do', 'menu', 'fold', 'path', 'toast'].some(k => r[k]); return `<${flat ? 'div role="presentation"' : 'button type="button" role="treeitem"'} class="tr ${r.sel ? 'sel' : ''} ${r.off ? 'off' : ''} ${r.hd ? 'hd' : ''}" style="padding-left:${6 + (r.d || 0) * 14}px"${r.open === undefined ? '' : ` aria-expanded="${!!r.open}"`}${r.path ? ` data-side="${esc(r.path)}"` : ''}${attrs({ ...r, off: undefined })}><span class="tw"${r.fold ? ` role="button" aria-label="${r.open ? 'Close' : 'Open'} ${esc(r.l)}" data-do="${esc(r.fold)}"` : ''}>${r.open === undefined ? '' : icon(r.open ? 'chevron-down' : 'chevron-right')}</span>${r.i ? icon(r.i, r.i.startsWith('folder') ? 'fold' : '') : ''}<span class="lb" style="${r.sub ? 'flex:0 1 auto;min-width:max-content' : ''}">${mark(r.l)}</span>${r.sub ? `<span class="sub" style="flex:1 1 0;min-width:0">${esc(r.sub)}</span>` : ''}<span class="mt">${r.tag || ''}${r.n !== undefined ? esc(r.n) : ''}</span></${flat ? 'div' : 'button'}>` })}</div>` }
/** The box above a side bar. It filters while you type. */
const sideBox = (key, ph) => `<div class="search">${icon('search')}<input class="in" data-sidekey="${key}" value="${esc(SIDE[key])}" placeholder="${esc(ph)}" aria-label="${esc(ph)}">${SIDE[key] ? `<span style="position:absolute;right:2px;top:2px">${ib('close', 'Clear', { do: '$sb:clear:' + key, cls: 's' })}</span>` : ''}</div>`
/** The name in list that is nearest to q, when it is only a letter or two away. */
const nearest = (q, list) => { const far = (a, b) => { const row = Array.from({ length: b.length + 1 }, (_, k) => k); for (let i = 1; i <= a.length; i++) { let was = row[0]; row[0] = i; for (let j = 1; j <= b.length; j++) { const up = row[j]; row[j] = Math.min(up + 1, row[j - 1] + 1, was + (a[i - 1] === b[j - 1] ? 0 : 1)); was = up } } return row[b.length] }; const best = list.map(x => [far(q.toLowerCase(), x.toLowerCase()), x]).sort((a, b) => a[0] - b[0])[0]; return best && best[0] > 0 && best[0] <= Math.min(2, q.length - 2) ? best[1] : '' }
/** How many files have changes that are not committed: what the frame of the screen says, or the list with the files that were just made. The header, the row of the project and the foot of the side bar all read it. */
const changedNow = (sel, o = {}) => /^fix\//.test(frameOf().branch) ? frameOf().changed : frameOf().changed + [...o.add || [], ...NEW_FILES[sel] ? [NEW_FILES[sel]] : []].filter(x => !REPO_FILES.some(f => f.path === x)).length
const sideEngine = (sel, o = {}) => (s = {}) => {
  sideKeys(); const f = frameOf(), rows = engineRows(sel, { open: s.$open, ...o }), n = REPO_FILES.filter(sideFound).length, near = !n && SIDE.q && nearest(SIDE.q, [...new Set(REPO_FILES.flatMap(x => x.name.split('.')[0].split('-')))]), changed = changedNow(sel, o)
  const projects = new Set(REPO_FILES.map(x => x.project)).size
  return `<div class="side-h"><button type="button" class="row g4" style="flex:1;min-width:0" data-menu="$repos"><b class="ell">acme-data</b>${icon('chevron-down', 's')}</button>${ib('new-file', 'New file', { menu: '$new' })}${ib('collapse-all', 'Collapse all', { do: '$sb:closeall' })}${ib('ellipsis', 'More', { menu: '$engine' })}</div><div class="side-s" style="flex-direction:column;gap:6px">${sideBox('q', 'Filter: a name, kind: or uses:')}<div class="row g4"><span class="seg" role="group">${each([['folder', 'Folders'], ['kind', 'Kinds']], ([v, label]) => `<button type="button" aria-pressed="${SIDE.group === v}" data-do="$sb:group:${v}">${label}</button>`)}</span><span class="grow"></span>${btn(`Changed ${changed}`, { do: '$sb:changed', on: SIDE.changed })}</div></div><div class="fill scroll" data-keep="side">${sideTree(rows, SIDE.q)}${n ? '' : `<div class="pad sm dim">${/^uses:/i.test(SIDE.q.trim()) ? SIDE.q.trim().length > 5 ? `Nothing uses "${esc(SIDE.q.trim().slice(5).trim())}".` : 'Type a file, a table or a connection.' : /^kind:/i.test(SIDE.q.trim()) ? `There is no kind "${esc(SIDE.q.trim().slice(5))}".` : `No file has "${esc(SIDE.q)}" in its name.`}${near ? `<div style="margin-top:6px">Did you mean ${link(near, { do: '$sb:type:' + near })}?</div>` : ''}</div>`}</div><div class="side-f"><button type="button" class="row g4" data-go="shell/git">${icon('git-branch', 's')} ${esc(f.branch || 'main')} · ${changed} changed</button><span>${SIDE.q || SIDE.changed ? `${n} of ${REPO_FILES.length} files` : `${projects} projects, ${graphsOf()} graphs`}</span></div>`
}

/* ================ The facts every area shares. Change them here only. facts2.md lists them all with an example ================ */

/* ---- people ---- */
const PEOPLE = { kari: ['Kari Nordby', 'data engineer'], jonas: ['Jonas Lind', 'database administrator, approver'], priya: ['Priya Raman', 'operator on call'], mateo: ['Mateo Silva', 'platform engineer'], aisha: ['Aisha Khan', 'server administrator'] }
/** Who is in which group of Entra ID. Night watch has one member whose access ended today at 08:43, one minute from now. */
const TEAMS = { 'Acme Data Team': ['Kari Nordby', 'Jonas Lind', 'Priya Raman', 'Mateo Silva', 'Aisha Khan', 'Ola Vik'], 'Night watch': ['Ola Vik', 'Sara Holm', 'Tim Ek', 'Nora Berg'] }
/** Access to rune-prod: [id, who, kind, role, projects ('' all), where, sees row data, since, given by, ends ('' never)]. */
const ACCESS = [
  ['g1', 'Acme Data Team', 'group', 'Viewer', '', 'rune-prod', 0, '3 June', 'Aisha Khan', ''], ['g2', 'Kari Nordby', '', 'Developer', 'finance|logistics|customers', 'Production', 1, '3 June', 'Aisha Khan', ''], ['g3', 'Kari Nordby', '', 'Operator', 'finance|logistics|customers', 'Production', 1, '8 Sep', 'Mateo Silva', ''],
  ['g4', 'Priya Raman', '', 'Operator', '', 'Production', 0, '3 June', 'Aisha Khan', ''], ['g5', 'Night watch', 'group', 'Night shift', '', 'Production', 0, '2 Nov', 'Aisha Khan', ''], ['g6', 'Jonas Lind', '', 'Release approver', '', 'Production', 1, '3 June', 'Aisha Khan', ''],
  ['g7', 'Mateo Silva', '', 'Environment manager', '', 'Production', 0, '3 June', 'Aisha Khan', ''], ['g8', 'Mateo Silva', '', 'Operator', 'platform-ops', 'Production', 0, '14 Aug', 'Aisha Khan', ''], ['g9', 'Aisha Khan', '', 'Server administrator', '', 'rune-prod', 0, '3 June', 'setup', ''],
  ['g10', 'Aisha Khan', '', 'Release approver', '', 'Production', 0, '3 June', 'setup', ''], ['g15', 'Aisha Khan', '', 'Environment manager', '', 'Production', 0, '26 Nov', 'Aisha Khan', ''], ['g11', 'admin', 'Varia account', 'Server administrator', '', 'rune-prod', 0, '3 June', 'setup', '']
]
/** Who may do one thing to one project in Production, as keys of PEOPLE. what: view (any role on it, also through a group), operate, retry (also run as it is, and stop: the role Night shift has them too), approve, manage, administer, rows. */
const canDo = (what, project = 'finance') => typeof SAVED !== 'undefined' && SAVED.get('who can')?.[`${what} ${project}`] || (what === 'retry' ? [...canDo('operate', project), 'Night watch'] : ({ view: Object.keys(PEOPLE), operate: project === 'platform-ops' ? ['priya', 'mateo'] : ['kari', 'priya'], approve: ['jonas', 'aisha'], manage: ['mateo', 'aisha'], administer: ['aisha'], rows: project === 'platform-ops' ? ['jonas'] : ['kari', 'jonas'] })[what] || [])
/** ['Kari Nordby', 'Priya Raman'] becomes "Kari or Priya". Takes keys of PEOPLE too. */
const anyOf = list => { const n = list.map(x => TEAMS[x] ? x : (PEOPLE[x]?.[0] || x).split(' ')[0]); return n.length > 1 ? `${n.slice(0, -1).join(', ')} or ${n.at(-1)}` : n[0] || 'Nobody' }

/* ---- jobs ---- */
/** Jobs of rune-prod, Production. [name, state, what happens next, last start, took, usual, started by, project, graph, last 14 outcomes (o ok, x failed, ? unknown, w waiting, r running, - none)] */
const JOBS = [
  ['Nightly orders', 'bad', 'Runs next tomorrow at 02:15. Execution 1234 can be retried before then', '02:15', '4 min 12 s', '6 min 40 s', 'Every night 02:15', 'finance', 'load-orders', 'oooooooxooooox'],
  ['Card settlement', 'unk', 'Execution 1238 waits for a person. Runs next tomorrow at 04:00, if that is settled', '04:00', '2 min 51 s', '3 min 5 s', 'Every day 04:00', 'finance', 'settle-cards', 'ooooooooooooo?'],
  ['Check customers', 'wait', 'Waiting for today: Nightly orders has not succeeded', 'Tue 22 Dec 02:23', '1 min 8 s', '1 min 10 s', 'Day is loaded', 'customers', 'check-customers', 'ooooooo-ooooow'],
  ['Roll out shop', 'run', 'Running: web-01 to web-04 done, health check before web-05 to web-08', '08:40', '2 min so far', '3 min 10 s', 'By hand only', 'platform-ops', 'roll-out-shop', 'oooooooxooooor'],
  ['Export partners', 'wait', 'Execution 1240 waits for a file from Fjord Trading until 10:00', '06:00', '4 min 8 s, then waits', '4 min', 'Working days 06:00', 'customers', 'export-partners', 'ooooooooooooow'],
  ['Patch hosts', 'off', 'Will not run: disabled by Mateo Silva until Mon 4 January 06:00. Execution 1250 waits for approval', '07:20', '6 min, then waits', '40 min', 'Sundays 03:00', 'platform-ops', 'patch-hosts', 'oooooooooooxow'],
  ['Stage stock', 'ok', 'Runs next tomorrow at 01:00', '01:00', '13 min 58 s', '14 min', 'Every night 01:00', 'logistics', 'stage-stock', 'oooooooooooooo'],
  ['Stage deps', 'ok', 'Runs next tomorrow at 01:00', '01:00', '51 min 40 s', '18 min', 'Every night 01:00', 'logistics', 'stage-deps', 'oooooooooooooo'],
  ['Stage combo', 'ok', 'Runs next tomorrow at 01:30, once Stage stock and Stage deps have succeeded', '01:52', '13 min 47 s', '14 min', 'Every night 01:30', 'logistics', 'stage-combo', 'oooooooooxoooo'],
  ['Sync loyalty', 'ok', 'Runs next today at 08:45', '08:30', '41 s', '40 s', 'Every 15 minutes, 06:00 to 22:00', 'customers', 'sync-loyalty', 'oooooooooooooo'],
  ['Track parcels', 'ok', 'Runs when a carrier update arrives. Execution 1257 waits for an answer', '08:36', '3 s', '3 s', 'Carrier update', 'logistics', 'track-parcels', 'oooooooooooowo'],
  ['Import invoices', 'run', 'Running now. Runs when an invoice file arrives, and today at 18:00', '08:41', '40 s so far', '40 s', 'Invoice file arrived; Every day 18:00', 'finance', 'import-invoices', 'ooooooooooxoor'],
  ['Check hosts', 'ok', 'Runs next tomorrow at 06:30. Only looks', '06:30', '3 min 14 s', '3 min', 'Every day 06:30', 'platform-ops', 'patch-hosts', 'oooooooooooooo'],
  ['Month-end sales', 'ok', 'Runs next Thu 31 December at 20:00', 'Mon 30 Nov 20:00', '1 h 12 min', '1 h 9 min', 'Last working day of the month 20:00', 'finance', 'full-load-sales', '--------oooooo']
]
/** Jobs of rune-prod-us, Production US, as of 08:31, and of rune-dev, Test. The same ten fields. Development has no jobs. */
const JOBS_US = [
  ['Nightly orders US', 'run', 'It was running and may still be', '08:15', '16 min then', '19 min', 'Every night 02:15, New York', 'finance', 'load-orders', 'ooooooooooooor'], ['Sync loyalty US', 'run', 'It was running and may still be', '08:30', '1 min then', '1 min 5 s', 'Every 15 minutes', 'customers', 'sync-loyalty', 'ooooooooooooor'],
  ['Stage stock US', 'ok', 'Runs next tomorrow at 07:00', '07:00', '9 min 40 s', '9 min 30 s', 'Every night 01:00, New York', 'logistics', 'stage-stock', 'oooooooooooooo'], ['Card settlement US', 'ok', 'Runs next today at 10:00', 'Tue 22 Dec 10:00', '1 min 58 s', '2 min', 'Every day 04:00, New York', 'finance', 'settle-cards', 'oooooooooooooo'],
  ['Track parcels US', 'ok', 'Runs when a carrier update arrives', '08:29', '3 s', '3 s', 'Carrier update', 'logistics', 'track-parcels', 'oooooooooooooo'], ['Import invoices US', 'ok', 'Runs when an invoice file arrives', '07:51', '44 s', '45 s', 'Invoice file arrived', 'finance', 'import-invoices', 'oooooooooooooo'],
  ['Export partners US', 'ok', 'Runs next today at 12:00', 'Tue 22 Dec 12:00', '3 min 12 s', '3 min', 'Working days 06:00, New York', 'customers', 'export-partners', 'oooooooooooooo'], ['Check hosts US', 'ok', 'Runs next today at 12:30', 'Tue 22 Dec 12:30', '1 min 50 s', '2 min', 'Every day 06:30, New York', 'platform-ops', 'patch-hosts', 'oooooooooooooo'],
  ['Roll out shop US', 'ok', 'By hand only', 'Thu 10 Dec 16:52', '2 min 40 s', '3 min', 'By hand only', 'platform-ops', 'roll-out-shop', '---------ooooo'], ['Patch hosts US', 'ok', 'Runs next Sun 27 December at 09:00', 'Sun 20 Dec 09:00', '21 min', '20 min', 'Sundays 03:00, New York', 'platform-ops', 'patch-hosts', '---ooooooooooo'],
  ['Month-end sales US', 'ok', 'Runs next Fri 1 January at 02:00', 'Tue 1 Dec 02:00', '41 min', '40 min', 'Last working day of the month 20:00, New York', 'finance', 'full-load-sales', '----------oooo']
]
const JOBS_TEST = [
  ['Nightly orders', 'ok', 'Runs next tomorrow at 02:45. Release finance 41', '02:45', '58 s', '1 min 2 s', 'Every night 02:45', 'finance', 'load-orders', 'ooooooooooxooo'], ['Stage stock', 'ok', 'Runs next tomorrow at 02:30', '02:30', '1 min 4 s', '1 min', 'Every night 02:30', 'logistics', 'stage-stock', 'oooooooooooooo'],
  ['Patch hosts', 'run', 'Running on 100 lab machines', '08:33', '9 min so far', '16 min', 'By hand only', 'platform-ops', 'patch-hosts', '--------xooxor'], ['Import invoices', 'off', 'Will not run: disabled by Kari Nordby on Fri 18 December. New invoice layout', 'Fri 18 Dec 14:50', '21 s', '20 s', 'Invoice file arrived; Every day 18:00', 'finance', 'import-invoices', 'ooooooooooo---'],
  ['Sync loyalty', 'off', 'Will not run: disabled by Kari Nordby until Mon 4 January', 'Fri 18 Dec 16:00', '38 s', '40 s', 'Every hour', 'customers', 'sync-loyalty', 'ooooooooooo---'], ['Roll out shop', 'ok', 'Runs when a new version of the shop arrives', '08:01', '1 min 12 s', '1 min', 'Built files arrived', 'platform-ops', 'roll-out-shop', '----oxoooooooo'],
  ['Check hosts', 'ok', 'Runs next Mon 28 December at 06:10', 'Mon 21 Dec 06:10', '4 min 2 s', '4 min', 'Mondays 06:10', 'platform-ops', 'patch-hosts', 'oooooooooooooo']
]
/** Places where jobs run: key, server, environment. off: does not answer since 08:31. */
const JOBS_AT = { prod: { server: 'rune-prod', name: 'Production', jobs: JOBS }, us: { server: 'rune-prod-us', name: 'Production US', jobs: JOBS_US, off: '08:31' }, test: { server: 'rune-dev', name: 'Test', jobs: JOBS_TEST }, dev: { server: 'rune-dev', name: 'Development', jobs: [] } }
const jobNamed = name => JOBS.find(j => j[0] === name), outcomes = text => each([...text], c => ({ o: `<span class="ok" title="Succeeded">${icon('pass', 's')}</span>`, x: `<span class="bad" title="Failed">${icon('error', 's')}</span>`, '?': `<span class="warn" title="Unknown">${icon('question', 's')}</span>`, w: `<span class="info" title="Waiting">${icon('watch', 's')}</span>`, r: `<span class="info" title="Running">${icon('sync', 's')}</span>`, '-': '<span class="i s"></span>' })[c])

/* ---- releases ---- */
/**
 * Releases per project in Production, newest first: {no, commit, what, by, at (submitted), ok (approved by), live, till, state: wait|live|old|back|gone, why}.
 * A release gets one number when it is built, and that number is the same build in every environment and on every server: see WHERE_LIVE.
 * The number comes from the server whose builder builds the project: here rune-dev, with builder-dev. It gives the next one when a build has succeeded. Git has no part in it.
 * A number that is missing here was built and never sent to Production. Never write a number by hand: use releaseNow, liveNow, buildNo and newNo.
 * finance 42 is one thing only: the fix of finance 40 on the branch fix/finance-40. What is made after it is 43, 44, and so on.
 */
const RELEASES = {
  finance: [
    { no: 41, commit: '8f2b6a9', what: '2 graphs, 1 parameter', by: 'Kari Nordby', at: '22 Dec 15:42', ok: '', live: '', till: '', state: 'wait', why: 'Read batch size from a parameter' },
    { no: 40, commit: 'c41d7e2', what: '3 graphs', by: 'GitHub main', at: '18 Dec 14:58', ok: 'Jonas Lind', live: '18 Dec 15:40', till: '', state: 'live', why: '' },
    { no: 39, commit: 'b52c7aa', what: '1 graph', by: 'Kari Nordby', at: '4 Dec 11:20', ok: 'Jonas Lind', live: '4 Dec 13:05', till: '18 Dec 15:40', state: 'old', why: '' },
    { no: 38, commit: '41d8e0c', what: 'no graph, 1 note', by: 'Mateo Silva', at: '1 Dec 08:55', ok: 'Aisha Khan', live: '1 Dec 09:10', till: '4 Dec 13:05', state: 'old', why: 'Say which machine warehouse is' },
    { no: 37, commit: '77d0e3f', what: '4 graphs', by: 'Kari Nordby', at: '28 Nov 14:00', ok: '', live: '', till: '', state: 'back', why: 'Jonas Lind: "Add an index first"' },
    { no: 36, commit: '2ee810b', what: '2 graphs', by: 'GitHub main', at: '26 Nov 10:31', ok: 'Jonas Lind', live: '26 Nov 12:44', till: '1 Dec 09:10', state: 'old', why: '' },
    { no: 35, commit: '0c9be71', what: '1 graph, 1 value', by: 'Kari Nordby', at: '19 Nov 13:15', ok: 'Jonas Lind', live: '19 Nov 15:02', till: '26 Nov 12:44', state: 'old', why: '' },
    { no: 34, commit: 'e2f7704', what: '5 graphs', by: 'GitHub main', at: '11 Nov 09:20', ok: 'Aisha Khan', live: '11 Nov 10:05', till: '19 Nov 15:02', state: 'old', why: '' },
    { no: 33, commit: 'b7a9012', what: '5 graphs', by: 'Kari Nordby', at: '11 Nov 08:52', ok: '', live: '', till: '', state: 'gone', why: 'Withdrawn by Kari Nordby' },
    { no: 32, commit: '6d10c3a', what: '1 graph', by: 'GitHub main', at: '12 Oct 10:40', ok: 'Jonas Lind', live: '12 Oct 11:26', till: '11 Nov 10:05', state: 'old', why: '' },
    { no: 31, commit: 'e07b4a5', what: '43 graphs: engine 2', by: 'Mateo Silva', at: '21 Sep 08:30', ok: 'Jonas Lind', live: '21 Sep 09:15', till: '12 Oct 11:26', state: 'old', why: '' },
    { no: 30, commit: '19b7d0e', what: '3 graphs', by: 'GitHub main', at: '2 Sep 13:05', ok: 'Jonas Lind', live: '2 Sep 14:20', till: '21 Sep 09:15', state: 'old', why: '' },
    { no: 29, commit: 'a83f1d6', what: '2 graphs', by: 'Kari Nordby', at: '24 Aug 10:02', ok: 'Jonas Lind', live: '24 Aug 11:15', till: '2 Sep 14:20', state: 'old', why: '' },
    { no: 28, commit: '5c20e9b', what: '38 graphs', by: 'Kari Nordby', at: '4 June 08:40', ok: 'Aisha Khan', live: '4 June 09:05', till: '24 Aug 11:15', state: 'old', why: 'First release on rune-prod with this name' }
  ],
  logistics: [
    { no: 22, commit: '07b2e94', what: '5 graphs, 4 values', by: 'GitHub main', at: '9 Dec 10:20', ok: 'Jonas Lind', live: '9 Dec 11:20', till: '', state: 'live', why: 'Carriers, sites and doors are values now' },
    { no: 21, commit: '3d5fa18', what: '2 graphs', by: 'Kari Nordby', at: '23 Nov 13:40', ok: 'Jonas Lind', live: '23 Nov 14:12', till: '9 Dec 11:20', state: 'old', why: '' }, { no: 20, commit: 'c09e7b3', what: '1 graph', by: 'Mateo Silva', at: '6 Oct 13:50', ok: 'Aisha Khan', live: '6 Oct 14:20', till: '23 Nov 14:12', state: 'old', why: 'Track parcels' }
  ],
  customers: [
    { no: 17, commit: '9d3e0c1', what: '1 graph', by: 'Kari Nordby', at: '14 Dec 11:45', ok: 'Jonas Lind', live: '14 Dec 13:02', till: '', state: 'live', why: '' },
    { no: 16, commit: '6b41f0a', what: '2 graphs', by: 'GitHub main', at: '8 Dec 09:10', ok: 'Jonas Lind', live: '8 Dec 10:30', till: '14 Dec 13:02', state: 'old', why: 'Check customers' }, { no: 15, commit: 'f7703ce', what: '2 graphs', by: 'Kari Nordby', at: '23 Nov 12:55', ok: 'Jonas Lind', live: '23 Nov 13:20', till: '8 Dec 10:30', state: 'old', why: '' }
  ],
  'platform-ops': [
    { no: 9, commit: '51ac7f0', what: '1 graph', by: 'Mateo Silva', at: '11 Dec 13:40', ok: 'Jonas Lind', live: '11 Dec 14:30', till: '', state: 'live', why: '' },
    { no: 8, commit: '2ab61d8', what: '2 graphs', by: 'Mateo Silva', at: '30 Nov 15:20', ok: 'Jonas Lind', live: '30 Nov 16:05', till: '11 Dec 14:30', state: 'old', why: '' }, { no: 7, commit: 'd8e2c47', what: '1 graph', by: 'Mateo Silva', at: '30 Sep 13:00', ok: 'Aisha Khan', live: '30 Sep 13:25', till: '30 Nov 16:05', state: 'old', why: 'Patch hosts' },
    { no: 6, commit: '90b1a5e', what: '1 graph', by: 'Mateo Silva', at: '10 June 10:00', ok: 'Aisha Khan', live: '10 June 10:20', till: '30 Sep 13:25', state: 'old', why: 'Roll out shop' }
  ]
}
/** The fix of finance 40, once it is made (shell/fix-release, servers/deploy?case=hot, runs/retry-fixed). Before that nobody knows the number. */
const FIX_42 = { no: 42, commit: 'd2f81c6', what: '1 graph, from fix/finance-40', branch: 'fix/finance-40', by: 'Kari Nordby', at: 'today 08:40', ok: 'Jonas Lind', live: 'today 08:44', state: 'live', why: 'Look up the answer of the bank' }
/** The release of each project in each environment: [number, commit, live since]. dev, test, prod, us. */
const WHERE_LIVE = {
  finance: { dev: [41, '8f2b6a9', '22 Dec 15:41'], test: [41, '8f2b6a9', '22 Dec 15:44'], prod: [40, 'c41d7e2', '18 Dec 15:40'], us: [38, '41d8e0c', '3 Dec 10:12'] },
  logistics: { dev: [24, '5e7a0f4', '21 Dec 16:52'], test: [24, '5e7a0f4', '21 Dec 17:05'], prod: [22, '07b2e94', '9 Dec 11:20'], us: [22, '07b2e94', '10 Dec 16:31'] },
  customers: { dev: [18, '4c1be02', '18 Dec 08:52'], test: [18, '4c1be02', '18 Dec 09:05'], prod: [17, '9d3e0c1', '14 Dec 13:02'], us: [17, '9d3e0c1', '15 Dec 09:20'] },
  'platform-ops': { dev: [11, 'b03c9d1', '22 Dec 11:08'], test: [11, 'b03c9d1', '22 Dec 11:12'], prod: [9, '51ac7f0', '11 Dec 14:30'], us: [8, '2ab61d8', '1 Dec 14:05'] }
}
/** The number that the next build of a project gets. It is above every number that exists anywhere. */
const newNo = project => Math.max(0, ...(RELEASES[project] || []).map(r => r.no), ...Object.values(WHERE_LIVE[project] || {}).map(x => x[0]), project === 'finance' ? FIX_42.no : 0) + 1
/** The number of the build of a commit, or the next one when it was not built yet. */
const buildNo = (project, commit) => Object.values(WHERE_LIVE[project] || {}).find(x => x[1] === commit)?.[0] ?? (RELEASES[project] || []).find(r => r.commit === commit)?.no ?? newNo(project)
/** What is live in Production after what was done: approving 41, going back to 39 or making 42 changes it. [number, commit, live since]. Executions of before keep releaseNow(). */
const liveNow = project => typeof DONE !== 'undefined' && wentBack(project) ? [wentBack(project).no, RELEASES[project].find(r => r.no === wentBack(project).no).commit, '23 Dec ' + wentBack(project).at] : typeof DONE !== 'undefined' && connLive(project) ? [connLive(project).no, connLive(project).commit || WHERE_LIVE[project].prod[1], '23 Dec ' + connLive(project).okAt] : project !== 'finance' || typeof DONE === 'undefined' ? WHERE_LIVE[project].prod : DONE.has('live43') ? [43, SAVED.get('held 43')?.hash || 'e5c19b7', '23 Dec ' + actAt('live43')] : DONE.has('fix') ? [42, 'd2f81c6', '23 Dec 08:44'] : DONE.has('approve') ? [41, '8f2b6a9', '23 Dec ' + actAt('approve')] : WHERE_LIVE.finance.prod
/** releaseNow('finance') is 'finance 40', releaseNow('finance', 'test') is 'finance 41'. */
const releaseNow = (project, where = 'prod') => project === 'finance' && where === 'test' && typeof DONE !== 'undefined' && DONE.has('submit43') ? 'finance 43' : `${project} ${WHERE_LIVE[project]?.[where]?.[0] ?? ''}`.trim()

/** Changes of jobs, events and values in Production. One counter for all: [version ('' for a switch), when, who (key of PEOPLE), what, why, [[thing, part, before, after]], kind, job]. */
const ENV_VERSIONS = [
  ['212', 'Tue 22 Dec 15:48', 'kari', 'Nightly orders', 'Must be done before the shops open', [['Nightly orders', 'Must have succeeded by', 'not set', '06:00']], 'Jobs'],
  ['211', 'Mon 21 Dec 10:14', 'mateo', 'crm', 'The password was due', [['crm', 'Password', 'the old one', 'a new one']], 'Values'],
  ['', 'Fri 18 Dec 16:05', 'mateo', 'Patch hosts disabled until Mon 4 January 06:00', 'No host changes over Christmas', [], 'Jobs', 'Patch hosts'],
  ['210', 'Thu 17 Dec 11:31', 'kari', 'Every night 01:00, 2 jobs move', 'Stock files arrive later', [['Every night 01:00', 'Time', '00:45', '01:00'], ['Stage stock', 'Next start then', 'Fri 18 Dec 00:45', 'Fri 18 Dec 01:00'], ['Stage deps', 'Next start then', 'Fri 18 Dec 00:45', 'Fri 18 Dec 01:00'], ['Stage combo', 'Time limit', '4 h', '12 h']], 'Events'],
  ['209', 'Wed 16 Dec 10:12', 'priya', 'Import invoices', 'Files are sometimes still being written', [['Import invoices', 'Retries', '0', '2, 10 min apart']], 'Jobs'],
  ['208', 'Mon 14 Dec 10:02', 'priya', 'Import of 4 jobs, from acme-data 7f21c0e', 'Same rules as in Test', [['Stage stock', 'If the job is busy', 'let it wait', 'skip it'], ['Stage deps', 'If the job is busy', 'let it wait', 'skip it'], ['Stage combo', 'Time limit', 'not set', '4 h'], ['Card settlement', 'After an unknown result', 'start anyway', 'wait for a person']], 'Jobs'],
  ['', 'Sat 12 Dec 13:55', 'priya', 'Every 15 minutes enabled', 'The web API allows it now', [], 'Events', 'Sync loyalty'],
  ['207', 'Fri 11 Dec 14:20', 'kari', 'Undo of 206', 'DK is ready after all', [['Nightly orders', 'regions', 'NO, SE', 'NO, SE, DK']], 'Jobs'],
  ['206', 'Fri 11 Dec 13:58', 'kari', 'Nightly orders', 'DK moves to its own job', [['Nightly orders', 'regions', 'NO, SE, DK', 'NO, SE']], 'Jobs'],
  ['205', 'Wed 9 Dec 11:20', 'mateo', 'slack', 'The app was installed again', [['slack', 'Token', 'the old one', 'a new one']], 'Values'],
  ['204', 'Wed 9 Dec 10:41', 'aisha', 'stageParts', 'Stage stock was too slow', [['stageParts', 'Value', '4', '12']], 'Values'],
  ['203', 'Wed 9 Dec 10:02', 'mateo', '4 values for logistics', 'New with logistics 22', [['stockSites', 'Value', 'not there', 'new'], ['keepStageDays', 'Value', 'not there', 'new'], ['carriers', 'Value', 'not there', 'new'], ['dockDoors', 'Value', 'not there', 'new']], 'Values'],
  ['202', 'Tue 8 Dec 09:40', 'priya', 'Carrier update', 'Nordpost sends more types now', [['Carrier update', 'Only if', 'always', 'type is parcel.status']], 'Events'],
  ['201', 'Thu 3 Dec 15:15', 'mateo', 'Check hosts', 'Look before the working day starts', [['Check hosts', 'Started by', 'Every day 09:00', 'Every day 06:30']], 'Jobs'],
  ['200', 'Wed 2 Dec 09:12', 'aisha', 'bank and settleCutoff', 'The bank closes later now', [['bank', 'Password', 'the old one', 'a new one'], ['settleCutoff', 'Value', '22:00', '23:30']], 'Values'],
  ['199', 'Tue 1 Dec 13:00', 'aisha', '2 values for customers', 'Asked by Kari Nordby', [['loyaltyPage', 'Value', '200', '500'], ['maxMissing', 'Value', '0.5', '0.1']], 'Values'],
  ['198', 'Tue 1 Dec 08:55', 'mateo', 'warehouse', 'Moved to the new server', [['warehouse', 'Server', 'DWH00', 'DWH01']], 'Values'],
  ['197', 'Mon 30 Nov 09:12', 'priya', 'Calendar Norway', 'Stocktaking', [['Norway', 'Sat 19 December 2026', 'off', 'working']], 'Calendars'],
  ['196', 'Fri 27 Nov 14:12', 'aisha', 'fullLoadParts', 'Month-end took too long', [['fullLoadParts', 'Value', '8', '16']], 'Values']
]

/* ---- executions ---- */
/** Every execution since 01:00 on rune-prod, Production, oldest first. [number, job, project, started, took, state, what it says, started by] */
const EXECS = [
  [1229, 'Stage stock', 'logistics', '01:00:00', '13:58', 'ok', 'Succeeded', 'Every night 01:00'], [1230, 'Stage deps', 'logistics', '01:00:00', '51:40', 'ok', 'Succeeded, 3 times slower than usual', 'Every night 01:00'],
  [1231, 'Track parcels', 'logistics', '01:37:09', '0:03', 'ok', 'Succeeded', 'Carrier update'], [1232, 'Stage combo', 'logistics', '01:52:08', '13:47', 'ok', 'Succeeded. Due 01:30, waited 22 min for Stage deps', 'Every night 01:30'],
  [1233, 'Track parcels', 'logistics', '02:03:40', '0:04', 'ok', 'Succeeded', 'Carrier update'], [1234, 'Nightly orders', 'finance', '02:15:00', '4:12', 'bad', 'SQL error 1105 in region SE, part 4 of 8', 'Every night 02:15'],
  [1235, 'Import invoices', 'finance', '02:48:12', '0:28', 'bad', 'File was still being written. Retried by 1236', 'Invoice file arrived'], [1236, 'Import invoices', 'finance', '02:58:40', '0:51', 'ok', 'Succeeded, try 2 of 3', 'Automatic retry of 1235'],
  [1237, 'Track parcels', 'logistics', '03:48:17', '0:03', 'ok', 'Succeeded', 'Carrier update'], [1238, 'Card settlement', 'finance', '04:00:00', '2:51', 'unk', 'The answer of the bank was lost. Waits for a person', 'Every day 04:00'],
  [1239, 'Track parcels', 'logistics', '05:06:30', '0:04', 'ok', 'Succeeded', 'Carrier update'], [1240, 'Export partners', 'customers', '06:00:00', '4:08', 'wait', 'Waits for a file from Fjord Trading until 10:00', 'Working days 06:00'],
  [1241, 'Sync loyalty', 'customers', '06:00:00', '0:41', 'ok', 'Succeeded', 'Every 15 minutes'], [1242, 'Sync loyalty', 'customers', '06:15:00', '0:39', 'ok', 'Succeeded', 'Every 15 minutes'],
  [1243, 'Check hosts', 'platform-ops', '06:30:00', '3:14', 'ok', 'Succeeded. web-03 differs in 1 thing', 'Every day 06:30'], [1244, 'Sync loyalty', 'customers', '06:30:00', '0:44', 'ok', 'Succeeded', 'Every 15 minutes'],
  [1245, 'Sync loyalty', 'customers', '06:45:00', '0:38', 'ok', 'Succeeded', 'Every 15 minutes'], [1246, 'Track parcels', 'logistics', '06:52:03', '0:03', 'ok', 'Succeeded', 'Carrier update'],
  [1247, 'Sync loyalty', 'customers', '07:00:00', '0:41', 'ok', 'Succeeded', 'Every 15 minutes'], [1248, 'Import invoices', 'finance', '07:12:33', '0:49', 'ok', 'Succeeded', 'Invoice file arrived'],
  [1249, 'Sync loyalty', 'customers', '07:15:00', '0:41', 'ok', 'Succeeded', 'Every 15 minutes'], [1250, 'Patch hosts', 'platform-ops', '07:20:06', '6:02', 'wait', 'Waits for approval before restarting db-01', 'Mateo Silva, Run now'],
  [1251, 'Sync loyalty', 'customers', '07:30:00', '0:40', 'ok', 'Succeeded', 'Every 15 minutes'], [1252, 'Track parcels', 'logistics', '07:41:55', '0:03', 'ok', 'Succeeded', 'Carrier update'],
  [1253, 'Sync loyalty', 'customers', '07:45:00', '0:42', 'ok', 'Succeeded', 'Every 15 minutes'], [1254, 'Sync loyalty', 'customers', '08:00:00', '0:39', 'ok', 'Succeeded', 'Every 15 minutes'],
  [1255, 'Roll out shop', 'platform-ops', '08:12:20', '0:19', 'ok', 'Preview only, nothing changed', 'Mateo Silva, Preview'], [1256, 'Sync loyalty', 'customers', '08:15:00', '0:39', 'ok', 'Succeeded', 'Every 15 minutes'],
  [1257, 'Track parcels', 'logistics', '08:22:18', '0:04', 'wait', 'Waits for an answer from the carrier until 09:22', 'Carrier update'], [1258, 'Sync loyalty', 'customers', '08:30:00', '0:41', 'ok', 'Succeeded', 'Every 15 minutes'],
  [1259, 'Track parcels', 'logistics', '08:36:44', '0:03', 'ok', 'Succeeded', 'Carrier update'], [1260, 'Roll out shop', 'platform-ops', '08:40:02', '2:07', 'run', '4 of 8 machines done', 'Mateo Silva, Run now'], [1261, 'Import invoices', 'finance', '08:41:20', '0:40', 'run', 'Reading invoices-0831.csv', 'Invoice file arrived']
]
/** Counts since 01:00, from EXECS: {n: 33, ok: 25, bad: 2, unk: 1, wait: 3, run: 2, solved: 1}. */
const TODAY_COUNTS = Object.fromEntries([['n', EXECS.length], ...['ok', 'bad', 'unk', 'wait', 'run'].map(k => [k, EXECS.filter(e => e[5] === k).length]), ['solved', 1]])
/** The last 30 nights of Nightly orders, 24 November to 23 December: seconds, rows loaded, and the three that failed. */
const NIGHT_SECONDS = [346, 355, 368, 388, 375, 324, 382, 375, 188, 388, 424, 382, 403, 400, 409, 400, 413, 430, 410, 366, 423, 411, 425, 431, 469, 430, 379, 440, 391, 252]
const NIGHT_LOADED = [220408, 215422, 218379, 235848, 219415, 189871, 218057, 222121, 0, 221232, 239861, 222537, 193158, 223990, 227015, 223085, 223540, 239524, 224210, 195031, 229654, 225481, 225820, 71914, 241243, 227940, 200738, 227524, 227793, 136220]
const NIGHT_FAILED = { 8: ['SQL error 1205, deadlock', '02:18', 'Retried by Priya Raman at 08:05, complete at 08:11'], 23: ['SQL error -2, DWH01 did not answer in time', '02:22', 'Retried by Priya Raman at 02:41, complete at 02:46'], 29: ['SQL error 1105, no room in Warehouse', '02:19', 'Can be retried until tomorrow 02:15'] }

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'June', 'July', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** Day k of the last 30: dayOf(0) is 'Tue 24 Nov', dayOf(29) is 'Wed 23 Dec'. */
const dayLabel = ms => { const d = new Date(ms); return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]}` }, dayOf = k => dayLabel(Date.UTC(2026, 10, 24 + k))
const tookText = s => s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
/**
 * Every execution of rune-prod, Production, before EXECS: 1 (4 June) to 1228 (22 December 23:12), oldest first. The fields of EXECS, then the day and the release:
 * [number, job, project, started, took, state, what it says, started by, 'Tue 22 Dec', 'finance 40'].
 * It is worked out once from the times of the jobs. The numbers that screens name are pinned. Between two pins Track parcels fills what is left.
 */
const PAST = (() => {
  const at = (month, day, h, m, s = 0) => Date.UTC(2026, month - 1, day, h, m, s) / 1000, rows = [], some = (k, n) => { const x = Math.sin(k * 12.9898 + 4.1) * 43758.5453; return Math.floor((x - Math.floor(x)) * n) }
  const add = (t, job, by, took, o = {}) => rows.push({ t, job, by, took, st: 'ok', say: 'Succeeded', ...o })
  const RUN = who => who + ', Run now', FILE = 'Invoice file arrived', EXIT = 'nginx did not restart on web-05'
  // Before the daily jobs of 24 November: month ends, rollouts, installs, and patches from October on.
  add(at(6, 11, 10, 41), 'Roll out shop', RUN('Mateo Silva'), 171); add(at(6, 30, 20, 0), 'Month-end sales', 'Last working day of the month 20:00', 3702)
  add(at(7, 2, 11, 5), 'Roll out shop', RUN('Mateo Silva'), 174); add(at(7, 31, 20, 0), 'Month-end sales', 'Last working day of the month 20:00', 3790); add(at(8, 6, 13, 30), 'Roll out shop', RUN('Mateo Silva'), 183); add(at(8, 27, 10, 12), 'Roll out shop', RUN('Mateo Silva'), 180)
  add(at(8, 31, 20, 0), 'Month-end sales', 'Last working day of the month 20:00', 3911); add(at(9, 2, 14, 10), 'Install price-tags', RUN('Mateo Silva'), 204); add(at(9, 17, 11, 20), 'Roll out shop', RUN('Mateo Silva'), 186); add(at(9, 30, 16, 48), 'Month-end sales', RUN('Kari Nordby'), 4062)
  add(at(10, 1, 9, 30), 'Roll out shop', RUN('Mateo Silva'), 188); add(at(10, 1, 13, 40), 'Patch hosts', RUN('Mateo Silva'), 2284); add(at(10, 3, 15, 44), 'Install carrier-api', RUN('Mateo Silva'), 62); add(at(10, 9, 11, 10), 'Install price-tags', RUN('Mateo Silva'), 211); add(at(10, 21, 15, 9), 'Roll out shop', RUN('Mateo Silva'), 191)
  add(at(10, 30, 20, 0), 'Month-end sales', 'Last working day of the month 20:00', 4118); add(at(11, 6, 12, 22), 'Roll out shop', RUN('Mateo Silva'), 96, { st: 'bad', say: 'The health check of web-01 failed 10 times' }); add(at(11, 6, 12, 41), 'Roll out shop', 'Mateo Silva, Retry', 192); add(at(11, 12, 10, 2), 'Install carrier-api', RUN('Mateo Silva'), 58)
  for (const [m, d] of [[10, 4], [10, 11], [10, 18], [10, 25], [11, 1], [11, 8], [11, 15], [11, 22], [11, 29], [12, 6]]) add(at(m, d, 3, 0), 'Patch hosts', 'Sundays 03:00', 2310 + some(d * m, 190))
  // From 24 November on, every day.
  const night = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 297, 390, 482, 577, 671, 766, 860, 953, 1047, 1140]
  for (let k = 0; k < 29; k++) {
    const T = (h, m, s = 0) => at(11, 24 + k, h, m, s), wd = new Date(T(12, 0) * 1000).getUTCDay(), work = wd > 0 && wd < 6, stage = k < 24 ? T(0, 45) : T(1, 0), sec = NIGHT_SECONDS[k], bad = NIGHT_FAILED[k], start = k === 20 ? T(2, 31, 4) : T(2, 15)
    add(stage, 'Stage stock', 'Every night 01:00', 822 + some(k + 3, 44)); add(stage, 'Stage deps', 'Every night 01:00', k === 25 ? 4070 : 1040 + some(k + 9, 90))
    add(k === 25 ? T(2, 8, 12) : T(1, 30), 'Stage combo', 'Every night 01:30', k === 25 ? 531 : 806 + some(k + 5, 60), { no: { 24: 762, 25: 858, 26: 950, 27: 1044, 28: 1138 }[k], ...k === 25 ? { st: 'bad', say: 'SQL error 1105 at Merge stock. Retried by Priya Raman' } : {} })
    if (k === 25) add(T(2, 40, 10), 'Stage combo', 'Priya Raman, Retry of 858', 829)
    add(start, 'Nightly orders', 'Every night 02:15', sec, { no: night[k] || undefined, ...bad ? { st: 'bad', say: bad[0] } : k === 20 ? { say: 'Succeeded. Due 02:15, the server was down until 02:31' } : {} })
    if (k === 8) add(T(8, 5, 12), 'Nightly orders', 'Priya Raman, Retry', 351, { say: 'Succeeded, 220,914 rows' })
    if (k === 23) add(T(2, 41, 5), 'Nightly orders', 'Priya Raman, Retry of 671', 288, { no: 672 })
    if (k > 13 && k !== 23) add((k === 25 ? T(2, 54, 10) : start + sec + 141), 'Check customers', 'Day is loaded', 66 + some(k, 9), { no: { 19: undefined, 20: undefined, 21: 485, 22: 580, 24: 768, 25: 863, 26: 956, 27: 1050, 28: 1143 }[k] })
    add(T(4, 0), 'Card settlement', 'Every day 04:00', 172 + some(k + 1, 26), { no: { 28: 1145 }[k] })
    if (work) { add(T(6, 0), 'Export partners', 'Working days 06:00', k === 8 ? 64 : 231 + some(k + 2, 22), k === 8 ? { st: 'bad', say: 'The connection to sftp.partners.example was lost at 06:01' } : k === 21 ? { say: 'Succeeded, 12 of 13 files. Went on without Visby Ull' } : {}); if (k === 8) add(T(7, 30, 44), 'Export partners', 'Priya Raman, Retry', 243) }
    add(k < 10 ? T(9, 0) : T(6, 30), 'Check hosts', 'Every day ' + (k < 10 ? '09:00' : '06:30'), 178 + some(k + 7, 24), { no: { 24: 773, 25: 867, 26: 961, 27: 1055, 28: 1149 }[k] })
    if (k < 18) add(T(6, 0, 1), 'Sync loyalty', 'Every day 06:00', 88 + some(k + 4, 20))
    const lost = { 19: ['10:15', '10:30'], 20: ['19:00', '19:15', '19:30'], 25: ['14:15', '14:30', '14:45', '15:00'] }[k] || []
    if (k > 17) for (let q = k === 18 ? 56 : 24; q <= 88; q++) { const hm = `${String(q >> 2).padStart(2, '0')}:${String(q % 4 * 15).padStart(2, '0')}`; if (k === 24 && (hm === '14:15' || hm === '14:30')) continue; add(T(q >> 2, q % 4 * 15, 1), 'Sync loyalty', 'Every 15 minutes', k === 24 && hm === '14:00' ? 2412 : 37 + some(k * 100 + q, 9), { ...lost.includes(hm) ? { st: 'bad', say: 'The web API answered 503', took: 31 } : {}, no: k === 25 && hm === '15:00' ? 912 : undefined }) }
    add(T(18, 0), 'Import invoices', 'Every day 18:00', 14 + some(k + 6, 30))
  }
  for (const [d, h, m, s, o] of [[1, 9, 44, 0], [3, 10, 18, 5], [4, 7, 41, 12, { st: 'bad', say: '7 columns, expected 8' }], [4, 10, 2, 40, { by: 'Priya Raman, Retry' }], [7, 9, 31, 2], [8, 8, 52, 10, { st: 'bad', say: 'File was still being written' }], [8, 9, 6, 31, { by: 'Kari Nordby, Retry' }], [10, 9, 12, 4], [10, 13, 27, 45], [11, 10, 40, 9], [14, 9, 20, 16], [15, 11, 2, 50], [15, 14, 33, 8], [16, 9, 48, 22], [17, 10, 11, 37], [17, 15, 5, 12],
    [18, 7, 40, 6, { st: 'bad', say: '7 columns, expected 8' }], [18, 10, 5, 31, { by: 'Priya Raman, Delivered again' }], [21, 9, 16, 40], [21, 14, 14, 52, { no: 1098 }], [22, 9, 40, 18, { no: 1164 }], [22, 11, 2, 40, { no: 1172 }]]) add(at(12, d, h, m, s), 'Import invoices', FILE, 41 + some(d * 7 + h, 16), o)
  add(at(11, 24, 9, 41), 'Roll out shop', RUN('Mateo Silva'), 187); add(at(11, 30, 20, 0), 'Month-end sales', 'Last working day of the month 20:00', 4320)
  add(at(12, 1, 13, 7, 2), 'Roll out shop', RUN('Aisha Khan'), 192, { no: 119 }); add(at(12, 2, 14, 4, 40), 'Install price-tags', RUN('Mateo Silva'), 214, { no: 138 }); add(at(12, 9, 11, 2, 10), 'Roll out shop', RUN('Mateo Silva'), 185, { no: 212 })
  add(at(12, 13, 3, 0), 'Patch hosts', 'Sundays 03:00', 1262, { no: 301, st: 'bad', say: EXIT }); add(at(12, 13, 9, 12, 20), 'Patch hosts', 'Priya Raman, Retry of 301', 4, { say: 'Succeeded without web-05, which Priya Raman left out' })
  for (const [h, m, s] of [[14, 20, 51], [17, 2, 9], [20, 47, 33], [23, 12, 4]]) add(at(12, 22, h, m, s), 'Track parcels', 'Carrier update', 3)
  rows.sort((a, b) => a.t - b.t); rows[0].no = 1
  // Between two pins, parcels fill the numbers that are left. What cannot fit is a mistake in the list above.
  const out = [], pins = rows.filter(r => r.no), wrong = []
  for (let p = 0; p < pins.length; p++) {
    const a = pins[p], b = pins[p + 1] || { t: at(12, 23, 0, 58), no: 1229, last: true }, between = rows.filter(r => r.t >= a.t && r.t < b.t && r !== a && !out.includes(r) && !(r.t === a.t && rows.indexOf(r) < rows.indexOf(a))), gap = b.no - a.no - 1 - between.length, from = Math.max(a.t + 20, at(10, 6, 14, 20))
    if (gap < 0) wrong.push(`${a.no} to ${b.no}: ${-gap} too many`)
    for (let k = 0; k < gap; k++) between.push({ t: Math.floor(from + (b.t - from) * (k + 0.15 + some(a.no + k, 70) / 100) / gap), job: 'Track parcels', by: 'Carrier update', took: 3 + some(a.no * 3 + k, 2), st: 'ok', say: 'Succeeded' })
    out.push(a, ...between.sort((x, y) => x.t - y.t)); out.slice(out.indexOf(a)).forEach((r, k) => { r.no = a.no + k })
  }
  if (wrong.length) console.error('PAST does not add up:', wrong.join('; '))
  const PROJECT = { 'Install price-tags': 'platform-ops', 'Install carrier-api': 'platform-ops' }, clock = t => new Date(t * 1000).toISOString().slice(11, 19)
  const when = text => { const [, d, m, h, min] = text.match(/(\d+) (\w+) (\d+):(\d+)/); return at(MONTH_NAMES.indexOf(m) + 1, +d, +h, +min) }, live = Object.fromEntries(Object.entries(RELEASES).map(([p, list]) => [p, list.filter(r => r.live).map(r => [when(r.live), r.no])]))
  return out.map(r => { const project = PROJECT[r.job] || jobNamed(r.job)[7]; return [r.no, r.job, project, clock(r.t), tookText(r.took), r.st, r.say, r.by, dayLabel(r.t * 1000), `${project} ${live[project].find(([t]) => t <= r.t)?.[1] ?? live[project].at(-1)[1]}`] })
})()
/** Later today: what the story does after 08:42. The same ten fields. */
{ const e = PAST.findLast(x => x[1] === 'Check customers'), job = jobNamed('Check customers'), [m, s] = e[4].split(':'); job[3] = `${e[8]} ${e[3].slice(0, 5)}`; job[4] = `${Number(m)} min ${Number(s)} s` }
const LATER = [
  [1262, 'Sync loyalty', 'customers', '08:45:00', '0:40', 'ok', 'Succeeded', 'Every 15 minutes', 'today', 'customers 17'], [1263, 'Nightly orders', 'finance', '08:46:05', '2:29', 'ok', 'Succeeded, retry of 1234', 'Kari Nordby, Retry of 1234', 'today', 'finance 40']
]
/** Rows loaded, for executions that load. null: the execution loads nothing or its number is hidden. */
const ROWS_LOADED = { 1140: 227793, 1229: 412880, 1230: 96412, 1232: 509292, 1234: 136220, 1235: 0, 1236: 412, 1240: 2816, 1241: 218, 1242: 96, 1244: 304, 1245: 41, 1247: 122, 1248: 388, 1249: 87, 1251: 164, 1253: 201, 1254: 73, 1256: 0, 1258: 0, 1262: 12, 1263: 103963 }
/** The worker that ran it. Month-end sales needs the pool big, Sync loyalty and Export partners the pool dmz. */
const workerOf = no => (typeof handRun === 'undefined' ? '' : handRun(no)?.on) || ({ 1234: 'prod-02', 1250: 'prod-02', 1238: 'prod-01', 1140: 'prod-01', 1261: 'prod-02', 1263: 'prod-02', 1271: 'prod-01' })[no] || ({ 'Sync loyalty': 'edge-01', 'Export partners': 'edge-01', 'Month-end sales': 'etl-big-01' }[(EXECS.find(e => e[0] === +no) || PAST[no - 1] || [])[1]] || ['prod-01', 'prod-02', no > 1261 ? 'prod-01' : 'prod-03'][no * 7 % 3])
/** One execution of Production with names: {no, job, project, start, took, st, text, by, day, release, worker, rows}. day is 'today' for today. */
const execNamed = no => { const e = EXECS.find(x => x[0] === +no) || LATER.find(x => x[0] === +no) || PAST[no - 1]; return e && { no: e[0], job: e[1], project: e[2], start: e[3], took: e[4], st: e[5], text: e[6], by: e[7], day: e[8] || 'today', release: e[9] || releaseNow(e[2]), worker: workerOf(no), rows: ROWS_LOADED[no] ?? null } }
/** What an execution that waits is called: 1250 waits for approval, 1240 for a file, 1257 for an answer, and 1255 only looked. Any other says its own state. */
const execSt = no => (asBefore(no) && { 1250: 'approval', 1240: 'file', 1257: 'answer', 1255: 'look' }[no]) || (execNamed(no)?.text.startsWith('Preview only') ? 'look' : '') || execNamed(no)?.st || 'none'
/** The last executions of a job, oldest first, as lastRuns() of the kit takes them: {no, st, sec, at, took, say, go}. sec is the time in seconds. */
const secondsOf = text => String(text).split(':').reduce((all, x) => all * 60 + Number(x), 0)
const runsOf = (job, n = 14) => execsOf(job, n).reverse().map(e => ({ no: e[0], st: execSt(e[0]), sec: secondsOf(e[4]), at: `${e[8]} ${e[3].slice(0, 5)}`, took: e[4], say: e[6], go: { 1234: 'runs/execution', 1238: 'runs/unknown', 1240: 'runs/waiting', 1250: 'runs/waiting?kind=patch', 1257: 'runs/waiting?kind=track', 1260: 'hosts/rollout-live', 1261: 'runs/live?no=1261', 1255: 'hosts/preview' }[e[0]] || handRun(e[0])?.go || `runs/execution?x=${e[0]}${handRun(e[0]) ? '&sel=whole' : ''}` }))
/** Executions of one job, newest first, today included. execsOf('Nightly orders', 11) gives 11 of them. */
const execsOf = (job, n = 1e9) => [...PAST, ...EXECS.map(e => [...e, 'today', releaseNow(e[2])])].filter(e => e[1] === job).reverse().slice(0, n)
/** The execution of a job on a day: execOn('Check hosts', 'Mon 21 Dec') is the row of 1055. The first of that day, or the one that started at o. */
const execOn = (job, day, o = '') => (day === 'today' || day === 'Wed 23 Dec' ? EXECS : PAST).find(e => e[1] === job && (!e[8] || e[8] === day) && e[3].startsWith(o))
/** The last 30 days of one job, 24 November first: how many ran and how many failed. {n: [30 numbers], bad: [30 numbers], all, failed}. */
const days30 = job => { const n = Array(30).fill(0), bad = Array(30).fill(0), at = Object.fromEntries(Array.from({ length: 30 }, (_, k) => [dayOf(k), k])); for (const e of [...PAST, ...EXECS]) { const k = e[8] ? at[e[8]] : 29; if (k === undefined || (job && e[1] !== job)) continue; n[k]++; if (e[5] === 'bad') bad[k]++ } return { n, bad, all: n.reduce((a, b) => a + b, 0), failed: bad.reduce((a, b) => a + b, 0) } }
/** How many executions of its project a release has had in Production: execsUnder('finance', 39). */
const execsUnder = (project, no) => PAST.filter(e => e[9] === `${project} ${no}`).length + (WHERE_LIVE[project]?.prod[0] === no ? EXECS.filter(e => e[2] === project).length : 0)

/** Other environments count their own executions. The same ten fields as PAST, oldest first. */
const TEST_RUNS = [
  [208, 'Check hosts', 'platform-ops', '06:10:00', '4:02', 'ok', 'Succeeded, 41 of 100 lab machines differ', 'Mondays 06:10', 'Mon 21 Dec', 'platform-ops 11'],
  [209, 'Reload partners', 'customers', '10:44:12', '0:09', 'ok', 'Succeeded', 'Webhook of Nordic Books', 'Mon 21 Dec', 'customers 18'], [214, 'Reload partners', 'customers', '15:20:31', '0:08', 'ok', 'Succeeded', 'Webhook of Nordic Books', 'Mon 21 Dec', 'customers 18'],
  [220, 'Stage stock', 'logistics', '02:30:00', '1:01', 'ok', 'Succeeded', 'Every night 02:30', 'Tue 22 Dec', 'logistics 24'], [221, 'Nightly orders', 'finance', '02:45:00', '1:02', 'ok', 'Succeeded', 'Every night 02:45', 'Tue 22 Dec', 'finance 40'], [231, 'Refresh prices', 'finance', '09:05:18', '0:22', 'ok', 'Succeeded', 'Kari Nordby, Run now', 'Tue 22 Dec', 'finance 40'],
  [241, 'Roll out shop', 'platform-ops', '15:44:20', '1:11', 'ok', 'Succeeded, 2026.12.3', 'Built files arrived', 'Tue 22 Dec', 'platform-ops 11'], [244, 'Stage stock', 'logistics', '02:30:00', '1:04', 'ok', 'Succeeded', 'Every night 02:30', 'today', 'logistics 24'], [245, 'Nightly orders', 'finance', '02:45:00', '0:58', 'ok', 'Succeeded', 'Every night 02:45', 'today', 'finance 41'],
  [246, 'Roll out shop', 'platform-ops', '08:01:10', '1:12', 'ok', 'Succeeded, 2026.12.4', 'Built files arrived', 'today', 'platform-ops 11'], [247, 'Patch hosts', 'platform-ops', '08:33:04', '9:00', 'run', '32 of 100 lab machines done', 'Mateo Silva, Run now', 'today', 'platform-ops 11']
]
const DEV_RUNS = [
  [871, 'stage-combo', 'logistics', '08:21:40', '20:20', 'run', 'Running', 'Kari Nordby', 'today', 'logistics 24'], [874, 'parcel-delivered', 'logistics', '08:31:02', '0:01', 'ok', 'Succeeded', 'Kari Nordby, by hand', 'today', 'logistics 31'], [877, 'load-orders', 'finance', '08:39:30', '2:30', 'pause', 'Paused in SE, part 4 of 8', 'Kari Nordby, debug session', 'today', 'not deployed']
]
/** Executions on this computer, oldest first: [number, graph, project, when, took, state, what it says, {rows}]. Numbers only rise, over all graphs of the repository. 58 is the debug session of now, so the next is 59. */
const LOCAL_RUNS = [
  [24, 'load-orders', 'finance', 'Mon 14 Dec 15:12', '4.1 s', 'ok', 'Succeeded'], [26, 'load-orders', 'finance', 'Tue 15 Dec 09:40', '3.9 s', 'ok', 'Succeeded'], [31, 'take-price-changes', 'customers', 'Wed 16 Dec 11:02', '1.4 s', 'ok', 'Succeeded'], [39, 'settle-cards', 'finance', 'Thu 17 Dec 13:20', '1.8 s', 'ok', 'Succeeded'],
  [40, 'report-card-fees', 'finance', 'Thu 17 Dec 13:41', '0.9 s', 'ok', 'Succeeded'], [41, 'stage-stock', 'logistics', 'Mon 21 Dec 09:31', '6.4 s', 'ok', 'Succeeded'], [42, 'copy-tables', 'finance', 'Mon 21 Dec 10:28', '1 min 02 s', 'part', '197 of 200 tables copied, 3 failed'], [43, 'import-invoices', 'finance', 'Mon 21 Dec 14:20', '8.7 s', 'part', '2 of 3 files loaded, 1 error caught'],
  [44, 'close-day', 'finance', 'Tue 22 Dec 09:12', '2.0 s', 'ok', 'Succeeded'], [45, 'track-parcels', 'logistics', 'Tue 22 Dec 09:50', '1.2 s', 'ok', 'Succeeded'], [46, 'export-partners', 'customers', 'Tue 22 Dec 10:04', '2.4 s', 'ok', 'Succeeded'], [47, 'sync-loyalty', 'customers', 'Tue 22 Dec 11:50', '2.7 s', 'ok', 'Succeeded'],
  [48, 'mirror-exports', 'customers', 'Tue 22 Dec 13:02', '3.1 s', 'ok', 'Succeeded'], [49, 'nightly-dw', 'finance', 'Tue 22 Dec 13:10', '14 s', 'ok', 'Succeeded'], [50, 'stage-all-stores', 'logistics', 'Tue 22 Dec 13:31', '48 s', 'ok', 'Succeeded'], [51, 'check-databases', 'platform-ops', 'Tue 22 Dec 13:48', '31 s', 'part', '11 of 12 servers answered'], [52, 'compare-customers', 'customers', 'Tue 22 Dec 14:44', '3.3 s', 'ok', 'Succeeded'],
  [53, 'check-customers', 'customers', 'Tue 22 Dec 15:12', '1.1 s', 'bad', 'A check failed'], [54, 'keep-stock', 'logistics', 'Tue 22 Dec 15:35', '5.0 s', 'ok', 'Succeeded'], [55, 'full-load-sales', 'finance', 'Tue 22 Dec 16:20', '11.4 s', 'ok', 'Succeeded, November 2026'], [56, 'load-registers', 'finance', 'today 08:20', '0.6 s', 'bad', 'Failed'],
  [57, 'load-orders', 'finance', 'today 08:36', '3.8 s', 'ok', 'Succeeded'], [58, 'load-orders', 'finance', 'today 08:38', '', 'pause', 'Debug session, stops in part 4 of NO']
]
const lastLocal = graph => LOCAL_RUNS.filter(r => r[1] === graph).at(-1)
/** Runs that were started here since: the last one of each graph. Every run and every pause gets the next number. */
const RAN_HERE = new Map(); let localRun = LOCAL_RUNS.at(-1)[0]
const nextRunHere = graph => { const n = keepsNow(String(++localRun)); RAN_HERE.set(graph, n); return n }
/** Runs that still go on: graph: {was: the last run started here that has ended, or nothing}. Until the new one ends, pages speak of that one. */
const GOING_HERE = new Map(), endedHere = graph => GOING_HERE.has(graph) ? GOING_HERE.get(graph).was : RAN_HERE.get(graph)
/** go() starts the run and gives its number. Answers [number, end()]. */
const goHere = (graph, go = () => nextRunHere(graph)) => { const run = { was: endedHere(graph) }, n = go(); GOING_HERE.set(graph, run); return [n, () => { if (GOING_HERE.get(graph) === run) GOING_HERE.delete(graph) }] }
/** A run that was stopped is not the last one: that is again the one before. */
const stopHere = graph => { const run = GOING_HERE.get(graph); if (!run) return; GOING_HERE.delete(graph); run.was ? RAN_HERE.set(graph, run.was) : RAN_HERE.delete(graph) }
/** How many rows after a step each run started here keeps: the setting as it was when the run began. Runs from before kept 200. */
const KEPT_IN = new Map(), keepsNow = no => { if (!KEPT_IN.has(String(no))) KEPT_IN.set(String(no), rowsKept()); return no }, keptIn = no => KEPT_IN.get(String(no)) ?? ROWS_KEPT
/** What a run kept of the rows it had, as a sentence: 'first 50 of 4,262'. rows: those that the mock can show. */
const keptSays = (no, total, rows) => { const all = Number(String(total).replace(/,/g, '')) || rows.length, n = Math.min(keptIn(no), rows.length < ROWS_KEPT ? rows.length : all, all), say = x => x.toLocaleString('en'); return n >= all ? `all ${plural(all, 'row').replace(/^\d+/, say(all))}` : `first ${say(n)} of ${say(all)}` }
/** The number of the run that pauses. 58 waits since 08:38; a pause after it has ended, or after another run, is of a run of its own. */
let pausedRun = '58', pausedOver = false
const pauseHere = graph => { if (graph !== 'load-orders' || pausedOver || localRun > LOCAL_RUNS.at(-1)[0]) pausedRun = keepsNow(String(++localRun)); pausedOver = false; return pausedRun }
/** 'Last run here: 57, today 08:36', or 'Not run on this computer'. */
const lastLocalText = graph => { const r = lastLocal(graph); return r ? `Last run here: ${r[0]}, ${r[3]}` : 'Not run on this computer' }

/* ---- connections, values and secrets ---- */
/** A host key as OpenSSH writes it: 43 signs, always the same for one name. turn 1 is the key after the machine was set up again. */
const hostKey = (name, turn = 0) => { let h = 2166136261 ^ turn * 7919; const next = n => { for (const c of name + n) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h >>> 7 }, all = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'; return 'SHA256:' + Array.from({ length: 42 }, (_, k) => all[next(k) % 64]).join('') + 'AEIMQUYcgkosw048'[next(42) % 16] }
const shortHostKey = name => { const k = hostKey(name); return `${k.slice(0, 13)}…${k.slice(-4)}` }
/**
 * What each connection is and where it leads. {kind, icon, auth: worker|password|key|token|vault, user, pool, projects, tested (Production), and the address on lap (this computer), dev, test, prod, us}.
 * '' means it is not set there. connAt('warehouse', 'test') is 'DWH01-TEST / Warehouse'.
 */
const CONNECTIONS = {
  sales: { kind: 'SQL Server', icon: 'database', auth: 'worker', user: '', pool: 'default, big', projects: 'finance, logistics, customers', tested: '21 Dec 10:15', lap: 'SALES01-DEV / Sales', dev: 'SALES01-DEV / Sales', test: 'SALES01-TEST / Sales', prod: 'SALES01 / Sales', us: 'US-SALES01 / Sales' },
  warehouse: { kind: 'SQL Server', icon: 'database', auth: 'worker', user: '', pool: 'default, big, dmz', projects: 'finance, logistics, customers', tested: '21 Dec 10:15', lap: 'DWH01-DEV / Warehouse', dev: 'DWH01-DEV / Warehouse', test: 'DWH01-TEST / Warehouse', prod: 'DWH01 / Warehouse', us: 'US-DWH01 / Warehouse' },
  bank: { kind: 'SQL Server', icon: 'database', auth: 'password', user: 'svc_varia_settle', pool: 'default', projects: 'finance', tested: '2 Dec 09:14', lap: 'BANKSQL01-DEV / Settlement', dev: 'BANKSQL01-DEV / Settlement', test: 'BANKSQL01-TEST / Settlement', prod: 'BANKSQL01 / Settlement', us: 'US-BANK01 / Settlement' },
  ssis: { kind: 'SQL Server', icon: 'ssis-package', auth: 'worker', user: '', pool: 'default', projects: 'finance', tested: '22 Dec 16:40', lap: 'SSIS01-DEV / SSISDB', dev: 'SSIS01-DEV / SSISDB', test: 'SSIS01-TEST / SSISDB', prod: 'SSIS01 / SSISDB', us: '' },
  crm: { kind: 'PostgreSQL', icon: 'database', auth: 'password', user: 'rune_prod', pool: 'default, dmz', projects: 'customers', tested: '21 Dec 10:15', lap: 'crm-dev:5432 / crm', dev: 'crm-dev:5432 / crm', test: 'crm-test:5432 / crm', prod: 'crm-db:5432 / crm', us: '' },
  'customer-db': { kind: 'SQL Server', icon: 'database', auth: 'password', user: 'varia_check', pool: 'default', projects: 'customers', tested: '22 Dec 02:24', lap: '', dev: 'CUSTSQL01-TEST / target.database', test: 'CUSTSQL01-TEST / target.database', prod: 'CUSTSQL01 / target.database', us: '' },
  landing: { kind: 'File share', icon: 'folder', auth: 'worker', user: '', pool: 'default, big', projects: 'finance, logistics, customers', tested: '18 Dec 13:02', lap: 'C:\\work\\landing', dev: '\\\\files01\\landing-dev', test: '\\\\files01\\landing-test', prod: '\\\\files01\\landing', us: '\\\\us-files01\\landing' },
  partners: { kind: 'SFTP', icon: 'cloud-upload', auth: 'key', user: 'acme-export', pool: 'dmz', projects: 'customers', tested: '22 Dec 06:01', lap: '', dev: 'sftp-test.partners.example:22', test: 'sftp-test.partners.example:22', prod: 'sftp.partners.example:22', us: '' },
  'vinmonster-sftp': { kind: 'SFTP', icon: 'cloud-upload', auth: 'password', user: 'acme', pool: 'dmz', projects: 'customers', tested: '2 Dec 13:43', lap: '', dev: 'sftp-test.vinmonster.example:22', test: 'sftp-test.vinmonster.example:22', prod: 'sftp.vinmonster.example:22', us: '' },
  'loyalty-api': { kind: 'Web API', icon: 'globe', auth: 'vault', user: 'acme-rune', pool: 'dmz', projects: 'customers', tested: '23 Dec 08:30', lap: 'https://sandbox.loyalty.example', dev: 'https://sandbox.loyalty.example', test: 'https://sandbox.loyalty.example', prod: 'https://api.loyalty.example', us: 'https://api.loyalty.example' },
  'nordpost-api': { kind: 'Web API', icon: 'globe', auth: 'vault', user: 'acme', pool: 'dmz', projects: 'logistics', tested: '23 Dec 08:22', lap: 'https://test.nordpost.example', dev: 'https://test.nordpost.example', test: 'https://test.nordpost.example', prod: 'https://api.nordpost.example', us: '' },
  mail: { kind: 'Mail', icon: 'mail', auth: 'password', user: 'rune-prod@acme.example', pool: 'default', projects: 'all 4', tested: '1 Dec 09:00', lap: 'shown here, not sent', dev: 'smtp.acme.example:587', test: 'smtp.acme.example:587', prod: 'smtp.acme.example:587', us: 'smtp.acme.example:587' },
  slack: { kind: 'Slack', icon: 'comment', auth: 'token', user: 'app Varia', pool: 'dmz', projects: 'all 4', tested: '9 Dec 11:20', lap: 'shown here, not sent', dev: 'Acme workspace, #data-test only', test: 'Acme workspace, #data-test only', prod: 'Acme workspace', us: 'Acme workspace' },
  'ssh-deploy': { kind: 'SSH', icon: 'terminal', auth: 'key', user: 'varia', pool: 'default', projects: 'platform-ops', tested: '9 of 9 hosts', lap: 'target.address', dev: 'target.address', test: 'target.address', prod: 'target.address', us: 'target.address' },
  'win-deploy': { kind: 'Windows remote', icon: 'remote', auth: 'worker', user: '', pool: 'default', projects: 'platform-ops', tested: '1 of 1 host', lap: 'target.address', dev: 'target.address', test: 'target.address', prod: 'target.address', us: 'target.address' }
}
/**
 * RabbitMQ is the first message queue, as an extension. Every page that shows a queue uses these names: the extension, the connection, the queue that
 * a job listens to, the exchange that a step sends to, and the two steps and the event that the extension brings.
 */
const QUEUE = { kind: 'RabbitMQ', ext: 'RabbitMQ', ver: '1.0', from: 'Varia', conn: 'order-queue', lap: 'localhost:5672 / dev', test: 'mq01-test.acme.example:5671 / orders', prod: 'mq01.acme.example:5671 / orders', user: 'rune-prod', queue: 'orders.new', exchange: 'orders', key: 'order.loaded', dead: 'orders.new.failed', send: 'Send to RabbitMQ', read: 'Read from RabbitMQ', event: 'Message arrives' }
/** What was picked for this computer on the page of the connections, or nothing. Production can be picked there too. */
const ownAt = name => { try { return drawing?.state?.oops && name === 'warehouse' ? CONNECTIONS[name].prod : HOLD.get('shell/project-settings')?.['my' + name] || '' } catch { return '' } }
const connAt = (name, where = 'prod') => where === 'lap' && ownAt(name) || CONNECTIONS[name]?.[where] || ''
/** The address as it is now: a change of a connection counts from its approval. connAt() keeps what past executions used. */
const connLiveAt = (name, where = 'prod') => { const had = connAt(name, where), oks = where === 'prod' ? connOks().filter(c => c.id === name) : []; return oks.length ? oks.reduce((at, c) => at.replace(c.was, c.now), had) : where === 'prod' && name === 'mail' && DONE.has('address') ? had.replace('smtp.acme', 'smtp2.acme') : had }
/** The SFTP server of the partners, once: address, account, folder, key as OpenSSH shows it, and who accepted it. */
const SFTP = { host: 'sftp.partners.example', port: 22, user: 'acme-export', folder: '/outbound', key: hostKey('sftp.partners.example'), short: shortHostKey('sftp.partners.example'), accepted: 'Mateo Silva, 14 Aug 13:42', test: 'sftp-test.partners.example' }
/** Accounts of rune-prod. */
const ACCOUNTS = { worker: 'ACME\\svc-rune-prod$', edge: 'rune-edge', bank: 'svc_varia_settle', ssh: 'varia', service: 'ACME\\svc-rune-prod$' }
/** The secrets on rune-prod: [group, name, for, used by, saved, saved by, last read]. Nobody can read one back. */
const SECRETS = [
  ['Connections', 'bank', 'BANKSQL01', 'finance', '2 Dec 09:12', 'Aisha Khan', '04:00, 1238 Card settlement'], ['Connections', 'crm', 'crm-db:5432', 'customers', '21 Dec 10:14', 'Mateo Silva', '08:30, 1258 Sync loyalty'], ['Connections', 'customer-db', 'CUSTSQL01', 'customers', '4 Dec 10:20', 'Aisha Khan', 'Tue 22 Dec 02:24, 1143 Check customers'], ['Connections', 'mail', 'smtp.acme.example:587', 'all 4', '1 Dec 08:57', 'Mateo Silva', '02:58, 1236 Import invoices'],
  ['Connections', 'partners key', 'sftp.partners.example:22', 'customers', '14 Aug 13:40', 'Ola Vik', 'Tue 22 Dec 06:01, 1146 Export partners'], ['Connections', 'slack', 'Slack, Acme workspace', 'all 4', '9 Dec 11:18', 'Mateo Silva', '08:40, 1260 Roll out shop'], ['Connections', 'ssh-deploy key', 'confirmed hosts', 'platform-ops', '5 June 10:02', 'Aisha Khan', 'now, 1260 Roll out shop'], ['Connections', 'vinmonster-sftp', 'sftp.vinmonster.example:22', 'customers', '2 Dec 13:41', 'Aisha Khan', 'Tue 22 Dec 06:03, 1146 Export partners'],
  ['Machines', 'varia-sudo', 'ssh-deploy', 'platform-ops', '5 June 10:20', 'Aisha Khan', 'now, 1260 Roll out shop'], ['Machines', 'shop-db', 'machines of frontend', 'platform-ops', '11 Nov 09:31', 'Mateo Silva', 'now, 1260 Roll out shop'], ['Machines', 'web-tls', 'machines of linux', 'platform-ops', '11 Nov 09:33', 'Mateo Silva', 'now, 1260 Roll out shop'],
  ['Incoming', 'track-parcels webhook', 'calls from Nordpost', 'logistics', '6 Oct 14:15', 'Mateo Silva', '08:36, 1259 Track parcels'], ['The server\'s own', 'alert mail', 'smtp.acme.example:587', '', '3 June 11:40', 'Aisha Khan', '06:33, alert of 1243']
]
/** The two carriers. Nordpost calls our webhook and answers questions over its API. Fjord Freight leaves a file twice a day. Fjord Trading is a partner who sells to us, not a carrier. */
const CARRIERS = { nordpost: { name: 'Nordpost', code: 'NORD', prefix: 'NP-', how: 'webhook and API' }, fjord: { name: 'Fjord Freight', code: 'FJORD', prefix: 'FF-', how: 'a file on partners, 06:00 and 14:00' } }
/** The 13 partners that Export partners sends to: [name, country, folder, format, tax]. */
const PARTNERS = [['aarhus-kaffe', 'dk', '/out/aarhus', 'csv', '0.25'], ['arctic-fish', 'no', '/out/arctic', 'csv', '0.25'], ['bergen-bok', 'no', '/out/bergenbok', 'xml', '0.25'], ['fjordmat', 'no', '/out/fjordmat', 'csv', '0.25'], ['kaffehuset', 'se', '/out/kaffehuset', 'csv', '0.25'], ['lund-cykel', 'se', '/out/lund', 'xml', '0.25'], ['malmo-te', 'se', '/out/malmo', 'csv', '0.25'], ['odense-tra', 'dk', '/out/odense', 'csv', '0.25'], ['oslo-sport', 'no', '/out/oslosport', 'csv', '0.25'], ['tampere-tools', 'fi', '/out/tampere', 'xml', '0.255'], ['turku-design', 'fi', '/out/turku', 'csv', '0.255'], ['vinmonster', 'no', '/out/vinmonster', 'csv', '0.25'], ['visby-ull', 'se', '/out/visby', 'csv', '0.25']]
/** What 1240 waits for: files in \\files01\landing\partners\20261223. size '' has not come. */
const PRICE_FILES = [{ name: 'prices-nordsol.csv', from: 'Nordsol', at: '06:12:38', size: '2.1 MB' }, { name: 'prices-baltic.csv', from: 'Baltic Supply', at: '07:58:38', size: '640 KB' }, { name: 'prices-fjord.csv', from: 'Fjord Trading', at: '', size: '' }]
const PRICE_FOLDER = '\\\\files01\\landing\\partners\\20261223'
/** Invoice files of today and yesterday on \\files01\landing\invoices: name, size, rows, came, execution, what became of it. */
const INVOICE_FILES = [
  { name: 'invoices-0841.csv', size: '39 KB', rows: null, at: '08:41:55', no: null, say: 'Start 92, waits for start 91' }, { name: 'invoices-0840.csv', size: '52 KB', rows: null, at: '08:41:38', no: null, say: 'Start 91, waits for 1261' }, { name: 'invoices-0831.csv', size: '48 KB', rows: null, at: '08:41:20', no: 1261, say: 'Loading, 214 rows read' },
  { name: 'invoices-0710.csv', size: '45 KB', rows: 388, at: '07:12:33', no: 1248, say: 'Loaded' }, { name: 'invoices-0245.csv', size: '47 KB', rows: 412, at: '02:48:12', no: 1236, say: 'Loaded at the second try. 1235 found it still being written' },
  { name: 'invoices-2212-b.csv', size: '61 KB', rows: 530, at: 'Tue 22 Dec 11:02:40', no: 1172, say: 'Loaded, waited 40 s for its turn' }, { name: 'invoices-2212-a.csv', size: '44 KB', rows: 371, at: 'Tue 22 Dec 09:40:18', no: 1164, say: 'Loaded' }
]

/* ---- limits, workers, storage ---- */
/** The three shared limits of Production at 08:42. held: [job, what holds it, execution, since]. night: the only time one was full. */
const LIMITS = {
  'Loads into DWH01': { id: 'warehouse-loads', places: 4, of: 'steps', held: [['Import invoices', 'Load into staging', 1261, '08:41:31']], jobs: ['Stage stock', 'Stage deps', 'Stage combo', 'Nightly orders', 'Month-end sales', 'Import invoices'], full: '01:02 to 01:10', waited: '3 min 12 s in all, by Stage stock and Stage deps' },
  'Web hosts': { id: 'web-hosts', places: 1, of: 'jobs', only: 'on machines of the group frontend', held: [['Roll out shop', 'the whole execution', 1260, '08:40:03']], jobs: ['Roll out shop', 'Patch hosts'], full: '', waited: '' },
  'Loyalty API': { id: 'loyalty-api', places: 1, of: 'steps', held: [], jobs: ['Sync loyalty'], full: '', waited: '' }
}
/** 'Loads into DWH01' gives '1 of 4 in use, by Import invoices 1261'. */
const limitNow = name => { const l = LIMITS[name]; return `${l.held.length} of ${l.places} in use${l.held.length ? `, by ${l.held[0][0]} ${l.held[0][2]}` : ''}` }
/** Workers of rune-prod: name, pool, state (ready|drain|old), places used and all, memory used and all in GB, account, system, version, last heard. */
const WORKERS = [
  { name: 'prod-01', pool: 'default', st: 'ready', used: 1, places: 8, mem: 9.1, gb: 32, account: 'ACME\\svc-rune-prod$', os: 'Windows Server 2025', ver: '1.4.2', heard: '2 s ago', runs: [1260] }, { name: 'prod-02', pool: 'default', st: 'ready', used: 1, places: 8, mem: 10.4, gb: 32, account: 'ACME\\svc-rune-prod$', os: 'Windows Server 2025', ver: '1.4.2', heard: '1 s ago', runs: [1261] },
  { name: 'prod-03', pool: 'default', st: 'drain', used: 0, places: 8, mem: 8.7, gb: 32, account: 'ACME\\svc-rune-prod$', os: 'Windows Server 2025', ver: '1.4.2', heard: '3 s ago', runs: [], note: 'Drained by Aisha Khan at 08:41:02: "More memory today"' }, { name: 'etl-big-01', pool: 'big', st: 'ready', used: 0, places: 4, mem: 41, gb: 128, account: 'ACME\\svc-rune-prod$', os: 'Windows Server 2025', ver: '1.4.2', heard: '2 s ago', runs: [] },
  { name: 'edge-01', pool: 'dmz', st: 'old', used: 0, places: 4, mem: 1.2, gb: 8, account: 'rune-edge', os: 'Ubuntu 26.04', ver: '1.4.1', heard: '4 s ago', runs: [], note: 'Its update to 1.4.2 failed on 22 December at 20:16' }
]
/** Pools: account, workers, places that take new work now (prod-03 takes none), and the secrets that go there. */
const POOLS = { default: { account: 'ACME\\svc-rune-prod$', workers: 3, places: 24, open: 16, secrets: ['bank', 'crm', 'mail', 'ssh-deploy key', 'varia-sudo', 'web-tls', 'shop-db'] }, big: { account: 'ACME\\svc-rune-prod$', workers: 1, places: 4, open: 4, secrets: [] }, dmz: { account: 'rune-edge', workers: 1, places: 4, open: 4, secrets: ['partners key', 'slack'] } }
/** Sizes and dates of the servers. Every screen that names one of them reads it here. */
const STORAGE = {
  prod: { host: 'vs-prod-01', get used() { return gbText(keepSum('prod')) }, get kept() { return gbText(keepUsed('stages')) }, get keptLimit() { return limitText(keepLimit('stages')) }, get built() { return gbText(keepUsed('built')) }, get builtLimit() { return limitText(keepLimit('built')) }, get logs() { return keepText('logs') }, get history() { return keepText('records') }, get cleanUp() { return keepOther('clock') }, get backupKeeps() { return keepText('backups') }, free: '210 GB', cleaned: '1.2 GB', version: '1.4.2', updated: '22 Dec 20:10', since: '3 June 2026', certificate: '14 January 2027', certificateDays: 22, backup: '31.4 GB', backupAt: '03:30', backupTo: '\\\\files01\\varia-backup', backupsAll: '942 GB', disk: '249 GB', freePart: 84 },
  dev: { host: 'vs-dev-01', get used() { return gbText(keepSum('dev')) }, get kept() { return gbText(keepUsed('stages', 'dev')) }, get built() { return gbText(keepUsed('built', 'dev')) }, get builtLimit() { return limitText(keepLimit('built', 'dev')) }, get cleanUp() { return keepOther('clock', 'dev') }, free: '118 GB', cleaned: '0.1 GB', version: '1.4.2', disk: '123 GB', freePart: 96 }
}

/* ---- cleanup and size limits ---- */
/**
 * What a server keeps, one row for each kind. Every screen that names one reads it here, through keepTime(), keepLimit() and gbText().
 * kept: how long, set for each environment. limit: the size limit in GB, set for each server, '' is none. gb: used now on [rune-prod, rune-dev]. gone: what the last cleanup removed, in GB.
 * first: whether the oldest may go early. last: what happens when there is no room, room: the same where a step waits or fails. more: the part of gb that came in the last 30 days. top: what holds most.
 */
const KEEPING = [
  { id: 'records', name: 'Execution records', icon: 'history', kept: '1 year', limit: '', gb: [4.9, 0.6], gone: 0, first: 1, last: 'the last ones stay', say: 'The oldest go first. Each job keeps its last success and last failure, and an alert opens', more: 0.16, top: 'Sync loyalty, 1.4 GB', of: 'execution' },
  { id: 'logs', name: 'Detailed logs', icon: 'output', kept: '30 days', limit: '', gb: [5.2, 0.5], gone: 0.2, last: 'only warnings and errors are kept', more: 0.04, top: 'Sync loyalty, 1.9 GB', of: 'execution' },
  { id: 'results', name: 'Large results', icon: 'symbol-array', kept: '30 days', limit: '50', gb: [14.9, 0.9], gone: 0.8, first: 1, room: 1, more: 0.12, top: 'Sync loyalty, 9.8 GB', of: 'execution' },
  { id: 'events', name: 'Event bodies', icon: 'mail', kept: '30 days', limit: '10', gb: [0.001, 0], gone: 0, first: 1, last: 'the sender is told to try again later', more: 0.08, top: 'Carrier update', of: 'event' },
  { id: 'rows', name: 'Captured rows', icon: 'table', kept: '30 days', limit: '10', gb: [0.000116, 0], gone: 0, first: 1, last: 'new rows are not captured. The execution carries on and says so', more: 1, top: 'Import invoices 1172', of: 'set' },
  { id: 'stages', name: 'Stages', icon: 'layers', kept: '24 hours', after: ' after the last failure', limit: '50', gb: [0.065, 0], gone: 0, room: 1, stage: 1, more: 0.3, top: 'Nightly orders 1234, 64 MB', of: 'Stage' },
  { id: 'built', name: 'Built files', icon: 'package', kept: '30 days', limit: '100', gb: [12.4, 2.1], gone: 0.15, last: 'new files are refused', more: 0.3, top: 'shop, 7 versions', of: 'version' },
  { id: 'audit', name: 'Audit record', icon: 'law', kept: '', limit: '', gb: [0.4, 0.1], gone: 0, last: 'an alert opens, nothing goes', more: 0.1, top: '', of: 'entry' },
  { id: 'backups', name: 'Backups', icon: 'archive', kept: '30 days', limit: '', gb: [942, 0], gone: 0, first: 1, last: 'the newest stays', say: 'The oldest go first. The newest always stays', more: 0.05, top: '31.4 GB, today 03:30', of: 'backup', away: 1 }
]
const kindOf = id => KEEPING.find(k => k.id === id)
/** The other settings of cleanup: of an environment, and of a server. */
const KEEP_MORE = { env: { msg: 'Information', logmb: '10', big: '1', vers: '3', look: '200' }, srv: { days: 'every night', clock: '04:30', near: '80', disk: '10', early: 'on', room: 'waits', left: '1 day' } }
const KEEP_UNITS = ['hours', 'days', 'months', 'years', 'for ever']
/** What was saved while the mock is open: 'prod.logs' a time, 'prod.limit.results' a limit, 'prod.near' a setting, 'job.Nightly orders.logs' the time of one job. */
const keepSaved = key => (typeof SAVED === 'undefined' ? null : SAVED.get('keeping'))?.[key], keepSave = more => { SAVED.set('keeping', { ...SAVED.get('keeping'), ...more }); SAVED.set('keeping at', nowTime()) }
/** How long a kind stays: keepTime('logs', 'test') is '30 days', keepTime('logs', 'prod', 'Nightly orders') the time of that job. '' for the audit record: until an administrator removes it. */
/** The time a job has of its own for its logs or large results, set on the page of the job. */
const jobKeeps = (job, id) => { const v = typeof SAVED === 'undefined' ? '' : SAVED.get('doc job:' + job)?.mine?.[{ logs: 'keeplogs', results: 'keepres' }[id]]; return !v || v === 'env' ? '' : v === 'for ever' ? v : v + (v === '1' ? ' day' : ' days') }
const keepTime = (id, env = 'prod', job = '') => job && env === 'prod' && jobKeeps(job, id) || (keepSaved(`${env}.${id}`) ?? kindOf(id).kept), keepLimit = (id, srv = 'prod') => keepSaved(`${srv}.limit.${id}`) ?? kindOf(id).limit
/** A setting of an environment or a server: keepOther('near') is '80', keepOther('big', 'test') is '1'. */
const keepOther = (key, at = 'prod') => keepSaved(`${at}.${key}`) ?? KEEP_MORE.env[key] ?? KEEP_MORE.srv[key]
/** 'the last version', 'the last 3 versions'. */
const lastVersions = n => String(n) === '1' ? 'the last version' : `the last ${n} versions`
const keepSplit = text => !text ? ['', 'until removed'] : text === 'for ever' ? ['', text] : [text.split(' ')[0], text.split(' ')[1]?.replace(/s?$/, 's') || 'days'], keepJoin = (n, unit) => unit === 'until removed' ? '' : unit === 'for ever' ? unit : `${n} ${String(n) === '1' ? unit.replace(/s$/, '') : unit}`
const keepDays = text => text === 'for ever' || !text ? Infinity : (([n, unit]) => Number(n) * { hours: 1 / 24, days: 1, months: 30, years: 365 }[unit])(keepSplit(text))
/** As a sentence says it: '30 days', '24 hours after the last failure', 'Until an administrator removes it'. */
const keepText = (id, env = 'prod', job = '') => { const t = keepTime(id, env, job); return t ? (t === 'for ever' ? 'For ever' : t) + (t === 'for ever' ? '' : kindOf(id).after || '') : 'Until an administrator removes it' }
const limitText = gb => gb ? gb + ' GB' : 'none', ofLimit = (id, srv = 'prod') => keepLimit(id, srv) ? `${gbText(keepUsed(id, srv))} of ${limitText(keepLimit(id, srv))}` : gbText(keepUsed(id, srv))
const gbText = gb => gb >= 100 ? `${Math.round(gb)} GB` : gb >= 0.0995 ? `${gb.toFixed(1)} GB` : gb >= 0.0009 ? `${Math.round(gb * 1000)} MB` : gb > 0 ? `${Math.round(gb * 1e6)} KB` : '0'
/** Folders of releases, and files that a crashed worker left last night. They stand in the sum, and have no limit of their own. */
const KEEP_REST = { releases: [0.9, 0.7], left: [0.012, 0] }
/** Kept rows that somebody deleted here before their time: keptOut('SE') is {by, at, gb, of} or nothing. keptLess('stages') is the room that gave back. */
const keptOut = id => (typeof SAVED === 'undefined' ? null : SAVED.get('kept out'))?.[id], keptLess = of => Object.values((typeof SAVED === 'undefined' ? null : SAVED.get('kept out')) || {}).filter(x => x.of === of).reduce((n, x) => n + x.gb, 0)
/** Whether the rows that a retry of 1234 needs are gone, so that it can only start from the top. NO is loaded, so its rows are not needed. */
const rowsGone1234 = () => keptOut('SE')
const keepUsed = (id, srv = 'prod') => (KEEP_REST[id] || kindOf(id).gb)[srv === 'prod' ? 0 : 1] - (srv === 'prod' ? keptLess(id) : 0), keepSum = (srv = 'prod', over = {}) => [...KEEPING.filter(k => !k.away).map(k => k.id), 'releases', 'left'].reduce((n, id) => n + (over[id] ?? keepUsed(id, srv)), 0)
/** What happens at the limit, from the two choices of the server: 'The oldest go first, then steps wait'. */
const atLimit = (id, srv = 'prod', o = {}) => { const k = kindOf(id), first = k.first && (o.early ?? keepOther('early', srv)) === 'on', stop = (o.room ?? keepOther('room', srv)) === 'waits' ? 'wait' : 'fail', last = k.room ? k.stage ? `steps that write a Stage ${stop}` : `steps ${stop}` : k.last, text = first ? k.say || `the oldest go first, then ${last}` : last; return text[0].toUpperCase() + text.slice(1) }
/** Share of the limit in percent, or null where there is none. near: from here an alert opens. */
const keepFull = (id, srv = 'prod', gb = keepUsed(id, srv)) => { const l = Number(keepLimit(id, srv)); return l ? Math.round(gb / l * 100) : null }, keepNear = (id, srv = 'prod', gb) => (keepFull(id, srv, gb) ?? 0) >= Number(keepOther('near', srv))
/** 'today at 04:30', 'on Sunday at 04:30': when the next cleanup runs. */
const cleanupAt = (srv = 'prod', o = {}) => { const days = o.days ?? keepOther('days', srv), at = o.clock ?? keepOther('clock', srv), today = at > nowTime(); return (days === 'every night' || days === 'on working days' ? today ? 'today' : days === 'every night' ? 'tonight' : 'tomorrow' : days.replace(/s$/, '')) + ' at ' + at }
/** Days since an execution of Production ran. Those the server always keeps: the last success and the last failure of each job. */
const KEEP_AGES = () => { const jobs = new Map(), list = [...PAST, ...EXECS].map(e => ({ no: e[0], job: e[1], st: e[5], age: dayAge(e[8]), hour: parseInt(e[3]) + Number(e[3].slice(3, 5)) / 60 || 0 })); for (const e of list) jobs.set(e.job + (e.st === 'bad'), e); const stay = new Set(jobs.values()); return list.map(e => ({ ...e, stay: stay.has(e) })) }
/** Built files that a person keeps until they let them go: ['shop 2026.10.8']. */
const versionsKept = () => (typeof SAVED === 'undefined' ? null : SAVED.get('versions kept')) || []
/** Every version that is there, the oldest first: {name, v, at, size, gb, age, held, stay}. stay: a machine has it, or has it among its last few. web-08 is furthest behind, with the fourth. */
const builtVersions = (env = 'prod', vers = keepOther('vers', env)) => [['shop', env === 'prod' ? SHOP : SHOP.slice(0, 3), env === 'prod' ? 3 : 0], ['price-tags', PRICE_TAGS, 0], ['carrier-api', CARRIER_API, 0]].flatMap(([name, list, at]) => list.map((p, n) => ({ name, v: p.v, at: p.prod, size: p.size, gb: parseFloat(p.size) / 1000 || 0, age: dayAge(p.prod.slice(0, -6)), held: versionsKept().includes(`${name} ${p.v}`), stay: n < at + Number(vers) }))).sort((a, b) => b.age - a.age)
/** The built files that go at the next cleanup. */
const builtGoes = (env = 'prod', time = keepTime('built', env), vers = keepOther('vers', env)) => builtVersions(env, vers).filter(p => !p.stay && !p.held && p.age >= keepDays(time))
/** Things of one kind that are there now, the oldest first: [{age, gb, stay}]. */
const keepThings = (id, env = 'prod', vers) => {
  const whole = id === 'audit' || env === 'prod', srv = env === 'prod' ? 'prod' : 'dev'
  if (id === 'built' && env !== 'dev') return builtVersions(env, vers).map(p => ({ age: p.age, gb: p.gb, stay: p.stay || p.held }))
  const k = kindOf(id), was = keepDays(k.kept), all = env === 'prod' ? KEEP_AGES() : Array.from({ length: env === 'test' ? 247 : 58 }, (_, n) => ({ age: Math.floor((1 - n / (env === 'test' ? 247 : 58)) * 90), stay: n % 24 === 0 }))
  const list = id === 'backups' ? Array.from({ length: backupsKept() }, (_, n) => ({ age: n < 30 ? 29 - n : Math.max(0, 31 - n), stay: n === 29 })) : id === 'rows' ? [{ age: 1 }, { age: 1 }] : id === 'stages' ? all.slice(-3).map(e => ({ ...e, stay: true })) : id === 'audit' ? Array.from({ length: 204 }, (_, n) => ({ age: 203 - n, many: env === 'prod' ? 236 : 59 })) : id === 'events' ? all.filter(e => env !== 'prod' || ['Track parcels', 'Import invoices'].includes(e.job)) : all
  const here = list.filter(e => e.age < was || e.stay), gb = keepUsed(id, srv) * (whole ? 1 : env === 'test' ? 0.8 : 0.2)
  // A job holds what Storage says. Sync loyalty sent a whole day at once until 12 December, and its answers grew on the 14th.
  const [, big, held] = env === 'prod' && /^(.+), ([\d.]+) GB$/.exec(k.top) || [], of = e => !big || e.job !== big ? 1 : id === 'results' ? e.age > 11 ? 7 : e.age > 9 ? 0.1 : 1 : 1, sum = own => here.filter(e => (e.job === big) === own).reduce((n, e) => n + of(e), 0), split = big && sum(true) && sum(false)
  return here.map(e => ({ ...e, gb: split ? of(e) * (e.job === big ? Number(held) / sum(true) : (gb - held) / sum(false)) : gb / here.length }))
}
/** The things of one kind that the next cleanup removes with this change: {id, kept, limit, vers, env, job, early}. What is not named does not count. */
const cleanupOut = ({ id, kept, limit, vers, env = 'prod', job = '', early = keepOther('early', env === 'prod' ? 'prod' : 'dev') }) => {
  const k = kindOf(id), srv = env === 'prod' ? 'prod' : 'dev', clock = keepOther('clock', srv), soon = cleanupAt(srv).startsWith('today') ? 0 : 1, at = parseInt(clock) + Number(clock.slice(3)) / 60, days = kept === undefined ? Infinity : keepDays(kept)
  const things = keepThings(id, env, vers).map((e, n) => ({ ...e, n })).filter(e => !job || e.job === job), age = e => e.age + soon + (e.hour === undefined ? 0 : (at - e.hour) / 24), own = e => !job && env === 'prod' && kept !== undefined && e.job ? jobKeeps(e.job, id) : '', out = things.filter(e => !e.stay && age(e) >= (own(e) ? keepDays(own(e)) : days))
  let over = limit && k.first && early === 'on' ? things.reduce((n, e) => n + e.gb, 0) - out.reduce((n, e) => n + e.gb, 0) - Number(limit) : 0
  for (const e of things) { if (over <= 1e-9) break; if (e.stay || out.includes(e)) continue; out.push(e); over -= e.gb }
  return out
}
/** The lines of what goes: [{id, name, n, gb, from, to}], only kinds that lose something. */
const cleanupRows = lists => lists.map(([id, out]) => { const k = kindOf(id), day = e => dayLabel(Date.UTC(2026, 11, 23) - e.age * 864e5).slice(4); return { id, name: k.away ? k.name + ' on files01' : k.name, away: k.away, n: out.reduce((n, e) => n + (e.many || 1), 0), gb: out.reduce((n, e) => n + e.gb, 0), from: out.length ? day(out.reduce((a, b) => b.age > a.age ? b : a)) : '', to: out.length ? day(out.reduce((a, b) => b.age < a.age ? b : a)) : '', of: k.of } }).filter(r => r.n)
/** How it is kept now, as a change. */
const keptNow = (id, env = 'prod', job = '') => ({ id, env, job, kept: keepTime(id, env, job) || undefined, limit: keepLimit(id, env === 'prod' ? 'prod' : 'dev') })
/** What a change removes at the next cleanup beside what goes then anyway. */
const cleanupTakes = changes => cleanupRows(changes.map(c => { const anyway = new Set(cleanupOut(keptNow(c.id, c.env, c.job)).map(e => e.n)), now = keptNow(c.id, c.env, c.job); return [c.id, cleanupOut({ ...now, limit: c.job ? undefined : now.limit, ...Object.fromEntries(Object.entries(c).filter(([k, v]) => v !== undefined || k === 'limit')) }).filter(e => !anyway.has(e.n))] }))
/** Kinds of rune-prod that are near or over their size limit because of what was saved here: an alert is open for them. */
const keepHot = () => KEEPING.filter(k => !k.away && keepNear(k.id)), keepOver = (id, gb = keepUsed(id)) => !!Number(keepLimit(id)) && gb >= Number(keepLimit(id)), keepSays = (k, gb) => `${k.name} ${k.id === 'audit' ? 'is' : 'are'} ${keepOver(k.id, gb) ? 'over' : 'near'} ${k.id === 'audit' ? 'its' : 'their'} size limit`
/** Jobs of Production with a time of their own: [{job, id, time}]. The page of a job fills it. */
let ownTimes = () => []
/** Goes to the field that a link names: limit-results, for-logs, at-near. The page is drawn first. */
const keepSeek = hit => setTimeout(() => { const at = app.querySelector(`[data-hit="${CSS.escape(hit)}"]`); if (!at) return; at.scrollIntoView({ block: 'center' }); const box = at.matches('input,select,button') ? at : at.querySelector('input,select,button'); box?.focus(); at.classList.add('sought'); setTimeout(() => at.classList.remove('sought'), 1600) }, 80)
/** The two states of a server whose large results grew: what is used then, and what became of it. */
const KEEP_CASE = { near: { gb: 41.2, top: 'Sync loyalty, 34.1 GB', since: '06:45', free: '184 GB' }, full: { gb: 50, top: 'Sync loyalty, 43.6 GB', since: '08:30', free: '175 GB', waits: 1262, step: 'Send the batch', early: 386, back: '9 Dec' } }
/** Steps whose result is over 1 MB, for each job: [step, its name, MB]. Their results are files of the server and go after a time. */
const LARGE = { 'Track parcels': ['page', 'Get a page', 1.4], 'Sync loyalty': ['call', 'Send the batch', 13.4] }
/** Days since a day such as 'Tue 17 Nov', and the day on which something of then goes: '17 Dec'. */
const dayAge = day => { const m = /(\d+) (\w+)$/.exec(!day || day === 'today' ? '' : day); return m ? Math.round((Date.UTC(2026, 11, 23) - Date.UTC(2026, MONTH_NAMES.indexOf(m[2]), Number(m[1]))) / 864e5) : 0 }
const goesOn = (day, time) => { const n = keepDays(time); return n === Infinity ? 'for ever' : dayLabel(Date.UTC(2026, 11, 23) + (Math.max(1, Math.round(n)) - dayAge(day)) * 864e5).slice(4) }
const keepMany = (n, of) => `${n.toLocaleString('en-US')} ${n === 1 ? of : of === 'entry' ? 'entries' : of + 's'}`
/** The table of a save sheet: what the next cleanup would remove. */
const cleanupTable = (rows, none = 'Nothing more goes because of this.') => rows.length ? grid({ cls: 'nolines', cols: ['What', { n: 'How many', num: 1, w: 120 }, { n: 'Size', num: 1, w: 80 }, { n: 'From', w: 150 }], rows: rows.map(r => [r.name, keepMany(r.n, r.of), gbText(r.gb), r.from === r.to ? r.from : `${r.from} to ${r.to}`]) }) : `<div class="sm sec">${none}</div>`
/** What never goes, however short the time or low the limit is. */
const KEEP_ALWAYS = ['The last success and the last failure of each job', 'Executions that run or wait', 'What a retry can still need', 'What an open alert speaks of', 'Releases that are in use', 'Which data windows are loaded']
/** Everything that goes at the next cleanup of Production, by the times, limits and versions that are saved, also those of single jobs. Backups have a line of their own: they are on files01. */
const cleanupNext = () => cleanupRows(KEEPING.map(k => [k.id, cleanupOut(keptNow(k.id))]))
/** Backups of rune-prod, newest first: [started, why, size, copied to, tried out]. */
const BACKUPS = [['23 Dec 03:30', 'Nightly', '31.4 GB', 'files01, 03:52', ''], ['22 Dec 20:06', 'Before the update to 1.4.2', '31.2 GB', 'files01, 20:09', ''], ['22 Dec 03:30', 'Nightly', '31.1 GB', 'files01, 03:51', ''], ['21 Dec 03:30', 'Nightly', '31.0 GB', 'files01, 03:51', ''], ['20 Dec 03:30', 'Nightly', '30.8 GB', 'files01, 03:50', 'Opened 20 Dec 05:00'], ['19 Dec 03:30', 'Nightly', '30.7 GB', 'files01, 03:49', ''], ['18 Dec 03:30', 'Nightly', '30.5 GB', 'files01, 03:49', ''], ['17 Dec 03:30', 'Nightly', '30.4 GB', 'files01, 03:49', ''], ['16 Dec 03:30', 'Nightly', '30.3 GB', 'files01, 03:48', ''], ['15 Dec 03:30', 'Nightly', '30.1 GB', 'files01, 03:48', ''], ['14 Dec 03:30', 'Nightly', '30.0 GB', 'files01, 03:48', ''], ['13 Dec 03:30', 'Nightly', '29.9 GB', 'files01, 03:47', 'Opened 13 Dec 05:00']]

/* ---- machines and built files ---- */
/** The 10 machines of Production: [name, address, system, cores, memory GB, groups, connection]. The key of one: hostKey('web-05'). */
const MACHINES = [
  ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => [`web-0${n}`, `10.0.4.${10 + n}`, 'Ubuntu 26.04', n === 8 ? 8 : 4, n === 8 ? 32 : 16, ['frontend', n < 5 ? 'oslo' : 'stockholm'], 'ssh-deploy']),
  ['db-01', '10.0.4.30', 'Ubuntu 26.04', 8, 64, ['database'], 'ssh-deploy'], ['files01', '10.0.4.40', 'Windows Server 2025', 4, 16, ['windows'], 'win-deploy']
]
/**
 * The one list of machines of Production, version 14. It holds the machines above, the groups they are in and the values that a graph reads as target.*.
 * A job, a step or an application picks a group, never a list of machines: see JOB_GROUP. Every machine is in the group all.
 * A value: the machine's own, else its nearest group, else the group that holds that group, else all. Two groups that say something else are an error.
 * Lists of customers, folders and other targets are lists of targets and stay.
 */
const MACHINE_LIST = {
  ver: 14, by: 'Mateo Silva', at: '9 Dec 12:20',
  all: { shell: 'ssh-deploy', shopDb: 'shop-db' },
  groups: { linux: { tlsKey: 'web-tls' }, frontend: { port: '8443', role: 'web' }, oslo: { proxy: 'proxy.oslo.acme.example' }, stockholm: { proxy: 'proxy.sthlm.acme.example' }, database: { role: 'database' }, windows: { role: 'files', shell: 'win-deploy' } },
  inside: { frontend: 'linux', database: 'linux' },
  own: { 'web-02': { port: '9443' }, 'web-08': { weight: '2' } }
}
/** The group that each job of Production works on. */
const JOB_GROUP = { 'Roll out shop': 'frontend', 'Patch hosts': 'all', 'Check hosts': 'all', 'Install carrier-api': 'database', 'Install price-tags': 'windows' }
/** The groups of a machine, nearest first, with the groups that hold them: groupsFor('web-01') is ['frontend', 'oslo', 'linux', 'all']. */
const groupsFor = name => { const own = MACHINES.find(m => m[0] === name)?.[5] || []; return [...new Set([...own, ...own.map(g => MACHINE_LIST.inside[g]).filter(Boolean), 'all'])] }
/** The names of the machines of a group: machinesOf('frontend') are web-01 to web-08. */
const machinesOf = group => MACHINES.map(m => m[0]).filter(n => groupsFor(n).includes(group))
/** Every group with how many machines it has, for a list to pick from: [['all', 10], ['linux', 9], ...]. */
const machineGroups = () => ['all', ...Object.keys(MACHINE_LIST.groups)].map(g => [g, machinesOf(g).length])
/** A value of a machine and where it comes from: machineValue('web-01', 'port') is {v: '8443', from: 'frontend'}. */
const machineValue = (name, key) => { const own = MACHINE_LIST.own[name]?.[key]; if (own !== undefined) return { v: own, from: name }; for (const g of groupsFor(name)) { const v = (g === 'all' ? MACHINE_LIST.all : MACHINE_LIST.groups[g] || {})[key]; if (v !== undefined) return { v, from: g } } return { v: '', from: '' } }
/** Which shop version each machine has at 08:42, with 1260 after batch 2. */
const SHOP_ON = { 'web-01': '2026.12.3', 'web-02': '2026.12.3', 'web-03': '2026.12.3', 'web-04': '2026.12.3', 'web-05': '2026.12.2', 'web-06': '2026.12.2', 'web-07': '2026.12.2', 'web-08': '2026.12.1' }
/** Versions of the shop, newest first: {v, build, commit, size, prod and test (arrived), by, ok, no (its rollout), on (machines at 08:42)}. */
const SHOP = [
  { v: '2026.12.4', build: 815, commit: 'b81d03e', size: '48.3 MB', prod: '23 Dec 08:06', test: '23 Dec 07:58', by: '', ok: '', no: null, on: 0, say: 'Waits for approval' },
  { v: '2026.12.3', build: 812, commit: '4f2c9ab', size: '48.2 MB', prod: '22 Dec 16:20', test: '22 Dec 15:41', by: 'Jonas Lind', ok: '23 Dec 08:05', no: 1260, on: 4, say: '1260 puts it on now' },
  { v: '2026.12.2', build: 797, commit: '90aa1c4', size: '47.9 MB', prod: '9 Dec 10:12', test: '9 Dec 09:31', by: 'Jonas Lind', ok: '9 Dec 10:40', no: 212, on: 3, say: 'web-05 to web-07 have it' },
  { v: '2026.12.1', build: 781, commit: 'e7710bd', size: '47.8 MB', prod: '1 Dec 12:20', test: '1 Dec 11:40', by: 'Jonas Lind', ok: '1 Dec 12:51', no: 119, on: 1, say: 'web-08 has it' },
  { v: '2026.11.4', build: 760, commit: '1d00c83', size: '47.1 MB', prod: '24 Nov 09:02', test: '24 Nov 08:20', by: 'Jonas Lind', ok: '24 Nov 09:30', no: execOn('Roll out shop', 'Tue 24 Nov')[0], on: 0, say: 'One of the last 3 on web-08' },
  { v: '2026.11.3', build: 752, commit: 'a93be10', size: '47.1 MB', prod: '6 Nov 11:47', test: '6 Nov 11:02', by: 'Jonas Lind', ok: '6 Nov 12:15', no: execOn('Roll out shop', 'Fri 6 Nov', '12:41')[0], on: 0, say: 'One of the last 3 on web-08' },
  { v: '2026.10.8', build: 731, commit: '5ce2071', size: '46.9 MB', prod: '21 Oct 14:30', test: '21 Oct 13:50', by: 'Jonas Lind', ok: '21 Oct 15:00', no: execOn('Roll out shop', 'Wed 21 Oct')[0], on: 0, say: '' }
]
/** The two other built files of Production. The same fields. */
const PRICE_TAGS = [{ v: '4.1.0', build: 88, from: 'jenkins-01', size: '21.4 MB', prod: '2 Dec 13:20', ok: '2 Dec 13:41', no: 138, on: 1, say: 'files01 has it' }, { v: '4.0.2', build: 81, from: 'jenkins-01', size: '21.1 MB', prod: '9 Oct 10:11', ok: '9 Oct 11:02', no: execOn('Install price-tags', 'Fri 9 Oct')[0], on: 0, say: '' }, { v: '4.0.1', build: 74, from: 'jenkins-01', size: '21.1 MB', prod: '2 Sep 13:25', ok: '2 Sep 14:00', no: execOn('Install price-tags', 'Wed 2 Sep')[0], on: 0, say: '' }]
const CARRIER_API = [{ v: 'sha256:91be', build: 203, from: 'GitHub acme/carrier-api', size: '', prod: '12 Nov 09:40', ok: '12 Nov 09:58', no: execOn('Install carrier-api', 'Thu 12 Nov')[0], on: 1, say: 'db-01 has it' }, { v: 'sha256:77a0', build: 188, from: 'GitHub acme/carrier-api', size: '', prod: '3 Oct 15:12', ok: '3 Oct 15:40', no: execOn('Install carrier-api', 'Sat 3 Oct')[0], on: 0, say: '' }]

/* ---- what needs a person, alerts, errors ---- */
/**
 * The one list of what needs a person at 08:42, what runs out soonest first after what cannot be seen. Six things.
 * {id, st (key of STATES), icon, title, project, where (key of ENVS), say, till, left, act (keys of PEOPLE who may do it, 'all'), button, go, alert}.
 */
const NEEDS = [
  { id: 'us', st: 'off', icon: 'debug-disconnect', tone: 'bad', title: 'rune-prod-us does not answer', project: '', where: 'us', say: 'No answer since 08:31. Its jobs may still be running', till: '', left: '', act: ['kari', 'jonas', 'priya', 'mateo', 'aisha'], button: 'Open server', go: 'servers/connect?state=lost', alert: '' },
  { id: '1240', st: 'wait', icon: 'file', tone: 'info', title: 'Export partners 1240 waits for a file', project: 'customers', where: 'prod', say: '2 of 3 files are there. Missing: prices-fjord.csv from Fjord Trading', till: 'Fails at 10:00', left: '1 h 18 min', act: ['kari', 'priya'], button: 'Decide...', go: 'runs/waiting', alert: '' },
  { id: '1250', st: 'wait', icon: 'verified', tone: 'info', title: 'Patch hosts 1250 asks for approval', project: 'platform-ops', where: 'prod', say: 'Restart db-01 to finish its updates?', till: 'Fails at 11:26', left: '2 h 44 min', act: ['priya', 'mateo'], button: 'Answer...', go: 'runs/waiting?kind=patch', alert: '' },
  { id: '1234', st: 'bad', icon: 'error', tone: 'bad', title: 'Nightly orders 1234 failed', project: 'finance', where: 'prod', say: 'SE stopped at part 4 of 8: no room in Warehouse. Jonas made room at 08:36', till: 'Can be retried until tomorrow 02:15', left: '17 h 33 min', act: ['kari', 'priya', 'Night watch'], button: 'Retry 1234 on rune-prod...', go: 'runs/retry', alert: 'fail' },
  { id: '1238', st: 'unk', icon: 'question', tone: 'warn', title: 'Card settlement 1238 has an unknown result', project: 'finance', where: 'prod', say: '1,204 payments, posted or not? Nobody has it since 04:03', till: 'Tomorrow 04:00 waits too', left: '19 h 18 min', act: ['kari', 'priya'], button: 'Settle...', go: 'runs/unknown', alert: 'unk' },
  { id: 'f41', st: 'wait', icon: 'verified', tone: 'info', title: 'finance 41 waits for approval', project: 'finance', where: 'prod', say: '2 graphs changed, 41 identical, one new parameter', till: 'finance 40 stays until then', left: '', act: ['jonas', 'aisha'], button: 'Open release', go: 'servers/deploy', alert: '' },
  { id: 'hosts', st: 'part', icon: 'warning', tone: 'warn', title: 'web-03 differs in 1 thing', project: 'platform-ops', where: 'prod', say: 'nginx.conf is not the one of platform-ops 9', till: 'It stays as it is', left: '', act: ['priya', 'mateo'], button: 'Show the difference', go: 'hosts/drift', alert: 'hosts' },
  { id: 'cert', own: true, st: 'part', icon: 'warning', tone: 'warn', title: 'The certificate of rune-prod ends on 14 January', project: '', where: 'prod', say: 'Mateo Silva has it: "In the first week of January"', till: 'Nobody can connect after that', left: '22 days', act: ['mateo', 'aisha'], button: 'How to replace it', go: 'servers/guides?g=cert', alert: 'cert' }
]
/** What this person can act on, and what waits for somebody else, without what is settled: needsFor('kari') is {mine: [us, 1240, 1234, 1238], theirs: [1250, f41]}. own: a row that only those see who can act on it. passed: who got it from somebody else, and may not be able to act. */
const needsFor = (who = 'kari', project = '') => { const done = goneNow('needs'), list = NEEDS.filter(n => !done.has(n.id) && (!project || !n.project || n.project === project)); return { mine: list.filter(n => n.act.includes(who) || n.passed === who), theirs: list.filter(n => !n.own && !n.act.includes(who) && n.passed !== who) } }
/** The 4 open alerts of Production: {id, st, title, small, since, whose ('' nobody), told, no, job, go}. rune-prod-us has its own, on its own server. */
const ALERTS = [
  { id: 'fail', st: 'bad', title: 'Nightly orders failed: no room in Warehouse (SQL error 1105)', small: 'Can be retried until tomorrow 02:15, 17 h 33 min left', since: '02:19', whose: 'Priya Raman', told: 'Priya 02:19', no: 1234, job: 'Nightly orders', go: 'jobs/alerts?row=fail', seen: '02:31' },
  { id: 'unk', st: 'unk', title: 'Card settlement: the result of Post settlement is unknown', small: 'Told: Priya 04:03, Mateo 04:48, Aisha 05:33', since: '04:03', whose: '', told: 'Priya 04:03, Mateo 04:48, Aisha 05:33', no: 1238, job: 'Card settlement', go: 'jobs/alerts?row=unk', seen: '' },
  { id: 'hosts', st: 'part', title: 'Check hosts: web-03 differs in 1 thing', small: 'Told: Priya 06:33', since: '06:33', whose: 'Mateo Silva', told: 'Priya 06:33', no: 1243, job: 'Check hosts', go: 'jobs/alerts?row=hosts', seen: '' },
  { id: 'cert', st: 'part', title: 'The certificate of rune-prod ends on 14 January 2027', small: '22 days left', since: '14 Dec', whose: 'Mateo Silva', told: 'Aisha 14 Dec', no: null, job: '', go: 'jobs/alerts?row=cert', seen: '' }
]
/**
 * The list under the bell, for each person their own: [time, tone, text, button, where]. Work in a repository tells only the person who did it, an alert only
 * those who were told, nobody hears of what they did themselves, and a button leads to something this person may do.
 */
const MESSAGE_LISTS = {
  kari: [
    ['08:42', 'warn', 'The merge of mateo/faster-publish stopped: load-orders was changed on both sides', 'Merge it', 'shell/merge'], ['08:41', 'info', 'Import invoices on rune-prod: starts 91 and 92 wait until 1261 has ended', 'Open the queue', 'runs/queue'], ['08:36', 'info', 'Jonas Lind wrote on 1234: "Raised the limit of Warehouse_Data.ndf from 492 to 512 GB"', 'Read it', 'runs/execution'], ['08:31', 'warn', 'rune-prod-us does not answer', 'What was running', 'servers/connect?state=lost'],
    ['08:29', 'bad', '1 of 7 tests of finance failed: repeated-discount', 'Open', 'code/tests'], ['08:15', 'info', 'Fetched acme-data: 2 commits on origin/main that you do not have', 'Look', 'shell/git'], ['06:04', 'info', 'Export partners 1240 waits for prices-fjord.csv, until 10:00', 'Decide...', 'runs/waiting'], ['02:19', 'bad', 'Nightly orders 1234 failed. Priya Raman was told', 'Open 1234', 'runs/execution']
  ],
  priya: [
    ['08:41', 'info', 'Import invoices on rune-prod: starts 91 and 92 wait until 1261 has ended', 'Open the queue', 'runs/queue'], ['08:36', 'info', 'Jonas Lind wrote on 1234: "Raised the limit of Warehouse_Data.ndf from 492 to 512 GB"', 'Read it', 'runs/execution'], ['08:31', 'warn', 'rune-prod-us does not answer', 'What was running', 'servers/connect?state=lost'], ['07:26', 'info', 'Patch hosts 1250 asks for approval: restart db-01', 'Answer...', 'runs/waiting?kind=patch'],
    ['06:33', 'warn', 'Check hosts: web-03 differs in 1 thing', 'Open the alert', 'jobs/alerts?row=hosts'], ['04:03', 'warn', 'Card settlement 1238 has an unknown result. Nobody has it yet', 'Settle...', 'runs/unknown'], ['02:19', 'bad', 'Nightly orders 1234 failed. You are on call', 'Open 1234', 'runs/execution']
  ],
  jonas: [['08:31', 'warn', 'rune-prod-us does not answer', 'What was running', 'servers/connect?state=lost'], ['Tue', 'info', 'Kari Nordby asks for approval of finance 41', 'Open the release', 'servers/deploy']],
  mateo: [['08:31', 'warn', 'rune-prod-us does not answer', 'What was running', 'servers/connect?state=lost'], ['07:26', 'info', 'Your Patch hosts 1250 waits for approval: restart db-01', 'Open 1250', 'runs/waiting?kind=patch'], ['04:48', 'warn', 'Card settlement 1238 has an unknown result. Nobody has it yet', 'Open the alert', 'jobs/alerts?row=unk']],
  aisha: [['08:31', 'warn', 'rune-prod-us does not answer', 'What was running', 'servers/connect?state=lost'], ['05:33', 'warn', 'Card settlement 1238 has an unknown result. Nobody has it yet', 'Open the alert', 'jobs/alerts?row=unk'], ['Tue', 'info', 'Kari Nordby asks for approval of finance 41', 'Open the release', 'servers/deploy'], ['14 Dec', 'warn', 'The certificate of rune-prod ends on 14 January 2027', 'Open the alert', 'jobs/alerts?row=cert']]
}
const messagesFor = (who, time = '08:42') => (MESSAGE_LISTS[who] || []).filter(m => !/^\d\d:/.test(m[0]) || m[0] <= time)
/** What the badge counts: those since this person last looked, at 08:35. */
const unreadOf = (who, time) => messagesFor(who, time).filter(m => /^\d\d:/.test(m[0]) && m[0] >= '08:35').length
/** Who is on call. */
const ON_CALL = { now: 'Priya Raman', until: 'Mon 28 December 08:00', then: 'Mateo Silva' }
/** Errors by number: {short, means (one sentence), who (can fix it), fix, retry (true: the same thing may work the next time), text (what the server says)}. */
const ERRORS_KNOWN = {
  1105: { short: 'No room', means: 'The filegroup has no room for more rows.', who: 'A database administrator of DWH01: Jonas Lind', fix: 'Raise the limit of the file, add a file, or make room', retry: false, text: "Could not allocate space for object 'dbo.OrderLine' in database 'Warehouse' because the 'DATA' filegroup is full due to lack of storage space or database files reaching the maximum allowed size. Note that UNLIMITED files are still limited to 16TB. Create the necessary space by dropping objects in the filegroup, adding additional files to the filegroup, or setting autogrowth on for existing files in the filegroup.", level: 17, state: 2 },
  2628: { short: 'Text too long', means: 'A text is longer than its column.', who: 'The developer of the graph, or whoever sends the data', fix: 'Make the column wider, or set the row aside', retry: false, text: "String or binary data would be truncated in table 'Warehouse.dbo.OrderLine', column 'PostalCode'. Truncated value: '0184 Oslo, '. The statement has been terminated.", level: 16, state: 1 },
  1205: { short: 'Deadlock', means: 'Two sessions waited for each other, and SQL Server stopped this one.', who: 'Nobody has to. A retry is enough', fix: 'Try again', retry: true, text: 'Transaction (Process ID 71) was deadlocked on lock resources with another process and has been chosen as the deadlock victim. Rerun the transaction.', level: 13, state: 51 },
  1222: { short: 'Lock timeout', means: 'Another session held the lock for longer than this one may wait.', who: 'Whoever runs the other session', fix: 'Try again later, or wait longer', retry: true, text: 'Lock request time out period exceeded.', level: 16, state: 51 },
  547: { short: 'Constraint', means: 'A foreign key or a check does not allow these rows.', who: 'The developer of the graph', fix: 'Load what it refers to first, or set the rows aside', retry: false, text: 'The MERGE statement conflicted with the FOREIGN KEY constraint "FK_OrderLine_Customer". The conflict occurred in database "Warehouse", table "dbo.Customer", column \'CustomerId\'.', level: 16, state: 0 },
  2627: { short: 'Key is there twice', means: 'A row with this key is already in the table.', who: 'The developer of the graph', fix: 'Load by key instead of adding', retry: false, text: "Violation of PRIMARY KEY constraint 'PK_OrderLine'. Cannot insert duplicate key in object 'dbo.OrderLine'. The duplicate key value is (88120450).", level: 14, state: 1 },
  208: { short: 'Not there', means: 'There is no table or view with this name, or this login may not see it.', who: 'The developer of the graph, or a database administrator', fix: 'Check the name and the database', retry: false, text: "Invalid object name 'stg.Invoice'.", level: 16, state: 1 },
  229: { short: 'No right', means: 'This login may not do that.', who: 'A database administrator', fix: 'Give the right, once', retry: false, text: "The INSERT permission was denied on the object 'OrderLine', database 'Warehouse', schema 'dbo'.", level: 14, state: 5 },
  262: { short: 'May not create', means: 'This login may not create that here.', who: 'A database administrator', fix: 'Give the right, or ask them to create it', retry: false, text: "CREATE TABLE permission denied in database 'Warehouse'.", level: 14, state: 1 },
  9002: { short: 'Log is full', means: 'The transaction log has no room left.', who: 'A database administrator: Jonas Lind', fix: 'Back up the log, or make it larger', retry: true, text: "The transaction log for database 'Warehouse' is full due to 'LOG_BACKUP'.", level: 17, state: 2 },
  '-2': { short: 'Time limit', means: 'The server did not answer in time.', who: 'Often nobody. If it comes back, a database administrator', fix: 'Try again, or raise the time limit of the step', retry: true, text: 'Execution Timeout Expired. The timeout period elapsed prior to completion of the operation or the server is not responding.', level: 11, state: 0 },
  50001: { short: 'Raised by our own SQL', means: 'The SQL of the step stopped it with this message.', who: 'The developer of the graph', fix: 'Read the message', retry: false, text: 'Another load has already moved this value.', level: 16, state: 1 }
}
/** errorText(1105) is the whole message as SQL Server shows it. errorLine(1105) is the short line for lists: 'SQL error 1105: the filegroup has no room for more rows'. */
const errorText = no => { const e = ERRORS_KNOWN[no]; return e ? `Msg ${no}, Level ${e.level}, State ${e.state}\n${e.text}` : `Msg ${no}` }
const errorLine = no => { const m = ERRORS_KNOWN[no]?.means; return `SQL error ${no}${m ? `: ${m[0].toLowerCase()}${m.slice(1).replace(/\.$/, '')}` : ''}` }

/* ---- the story of today ---- */
/** Where each execution of the story stands, with every number a screen may need. */
const STORY = {
  1234: { job: 'Nightly orders', start: '02:15:00', end: '02:19:12', took: '4 min 12 s', usual: '6 min 40 s', worker: 'prod-02', release: 'finance 40', commit: 'c41d7e2', pieces: [18, 37], loaded: 136220, aside: 12, left: 72096, get till() { return retryTill() }, get tillLong() { return `Can ${rowsGone1234() ? 'only be retried from the top,' : 'be retried'} until ${retryTill()}, ${retryEnds()}.` }, get leftTime() { return typeof minOf === 'undefined' ? '17 h 33 min' : timeLeft(1234) }, keptTill: '24 December 02:15', error: 1105,
    seen: 'Priya Raman, 02:31', note: ['Jonas Lind', '08:36', 'Raised the limit of Warehouse_Data.ndf from 492 to 512 GB. 96% full now, enough for this load.'],
    regions: {
      NO: { st: 'ok', from: '02:15:02', to: '02:17:33', took: '2 min 31 s', extract: '0:38', read: 84210, loaded: 84198, aside: 12, size: '25.9 MB', low: '0x00000000077359A0', high: '0x000000000775B41D', parts: [[10520, 2], [10611, 1], [10488, 0], [10530, 3], [10502, 1], [10567, 2], [10489, 1], [10491, 2]] },
      SE: { st: 'bad', from: '02:17:33', to: '02:19:12', took: '1 min 39 s', extract: '0:51', read: 124118, loaded: 52022, aside: 0, size: '38.2 MB', low: '0x00000000077361F2', high: '0x000000000775C2E4', parts: [[17310, 0], [17402, 0], [17310, 0], [14604, 0], [14380, 0], [14512, 0], [14297, 0], [14303, 0]], failed: 4, at: '02:19:11.348' },
      DK: { st: 'none', from: '', to: '', took: '', extract: '', read: null, loaded: 0, aside: 0, size: '', low: '0x0000000007736C08', high: '', parts: [] }
    } },
  1140: { job: 'Nightly orders', day: 'Tue 22 Dec', start: '02:15:00', end: '02:21:31', took: '6 min 31 s', worker: 'prod-01', loaded: 227793, aside: 19, regions: { NO: { read: 79010, loaded: 79004, aside: 6 }, SE: { read: 118383, loaded: 118377, aside: 6 }, DK: { read: 30419, loaded: 30412, aside: 7 } } },
  1263: { job: 'Nightly orders', by: 'Kari Nordby', start: '08:46:05', end: '08:48:34', took: '2 min 29 s', worker: 'prod-02', loaded: 103963, aside: 3, together: 240183, togetherAside: 15, does: 'SE, parts 4 to 8, then all of DK', again: 0, regions: { SE: { read: 72096, loaded: 72096, aside: 0 }, DK: { read: 31870, loaded: 31867, aside: 3 } } },
  1235: { job: 'Import invoices', start: '02:48:12', end: '02:48:40', file: 'invoices-0245.csv', say: 'It grew from 31 KB to 47 KB while it was read' }, 1236: { job: 'Import invoices', start: '02:58:40', end: '02:59:31', worker: 'prod-01', file: 'invoices-0245.csv', loaded: 412, say: 'Try 2 of 3, ten minutes later' },
  1238: { job: 'Card settlement', start: '04:00:00', end: '04:02:51', lost: '04:02:49', asked: '04:03', worker: 'prod-01', step: 'Post settlement', payments: 1204, amount: 'NOK 1,318,442.50', batch: '2026-12-22', server: 'BANKSQL01', database: 'Settlement', login: 'svc_varia_settle', tables: ['dbo.SettlementBatch', 'dbo.SettlementLine'] },
  1240: { job: 'Export partners', start: '06:00:00', since: '06:04', till: '10:00', get left() { return timeLeft(1240) }, rows: 2816, partners: 13, sent: 0, missing: 'prices-fjord.csv', from: 'Fjord Trading' },
  1243: { job: 'Check hosts', start: '06:30:00', took: '3 min 14 s', machines: 10, differs: ['web-03', '/etc/nginx/nginx.conf'] },
  1250: { job: 'Patch hosts', by: 'Mateo Silva', start: '07:20:06', since: '07:26:08', till: '11:26', get left() { return timeLeft(1250) }, machine: 'db-01', packages: 15, size: '214 MB', asks: ['priya', 'mateo'], question: 'Restart db-01 to finish its updates?' },
  1255: { job: 'Roll out shop', by: 'Mateo Silva', start: '08:12:20', took: '19 s', version: '2026.12.3', preview: true },
  1257: { job: 'Track parcels', start: '08:22:18', till: '09:22', get left() { return timeLeft(1257) }, parcel: 'NP-7731855', status: 'held_at_customs', carrier: 'Nordpost' },
  1260: { job: 'Roll out shop', by: 'Mateo Silva', start: '08:40:02', version: '2026.12.3', batches: [['web-01'], ['web-02', 'web-03', 'web-04'], ['web-05', 'web-06', 'web-07', 'web-08']], done: 4, of: 8, health: 'https://shop.acme.example/health' },
  1261: { job: 'Import invoices', start: '08:41:20', worker: 'prod-02', file: 'invoices-0831.csv', size: '48 KB', read: 214 }
}
/** Starts that wait in line at 08:42. They get an execution number when they begin. Running and waiting shows 8: 2 that run, 4 that only wait (1238, 1240, 1250, 1257) and these 2. */
const STARTS_WAITING = [{ start: 91, job: 'Import invoices', at: '08:41:38', file: 'invoices-0840.csv', waits: '1261' }, { start: 92, job: 'Import invoices', at: '08:41:55', file: 'invoices-0841.csv', waits: 'start 91' }]
/** The log of 1234: [time, level i|d|w|e, where ('' the execution), text, what the button at the row opens ('sql', 'err' or '')]. The order is the order of the log. */
const LOG_1234 = (() => {
  const { NO, SE } = STORY[1234].regions, n = x => x.toLocaleString('en-US'), clock = (from, s) => { const [h, m, x] = from.split(':').map(Number), t = h * 3600 + m * 60 + x + s; return [t / 3600, t % 3600 / 60, t % 60].map(v => String(Math.floor(v)).padStart(2, '0')).join(':') }
  return [
    ['02:15:00.112', 'i', '', 'Started by "Every night 02:15". Release finance 40, commit c41d7e2', ''], ['02:15:02.004', 'i', 'NO / Where did we stop?', 'warehouse: connected to DWH01 / Warehouse, SQL Server 2022, as ACME\\svc-rune-prod$', ''], ['02:15:02.021', 'd', 'NO / Where did we stop?', 'Read 1 row in 0.04 s', ''], ['02:15:02.043', 'i', 'NO / How far can we go?', 'sales: connected to SALES01 / Sales, SQL Server 2025, as ACME\\svc-rune-prod$', ''],
    ['02:15:02.311', 'i', 'NO / Extract / Read changed orders', 'Sent changed-orders.sql with @region NO', 'sql'], ['02:15:02.318', 'd', 'NO / Extract', 'Way chosen: straight from the driver to the Stage', ''], ['02:15:40.220', 'i', 'NO / Extract / Keep', 'Kept 84,210 rows in 8 parts, 25.9 MB', ''],
    ...NO.parts.flatMap(([rows, aside], k) => { const to = clock('02:15:40', (k + 1) * 14); return [...(aside ? [[`${clock(to, -1)}.${410 + k}`, 'i', `NO / part ${k + 1} / Bad rows file`, `${aside} ${aside === 1 ? 'row' : 'rows'} set aside in rejects/NO-${k + 1}.csv: the postal code is empty or wrong`, '']] : []), [`${to}.${100 + k * 37}`, 'i', `NO / part ${k + 1} / Merge order lines`, `${n(rows)} rows merged and committed`, '']] }),
    ['02:17:32.610', 'i', 'NO / Save how far', 'orders NO moved to 0x000000000775B41D', 'sql'], ['02:17:33.061', 'i', 'SE / Extract / Read changed orders', 'Sent changed-orders.sql with @region SE', 'sql'], ['02:18:24.050', 'i', 'SE / Extract / Keep', 'Kept 124,118 rows in 8 parts, 38.2 MB', ''],
    ...SE.parts.slice(0, 3).map(([rows], k) => [`${clock('02:18:24', (k + 1) * 14)}.${204 + k * 91}`, 'i', `SE / part ${k + 1} / Merge order lines`, `${n(rows)} rows merged and committed`, '']),
    ['02:19:06.401', 'd', 'SE / part 4', 'Way chosen: typed column batches on prod-02', ''], ['02:19:06.990', 'i', 'SE / part 4 / Merge order lines', 'Sent the merge in 3 batches of 5,000 rows', 'sql'], ['02:19:11.348', 'e', 'SE / part 4 / Merge order lines', `SQL error 1105: ${ERRORS_KNOWN[1105].text}`, 'err'], ['02:19:11.402', 'i', 'SE / part 4 / Merge order lines', 'Rolled back. Nothing of part 4 is in the table', ''],
    ['02:19:12.017', 'i', '', 'Failed. 18 of 37 pieces finished. Kept rows stay until 24 December 02:15', ''], ['02:19:12.350', 'i', '', 'Alert sent to Priya Raman by mail', '']
  ]
})()

/* ---- side bar of Rune Operation ---- */
/** The nickname and the colour that this person gave a server on this computer, the same as under Options, Servers. The colour is '' until somebody chooses one. */
const NICK_COLORS = ['red', 'orange', 'blue', 'teal', 'purple', 'green'], nickAt = name => ['rune-prod', 'rune-prod-us', 'rune-dev'].indexOf(name), nickOf = name => WORK.options['nick' + nickAt(name)] ?? ['', 'US', 'our dev'][nickAt(name)], inkOf = name => NICK_COLORS[WORK.options['col' + nickAt(name)]] || ''
/** The same colour for a tab, from its name or the environment in its second line. */
const tabInk = (name, mark) => inkOf(nickAt(name) >= 0 ? name : { prod: 'rune-prod', us: 'rune-prod-us', test: 'rune-dev', dev: 'rune-dev' }[mark])
/** Rows of the servers and what is on them. sel is a key: 'jobs', 'executions', 'rune-prod-us', 'rune-dev', 'test', 'test/jobs', 'dev', and so on. The numbers come from the tables above and from frameOf(). */
function serverTree(sel = '') {
  sideKeys()
  const f = { needs: NEEDS.length, alerts: ALERTS.length, running: TODAY_COUNTS.run, lost: { 'rune-prod-us': '08:31' }, ...frameOf() }, lost = f.lost || {}, at = { server: 'rune-prod', development: 'dev', prod: 'environment' }[sel] || sel, away = 'rune-prod' in lost, usAway = 'rune-prod-us' in lost, devAway = 'rune-dev' in lost
  const r = (d, i, l, go, key, o = {}) => ({ d, i, l, go, sel: at === key, off: d > 0 && (away && d <= 2 && !o.dev || devAway && o.dev) || undefined, ...o }), n = x => x ? String(x) : undefined
  const isOpen = key => !SIDE.off.has(key) || at === key && ['test', 'dev'].includes(key) && false || at.startsWith(key + '/') && !SIDE.off.has('kept:' + key), dot = gone => `<span class="dot ${gone ? 'off' : ''}"></span>`, since = name => ({ d: 1, l: 'Not answering since ' + lost[name], off: true, go: 'servers/connect?state=lost', tip: `What is known about ${name}` })
  const testRuns = TEST_RUNS.filter(e => e[5] === 'run').length, dev = (d, i, l, go, key, o = {}) => r(d, i, l, go, key, { dev: true, ...o })
  return [
    r(0, 'bell', 'What needs you', 'runs/tonight', 'tonight', { n: n(f.needs) }), r(0, 'pulse', 'All servers', 'insight/overview', 'overview'), r(0, 'graph', 'Trends', 'insight/trends', 'trends'),
    r(0, 'server', 'rune-prod', 'servers/server?srv=', 'rune-prod', { hd: true, n: nickOf('rune-prod') || undefined, open: isOpen('rune-prod'), fold: '$sb:server:rune-prod', tag: away ? '<span class="dot warn"></span>' : dot(), ctx: '$server:rune-prod' }), ...away ? [since('rune-prod')] : [],
    ...isOpen('rune-prod') ? [
      r(1, 'ssis-environment', 'Production', 'servers/environment', 'environment', { open: isOpen('prod'), fold: '$sb:server:prod', tag: maintNow() ? `<span class="warn" title="Maintenance until ${maintNow().until}">${icon('wrench', 's')}</span>${env('prod')}` : env('prod') }),
      ...isOpen('prod') ? [
        r(2, 'agent-job', 'Jobs', 'jobs/list', 'jobs', { n: jobsThere().length }), r(2, 'agent-schedule', 'Events', 'jobs/events', 'events', { n: eventsThere() }), r(2, 'timeline', 'Timeline', 'jobs/timeline', 'timeline'), r(2, 'calendar', 'Calendars', 'jobs/calendar', 'calendars', { n: calsAt('prod').length }),
        r(2, 'history', 'Executions', 'runs/executions', 'executions', { n: f.running ? `${f.running} running` : undefined }), ...(SAVED.get('searches') || []).map(([name, q]) => r(3, 'search', name, `runs/executions?${q}`, 'search:' + name, { ctx: '$search:' + name, off: away || undefined })), r(2, 'watch', 'Running and waiting', 'runs/queue', 'queue', { n: n(f.queue ?? f.running + (f.waiting ?? TODAY_COUNTS.wait + TODAY_COUNTS.unk + STARTS_WAITING.length)) }), r(2, 'warning', 'Alerts', 'jobs/alerts', 'alerts', { n: f.alerts ? `${f.alerts} open` : undefined }),
        r(2, 'ssis-deploy', 'Releases', 'servers/releases', 'releases', { n: f.releases ?? '1 waiting' }), r(2, 'plug', 'Connections and values', 'servers/environment', 'connections', { n: Object.keys(CONNECTIONS).length }), r(2, 'key', 'Secrets', 'servers/secrets', 'secrets', { n: SECRETS.length }),
        r(2, 'remote', 'Machines', 'hosts/machines', 'machines', { n: MACHINES.length }), r(2, 'package', 'Built files', 'hosts/built-files', 'built-files', { n: 3 }), r(2, 'bookmark', 'Saved values', 'runs/saved-values', 'saved'), r(2, 'lock', 'Shared limits', 'jobs/limits', 'limits', { n: Object.keys(LIMITS).length })
      ] : [],
      r(1, 'circuit-board', 'Workers', 'servers/workers', 'workers', { n: WORKERS.length }), r(1, 'dashboard', 'Capacity', 'insight/capacity', 'capacity'), r(1, 'role', 'Access', 'servers/access', 'access'), r(1, 'shield', 'Trust', 'servers/trust', 'trust', extWaits().length ? { n: `${extWaits().length} waiting` } : {}), r(1, 'law', 'Audit record', 'servers/audit', 'audit'), r(1, 'output', 'Logs', 'servers/logs', 'logs'), r(1, 'archive', 'Backups', 'servers/backup', 'backup')
    ] : [],
    r(0, 'server', 'rune-prod-us', usAway ? 'servers/connect?state=lost' : 'servers/tree?env=us', 'rune-prod-us', { hd: true, n: nickOf('rune-prod-us') || undefined, off: usAway || undefined, open: false, tag: usAway ? '<span class="dot off"></span>' : dot(), ctx: '$server:rune-prod-us' }), ...usAway ? [since('rune-prod-us')] : [],
    r(0, 'server', 'rune-dev', 'servers/server?srv=dev', 'rune-dev', { hd: true, n: nickOf('rune-dev') || undefined, open: isOpen('rune-dev'), fold: '$sb:server:rune-dev', tag: dot(devAway), ctx: '$server:rune-dev' }), ...devAway ? [since('rune-dev')] : [],
    ...isOpen('rune-dev') ? [
      dev(1, 'ssis-environment', 'Test', 'servers/environment?env=test', 'test', { open: isOpen('test'), fold: '$sb:server:test', tag: env('test') }),
      ...isOpen('test') ? [dev(2, 'agent-job', 'Jobs', 'jobs/list?env=test', 'test/jobs', { n: jobsThere('test').length }), dev(2, 'agent-schedule', 'Events', 'jobs/events?env=test', 'test/events'), dev(2, 'calendar', 'Calendars', 'jobs/calendar?env=test', 'test/calendars', { n: calsAt('test').length }), dev(2, 'history', 'Executions', 'runs/executions?env=test', 'test/executions', { n: testRuns ? `${testRuns} running` : undefined }), dev(2, 'ssis-deploy', 'Releases', 'servers/releases?view=history&henv=test', 'test/releases'), dev(2, 'plug', 'Connections and values', 'servers/environment?env=test', 'test/connections'), dev(2, 'package', 'Built files', 'hosts/built-files?env=test', 'test/built-files')] : [],
      dev(1, 'ssis-environment', 'Development', 'servers/environment?env=dev', 'dev', { open: isOpen('dev'), fold: '$sb:server:dev', tag: env('dev') }),
      ...isOpen('dev') ? [dev(2, 'agent-job', 'Jobs', 'jobs/list?env=dev', 'dev/jobs', { n: JOBS_AT.dev.jobs.length || 'none' }), dev(2, 'calendar', 'Calendars', 'jobs/calendar?env=dev', 'dev/calendars', { n: calsAt('dev').length || 'none' }), dev(2, 'history', 'Executions', 'runs/executions?env=dev', 'dev/executions'), dev(2, 'plug', 'Connections and values', 'servers/environment?env=dev', 'dev/connections')] : []
    ] : []
  ]
}
/** How many backups rune-prod keeps: 30 nightly ones, those before an update, and one that was made now. */
const backupsKept = () => 30 + BACKUPS.filter(b => b[1] !== 'Nightly').length + (SAVED.get('backup now')?.done ? 1 : 0)
/** What an administrator said to an extension on rune-prod: {st: 'ok' | 'no', who, at}, or nothing. Trust, Extensions and the approval read it. */
const extWaits = () => ['switch', 'vault11', 'oracle'].filter(k => !extAnswer(k)), extAnswer = key => (SAVED.get('extensions') || {})[key], answerExt = (key, st, who, why) => SAVED.set('extensions', { ...SAVED.get('extensions'), [key]: st && { st, who, at: nowTime(), why } })
/** Says on every page about all servers that one does not answer. */
const awayChip = o => chip('2 of 3 servers answering', { cls: 'warn', icon: 'debug-disconnect', go: 'servers/connect?state=lost', ...o })
/** Where a job is switched on or off: one dialog for every environment, and for several jobs with | between them. */
const switchGo = (name, test, off) => test && off && name === 'Import invoices' ? 'jobs/switch-off?kind=enable' : `jobs/switch-off?kind=job&${test ? 'env=test&' : ''}job=${name}`
/** A job as it stands after what was done to it. scenes/jobs.js, which keeps what was done, puts its own here. */
let jobTouched = j => j
/** How many events Production has. scenes/jobs.js, which knows them, puts its own count here. */
let eventsThere = () => 13
/** What the box above the servers finds: places in the tree, jobs, executions, machines and connections. */
const serverFind = text => {
  const q = text.trim().toLowerCase(), hit = x => String(x).toLowerCase().includes(q), rows = [], group = (label, list) => { if (list.length) rows.push({ d: 0, l: label, hd: true, n: list.length }, ...list.slice(0, 8).map(x => ({ d: 1, ...x }))) }
  const all = [...PAST, ...EXECS.map(e => [...e, 'today'])].reverse(), job = (j, where) => ({ i: 'agent-job', l: j[0], sub: where === 'prod' ? '' : `${JOBS_AT[where].server}, ${JOBS_AT[where].name}`, tag: stIcon(j[1]), go: where === 'prod' ? 'jobs/job?job=' + j[0] : where === 'test' ? 'jobs/list?env=test&sel=' + j[0] : where === 'dev' ? 'jobs/list?env=dev' : 'servers/tree?env=us' })
  group('Places', serverTree().filter(r => r.go && hit(r.l)).map(r => ({ i: r.i, l: r.l, tag: r.tag, n: r.n, go: r.go })))
  group('Jobs', Object.keys(JOBS_AT).flatMap(k => jobsThere(k).filter(j => hit(j[0])).map(j => job(j, k))))
  group('Machines', MACHINES.filter(m => hit(m[0]) || hit(m[1])).map(m => ({ i: 'remote', l: m[0], sub: m[1], go: 'hosts/machine?m=' + m[0] })))
  group('Executions', all.filter(e => /^\d+$/.test(q) ? String(e[0]).startsWith(q) : q.length > 2 && (hit(e[1]) || hit(e[6]))).map(e => ({ i: 'history', l: `${e[0]} ${e[1]}`, sub: `${e[8]} ${e[3].slice(0, 5)}`, tag: stIcon(execSt(e[0])), go: { 1234: 'runs/execution', 1238: 'runs/unknown', 1240: 'runs/waiting', 1250: 'runs/waiting?kind=patch', 1257: 'runs/waiting?kind=track', 1260: 'hosts/rollout-live', 1261: 'runs/live?no=1261' }[e[0]] || 'runs/executions?q=' + e[0] })))
  group('Connections', Object.entries(CONNECTIONS).filter(([k, c]) => hit(k) || hit(c.prod)).map(([k, c]) => ({ i: c.icon, l: k, sub: c.prod, go: 'servers/environment?c=' + k })))
  return rows
}
const sideServers = (sel = '') => () => {
  // The marked row is the one of the server and environment that the page shows. What has no row of its own there marks the environment.
  sideKeys(); const f = frameOf(), has = { test: ['jobs', 'events', 'calendars', 'executions', 'releases', 'connections', 'built-files'], dev: ['jobs', 'calendars', 'executions', 'connections'] }[f.env], inEnv = ['environment', 'jobs', 'events', 'timeline', 'calendars', 'executions', 'queue', 'alerts', 'releases', 'connections', 'secrets', 'machines', 'built-files', 'saved', 'limits'].includes(sel), onServer = ['server', 'rune-prod', 'workers', 'capacity', 'access', 'trust', 'audit', 'logs', 'backup'].includes(sel)
  const at = f.env === 'us' && (inEnv || onServer) ? 'rune-prod-us' : has && inEnv ? f.env + (has.includes(sel) ? '/' + sel : '') : has && onServer ? 'rune-dev' : sel, found = SIDE.sq.trim() ? serverFind(SIDE.sq) : null
  return `<div class="side-h"><span>Rune Servers</span>${ib('plug', 'Connect to a server', { go: 'servers/connect' })}${ib('refresh', 'Refresh', { toast: 'Up to date' })}${ib('ellipsis', 'More', { menu: '$servers' })}</div><div class="side-s">${sideBox('sq', 'Find a job, execution or machine')}</div><div class="fill scroll" data-keep="side">${found ? found.length ? sideTree(found, SIDE.sq) : `<div class="pad sm dim">Nothing on the servers that answer is called "${esc(SIDE.sq)}".</div>` : sideTree(serverTree(at))}</div><div class="side-f"><span>Updated ${esc(f.updated)}</span><span>${f.answering} of ${f.servers} answering</span></div>`
}

/* ---- side bars of SQL Workbench and SSIS Studio ---- */
/** The databases in Object Explorer: server, database, Tables or Views, name, [column, type]. */
const colList = text => text.split(', ').map(x => [x.slice(0, x.indexOf(' ')), x.slice(x.indexOf(' ') + 1)])
const DATABASES = {
  SALES01: { Sales: { Tables: { 'dbo.Customers': [['CustomerId', 'int'], ['Name', 'nvarchar(200)'], ['Email', 'nvarchar(320)'], ['CountryCode', 'char(2)'], ['ChangedAt', 'datetime2(3)']], 'dbo.OrderLines': colList('OrderLineId bigint, OrderId bigint, LineNumber int, Sku nvarchar(20), Quantity int, UnitPrice decimal(19,4), DiscountCodes nvarchar(100), TaxRate decimal(5,2), CreatedAt datetime2(3), ChangedAt datetime2(3), IsGift bit, Version rowversion'), 'dbo.Orders': colList('OrderId bigint, CustomerId int, CountryCode char(2), OrderDate date, ShipName nvarchar(200), ShipAddress nvarchar(200), PostalCode nvarchar(10), City nvarchar(100), Phone varchar(30), Email nvarchar(320), Channel varchar(10), Currency char(3), Status nvarchar(20), Carrier varchar(10), PromisedDate date, CreatedAt datetime2(3), ChangedAt datetime2(3), Version rowversion'), 'dbo.Products': [['Sku', 'nvarchar(20)'], ['Name', 'nvarchar(200)'], ['ListPrice', 'decimal(19,4)'], ['CategoryId', 'int']], 'dbo.ReturnRequest': colList('ReturnId int, OrderLineId bigint, CustomerId int, Reason nvarchar(100), RequestedAt datetime2(0), Status char(1)'), 'dbo.StockLevel': colList('StockId int, Warehouse char(3), Sku nvarchar(20), OnHand int, Reserved int, Bin varchar(10), CountedAt datetime2(3), ChangedAt datetime2(3)'), 'dbo.StockMovement': [['MovementId', 'bigint'], ['Warehouse', 'char(3)'], ['Sku', 'nvarchar(20)'], ['Quantity', 'int'], ['MovedAt', 'datetime2(3)']] }, Views: { 'dbo.SalesLines': 'SALESLINES', 'dbo.vCustomerOrders': [['CustomerId', 'int'], ['Orders', 'int'], ['LastOrder', 'date']], 'dbo.vOpenOrders': [['OrderId', 'bigint'], ['OrderDate', 'date'], ['Lines', 'int']] } } },
  DWH01: { Warehouse: { Tables: { 'dbo.CardPayment': [['PaymentId', 'bigint'], ['Reference', 'varchar(35)'], ['Amount', 'decimal(19,2)'], ['Status', 'varchar(20)'], ['SettledAt', 'datetime2(3)']], 'dbo.Customer': colList('CustomerId int, Name nvarchar(200), Email nvarchar(320), Phone varchar(30), Address nvarchar(200), PostalCode nvarchar(10), City nvarchar(100), CountryCode char(2), Language char(2), Currency char(3), Status char(1), Tier varchar(10), Points int, CreditLimit decimal(19,4), IsCompany bit, CompanyNo varchar(20), ContactName nvarchar(200), Channel varchar(10), BirthDate date, CreatedAt datetime2(3), ChangedAt datetime2(3), RowHash binary(32)'), 'dbo.CustomerCheck': colList('CustomerId int, Email nvarchar(320), Finding nvarchar(100), CheckedAt datetime2(3), CheckedBy nvarchar(100)'), 'dbo.Invoice': 'INVOICE', 'dbo.Order': colList('OrderId bigint, CustomerId int, CountryCode char(2), OrderDate date, Channel varchar(10), Currency char(3), Lines int, NetAmount decimal(19,2), Closed bit'), 'dbo.OrderLine': 'ORDERLINE', 'dbo.Product': colList('ProductId int, Sku nvarchar(20), Name nvarchar(200), Brand nvarchar(50), Color nvarchar(30), Size nvarchar(10), TaxClass varchar(10), Category nvarchar(50), Season varchar(10), Supplier nvarchar(100), SupplierSku nvarchar(30), CountryCode char(2), UnitPrice decimal(19,4), ListPrice decimal(19,4), CostPrice decimal(19,4), Currency char(3), TaxRate decimal(5,2), Weight decimal(9,3), Length int, Width int, Height int, Barcode varchar(20), Status char(1), IsActive bit, HasImages bit, ValidFrom date, ValidTo date, CreatedAt datetime2(3), ChangedAt datetime2(3), CreatedBy nvarchar(100), RowHash binary(32)'), 'dbo.Refund': colList('RefundId bigint, ReturnId int, CardToken varchar(64), Amount decimal(19,2), Status varchar(20), PaidOn date'), 'dbo.ReturnRequest': colList('ReturnId int, OrderLineId bigint, CustomerId int, Reason nvarchar(100), RequestedAt datetime2(0), Status char(1)'), 'dbo.Sales': colList('SalesMonth date, OrderLineId bigint, OrderId bigint, CustomerId int, CountryCode char(2), OrderDate date, Sku nvarchar(20), TaxClass varchar(10), Quantity int, UnitPrice decimal(19,4), NetAmount decimal(19,2), TaxRate decimal(5,2), TaxAmount decimal(19,2), Region nvarchar(40), Channel varchar(10), Currency char(3), CreatedAt datetime2(3), RowHash binary(32)'), 'dbo.StockLevel': colList('StockId int, Warehouse char(3), Sku nvarchar(20), OnHand int, Reserved int, Bin varchar(10), CountedAt datetime2(3), ChangedAt datetime2(3)'), 'dbo.ParcelEvent': [['ParcelNo', 'varchar(20)'], ['Status', 'varchar(20)'], ['HappenedAt', 'datetime2(3)'], ['Carrier', 'varchar(10)']], 'dbo.StockPosition': [['Warehouse', 'char(3)'], ['Sku', 'nvarchar(20)'], ['OnHand', 'int']], 'dbo.TaxRate': [['CountryCode', 'char(2)'], ['TaxClass', 'varchar(10)'], ['Rate', 'decimal(5,2)'], ['ValidFrom', 'date'], ['ValidTo', 'date'], ['LawText', 'nvarchar(200)']], 'etl.LoadedTo': [['Name', 'varchar(50)'], ['Region', 'char(2)'], ['Version', 'binary(8)']], 'etl.OrderLineRejects': colList('OrderLineId bigint, OrderId bigint, CustomerId int, CountryCode char(2), OrderDate date, ShipAddress nvarchar(200), PostalCode nvarchar(10), Quantity int, UnitPrice decimal(19,4), DiscountCodes nvarchar(100), TaxRate decimal(5,2), ErrorStep nvarchar(100), ErrorColumn nvarchar(128), ErrorReason nvarchar(400), ErrorValue nvarchar(4000)'), 'stg.Invoice': 'INVOICE', 'stg.Sales': [['SalesMonth', 'date'], ['OrderLineId', 'bigint'], ['NetAmount', 'decimal(19,2)']], 'stg.Stock': [['Warehouse', 'char(3)'], ['Sku', 'nvarchar(20)'], ['OnHand', 'int']], 'stg.StockDeps': [['Sku', 'nvarchar(20)'], ['PartOf', 'nvarchar(20)'], ['Quantity', 'int']] }, Views: { 'dbo.vSalesByMonth': [['SalesMonth', 'date'], ['NetAmount', 'decimal(38,2)']], 'etl.vLastLoads': [['Name', 'varchar(50)'], ['Region', 'char(2)'], ['LoadedAt', 'datetime2(3)']] } } },
  BANKSQL01: { Settlement: { Tables: { 'dbo.SettlementBatch': [['BatchNo', 'varchar(20)'], ['Payments', 'int'], ['Amount', 'decimal(19,2)'], ['PostedAt', 'datetime2(3)']] }, Views: {} } }
}
/** People who buy, by their customer number, so one customer has one name everywhere. */
const BUYERS = ['Ingrid Solberg', 'Lars Haugen', 'Maja Lindqvist', 'Erik Dahl', 'Sofie Madsen', 'Henrik Berg', 'Nora Strand', 'Oskar Nyström', 'Emma Holm', 'Jakob Vik', 'Astrid Moen', 'Viktor Sand', 'Clara Juhl', 'Magnus Lie', 'Freja Krogh', 'Tobias Eide']
const CITY_OF = { '5003': 'Bergen', '0184': 'Oslo', '0364': 'Oslo', '0159': 'Oslo', '4008': 'Stavanger', '4614': 'Kristiansand', '9008': 'Tromsø', '2317': 'Hamar' }
/** What a table of orders, customers or returns holds beside the columns of an order line. cols says which table it is, r is the order line that the row belongs to. undefined for any other column. */
function buyerCell(cols, n, k, r) {
  const has = c => cols.some(x => x[0] === c); if (!has('CustomerId') || !(has('OrderDate') || has('Name') || has('Email'))) return undefined
  const no = Number(r?.CustomerId || 24091 + k * 1187), name = BUYERS[no % 97 % BUYERS.length], day = r?.OrderDate || `2026-1${k % 2}-${10 + k % 18}`, sent = no % 3 === 0
  return { CustomerId: String(no), ShipName: name, Name: name, Email: name.toLowerCase().replace(/ö/g, 'o').replace(/[^a-z]+/g, '.') + '@mail.example', Phone: `+47 ${400 + no % 590} ${10 + no * 3 % 89} ${100 + no * 13 % 899}`, City: CITY_OF[r?.PostalCode] || 'Oslo', Channel: no % 4 ? 'web' : 'store', Currency: 'NOK', Language: 'no', Tier: ['Basic', 'Silver', 'Gold'][no % 3], Status: !has('OrderDate') ? 'A' : sent ? 'Sent' : 'New', Carrier: CARRIERS[no % 2 ? 'nordpost' : 'fjord'].code, PromisedDate: day.replace(/\d\d$/, d => String(Math.min(31, Number(d) + 3)).padStart(2, '0')), ...(has('OrderDate') ? { CreatedAt: `${day} ${String(8 + no % 12).padStart(2, '0')}:${10 + no % 49}:${10 + k % 49}.${100 + no % 899}`, ChangedAt: `${day} ${20 + no % 4}:${10 + no % 49}:${10 + k % 49}.${100 + no % 899}` } : {}), ...(r ? {} : { Address: ['Storgata 14', 'Kirkeveien 8B', 'Elvegata 12', 'Torggata 9'][no % 4], PostalCode: ['0184', '0364', '4614', '2317'][no % 4], CountryCode: 'NO' }) }[n]
}
/** Names of tables that several screens say: the one another session holds on SALES01, what Stage combo writes to, where the lines of carriers go, and what one row per settled batch means. */
const SQL_VERSIONS = { SALES01: ['17.0', '2025'] }, sqlVersion = server => SQL_VERSIONS[String(server).split('-')[0]] || ['16.0', '2022']
const STORY_TABLES = { locked: 'dbo.StockMovement', stock: 'dbo.StockPosition', parcels: 'dbo.ParcelEvent', settled: 'dbo.SettlementBatch' }
const columnsOf = list => list === 'ORDERLINE' ? ORDERLINE_COLUMNS : list === 'INVOICE' ? INVOICE_COLUMNS : list === 'SALESLINES' ? SALESLINES_COLUMNS : list
const sidePath = sel => { for (const [srv, dbs] of Object.entries(DATABASES)) for (const [db, kinds] of Object.entries(dbs)) { if (sel === db) return `${srv}/${db}`; for (const [kind, list] of Object.entries(kinds)) if (sel in list) return `${srv}/${db}/${kind}/${sel}` } return '' }
const sideDb = sel => { const at = sidePath(sel); if (SIDE.dlast !== sel) { SIDE.dlast = sel; SIDE.dsel = null; if (at) upOf(at).forEach(x => SIDE.dshut.delete(x)) } return new Set([...SIDE.db, ...at ? upOf(at) : []].filter(x => !SIDE.dshut.has(x))) }
const sideSql = (sel = '') => () => {
  sideKeys(); const open = sideDb(sel), q = SIDE.dq.trim().toLowerCase(), at = SIDE.dsel ?? sidePath(sel), rows = [], hit = name => !q || name.toLowerCase().includes(q)
  const node = (d, key, l, i, o = {}) => { const is = q ? true : open.has(key); rows.push({ d, i: i === 'folder' && is ? 'folder-opened' : i, l, open: is, fold: '$sb:db:' + key, do: '$sb:db:' + key, sel: at === key, ...o }); return is }
  for (const [srv, dbs] of Object.entries(DATABASES)) {
    const any = Object.values(dbs).some(k => Object.values(k).some(list => Object.keys(list).some(hit))); if (!any || !node(0, srv, srv, 'server', { hd: true, tag: '<span class="dot"></span>' })) continue
    for (const [db, kinds] of Object.entries(dbs)) { if (!node(1, `${srv}/${db}`, db, 'database')) continue; for (const [kind, list] of Object.entries(kinds)) { const names = Object.keys(list).filter(hit), key = `${srv}/${db}/${kind}`; if (!names.length || !node(2, key, kind, 'folder', { n: names.length })) continue; for (const name of names) { const k = `${key}/${name}`, is = open.has(k); rows.push({ d: 3, i: kind === 'Views' ? 'eye' : 'table', l: name, open: is, fold: '$sb:db:' + k, do: '$sb:pick:' + k, sel: at === k, path: k, ctx: '$table:' + k }); if (is) for (const [c, t] of columnsOf(list[name])) rows.push({ d: 4, i: 'symbol-field', l: c, sub: t, do: `$sb:pick:${k}/${c}`, sel: at === `${k}/${c}` }) } } }
  }
  if ((!q || 'ssisdb'.includes(q)) && node(0, 'SSIS01', 'SSIS01', 'server', { hd: true, tag: '<span class="dot"></span>' }) && node(1, 'SSIS01/catalogs', 'Integration Services Catalogs', 'folder')) rows.push({ d: 2, i: 'database', l: 'SSISDB', do: '$sb:pick:SSIS01/catalogs/SSISDB', sel: at === 'SSIS01/catalogs/SSISDB' })
  return `<div class="side-h"><span>Object Explorer</span>${ib('plug', 'Connect to a server', { toast: 'The connection window opens' })}${ib('refresh', 'Refresh', { toast: 'Object Explorer is read again' })}${ib('ellipsis', 'More', { menu: '$objects' })}</div><div class="side-s">${sideBox('dq', 'Search objects')}</div><div class="fill scroll" data-keep="side">${rows.length ? sideTree(rows, q) : `<div class="pad sm dim">No table or view has "${esc(SIDE.dq)}" in its name.</div>`}</div><div class="side-f"><span>${q ? 'Found' : 'Databases'}</span><span>${Object.keys(DATABASES).length + 1} connected servers</span></div>`
}
/** The packages that were made here with File > New. */
const newPacks = () => Object.keys(SAVED.get('new packs') || {})
const sideSsis = (sel = '') => () => {
  sideKeys(); const q = SIDE.pq.trim().toLowerCase(), hit = x => !q || x.toLowerCase().includes(q), rows = [], leaf = (l, i, go) => ({ d: 2, i, l, sel: sel === l, ...go ? { go } : { toast: `${l} opens in its editor` }, ...i === 'ssis-package' ? { path: l, ctx: '$package:' + l } : {} })
  const part = (key, d, l, i, list) => { const shown = list.filter(x => hit(x.l)), is = q ? shown.length > 0 : SIDE.parts.has(key); if (q && !shown.length) return; rows.push({ d, i: i === 'folder' && is ? 'folder-opened' : i, l, open: is, do: '$sb:part:' + key, fold: '$sb:part:' + key, n: is ? undefined : shown.length }); if (is) rows.push(...shown) }
  rows.push({ d: 0, i: 'ssis-solution', l: 'LegacyETL', hd: true, open: SIDE.parts.has('LegacyETL'), do: '$sb:part:LegacyETL', fold: '$sb:part:LegacyETL' })
  if (SIDE.parts.has('LegacyETL') || q) {
    part('conns', 1, 'Connection Managers', 'plug', ['SALES01.Sales', 'DWH01.Warehouse', 'Budget files'].map(l => leaf(l, l === 'Budget files' ? 'folder' : 'database', 'insight/ssis-studio?p=conn:' + l))); if (hit('Project.params')) rows.push({ d: 1, i: 'ssis-parameters', l: 'Project.params', sel: sel === 'Project.params', go: 'insight/ssis-studio?p=params' })
    part('packages', 1, 'SSIS Packages', 'folder', [leaf('LoadCustomers.dtsx', 'ssis-package', 'insight/ssis-studio?p=LoadCustomers'), leaf('LoadProducts.dtsx', 'ssis-package', 'insight/ssis-studio?p=LoadProducts'), leaf('MonthEnd.dtsx', 'ssis-package', 'insight/ssis-studio'), ...newPacks().map(n => leaf(n + '.dtsx', 'ssis-package', 'insight/ssis-studio?p=' + n))]); part('templates', 1, 'Templates', 'symbol-snippet', ['Load one table', 'Load by key', 'Files in a folder', 'Empty package with logging'].map(l => leaf(l, 'symbol-snippet', 'insight/ssis-studio?p=tpl:' + l)))
  }
  return `<div class="side-h"><span>Legacy ETL</span>${ib('refresh', 'Refresh', { toast: 'The solution is read again' })}${ib('ellipsis', 'More', { menu: '$ssis' })}</div><div class="side-s">${sideBox('pq', 'Find a package')}</div><div class="fill scroll" data-keep="side">${rows.length > 1 || !q ? sideTree(rows, q) : `<div class="pad sm dim">Nothing here has "${esc(SIDE.pq)}" in its name.</div>`}</div><div class="side-f"><span>SSIS 2022</span><span>${3 + newPacks().length} packages</span></div>`
}
document.addEventListener('input', event => { const key = event.target.dataset?.sidekey; if (!key) return; const at = event.target.selectionStart; SIDE[key] = event.target.value; render(); const box = document.querySelector(`[data-sidekey="${key}"]`); if (box) { box.focus(); box.setSelectionRange(at, at) } })
document.addEventListener('keydown', event => { const key = event.target.dataset?.sidekey; if (key && event.key === 'Escape' && SIDE[key]) { event.stopPropagation(); SIDE[key] = ''; render(); document.querySelector(`[data-sidekey="${key}"]`)?.focus() } }, true)

/* ---- menus of the frame and the side bars ---- */
/** What "New" can make, for the menu File and for the button above the files: [icon, name, options]. */
const newAs = kind => `shell/new-project?dlg=&file=1&kind=${kind}`
const NEW_DOCS = [['type-hierarchy', 'Graph', { go: newAs('graph'), key: 'Ctrl+N' }], ['layers', 'Blueprint', { go: newAs('blueprint') }], ['symbol-function', 'Function', { go: newAs('function') }], ['step-tsql', 'Script (C#)', { go: 'code/script-editor?dlg=new&dock=tests' }], ['database', 'SQL file', { go: newAs('sql') }], ['symbol-structure', 'Types', { go: newAs('types') }], ['beaker', 'Test', { go: 'code/tests?dlg=make&open=repeated' }], ['server', 'List of targets', { go: newAs('targets') }], ['file-code', 'Template', { go: newAs('template') }]]
/** Files that shell/uses and shell/tabs know: path, key of shell/uses, key of shell/tabs. */
const FILE_KEYS = { 'finance/orders/load-orders.graph': ['graph', 'lo'], 'finance/shared/clean-address.blueprint': ['clean', 'ca'], 'finance/orders/price-line.function': ['price', 'pl'], 'finance/shared/format-phone.blueprint': ['lonely'], 'finance/orders/changed-orders.sql': ['', 'co'], 'finance/rune.project': ['', 'rp'], 'finance/settlement/settle-cards.graph': ['', 'sc'], 'finance/orders/tests/late-orders.fixture': ['', 'lf'], 'finance/shared/TaxRules.cs': ['', 'tr'], 'finance/full-load/full-load-sales.graph': ['', 'fl'] }
const MENUS = {
  $new: () => menu([...NEW_DOCS, '-', ['new-folder', 'Folder', { go: 'shell/new-project?dlg=&file=1&kind=folder' }], ['project', 'Project...', { go: 'shell/new-project' }]]),
  $engine: () => menu([['new-file', 'New graph, Blueprint, Function...', { go: 'shell/new-project?dlg=&file=1', key: 'Ctrl+N' }], ['project', 'New project...', { go: 'shell/new-project' }], '-', ['checklist', 'Find to-dos', { go: 'shell/explorer?todo=1' }], ['references', 'Find what uses this', { go: 'shell/uses', key: 'Shift+F12' }], ['check', 'Check the whole workspace', { toast: checkSays(), key: 'Ctrl+Shift+B' }], ['refresh', 'Read the folder again', { toast: 'The folder is read again' }], '-', ['ssis-deploy', `Deploy ${frameOf().project}...`, deployHere()]]),
  $repos: () => menu([['repo', 'acme-data', { go: 'shell/explorer', on: true, r: frameOf().branch || 'main' }], ['repo', 'acme-web', { toast: 'acme-web opens with its own tabs' }], ['repo', 'bi-reports', { toast: 'bi-reports opens with its own tabs' }], '-', ['worktree', 'Fix for finance 40', { go: 'shell/fix-release?done=1', r: 'fix/finance-40' }], '-', ['folder-opened', 'Open...', { go: 'shell/open-repository?from=folder' }], ['repo-clone', 'Clone...', { go: 'shell/open-repository?from=git' }]]),
  $file: (s, at = '') => {
    const f = fileNamed(at) || REPO_FILES[1], graph = f.kind === 'graph', [use, tab] = FILE_KEYS[f.was || f.path] || [], main = (f.was || f.path) === 'finance/orders/load-orders.graph', plain = f.name.replace('.graph', ''), path = encodeURIComponent(f.path), clean = frameOf().changed === 0, test = f.kind === 'fixture' ? f.go.startsWith('code/tests') && f : [...PANELS.testsOf(f.path), .../\.cs$/.test(f.path) ? (USERS[f.was || f.path] || PANELS.scriptUsers(f.path)).flatMap(u => PANELS.testsOf(pathNow(u[0]))) : []].find(x => x.go.startsWith('code/tests'))
    return menu([['go-to-file', 'Open', { do: '$open:' + f.path, key: 'Enter' }], ['split-horizontal', 'Open beside', { go: 'shell/tabs?split=' + (tab || path), key: 'Ctrl+Enter' }], '-', ...graph ? [['play', 'Run on this computer', main ? { go: 'graph/before-run', key: 'F5' } : { toast: `${plain} starts on this computer. ${lastLocalText(plain)}`, key: 'F5' }], ['server', 'Run on rune-dev, Development...', main ? { go: 'graph/before-run?where=dev' } : { toast: `${plain} starts on rune-dev, Development` }]] : [], ...(run => run ? [[stateOf(run[0])[2], `Open execution ${run[1]}`, { go: run[2] }]] : [])(graphRun(f)), ['beaker', 'Test', test ? { go: test.go, r: test === f ? '' : test.name } : { off: true, r: 'no test runs it' }], '-', ['references', 'Find what uses this', { ...PANELS.usersGo(f), key: 'Shift+F12' }], ...use ? [['type-hierarchy-sub', 'What does this reach', { go: `shell/uses?of=${use}&tab=reaches&sel=` }]] : [], ['diff', 'Compare with the last commit', f.git && !clean ? { go: main ? 'shell/git' : `shell/git?f=${encodeURIComponent(f.name)}` } : { off: true, r: 'not changed' }], ['history', 'History of this file', { go: main ? 'shell/git?hist=1' : 'shell/git?hist=1&f=' + path }], '-', ['edit', 'Rename', { go: `shell/move-rename?rename=1&what=${path}`, key: 'F2' }], ['move', 'Move...', { go: `shell/move-rename?ask=move&what=${path}`, key: 'Ctrl+X' }], ['copy', 'Copy path', { toast: `${f.path} is copied|ok` }], ['trash', 'Delete', { go: `shell/move-rename?ask=delete&what=${path}`, key: 'Delete' }]])
  },
  $folder: (s, at = '') => menu([['new-file', 'New file...', { go: `shell/new-project?dlg=&file=1&dir=${at}`, key: 'Ctrl+N' }], ['new-folder', 'New folder...', { go: `shell/new-project?dlg=&file=1&kind=folder&dir=${at}` }], '-', ['play', 'Run all tests in here', REPO_FILES.some(f => f.kind === 'fixture' && f.path.startsWith(at + '/')) ? { do: '$tests:' + at } : { off: true, r: 'none here' }], ['search', 'Find in this folder...', { go: 'shell/search?find=1', key: 'Ctrl+Shift+F' }], ['edit', 'Rename', { go: 'shell/move-rename?rename=1&what=' + encodeURIComponent(at), key: 'F2' }]]),
  $project: (s, at = '') => { const p = at.split('/')[0] || 'finance', lib = !!REPO_LIBRARIES[p]; return menu([...lib ? [['package', 'Libraries', { go: 'shell/libraries' }]] : [['ssis-deploy', `Deploy ${p}...`, { go: deployGo(p) }], ...p === 'finance' ? [['tools', 'Fix finance 40...', { go: 'shell/fix-release' }]] : [], ['settings-gear', 'Connections and values', { go: 'shell/project-settings' }], ['package', 'Libraries', { go: 'shell/libraries' }]], '-', ['check', 'Check this project', { toast: `${p}: 0 errors, ${p === 'finance' ? 2 : 0} warnings in ${graphsOf(p)} graphs` }]]) },
  $servers: () => menu([['plug', 'Connect to a server...', { go: 'servers/connect' }], ['cloud-download', 'Install a server...', { go: 'servers/guides?g=first' }], '-', ['agent-job', 'Jobs of all servers', { go: 'servers/tree?env=all' }], ['collapse-all', 'Collapse all', { do: '$sb:servers' }]]),
  $server: (s, at) => { const name = at || 'rune-prod', away = name in (frameOf().lost || {}); return menu([['server', `Open ${name}`, { go: away ? 'servers/connect?state=lost' : name === 'rune-dev' ? 'servers/server?srv=dev' : 'servers/server?srv=' }], ['refresh', away ? 'Try again' : 'Refresh', { toast: away ? `${name} did not answer: the connection timed out after 5 s|warn` : 'Up to date' }], '-', ['copy', 'Copy a link', { toast: `Copied: varia://${name}|ok` }], ['law', 'Audit', { go: 'servers/audit', off: away }], ['debug-disconnect', 'Disconnect', { toast: `${name} is taken off the list of this computer. Its jobs go on` }]]) },
  $search: (s, name) => { const q = (SAVED.get('searches') || []).find(x => x[0] === name)?.[1], to = `runs/executions?${q}`; return menu([['search', 'Open', { go: to }], ['edit', 'Rename...', { go: `${to}&pop=search&was=${encodeURIComponent(name)}&sname=${encodeURIComponent(name)}` }], '-', ['trash', 'Remove', { do: '$nosearch:' + name }]]) },
  $table: (s, at = '') => { const name = at.split('/').pop(); return menu([['table', 'Select top 1000 rows', { go: 'runs/sql?q=top&t=' + at }], ['type-hierarchy', 'Use as a source in Rune...', { go: 'insight/use-as-source?panel=1&t=' + at }], '-', ['copy', 'Copy name', { toast: `${name} is copied|ok` }], ['list-tree', 'Show its columns', { do: '$sb:db:' + at }]]) },
  $objects: () => menu([['collapse-all', 'Collapse all', { do: '$sb:db:SALES01' }], ['refresh', 'Refresh', { toast: 'Object Explorer is read again' }], '-', ['ssis-package', 'Show SSIS Catalogs', { do: '$sb:catalogs' }]]),
  $package: (s, l = '') => { const n = l.replace('.dtsx', ''), to = n === 'MonthEnd' ? 'insight/ssis-studio?' : `insight/ssis-studio?p=${n}&`; return menu([['ssis-package', 'Open', { go: to.slice(0, -1) }], ['play', 'Run package', { go: to + 'start0=1', key: 'F5' }], '-', ['checklist', 'Can it become a graph?', newPacks().includes(n) ? { off: 'It is new and empty' } : { go: n === 'LoadCustomers' ? 'insight/ssis-assessment' : 'insight/ssis-assessment?pk=' + n }], ['type-hierarchy', 'Use as step in a graph...', { go: to + 'dlg=use' }], '-', ['ssis-deploy', 'Deploy to SSIS01...', { go: to + 'dlg=deploy' }]]) },
  $ssis: () => menu([['checklist', 'Can these packages become graphs?', { go: 'insight/ssis-assessment?all=1' }], ['type-hierarchy', 'Use MonthEnd.dtsx as a step...', { go: 'insight/ssis-studio?dlg=use' }], '-', ['refresh', 'Refresh', { toast: 'The solution is read again' }]]),
  $mode: arg => { const f = fieldNow(arg), m = f?.mode || 'fixed', name = String(arg || '').split('.').pop(), makes = SCENES.get(current)?.on?.mkparam; return menu([{ h: 'This setting is' }, ['fixed', 'Fixed', { do: `$mode:fixed`, on: m === 'fixed', r: 'you type or pick it' }], ['symbol-variable', 'Variable', { do: `$mode:var`, on: m === 'var', r: 'a name, type @' }], ['step-tsql', 'C#', { do: `$mode:cs`, on: m === 'cs', r: 'an expression, type =' }], '-', ['symbol-parameter', 'Make a parameter from this', paramWhy(arg) ? { off: paramWhy(arg) } : makes ? { set: 'pop=param:' + arg } : { do: '$param:' + arg }], ['discard', 'Back to the default', { do: '$mode:reset', off: !FIELDS.has(arg) }]]) },
  $pick: () => suggest(VARS.map(([n, t, now]) => ['symbol-variable', n, `${t} = ${now}`]), 0, 'Variables, parameters and results of earlier steps. Type to filter.')
}
