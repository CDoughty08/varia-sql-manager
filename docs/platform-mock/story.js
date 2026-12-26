/** Execution 57 on this computer, today 08:36, with values Test: what each region read, loaded and set aside. */
const LOCAL_57 = { no: 57, start: '08:36', took: '3.8 s', regions: { NO: { read: 2044, loaded: 2043, aside: 1 }, SE: { read: 1310, loaded: 1308, aside: 2 }, DK: { read: 911, loaded: 911, aside: 0 } }, read: 4265, loaded: 4262, aside: 3 }
/** 84210 gives '84,210'. */
const num3 = n => n === null || n === undefined ? '' : Number(n).toLocaleString('en-US')
/**
 * loadOrders({mode:'design|local|live|failed|done', here (live on this computer, with its own numbers), region, extra:{stepId:{...item fields}}, rowsGo}) gives {items, wires} for canvas().
 * design: as in the editor. local: execution 57 on this computer. failed: execution 1234. live: its retry 1263 while it runs. done: 1263 when it ended.
 * region: whose turn is shown, SE when nothing is said (NO for local, DK for done). In 1234, whose release has a fixed batch size, NO is a turn that went well and DK one that never started.
 * Step ids: region (For each), last, now, extract (Data Flow), changed, keep (Stage), part (For each), priceAndLoad (Data Flow), clean, price, load, rejects, save, notify.
 */
const STEP_FILES = { changed: 'finance/orders/changed-orders.sql', save: 'finance/orders/save-loaded-to.sql', clean: 'finance/shared/clean-address.blueprint', price: 'finance/orders/price-line.function' }
/** What a step of load-orders says after its file was moved, renamed or deleted here. */
const fileOfStep = id => { const path = STEP_FILES[id]; if (!path || !WORK.ops.length) return {}; const now = pathNow(path); return goneFiles.includes(now) ? { st: 'bad', sub: undefined, lines: [{ er: now.split('/').pop() + ' is not there' }] } : /sql$/.test(now) ? { sub: now.split('/').pop() } : {} }
function loadOrders(o = {}) {
  const mode = o.mode || 'design', extra = o.extra || {}, x = (id, item) => ({ id, ...item, ...mode === 'design' ? fileOfStep(id) : {}, ...extra[id] }), region = o.region || { local: 'NO', done: 'DK' }[mode] || 'SE'
  const at = (design, local, live, failed, done) => ({ design, local, live, failed, done })[mode], ran = mode !== 'design', well = mode === 'failed' && region === 'NO', never = mode === 'failed' && region === 'DK' || mode === 'live' && region === 'DK'
  const st = (live, failed) => !ran ? undefined : never ? 'none' : well ? 'ok' : at(undefined, 'ok', live, failed, 'ok'), all = (live, failed) => at(undefined, 'ok', live, failed, 'ok')
  const from = mode === 'done' ? STORY[1263].regions[region] : mode === 'local' ? LOCAL_57.regions[region] : STORY[1234].regions[region], whole = mode === 'local' || mode === 'done' || well, went = ran && !never
  const rows = !went ? ['', '', '', ''] : whole && from ? [from.read, from.loaded, from.loaded, from.aside] : mode === 'live' ? o.here ? [LOCAL_57.regions[region]?.read, 492, 492, 0] : [124118, 9216, 9216, 0] : [124118, 14604, 14604, 0], n = k => went ? num3(rows[k]) : ran ? '' : ['11 columns', 'good', '', 'rejected'][k]
  /** Where a count on a wire leads: to the rows of that wire, or to the wire on the canvas. */
  const rowsAt = (a, b) => !o.rowsGo ? undefined : /wire-rows/.test(o.rowsGo) ? `${o.rowsGo}${o.rowsGo.includes('?') ? '&' : '?'}at=${a}` : `${o.rowsGo}?wire=${a}>${b}&sel=`
  return {
    items: [
      x('region', { box: true, x: 24, y: 24, w: 940, h: 548, t: 'For each region', ex: at('in regions', '3 of 3', region, region, '3 of 3'), sub: at('one at a time', '', '2 of 3', '1 of 3 finished, DK not started', ''), i: 'sync', tone: 'orange', st: all('run', 'bad'), items: [
        x('last', { x: 14, y: 46, w: 210, t: 'Where did we stop?', sub: 'Query on warehouse', i: 'database', tone: 'blue', st: st('ok', 'ok') }),
        x('now', { x: 256, y: 46, w: 210, t: 'How far can we go?', sub: 'Query on sales', i: 'database', tone: 'blue', st: st('ok', 'ok') }),
        x('extract', { box: true, x: 14, y: 136, w: 228, h: 214, t: 'Extract', sub: 'Data Flow', i: 'ssis-dataflow', tone: 'teal', st: st('ok', 'ok'), items: [
          x('changed', { x: 14, y: 44, w: 200, t: 'Read changed orders', sub: 'changed-orders.sql', i: 'database', tone: 'teal', st: st('ok', 'ok') }),
          x('keep', { x: 14, y: 146, w: 200, t: 'Keep', sub: 'Stage in 8 parts', i: 'archive', tone: 'teal', st: st('ok', 'ok') })
        ] }),
        x('part', { box: true, x: 270, y: 136, w: 654, h: 290, t: 'For each part', ex: never || !ran ? 'of Keep' : whole ? '8 of 8' : 'part 4', sub: !ran ? 'one at a time' : never ? 'not started' : whole ? '' : mode === 'live' ? '4 of 8' : 'stopped at 4 of 8', i: 'sync', tone: 'orange', st: st('run', 'bad'), items: [
          x('priceAndLoad', { box: true, x: 12, y: 44, w: 630, h: 234, t: 'Price and load', sub: 'Data Flow', i: 'ssis-dataflow', tone: 'teal', st: st('run', 'bad'), items: [
            x('clean', { x: 14, y: 46, w: 166, t: 'Clean address', sub: 'Blueprint', i: 'layers', tone: 'purple', st: st('run', 'ok') }),
            x('price', { x: 232, y: 46, w: 166, t: 'Price line', sub: 'Function', i: 'symbol-function', tone: 'yellow', st: st('run', 'ok') }),
            x('load', { x: 448, y: 46, w: 168, t: 'Merge order lines', lines: ['dbo.OrderLine', ['design', 'local'].includes(mode) ? { ex: `Batch size = ${WORTH[valuesKey()]?.batchSize || '5000'}` } : { ex: 'Batch size = 5000' }], i: 'table', tone: 'teal', st: st('run', 'bad') }),
            x('rejects', { x: 232, y: 150, w: 206, t: 'Bad rows file', lines: [{ ex: '$"rejects/{region}-{part}.csv"' }], i: 'file', tone: 'teal', st: st('run', 'ok') })
          ] })
        ] }),
        x('save', { x: 270, y: 466, w: 210, t: 'Save how far', sub: 'save-loaded-to.sql', i: 'bookmark', tone: 'blue', st: st('none', 'none') })
      ] }),
      x('notify', { x: 294, y: 620, w: 210, t: 'Mail the data team', sub: 'mail', i: 'mail', tone: 'gray', st: all('none', 'block') })
    ],
    wires: [
      { from: 'last', to: 'extract', out: 'b', in: 't', done: went, dim: never }, { from: 'now', to: 'extract', out: 'b', in: 't', done: went, dim: never },
      { from: 'changed', to: 'keep', kind: 'rows', out: 'b', in: 't', done: went, dim: never, t: n(0), go: rowsAt('changed', 'keep') },
      { from: 'keep', to: 'clean', kind: 'rows', done: went, dim: never, live: mode === 'live' && went, out: 'r', in: 'l' },
      { from: 'clean', to: 'price', kind: 'rows', done: went, dim: never, live: mode === 'live' && went, t: n(1), go: rowsAt('clean', 'price') },
      { from: 'price', to: 'load', kind: 'rows', done: went, dim: never, live: mode === 'live' && went, t: n(2), go: rowsAt('price', 'load') },
      { from: 'clean', to: 'rejects', kind: 'rows', out: 'b', in: 'l', done: went, dim: never, live: mode === 'live' && went, t: n(3), go: /wire-rows/.test(o.rowsGo) ? 'rows/bad-rows' : rowsAt('clean', 'rejects') },
      { from: 'part', to: 'save', out: 'b', in: 't', done: whole, dim: mode === 'failed' && !well },
      { from: 'region', to: 'notify', out: 'b', in: 't', done: mode === 'local' || mode === 'done', dim: mode === 'failed' }
    ]
  }
}

/* ---- the other graphs that several areas draw ---- */
/** Which version of the shop a drawing of roll-out-shop is about: 2026.12.3, on a test machine 2026.12.4. */
const HOST_VALUES = { 'web-01': ['web-01.acme.example', '8443'], 'web-02': ['web-02.acme.example', '9443'], 'test-web-01': ['test-web-01.acme.example', '8443'] }
/** file, project, connections, who uses it, and the drawing of each graph. Use graphDrawing(name, options), not draw(). */
const GRAPH_FACTS = {
  'load-orders': { file: 'finance/orders/load-orders.graph', project: 'finance', conns: ['sales', 'warehouse', 'landing', 'mail'], jobs: ['Nightly orders'], draw: o => loadOrders(o) },
  'full-load-sales': { file: 'finance/full-load/full-load-sales.graph', project: 'finance', conns: ['sales', 'warehouse', 'ssis'], jobs: ['Month-end sales'], draw: (o = {}) => { const g = {
    items: [{ id: 'staging', x: 24, y: 24, w: 210, t: 'Create staging', sub: 'Create table, stg.Sales', i: 'table', tone: 'blue' },
      { id: 'month', box: true, x: 24, y: 112, w: 880, h: 288, t: 'Copy sales by month', ex: 'month in months', sub: '8 at once', i: 'sync', tone: 'orange', items: [
        { id: 'replace', box: true, x: 20, y: 48, w: 838, h: 220, t: 'Replace one month', sub: 'One transaction on warehouse', i: 'ssis-container', tone: 'purple', items: [
          { id: 'delete', x: 16, y: 56, w: 196, t: 'Delete the month', sub: 'Run SQL, warehouse', i: 'database', tone: 'blue' },
          { id: 'copy', box: true, x: 252, y: 48, w: 560, h: 150, t: 'Copy the month', sub: 'Data Flow', i: 'ssis-dataflow', tone: 'teal', items: [{ id: 'read', x: 14, y: 56, w: 220, t: 'Read sales', sub: 'sales-of-month.sql', i: 'database', tone: 'teal' }, { id: 'write', x: 306, y: 56, w: 236, t: 'Add to stg.Sales', sub: 'warehouse', i: 'table', tone: 'teal' }] }] }] },
      { id: 'budget', x: 24, y: 456, w: 200, t: 'Load budget', sub: 'SSIS, MonthEnd.dtsx', i: 'ssis-package', tone: 'green' }, { id: 'rates', x: 250, y: 456, w: 200, t: 'Load exchange rates', sub: 'Blueprint, load-rates', i: 'layers', tone: 'purple' }, { id: 'switch', x: 476, y: 456, w: 200, t: 'Switch in month', sub: 'Run SQL, warehouse', i: 'database', tone: 'blue' }, { id: 'check', x: 702, y: 456, w: 200, t: 'Check the totals', sub: 'check-totals.sql', i: 'checklist', tone: 'blue' }],
    wires: [{ from: 'staging', to: 'month', out: 'b', in: 't' }, { from: 'delete', to: 'copy' }, { from: 'read', to: 'write', kind: 'rows', t: '14 columns' }, { from: 'month', to: 'budget', out: 'b', in: 't' }, { from: 'budget', to: 'rates' }, { from: 'rates', to: 'switch' }, { from: 'switch', to: 'check' }] }
    if (!o.all) return g
    const month = g.items[1], replace = month.items[0], copy = replace.items[1]; month.w = 1108; replace.w = 1066; copy.w = 790
    copy.items = [{ id: 'read', x: 14, y: 56, w: 152, t: 'Read sales', sub: 'sales-of-month.sql', i: 'database', tone: 'teal' }, { id: 'clean', x: 192, y: 56, w: 124, t: 'Clean address', sub: 'Blueprint', i: 'layers', tone: 'purple' }, { id: 'tax', x: 342, y: 56, w: 140, t: 'Look up tax rate', sub: 'dbo.TaxRate', i: 'search', tone: 'teal' }, { id: 'price', x: 508, y: 56, w: 104, t: 'Price line', sub: 'Function', i: 'symbol-function', tone: 'yellow' }, { id: 'write', x: 638, y: 56, w: 140, t: 'Add to stg.Sales', sub: 'warehouse', i: 'table', tone: 'teal' }]
    g.wires.splice(g.wires.findIndex(w => w.from === 'read'), 1, ...[['read', 'clean'], ['clean', 'tax'], ['tax', 'price'], ['price', 'write']].map(([from, to]) => ({ from, to, kind: 'rows' }))); return g
  } },
  'import-invoices': { file: 'finance/invoices/import-invoices.graph', project: 'finance', conns: ['landing', 'warehouse', 'mail'], jobs: ['Import invoices'], draw: (o = {}) => { const g = {
    items: [{ id: 'files', x: 24, y: 24, w: 200, t: 'Find invoices', sub: 'List files, landing', i: 'list-unordered', tone: 'green' },
      { id: 'file', box: true, x: 24, y: 108, w: 940, h: 400, t: 'For each file', ex: 'in files', sub: 'one at a time, keep going, up to 5', i: 'sync', tone: 'orange', lanes: [{ y: 210, t: 'Catch: when a file fails', tone: 'red' }, { y: 306, t: 'Finally: always, also after Stop', tone: 'blue' }], items: [
        { id: 'empty', x: 14, y: 50, w: 176, t: 'Empty stg.Invoice', sub: 'Run SQL', i: 'database', tone: 'blue' },
        { id: 'staging', box: true, x: 230, y: 50, w: 262, h: 148, t: 'Load into staging', sub: 'Data Flow', i: 'ssis-dataflow', tone: 'teal', items: [{ id: 'read', x: 10, y: 38, w: 240, t: 'Read the file', sub: '', lines: [{ ex: o.file ? `Path = ${o.file}` : 'Path = file.Path' }], i: 'file', tone: 'teal' }, { id: 'write', x: 10, y: 96, w: 240, t: 'Fill stg.Invoice', sub: 'warehouse', i: 'table', tone: 'teal' }] },
        { id: 'add', x: 532, y: 50, w: 176, t: 'Add the invoices', sub: 'add-invoices.sql', i: 'database', tone: 'blue' }, { id: 'done', x: 748, y: 50, w: 176, t: 'Move to done', sub: 'Move file', i: 'move', tone: 'green' },
        { id: 'failed', x: 230, y: 238, w: 200, t: 'Move to failed', sub: 'Move file', i: 'move', tone: 'green' }, { id: 'log', x: 480, y: 238, w: 200, t: 'Write the reason', sub: 'Write log', lines: [{ ex: 'Text = error.Message' }], i: 'output', tone: 'gray' },
        { id: 'clear', x: 230, y: 340, w: 200, t: 'Empty stg.Invoice', sub: 'undoes Load into staging', i: 'database', tone: 'blue' }] },
      { id: 'mail', x: 24, y: 560, w: 200, t: 'Mail the list', sub: 'Send mail', i: 'mail', tone: 'gray' }],
    wires: [{ from: 'files', to: 'file', out: 'b', in: 't' }, { from: 'empty', to: 'staging' }, { from: 'read', to: 'write', kind: 'rows', out: 'b', in: 't', t: o.rows || '' }, { from: 'staging', to: 'add' }, { from: 'add', to: 'done' }, { from: 'failed', to: 'log' }, { from: 'file', to: 'mail', kind: 'always', t: 'either way', out: 'b', in: 't' }] }
    if (!o.all) return g
    const file = g.items[1], staging = file.items[1], down = 116; file.h += down; staging.h += down; g.items[2].y += down; for (const l of file.lanes) l.y += down; for (const i of file.items) if (i.y > 200) i.y += down
    staging.items[1].y += down; staging.items.splice(1, 0, { id: 'sup', x: 10, y: 96, w: 240, t: 'Look up the supplier', sub: 'dbo.Supplier, by SupplierNo', i: 'search', tone: 'teal' }, { id: 'clean', x: 10, y: 154, w: 240, t: 'Clean supplier address', sub: 'Blueprint, clean-address', i: 'layers', tone: 'purple' })
    g.wires.splice(g.wires.findIndex(w => w.from === 'read'), 1, { from: 'read', to: 'sup', kind: 'rows', out: 'b', in: 't' }, { from: 'sup', to: 'clean', kind: 'rows', out: 'b', in: 't' }, { from: 'clean', to: 'write', kind: 'rows', out: 'b', in: 't', t: o.rows || '' }); return g
  } },
  'settle-cards': { file: 'finance/settlement/settle-cards.graph', project: 'finance', conns: ['warehouse', 'bank', 'slack', 'mail'], jobs: ['Card settlement'], draw: () => ({
    items: [{ id: 'payments', x: 24, y: 30, w: 230, t: 'Read approved payments', sub: 'Query, warehouse', i: 'database', tone: 'blue' }, { id: 'total', x: 310, y: 30, w: 210, t: 'Check the total', sub: 'check-total.sql', i: 'checklist', tone: 'blue' }, { id: 'post', x: 576, y: 30, w: 230, t: 'Post settlement', sub: 'post-settlement.sql, bank', i: 'database', tone: 'blue' }, { id: 'match', x: 24, y: 160, w: 230, t: 'Match payments', sub: 'Graph, match-payments', i: 'type-hierarchy', tone: 'purple' }, { id: 'mail', x: 310, y: 160, w: 210, t: 'Mail finance', sub: 'Send mail', i: 'mail', tone: 'gray' }],
    wires: [{ from: 'payments', to: 'total' }, { from: 'total', to: 'post' }, { from: 'post', to: 'match', out: 'b', in: 't' }, { from: 'match', to: 'mail' }] }) },
  'report-card-fees': { file: 'finance/settlement/report-card-fees.graph', project: 'finance', conns: ['warehouse', 'slack', 'mail'], jobs: [], draw: () => ({
    items: [{ id: 'fees', x: 24, y: 30, w: 210, t: 'Read the card fees', sub: 'Query, warehouse', i: 'database', tone: 'blue' }, { id: 'total', x: 290, y: 30, w: 210, t: 'Set total', sub: '', lines: [{ ex: 'to fees.Total' }], i: 'symbol-variable', tone: 'gray' }, { id: 'log', x: 556, y: 30, w: 230, t: 'Write the total', sub: 'Write log', i: 'output', tone: 'gray' },
      { id: 'tell', box: true, x: 24, y: 148, w: 800, h: 124, t: 'Tell finance', sub: 'Each step commits by itself', i: 'ssis-container', tone: 'gray', items: [{ id: 'slack', x: 16, y: 52, w: 210, t: 'Post to #finance', sub: 'Blueprint, send-slack-message', i: 'layers', tone: 'purple' }, { id: 'mail', x: 292, y: 52, w: 210, t: 'Mail the summary', sub: 'Send mail', i: 'mail', tone: 'gray' }, { id: 'start', x: 568, y: 52, w: 210, t: 'Start "Import invoices"', sub: 'Start job', i: 'agent-job', tone: 'gray' }] }],
    wires: [{ from: 'fees', to: 'total' }, { from: 'total', to: 'log' }, { from: 'log', to: 'tell', out: 'b', in: 't' }, { from: 'slack', to: 'mail' }, { from: 'mail', to: 'start' }] }) },
  'export-partners': { file: 'customers/exports/export-partners.graph', project: 'customers', conns: ['warehouse', 'landing', 'partners', 'mail'], jobs: ['Export partners'], draw: () => ({
    items: [{ id: 'collect', x: 24, y: 30, w: 220, t: 'Collect the changes', sub: 'Data Flow, 6 steps', i: 'ssis-dataflow', tone: 'teal' }, { id: 'prices', x: 300, y: 30, w: 250, t: 'Wait for the price files', sub: '3 files, until 10:00', i: 'watch', tone: 'gray' }, { id: 'late', x: 620, y: 30, w: 220, t: 'Tell Fjord Trading', sub: 'Send mail', i: 'mail', tone: 'gray' },
      { id: 'send', box: true, x: 24, y: 140, w: 820, h: 124, t: 'For each partner', ex: 'in partners', sub: '4 at once, keep going', i: 'sync', tone: 'orange', items: [{ id: 'write', x: 16, y: 52, w: 230, t: 'Write the file', sub: 'Blueprint, partner-file', i: 'layers', tone: 'purple' }, { id: 'put', x: 290, y: 52, w: 230, t: 'Send it', sub: 'Copy file, partners', i: 'files', tone: 'green' }, { id: 'mark', x: 564, y: 52, w: 230, t: 'Mark as sent', sub: 'mark-sent.sql', i: 'database', tone: 'blue' }] }],
    wires: [{ from: 'collect', to: 'prices' }, { from: 'prices', to: 'send', out: 'b', in: 't' }, { from: 'prices', to: 'late', kind: 'fail', t: 'on failure', tone: 'bad' }, { from: 'write', to: 'put' }, { from: 'put', to: 'mark' }] }) },
  'stage-stock': { file: 'logistics/stock/stage-stock.graph', project: 'logistics', conns: ['sales', 'warehouse'], jobs: ['Stage stock'], draw: () => ({
  items: [{ id: 'days', box: true, x: 24, y: 24, w: 860, h: 250, t: 'For', ex: 'back from 0 to daysBack - 1', sub: '7 turns now', i: 'sync', tone: 'orange', items: [
    { id: 'clear', box: true, x: 16, y: 46, w: 500, h: 182, t: 'While', ex: 'cleared == 5000', sub: 'at most 1,000 turns', i: 'sync', tone: 'orange', items: [{ id: 'delete', x: 14, y: 44, w: 220, t: 'Clear old rows', sub: 'DELETE TOP (5000)', i: 'database', tone: 'blue' }, { id: 'setc', x: 264, y: 44, w: 220, t: 'Set cleared', sub: '', lines: [{ ex: 'to delete.RowsAffected' }], i: 'symbol-variable', tone: 'gray' }, { id: 'pause', x: 264, y: 116, w: 220, t: 'Wait 2 seconds', sub: 'Wait', i: 'watch', tone: 'gray' }] },
    { id: 'load', x: 580, y: 60, w: 240, t: 'Read the stock counts', sub: 'Data Flow, 5 steps', i: 'ssis-dataflow', tone: 'teal' }] }],
  wires: [{ from: 'clear', to: 'load' }, { from: 'delete', to: 'setc' }, { from: 'setc', to: 'pause', out: 'b', in: 't' }]
}) },
  'track-parcels': { file: 'logistics/carriers/track-parcels.graph', project: 'logistics', conns: ['nordpost-api', 'partners', 'warehouse'], jobs: ['Track parcels'], draw: () => ({
    items: [{ id: 'test', box: true, x: 24, y: 24, w: 420, h: 88, t: 'If', ex: 'parcel.IsTest', sub: 'Else: nothing', i: 'git-branch', tone: 'yellow', items: [{ id: 'nothing', x: 16, y: 36, w: 230, t: 'End, nothing to do', sub: 'A test parcel', i: 'flag', tone: 'gray' }] },
      { id: 'carrier', box: true, x: 24, y: 160, w: 920, h: 420, t: 'Switch', ex: 'parcel.Carrier', sub: '3 lanes', i: 'git-branch', tone: 'yellow', lanes: [{ y: 32, t: '"NORD"', tone: 'yellow' }, { y: 236, t: '"FJORD"', tone: 'yellow' }, { y: 330, t: 'Otherwise', tone: 'yellow' }], items: [
        { id: 'ask', x: 16, y: 66, w: 200, t: 'Ask Nordpost', sub: 'Call web API', i: 'globe', tone: 'green' }, { id: 'reply', x: 256, y: 66, w: 200, t: 'Wait for the carrier', sub: 'Callback, at most 1 h', i: 'watch', tone: 'gray' },
        { id: 'pages', box: true, x: 496, y: 54, w: 408, h: 158, t: 'While', ex: 'page.More', sub: 'at most 200 turns', i: 'sync', tone: 'orange', items: [{ id: 'page', x: 14, y: 44, w: 176, t: 'Get a page', sub: 'Call web API', i: 'globe', tone: 'green' }, { id: 'save', x: 218, y: 44, w: 176, t: 'Save the events', sub: 'Run SQL', i: 'database', tone: 'blue' }, { id: 'nextp', x: 218, y: 104, w: 176, t: 'Set page', sub: 'Set variable', i: 'symbol-variable', tone: 'gray' }] },
        { id: 'fetch', x: 16, y: 270, w: 200, t: 'File of Fjord Freight', sub: 'Copy file, partners', i: 'files', tone: 'green' }, { id: 'readf', x: 256, y: 270, w: 200, t: 'Save its lines', sub: 'Blueprint', i: 'layers', tone: 'purple' }, { id: 'unknown', x: 16, y: 362, w: 240, t: 'End as failed', sub: '', lines: [{ ex: '$"Unknown carrier {parcel.Carrier}"' }], i: 'flag', tone: 'red' }] }],
    wires: [{ from: 'test', to: 'carrier', out: 'b', in: 't' }, { from: 'ask', to: 'reply' }, { from: 'reply', to: 'pages' }, { from: 'page', to: 'save' }, { from: 'save', to: 'nextp', out: 'b', in: 't' }, { from: 'fetch', to: 'readf' }] }) },
  'sync-loyalty': { file: 'customers/loyalty/sync-loyalty.graph', project: 'customers', conns: ['loyalty-api', 'crm', 'warehouse'], jobs: ['Sync loyalty'], draw: () => ({
    items: [{ id: 'members', x: 24, y: 30, w: 230, t: 'Changed members', sub: 'changed-members.sql, crm', i: 'database', tone: 'blue' }, { id: 'loop', box: true, x: 300, y: 24, w: 420, h: 124, t: 'For each batch', ex: 'in customers.Chunk(100)', sub: 'one at a time', i: 'sync', tone: 'orange', items: [{ id: 'call', x: 24, y: 50, w: 230, t: 'Send the batch', lines: ['POST /v2/members/batch'], i: 'globe', tone: 'blue' }] }, { id: 'save', x: 300, y: 190, w: 230, t: 'Save how far', sub: 'Run SQL, warehouse', i: 'bookmark', tone: 'blue' }],
    wires: [{ from: 'members', to: 'loop' }, { from: 'loop', to: 'save', out: 'b', in: 't' }] }) },
  'roll-out-shop': { file: 'platform-ops/shop/roll-out-shop.graph', project: 'platform-ops', conns: ['ssh-deploy', 'slack'], jobs: ['Roll out shop'], draw: (o = {}) => { const v = HOST_VALUES[o.machine], version = o.machine === 'test-web-01' ? '2026.12.4' : '2026.12.3'; return {
    items: [{ id: 'host', box: true, x: 24, y: 24, w: 916, h: 384, t: 'For each target', ex: 'host in frontend', sub: '1, then 3, then the rest', i: 'remote', tone: 'orange', lanes: [{ y: 236, t: 'After each batch' }], items: [
      { id: 'shop', box: true, x: 14, y: 44, w: 888, h: 176, t: 'Install version', ex: v ? `shop ${version}` : 'version', sub: 'records what each machine got', i: 'package', tone: 'blue', items: [
        { id: 'put', box: true, x: 14, y: 44, w: 660, h: 116, t: 'Put it in place', sub: 'switch-shop.blueprint', i: 'layers', tone: 'purple', items: [
          { id: 'unpack', x: 12, y: 44, w: 146, t: 'Unpack', lines: [v ? `versions/${version}` : { ex: 'into folder' }], i: 'archive', tone: 'teal' }, { id: 'settings', x: 176, y: 44, w: 146, t: 'Settings', lines: ['3 values'], i: 'settings-gear', tone: 'teal' }, { id: 'switch', x: 340, y: 44, w: 146, t: 'Switch', lines: ['/srv/shop/current'], i: 'link', tone: 'teal' }, { id: 'restart', x: 504, y: 44, w: 144, t: 'Restart', sub: 'shop, if changed', lines: ['as administrator'], i: 'debug-restart', tone: 'teal' }] },
        { id: 'answers', x: 700, y: 72, w: 174, t: 'This machine answers', lines: [v ? `${v[0].split('.')[0]}:${v[1]}/health` : { ex: 'host.address:port' }, 'asked from the machine'], i: 'pulse', tone: 'green' }] },
      { id: 'check', x: 28, y: 284, w: 270, t: 'Shop answers', lines: ['shop.acme.example/health', 'up to 2 min, asked from the worker'], i: 'pulse', tone: 'green' }] }],
    wires: [{ from: 'unpack', to: 'settings', out: 'r', in: 'l' }, { from: 'settings', to: 'switch', out: 'r', in: 'l' }, { from: 'switch', to: 'restart', out: 'r', in: 'l' }, { from: 'put', to: 'answers', out: 'r', in: 'l' }] } } },
  'patch-hosts': { file: 'platform-ops/hosts/patch-hosts.graph', project: 'platform-ops', conns: ['ssh-deploy', 'win-deploy'], jobs: ['Patch hosts'], draw: () => ({
    items: [{ id: 'host', box: true, x: 24, y: 24, w: 916, h: 452, t: 'For each target', ex: 'host in all', sub: '1, then 25 %, then the rest', i: 'remote', tone: 'orange', lanes: [{ y: 412, t: 'After each batch: no health check. A batch counts as good when its machines succeed' }], items: [
      { id: 'facts', x: 14, y: 90, w: 160, t: 'Read facts', sub: 'host.shell', i: 'list-tree', tone: 'gray' },
      { id: 'linux', box: true, x: 200, y: 44, w: 700, h: 344, t: 'If', ex: 'facts.Os.IsLinux', i: 'git-compare', tone: 'yellow', items: [
        { id: 'base', x: 14, y: 46, w: 170, t: 'Base setup', sub: 'base-setup.blueprint', lines: ['6 steps, 4 as administrator'], i: 'layers', tone: 'purple' },
        { id: 'upd', box: true, x: 206, y: 44, w: 480, h: 282, t: 'If', ex: 'updates', i: 'git-compare', tone: 'yellow', items: [
          { id: 'packages', x: 14, y: 46, w: 200, t: 'Install updates', sub: 'all installed packages', lines: ['as administrator'], i: 'package', tone: 'teal' },
          { id: 'db', box: true, x: 14, y: 150, w: 250, h: 106, t: 'If', ex: 'host.role == "database"', i: 'git-compare', tone: 'yellow', items: [{ id: 'ask', x: 14, y: 44, w: 220, t: 'Ask before restarting', sub: 'an Operator', i: 'person', tone: 'gray' }] },
          { id: 'reboot', x: 290, y: 150, w: 176, t: 'Restart the machine', sub: 'only if one is owed', lines: ['as administrator'], i: 'debug-restart', tone: 'teal' }] }] }] }],
    wires: [{ from: 'facts', to: 'linux', out: 'r', in: 'l' }, { from: 'base', to: 'upd', out: 'r', in: 'l' }, { from: 'packages', to: 'db', out: 'b', in: 't' }, { from: 'db', to: 'reboot', out: 'r', in: 'l' }] }) },
  'check-customers': { file: 'customers/quality/check-customers.graph', project: 'customers', conns: ['warehouse', 'mail'], jobs: ['Check customers'], draw: (o = {}) => { const g = {
  items: [{ id: 'find', box: true, x: 24, y: 24, w: 900, h: 122, t: 'Find duplicates', sub: 'Keeps one connection to warehouse', i: 'ssis-container', tone: 'gray', items: [{ id: 'make', x: 16, y: 52, w: 230, t: 'Make #customers', sub: 'Run SQL', i: 'table', tone: 'blue' }, { id: 'fill', x: 330, y: 52, w: 230, t: 'Fill it', sub: 'Run SQL', i: 'database', tone: 'blue' }, { id: 'counts', x: 644, y: 52, w: 230, t: 'Count the duplicates', sub: 'Query', i: 'database', tone: 'blue' }] },
    { id: 'many', box: true, x: 24, y: 200, w: 640, h: 236, t: 'If', ex: 'counts.Duplicates > 100', sub: '', i: 'git-branch', tone: 'yellow', lanes: [{ y: 32, t: 'Yes', tone: 'yellow' }, { y: 136, t: 'Else', tone: 'yellow' }], items: [{ id: 'mail', x: 90, y: 62, w: 230, t: 'Mail the list of duplicates', sub: 'Send mail', i: 'mail', tone: 'gray' }, { id: 'stop', x: 380, y: 62, w: 236, t: 'End as failed', sub: 'More than 100 duplicates', i: 'flag', tone: 'red' }, { id: 'start', x: 90, y: 168, w: 230, t: 'Start "Sync loyalty"', sub: 'Start job', i: 'agent-job', tone: 'gray' }] }],
  wires: [{ from: 'make', to: 'fill' }, { from: 'fill', to: 'counts' }, { from: 'find', to: 'many', out: 'b', in: 't' }, { from: 'mail', to: 'stop' }]
}
  if (!o.all) return g
  for (const i of g.items) i.y += 76
  g.items.unshift({ id: 'right', x: 24, y: 20, w: 230, t: 'Customers are right', sub: 'Check table, dbo.Customer', i: 'checklist', tone: 'purple' }); g.wires.push({ from: 'right', to: 'find', out: 'b', in: 't' }); return g
} }
}
/** To-dos of the projects: file, step, text, who, when. */
const TODOS = [...['Clean address', 'Add credit rating', 'Archive the file', 'Mail the error', 'Merge customers'].map(t => ['load-customers.graph', t, '', 'From LoadCustomers.dtsx', 'today 08:42']), ['load-orders.graph', 'Merge order lines', 'ask finance before raising the batch size', 'Kari Nordby', '18 Dec'], ['load-orders.graph', 'Mail the data team', 'leave out regions with no rows', 'Kari Nordby', '16 Dec'], ['settle-cards.graph', 'Post settlement', 'look the answer up instead of asking', 'Kari Nordby', '17 Dec'], ['full-load-sales.graph', 'Switch in month', 'use compression when Warehouse is upgraded', 'Jonas Lind', '2 Dec'], ['close-month.graph', 'Check balances', 'agree on the limit with the controller', 'Kari Nordby', '30 Nov'], ['load-iban.graph', 'Check IBAN', 'add Finland', 'Priya Raman', '11 Nov'], ['stage-deps.graph', 'Read dependencies', 'why did this take 51 minutes?', 'Priya Raman', 'today'], ['stage-combo.graph', 'Join stock and dependencies', 'an index on ItemId would help', 'Jonas Lind', '9 Dec']]
/** The files that name a file: path: [[the file that does, its step, id of the step on the canvas]]. */
const USERS = (() => {
  const g = (path, ...list) => [path, list], fin = 'finance/', cards = fin + 'settlement/settle-cards.graph', full = fin + 'full-load/full-load-sales.graph', orders = fin + 'orders/load-orders.graph', partners = 'customers/exports/export-partners.graph', price = fin + 'orders/price-line.function'
  return Object.fromEntries([
    g(fin + 'settlement/card-payments.sql', [cards, 'Read approved payments', 'payments']), g(fin + 'settlement/post-settlement.sql', [cards, 'Post settlement', 'post']), g(fin + 'settlement/match-payments.graph', [cards, 'Match payments', 'match']), g(fin + 'settlement/mark-settled.sql', [fin + 'settlement/match-payments.graph', 'Mark as settled', '']),
    g(fin + 'invoices/add-invoices.sql', [fin + 'invoices/import-invoices.graph', 'Add the invoices', 'add']), g(fin + 'full-load/sales-of-month.sql', [full, 'Read sales', 'read']), g(fin + 'full-load/check-totals.sql', [full, 'Check the totals', 'check']), g(fin + 'full-load/load-rates.blueprint', [full, 'Load exchange rates', 'rates']),
    g(price, [orders, 'Price line', 'price'], [full, 'Price line', 'price']), g(fin + 'shared/clean-address.blueprint', [orders, 'Clean address', 'clean'], [full, 'Clean address', 'clean'], [fin + 'invoices/import-invoices.graph', 'Clean supplier address', 'clean']),
    g(fin + 'orders/changed-orders.sql', [orders, 'Read changed orders', 'changed']), g(fin + 'orders/save-loaded-to.sql', [orders, 'Save how far', 'save']), g(fin + 'orders/did-it-save.sql', [orders, 'Save how far, If the result is unknown', 'save']), g(fin + 'orders/order.types', [price, 'For each discount', 'each']), g(fin + 'shared/Discounts.cs', [price, 'For each discount', 'each']), g(fin + 'shared/TaxRules.cs', [price, 'Send row', 'send']),
    g('logistics/carriers/save-status-lines.blueprint', ['logistics/carriers/track-parcels.graph', 'Save its lines', 'readf']), g('logistics/carriers/tracking.types', ['logistics/carriers/parse-tracking.function', 'What it gives', '']), g('logistics/carriers/parse-tracking.function', ['logistics/carriers/track-parcels.graph', 'Read the message', '']), g('address-tools/PostalCodes.cs', [fin + 'shared/clean-address.blueprint', 'Find region', 'region']),
    g('customers/exports/partner-file.blueprint', [partners, 'Write the file', 'write']), g('customers/exports/mark-sent.sql', [partners, 'Mark as sent', 'mark']), g('customers/loyalty/changed-members.sql', ['customers/loyalty/sync-loyalty.graph', 'Changed members', 'members']),
    g('platform-ops/shop/switch-shop.blueprint', ['platform-ops/shop/roll-out-shop.graph', 'Put it in place', 'put']), g('platform-ops/shop/frontend.targets', ['platform-ops/shop/roll-out-shop.graph', 'For each target', 'host']), g('platform-ops/hosts/base-setup.blueprint', ['platform-ops/hosts/patch-hosts.graph', 'Base setup', 'base']),
    g('address-tools/postal-codes.csv', ['address-tools/PostalCodes.cs', 'RegionOf', ''])
  ])
})()
/* ---- the small graphs and Blueprints ---- */
/**
 * What the graphs hold that have no page of their own. The canvas, the look into a file, "Used by" and the text of the file are all made from these lines, so they cannot differ.
 * One step: [kind, id, title, ...]. q query, s run SQL, c check, call a graph, bp a Blueprint, mail, slack, list and move files, del, ssis, prog, web, log.
 * Boxes: flow (its row steps: r read, rf read a file, w write, wf write a file, x change rows, b a Blueprint among rows, keep a stage), each, iff, sw (lanes), seq. The last field may be {binds, more}.
 */
