// The mock's parts: every function returns an HTML string. Screens are registered with scene() and walks with flow().
// Attributes do the clicking: data-go="area/screen?key=value", data-set="key=value;other=!", data-do="name:arg" (the
// screen's own on.name), data-menu="name:arg", data-toast="text|ok". A button with none of them says it is not drawn.
'use strict'
const SCENES = new Map(), FLOWS = new Map(), AREAS = []
const area = (id, title, text) => AREAS.push({ id, title, text })
/**
 * scene(id, {title, ws, sel, tab, render, ...}). Beside the basics:
 *  doc: s => 'job:' + s.job      the document this screen shows. Screens with one key share one tab
 *  frame: s => ({env: 'test'})   what the window around it says, see frameOf()
 *  overlay: 'graph/canvas'       a box over the screen that was there. The named one stands below when nothing was
 *  menubar: s => ({Graph: [rows]})  entries of its own, first in that menu
 *  wires: true                   a press on a wire sets wire=from>to
 */
const scene = (id, spec) => { if (SCENES.has(id)) throw new Error('Two screens are called ' + id); SCENES.set(id, { id, area: id.split('/')[0], states: {}, ...spec }) }
const flow = (id, spec) => FLOWS.set(id, { id, ...spec })

/* ---- what the window says about the screen in it ---- */
const FRAME = { server: 'rune-prod', env: '', envName: '', servers: 3, answering: 2, lost: { 'rune-prod-us': '08:31' }, project: 'finance', branch: 'main', changed: 4, behind: 2, errors: 0, warnings: 2, needs: 7, alerts: 4, running: 2, messages: 3, updated: '3 s ago', person: 'kari', values: 'test', worker: 'Local worker ready' }
/** Server and name of each environment, by its short key. */
const PLACES = { prod: ['rune-prod', 'Production'], us: ['rune-prod-us', 'Production'], test: ['rune-dev', 'Test'], dev: ['rune-dev', 'Development'], lap: ['this computer', 'This computer'] }
let frameNow = null
/** The frame of the screen that is drawn now. Safe while the files load: then it is today's story. app.js fills frameNow. */
const frameOf = () => { try { return frameNow ? frameNow() : { ...FRAME } } catch { return { ...FRAME } } }

const esc = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const attrs = o => ['go', 'set', 'do', 'menu', 'toast', 'ctx'].filter(k => o[k] !== undefined).map(k => ` data-${k}="${esc(o[k])}"`).join('') + (o.tip || typeof o.off === 'string' ? ` title="${esc(typeof o.off === 'string' && o.off ? o.off : o.tip)}"` : '') + (o.off ? ' disabled' : '') + (o.hit ? ` data-hit="${o.hit}"` : '') + (o.signs ? ` data-signs="${esc(o.signs)}"` : '')
const each = (list, fn) => list.map(fn).join('')
// Drawn here because the icon font has no such sign, or draws it with coloured edges at this size.
Object.assign(ICON_PATHS, {
  'chevron-down': 'M4.5 6.5 8 10l3.5-3.5', 'chevron-up': 'M4.5 9.5 8 6l3.5 3.5', 'chevron-right': 'M6.5 4.5 10 8l-3.5 3.5', 'chevron-left': 'M9.5 4.5 6 8l3.5 3.5',
  hourglass: 'M4 2.5h8M4 13.5h8M5 2.5v2.2c0 1.5 3 2.3 3 3.3s-3 1.8-3 3.3v2.2M11 2.5v2.2c0 1.5-3 2.3-3 3.3s3 1.8 3 3.3v2.2',
  heard: 'M8 2.5a5.5 5.5 0 0 1 4.8 2.8M13.5 8a5.5 5.5 0 0 1-1.6 3.9M8 13.5a5.5 5.5 0 0 1-4.8-2.8M2.5 8a5.5 5.5 0 0 1 1.6-3.9M6.7 6.6a1.4 1.4 0 1 1 1.9 1.3c-.4.2-.6.4-.6.9M8 10.6v.1',
  timeline: 'M2.5 2.5v11h11M5 5h5M7 8h5M5 11h3',
  // A value that stands still: two lines between two posts.
  fixed: 'M5 3H3.5v10H5M11 3h1.5v10H11M6 6.7h4M6 9.3h4'
})
/** A wrist watch says nothing about waiting: the font's 'watch' is always drawn as the hourglass of the states. */
const icon = (id, cls = '') => id === 'watch' ? icon('hourglass', cls) : ICON_PATHS[id]
  ? `<svg class="i ${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${id.startsWith('chevron') ? 1.3 : ICON_STROKE}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICON_PATHS[id]}"/></svg>`
  : ICON_CODES[id] ? `<span class="i c ${cls}" aria-hidden="true">&#${ICON_CODES[id]};</span>` : (missing.add('icon ' + id), '')
const missing = new Set()

/* ---- small parts ---- */
/**
 * btn(label, {go|set|do|menu|toast, icon, cls, on, more, key, short, off, why}). off: true or the reason as a sentence.
 * why: true writes that reason beside the button, 'below' under it. short: 1 or 2, how early a narrow bar takes the word away.
 * env: 'prod' puts the tag of the environment that it changes into the button. A main button that says "on rune-prod" or "to rune-prod" gets it by itself, env: '' takes it
 * away. In a dialog or a box the tag stands in the title, so its buttons show none.
 */
/** The server that the words of a button name: a tag stands on what changes Production. To submit a release changes nothing there yet. */
const namedEnv = text => /^Submit/.test(text) ? '' : /\b(on|to) rune-prod-us\b/.test(text) ? 'us' : /\b(on|to) rune-prod\b/.test(text) ? 'prod' : ''
const btn = (label, o = {}) => {
  const word = o.short ? `<span class="lose${o.short === true ? 1 : o.short}">${esc(label)}</span>` : esc(label)
  const html = `<button type="button" class="btn ${o.cls || ''}"${attrs(o.short && !o.tip ? { ...o, tip: label } : o)}${o.main ? ' data-main' : ''}${o.on !== undefined ? ` aria-pressed="${!!o.on}"` : ''}>${o.icon ? icon(o.icon) : ''}${word}${(e => e ? env(e) : '')(o.env ?? (/\b(pri|danger)\b/.test(o.cls || '') ? namedEnv(label) : ''))}${o.key ? `<span class="bkey">${esc(o.key)}</span>` : ''}${o.more ? icon('chevron-down', 's') : ''}</button>`
  return o.why && typeof o.off === 'string' && o.off ? `<span class="offw ${o.why === 'below' ? 'below' : ''}">${/below|after/.test(o.why) ? html : ''}<span class="why ${o.whyTone || ''}">${esc(o.off)}</span>${/below|after/.test(o.why) ? '' : html}</span>` : html
}
const pri = (label, o = {}) => btn(label, { ...o, cls: 'pri ' + (o.cls || '') })
const ib = (id, label, o = {}) => `<button type="button" class="ib ${o.cls || ''}" aria-label="${esc(label)}"${attrs({ tip: label, ...o })}${o.on !== undefined ? ` aria-pressed="${!!o.on}"` : ''}>${icon(id)}</button>`
/** Columns that hold personal data stay hidden in every grid until the eye beside them is pressed. */
const HIDDEN_COLUMNS = ['ShipAddress', 'ShipName', 'Email'], hid = (s, v) => s.show || !v ? v === null || v === undefined ? null : esc(v) : '<span class="dim">•••</span>'
const maskEye = s => ib(s.show ? 'eye' : 'eye-closed', s.show ? 'Hide masked values' : 'Show masked values', { set: 'show=!', on: !!s.show, hit: 'mask' })
const link = (label, o = {}) => `<button type="button" class="link"${attrs(o)}>${esc(label)}</button>`
const pill = (label, tone = '', id = '') => `<span class="pill ${tone}">${id ? icon(id) : ''}${esc(label)}</span>`
/** Every state: word, tone, icon. Icons on the canvas, pills, lists and charts all read this table. */
const STATES = {
  ok: ['Succeeded', 'ok', 'pass'], bad: ['Failed', 'bad', 'error'], unk: ['Unknown', 'warn', 'question'], part: ['Partly committed', 'warn', 'warning'], run: ['Running', 'info', 'loading'],
  wait: ['Waiting', '', 'hourglass'], approval: ['Waits for approval', 'warn', 'verified'], person: ['Waits for a person', 'warn', 'person'], file: ['Waits for a file', '', 'file'], answer: ['Waits for an answer', '', 'link'], queue: ['In line', '', 'list-ordered'], pause: ['Paused', 'warn', 'debug-pause'],
  skip: ['Not chosen', '', 'debug-step-over'], skipped: ['Skipped', '', 'debug-step-over'], cancel: ['Canceled', '', 'close'], stop: ['Stopped', '', 'stop-circle'], done: ['Marked as done', '', 'check'], kept: ['Kept', '', 'history'], look: ['Only looked', '', 'eye'],
  away: ['Not answering', 'bad', 'debug-disconnect'], heard: ['Was running when last heard', '', 'heard'], late: ['Late', 'warn', 'clockface'], plan: ['Planned', '', 'agent-schedule'], block: ['Blocked', '', 'circle-slash'], off: ['Disabled', '', 'circle-slash'], none: ['Not started', '', 'circle-outline']
}
/** The state that a label belongs to. state('person', 'Waits for approval') would show two states at once, so the label wins and check.mjs names it. */
const stateFor = (key, label) => { const own = label && Object.keys(STATES).find(k => STATES[k][0].toLowerCase() === String(label).toLowerCase()); if (!own || own === key) return key; missing.add(`state '${key}' says "${label}", which is '${own}'`); return own }
const stateOf = key => STATES[key] || (missing.add('state ' + key), ['Not known', '', 'question'])
const state = (key, label) => { key = stateFor(key, label); return pill(label || stateOf(key)[0], stateOf(key)[1], stateOf(key)[2]) }
/** The state as an icon alone, or with its word: stIcon('wait', 'Waiting for Stage deps'). */
const stIcon = (key, label) => { key = stateFor(key, label); return `<span class="sti ${stateOf(key)[1] || 'dim'}" title="${esc(label || stateOf(key)[0])}">${icon(stateOf(key)[2], key === 'run' ? 'spin' : '')}${label ? `<span>${esc(label)}</span>` : ''}</span>` }
const ENVS = { prod: 'PROD', us: 'PROD US', test: 'TEST', dev: 'DEV', lap: 'LAPTOP' }
const env = key => `<span class="env ${key === 'us' ? 'prod' : key}" title="${esc(PLACES[key] ? (key === 'lap' ? 'This computer' : `${PLACES[key][1]} on ${PLACES[key][0]}`) : key)}">${ENVS[key]}</span>`
/**
 * Round chips are for states: "Execution 57", "2 changes not saved". A choice is no chip: use filter() or seg(). A chip with on: true or false
 * that sets something is such a choice. It is drawn flat (class pick), and app.js joins those of one row that set the same key into one filter.
 */
const chip = (label, o = {}) => `<${o.go || o.set || o.do || o.menu ? 'button type="button"' : 'span'} class="chip ${o.cls || ''} ${o.on ? 'on' : ''} ${o.on !== undefined && !o.x && (o.set || o.do || o.go) && !/^pop=/.test(o.set || '') ? 'pick' : ''}"${attrs(o)}>${o.icon ? icon(o.icon, 's') : ''}<span class="ell">${esc(label).replace(/^(Execution \d+.*?)(, (?:\d+ (?:November|December)|\d\d:\d\d))$/, '$1<span class="sqz">$2</span>')}</span>${o.x ? icon('close', 's') : ''}</${o.go || o.set || o.do || o.menu ? 'button' : 'span'}>`
/** What the chip of an execution looks like, from its words alone, so one that failed is red on every screen. 08:42 is the time of a run that was started here just now. */
const runLook = label => { const t = label.replace(/\b(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (\d+) Dec|(\d+) December)\b(?: \d\d:\d\d)?/, '$1$2 December').replace(/^(Execution \d+): /, '$1, ').replace(/^(Execution (?:59|60), (?:failed|unknown|succeeded))$/, '$1, 08:42').replace(/^(Execution \d+), succeeded\b/, '$1'), [icon, cls] = /[Ww]ait/.test(t) ? ['hourglass', ''] : /paused/.test(t) ? ['debug-pause', 'warn'] : /machines done|[Rr]unning/.test(t) ? ['loading', 'info'] : /unknown/.test(t) ? ['question', 'warn'] : /[1-9]\d* failed$|error caught/.test(t) || /(\d+) of (?!\1 )\d+ servers/.test(t) ? ['warning', 'warn'] : /[Ff]ailed/.test(t) ? ['error', 'bad'] : ['', '']; return [t, icon, cls] }
const runChip = (label, o = {}) => { const [t, i, cls] = runLook(label); return chip(t, { tip: t, ...o, icon: i || o.icon || 'pass', cls: i ? cls : o.cls }) }
const seg = (key, value, options) => `<span class="seg" role="group">${each(options, ([v, label, id]) => `<button type="button" aria-pressed="${v === value}" data-set="${key}=${v}">${id ? icon(id, 's') : ''}${esc(label)}</button>`)}</span>`
/** The lists of the filters that are drawn as one button, by key. app.js opens them: MENUS.$filter. */
const FILTERS = new Map()
/**
 * The one control that narrows a list. filter('f', s.f, [['', 'All', 14], ['bad', 'Failed', 2], ['wait', 'Waiting', 0]], {label, also, list, hit})
 * Up to four choices stand side by side, more are one button with a list. A choice without results is hidden, the chosen one and the first never.
 * value: the chosen key, or a list of keys when several can be on. A choice: [value, 'Label', count, {go|set|do, icon, hit, tip}]; without the fourth a
 * press sets key=value. also: 'row=' is set too. label: 'State' stands before the choice on the one button. list: true is always one button. An order is
 * the same control: filter('sort', s.sort, [...], {label: 'Sorted by', list: true, icon: 'sort-precedence'}).
 */