const MORE_GRAPHS = (() => {
  const day = [['day', 'date', 'yesterday', 'The day to work on']], month = [['month', 'date', 'first day of last month', 'The month to work on']], bind = (...l) => ({ binds: l })
  return {
    // The samples on the start page. They belong to no repository, so the tree does not list them.
    'samples/load-a-table.graph': ['Read customers, clean them, and merge them by key', [], [['flow', 'load', 'Load customers', [['r', 'read', 'Read customers', 'sales', 'dbo.Customers'], ['x', 'tidy', 'Tidy the name', 'Derive', 'row.Name.Trim()'], ['x', 'real', 'Leave out test customers', 'Filter', 'row.CustomerId > 1000'], ['w', 'write', 'Merge customers', 'warehouse', 'dbo.Customer', 'Merge', 'CustomerId']]]]],
    'samples/copy-from-a-list.graph': ['Copy every table that stands in a list', [], [['q', 'list', 'Read the list of tables', 'sales', "SELECT Source, Target\nFROM etl.TableToCopy\nWHERE Active = 1;"], ['each', 'each', 'For each table', 'tables', 'table', [['flow', 'copy', 'Copy the table', [['r', 'read', 'Read the table', 'sales', 'table.Source'], ['w', 'write', 'Replace the table', 'warehouse', 'table.Target', 'Replace']]], ['c', 'count', 'Compare the counts', 'warehouse', 'EXEC etl.CompareCounts @table = @target;', bind(['target', 'table.Target'])]]]]],
    'samples/first-then-changes.graph': ['Copy a table once, and after that only what changed', [], [['q', 'last', 'Where did we stop?', 'warehouse', "SELECT MAX(Version) AS Version\nFROM etl.LoadedTo\nWHERE Name = 'products';"], ['iff', 'first', 'The first time', 'last.Version is null', [['flow', 'all', 'Copy everything', [['r', 'everything', 'Read all products', 'sales', 'dbo.Products'], ['w', 'fill', 'Replace products', 'warehouse', 'dbo.Product', 'Replace']]]]], ['iff', 'later', 'After that', 'last.Version is not null', [['flow', 'some', 'Copy the changes', [['r', 'changed', 'Read changed products', 'sales', 'SELECT * FROM dbo.Products WHERE RowVersion > @last;', bind(['last', 'last.Version'])], ['w', 'merge', 'Merge products', 'warehouse', 'dbo.Product', 'Merge', 'ProductId']]]]], ['s', 'save', 'Save how far', 'warehouse', "UPDATE etl.LoadedTo\nSET Version = MIN_ACTIVE_ROWVERSION()\nWHERE Name = 'products';"]]],
    'samples/check-a-table.graph': ['Check the rows, the count and the age of a table', [], [['c', 'rows', 'Check the rows', 'warehouse', "SELECT CustomerId, Email\nFROM dbo.Customer\nWHERE Email NOT LIKE '%_@_%';"], ['c', 'count', 'Check the count', 'warehouse', 'SELECT COUNT(*) AS Customers\nFROM dbo.Customer\nHAVING COUNT(*) < 1000;'], ['c', 'age', 'Check the age', 'warehouse', 'SELECT MAX(ChangedAt) AS LastChange\nFROM dbo.Customer\nHAVING MAX(ChangedAt) < DATEADD(day, -1, SYSUTCDATETIME());'], ['mail', 'mail', 'Mail what is wrong', 'data-team@acme.example', 'The check of dbo.Customer found something', { on: 'fail' }]]],
    'finance/settlement/match-payments.graph': ['Match the lines of the bank with the payments', day, [['flow', 'find', 'Find pairs', [['r', 'lines', 'Read bank lines', 'warehouse', 'ledger.BankLine'], ['x', 'same', 'Find the payment', 'Lookup', 'dbo.CardPayment by Reference'], ['w', 'pairs', 'Write pairs', 'warehouse', 'stg.PaymentMatch', 'Replace']]], ['c', 'rest', 'Count what is left', 'warehouse', "SELECT COUNT(*) AS Unmatched\nFROM stg.PaymentMatch\nWHERE PaymentId IS NULL;"], ['s', 'mark', 'Mark as settled', 'warehouse', 'mark-settled.sql', bind(['day', 'day'])]]],
    'finance/ledger/close-month.graph': ['Close the books of a month', month, [['iff', 'time', 'Is it time to close?', 'DateTime.Today.Day >= closeDay', [['c', 'balances', 'Check balances', 'warehouse', "SELECT Account, SUM(Debit) - SUM(Credit) AS Difference\nFROM ledger.Journal\nWHERE Month = @month\nGROUP BY Account\nHAVING ABS(SUM(Debit) - SUM(Credit)) > 0.05;", bind(['month', 'month'])], ['s', 'close', 'Close the month', 'warehouse', 'EXEC ledger.CloseMonth @month = @month;', bind(['month', 'month'])], ['s', 'carry', 'Carry balances over', 'warehouse', 'EXEC ledger.CarryBalances @from = @month;', bind(['month', 'month'])]]], ['mail', 'mail', 'Mail the balances', 'controller@acme.example', 'The balances of the month'], ['slack', 'tell', 'Tell the controller', '#month-end', '{month} is closed']]],
    'finance/ledger/open-month.graph': ['Open the next month', month, [['s', 'open', 'Open the month', 'warehouse', 'EXEC ledger.OpenMonth @month = @month, @closeDay = @closeDay;', bind(['month', 'month'], ['closeDay', 'closeDay'])], ['c', 'accounts', 'Check the accounts', 'warehouse', 'SELECT Account\nFROM ledger.Account\nWHERE OpenedOn IS NULL AND IsActive = 1;']]],
    'finance/ledger/post-journals.graph': ['Post the journals of the day', day, [['flow', 'post', 'Post journals', [['r', 'read', 'Read journals', 'warehouse', 'stg.Journal'], ['x', 'whole', 'Only balanced ones', 'Filter', 'row.Debit == row.Credit'], ['w', 'write', 'Add to the ledger', 'warehouse', 'ledger.Journal', 'Merge', 'JournalId']]], ['c', 'left', 'Count what was not posted', 'warehouse', 'SELECT COUNT(*) AS NotPosted\nFROM stg.Journal\nWHERE Debit <> Credit;']]],
    'finance/ledger/post-accruals.graph': ['Post what belongs to the month but is not billed yet', month, [['q', 'open', 'Find open orders', 'warehouse', "SELECT COUNT(*) AS Orders, SUM(NetAmount) AS Amount\nFROM dbo.OrderLine\nWHERE OrderDate >= @month AND InvoiceNo IS NULL;", bind(['month', 'month'])], ['s', 'post', 'Post accruals', 'warehouse', 'EXEC ledger.PostAccruals @month = @month, @closeDay = @closeDay;', bind(['month', 'month'], ['closeDay', 'closeDay'])], ['s', 'turn', 'Turn them around', 'warehouse', 'EXEC ledger.ReverseAccruals @month = @month;', bind(['month', 'month'])]]],
    'finance/ledger/import-bank-lines.graph': ['Load the lines the banks send', day, [['list', 'files', 'Find statements', 'landing', 'bank/*.csv'], ['each', 'file', 'For each statement', 'files', 'file', [['flow', 'load', 'Load the statement', [['rf', 'read', 'Read the lines', 'file.Path'], ['x', 'amount', 'Work out the sign', 'Derive', 'row.Kind == "D" ? -row.Amount : row.Amount'], ['w', 'write', 'Merge bank lines', 'warehouse', 'ledger.BankLine', 'Merge', 'LineId']]], ['flow', 'sums', 'Load the sums', [['rf', 'readSum', 'Read the last line', 'file.Path'], ['w', 'writeSum', 'Merge balances', 'warehouse', 'ledger.BankBalance', 'Merge', 'StatementId']]], ['move', 'done', 'Move to done', 'file.Path', 'bank/done/']]]]],
    'finance/ledger/match-bank-lines.graph': ['Match bank lines with invoices', day, [['s', 'exact', 'Match by reference', 'warehouse', 'EXEC ledger.MatchByReference @day = @day;', bind(['day', 'day'])], ['s', 'near', 'Match by amount and day', 'warehouse', 'EXEC ledger.MatchByAmount @day = @day, @days = 3;', bind(['day', 'day'])], ['c', 'left', 'Count what is left', 'warehouse', 'SELECT COUNT(*) AS Unmatched\nFROM ledger.BankLine\nWHERE MatchedAt IS NULL;']]],
    'finance/ledger/revalue-currency.graph': ['Value open amounts at the rate of the day', day, [['q', 'rates', 'Read the rates', 'warehouse', 'SELECT Currency, Rate\nFROM ledger.ExchangeRate\nWHERE Day = @day;', bind(['day', 'day'])], ['s', 'value', 'Revalue open amounts', 'warehouse', 'EXEC ledger.Revalue @day = @day;', bind(['day', 'day'])], ['c', 'check', 'Check the difference', 'warehouse', 'SELECT Account, Difference\nFROM ledger.Revaluation\nWHERE Day = CAST(SYSDATETIME() AS date) AND ABS(Difference) > 10000;']]],
    'finance/ledger/load-exchange-rates.graph': ['Load the rates that finance typed in', [], [['flow', 'rates', 'Load rates', [['r', 'read', 'Read typed rates', 'warehouse', 'stg.ExchangeRate'], ['x', 'last', 'Newest of each day', 'Distinct', 'Currency, Day'], ['w', 'write', 'Merge exchange rates', 'warehouse', 'ledger.ExchangeRate', 'Merge', 'Currency']]]]],
    'finance/ledger/load-budget.graph': ['Spread the budget over the months', [], [['s', 'copy', 'Copy the budget', 'warehouse', 'EXEC ledger.CopyBudget;'], ['s', 'spread', 'Spread over months', 'warehouse', 'EXEC ledger.SpreadBudget;'], ['c', 'total', 'Check the total', 'warehouse', 'SELECT Account\nFROM ledger.BudgetCheck\nWHERE Difference <> 0;']]],
    'finance/ledger/depreciate-assets.graph': ['Write assets down by a month', month, [['ssis', 'package', 'Work out the amounts', 'Finance/Assets/Depreciate.dtsx'], ['s', 'post', 'Post the amounts', 'warehouse', 'EXEC ledger.PostDepreciation @month = @month;', bind(['month', 'month'])]]],
    'finance/ledger/load-assets.graph': ['Load the register of assets', [], [['ssis', 'package', 'Read the register', 'Finance/Assets/LoadAssets.dtsx'], ['s', 'merge', 'Merge assets', 'warehouse', 'EXEC ledger.MergeAssets;']]],
    'finance/ledger/eliminate-intercompany.graph': ['Take out what the companies of Acme bill each other', month, [['s', 'pairs', 'Find pairs', 'warehouse', 'EXEC ledger.FindIntercompany @month = @month;', bind(['month', 'month'])], ['c', 'odd', 'Check for one-sided entries', 'warehouse', 'SELECT EntryId\nFROM stg.Intercompany\nWHERE OtherEntryId IS NULL;'], ['s', 'post', 'Post eliminations', 'warehouse', 'EXEC ledger.PostEliminations @month = @month;', bind(['month', 'month'])]]],
    'finance/ledger/trial-balance.graph': ['Add up all accounts', day, [['s', 'sum', 'Add up the accounts', 'warehouse', 'EXEC ledger.BuildTrialBalance @day = @day;', bind(['day', 'day'])], ['c', 'zero', 'Is it zero?', 'warehouse', 'SELECT SUM(Balance) AS Total\nFROM ledger.TrialBalance\nHAVING SUM(Balance) <> 0;'], ['slack', 'tell', 'Say it does not balance', '#month-end', 'The trial balance is not zero', { on: 'fail' }]]],
    'finance/ledger/vat-return.graph': ['Work out the VAT to report', month, [['q', 'rates', 'Read tax rates', 'warehouse', 'EXEC ledger.RatesOf @table = @table;', bind(['table', 'taxTable'])], ['flow', 'vat', 'Work out VAT', [['r', 'sales', 'Read sales', 'warehouse', 'dbo.Sales'], ['x', 'join', 'Find the tax rate', 'Lookup', 'dbo.TaxRate by TaxClass'], ['x', 'sum', 'Add up by rate', 'Aggregate', 'TaxRate'], ['w', 'write', 'Write the return', 'warehouse', 'ledger.VatReturn', 'Replace']]], ['mail', 'mail', 'Mail the return', 'tax@acme.example', 'The VAT return is ready']]],
    'finance/returns/load-returns.graph': ['Load the returns that the shop has taken in', day, [['flow', 'load', 'Load returns', [['r', 'read', 'Read returns', 'sales', 'dbo.ReturnRequest'], ['x', 'ok', 'Only approved', 'Filter', 'row.Status == "A"'], ['w', 'write', 'Merge returns', 'warehouse', 'dbo.ReturnRequest', 'Merge', 'ReturnId']]]]],
    'finance/returns/price-returns.graph': ['Price returned goods as they were sold', day, [['flow', 'price', 'Price returns', [['r', 'read', 'Read returns', 'sales', 'dbo.ReturnRequest'], ['x', 'sold', 'Find the order line', 'Lookup', 'dbo.OrderLine by OrderLineId'], ['x', 'net', 'Work out the refund', 'Derive', '-row.NetAmount'], ['w', 'write', 'Merge refunds', 'warehouse', 'dbo.Refund', 'Merge', 'ReturnId']]]]],
    'finance/returns/refund-cards.graph': ['Pay refunds back to the cards', day, [['q', 'list', 'Read approved refunds', 'warehouse', "SELECT RefundId, CardToken, Amount\nFROM dbo.Refund\nWHERE Status = 'approved' AND PaidOn IS NULL;"], ['each', 'refund', 'For each refund', 'list.Rows', 'refund', [['s', 'pay', 'Send the refund', 'bank', 'EXEC pay.Refund @token = @token, @amount = @amount;', bind(['token', 'refund.CardToken'], ['amount', 'refund.Amount'])], ['s', 'mark', 'Mark as paid', 'warehouse', 'UPDATE dbo.Refund SET PaidOn = SYSUTCDATETIME()\nWHERE RefundId = @id;', bind(['id', 'refund.RefundId'])]]]]],
    'finance/returns/restock-returns.graph': ['Put returned goods back in stock', day, [['s', 'good', 'Add goods in order', 'warehouse', "UPDATE s SET OnHand = s.OnHand + r.Quantity\nFROM dbo.StockLevel AS s\nJOIN stg.Restock AS r ON r.Sku = s.Sku AND r.Warehouse = s.Warehouse;"], ['s', 'mark', 'Mark them as restocked', 'warehouse', "UPDATE dbo.ReturnRequest SET Status = 'S'\nWHERE Status = 'A';"]]],
    'finance/returns/match-return-labels.graph': ['Match parcels that come back with their return', day, [['flow', 'match', 'Match labels', [['r', 'scans', 'Read scans', 'warehouse', 'dbo.ParcelEvent'], ['x', 'label', 'Find the return', 'Lookup', 'dbo.ReturnRequest by ParcelNo'], ['w', 'write', 'Write matches', 'warehouse', 'stg.Restock', 'Replace']]]]],
    'finance/returns/returns-by-reason.graph': ['Count returns by reason', month, [['flow', 'count', 'Count returns', [['r', 'read', 'Read returns', 'sales', 'dbo.ReturnRequest'], ['x', 'sum', 'Count by reason', 'Aggregate', 'Reason'], ['w', 'write', 'Write the counts', 'warehouse', 'dbo.ReturnReason', 'Replace']]]]],
    'finance/returns/close-returns.graph': ['Close returns that never arrived', [], [['q', 'old', 'Find old returns', 'warehouse', "SELECT COUNT(*) AS Old\nFROM dbo.ReturnRequest\nWHERE Status = 'N' AND RequestedAt < DATEADD(day, -60, SYSUTCDATETIME());"], ['s', 'close', 'Close them', 'warehouse', "UPDATE dbo.ReturnRequest SET Status = 'C'\nWHERE Status = 'N' AND RequestedAt < DATEADD(day, -60, SYSUTCDATETIME());"]]],
    'finance/suppliers/load-suppliers.graph': ['Load the list of suppliers', [], [['flow', 'load', 'Load suppliers', [['rf', 'read', 'Read suppliers.csv', '"suppliers/suppliers.csv"'], ['x', 'one', 'One row for each number', 'Distinct', 'SupplierNo'], ['w', 'write', 'Merge suppliers', 'warehouse', 'dbo.Supplier', 'Merge', 'SupplierNo']]], ['c', 'empty', 'Check for empty names', 'warehouse', "SELECT SupplierNo\nFROM dbo.Supplier\nWHERE Name = '' OR Name IS NULL;"]]],
    'finance/suppliers/load-iban.graph': ['Load the bank accounts of suppliers', [['country', 'string', 'NO', 'The country to check']], [['flow', 'load', 'Load accounts', [['rf', 'read', 'Read iban.csv', '"suppliers/iban.csv"'], ['w', 'write', 'Fill stg.Iban', 'warehouse', 'stg.Iban', 'Replace']]], ['sw', 'check', 'Check IBAN', 'country', [['"NO"', [['s', 'no', 'Check 15 characters', 'warehouse', "EXEC etl.CheckIban @country = 'NO', @length = 15;"]]], ['"SE"', [['s', 'se', 'Check 24 characters', 'warehouse', "EXEC etl.CheckIban @country = 'SE', @length = 24;"]]], ['"DK"', [['s', 'dk', 'Check 18 characters', 'warehouse', "EXEC etl.CheckIban @country = 'DK', @length = 18;"]]]]], ['del', 'old', 'Delete old files', 'landing', 'suppliers/rejects/*.csv', 'keepRejectsDays']]],
    'finance/suppliers/check-iban.graph': ['Compare bank accounts with last month', [], [['q', 'changed', 'Find changed accounts', 'warehouse', 'SELECT COUNT(*) AS Changed\nFROM stg.Iban AS n\nJOIN dbo.SupplierIban AS o ON o.SupplierNo = n.SupplierNo\nWHERE o.Iban <> n.Iban;'], ['s', 'hold', 'Hold their payments', 'warehouse', 'EXEC etl.HoldChangedIban;']]],
    'finance/suppliers/pay-suppliers.graph': ['Pay the invoices that are due', day, [['q', 'due', 'Read what is due', 'warehouse', 'SELECT COUNT(*) AS [Count], SUM(Amount) AS Amount\nFROM dbo.SupplierInvoice\nWHERE DueOn <= @day AND PaidOn IS NULL;', bind(['day', 'day'])], ['s', 'pay', 'Send the payments', 'bank', 'EXEC pay.SupplierBatch @day = @day;', bind(['day', 'day'])], ['s', 'mark', 'Mark as paid', 'warehouse', 'UPDATE dbo.SupplierInvoice SET PaidOn = @day\nWHERE DueOn <= @day AND PaidOn IS NULL;', bind(['day', 'day'])], ['slack', 'tell', 'Tell treasury', '#treasury', '{due.Count} suppliers are paid']]],
    'finance/suppliers/remit-advice.graph': ['Tell suppliers what was paid', day, [['q', 'paid', 'Read payments', 'warehouse', 'SELECT SupplierNo, Email, Amount\nFROM dbo.SupplierInvoice\nWHERE PaidOn = @day;', bind(['day', 'day'])], ['each', 'supplier', 'For each supplier', 'paid.Rows', 'supplier', [['mail', 'mail', 'Mail the advice', 'supplier.Email', 'Your payment']]]]],
    'finance/suppliers/match-purchase-orders.graph': ['Match invoices with purchase orders', [], [['s', 'match', 'Match by order number', 'warehouse', 'EXEC etl.MatchPurchaseOrders;'], ['c', 'price', 'Check the prices', 'warehouse', 'SELECT InvoiceNo\nFROM stg.PurchaseMatch\nWHERE ABS(InvoicePrice - OrderPrice) > 0.01 * OrderPrice;']]],
    'finance/suppliers/load-price-lists.graph': ['Load the price lists of suppliers', [], [['list', 'files', 'Find price lists', 'landing', 'prices/*.csv'], ['each', 'file', 'For each price list', 'files', 'file', [['flow', 'load', 'Load the list', [['rf', 'read', 'Read the prices', 'file.Path'], ['x', 'sku', 'Find the product', 'Lookup', 'dbo.Products by SupplierSku', { conn: 'sales' }], ['w', 'write', 'Merge cost prices', 'warehouse', 'dbo.CostPrice', 'Merge', 'Sku']]]]]]],
    'finance/suppliers/supplier-scores.graph': ['Score suppliers by delivery and quality', month, [['s', 'late', 'Count late deliveries', 'warehouse', 'EXEC etl.CountLate @month = @month;', bind(['month', 'month'])], ['s', 'bad', 'Count faulty goods', 'warehouse', 'EXEC etl.CountFaulty @month = @month;', bind(['month', 'month'])], ['s', 'score', 'Write the scores', 'warehouse', 'EXEC etl.WriteScores @month = @month;', bind(['month', 'month'])]]],
    'finance/shared/copy-customers.graph': ['Copy customers from Sales to Warehouse', [], [['flow', 'copy', 'Copy customers', [['r', 'read', 'Read customers', 'sales', 'dbo.Customers'], ['x', 'phone', 'Write phones one way', 'Derive', 'Phones.Format(row.Phone, row.Country)'], ['w', 'write', 'Merge customers', 'warehouse', 'dbo.Customer', 'Merge', 'CustomerId']]], ['c', 'count', 'Compare the counts', 'warehouse', 'SELECT COUNT(*) AS Customers\nFROM dbo.Customer\nWHERE ChangedAt IS NULL;']]],
    'logistics/stock/stage-deps.graph': ['Stage what each product is made of', [], [['flow', 'read0', 'Read them once', [['r', 'read', 'Read dependencies', 'sales', 'dbo.ProductPart'], ['keep', 'keep', 'Keep', 'stageParts', 'ProductId']]], ['each', 'part', 'For each part', 'read0.keep.Parts', 'part', [['flow', 'fill', 'Fill one part', [['w', 'write', 'Fill stg.StockDeps', 'warehouse', 'stg.StockDeps', 'Add']]]]]]],
    'logistics/stock/stage-combo.graph': ['Put stock and dependencies together', [], [['flow', 'combo', 'Build the combination', [['r', 'join', 'Join stock and dependencies', 'warehouse', 'SELECT s.Warehouse, s.Sku, s.OnHand, d.PartSku, d.PartsNeeded\nFROM stg.Stock AS s\nJOIN stg.StockDeps AS d ON d.Sku = s.Sku;'], ['w', 'merge', 'Merge stock', 'warehouse', 'dbo.StockCombo', 'Merge', 'Sku']]], ['c', 'count', 'Count the rows', 'warehouse', 'SELECT Warehouse\nFROM dbo.StockCombo\nGROUP BY Warehouse\nHAVING COUNT(*) = 0;'], ['iff', 'past', 'Is it past 02:30?', 'DateTime.Now.TimeOfDay > TimeSpan.FromHours(2.5)', [['slack', 'late', 'Say it was late', '#logistics', 'Stage combo is done after 02:30']]]]],
    'finance/full-load/load-rates.blueprint': ['Load the exchange rates of the central bank', [['warehouse', 'connection', '', 'Where the rates go']], [['web', 'ask', 'Ask for the rates', 'https://rates.example/daily', 'GET'], ['s', 'save', 'Save the rates', 'warehouse', "MERGE ledger.ExchangeRate AS t\nUSING OPENJSON(@rates) WITH (Currency char(3), Day date, Rate decimal(19,6)) AS s\n    ON t.Currency = s.Currency AND t.Day = s.Day\nWHEN NOT MATCHED THEN\n    INSERT (Currency, Day, Rate) VALUES (s.Currency, s.Day, s.Rate);", bind(['rates', 'ask.Body'])]]],
    'finance/shared/format-phone.blueprint': ['Write a phone number the way its country does', [['rows', 'rows', '', 'Rows with Phone and Country']], [['flow', 'format', 'Format', [['x', 'write', 'Write it with its country code', 'Derive', 'Phones.Format(row.Phone, row.Country)']]]]],
    'logistics/carriers/save-status-lines.blueprint': ['Save the lines of a status file', [['file', 'string', '', 'Path of the file on landing'], ['warehouse', 'connection', '', 'Where the events go']], [['flow', 'load', 'Load the lines', [['rf', 'read', 'Read the lines', 'file'], ['x', 'known', 'Only known states', 'Filter', 'Status.Known(row.Status)'], ['w', 'write', 'Merge parcel events', 'warehouse', 'dbo.ParcelEvent', 'Merge', 'ParcelNo']]]]],
    'customers/exports/partner-file.blueprint': ['Write the file a partner wants', [['partner', 'string', '', 'Code of the partner'], ['rows', 'rows', '', 'Rows for this partner']], [['flow', 'write0', 'Write the file', [['x', 'mine', 'Only this partner', 'Filter', 'row.PartnerCode == partner'], ['x', 'cols', 'The columns they take', 'Pick columns', 'CustomerId, Name, Sku, Price, ValidFrom'], ['wf', 'file', 'Write the file', '$"out/{partner}.csv"']]]]],
    'platform-ops/hosts/base-setup.blueprint': ['Set a machine up like the others', [['shell', 'connection', '', 'The machine'], ['role', 'string', '', 'web, app or db']], [['prog', 'users', 'Accounts and keys', 'shell', 'varia-setup users --role {role}'], ['prog', 'time', 'Clock and time zone', 'shell', 'varia-setup time --zone Europe/Oslo'], ['prog', 'wall', 'Firewall', 'shell', 'varia-setup firewall --role {role}']]],
    'finance/shared/load-and-archive.graph': ['Load changed orders and keep a copy as files', [], [['flow', 'x2', 'Load and archive', [['r', 'read', 'Read changed orders', 'warehouse', 'changed-orders.sql'], ['b', 'price', 'Price line', 'price-line.function', 'finance/orders/price-line.function'], ['w', 'load', 'Merge order lines', 'warehouse', 'dbo.OrderLine', 'Merge', 'OrderLineId'], ['wf', 'file', 'Archive file', '$"archive/{row.CountryCode}/orders.csv"', { from: 'price' }]]]]],
    'finance/shared/nightly-dw.graph': ['Run the old package of the warehouse', [], [['ssis', 'ssis', 'Nightly DW', 'Finance/Nightly/LoadDW.dtsx'], ['mail', 'mail', 'Mail the data team', 'data-team@acme.example', 'The nightly package is done']]],
    'finance/full-load/copy-tables.graph': ['Copy many tables with one graph', [], [['q', 'list', 'List tables', 'sales', "SELECT Source, Target\nFROM etl.TableToCopy\nWHERE Active = 1;"], ['each', 'each', 'For each table', 'tables', 'table', [['s', 'make', 'Create table', 'warehouse', 'table.Target'], ['flow', 'copy', 'Copy the table', [['r', 'read', 'Read the table', 'sales', 'table.Source'], ['w', 'write', 'Write the table', 'warehouse', 'table.Target', 'Replace']]]]]]],
    'logistics/stock/keep-stock.graph': ['Follow the changes of the stock level', [], [['q', 'load', 'Load the position', 'warehouse', "SELECT Version\nFROM etl.LoadedTo\nWHERE Name = 'stock-level';"], ['iff', 'branch', 'If there is a position', 'position is not null', [['q', 'upper', 'Read the upper end', 'sales', 'SELECT CHANGE_TRACKING_CURRENT_VERSION() AS Version;'], ['flow', 'tx', 'Changes', [['r', 'read', 'Read changes', 'sales', 'dbo.StockLevel'], ['w', 'apply', 'Apply to StockLevel', 'warehouse', 'dbo.StockLevel', 'Apply changes', 'Warehouse, Sku']]], ['s', 'save', 'Save the position', 'warehouse', "UPDATE etl.LoadedTo SET Version = @version\nWHERE Name = 'stock-level';", bind(['version', 'upper.Version'])]]]]],
    'customers/exports/mirror-exports.graph': ['Keep a second copy of the exports', [], [['prog', 'program', 'Mirror exports', 'landing', 'robocopy.exe exports \\\\files02\\exports /MIR'], ['prog', 'ps', 'Clean the share', 'partners', 'Remove-OldExports.ps1 -Days 30']]],
    'customers/quality/compare-customers.graph': ['Compare the customers of CRM and Warehouse', [], [['c', 'cmp', 'Customers, left and right', 'warehouse', 'dbo.Customer'], ['mail', 'mail', 'Mail the differences', 'data-team@acme.example', 'Customers that differ']]],
    'platform-ops/hosts/host-steps.graph': ['One of each step for machines', [], [['each', 'host', 'For each target', 'all', 'host', [['prog', 'facts', 'Read facts', 'ssh-deploy', 'host.shell'], ['prog', 'me', 'nginx', 'ssh-deploy', 'nginx, at least 1.28.0'], ['prog', 'next', 'Restart nginx', 'ssh-deploy', 'nginx, if it changed']]]]]
  }
})()
/** The kinds of steps of the small graphs: name, icon, tone, tool. */
const STEP_KINDS = { q: ['Query', 'database', 'blue', 'sql.query'], s: ['Run SQL', 'database', 'blue', 'sql.run'], c: ['Check', 'checklist', 'blue', 'sql.check'], call: ['Graph', 'type-hierarchy', 'purple', 'graph.call'], bp: ['Blueprint', 'layers', 'purple', ''], mail: ['Send mail', 'mail', 'gray', 'mail.send'], slack: ['Blueprint, send-slack-message', 'layers', 'purple', ''], list: ['List files', 'list-unordered', 'green', 'file.list'], move: ['Move file', 'move', 'green', 'file.move'], del: ['Delete file', 'trash', 'green', 'file.delete'], ssis: ['SSIS package', 'ssis-package', 'green', 'ssis.run'], prog: ['Run a program', 'terminal', 'green', 'program.run'], web: ['Call web API', 'globe', 'green', 'web.call'], log: ['Write log', 'output', 'gray', 'log.write'], r: ['Read', 'database', 'teal', 'sql.read'], rf: ['Text file', 'file', 'teal', 'file.read'], w: ['Write', 'table', 'teal', 'sql.write'], wf: ['Text file', 'file', 'teal', 'file.write'], keep: ['Stage', 'archive', 'teal', 'stage'], b: ['Blueprint', 'layers', 'purple', ''], x: ['', 'symbol-operator', 'yellow', 'rows.derive'], flow: ['Data Flow', 'ssis-dataflow', 'teal', 'dataflow'], each: ['For each', 'sync', 'orange', 'for-each'], iff: ['If', 'git-branch', 'yellow', 'if'], sw: ['Switch', 'git-branch', 'yellow', 'switch'] }
const ROW_ICONS = { Filter: 'filter', Lookup: 'search', Derive: 'symbol-operator', Distinct: 'list-filter', Aggregate: 'symbol-numeric', 'Pick columns': 'list-selection' }
/** A small graph by its path: {path, name, doc, params, steps, items, wires, kdl}, or null when the file has a page of its own that is drawn elsewhere. */
function moreGraph(path) {
  const spec = MORE_GRAPHS[path]; if (!spec) return null
  const [doc, params, steps] = spec, name = path.split('/').pop().replace(/\.\w+$/, ''), kind = path.split('.').pop(), wires = [], num = [...path].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7), uid = (p, id) => p + [...id].reduce((n, c) => (n * 33 + c.charCodeAt(0)) >>> 0, num).toString(36).slice(0, 5)
  const sub = ([k, , , a, b]) => k === 'q' || k === 's' ? /\.sql$/.test(b) ? b : `${STEP_KINDS[k][0]}, ${a}` : k === 'c' ? `Check, ${a}` : k === 'r' ? /^SELECT/.test(b) ? `Query, ${a}` : b : k === 'w' ? b : k === 'keep' ? `Stage, ${a} parts` : k === 'x' ? a : k === 'b' ? a : k === 'mail' ? 'Send mail' : k === 'ssis' ? 'SSIS, ' + b0(a) : k === 'web' ? 'Call web API' : k === 'prog' ? /\.(exe|ps1)/.test(b) ? b.split(' ')[0] : b.split(' ').slice(0, 2).join(' ') : k === 'list' ? b : STEP_KINDS[k][0], b0 = t => t.split('/').pop()
  const kids = n => n[0] === 'each' ? n[5] : n[0] === 'iff' ? n[4] : n[0] === 'flow' ? n[3] : null, optOf = n => n.find(x => x && typeof x === 'object' && !Array.isArray(x)) || {}
  /** Lays steps out: up to three beside each other, a box on a line of its own. */
  function lay(list, x0, y0, rows) {
    const items = []; let x = x0, y = y0, right = x0, low = y0, inRow = 0, before
    for (const n of list) {
      const [k, id, t] = n, [, i, tone] = STEP_KINDS[k], box = kids(n) || k === 'sw', o = optOf(n), w = rows ? 196 : 214, gap = rows ? 44 : 52; let item, down
      if (box) {
        if (inRow) { y = low + 50; x = x0; inRow = 0 }
        if (k === 'sw') { let at = 34; const lanes = [], inner = []; for (const [label, steps2] of n[4]) { lanes.push({ y: at, t: label, tone: 'yellow' }); const got = lay(steps2, 16, at + 32); inner.push(...got.items); at = got.low + 20 } item = { id, box: true, x, y, w: 480, h: at, t, ex: n[3], sub: n[4].length + ' lanes', i, tone, lanes, items: inner } }
        else { const got = lay(kids(n), 16, 52, k === 'flow'); item = { id, box: true, x, y, w: Math.max(got.right + 16, 300), h: got.low + 20, t, ...k === 'each' ? { ex: 'in ' + n[3], sub: 'one at a time' } : k === 'iff' ? { ex: n[3], sub: '' } : { sub: 'Data Flow' }, i, tone, items: got.items } }
        down = item.h
      } else { if (!rows && inRow === 3) { y = low + 50; x = x0; inRow = 0 } item = { id, x, y, w, t, sub: sub(n), i: k === 'x' ? ROW_ICONS[n[3]] || i : i, tone, ...k === 'x' && /^(Derive|Filter)$/.test(n[3]) ? { sub: '', lines: [{ ex: n[4] }] } : {} }; down = 46 }
      const same = before && before.y === item.y, from = o.from ? items.find(z => z.id === o.from) : before
      if (o.from) { item.y = from.y + 74; item.x = x }
      if (from) wires.push({ from: from.id, to: id, ...rows ? { kind: 'rows' } : {}, ...o.on === 'fail' ? { kind: 'fail', t: 'on failure', tone: 'bad' } : {}, ...o.from ? { out: 'b', in: 'l' } : same ? {} : { out: 'b', in: 't' } })
      const todo = TODOS.find(x => x[0] === path.split('/').pop() && x[1] === t); if (todo) item.note = 'TODO: ' + todo[2]
      items.push(item); if (!o.from) before = item; right = Math.max(right, item.x + item.w); low = Math.max(low, item.y + down)
      if (box) { y = low + 50; x = x0; inRow = 0 } else if (!o.from) { x += w + gap; inRow++ }
    }
    return { items, right, low }
  }
  const lines = [], at = {}, q = t => JSON.stringify(t).replace(/\\n/g, '\\n'), put = (d, t) => lines.push('  '.repeat(d) + t)
  function text(list, d, rows, feed) {
    let last = ''
    for (const n of list) {
      const todo = TODOS.find(x => x[0] === path.split('/').pop() && x[1] === n[2]); if (todo) put(d, '// TODO: ' + todo[2])
      const [k, id, t, a, b, c] = n, o = optOf(n), from = o.from || last, tool = STEP_KINDS[k][3], after = () => from && !rows && put(d + 1, `after ${from} on=${o.on === 'fail' ? 'failure' : 'success'}`), box = (head) => { put(d, head); put(d + 1, `title ${q(t)}`); after() }
      const sql = (w, s) => /\.sql$/.test(s) ? put(d + 1, `${w} file="./${s}"`) : /^(table|refund|supplier)\.\w+$/.test(s) ? put(d + 1, `${w} from=${s}`) : put(d + 1, `${w} ${q(s.replace(/\s*\n\s*/g, ' '))}`)
      if (k === 'flow') { box(`dataflow ${id} id=${uid('d', id)} {`); text(a, d + 1, true); put(d, `} // ${id}`) }
      else if (k === 'each') { if (b !== id) at[id] = b; box(`for-each ${b} in=${q(a)} key=${q(b)} id=${uid('l', id)} {`); text(n[5], d + 1); put(d, `} // ${b}`) }
      else if (k === 'iff') { at[id] = uid('c', id); box(`if ${q(a)} id=${uid('c', id)} {`); text(b, d + 1); put(d, '}') }
      else if (k === 'sw') { box(`switch ${id} on=${q(a)} id=${uid('w', id)} {`); for (const [label, l] of b) { put(d + 1, `case ${q(label)} {`); text(l, d + 2); put(d + 1, '}') } put(d, `} // ${id}`) }
      else {
        const callTo = k === 'b' ? `call="${b.startsWith(path.split('/').slice(0, -1).join('/')) ? './' + a : '../' + b.split('/').slice(-2).join('/')}"` : k === 'slack' ? 'call="../../messaging/send-slack-message.blueprint"' : k === 'x' ? 'tool=rows.' + a.toLowerCase().replace(' ', '-') : 'tool=' + tool
        put(d, `step ${id} ${callTo} id=${uid('s', id)} {`); put(d + 1, `title ${q(t)}`); if (!rows) after()
        if (rows && k !== 'r' && k !== 'rf') put(d + 1, `in rows from=${from ? from + '.rows' : kind === 'blueprint' ? 'input.rows' : 'read0.keep part=part'}`)
        if (['q', 's', 'c'].includes(k)) { put(d + 1, `connection ${a}`); sql('query', b) }
        if (k === 'r') { put(d + 1, `connection ${a}`); /^SELECT|\.sql$/.test(b) ? sql('query', b) : sql('table', b) }
        if (k === 'w') { put(d + 1, `connection ${a}`); sql('target', b); put(d + 1, c === 'Add' ? 'mode add' : c === 'Replace' ? 'mode replace' : `mode ${c === 'Merge' ? 'merge' : 'apply-changes'} key=${n[6]}`) }
        if (k === 'rf' || k === 'wf') { put(d + 1, 'connection landing'); put(d + 1, /^[\w.]+$/.test(a) ? `path from=${a}` : a.startsWith('$') ? `path value=#"${a}"#` : `path ${a}`) }
        if (k === 'keep') { put(d + 1, `parts from=${a}`); put(d + 1, `divide-by ${b}`) }
        if (k === 'x') put(d + 1, a === 'Lookup' ? `table ${q(b.split(' by ')[0])} key=${b.split(' by ')[1]}` : a === 'Filter' ? `where ${q(b)}` : a === 'Derive' ? `set ${colOf(n)} value=${/"/.test(b) ? `#"${b}"#` : q(b)}` : `by ${b.replace(/,/g, '')}`)
        if (k === 'mail') { put(d + 1, 'connection mail'); put(d + 1, /^\w+\.\w+$/.test(a) ? `to from=${a}` : `to ${q(a)}`); put(d + 1, `subject ${q(b)}`) }
        if (k === 'slack') { put(d + 1, 'set workspace slack'); put(d + 1, `set channel ${q(a)}`); put(d + 1, `set text value=#"$"${b}""#`) }
        if (k === 'list' || k === 'del') { put(d + 1, `connection ${a}`); put(d + 1, `path ${q(b)}`); if (k === 'del') put(d + 1, `older-than from=${c}`) }
        if (k === 'move') { put(d + 1, 'connection landing'); put(d + 1, `from from=${a}`); put(d + 1, `to ${q(b)}`) }
        if (k === 'ssis') { put(d + 1, 'connection ssis'); put(d + 1, `package ${q(a)}`) }
        if (k === 'prog') { put(d + 1, `connection ${a}`); put(d + 1, `run ${q(b)}`) }
        if (k === 'web') { put(d + 1, `method ${b.toLowerCase()}`); put(d + 1, `url ${q(a)}`) }
        for (const [n2, v] of o.binds || []) put(d + 1, `bind ${n2} from=${v}`)
        put(d, '}')
      }
      if (!o.from) last = k === 'each' ? b : id
    }
  }
  put(0, `${kind} ${name} id=${uid(kind === 'graph' ? 'g' : 'b', name)} {`); put(1, `doc ${q(doc)}`)
  for (const [n, t, d] of params) put(1, `${kind === 'graph' ? 'parameter' : 'input'} ${n} type=${t}${d ? ` default="${d}"` : ''}`)
  put(0, ''); text(steps, 1); put(0, '}')
  const flat = []; (function all(l) { for (const n of l) { flat.push(n); if (kids(n)) all(kids(n)); if (n[0] === 'sw') n[4].forEach(x => all(x[1])) } })(steps)
  return { path, name, kind, doc, params, steps: flat, ...lay(steps, 28, 28), wires, at, kdl: lines.join('\n') + '\n' }
}
/** The column that a small Derive step sets. */
const colOf = n => ({ amount: 'SignedAmount', net: 'RefundAmount', write: 'Phone', phone: 'Phone' }[n[1]] || 'Value')
/** Executions of today that a drawing can show: graph, the state of each step, and what else its boxes say. */
const GRAPH_RUNS = {
  1236: { graph: 'import-invoices', file: 'invoices-0245.csv', rows: '412', st: { files: 'ok', file: 'ok', empty: 'ok', staging: 'ok', read: 'ok', write: 'ok', add: 'ok', done: 'ok', failed: 'skip', log: 'skip', clear: 'ok', mail: 'ok' }, extra: { file: { right: '1 of 1' } } },
  1261: { graph: 'import-invoices', file: 'invoices-0831.csv', rows: '214', st: { files: 'ok', file: 'run', empty: 'ok', staging: 'run', read: 'run', write: 'run', add: 'none', done: 'none', failed: 'none', log: 'none', clear: 'none', mail: 'none' }, extra: { file: { right: '1 of 1' } }, live: ['read>write'] },
  1238: { graph: 'settle-cards', st: { payments: 'ok', total: 'ok', post: 'unk', match: 'none', mail: 'none' }, extra: { payments: { sub: '1,204 payments' }, total: { sub: 'NOK 1,318,442.50' }, post: { sub: '', lines: [{ er: 'No answer to the commit' }] } } },
  1240: { graph: 'export-partners', st: { collect: 'ok', prices: 'wait', late: 'none', send: 'none', write: 'none', put: 'none', mark: 'none' }, extra: { collect: { sub: '2,816 rows' }, prices: { sub: '2 of 3 files, since 06:04' }, send: { right: '0 of 13 sent' } } },
  1250: { graph: 'patch-hosts', st: { host: 'wait', facts: 'ok', linux: 'wait', base: 'ok', upd: 'wait', packages: 'ok', db: 'wait', ask: 'wait', reboot: 'none' }, extra: { host: { sub: '1 machine, picked by hand', right: 'db-01' }, packages: { sub: '15 packages, 214 MB' }, ask: { sub: 'Priya or Mateo, until 11:26' } } },
  1257: { graph: 'track-parcels', st: { test: 'ok', nothing: 'skip', carrier: 'wait', ask: 'ok', reply: 'wait', pages: 'none', page: 'none', save: 'none', nextp: 'none', fetch: 'skip', readf: 'skip', unknown: 'skip' }, extra: { carrier: { sub: 'NORD' }, reply: { sub: 'Callback, until 09:22' } } },
  1260: { graph: 'roll-out-shop', machine: 'web-05', st: { host: 'run', shop: 'ok', put: 'ok', unpack: 'ok', settings: 'ok', switch: 'ok', restart: 'ok', answers: 'ok', check: 'run' }, extra: { host: { right: '4 of 8' }, shop: { ex: 'shop 2026.12.3' }, check: { sub: 'batch 2' } } }
}
/**
 * The drawing of one graph, for canvas({...graphDrawing('settle-cards', {no: 1238})}).
 * no: an execution of GRAPH_RUNS, 1234 or 1263. st: {step: state} for any other run. extra: {step: fields}, laid over the box (go, sub, badge, tone). drop: steps that are left out. x, y: move it.
 * all: false leaves out of full-load-sales, import-invoices and check-customers the steps that a few screens draw themselves: three of "Copy the month", "Clean supplier address" and "Customers are right".
 * A wire counts as done when both its ends have run. Everything else that loadOrders() takes works for load-orders too.
 */
function graphDrawing(name, own = {}) {
  const o = { all: true, ...own }
  const run = GRAPH_RUNS[o.no], fact = GRAPH_FACTS[name]; if (!fact) throw new Error('No graph is called ' + name)
  if (name === 'load-orders') return loadOrders({ ...o, mode: o.mode || { 1234: 'failed', 1263: 'live' }[o.no] })
  const g = fact.draw({ ...run, ...o }), st = { ...run?.st, ...o.st }; if (o.all && st.read) { st.clean ??= st.read; st.sup ??= st.clean; st.tax ??= st.read; st.price ??= st.read } if (o.all && st.find) st.right ??= 'ok'
  const ran = Object.keys(st).length > 0, drop = o.drop || [], past = ['ok', 'part', 'bad', 'run', 'unk', 'wait'], live = [...run?.live || [], ...o.live || []].flatMap(x => o.all && x === 'read>write' ? ['read>clean', 'read>sup', 'sup>clean', 'clean>write', 'clean>tax', 'tax>price', 'price>write'] : [x])
  const walk = (items, top) => items.filter(i => !drop.includes(i.id)).map(i => ({ ...i, ...top ? { x: i.x + (o.x || 0), y: i.y + (o.y || 0) } : {}, ...st[i.id] ? { st: st[i.id] } : {}, ...i.items ? { items: walk(i.items) } : {}, ...run?.extra?.[i.id], ...o.extra?.[i.id] }))
  return { items: walk(g.items, true), wires: g.wires.filter(w => !drop.includes(w.from) && !drop.includes(w.to)).map(w => !ran ? w : { ...w, live: live.includes(`${w.from}>${w.to}`) || undefined, ...past.includes(st[w.from]) && past.includes(st[w.to]) ? { done: true } : { dim: true } }) }
}
/** "Copy the month" of full-load-sales, as its file has it. */
const COPY_MONTH_KDL = `dataflow copy id=d1w6b {
  title "Copy the month"
  after delete on=success
  step read tool=sql.read id=s1r4s {
    title "Read sales"
    connection sales
    query file="./sales-of-month.sql"
    bind start from=month.Start
    bind end from=month.End
    limit "30 min"
    mask ShipName ShipAddress Email
  }
  step clean call="../shared/clean-address.blueprint" ref=b9q3tz id=s5c8a {
    title "Clean address"
    in rows from=read.rows
    map Address from=ShipAddress
    set default-country "NO"
  }
  step tax tool=rows.lookup id=s2t6h {
    title "Look up tax rate"
    in rows from=clean.good
    connection warehouse
    table "dbo.TaxRate"
    match CountryCode
    match TaxClass
    take-one newest=ValidFrom
    add TaxRate from=Rate
  }
  step price call="../orders/price-line.function" ref=f2w8nd id=s6v1p {
    title "Price line"
    in rows from=tax.rows
  }
  step write tool=sql.write id=s9l3w {
    title "Add to stg.Sales"
    in rows from=price.rows
    connection warehouse
    target "stg.Sales"
    mode add
    batch-size from=batchSize
    map DiscountCodes value=#"row.DiscountCodes ?? """#
    map LoadedBy from=execution.Number
  }
} // copy
`
/** The one panel for each step of a graph. scenes/graph.js fills it, and every area draws from it:
 * PANELS.panel('load-orders', 'load', {vals:'test', region, run}, {menu, rename, end, own}). What a link opens on a page of the graph becomes a way to that page;
 * own(set) gives another answer, such as {set:'tab=cols'}. PANELS.parts() gives the same without drawing it, for an area that adds to it.
 */