const filter = (key, value, options, o = {}) => {
  const many = Array.isArray(value), now = many ? value : [value ?? options[0]?.[0] ?? ''], zero = n => n !== undefined && n !== '' && Number(String(n).replace(/,/g, '')) === 0
  const rows = options.filter(Boolean).map(([v, label, n, x = {}]) => ({ v, label, n, on: now.includes(v), x: { ...x, ...x.go || x.set || x.do ? {} : { set: `${key}=${v}${o.also ? ';' + o.also : ''}` } } })).filter((r, k) => r.on || !k || !zero(r.n)), num = n => n === undefined || n === '' ? '' : `<span class="cnt">${esc(n)}</span>`
  if (rows.length < 5 && !o.list) return `<span class="seg flt" role="group" aria-label="${esc(o.label || 'Show')}"${o.hit ? ` data-hit="${o.hit}"` : ''}>${each(rows, r => `<button type="button" aria-pressed="${r.on}"${attrs(r.x)}>${r.x.icon ? icon(r.x.icon, 's') : ''}${esc(r.label)}${num(r.n)}</button>`)}</span>`
  const on = rows.filter(r => r.on), said = on.length === 1 ? on[0] : { label: on.length ? `${on.length} chosen` : 'Nothing' }; FILTERS.set(key, rows)
  return `<button type="button" class="btn flt ${on.some(r => r !== rows[0]) ? 'set1' : ''}" data-menu="$filter:${esc(key)}" aria-haspopup="menu" aria-label="${esc(o.label || 'Show')}: ${esc(said.label)}${said.n === undefined ? '' : ` ${esc(said.n)}`}" title="${esc(o.tip || 'Choose what the list shows')}"${o.hit ? ` data-hit="${o.hit}"` : ''} data-holds="${esc(rows.map(r => r.x.hit).filter(Boolean).join(' '))}">${icon(o.icon || 'filter')}${o.label ? `<span class="dim">${esc(o.label)}</span>` : ''}${esc(said.label)}${num(said.n)}${icon('chevron-down', 's')}</button>`
}
const sw = (label, on, o = {}) => `<button type="button" class="sw" role="switch" aria-checked="${!!on}"${attrs(o)}><i></i>${esc(label)}</button>`
/** ck(label, on, {set|do, radio, html, sub:'a second line', off:'reason'}). A link in the second line stands beside the choice, not in it. */
const ck = (label, on, o = {}) => o.sub && /<button/.test(o.sub) ? `<span class="ckw">${ck(label, on, { ...o, sub: undefined })}<small>${o.sub}</small></span>` : `<button type="button" class="ck ${o.radio ? 'rd' : ''} ${o.sub ? 'two2' : ''}" role="${o.radio ? 'radio' : 'checkbox'}" aria-checked="${!!on}"${attrs(o)}><i>${icon('check')}</i><span>${o.html ? label : esc(label)}${o.sub ? `<small>${o.sub}</small>` : ''}</span></button>`
/** What a plain list or box was set to, kept until the screen itself gives it another value. */
const CHOSEN = new Map(), chosenKey = label => `${typeof current === 'undefined' ? '' : current}|${label}`
const chosen = (label, value) => { const had = CHOSEN.get(chosenKey(label)); return had && had.was === String(value ?? '') ? had.now : value }
/** input(value, {set:'key'}) writes what is typed into the screen's state, letter by letter. enter:'name:arg' runs on.name. id: keeps typed text without a state key. */
const input = (value = '', o = {}) => `<input class="in ${o.mono ? 'mono' : ''}" value="${esc(o.id ? chosen(o.id, value) : value)}" placeholder="${esc(o.ph || '')}" aria-label="${esc(o.label || o.ph || 'Value')}"${o.set ? ` data-into="${esc(o.set)}"` : ''}${o.id ? ` data-stay="${esc(o.id)}" data-was="${esc(value)}"` : ''}${o.enter ? ` data-enter="${esc(o.enter)}"` : ''}${o.hit ? ` data-hit="${o.hit}"` : ''}${o.off ? ' disabled' : ''} spellcheck="false" ${o.type ? `type="${o.type}"` : ''} ${o.w ? `style="width:${o.w}px"` : ''}>`
/** select(value, ['a', ['b', 'Shown as']], {label, w, set:'key'}). Without set it keeps what was chosen by itself. */
const select = (value, options = [], o = {}) => { const label = o.label || 'Choice', list = options.map(x => Array.isArray(x) ? x : [x, x]), now = o.set ? value : chosen(label, value), all = list.some(x => x[0] === now) ? list : [[now, now], ...list]; return `<select class="in" aria-label="${esc(label)}"${o.set ? ` data-into="${esc(o.set)}"` : ` data-stay="${esc(label)}" data-was="${esc(value)}"`}${o.hit ? ` data-hit="${o.hit}"` : ''}${o.off ? ' disabled' : ''} ${o.w ? `style="width:${o.w}px"` : ''}>${each(all.filter((x, k) => all.findIndex(y => y[0] === x[0]) === k), ([v, l]) => `<option value="${esc(v)}" ${v === now ? 'selected' : ''}>${esc(l)}</option>`)}</select>` }
const area2 = (value, rows = 3, o = {}) => `<textarea class="in ${o.mono ? 'mono' : ''}" rows="${rows}" aria-label="${esc(o.label || 'Text')}"${o.hit ? ` data-hit="${o.hit}"` : ''}${o.off ? ' disabled' : ''}${o.set ? ` data-into="${esc(o.set)}"` : ''}${o.ph ? ` placeholder="${esc(o.ph)}"` : ''}>${esc(value)}</textarea>`
const search = (ph, o = {}) => `<div class="search" ${o.w ? `style="flex:none;width:${o.w}px"` : ''}>${icon('search')}<input class="in" placeholder="${esc(ph)}" value="${esc(o.v || '')}" aria-label="${esc(ph)}"${o.set ? ` data-into="${esc(o.set)}"` : ''}${o.enter ? ` data-enter="${esc(o.enter)}"` : ''}${o.hit ? ` data-hit="${o.hit}"` : ''}></div>`
const kbd = text => `<span class="kbd">${esc(text)}</span>`
const kv = rows => `<dl class="kv">${each(rows.filter(Boolean), ([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`)}</dl>`
const note = (html, tone = '', o = {}) => `<div class="note ${tone}">${icon(o.icon || { bad: 'error', warn: 'warning' }[tone] || 'info')}<div class="grow">${html}</div>${o.acts || ''}</div>`
const empty = (title, text, acts = '') => `<div class="empty"><b>${esc(title)}</b><span>${text}</span><div class="row wrap" style="justify-content:center">${acts}</div></div>`
const sect = (title, right = '') => `<div class="sect"><span class="grow">${esc(title)}</span>${right}</div>`
const meter = (pct, tone = '', w) => `<span class="meter ${tone}" style="display:inline-block;${w ? `width:${w}px` : 'width:100%'}"><i style="width:${pct}%"></i></span>`
const figs = list => `<div class="figs">${each(list, f => `<${f.go || f.set ? 'button type="button"' : 'div'} class="fig ${f.tone || ''}"${attrs(f)}><b>${esc(f.v)}</b>${esc(f.l)}${f.s ? `<br><span class="xs">${esc(f.s)}</span>` : ''}</${f.go || f.set ? 'button' : 'div'}>`)}</div>`

/* ---- document parts ---- */
/** The path before a name: 'word' or ['word', 'area/screen'] or ['word', {go|set}]. When there is no room the left ones fold into a button with dots (app.js). */
/** The first crumbs name a server and an environment, and open the page of just that one. */
const crumbTo = (text, to) => to === 'servers/server' ? { 'rune-dev': to + '?srv=dev', 'rune-prod-us': 'servers/connect?state=lost' }[text] || to : to === 'servers/environment' ? { Test: to + '?env=test', Development: to + '?env=dev' }[text] || to : to
const crumbsOf = (list, last) => each(list, (c, k) => { const [text, at] = typeof c === 'string' ? [c] : c, to = crumbTo(text, at), end = last && k === list.length - 1; return `${end ? `<b class="ell">${esc(text)}</b>` : to ? link(text, typeof to === 'string' ? { go: to } : to) : `<span>${esc(text)}</span>`}${end ? '' : icon('chevron-right', 's')}` })
/** Header of a document: crumbs, title, sub, env (a key such as 'prod'), state, acts, facts. save: what saveActs() takes, drawn last. The environment always stands before the state. */
const head = o => { const [tag = ''] = o.env ? [] : String(o.state || '').match(/<span class="env [^>]*>[^<]*<\/span>/) || [], st = tag ? o.state.replace(tag, '').trim() : o.state; return `<header class="dh"><div class="row">${o.crumbs?.length ? `<div class="crumbs ell">${crumbsOf(o.crumbs)}</div>` : ''}<h1>${esc(o.title)}</h1>${o.env ? env(o.env) : tag}${o.sub ? `<span class="dim sm ell">${esc(o.sub)}</span>` : ''}${st || ''}${o.save ? unsavedChip(o.save) : ''}<span class="grow"></span>${o.acts || ''}${o.save ? saveActs(o.save) : ''}</div>${o.facts ? `<div class="facts">${each(o.facts.filter(Boolean), ([k, v]) => `<span>${esc(k)}<b>${v}</b></span>`)}</div>` : '<div style="height:6px"></div>'}</header>` }
/** The tabs of a document: [value, 'Label', count, {go|set|do, hit, tip, off}]. Without the fourth a press sets key=value. */
const dtabs = (key, value, list, right = '') => `<div class="dt" role="tablist">${each(list, ([v, label, n, o = {}]) => `<button type="button" role="tab" aria-selected="${v === value}"${attrs({ set: o.go || o.do ? undefined : `${key}=${v}`, ...o })}>${esc(label)}${n !== undefined && n !== '' ? `<span class="n">${esc(n)}</span>` : ''}</button>`)}<span class="end">${right}</span></div>`
/** One sentence under the head of an execution: what it does or waits for. {tone, icon, title, sub, right}, title and sub are HTML. */
const sayBar = o => `<div class="saybar" data-hit="say"><span class="${o.tone || ''}">${icon(o.icon || 'info', o.icon === 'loading' ? 'spin' : '')}</span><div class="grow">${o.title}${o.sub ? `<br><span class="sec">${o.sub}</span>` : ''}</div>${o.right ? `<div class="row" style="flex:none">${o.right}</div>` : ''}</div>`
/** The views every execution has, in this order. execTabs(s.view, {first:[['machines', 'Machines']], n:{log: 214}, go: v => 'runs/live?view=' + v, right}) */
const EXEC_VIEWS = [['canvas', 'Canvas'], ['steps', 'Steps'], ['timeline', 'Timeline'], ['values', 'Values'], ['log', 'Log']]
const execTabs = (value, o = {}) => { const all = [...o.first || [], ...EXEC_VIEWS]; return dtabs('view', all.some(v => v[0] === value) ? value : all[0][0], all.map(([v, l]) => [v, l, o.n?.[v], { hit: 'view-' + v, ...o.go ? { go: o.go(v) } : {} }]), o.right || '') }
/** A tool bar. Buttons with short: 1 lose their word when it is narrower than 1000, short: 2 below 860. */
const bar = html => `<div class="bar">${html}</div>`
const vr = '<span class="v"></span>'
/** The panel at the right: 384 wide, 440 with wide: true. foot: HTML, or what panelFoot() takes. */
/** How wide the person made the panel at the right, the same on every screen. 0: as the theme has it. */
let PANEL_W = 0
const panel = o => `<aside class="panel ${o.wide ? 'wide' : ''}" style="${PANEL_W || o.w ? `width:${PANEL_W || o.w}px` : ''}"><div class="grabw" data-grab title="Drag to make the panel wider"></div><div class="panel-h">${o.head}</div><div class="panel-b" data-keep="panel">${o.body}</div>${o.foot && typeof o.foot === 'object' ? panelFoot(o.foot) : o.foot || ''}</aside>`
/**
 * The foot of a panel that does something: one full button, Ctrl+Enter presses it. {act:'Retry 1234 on rune-prod', set|do|go|toast, hit,
 * need:'Say why first' (the button is off and this line leads to seek, a data-hit), lock, cmd:'rune retry 1234', second: html}
 */
const panelFoot = o => `<div class="panel-f">${pri(o.act, { ...o, need: undefined, cls: 'full ' + (o.danger ? 'danger' : ''), off: o.need || o.off, main: 1, key: 'Ctrl+Enter', why: undefined, icon: o.icon })}<div class="row sm">${o.need ? o.seek ? `<button type="button" class="need" data-do="$seek:${esc(o.seek)}">${icon('arrow-up', 's')}<span>${esc(o.need)}</span></button>` : `<span class="warn row g4">${icon(o.lock ? 'lock' : 'warning', 's')}${esc(o.need)}</span>` : o.cmd ? link('Copy as command', { toast: `Copied: ${o.cmd}|ok` }) : ''}<span class="grow"></span>${o.second || ''}</div></div>`
/**
 * The pane below. dock(height, html) is a bare one. dock({key:'low', value:s.low, tabs:[['values','Values',6]], body:() => html, h:268, right})
 * has the tab strip: a press opens a tab, the chevron or a second press closes it, and the strip stays. It gives height back in a low window.
 */
const dockHeight = h => Math.max(120, Math.round(h * Math.min(1, (typeof innerHeight === 'number' ? innerHeight : 1000) / 960)))
const dock = (h, html) => {
  if (typeof h !== 'object') return `<section class="dock" style="height:${h}px">${html}</section>`
  // first: the tab that stands open until somebody shuts the pane. Shut is then '-', because an empty value means nobody chose.
  const o = h, st0 = typeof drawing !== 'undefined' && drawing ? drawing.state : {}, now = o.first ? st0[o.key] || o.first : o.value, on = o.tabs.some(t => t[0] === now) ? now : '', shut = `${o.key}=${o.first ? '-' : ''}${o.also ? ';' + o.also : ''}`
  const strip = `<div class="dt low" role="tablist">${each(o.tabs, ([v, label, n, tone]) => `<button type="button" role="tab" aria-selected="${v === on}" data-set="${v === on ? shut : `${o.key}=${v}`}" data-hit="${o.key}-${v}">${esc(label)}${n !== undefined && n !== '' ? `<span class="n ${tone || ''}">${esc(n)}</span>` : ''}</button>`)}<span class="end">${o.act ?? (typeof PANELS !== 'undefined' && PANELS.tryAuto?.() || '')}${on ? o.right || '' : ''}${ib(on ? 'chevron-down' : 'chevron-up', on ? 'Close this pane' : 'Open this pane', { set: on ? shut : `${o.key}=${o.tabs[0][0]}`, cls: 's' })}</span></div>`
  if (!on) return `<section class="dock shut">${strip}</section>`
  const kept = typeof current === 'undefined' ? 0 : holdOf(current)['$h_' + o.key]
  return `<section class="dock" style="height:${kept || dockHeight(o.h || 268)}px"><div class="grip" data-grip="${o.key}" title="Drag to change the height"></div>${strip}${typeof o.body === 'function' ? o.body(on) : o.body}</section>`
}
/**
 * The tag for a box that changes something: the environment of the page when a button in it acts, or the server that the button names. '' for a box
 * that only shows. A box about another environment than its page gives env: 'test', and one that changes nothing there env: ''.
 */
const boxTag = (o, foot) => { if (o.tag !== undefined) return o.tag; const acts = /class="btn [^"]*\b(?:pri|danger)\b/.test(foot || ''), key = o.env ?? (acts ? namedEnv(foot) || frameOf().env : ''); return key && ENVS[key] && key !== 'lap' ? env(key) : '' }
const dialog = o => `<div class="scrim"><div class="dlg" role="dialog" aria-label="${esc(o.title)}" style="${o.w ? `width:min(${o.w}px,100%)` : ''}"><div class="dlg-h">${o.icon ? icon(o.icon) : ''}<span class="grow">${esc(o.title)}</span>${boxTag(o, o.foot)}${ib('close', 'Close', o.close ? (o.close.startsWith('$') ? { do: o.close } : o.close.includes('/') ? { go: o.close } : { set: o.close }) : typeof overlaid !== 'undefined' && overlaid ? { do: '$close' } : { set: 'dlg=' })}</div><div class="dlg-b">${o.body}</div>${o.foot ? `<div class="dlg-f">${o.foot}</div>` : ''}</div></div>`
const pop = (html, o = {}) => `<div class="pop ${o.cls || ''}" style="${o.x !== undefined ? `left:${o.x}px;` : ''}${o.r !== undefined ? `right:${o.r}px;` : ''}${o.y !== undefined ? `top:${o.y}px;` : ''}${o.b !== undefined ? `bottom:${o.b}px;` : ''}${o.w ? `width:${o.w}px` : ''}"${o.beside ? ` data-beside="${esc(o.beside)}" data-side="${o.side || 'below'}"` : ''}>${o.title ? `<div class="pop-h"><span class="grow">${esc(o.title)}</span>${o.tag || ''}${o.close ? ib('close', 'Close', { set: o.close, cls: 's' }) : ''}</div><div class="pop-b">${html}</div>` : html}</div>`
/** A box beside the thing it is about: nearPop('[data-hit="rename"]', html, {title, close:'pop=', side:'below|above|left|right', w, raw}). app.js puts it there and keeps it in the window. */
const nearPop = (at, html, o = {}) => `<div class="pop" data-beside="${esc(at)}" data-side="${o.side || 'below'}" style="left:0;top:0;${o.w ? `width:${o.w}px;` : ''}">${o.title ? `<div class="pop-h"><span class="grow ell">${esc(o.title)}</span>${ib('close', 'Close', { set: o.close || 'pop=', cls: 's' })}</div>` : ''}${o.raw ? html : `<div class="pop-b">${html}</div>`}</div>`
/**
 * A question before something that others will notice: what follows, why (kept in s[why]), and a button that names the act.
 * askPop({title, text, facts:[[k, v]], why:'reason', value:s.reason, must:true, act:'Stop 1261', set|do|go|toast, danger, close:'pop=', x|r, y|b, w})
 */
const askPop = o => { const shut = o.close || 'pop=', open = o.must && !(o.value || '').trim(); return pop(`<div class="stack"><div>${o.text}</div>${o.facts ? kv(o.facts) : ''}${o.why ? `<div class="row"><span class="dim" style="width:32px;flex:none">Why</span>${input(o.value ?? '', { set: o.why, label: 'Why', ph: o.ph || (o.must ? 'the others will read this' : 'for the others, may stay empty') })}</div>` : ''}<div class="row"><span class="sm dim grow">${o.foot || ''}${open ? 'Say why first.' : ''}</span>${btn('Cancel', { set: shut })}${btn(o.act, { ...o, why: undefined, on: undefined, more: undefined, cls: o.danger ? 'danger' : 'pri', main: 1, off: open ? 'Say why first' : o.off, set: o.do || o.go ? o.set : `${shut};${o.set || ''}`.replace(/;$/, ''), hit: o.hit || 'confirm', icon: undefined })}</div></div>`, { title: o.title, tag: boxTag(o, `class="btn pri" ${o.act}`), close: shut, w: 420, ...o.b === undefined ? { y: 160 } : {}, ...Object.fromEntries(['x', 'r', 'y', 'b', 'w', 'beside', 'side'].filter(k => o[k] !== undefined).map(k => [k, o[k]])) }) }
/**
 * Menu rows: '-', {h:'Heading'}, or [icon, label, {go|set|do|toast, key, r, off, on, sub}]. off: true or the reason, which is shown.
 * sub: rows of a menu that opens beside it. on gives a check mark.
 */
const menu = rows => `<div class="menu" role="menu">${each(rows.filter(Boolean), (r, k) => r === '-' ? '<hr>' : r.h ? `<div class="mh">${esc(r.h)}</div>` : `<button type="button" role="menuitem" class="mi ${r[2]?.off ? 'off' : ''} ${r[2]?.on ? 'on' : ''}"${r[2]?.off ? ` aria-disabled="true" data-why="${esc(typeof r[2].off === 'string' ? r[2].off : '')}"` : attrs({ ...r[2], off: undefined })}${r[2]?.sub ? ` aria-haspopup="true" data-submenu` : ''}>${r[2]?.on && !r[0] ? icon('check') : r[0] ? icon(r[0]) : '<span class="i"></span>'}<span>${esc(r[1])}</span>${typeof r[2]?.off === 'string' ? `<span class="r">${esc(r[2].off)}</span>` : r[2]?.key ? kbd(r[2].key) : r[2]?.r ? `<span class="r">${esc(r[2].r)}</span>` : ''}${r[2]?.on && r[0] ? icon('check', 'tick') : ''}${r[2]?.sub ? icon('chevron-right', 's sm-c') : ''}</button>${r[2]?.sub ? `<template>${menu(r[2].sub)}</template>` : ''}`)}</div>`
/** Tree rows: {d:depth, i:icon, l:label, sub, tag, n:meta, open:true|false, sel, off, go, set}. */
const tree = rows => `<div class="tree" role="tree">${each(rows, r => { const tag = r.hd && !r.go && !r.set && !r.do && !r.menu && r.open === undefined ? 'div' : 'button'; return `<${tag} ${tag === 'div' ? 'role="presentation"' : 'type="button" role="treeitem"'} class="tr ${r.sel ? 'sel' : ''} ${r.off ? 'off' : ''} ${r.hd ? 'hd' : ''}" style="padding-left:${6 + (r.d || 0) * 14}px"${attrs({ ...r, off: undefined, on: undefined })}><span class="tw">${r.open === undefined ? '' : icon(r.open ? 'chevron-down' : 'chevron-right')}</span>${r.i ? icon(r.i, r.i.startsWith('folder') ? 'fold' : '') : ''}<span class="lb">${esc(r.l)}</span>${r.sub ? `<span class="sub">${esc(r.sub)}</span>` : ''}<span class="mt">${r.tag || ''}${r.n !== undefined ? esc(r.n) : ''}</span></${tag}>` })}</div>`
/**
 * A grid. cols: 'Name' or {n, w, num, sub}. rows: arrays of HTML cells, or {c:[...], go|set|do, sel, tone, group}. A cell may be {h:html, cls}.
 * lean: ['Host', 'Took'] these columns give way below 1400 px, or when tight says so, and a sign in the head brings them back. fix: columns keep their width and
 * long text ends in dots. A row may have acts: what can be done with it, see rowActs(). {edit:'value', set:'key', label} is a cell to type in: Tab goes to the next one, Enter to the one below. wrap: cells take more lines. full: false keeps the given widths, and the rest of the line stays free at the right.
 */
/**
 * What can be done with a row of a list, as rows of menu(): [['play', 'Run now...', {go|set|do|toast, key, off}], '-', ['trash', 'Delete', {...}]].
 * The first one that is not off is the main one: its icon, with the words as tooltip, in a narrow column of its own at the end of the row, on hover, on the chosen row and when the keyboard is in the row. It never covers what the row says.
 * All of them stand in the menu of a right click, of Shift+F10 and of the Menu key. A key: 'Delete' works while the row has the keyboard.
 * grid() draws it for a row with acts. In a list of your own: <div class="rowl" data-set="sel=x" ...>...${rowActs(acts)}</div>.
 */
const rowActs = acts => { const list = (acts || []).filter(Boolean), main = list.find(a => Array.isArray(a) && !a[2]?.off && !a[2]?.sub); return list.length ? `${main ? `<span class="ra">${ib(main[0], main[1], { ...main[2], tip: main[2]?.tip && main[2].tip !== main[1] ? `${main[1]}. ${main[2].tip}` : main[1], key: undefined, on: undefined })}</span>` : ''}<template data-rowmenu>${menu(list)}</template>` : '' }
const grid = o => {
  let cols = o.cols.map(c => typeof c === 'string' ? { n: c } : c), pickd = null, sign = ''
  const key = o.keep || 'grid', given = o.cols.length
  if (o.lean?.length) {
    const gone = cols.map((c, k) => o.lean.includes(c.n) ? k : -1).filter(k => k >= 0), small = o.tight ?? innerWidth < 1400, shown = typeof current !== 'undefined' && holdOf(current)['$all_' + key]
    if (small && !shown) pickd = cols.map((_, k) => k).filter(k => !gone.includes(k))
    if (small && gone.length) sign = `<button type="button" class="more" data-do="$cols:${esc(key)}" title="${esc(shown ? 'Hide these columns again: ' : 'Hidden, because the window is narrow: ')}${esc(gone.map(k => cols[k].n).join(', '))}">${shown ? icon('fold-horizontal', 's') : `+${gone.length}`}</button>`
    if (pickd) cols = pickd.map(k => cols[k])
  }
  const cells = c => pickd ? pickd.map(k => c[k]) : c, last = cols.at(-1), fill = last && (o.full === false || (last.num && cols.every(c => c.w)))
  const racts = o.rows.some(r => r?.acts?.length), span = cols.length + (o.rn ? 1 : 0) + (fill ? 1 : 0) + (racts ? 1 : 0)
  // The column of the acts takes its room from the widest one, so the list is no wider than without acts.
  if (racts) { const most = Math.max(...cols.map(c => c.w || 0)), k = cols.findIndex(c => c.w === most); if (most >= 110) cols = cols.with(k, { ...cols[k], w: most - 32 }) }
  // The last column takes what is left of the line. After a number an empty one does, so the number keeps its place.
  const width = (c, k) => c.w ? `style="${k === cols.length - 1 && !fill && !o.fix ? `min-width:${c.w}px` : `width:${c.w}px;min-width:${o.fix ? 0 : c.w}px`}"` : ''
  return `<div class="gw ${o.cls0 || ''}" data-keep="${key}" style="${o.h ? `height:${o.h}px` : ''}"><table class="gr full ${o.cls || ''} ${o.fix ? 'fixd' : ''} ${o.wrap ? 'wrapd' : ''}"><thead><tr>${o.rn ? '<th class="rn"></th>' : ''}${each(cols, (c, k) => `<th class="${c.num ? 'num' : ''} ${sign && k === cols.length - 1 && !fill ? 'hasm' : ''}" ${width(c, k)}>${esc(c.n)}${c.sub ? `<small>${esc(c.sub)}</small>` : ''}${k === cols.length - 1 && !fill ? sign : ''}</th>`)}${fill ? `<th class="fil">${sign}</th>` : ''}${racts ? '<th class="rac"></th>' : ''}</tr></thead><tbody>${each(o.rows, (r, k) => { const row = Array.isArray(r) ? { c: r } : r; if (row.group) return `<tr class="grp"><td colspan="${span}">${row.group}</td></tr>`; return `<tr class="${row.sel ? 'sel' : ''} ${row.tone || ''}"${attrs(row)}>${o.rn ? `<td class="rn">${row.n ?? k + 1}</td>` : ''}${each(row.c.length === given ? cells(row.c) : row.c, (cell, j) => { const x = cell && typeof cell === 'object' ? cell : { h: cell }; if (x.edit !== undefined) return `<td class="edit ${cols[j]?.num ? 'num' : ''}">${input(x.edit, { set: x.set, id: x.set ? undefined : x.id, label: x.label || cols[j]?.n, mono: x.mono, ph: x.ph, off: x.off, hit: x.hit })}</td>`; return x.h === null || x.h === undefined ? '<td class="null">NULL</td>' : `<td class="${cols[j]?.num ? 'num' : ''} ${x.cls || ''}" ${x.span ? `colspan="${x.span}"` : ''}${x.go || x.set ? attrs(x) : ''}>${x.h}</td>` })}${fill ? '<td class="fil"></td>' : ''}${racts ? `<td class="rac">${rowActs(row.acts)}</td>` : ''}</tr>` })}</tbody></table></div>`
}

/* ---- code ---- */
const WORDS = {
  sql: /\b(SELECT|FROM|WHERE|AND|OR|NOT|IN|IS|NULL|AS|ON|JOIN|INNER|LEFT|RIGHT|FULL|OUTER|CROSS|APPLY|INSERT|INTO|VALUES|UPDATE|SET|DELETE|MERGE|USING|WHEN|MATCHED|THEN|TARGET|SOURCE|BY|GROUP|ORDER|HAVING|TOP|DISTINCT|CASE|ELSE|END|BEGIN|TRAN|TRANSACTION|COMMIT|ROLLBACK|CREATE|ALTER|DROP|TABLE|INDEX|VIEW|PROCEDURE|EXEC|DECLARE|IF|EXISTS|WITH|HOLDLOCK|OUTPUT|PRIMARY|KEY|CONSTRAINT|DEFAULT|IDENTITY|UNIQUE|CLUSTERED|NONCLUSTERED|UNION|ALL|OVER|PARTITION|DESC|ASC|TRUNCATE|SWITCH|TO|BETWEEN|LIKE|OPTION|RETURN|LIMIT|RETURNING|CONFLICT|DO|int|bigint|smallint|tinyint|bit|decimal|numeric|money|float|real|date|datetime2?|time|datetimeoffset|n?varchar|n?char|varbinary|binary|rowversion|uniqueidentifier|text|jsonb?|timestamptz)\b/gi,
  cs: /\b(using|namespace|public|private|internal|protected|static|sealed|partial|class|record|struct|enum|interface|readonly|const|var|new|return|if|else|foreach|for|while|do|switch|case|default|break|continue|in|out|ref|is|as|null|true|false|async|await|yield|throw|try|catch|finally|when|from|where|select|let|orderby|group|by|get|set|init|this|base|void|int|long|short|byte|bool|string|decimal|double|float|object|and|or|not|with|required)\b/g,
  kdl: /(^|\s)(graph|blueprint|function|step|dataflow|stage|sequence|for-each|for-each-target|for|while|if|else|switch|case|catch|finally|parallel|in|rows|after|input|output|column|parameter|result|variable|connection|set|map|query|bind|returns|mode|target|doc|rules|rule|project|environment|group|host|machines|machine|targets|value|call|start-job|wait|key|type|struct|enum|interface|field)(?=\s|$)/g,
  js: /\b(true|false|null)\b/g, ps: /(\$[\w:]+|\b(function|param|if|else|foreach|return|Get-\w+|Set-\w+|New-\w+|Start-\w+|Stop-\w+)\b)/gi, sh: /(^|\s)(rune|sudo|systemctl|docker|curl|git|ssh|scp|cat|echo)(?=\s)/g, yaml: /^(\s*-?\s*[\w.-]+)(?=:)/gm, text: /$^/g, xml: /(&lt;\/?[\w:.-]+|\/?&gt;)/g, ini: /^\[.*\]$/gm
}
function paint(text, lang = 'text') {
  const token = { sql: /(--[^\n]*|\/\*[\s\S]*?\*\/)|(N?'(?:[^']|'')*')|(\b\d+(?:\.\d+)?\b)|(@\w+|\b(?:COUNT|SUM|MIN|MAX|AVG|ISNULL|COALESCE|CONVERT|CAST|TRY_CAST|GETDATE|SYSUTCDATETIME|ROW_NUMBER|RANK|LAG|MIN_ACTIVE_ROWVERSION|HASHBYTES|CONCAT|STRING_AGG|DATEADD|DATEDIFF|SCOPE_IDENTITY|OBJECT_ID)\b)/gi, cs: /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(\$?@?"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)')|(\b\d[\d_]*(?:\.\d+)?[mMdDfFLl]?\b)|(\b[A-Z]\w*(?=\())/g, kdl: /(\/\/[^\n]*)|(#"[\s\S]*?"#|"(?:[^"\\]|\\.)*")|(#true|#false|#null|\b\d+(?:\.\d+)?\b)|(\b[\w-]+(?==))/g, js: /(\/\/[^\n]*)|("(?:[^"\\]|\\.)*")|(-?\b\d+(?:\.\d+)?\b)|($^)/g, ps: /(#[^\n]*)|("[^"]*"|'[^']*')|(\b\d+\b)|(-[A-Za-z]\w+)/g, sh: /(^#[^\n]*|\s#[^\n]*)|("[^"]*"|'[^']*')|(\b\d+\b)|(\s--?[\w-]+)/gm, yaml: /(#[^\n]*)|("[^"]*"|'[^']*')|(\b\d+\b)|(\{\{[^}]*\}\})/g, xml: /(<!--[\s\S]*?-->)|("[^"]*")|($^)|($^)/g, ini: /(^[;#][^\n]*)|($^)|(\b\d+\b)|($^)/gm, text: /($^)|($^)|($^)|($^)/g }[lang] || /($^)|($^)|($^)|($^)/g
  const plain = part => { const words = WORDS[lang]; if (!words) return esc(part); return esc(part).replace(words, (m, a, b) => lang === 'kdl' ? `${a}<span class="k">${b}</span>` : lang === 'sh' ? `${a}<span class="k">${b}</span>` : `<span class="k">${m}</span>`) }
  let out = '', last = 0
  for (const m of String(text).matchAll(token)) { out += plain(text.slice(last, m.index)); const cls = m[1] ? 'cm' : m[2] ? 's' : m[3] ? 'n' : 'f'; out += esc(m[0]).split('\n').map(x => `<span class="${cls}">${x}</span>`).join('\n'); last = m.index + m[0].length }
  return out + plain(text.slice(last))
}
/** Code with colours. o: lang, ln (line numbers), hl/cur/add/del/bad/stop (line numbers), sq (texts to underline as errors), h, wrap (long lines go on below). */
function code(text, o = {}) {
  const has = (list, n) => list && list.includes(n)
  let html = paint(String(text).replace(/\n$/, ''), o.lang)
  for (const word of o.sq || []) html = html.replace(esc(word), `<span class="sq">${esc(word)}</span>`)
  return `<pre class="code ${o.ln ? 'ln' : ''} ${o.wrap ? 'wrapc' : ''}" data-keep="code" style="${o.h ? `height:${o.h}px;` : ''}${o.style || ''}">${html.split('\n').map((line, k) => `<span class="l ${['hl', 'cur', 'add', 'del', 'bad', 'stop'].filter(c => has(o[c], k + 1)).join(' ')}"${o.wrap && /^ /.test(line) ? ` style="--in:${line.match(/^ */)[0].length}ch"` : ''}>${line || ' '}</span>`).join('')}</pre>`
}

/* ---- a setting: Fixed, Variable or C#, in the field ---- */
const FIELDS = new Map(), MODES = { fixed: 'Fixed', var: 'Variable', cs: 'C#' }
/** What each setting on the screen was drawn from, and the values that were saved on a server since the mock was opened. */
const DRAWN = new Map(), SAVED = new Map()
/** Says what is wrong with a fixed value, or ''. type: int, number, time ('30 s', '5 min', '2 h'), name. */
function wrongIn(o, value) {
  const text = String(value ?? '').trim(), n = Number(text.replace(/,/g, '')), { min, max } = o, range = min !== undefined && max !== undefined ? ` from ${fmtN(min)} to ${fmtN(max)}` : min !== undefined ? `, at least ${fmtN(min)}` : max !== undefined ? `, at most ${fmtN(max)}` : ''
  if (!text) return o.need ? `${o.label} is needed` : ''
  if (o.type === 'int' || o.type === 'number') { const whole = o.type === 'int'; return !/^-?[\d,]*\.?\d+$/.test(text) || (whole && !Number.isInteger(n)) || n < min || n > max ? `${o.label} is a ${whole ? 'whole ' : ''}number${range}` : '' }
  if (o.type === 'time' && !/^(none|never)$/i.test(text) && !text.split(/,\s*/).every(part => /^\d+(\.\d+)?\s?(ms|s|m|min|h|d|days?|hours?|minutes?|seconds?)$/.test(part) || /^\d+:\d\d(:\d\d)?$/.test(part))) return `${o.label} is a time, such as 30 s, 5 min or 2 h`
  if (o.type === 'name' && !/^[A-Za-z_][\w-]*$/.test(text)) return `${o.label} starts with a letter and has only letters, digits, - and _`
  return ''
}
const fmtN = n => Number(n).toLocaleString('en-US')
/** What a setting of a step is when nobody touched it. '' means that a person has to fill it in, so whatever stands there counts as changed. */
const STEP_DEFAULTS = Object.fromEntries(Object.entries({
  Connection: 'warehouse|landing|mail|ssis', Read: 'Query|Table', 'How to load': 'Add', Retries: '0', 'Wait between': '1 min, 5 min, 15 min', 'Time limit': 'none', 'Time limit for one': 'none', 'Time for Finally': '60 s', 'If the result is unknown': 'Ask a person', 'At the same time': '1|The whole batch', 'If one fails': 'Stop the loop', 'On retry': 'Only what is missing', 'If columns differ': 'Strict', 'If a machine fails': 'Stop', 'Unchanged for': '1 min', 'Look every': '30 s', 'At least': '1', Then: 'Fail', 'If it exists': 'Replace', 'Files at most': '100', 'If the load fails': 'Keep the bad rows', Method: 'GET', Separator: ';', Encoding: 'UTF-8', 'Header line': '1', 'Run as': "Connection's account", Template: '', 'Rows at a time': '10000', Environment: 'none', Logging: 'Basic', Call: '',
  Query: '', SQL: '', 'Target table': '', Table: '', Key: '', Path: '', File: '', 'Loop over': '', 'Call each one': 'item', Targets: '', Project: '', Package: '', Address: '', Until: 'never'
}).map(([k, v]) => [k, v.split('|')]))
/** One rule for the bar beside a setting and for the count above: not at its default, and that is always so for a Variable or C#. held: what was typed here. */
const unlike = (f, held) => { const mode = f.mode || 'fixed', usual = STEP_DEFAULTS[f.label]; if (mode !== 'fixed') return true; if (usual && !f.html) return !usual.includes(String(f.value ?? '')); return !!f.changed || !!held && (held.base === undefined || String(held.value ?? '') !== String(held.base)) }
let inStep = false
/** Settings that hold a span of time, whatever screen draws them. */
const TIMED = /^(Time limit|Time limit for one|Wait between|Look every|Unchanged for|Keep for|Time for Finally)$/
/**
 * set({id, label, mode:'fixed|var|cs', value, now, from, options:[..], rows, hint, ...}): one setting, its value and what it is.
 *  type:'int|number|time|name', min, max, need, unit:'rows'   checked while typing, the mistake stands on the row
 *  always:'why it is fixed'      no other mode; the words can be reached with Tab and say why. alwaysCs: the same for C#
 *  names:{value: ' NO-5003 '}    names that exist only in this field, offered and worked out beside the others
 *  err, sq (the text to underline), warn (the same in amber), hint, changed, wide, nomode, mono, ph, html (a control of its own)
 * A value that was typed stays until the screen gives another one. Give an id that names the step when two steps share a label.
 */
/** A parameter that was renamed in this visit shows its new name wherever it is used. */
const nameShown = text => WORK.ops.length && /^\w+$/.test(text) ? PANELS.nowName(text) : text
/** A connection of finance by the name it has now, for lists where it is chosen. Its value stays the first name, which everything else goes by. */
const connShown = x => typeof x === 'string' && CONNECTIONS[x] && /^doc finance\/[^@]*$/.test(fieldScope()) ? nameShown(x) : x
/** The same for a list to choose from. The chosen name is in it, also when the list has only the others. */
const connNamed = (list, at) => (list.some(x => [x].flat()[0] === at) ? list : [at, ...list]).map(x => connShown(x) === x ? x : [x, connShown(x)])
/** The second line of a step names its connection last, such as "Query, warehouse". There it has the name of now too. */
const connLast = x => typeof x === 'string' ? x.replace(/(^|, (?:reads )?|\b(?:in|on|to) )(\w+)$/, (_, a, n) => a + connShown(n)) : x
/**
 * The right end of a setting: a small sign while the value is fixed, the word for Variable and C#. A press opens the choice between the three.
 * For a row that set() does not make: modeBtn('', 'Port', 'fixed', {menu: 'mode', off, hit, word}). word: another word than Variable and C#. The row has class fx while the sign stands.
 */
const modeBtn = (id, label, mode = 'fixed', o) => { const word = o?.word || MODES[mode], a = o ? attrs(o) : ` data-mode="${esc(id)}"`; return `<button type="button" class="mode ${mode}"${a} aria-label="${esc(label)}: ${word}"${/ title=/.test(a) ? '' : ` title="${word}"`} aria-haspopup="menu">${mode === 'fixed' && !o?.word ? icon('fixed') : word + icon('chevron-down', 's')}</button>` }
function set(o) {
  if (typeof app === 'undefined') throw new Error(`Setting "${o.label}" is made while the file loads. Make it inside render, or typing in it cannot show`)
  const id = o.id || o.label, saved = SAVED.get(fieldScope())?.get(id), first = saved && saved.base === String(o.value ?? '') ? { ...o, ...saved.f, changed: false } : o, mine = FIELDS.get(id), held = mine && (mine.base === undefined || mine.base === String(o.value ?? '')) ? mine : undefined
  const f = held ? { ...first, ...held } : first, mode = f.mode || 'fixed', own = f.html && !(held && mode !== (o.mode || 'fixed')), text = String(f.value ?? '')
  DRAWN.set(id, !o.type && !o.options && !o.rows && TIMED.test(o.label) ? { ...o, type: 'time' } : o)
  if (mode === 'fixed' && !f.err && held) f.err = wrongIn(o, f.value)
  const wide = f.wide ?? (!f.html && (mode === 'cs' ? text.length > 18 : !f.options && !f.rows && !o.type && !f.unit && text.length > 26))
  const control = own ? f.html : (mode === 'cs' ? `<div class="ce" contenteditable="plaintext-only" spellcheck="false" role="textbox" aria-label="${esc(o.label)}, C#" data-ce="${esc(id)}">${f.err && f.sq ? paint(text, 'cs').replace(esc(f.sq), `<span class="sq">${esc(f.sq)}</span>`) : paint(text, 'cs')}</div>`
    : mode === 'var' ? `<button type="button" class="varch" data-pick="${esc(id)}" title="${esc(nameShown(text))}">${icon('symbol-variable')}<span class="ell">${esc(nameShown(text))}</span></button>`
      : f.options ? select(f.value, connNamed(f.options, o.value && (o.mode || 'fixed') === 'fixed' ? o.value : f.value), { label: o.label }).replace(/ data-stay="[^"]*" data-was="[^"]*"/, ` data-fsel="${esc(id)}" title="${esc(connShown(text))}"`) : f.rows ? `<textarea class="in ${f.lang || f.mono ? 'mono' : ''}" rows="${f.rows}" data-fx="${esc(id)}" aria-label="${esc(o.label)}">${esc(text)}</textarea>`
        : `<input class="in ${f.mono ? 'mono' : ''}" value="${esc(text)}" placeholder="${esc(f.ph || '')}" data-fx="${esc(id)}" aria-label="${esc(o.label)}"${text.length > 22 ? ` title="${esc(text)}"` : ''} spellcheck="false">`) + (f.unit && mode === 'fixed' ? `<span class="unit">${esc(f.unit)}</span>` : '')
  // The name of a setting puts the caret into it.
  const tag = 'f-' + id.replace(/[^\w-]+/g, '_'), named = control.replace(/<(input|select|textarea|button)(?![^>]*\sid=)/, `<$1 id="${tag}"`)
  // What is always fixed says nothing. Its reason is the tooltip of the name, and stands on the row when somebody types = or @.
  const right = f.nomode || f.always ? '' : f.alwaysCs ? `<button type="button" class="fixed" data-tell="${esc(f.alwaysCs)}" aria-label="${esc(o.label)}: always C#" title="Always C#. ${esc(f.alwaysCs)}">C#</button>` : modeBtn(id, o.label, mode)
  return `<div class="set ${f.err ? 'bad' : ''} ${f.warn && !f.err ? 'warned' : ''} ${(inStep ? unlike({ ...f, label: o.label }, held) : f.changed || held) ? 'changed' : ''} ${wide ? 'wide' : ''} ${f.nomode ? 'nomode' : f.always || mode === 'fixed' && !f.alwaysCs ? 'fx' : ''}" data-field="${esc(id)}"${f.hit ? ` data-hit="${f.hit}"` : ''}><label${named === control ? '' : ` for="${tag}"`}${f.always ? ` title="${esc(f.always)}"` : ''}>${esc(o.label)}</label><div class="ctl ${f.unit && mode === 'fixed' ? 'hasu' : ''}">${named}</div>${right}${underField(f)}${f.hint ? `<div class="hint">${f.hint}</div>` : ''}</div>`
}
/** The line under a field: its mistake, its warning, and what it is worth now. */
const underField = f => `${f.err ? `<div class="err">${icon('error', 's')}<span>${esc(f.err)}</span></div>` : ''}${f.warn && !f.err ? `<div class="err amber">${icon('warning', 's')}<span>${esc(f.warn)}</span></div>` : ''}${f.now !== undefined && !f.err ? `<div class="now">now <b title="${esc(f.now)}">${esc(f.now)}</b>${f.from ? `<span class="from">${f.fromGo ? link(f.from, { go: f.fromGo }) : f.fromSet ? link(f.from, { set: f.fromSet }) : esc(f.from)}</span>` : ''}</div>` : ''}`
/** Typed values belong to a document, or to an area while its screens have no doc. app.js keeps one FIELDS map per place. */
let fieldScope = () => ''
const VARS = [['region', 'string', 'NO'], ['batchSize', 'int', '5000'], ['last.Version', 'byte[]', '0x00000000019A3F10'], ['now.Version', 'byte[]', '0x00000000019C77E8'], ['window.Start', 'DateTimeOffset', '2026-12-22 00:00'], ['window.End', 'DateTimeOffset', '2026-12-23 00:00'], ['isNight', 'bool', 'true'], ['execution.Number', 'long', '1234'], ['environment.Name', 'string', 'Production']]
/** A list of suggestions as in the C# field: rows [icon, name, type], and text about the chosen one. */
const suggest = (rows, on = 0, about = '') => `<div class="sug" role="listbox"><div class="sil">${each(rows, (r, k) => `<button type="button" role="option" class="si ${k === on ? 'on' : ''}" data-ins="${esc(r[1])}">${icon(r[0])}<span>${esc(r[1])}</span><span class="ell">${esc(r[2] || '')}</span></button>`)}</div>${about ? `<div class="sd">${about}</div>` : ''}</div>`

/* ---- settings kept on a server ---- */
const nChanges = n => `${n} change${n === 1 ? '' : 's'}`
/** How many values were typed here and not saved. */
const unsavedCount = () => FIELDS.size
/** The version of what is on the screen: base, and one more for every save since the mock was opened. */
const versionOf = base => { const low = fieldScope().match(/^doc (test|dev)\//)?.[1]; return low ? lowVersion(low) : Number(base) + (SAVED.get(fieldScope())?.times || 0) }
const unsavedChip = (o = {}) => { const n = o.n ?? unsavedCount(); return n ? chip(`${nChanges(n)} not saved`, { cls: 'warn', icon: 'edit', set: 'pop=save' }) : '' }
/** Discard and Save, for the right end of head({save}) or a bar. {on:'rune-prod', n, label, do:'its own save', discard:'its own discard', off:'reason', beside:true} beside writes the reason next to the buttons. */
let savingNow = null
const saveActs = (o = {}) => { const n = savingNow = o.n ?? unsavedCount(), wrong = [...FIELDS].find(([, f]) => f.err), off = o.off || (!n ? 'Nothing is changed' : wrong ? `${DRAWN.get(wrong[0])?.label || wrong[0]} needs another value` : ''); return btn('Discard', { do: o.discard || '$discard', off: n ? '' : 'Nothing is changed', tip: 'Puts back what is live' }) + pri(o.label || `Save on ${o.on || frameOf().server || 'the server'}...`, { set: 'pop=save', off, hit: 'save', why: o.beside && !!n }) }
/** The question of Save: every change with its old and new value, a reason, and the version it becomes. {on, ver, list:[[label, was, now]], value:s.whysave, text, act, do, hit, must, close, x|r, y, w} */
const savePop = (o = {}) => { const list = o.list || [...FIELDS].map(([id, f]) => { const d = DRAWN.get(id) || {}; return [d.label || id, d.value, f.value] }); return askPop({ title: `Save on ${o.on || frameOf().server || 'the server'}`, r: 16, y: 118, w: 440, ...o, text: `${grid({ cls: 'nolines', cols: ['Setting', 'Now', 'New'], rows: list.map(([l, a, b]) => [esc(l), `<span class="mono dim">${esc(a ?? '')}</span>`, `<b class="mono">${esc(b ?? '')}</b>`]) })}${o.text ? `<div style="margin-top:8px">${o.text}</div>` : ''}${o.ver && !/^Ask/.test(o.act || '') ? `<div class="sm sec" style="margin-top:8px">This will be version ${o.ver === 212 && !o.test ? nextVersion() : versionOf(o.ver) + 1}.</div>` : ''}`, why: 'whysave', act: o.act || `Save on ${(o.on || frameOf().server || 'the server').split(',')[0]}`, do: o.do || '$save', hit: o.hit || 'save-now' }) }

/* ---- canvas ---- */
const CANVAS = new Map()
const nodeHeight = n => n.h || Math.max(44, 28 + 15 * ((n.sub ? 1 : 0) + (n.lines?.length || 0)))
const TEXTW = new Map(); let pen = null
const textWidth = (text, font) => { const k = font + text; if (!TEXTW.has(k)) { pen ??= document.createElement('canvas').getContext('2d'); pen.font = font; TEXTW.set(k, pen.measureText(text).width) } return TEXTW.get(k) }
/** The width a step needs to show its title and lines whole, between 140 and 320. */
const nodeWidth = n => { const ui = "'Segoe UI Variable Text','Segoe UI',system-ui,sans-serif", mono = "'Cascadia Mono',Consolas,monospace"; return Math.min(320, Math.max(140, Math.ceil(46 + (n.badge ? 40 : 0) + Math.max(textWidth(n.t || '', `600 12px ${ui}`), textWidth(n.sub || '', `11px ${ui}`), ...(n.lines || []).map(l => typeof l === 'string' ? textWidth(l, `11px ${ui}`) : l.ex ? textWidth(l.ex, `11px ${mono}`) : textWidth(l.er, `11px ${ui}`)))))) }
/** A column of steps becomes wide enough for its longest text, as far as its neighbours and its container leave room. */
function widen(items, wires, room = Infinity) {
  const out = items.map(i => ({ ...i })), col = new Map()
  for (const i of out) { if (i.box) { if (i.items && !i.closed) i.items = widen(i.items, wires, i.w - 14); continue } const k = i.x + '|' + (i.w || 176); col.set(k, [...(col.get(k) || []), i]) }
  for (const list of col.values()) {
    const x = list[0].x, w = list[0].w || 176, want = Math.max(...list.map(nodeWidth)); if (want <= w) continue
    let most = Math.max(w, room - x)
    for (const o of out) if (!list.includes(o) && o.x >= x + w - 4) for (const i of list) { const h = nodeHeight(i), oh = o.box ? (o.closed ? 32 : o.h) : nodeHeight(o); if (o.y < i.y + h + 8 && o.y + oh > i.y - 8) most = Math.min(most, o.x - x - (wires.some(v => v.t && v.from === i.id && v.to === o.id) ? 40 + textWidth(wires.find(v => v.t && v.from === i.id && v.to === o.id).t, "11px 'Segoe UI'") : 28)) }
    for (const i of list) i.w = Math.max(w, Math.min(want, Math.floor(most)))
  }
  return out
}
const PAD = 14
/** Puts dragged steps where they are now, lets containers grow around them, and moves later steps out of the way. */
const settleItems = (items, moved, out, deep = false) => {
  const rows = items.map(item => {
    const m = moved[item.id], it = { ...item }, h0 = it.box ? (it.closed ? 32 : it.h) : it.h0 || nodeHeight(it), w0 = it.w || 176
    if (m) { it.x += m[0]; it.y += m[1]; if (deep && it.id !== out) { it.x = Math.max(8, it.x); it.y = Math.max(38, it.y) } }
    it.w = w0
    if (it.box && !it.closed && it.items) { it.items = settleItems(it.items, moved, out, true); const kids = it.items.filter(k => k.id !== out); it.w = Math.max(w0, ...kids.map(k => k.x + k.w + PAD)); it.h = Math.max(it.h, ...kids.map(k => k.y + (k.box ? (k.closed ? 32 : k.h) : nodeHeight(k)) + PAD)); it.lanes = it.lanes?.map(l => { const under = it.items.filter(k => !moved[k.id] && item.items.find(x => x.id === k.id).y >= l.y); return under.length ? { ...l, y: l.y + Math.max(0, Math.min(...under.map(k => k.y - item.items.find(x => x.id === k.id).y))) } : l }) }
    return { it, w0, h0, h: it.box ? (it.closed ? 32 : it.h) : nodeHeight(it), y0: it.y, x0: it.x, free: !m }
  })
  const order = rows.filter(r => r.it.id !== out).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0)
  for (const a of order) for (const b of order) if (a !== b && b.free) {
    if (a.it.box && a.h > a.h0 && b.y0 >= a.y0 + a.h0 - 4) b.it.y += a.h - a.h0
    if (a.it.box && a.it.w > a.w0 && b.x0 >= a.x0 + a.w0 - 4 && b.y0 < a.y0 + a.h && b.y0 + b.h > a.y0) b.it.x += a.it.w - a.w0
  }
  // A step that got more lines keeps room for the arrow to the step under it.
  for (const a of order) if (!a.it.box && a.h > a.h0) for (const b of order) if (a !== b && b.free && b.y0 >= a.y0 + a.h0 - 4 && b.it.x < a.it.x + a.it.w && b.it.x + b.it.w > a.it.x) b.it.y = Math.max(b.it.y, a.it.y + a.h + Math.min(b.y0 - a.y0 - a.h0, 34))
  for (let turn = 0; turn < 6; turn++) for (const a of order) for (const b of order) if (a !== b && b.free && (b.y0 >= a.y0 || !a.free) && a.it.x < b.it.x + b.it.w + 6 && a.it.x + a.it.w + 6 > b.it.x && a.it.y < b.it.y + b.h + 6 && a.it.y + a.h + 6 > b.it.y && (b.it.y >= a.it.y || !a.free)) b.it.y = a.it.y + a.h + 24
  return rows.map(r => r.it)
}
const rectsOf = (items, ox = 0, oy = 0, all = {}) => { for (const i of items) { all[i.id] = { x: ox + i.x, y: oy + i.y, w: i.w || 176, h: i.box ? (i.closed ? 32 : i.h) : nodeHeight(i), box: !!i.box }; if (i.items && !i.closed) rectsOf(i.items, ox + i.x, oy + i.y, all) } return all }
const within = (v, a, b) => Math.max(a, Math.min(b, v))
/** Straight parts and round corners. Each wire leaves at a place of its own, and wires into one step share their last part. */
const wireRoutes = (rects, wires) => {
  const list = wires.map((w, k) => { const a = rects[w.from], b = rects[w.to]; if (!a || !b) return { k, w }; const down = b.x < a.x + a.w && b.y >= a.y + a.h; return { k, w, a, b, out: w.out || (down ? 'b' : 'r'), into: w.in || (down ? 't' : 'l') } }), real = list.filter(r => r.a), by = (rows, f) => { const m = new Map(); for (const r of rows) m.set(f(r), [...(m.get(f(r)) || []), r]); return [...m.values()] }
  for (const r of real) if (r.into === 't' && r.out !== 'b' && r.b.y >= r.a.y + r.a.h && r.b.x < r.a.x + r.a.w) r.out = 'b'
  for (const group of by(real.filter(r => r.into === 't'), r => r.w.to)) { const { a, b } = group[0], mid = b.x + b.w / 2; for (const r of group) r.x2 = b.w > 1.3 * a.w && b.box ? within(a.x + a.w / 2, b.x + 24, b.x + b.w - 24) : mid }
  for (const group of by(real.filter(r => r.out === 'b'), r => r.w.from)) { const { a } = group[0], want = group.map(r => [r, within(r.into === 't' ? r.x2 : a.x + a.w / 2, a.x + 18, a.x + a.w - 18)]).sort((p, q) => p[1] - q[1]); want.forEach(([r, x], n) => { r.x1 = n ? Math.max(x, want[n - 1][0].x1 + 24) : x }); const over = want.at(-1)[0].x1 - (a.x + a.w - 18); if (over > 0) for (const [r] of want) r.x1 = Math.max(a.x + 10, r.x1 - over) }
  for (const r of real) { r.y1 = r.out === 'b' ? r.a.y + r.a.h : r.a.y + Math.min(r.a.h, 46) / 2; r.x1 = r.out === 'b' ? r.x1 : r.a.x + r.a.w; r.y2 = r.into === 't' ? r.b.y : r.b.y + Math.min(r.b.h, 46) / 2; r.x2 = r.into === 't' ? r.x2 : r.b.x; if (r.out === 'b' && r.into === 't' && Math.abs(r.x1 - r.x2) < 14) r.x1 = r.x2; if (r.out === 'r' && r.into === 'l' && Math.abs(r.y1 - r.y2) < 13) r.y2 = r.y1 }
  for (const row of by(real.filter(r => r.out === 'b' && r.into === 't'), r => r.b.y)) { const lanes = by(row, r => r.w.to).filter(g => g.some(r => Math.abs(r.x1 - r.x2) > 2)).map(g => ({ g, far: Math.max(...g.map(r => Math.abs(r.x1 - r.x2))), gap: Math.min(...g.map(r => r.y2 - r.y1)) })).sort((p, q) => q.far - p.far); lanes.forEach(({ g, gap }, n) => { for (const r of g) r.my = r.y2 - gap * (1 - (n + 1) / (lanes.length + 1)) }) }
  for (const r of real) {
    const { x1, y1, x2, y2 } = r
    r.pts = r.out === 'b' && r.into === 't' ? (y2 > y1 + 8 ? (x1 === x2 ? [[x1, y1], [x2, y2]] : [[x1, y1], [x1, r.my], [x2, r.my], [x2, y2]]) : [[x1, y1], [x1, y1 + 16], [r.b.x - 16, y1 + 16], [r.b.x - 16, y2 - 16], [x2, y2 - 16], [x2, y2]])
      : r.out === 'b' ? [[x1, y1], [x1, y2], [x2, y2]] : r.into === 't' ? (y2 > y1 ? [[x1, y1], [Math.max(x2, x1 + 12), y1], [Math.max(x2, x1 + 12), y2 - 18], [x2, y2 - 18], [x2, y2]] : [[x1, y1], [x1 + 14, y1], [x1 + 14, y2 - 16], [x2, y2 - 16], [x2, y2]])
        : x2 >= x1 + 18 ? (Math.abs(y1 - y2) < 2 ? [[x1, y1], [x2, y2]] : [[x1, y1], [(x1 + x2) / 2, y1], [(x1 + x2) / 2, y2], [x2, y2]]) : [[x1, y1], [x1 + 14, y1], [x1 + 14, (r.a.y + r.a.h + r.b.y) / 2], [x2 - 16, (r.a.y + r.a.h + r.b.y) / 2], [x2 - 16, y2], [x2, y2]]
    r.pts = r.pts.filter((p, n) => !n || Math.hypot(p[0] - r.pts[n - 1][0], p[1] - r.pts[n - 1][1]) > 0.5)
  }
  return list
}
const wirePath = pts => {
  const p = pts.map(x => [...x]), n = p.length, [ax, ay] = p[n - 2], last = p[n - 1], dx = Math.sign(last[0] - ax), dy = Math.sign(last[1] - ay); last[0] -= dx * 7; last[1] -= dy * 7
  let d = `M${p[0][0]} ${p[0][1]}`
  for (let k = 1; k < n - 1; k++) { const [a, b, c] = [p[k - 1], p[k], p[k + 1]], la = Math.hypot(b[0] - a[0], b[1] - a[1]), lb = Math.hypot(c[0] - b[0], c[1] - b[1]), r = Math.min(8, la / 2, lb / 2); d += `L${b[0] - (b[0] - a[0]) / la * r} ${b[1] - (b[1] - a[1]) / la * r}Q${b[0]} ${b[1]} ${b[0] + (c[0] - b[0]) / lb * r} ${b[1] + (c[1] - b[1]) / lb * r}` }
  return { d: d + `L${last[0]} ${last[1]}`, turn: Math.atan2(dy, dx) * 180 / Math.PI }
}
/** The middle of the longest level part with room for the words (wide), else of the longest upright part, so words never lie on a step. */
const wireLabel = (pts, wide = 60) => { const parts = pts.slice(1).map((p, k) => ({ a: pts[k], b: p, len: Math.hypot(p[0] - pts[k][0], p[1] - pts[k][1]), level: p[1] === pts[k][1] })), by = (p, q) => q.len - p.len, best = parts.filter(p => p.level && p.len > wide + 14).sort(by)[0] || parts.filter(p => !p.level && p.len > 26).sort(by)[0] || parts.sort(by)[0]; return [(best.a[0] + best.b[0]) / 2, (best.a[1] + best.b[1]) / 2] }
/** Places for the words of a wire, best first. Wires that split at one step get theirs on the last straight part, wires that join on the first. */
const labelSpots = (pts, wide, split, join) => {
  const parts = pts.slice(1).map((p, k) => ({ a: pts[k], b: p, level: p[1] === pts[k][1], len: Math.hypot(p[0] - pts[k][0], p[1] - pts[k][1]) })).filter(p => p.len > (p.level ? wide + 6 : 24)), mid = ({ a, b }) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
  const own = split ? parts.at(-1) : join ? parts[0] : null, more = parts.flatMap(({ a, b, len, level }) => len > (level ? wide * 2 : 60) ? [0.25, 0.75].map(f => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]) : [])
  return [...own ? [mid(own)] : [], wireLabel(pts, wide), ...parts.map(mid), ...more]
}
/** The zoom control. It stands at the bottom right of every canvas, never in a tool bar. */
const zoomer = (key, o = {}) => `<span class="zoomer ${o.cls || ''}" data-hud="${esc(key)}">${ib('zoom-out', 'Zoom out', { do: '$zoom:-@' + key })}<button type="button" class="xs nw pct" data-do="$zoom:0@${esc(key)}" title="Back to 100%">${Math.round(zoomOf(CANVAS.get(key)) * 100)}%</button>${ib('zoom-in', 'Zoom in', { do: '$zoom:+@' + key })}${ib('screen-full', 'Fit everything', { do: '$zoom:fit@' + key })}</span>`
const zoomOf = o => Number((typeof current !== 'undefined' && typeof drawing !== 'undefined' && drawing?.state['$z_' + o?.key]) || o?.auto || o?.zoom || 1)
/**
 * canvas({id, items, wires, sel, zoom, hud:false, over, aim, fit}). Items:
 *  step       {id, x, y, w=176, t:title, sub, i:icon, tone, st:state key, lines:[text | {ex:'C# or variable'} | {er:'error'}], note:'text', dis, ghost, go|set|do|menu}
 *  container  {id, x, y, w, h, box:true, t, sub, ex, i, tone, st, note, closed, lanes:[{y, t, tone}], items:[...]}; children sit relative to the container (header is 30 high)
 * Wires: {from, to, kind:'rows|fail|always|'(success), t:label, tone:'bad|warn|acc', done, live, dim, hot, out:'r|b', in:'l|t', go|set|do|menu}
 * w is the least width: a step grows to show its text where there is room, and a container grows around its steps.
 * Everything fits when that is still readable (80%). Else its width fits, down to 70%. Below that it shows aim (or sel) and gets a small map.
 * zoom: not larger than this at first. What the person chose stays.
 * fit: 'an item id' fits only that part. map: false draws no map.
 */