const PANELS = {
  home: { 'load-orders': 'graph/canvas', 'full-load-sales': 'graph/sequence', 'settle-cards': 'graph/call-and-tell', 'import-invoices': 'graph/for-each', 'export-partners': 'graph/wait-approval', 'check-customers': 'graph/sequence?g=customers', 'stage-stock': 'graph/branches?g=stock', 'load-and-archive': 'rows/text-file?kind=write' },
  abroad: (html, graph, id, own) => html.replace(/data-set="((?:pop|low|sel|commit)=[^"]*)"/g, (_, set) => { const text = set.replaceAll('&amp;', '&'), to = own?.(text) || { go: `${PANELS.home[graph] || 'graph/canvas'}${/\?/.test(PANELS.home[graph]) ? '&' : '?'}${/\bsel=/.test(text) ? '' : `sel=${id}&`}${text.replaceAll(';', '&')}` }; return attrs(to).trim() }).replace(/data-do="(tick|setf):/g, 'data-do="$$$1:').replace(/data-do="lane:/g, `data-do="$lane:${graph}:`).replace(/data-do="gcatch"/g, 'data-go="graph/for-each"'),
  /** change: {the last word of a setting's id: row => row}. first: [[group, [html]]] that stands before the settings. */
  panel: (graph, id, q, o = {}) => { const { own, change = {}, first = [], ...more } = o, p = PANELS.parts(graph, id, q); if (p) p.groups = [...first.map(([name, rows]) => ({ name, rows })), ...p.groups.map(g => ({ ...g, rows: g.rows.flatMap(r => { const fn = r && typeof r === 'object' && change[String(r.id || '').split('.').at(-1)]; return fn ? fn(r) : [r] }) }))]; return p ? PANELS.abroad(stepFrame({ ...p, rename: false, menu: undefined, ...more }), graph, id, own) : '' }
}
const LOAD_ORDERS_KDL = `graph load-orders id=g7k2m9qx {
  doc "Load changed orders, price them, and set bad rows aside"
  parameter regions type="list<string>" {
    default "NO" "SE" "DK"
  }

  for-each region in=regions key="region" id=f4r8e {
    result loaded type=bigint combine=sum from=part.loaded
    step last tool=sql.query id=s2w5n {
      title "Where did we stop?"
      connection warehouse
      query "SELECT Version FROM etl.LoadedTo WHERE Name = 'orders' AND Region = @region"
      bind region from=region
      returns one-row
    }
    step now tool=sql.query id=s5j9p {
      title "How far can we go?"
      connection sales
      query "SELECT MIN_ACTIVE_ROWVERSION() AS Version"
      returns one-row
    }
    dataflow extract id=d3f7a {
      title "Extract"
      after last on=success
      after now on=success
      step changed tool=sql.read id=s4hx1 {
        title "Read changed orders"
        connection sales
        query file="./changed-orders.sql"
        bind region from=region
        bind low from=last.Version
        bind high from=now.Version
      }
      stage keep id=s1k8d {
        title "Keep"
        in rows from=changed.rows
        parts 8 by=CustomerId
      }
    } // extract
    for-each part in="extract.keep.Parts" key="part" id=f9p2t {
      after extract on=success
      result loaded type=bigint combine=sum from=load.RowsWritten
      dataflow price-and-load id=d8m2e {
        title "Price and load"
        if-unknown run-again
        step clean call="../shared/clean-address.blueprint" ref=b9q3tz id=s8c2p {
          title "Clean address"
          in rows from=extract.keep part=part
          map Address from=ShipAddress
          set default-country from=region
        }
        step price call="./price-line.function" ref=f2w8nd id=s3v7r {
          title "Price line"
          in rows from=clean.good
        }
        // TODO: ask finance before raising the batch size
        // Above 10000 the night load fills the log.
        step load tool=sql.write id=sm51d {
          title "Merge order lines"
          in rows from=price.rows
          connection warehouse
          target "dbo.OrderLine"
          mode merge key=OrderLineId
          batch-size from=batchSize
        }
        step rejects tool=file.write id=sw0rb {
          title "Bad rows file"
          in rows from=clean.rejected
          connection landing
          path value=#"$"rejects/{region}-{part}.csv""#
          if-exists replace
        }
      } // price-and-load
    } // part
    step save tool=sql.run id=s9r4c {
      title "Save how far"
      after part on=success
      connection warehouse
      query file="./save-loaded-to.sql"
      bind region from=region
      bind low from=last.Version
      bind high from=now.Version
      if-unknown check file="./did-it-save.sql"
    }
  } // region
  // TODO: leave out regions with no rows
  step notify tool=mail.send id=s6t4y {
    title "Mail the data team"
    after region on=success
    connection mail
    to "data-team@acme.example"
    subject value=#"$"Orders for {string.Join(", ", regions)} are loaded""#
    text value=#"$"{region.loaded:N0} order lines were loaded.""#
    if-unknown run-again
  }
}
`
const CHANGED_ORDERS_SQL = `-- @region, @low and @high come from the step "Read changed orders".
SELECT l.OrderLineId, l.OrderId, o.CustomerId, o.CountryCode, o.OrderDate,
       o.ShipAddress, o.PostalCode, l.Quantity, l.UnitPrice, l.DiscountCodes, l.TaxRate
FROM dbo.OrderLines AS l
JOIN dbo.Orders AS o ON o.OrderId = l.OrderId
WHERE o.CountryCode = @region AND l.Version >= @low AND l.Version < @high;
`
/** changed-orders.sql as it is now: with the line that leaves out cancelled orders, once SQL Workbench has saved it. */
const ORDERS_SQL_LATER = CHANGED_ORDERS_SQL.replace('l.Version < @high;', "l.Version < @high\n  AND o.Status <> 'Cancelled';"), ordersSql = () => WORK.by.some(w => w.id === 'insight/use-as-source' && w.marks['finance/orders/changed-orders.sql']) ? ORDERS_SQL_LATER : CHANGED_ORDERS_SQL
const SAVE_LOADED_SQL = `UPDATE etl.LoadedTo SET Version = @high
WHERE Name = 'orders' AND Region = @region AND Version = @low;
IF @@ROWCOUNT <> 1 THROW 50001, 'Another load has already moved this value.', 1;
`
/** Columns of a changed order line: [name, type]. */
const ORDER_COLUMNS = [['OrderLineId', 'bigint'], ['OrderId', 'bigint'], ['CustomerId', 'int'], ['CountryCode', 'char(2)'], ['OrderDate', 'date'], ['ShipAddress', 'nvarchar(200)'], ['PostalCode', 'nvarchar(10)'], ['Quantity', 'int'], ['UnitPrice', 'decimal(19,4)'], ['DiscountCodes', 'nvarchar(100)'], ['TaxRate', 'decimal(5,2)']]
/** Changed order lines from Sales, in the order of ORDER_COLUMNS. */
const ORDER_ROWS = [
  [88120411, 4410022, 35896, 'NO', '2026-12-22', 'Bryggen 5', '5003', 6, '349.0000', null, '25.00'],
  [88120412, 4410025, 24091, 'NO', '2026-12-22', 'Storgata 14', '0184', 1, '1290.0000', 'LOYAL5', '25.00'],
  [88120416, 4410026, 15965, 'NO', '2026-12-22', 'Kirkeveien 8B', '0364', 5, '399.0000', null, '25.00'],
  [88120417, 4410026, 15965, 'NO', '2026-12-22', 'Kirkeveien 8B', '0364', 6, '349.0000', 'XMAS10,LOYAL5', '25.00'],
  [88120421, 4410027, 13073, 'NO', '2026-12-22', 'Storgata 14', '0184', 5, '79.5000', 'XMAS10', '25.00'],
  [88120425, 4410030, 30237, 'NO', '2026-12-22', 'Kirkeveien 8B', '0364', 5, '79.5000', null, '25.00'],
  [88120427, 4410031, 45917, 'NO', '2026-12-22', 'Bryggen 5', '5003', 6, '1290.0000', 'XMAS10,LOYAL5', '25.00'],
  [88120428, 4410031, 45917, 'NO', '2026-12-22', 'Bryggen 5', '5003', 4, '2450.0000', 'LOYAL5', '25.00'],
  [88120431, 4410034, 39720, 'NO', '2026-12-22', 'Løkkeveien 51', '4008', 3, '620.0000', null, '25.00'],
  [88120433, 4410034, 39720, 'NO', '2026-12-22', 'Løkkeveien 51', '4008', 2, '1290.0000', 'XMAS10,LOYAL5', '25.00'],
  [88120436, 4410036, 32531, 'NO', '2026-12-22', 'Karl Johans gate 22', '0159', 6, '149.9000', 'XMAS10', '25.00'],
  [88120437, 4410037, 32437, 'NO', '2026-12-22', 'Elvegata 12', '4614', 2, '149.9000', 'LOYAL5', '25.00'],
  [88120438, 4410038, 46595, 'NO', '2026-12-22', 'Skippergata 7', '9008', 5, '25.0000', 'XMAS10', '25.00'],
  [88120441, 4410038, 46595, 'NO', '2026-12-22', 'Skippergata 7', '9008', 5, '149.9000', null, '25.00'],
  [88120442, 4410040, 55702, 'NO', '2026-12-22', 'Torggata 9', '2317', 6, '1290.0000', null, '25.00'],
  [88120445, 4410040, 55702, 'NO', '2026-12-22', 'Torggata 9', '2317', 6, '149.9000', 'XMAS10', '25.00'],
  [88120449, 4410042, 11499, 'NO', '2026-12-22', 'Skippergata 7', '9008', 4, '25.0000', null, '25.00'],
  [88120450, 4410044, 18497, 'NO', '2026-12-22', 'Ukjent', '99', 6, '4990.0000', 'LOYAL5', '25.00'],
  [88120454, 4410045, 20923, 'NO', '2026-12-22', 'Løkkeveien 51', '4008', 4, '399.0000', 'XMAS10,LOYAL5', '25.00'],
  [88120457, 4410045, 20923, 'NO', '2026-12-22', 'Løkkeveien 51', '4008', 4, '2450.0000', 'XMAS10', '25.00'],
  [88120461, 4410048, 34953, 'NO', '2026-12-22', 'Bryggen 5', '5003', 2, '79.5000', null, '25.00'],
  [88120463, 4410049, 10811, 'NO', '2026-12-22', 'Skippergata 7', '9008', 4, '79.5000', 'XMAS10', '25.00'],
  [88120466, 4410050, 37477, 'NO', '2026-12-22', 'Storgata 14', '0184', 5, '25.0000', 'XMAS10,LOYAL5', '25.00'],
  [88120469, 4410050, 37477, 'NO', '2026-12-22', 'Storgata 14', '0184', 6, '2450.0000', 'XMAS10,LOYAL5', '25.00']
]
/** Changed order lines of SE, the first 200 of part 4 of execution 1234. In the order of ORDER_COLUMNS. */
const SE_ROWS = (() => {
  const streets = [['Drottninggatan 14', '111 51'], ['Kungsgatan 3', '411 19'], ['Storgatan 22', '211 42'], ['Vasagatan 9', '722 15'], ['Hamngatan 31', '252 21'], ['Järntorget 2', '413 04'], ['Skolgatan 17', '903 27'], ['Sveavägen 48', '113 59']]
  return Array.from({ length: 200 }, (_, k) => { const [street, post] = streets[(k * 5 + (k >> 2)) % 8], order = 9918402 + Math.floor(k * 1.7); return [50412207 + k * 3 + k % 2, order, 41007 + order * 7 % 9100, 'SE', '2026-12-22', street, post, 1 + k * 3 % 6, ['249.0000', '129.0000', '1499.0000', '39.9000', '620.0000', '79.5000'][(k * 7 + 1) % 6], [null, 'XMAS10', null, 'LOYAL5', null, 'XMAS10,LOYAL5'][(k * 5) % 6], '25.00'] })
})()
/* ---- rows of tables that no walk names: written by hand first, then more of the same kind ---- */
/** A number below n that looks picked, and is the same every time. */
const pickOf = (k, n, salt = 0) => { let h = Math.imul(k + 1, 374761393) ^ Math.imul(salt + 7, 668265263); h = Math.imul(h ^ h >>> 13, 1274126177); return ((h ^ h >>> 16) >>> 0) % n }
/** Products of the shop: number, name, tax class, price. */
const GOODS = [['JK-2210-M', 'Wind jacket M', 'standard', '499.0000'], ['JK-2210-L', 'Wind jacket L', 'standard', '499.0000'], ['BO-0871-42', 'Hiking boot 42', 'standard', '1290.0000'], ['FD-1150', 'Oat biscuits', 'food', '39.9000'], ['SC-3302', 'Wool scarf', 'standard', '219.0000'], ['SC-0410', 'Knitted hat', 'standard', '89.0000'], ['GL-5521', 'Work gloves L', 'standard', '149.5000'], ['FD-1162', 'Rye crispbread', 'food', '24.9000'], ['JK-2215-S', 'Rain jacket S', 'standard', '749.0000'], ['BO-0874-40', 'Trail shoe 40', 'standard', '899.0000'], ['SC-3301', 'Cotton scarf', 'standard', '129.0000'], ['GL-5530', 'Mittens, child', 'standard', '119.0000'], ['FD-1201', 'Coffee, 500 g', 'food', '64.9000'], ['BO-0871-44', 'Hiking boot 44', 'standard', '1290.0000'], ['JK-2231-M', 'Fleece M', 'standard', '599.0000'], ['SC-0415', 'Headband', 'standard', '69.0000'],
  ['CM-1012', 'Coffee mug', 'standard', '79.5000'], ['DL-2075', 'Desk lamp', 'standard', '399.0000'], ['BL-1140', 'Wool blanket', 'standard', '349.0000'], ['NB-0905', 'Notebook A5', 'standard', '25.0000'], ['GC-3300', 'Garden chair', 'standard', '1290.0000'], ['BK-1830', 'Bread knife', 'standard', '149.9000'], ['RJ-4410', 'Rain poncho', 'standard', '620.0000'], ['OS-5120', 'Oak shelf', 'standard', '2450.0000'], ['GT-7700', 'Garden table', 'standard', '4990.0000'], ['BO-0902-38', 'Rubber boot 38', 'standard', '459.0000'], ['FD-1188', 'Dried apricots', 'food', '32.5000'], ['TP-1420', 'Tea pot', 'standard', '289.0000']]
const MORE_GOODS = [['JK', 'Down jacket', 1999], ['BO', 'Winter boot', 1590], ['GL', 'Ski gloves', 379], ['TR', 'Hiking trousers', 899], ['SW', 'Lambswool sweater', 749], ['SK', 'Wool socks', 119], ['SH', 'Linen shirt', 549], ['BA', 'Rucksack', 1190], ['TW', 'Bath towel', 179], ['BE', 'Duvet cover', 459], ['LA', 'Table lamp', 649], ['KN', 'Paring knife', 229], ['PN', 'Cast iron pan', 799], ['BT', 'Steel bottle', 249], ['CA', 'Camping chair', 429], ['TE', 'Two-man tent', 2790]], GOOD_KINDS = ['S', 'M', 'L', 'XL', 'blue', 'grey', 'green']
const goodOf = k => { if (k < GOODS.length) return GOODS[k]; const n = k - GOODS.length, style = Math.floor(n / 3), [code, name, price] = MORE_GOODS[pickOf(style, 16, 1)], kind = GOOD_KINDS[(pickOf(style, 7, 2) + n % 3) % 7]; return [`${code}-${6010 + style * 7 + pickOf(style, 5, 3)}-${kind.slice(0, 2).toUpperCase()}`, `${name} ${kind}`, 'standard', (price + pickOf(style, 9, 4) * 20).toFixed(4)] }
/** Who buys: number, name, country, street, city, postal code. */
const SHOPPERS = [[10000, 'Ida Berg', 'NO', 'Storgata 14', 'Oslo', '0184'], [24817, 'Olav Moen', 'NO', 'Bryggen 5', 'Bergen', '5003'], [31562, 'Sara Lie', 'NO', 'Kongens gate 9', 'Trondheim', '7011'], [18340, 'Nils Dahl', 'NO', 'Løkkeveien 51', 'Stavanger', '4008'], [42905, 'Amir Hosseini', 'NO', 'Kirkeveien 8B', 'Oslo', '0364'], [37128, 'Anna Lindqvist', 'SE', 'Kungsgatan 22', 'Göteborg', '41119'], [12776, 'Eva Strand', 'NO', 'Skippergata 7', 'Tromsø', '9008'], [15894, 'Mette Kjær', 'DK', 'Vesterbrogade 118', 'København', '1620'], [29043, 'Johan Ek', 'SE', 'Sveavägen 71', 'Stockholm', '11350'], [21659, 'Lars Holm', 'NO', 'Torggata 9', 'Hamar', '2317'], [33271, 'Søren Holst', 'DK', 'Søndergade 4', 'Aarhus', '8000'], [40187, 'Kristin Aas', 'NO', 'Elvegata 12', 'Kristiansand', '4614']]
const SHOP_PLACES = { NO: [['Markveien 35', 'Oslo', '0554'], ['Strandgaten 18', 'Bergen', '5013'], ['Nedre Elvehavn 2', 'Trondheim', '7013'], ['Storgata 88', 'Lillehammer', '2609'], ['Sjøgata 31', 'Bodø', '8006'], ['Kongsgård allé 20', 'Kristiansand', '4631'], ['Kirkegata 40', 'Stavanger', '4006'], ['Bogstadveien 7', 'Oslo', '0355']], SE: [['Östra Förstadsgatan 9', 'Malmö', '21131'], ['Stora gatan 16', 'Västerås', '72212'], ['Skolgatan 3', 'Umeå', '90325'], ['Linnégatan 28', 'Göteborg', '41304'], ['Hamngatan 31', 'Stockholm', '11147']], DK: [['Algade 27', 'Aalborg', '9000'], ['Kongensgade 63', 'Odense', '5000'], ['Østergade 12', 'København', '1100'], ['Jægergårdsgade 41', 'Aarhus', '8000']] }
const SHOP_NAMES = { NO: [['Kari', 'Henrik', 'Marte', 'Jonas', 'Nora', 'Lin', 'Tor', 'Silje', 'Erik'], ['Hauge', 'Wiik', 'Vik', 'Solli', 'Zhao', 'Haugen', 'Bakke', 'Nygård', 'Lund', 'Rasmussen', 'Tangen']], SE: [['Maja', 'Per', 'Karin', 'Oskar', 'Elin', 'Hugo', 'Sofia'], ['Nyström', 'Åberg', 'Falk', 'Sandberg', 'Lindgren', 'Wallin', 'Sjöberg', 'Ekström']], DK: [['Freja', 'Tobias', 'Camilla', 'Rasmus', 'Ida', 'Mads', 'Lærke'], ['Winther', 'Krogh', 'Bruun', 'Friis', 'Toft', 'Nørgaard', 'Bach', 'Skov']] }
const shopperOf = k => { if (k < SHOPPERS.length) return SHOPPERS[k]; const land = ['NO', 'NO', 'SE', 'NO', 'DK', 'SE', 'NO'][pickOf(k, 7, 1)], of = (list, salt) => list[pickOf(k, list.length, salt)]; return [10240 + pickOf(k, 47000, 2), `${of(SHOP_NAMES[land][0], 3)} ${of(SHOP_NAMES[land][1], 4)}`, land, ...of(SHOP_PLACES[land], 5)] }
/** Firms that buy on account: name and country. */
const FIRMS = [['Fjord Hotell AS', 'NO'], ['Göta Sportartiklar AB', 'SE'], ['Lie Bakeri', 'NO'], ['Moen Kontor AS', 'NO'], ['Café Strandvejen ApS', 'DK'], ['Nordlys Bygg AS', 'NO'], ['Berg Transport AS', 'NO'], ['Vika Blomster', 'NO'], ['Åbergs Snickeri AB', 'SE'], ['Solli Regnskap AS', 'NO'], ['Skagen Fisk A/S', 'DK'], ['Dahl & Sønner', 'NO'], ['Hansen Sport AS', 'NO'], ['Umeå Kontorsvaror AB', 'SE'], ['Hotel Lillebælt A/S', 'DK'], ['Hamar Trykkeri AS', 'NO']]
const firmOf = k => { if (k < FIRMS.length) return FIRMS[k]; const land = ['NO', 'SE', 'NO', 'DK', 'NO'][pickOf(k, 5, 6)], names = SHOP_NAMES[land][1]; return [`${names[pickOf(k, names.length, 7)]} ${{ NO: ['Bygg AS', 'Hotell', 'Regnskap AS', 'Elektro AS', 'Interiør'], SE: ['Bygg AB', 'Livs AB', 'Kontor AB', 'Bageri'], DK: ['Byg ApS', 'Handel A/S', 'Tømrer ApS', 'Bageri'] }[land][pickOf(k, 4, 8)]}`, land] }
/** What lies in stock: warehouse, product, how much, shelf, time of the count. */
const SHELVES = [['OSL-2', 0, 118, 'A1-01', '40:11.203'], ['OSL-2', 1, 43, 'A1-02', '40:58.640'], ['GOT-1', 2, 7, 'C4-11', '41:07.137'], ['OSL-2', 3, 1440, 'F2-03', '41:35.902'], ['OSL-2', 4, 64, 'B7-02', '42:16.548'], ['GOT-1', 5, 212, 'B1-08', '42:51.076'], ['OSL-2', 6, 308, 'D3-04', '43:20.411'], ['OSL-2', 7, 926, 'F2-05', '43:44.959'], ['GOT-1', 8, 17, 'C1-02', '44:39.310'], ['OSL-2', 9, 21, 'C9-06', '45:02.685'], ['OSL-2', 10, 0, 'B7-04', '45:48.220'], ['GOT-1', 11, 1184, 'D3-09', '46:13.057'], ['OSL-2', 12, 2263, 'F1-01', '46:40.733'], ['OSL-2', 13, 5, 'C4-12', '47:29.164'], ['GOT-1', 14, 39, 'A2-07', '47:55.806'], ['OSL-2', 15, 88, 'B7-09', '48:31.492']]
const shelfOf = k => { const [wh, g, n, bin, at] = k < 16 ? SHELVES[k] : [pickOf(k, 3, 1) ? 'OSL-2' : 'GOT-1', k, pickOf(k, 6, 2) ? 1 + pickOf(k, 190, 3) : 400 + pickOf(k, 1900, 4), `${'ABCDF'[pickOf(k, 5, 5)]}${1 + pickOf(k, 9, 6)}-${String(1 + pickOf(k, 12, 7)).padStart(2, '0')}`, `${49 + Math.floor((k - 16) / 5)}:${String((k - 16) % 5 * 12 + pickOf(k, 11, 8)).padStart(2, '0')}.${String(pickOf(k, 1000, 9)).padStart(3, '0')}`]; return { wh, sku: goodOf(g)[0], n, bin, at } }
/** The two lines of SE that execution 57 set aside on this computer, in the order of ORDER_COLUMNS. */
const SE_ASIDE_57 = [[50411903, 9918214, 21188, 'SE', '2026-12-22', 'Drottninggatan 40', '1122', 2, '399.0000', null, '25.00'], [50411977, 9918260, 30455, 'SE', '2026-12-22', 'Kungsgatan 3', '4111', 1, '129.0000', 'XMAS10', '25.00']]
/** What PostalCodes.Problem says about a code of Norway: problemOf(null), problemOf('99'). '' is fine. */
const problemOf = code => !code ? 'The postal code is empty' : /^\d{4}$/.test(code) ? '' : `A postal code in Norway has 4 digits. This one has ${code.length}`
/** The 12 order lines that 1234 set aside in NO: {id, code (null is empty), part, line (in rejects/NO-1.csv), customer, order, reason}. 6 have 5 digits, 3 have 3, 1 has 2, 2 are empty. */
const BAD_ROWS_NO = [['88127316', null, 1, 97, 36118], ['88129903', '01501', 1, 214, 26112], ['88120450', '99', 2, 39, 18497], ['88136002', '500', 4, 902, 31203], ['88140358', '03640', 4, 1377, 44811], ['88141190', '50031', 4, 1460, 12043], ['88150771', '184', 5, 2388, 20908], ['88131417', '461', 6, 361, 39005], ['88160644', '90080', 6, 3376, 15469], ['88133871', '23170', 7, 588, 52110], ['88165209', null, 8, 3831, 28015], ['88171120', '01590', 8, 4417, 11599]].map(([id, code, part, line, customer]) => ({ id, code, part, line, customer, order: id === '88120450' ? 4410044 : 4410034 + (Number(id) - 88120433 >> 1), file: `rejects/NO-${part}.csv`, reason: problemOf(code) }))
/** Columns that Price line and Clean address add: 13 in all go to the table. */
/** What a step adds to each row it sets aside. */
const ERROR_COLUMNS = [['ErrorStep', 'nvarchar(100)'], ['ErrorColumn', 'nvarchar(128)'], ['ErrorReason', 'nvarchar(400)'], ['ErrorValue', 'nvarchar(4000)']]
const PRICED_COLUMNS = [...ORDER_COLUMNS, ['NetAmount', 'decimal(19,2)'], ['Region', 'nvarchar(40)']]
/** dbo.OrderLine in Warehouse: the 13 that the merge fills, and 2 that the table fills by itself. key: OrderLineId. */
const ORDERLINE_COLUMNS = [...PRICED_COLUMNS, ['CreatedAt', 'datetime2(3)', 'sysutcdatetime()'], ['DeletedAt', 'datetime2(3)', 'NULL']]
/** When the columns of dbo.OrderLine were read for load-orders. */
const ORDERLINE_READ = '14 December 10:22'
/** dbo.SalesLines on SALES01, the view that "Read sales" of full-load-sales reads: 16 columns. */
const SALESLINES_COLUMNS = [['OrderLineId', 'bigint'], ['OrderId', 'bigint'], ['LineNumber', 'int'], ['CustomerId', 'int'], ['CountryCode', 'char(2)'], ['OrderDate', 'date'], ['ShipName', 'nvarchar(100)'], ['ShipAddress', 'nvarchar(200)'], ['City', 'nvarchar(60)'], ['PostalCode', 'nvarchar(10)'], ['Email', 'nvarchar(254)'], ['Sku', 'nvarchar(20)'], ['TaxClass', 'varchar(10)'], ['Quantity', 'int'], ['UnitPrice', 'decimal(19,4)'], ['DiscountCodes', 'nvarchar(100)']]
/** The file that finance 42 adds: it asks the bank whether a batch was posted, so an unknown result settles itself. */
const FIND_SETTLEMENT = { name: 'find-settlement.sql', path: 'finance/settlement/find-settlement.sql', release: 42, connection: 'bank', table: 'dbo.SettlementBatch' }
/** dbo.Invoice, stg.Invoice and the files of landing/invoices have the same 8 columns. */
const INVOICE_COLUMNS = [['InvoiceNo', 'nvarchar(20)'], ['LineNumber', 'int'], ['SupplierNo', 'nvarchar(10)'], ['Sku', 'nvarchar(20)'], ['Quantity', 'int'], ['Amount', 'decimal(9,2)'], ['InvoiceDate', 'date'], ['Comment', 'nvarchar(200)']]
/** "Load into staging" of import-invoices, as its file has it. */
const LOAD_STAGING_KDL = `dataflow staging id=d2v6m {
  title "Load into staging"
  after empty on=success
  step read tool=file.read id=s3b7q {
    title "Read the file"
    connection landing
    path from=file.Path
    separator ";"
    decimal-mark ","
    header line=1
${INVOICE_COLUMNS.map(([n, ty]) => `    column ${n} type=${/\(/.test(ty) ? `"${ty}"` : ty}${n === 'InvoiceDate' ? ' format="dd.MM.yyyy"' : ''}`).join('\n')}
  }
  step sup tool=rows.lookup id=s3n8d {
    title "Look up the supplier"
    in rows from=read.rows
    connection warehouse
    table "dbo.Supplier"
    match SupplierNo
    add SupplierAddress from=Address
    add PostalCode
    no-match empty
  }
  step clean call="../shared/clean-address.blueprint" ref=b9q3tz id=s7d1w {
    title "Clean supplier address"
    in rows from=sup.rows
    map Address from=SupplierAddress
    set default-country "NO"
  }
  step write tool=sql.write id=s8h2z {
    title "Fill stg.Invoice"
    in rows from=clean.good
    connection warehouse
    target "stg.Invoice"
    mode add
  }
} // staging
`
/** What "Merge order lines" sends, one statement for each batch. */
const MERGE_SQL = `MERGE dbo.OrderLine WITH (HOLDLOCK) AS t
USING (
    SELECT OrderLineId, OrderId, CustomerId, CountryCode, OrderDate, ShipAddress, PostalCode,
           Quantity, UnitPrice, DiscountCodes, TaxRate, NetAmount, Region
    FROM OPENJSON(@rows) WITH (
        OrderLineId bigint, OrderId bigint, CustomerId int, CountryCode char(2), OrderDate date,
        ShipAddress nvarchar(200), PostalCode nvarchar(10), Quantity int, UnitPrice decimal(19,4),
        DiscountCodes nvarchar(100), TaxRate decimal(5,2), NetAmount decimal(19,2), Region nvarchar(40))
) AS s ON t.OrderLineId = s.OrderLineId
WHEN MATCHED THEN UPDATE SET
    OrderId = s.OrderId, CustomerId = s.CustomerId, CountryCode = s.CountryCode, OrderDate = s.OrderDate,
    ShipAddress = s.ShipAddress, PostalCode = s.PostalCode, Quantity = s.Quantity, UnitPrice = s.UnitPrice,
    DiscountCodes = s.DiscountCodes, TaxRate = s.TaxRate, NetAmount = s.NetAmount, Region = s.Region
WHEN NOT MATCHED BY TARGET THEN
    INSERT (OrderLineId, OrderId, CustomerId, CountryCode, OrderDate, ShipAddress, PostalCode,
            Quantity, UnitPrice, DiscountCodes, TaxRate, NetAmount, Region)
    VALUES (s.OrderLineId, s.OrderId, s.CustomerId, s.CountryCode, s.OrderDate, s.ShipAddress, s.PostalCode,
            s.Quantity, s.UnitPrice, s.DiscountCodes, s.TaxRate, s.NetAmount, s.Region);
`
/** What the check of finance finds. The first two are the "2 warnings" of the status bar. The error comes only when Jonas's change of the rule (d27e6b8, today 07:51) has been pulled. */
const FINDINGS = [
  { sev: 'Warning', rule: 'load-error-path', msg: '"Merge order lines" has no error output connected. A bad row stops the load.', graph: 'load-orders', step: 'load', name: 'Merge order lines' },
  { sev: 'Warning', rule: 'step-names', msg: '"now" is a short name. A name of 4 letters or more reads better in C#.', graph: 'load-orders', step: 'now', name: 'How far can we go?' },
  { sev: 'Error', rule: 'no-whole-delete', msg: 'This removes every row of stg.Invoice.', graph: 'import-invoices', step: 'clear', name: 'Empty stg.Invoice, in Finally', pulled: true }
]
/** Whether the changed rule is here and has run: after the pull is allowed, or when somebody ran it. */
const ruleRan = () => !!(WORK.rule || WORK.git.pull && WORK.git.allowed)
/** The reason that was written in import-invoices, on the page of the rules or on its graph, so that the changed rule leaves its step alone. */
const ruleWhy = () => { const f = FINDINGS.find(x => x.pulled), e = EDITS.get(GRAPH_FACTS[f.graph].file)?.e; return WORK.ruleOk || (e?.ignored || []).includes(f.msg) && e.ignoredWhy?.[f.msg] || '' }
/** What the pull brought that is still to be allowed. A rule that somebody ran is allowed by that. */
const leftToAllow = () => !WORK.git.pull || WORK.git.allowed ? 0 : WORK.rule ? 1 : 2
/** The mail lost a value in the merge that goes on, until shell/merge has repaired it. */
const mergeProblems = () => WORK.git.merging && !WORK.git.mended ? [{ project: 'finance', graph: 'load-orders', path: 'git:merge load-orders.graph', sev: 'Error', msg: 'For each region has no result "loaded". Mateo renamed it to rowsLoaded.', where: 'Mail the data team, Text', from: 'C#', go: 'shell/merge?q=r' }] : []
/** A C# file with an error stops each Function and Blueprint that names it, as a deleted one does. The graphs that call those come with usedProblems(). */
const brokenCs = () => Object.entries(USERS).flatMap(([used, list]) => { const no = /\.cs$/.test(used) && (WORK.live.get(pathNow(used)) || []).find(p => p.sev === 'Error'); return !no ? [] : list.filter(u => /\.(function|blueprint)$/.test(u[0])).map(u => { const f = fileNamed(pathNow(u[0])); return f && { project: f.project, graph: f.name.replace(/\.\w+$/, ''), path: f.path, sev: 'Error', msg: `${pathNow(used).split('/').pop()}: ${no.msg}`, where: u[1], step: u[2] || '', from: 'C#', go: no.go || f.go, gone: true } }) })
/** A step that calls a Script made here says itself that the file is gone, so it is left out here. */
/** What a deleted file leaves behind: an error in each file that still names it, until the delete is undone or the file is there again. */
const goneProblems = path => [...new Set(WORK.ops.filter(o => o.from && !o.to && !REPO_FILES.some(f => f.path === o.from) || o.made && !o.made[1]).map(o => o.g))].flatMap(g => g.changes[2].filter(c => c[4] !== 'script').map(([at, place]) => { const f = fileNamed(pathNow(at)), name = g.s.what.split('/').pop(), step = USERS[pathFirst(g.s.what)]?.find(u => pathNow(u[0]) === f?.path && u[1] === place)?.[2] || ''; return f && { project: f.project, graph: f.name.replace('.graph', ''), path: f.path, sev: 'Error', msg: `${name} is deleted, and this names it.`, where: place, step, from: 'Rune', go: f.kind === 'graph' && f.go ? `${f.go}${f.go.includes('?') ? '&' : '?'}${step ? `sel=${step}&` : ''}low=problems` : f.go, gone: true } })).concat(brokenCs()).filter(p => p && (!path || p.path === path))
/** Why a Function, a Blueprint or a C# file does not build now: a reason and the page that shows it, or nothing. The reason can be in a file that it uses. */
const cannotBuild = (path, seen = []) => {
  if (seen.includes(path)) return; const f = REPO_FILES.find(x => x.path === path); if (!f || !/\.(function|blueprint|cs)$/.test(path)) return
  const own = goneProblems(path)[0] || (WORK.live.get(path) || []).find(p => p.sev === 'Error'); if (own) return { msg: own.msg.replace(/\.$/, ''), go: own.go || f.go }
  const says = pathNow('finance/orders/price-line.function') === path && PANELS.priceErr?.(); if (says) return { msg: says, go: f.go }
  for (const [used, list] of Object.entries(USERS)) if (list.some(u => pathNow(u[0]) === path)) { const no = cannotBuild(pathNow(used), [...seen, path]); if (no) return { ...no, msg: `${pathNow(used).split('/').pop()}: ${no.msg}` } }
}
/** The graphs that cannot run because a Function or a Blueprint they use does not build. */
const usedProblems = path => Object.entries(USERS).flatMap(([used, list]) => {
  const mine = list.filter(u => /\.graph$/.test(u[0]) && (!path || pathNow(u[0]) === path)), no = mine.length && cannotBuild(pathNow(used)); if (!no) return []
  return mine.map(u => { const f = fileNamed(pathNow(u[0])); return f && { project: f.project, graph: f.name.replace('.graph', ''), path: f.path, sev: 'Error', msg: `${pathNow(used).split('/').pop()} does not build. ${no.msg}`, where: u[1], step: u[2], from: 'Rune', go: no.go, gone: true, fix: ['Open it', { go: no.go }] } }).filter(Boolean)
})
/** Why what a test runs does not build now, or nothing: then the test cannot run. */
const noBuildOf = of => { const at = pathNow({ 'price-line': 'finance/orders/price-line.function', 'clean-address': 'finance/shared/clean-address.blueprint', 'load-orders': 'finance/orders/load-orders.graph' }[of] || ''), no = !at ? undefined : /\.graph$/.test(at) ? [...goneProblems(at), ...usedProblems(at)][0] : cannotBuild(at); return no?.msg.replace(/\.$/, '') }
/** What stands in the files nobody has opened: [project, graph, severity, text, step, from, page]. A file that was opened counts as it is now, see repoProblems() of app.js. */
const standingProblems = () => [
  ...FINDINGS.filter(f => !f.pulled || ruleRan() && !WORK.ruleOk).map(f => ['finance', f.graph, f.sev, f.msg, f.name, 'rule ' + f.rule, { load: 'graph/canvas?sel=load&low=problems', now: 'graph/canvas?sel=now&low=problems', clear: 'graph/for-each?sel=clear&low=problems' }[f.step]]),
  ['finance', 'import-invoices', 'Suggestion', 'Empty, load and publish belong together. Run all of it again on a retry?', 'For each file', 'Rune', 'graph/for-each?sel=file&low=problems'],
  ['finance', 'import-invoices', 'Warning', 'Nobody connected the output "rejected" of Clean supplier address. Its rows end there.', 'Clean supplier address', 'build', 'graph/for-each?sel=clean&low=problems'],
  ['finance', 'full-load-sales', 'Warning', 'Nobody connected the output "rejected" of Clean address. Its rows end there.', 'Clean address', 'build', 'graph/sequence?sel=clean&low=problems'],
  ['finance', 'full-load-sales', 'Not checked', 'Its SQL is put together while the graph runs, so rules cannot read it.', 'Switch in month', 'rules', 'graph/sequence?sel=switch&low=problems'],
  ['logistics', 'stage-stock', 'Not checked', 'The table name is C#, so rules cannot read it.', 'Clear old rows', 'rules', 'graph/branches?g=stock&low=problems']
].map(([project, graph, sev, msg, where, from, go]) => ({ project, graph, path: GRAPH_FACTS[graph].file, sev, msg, where, from, go }))
/** The error of 1234, as SQL Server says it. */
const MSG_1105 = errorText(1105)

/* ---- parameters of the projects ---- */
/**
 * Every parameter, once: project, name, type, default, at {dev, test, prod, us} where an environment has its own value, range, used (by which graphs), changed (who set the value of Production), wait (live only with that release), is (set for an address: a new one needs one approval).
 * paramsOf('finance') gives those of one project, paramValue('batchSize', 'prod') is '10000'.
 */
const PARAMETERS = [
  ['finance', 'batchSize', 'int', '1000', { test: '5000', prod: '10000' }, 'load-orders, full-load-sales', { range: '100 to 100000', changed: 'Goes live with finance 41', wait: 'finance 41' }], ['finance', 'regions', 'list<string>', 'NO, SE, DK', { us: 'US' }, 'load-orders'], ['finance', 'closeDay', 'int', '5', {}, 'close-month, open-month, post-accruals', { range: '1 to 28' }], ['finance', 'keepRejectsDays', 'int', '30', { test: '7', prod: '90' }, 'import-invoices, load-iban'],
  ['finance', 'taxTable', 'string', 'dbo.TaxRate', {}, 'vat-return'], ['finance', 'oldLedger', 'address', 'LEDGER2', {}, ''], ['finance', 'rejectFolder', 'string', 'rejects-local', { dev: 'rejects', test: 'rejects', prod: 'rejects', us: 'rejects' }, '3 graphs', { changed: 'Mateo Silva, 12 Oct' }], ['finance', 'fullLoadParts', 'int', '8', { prod: '16' }, 'full-load-sales', { changed: 'Aisha Khan, 27 Nov' }],
  ['finance', 'invoiceFolder', 'string', 'invoices', {}, 'import-invoices'], ['finance', 'settleCutoff', 'time', '22:00', { prod: '23:30', us: '18:00' }, 'settle-cards', { changed: 'Aisha Khan, 2 Dec' }], ['finance', 'currency', 'string', 'NOK', { us: 'USD' }, '5 graphs'], ['finance', 'keepInvoicesFor', 'TimeSpan', '90 days', { dev: '7 days', test: '7 days' }, 'import-invoices'], ['finance', 'tellFinance', 'address', 'data-team@acme.example', { prod: 'finance-ops@acme.example', us: 'finance-us@acme.example' }, 'settle-cards', { changed: 'Mateo Silva, 1 Dec' }],
  ['logistics', 'stockSites', 'list<string>', 'OSL, STO', { prod: 'OSL, STO, CPH, HEL', test: 'OSL', us: 'NYC, CHI' }, 'stage-stock', { changed: 'Mateo Silva, 9 Dec' }], ['logistics', 'stageParts', 'int', '4', { prod: '12' }, 'stage-stock, stage-deps', { changed: 'Aisha Khan, 9 Dec' }], ['logistics', 'keepStageDays', 'int', '7', { prod: '30' }, '3 graphs', { changed: 'Mateo Silva, 9 Dec' }], ['logistics', 'carriers', 'list<string>', 'Nordpost', { prod: 'Nordpost, Fjord Freight', us: 'Nordpost' }, 'track-parcels', { changed: 'Mateo Silva, 6 Oct' }],
  ['logistics', 'maxParcelAge', 'TimeSpan', '14 days', {}, 'track-parcels'], ['logistics', 'answerWithin', 'TimeSpan', '1 hour', {}, 'track-parcels'], ['logistics', 'dockDoors', 'int', '6', { prod: '24', us: '18' }, 'stage-combo', { changed: 'Mateo Silva, 9 Dec' }],
  ['customers', 'loyaltyPage', 'int', '200', { prod: '500' }, 'sync-loyalty', { changed: 'Aisha Khan, 1 Dec' }], ['customers', 'partnerList', 'string', 'partners-test', { prod: 'partners', us: 'partners-us' }, 'export-partners', { changed: 'Mateo Silva, 14 Aug' }], ['customers', 'exportFolder', 'string', '/outbound', {}, 'export-partners'], ['customers', 'maxMissing', 'decimal', '0.5', { prod: '0.1' }, 'check-customers', { changed: 'Aisha Khan, 1 Dec' }],
  ['customers', 'freshWithin', 'TimeSpan', '26 hours', {}, 'check-customers'], ['customers', 'loyaltyTiers', 'int', '4', {}, 'sync-loyalty'], ['customers', 'sendExports', 'bool', 'false', { prod: 'true' }, 'export-partners', { changed: 'Mateo Silva, 14 Aug' }], ['customers', 'tellCustomers', 'address', 'data-team@acme.example', {}, 'check-customers'],
  ['platform-ops', 'healthUrl', 'address', 'https://shop.acme.example/health', {}, 'roll-out-shop'], ['platform-ops', 'healthWait', 'TimeSpan', '30 s', { prod: '5 min', us: '5 min' }, 'roll-out-shop', { changed: 'Mateo Silva, 9 Dec' }], ['platform-ops', 'keepVersions', 'int', '2', { prod: '3', us: '3' }, 'roll-out-shop', { changed: 'Mateo Silva, 9 Dec' }], ['platform-ops', 'restartAfter', 'time', '03:00', {}, 'patch-hosts']
].map(([project, name, type, def, at, used, o]) => ({ project, name, type, default: def, at, used, range: '', changed: '', wait: '', is: type === 'address' ? type : undefined, ...o }))
const paramsOf = project => PARAMETERS.filter(p => p.project === project)
const paramValue = (name, where = 'prod') => { const p = PARAMETERS.find(x => x.name === name); return p ? p.at[where] ?? p.default : '' }

/* ---- what may be done during the story, after 08:42 ---- */
/**
 * One list of acts. at: when. needs, alerts: the rows of NEEDS and ALERTS it settles. running, waiting: how many more or fewer there are then, or a number that is set with runningNow. releases: what stands beside Releases.
 * A screen that shows an act as done marks it. From then on every other screen counts with it, until a state is opened by address.
 */
const ACTS = {
  settle: { at: '08:43', needs: ['1238'], alerts: ['unk'], waiting: -1 }, partners: { at: '08:43', needs: ['1240'], running: 1, waiting: -1 }, track: { at: '08:43', running: 1, waiting: -1 }, patch: { at: '08:43', needs: ['1250'], running: 1, waiting: -1 }, refuse: { at: '08:43', needs: ['1250'], waiting: -1 }, fresh: { at: '08:42', needs: ['1234'] }, ask: { at: '08:44' }, withdraw: { at: '08:43', needs: ['f41'], releases: '' }, leave: { at: '08:43' },
  approve: { at: '08:44', needs: ['f41'], releases: '' }, fix: { at: '08:44' }, goback: { at: '08:44', get needs() { return heldNow('finance') ? ['f41'] : [] } }, orders: { at: '08:46', needs: ['1234'], running: 1 }, address: { at: '08:46' }, retried: { get at() { return retryWay().top ? '08:51' : '08:49' }, needs: ['1234'], alerts: ['fail'], runningNow: 1 },
  ...Object.fromEntries([1238, 1240, 1250, 1257].map(no => ['stop' + no, { at: '08:42', needs: no === 1257 || no === 1238 ? [] : [String(no)], waiting: -1 }])), stop1260: { at: '08:42', full: '08:42:12' }, stop1261: { at: '08:42' },
  // Approved for later, sent back, a second release that waits, two starts that are left out, and what else a person did on one page that others show.
  patchlater: { at: '08:43', needs: ['1250'] }, sendback: { at: '08:44', needs: ['f41'] }, submit43: { at: '08:43' }, live43: { at: '08:45', after: 'submit43', needs: ['f41', 'f43'] }, back43: { at: '08:45', after: 'submit43', needs: ['f43'] }, gone43: { at: '08:44', after: 'submit43', needs: ['f43'] }, book: { at: '08:44', needs: ['f41'] }, skip91: { at: '08:42' }, skip92: { at: '08:42' }, backuptest: { at: '08:53' }, nginx: { at: '08:43', needs: ['hosts'], alerts: ['hosts'] }, out1260: { at: '08:45' }, check1260: { at: '08:44' }, limit1260: { at: '08:44' },
  // web-06 of 1260: a person said that its restart is done, or that it must be sent again, or the look settled it.
  web6: { at: '08:48', needs: ['w6'] }, web6again: { at: '08:48', needs: ['w6'] }, web6look: { at: '08:49', needs: ['w6'] }, web6still: { at: '08:47' }
}
ACTS.retried.after = 'orders'; ACTS.backupnow = { at: '08:45' }; ACTS.stop1263 = { at: '08:46', after: 'orders' }
/** Which acts a state shows as done. */
const ACTS_SHOWN = {
  'runs/live': s => s.gone === '1261' ? ['stop1261'] : s.no && s.no !== '1263' ? s.no === '1264' ? ['orders', 'stop1263'] : [] : [...s.rel === '41' ? ['approve'] : s.rel === '42' ? ['fix'] : [], 'orders', ...s.stopped ? ['stop1263'] : Number(s.t) < 149 || !s.t ? [] : ['retried']], 'runs/retry': s => s.x === '1263' ? ['orders', 'stop1263'] : [], 'runs/retry-fixed': s => s.fix === 'bank' ? ['fix'] : ['approve'],
  'runs/tonight': s => (s.did || '').split(',').flatMap(k => ({ orders: ['orders'], settle: ['settle'], partners: ['partners'], rel: ['approve'], patch: [{ no: 'refuse', later: 'patchlater' }[s.answered] || 'patch'] })[k] || []),
  'runs/unknown': s => s.settled === '1' || s.by === '1' ? ['settle'] : [], 'runs/queue': s => [...(s.gone || '').split(',').filter(Boolean).map(no => 'stop' + no), ...s.many ? [] : (s.skip === '1' ? '91' : s.skip || '').split(',').filter(Boolean).map(n => 'skip' + n)], 'runs/waiting': s => s.gone && s.kind !== 'time' ? ['stop' + { partners: 1240, patch: 1250, track: 1257 }[s.kind || 'partners']] : s.on2 ? { track: ['track'], time: [] }[s.kind] || ['partners'] : s.kind === 'patch' && s.answered ? [{ no: 'refuse', later: 'patchlater' }[s.answered] || 'patch'] : [],
  'jobs/job': s => s.case === 'retried' ? ['orders', 'retried'] : [], 'servers/access': s => s.gone ? ['leave'] : [], 'servers/secrets': s => s.gone ? ['leave'] : [], 'servers/sign-in-again': s => s.sg === 'gone' ? ['withdraw'] : [],
  'hosts/rollout-live': s => ['stopped', 'stopping'].includes(s.x) || s.no === '1268' && s.only === '4' ? ['stop1260'] : { out: ['out1260'], check: ['check1260'], limit: ['limit1260'], on: ['web6'], again: ['web6again'] }[s.x] || (s.no === '1266' ? ['out1260'] : s.no === '1265' && s.fix && s.p === '1' ? ['nginx'] : []),
  'hosts/unknown-host': s => s.kind ? [] : s.done ? ['web6'] : ['up', 'reboot'].includes(s.look) ? ['web6still', 'web6look'] : s.look === 'still' ? ['web6still'] : [],
  'hosts/run-on-some': s => s.at === 'd' ? ['out1260'] : [], 'hosts/versions': s => s.at === 'stop' ? ['stop1260'] : [], 'hosts/drift': s => s.diff === 'fixed' ? ['nginx'] : [],
  'servers/deploy': s => s.cm || s.case === 'tests' ? ['prep', 'build'].includes(s.st) ? [] : ['submit43', ...{ live: ['live43'], back: ['back43'], gone: ['gone43'] }[s.st] || []] : s.case === 'mail' ? s.st === 'live' && (s.conn || 'mail') === 'mail' ? ['address'] : [] : s.case === 'hot' ? s.st === 'live' ? ['fix'] : [] : s.case === 'logistics' ? [] : [...s.case === 'fix' ? ['fix'] : [], ...{ live: ['approve'], back: ['sendback'], gone: ['withdraw'], book: ['book'] }[s.st] || []], 'servers/releases': s => s.held ? ['goback'] : s.fix ? ['fix'] : [],
  'servers/backup': s => [...s.tested ? ['backuptest'] : [], ...SAVED.get('backup now')?.done ? ['backupnow'] : []],
  'servers/environment': s => ['mail', 'done'].includes(s.pend) ? ['ask'] : [], 'servers/connection': s => ['mail', 'done'].includes(s.pend) ? ['ask'] : [], 'runs/executions': s => [...(s.gone || '').split(',').filter(Boolean).map(no => 'stop' + no), ...s.after === '1' ? ['orders', 'retried'] : s.fresh ? ['fresh'] : []],
  'runs/execution': s => s.after === '1' ? ['orders', 'retried'] : s.canceled ? ['fresh'] : [],
  ...Object.fromEntries([ 'runs/execution-timeline', 'runs/compare', 'runs/saved-values', 'insight/loads'].map(id => [id, s => s.after === '1' || id === 'runs/compare' && s.one === '1' ? ['orders', 'retried'] : []]))
}
/**
 * Starts by hand. beginRun() notes one and gives its number; worldNow() puts it, and whatever ACTS say was done, into JOBS, EXECS and TEST_RUNS, so every list, page, count and search tells the same.
 * A start by hand: {no, job, who, at, test, values: [[name, value]], note, stopped}. Its page is runs/execution?x=<no>.
 */
const handAll = () => SAVED.get('jobs/acted')?.hand || [], handRun = no => handAll().find(r => r.no === Number(no)), nowTime = () => (typeof clockNow !== 'undefined' && clockNow?.time) || '08:42'
/** The numbers that are taken, also by starts that the list does not show at this moment. */
const takenNos = () => [...EXECS.map(e => e[0]), ...handAll().filter(r => !r.test).map(r => r.no), ...Object.values(SAVED.get('held starts') || {}).map(h => h.no), ...Object.values(SAVED.get('after runs') || {}), SAVED.get('day no') || 0]
const nextHand = test => test ? 248 + handAll().filter(r => r.test).length : Math.max(1263, ...takenNos()) + 1
/** A screen with an execution of its own gives {no, at, go}: its number, when it began and its page. */
function beginRun(r) { if (r.no && handRun(r.no)) return r.no; r = { project: r.test ? undefined : jobNamed(r.job)?.[7], ...r }; const had = SAVED.get('jobs/acted') || {}, no = r.no || nextHand(r.test); SAVED.set('jobs/acted', { ...had, ...r.drop ? { dropped: 1 } : {}, hand: [...handAll(), { ...r, no, at: r.at || tickAt(nowTime() + ':31'), on: r.test ? '' : { 'Sync loyalty': 'edge-01', 'Export partners': 'edge-01', 'Month-end sales': 'etl-big-01' }[r.job] || (['prod-01', 'prod-02', 'prod-03'].includes(workerOf(no)) ? freeWorker() : '') }] }); if (r.drop) DONE.set('fresh', 'runs/start'); worldNow(); return no }
const usualSeconds = text => { const part = u => Number(String(text).match(new RegExp('(\\d+) ' + u + '\\b'))?.[1] || 0); return part('h') * 3600 + part('min') * 60 + part('s') || 60 }
/** What an act leaves behind: [execution, state, took, text] and [job, state, sentence, started, took]. */
const ACT_RUNS = {
  settle: [[1238, 'ok', '2:51', 'Succeeded, after a person had settled its result']], partners: [[1240, 'run', '4:12', 'Goes on with 2 of 3 files']], track: [[1257, 'run', '0:05', 'Goes on without the answer from the carrier']], patch: [[1250, 'run', '6:20', 'db-01 restarts']], refuse: [[1250, 'bad', '6:12', 'Refused: db-01 was not restarted']], fresh: [[1234, 'cancel', '4:12', 'Canceled at {at}, when Nightly orders was started from the beginning']],
  out1260: [[1260, 'bad', '5:40', '7 of 8 machines. web-06 was left out']], check1260: [[1260, 'bad', '4:01', 'Shop did not answer after batch 2. 4 of 8 machines']], limit1260: [[1260, 'bad', '4:22', '2 machines failed: web-06 and web-07']],
  patchlater: [[1250, 'wait', '6:12', 'Approved. Restarts db-01 today at {later}']], ...Object.fromEntries([[1238, '2:51'], [1240, '4:08'], [1250, '6:12'], [1257, '0:03'], [1260, '2:12'], [1261, '0:40']].map(([no, took]) => ['stop' + no, [[no, 'stop', took, 'Stopped by {who} at {at}']]]))
}
const ACT_JOBS = {
  out1260: ['Roll out shop', 'bad', 'By hand only. 7 of 8 machines have 2026.12.3, web-06 was left out', '08:40', '5 min 40 s'], check1260: ['Roll out shop', 'bad', 'By hand only. Shop did not answer, so web-05 to web-08 were not touched', '08:40', '4 min 1 s'], limit1260: ['Roll out shop', 'bad', 'By hand only. web-06 and web-07 failed, the other 6 have 2026.12.3', '08:40', '4 min 22 s'],
  settle: ['Card settlement', 'ok', 'Runs next tomorrow at 04:00. Execution 1238 was settled at {at}'], patchlater: ['Patch hosts', 'off', 'Will not run: disabled by Mateo Silva until Mon 4 January 06:00. Execution 1250 restarts db-01 today at {later}'], partners: ['Export partners', 'run', 'Execution 1240 goes on with 2 of 3 files. Runs next tomorrow at 06:00'], track: ['Track parcels', 'run', 'Execution 1257 goes on without the answer. Runs when a carrier update arrives', '08:22', '5 s so far'], patch: ['Patch hosts', 'off', 'Will not run: disabled by Mateo Silva until Mon 4 January 06:00. Execution 1250 restarts db-01'], refuse: ['Patch hosts', 'off', 'Will not run: disabled by Mateo Silva until Mon 4 January 06:00. Execution 1250 was refused', undefined, '6 min 12 s'],
  orders: ['Nightly orders', 'run', 'Running since {at} as 1263, a retry of 1234', '{at}', 'just started'], stop1263: ['Nightly orders', 'stop', 'Runs next tomorrow at 02:15. 1263 was stopped and can be retried before then', '{orders}', '39 s'], retried: ['Nightly orders', 'ok', 'Runs next tomorrow at 02:15. 1263 finished what 1234 had left', '{orders}', '{took}'],
  stop1240: ['Export partners', 'stop', 'Runs next tomorrow at 06:00. Execution 1240 was stopped', undefined, '4 min 8 s'], stop1250: ['Patch hosts', 'off', 'Will not run: disabled by Mateo Silva until Mon 4 January 06:00. Execution 1250 was stopped', undefined, '6 min 12 s'], stop1257: ['Track parcels', 'ok', 'Runs when a carrier update arrives'], stop1260: ['Roll out shop', 'stop', 'Stopped: web-01 to web-04 have 2026.12.3, the others were not touched', '08:40', '2 min 12 s'], stop1261: ['Import invoices', 'stop', 'Runs next today at 18:00, or when an invoice file arrives. Execution 1261 was stopped, and its file stays in the folder', '08:41', '40 s']
}
/** Placeholders in the texts above: when the act was done, by whom, and when the retry began. */
const restartAt = () => SAVED.get('restart at') || '22:00', actText = (k, text) => typeof text === 'string' ? text.replaceAll('{at}', actAt(k)).replaceAll('{later}', restartAt()).replaceAll('{who}', PEOPLE[actBy(k)]?.[0] || 'a person').replaceAll('{orders}', DONE.has('orders') ? actAt('orders') : '08:46').replaceAll('{took}', retryFacts().took) : text
const WORLD = { jobs: JOBS.map(j => [...j]), test: JOBS_TEST.map(j => [...j]), runs: EXECS.map(e => [...e]), testRuns: TEST_RUNS.map(e => [...e]), held: Object.fromEntries(Object.entries(LIMITS).map(([k, l]) => [k, [...l.held]])), places: Object.fromEntries(Object.entries(LIMITS).map(([k, l]) => [k, l.places])), needs: NEEDS.map(n => [n, { ...n }]), alerts: ALERTS.map(a => [a, { ...a }]), workers: WORKERS.map(w => [w, { ...w }]), versions: [...ENV_VERSIONS] }
/** A time of an act that was done later than the story has it: movedTime('08:46:05', 'orders'). */
const movedTime = (t, k) => { const by = DONE.has(k) ? minOf(actAt(k)) - minOf(ACTS[k].at) : 0; return by > 0 ? hhmm(minOf(t) + by) + t.slice(5) : t }
/** How long from one minute to another, as every list says it: '1 h 18 min'. Hours past 24 are of tomorrow. */
const spanText = (from, to) => { const m = Math.max(0, minOf(to) - minOf(from)), h = Math.floor(m / 60); return h ? `${h} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min` }
/** Time left until a deadline of the story: 1240 at 10:00, 1250 at 11:26, 1257 at 09:22, 1234 tomorrow at 02:15, 1238 tomorrow at 04:00. */
const ENDS_AT = { 1240: '10:00', 1250: '11:26', 1257: '09:22', 1234: '26:15', 1238: '28:00' }, timeLeft = (no, time = nowTime()) => spanText(time, ENDS_AT[no])
/** Undo of the last change to cleanup, limits or backups. Its message stays while another page is opened, so it works from every page. */
const undoKeep = () => { const before = SAVED.get('keeping before'); if (!before) return; SAVED.set('keeping', before.was); SAVED.delete('keeping before'); tellAudit(before.by, 'Changed cleanup and size limits', `rune-${before.at}: undo of the last change`, { g: 'a' }); toast('Cleanup and limits are as they were', 'ok') }
/** What a person did to an alert: {unk: {who: 'priya', at: '08:42', given: 'mateo' who passed it on, passed: the same while who has not seen it, quiet: 'tomorrow 09:00', closed: 'why', by, closedAt}}. */
const alertNotes = () => SAVED.get('alert notes') || {}, noteAlert = (id, o) => SAVED.set('alert notes', { ...alertNotes(), [id]: { at: nowTime(), ...alertNotes()[id], ...o, ...o.closed ? { by: person, closedAt: nowTime() } : {} } })
/** One line in the history of an alert, and who has it from then on. */
const tellAlert = (id, text, o = {}) => { if (id !== 'lab') tellAudit(text.split(': ')[0], 'Answered alert', `${ALERTS.find(a => a.id === id)?.title || 'An alert'}: ${text.split(': ').slice(1).join(': ')}`); const at = id !== 'lab' ? SAVED.get('audit')[0].at : `${nowTime()}:${['10', '31', '40', '52'][(alertNotes()[id]?.log || []).length % 4]}`; noteAlert(id, { ...o, ...'who' in o ? { at: nowTime(), passed: o.passed || '' } : {}, ...o.quiet ? { hushed: nowTime() } : {}, log: [...alertNotes()[id]?.log || [], [at, text]] }) }, takeAlert = (id, who) => tellAlert(id, `${PEOPLE[who][0]}: Seen it`, { who })
/** 'Priya Raman has it since 08:42', or for how long nobody has. */
const alertOwner = id => { const n = alertNotes()[id]; return n?.passed ? `Passed to ${PEOPLE[n.who][0]}, not seen yet` : n?.who ? `${PEOPLE[n.who][0]} has it since ${n.at}` : 'Nobody has it since 04:03' }
/** When each thing that needs a person, and each alert, began today. What has no time is older than today. */
const NEEDS_SINCE = { 'code:logistics': '08:12', us: '08:31', 1240: '06:04', 1250: '07:26', 1234: '02:19', 1238: '04:02', hosts: '06:33', f43: '08:43', shop: '08:06', w6: '08:43' }, ALERTS_SINCE = { fail: '02:19', unk: '04:03', hosts: '06:33' }
/** Somebody presses Try now for rune-prod-us, on whatever page. Its own page lists the tries. */
const triesUs = () => SAVED.get('us tries') || [], tryUs = () => { const had = triesUs(), last = had.at(-1) || '', sec = last.slice(0, 5) === nowTime() ? Math.min(59, Number(last.slice(6)) + 11) : 26; SAVED.set('us tries', [...had, `${nowTime()}:${String(sec).padStart(2, "0")}`].slice(-6)); toast('rune-prod-us does not answer on port 443. Next try by itself in 20 s', 'warn') }
/** The earlier release that a project went back to in Production: {no, at, by, had: the approvals of before, on: later releases may go on}. An approval after it ends it. */
const wentBack = p => { const own = (SAVED.get('went back') || {})[p], w = own ? p === 'finance' && DONE.has('goback') ? { ...own, at: actAt('goback') } : own : (p === 'finance' && DONE.has('goback') ? { no: 39, at: actAt('goback'), by: actBy('goback') || 'jonas', had: ['approve', 'live43'] } : null); return w && !(w.oks === undefined ? connLive(p)?.okAt >= w.at : codeOks(p).length > w.oks) && !(p === 'finance' && ['approve', 'live43'].some(k => DONE.has(k) && !w.had.includes(k))) ? w : null }
/** A changed connection that waits for its one approval, or got it: {id, what, was, now, by, at, list: [[project]] of all that use it, ok, okAt}. It is no release. connWaits() while nobody has approved it. */
const connSent = () => SAVED.get('conn sent'), sendConn = (c, by) => { SAVED.set('conn sent', { ...c, by, at: nowTime().slice(0, 5) }); tellAudit(by, 'Changed connection', `${c.id}, ${c.rows[0][0].toLowerCase()}, waits for approval`, { g: 'r', why: c.why, was: c.was, now: c.now }); worldNow() }, connWaits = () => { const c = connSent(); return c && !c.ok && !(c.id === 'mail' && DONE.has('address') && !c.after) ? c : null }, connOks = () => SAVED.get('conn oks') || [], connLive = p => { const c = codeOks(p)[0]; return c ? { ...c, no: c.list[0][1] } : null }
/** logistics 24 was submitted before the mock is opened. It has its own page, because it breaks a job. */
const SENT_24 = { pj: 'logistics', commit: '5e7a0f4', what: '4 graphs', was: 'logistics 22', by: 'kari', at: '08:12', go: 'servers/deploy?case=logistics', list: [['logistics', 24]], graphs: [['stage-combo', 'takes a data window, not one day', 'Stage combo'], ['stage-stock', 'reads the rows of a window', 'Stage stock'], ['stage-deps', 'reads the rows of a window', 'Stage deps'], ['track-parcels', 'its Blueprint changed', 'Track parcels']] }
/** The last release of a project other than finance that was submitted: {pj, commit, graphs, by, at, list, st: 'wait', 'book', 'live', 'back' or 'gone', ok, okAt, endBy, endAt, why}. Each project has its own. */
const codeSent = p => (SAVED.get('code sent') || {})[p] || (p === 'logistics' ? SENT_24 : undefined), saveCode = (p, c) => { const all = { ...SAVED.get('code sent') }; if (c) all[p] = c; else delete all[p]; SAVED.set('code sent', all); worldNow() }
/** Every such release that was approved here, the newest first. Of one project, or of all. */
const codeOks = p => (SAVED.get('code oks') || []).filter(c => !p || c.pj === p), okCode = (c, by) => { const done = { ...c, st: 'live', ok: by, okAt: nowTime().slice(0, 5) }; SAVED.set('code oks', [done, ...codeOks()]); saveCode(c.pj, done); tellAudit(by, 'Approved release', connNames(c), { g: 'f' }); return done }
/** Those that wait for approval now, and the one of a project. A project that went back holds its own. */
const codeLine = () => [...new Set(['logistics', ...Object.keys(SAVED.get('code sent') || {})])].map(codeSent).filter(c => (c.st || 'wait') === 'wait' && !heldNow(c.pj)), codeWaits = p => codeLine().find(c => c.pj === p) || null, codeGo = c => c.go || 'servers/deploy?pj=' + c.pj
/** Where Deploy... of a project leads. logistics 24 waits already, and holds all that is committed. */
const deployGo = (p = 'finance') => p === 'finance' ? 'servers/deploy?st=prep' : p === 'logistics' ? 'servers/deploy?case=logistics' : 'servers/deploy?next=1&pj=' + p
/** Deploy... on the page in front: of the project its file belongs to. A library has no releases of its own. */
const deployHere = () => { const p = frameOf().project || 'finance'; return REPO_LIBRARIES[p] ? { off: `${p} goes out with the projects that use it` } : { go: deployGo(p) } }
/** 'customers 18' for a release, 'the new mail address' or 'the new address of crm' for a connection. */
const connNames = c => c.pj ? c.list[0].join(' ') : `the new ${c.what}`
/** Whether the later releases of a project wait until somebody lets them go on. */
const heldNow = p => { const w = wentBack(p); return w && !w.on ? w : null }
/** The rows of NEEDS or ALERTS that something settled. A thing whose alert is quiet, or was closed by a person, needs nobody for now. */
const goneNow = what => new Set([...what === 'needs' ? NEEDS.filter(n => n.alert && (alertNotes()[n.alert]?.quiet || alertNotes()[n.alert]?.closed)).map(n => n.id) : [], ...[...DONE.keys()].filter(k => !(k === 'orders' && DONE.has('stop1263') && !DONE.has('retried'))).flatMap(k => ACTS[k][what] || [])])
/** The numbers of the side bar and the title bar at a time of today, after everything that was done. What needs a person counts what this one can act on. */
function countsAt(time = '08:42', who = person) {
  const solved = goneNow('needs'), closed = goneNow('alerts'), notes = alertNotes(), begun = EXECS.filter(e => e[3].slice(0, 5) <= time), over = e => minOf(e[3]) * 60 + Number(e[3].slice(6)) + secondsOf(e[4]) <= minOf(time) * 60 + 30, waits = e => ['wait', 'unk'].includes(e[5]), early = time < '08:42'
  const held = heldNow('finance'), line = (['approve', 'withdraw', 'sendback', 'book', 'live43'].some(k => DONE.has(k)) || held ? 0 : 1) + (DONE.has('submit43') && !['live43', 'back43', 'gone43'].some(k => DONE.has(k)) ? 1 : 0) + codeLine().filter(c => c.at <= time).length
  return {
    needs: NEEDS.filter(n => (NEEDS_SINCE[n.id] || '') <= time && !solved.has(n.id) && (n.act.includes(who) || n.passed === who)).length, alerts: ALERTS.filter(a => (ALERTS_SINCE[a.id] || '') <= time && !closed.has(a.id) && !(a.id === 'w6out' && rolledOut06()?.done) && !notes[a.id]?.closed && !notes[a.id]?.quiet).length + (notes.cal?.loud ? 1 : 0),
    running: begun.filter(e => early ? e[5] === 'run' || !over(e) : e[5] === 'run').length, waiting: begun.filter(e => waits(e) && (!early || over(e))).length + (early ? 0 : startsNow().length + (maintNow(time) && updatesHeld(time) ? 1 : 0) + (dayHeld(time) ? 1 : 0)), releases: [line ? `${line} waiting` : '', held ? '1 held' : '', DONE.has('book') ? '1 booked' : ''].filter(Boolean).join(', ')
  }
}
/** The starts in line at this moment, with what each waits for. 1261 ends at 08:42:33, and then the next file is still open in another program. */
const startsNow = () => { const left = STARTS_WAITING.filter(w => !DONE.has('skip' + w.start)), busy = EXECS.find(e => e[0] === 1261)?.[5] === 'run'; return left.map((w, k) => ({ ...w, st: k || busy ? 'queue' : 'file', says: k ? `start ${left[k - 1].start}` : busy ? '1261' : `${w.file}, ${w.start === 91 ? 'open in another program' : 'which is still growing'}` })) }
/** Why a job of Production starts nothing by itself now: {who, until, gone}, or nothing. */
const jobOff = name => { const a = SAVED.get('jobs/acted') || {}, o = a['off:' + name], evs = (jobNamed(name)?.[6] || '').split('; ').map(e => a['ev:' + e] || a['ev:' + e.split(',')[0]]); return deletedJobs().includes(name) ? { gone: true, who: '', until: '' } : o ? o.on ? null : o : evs.length && evs.every(Boolean) ? evs[0] : null }
/** The next start that the clock brings, of the jobs that are on: {job, at, then, by}. */
const nextDue = (time = nowTime()) => { const rest = maintNow(time)?.until, q = rest && heldTo(rest).length ? rest : hhmm(Math.floor(minOf(time) / 15) * 15 + 15), more = [15, 30, 45].map(m => hhmm(minOf(q) + m)); return [['Sync loyalty', q, rest ? `Held by maintenance until ${rest}. It runs once then` : `Then ${more[0]}, ${more[1]} and ${more[2]}`, 'Every 15 minutes'], ['Import invoices', '18:00', 'And whenever an invoice file arrives', 'Every day 18:00'], ['Stage stock', 'tomorrow 01:00', 'With Stage deps', 'Every night 01:00'], ['Stage deps', 'tomorrow 01:00', '', 'Every night 01:00'], ['Nightly orders', 'tomorrow 02:15', '', 'Every night 02:15']].map(([job, at, then, by]) => ({ job, at: nextStartOf(job, at), then, by: nowEvent(by) })).sort((a, b) => minOf(a.at.split(' ').at(-1)) + (a.at.startsWith('tom') ? 1440 : 0) - minOf(b.at.split(' ').at(-1)) - (b.at.startsWith('tom') ? 1440 : 0)).find(x => jobNamed(x.job) && !jobOff(x.job) && (x.job === 'Sync loyalty' || !SAVED.get('jobs/acted')?.['out:' + x.job])) || { job: 'Check hosts', at: 'tomorrow 06:30', then: '', by: 'Every day 06:30' } }
/* Schedules that got another rule here. Their name carries the time, so it changes with it. */
/** {'Every night 02:15' (the name of this morning): {name, plan, next: 'tomorrow at 03:15'}}. */
const replanned = () => SAVED.get('schedules') || {}
/** The name of an event of this morning for any name it had since, and the name it has now. */
const wasEvent = n => SAVED.get('event names')?.[n] || n, nowEvent = n => replanned()[wasEvent(n)]?.name || wasEvent(n)
/** When a job that starts by a clock starts next, as text: 'tomorrow 02:15'. */
const nextStartOf = (name, then) => Object.values(replanned()).find(r => r.jobs.includes(name))?.next.replace(' at ', ' ') || then
/** The next start of Nightly orders that really comes, 'tomorrow 02:15', or nothing when the job is off or that start is left out. Then the starts a person booked for tomorrow. */
const ordersStarts = () => { const next = nextStartOf('Nightly orders', 'tomorrow 02:15'), out = SAVED.get('jobs/acted')?.['out:Nightly orders'], day = next.replace('tomorrow', 'Thu 24 Dec').replace('today', 'Wed 23 Dec'); return [...jobOff('Nightly orders') || out?.start === day ? [] : [next], ...bookedStarts('Nightly orders').filter(b => b.day === '24 Dec').map(b => 'tomorrow ' + b.time), ...(PANELS.moreSoon?.('Nightly orders') || []).map(x => x.text)] }
/** Until when 1234 can be retried: its rows are kept until tomorrow 02:15, and an earlier start of the job ends it too. */
const retryTill = () => { const [h, m] = ENDS_AT[1234].split(':'); return `${h > 23 ? 'tomorrow' : 'today'} ${String(h % 24).padStart(2, '0')}:${m}` }, retryEnds = () => ordersStarts().includes(retryTill()) ? 'when Nightly orders starts again' : 'when its kept rows are deleted'
/** Puts the new rules into the jobs, and moves the end of the retry with them. */
function planNow() {
  for (const [was, r] of Object.entries(replanned())) for (const j of JOBS) if (j[6].includes(was)) { j[6] = j[6].replace(was, r.name); j[2] = j[2].replace(/(tomorrow|today|Thu 31 December|Sunday 27 December) at \d\d:\d\d/, r.next); if (j[0] === 'Nightly orders' && r.next.replace(' at', '') !== retryTill()) j[2] = j[2].replace('retried before then', 'retried until ' + retryTill()) }
  PANELS.moreStarts?.(true)
}
/** When Card settlement starts next by itself, 'tomorrow 04:00', or nothing when it is deleted, off or left out. settleGone() says why. */
const settleNext = () => jobOff('Card settlement') || SAVED.get('jobs/acted')?.['out:Card settlement']?.start === 'Thu 24 Dec 04:00' ? '' : nextStartOf('Card settlement', 'tomorrow 04:00'), settleGone = () => jobOff('Card settlement')?.gone ? 'The job was deleted' : jobOff('Card settlement') ? 'The job is disabled' : 'The start of tomorrow is left out'
/** What was answered about 1238: ans yes, no or calls, the note, what the look found and when. In words: 'it did not arrive, posted again'. */
const settleSaid = () => ({ ans: 'yes', note: SAVED.get('settle note') || '', look: '', ...SAVED.get('settle said') }), settleWords = () => ({ yes: 'it arrived', no: 'it did not arrive, posted again', calls: '3 calls settled one by one' })[settleSaid().ans]
/** 1260 after a person ended it without web-06: when, who is told of it (the one on call, or the next when it was them), and the later start that did web-06, with its time. */
const rolledOut06 = () => DONE.has('out1260') ? { at: actAt('out1260'), by: actBy('out1260') || 'mateo', told: actBy('out1260') === 'priya' ? 'Mateo' : 'Priya', ...PANELS.webAfter?.() } : null
/** Brings the ages, the time left and the owners in NEEDS and ALERTS to this moment. */
function agesNow(time) {
  const back = (list, was) => list.splice(0, 1e9, ...was.map(([x, then]) => { for (const k of Object.keys(x)) if (!(k in then)) delete x[k]; return Object.assign(x, then) })); back(NEEDS, WORLD.needs); back(ALERTS, WORLD.alerts)
  ENDS_AT[1234] = [...ordersStarts().map(x => /^(today|tomorrow) (\d\d:\d\d)$/.exec(x)).filter(Boolean).map(at => hhmm(minOf(at[2]) + (at[1] === 'today' ? 0 : 1440))), '26:15'].sort()[0]
  for (const n of NEEDS) { if (ENDS_AT[n.id]) n.left = timeLeft(n.id, time); if (SAVED.get('who can') && n.project) n.act = canDo(n.id === '1234' ? 'retry' : n.act.includes('jonas') && !n.act.includes('priya') ? 'approve' : 'operate', n.project) }
  const need = id => NEEDS.find(n => n.id === id), notes = alertNotes(); ALERTS.find(a => a.id === 'fail').small = `Can be retried${rowsGone1234() ? ' from the top' : ''} until ${retryTill()}, ${timeLeft(1234, time)} left`; need('1234').till = `Can be retried${rowsGone1234() ? ' from the top' : ''} until ${retryTill()}`; need('f41').till = `finance ${liveNow('finance')[0]} stays until then`
  const hot = keepHot(), since = SAVED.get('keeping at') || time; if (hot.length) ALERTS.push({ id: 'size', st: 'part', title: hot.length > 1 ? `${hot.length} kinds of files are near their size limit` : keepSays(hot[0]), small: `Told: Aisha ${since}`, since, whose: '', told: `Aisha ${since}`, no: null, job: '', go: 'jobs/alerts?row=size', seen: '' }), NEEDS.push({ id: 'size', own: true, st: 'part', icon: 'warning', tone: 'warn', title: ALERTS.at(-1).title, project: '', where: 'prod', say: `Since ${since}`, till: 'Work stops at the limit', left: '', act: ['aisha'], button: 'Change the limit...', go: `servers/server?tab=set&sec=limits&at=limit-${hot[0].id}`, alert: 'size' })
  if (notes.cal?.loud) NEEDS.push({ id: 'cal', own: true, st: 'part', icon: 'calendar', tone: 'warn', title: 'Calendar Norway is filled until 31 December', project: '', where: 'prod', say: '11 days off in 2027 are not known', till: 'Two schedules count Monday to Friday', left: '8 days', act: ['priya'], button: 'Import holidays...', go: 'jobs/calendar?imp=1', alert: 'cal' })
  if (rolledOut06() && !rolledOut06().done) ALERTS.push({ id: 'w6out', st: 'bad', title: 'Roll out shop 1260 failed: web-06 was left out', small: `Told: ${rolledOut06().told} ${rolledOut06().at}`, since: rolledOut06().at, whose: '', told: `${rolledOut06().told} ${rolledOut06().at}`, no: 1260, job: 'Roll out shop', go: 'jobs/alerts?row=w6out', seen: '' })
  for (const a of ALERTS) { const n = notes[a.id]; if (n?.who) { a.whose = PEOPLE[n.who][0]; a.seen = n.at } }
  const who = notes.unk?.who; if (who) need('1238').say = `1,204 payments, posted or not? ${alertOwner('unk')}`
  for (const n of NEEDS) { const x = notes[n.alert]; if (x?.given && !n.act.includes(x.who)) n.passed = x.who }
  if (!settleNext()) Object.assign(need('1238'), { till: settleGone(), left: '' })
  const night = ALERTS.find(a => a.id === 'unk'); if (night && !who) night.alone = spanText('04:03', time)
  if (DONE.has('stop1263')) Object.assign(need('1234'), { title: 'Nightly orders 1263 stopped', say: `The retry of 1234 was stopped by ${PEOPLE[actBy('stop1263')]?.[0] || 'Kari Nordby'} at ${actAt('stop1263')}. SE is loaded up to part 5`, button: 'Retry 1263 on rune-prod...', go: 'runs/retry?x=1263&part=6' })
  if (['b', 'c'].includes(rollAt(time))) NEEDS.splice(1, 0, { id: 'w6', st: rollAt(time) === 'c' ? 'unk' : 'away', icon: rollAt(time) === 'c' ? 'question' : 'debug-disconnect', tone: 'warn', title: rollAt(time) === 'c' ? 'Roll out shop 1260: web-06 is unknown' : 'Roll out shop 1260 has no contact with web-06', project: 'platform-ops', where: 'prod', say: rollAt(time) === 'c' ? 'The restart was sent and no answer came. 7 of 8 machines are done' : '5 of 8 machines are done. Varia only looks at web-06, until 08:45:02', till: rollAt(time) === 'c' ? 'It stays open until somebody says what happened' : 'It becomes unknown at 08:45', left: '', act: canDo('operate', 'platform-ops'), button: rollAt(time) === 'c' ? 'Settle web-06...' : 'Open 1260', go: rollAt(time) === 'c' ? 'hosts/unknown-host' : 'hosts/rollout-live?at=b', alert: '' })
  if (time >= '08:06' && !SAVED.get('shop ok')) NEEDS.push({ id: 'shop', st: 'wait', icon: 'package', tone: 'info', title: 'shop 2026.12.4 waits for approval', project: 'platform-ops', where: 'prod', say: 'Sent by GitHub acme/shop at 08:06. It is live in Test since 08:01', till: '2026.12.3 stays the newest until then', left: '', act: canDo('approve', 'platform-ops'), button: 'Open', go: 'hosts/built-files', alert: '' })
  for (const code of codeLine()) NEEDS.push({ id: 'code:' + code.pj, st: 'wait', icon: 'ssis-deploy', tone: 'info', title: `${connNames(code)} waits for approval`, project: code.pj, where: 'prod', say: `${code.what}. Submitted by ${PEOPLE[code.by][0]} at ${code.at}`, till: code.was ? `${code.was} runs until then` : 'Nothing of it runs until then', left: '', act: canDo('approve').filter(k => k !== code.by), button: 'Open release', go: codeGo(code), alert: '' })
  const conn = connWaits(); if (conn) NEEDS.push({ id: 'conn', st: 'wait', icon: 'plug', tone: 'info', title: `${connNames(conn).replace(/^t/, 'T')} waits for approval`, project: conn.list.length > 1 ? '' : conn.list[0][0], where: 'prod', say: `${conn.now}, for ${conn.list.map(l => l[0]).join(', ')}. Saved by ${PEOPLE[conn.by][0]} at ${conn.at}`, till: `${conn.was} is used until then`, left: '', act: canDo('approve').filter(k => k !== conn.by), button: 'Open the change', go: 'servers/deploy?case=mail&conn=' + conn.id, alert: '' })
  if (extWaits().length) NEEDS.push({ id: 'ext', own: true, st: 'wait', icon: 'extensions', tone: 'info', title: `${plural(extWaits().length, 'extension')} ${extWaits().length === 1 ? 'waits' : 'wait'} for approval`, project: '', where: 'prod', say: extWaits().map(k => ({ switch: 'Switch partition from Kari', vault11: 'Acme vault 1.1.0 from Mateo', oracle: 'Oracle.ManagedDataAccess.Core from Mateo' }[k])).join(', '), till: 'A release that uses one cannot go live', left: '', act: ['aisha'], button: 'Open Trust', go: 'servers/trust', alert: '' })
  if (DONE.has('submit43')) NEEDS.push({ id: 'f43', st: 'wait', icon: 'ssis-deploy', tone: 'info', title: 'finance 43 waits for approval', project: 'finance', where: 'prod', say: `Submitted by Kari Nordby at ${actAt('submit43')}${SAVED.get('made 43') ? '. ' + SAVED.get('made 43').what : ['approve', 'sendback', 'withdraw'].some(k => DONE.has(k)) ? '' : ', after finance 41'}`, till: 'Production stays as it is until then', left: '', act: ['jonas', 'aisha'], button: 'Open release', go: SAVED.get('made 43') ? 'servers/releases?view=history&row=43' : 'servers/deploy?cm=1', alert: '' })
}
/**
 * Where the rollout 1260 is: 'early' before it, '' after batch 2, 'b' with no contact with web-06, 'c' with web-06 unknown, 'on' when a person said that it is done, 'again' when its restart is to be sent again, 'd' all done, or how it ended before that.
 * Every list and page asks here, so they tell the same at the same time. rollSays() is its row: [state, what is done, what it does or waits for].
 */
const rollAt = (time = nowTime()) => DONE.has('out1260') ? 'out' : DONE.has('limit1260') ? 'limit' : DONE.has('check1260') ? 'stop' : DONE.has('stop1260') ? actAt('stop1260') >= '08:43' && !stop1260().asked ? 'mid' : 'stop' : time >= '08:50' || DONE.has('retried') || DONE.has('web6look') ? 'd' : DONE.has('web6') ? 'on' : DONE.has('web6again') ? 'again' : time >= '08:45' ? 'c' : time >= '08:43' ? 'b' : time < '08:40' ? 'early' : ''
const rollSays = (at = rollAt()) => ({ '': ['run', '4 of 8 machines done', 'Health check before web-05 to web-08, answer 503, try 2 of 10'], b: ['run', '5 of 8 machines done', 'No contact with web-06 since 08:43:02'], c: ['unk', '7 of 8 machines done', 'web-06 is unknown: its restart got no answer'], on: ['run', '7 of 8 machines done', 'web-06 is settled as done, and Varia asks whether it answers'], again: ['run', '7 of 8 machines done', 'The restart of web-06 is sent again when it answers'], d: ['ok', '8 of 8 machines done', ''] })[at] || ['', '', '']
/** The stop of 1260: {at, asked: 'yes' when batch 3 waited for its answer, 'no' when that answer was no}, and how long it had run. The page, the lists and the audit record tell the same second. */
const stop1260 = () => { const a = ACTED.get('stop1260'); return { at: a?.full || '08:42:12', asked: a?.asked || '' } }, ran1260 = () => Math.max(1, secondsOf(stop1260().at) - secondsOf('08:40:02'))
/** How a person settled web-06 of 1260: {how: 'done' or 'again', who, at, why}, or nothing. */
const web6Said = () => { const k = ['web6', 'web6again'].find(x => DONE.has(x)); return k && { how: k === 'web6' ? 'done' : 'again', who: PEOPLE[actBy(k)]?.[0] || 'Priya Raman', at: actAt(k) + (actAt(k) > '08:48' ? ':14' : ':10'), why: SAVED.get('web6 why') || (k === 'web6' ? 'I looked at the console: shop started 08:43' : 'Its console shows the old process, from 13 December') } }
/** An execution that is not over: it runs, or 1260 stands still at web-06 and keeps its limit. */
const holdsOn = e => e[5] === 'run' || e[0] === 1260 && e[5] === 'unk'
/** How 1263 was started: {} as it was, p4 (part 4 'done' or 'skipped' by hand, with nosave and why), top (from the top) or rel (with a newer release). runs/live notes it, so every list and every link tells of the same execution. */
const WAY_KEYS = ['p4', 'nosave', 'top', 'rel', 'why'], retryWay = () => SAVED.get('retry way') || {}, retryQ = () => Object.entries(retryWay()).map(([k, x]) => `&${k}=${encodeURIComponent(x)}`).join(''), noteWay = s => SAVED.set('retry way', Object.fromEntries(WAY_KEYS.filter(k => s[k]).map(k => [k, s[k]])))
/** What differs by that way: when it ends, how long it took, the rows it loaded, and how many of its seconds the drawn run did not need. */
const retryFacts = () => { const w = retryWay(), at = t => movedTime(t, 'orders'); return w.top ? { end: at('08:50:15'), clock: '4:10', took: '4 min 10 s', rows: 158303, lag: -101 } : w.p4 ? { end: at('08:48:20'), clock: '2:15', took: '2 min 15 s', rows: 89359, lag: 14 } : { end: at('08:48:34'), clock: '2:29', took: '2 min 29 s', rows: 103963, lag: 0 } }, retryRan = () => Math.max(0, retryT() - retryFacts().lag)
/** Whether something else began after 1263. Lists show that one as it stands 37 seconds into the minute, so 1263 has to be there too. */
const startedBeside = () => !!SAVED.get('held starts') || handAll().some(r => !r.test && (r.begun || r.at) > movedTime('08:46:05', 'orders'))
/** How far 1263 is, in seconds: where its page stands, or 38 when nobody has looked, and never behind the clock. 149 is its end. */
const retryT = () => { const h = typeof HOLD === 'undefined' ? null : HOLD.get('runs/live'), own = h && (!h.no || h.no === '1263') && Number(h.t) < 149 ? Number(h.t) : 38, run = DONE.has('orders') && !DONE.has('stop1263') && clockMin; return DONE.has('retried') ? 149 : run ? Math.min(148, Math.max(own, secondsOf(clockMin + (startedBeside() ? ':37' : ':00')) - secondsOf(movedTime('08:46:05', 'orders')) + retryFacts().lag)) : own }
/** It goes on while nobody looks: once the clock is past its end, it has ended. */
const retryDue = () => { const end = retryFacts().end.slice(0, 5); if (!DONE.has('orders') || DONE.has('retried') || DONE.has('stop1263') || clockMin <= end) return; DONE.set('retried', 'before'); ACTED.set('retried', { at: hhmm(minOf(end) + 1), by: actBy('orders') }) }
/** The retry that took 1234 over: {no, st, at, end, say, go}, or nothing. */
const repairOf = () => { const e = EXECS.find(x => x[0] === 1263); if (!e) return null; const end = retryFacts().end.slice(0, 5); return { no: 1263, st: e[5], at: e[3], end, say: `Retried by 1263, ${e[5] === 'run' ? 'running' : e[5] === 'stop' ? `stopped ${actAt('stop1263')}` : `succeeded ${end}`}`, go: runPage(1263) } }
/** What a page offers for the failed 1234: the retry, or the page of the retry that took it over. */
const fix1234 = (o = {}) => { const r = repairOf(), kind = o.quiet ? btn : pri; return r ? kind(`Open ${r.no}`, { icon: 'history', go: r.go, hit: o.hit }) : kind('Retry 1234 on rune-prod...', { icon: 'debug-restart', go: 'runs/retry', hit: o.hit, off: o.off }) }
/** Puts what a start by hand does into the sentence of a job that is switched off. It stays off. */
/** Is Patch hosts still disabled, as Mateo Silva left it? */
const patchOff = () => !SAVED.get('jobs/acted')?.['off:Patch hosts']?.on
/** Whether a start takes the limit Web hosts: a job that uses it, on at least one machine of the group frontend. db-01 alone does not. */
const needsWeb = (job, hosts) => LIMITS['Web hosts'].jobs.includes(job) && (!hosts || hosts.some(n => groupsFor(n).includes('frontend')))
const besideOff = (j, text) => { const m = j[2].match(/^Will not run:[^.]*/); j[2] = m ? `${m[0]}. ${text}${j[2].slice(m[0].length).replace(/^\.?/, '.').replace(/\.$/, '')}` : j[2] }
/** Machines that a person added here: {name, ip, address, groups, conn, who, at, ok (its host key is confirmed)}. They stand in MACHINES after the ten of the story. */
const addedMachines = () => SAVED.get('machines added') || [], addedOne = name => addedMachines().find(m => m.name === name), OWN_GROUPS = MACHINES.map(m => m[5]), machinesNow = () => { const saved = (SAVED.get('list machines')?.base || '').split('~'); MACHINES.splice(10, 99, ...addedMachines().map(m => [m.name, m.ip, 'Ubuntu 26.04', 4, 16, m.groups, m.conn])); MACHINES.forEach((m, k) => { const e = saved.findLast(x => x.startsWith(m[0] + '.groups:')); m[5] = e ? e.split(':')[1].split(/[ ,]+/).filter(Boolean) : OWN_GROUPS[k] || m[5] }) }
/** What was saved here in the list of machines: {base: the edits since version 14, log: [{ver, at, who, what, why, was, base}]}. */
const listSaved = () => SAVED.get('list machines'), listVer = () => MACHINE_LIST.ver + (listSaved()?.log.length || 0)
/** Saves the next version of the list. base: all edits since version 14. o: {what, why, who, at}. */
function saveMachines(base, o) { const was = listSaved(), e = { ver: String(listVer() + 1), at: o.at || nowTime().slice(0, 5), who: o.who || person, what: o.what, why: o.why || '', was: was?.base || '', base }; SAVED.set('list machines', { base, log: [...was?.log || [], e] }); tellAudit(e.who, 'Changed machines', `version ${e.ver}: ${e.what}`, { g: 'r' }) }
/** Adds a machine, or changes what is known about it. A new one makes a new version of the list, unless o.kept says that it is saved already. */
function addMachine(m, o = {}) { const had = addedOne(m.name), all = { ip: '10.0.4.19', groups: ['frontend', 'stockholm'], conn: 'ssh-deploy', who: person, at: nowTime(), ...had, ...m }; SAVED.set('machines added', [...addedMachines().filter(x => x.name !== m.name), all]); if (!had && !o.kept) saveMachines([listSaved()?.base, `+${all.name}:${all.groups.join(' ')}`, `${all.name}.address:${all.address || all.name + '.acme.example'}`].filter(Boolean).join('~'), { who: all.who, at: all.at, what: `${all.name} added` }); machinesNow() }
/** db-01 has crm-db on it. A start of Sync loyalty while 1250 restarts it tries again until crm-db answers. */
function crmAway(e, time, job) {
  const at = DONE.has('patch') && !DONE.has('stop1250') && actAt('patch'), back = at && hhmm(minOf(at) + 5), from = e[3].slice(0, 5); if (!at || from < at || from >= back) return
  const over = time >= back, sec = ((over ? minOf(back) : minOf(time)) - minOf(from)) * 60 + (over ? 41 : 20), clock = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
  e.splice(4, 3, clock, over ? 'ok' : 'run', over ? `Succeeded at the second try. crm-db did not answer before ${back}` : 'Tries again. crm-db does not answer while db-01 restarts')
  job('Sync loyalty', over ? undefined : 'run', over ? undefined : `${e[0]} tries again until crm-db answers. db-01 restarts`, from, over ? `${Math.floor(sec / 60)} min ${sec % 60} s` : `${Math.floor(sec / 60)} min so far`)
}
/** Starts the jobs that were made here to run after another job, once that one has ended. A number stays with its execution. */
function afterRuns(time) {
  const nos = SAVED.get('after runs') || {}
  for (const j of JOBS) {
    const m = j.made?.at && j[1] !== 'off' && !jobOff(j[0]) && !maintNow(time) && [j[6], ...JSON.parse(SAVED.get('doc job:' + j[0])?.mine?.more || '[]').map(e => e.name)].map(n => /^(.+) has (succeeded|failed|ended)/.exec(n)).find(Boolean); if (!m) continue
    const over = e => { const s = e[3].split(':').reduce((a, x) => a * 60 + Number(x), 0) + secondsOf(e[4]); return `${hhmm(Math.floor(s / 60))}:${String(s % 60).padStart(2, '0')}` }
    const e = EXECS.filter(x => x[1] === m[1] && { succeeded: ['ok'], failed: ['bad'], ended: ['ok', 'bad', 'stop'] }[m[2]].includes(x[5]) && over(x) >= j.made.at).at(-1); if (!e) continue
    const at = over(e), key = j[0] + '|' + e[0], ran = minOf(time) > minOf(at) + 1, no = nos[key] ||= Math.max(nextHand() - 1, ...Object.values(nos)) + 1
    EXECS.push([no, j[0], j[7], at, ran ? '1:04' : '0:12', ran ? 'ok' : 'run', ran ? 'Succeeded' : `Running, after ${e[1]} ${e[0]}`, m.input])
    j[1] = ran ? 'ok' : 'run'; j[2] = ran ? `Runs when ${m.input}` : `Running since ${at.slice(0, 5)}, after ${e[1]} ${e[0]}`; j[3] = at.slice(0, 5); j[4] = ran ? '1 min 4 s' : '12 s so far'
  }
  if (Object.keys(nos).length) SAVED.set('after runs', nos)
}
/** The carrier updates that wait for the end of the maintenance: about three a minute, 12 at most. They have one start. */
const updatesHeld = (time = nowTime()) => { const m = SAVED.get('maint'); return m && !SAVED.get('no 94') ? Math.max(0, Math.min(12, (minOf(m.over || (time < m.until ? time : m.until)) - minOf(m.at)) * 3)) : 0 }
/** What the maintenance held begins one after the other in the seconds after its end, and is numbered in that order. */
function startHeld(m, time) {
  const n = updatesHeld(time), had = SAVED.get('held starts') || {}, end = m.over || m.until, day = DONE.has('retried') && !had.day && dayStart() !== retryFacts().end, list = [!had.loyal && m.at < '08:45' && end > '08:45' && !jobOff('Sync loyalty') && 'loyal', n && 'updates', day && 'day'].filter(Boolean), newer = takenNos().some(no => no > 1262), got = {}
  let no = list[0] === 'loyal' && !newer ? 1262 : nextHand(); list.forEach((k, i) => { got[k] = { no, at: secLater(m.sec || end + ':00', 3 + i * 2) }; no = Math.max(1263, no) + 1 })
  SAVED.set('maint', { ...m, sent: 1 }); SAVED.set('held starts', { ...had, ...got })
  if (n) { beginRun({ job: 'Track parcels', who: 'Carrier update', how: `${n} of them, after maintenance`, usual: '6 s', ...got.updates }); return true }
}
/** The number of Sync loyalty when the maintenance held it, for its rows. */
let lateLoyal = 0
const secLater = (t, n) => { const x = secondsOf(t) + n; return [x / 3600, x / 60 % 60, x % 60].map(v => String(Math.floor(v)).padStart(2, '0')).join(':') }
function worldNow(time = nowTime()) {
  retryDue()
  const rest = SAVED.get('maint'); if (rest && !rest.sent && !maintNow(time) && startHeld(rest, time)) return
  machinesNow()
  const back = (list, base) => { for (const row of base) list.find(x => x[0] === row[0])?.splice(0, row.length, ...row) }, done = Object.keys(ACTS).filter(k => DONE.has(k)); back(JOBS, WORLD.jobs); back(JOBS_TEST, WORLD.test); for (const j of [...JOBS, ...JOBS_TEST]) if (j.made) { j.made.row ||= [...j]; j.splice(0, j.length, ...j.made.row) } EXECS.splice(0, 1e9, ...WORLD.runs.map(e => [...e])); TEST_RUNS.splice(0, 1e9, ...WORLD.testRuns.map(e => [...e])); holdNow()
  agesNow(time); ENV_VERSIONS.splice(0, 1e9, ...SAVED.get('versions') || [], ...WORLD.versions)
  if (time < '08:40') jobNamed('Roll out shop')?.splice(1, 4, 'ok', 'By hand only', 'Wed 9 Dec 11:02', '3 min 5 s')
  if (!done.length && !handAll().length && time < '08:43') { maintJobs(time); return planNow() }
  const job = (name, ...set) => { const j = jobNamed(name); if (j) set.forEach((x, k) => { if (x !== undefined) j[k + 1] = x }) }, run = (no, st, took, text) => { const e = EXECS.find(x => x[0] === no); e?.splice(4, 3, took ?? e[4], st, text) }, retried = done.includes('retried')
  // What time alone brings: 1261 ends, Sync loyalty starts again, 1260 ends.
  if (time >= '08:43') { run(1261, 'ok', '0:52', 'Succeeded'); const next = startsNow()[0]; job('Import invoices', 'ok', next ? `Start ${next.start} waits: ${next.file} ${next.start === 91 ? 'is open in another program' : 'is still growing'}` : 'Runs next today at 18:00, or when an invoice file arrives', undefined, '52 s') }
  if (rollAt(time) !== 'd') { const e = EXECS.find(x => x[0] === 1260), sec = (minOf(time) - minOf('08:40')) * 60 + (time < '08:43' ? 9 : time < '08:45' ? 40 : 10) - 2; e[4] = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` }
  if (rollAt(time) !== 'd') job('Roll out shop', undefined, undefined, undefined, `${minOf(time) - minOf('08:40')} min so far`)
  if (['b', 'c', 'on', 'again'].includes(rollAt(time))) { const [st, done8, what] = rollSays(rollAt(time)); run(1260, st, undefined, `${done8}. ${what}`); job('Roll out shop', st, `${st === 'unk' ? '1260 waits for a person' : 'Running'}: ${done8}. ${what}`) }
  if (rollAt(time) === 'd') { run(1260, 'ok', '9:24', 'Succeeded, 8 of 8 machines'); job('Roll out shop', 'ok', 'By hand only. 1260 put 2026.12.3 on all 8 machines', undefined, '9 min 24 s') }
  const off = SAVED.get('jobs/acted') || {}
  const loyal = loyaltyAt(time); if (lateLoyal > 1262) { delete ROWS_LOADED[lateLoyal]; lateLoyal = 0 }
  if (time >= '08:45' && loyal && !(off['off:Sync loyalty'] && !off['off:Sync loyalty'].on) && !off['ev:Every 15 minutes'] && !deletedJobs().includes('Sync loyalty')) { const e = LATER[0].slice(0, 8), held = loyal !== '08:45' && SAVED.get('held starts')?.loyal, runs = held && time <= loyal, next = hhmm(Math.floor(minOf(loyal) / 15) * 15 + 15); if (held) { e[0] = held.no; e[3] = held.at; e[7] = 'After maintenance'; if (!runs) ROWS_LOADED[lateLoyal = held.no] = 12 } const beside = SAVED.get('held starts')?.day, went = runs && beside ? 31 + secondsOf(beside.at) - secondsOf(held.at) : 15; if (runs) e.splice(4, 3, '0:' + went, 'run', 'Running'); EXECS.push(e); job('Sync loyalty', runs ? 'run' : undefined, runs ? `Running since ${loyal}, held by maintenance until then` : `Runs next today at ${next}`, loyal, runs ? went + ' s so far' : '40 s'); if (!runs) crmAway(e, time, job) }
  for (const k of done) { for (const [no, st, took, text] of ACT_RUNS[k] || []) run(no, st, took, actText(k, text)); const [name, st, say, start, took] = ACT_JOBS[k] || []; if (name) job(name, st, actText(k, say), actText(k, start), took && actText(k, took)) }
  if (done.includes('stop1260')) { const sec = ran1260(), clock = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; run(1260, 'stop', clock, actText('stop1260', stop1260().asked === 'no' ? 'Batch 3 refused by {who} at {at}' : 'Stopped by {who} at {at}')); job('Roll out shop', undefined, rollAt(time) !== 'mid' ? undefined : stop1260().at < '08:45' ? 'Stopped: web-01 to web-05 and web-07 have 2026.12.3, and web-06 has no contact' : 'Stopped: 7 of 8 machines have 2026.12.3, and web-06 is unknown', undefined, `${Math.floor(sec / 60)} min${sec % 60 ? ` ${sec % 60} s` : ''}`) }
  // web-06 is left out when a person says so, and 1260 ends with that.
  if (done.includes('out1260')) { const sec = (minOf(actAt('out1260')) - minOf('08:40')) * 60 + 38; EXECS.find(e => e[0] === 1260)[4] = `${Math.floor(sec / 60)}:${sec % 60}`; job('Roll out shop', undefined, undefined, undefined, `${Math.floor(sec / 60)} min ${sec % 60} s`) }
  if (done.includes('orders') && !retried && !done.includes('stop1263')) job('Nightly orders', undefined, undefined, undefined, retryRan() < 60 ? `${retryRan()} s so far` : `${Math.floor(retryRan() / 60)} min so far`)
  maintJobs(time)
  // The work goes on from where it waited: what it had done before counts, the wait does not.
  for (const [k, no, name, had] of [['partners', 1240, 'Export partners', 248], ['patch', 1250, 'Patch hosts', 362]]) if (done.includes(k) && !done.includes('stop' + no)) { const sec = had + 12 + Math.max(0, minOf(time) - minOf(actAt(k))) * 60; run(no, 'run', `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`, ACT_RUNS[k][0][3]); job(name, undefined, undefined, undefined, `${Math.floor(sec / 60)} min so far`) }
  // What a person let go on ends a few minutes later: 1250 when db-01 is back, 1240 when the files are sent.
  if (done.includes('patch') && time >= hhmm(minOf(actAt('patch')) + 5)) { run(1250, 'ok', '11:20', 'Succeeded, db-01 restarted'); job('Patch hosts', undefined, 'Will not run: disabled by Mateo Silva until Mon 4 January 06:00. Execution 1250 restarted db-01', undefined, '11 min 20 s') }
  if (done.includes('partners') && time >= hhmm(minOf(actAt('partners')) + 4) && !done.includes('stop1240')) { run(1240, 'ok', '8:06', 'Succeeded, with 2 of 3 files'); job('Export partners', 'ok', 'Runs next tomorrow at 06:00. 1240 sent the prices without Fjord Trading', undefined, '8 min 6 s') }
  if (done.includes('track') && time > actAt('track') && !done.includes('stop1257')) { run(1257, 'ok', '0:07', 'Succeeded, without the answer from the carrier'); job('Track parcels', 'ok', 'Runs when a carrier update arrives', '08:36', '3 s') }
  if (done.includes('orders') || retried) { const e = LATER[1]; const f = retryFacts(), way = retryWay(), how = way.top ? ' from the top' : way.rel ? ` with finance ${way.rel}` : way.p4 ? `, with part 4 of SE ${way.p4 === 'done' ? 'marked as done' : 'skipped'}` : '', by = `${PEOPLE[actBy('orders')]?.[0] || 'Kari Nordby'}, Retry of 1234`; ROWS_LOADED[1263] = f.rows; EXECS.push([...e.slice(0, 3), movedTime(e[3], 'orders'), ...retried ? [f.clock, 'ok', 'Succeeded, retry of 1234' + how, by] : done.includes('stop1263') ? ['0:39', 'stop', actText('stop1263', 'Stopped by {who} at {at}'), by] : [`${Math.floor(retryRan() / 60)}:${String(retryRan() % 60).padStart(2, '0')}`, 'run', 'Running, a retry of 1234' + how, by]]) }
  if (retried && dayHeld(time)) job('Check customers', 'wait', `Held by maintenance until ${maintNow(time).until}. The day is loaded`)
  else if (retried) { const at = dayStart(), ran = time > at.slice(0, 5) && time >= hhmm(minOf(at) + 2); job('Check customers', ran ? 'ok' : 'run', ran ? 'Runs next when the next day is loaded' : `Running since ${at.slice(0, 5)}, for today. It waited for Nightly orders`, at.slice(0, 5), ran ? '1 min 8 s' : 'just started'); if (!SAVED.has('day no')) SAVED.set('day no', SAVED.get('held starts')?.day?.no || (takenNos().includes(1264) ? nextHand() : 1264)); EXECS.push([SAVED.get('day no'), 'Check customers', 'customers', at, ran ? '1:08' : '0:31', ran ? 'ok' : 'run', ran ? 'Succeeded' : 'Running', 'Day is loaded']) }
  for (const r of handAll()) {
    const list = r.test ? JOBS_TEST : JOBS, j = list.find(x => x[0] === r.job) || ['', '', '', '', '', '', '', r.project || 'platform-ops']
    // A job under a shared limit waits for its place, and begins when the other one ends.
    const isOff = j[1] === 'off', web = !r.test && !r.look && needsWeb(r.job, r.hosts || (v => v ? machinesOf(v.split(',')[0]) : undefined)(r.values?.find(v => v[0] === 'hosts')?.[1])), holder = web && !r.stopped && EXECS.find(e => e[5] === 'run' && e[0] !== r.no && e[0] !== 1250 && LIMITS['Web hosts'].jobs.includes(e[1]))
    if (holder) { const say = `Waits for the limit Web hosts, held by ${holder[1]} ${holder[0]}`; r.waited = holder[0]; EXECS.push([r.no, r.job, j[7], r.at, '0:00', 'wait', say, r.who + ', Run now']); if (isOff) { besideOff(j, `${r.no} waits for Web hosts`); continue } j[2] = `Execution ${r.no} waits for the limit Web hosts, held by ${holder[1]} ${holder[0]}`; j[1] = 'wait'; j[3] = r.at.slice(0, 5); j[4] = 'not begun yet'; continue }
    if (r.waited && r.waited === 1260 && !r.begun && r.at > '08:49:26') delete r.waited
    if (r.waited && !r.begun && !r.stopped) r.begun = r.waited === 1260 && !DONE.has('stop1260') ? '08:49:26' : time.slice(0, 5) + ':31'
    const sec = t => t.split(':').reduce((a, x) => a * 60 + Number(x), 0), gone = Math.max(6, sec(time.slice(0, 5) + ':37') - sec(r.begun || r.at)), full = usualSeconds(r.usual || j[5]), fin = r.fin && sec(r.fin) - sec(r.begun || r.at), over = !r.stopped && (!!r.fin || gone >= full + (r.hosts ? 60 : 0)), took = r.stopped ? r.waited && !r.begun ? 0 : 6 : r.fin ? fin : Math.min(gone, full), say = `${Math.floor(took / 60)}:${String(took % 60).padStart(2, '0')}`, st = r.stopped ? 'stop' : over ? 'ok' : 'run', project = j[7]
    ;(r.test ? TEST_RUNS : EXECS).push([r.no, r.job, project, r.begun || r.at, say, st, r.stopped ? `Stopped by ${r.stopped}` : over ? r.look ? r.job === 'Check hosts' ? 'Succeeded' : 'Preview only, nothing changed' : r.hosts ? `Succeeded, ${r.hosts.length} of ${plural(r.hosts.length, 'machine')}` : 'Succeeded' : r.note ? 'Running, ' + r.note : 'Running', r.who + (r.look && r.job !== 'Check hosts' ? ', Preview' : r.how ? ', ' + r.how : ', Run now'), ...r.test ? ['today', releaseNow(project, 'test')] : []])
    if (r.look) continue
    if (isOff) { besideOff(j, st === 'run' ? `${r.no} runs since ${(r.begun || r.at).slice(0, 5)}, started by ${r.who}` : st === 'ok' ? `${r.no} succeeded, started by ${r.who}` : `${r.no} was stopped by ${r.stopped}`); j[3] = (r.begun || r.at).slice(0, 5); j[4] = st === 'run' ? took < 60 ? `${took} s so far` : `${Math.floor(took / 60)} min so far` : took < 60 ? `${took} s` : `${Math.floor(took / 60)} min ${took % 60} s`; continue }
    if (r.past) j[2] = j[2].replace(/\. Before that.*/, '')
    if (r.past && st === 'run') { j[2] = `${off['rest:' + r.job] ? 'Loads 1 December' : 'Loads 22 past days'} now. ${j[2]}`; j[1] = 'run' }
    else if (st === 'run') { j[2] = `Running since ${r.at.slice(0, 5)} as ${r.no}, started by ${r.who}${r.note ? ', ' + r.note : ''}. ${j[1] === 'bad' ? 'Runs next tomorrow at 02:15' : r.job === 'Roll out shop' ? 'By hand only' : j[2]}`; j[1] = 'run' } else if (st === 'ok' && ['bad', 'run', 'none', 'wait', ...r.sizes ? ['stop', 'unk'] : []].includes(j[1])) j[1] = 'ok'; else if (r.stopped && (r.job === 'Nightly orders' || r.sizes)) j[1] = 'stop'
    if (r.sizes && r.ver && st !== 'run') j[2] = st === 'ok' ? `By hand only. ${r.no} put ${r.ver} on ${r.hosts.length === 1 ? r.hosts[0] : `${r.hosts.length} machines`}` : `By hand only. ${r.no} was stopped by ${r.stopped}`
    j[3] = r.at.slice(0, 5); j[4] = st === 'run' ? took < 60 ? `${took} s so far` : `${Math.floor(took / 60)} min so far` : took < 60 ? `${took} s` : `${Math.floor(took / 60)} min ${took % 60} s`
  }
  afterRuns(time); EXECS.sort((a, b) => a[0] - b[0]); holdNow(); planNow()
}
/** Before a state is opened by address: no screen that was open goes on showing what somebody did in the morning before. What a page is about stays. */
/* ---- one fresh sign-in counts for 10 minutes ---- */
/** The sign-ins of the last minutes: 'kind|person|server' and the mock's clock at that moment. */
const SIGNED = new Map()
/** The kinds that share a sign-in. approve: releases and packages. machine: lists, groups and commands of machines. rows: rows that leave the server. access: roles, keys, builders. debug: a debugger that attaches. */
/** Rows that a run keeps from each step, to look at them later: 200 when nobody changed it. rowsKept() is the setting of this computer, in Options, Runs on this computer. */
const ROWS_KEPT = 200, rowsWrong = v => /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 10000 ? '' : 'Type a whole number from 1 to 10000', rowsKept = () => { const v = WORK.options['runs.6']; return v !== undefined && !rowsWrong(v) ? Number(v) : ROWS_KEPT }
const SIGN_KINDS = { approve: 'approvals and going back to a release', machine: 'changes to machines', rows: 'rows that leave the server', access: 'changes to access', debug: 'attaching a debugger', test: 'tests at a new address', trust: 'what this server accepts', server: 'settings of this server' }
const signKey = (kind, srv, by) => [kind, by || (typeof person === 'undefined' ? 'kari' : person) || 'kari', srv || 'prod'].join('|')
const minutesOf = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m }
/** The time of a sign-in that still counts for this kind of action on this server, or ''. */
const signedIn = (kind, srv, by) => { const at = SIGNED.get(signKey(kind, srv, by)), d = at ? minutesOf(nowTime()) - minutesOf(at) : -1; return d >= 0 && d < 10 ? at : '' }
/** Remembers a sign-in that just succeeded. */
const signNow = (kind, srv, by) => { SIGNED.set(signKey(kind, srv, by), nowTime()) }
/**
 * A main button that needs a fresh sign-in. The first press opens the sheet (ask), and within 10 minutes the next one acts at once (done) and a quiet
 * line stands before it. signBtn('Approve finance 41 on rune-prod', 'approve', {by, srv, ask: {set: 'dlg=sign'}, done: {do: 'sign'}, off, why, ...btn}).
 * The button inside the sheet remembers the sign-in: signs: 'approve:prod:jonas', or signNow() where it is handled in code.
 */