function canvas(o) {
  if (WORK.ops.length) { const now = l => l.map(i => ({ ...i, sub: connLast(i.sub), ...(i.lines ? { lines: i.lines.map(connLast) } : {}), ...(i.items ? { items: now(i.items) } : {}) })); o = { ...o, items: now(o.items) } }
  const key = o.id || 'canvas', old = CANVAS.get(key), size = `${o.items.length}|${typeof innerWidth === 'number' ? innerWidth + 'x' + innerHeight : ''}`
  CANVAS.set(key, { ...o, key, moved: old?.moved || {}, size, auto: old?.size === size ? old.auto : undefined })
  return cvBox(key, o, canvasInner)
}
const cvBox = (key, o, draw) => { const zoom = zoomOf(CANVAS.get(key)); return `<div class="cvh"><div class="cv" data-cv="${esc(key)}" data-keep="cv-${esc(key)}"${o.empty ? ` data-ctx="${o.empty}"` : ''}>${draw(key, zoom)}</div>${o.hud === false && o.map === false ? '' : `<div class="hud br0" data-zoomer>${zoomer(key)}</div>`}${o.over || ''}</div>` }
/** Whether a press on a wire of the screen that is drawn does something by itself. */
const wiresAnswer = () => { const s = typeof current !== 'undefined' && SCENES.get(typeof drawing !== 'undefined' && drawing ? drawing.id : current); return !!s && (s.wires ?? ['graph', 'rows'].includes(s.area)) }
/** States that a step shows on its corner. What has not started yet shows none. */
const QUIET = ['none', 'plan', 'queue', 'off']
function canvasInner(key, zoom) {
  const o = CANVAS.get(key), html = [], ready = o.straight && !o.wires?.length
  const items = ready ? o.items : settleItems(widen(o.items, o.wires || []), o.moved, o.out), rects = rectsOf(items), moved = ready ? o.moved : {}
  let right = 0, bottom = 0
  const place = (item, ox, oy) => {
    const m = moved[item.id] || [0, 0], x = ox + item.x + m[0], y = oy + item.y + m[1], w = item.w || 176, h = item.box ? (item.closed ? 32 : item.h) : nodeHeight(item)
    right = Math.max(right, x + w); bottom = Math.max(bottom, y + h)
    const at = `left:${x}px;top:${y}px;width:${w}px;height:${h}px`, sel = o.sel === item.id || (Array.isArray(o.sel) && o.sel.includes(item.id)), act = attrs({ set: item.go || item.do || item.menu ? undefined : `sel=${item.id}`, ...item, tip: item.tip || (!item.box && nodeWidth(item) > w ? [item.t, item.sub, ...(item.lines || []).map(l => typeof l === 'string' ? l : l.ex || l.er)].filter(Boolean).join('\n') : undefined), off: undefined })
    const word = item.st && String(item.st).split(' ').pop(), st = item.st && !QUIET.includes(word) ? `<span class="st ${item.st} ${stateOf(item.st)[1] || 'dim'}" title="${esc(stateOf(item.st)[0])}">${icon(stateOf(item.st)[2], item.st === 'run' ? 'spin' : '')}</span>` : '', nt = item.note ? `<span class="nt" title="${esc(item.note)}">${icon('comment')}</span>` : ''
    if (item.box) {
      html.push(`<div class="bx t-${item.tone || 'gray'} ${sel ? 'sel' : ''} ${item.dis ? 'dis' : ''} ${item.closed ? 'closed' : ''}" style="${at}"><button type="button" class="bh" data-drag="${item.id}"${act}>${icon(item.i || 'ssis-container')}<b>${esc(item.t)}</b>${item.ex ? `<span class="ex">${esc(item.ex)}</span>` : ''}${item.sub ? `<span>${esc(item.sub)}</span>` : ''}${item.right ? `<span style="margin-left:auto">${item.right}</span>` : ''}</button>${item.closed ? '' : each(item.lanes || [], l => `<div class="lane" style="top:${l.y}px;${l.tone ? `--lc:var(--${l.tone})` : ''}">${esc(l.t)}</div>`)}${st}${nt}</div>`)
      if (!item.closed) for (const child of item.items || []) place(child, x, y)
    } else html.push(`<button type="button" class="nd t-${item.tone || 'gray'} ${sel ? 'sel' : ''} ${item.dis ? 'dis' : ''} ${item.ghost ? 'ghost' : ''}" style="${at}" data-drag="${item.id}"${act}>${icon(item.i || 'symbol-snippet')}<span class="tx"><b>${esc(item.t)}</b>${item.sub ? `<span>${esc(item.sub)}</span>` : ''}${each(item.lines || [], l => typeof l === 'string' ? `<span>${esc(l)}</span>` : l.ex ? `<span class="ex">${esc(l.ex)}</span>` : `<span class="er">${esc(l.er)}</span>`)}</span>${item.badge ? `<span class="xs dim">${esc(item.badge)}</span>` : ''}${st}${nt}</button>`)
  }
  for (const item of items) place(item, 0, 0)
  if (!ready) o.rects = rects
  const count = (side, id) => (o.wires || []).filter(w => w.t && w[side] === id).length, taken = [], solid = Object.entries(rects).map(([, r]) => r.box ? { ...r, h: 30 } : r), hits = (x, y, wide) => [...taken, ...solid].filter(r => r.x < x + wide / 2 + 2 && r.x + r.w > x - wide / 2 - 2 && r.y < y + 10 && r.y + r.h > y - 10).length
  const answer = wiresAnswer(), labels = [], lines = ready ? '' : wireRoutes(rects, o.wires || []).map(({ k, w, pts }) => {
    if (!pts) { missing.add(`wire ${w.from} > ${w.to} on ${key}`); return '' }
    const cls = `${w.kind || ''} ${w.done ? 'done' : ''} ${w.live ? 'live' : ''} ${w.dim ? 'dimw' : ''} ${w.hot ? 'hot' : ''}`, { d, turn } = wirePath(pts), [x2, y2] = pts.at(-1), does = w.go || w.menu || w.do || w.set || w.toast || answer
    for (const [x, y] of pts) { right = Math.max(right, x); bottom = Math.max(bottom, y) }
    // Order wires with the same condition that end at one step join, so they share one label, on the part they share.
    const mates = w.t && w.kind !== 'rows' ? (o.wires || []).filter(x => x.to === w.to && x.kind === w.kind && x.t === w.t) : [w], first = mates.find(x => x.hot) || mates.at(-1)
    if (w.t && first === w) { const big = /^\d{1,3}(,\d{3}){2,}$/.test(w.t), said = big ? `${(Number(w.t.replace(/,/g, '')) / 1e6).toFixed(1)} M` : w.t, wide = textWidth(said, "11px 'Segoe UI Variable Text','Segoe UI',system-ui,sans-serif") + 14, spots = labelSpots(pts, wide, mates.length > 1 || count('from', w.from) > 1, mates.length < 2 && count('to', w.to) > 1), [x, y] = spots.find(([a, b]) => !hits(a, b, wide)) || spots.sort((p, q) => hits(...p, wide) - hits(...q, wide))[0]; taken.push({ x: x - wide / 2, y: y - 9, w: wide, h: 18 }); labels.push(`<${does ? 'button type="button"' : 'span'} class="wl ${w.tone || ''}" data-wires="${esc(mates.map(x => `${x.from}>${x.to}`).join(' '))}" style="left:${x}px;top:${y}px"${big ? ` title="${w.t} rows"` : ''}${attrs({ set: w.go || w.menu || w.do || w.toast || !answer ? undefined : `wire=${w.from}>${w.to}`, ...w })}>${esc(said)}</${does ? 'button' : 'span'}>`) }
    return `<path class="w ${cls}" data-w="${k}" d="${d}"/><path class="wa ${cls}" transform="translate(${x2} ${y2}) rotate(${turn})" d="M0 0L-8 -4.5V4.5Z"/>`
  }).join('')
  const w = right, h = bottom; right += 60; bottom += 60
  // Containers first, then wires, then steps, so a wire is never under the box it lies in.
  const boxes = html.filter(h => h.startsWith('<div class="bx')), steps = html.filter(h => !h.startsWith('<div class="bx'))
  return `<div style="width:${right * zoom}px;height:${bottom * zoom}px"><div class="cvi" data-w="${w + 20}" data-h="${h + 20}" style="width:${right}px;height:${bottom}px;transform:scale(${zoom})">${boxes.join('')}<svg class="cvw" width="${right}" height="${bottom}">${lines}</svg>${steps.join('')}${labels.join('')}</div></div>`
}
/**
 * The Function editor's graph. nodes: {id, x, y, w=170, t, i, tone, pure, bp, paused, in:[{n:name, t:type, v:typed value, on}], out:[...], body, h}.
 * wires: 'node.pin>node.pin' or {w:'...', live:'value shown', dim}. Pin types: exec int num str bool date obj list rows any.
 */
function fgraph(o) {
  const key = o.id || 'fn', old = CANVAS.get(key)
  const size = `${o.nodes.length}|${innerWidth}x${innerHeight}`
  CANVAS.set(key, { ...o, key, fn: true, moved: old?.moved || {}, size, auto: old?.size === size ? old.auto : undefined })
  return cvBox(key, o, fgraphInner)
}
function fgraphInner(key, zoom) {
  const o = CANVAS.get(key), pins = {}; let right = 0, bottom = 0
  const nodes = each(o.nodes, n => {
    const m = o.moved[n.id] || [0, 0], x = n.x + m[0], y = n.y + m[1], w = n.w || 170, top = n.pure ? 22 : 26, rows = Math.max(n.in?.length || 0, n.out?.length || 0), h = n.h || top + 8 + rows * 22 + (n.body ? 0 : 0)
    right = Math.max(right, x + w); bottom = Math.max(bottom, y + h)
    const side = (list, s) => each(list || [], (p, k) => { pins[`${n.id}.${p.n}${s === 'r' ? '' : ''}#${s}`] = [x + (s === 'l' ? 0 : w), y + top + 4 + k * 22 + 11, p.t]; return `<span class="pn ${s} p-${p.t || 'any'} ${p.t === 'exec' ? 'exec' : ''} ${p.on || p.t === 'exec' ? 'on' : ''}" style="top:${top + 5 + k * 22}px"><i></i>${p.hide ? '' : `<span>${esc(p.l ?? p.n)}</span>`}${p.v !== undefined ? `<span class="iv">${esc(p.v)}</span>` : ''}${p.ty ? `<em>${esc(p.ty)}</em>` : ''}</span>` })
    return `<div class="fn t-${n.tone || 'gray'} ${n.pure ? 'pure' : ''} ${o.sel === n.id ? 'sel' : ''} ${n.paused ? 'paused' : ''}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px" data-drag="${n.id}"${attrs({ set: n.go || n.do || n.menu ? undefined : `sel=${n.id}`, ...n, off: undefined })} role="button" tabindex="0"><div class="fh">${n.i ? icon(n.i) : ''}<b>${esc(n.t)}</b>${n.bp ? '<span class="bp" title="Stops here"></span>' : ''}</div>${side(n.in, 'l')}${side(n.out, 'r')}${n.body || ''}</div>`
  })
  const lives = [], lines = each(o.wires || [], raw => {
    const w = typeof raw === 'string' ? { w: raw } : raw, [f, t] = w.w.split('>'), a = pins[f + '#r'], b = pins[t + '#l']
    if (!a || !b) { missing.add(`pin ${!a ? f : t} on ${key}`); return '' }
    const reach = Math.max(28, Math.min(110, Math.abs(b[0] - a[0]) / 1.8)), exec = a[2] === 'exec'
    if (w.live !== undefined) lives.push(`<span class="lv" style="left:${(a[0] + b[0]) / 2}px;top:${(a[1] + b[1]) / 2}px">${esc(w.live)}</span>`)
    return `<path class="w ${exec ? 'exec' : 'dat'} p-${a[2] || 'any'} ${w.dim ? 'dimw' : ''} ${w.hot ? 'hot' : ''}" d="M${a[0] + 4} ${a[1]}C${a[0] + reach} ${a[1]} ${b[0] - reach} ${b[1]} ${b[0] - 4} ${b[1]}"/>`
  })
  const w = right, h = bottom; right += 60; bottom += 60
  return `<div style="width:${right * zoom}px;height:${bottom * zoom}px"><div class="cvi" data-w="${w + 20}" data-h="${h + 20}" style="width:${right}px;height:${bottom}px;transform:scale(${zoom})"><svg class="cvw" width="${right}" height="${bottom}">${lines}</svg>${nodes}${lives.join('')}</div></div>`
}