const signBtn = (label, kind, o = {}) => { const { ask = { set: 'dlg=sign' }, done = { do: 'sign' }, by, srv, ...rest } = o, now = !rest.off && signedIn(kind, srv, by); return `${now ? signNote(kind, srv, by) : ''}${pri(label, { ...rest, ...now ? done : ask })}` }
/** The quiet line beside a button that does not ask again: 'Signed in at 08:44, counts until 08:54'. '' when a sign-in is needed. */
const signNote = (kind, srv, by) => { const at = signedIn(kind, srv, by); if (!at) return ''; const t = minutesOf(at) + 10; return `<span class="xs dim row g4" title="One sign-in counts 10 minutes for ${esc(SIGN_KINDS[kind] || 'this kind of action')} on ${esc(PLACES[srv || 'prod']?.[0] || 'this server')}">${icon('shield', 's')}Signed in at ${at}, counts until ${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}</span>` }
function forgetActs() {
  for (const [id, s] of [...HOLD, ...Object.values(OPEN).flat().map(e => [e.id, e.s])]) for (const k of s && ACTS_SHOWN[id] ? Object.keys(s) : []) {
    const shown = x => ACTS_SHOWN[id](x)?.length || 0, { [k]: was, ...rest } = s, first = SCENES.get(id)?.start?.[k]; if (first !== undefined) rest[k] = first
    if (!['no', 'm', 'job', 'as', ...id.startsWith('runs/') ? ['x'] : []].includes(k) && shown(rest) < shown(s)) { if (first === undefined) delete s[k]; else s[k] = first }
  }
}
/** Takes an act back: an execution that was stopped is retried and waits again. No open screen goes on showing it as done. */
/** Does an act from a screen that has no state of its own for it, such as a dialog over another page. */
function doAct(k, by) { DONE.set(k, 'before'); { const at = lastOf([ACTS[k].at, clockMin]); ACTED.set(k, { at, full: tickAt(at === ACTS[k].at && ACTS[k].full || at), by: by || person }) } worldNow() }
function undoAct(k) { DONE.delete(k); ACTED.delete(k); for (const [id, s] of [...HOLD, ...Object.values(OPEN).flat().map(e => [e.id, e.s])]) if (ACTS_SHOWN[id]?.(s)?.includes(k)) { if (k.startsWith('skip')) { const left = (s.skip === '1' ? '91' : s.skip || '').split(',').filter(n => n && 'skip' + n !== k).join(','); if (left) s.skip = left; else delete s.skip } else { const left = k.startsWith('stop') && (s.gone || '').split(',').filter(n => n && 'stop' + n !== k).join(','); if (left) s.gone = left; else delete s.gone; delete s.answered } } worldNow() }
/* Versions of Production and the audit record: every change that is saved here gets its number and its line. */
/** The number that the next saved change gets. A new job has one too. */
const nextVersion = () => Math.max(212, ...(SAVED.get('versions') || []).map(v => Number(v[0]) || 0), ...JOBS.filter(j => j.made).map(j => j.made.version)) + 1
/** The time with seconds of what is done now. It is always later than what was written down before it. at: when it happened, if that is known. */
function tickAt(at) {
  const had = SAVED.get('audit') || [], last = lastOf([had[0]?.at || '', ...handAll().filter(r => !r.test).map(r => r.at), ...[...ACTED.values()].map(a => a.full || '')]), want = at?.length > 5 ? at : `${at || nowTime()}:${['07', '19', '26', '38', '44', '53'][had.length % 6]}`; if (want > last) return want
  const sec = minOf(last) * 60 + Number(last.slice(6)) + 4; return `${hhmm(Math.floor(sec / 60))}:${String(sec % 60).padStart(2, '0')}`
}
/** Notes a change as a version: who is a key of PEOPLE, changes are [[thing, part, before, after]], kind is Jobs, Events, Calendars or Values. o: {why, job, plain (no number, for on and off), undo: {what the page needs to put it back}}. Gives the number. */
function noteVersion(who, title, changes, kind, o = {}) { const no = o.plain ? '' : String(nextVersion()); SAVED.set('versions', [Object.assign([no, `Wed 23 Dec ${o.at || nowTime()}`, who, title, o.why || '', changes, kind, o.job || ''], { undo: o.undo }), ...SAVED.get('versions') || []]); tellAudit(who, o.did || (kind === 'Values' ? 'Changed connections and values' : `Changed ${kind.toLowerCase().replace(/s$/, '')}`), title + (no ? `, version ${no}` : ''), { g: kind === 'Jobs' && o.plain ? 'x' : 'r', why: o.why, was: changes.map(c => `${c[1]} ${c[2]}`).join(', '), now: changes.map(c => `${c[1]} ${c[3]}`).join(', ') }); worldNow(); return no }
/* Test and Development have one counter each as well. lowSaves gives what was saved there since the mock was opened, the newest first: {no, by, at, what, kind, rows}. noteLow adds to it and gives the number. */
const lowSaves = at => SAVED.get('low ' + at) || [], lowVersion = at => ({ test: 88, dev: 87 })[at] + lowSaves(at).length
const noteLow = (at, by, what = '', kind = '', rows = []) => { const no = String(lowVersion(at) + 1); SAVED.set('low ' + at, [{ no, by, at: nowTime(), what, kind, rows }, ...lowSaves(at)]); return no }
/** The calendars that were copied to an environment. The two of the story are in Production and Test from the start. */
const calsAt = at => [...new Set([...at === 'dev' ? [] : ['Norway', 'Banks'], ...Object.keys((SAVED.get('cal copies') || {})[at] || {}).filter(k => k !== 'stock')])]
/** What became of the version that a changed connection or value was saved in: approved (live), or ended before it ever counted. An ended change has no way back to offer. */
function noteFate(c, say, live = false) { const v = c?.ver && (SAVED.get('versions') || []).find(x => x[0] === c.ver); if (!v) return; v.fate = { id: c.id, say, live, parts: c.rows.map(r => r[0]), pw: !!c.pw }; if (!live) for (const k of Object.keys(v.undo || {})) if (k === 'v_' + c.id || k.startsWith(`c_${c.id}_`)) delete v.undo[k] }
/** The rows of a version that counted: without those of a change that waits for its approval, was taken back, sent back or replaced. */
const countedRows = v => { const c = connWaits(), f = v.fate && !v.fate.live ? v.fate : c?.ver && c.ver === v[0] ? { id: c.id, parts: c.rows.map(r => r[0]), pw: c.pw } : null; return f ? v[5].filter(([id, part]) => !(id === f.id && (part === 'Value' || f.parts.includes(part) || f.pw && /^(password|key|token|secret)$/i.test(part)))) : v[5] }
/** The version of Production that counts now: the newest that holds a change which counted. */
const versionNow = () => ENV_VERSIONS.find(v => v[0] && (countedRows(v).length || !v[5].length))
/** What to say of it beside the version: "Taken back by Mateo Silva at 08:44", with the name in front when the version holds more than that change. */
const fateOf = v => { const c = connWaits(), say = v.fate?.say || (c?.ver && c.ver === v[0] ? 'Waits for approval' : ''), id = v.fate?.id || c?.id; return say && v[5].some(d => d[0] !== id) ? `${id}: ${say[0].toLowerCase()}${say.slice(1)}` : say }
/** One line in the audit record. g: a access and server, r releases and settings, x executions. */
/** A saved change of a connection or a value that did not go live: taken back by the person who saved it ('gone'), or sent back by an approver ('back'). Its page still says what it was. */
const endConn = (c, by, end = 'gone', reason = '') => { const endAt = nowTime().slice(0, 5); if (connSent()?.id === c.id) SAVED.delete('conn sent'); SAVED.set('conn past', [{ ...c, end, endBy: by, endAt, reason }, ...SAVED.get('conn past') || []]); noteFate(c, `${end === 'back' ? 'Sent back' : 'Taken back'} by ${PEOPLE[by][0]} at ${endAt}`); tellAudit(by, end === 'back' ? 'Sent back change' : 'Took back change', `${c.id}, ${c.now}`, { g: 'r', why: reason }); worldNow() }
const tellAudit = (who, did, on, o = {}) => SAVED.set('audit', [{ who, did, on, g: 'x', ...o, at: tickAt(o.at) }, ...SAVED.get('audit') || []])
/** What was done since about the thing a message tells of: [words of the message, act, what to say, button, where]. A function for where asks when it is drawn. */
const MESSAGE_SAID = [
  ['1238', 'settle', 'Card settlement 1238: settled by', 'Open 1238', () => 'runs/unknown?settled=1'], ['1238', 'stop1238', 'Card settlement 1238: stopped by', 'Open 1238', () => runPage(1238)],
  ['1234', 'fresh', 'Nightly orders 1234: canceled by', 'Open 1234', () => runPage(1234)], ['1234', 'stop1263', 'Nightly orders 1263, the retry of 1234: stopped by', 'Open 1263', () => runPage(1263)], ['1234', 'retried', 'Nightly orders 1234: loaded by 1263, retried by', 'Open 1263', () => runPage(1263)], ['1234', 'orders', 'Nightly orders 1234: retried by', 'Open 1263', () => runPage(1263)],
  ['1250', 'patch', 'Patch hosts 1250: approved by', 'Open 1250', () => runPage(1250)], ['1250', 'patchlater', 'Patch hosts 1250: approved for later by', 'Open 1250', () => runPage(1250)], ['1250', 'refuse', 'Patch hosts 1250: refused by', 'Open 1250', () => runPage(1250)], ['1250', 'stop1250', 'Patch hosts 1250: stopped by', 'Open 1250', () => runPage(1250)],
  ['1240', 'partners', 'Export partners 1240: goes on, decided by', 'Open 1240', () => runPage(1240)], ['1240', 'stop1240', 'Export partners 1240: stopped by', 'Open 1240', () => runPage(1240)],
  ['finance 41', 'approve', 'finance 41: approved by', 'Open the release', () => 'servers/deploy?st=live'], ['finance 41', 'book', 'finance 41: booked by', 'Open the release', () => 'servers/deploy?st=book&when=at'], ['finance 41', 'sendback', 'finance 41: sent back by', 'Open the release', () => 'servers/deploy?st=back'], ['finance 41', 'withdraw', 'finance 41: taken back by', 'Open the release', () => 'servers/deploy?st=gone'], ['web-03 differs', 'nginx', 'web-03: put right by', 'Open web-03', () => 'hosts/machine?m=web-03']
]
/** The list under the bell as it stands now: what is done says so, with who and when, and leads to what became of it. */
const messagesNow = (who, time) => messagesFor(who, time).map(m => {
  const x = /^Jonas Lind wrote/.test(m[2]) ? undefined : MESSAGE_SAID.find(x => m[2].includes(x[0]) && DONE.has(x[1])); if (!x) return m
  const by = PEOPLE[actBy(x[1])]?.[0] || ({ approve: 'Jonas Lind', book: 'Jonas Lind', sendback: 'Jonas Lind', patch: 'Priya Raman', patchlater: 'Priya Raman', refuse: 'Priya Raman', stop1250: 'Mateo Silva', nginx: 'Mateo Silva' })[x[1]] || 'Kari Nordby'
  return [m[0], /refuse|stop/.test(x[1]) ? 'info' : 'ok', `${x[2]} ${by} ${actAt(x[1])}`, x[3], x[4]()]
})
/** The page of an execution of Production by its number. */
/** Where a graph opens: its own file, never the one that happens to be nearest. */
const graphGo = name => name === 'import-invoices' ? 'graph/for-each' : fileNamed(name)?.go || (fileNamed(name) ? `shell/uses?of=${fileNamed(name).path}` : 'shell/explorer')
/** Where a release opens, such as "finance 40": its row in the history. */
const releaseGo = (text, where = 'prod') => { const [project, no] = String(text).split(' '); return `servers/releases?view=history&proj=${project}&henv=${where}&row=${no}` }
const runPage = no => ({ 1234: 'runs/execution', 1238: 'runs/unknown', 1240: 'runs/waiting', 1243: 'hosts/drift', 1250: 'runs/waiting?kind=patch', 1255: 'hosts/preview', 1257: 'runs/waiting?kind=track', 1260: 'hosts/rollout-live', 1261: 'runs/live?no=1261', get 1263() { return DONE.has('orders') && !DONE.has('retried') ? DONE.has('stop1263') ? 'runs/live?t=38&stopped=1' + retryQ() : `runs/live?t=${retryT()}&play=1${retryQ()}` : 'runs/live?t=149' + retryQ() } })[Number(no)] || handRun(no)?.go || (no ? `runs/execution?x=${no}${handRun(no) ? '&sel=whole' : ''}` : 'runs/executions')
/** Whether an execution is still in the state it had when the mock was opened. */
const asBefore = no => typeof WORLD === 'undefined' || [5, 6].every(k => WORLD.runs.find(e => e[0] === +no)?.[k] === EXECS.find(e => e[0] === +no)?.[k])
/** What still waits for a person in a job: its execution, as long as nobody has done anything about it. */
const OPEN_RUNS = { 'Nightly orders': 1234, 'Card settlement': 1238, 'Patch hosts': 1250, 'Export partners': 1240 }
const stillOpen = name => { const no = OPEN_RUNS[name], was = no && WORLD.runs.find(e => e[0] === no); return !!no && asBefore(no) && !(no === 1234 && ['orders', 'retried', 'fresh'].some(k => DONE.has(k))) }
/** Whether a job needs a person now, in any environment: j is its row, us or test say where. Every list and count of jobs asks here. */
const needsPerson = (j, where = 'prod') => where !== 'prod' ? ['bad', 'unk'].includes(j[1]) : stillOpen(j[0]) || j[0] === 'Nightly orders' && repairOf()?.st === 'stop' || j[0] === 'Roll out shop' && rollAt() === 'c'
/** Where a start by hand is asked: one dialog for every job, in every environment. A rollout and the lab machines have the one that also asks for machines. */
const runNowGo = (name, test) => name === 'Patch hosts' && test ? 'hosts/run-on-some?job=lab' : !test && { 'Roll out shop': 'hosts/run-on-some?t=', 'Patch hosts': 'hosts/run-on-some?job=patch', 'Check hosts': 'hosts/run-on-some?job=check' }[name] || `runs/start?${test ? 'env=test&' : ''}job=${({ 'Nightly orders': 'orders', 'Card settlement': 'settle', 'Check customers': 'check', 'Stage combo': 'combo', 'Month-end sales': 'month', 'Patch hosts': 'patch' })[name] || name}`
/** The last executions of a job in any environment, as one row of bars. Of other servers only the outcomes are known here, so their bars have one height. */
const lastOf14 = j => {
  if (!j.test && jobNamed(j[0])) return j.made ? '<span class="dim">none yet</span>' : lastRuns(runsOf(j[0]), { press: true })
  const all = [...j[9]].filter(c => c !== '-'), of = j.test ? TEST_RUNS.filter(r => r[1] === j[0]).at(-1) : null
  return lastRuns(all.map((c, k) => { const back = all.length - 1 - k; return { no: back ? `${back} before the last` : of?.[0] || 'The last', at: back ? j[6] : j[3], sec: 1, st: { o: 'ok', x: 'bad', '?': 'unk', w: 'wait', r: j.test ? 'run' : 'heard' }[c] } }), { h: 14 })
}
/** The jobs that were deleted here since the mock was opened, by name. */
const deletedJobs = test => SAVED.get('jobs/acted')?.[test ? 'test:deleted' : 'deleted'] || []
/** The jobs that an environment has now, without the deleted ones. at is a key of JOBS_AT. Every count and choice of jobs reads it. */
const jobsThere = (at = 'prod') => { const gone = at === 'prod' || at === 'test' ? deletedJobs(at === 'test') : []; return JOBS_AT[at].jobs.filter(j => !gone.includes(j[0])) }
/** What needs a person first, then what runs, waits and the rest: the order of every list of jobs. */
const jobOrder = list => { const at = j => ({ bad: 0, unk: 0, run: 1, wait: 2 })[j[1]] ?? (j[0] === 'Patch hosts' && stillOpen(j[0]) && !j.test ? 0 : 3); return [...list].sort((a, b) => at(a) - at(b)) }
/** The list of all connections of Production, the same beside every one of them. o: {bad: names whose last test failed, dirty: whether a name has unsaved changes, attrs: what a press does}. */
const connectionRail = (id, o) => { const slim = innerWidth < 1400; return `<nav class="br scroll" style="width:${slim ? 168 : 210}px;flex:none;background:var(--side-bar);padding:6px 0" data-keep="rail">${each(Object.entries(CONNECTIONS), ([k, c]) => { const bad = o.bad(k); return `<button type="button" class="tr ${k === id ? 'sel' : ''}" style="padding-left:12px;height:26px" title="${k}, ${c.kind}" ${attrs(o.attrs(k))}><span class="${bad ? 'bad' : 'ok'}" title="${bad ? 'Last test failed' : 'Last test worked'}">${icon(bad ? 'error' : 'pass')}</span><span class="lb">${k}</span><span class="mt">${o.dirty(k) ? `<span class="acc">${icon('circle-small-filled', 's')}</span>` : ''}${slim ? '' : c.kind}</span></button>` })}</nav>` }
/** A start by hand of Stage stock clears old rows first, for a minute. It holds a place of the limit only when it loads. */
const clearsYet = e => minOf(nowTime()) - minOf(e[3]) < 1
/** What a person did to a worker: {'prod-02': {st: 'drain' | 'ready' | 'gone', who, at, why, ver}}. 1250: {to: 'prod-01'} is an execution that waits on another worker now. */
const noteWorker = (name, o) => { if (o.who) tellAudit(o.who, o.to ? 'Moved execution' : { drain: 'Drained worker', gone: 'Removed worker' }[o.st] || (o.ver ? 'Updated worker' : name === 'prod-04' ? 'Added worker' : 'Took worker back'), o.to ? `Patch hosts ${name}, to ${o.to}` : String(name), { g: 'a', why: o.why, ...o.at ? { at: o.at + ':26' } : {} }); SAVED.set('worker notes', { ...SAVED.get('worker notes'), [name]: { at: nowTime(), ...o } }); worldNow() }
/** The worker of pool default that takes the next execution, and the one where 1250 waits for its answer ('' when it does not wait). */
/** Maintenance in Production as a person started it: {who, until, why, at, over}. maintNow() is what holds starts back at this moment, or nothing. It ends by itself at its time, or when a person ends it. */
const maintNow = (time = nowTime()) => { const m = SAVED.get('maint'); return m && !m.over && m.until > time ? m : null }
const startMaint = (who, until, why = '') => { SAVED.set('maint', { who, until, why, at: lastOf([clockMin, nowTime()]) }); tellAudit(who, 'Started maintenance', `Production, until ${until}`, { g: 'r', why }); worldNow() }
const endMaint = who => { const m = maintNow(); if (!m) return; const at = `${nowTime()}:${['07', '19', '26', '38', '44'][(SAVED.get('audit') || []).length % 5]}`; SAVED.set('maint', { ...m, over: nowTime(), sec: at }); tellAudit(who, 'Ended maintenance', `Production, planned until ${m.until}`, { g: 'r', at }); worldNow() }
/** A state that shows Production in maintenance starts it, once. */
const maintOnce = (s, until = '09:30', why = 'New disk in DWH01') => { if (s.maint && !SAVED.has('maint')) startMaint('priya', until, why) }
/** What waits for the end of the maintenance, put into the sentences of the jobs. */
function maintJobs(time) {
  const m = maintNow(time); if (!m) return
  const say = (name, text) => { const j = jobNamed(name); if (j && !jobOff(name) && j[1] !== 'off') j[2] = text(j) }, due = heldTo(m.until)
  if (due.length) say('Sync loyalty', () => `Held by maintenance until ${m.until}. ${due[0] > time ? 'Would run' : 'Would have run'} at ${due[0]}`)
  say('Import invoices', j => `${j[1] === 'run' ? 'Running now. New files are' : 'Held by maintenance. Starts 91 and 92 and new files are'} kept and loaded after ${m.until}`); say('Track parcels', j => `${j[1] === 'wait' ? j[2] + '. ' : ''}Carrier updates are kept until ${m.until}`)
}
/** The start of Sync loyalty at 08:45: on time, or when the maintenance that held it was over. Nothing while it is held. */
const loyaltyAt = time => { const m = SAVED.get('maint'), end = m && (m.over || m.until), held = SAVED.get('held starts')?.loyal?.at.slice(0, 5); return held ? held <= time ? held : '' : m && m.at < '08:45' && end > '08:45' ? end <= time ? end : '' : '08:45' }
/** Check customers begins when the retry has loaded the day, or when the maintenance that held it is over. dayHeld: when it was asked, as long as it is held. */
const dayStart = () => { const m = SAVED.get('maint'), at = retryFacts().end, hm = at.slice(0, 5), end = m && (m.over || m.until); return SAVED.get('held starts')?.day?.at || (m && m.at <= hm && end > hm ? end + ':00' : at) }
const dayHeld = (time = nowTime()) => DONE.has('retried') && !SAVED.get('held starts')?.day && maintNow(time) && dayStart() !== retryFacts().end ? retryFacts().end : ''
/** The starts that were booked by hand for a later time: [{no, job, day: '26 Dec', time, who, at}]. */
const bookedStarts = name => (SAVED.get('booked') || []).filter(b => !name || b.job === name), bookStart = b => { const no = 93 + (SAVED.get('booked no') || 0); SAVED.set('booked no', no - 92); SAVED.set('booked', [...bookedStarts(), { no, at: nowTime(), ...b }]); return no }
/** What the two start dialogs ask of a booked start: the day, the time, and until when it may begin. bookBad() is the mistake in it, as a sentence. */
const bookWhen = s => ({ day: s.day || '26 Dec', time: s.time ?? '03:00', late: s.late ?? '05:00' }), bookBad = s => s.when === 'at' && Object.values(bookWhen(s)).slice(1).some(t => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) ? 'Write both times like 03:00' : ''
const bookRow = s => `${seg('when', s.when === 'at' ? 'at' : 'now', [['now', 'Now'], ['at', 'At a time']])}${s.when === 'at' ? `${select(bookWhen(s).day, ['24 Dec', '25 Dec', '26 Dec', '27 Dec', '28 Dec'], { set: 'day', w: 90, label: 'Day' })}${input(bookWhen(s).time, { set: 'time', w: 64, label: 'Time' })}<span class="dim sm">not after</span>${input(bookWhen(s).late, { set: 'late', w: 64, label: 'Not after' })}<span class="dim sm">Europe/Oslo</span>` : ''}`
/** Books it, notes it in the audit record and shows it in line. what: the values and machines it takes, if they are its own. */
const bookIt = (s, job, by, what = '') => { const w = bookWhen(s), no = bookStart({ job, ...w, who: PEOPLE[by][0], what }); tellAudit(by, 'Booked start', `${job}, start ${no}, ${w.day} ${w.time}`, { g: 'x' }); toast(`Start ${no} is booked for ${job}. It gets its execution number when it begins`, 'ok'); go(`runs/queue?booked=1&row=s${no}`) }
/** '26 Dec' as '26 December'. */
const longDay = d => d.replace(/\bDec$/, 'December').replace(/\bJan$/, 'January')
/** The starts of Sync loyalty that a maintenance until then holds back. */
const heldTo = until => Array.from({ length: 53 }, (_, k) => 525 + k * 15).filter(m => m < (+until.split(':')[0] || 0) * 60 + (+until.split(':')[1] || 0)).map(m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`).filter(t => t > (maintNow()?.at || nowTime()))
const heldText = until => { const t = heldTo(until), n = t.length; return n ? `Sync loyalty ${n > 3 ? `${n} times, ${t[0]} to ${t.at(-1)}` : n > 1 ? `${t.slice(0, -1).join(', ')} and ${t.at(-1)}` : t[0]}. It runs ${n > 1 ? 'once ' : ''}afterwards` : 'Nothing' }
const freeWorker = (but = '') => { const on = WORKERS.filter(w => w.pool === 'default' && w.st === 'ready' && w.name !== but); return (on.find(w => w.used < w.places) || on[0] || WORKERS[0]).name }
/** The places in use and to give in a pool: {used, open, say: 'prod-01, prod-02. prod-03 is draining'}. */
const poolNow = name => { const own = WORKERS.filter(w => w.pool === name), on = own.filter(w => w.st !== 'drain'), out = own.filter(w => w.st === 'drain').map(w => w.name); return { used: own.reduce((n, w) => n + w.used, 0), open: on.reduce((n, w) => n + w.places, 0), say: [on.map(w => w.name).join(', '), out.length ? `${out.join(' and ')} ${out.length > 1 ? 'take' : 'takes'} no new work` : ''].filter(Boolean).join('. ') } }
/** Who holds the places of the shared limits, and what each worker runs: always what runs in EXECS. */
function holdNow() {
  const on = EXECS.filter(e => e[5] === 'run'), limits = SAVED.get('doc prod/limits')?.mine || {}
  for (const [name, l] of Object.entries(LIMITS)) { l.places = +(limits['n:' + name] || WORLD.places[name]); l.was = WORLD.places[name]; l.since = l.places === l.was ? '' : limits['at:' + name] || '' }
  for (const [name, l] of Object.entries(LIMITS)) l.held.splice(0, 1e9, ...WORLD.held[name].filter(h => on.some(e => e[0] === h[2])), ...on.filter(e => e[0] === 1263 && l.jobs.includes(e[1])).map(e => [e[1], 'Merge order lines', e[0], '08:46:20']),
    ...on.filter(e => handRun(e[0]) && l.jobs.includes(e[1])).flatMap(e => ({ 'Stage stock': clearsYet(e) ? [] : ['Read the stock counts'], 'Stage deps': clearsYet(e) ? [] : ['Fill stg.StockDeps'], 'Stage combo': clearsYet(e) ? [] : ['Merge stock'], 'Import invoices': ['Load into staging'], 'Nightly orders': ['Merge order lines'], 'Month-end sales': ['Add to stg.Sales'], 'Roll out shop': ['the whole execution'], 'Sync loyalty': ['Send the batch'], 'Patch hosts': ['the whole execution'] }[e[1]] || []).map(step => [e[1], step, e[0], e[3]])))
  const drained = SAVED.get('worker notes') || {}; WORKERS.splice(0, 1e9, ...WORLD.workers.map(([w, was]) => { Object.assign(w, was); const n = drained[w.name]; if (n) { w.st = n.st; if (n.ver) w.ver = n.ver; w.note = n.st === 'drain' ? `Drained by ${PEOPLE[n.who][0]} at ${n.at}${n.why ? `: "${n.why}"` : ''}` : '' } return w }).filter(w => w.st !== 'gone'))
  if (drained['prod-04'] && drained['prod-04'].st !== 'gone') WORKERS.splice(Math.max(0, WORKERS.findLastIndex(w => w.pool === 'default') + 1), 0, { ...WORLD.workers[0][1], name: 'prod-04', mem: 1.1, heard: '1 s ago', runs: [], note: '', st: drained['prod-04'].st })
  for (const w of WORKERS) { w.runs = on.map(e => e[0]).filter(no => workerOf(no) === w.name); w.used = w.runs.length }
}
/** The clock of states that tell of a time but belong to no act. */
const CLOCKS = {
  'servers/guides': s => s.g === 'update' ? { 3: '08:56', 4: '08:59' }[s.n] : s.g === 'key' && s.n === '4' ? '08:50' : '', 'servers/backup': s => s.after ? '09:05' : '', 'servers/workers': s => s.joined ? SAVED.get('worker notes')?.['prod-04']?.at || '08:47' : '', 'servers/trust': s => s.seen ? '08:44' : s.tok ? '08:43' : '',
  'servers/deploy': s => s.case === 'mail' && s.st !== 'live' ? '08:44' : '', 'runs/unknown': s => s.settled && (s.looked === 'none' || s.ans === 'no') ? hhmm(minOf(DONE.has('settle') ? actAt('settle') : '08:43') + 1) : '', 'runs/retry-fixed': s => DONE.get('approve')?.startsWith('runs/') || DONE.get('fix')?.startsWith('runs/') ? s.fix === 'price' ? '09:48' : '08:58' : '', 'code/debug-rows': s => s.up ? '08:50' : '', 'code/debug-session': s => s.slept ? '08:59' : '', 'code/run-again': s => s.pop === 'history' ? '08:53' : ''
}
/** What a screen looks like when an act was done elsewhere: [act, scene, keys that must be free or as named, the state it opens in]. */
const CARRIED = [
  ['retried', 'jobs/job', { job: 'Nightly orders', case: '', env: '' }, { case: 'retried' }], ['retried', 'runs/execution', { x: '', after: '' }, { after: '1' }], ['retried', 'runs/executions', { after: '', gone: '', env: '' }, { after: '1' }], ['retried', 'runs/execution-timeline', { after: '' }, { after: '1' }], ['retried', 'runs/saved-values', { after: '' }, { after: '1' }],
  ['settle', 'runs/unknown', { settled: '', by: '', ans: '', looked: '', late: '', calls: '', open: '' }, { settled: '1' }], ['partners', 'runs/waiting', { kind: 'partners', on2: '', gone: '', pop: '' }, { on2: '1' }], ['track', 'runs/waiting', { kind: 'track', on2: '', gone: '', pop: '' }, { on2: '1' }], ['patch', 'runs/waiting', { kind: 'patch', answered: '', gone: '', pop: '' }, { answered: 'yes' }], ['patchlater', 'runs/waiting', { kind: 'patch', answered: '', gone: '', pop: '' }, { answered: 'later' }], ['refuse', 'runs/waiting', { kind: 'patch', answered: '', gone: '', pop: '' }, { answered: 'no' }],
  ...[['stop1240', 'partners'], ['stop1250', 'patch'], ['stop1257', 'track']].map(([k, kind]) => [k, 'runs/waiting', { kind, answered: '', on2: '', pop: '' }, { gone: '1' }]), ['stop1260', 'hosts/rollout-live', { no: '', x: '', at: '' }, { x: 'stopped' }], ['approve', 'servers/deploy', { case: '', cm: '', pj: '', st: '', dlg: '' }, { st: 'live' }], ['fix', 'servers/releases', { fix: '', held: '', view: '', case: '' }, { fix: '1' }]
]