/* ---- the frame of a graph document ---- */
/**
 * The tool bar over a graph, a Function or a Data Flow. All parts are optional, and words go before buttons do when it gets narrow.
 * {run:{label, go|set|do, off, menu, live:true (then it is Stop)}, before:{...btn}, view:s.view, views:[...], left:html, crumbs:[[text, {go|set}]],
 * The parts keep their places. A graph (one with before, or whose run goes to graph/before-run, without crumbs) shows a part that the page
 * does not have as off, so the bar looks the same on every page of a graph; graph: false leaves it out.
 *  mid:html, chips:[[text, {icon, cls, go|set|menu}]], values:'Test' (menu 'vals'), zoom:canvas id, panel:open?, low:open?, deploy:'servers/deploy', right:html}
 */
/** Where the graph of the open document has its tools: its own canvas, with set as state. */
const graphHome = set => { const f = typeof docKey === 'function' && drawing ? fileNamed(docKey(SCENES.get(drawing.id), drawing.state).split('@')[0]) : null, [to, own] = String(f?.go || '').split('?'); return f?.kind === 'graph' && (/^(graph|rows)\//.test(to) || to === 'hosts/rollout-graph' && !/^(tools|find)/.test(set)) ? { do: '$home:' + (to.startsWith('rows/') ? set.replace('find=1', 'pop=find') : set) } : /roll-out-shop/.test(f?.path) && /^(tools|find)/.test(set) ? { go: 'graph/for-each-target?' + set } : { off: 'Not on this page' } }
const valuesBtn = (name, o = {}) => btn(`Values for: ${name}`, { menu: 'vals', more: true, cls: 'quiet', tip: `Values for: ${name}`, ...o }).replace('Values for: ' + esc(name) + '<', `<span class="sqz">Values for:&nbsp;</span>${esc(name)}<`)
const graphBar = o => {
  // Every graph and Blueprint has the same bar, on each page that shows its file.
  const kind = typeof docKey === 'function' && drawing && SCENES.get(drawing.id) ? fileNamed(String(docKey(SCENES.get(drawing.id), drawing.state) || '').split('@')[0])?.kind : '', plan = kind === 'blueprint'
  const whole = o.graph ?? (!!(o.before || String(o.run?.go || '').startsWith('graph/before-run')) || ['graph', 'blueprint'].includes(kind)), no = 'Not on this page', has = o.view !== undefined || !!o.views, group = parts => parts.filter(Boolean).join('')
  const crumbs = o.crumbs?.length ? `<span class="crumbs ell">${crumbsOf(o.crumbs, true)}</span>` : '', views = o.views || [['canvas', 'Canvas'], ['both', 'Both'], ['text', 'Text']]
  // Run here runs, on every page that shows a graph: the canvas of the file opens with the run on it.
  if (whole && !plan && o.run && !o.run.off && !o.run.live && !o.run.do && [undefined, 'Run'].includes(o.run.label) && /^graph\/before-run/.test(o.run.go || '')) o = { ...o, run: { ...o.run, go: undefined, do: '$runhere' } }
  const run = group([o.run && btn(o.run.live ? 'Stop' : whole && [undefined, 'Run'].includes(o.run.label) ? 'Run here' : o.run.label || 'Run', { icon: o.run.live ? 'debug-stop' : 'play', cls: o.run.live ? 'danger' : 'pri', hit: 'run', env: whole && !plan && !o.run.live && !o.run.off && !/dev|sample|try|test/i.test(o.run.label || '') && typeof PANELS !== 'undefined' && PANELS.runsProd?.(o.name) ? 'prod' : undefined, ...o.run, menu: undefined, live: undefined }) + (o.run.menu || whole && !plan && !o.run.off && !o.run.live && !/dev/.test(o.run.label || '') ? ib('chevron-down', 'Run somewhere else, or only a part', { menu: o.run.menu || '$run', cls: 'split' }) : ''), (o.before || whole) && btn('Before you run', { short: 1, icon: 'checklist', ...o.before || { go: 'graph/before-run' }, ...(plan && !o.before ? { go: undefined, off: 'A Blueprint runs inside a graph' } : !o.before?.off && !o.before?.on && typeof graphInFront === 'function' && drawing && PANELS.before(graphInFront() || 'load-orders') === undefined ? { go: undefined, off: no } : {}) })])
  const view = o.viewTo ? `<span class="seg" role="group">${each(views, ([v, label]) => `<button type="button" aria-pressed="${v === 'canvas'}"${attrs(v === 'canvas' ? { set: 'view=' } : { go: o.viewTo + v })}>${label}</button>`)}</span>` : has ? seg(o.viewKey || 'view', o.view || 'canvas', views).replace(/data-set="([^";]*)"/g, 'data-set="$1;pop="') : whole ? `<span class="seg" role="group">${each(views, ([v, label]) => { const to = graphHome('view=' + (v === 'canvas' ? '' : v)); return `<button type="button" aria-pressed="${v === 'canvas'}"${to.off ? ` disabled title="${no}"` : attrs(to)}>${label}</button>` })}</span>` : ''
  const values = o.values ? valuesBtn(o.values, { hit: 'vals' }) : whole && typeof valuesName === 'function' ? valuesBtn(valuesName(frameOf().values).replace(/^./, x => x.toUpperCase())) : ''
  // What a graph can always do: a page without its own tools leads to the canvas of the same file.
  const tools = whole && !String(o.left || '').includes('Find in this graph') ? `${has || whole ? vr : ''}<span class="row bt" style="gap:0;flex:none">${ib('tools', 'Tools, Ctrl+Alt+X', o.view === 'text' ? { off: 'Works on the canvas. Show Canvas or Both' } : graphHome('tools=1'))}${ib('search', 'Find in this graph, Ctrl+F', graphHome('find=1'))}${ib('layout', 'Tidy: lay out the steps', { do: '$tidy' })}</span>` : ''
  // add: what the one Add button does. A page without its own canvas tools adds on the canvas of the file.
  const adds = o.add ? { off: o.view === 'text' ? 'Works on the canvas. Show Canvas or Both' : undefined, ...o.add } : tools ? graphHome('pop=add:') : null, add = adds && btn('Add', { icon: 'add', tip: 'Add a step, Insert', hit: 'add', short: 1, ...adds, ...(adds.off ? { tip: undefined } : {}) })
  const pane = (icon, label, value, key, shut) => value !== undefined ? ib(icon, label, { set: shut, on: !!value }) : whole ? ib(icon, label, graphHome(key === 'low' ? 'low=values' : 'nopanel=')) : ''
  const left = [run, group([view, add, tools || o.left]), tools ? o.left : '', crumbs].filter(Boolean).join(vr), right = [group([o.mid, o.chips?.length && `<span class="chips">${each(o.chips, ([t, c = {}]) => chip(t, { tip: t, ...c }))}</span>`, values]), group([o.panelOff ? ib('layout-sidebar-right', 'Settings panel, F4', { off: o.panelOff }) : pane('layout-sidebar-right', 'Settings panel, F4', o.panel, 'nopanel', 'nopanel=!'), pane('layout-panel', 'Lower pane, Ctrl+J', o.low, 'low', `${o.lowKey || 'low'}=${o.low ? o.lowShut ?? (o.lowKey ? '-' : '') : o.lowFirst || 'values'}`)]).replace(/^(.+)$/s, '<span class="row bt" style="flex:none">$1</span>')].filter(Boolean).join(vr)
  return `<div class="bar gb">${left}<span class="grow"></span>${right}${o.right || ''}${o.deploy !== false && (o.deploy || whole) ? btn('Deploy...', { icon: 'ssis-deploy', off: o.nodeploy, short: 1, ...!o.deploy || /^servers\/deploy(\?st=prep)?$/.test(o.deploy) ? o.nodeploy ? {} : deployHere() : { go: o.deploy } }) : ''}</div>`
}
/** A group that folds: foldGroup('What', html, {key:'c_What', shut:true}). Its state is s[key]: '1' folded, '0' open. */
const foldGroup = (name, html, o = {}) => { const key = o.key || 'c_' + name, s = typeof drawing !== 'undefined' && drawing ? drawing.state : {}, now = s[key] ?? (o.shut ? '1' : '0'), open = now !== '1'; return `<div class="gsect"><div class="secth"><button type="button" class="sect" data-set="${esc(key)}=${open ? '1' : '0'}" aria-expanded="${open}">${icon(open ? 'chevron-down' : 'chevron-right', 's')}<span>${esc(name)}</span>${o.sum && !open ? `<small class="ell">${esc(o.sum)}</small>` : ''}</button>${o.right || ''}</div>${open ? html : ''}</div>` }
/**
 * The panel of the chosen step. {i, t:title, id:'the short name', kind, promise, menu:'step', rename:true, wide, w, top:html, foot, filter:'pf',
 *  groups:[{name, rows:[what set() takes | html], shut, sum}], end:html}. The filter All, Not fixed, Changed, Errors counts the rows by itself.
 */
const stepFrame = o => {
  const s = typeof drawing !== 'undefined' && drawing ? drawing.state : {}, key = o.filter || 'pf', rowsOf = o.groups.flatMap(g => g.rows).filter(r => r && typeof r === 'object'), now = r => { const f = FIELDS.get(r.id || r.label); return { mode: f?.mode || r.mode || 'fixed', changed: unlike({ ...r, ...f, label: r.label }, f), err: f ? f.err || ((f.mode || 'fixed') === 'fixed' ? wrongIn(r, f.value) : '') : r.err } }
  const test = { all: () => true, loose: r => now(r).mode !== 'fixed', changed: r => now(r).changed, err: r => !!now(r).err }, drawn = o.groups.flatMap(g => g.rows).filter(r => typeof r === 'string').join(''), own = { all: /class="set changed/g, changed: /class="set changed/g, loose: /class="mode (?:var|cs)"/g }, n = k => rowsOf.filter(test[k]).length + (own[k] && drawn.match(own[k])?.length || 0), pick = test[s[key]] ? s[key] : 'all'
  inStep = true
  const body = each(o.groups, g => { const rows = pick === 'all' ? g.rows.filter(Boolean) : g.rows.filter(r => r && (typeof r === 'object' ? test[pick](r) : own[pick] && new RegExp(own[pick].source).test(r))); return rows.length ? foldGroup(g.name, each(rows, r => typeof r === 'object' ? set(r) : r), { ...g, shut: pick === 'all' && g.shut }) : '' })
  inStep = false
  const none = body ? '' : `<div class="pad-s sm dim">${{ loose: 'Every setting here is fixed. Type = in a field to write C#, or @ to pick a variable.', changed: 'Every setting here is at its default.', err: 'No errors here.', all: 'Nothing to set.' }[pick]}</div>`
  return panel({ w: o.w, wide: o.wide, foot: o.foot, head: `<div class="row">${icon(o.i || 'symbol-snippet')}${s.ren && s.ren !== 'id' && o.rename ? input(o.t, { id: 'title:' + (o.id || o.t), label: 'Title' }) : o.rename ? `<button type="button" class="b ell grow" data-set="ren=1" title="Click to rename, F2">${esc(o.t)}</button>` : `<b class="ell grow">${esc(o.t)}</b>`}${o.id ? s.ren === 'id' && o.rename ? `<span style="flex:0 0 128px">${input(o.id, { id: 'short:' + o.id, label: 'Short name in C# and in the file', mono: true })}</span>` : `<${o.rename === 'both' ? 'button type="button" data-set="ren=id"' : 'span'} class="mono dim nw" title="The short name in C# and in the file${o.rename === 'both' ? '. Click to change' : ''}">${esc(o.id)}</${o.rename === 'both' ? 'button' : 'span'}>` : ''}${o.menu ? ib('ellipsis', 'More', { cls: 's', menu: o.menu }) : ''}</div>${o.kind && o.kind !== o.t || o.promise ? `<div class="row g4 sm dim" style="margin-top:2px"><span class="ell">${esc(o.kind === o.t ? '' : o.kind || '')}</span>${o.promise ? `<span class="nw end">${esc(o.promise)}</span>` : ''}</div>` : ''}${rowsOf.length > 3 ? `<div class="row wrap" style="margin-top:8px">${seg(key, pick, [['all', `All ${n('all')}`], ['loose', `Not fixed ${n('loose')}`], ['changed', `Changed ${n('changed')}`], ...(n('err') ? [['err', `Errors ${n('err')}`]] : [])])}</div>` : ''}`, body: `<div style="padding:4px 0 12px">${o.top || ''}${body}${none}${pick === 'all' ? o.end || '' : ''}</div>` })
}

/** How a problem looks, everywhere: [icon, colour]. */
const SEVERITY = { Error: ['error', 'bad'], Warning: ['warning', 'warn'], 'Not checked': ['question', 'dim'], Suggestion: ['lightbulb', 'info'] }

/* ---- charts ---- */
const scale = (values, max) => max ?? Math.max(...values, 1)
/** Colours: c is 1..5 for things, or a state for outcomes: 'ok', 'bad', 'unk', 'run', 'wait', 'plan', 'skip', the same as pills and icons.
 * chart({w, h, lines:[{v:[..], c:1..5, area}], bars:[{v:[..], c, bad:[indexes]}], x:['label'..] or [[index,'label']], max, unit, mark:value, markT}) */
function chart(o) {
  const w = o.w || 480, h = o.h || 120, L = o.left ?? 38, B = o.x ? 18 : 4, T = 6, R = 6, iw = w - L - R, ih = h - B - T, series = [...(o.lines || []), ...(o.bars || [])], count = Math.max(...series.map(s => s.v.length)), max = o.max ?? niceMax(Math.max(...series.flatMap(s => s.v), o.mark || 0, 1)), y = n => T + ih - n / max * ih
  const fmt = n => (n >= 1e6 ? +(n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? +(n / 1e3).toFixed(1) + 'k' : +n.toFixed(1)) + (o.unit || '')
  const step = iw / count, x = k => o.lines ? L + (count > 1 ? k * iw / (count - 1) : iw / 2) : L + step * (k + 0.5)
  return `<svg class="ch" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(o.label || 'Chart')}">${each([0, 0.5, 1], f => `<line class="ax" x1="${L}" x2="${w - R}" y1="${y(max * f)}" y2="${y(max * f)}"/><text x="${L - 6}" y="${y(max * f) + 4}" text-anchor="end">${fmt(max * f)}</text>`)}${each(o.bars || [], (s, n) => each(s.v, (value, k) => `<rect class="ba c${s.c || n + 1} ${s.bad?.includes(k) ? 'bad' : ''}" x="${L + step * k + step * 0.15 + n * step * 0.7 / o.bars.length}" width="${Math.max(1.5, step * 0.7 / o.bars.length - 1)}" y="${y(value)}" height="${Math.max(0, T + ih - y(value))}" rx="1"><title>${s.t ? esc(s.t) + ", " : ""}${fmt(value)}</title></rect>${value && (s.bad?.includes(k) || ['bad', 'unk'].includes(s.c)) ? `<text class="sg ${s.c === 'unk' ? 'unk' : ''}" x="${L + step * k + step * 0.15 + (n + 0.5) * step * 0.7 / o.bars.length}" y="${y(value) - 2}" text-anchor="middle">${s.c === 'unk' ? '?' : '×'}</text>` : ''}`))}${each(o.lines || [], (s, n) => { const pts = s.v.map((value, k) => `${x(k).toFixed(1)} ${y(value).toFixed(1)}`); return `${s.area ? `<path class="ar c${s.c || n + 1}" d="M${x(0)} ${T + ih}L${pts.join('L')}L${x(s.v.length - 1)} ${T + ih}Z"/>` : ''}<path class="ln c${s.c || n + 1}" d="M${pts.join('L')}"/>` })}${o.mark ? `<line class="mark" x1="${L}" x2="${w - R}" y1="${y(o.mark)}" y2="${y(o.mark)}"/><text x="${w - R}" y="${y(o.mark) - 4}" text-anchor="end">${esc(o.markT || '')}</text>` : ''}${each(o.x || [], (label, k) => { const [at, text] = Array.isArray(label) ? label : [k * (count - 1) / Math.max(1, o.x.length - 1), label]; const px = x(at); return `<text x="${px}" y="${h - 3}" text-anchor="${px < L + 14 ? 'start' : px > w - 24 ? 'end' : 'middle'}">${esc(text)}</text>` })}</svg>`
}
const niceMax = n => { const p = 10 ** Math.floor(Math.log10(n)); return [1, 1.5, 2, 3, 4, 5, 8, 10].map(m => m * p).find(m => m >= n) }
/** spark([..], {w, h, c, bad:[indexes], bars:false, max}): give several the same max to compare them. */
const spark = (values, o = {}) => { const w = o.w || 80, h = o.h || 16, max = o.max ?? scale(values), n = values.length; return `<svg class="ch" style="display:inline-block;vertical-align:middle" width="${w}" height="${h}" aria-hidden="true">${o.bars === false ? `<path class="ln c${o.c || 'ok'}" d="M${values.map((value, k) => value === null ? '' : `${(k * w / (n - 1)).toFixed(1)} ${(h - 1 - value / max * (h - 2)).toFixed(1)}`).filter(Boolean).join('L')}"/>` : each(values, (value, k) => `<rect class="ba c${o.c || 'ok'} ${o.bad?.includes(k) ? 'bad' : ''}" x="${(k * w / n).toFixed(1)}" width="${Math.max(1, w / n - 1).toFixed(1)}" y="${(h - Math.max(1, value / max * h)).toFixed(1)}" height="${Math.max(1, value / max * h).toFixed(1)}"/>`)}</svg>` }
/** What an execution was, in words, for its bar or icon. e is a row of runsOf(job, n) of data.js. */
const runWords = e => `${e.no}, ${e.at}. ${e.say || stateOf(e.st)[0]}${e.took ? `, ${e.took}` : ''}`
/** The last executions of a job, oldest first: bars (as tall as they took) or icons with look:'icons'. Colours are those of the states. lastRuns(runsOf('Nightly orders'), {on: 1234, h, press:true}) */
const lastRuns = (list, o = {}) => { const h = o.h || 18, max = Math.max(...list.map(e => e.sec), 1); return `<span class="lruns ${o.look === 'icons' ? 'ic' : ''}" role="img" aria-label="The last ${list.length} executions" style="height:${h}px">${each(list, e => `<${o.press ? 'button type="button"' : 'span'} class="${stateOf(e.st)[1] || 'dim'} s-${e.st} ${e.no === o.on ? 'on' : ''}" title="${esc(runWords(e))}"${o.press ? attrs({ go: e.go }) : ''}>${o.look === 'icons' ? icon(stateOf(e.st)[2], 's' + (e.st === 'run' ? ' spin' : '')) : `<i style="height:${Math.max(3, Math.round(e.sec / max * h))}px"></i>`}</${o.press ? 'button' : 'span'}>`)}</span>` }
/** How long each execution took, with an axis and the usual time as a line: runTimes(runsOf(job, 30), {h, usual: 72, on: 1234, set: e => 'pick=' + e.no}). A press opens the execution. */
const runTimes = (list, o = {}) => {
  const h = o.h || 120, most = Math.max(...list.map(e => e.sec), o.usual || 0, 1), max = most > 120 ? 60 * niceMax(most / 60) : niceMax(most), say = n => n >= 60 ? `${Math.floor(n / 60)} min${Math.round(n % 60) ? ` ${Math.round(n % 60)} s` : ''}` : `${Math.round(n)} s`, every = Math.max(1, Math.ceil(list.length / 7))
  return `<div class="rtimes" style="--rh:${h}px"><div class="rax">${each([1, 0.5, 0], f => `<span>${say(max * f)}</span>`)}</div><div class="rpl ${o.usual ? 'us' : ''}">${o.usual ? `<span class="rus" style="bottom:${o.usual / max * h}px"><em>usual ${say(o.usual)}</em></span>` : ''}${each(list, (e, k) => `<button type="button" class="${stateOf(e.st)[1] || 'dim'} s-${e.st} ${e.no === o.on ? 'on' : ''}" title="${esc(runWords(e))}" aria-label="${esc(runWords(e))}"${attrs(o.set ? { set: o.set(e) } : { go: e.go })}><i style="height:${Math.max(2, e.sec / max * h).toFixed(1)}px"></i>${k % every ? '' : `<small>${esc(e.at.replace(/^(today|\w{3}) /, '').replace(/ \d\d:\d\d$/, ''))}</small>`}</button>`)}</div></div>`
}
const legend = list => `<span class="leg">${each(list, ([label, c]) => `<span class="c${c}"><i></i>${esc(label)}</span>`)}</span>`
/** A bar with drag:'name' can be moved along the line: on.moved(s, 'name>number') of the screen gets where it was put, in steps of snap. */
/** gantt({from, to (numbers), ticks:[[n,'01:00']], rows:[{l:html, bars:[{a, b, k:'ok|bad|unk|run|wait|plan|late|heard|skip', t:text after, tip}], go, sel, d:depth}], now, lw:label width}) */
const gantt = o => { const pos = n => (n - o.from) / (o.to - o.from) * 100; return `<div class="gt" style="--gl:${o.lw || 190}px" data-from="${o.from}" data-to="${o.to}" data-snap="${o.snap || 1}"><div class="gx">${each(o.ticks, ([n, t]) => `<span style="left:${pos(n)}%">${esc(t)}</span>`)}</div>${each(o.rows, r => `<${r.go || r.set ? 'button type="button"' : 'div'} class="gr0 ${r.sel ? 'sel' : ''}"${attrs({ go: r.go, set: r.set })}><span class="gl" style="padding-left:${8 + (r.d || 0) * 14}px">${r.l}</span><span class="gb">${each(r.bars, b => `<i class="${b.k || ''}"${b.drag ? ` data-gdrag="${esc(b.drag)}" data-a="${b.a}"` : ''} style="left:${pos(b.a)}%;width:${Math.max(0, pos(b.b) - pos(b.a))}%" title="${esc(b.tip || b.t || '')}"></i>${b.t ? `<em style="left:${pos(b.b)}%">${esc(b.t)}</em>` : ''}`)}${o.now !== undefined ? `<span class="nowl" style="left:${pos(o.now)}%"></span>` : ''}</span></${r.go || r.set ? 'button' : 'div'}>`)}</div>` }
// The names the graph screens gave these first. They stay open to be replaced, so they are not constants.
var routes = wireRoutes, pathOf = wirePath, labelAt = wireLabel
