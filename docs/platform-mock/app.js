// Runs the mock: shows screens, keeps their state, and draws the yellow guide bar, which is not part of Varia.
'use strict'
const WS = [['sql', 'SQL Workbench', 'database', 'insight/use-as-source?panel=0'], ['ssis', 'SSIS Studio', 'ssis-package', 'insight/ssis-studio'], ['rune', 'Rune Engine', 'type-hierarchy', 'graph/canvas'], ['ops', 'Rune Operation', 'server', 'insight/overview']]
const HOLD = new Map()
/** The open documents of each product: {key, id, s}. TABS shows the same as ids of screens; what is done to it counts too. */
const OPEN = { sql: [], ssis: [], rune: [], ops: [] }, TABS = { sql: [], ssis: [], rune: [], ops: [] }, LASTDOC = {}
/** As many tabs as can show their names. */
const maxTabs = () => Math.max(4, Math.floor((innerWidth - (innerWidth < 1400 && !SIDEBAR.pin ? 115 : 350)) / 130))
/** The side bar in a window below 1400 px: a strip of signs. pin: it stays open. over: the sign that opened it over the page, or ''. */
const SIDEBAR = { pin: false, over: '' }
let current = 'home', walk = null, floating = null, toasts = [], drawer = false, theme = 'dark'
/** drawing: {id, state} of the screen being drawn, or drawn last. base: the screen under an overlay. person: who looks. */
let drawing = null, base = null, overlaid = '', person = 'kari', visiting = false, sideShut = false
/** messages: the state of the list under the bell while it is open over a screen. asking: tabs that wait for an answer before they close. recording: the state key that takes the next keys pressed. */
let messages = null, bellSeen = new Set(), asking = null, recording = null
/** moving: the state of shell/move-rename while a file is moved, renamed or deleted in the tree over another screen, which stays as it was. */
const MOVER = 'shell/move-rename'; let moving = null
const inMover = e => moving && e?.closest?.('.movebox'), stateAt = e => inMover(e) ? moving : holdOf(current)
const canMove = () => { const scene = SCENES.get(current), s = scene && holdOf(current); return scene && current !== MOVER && !walk && !visiting && !sideShut && scene.side !== false && wsOf(scene, s) === 'rune' && !overOf(scene, s) }
function startMove(values) { moving = { ...SCENES.get(MOVER).start, ...values } }
const byMover = part => { const was = drawing, id = moving.$by || MOVER; try { return drawAs(id, moving, () => SCENES.get(id)[part](moving)) } finally { drawing = was } }
/** A new file gets its name in the tree in the same way: a row with a box, over the screen that is open. */
const NEWER = 'shell/new-project', dirNow = () => { const f = fileNamed(docKey(SCENES.get(current), holdOf(current)).split('@')[0]) || (current === 'shell/explorer' && fileNamed(holdOf(current).f)); return f && !REPO_LIBRARIES[f.project] ? f.dir.replace(/\/tests$/, '') : 'finance/orders' }
/** A finished move, rename or delete is written, its box goes when nothing is left to say, and a tab of a file that is gone closes. */
function settleMove() {
  if (!moving) return
  if (moving.$by) { if (!moving.file || moving.made) moving = null; return }
  if (!moving.rename && !moving.ask && !(moving.done && (moving.show || moving.quiet !== moving.done))) { moving = null; return }
  SCENES.get(MOVER).touches(moving); const scene = SCENES.get(current), s = scene && holdOf(current); if (!scene || wsOf(scene, s) !== 'rune' || overOf(scene, s)) return
  if (current === 'shell/explorer' ? !fileNamed(s.f) || isGone(s.f) : isGone(LASTDOC.rune)) { const list = openDocs('rune').filter(e => e.s !== s && !isGone(e.key)), next = list.at(-1); setDocs('rune', list); moving.$keep = 1; LASTDOC.rune = ''; if (next) showDoc('rune', next.key); else go('shell/start'); if (moving) delete moving.$keep }
}
/** Changes that are typed and not saved, by document, as the Save button of the screen counted them. */
const UNSAVED = new Map()
var app
// The numbers of the frame are those of the story, so a side bar, a badge and a list never differ.
if (typeof NEEDS !== 'undefined') FRAME.needs = NEEDS.filter(n => n.act.includes('kari')).length
if (typeof ALERTS !== 'undefined') FRAME.alerts = ALERTS.length
if (typeof TODAY_COUNTS !== 'undefined') FRAME.running = TODAY_COUNTS.run
const store = { get(k) { try { return JSON.parse(localStorage.getItem('varia-mock-' + k)) } catch { return null } }, set(k, x) { try { localStorage.setItem('varia-mock-' + k, JSON.stringify(x)) } catch { /* Private windows and files may refuse. */ } } }
let notes = store.get('notes') || {}
const holdOf = id => { if (!HOLD.has(id)) HOLD.set(id, { ...SCENES.get(id)?.start }); return HOLD.get(id) }
const parse = target => { const [id, query = ''] = target.split('?'); return [id, Object.fromEntries([...new URLSearchParams(query)])] }
const read = (x, s) => typeof x === 'function' ? x(s) : x

/* ---- documents ---- */
/** The key of the document: doc of the scene, a function or a text. Without one the tab says it: the path of the file it names, or server and page. */
const docKey = (scene, s) => {
  try {
    const own = read(scene.doc, s); if (own) return WORK.ops.length ? pathNow(String(own)) : String(own)
    const [, name = '', sub = ''] = read(scene.tab, s) || [], file = name.includes('.') && fileNamed(name); return file ? file.path : read(sub, s) === 'Job' ? 'job:' + name : name && (wsOf(scene, s) === 'ops' || /\.\w+$/.test(name)) ? `${read(sub, s) || ''} / ${name}` : scene.id
  } catch { return scene.id }
}
/** The product a screen belongs to. ws may follow the state: ws: s => s.side === 'server' ? 'ops' : 'rune'. */
const wsOf = (scene, s) => (typeof scene.ws === 'function' ? scene.ws(s || holdOf(scene.id)) : scene.ws) || 'rune'
/** What an overlay stands on: '' when this screen is not one now, true or the name of the screen that is there by default. */
const overOf = (scene, s) => scene?.overlay ? read(scene.overlay, s) || '' : ''
/** Older screens change TABS by hand. This carries it over to the open documents, and back. */
const mirror = new Map()
function openDocs(ws) {
  const ids = TABS[ws], had = mirror.get(ws)
  if (!had || had.join() !== ids.join()) { const rest = [...OPEN[ws]]; OPEN[ws] = ids.filter(id => SCENES.has(id)).map(id => { const at = rest.findIndex(e => e.id === id); return at >= 0 ? rest.splice(at, 1)[0] : { key: docKey(SCENES.get(id), holdOf(id)), id, s: holdOf(id) } }) }
  return OPEN[ws]
}
const setDocs = (ws, list) => { OPEN[ws] = list; const ids = list.map(e => e.id); mirror.set(ws, ids); TABS[ws] = [...ids] }
/** What was edited in a file, whichever screen shows it: {e: the edits, s: the state that has them}. Scenes with shares take part, so every page of one graph has the same steps. */
const EDITS = new Map()
/** The connections that were added to a project beside a graph: [name, address on this computer]. */
const ownConns = project => [...EDITS].filter(([path]) => path.startsWith(project + '/')).flatMap(([, x]) => x.e?.conns || [])
/** Pages that draw a part of a graph in their own way have only its edits (shares: 'e'), not its state. What was changed on the page goes to the graph, and what was changed elsewhere since comes to the page. */
const EDITS_SEEN = new WeakMap()
function sameEdits(scene, key, s) {
  const was = EDITS_SEEN.get(s), now = EDITS.get(key)
  if (was?.key === key && was.e === now?.e) { if (s.e !== now?.e) putEdits(key, s.e) } else if (now) now.e ? s.e = now.e : delete s.e; else if (was && was.key !== key) delete s.e; else if (s.e) putEdits(key, s.e)
  if (s.sel && s.e?.del?.includes(s.sel)) delete s.sel
  EDITS_SEEN.set(s, { key, e: s.e })
}
function putEdits(key, e) {
  const had = EDITS.get(key), own = had?.s && had.id && docKey(SCENES.get(had.id), had.s) === key; if (own) e ? had.s.e = e : delete had.s.e
  EDITS.set(key, { ...own ? had : {}, e })
}
/** Puts the screen into the tab of its document. A document that is new gets one. No tab is closed for it. */
function enterDoc(scene, s) {
  if (read(scene.notab, s) || overOf(scene, s)) return
  const ws = wsOf(scene, s), key = docKey(scene, s), list = openDocs(ws)
  if (scene.shares === 'e') sameEdits(scene, key, s)
  else if (scene.shares && !visiting && EDITS.has(key) && EDITS.get(key).s !== s) { const { e } = EDITS.get(key); e ? s.e = e : delete s.e }
  let at = list.find(e => e.key === key), own = list.find(e => e.s === s)
  // A file that is opened from its peek takes over the tab of the peek.
  if (!at && !own && key !== 'peek' && current !== scene.id) at = list.find(e => e.key === 'peek' && e.id === current)
  if (!at && own) { at = own; own.key = key }
  if (at && own && own !== at) list.splice(list.indexOf(own), 1)
  if (!at) list.push(at = { key })
  Object.assign(at, { key, id: scene.id, s, used: Date.now() + Math.random() }); LASTDOC[ws] = key
  setDocs(ws, list)
}
function showDoc(ws, key) {
  const e = openDocs(ws).find(x => x.key === key); if (!e) return
  HOLD.set(e.id, e.s); leave(); current = e.id; base = null; asPerson(e.id, e.s); carry(e.id, e.s, {}); SCENES.get(e.id).carry?.(e.s, {}); remember('#' + e.id); render()
}
/** Tabs that were closed, the last one at the end: [ws, tab, its place in the row, the document it stood beside]. */
const CLOSED = []
/** Ctrl+Shift+T: the tab that was closed last is there again, as it was. */
function openAgain(ws) {
  const at = CLOSED.findLastIndex(([w, e]) => w === ws && !openDocs(ws).some(x => x.key === e.key) && !isGone(e.key)); if (at < 0) return toast('No closed tab to open again')
  const [, e, place, beside] = CLOSED.splice(at)[0], list = [...openDocs(ws)], scene = SCENES.get(current)
  // The right side of a split comes back to the right side, while the document at its left is still in front.
  list.splice(Math.min(place, list.length), 0, e); setDocs(ws, list)
  if (beside && PANELS.beside && docKey(scene, holdOf(current)) === beside) return PANELS.beside(e)
  showDoc(ws, e.key)
}
function closeDocs(ws, keys, sure) {
  const unsaved = sure ? [] : keys.filter(k => UNSAVED.get(k)); if (unsaved.length) { asking = { ws, keys, unsaved }; return render() }
  openDocs(ws).forEach((e, k) => { if (keys.includes(e.key) && e.key !== 'peek') CLOSED.push([ws, { ...e }, k]) })
  for (const k of keys) if (UNSAVED.delete(k)) { FIELD_STORE.delete('doc ' + k); if (scopeNow === 'doc ' + k) FIELDS.clear(); const e = openDocs(ws).find(x => x.key === k); if (e) { SCENES.get(e.id).forget?.(e.s); HOLD.set(e.id, { ...SCENES.get(e.id).start }) } }
  const list = openDocs(ws), here = SCENES.get(base?.id || current), active = here && wsOf(here) === ws ? docKey(here, base?.s || holdOf(current)) : '', at = list.findIndex(e => e.key === active)
  const left = list.filter(e => !keys.includes(e.key)); setDocs(ws, left)
  if (!keys.includes(active)) return render()
  const next = left.findLast(e => list.indexOf(e) < at) || left[0]
  next ? showDoc(ws, next.key) : go({ rune: 'shell/start', ops: 'insight/overview' }[ws] || WS.find(w => w[0] === ws)[3])
}

/* ---- typed values belong to a document ---- */
const FIELD_STORE = new Map(); let scopeNow = '', scopeOf = null
fieldScope = () => scopeNow
function enterFields(scene, s) {
  const to = scene.doc ? 'doc ' + docKey(scene, s) : 'area ' + scene.area, same = scopeOf === s; scopeOf = s; if (to === scopeNow) return
  // A new file that gets its name is the same document: newname(s) of the scene says so.
  if (same && read(scene.newname, s) && !FIELD_STORE.has(to)) { const old = scopeNow.slice(4); if (UNSAVED.has(old)) { UNSAVED.set(to.slice(4), UNSAVED.get(old)); UNSAVED.delete(old) } FIELD_STORE.delete(scopeNow); scopeNow = to; return }
  FIELD_STORE.set(scopeNow, new Map(FIELDS)); FIELDS.clear(); for (const [k, f] of FIELD_STORE.get(to) || []) FIELDS.set(k, f); scopeNow = to
}

/* ---- going somewhere ---- */
const TRAIL = new Map(); let steps = 0
/** WAY: the places that were visited, for the two arrows in the row of tabs. way: which of them is shown now. guideAs: the screen of the guide that shows others, see go(). */
let WAY = [], way = -1, guideAs = null
/** What stands under a box over the window, such as search. The box takes the place of that page in the list, and gives it back. */
let under = null
/** The number of the place that is shown now: after a step back it is not the newest. */
const stepNow = () => WAY[way] ?? steps
const remember = hash => { if (under) { history.replaceState({ n: stepNow() }, '', under.hash || '#' + under.id); TRAIL.set(stepNow(), { id: under.id, s: under.s, base: null, done: new Map(DONE), clock: clockMin }); under = null } steps++; WAY = [...WAY.slice(0, way + 1), steps]; way = WAY.length - 1; TRAIL.set(steps, { id: current, s: SCENES.has(current) ? holdOf(current) : null, base, done: new Map(DONE), clock: clockMin, as: guideAs }); history.pushState({ n: steps }, '', hash) }
/** The place that is so many steps away: [icon, name, where it is], or nothing. */
const placeAt = by => { const t = way + by >= 0 && TRAIL.get(WAY[way + by]), e = t && SCENES.has(t.id) && t.s && { id: t.id, s: t.s }; if (!e) return null; try { const scene = SCENES.get(t.id); return overOf(scene, t.s) ? ['window', scene.title, ''] : tabParts(e).p } catch { return null } }
const walkWay = by => { if (by < 0 && under) return closeOver(); if (placeAt(by)) history.go(by) }
/** Back and forward stand beside the search box in the title bar, in every product. */
const wayButtons = () => { const one = (by, ic, word, key) => { const p = placeAt(by); return ib(ic, p ? `${word} to ${p[1]}, ${key}` : word, { ...p ? { do: '$way:' + by } : { off: by < 0 ? 'Nothing was open before this' : 'You have not gone back' }, ctx: '$places' }) }; return `<div class="row ways" style="gap:0">${one(-1, 'arrow-left', 'Back', 'Alt+Left')}${one(1, 'arrow-right', 'Forward', 'Alt+Right')}</div>` }
const asPerson = (id, s) => { if (person !== 'kari' || s.as || SCENES.get(id).start?.as) s.as = person }
/* What was done, and what time it is then. ACTS, ACTS_SHOWN, CLOCKS and CARRIED in story.js say it; a state opened by address begins with nothing done. */
const DONE = new Map(), actsShown = (scene, s) => { try { return ACTS_SHOWN[scene.id]?.(s) || [] } catch { return [] } }
const lastOf = times => times.filter(Boolean).sort().at(-1) || ''
/** When each act was done here, and by whom: its own time in ACTS, or later when the clock was past that already. The clock never goes back (clockMin) until a state is opened by address. */
const ACTED = new Map(), actAt = k => ACTED.get(k)?.at || ACTS[k].at, actBy = k => ACTED.get(k)?.by || ''; let clockMin = ''
const hhmm = min => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`, minOf = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))
function noteActs(scene, s) { const shown = actsShown(scene, s), at = scene.id + '|' + docKey(scene, s); for (const [k, from] of DONE) if (from === at && !shown.includes(k)) { DONE.delete(k); ACTED.delete(k) } for (const k of shown) if (!DONE.has(k)) { const after = ACTS[k].after; DONE.set(k, at); if (!ACTED.has(k)) { const t = lastOf([ACTS[k].at, clockMin, after && DONE.has(after) ? hhmm(minOf(actAt(after)) + minOf(ACTS[k].at) - minOf(ACTS[after].at)) : '']); ACTED.set(k, { at: t, full: tickAt(t === ACTS[k].at && ACTS[k].full || t), by: s.as || person }) } } }
/** A walk is one story: what an earlier step did is done in the later ones. */
function relive(w) { for (const { go: to } of w.flow.steps.slice(0, w.at)) { const [id, values] = parse(to), scene = SCENES.get(id); if (scene) for (const k of actsShown(scene, { ...scene.start, ...values })) if (!DONE.has(k)) DONE.set(k, 'walk') } }
/**
 * What this document made or changed in the repository: touches(s) of the scene gives {path: 'M' | 'A' | 'D'}. A document of a file that is not there yet makes it, and a typed value changes it.
 * gitNow(s) says what Git was asked, for shell/git and shell/merge. filesNow() then puts all of it into REPO_FILES, which every tree, list, menu and count reads.
 */
function noteWork(scene, s) {
  const key = docKey(scene, s), marks = { ...read(scene.touches, s) }, project = key.split('/')[0]
  if (wsOf(scene, s) === 'rune' && /^[\w-]+(\/[\w.-]+)*\/[\w-]+(\.\w+)+$/.test(key) && (REPO_LIBRARIES[project] || ['finance', 'logistics', 'customers', 'platform-ops'].includes(project))) { if (!BASE_FILES.some(f => f.path === key) && !WORK.ops.some(o => o.to === key)) marks[key] ??= 'A'; if (FIELDS.size || Object.values(s.e || {}).some(x => x && (typeof x !== 'object' || Object.keys(x).length))) marks[key] ??= 'M' }
  if (scene.shares && scene.shares !== 'e') EDITS.set(key, { e: s.e, s, id: scene.id })
  if (scene.probs && !key.includes('@')) { const list = scene.probs(s); if (list) WORK.live.set(key, list.map(p => ({ project, graph: key.split('/').pop().replace(/\.graph$/, ''), path: key, ...p }))) }
  WORK.by = WORK.by.filter(r => r.s !== s && !(r.key === key && (r.id === scene.id || r.auto && scene.shares && SCENES.get(r.id)?.shares))); if (Object.keys(marks).length) WORK.by.push({ s, id: scene.id, key, marks, auto: !read(scene.touches, s)?.[key] && Object.keys(marks).length === 1, stamp: JSON.stringify([marks, [...FIELDS].map(([k, f]) => [k, f.mode, f.value]), s.e, s.text, Object.entries(s).filter(([k]) => /^w_/.test(k))]) })
  const git = scene.gitNow?.(s); if (git) WORK.git = git
  filesNow()
}
/** The second of two quick presses is for the file of the first, whatever row the list has under the pointer by then. */
let pressed = null
document.addEventListener('click', event => {
  const was = pressed, path = event.detail && event.target.closest?.('.side .tr')?.dataset.do?.match(/^\$peek:(.+)/)?.[1]; pressed = null
  if (was && event.detail && Date.now() - was.t < 500 && Math.hypot(event.clientX - was.x, event.clientY - was.y) < 6) { event.preventDefault(); event.stopImmediatePropagation(); if (was.path !== docKey(SCENES.get(current), holdOf(current)) || current === 'shell/explorer') openFile(was.path); return }
  if (path) pressed = { path, t: Date.now(), x: event.clientX, y: event.clientY }
}, true)
/** Opens a file the way the tree does: its tab as it was left, else what was made in it here, else its own page. */
let peeked = ['', 0]
function openFile(path) {
  const file = fileNamed(path), here = SCENES.get(current), made = WORK.by.findLast(r => r.key === path); if (!file) return
  const [to] = parse(file.go || ''); if (here && !overOf(here, holdOf(current)) && docKey(here, holdOf(current)) === path && (current === to || !file.go)) return render()
  if (here && docKey(here, holdOf(current)) !== path && openDocs('rune').some(e => e.key === path)) return showDoc('rune', path)
  if (made) { leave(); HOLD.set(made.id, made.s); current = made.id; base = null; remember('#' + made.id); return render() }
  go(file.go || 'shell/explorer?f=' + path)
}
/** Opens a screen as it is after what was done before: Nightly orders shows its retry when 1263 has ended. */
function carry(id, s, values) { for (const [act, to, free, keys] of CARRIED) if (to === id && DONE.has(act) && Object.entries(free).every(([k, x]) => !s[k] || s[k] === x) && Object.keys(keys).every(k => !(k in values))) Object.assign(s, keys) }
/** Day and time of a screen: what its own status bar says, or the last thing that has been done, whichever is later. */
let clockNow = null
function clockOf(scene, s) {
  let own = ''; try { own = String(read(scene.status, s) || '') } catch { /* The screen itself will say what is wrong. */ }
  const [today, start] = NOW.split(', '), [, day = today, said = read(scene.frame, s)?.time || start] = own.match(/(\w{3} \d{1,2} \w{3} \d{4}), (\d\d:\d\d)/) || []
  return { id: scene.id, s, day, time: day !== today ? said : said >= start ? lastOf([said, clockMin, CLOCKS[scene.id]?.(s), ...handAll().flatMap(r => [r.at, r.begun, r.till, r.fin]).filter(Boolean).map(t => t.slice(0, 5)), ...[...DONE.keys(), ...actsShown(scene, s)].map(actAt)]) : lastOf([said, clockMin]) }
}
/** True when an address without a state means another document than the screen showed last: "runs/execution" is always 1234, whatever execution was open before. A link inside one document keeps it. */
function strays(scene) {
  const s = holdOf(scene.id), was = SCENES.get(current), start = { ...scene.start }; if (overOf(scene, s) || overOf(scene, start)) return false
  const key = docKey(scene, s); return key !== docKey(scene, start) && (scene.id === current || !was || overOf(was, holdOf(current)) || docKey(was, holdOf(current)) !== key)
}
/**
 * Shows a screen. With ?key=value it opens in just that state, else as it was left. The person who looks stays the same until a link names another one.
 * Without a state it is the document the screen starts with, as that was left: a tab of Test is never shown for a link to Production.
 */
/** Puts the caret into the box that writes this key, unless the person is somewhere else or follows a walk. all: true chooses the text, 'name' the name of a file without its ending. */
const aimAt = (key, always, all) => setTimeout(() => { const at = document.activeElement; if (walk || (!always && at && at !== document.body)) return; const box = app.querySelector('[data-into="' + key + '"]'); box?.focus(); if (box?.setSelectionRange) box.setSelectionRange(all ? 0 : box.value.length, all === 'name' && box.value.lastIndexOf('.') > 0 ? box.value.lastIndexOf('.') : box.value.length) })
/** Before you run is about the graph in front: a link to it from another graph takes that graph along. */
const graphInFront = () => { const scene = SCENES.get(current), f = scene && fileNamed(docKey(scene, holdOf(current)).split('@')[0]); return f?.kind === 'graph' ? f.name.replace('.graph', '') : '' }
const beforeOf = to => { const [id, query = ''] = to.split('?'), g = id === 'graph/before-run' && !/(^|&)g=/.test(query) && current !== id && graphInFront(), own = g && PANELS.before(g); return own ? `${id}?${query ? query + '&' : ''}${own}` : to }
function go(target, push = true) {
  // A screen that only shows others: as(s) of the scene names them, the last one is in front. The yellow bar still says which one was asked for.
  const shows = SCENES.get(parse(target)[0]); if (shows?.as) {
    const s = { ...shows.start, ...parse(target)[1] }, list = shows.as(s), all = visiting && push ? list : list.slice(-1); for (const to of all) go(to, push)
    guideAs = { id: shows.id, at: current }; TRAIL.get(stepNow()).as = guideAs; history.replaceState({ n: stepNow() }, '', '#' + target); drawGuide(); return shows.then?.(s)
  }
  guideAs = null
  if (push && !visiting && target.startsWith('shell/search?find=1')) aimAt('fq', 1, 1)
  if (push && base && !visiting && !walk && overlaid === current && (target.startsWith(MOVER + '?') || target.startsWith(NEWER + '?dlg=&file=1'))) closeOver()
  if (push && target.startsWith(MOVER + '?') && !/rename=[23]/.test(target) && canMove()) { startMove(parse(target)[1]); return render() }
  if (push && target.startsWith(NEWER + '?dlg=&file=1') && !/made=/.test(target) && canMove()) { const dir = dirNow(); moving = { kind: 'graph', dir, ...parse(target)[1], $by: NEWER }; for (const x of upOf(moving.dir + '/x')) SIDE.shut.delete(x); aimAt('fname', 1); return render() }
  const [id, values] = parse(target), scene = SCENES.get(id), other = scene && !target.includes('?') && push && !visiting && strays(scene), kept = other && openDocs(wsOf(scene, scene.start || {})).find(e => e.id === id && e.key === docKey(scene, { ...scene.start })), fresh = target.includes('?') || !push || visiting || (other && !kept)
  if (kept) HOLD.set(id, kept.s)
  if (id !== 'home' && !id.startsWith('guide/') && !scene) { toast(`"${id}" is not drawn yet`); return render() }
  leave()
  if (scene) {
    let s = holdOf(id); const was = SCENES.get(current), stand = was && !overOf(was, holdOf(current)) ? { id: current, s: holdOf(current), hash: location.hash, focus: document.activeElement } : base
    if (fresh) {
      // What was done on this screen before stays done when it opens anew.
      if (!visiting) for (const [k, from] of DONE) if (from.startsWith(id + '|')) DONE.set(k, 'before')
      const next = { ...Object.fromEntries(Object.entries(s).filter(([k]) => k.startsWith('$') && !k.startsWith('$z') && !(visiting && k.startsWith('$b_')))), ...scene.start, ...values }
      if (scene.shares && !visiting && EDITS.get(docKey(scene, next))?.e) next.e = EDITS.get(docKey(scene, next)).e
      // Another document on the same screen: the open one keeps its own state in its tab.
      if (openDocs(wsOf(scene, s)).some(e => e.s === s) && docKey(scene, next) !== docKey(scene, s)) HOLD.set(id, s = next)
      else { for (const k of Object.keys(s)) delete s[k]; Object.assign(s, next) }
    }
    if (visiting || values.as) person = values.as || scene.start?.as || 'kari'
    asPerson(id, s); if (!visiting) { carry(id, s, values); scene.carry?.(s, values) }
    if (overOf(scene, s)) base = stand && stand.id !== id ? stand : null
    else { base = null; enterDoc(scene, s) }
  } else base = null
  current = id
  const above = push && !visiting && !walk && base && scene; if (push && !above) remember('#' + target); else { if (!WAY.length) { WAY = [steps]; way = 0 } if (above) under = base; history.replaceState({ n: stepNow() }, '', '#' + target); TRAIL.set(stepNow(), { id: current, s: scene ? holdOf(id) : null, base, done: new Map(DONE), clock: clockMin }) }
  if (walk) { const next = walk.flow.steps[walk.at + 1]; if (next && parse(next.go)[0] === id && Object.entries(parse(next.go)[1]).every(([k, x]) => holdOf(id)[k] === x) && parse(walk.flow.steps[walk.at].go)[0] !== id) walk.at++ }
  render()
}
/** Opens a state by address, as the guide does: nobody typed anything yet, and the screen's own person looks. */
function visit(target, push = true) {
  forgetActs(); RAN_HERE.clear(); GOING_HERE.clear(); KEPT_IN.clear(); localRun = LOCAL_RUNS.at(-1)[0]; pausedRun = '58'; pausedOver = false
  FIELD_STORE.clear(); FIELDS.clear(); SAVED.clear(); CHOSEN.clear(); SCROLLS.clear(); DONE.clear(); UNSAVED.clear(); MAPS.clear(); EDITS.clear(); movedBack = null; for (const list of Object.values(OPEN)) for (const x of list) delete x.s?.e; CLOSED.length = 0; workClear(); filesNow(); shutDown = false; planFor = ''; ACTED.clear(); clockMin = ''; base = messages = moving = asking = recording = opened = drawnFor = null; bellSeen = new Set(); visiting = true; toasts = []
  Object.assign(SIDE, { q: '', sq: '', dq: '', pq: '', changed: false }); SIDE.shown.clear()
  // Nothing of the screen before is under it: neither what an overlay stood on, nor its clock.
  current = 'home'; clockNow = null; SIDEBAR.over = ''; SIGNED.clear()
  try { go(target, push) } finally { visiting = false }
}
function change(text, s = holdOf(current)) {
  for (const part of text.split(';')) { const at = part.indexOf('='), k = part.slice(0, at).trim(), x = part.slice(at + 1); if (!k) continue; if (x === '!') s[k] ? delete s[k] : s[k] = '1'; else if (x === '') delete s[k]; else s[k] = x; if (k === 'zoom') for (const z of Object.keys(s)) if (z.startsWith('$z')) delete s[z] }
  if (/(^|;)\s*as=/.test(text) && (!s.as || PEOPLE[s.as])) person = s.as || SCENES.get(current).start?.as || 'kari'
}

/* ---- overlays: search, Options, New project, a sign-in ---- */
/** Closes the box over the screen. What lies below was not redrawn, so it has its place and its focus. It is drawn again only when Options changed something. */
function closeOver() {
  const scene = SCENES.get(current); if (!scene || !overOf(scene, holdOf(current))) return
  delete holdOf(current).seen
  const b = base || { id: 'graph/canvas', s: holdOf('graph/canvas') }, layer = app.querySelector(':scope>.inovr'); closeFloat(); base = under = null; overlaid = ''
  current = b.id; HOLD.set(b.id, b.s); history.replaceState({ n: stepNow() }, '', b.hash || '#' + b.id); TRAIL.set(stepNow(), { id: b.id, s: b.s, base: null })
  if (!layer || drawnFor?.id !== b.id || drawnFor.s !== b.s) return render()
  layer.remove(); for (const e of app.children) e.inert = false
  drawing = { id: b.id, state: b.s }; enterFields(SCENES.get(b.id), b.s); drawGuide(); if (b.focus?.isConnected && app.contains(b.focus)) b.focus.focus({ preventScroll: true })
  if (drawnFor.opt !== JSON.stringify(WORK.options)) return render()
  drawToasts()
}

/* ---- toasts ---- */
/** toast(text, 'ok|bad|warn', {act: ['Undo', {do: 'undo'}]}). Three show, the rest are counted. A pointer over one keeps it there. */
function toast(text, tone = '', o = {}) { const id = Math.random(); toasts = toasts.filter(t => t.text !== text); toasts.push({ id, text, tone, ...o }); setTimeout(() => dropToast(id), o.act ? 9000 : 5000); drawToasts() }
function dropToast(id) { if (document.querySelector('.toasts:hover')) return setTimeout(() => dropToast(id), 1500); toasts = toasts.filter(t => t.id !== id); drawToasts() }
function drawToasts() {
  const at = document.querySelector('.toasts'); if (!at) return
  const shown = toasts.slice(-3), more = toasts.length - shown.length
  at.innerHTML = (more ? `<button type="button" class="toast-n" data-do="$bell" title="Show them all">${more} more</button>` : '') + each(shown, t => `<div class="toast" role="status"><span class="${t.tone}">${icon({ ok: 'pass', bad: 'error', warn: 'warning' }[t.tone] || 'info')}</span><div class="grow">${esc(t.text)}${t.act ? `<div style="margin-top:5px">${btn(t.act[0], t.act[1])}</div>` : ''}</div><button type="button" class="ib s" aria-label="Close" data-drop="${t.id}">${icon('close', 's')}</button></div>`)
  callByNewNames(at); if (toasts.length) placeToasts(at)
}
/** Toasts stand where they cover no control: at the right above the status bar, above the foot of a panel, beside the panel, or at the left. */
function placeToasts(at) {
  const box = app.getBoundingClientRect(), h = at.offsetHeight, w = at.offsetWidth, foot = [...app.querySelectorAll('.panel-f,.r-foot,.dlg-f')].map(e => e.getBoundingClientRect()).filter(r => r.width), panels = [...app.querySelectorAll('.panel,aside')].map(e => e.getBoundingClientRect()).filter(r => r.width && r.right > box.right - 4), docks = [...app.querySelectorAll('.dock')].map(e => e.getBoundingClientRect()).filter(r => r.height)
  const spots = [[14, 36], ...foot.map(r => [14, box.bottom - r.top + 10]), ...panels.map(r => [box.right - r.left + 14, 36]), ...docks.map(r => [14, box.bottom - r.top + 10]), ...panels.flatMap(r => docks.map(d => [box.right - r.left + 14, box.bottom - d.top + 10])), [14, box.height - 92 - h], [box.width - w - 292, 36], ...docks.map(r => [box.width - w - 292, box.bottom - r.top + 10])].filter(([r, b]) => r + w < box.width && b + h < box.height - 40)
  const things = [...app.querySelectorAll('button,input,select,textarea,[contenteditable],.why')].filter(e => !at.contains(e) && !e.closest('.cvi')).map(e => e.getBoundingClientRect()).filter(r => r.width)
  // Text to read counts too, less than a control: elements that hold text themselves.
  const words = [...app.querySelectorAll('.panel *,.dock td,.dock .tr,main td,.cv [data-drag]')].filter(e => !at.contains(e) && (e.dataset.drag || [...e.childNodes].some(n => n.nodeType === 3 && n.data.trim()))).map(e => e.getBoundingClientRect()).filter(r => r.width && r.height)
  const cost = ([r, b]) => { const x2 = box.right - r, x1 = x2 - w, y2 = box.bottom - b, y1 = y2 - h; return things.filter(t => t.left < x2 + 4 && t.right > x1 - 4 && t.top < y2 + 4 && t.bottom > y1 - 4).length + words.filter(t => t.left < x2 && t.right > x1 && t.top < y2 && t.bottom > y1).length / 4 }
  const [r, b] = spots.map(p => [cost(p), p]).reduce((best, x) => x[0] < best[0] ? x : best, [1e9, [14, 36]])[1]
  at.style.right = r + 'px'; at.style.bottom = b + 'px'
}

/** Every problem of the repository but those of one file. A file that was opened here counts as it is now, the others as they stand. */
const repoProblems = (but = '') => [...goneProblems(), ...usedProblems(), ...mergeProblems(), ...standingProblems().filter(p => !WORK.live.has(p.path)), ...[...WORK.live.values()].flat()].filter(p => p.path !== but && !goneFiles.includes(p.path) && (!p.made || REPO_FILES.some(f => f.path === p.path)))
/** How many warnings finance has now, in words. */
const financeWarns = () => { const n = repoProblems().filter(p => p.project === 'finance' && p.sev === 'Warning').length; return `${n} warning${n === 1 ? '' : 's'}` }
/** Every finding of a rule can be ignored, on every page: the link leads to the step in its graph, where a reason is asked. */
const isFinding = p => /^rules?\b/.test(String(p.from || '')), ignoreLink = p => { const go = p.go && /[?&]sel=/.test(p.go) ? p.go : standingProblems().find(x => x.msg === p.msg)?.go; return go ? link('Ignore...', { go: `${go}${/low=problems/.test(go) ? '' : '&low=problems'}&ign=${encodeURIComponent(p.msg)}` }) : '' }
const withIgnore = (p, act) => { const all = [act, isFinding(p) ? ignoreLink(p) : ''].filter(Boolean); return all.length > 1 ? `<span class="row g12">${all.join('')}</span>` : all[0] || '' }
/** The links of a row as what can be done with it: a fix first, then Ignore, then Go there, which a click on the row does too. */
const ACT_ICONS = { 'Go there': 'go-to-file', 'Ignore...': 'circle-slash', 'Rename': 'edit', 'Undo': 'discard', 'Connect it': 'plug' }
const actsIn = html => { const box = document.createElement('template'); box.innerHTML = html || ''; const last = a => a[1] === 'Go there' ? 2 : a[1] === 'Ignore...' ? 1 : 0; return [...box.content.querySelectorAll('button,a')].map(b => { const { set, go, do: act, menu: m, toast: t, hit } = b.dataset, o = Object.fromEntries(Object.entries({ set, go, do: act, menu: m, toast: t, hit: hit || b.closest('[data-hit]')?.dataset.hit, tip: b.title || undefined }).filter(x => x[1] !== undefined)); return [ACT_ICONS[b.textContent.trim()] || 'lightbulb', b.textContent.trim(), o] }).sort((a, b) => last(a) - last(b)) }
/** Shows the setting a problem is about, also when its step is selected already: opens its group, brings it into view, puts the cursor in it and marks it for a moment. */
function showField(label) {
  const s = SCENES.has(current) && holdOf(current); if (!app.querySelector('.panel') && s?.nopanel) { delete s.nopanel; render() }
  const panel = app.querySelector('.panel'), named = e => (e.querySelector('label')?.textContent || '').trim().toLowerCase(), find = () => [...app.querySelectorAll('.panel .set')].find(e => named(e) === label.toLowerCase()), shut = label && panel && !find() ? [...panel.querySelectorAll('.sect[aria-expanded="false"]')].map(b => b.dataset.set) : []; if (shut.length) { change(shut.join(';')); render() }
  const at = label && find() || app.querySelector('.panel .set.bad') || app.querySelector('.cv .nd.sel,.cv .bx.sel'); if (!at) return
  if (at.closest('.panel')) { at.scrollIntoView({ block: 'nearest' }); at.querySelector('.ce,.in,select,input,button,.link')?.focus({ preventScroll: true }) }
  at.classList.remove('pointed'); void at.offsetWidth; at.classList.add('pointed'); setTimeout(() => at.classList.remove('pointed'), 1700)
}
document.addEventListener('click', event => {
  const row = event.target.closest?.('[data-keep="problems"] tbody tr,[data-keep="problems"] [role=row]'), b = event.target.closest?.('button,a'), there = b && /^Go there$/.test(b.getAttribute('aria-label') || b.textContent.trim()); if (!there && (!row || b)) return
  const label = row ? row.querySelectorAll('td')[2]?.textContent.split(', ').slice(1).join(', ').trim() : b.title.startsWith('To ') ? b.title.slice(3) : '', at = current; setTimeout(() => { if (current === at) showField(label) })
})
/** The Problems pane of every editor: one table, with what it is about at the left of the bar. mine: the rows of this file, each {sev, msg, where, from, act, set | go, sel, stale}. o: {project, path, name, right, first: the scope a page begins with, rest: rows after all, acts(p) for rows of other files}. */
function problemsPaneOf(s, mine, o) {
  const scope = s.scope || o.first || 'graph', others = repoProblems(o.path).filter(p => !o.skip?.(p)), here = others.filter(p => p.project === o.project), more = scope === 'graph' ? [] : (scope === 'all' ? others : here).map(p => ({ ...p, file: p.graph })), wide = scope !== 'graph', narrow = innerWidth - 276 - (o.first || s.nopanel ? 0 : 384) < (wide ? 1010 : 880), errors = [...mine, ...scope === 'graph' ? [] : here].filter(p => p.sev === 'Error').length, rank = p => ['Error', 'Warning', 'Not checked', 'Suggestion'].indexOf(p.sev)
  const row = p => { const acts = actsIn(p.act ?? withIgnore(p, link('Go there', { go: p.go }))), there = acts.find(a => a[1] === 'Go there')?.[2] || {}, hid = acts.slice(1).find(a => a[2].hit)?.[2].hit; return { sel: p.sel, ...(p.set ? { set: p.set } : p.go ? { go: p.go } : there.go ? { go: there.go } : there.set ? { set: there.set } : {}), acts, ...(hid ? { hit: hid } : {}), tone: p.tone, c: [`<span class="${(SEVERITY[p.sev] || ['', 'dim'])[1]} nw">${icon((SEVERITY[p.sev] || ['circle-slash'])[0], 's')} ${p.sev}</span>`, { h: `${p.msgH ?? esc(p.msg)}${p.stale ? ' <span class="dim">not checked since the pull</span>' : ''}` }, p.whereH || esc(p.where), ...(wide ? [esc((scope === 'all' && p.project ? p.project + ' / ' : '') + (p.file || o.name))] : []), esc(String(p.from || '').replace('rule ', ''))] } }
  const rows = [...mine.map(p => ({ project: o.project, ...p })), ...more.map(p => ({ ...p, act: o.acts?.(p) }))]; if (wide) rows.sort((a, b) => rank(a) - rank(b)); rows.push(...o.rest || [])
  return bar(`${seg('scope', scope, [...(o.name ? [['graph', `This ${o.unit || 'graph'} ${mine.length}`]] : []), ['project', `${o.project} ${mine.length + here.length}`], ['all', `Everything ${mine.length + others.length}`]])}<span class="sm dim nw">Checked 08:42</span><span class="grow"></span>${errors ? `<span class="sm dim ell">You can save and run other parts. You cannot build until the ${errors === 1 ? 'error is' : `${errors} errors are`} gone.</span>` : ''}${o.right || ''}${btn('Check again', { icon: 'refresh', toast: 'Checked again. Nothing changed', cls: 'quiet', short: 1 })}`)
    + (rows.length ? `<div class="fill col">${grid({ keep: 'problems', fix: true, lean: wide ? ['From', o.fileHead || 'Graph'] : ['From'], cols: [{ n: '', w: 112 }, { n: 'What', w: narrow ? 240 : 340 }, { n: 'Where', w: narrow ? 140 : 190 }, ...(wide ? [{ n: o.fileHead || 'Graph', w: scope === 'all' ? 170 : 130 }] : []), { n: 'From', w: wide ? 120 : 150 }], rows: rows.map(row) })}</div>` : '<div class="empty"><b>No problems</b><span>' + (o.none || 'Checked 08:42.') + '</span></div>')
}

/* ---- the frame around a screen ---- */
let framing = false
/** An environment shows only when the screen names one: no tag is better than a wrong PROD. */
function frameFor(scene, s) {
  let own = {}
  if (scene.frame && !framing) { framing = true; try { own = read(scene.frame, s) || {} } finally { framing = false } }
  const clock = clockNow?.s === s && clockNow.id === scene.id ? clockNow : null, [today] = NOW.split(', ')
  const key = own.env ?? read(scene.env, s) ?? '', place = PLACES[key] || [], lost = own.lost || (clock ? Object.fromEntries(Object.entries(FRAME.lost).filter(([, t]) => clock.day === today && t.slice(0, 5) <= clock.time)) : FRAME.lost)
  // What was done on another screen counts here too. A screen that gives its own numbers already counts what it shows itself.
  const here = countsAt(clock?.day === today ? clock.time : undefined, PEOPLE[s.as] ? s.as : person), shown = actsShown(scene, s), all = [...new Set([...shown, ...DONE.keys()])], settled = (what, acts) => new Set(acts.flatMap(k => ACTS[k][what] || [])), fewer = (what, total) => { const every = settled(what, all), mine = settled(what, shown); return own[what] === undefined ? here[what] : own.exact ? own[what] : own[what] > 0 ? Math.max(0, own[what] - [...every].filter(x => !mine.has(x)).length) : own[what] }
  const others = own.running === undefined ? all : all.filter(k => !shown.includes(k)), fixed = others.find(k => ACTS[k].runningNow !== undefined), sum = what => others.reduce((n, k) => n + (ACTS[k][what] || 0), 0)
  const counts = { needs: fewer('needs', FRAME.needs), alerts: fewer('alerts', FRAME.alerts), running: own.running === undefined ? here.running : own.exact ? own.running : own.running === 0 && !fixed ? 0 : (fixed ? ACTS[fixed].runningNow : Math.max(0, (own.running ?? FRAME.running) + sum('running'))) + EXECS.filter(e => e[5] === 'run' && handRun(e[0])).length, releases: own.releases ?? (own.needs === 0 ? '' : here.releases), messages: bellSeen.has(PEOPLE[s.as] ? s.as : person) ? 0 : own.messages ?? unreadOf(PEOPLE[s.as] ? s.as : person, clock?.day === today ? clock.time : undefined) }
  counts.waiting = own.waiting ?? (own.needs === 0 && !own.queue ? 0 : here.waiting)
  if (key === 'prod' && maintNow()) own.conditions = [...own.conditions || [], [`Maintenance until ${maintNow().until}`, 'warn', 'wrench', { go: 'jobs/list?pop=maint' }]]
  // Errors and warnings are those of the project: this file as it is now, and the others. A screen that says a number counts its own file, and in finance the 2 warnings of load-orders.
  if (!framing && !own.whole && wsOf(scene, s) === 'rune') {
    framing = true; let path = ''; try { path = docKey(scene, s).split('@')[0] } catch { /* A page without a document. */ } finally { framing = false }
    const project = own.project || FRAME.project, rest = repoProblems(path).filter(p => p.project === project), n = (list, sev) => list.filter(p => p.sev === sev).length, mine = repoProblems().filter(p => p.path === path), two = project === 'finance' && path !== GRAPH_FACTS['load-orders'].file ? 2 : 0
    own = { ...own, errors: (own.errors ?? n(mine, 'Error')) + (own.errors === undefined || own.counted ? 0 : goneProblems(path).length + usedProblems(path).length) + n(rest, 'Error'), warnings: (own.warnings === undefined ? n(mine, 'Warning') : Math.max(0, own.warnings - two)) + n(rest, 'Warning') }
  }
  own = { ...own, ...counts, changed: own.changed ?? changedFiles(), merging: own.merging ?? !!WORK.git.merging, toAllow: own.toAllow ?? leftToAllow(), behind: own.behind ?? (WORK.git.pull ? 0 : FRAME.behind), ahead: own.ahead ?? (WORK.git.ahead && WORK.git.push !== 'done' ? PANELS.toPush(WORK.git) : 0) }
  return { ...FRAME, env: key, server: place[0] || '', envName: place[1] || '', person: PEOPLE[s.as] ? s.as : person, values: s.vals || FRAME.values, answering: (own.servers ?? FRAME.servers) - Object.keys(lost).length, ...own, lost }
}
frameNow = () => { const at = drawing || (SCENES.has(current) ? { id: current, state: holdOf(current) } : null); return at ? frameFor(SCENES.get(at.id), at.state) : { ...FRAME } }
const VALUE_NAMES = { test: 'Test', dev: 'Development', prod: 'Production', us: 'Production on rune-prod-us', none: 'this computer', lap: 'this computer' }
const valuesName = key => VALUE_NAMES[key] || (/^x\d/.test(key) ? 'execution ' + key.slice(1) : (missing.add('values ' + key), String(key)))
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`
/** What the status bar says when a screen has no own one. Everything in it comes from the frame. */
function statusBar(ws, f) {
  const lost = Object.entries(f.lost), down = f.lost[f.server], words = lost.length ? lost.map(([n, t]) => `${n} has not answered since ${t}`).join('. ') : 'Every server answers'
  // conditions: [[text, tone, icon, {go|set|do|toast}]] of the screen. transaction: 'DWH01-DEV since 08:23:20' while one is open.
  const own = each([...f.transaction ? [[`Transaction open on ${f.transaction}`, 'warn', 'database', { tip: 'Other sessions wait for its locks until it ends' }]] : [], ...f.conditions || []], ([text, tone = 'warn', id = 'warning', o = {}]) => `<button type="button" class="${tone}"${attrs(Object.keys(o).some(k => /^(go|set|do|menu|toast)$/.test(k)) ? o : { toast: text, ...o })}>${icon(id, 's')}<b>${esc(text)}</b></button>`)
  if (ws === 'ops') return `<button type="button" data-go="servers/tree" title="${esc(words)}"><i class="dot ${!f.servers ? 'idle' : f.answering === 0 ? 'bad' : lost.length ? 'warn' : ''}"></i>${f.servers ? `${f.answering} of ${f.servers} servers answering` : 'No server yet'}</button>${f.server ? `<button type="button" data-go="${down ? 'servers/connect?state=lost' : f.server === 'rune-dev' ? 'servers/server?srv=dev' : 'servers/server?srv='}" title="${esc(down ? `This screen shows what ${f.server} last said, at ${down}` : `This screen is about ${f.envName ? f.envName + ' on ' : ''}${f.server}`)}">${down ? icon('debug-disconnect', 's') : ''}${esc(f.server)}${f.envName ? ' · ' + esc(f.envName) : ''} ${f.env ? env(f.env) : ''}${down ? `<span class="warn">as of ${esc(down)}</span>` : ''}</button>` : ''}<button type="button" data-go="${f.server === 'rune-dev' ? 'servers/server?srv=dev' : f.server === 'rune-prod-us' ? 'servers/connect?state=lost' : 'servers/access'}" title="Signed in on ${esc(f.server || 'this computer')} as ACME\\${esc(f.person)}">${icon('person', 's')}${esc((PEOPLE[f.person] || PEOPLE.kari)[0])}</button>${own}<span class="end" title="The numbers here were read ${esc(f.updated)}">${f.time ? NOW.replace('08:42', f.time) : NOW}</span>`
  if (ws === 'rune') return `<button type="button" data-go="shell/git?pop=branch" title="The Git branch${f.behind ? `. origin has ${plural(f.behind, 'commit')} that you do not have yet` : ''}">${icon('git-branch', 's')}${esc(f.branch)}${f.behind ? `, ${f.behind} behind` : ''}</button>${f.changed ? `<button type="button" data-go="shell/git" title="${plural(f.changed, 'file')} changed and not committed">${f.changed} changed</button>` : ''}${f.ahead ? `<button type="button" class="info" data-hit="chip-ahead" data-go="shell/git" title="${plural(f.ahead, 'commit')} on ${esc(f.branch)} that origin does not have yet">${icon('repo-push', 's')}<b>${f.ahead} to push</b></button>` : ''}${f.merging ? `<button type="button" class="warn" data-go="shell/merge" title="The merge of mateo/faster-publish is not finished">${icon('git-merge', 's')}<b>Merging</b></button>` : ''}${f.toAllow ? `<button type="button" class="warn" data-go="shell/git?pop=allow" title="The pull changed code that runs on your computer when you build">${icon('workspace-untrusted', 's')}<b>${plural(Number(f.toAllow), 'change')} to allow</b></button>` : ''}<button type="button" data-go="shell/project-settings" title="The project this file belongs to">${icon('project', 's')}${esc(f.project)}</button><button type="button" data-do="$pane:problems" title="${plural(f.errors, 'error')} and ${plural(f.warnings, 'warning')} in ${esc(f.project)}"><span class="${f.errors ? 'bad' : ''} row g4">${icon('error', 's')}${f.errors}</span><span class="${f.warnings ? 'warn' : ''} row g4">${icon('warning', 's')}${f.warnings}</span></button>${own}<span class="end"></span><button type="button" data-go="shell/status?case=worker&pop=worker" title="The worker on this computer runs what you start here"><i class="dot ${/stop|not/i.test(f.worker) ? 'bad' : ''}"></i>${esc(f.worker)}</button><span title="Which values the names in this graph show">Values for: ${esc(valuesName(f.values).replace(/^t/, 'T').replace(/^e/, 'E'))}</span>`
  if (ws === 'sql') { const [server, db] = (f.connection || 'SALES01 / Sales').split(' / '); return sqlBar(server, db, f.person) }
  return `<span><i class="dot"></i>${esc(f.connection || 'LegacyETL')}</span><span class="end"></span><span>SSIS 2022</span>`
}
/** The status bar of every SQL tab: server with its version, database, environment and who is signed in. The name of the server says the environment, unless place is given. */
const sqlBar = (server, db, who = person, o = {}) => `<span><i class="dot"></i>${esc(server)} (${sqlVersion(server)[0]}) · ${esc(db)} ${env(o.place || (/-DEV$/.test(server) ? 'dev' : /-TEST$/.test(server) ? 'test' : 'prod'))}</span><span>ACME\\${esc(who)}</span>${o.more || ''}<span class="end"></span><span data-lncol>${o.at || 'Ln 1 Col 1'}</span>`
/**
 * The one rule for the second line of a tab: where the thing is. A file: its folder. A copy that is not yours to edit: which release or branch.
 * A file whose run stands still or goes on: that run. A thing on a server: its environment, the server when it belongs to the whole server, or All servers.
 */
const PLACE_WORDS = { prod: 'Production', us: 'Production US', test: 'Test', dev: 'Development' }
function placeLine(ws, key, [ic, name, sub = '', o], mark) {
  if (ws === 'ops') {
    const server = key.match(/^(rune-[\w-]+)([/ ].*)?$/), titles = { 'prod/connections': 'Connections and values', 'test/connections': 'Connections and values', 'dev/connections': 'Connections and values' }
    if (key === 'all/overview') return [ic, name, sub, o]
    if (/^[\w-]+(\/[\w.-]+)+\.\w+$/.test(key)) return [ic, name, key.split('/').slice(0, -1).join(' / '), o]
    return [ic, titles[key] || name, server ? server[2] ? server[1] : sub : /^(all\/|applications|prod\/alerts)/.test(key) && !(key === 'prod/alerts' && sub !== 'All servers') ? 'All servers' : sub && PLACE_WORDS[mark] && !/^(agent-move|servers|jobs)\//.test(key) ? PLACE_WORDS[mark] : sub, o]
  }
  const file = ws === 'rune' && !/^(git|execution|sql|assess):| \/ /.test(key) && key.match(/^(.+)\/[^/@:]+\.[\w.]+?(?:@(.+))?$/), old = file?.[2] || sub.match(/^\w+ \d+(?=,)/)?.[0]
  return [ic, name, key === 'peek' ? sub.replace(/^(Peek, )?/, 'Peek, ') : !file ? sub : /^(Paused|Running)/.test(sub) ? sub.replace('Running, ', 'Running in ') : old && !/^Execution/.test(sub) ? `${old}, read only`.replace(/^(\w+\/.*), read only$/, '$1') : file[1].replaceAll('/', ' / '), o]
}
/** A file that was renamed here has its new name in its tab too. */
const movedName = (key, p) => WORK.ops.length && REPO_FILES.some(f => f.path === key && f.was) ? [p[0], key.split('/').pop(), ...p.slice(2)] : p
/** After files were moved, renamed or deleted: the open tabs follow, and a file that is gone has none. */
function filesMoved() { filesNow(); setDocs('rune', openDocs('rune').filter(e => { try { e.key = docKey(SCENES.get(e.id), e.s) } catch { /* It keeps the key it had. */ } return !isGone(e.key) })) }
/** A file that was made here has its name in the state of the page that made it, so a new name goes there. madeHere(path) is that page, or nothing. */
const madeHere = path => BASE_FILES.some(f => f.path === path) ? undefined : WORK.scripts.has(path) || WORK.by.findLast(r => r.key === path && r.marks[path] === 'A' && (r.id === 'shell/file' ? r.s.new : r.s.g === 'blank' || r.s.file === 'new' || r.s.empty))
const isGone = path => goneFiles.includes(path) || WORK.ops.some(o => o.made?.[0] === path && !o.made[1]) && !WORK.by.some(r => r.key === path)
/** Ctrl+Z and Ctrl+Y take a move, a rename or a delete of a file back too, in the order things were done. after: when the page made its own last change, or 0. */
let movedBack = null
/** SQL that SQL Workbench saved into a file, undone from that file or its graph: {t, paths, on(), turn(), undone}. */
const sqlSaved = () => { const x = PANELS.sqlSaved, scene = SCENES.get(current); return x && !walk && scene && x.on() && x.paths.includes(docKey(scene, holdOf(current)).split('@')[0]) ? x : null }, sqlLast = (after = 0) => { const x = sqlSaved(); return x && !x.undone && x.t > Math.max(after, WORK.ops.at(-1)?.g.t || 0) ? x : null }
const canUndoMove = (after = 0) => { const g = WORK.ops.at(-1)?.g; return !!sqlLast(after) || !!g && !walk && g.t > after }, canRedoMove = () => !!sqlSaved()?.undone || !!movedBack && movedBack.n === WORK.ops.length
const undoMove = after => sqlLast(after) ? sqlLast(after).turn() : canUndoMove(after) && (SCENES.get(MOVER).on.undo(moving?.done ? moving : { what: '' }), true)
const redoMove = () => { if (!canRedoMove()) return false; if (sqlSaved()?.undone) return sqlSaved().turn(); if (movedBack.ops) { WORK.ops.push(...movedBack.ops); movedBack = null; filesMoved(); return true } startMove(movedBack.s); movedBack = null; return true }

function renameMade(from, to) {
  const cut = p => { const at = p.lastIndexOf('/'); return [p.slice(0, at), p.slice(at + 1).replace(/\.\w+$/, '')] }, [dir, name] = cut(to), [dir0, name0] = cut(from), all = [...[...HOLD].map(([id, s]) => ({ id, s })), ...openDocs('rune'), ...WORK.by, ...TRAIL.values()]
  const states = new Set(all.filter(({ id, s }) => { try { return s && SCENES.has(id) && (s.f === from || s.g === 'blank' || s.file === 'new' || s.which === 'own' || s.empty) && docKey(SCENES.get(id), s) === from } catch { return false } }).map(x => x.s))
  for (const s of states) if (s.f === from) s.f = to; else if (s.which === 'own') Object.assign(s, { ownat: dir, ownfile: to.split('/').pop() }); else Object.assign(s, { dir, fname: name })
  // What belongs to the document goes along. A name that was typed in its panel counts no longer.
  const move = (map, a, b) => { if (map.has(a)) { map.set(b, map.get(a)); map.delete(a) } }, typed = ['nf.name', 'bn.name', 'ty.name']
  if (scopeNow === 'doc ' + from) { scopeNow = 'doc ' + to; for (const k of typed) FIELDS.delete(k) } else { for (const k of typed) FIELD_STORE.get('doc ' + from)?.delete(k); move(FIELD_STORE, 'doc ' + from, 'doc ' + to) }
  for (const k of [...CHOSEN.keys()]) if (typed.some(x => k.endsWith('|' + x))) CHOSEN.delete(k)
  for (const map of [EDITS, DOTS, UNSAVED, WORK.live, WORK.sigs, WORK.scripts, WORK.src]) move(map, from, to)
  WORK.live.set(to, (WORK.live.get(to) || []).map(p => ({ ...p, path: to, project: dir.split('/')[0], graph: name, go: p.go?.replace(`fname=${name0}`, `fname=${name}`).replace(`dir=${dir0}`, `dir=${dir}`) }))); if (!WORK.live.get(to).length) WORK.live.delete(to)
  for (const r of WORK.by) if (r.key === from) { r.key = to; r.marks = Object.fromEntries(Object.entries(r.marks).map(([k, x]) => [k === from ? to : k, x])) }
  if (LASTDOC.rune === from) LASTDOC.rune = to
  const hash = location.hash.replace(`fname=${name0}`, `fname=${name}`).replace(`dir=${dir0}`, `dir=${dir}`).replace(`f=${from}`, `f=${to}`); if (hash !== location.hash) history.replaceState(history.state, '', hash)
}
/** Name, second line and environment of a tab. Its screen is asked as if it were the one that is drawn. */
const tabParts = e => { const t = SCENES.get(e.id), was = drawing; try { return drawAs(e.id, e.s, () => { const mark = t.frame ? frameFor(t, e.s).env : read(t.env, e.s); return { p: movedName(docKey(t, e.s), placeLine(wsOf(t, e.s), docKey(t, e.s), read(t.tab, e.s) || ['file', t.title, ''], mark)), mark } }) } finally { drawing = was } }
/** An environment in words, for tooltips and names that are read aloud: 'Production on rune-prod'. */
const envWords = key => PLACES[key] ? key === 'lap' ? 'This computer' : `${PLACES[key][1]} on ${PLACES[key][0]}` : ''
/** The tabs that find no place in the row: the ones not used for longest. The button at its end lists them. */
const tabsAway = (ws, list = openDocs(ws)) => new Set(list.length > maxTabs() ? [...list].sort((a, b) => (b.used || 0) - (a.used || 0)).slice(maxTabs() - 1).map(e => e.key) : [])

/** The row of open documents of a product. */
function tabRow(ws, activeKey) {
  // A tab whose screen cannot say its name is dropped, so it does not take the others with it.
  const parts = openDocs(ws).map(e => { try { return [e, tabParts(e)] } catch (error) { if (e.key === activeKey) throw error; console.error('tab', e.id, error); return null } }).filter(Boolean); if (parts.length < openDocs(ws).length) setDocs(ws, parts.map(p => p[0]))
  const away = tabsAway(ws, parts.map(p => p[0])); if (away.has(activeKey)) { away.delete(activeKey); away.add(parts.find(([e]) => !away.has(e.key) && e.key !== activeKey)[0].key) }
  return `<div class="tabs" role="tablist">${each(parts.filter(([e]) => !away.has(e.key)), ([e, { p: [ic, name, sub, o = {}], mark }]) => { const on = e.key === activeKey, left = UNSAVED.get(e.key) || ws !== 'rune' && o.changed; return `<div class="tab ${on ? 'on' : ''} ${left ? 'dirty' : ''}" role="tab" aria-selected="${on}" tabindex="0"${mark ? ` data-env="${mark}"` : ''} aria-label="${esc([name, sub, mark && envWords(mark), left && 'not saved'].filter(Boolean).join(', '))}" data-tab="${esc(e.key)}" data-ctx="$tab:${esc(e.key)}" title="${esc(name)}${sub ? '\n' + esc(sub) : ''}${mark ? '\n' + esc(envWords(mark)) : ''}${left ? left > 0 && left !== true ? `\n${plural(left, 'change')} not saved` : '\nNot saved' : ''}">${ws === 'ops' && tabInk(name, mark) ? `<span class="row" style="color:var(--${tabInk(name, mark)})">${icon(ic)}</span>` : icon(ic)}<span class="t"><b class="ell">${esc(name)}</b><small><span class="ell">${esc(sub || '')}</span></small></span>${left ? '<span class="edited"></span>' : ''}<button type="button" class="ib s x" aria-label="Close ${esc(name)}" title="Close, Ctrl+W" data-close="${esc(e.key)}">${icon('close', 's')}</button></div>` })}${away.size ? `<span class="row" style="flex:none;padding:0 6px">${btn(String(away.size), { icon: 'chevron-down', menu: '$away', cls: 'quiet', tip: `${plural(away.size, 'more open tab')}`, hit: 'tabs-away' })}</span>` : ''}</div>`
}
/**
 * The strip of signs that stands for a side bar with a tree. Every sign opens the bar over the page: [sign, name, count or dot, what it looks for].
 * Side bars that are the work of their page, such as Git and Find in files, have no box of a tree and stay as they are.
 */
const railOf = (ws, f) => ws === 'ops' ? serverTree().filter(r => !r.d && r.i).map(r => [r.i, r.l, r.i === 'server' ? '' : r.n || '', r.i === 'server' ? r.tag || '' : ''])
  : ws === 'sql' ? Object.keys(DATABASES).map(n => ['server', n, '', '<span class="dot"></span>']) : ws === 'ssis' ? [['ssis-solution', 'LegacyETL', '', '']]
    : [['files', 'Files', '', ''], ['git-compare', `Changed files`, f.changed || '', ''], ['folder-library', 'Libraries', '', '']]
const railFits = side => innerWidth < 1400 && /data-sidekey=/.test(side)
/** At the top of the engine's strip: the open repository by its name, with the same menu as the bar has. */
const railRepo = side => { const [, to, name] = /side-h"><button[^>]*data-menu="([^"]+)"[^>]*><b class="ell"[^>]*>([^<]+)/.exec(side) || []; return to ? ib('repo', name, { menu: to, hit: 'rail-repo' }) : '' }
const railHtml = (ws, f, side) => `<nav class="rail" aria-label="Side bar">${ws === 'rune' ? railRepo(side) : ''}${each(railOf(ws, f), ([ic, name, n, dot]) => ib(ic, `${name}${n ? `, ${n}` : ''}`, { do: '$rail:' + name, on: SIDEBAR.over === name }).replace('</button>', `${n ? `<span class="badge">${esc(n)}</span>` : ''}${dot}</button>`))}<span class="grow"></span>${ib('layout-sidebar-left', 'Open the side bar, Ctrl+B', { do: '$rail:*', on: SIDEBAR.over === '*' })}</nav>`
/** The bar with its pin, for a narrow window. */
const railSide = side => side.replace(/(<div class="side-h">[\s\S]*?)(<\/div>)/, (_, a, b) => `${a}${ib(SIDEBAR.pin ? 'pinned' : 'pin', SIDEBAR.pin ? 'Fold the side bar to a strip of signs' : 'Keep the side bar open', { do: '$pin', on: SIDEBAR.pin, hit: 'side-pin' })}${b}`)
const BARS = { sql: 'Query', ssis: 'SSIS', rune: 'Graph', ops: 'Operate' }
/** Whether something in the side bar waits for a name or an answer: a new file, a file that is renamed. Then it is open over the page. */
const namesInside = side => !!moving || /<input(?![^>]*data-sidekey)/.test(side)
const sideNav = (ws, f, side) => !side ? '' : !railFits(side) ? `<nav class="side">${side}</nav>` : SIDEBAR.pin ? `<nav class="side">${railSide(side)}</nav>` : `${railHtml(ws, f, side)}<nav class="side ${SIDEBAR.over || namesInside(side) ? 'over' : 'fold'}">${railSide(side)}</nav>`
function shell(scene, s) {
  // A state that shows a start by hand makes it one, before anything counts: scene.begins(s).
  const ws = wsOf(scene, s); clockNow = null; if (scene.begins) { worldNow(); scene.begins(s) } clockNow = clockOf(scene, s); if (clockNow.day === NOW.split(', ')[0]) clockMin = lastOf([clockMin, clockNow.time]); worldNow(clockNow.time)
  const f = frameFor(scene, s), side = sideShut || scene.side === false ? '' : (typeof scene.side === 'function' ? scene.side : ws === 'ops' ? sideServers(read(scene.sel, s)) : ws === 'sql' ? sideSql(scene.sel) : ws === 'ssis' ? sideSsis(scene.sel) : sideEngine(scene.sel))(s), mover = moving && ws === 'rune' && current !== MOVER && SCENES.get(MOVER)
  const key = docKey(scene, s), had = UNSAVED.get(key); savingNow = null
  const value = x => read(x, s), main = scene.render(s); if (savingNow) UNSAVED.set(key, savingNow); else if (savingNow === 0 || had) UNSAVED.delete(key)
  const bottom = (value(scene.status) || statusBar(ws, f)).replace(/\w{3} \d{1,2} \w{3} \d{4}, \d\d:\d\d(?=<)/, `${clockNow.day}, ${clockNow.time}`), needs = `${plural(f.needs, 'thing')} on your servers ${f.needs === 1 ? 'needs' : 'need'} you`
  return `<div class="title"><span class="brand">${icon('varia')}</span><button type="button" class="menu-b one" data-menu="$bar" aria-label="Menu">${icon('three-bars')}</button>${each(['File', 'Edit', 'View', BARS[ws], 'Tools', 'Window', 'Help'], m => `<button type="button" class="menu-b" data-menu="$bar:${m}">${m}</button>`)}<div class="wsw">${each(WS, ([id, label, , home]) => `<button type="button" aria-pressed="${id === ws}" data-ws="${id}" data-home="${home}">${label}${id === 'ops' && f.needs ? `<span class="n" title="${needs}">${f.needs}</span>` : ''}</button>`)}</div>${wayButtons()}<button type="button" class="cmd" data-go="shell/search">${icon('search')}<span class="grow ell">${ws === 'ops' ? 'Search jobs, executions and commands' : 'Search commands, files, steps and columns'}</span>${kbd('Ctrl+Q')}</button>${ib('bell', f.messages ? `${plural(f.messages, 'message')} since you last looked` : 'No new messages', { do: '$bell', cls: messages ? 'on' : '' }).replace('</button>', `${f.messages ? `<span class="badge">${f.messages}</span>` : ''}</button>`)}${ib('symbol-color', 'Dark or light', { do: '$theme' })}<div class="wc" aria-hidden="true"><span>${icon('remove')}</span><span>${icon('chrome-maximize')}</span><span>${icon('close')}</span></div></div>
  <div class="work">${sideNav(ws, f, side && (mover ? byMover('side') : side))}<main class="main">${value(scene.notabs) ? '' : tabRow(ws, docKey(scene, s))}${main}</main>${mover && moving.show ? `<div class="movebox row top g0" style="align-items:stretch">${byMover('moved')}</div>` : ''}</div>
  <footer class="status">${bottom}</footer>${overOf(scene, s) ? '' : value(scene.over) || ''}${mover ? `<div class="movebox bellbox">${byMover('over')}</div>` : ''}${messagesHtml()}${askHtml()}${planHtml()}<div class="toasts"></div>`
}

/** The list under the bell and the boxes of the status bar, over any screen of any product. shell/status draws them, with a state of its own. */
function messagesHtml() { const at = SCENES.get('shell/status'); if (!messages || !at || current === 'shell/status') return ''; const was = drawing; try { return `<div class="bellbox">${drawAs('shell/status', messages, () => read(at.over, messages) || '')}</div>` } finally { drawing = was } }
function askHtml() {
  if (!asking) return ''
  const names = asking.unsaved.map(k => openDocs(asking.ws).find(e => e.key === k)).filter(Boolean).map(e => tabParts(e).p[1]), n = asking.unsaved.reduce((all, k) => all + (UNSAVED.get(k) || 0), 0)
  return dialog({ title: `Close ${names.join(' and ')}?`, w: 440, close: '$shutno', body: `<p>${plural(n, 'change')} there ${n === 1 ? 'is' : 'are'} not saved.${asking.ws === 'ops' ? ` The server never saw ${n === 1 ? 'it' : 'them'}.` : ''}</p>`, foot: btn('Close without saving', { do: '$shutsure', cls: 'danger' }) + '<span class="grow"></span>' + btn('Cancel', { do: '$shutno' }) + btn(`Look at ${n === 1 ? 'it' : 'them'}`, { do: '$shutlook', cls: 'pri', main: 1 }) })
}

/* ---- drawing ---- */
/** The screen whose html stands in the window now. */
let drawnFor = null, keepFor = ''
const SCROLLS = new Map(), SIDES = {}
const placeKey = () => { const s = drawnFor; return s ? `${s.id}|${docKey(SCENES.get(s.id), s.s)}` : '' }
/** Before another screen comes: notes where this one was scrolled to. */
function leave() { if (moving && !moving.show && !moving.$keep) moving = null; if (!drawnFor || !app) return
  // A menu or a small box is closed when its screen is left, so it does not stand open when the person comes back.
  if (!visiting && drawnFor.s?.pop && /^(shell|graph|code|rows)\//.test(drawnFor.id)) delete drawnFor.s.pop
  for (const k of [...AIMED.keys()]) if (k.startsWith(placeKey() + '|')) AIMED.delete(k); const at = {}; app.querySelectorAll('[data-keep]').forEach(e => { at[e.dataset.keep] = [e.scrollLeft, e.scrollTop] }); SCROLLS.set(placeKey(), at); const side = app.querySelector('.side [data-keep="side"]'); if (side) SIDES[wsOf(SCENES.get(drawnFor.id), drawnFor.s)] = side.scrollTop }
/** Finds the same control again after a redraw, so the keyboard keeps its place. */
const signOf = e => e.tagName + JSON.stringify(e.dataset) + (e.getAttribute('aria-label') || (e.matches('input,select,textarea') ? '' : e.matches('.tr') ? e.querySelector('.lb')?.textContent : e.textContent.slice(0, 60)))
function focusNow() {
  const at = document.activeElement; if (!at || at === document.body || !app.contains(at)) return null
  if (at.isContentEditable) return at.dataset.ce ? { ce: at.dataset.ce, caret: beforeCaret(at).length } : null
  const row = at.matches(ROWS) && isRow(at) ? { list: [...app.querySelectorAll('.gr, .rowl')].filter(e => e.matches('.gr') || e.previousElementSibling?.matches('.rowl') !== true).findIndex(e => e === listAt(at) || e.parentElement === listAt(at)), k: rowsIn(listAt(at)).indexOf(at), sel: at.matches('.sel') } : null
  const sign = signOf(at), into = at.dataset.into, all = [...app.querySelectorAll(at.tagName)].filter(e => signOf(e) === sign); return { tag: at.tagName, sign, row, n: all.indexOf(at), into, value: at.value, caret: /^(INPUT|TEXTAREA)$/.test(at.tagName) && at.type !== 'checkbox' ? [at.selectionStart, at.selectionEnd] : null }
}
/** The same row of the same list, also when its words or what a press on it does have changed. */
const rowAgain = r => { const e = r && [...app.querySelectorAll('.gr, .rowl')].filter(e => e.matches('.gr') || e.previousElementSibling?.matches('.rowl') !== true)[r.list]; if (!e) return null; const rows = rowsIn(e.matches('.gr') ? e : e.parentElement); return r.sel && rows.find(x => x.matches('.sel')) || rows[r.k] }
function focusAgain(f) {
  if (!f || (document.activeElement && document.activeElement !== document.body)) return
  if (f.ce) return focusCode(f.ce, f.caret)
  const next = f.into ? app.querySelector(`[data-into="${CSS.escape(f.into)}"]`) : [...app.querySelectorAll(f.tag)].filter(e => signOf(e) === f.sign && (!f.row?.sel || e.matches('.sel')))[f.n] || rowAgain(f.row); if (!next) return
  next.focus({ preventScroll: true }); if (f.caret && next.setSelectionRange) try { next.setSelectionRange(...f.caret) } catch { /* A number box has no caret to set. */ }
}
/** Draws a screen as if it were the current one. */
function drawAs(id, s, fn) { const was = current, had = HOLD.get(id); current = id; HOLD.set(id, s); drawing = { id, state: s }; try { return fn() } finally { current = was; if (had && had !== s) HOLD.set(id, had) } }
function drawBase(scene, over) {
  const fixed = read(scene.behind, holdOf(scene.id))
  if (fixed && base?.target !== fixed) { const [id, values] = parse(fixed); base = { id, s: { ...SCENES.get(id).start, ...values }, target: fixed, hash: '#' + fixed }; asPerson(id, base.s); enterDoc(SCENES.get(id), base.s) }
  if (!base || !SCENES.has(base.id)) { const [id, values] = parse(typeof over === 'string' ? over : 'graph/canvas'), was = holdOf(id); for (const k of Object.keys(was)) delete was[k]; base = { id, s: Object.assign(was, SCENES.get(id).start, values), hash: '#' + id }; asPerson(id, base.s); enterDoc(SCENES.get(id), base.s) }
  if (drawnFor?.id === base.id && drawnFor.s === base.s && app.querySelector(':scope>.work')) { app.querySelector(':scope>.inovr')?.remove(); return }
  app.innerHTML = drawAs(base.id, base.s, () => shell(SCENES.get(base.id), base.s)); drawnFor = { id: base.id, s: base.s, opt: JSON.stringify(WORK.options) }; settleAll()
}
/** True while the html is replaced: the browser then tells that the focused box was left, which nobody did. */
let redrawing = false
/** Jobs and events that were given another name here show it wherever a screen writes the old one. SAVED 'names': {'Nightly orders': {to, test}}. */
const asWritten = name => name[0] + '\u2060' + name.slice(1)
/** Files that were renamed: [name without its ending as it was, as it is now]. What runs on a server keeps the name it was released with. */
const newStems = () => WORK.ops.length && SCENES.get(current) && wsOf(SCENES.get(current), holdOf(current)) === 'rune' ? REPO_FILES.filter(f => f.was).map(f => [f.was, f.path].map(p => p.split('/').pop().replace(/\.\w+$/, ''))).filter(([a, b]) => a !== b && /-/.test(a)) : []
function callByNewNames(root) {
  // The pages of a pause are written about execution 58, and the run after it about 59.
  if (pausedRun !== '58' && /^code\/(debug-(session|rows|function)|run-again)$/.test(current)) { const re = /((?:[Ee]xecution|in|since|from|is|with|of|kept from) )5([89])\b(?!,\d)/g, walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); while (walk.nextNode()) { const t = walk.currentNode, now = t.nodeValue.replace(re, (_, a, d) => a + (d === '8' ? pausedRun : Number(pausedRun) + 1)); if (now !== t.nodeValue && !t.parentElement.closest('textarea,.guide,.toasts')) t.nodeValue = now } }
  const stems = newStems()
  if (stems.length) { const re = new RegExp(`(?<![\\w/.-])(${stems.map(x => x[0]).join('|')})(?![\\w-]|\\.\\w)`, 'g'), to = Object.fromEntries(stems), walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); while (walk.nextNode()) { const t = walk.currentNode, now = t.nodeValue.replace(re, x => to[x]); if (now !== t.nodeValue && !t.parentElement.closest('textarea,.guide,pre,[contenteditable]')) t.nodeValue = now } }
  const names = Object.entries(SAVED.get('names') || {}).filter(([, n]) => !!n.test === (typeof frameOf === 'function' && ['test', 'dev'].includes(frameOf().env))); if (!names.length) return
  // A new name that holds the old one, and one that was put in before, stay as they are.
  const to = Object.fromEntries([...names.map(([, n]) => [n.to, n.to]), ...names.map(([was, n]) => [was, n.to])]), re = new RegExp(Object.keys(to).sort((a, b) => b.length - a.length).map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g'), swap = text => text.replace(re, x => to[x]), walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walk.nextNode()) { const t = walk.currentNode, now = swap(t.nodeValue); if (now !== t.nodeValue && !t.parentElement.closest('textarea,.guide')) t.nodeValue = now }
}
function render() { settleMove(); redrawing = true; try { drawAll() } finally { redrawing = false } }
function drawAll() {
  const keep = {}, focus = focusNow(); app.querySelectorAll('[data-keep]').forEach(e => { keep[e.dataset.keep] = [e.scrollLeft, e.scrollTop] })
  const scene = SCENES.get(current), s = scene && holdOf(current), over = scene && overOf(scene, s)
  document.documentElement.dataset.theme = theme
  document.title = scene ? `${scene.title} · Varia mock` : 'Varia mock'
  if (scene) { enterFields(scene, s); scene.sync?.(s); noteActs(scene, s); noteWork(scene, s) }
  if (scene && !over) base = null
  try {
    if (scene && shutDown) { app.innerHTML = closedHtml(); drawnFor = null } else if (over) {
      drawBase(scene, over); overlaid = current; drawing = { id: current, state: s }
      const layer = document.createElement('div'); layer.className = 'inovr'; layer.innerHTML = `<div class="clear" data-shutover></div>${scene.render(s)}${read(scene.over, s) || ''}`
      for (const e of app.children) if (!e.matches('.toasts')) e.inert = true
      app.insertBefore(layer, app.querySelector(':scope>.toasts'))
    } else {
      overlaid = ''; DRAWN.clear()
      if (scene) { if (!read(scene.notab, s)) enterDoc(scene, s); drawing = { id: current, state: s } }
      app.innerHTML = scene ? shell(scene, s) : guidePage(current); drawnFor = scene ? { id: current, s, opt: JSON.stringify(WORK.options) } : null
    }
  } catch (error) { console.error(current, error); drawnFor = null; app.innerHTML = `<div class="guide"><h1>This screen failed to draw</h1>${scene ? `<p>${btn('Close this tab', { do: `$shut:${wsOf(scene, s)}>${docKey(scene, s)}` })}</p>` : ''}<pre>${esc(error.stack)}</pre></div>` }
  if (floating && !floating.isConnected) floating = null
  drawGuide()
  const here = over ? 'over ' + current : placeKey(), old = keepFor === here ? keep : SCROLLS.get(here)
  if (old) app.querySelectorAll('[data-keep]').forEach(e => { const at = old[e.dataset.keep]; if (at) { e.scrollLeft = at[0]; e.scrollTop = at[1] } })
  if (scene && !over && keepFor !== here) { const side = app.querySelector('.side [data-keep="side"]'), at = SIDES[wsOf(scene, s)]; if (side && at !== undefined) side.scrollTop = at; side?.querySelector('.tr.sel')?.scrollIntoView({ block: 'nearest' }); if (!old) app.querySelectorAll('.gw').forEach(e => { const row = e.querySelector('.gr tr.sel'); if (row && row.offsetTop + row.offsetHeight > e.clientHeight) e.scrollTop = row.offsetTop - e.clientHeight / 2 }); if (!old) app.querySelector('.gt .gr0.sel')?.scrollIntoView({ block: 'nearest' }) }
  keepFor = here
  callByNewNames(app); if (s?.pop && !over) app.querySelectorAll('.btn[data-set]').forEach(b => { if (b.dataset.set === 'pop=' + s.pop && !b.closest('.pop')) b.setAttribute('aria-expanded', 'true') })
  if (scene) settleAll()
  focusAgain(focus); focusBox(focus); if (sideTo) sideFocus(); drawToasts(); markWalk()
}
/** The box on top: a dialog, or what a button of the screen opened. Menus and lists that float are not one. */
const topBox = () => [...app.querySelectorAll('.dlg,.pop')].filter(e => e !== floating && !floating?.contains(e) && e.offsetWidth && !e.closest('[inert],.cvi') && !e.querySelector(':scope>.menu,:scope>.sug')).at(-1)
let opened = null
/** A box that opens takes the keyboard: its first field, else its main button. When it closes, what opened it has the keyboard again. */
function focusBox(from) {
  const box = topBox(), name = box && `${current}|${box.className}|${box.querySelector('.dlg-h .grow,.pop-h .grow')?.textContent ?? ''}|${messages ? 'bell' : ''}`
  if (!box) { if (opened) { const back = opened.from; opened = null; if (current === back.at && (!document.activeElement || document.activeElement === document.body)) focusAgain(back.focus) } return }
  if (opened?.name === name) return
  opened = { name, from: opened?.from || { at: current, focus: from } }
  if (visiting || walk || box.contains(document.activeElement)) return
  const field = [...box.querySelectorAll('.dlg-b input:not([type=checkbox]),.dlg-b textarea,.dlg-b select,.pop-b input:not([type=checkbox]),.pop-b textarea,.pop-b select,:scope>input,.search input,[data-into],[data-fx],[data-ce]')].find(e => !e.disabled && e.offsetWidth)
  // What a field suggests is chosen, so that the first letter typed takes its place.
  if (field?.matches?.('input') && !field.closest('[data-by]')) setTimeout(() => document.activeElement === field && field.select())
  const at = field || [...box.querySelectorAll('[data-main]:not(:disabled),.btn.pri:not(:disabled),.btn.danger:not(:disabled)')].at(-1) || box.querySelector('.pop-b button:not(:disabled),.dlg-b button:not(:disabled),.dlg-f button:not(:disabled)'); at?.focus({ preventScroll: true })
}
/** The screen the yellow bar speaks about. */
const guideId = () => guideAs?.at === current ? guideAs.id : current
function drawGuide() {
  const scene = SCENES.get(guideId()); document.getElementById('bar').outerHTML = guideBar()
  app.classList.toggle('dr', !!(drawer && scene)); app.querySelector(':scope>.gd')?.remove()
  if (drawer && scene) { app.insertAdjacentHTML('beforeend', guideDrawer(scene)); app.querySelector(':scope>.gd').style.top = document.getElementById('bar').offsetHeight + 'px' }
}
/** What a step of a walk asks to press. A choice of a filter that is drawn as one button is behind that button. */
const hitAt = hit => app.querySelector(`[data-hit="${CSS.escape(hit)}"]`) || app.querySelector(`[data-holds~="${CSS.escape(hit)}"]`)
/** Outlines what the step of a walk asks to press, and brings it into sight. */
function markWalk() {
  const hit = walk?.flow.steps[walk.at].hit, at = hit && hitAt(hit); if (!at) return
  if (at.closest('.side.fold')) { SIDEBAR.over = '*'; return render() }
  at.scrollIntoView({ block: 'nearest', inline: 'nearest' }); for (const e of [document.scrollingElement, app]) { e.scrollTop = 0; e.scrollLeft = 0 }
  at.style.outline = '3px solid #d9a400'; at.style.outlineOffset = '2px'
  // The button of a row stands there only on hover. In a walk it stays.
  const row = at.closest('.ra'); if (row) { row.style.opacity = '1'; row.style.pointerEvents = 'auto' }
}
/** Draws a little later: a change event comes while the mouse is still down, and its click needs the button it is on. */
let pressing = false, waiting = false
const laterRender = () => { if (pressing) waiting = true; else setTimeout(render) }
document.addEventListener('pointerdown', () => { pressing = true }, true)
document.addEventListener('pointerup', () => { pressing = false; if (waiting) { waiting = false; setTimeout(render) } }, true)

/* ---- canvases: first zoom, the chosen step in sight, the zoom control off the steps, a map when it does not fit ---- */
const AIMED = new Map()
const drawCv = (cv, o, zoom) => { const at = [cv.scrollLeft, cv.scrollTop]; cv.innerHTML = (o.fn ? fgraphInner : canvasInner)(cv.dataset.cv, zoom); app.querySelectorAll(`[data-hud="${CSS.escape(cv.dataset.cv)}"] .pct`).forEach(e => { e.textContent = Math.round(zoom * 100) + '%' }); [cv.scrollLeft, cv.scrollTop] = at }
const partOf = (cv, id) => { const e = !id ? null : cv.querySelector(`[data-drag="${CSS.escape(id)}"]`), at = e?.classList.contains('bh') ? e.parentElement : e; return at ? { x: at.offsetLeft, y: at.offsetTop, w: at.offsetWidth, h: at.offsetHeight } : null }
function settleAll() { joinChips(); settleRows(); fitBars(); fitTabs(); foldCrumbs(); app.querySelectorAll(':scope>.work .cv[data-cv]').forEach(settleCanvas); placeNear() }
/* ---- filters: round choices of one row that set the same key are one control ---- */
/** The rows of the lists that joinChips() made, by number. */
const JOINED = []
/** Choices drawn as chips become what filter() of the kit draws: side by side up to four, else one button with a list. Those without results go. */
function joinChips() {
  JOINED.length = 0; const keyOf = e => e.dataset.set ? 'set ' + e.dataset.set.split('=')[0] : e.dataset.do ? 'do ' + e.dataset.do.split(':')[0] : 'go ' + (e.dataset.go || '').split('?')[0]
  const plain = e => e.textContent.replace(/[\ue000-\uf8ff]/g, '').trim(), partOfChip = e => { const [, label, n] = plain(e).match(/^(.*?)(?:\s+\(?(\d[\d,]*)\)?)?$/) || [, plain(e), '']; return label ? [label, n] : [plain(e), ''] }, zero = n => n !== undefined && n !== '' && Number(String(n).replace(/,/g, '')) === 0
  for (const first of app.querySelectorAll('button.chip.pick')) {
    if (!first.isConnected || first.previousElementSibling?.matches('button.chip.pick') && keyOf(first.previousElementSibling) === keyOf(first)) continue
    const run = []; for (let e = first; e?.matches('button.chip.pick') && keyOf(e) === keyOf(first); e = e.nextElementSibling) run.push(e); if (run.length < 2) continue
    const all = run.map(e => { const [label, n] = partOfChip(e); return { e, label, n, on: e.classList.contains('on') } }), rows = all.filter((r, k) => r.on || !k || !zero(r.n)), box = document.createElement('span'); first.before(box)
    if (rows.length < 5) {
      box.className = 'seg flt'; box.setAttribute('role', 'group')
      for (const { e, label, n, on } of rows) { const ic = e.querySelector('.i'); e.className = ''; e.setAttribute('aria-pressed', on); e.innerHTML = `${ic ? ic.outerHTML : ''}${esc(label)}${n ? `<span class="cnt">${esc(n)}</span>` : ''}`; box.append(e) }
    } else {
      const on = rows.filter(r => r.on), said = on.length === 1 ? on[0] : { label: on.length ? `${on.length} chosen` : 'Nothing' }, hit = run.find(e => e.dataset.hit && !e.dataset.hit.includes('_'))?.dataset.hit, k = JOINED.push(rows.map(r => ({ label: r.label, n: r.n, on: r.on, x: Object.fromEntries(['set', 'do', 'go', 'toast', 'hit'].filter(a => r.e.dataset[a] !== undefined).map(a => [a, r.e.dataset[a]])) }))) - 1
      box.outerHTML = `<button type="button" class="btn flt ${on.some(r => r !== rows[0]) ? 'set1' : ''}" data-menu="$joined:${k}" aria-haspopup="menu" aria-label="Show: ${esc(said.label)}${said.n ? ' ' + esc(said.n) : ''}" title="Choose what the list shows"${hit ? ` data-hit="${esc(hit)}"` : ''} data-holds="${esc(run.map(e => e.dataset.hit).filter(Boolean).join(' '))}">${icon('filter')}${esc(said.label)}${said.n ? `<span class="cnt">${esc(said.n)}</span>` : ''}${icon('chevron-down', 's')}</button>`
    }
    for (const r of all) if (r.e.matches('.chip')) r.e.remove()
  }
}
const filterMenu = rows => menu((rows || []).map(r => [r.x?.icon || null, r.label, { ...r.x, icon: undefined, on: r.on, r: r.n === undefined || r.n === '' ? undefined : String(r.n) }]))
MENUS.$filter = (s, key) => filterMenu(FILTERS.get(key))
MENUS.$joined = (s, k) => filterMenu(JOINED[k])

/* ---- rows of a list: the keyboard, and what can be done with one ---- */
const ROWS = '.gr tbody tr, .rowl', isRow = r => !r.matches('.grp') && (r.dataset.set !== undefined || r.dataset.go !== undefined || r.dataset.do !== undefined || !!r.querySelector('[data-rowmenu]'))
const listAt = row => row.closest('.gr') || row.parentElement, rowsIn = list => [...list.querySelectorAll(ROWS)].filter(r => listAt(r) === list && isRow(r)), rowAt = e => { const r = e?.closest?.(ROWS); return r && isRow(r) ? r : null }
/** One row of every list can be reached with Tab: the chosen one, or the first. */
const holdRow = row => { for (const r of rowsIn(listAt(row))) { r.tabIndex = r === row ? 0 : -1; for (const b of r.querySelectorAll('.ra button')) b.tabIndex = r === row ? 0 : -1 } }
function settleRows() {
  const lists = new Set(); for (const r of app.querySelectorAll(ROWS)) if (isRow(r)) lists.add(listAt(r))
  for (const list of lists) { const rows = rowsIn(list), on = rows.find(r => r.matches('.sel')); if (list.matches('.gr')) list.setAttribute('role', 'grid'); if (on) for (const r of rows) r.setAttribute('aria-selected', r === on || r.matches('.sel')); holdRow(on || rows[0]) }
}
/** The menu of a row: its own acts, or else what the panel beside the list can do with it. The row is chosen first, so both are about the same thing. */
function rowMenu(row) {
  const own = row.querySelector('[data-rowmenu]'); if (own) return { html: own.innerHTML, row }
  const k = [...app.querySelectorAll('.main ' + ROWS.split(', ')[0] + ', .main .rowl')].indexOf(row), chosen = app.querySelector('.main .sel') && row.dataset.set !== undefined
  if (chosen && !row.matches('.sel')) { change(row.dataset.set); render(); row = [...app.querySelectorAll('.main .gr tbody tr, .main .rowl')][k] || row }
  const words = e => wordsOf(e).replace(/\s*Ctrl\+Enter$/, ''), rows = [], from = row.matches('.sel') ? [...app.querySelectorAll('.main .panel :is(.panel-h,.panel-b,.panel-f) .btn')].filter(b => !b.closest('.gr,.set,.seg,.note,.ckw,.dt,.rowl') && !b.matches('[aria-pressed],.flt') && b.offsetWidth) : []
  if (row.dataset.go) rows.push(`<button type="button" role="menuitem" class="mi" data-go="${esc(row.dataset.go)}">${icon('go-to-file')}<span>Open</span></button>`)
  for (const b of [...row.querySelectorAll('.btn:not(.flt),.ib')].filter(b => !b.closest('td.edit')).concat(from).slice(0, 9)) { const mi = document.createElement('button'), ic = b.querySelector('.i:not(.s)'); mi.type = 'button'; mi.className = 'mi' + (b.disabled ? ' off' : ''); mi.setAttribute('role', 'menuitem'); Object.assign(mi.dataset, b.dataset); delete mi.dataset.main; if (b.disabled) { mi.setAttribute('aria-disabled', 'true'); mi.dataset.why = b.title || '' } mi.innerHTML = `${ic ? ic.outerHTML : '<span class="i"></span>'}<span>${esc(words(b))}</span>${b.disabled && b.title ? `<span class="r">${esc(b.title)}</span>` : ''}`; rows.push(mi.outerHTML) }
  return rows.length ? { html: `<div class="menu" role="menu">${rows.join('')}</div>`, row } : null
}
/** Shows the menu of a row at the pointer, or under the row when it was asked for with a key. */
function openRowMenu(row, x, y) {
  const got = rowMenu(row); if (!got) return false
  const r = got.row.getBoundingClientRect(), left = x || r.left + 24, top = y || r.bottom; float({ getBoundingClientRect: () => ({ left, right: left, top: y ? top : r.top, bottom: top }) }, got.html); floatFrom = null
  if (!x) floating.querySelector('.mi:not(.off)')?.focus(); rowFrom = x ? null : got.row; return true
}
/** The row whose menu was opened with a key. Esc gives it the keyboard back. */
let rowFrom = null
/** Arrow keys, Home and End go along the rows of a list. Where one row is always chosen the choice goes along. Enter and Space press the row. */
function rowKeys(event, combo) {
  const row = event.target.matches?.(ROWS) && rowAt(event.target); if (!row) return false
  const list = listAt(row), rows = rowsIn(list), k = rows.indexOf(row), to = { ArrowDown: k + 1, ArrowUp: k - 1, Home: 0, End: rows.length - 1 }[combo]
  if (combo === 'Shift+F10' || combo === 'ContextMenu') { if (row.dataset.ctx) { const r = row.getBoundingClientRect(); rowFrom = row; row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 24, clientY: r.bottom })); (floating || document.querySelector('.menu'))?.querySelector('.mi:not(.off)')?.focus() } else if (!openRowMenu(row)) return false }
  else if (combo === 'Enter' || combo === 'Space' || combo === ' ') row.click()
  else if (to !== undefined) {
    const next = rows[to]; if (!next) { event.preventDefault(); return true }
    const all = [...app.querySelectorAll('.gr, .main')], n = all.indexOf(list), follows = next.dataset.set !== undefined && rows.some(r => r.matches('.sel')) && !next.matches('.sel'); holdRow(next); next.focus(); if (follows) { next.click(); const now = [...app.querySelectorAll('.gr, .main')][n]; (now && rowsIn(now)[to])?.focus() }
  } else {
    const mi = [...row.querySelector('[data-rowmenu]')?.content.querySelectorAll('.menu>.mi:not(.off)') || []].find(m => m.querySelector('.kbd')?.textContent === combo); if (!mi) return false
    const at = document.importNode(mi, true); at.hidden = true; app.append(at); at.click(); at.remove()
  }
  event.preventDefault(); return true
}
document.addEventListener('focusin', event => { const row = rowAt(event.target); if (row && !redrawing && app.contains(row)) holdRow(row) })
/** A graph's tool bar that is too narrow for its run and its place gives up words in this order: "Values for", the zoom steps, the words of the buttons, and in half a window the tools that the Graph menu has too. The chip of the run and the last part of the path stay whole. */
function fitBars() {
  for (const bar of app.querySelectorAll('.bar.gb')) {
    bar.classList.remove('sq1', 'sq2', 'sq3', 'sq4', 'sq5'); if (!bar.offsetParent) continue
    for (let k = 1; k < 6; k++) { bar.classList.add('fit'); const wide = bar.scrollWidth > bar.clientWidth; bar.classList.remove('fit'); if (!wide) break; bar.classList.add('sq' + k) }
  }
}
/** The tabs of a lower pane that do not fit move behind one button, from the right. The open tab and the arrow that closes the pane stay. */
const TABS_OVER = []
function fitTabs() {
  TABS_OVER.length = 0
  for (const at of app.querySelectorAll('.dt.low')) {
    const wide = () => at.scrollWidth > at.clientWidth + 1; if (!at.offsetParent || !wide()) continue
    at.classList.add('few'); const gone = [], more = document.createElement('button'); more.type = 'button'; more.textContent = '...'; more.title = 'More tabs'; more.setAttribute('aria-label', 'More tabs'); more.dataset.menu = '$tabs:' + TABS_OVER.length
    for (const tab of [...at.querySelectorAll('[role=tab][aria-selected=false]')].reverse()) { if (!wide()) break; if (!gone.length) at.insertBefore(more, at.querySelector('.end')); tab.hidden = true; gone.unshift([tab.firstChild.data, tab.querySelector('.n')?.textContent || '', tab.dataset.set]) }
    TABS_OVER.push(gone)
  }
}
/** A path without room gives up its left words first, whole, behind one button. The last one is never cut before the others are gone. */
const CRUMBS = []
function foldCrumbs() {
  CRUMBS.length = 0
  for (const at of app.querySelectorAll('.crumbs')) {
    const words = [...at.children].filter(e => e.matches('.link,span:not(.i),b')), cut = () => [...at.children].filter(e => e.getBoundingClientRect().width).at(-1)?.getBoundingClientRect().right > at.getBoundingClientRect().right + 0.2; if (words.length < 2 || !at.offsetParent) continue
    at.classList.add('whole'); if (!cut()) { at.classList.remove('whole'); continue }
    const gone = [], dots = document.createElement('button'); dots.type = 'button'; dots.className = 'dots'; dots.textContent = '...'; dots.dataset.do = '$crumbs:' + CRUMBS.length; dots.setAttribute('aria-label', 'The path before this'); at.prepend(dots)
    for (const e of words.slice(0, words.at(-1).matches('b') ? -1 : undefined)) { if (!cut()) break; e.hidden = true; if (e.nextElementSibling?.matches('.i')) e.nextElementSibling.style.display = 'none'; gone.push(e) }
    at.classList.remove('whole')
    dots.title = gone.map(e => e.textContent).join(' / '); CRUMBS.push(gone.map(e => ['', e.textContent, { go: e.dataset.go, set: e.dataset.set, off: e.dataset.go || e.dataset.set ? undefined : true }]))
  }
}
/** After a sign of the strip was pressed: its row in the side bar has the keyboard, or the row that is chosen. */
let sideTo = ''
function sideFocus() {
  const name = sideTo; sideTo = ''; if (!name) return; if (!SIDEBAR.over) return app.querySelector(`.rail [data-do="$rail:${CSS.escape(name)}"]`)?.focus()
  const rows = [...app.querySelectorAll('.side.over .tr')], at = rows.find(e => e.querySelector('.lb')?.textContent === name) || rows.find(e => e.matches('.sel')) || rows[0]; at?.scrollIntoView({ block: 'nearest' }); at?.focus({ preventScroll: true })
}
/** The one thing on the page that opened the box of s.pop: its data-set names the box, and what else it sets is so now. */
function openerOf(p) {
  const s = holdOf(current), want = s.pop && 'pop=' + s.pop; if (!want) return null
  const all = [...app.querySelectorAll('[data-set]')].filter(e => { const parts = e.dataset.set.split(';'); return parts.includes(want) && e.offsetWidth && !e.closest('.pop') && parts.every(x => { const k = x.indexOf('='); return x.slice(k + 1) === (s[x.slice(0, k)] || '') }) })
  return all.length === 1 ? all[0] : null
}
/** Boxes of nearPop() stand beside what they are about, in the window. On the pages of a server every box stands below what opened it, if that is on the page. */
function placeNear() {
  if (['runs', 'jobs', 'servers', 'hosts', 'insight'].includes(SCENES.get(current)?.area)) for (const p of app.querySelectorAll('.pop:not([data-beside])')) { const at = openerOf(p); if (at) { at.dataset.opened = '1'; p.dataset.beside = '[data-opened]'; p.dataset.side = 'below'; p.style.right = p.style.bottom = 'auto' } }
  const box = app.getBoundingClientRect()
  for (const p of app.querySelectorAll('.pop[data-beside]')) {
    const at = [...app.querySelectorAll(p.dataset.beside)].find(e => e.offsetWidth && !p.contains(e)); if (!at) { missing.add(`nothing for a box beside ${p.dataset.beside}`); continue }
    const r = at.getBoundingClientRect(), w = p.offsetWidth, h = p.offsetHeight, side = p.dataset.side, host = p.offsetParent?.getBoundingClientRect() || box
    let x = side === 'left' ? r.left - w - 8 : side === 'right' ? r.right + 8 : r.left, y = side === 'above' ? r.top - h - 6 : side === 'below' ? r.bottom + 6 : r.top - 6
    if (side === 'below' && y + h > box.bottom - 30 && r.top - h - 6 > box.top) y = r.top - h - 6
    p.style.left = Math.max(box.left + 6, Math.min(x, box.right - w - 8)) - host.left + 'px'; p.style.top = Math.max(box.top + 6, Math.min(y, box.bottom - h - 30)) - host.top + 'px'
  }
}
function settleCanvas(cv) {
  const key = cv.dataset.cv, o = CANVAS.get(key), box = cv.parentElement; if (!o || !cv.clientWidth || !cv.clientHeight || !cv.querySelector('.cvi')) return
  const hud = box.querySelector(':scope>[data-zoomer]'), size = () => { const c = cv.querySelector('.cvi'); return [Number(c.dataset.w), Number(c.dataset.h)] }
  const own = drawing?.state['$z_' + key]; let zoom = zoomOf(o), [w, h] = size()
  const part = o.fit && o.fit !== '*' ? partOf(cv, o.fit) : null, W = cv.clientWidth, H = cv.clientHeight
  if (!own) {
    const most = Math.min(1, Number(o.zoom) || 1), all = Math.min(most, W / w, H / h), want = Math.floor((part ? Math.max(0.6, Math.min(most, W / (part.w + 40), H / (part.h + 40))) : all >= 0.8 ? all : Math.max(Math.min(0.68, most), Math.min(0.8, most, W / w))) * 100 + 1e-6) / 100
    if (want !== zoom) { o.auto = zoom = want; drawCv(cv, o, zoom); [w, h] = size() }
  }
  const over = w * zoom > cv.clientWidth + 1 || h * zoom > cv.clientHeight + 1
  // The control floats at the bottom right. Where something is out of sight, or a step is there, it stands under the canvas, at the same end.
  if (hud) {
    const under = () => { const c = box.getBoundingClientRect(), a = hud.getBoundingClientRect(); return [...box.querySelectorAll('.nd,.bh,.fn,.wl,:scope>.pop,:scope>.r-map,:scope>.hud:not([data-zoomer])')].map(e => e.getBoundingClientRect()).some(t => t.width && t.right > c.right - 18 - a.width && t.bottom > c.bottom - 18 - a.height && t.left < c.right && t.top < c.bottom) }
    box.classList.remove('strip'); hud.style.cssText = ''; const strip = H > 150 && (over || under()); box.classList.toggle('strip', strip)
    if (!strip && H <= 150) { const c = box.getBoundingClientRect(), a = hud.getBoundingClientRect(), things = [...box.querySelectorAll('.nd,.bh,.fn,.wl,:scope>.pop,:scope>.r-map,:scope>.hud:not([data-zoomer])')].map(e => e.getBoundingClientRect()).filter(r => r.width); for (const [v, s] of [['bottom', 'right'], ['bottom', 'left'], ['top', 'right'], ['top', 'left']]) { const x = s === 'right' ? c.right - 14 - a.width : c.left + 14, y = v === 'bottom' ? c.bottom - 14 - a.height : c.top + 14; if (!things.some(t => t.left < x + a.width + 4 && t.right > x - 4 && t.top < y + a.height + 4 && t.bottom > y - 4)) { hud.style.cssText = `inset:auto;${v}:14px;${s}:14px`; break } } }
  }
  const want = o.aim || (Array.isArray(o.sel) ? o.sel[0] : o.sel), at = partOf(cv, want), seen = `${keepFor}|${key}`
  if (at && AIMED.get(seen) !== want + '|' + zoom) {
    const x = at.x * zoom, y = at.y * zoom, aw = at.w * zoom, ah = at.h * zoom
    if (x < cv.scrollLeft + 4 || x + aw > cv.scrollLeft + cv.clientWidth - 4) cv.scrollLeft = aw > cv.clientWidth - 20 ? x - 16 : x + aw / 2 - cv.clientWidth / 2
    if (y < cv.scrollTop + 4 || y + ah > cv.scrollTop + cv.clientHeight - 4) cv.scrollTop = ah > cv.clientHeight - 20 ? y - 16 : y + ah / 2 - cv.clientHeight / 2
  }
  AIMED.set(seen, want + '|' + zoom); drawMap(cv, o, zoom, w, h, over)
}
/** The map of a canvas that does not fit: always at the bottom right. It is folded to a button when it would lie on a step or the canvas is low. What the person chose stays. */
const MAPS = new Map()
function drawMap(cv, o, zoom, w, h, over) {
  const box = cv.parentElement, seen = `${keepFor}|${cv.dataset.cv}`; box.querySelectorAll(':scope>.cvmap,:scope>.cvmap-b').forEach(e => e.remove())
  const mapWhen = WORK.options['canvas.1']
  if (!over || o.map === false || mapWhen === 'Never' || cv.clientHeight < 120 || cv.clientWidth < 300 || box.querySelector('[data-map],[data-mini]') || (mapWhen !== 'Always' && w * zoom < cv.clientWidth * 1.12 && h * zoom < cv.clientHeight * 1.12)) return
  const f = Math.min(132 / w, 84 / h), px = n => (n * f).toFixed(1), at = document.createElement('div'); at.className = 'cvmap'; at.dataset.cvmap = o.key; at.dataset.f = f / zoom; at.title = 'The whole canvas. Press or drag to go there'
  const parts = [...cv.querySelectorAll('.bx,.nd,.fn')].map(e => ({ box: e.classList.contains('bx'), sel: e.classList.contains('sel'), bad: !!e.querySelector(':scope>.st.bad'), x: e.offsetLeft, y: e.offsetTop, w: e.offsetWidth, h: e.offsetHeight }))
  at.innerHTML = `<svg width="${px(w)}" height="${px(h)}">${each(parts, r => `<rect x="${px(r.x)}" y="${px(r.y)}" width="${px(r.w)}" height="${px(r.h)}" rx="1" ${r.box ? 'fill="none" stroke="var(--control-border)"' : `fill="var(--${r.bad ? 'error' : r.sel ? 'accent' : 'text-muted'})" opacity="${r.bad || r.sel ? 1 : 0.55}"`}/>`)}<rect class="v" x="${cv.scrollLeft * f / zoom}" y="${cv.scrollTop * f / zoom}" width="${Math.min(w * f, cv.clientWidth * f / zoom)}" height="${Math.min(h * f, cv.clientHeight * f / zoom)}"/></svg>`
  const strip = box.classList.contains('strip'), low = strip ? 41 : 14, side = 14 + cv.offsetWidth - cv.clientWidth, foot = low + (strip ? cv.offsetHeight - cv.clientHeight : 0); at.style.cssText = `inset:auto;right:${side}px;bottom:${foot}px`; box.append(at)
  const m = at.getBoundingClientRect(), things = [...box.querySelectorAll('.nd,.bh,.fn,.wl,:scope>.pop,:scope>.hud')].map(e => e.getBoundingClientRect()).filter(r => r.width)
  if (!MAPS.has(seen)) MAPS.set(seen, cv.clientHeight >= 300 && !things.some(t => t.left < m.right + 4 && t.right > m.left - 4 && t.top < m.bottom + 4 && t.bottom > m.top - 4))
  const shown = MAPS.get(seen); if (!shown) at.remove()
  box.insertAdjacentHTML('beforeend', `<button type="button" class="cvmap-b" data-do="$map:${esc(cv.dataset.cv)}" aria-label="${shown ? 'Fold the map' : 'Map of the canvas'}" title="${shown ? 'Fold the map' : 'Map of the canvas'}" aria-expanded="${shown}" style="right:${side}px;bottom:${foot + (shown ? m.height + 2 : 0)}px">${icon(shown ? 'chevron-down' : 'map', 's')}</button>`)
}
document.addEventListener('scroll', event => { const cv = event.target, map = cv.dataset?.cv && cv.parentElement.querySelector(':scope>.cvmap'), v = map?.querySelector('.v'); if (v) { v.setAttribute('x', cv.scrollLeft * map.dataset.f); v.setAttribute('y', cv.scrollTop * map.dataset.f) } }, true)
let drag = null, mapDrag = null, grip = null
const panMap = event => { const cv = mapDrag.parentElement.querySelector('.cv'), r = mapDrag.firstElementChild.getBoundingClientRect(); cv.scrollLeft = (event.clientX - r.left) / mapDrag.dataset.f - cv.clientWidth / 2; cv.scrollTop = (event.clientY - r.top) / mapDrag.dataset.f - cv.clientHeight / 2 }
document.addEventListener('pointerdown', event => {
  const map = event.target.closest?.('.cvmap'), edge = event.target.closest?.('[data-grip]')
  if (map) { mapDrag = map; panMap(event); event.preventDefault(); return }
  if (edge && event.button === 0) { grip = { key: edge.dataset.grip, dock: edge.parentElement, y: event.clientY, h: edge.parentElement.offsetHeight }; event.preventDefault(); return }
  const at = event.target.closest('[data-drag]'), cv = event.target.closest('[data-cv]')
  if (cv && event.button === 0) drag = { id: at?.dataset.drag, key: cv.dataset.cv, cv, x: event.clientX, y: event.clientY, sx: cv.scrollLeft, sy: cv.scrollTop, moved: false }
})
document.addEventListener('pointermove', event => {
  if (mapDrag) return panMap(event)
  if (grip) { const h = Math.max(96, Math.min(app.clientHeight - 260, Math.round(grip.h + grip.y - event.clientY))); grip.dock.style.height = h + 'px'; holdOf(current)['$h_' + grip.key] = h; settleAll(); return }
  if (!drag) return
  const dx = event.clientX - drag.x, dy = event.clientY - drag.y
  if (!drag.moved && Math.hypot(dx, dy) < 5) return
  const o = CANVAS.get(drag.key), zoom = zoomOf(o)
  if (!drag.id || o.locked) { drag.cv.scrollLeft = drag.sx - dx; drag.cv.scrollTop = drag.sy - dy; drag.moved = true; return }
  if (!drag.moved) drag.start = o.moved[drag.id] || [0, 0]
  const grid8 = WORK.options['canvas.0'] === '0' ? 1 : 8; drag.moved = true; o.moved[drag.id] = [Math.round((drag.start[0] + dx / zoom) / grid8) * grid8, Math.round((drag.start[1] + dy / zoom) / grid8) * grid8]
  drawCv(drag.cv, o, zoom)
})
let swallow = false
document.addEventListener('pointerup', () => { if (drag?.moved || mapDrag || grip) { swallow = true; setTimeout(() => { swallow = false }); if (drag?.moved && drag.id && drag.cv.isConnected) settleCanvas(drag.cv) } drag = mapDrag = grip = null })
document.addEventListener('wheel', event => { const cv = (event.ctrlKey || !event.shiftKey && WORK.options['canvas.2']?.startsWith('Zooms')) && event.target.closest?.('.cv[data-cv]'); if (!cv || !SCENES.has(current)) return; event.preventDefault(); BUILT.$zoom(holdOf(current), (event.deltaY < 0 ? '+' : '-') + '@' + cv.dataset.cv); render() }, { passive: false })
addEventListener('resize', () => { if (app && SCENES.has(current)) laterRender() })

/* ---- things the kit's own buttons do ---- */
const BUILT = {
  undokeep() { undoKeep() },
  /** '+', '-', '0' or 'fit', and '@' with the id of the canvas. */
  $zoom(s, arg) {
    const [what, key] = arg.split('@'), cv = key ? app.querySelector(`[data-cv="${CSS.escape(key)}"]`) : app.querySelector('[data-cv]'), inner = cv?.querySelector('.cvi'); if (!inner) return true
    const o = CANVAS.get(cv.dataset.cv), zoom = zoomOf(o), z = what === 'fit' ? Math.min(1, Math.max(0.15, Math.min(cv.clientWidth / inner.dataset.w, cv.clientHeight / inner.dataset.h))) : what === '0' ? 1 : Math.min(2, Math.max(0.15, zoom * (what === '+' ? 1.25 : 0.8)))
    s.zoom = s.$zoom = s['$z_' + cv.dataset.cv] = String(Math.round(z * 100) / 100)
  },
  $tree(s, arg) { const open = s.$open || ['finance', 'orders', 'shared']; s.$open = !arg ? [] : open.includes(arg) ? open.filter(x => x !== arg) : [...open, arg] },
  $theme() { theme = theme === 'dark' ? 'light' : 'dark'; store.set('theme', theme); document.documentElement.dataset.theme = theme; drawGuide(); return true },
  $mode(s, arg) { closeFloat(); setMode(arg); return true },
  $cols(s, key) { s['$all_' + key] = s['$all_' + key] ? '' : '1' },
  $seek(s, hit) { const at = app.querySelector(`[data-hit="${CSS.escape(hit)}"],[data-field="${CSS.escape(hit)}"]`); if (!at) return true; at.scrollIntoView({ block: 'center' }); const box = at.matches('input,select,textarea,button') ? at : at.querySelector('input,select,textarea,[contenteditable],button'); box?.focus(); at.classList.add('sought'); setTimeout(() => at.classList.remove('sought'), 1600); return true },
  /** The ticks, choices and quick answers of a step's panel, in every area that draws one. */
  $tick(s, id) { FIELDS.set(id, { mode: 'fixed', value: (FIELDS.get(id)?.value ?? DRAWN.get(id)?.value) === 'Yes' ? 'No' : 'Yes', now: undefined, err: '' }) },
  $setf(s, arg) { const at = arg.lastIndexOf(':'); FIELDS.set(arg.slice(0, at), { mode: 'fixed', value: arg.slice(at + 1), now: undefined, err: '' }) },
  $setcs(s, arg) { const [id, ...text] = arg.split(':'); FIELDS.set(id, { mode: 'cs', value: text.join(':'), err: '', now: undefined }) },
  $tidy() { for (const o of CANVAS.values()) for (const k of Object.keys(o.moved || {})) delete o.moved[k]; toast('The steps are laid out. Only the layout file changed') },
  $close() { closeOver(); return true },
  $open(s, path) { openFile(path); return true },
  /** One press on a file shows it: in its tab when it is open, else as a peek. A second press opens it. */
  $peek(s, path) {
    const f = fileNamed(path), quick = peeked[0] === path && Date.now() - peeked[1] < 450; peeked = quick ? ['', 0] : [path, Date.now()]; if (!f) return
    const there = docKey(SCENES.get(current), holdOf(current)) === path
    if (quick && !(there && current !== 'shell/explorer')) return openFile(path), true
    if (there) return
    if (openDocs('rune').some(e => e.key === path && e.id !== 'shell/explorer')) return showDoc('rune', path), true
    go('shell/explorer?broken=&f=' + path); return true
  },
  $crumbs(s, k) { const at = app.querySelector(`[data-do="$crumbs:${k}"]`); if (at) float(at, menu(CRUMBS[k])); return true },
  $map(s, key) { const seen = `${keepFor}|${key}`, cv = app.querySelector(`[data-cv="${CSS.escape(key)}"]`); MAPS.set(seen, !MAPS.get(seen)); if (cv) settleCanvas(cv); return true },
  /** The list under the bell, or one box of the status bar: $bell:case=worker&pop=worker. */
  $bell(s, values) { messages = messages ? null : { ...SCENES.get('shell/status')?.start, ...Object.fromEntries(new URLSearchParams(values || '')) }; if (messages?.pop === 'bell') bellSeen.add(frameNow().person) },
  $shutsure() { const a = asking; asking = null; closeDocs(a.ws, a.keys, true); return true },
  $shutno() { asking = null },
  $shutlook() { const a = asking; asking = null; showDoc(a.ws, a.unsaved[0]); return true },
  /** The next keys that are pressed go into this key of the state, as 'Ctrl+Shift+B'. Esc leaves it as it was. */
  $rec(s, key) { recording = recording === key ? null : key },
  /** Add Catch or Finally from a screen that shows a graph but does not edit it: graph, which one, the region. */
  $lane(s, arg) {
    const [graph, what, id] = arg.split(':'); if (/^code\/debug/.test(current)) return toast(`${what} cannot be added while the execution is paused. Stop it first`, 'warn')
    const to = PANELS.home[graph] || 'graph/canvas'; go(to + (to.includes('?') ? '&' : '?') + 'sel=' + id); SCENES.get(current).on.lane(holdOf(current), `${what}:${id}`); render()
  },
  $param(s, id) { const f = fieldNow(id), d = DRAWN.get(id) || {}, first = f.mode === 'cs' ? fitNow(d, String(f.value ?? '')).now ?? d.now : f.value, name = String(d.label || id.split('.').pop()).replace(/[^A-Za-z0-9]+(\w)/g, (_, c) => c.toUpperCase()).replace(/^[A-Z]+(?![a-z])|^[A-Z]/, x => x.toLowerCase()); FIELDS.set(id, { mode: 'var', value: name, now: first, from: 'its default', err: '' }); FIELDS.set('par.' + name, { mode: 'fixed', value: String(first ?? ''), err: '' }); s.$what = `Make parameter ${name}`; const [, file] = read(SCENES.get(current).tab, s) || []; toast(`${name} is a parameter${file ? ` of ${file.replace(/\.\w+$/, '')}` : ''} now. ${/\.(function|blueprint)$/.test(file || '') ? 'Who calls it' : 'A job or an environment'} can set it`) },
  /** In a narrow window Ctrl+B opens the bar over the page and closes it again. */
  $side() { if (app.querySelector('.rail')) { SIDEBAR.over = SIDEBAR.over ? '' : '*'; sideTo = '*'; return } if (SIDEBAR.pin && innerWidth < 1400) { SIDEBAR.pin = false; SIDEBAR.over = ''; return } sideShut = !sideShut },
  $rail(s, name) { SIDEBAR.over = SIDEBAR.over === name ? '' : name; sideTo = name; if (name === 'Changed files') SIDE.changed = !!SIDEBAR.over; else if (name === 'Files') SIDE.changed = false },
  $pin() { SIDEBAR.pin = !SIDEBAR.pin; SIDEBAR.over = '' },
  $discard(s) { FIELDS.clear(); delete s.pop; toast('What was typed here is gone. The screen shows what is live') },
  /** Keeps the typed values as the live ones and raises the version. on.saved(s) of the screen can do the rest. */
  $save(s) { const kept = SAVED.get(scopeNow) || new Map(), n = FIELDS.size; for (const [id, f] of FIELDS) kept.set(id, { base: String(DRAWN.get(id)?.value ?? f.base ?? ''), f: { mode: f.mode, value: f.value, now: f.now, from: f.from, err: '' } }); kept.times = (kept.times || 0) + 1; SAVED.set(scopeNow, kept); FIELDS.clear(); delete s.pop; delete s.whysave; const f = frameOf(); toast(`${plural(n, 'change')} saved on ${f.server || 'this computer'}`, 'ok'); SCENES.get(current).on?.saved?.(s) },
  $shut(s, arg) { const [ws, ...key] = arg.split('>'); closeDocs(ws, [key.join('>')]); return true },
  $shutrest(s, arg) { const [ws, ...key] = arg.split('>'); closeDocs(ws, openDocs(ws).filter(e => e.key !== key.join('>')).map(e => e.key)); return true },
  $shutall(s, ws) { closeDocs(ws, openDocs(ws).map(e => e.key)); return true },
  $tab(s, arg) { const [ws, ...key] = arg.split('>'); showDoc(ws, key.join('>')); return true },
  $way(s, by) { walkWay(Number(by)); return true },
  $reopen() { openAgain(wsOf(SCENES.get(current))); return true },
  $nexttab(s, by) { const ws = wsOf(SCENES.get(current), s), list = openDocs(ws), at = list.findIndex(e => e.key === docKey(SCENES.get(current), s)); if (list.length > 1) showDoc(ws, list[(at + Number(by) + list.length) % list.length].key); return true },
  $ws(s, id) { goWs(id); return true },
  $full() { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.().catch(() => toast('This browser does not let the page fill the screen', 'warn')); return true },
  $all() { const at = document.activeElement?.closest?.('input,textarea') || app.querySelector('.main .code,.main .gw'); if (!at) return true; at.select ? at.select() : getSelection().selectAllChildren(at); return true },
  $copy() { const text = String(getSelection()) || app.querySelector('.main .nd.sel b,.main .tr.sel .lb,.main tr.sel')?.innerText.trim() || ''; if (text) { navigator.clipboard?.writeText(text).catch(() => {}); toast(`"${text.split('\n')[0].slice(0, 40)}" is on the clipboard`, 'ok') } return true }
}
const goWs = id => { const list = openDocs(id), last = list.find(e => e.key === LASTDOC[id]) || list.at(-1); return last ? showDoc(id, last.key) : go(WS.find(w => w[0] === id)[3]) }

/* ---- menus and lists that float ---- */
let floatFrom = null, subMenu = null
/** Shows a menu or list under an element. */
function float(at, html, width) {
  closeFloat(); const box = app.getBoundingClientRect(), r = at.getBoundingClientRect(); floating = document.createElement('div'); floating.className = 'pop'; floating.innerHTML = html; if (width) floating.style.width = width + 'px'; app.append(floating); floatFrom = at.isConnected ? at : null
  floatFrom?.classList.add('open')
  const f = floating.getBoundingClientRect(); floating.style.left = Math.max(6, Math.min(r.left - box.left, box.width - f.width - 8)) + 'px'; floating.style.top = (r.bottom - box.top + f.height + 6 > box.height && r.top - box.top > f.height ? r.top - box.top - f.height - 4 : Math.min(r.bottom - box.top + 4, Math.max(6, box.height - f.height - 6))) + 'px'
}
const closeSub = () => { subMenu?.el.remove(); subMenu?.from.setAttribute('aria-expanded', 'false'); subMenu = null }
const closeFloat = () => { closeSub(); floatFrom?.classList.remove('open'); floating?.remove(); floating = floatFrom = nameList = null }
function openSub(mi, focus) {
  if (subMenu?.from === mi) { if (focus) subMenu.el.querySelector('.mi:not(.off)')?.focus(); return }
  closeSub(); const el = document.createElement('div'); el.className = 'pop sub'; el.innerHTML = mi.nextElementSibling.innerHTML; floating.append(el); mi.setAttribute('aria-expanded', 'true'); subMenu = { el, from: mi }
  const box = app.getBoundingClientRect(), f = floating.getBoundingClientRect(), r = mi.getBoundingClientRect(), s = el.getBoundingClientRect(); el.style.left = (r.right + s.width + 4 > box.right ? r.left - f.left - s.width - 4 : r.right - f.left) + 'px'; el.style.top = Math.min(r.top - f.top - 5, box.bottom - f.top - s.height - 6) + 'px'
  if (focus) el.querySelector('.mi:not(.off)')?.focus()
}
document.addEventListener('pointerover', event => {
  const bar = event.target.closest?.('.menu-b'), mi = event.target.closest?.('.mi')
  if (bar && floatFrom?.matches('.menu-b') && bar !== floatFrom) return openMenu(bar, bar.dataset.menu)
  if (mi && floating?.contains(mi)) { if (mi.dataset.submenu !== undefined) openSub(mi); else if (!mi.closest('.sub')) closeSub() }
})
/** data-menu and data-ctx: 'name' or 'name:arg'. The screen's own menus come first; each gets its state and the arg. */
function menuHtml(name) {
  const at = name.indexOf(':'), key = at < 0 ? name : name.slice(0, at), arg = at < 0 ? undefined : name.slice(at + 1), own = SCENES.get(current)?.menus, make = own?.[name] || own?.[key] || MENUS[key]
  return make ? make(holdOf(current), arg) : null
}
function openMenu(at, name, focus) { const html = menuHtml(name); if (html === null) return toast(`Menu "${name}" is not drawn yet`); float(at, html); if (focus) floating.querySelector('.mi:not(.off)')?.focus() }

/* ---- the menu bar ---- */
/** A row that goes somewhere. A screen that is not drawn turns the row off and says so. */
const mg = (id, label, to, o = {}) => [id, label, { go: to, ...(SCENES.has(parse(to)[0]) ? {} : { off: 'Not drawn yet' }), ...o }]
const SEEN = s => s.sel && !String(s.sel).includes(',') ? String(s.sel) : ''
/** Only a file can stand beside another one. */
const splitOf = (key, o = {}) => { const file = fileNamed(String(key).split('@')[0]); return file && wsOf(SCENES.get(current)) === 'rune' ? mg('split-horizontal', 'Split to the right', 'shell/tabs?split=' + encodeURIComponent(file.path), o) : ['split-horizontal', 'Split to the right', { off: 'Only files stand side by side' }] }
const BARMENUS = {
  File(s, scene, ws) {
    const key = docKey(scene, s), name = tabParts({ id: scene.id, s }).p[1], list = openDocs(ws), here = `${ws}>${key}`
    const make = { rune: [...NEW_DOCS.map(([ic, l, { go: to, ...o }]) => mg(ic, l, to, o)), '-', mg('new-folder', 'Folder', 'shell/new-project?dlg=&file=1&kind=folder'), mg('project', 'Project...', 'shell/new-project')], ops: [mg('agent-job', 'Job...', 'jobs/new-job'), mg('agent-schedule', 'Event...', 'jobs/schedule'), mg('server', 'Machine...', 'hosts/machines?add=1'), mg('server', 'List of targets...', 'hosts/list-editor?doc=new')], sql: [['query-tsql', 'Query', { do: '$newquery', key: 'Ctrl+N' }]], ssis: [['ssis-package', 'Package...', { go: 'insight/ssis-studio?dlg=newpack' }]] }[ws]
    return [
      ['new-file', 'New', { sub: make }], mg('search', 'Open a file or command...', 'shell/search', { key: 'Ctrl+Q' }), mg('repo', 'Open a repository...', 'shell/open-repository?from=folder'), mg('history', 'Recent', 'shell/start'), '-',
      ws === 'ops' ? mg('plug', 'Connect to a server...', 'servers/connect') : null, ws === 'ops' ? mg('cloud-download', 'Install a server...', 'servers/guides?g=first') : null, ws === 'ops' ? '-' : null,
      ws === 'ops' || ws === 'ssis' ? ['save', 'Save', scene.on?.save && (UNSAVED.get(docKey(scene, s)) || FIELDS.size) ? { do: 'save', key: 'Ctrl+S' } : FIELDS.size ? { set: 'pop=save', key: 'Ctrl+S' } : { off: 'Nothing is changed here' }] : ['save', 'Save', { off: 'Every edit is saved as you make it' }],
      ws === 'rune' ? mg('git-commit', 'Commit...', 'shell/git', { r: `${frameOf().changed} changed` }) : null, ws === 'rune' ? ['ssis-deploy', `Deploy ${frameOf().project}...`, deployHere()] : null, '-',
      scene.shutNow?.(s) || ['close', `Close ${name}`, { do: `$shut:${here}`, key: 'Ctrl+W' }], ['close-all', 'Close the others', scene.tabList ? scene.tabList(s).length > 1 ? { do: 'only' } : { off: 'This is the only one' } : list.length > 1 ? { do: `$shutrest:${here}` } : { off: 'This is the only one' }], [null, 'Close all', { do: `$shutall:${ws}` }], reopenRow(ws), '-', ['sign-out', 'Exit', { do: '$exit', key: 'Alt+F4' }]
    ]
  },
  Edit(s, scene, ws) {
    const sel = SEEN(s), able = name => scene.on?.[name], canvas = onGraph(scene), any = canvas ? !!s.sel : !!sel, pick = any ? {} : { off: canvas ? 'Select a step first' : 'Nothing is selected' }, only = { off: 'Works on the canvas of the graph' }, text = document.activeElement?.closest?.('input,textarea') || app.querySelector('.main .code,.main .gw')
    return [
      ['discard', 'Undo', able('undo') ? { do: 'undo', key: 'Ctrl+Z' } : ws === 'rune' && canUndoMove() ? { do: '$undomove', key: 'Ctrl+Z' } : FIELDS.size ? { do: '$discard', key: 'Ctrl+Z' } : { off: 'Nothing to undo' }], ['redo', 'Redo', able('redo') ? { do: 'redo', key: 'Ctrl+Y' } : ws === 'rune' && canRedoMove() ? { do: '$redomove', key: 'Ctrl+Y' } : { off: 'Nothing was undone' }], '-',
      [null, 'Cut', able('cut') ? { do: 'cut', key: 'Ctrl+X', ...pick } : ws === 'rune' && any ? only : { off: ws === 'rune' ? 'Select a step first' : 'Nothing here can be cut' }], ['copy', 'Copy', { do: canvas ? 'copytext' : '$copy', key: 'Ctrl+C', ...pick }], [null, canvas ? 'Paste steps' : 'Paste', canvas ? PANELS.clipboard() ? { do: 'paste', key: 'Ctrl+V' } : { off: 'Copy or cut a step first' } : { off: 'Nothing on the clipboard fits here' }],
      ['trash', 'Delete', able('del') && any ? { do: 'del', key: 'Delete' } : { off: any ? 'This cannot be deleted here' : 'Nothing is selected' }], [null, 'Select all', canvas ? { do: 'all', key: 'Ctrl+A' } : text ? { do: '$all', key: 'Ctrl+A' } : { off: 'There is no text or list here' }], '-',
      ws === 'rune' ? ['search', 'Find on the canvas', findButton() ? { do: '$findhere', key: 'Ctrl+F' } : canvas ? { set: 'find=1', key: 'Ctrl+F' } : graphInFront() ? { do: '$home:find=1', key: 'Ctrl+F' } : { off: 'No graph is open here' }] : null, mg('search', 'Find in files', 'shell/search?find=1&fq=OrderLine', { key: 'Ctrl+Shift+F' }), mg('replace-all', 'Replace in files', 'shell/search?find=1&fq=batchSize&rep=1&to=linesPerBatch', { key: 'Ctrl+Shift+H' }),
      ...ws === 'rune' ? ['-', ...(f => [mg('edit', 'Rename the file...', 'shell/move-rename?rename=1&what=' + f?.path, { ...f ? {} : { off: 'No file is open here' }, ...scene.keys?.F2 ? {} : { key: 'F2' } }), ['references', sel && STEPS_OF_LOAD.has(sel) && f?.name === 'load-orders.graph' ? 'Find what uses this step' : 'Find what uses this', { ...f ? { do: '$uses' } : { off: 'No file is open here' }, key: 'Shift+F12' }]])(fileNamed(docKey(scene, s).split('@')[0]))] : []
    ]
  },
  View(s, scene, ws) {
    const states = Object.keys(scene.states).join('&'), canvas = !!app.querySelector('[data-cv]'), views = /view=(both|text)/.test(states)
    return [
      mg('terminal', 'Command palette...', 'shell/search?q=>', { key: 'F1' }), '-',
      ...ws === 'rune' ? [...[['canvas', 'Canvas'], ['both', 'Canvas and text'], ['text', 'Text']].map(([v, l], k) => [null, l, views ? { set: 'view=' + (k ? v : ''), on: (s.view || 'canvas') === v, ...k === 1 ? { key: 'F7' } : {} } : { off: 'This document has one view' }]), '-', ['symbol-variable', 'Values', { do: '$pane:values', key: 'Ctrl+J' }], ['warning', 'Problems', { do: '$pane:problems', key: 'Ctrl+Shift+M' }], ['checklist', 'To-dos', { do: '$pane:todos' }], '-'] : [],
      ...ws === 'ops' ? [mg('bell', 'What needs you', 'runs/tonight', { r: String(frameOf().needs) }), mg('pulse', 'All servers', 'insight/overview'), mg('timeline', 'Timeline', 'jobs/timeline'), mg('graph', 'Trends', 'insight/trends'), '-'] : [],
      ['window', 'Workspace', { sub: WS.map(([id, label, ic]) => [ic, label, { do: '$ws:' + id, on: id === ws }]) }],
      ['zoom-in', 'Zoom', canvas ? { sub: [['zoom-in', 'Zoom in', { do: '$zoom:+', key: 'Ctrl+=' }], ['zoom-out', 'Zoom out', { do: '$zoom:-', key: 'Ctrl+-' }], ['screen-full', 'Fit everything', { do: '$zoom:fit', key: 'Ctrl+9' }], [null, 'Back to 100%', { do: '$zoom:0', key: 'Ctrl+0' }]] } : { off: 'No canvas here' }],
      ['symbol-color', 'Look', { sub: [['color-mode', 'Dark', { do: '$look:dark', on: theme === 'dark' }], ['lightbulb', 'Light', { do: '$look:light', on: theme === 'light' }], mg('eye', 'High contrast...', 'shell/options?p=looks&hc=1'), '-', mg('gear', 'More looks...', 'shell/options?p=looks')] }], '-',
      ['layout-sidebar-left', 'Side bar', scene.side === false ? { off: 'This page has none' } : { do: '$side', key: 'Ctrl+B', on: !sideShut }], ['screen-full', 'Full screen', { do: '$full', key: 'F11' }]
    ]
  },
  Graph(s, scene) {
    const step = /^(graph|rows)$/.test(scene.area) ? SEEN(s) : '', canvas = onGraph(scene), many = canvas && !!s.sel, first = { off: 'Select a step first' }, away = { off: 'Works on the canvas of the graph' }, path = pathFirst(docKey(scene, s).split('@')[0]), halts = scene.on?.halt ? dotsOf(path).size ? { do: 'halt', key: 'Alt+F5' } : { off: 'No pause is set in this file' } : { ...PANELS.runAndPause(path), key: 'Alt+F5' }, at = scene.area === 'rows' ? PANELS.stepHere(s) : String(s.sel || '').split(',')[0], dotted = dotsOf(path).has(at)
    // F5 is the button of the bar.
    const press = app.querySelector('.bar.gb [data-hit="run"]:not(:disabled)')?.dataset
    return [
      ['play', s.halt && scene.on?.goon ? 'Go on' : 'Run here', scene.on?.run ? { do: s.halt && scene.on.goon ? 'goon' : 'run', key: 'F5' } : press ? { go: press.go, set: press.set, do: press.do, toast: press.toast, key: 'F5' } : graphInFront() ? { do: '$runhere', key: 'F5' } : { off: 'This file does not run by itself' }], ['server', 'Run on', !graphInFront() ? { off: 'No graph is open here' } : { sub: [mg('server', 'rune-dev, Test...', 'graph/before-run'), mg('server', 'rune-dev, Development...', 'graph/before-run?where=dev'), ['server', 'rune-prod, Production', { off: 'Only releases run there' }]] }], ['debug-alt', 'Run to the first pause', halts], ['debug-breakpoint', dotted ? 'Do not pause before the step' : 'Pause before the step', scene.on?.dot ? at ? { do: 'dot', key: 'F9' } : first : { off: 'Works on the canvas of a graph or a Function' }], ['debug-rerun', 'Run again from a step...', ((f, g) => !f || f.kind !== 'graph' ? { off: 'No graph is open here' } : !LOCAL_RUNS.some(r => r[1] === g && r[5] !== 'pause') ? { off: `${g} has no finished execution on this computer` } : !PANELS.drawingOf(g) ? { off: 'Works on the canvas of the graph' } : { go: 'code/run-again-from?g=' + g })(fileNamed(path), path.split('/').pop().replace(/\.\w+$/, ''))], graphInFront() ? mg('checklist', 'Before you run', 'graph/before-run') : ['checklist', 'Before you run', { off: 'No graph is open here' }], '-',
      ['add', 'Add a step...', canvas ? { set: `pop=add:${String(s.sel || '').split(',')[0]};q=;wire=`, key: 'Insert' } : scene.area === 'rows' && scene.on?.addhere ? { do: 'addhere', key: 'Insert' } : graphInFront() ? { do: '$home:sel=;wire=;pop=add:;q=', key: 'Insert' } : { off: 'No graph is open here' }], ['ssis-container', 'Wrap in...', canvas ? many ? { set: 'pop=wrap', key: 'Ctrl+G' } : first : away], ['layers', 'Save as Blueprint...', canvas ? many ? { set: 'bp=1;nopanel=;pop=' } : first : away], ['arrow-right', 'Connect to...', canvas ? step ? { set: `pop=connect:${step};q=`, key: 'Ctrl+Shift+L' } : first : away],
      ['circle-slash', 'Switch the step off', scene.on?.off && (step || many) ? { do: 'off', key: 'Ctrl+E' } : canvas || step === '' ? first : away], ['comment', 'Add a note', canvas ? step ? { set: `pop=note:${step}`, key: 'Ctrl+Alt+M' } : first : away], ['layout', 'Tidy the canvas', canvas ? { do: 'tidy' } : app.querySelector('.cv[data-cv]') ? { do: '$tidy' } : { off: 'No canvas here' }], '-',
      ['symbol-parameter', 'Parameters and settings', canvas ? { set: 'sel=;wire=;nopanel=;bp=' } : graphInFront() ? { do: '$home:sel=;nopanel=' } : { off: 'No graph is open here' }], mg('beaker', 'Tests', 'code/tests', { key: 'Ctrl+R' }), ['check', 'Check the project', { do: '$pane:problems:project', key: 'Ctrl+Shift+B' }], '-', ['ssis-deploy', `Deploy ${frameOf().project}...`, deployHere()]
    ]
  },
  Query(s, scene) {
    const run = scene.keys?.F5 || scene.on?.run
    return [
      ['play', 'Run', scene.on?.run ? { do: 'run', key: 'F5' } : run ? { do: '$key:F5', key: 'F5' } : { off: 'No query is open here' }], ['debug-stop', 'Stop', { off: 'Nothing is running' }], [null, 'Check the syntax', { toast: 'The statement can be read. Nothing was run|ok', key: 'Ctrl+F5' }], '-',
      ['database', 'Database', run ? { sub: dbRows(scene, s) } : { off: 'No query is open here' }], ['execution-plan-actual', 'Include the actual plan', run ? { do: '$actual', on: !!s.plan } : { off: 'No query is open here' }], ['execution-plan-estimated', 'Show the estimated plan', run ? { do: '$plan', key: 'Ctrl+L' } : { off: 'No query is open here' }], '-',
      ['type-hierarchy', 'Use as a source in a graph...', PANELS.asSource(scene, s)], mg('error', 'Open the statement that failed in 1234', 'insight/failed-query?q=merge')
    ]
  },
  SSIS(s, scene) {
    // Every row is about the package whose tab is open.
    const file = docKey(scene, s).match(/\w+\.dtsx$/)?.[0], n = file?.replace('.dtsx', ''), here = scene.id === 'insight/ssis-studio', to = n === 'MonthEnd' ? 'insight/ssis-studio?' : `insight/ssis-studio?p=${n}&`, none = { off: 'Open a package first' }, act = (go, set) => !file ? none : here ? set : { go: to + go }, used = !file ? none : n === 'MonthEnd' ? null : { off: `No graph runs ${file}` }
    return [
      ['play', file ? `Run ${file}` : 'Run the package', !file ? none : here && scene.on.live(s) ? { off: 'It is running' } : { ...act('start0=1', { do: 'runPack' }), key: 'F5' }], ['package', 'Build LegacyETL', { toast: 'LegacyETL built: 0 errors, 1 warning', key: 'Ctrl+Shift+B' }], '-',
      ['type-hierarchy', 'Use as a step in a graph...', act('dlg=use', { set: 'dlg=use' })], ['checklist', 'Can it become a graph?', !file ? none : { go: n === 'LoadCustomers' ? 'insight/ssis-assessment' : 'insight/ssis-assessment?all=1&at=' + file }], ['ssis-package', 'The step that runs it', used || { go: 'insight/package-step' }], '-',
      ['ssis-deploy', 'Deploy to SSIS01...', act('dlg=deploy', { set: 'dlg=deploy' })], ['history', 'Executions that ran it', used || { go: `runs/executions?q=${file}&range=30&row=109` }]
    ]
  },
  Operate() {
    const f = frameOf()
    return [
      mg('play', 'Run a job now...', 'runs/start', { key: 'F5' }), mg('debug-rerun', repairOf() ? 'Open the retry 1263' : 'Retry 1234 on rune-prod...', repairOf()?.go || 'runs/retry'), mg('question', 'Settle an unknown result...', 'runs/unknown'), mg('pulse', 'Running and waiting', 'runs/queue', { r: `${f.running} running` }), mg('history', 'Find executions...', 'runs/executions'), '-',
      ['agent-job', 'Jobs', { sub: [mg('add', 'New job...', 'jobs/new-job'), mg('circle-slash', 'Disable or enable...', 'jobs/switch-off'), mg('law', 'Start maintenance...', 'jobs/switch-off?kind=maintenance'), '-', mg('timeline', 'Timeline', 'jobs/timeline'), mg('calendar', 'Calendars', 'jobs/calendar'), mg('lock', 'Shared limits', 'jobs/limits')] }], mg('warning', 'Alerts', 'jobs/alerts', { r: `${f.alerts} open` }), mg('remote', 'Machines', 'hosts/machines'), '-',
      mg('ssis-deploy', 'Deploy...', 'servers/deploy?st=prep'), mg('versions', 'Releases', 'servers/releases'), mg('archive', 'Built files', 'hosts/built-files'), '-',
      ['server', 'Server', { sub: [mg('server', 'Overview', 'servers/server'), mg('plug', 'Connections and values', 'servers/environment'), mg('key', 'Secrets', 'servers/secrets'), mg('role', 'Access', 'servers/access'), mg('circuit-board', 'Workers', 'servers/workers'), mg('archive', 'Backups', 'servers/backup'), mg('law', 'Audit', 'servers/audit'), mg('output', 'Logs', 'servers/logs')] }]
    ]
  },
  Tools(s, scene, ws) {
    return [
      mg('git-compare', 'Git', 'shell/git', { key: 'Ctrl+Shift+G' }), mg('package', 'Libraries and packages', 'shell/libraries'), mg('extensions', 'Extensions', 'insight/extensions'), mg('law', 'Your own rules', 'code/rules'), '-',
      mg('terminal', 'Command line', 'servers/command-line'), mg('output', 'Search the logs', 'servers/logs'), mg('table', 'Compare two tables...', 'rows/compare-tables'), mg('agent-job', 'Move from SQL Server Agent...', 'jobs/agent-move'), '-', mg('settings-gear', 'Options...', 'shell/options', { key: 'Ctrl+,' })
    ]
  },
  Window(s, scene, ws) {
    const here = docKey(scene, s), list = openDocs(ws), own = scene.tabList?.(s)
    if (own) return [['arrow-right', 'Next document', own.length > 1 ? { do: 'next:1', key: 'Ctrl+PgDn' } : { off: 'This is the only one' }], ['arrow-left', 'Previous document', own.length > 1 ? { do: 'next:-1', key: 'Ctrl+PgUp' } : { off: 'This is the only one' }], splitOf(here, { key: 'Ctrl+\\' }), mg('multiple-windows', 'Move to a window of its own', 'shell/tabs?win=1'), '-', ...own.map((t, k) => [t[0], t[1], { ...t[3] ? { go: t[3] } : { set: 'focus=' }, on: !k, r: t[2] }])]
    return [
      ['arrow-right', 'Next document', list.length > 1 ? { do: '$nexttab:1', key: 'Ctrl+PgDn' } : { off: 'This is the only one' }], ['arrow-left', 'Previous document', list.length > 1 ? { do: '$nexttab:-1', key: 'Ctrl+PgUp' } : { off: 'This is the only one' }], splitOf(here, { key: 'Ctrl+\\' }), mg('multiple-windows', 'Move to a window of its own', 'shell/tabs?win=1'), '-',
      ...list.map((e, k) => { const { p, mark } = tabParts(e); return [p[0], p[1], { do: `$tab:${ws}>${e.key}`, on: e.key === here, r: [p[2], mark && !String(p[2]).includes(PLACES[mark][1]) && PLACES[mark][1]].filter(Boolean).join(', '), ...(k < 8 && !p[2] ? { key: 'Alt+' + (k + 1) } : {}) }] })
    ]
  },
  Help() {
    return [mg('book', 'First steps, with a sample', 'shell/first-run'), mg('keyboard', 'Keys that work here', 'shell/options?keys=1', { key: 'Ctrl+K Ctrl+H' }), mg('keyboard', 'All keys', 'shell/options?p=keys'), '-', ['refresh', 'Check for updates', { toast: 'Varia is up to date|ok' }], ['copy', 'Copy what a bug report needs', { toast: 'The version, the system and the last errors are on the clipboard. No names, no SQL|ok' }], '-', ['info', 'About Varia', { toast: 'Varia, open source under the MIT licence' }]]
  }
}
/** What a statement would do, asked without running it: [depth, operator, object, rows, share of the cost]. */
const PLANS = { merge: [[0, 'Merge', 'dbo.OrderLine', '1,000', 71], [1, 'Compute Scalar', '', '1,000', 1], [2, 'Hash Match, Right Outer Join', 'on OrderLineId', '1,000', 9], [3, 'Clustered Index Scan', 'dbo.OrderLine, 1 partition', '412,790', 18], [3, 'Table-valued parameter', '@rows', '1,000', 1]], space: [[0, 'Compute Scalar', '', '4', 2], [1, 'Nested Loops, Left Outer Join', 'on data_space_id', '4', 8], [2, 'Clustered Index Scan', 'sys.sysprufiles', '4', 44], [2, 'Clustered Index Seek', 'sys.sysclsobjs', '1', 46]], saved: [[0, 'Clustered Index Update', 'etl.LoadedTo, 1 row by its key', '1', 100]], add: [[0, 'Clustered Index Insert', 'etl.LoadedTo', '1', 100]], look: [[0, 'Clustered Index Seek', 'dbo.SettlementBatch, by SettlementDay', '1', 100]], agent: [[0, 'Clustered Index Update', 'dbo.sysjobs, 1 row by its name', '1', 62], [0, 'Nested Loops, Left Outer Join', 'on job_id', '1', 5], [1, 'Index Seek', 'dbo.sysjobs, by name', '1', 14], [1, 'Clustered Index Seek', 'dbo.sysjobactivity', '1', 19]], region: [[0, 'Sort', 'by CountryCode', '2', 1], [1, 'Hash Match, Aggregate', 'on CountryCode', '2', 21], [2, 'Clustered Index Scan', 'dbo.OrderLine, 1 partition', '129,001', 78]], read: [[0, 'Nested Loops, Inner Join', 'on OrderId', '1,310', 4], [1, 'Index Seek', 'dbo.OrderLines, by Version', '4,265', 38], [1, 'Clustered Index Seek', 'dbo.Orders, by OrderId', '1', 58]] }
let planFor = ''
/** With got, the rows the statement gave: the last operators passed on that many, and the estimate stands beside it. */
const planGrid = (list, got) => { let last = true; return list.map(([d, op, on, rows, cost], k) => { last = last && d === k && (!k || rows === list[0][3] && list[k + 1]?.[0] > d); return [`<span style="padding-left:${d * 18}px">${esc(op)}</span>`, esc(on), ...got === undefined ? [rows] : [last ? got : rows, rows], `${cost} %`] }) }
/** The plan of the statement in the tab that is open. */
function plansOf(s) {
  const of = name => [[0, 'Top', 'the first 1,000', '1,000', 1], [1, 'Clustered Index Scan', name, '1,000', 99]]
  if (current === 'runs/sql') return s.q === 'new' ? s.nt ? of(s.nt.split('/').pop()) : [] : s.q === 'top' ? of(PANELS.topOf(s).name) : PLANS[s.q === 'saved' && s.sel === 'add' ? 'add' : s.q === 'twice' ? 'look' : s.q] || PLANS.read
  if (current === 'insight/use-as-source') return s.own ? PLANS[s.own] || PLANS.read : s.t ? of(PANELS.topOf(s).name) : PLANS.read
  return current === 'shell/window' ? s.from ? PLANS.saved : PLANS.region : PLANS[s.q === 'load' ? 'merge' : s.q] || (/failed-query$/.test(current) && !s.q ? PLANS.space : PLANS.read)
}
/** The bar above what a statement gave. With the actual plan it has a second tab, once the statement has run again. */
const resBar = (s, label, text = '', right = '') => { const on = s.plan && !s.planwait; return `<div class="bar">${on ? seg('rp', s.rp || 'rows', [['rows', label], ['plan', 'Actual plan']]) : `<b>${label}</b>`}<span class="dim sm">${text}</span><span class="grow"></span>${right}</div>${on && s.rp === 'plan' ? `<div class="fill scroll planned">${plansOf(s).length ? grid({ keep: 'actual', cols: ['Operator', { n: 'On', w: 260 }, { n: 'Actual rows', num: true, w: 96 }, { n: 'Estimated', num: true, w: 88 }, { n: 'Cost', num: true, w: 80 }], rows: planGrid(plansOf(s), String(text).match(/[\d,]+(?= rows?\b(?! changed))/g)?.at(-1)) }) : empty('No plan', 'This statement reads no table.')}</div>` : ''}` }
/** The databases of the server the open query is connected to. A statement that was opened from somewhere stays where it belongs. */
const dbRows = (scene, s) => {
  const [srv, db] = String(read(scene.tab, s)?.[2] || 'SALES01 / Sales').split(' / '), base = srv.replace(/-(DEV|TEST)$/, ''), draft = scene.id === 'insight/use-as-source' && !s.own && !s.t, all = [...new Set([db, ...Object.keys(DATABASES[base] || {}), ...{ SALES01: ['Archive'], DWH01: ['msdb'] }[base] || []])].sort()
  return all.map(n => ['database', n, n === db ? { on: true, set: 'db=' + (s.db || '') } : scene.id === 'runs/sql' && s.q === 'new' ? { set: `db=${n};ran=;nt=`, toast: `The query runs in ${n} on ${srv} now|ok` } : draft ? { set: n === 'Archive' ? 'state=noslot;panel=1;fresh=1' : 'state=;fresh=1', toast: `The query runs in ${n} on ${srv} now|ok` } : { off: `This statement belongs to ${db}` }])
}
const planHtml = () => !planFor ? '' : dialog({ title: 'Estimated plan', icon: 'execution-plan-estimated', w: 720, close: '$planoff', body: `<div class="bleed">${grid({ keep: 'plan', cols: ['Operator', { n: 'On', w: 210 }, { n: 'Rows', num: true, w: 80 }, { n: 'Cost', num: true, w: 110 }], rows: planGrid(planFor) })}</div>`, foot: '<span class="grow dim sm">The statement was not run.</span>' + btn('Close', { do: '$planoff', cls: 'pri', main: 1 }) })
sideKeys()
BUILT.$plan = s => { const list = plansOf(s); if (list.length) planFor = list; else toast('Type a statement that reads a table first', 'warn') }
/** Asks for the actual plan with the next run, or no longer. */
BUILT.$actual = s => { if (s.plan) { for (const k of ['plan', 'planwait', 'rp']) delete s[k] } else { s.plan = '1'; s.planwait = '1'; toast('The next run shows its actual plan') } }
/** An empty query on the server and database of the tab that is open. */
BUILT.$newquery = s => {
  const scene = SCENES.get(current), at = wsOf(scene, s) === 'sql' ? String(read(scene.tab, s)?.[2] || '').split(' / ') : [], n = (SAVED.get('queries') || 0) + 1, known = /^(SALES01|DWH01|BANKSQL01)/.test(at[0] || '') && at[1]
  SAVED.set('queries', n); go(`runs/sql?q=new&n=${n}&srv=${known ? at[0] : 'SALES01'}&db=${known ? at[1] : 'Sales'}`); return true
}
BUILT.$planoff = () => { planFor = '' }
/** File, Exit. What was open and typed is there again at the next start. */
let shutDown = false
BUILT.$exit = () => { shutDown = true }
BUILT.$restart = () => { shutDown = false }
const closedHtml = () => `<div class="col" style="height:100%;align-items:center;justify-content:center;gap:12px"><b style="font-size:16px">Varia is closed</b><span class="dim">Jobs on servers go on. Open files and typed values are there at the next start.</span>${pri('Start Varia', { do: '$restart', main: 1 })}</div>`
BUILT.$uses = s => usesHere(s)
BUILT.$undomove = () => { undoMove() }; BUILT.$redomove = () => { redoMove() }
/** Goes to the page of the file in front, as it was left, and changes something there: $home:view=both. */
BUILT.$home = (s, set) => {
  const path = docKey(SCENES.get(current), s).split('@')[0], file = fileNamed(path), [to] = parse(file?.go || ''), scene = SCENES.get(to); if (!scene) return
  // The pages of Data Flows have their own names for the same two boxes.
  if (/^rows\//.test(to)) set = set.replace(/pop=add:[^;]*(;q=)?/, 'pop=;add= ').replace('find=1', 'pop=find')
  go(HOLD.has(to) && docKey(scene, holdOf(to)) === path ? to : file.go); if (set) { if (/;add=/.test(set)) delete holdOf(current).$zadd; change(set); render() } return true
}
/** Run here from a page that only shows a part of a graph: it runs on the canvas of that graph, and asks first when it would change Production. */
BUILT.$runhere = () => PANELS.runHome()
/** Try with 200 rows from a page that has no such pane: the graph opens and shows the rows below. */
BUILT.$tryhome = (s, id) => PANELS.tryHome(s, id)
/** Takes a pause away, on any page that lists them. */
BUILT.$undot = (s, arg) => { const [path, id] = arg.split('>'); dotsOf(path).delete(id); toast(`The pause is gone. ${plural(dotsOf(path).size, 'pause')} left`); render(); return true }
/** Runs the graph in front to its first pause. $halt:load sets one before load first. */
BUILT.$halt = (s, id) => {
  const path = docKey(SCENES.get(current), s).split('@')[0]; if (id && !dotsOf(path).has(id)) dotsOf(path).set(id, {})
  if (!SCENES.get(current).on?.halt) BUILT.$home(s, ''); SCENES.get(current).on?.halt?.(holdOf(current)); render(); return true
}
/** The row "Stop at a step and look" of the menus beside Run. step: the step that is selected. */
const stopRow = (s, step) => { const path = docKey(SCENES.get(current), s).split('@')[0], dots = dotsOf(path); return ['debug-alt', 'Stop at a step and look', dots.size ? { do: '$halt', key: 'Alt+F5' } : step ? { do: '$halt:' + step } : { off: 'Select a step first' }] }
/** Whether this page is the canvas of a graph, where steps can be changed. */
const onGraph = scene => !!scene?.on?.twice
/** Opens a list of the pane below: on the graph in front as it stands, on a page that has the same list there, or else on load-orders. $pane:problems:project */
BUILT.$pane = (s, arg) => {
  const [low, scope = ''] = arg.split(':'), scene = SCENES.get(current), set = `low=${low}` + (low === 'problems' ? `;scope=${scope}` : '')
  if (onGraph(scene)) { change(set); return }
  const own = [...app.querySelectorAll('.dock .dt.low [role=tab]')].find(t => t.textContent.toLowerCase().startsWith({ problems: 'problems', values: 'values', todos: 'to-dos' }[low])); if (own) { if (own.getAttribute('aria-selected') !== 'true') own.click(); return true }
  const f = fileNamed(docKey(scene, s).split('@')[0]); if (f?.kind === 'graph' && /^graph\//.test(f.go || '')) return BUILT.$home(s, set)
  go('graph/canvas?' + set.replace(';', '&')); return true
}
/** The row of the menu bar that has this key. A key always does what its row does. */
function menuRow(combo, s) {
  const scene = SCENES.get(current), ws = wsOf(scene, s), name = combo.replace('PageDown', 'PgDn').replace('PageUp', 'PgUp'), find = rows => { for (const r of rows) { if (!Array.isArray(r)) continue; if (r[2]?.key === name) return r; const sub = r[2]?.sub && find(r[2].sub); if (sub) return sub } }
  for (const n of ['File', 'Edit', 'View', BARS[ws], 'Tools', 'Window', 'Help']) { const hit = find([...read(scene.menubar, s)?.[n] || [], ...BARMENUS[n](s, scene, ws)].filter(Boolean)); if (hit) return hit }
}
/** The same keys when their row is off: they say why. */
const KEY_ROWS = { F5: 'Run', 'Ctrl+X': 'Cut', 'Ctrl+C': 'Copy', 'Ctrl+V': 'Paste', 'Ctrl+A': 'Select all', Insert: 'Add a step', 'Alt+F5': 'Run to the first pause', F9: 'Pause before the step', 'Ctrl+F': 'Find on the canvas' }
function pressRow(row) { const at = document.createElement('div'); at.innerHTML = menu([row]); at.hidden = true; app.append(at); at.querySelector('.mi').click(); at.remove() }
function menuKey(combo, s) {
  const row = menuRow(combo, s); if (row) { pressRow(row); return true }
  const word = KEY_ROWS[combo], scene = SCENES.get(current), ws = wsOf(scene, s), off = word && ['Edit', BARS[ws]].flatMap(n => BARMENUS[n](s, scene, ws)).find(r => Array.isArray(r) && String(r[1]).startsWith(word) && r[2]?.off); if (!off) return false
  toast(`${off[1].replace(/\.+$/, '')}: ${off[2].off[0].toLowerCase()}${off[2].off.slice(1)}`); return true
}
/** F6 goes from region to region: the files, the page, the settings, the pane below, the status bar. */
function nextRegion(by) { const all = regionsNow(); if (!all.length) return; const now = all.findIndex(([at]) => at.contains(document.activeElement)); toRegion(all[now < 0 ? (by > 0 ? 0 : all.length - 1) : (now + by + all.length) % all.length]) }
const toRegion = next => { next[1].focus(); next[1].classList.add('sought'); setTimeout(() => next[1].classList.remove('sought'), 900) }
/** Shows a state in which the keys go to one region, counted from 0. */
const atRegion = k => { const next = regionsNow()[k]; next?.[1].focus(); next?.[1].classList.add('sought') }
const regionsNow = () => {
  const all = [['.side', '.tr.sel,.tr,input,button'], ['.main .bar', 'button:not(:disabled)'], ['.main .cv', '.sel[data-drag],[data-drag]'], ['.main .panel', 'button:not(:disabled),input'], ['.main .dock', '[role=tab]'], ['.status', 'button']].map(([box, what]) => { const at = [...app.querySelectorAll(box)].find(e => e.offsetWidth), list = at && what.split(',').map(w => [...at.querySelectorAll(w)].find(e => e.offsetWidth)).filter(Boolean); return list?.length && [at, list[0]] }).filter(Boolean); return all
}
BUILT.$look = (s, to) => { if (theme !== to) BUILT.$theme(); return true }
BUILT.$key = (s, key) => { SCENES.get(current)?.keys?.[key]?.(s) }
MENUS.$bar = (s, name) => {
  const scene = SCENES.get(current), ws = wsOf(scene, s), rows = n => { const own = read(scene.menubar, s)?.[n]; return [...own ? [...own, '-'] : [], ...BARMENUS[n](s, scene, ws)].filter(Boolean) }
  return name ? menu(rows(name)) : menu(['File', 'Edit', 'View', BARS[ws], 'Tools', 'Window', 'Help'].map(n => [null, n, { sub: rows(n) }]))
}
/** The arrow beside Run here, on a page that has no run of its own. Only load-orders has its pages about a run; another graph starts and says so. */
MENUS.$run = s => {
  const scene = SCENES.get(current), key = docKey(scene, s).split('@')[0], main = pathFirst(key) === 'finance/orders/load-orders.graph' || !!PANELS.before(key.split('/').pop().replace(/\.graph$/, '')), name = key.split('/').pop().replace(/\.\w+$/, ''), project = key.split('/')[0], live = WHERE_LIVE[project]?.prod?.[0], starts = where => ({ toast: `${name} started ${where}|ok` })
  return menu([{ h: 'Run where' }, ['device-desktop', 'Here, on this computer', scene.on?.run ? { do: 'run', key: 'F5' } : main ? { go: 'graph/before-run', key: 'F5' } : { ...starts('on this computer'), key: 'F5' }], ['server', 'On rune-dev, Development', main ? { go: 'graph/before-run?where=dev' } : starts('on rune-dev, Development')], ['server', 'On rune-prod, Production', main ? { go: 'graph/before-run?where=prod', r: 'only releases' } : { off: `Only releases run there${live ? `. ${live} is live` : ''}` }], ...main ? [{ h: 'Run what' }, ['play', 'Run only a part...', { go: 'graph/before-run?part=1' }], stopRow(s, SEEN(s))] : []])
}
MENUS.$tabs = (s, k) => menu((TABS_OVER[k] || []).map(([name, n, set]) => [null, name, { set, r: n }]))
/** Right-click on the arrows: the last places, wherever they are. */
MENUS.$places = () => { const rows = [], had = new Set(); for (const by of [0, -1, -2, -3, -4, -5, -6, -7, -8, -9, -10, -11, -12, 1, 2, 3, 4]) { const p = placeAt(by), key = p && p[1] + p[2]; if (p && !had.has(key) && had.add(key) && rows.length < 12) rows.push([p[0], p[1], { ...by ? { do: '$way:' + by } : { set: 'zz=' }, r: p[2], on: !by }]) } return menu([{ h: 'Places you were' }, ...rows]) }
/** The row that brings a closed tab back, for the menus File and that of a tab. */
const reopenRow = ws => { const e = CLOSED.findLast(([w, x]) => w === ws && !openDocs(ws).some(y => y.key === x.key) && !goneFiles.includes(x.key))?.[1]; return ['history', e ? `Open ${tabParts(e).p[1]} again` : 'Open the closed tab again', e ? { do: '$reopen', key: 'Ctrl+Shift+T' } : { off: 'No tab was closed' }] }
MENUS.$away = s => { const ws = wsOf(SCENES.get(base?.id || current), base?.s || s), away = tabsAway(ws); return menu(openDocs(ws).filter(e => away.has(e.key)).map(e => { const { p: [ic, name, sub] } = tabParts(e); return [ic, name, { do: `$tabto:${ws}>${e.key}`, r: sub || '' }] })) }
BUILT.$tabto = (s, to) => { const k = to.indexOf('>'); showDoc(to.slice(0, k), to.slice(k + 1)); return true }
MENUS.$tab = (s, key) => { const ws = wsOf(SCENES.get(current), s), list = openDocs(ws), here = `${ws}>${key}`; return menu([['close', 'Close', { do: '$shut:' + here, key: 'Ctrl+W' }], [null, 'Close the others', list.length > 1 ? { do: '$shutrest:' + here } : { off: 'This is the only one' }], ['close-all', 'Close all', { do: '$shutall:' + ws }], reopenRow(ws), '-', splitOf(key), mg('multiple-windows', 'Move to a window of its own', 'shell/tabs?win=1'), '-', ['copy', 'Copy the name', { toast: `${tabParts(list.find(e => e.key === key) || { id: current, s }).p[1]} is on the clipboard|ok` }]]) }

/* ---- the fields ---- */
let fieldId = null
const fieldAt = id => app.querySelector(`[data-field="${CSS.escape(id)}"]`)
/** Why a setting cannot become a parameter: it reads something that is another one for every row, turn or step. */
const paramWhy = id => { if (['insight/extensions', 'code/extension-editor'].includes(current)) return 'This panel is a sample, not a step of a graph'; const f = fieldNow(id); if (f?.mode === 'var') return VARS.some(v => v[0] === f.value) ? `${f.value} is a name already` : ''; if (f?.mode !== 'cs') return ''
  const own = String(f.value ?? '').replace(/"(?:[^"\\]|\\.)*"/g, m => (m.match(/\{[^}]*\}/g) || []).join(' ')).match(/(?<![\w.@])[a-z]\w*(?!\s*=>)/g) || [], odd = own.find(n => !/^(true|false|null|new|is|not|and|or|decimal|int|long|string|bool|double|m|typeof|nameof|default)$/.test(n) && !(n in NAMES)); return odd ? `It reads ${odd}, and a parameter has one value` : '' }
const fieldNow = id => FIELDS.get(id) || { mode: app.querySelector(`[data-mode="${CSS.escape(id)}"]`)?.classList[1], value: readField(id) }
const readField = id => { const at = fieldAt(id); return at?.querySelector('.ce')?.innerText ?? at?.querySelector('input,textarea,select')?.value ?? at?.querySelector('.varch .ell')?.innerText.trim() ?? '' }
const NAMES = Object.fromEntries(VARS.map(([n, t, now]) => [n, { bool: now === 'true', int: Number(now), long: Number(now) }[t] ?? now]).reduce((all, [n, x]) => { const [first, second] = n.split('.'), had = all.find(e => e[0] === first); if (!second) all.push([n, x]); else if (had) had[1][second] = x; else all.push([first, { [second]: x }]); return all }, []))
/** What the shared names are worth where "Values for" points: batchSize is 5,000 in Test and 10,000 in Production. */
const FIRST_VALUES = new Map(VARS.map(v => [v[0], v[2]])), WORTH = { test: { batchSize: '5000', 'environment.Name': 'Test', 'execution.Number': '57' }, dev: { batchSize: '1000', 'environment.Name': 'Development', 'execution.Number': '57' }, prod: { batchSize: '10000' }, us: { batchSize: '1000' }, none: { batchSize: '5000', 'environment.Name': 'Test', 'execution.Number': '57' } }
let valuesAt = null
/** Asked for every value that is shown, so the answer is kept until this task is over. */
const valuesKey = () => {
  const s = drawing?.state || (SCENES.has(current) ? holdOf(current) : null); if (valuesAt && valuesAt.s === s && valuesAt.on === current && valuesAt.vals === s?.vals) return valuesAt.v
  const v = s && drawing && s.vals || frameOf().values || FRAME.values; valuesAt = { s, on: current, vals: s?.vals, v: v === 'lap' ? 'none' : v }; queueMicrotask(() => valuesAt = null); return valuesAt.v
}
/** Names that a screen gives instead of those of load-orders: names: s => ({Price: 129, Code: 'XMAS10'}). A Function has its inputs there, not the variables of a graph. */
const screenNames = () => { const at = drawing && SCENES.get(drawing.id); return at?.names ? read(at.names, drawing.state) || null : null }
const worthOf = ([name, , now]) => { if (FIRST_VALUES.get(name) !== now) return now; const s = drawing?.state || {}; if (name === 'region' && /^[A-Z]{2}$/.test(s.region || '')) return s.region; return (WORTH[valuesKey()] || {})[name] ?? now }
const fromWords = () => `with the values of ${valuesName(valuesKey())}`
/** Every name a field knows: [icon, name, type, value]. The field's own names come first. */
function namesFor(id) {
  const given = screenNames(), own = { ...given, ...DRAWN.get(id)?.names }, typeOf = x => typeof x === 'number' ? (Number.isInteger(x) ? 'int' : 'decimal') : typeof x === 'boolean' ? 'bool' : x === null ? 'null' : typeof x === 'object' ? 'record' : 'string'
  const out = []; for (const [n, x] of Object.entries(own)) { if (x && typeof x === 'object' && !Array.isArray(x)) { out.push(['symbol-structure', n, 'record', '']); for (const [k, y] of Object.entries(x)) out.push(['symbol-field', `${n}.${k}`, DRAWN.get(id)?.types?.[`${n}.${k}`] || typeOf(y), typeof y === 'string' ? `"${y}"` : Array.isArray(y) ? plural(y.length, 'item') : y && typeof y === 'object' ? plural(Object.keys(y).length, 'field') : String(y)]) } else out.push(['symbol-variable', n, typeOf(x), typeof x === 'string' ? `"${x}"` : Array.isArray(x) ? plural(x.length, 'item') : String(x)]) }
  return [...out, ...(given ? [] : VARS).filter(v => !out.some(o => o[1] === v[0])).map(v => ['symbol-variable', v[0], v[1], worthOf(v)])]
}
const fitsType = (o, type) => !o?.type || !['int', 'number', 'time'].includes(o.type) || (o.type === 'time' ? /^(int|long|TimeSpan|time)/i : /^(int|long|short|bigint|decimal|double|smallint)/).test(type)
/* ---- C# in a field ---- */
/** Types of columns and names by their name, as C# has them: what divides two whole numbers must know that they are whole. */
let CS_TYPES = null
const csTypes = () => CS_TYPES ??= { Count: 'int', Length: 'int', Size: 'long', Number: 'long', part: 'int', batchSize: 'int', NetAmount: 'decimal', ...Object.fromEntries([SALESLINES_COLUMNS, INVOICE_COLUMNS, ORDER_COLUMNS].flatMap(l => l.map(([n, t]) => [n, /^bigint/.test(t) ? 'long' : /int$/.test(t) ? 'int' : /^(decimal|money)/.test(t) ? 'decimal' : '']).filter(x => x[1]))) }
/** Classes and types of .NET. They are no unknown names, also where this page cannot work them out. */
const CS_WORDS = new Set('string int long decimal bool char object double float byte short uint ulong ushort sbyte String Object Boolean Char Decimal Double Int16 Int32 Int64 Byte Math MathF Convert DateTime DateTimeOffset DateOnly TimeOnly TimeSpan DayOfWeek Guid Regex Enum Enumerable Array List Dictionary HashSet Path File Directory Encoding Environment StringComparison StringComparer CultureInfo Random BigInteger JsonSerializer JsonDocument Uri Version BitConverter StringBuilder Exception Tuple Nullable Type HttpStatusCode Convert CancellationToken Task'.split(' '))
const CS_SHORT = { String: 'string', Int32: 'int', Int64: 'long', Decimal: 'decimal', Double: 'double', Boolean: 'bool', Char: 'char' }
const csParsed = new Map(), csNum = t => ['int', 'long', 'num', 'decimal', 'double'].includes(t)
/** The type of a value in words, as an error says it. */
const csWord = x => x.t === 'num' ? Number.isInteger(x.v) ? 'int' : 'decimal' : x.t === 'date' ? String(x.v).length > 10 ? 'DateTime' : 'DateOnly' : x.t === 'null' ? 'null' : x.t === 'list' ? 'a list' : x.t === 'rec' ? 'a record' : x.t
const csStop = (k, x = 1) => { throw { cs: { [k]: x } } }
/** A plain value as C# would hold it. */
function csGive(v, name = '', type = '') {
  if (v === undefined) csStop('later'); if (v === null) return { v, t: 'null' }
  if (typeof v === 'function') return { v, t: 'raw' }
  if (typeof v === 'boolean') return { v, t: 'bool' }
  if (typeof v === 'number') return { v, t: /^(int|long|decimal|double)$/.test(type) ? type : Number.isInteger(v) ? csTypes()[name] || 'num' : csTypes()[name] === 'double' ? 'double' : 'decimal' }
  if (Array.isArray(v)) return { v, t: 'list' }
  if (typeof v === 'object') return { v, t: 'rec' }
  if (/^list/.test(type)) return { v: String(v).split(', '), t: 'list' }
  return { v, t: type === 'byte[]' ? type : /^\d{4}-\d\d-\d\d([ T]\d\d:\d\d.*)?$/.test(v) ? 'date' : 'string' }
}
const csTidy = x => Number.isInteger(x) ? x : Number(x.toPrecision(15)), csPad = d => (String(d).replace('T', ' ') + ' 00:00:00.000').slice(0, Math.max(23, String(d).length)).replace(/^(\S+ \d\d:\d\d)(?::(\d\d))?.*$/, (_, a, b) => `${a}:${b || '00'}`)
function csFormat(x, f) {
  if (!f) return csText(x); if (x.t === 'null') return ''
  if (x.t === 'date') {
    const m = csPad(x.v).match(/^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)/); if (!m) csStop('later'); const day = new Date(Date.UTC(+m[1], m[2] - 1, +m[3])).getUTCDay(), months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'], days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    if (f === 's') f = "yyyy-MM-dd'T'HH:mm:ss"; if (f.length === 1) csStop('later')
    return f.replace(/'([^']*)'|\\(.)|([A-Za-z])\3*/g, (all, q, c, l) => q ?? c ?? ({ yyyy: m[1], yy: m[1].slice(2), MMMM: months[m[2] - 1], MMM: months[m[2] - 1].slice(0, 3), MM: m[2], M: String(+m[2]), dddd: days[day], ddd: days[day].slice(0, 3), dd: m[3], d: String(+m[3]), HH: m[4], H: String(+m[4]), mm: m[5], m: String(+m[5]), ss: m[6], s: String(+m[6]), T: 'T' }[all] ?? csStop('later')))
  }
  if (csNum(x.t)) {
    const [, k, n] = f.match(/^([NnFfDdPp])(\d*)$/) || [], fixed = (v, d, group) => { const [a, b] = Math.abs(v).toFixed(d).split('.'); return (v < 0 && Number(v.toFixed(d)) ? '-' : '') + (group ? a.replace(/\B(?=(\d{3})+$)/g, ',') : a) + (b ? '.' + b : '') }
    if (k && /d/i.test(k)) return Number.isInteger(x.v) ? (x.v < 0 ? '-' : '') + String(Math.abs(x.v)).padStart(Number(n || 1), '0') : csStop('later')
    if (k) return /p/i.test(k) ? fixed(x.v * 100, Number(n || 2), 1) + ' %' : fixed(x.v, Number(n || 2), /n/i.test(k))
    const [, whole, part = ''] = f.match(/^(#,##0|#,0|#|0+)(?:\.(0*#*))?$/) || []; if (!whole) csStop('later')
    const text = fixed(x.v, part.length, whole.includes(',')), [a, b = ''] = text.split('.'), keep = part.replace(/#/g, '').length, tail = b.slice(0, keep) + b.slice(keep).replace(/0+$/, ''); return a.padStart(whole.replace(/[^0]/g, '').length, '0') + (tail ? '.' + tail : '')
  }
  csStop('later')
}
const csText = x => x.t === 'null' ? '' : x.t === 'bool' ? x.v ? 'True' : 'False' : ['string', 'char', 'date', 'byte[]'].includes(x.t) || csNum(x.t) ? String(x.v) : x.t === 'rec' && !/^\[object/.test(String(x.v)) ? String(x.v) : csStop('later')
const csBool = (x, where) => x.t === 'bool' ? x.v : x.t === 'bool?' || x.t === 'null' ? csStop('err', 'This can be null after ?. Write == true behind it') : csStop('err', `${where} must be true or false. This is ${csWord(x)}`)
function csMath(op, a, b) {
  if ([a, b].some(x => ['raw', 'fn', 'class', 'rec', 'list', 'char', 'byte[]'].includes(x.t))) { if (op === '+' && [a, b].some(x => x.t === 'string')) return { v: csText(a) + csText(b), t: 'string' }; csStop('later') }
  if (op === '+' && (a.t === 'string' || b.t === 'string')) return { v: csText(a) + csText(b), t: 'string' }
  if ([a, b].some(x => x.t === 'null') && [a, b].every(x => x.t === 'null' || csNum(x.t))) return { v: null, t: 'null' }
  if (a.t === 'date' && b.t !== 'bool') csStop('later')
  if (!csNum(a.t) || !csNum(b.t)) csStop('err', `${csWord(a)} and ${csWord(b)} cannot be ${{ '+': 'added', '-': 'subtracted', '*': 'multiplied', '/': 'divided', '%': 'divided' }[op]}`)
  const t = ['double', 'decimal', 'num', 'long', 'int'].find(k => a.t === k || b.t === k), whole = t === 'int' || t === 'long'
  if (/[/%]/.test(op) && b.v === 0) return t === 'double' ? csStop('later') : csStop('err', 'This divides by zero')
  const v = op === '+' ? a.v + b.v : op === '-' ? a.v - b.v : op === '*' ? a.v * b.v : op === '%' ? a.v % b.v : whole ? Math.trunc(a.v / b.v) : a.v / b.v; if (t === 'int' && Math.abs(v) > 2147483647) csStop('later'); return { v: t === 'double' ? v : csTidy(v), t }
}
const csKind = x => csNum(x.t) ? 'number' : x.t === 'bool?' ? 'bool' : x.t
function csSame(a, b) { if (a.t === 'null' || b.t === 'null') return a.v === b.v; if ([a, b].some(x => ['rec', 'list', 'raw', 'class', 'fn'].includes(x.t))) csStop('later'); if (csKind(a) !== csKind(b)) csStop('err', `${csWord(a)} and ${csWord(b)} cannot be compared`); return a.t === 'date' ? csPad(a.v) === csPad(b.v) : a.v === b.v }
function csLess(op, a, b) {
  if ([a, b].some(x => ['rec', 'list', 'raw', 'class', 'fn'].includes(x.t))) csStop('later'); if (a.t === 'null' || b.t === 'null') return false
  if (csKind(a) !== csKind(b)) csStop('err', `${csWord(a)} and ${csWord(b)} cannot be compared`); if (a.t === 'string') csStop('err', `Text has no order with ${op}. Use string.Compare`); if (a.t === 'bool') csStop('err', `bool and bool cannot be compared with ${op}`)
  const [x, y] = a.t === 'date' ? [csPad(a.v), csPad(b.v)] : [a.v, b.v]; return op === '<' ? x < y : op === '>' ? x > y : op === '<=' ? x <= y : x >= y
}
const csEven = (x, d = 0) => { const p = 10 ** d, y = csTidy(x * p), f = Math.floor(y), r = csTidy(y - f); return csTidy((r === 0.5 ? f % 2 ? f + 1 : f : Math.round(y)) / p) }
/** What is called on a class: string.Join, Math.Max. */
function csStatic(c, n, args) {
  const a = (args || []).map(x => x()), is = k => a.length === k, S = v => ({ v, t: 'string' }), B = v => ({ v, t: 'bool' }), num = i => a[i] && csNum(a[i].t) ? a[i].v : csStop(a[i] && a[i].t !== 'null' ? 'err' : 'later', `${c}.${n} takes a number, not ${a[i] && csWord(a[i])}`); c = CS_SHORT[c] || c
  if (c === 'string') {
    if (n === 'Empty' && !args) return S(''); if (/^IsNullOr/.test(n) && is(1)) return a[0].t === 'null' || a[0].t === 'string' ? B(!a[0].v || n === 'IsNullOrWhiteSpace' && !a[0].v.trim()) : csStop('err', `string.${n} takes a string, not ${csWord(a[0])}`)
    if (n === 'Join' && a.length > 1) { const list = is(2) && a[1].t === 'list' ? a[1].v.map(x => csGive(x)) : a.slice(1); return S(list.map(csText).join(csText(a[0]))) }
    if (n === 'Concat') return S(a.map(csText).join('')); if (n === 'Compare' && is(2)) return { v: Math.sign(String(a[0].v ?? '').localeCompare(String(a[1].v ?? ''))), t: 'int' }
    if (n === 'Equals' && a.length > 1) return B(/IgnoreCase$/.test(a[2]?.v) ? String(a[0].v).toLowerCase() === String(a[1].v).toLowerCase() : csSame(a[0], a[1]))
  }
  if (c === 'Math' || c === 'decimal' && /^(Round|Floor|Ceiling|Truncate|Abs|Min|Max)$/.test(n)) {
    if (n === 'PI') return { v: Math.PI, t: 'double' }; const wide = a.every(x => csNum(x.t)) && (['double', 'decimal', 'num', 'long', 'int'].find(k => a.some(x => x.t === k)) || '')
    if (/^(Max|Min)$/.test(n) && is(2)) return { v: Math[n.toLowerCase()](num(0), num(1)), t: wide }; if (/^(Abs|Floor|Ceiling|Truncate)$/.test(n) && is(1)) return { v: Math[{ Abs: 'abs', Floor: 'floor', Ceiling: 'ceil', Truncate: 'trunc' }[n]](num(0)), t: wide }
    if (n === 'Sign' && is(1)) return { v: Math.sign(num(0)), t: 'int' }; if (n === 'Sqrt' && is(1)) return { v: csTidy(Math.sqrt(num(0))), t: 'double' }; if (n === 'Pow' && is(2)) return { v: csTidy(num(0) ** num(1)), t: 'double' }
    if (n === 'Clamp' && is(3)) return { v: Math.min(Math.max(num(0), num(1)), num(2)), t: wide }
    if (n === 'Round' && a.length) { const away = /AwayFromZero$/.test(a.at(-1).v), d = a[1] && csNum(a[1].t) ? a[1].v : 0, x = num(0); return { v: away ? Math.sign(x) * csTidy(Math.round(csTidy(Math.abs(x) * 10 ** d)) / 10 ** d) : csEven(x, d), t: wide === 'int' ? 'num' : wide } }
  }
  if (['int', 'long', 'decimal', 'double'].includes(c)) { if (n === 'MaxValue' && c === 'int') return { v: 2147483647, t: c }; if (n === 'Parse' && a[0]?.t === 'string') { const ok = (c === 'int' || c === 'long' ? /^\s*-?\d+\s*$/ : /^\s*-?\d+(\.\d+)?\s*$/).test(a[0].v); return ok ? { v: Number(a[0].v), t: c } : csStop('err', `"${a[0].v}" is not a number`) } }
  if (c === 'char' && is(1) && a[0].t === 'char' && /^Is(Digit|Letter|LetterOrDigit|WhiteSpace|Upper|Lower)$/.test(n)) return B({ IsDigit: /\d/, IsLetter: /\p{L}/u, IsLetterOrDigit: /[\p{L}\d]/u, IsWhiteSpace: /\s/, IsUpper: /\p{Lu}/u, IsLower: /\p{Ll}/u }[n].test(a[0].v))
  if (c === 'Convert') { if (n === 'ToString' && is(1)) return S(csText(a[0])); if (n === 'ToHexString' && a[0]?.t === 'byte[]') return S(a[0].v.replace(/^0x/, '')); if (/^To(Int32|Int64|Decimal|Double)$/.test(n) && is(1) && (csNum(a[0].t) || a[0].t === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(a[0].v))) { const x = Number(a[0].v), whole = /Int/.test(n); return { v: whole ? csEven(x) : x, t: { ToInt32: 'int', ToInt64: 'long', ToDecimal: 'decimal', ToDouble: 'double' }[n] } } }
  if (/^Date/.test(c)) { if (/^(Utc)?Now$/.test(n) && !args) return { v: n === 'Now' ? '2026-12-23 08:42:00' : '2026-12-23 07:42:00', t: 'date' }; if (n === 'Today' && !args) return { v: '2026-12-23 00:00', t: 'date' }; if (n === 'FromDateTime' && a[0]?.t === 'date') return { v: String(a[0].v).slice(0, 10), t: 'date' }; if (n === 'Parse' && a[0]?.t === 'string' && /^\d{4}-\d\d-\d\d/.test(a[0].v)) return { v: a[0].v, t: 'date' } }
  if (c === 'StringComparison' || c === 'StringComparer' || c === 'MidpointRounding') return { v: `${c}.${n}`, t: 'enum' }
  csStop('later')
}
const CS_TEXT = 'Length Trim TrimStart TrimEnd ToUpper ToUpperInvariant ToLower ToLowerInvariant Contains StartsWith EndsWith Replace Substring Split PadLeft PadRight IndexOf LastIndexOf Insert Remove ToString Equals IndexOfAny Normalize CompareTo GetHashCode GetType AsSpan CopyTo ToCharArray EnumerateRunes ReplaceLineEndings First FirstOrDefault Last LastOrDefault Single Any All Count Where Select Reverse Distinct Take Skip TakeWhile SkipWhile ToArray ToList Aggregate Max Min OrderBy Concat ElementAt Chunk Zip GroupBy ToHashSet Append Prepend'.split(' ')
/** A field or a method of a value. args are functions that work out each argument, or nothing for a field. */
function csMember(o, n, args, path) {
  const a = i => args[i]?.(), S = v => ({ v, t: 'string' }), B = v => ({ v, t: 'bool' }), I = v => ({ v, t: 'int' }), none = () => csStop('err', `There is no ${n} on ${path || csWord(o)}`), nc = i => /IgnoreCase$/.test(a(i)?.v || '')
  if (o.t === 'class') return csStatic(o.v, n, args)
  if (o.t === 'null') csStop('err', `${path || 'This'} is null here. Use ?. to allow that`)
  if (n === 'ToString' && args) return S(args.length ? csFormat(o, csText(a(0))) : csText(o))
  if (o.t === 'rec') { if (!(n in o.v)) { o.v[n]; if (/^(Equals|GetType|GetHashCode|With)$/.test(n)) csStop('later'); none() } const x = o.v[n]; if (typeof x !== 'function') return args ? csStop('err', `${n} is not a method`) : csGive(x, n); if (!args) csStop('err', 'This is a method. Call it with ( )'); return csGive(x.apply(o.v, args.map(f => { const y = f(); return y.t === 'fn' ? csStop('later') : y.v }))) }
  if (o.t === 'string') {
    const v = o.v; if (n === 'Length' && !args) return I(v.length); if (!CS_TEXT.includes(n)) none(); if (!args) csStop('err', 'This is a method. Call it with ( )')
    const t0 = () => { const x = a(0); return x && ['string', 'char'].includes(x.t) ? x.v : csStop(x && x.t !== 'null' ? 'err' : 'later', `${n} takes text, not ${x && csWord(x)}`) }, n0 = i => { const x = a(i); return x && csNum(x.t) ? x.v : csStop('later') }, low = x => nc(1) ? x.toLowerCase() : x
    if (/^Trim/.test(n) && !args.length) return S(n === 'Trim' ? v.trim() : n === 'TrimStart' ? v.trimStart() : v.trimEnd()); if (/^TrimStart|^TrimEnd|^Trim$/.test(n) && args.length === 1) { const c = t0(); if (c.length !== 1) csStop('later'); let i = 0, j = v.length; if (n !== 'TrimEnd') while (v[i] === c && i < j) i++; if (n !== 'TrimStart') while (v[j - 1] === c && j > i) j--; return S(v.slice(i, j)) }
    if (/^ToUpper/.test(n)) return S(v.toUpperCase()); if (/^ToLower/.test(n)) return S(v.toLowerCase())
    if (n === 'Contains') return B(low(v).includes(low(t0()))); if (n === 'StartsWith') return B(low(v).startsWith(low(t0()))); if (n === 'EndsWith') return B(low(v).endsWith(low(t0()))); if (n === 'Equals') return B(low(v) === low(t0()))
    if (n === 'Replace' && args.length === 2) return S(v.replaceAll(t0(), () => csText(a(1)))); if (n === 'IndexOf' && args.length === 1) return I(v.indexOf(t0())); if (n === 'LastIndexOf' && args.length === 1) return I(v.lastIndexOf(t0()))
    if (n === 'Substring' || n === 'Remove') { const i = n0(0), len = args.length > 1 ? n0(1) : v.length - i; if (i < 0 || i + len > v.length) csStop('err', `The text has ${v.length} characters, so this is outside it`); return S(n === 'Remove' ? v.slice(0, i) + v.slice(i + len) : v.substr(i, len)) }
    if (n === 'Insert') { const i = n0(0); return S(v.slice(0, i) + csText(a(1)) + v.slice(i)) } if (/^Pad/.test(n)) { const c = args[1] ? a(1).v : ' '; return S(n === 'PadLeft' ? v.padStart(n0(0), c) : v.padEnd(n0(0), c)) }
    if (n === 'Split' && args.length === 1) return { v: v.split(t0()), t: 'list' }; if (n === 'Any' && !args.length) return B(v.length > 0); if (n === 'Count' && !args.length) return I(v.length)
    csStop('later')
  }
  if (o.t === 'date') {
    const m = csPad(o.v).match(/^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)/); if (!m) csStop('later'); const d = new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6])), as = () => { const t = d.toISOString(); return { v: o.v.length <= 10 ? t.slice(0, 10) : t.slice(0, 10) + ' ' + t.slice(11, Math.min(19, Math.max(16, o.v.replace(/\..*/, '').length))), t: 'date' } }
    const f = { Year: 1, Month: 2, Day: 3, Hour: 4, Minute: 5, Second: 6 }[n]; if (f && !args) return I(+m[f]); if (n === 'Date' && !args) return { v: `${m[1]}-${m[2]}-${m[3]} 00:00`, t: 'date' }; if (n === 'DayOfYear' && !args) return I(Math.round((Date.UTC(+m[1], m[2] - 1, +m[3]) - Date.UTC(+m[1], 0, 0)) / 864e5))
    if (/^Add(Days|Hours|Minutes|Seconds)$/.test(n) && args?.length === 1) { const x = a(0); if (!csNum(x.t)) csStop('err', `${n} takes a number, not ${csWord(x)}`); d.setTime(d.getTime() + x.v * { AddDays: 864e5, AddHours: 36e5, AddMinutes: 6e4, AddSeconds: 1e3 }[n]); return as() }
    if (/^Add(Months|Years)$/.test(n) && args?.length === 1) { const x = a(0); if (!csNum(x.t)) csStop('err', `${n} takes a number, not ${csWord(x)}`); const day = d.getUTCDate(), k = x.v * (n === 'AddYears' ? 12 : 1); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + k); d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate())); return as() }
    if (/^(DayOfWeek|Ticks|TimeOfDay|Offset|UtcDateTime|LocalDateTime|DateTime|Kind|Millisecond|To\w+|Add\w*|Subtract|CompareTo|Equals|Get\w+|DayNumber)$/.test(n)) csStop('later'); none()
  }
  if (o.t === 'list') {
    const v = o.v.map(x => csGive(x)), f = i => { const g = args[i](); return g.t === 'fn' ? (...x) => g.f(...x) : g.t === 'raw' ? csStop('later') : csStop('err', `${n} takes a function, such as x => x`) }, cond = i => x => csBool(f(i)(x), 'The condition'), L = l => ({ v: l.map(x => x.v), t: 'list' }), arg = args?.length
    if ((n === 'Count' || n === 'Length') && !args) return I(v.length); if (!args) none()
    if (n === 'Count') return I(arg ? v.filter(cond(0)).length : v.length); if (n === 'Any') return B(arg ? v.some(cond(0)) : v.length > 0); if (n === 'All') return B(v.every(cond(0))); if (n === 'Where') return L(v.filter(cond(0))); if (n === 'Select') return L(v.map(f(0)))
    if (/^(First|Last)(OrDefault)?$/.test(n)) { const l = arg ? v.filter(cond(0)) : v, x = /^First/.test(n) ? l[0] : l.at(-1); return x || (/Default/.test(n) ? { v: null, t: 'null' } : csStop('err', 'The list is empty here')) }
    if (/^(Sum|Max|Min|Average)$/.test(n)) { const l = arg ? v.map(f(0)) : v; if (l.some(x => !csNum(x.t))) csStop('later'); if (!l.length) return n === 'Sum' ? { v: 0, t: 'num' } : csStop('err', 'The list is empty here'); const sum = l.reduce((x, y) => csMath('+', x, y)); return n === 'Sum' ? sum : n === 'Average' ? { v: csTidy(sum.v / l.length), t: 'decimal' } : { v: Math[n.toLowerCase()](...l.map(x => x.v)), t: l[0].t } }
    if (n === 'Contains') { const x = a(0); return B(v.some(y => csSame(x, y))) } if (/^Distinct(By)?$/.test(n)) { const by = n === 'DistinctBy', key = x => { const y = by ? f(0)(x) : x; if (['raw', 'fn', 'class', 'list'].includes(y.t)) csStop('later'); return y.t === 'rec' ? JSON.stringify(Object.entries(y.v)) : nc(by ? 1 : 0) ? String(y.v).toLowerCase() : `${y.t} ${y.v}` }; if (by && !arg) csStop('err', 'DistinctBy takes a function, such as x => x.Code'); const seen = v.map(key); return L(v.filter((_, k) => seen.indexOf(seen[k]) === k)) } if (n === 'Take' || n === 'Skip') { const x = a(0).v; return L(n === 'Take' ? v.slice(0, x) : v.slice(x)) } if (/^To(List|Array)$/.test(n)) return o; if (n === 'Reverse') return L([...v].reverse())
    if (/^OrderBy/.test(n)) { const key = v.map(x => [f(0)(x).v, x]); key.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0) * (/Desc/.test(n) ? -1 : 1)); return L(key.map(x => x[1])) }
    csStop('later')
  }
  if (csNum(o.t) || o.t === 'bool' || o.t === 'bool?') { if (/^(CompareTo|Equals|GetType|GetHashCode|HasValue|Value|GetValueOrDefault)$/.test(n)) csStop('later'); none() }
  csStop('later')
}
/** Reads one expression: gives a function of the names. Precedence as in C#. */
function csRead(text) {
  const out = []; let i = 0
  const holes = verbatim => { const parts = []; let part = ''; for (i++; ; i++) { const c = text[i]; if (c === undefined) csStop('bad'); if (c === '"') { if (verbatim && text[i + 1] === '"') { part += '"'; i++; continue } i++; parts.push(part); return parts } if (c === '\\' && !verbatim) { const e = text[++i]; part += { n: '\n', t: '\t', r: '\r', 0: '\0' }[e] ?? (e === 'u' ? String.fromCharCode(parseInt(text.slice(i + 1, (i += 4) + 1), 16)) : e); continue } if (c === '{' && text[i + 1] === '{' || c === '}' && text[i + 1] === '}') { part += c; i++; continue } if (c !== '{') { part += c; continue }
    let deep = 0, quote = false, colon = -1, comma = -1, from = i + 1; for (i++; ; i++) { const k = text[i]; if (k === undefined) csStop('bad'); if (k === '"') quote = !quote; if (quote) continue; if ('([{'.includes(k)) deep++; else if (k === '}' && !deep) break; else if (')]}'.includes(k)) deep--; else if (k === ':' && !deep && colon < 0) colon = i; else if (k === ',' && !deep && colon < 0) comma = i }
    parts.push(part); part = ''; const end = comma > 0 ? comma : colon > 0 ? colon : i, x = text.slice(from, end).trim(); if (!x) csStop('bad'); parts.push({ f: csRead(x), as: colon > 0 ? text.slice(colon + 1, i) : '', w: comma > 0 ? Number(text.slice(comma + 1, colon > 0 ? colon : i)) : 0 }) } }
  while (i < text.length) {
    const at = text.slice(i), sp = at.match(/^\s+/); if (sp) { i += sp[0].length; continue } if (at.startsWith('"""') || at.startsWith('$$')) csStop('later')
    const q = at.match(/^(\$@?|@\$?)?"/); if (q) { i += q[0].length - 1; const dollar = q[1]?.includes('$'), verb = !!q[1]?.includes('@'); if (dollar) out.push({ k: 'hole', x: holes(verb) }); else { let s = ''; for (i++; ; i++) { const c = text[i]; if (c === undefined) csStop('bad'); if (c === '"') { if (verb && text[i + 1] === '"') { s += '"'; i++; continue } i++; break } if (c === '\\' && !verb) { const e = text[++i]; s += { n: '\n', t: '\t', r: '\r', 0: '\0' }[e] ?? (e === 'u' ? String.fromCharCode(parseInt(text.slice(i + 1, (i += 4) + 1), 16)) : e) } else s += c } out.push({ k: 'str', x: s }) } continue }
    const c = at.match(/^'(\\.|[^'\\])'/); if (c) { out.push({ k: 'char', x: c[1].length > 1 ? { n: '\n', t: '\t', r: '\r' }[c[1][1]] ?? c[1][1] : c[1] }); i += c[0].length; continue }
    const n = at.match(/^(\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)([mMfFdDlL])?(?!\w)/); if (n) { out.push({ k: 'num', x: Number(n[1].replace(/_/g, '')), t: /m/i.test(n[2]) ? 'decimal' : /l/i.test(n[2]) ? 'long' : n[2] || /[.eE]/.test(n[1]) ? 'double' : 'int', s: n[0] }); i += n[0].length; continue }
    const w = at.match(/^@?[A-Za-z_]\w*/); if (w) { out.push({ k: 'id', x: w[0].replace('@', '') }); i += w[0].length; continue }
    const p = at.match(/^(\?\?|\?\.(?!\d)|=>|==|!=|<=|>=|&&|\|\||\+\+|--|\.\.|[-+*/%<>!?:.,()[\]&|^~])/); if (!p) { if (/^[{};=]/.test(at)) csStop('later'); csStop('bad') } out.push({ k: 'p', x: p[0] }); i += p[0].length
  }
  let k = 0; const is = (x, d = 0) => out[k + d]?.k === 'p' && out[k + d].x === x, word = x => out[k]?.k === 'id' && out[k].x === x, eat = x => is(x) ? (k++, true) : false, need = x => eat(x) || twoValues()
  /** A value that follows another with only a space between. The names before => may stand so. */
  const twoValues = () => { const l = out[k - 1], t = out[k], end = l && (l.k !== 'p' || l.x === ')' || l.x === ']'); if (!end || !t || t.k === 'p' || out.some(x => x.k === 'p' && x.x === '=>')) csStop('bad'); csStop('err', `An operator is missing before ${t.k === 'id' ? t.x : t.k === 'num' ? t.s : t.k === 'hole' || String(t.x).length > 20 ? 'the text' : `"${t.x}"`}`) }
  const pure = v => () => v, B = v => ({ v, t: 'bool' })
  const list = end => { const l = []; if (eat(end)) return l; do { if (out[k]?.k === 'id' && is(':', 1)) k += 2; if (word('out') || word('ref')) csStop('later'); l.push(any()) } while (eat(',')); need(end); return l }
  function any() {
    // x => ..., (a, b) => ...
    let names = null; if (out[k]?.k === 'id' && is('=>', 1)) { names = [out[k].x]; k += 2 } else if (is('(')) { let j = k + 1; const l = []; while (out[j]?.k === 'id') { l.push(out[j].x); j++; if (out[j]?.x === ',') j++; else break } if (out[j]?.x === ')' && out[j + 1]?.x === '=>') { names = l; k = j + 2 } }
    if (names) { const body = any(); return env => ({ t: 'fn', f: (...x) => body({ ...env, $own: { ...env.$own, ...Object.fromEntries(names.map((n, j) => [n, x[j]])) } }) }) }
    const c = first(); if (!eat('?')) return c; const a = any(); need(':'); const b = any()
    return env => { const yes = csBool(c(env), 'What stands before the ?'), sides = [a, b].map(f => { try { return f(env) } catch (e) { if (!e.cs) throw e; return { e } } }), [x, y] = sides, kinds = sides.map(z => z.e || ['null', 'raw', 'rec', 'list', 'fn'].includes(z.t) ? '' : csKind(z)); if (kinds[0] && kinds[1] && kinds[0] !== kinds[1]) { const say = z => ({ number: 'a number', string: 'text', bool: 'true or false', date: 'a date' })[csKind(z)] || csWord(z); csStop('err', `Both sides of the colon must be of one type. One is ${say(x)}, the other ${say(y)}`) } const got = yes ? x : y; if (got.e) throw got.e; return got }
  }
  function first() { const a = or(); if (!eat('??')) return a; const b = first(); return env => { const x = a(env); return x.t === 'null' ? b(env) : x.t === 'bool?' ? { ...x, t: 'bool' } : x } }
  function or() { let a = and(); while (eat('||')) { const l = a, r = and(); a = env => B(csBool(l(env), 'What stands before ||') || csBool(r(env), 'What stands behind ||')) } if (is('|') || is('&') || is('^')) csStop('later'); return a }
  function and() { let a = same(); while (eat('&&')) { const l = a, r = same(); a = env => { const x = csBool(l(env), 'What stands before &&'); if (x) return B(csBool(r(env), 'What stands behind &&')); return B(false) } } return a }
  function same() { let a = less(); while (is('==') || is('!=')) { const no = out[k++].x === '!=', l = a, r = less(); a = env => B(csSame(l(env), r(env)) !== no) } return a }
  function less() {
    let a = add(); for (;;) {
      if (['<', '>', '<=', '>='].some(x => is(x))) { const op = out[k++].x, l = a, r = add(); a = env => B(csLess(op, l(env), r(env))) } else if (word('is')) { k++; const l = a, p = pat(); a = env => B(p(l(env), env)) } else if (word('as') || word('switch') || word('with')) csStop('later'); else return a
    }
  }
  function pat() { let a = patAnd(); while (word('or')) { k++; const l = a, r = patAnd(); a = (x, e) => l(x, e) || r(x, e) } return a }
  function patAnd() { let a = patOne(); while (word('and')) { k++; const l = a, r = patOne(); a = (x, e) => l(x, e) && r(x, e) } return a }
  function patOne() { if (word('not')) { k++; const p = patOne(); return (x, e) => !p(x, e) } if (eat('(')) { const p = pat(); need(')'); return p } for (const op of ['<=', '>=', '<', '>']) if (eat(op)) { const r = add(); return (x, e) => csLess(op, x, r(e)) } if (out[k]?.k === 'id' && !/^(null|true|false)$/.test(out[k].x)) csStop('later'); const r = add(); return (x, e) => { const y = r(e); return x.t === 'null' || y.t === 'null' ? x.v === y.v : csSame(x, y) } }
  function add() { let a = mul(); while (is('+') || is('-')) { const op = out[k++].x, l = a, r = mul(); a = env => csMath(op, l(env), r(env)) } return a }
  function mul() { let a = un(); while (is('*') || is('/') || is('%')) { const op = out[k++].x, l = a, r = un(); a = env => csMath(op, l(env), r(env)) } return a }
  function un() {
    if (eat('!')) { const a = un(); return env => B(!csBool(a(env), 'What stands behind !')) } if (is('-') || is('+')) { const m = out[k++].x === '-', a = un(); return env => { const x = a(env); return x.t === 'null' ? x : csNum(x.t) ? { ...x, v: m ? -x.v : x.v } : csStop('err', `${csWord(x)} has no minus`) } }
    if (is('++') || is('--')) csStop('err', 'This changes a value. A field only works one out'); if (is('~') || is('&') || is('..')) csStop('later')
    if (is('(') && out[k + 1]?.k === 'id' && /^(int|long|decimal|double|string|object|float|byte|short|bool|char)$/.test(out[k + 1].x) && is(')', 2)) { const t = out[k + 1].x; k += 3; const a = un(); return env => { const x = a(env); if (/^(int|long)$/.test(t) && csNum(x.t)) return { v: Math.trunc(x.v), t }; if (/^(decimal|double)$/.test(t) && csNum(x.t)) return { v: x.v, t }; if (t === x.t) return x; if (csNum(t) && ['string', 'bool'].includes(x.t)) csStop('err', `${csWord(x)} cannot become ${t} with ( ). Use ${t}.Parse`); csStop('later') } }
    return chain()
  }
  function chain() {
    const start = k, t = out[k++]; if (!t) csStop('bad'); let a, name = ''
    if (t.k === 'num') a = pure({ v: t.x, t: t.t }); else if (t.k === 'str') a = pure({ v: t.x, t: 'string' }); else if (t.k === 'char') a = pure({ v: t.x, t: 'char' })
    else if (t.k === 'hole') a = env => ({ v: t.x.map(p => typeof p === 'string' ? p : (s => p.w ? p.w > 0 ? s.padStart(p.w) : s.padEnd(-p.w) : s)(csFormat(p.f(env), p.as))).join(''), t: 'string' })
    else if (t.x === '(' && t.k === 'p') { a = any(); if (is(',')) csStop('later'); need(')') } else if (t.x === '[' && t.k === 'p') { const l = list(']'); a = env => ({ v: l.map(f => f(env).v), t: 'list' }) }
    else if (t.k !== 'id') csStop('bad')
    else if (t.x === 'null') a = pure({ v: null, t: 'null' }); else if (t.x === 'true' || t.x === 'false') a = pure(B(t.x === 'true'))
    else if (t.x === 'new') { if (out[k]?.k === 'id' && /^Date(Time|Only|TimeOffset)$/.test(out[k].x) && is('(', 1)) { const only = out[k].x === 'DateOnly'; k += 2; const l = list(')'); a = env => { const v = l.map(f => f(env)); if (v.length < 3 || v.length > 6 || v.some(x => !csNum(x.t))) csStop('later'); const p = v.map(x => String(x.v).padStart(2, '0')); return { v: `${p[0]}-${p[1]}-${p[2]}${only ? '' : ` ${p[3] || '00'}:${p[4] || '00'}${p[5] ? ':' + p[5] : ''}`}`, t: 'date' } } } else csStop('later') }
    else if (/^(typeof|nameof|await|default|switch|throw|checked|unchecked|stackalloc|async|static|delegate|var|from)$/.test(t.x)) csStop('later')
    else { name = t.x; a = env => name in (env.$own || {}) ? env.$own[name] : Object.hasOwn(env.names, name) ? csGive(env.names[name], name, env.types?.[name]) : CS_WORDS.has(name) ? { v: name, t: 'class' } : name === 'MidpointRounding' ? { v: name, t: 'class' } : csStop('miss', name) }
    const ops = []; for (;;) {
      const safe = is('?.'); if (safe || is('.')) { k++; const n = out[k++]; if (n?.k !== 'id') csStop('bad'); if (is('<') && out[k + 1]?.k === 'id' && (is('>', 2) && is('(', 3))) csStop('later'); let args; if (eat('(')) args = list(')'); ops.push({ n: n.x, safe, args }) }
      else if (is('?') && is('[', 1)) { k += 2; ops.push({ at: list(']'), safe: true }) } else if (eat('[')) ops.push({ at: list(']') }); else if (eat('(')) ops.push({ call: list(')') }); else if (is('!') && !is('=', 1) && (!out[k + 1] || out[k + 1].k === 'p' && out[k + 1].x !== '(')) k++; else if (is('++') || is('--')) csStop('err', 'This changes a value. A field only works one out'); else break
    }
    if (!ops.length) return a
    return env => {
      let x = a(env), path = name, soft = false
      for (const op of ops) {
        if (op.safe) { soft = true; if (x.t === 'null') return x } const args = op.args?.map(f => () => f(env))
        if (op.n) { if (x.t === 'rec' && env.types?.[`${path}.${op.n}`] && !args && op.n in x.v) x = csGive(x.v[op.n], op.n, env.types[`${path}.${op.n}`]); else x = csMember(x, op.n, args, path); path = args ? '' : path ? `${path}.${op.n}` : '' }
        else if (op.call) { if (x.t === 'raw') x = csGive(x.v(...op.call.map(f => { const y = f(env); return y.t === 'fn' ? csStop('later') : y.v }))); else csStop(x.t === 'fn' ? 'later' : 'err', `${path || 'This'} is not a method`) }
        else { const i = op.at[0]?.(env); if (op.at.length !== 1 || !csNum(i.t)) csStop('later'); if (x.t === 'null') csStop('err', `${path || 'This'} is null here. Use ?. to allow that`); if (x.t !== 'string' && x.t !== 'list') csStop('later'); if (i.v < 0 || i.v >= x.v.length) csStop('err', `There is no item ${i.v} here. It has ${x.v.length}`); x = x.t === 'string' ? { v: x.v[i.v], t: 'char' } : csGive(x.v[i.v]); path = '' }
      }
      return soft && x.t === 'bool' ? { ...x, t: 'bool?' } : x
    }
  }
  const all = any(); if (k < out.length) twoValues(); return all
}
/** names[CS_OF]: the types of names, for a value that does not say it: {gross: 'decimal'}. */
const CS_OF = Symbol('types')
/** Works out one C# expression with the types that C# has. Gives {v, t}, or {err: what is wrong}, {miss: a name nobody knows}, {bad: 1} when it is not finished, {later: 1} when it is C# that has no value here. Nothing a browser says ever stands on a screen. */
function csEval(text, names, types) {
  if (names?.[CS_OF]) types = { ...types, ...names[CS_OF] }
  try {
    if (!csParsed.has(text)) { if (csParsed.size > 400) csParsed.clear(); let f; try { f = csRead(text) } catch (e) { if (!e.cs) throw e; f = e.cs } csParsed.set(text, f) }
    const f = csParsed.get(text); if (typeof f !== 'function') return f
    const x = f({ names, types }); return x.t === 'class' ? { err: `${x.v} is a type. This needs a value` } : x.t === 'raw' ? { err: 'This is a method. Call it with ( )' } : x.t === 'fn' ? { later: 1 } : x
  } catch (e) { return e.cs || (e.own ? { err: e.message } : { later: 1 }) }
}
/** What is wrong with C# before any name is looked up: a quote, a bracket or an end that is missing. */
function csWrong(t) {
  if (t.includes('"""')) return ''
  const open = [], pair = { ')': '(', ']': '[', '}': '{' }
  for (let i = 0; i < t.length; i++) {
    const c = t[i], top = open.at(-1)
    if (top === '"' || top === '$"') { if (c === '\\') i++; else if (c === '"') open.pop(); else if (top === '$"' && c === '{') t[i + 1] === '{' ? i++ : open.push('{'); continue }
    if (c === '$' && t[i + 1] === '"') { open.push('$"'); i++ } else if (c === '"') open.push('"')
    else if (c === "'") i += (t.slice(i).match(/^'(\\.|[^'])'/)?.[0].length || 1) - 1
    else if ('([{'.includes(c)) open.push(c)
    else if (pair[c]) { if (top !== pair[c]) return `This bracket closes nothing: ${c}`; open.pop() }
  }
  if (open.length) return open.at(-1).endsWith('"') ? 'A quote is not closed' : `A bracket is not closed: ${open.at(-1)}`
  return /(^|[^+-])[-+*/%=<>&|?:,.]$/.test(t) ? `Something is missing after ${t.match(/[^\w\s]+$/)[0]}` : ''
}
/** The two answers of a ? b : c, when that is the whole expression. */
function twoSides(t) {
  let depth = 0, quote = false, ask = -1
  for (let i = 0; i < t.length; i++) { const c = t[i]; if (c === '"') quote = !quote; if (quote) continue; if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--; else if (!depth && c === '?' && !/[?.[]/.test(t[i + 1] || '') && t[i - 1] !== '?') { if (ask < 0) ask = i } else if (!depth && c === ':' && ask > 0) return [t.slice(ask + 1, i).trim(), t.slice(i + 1).trim()] }
  return null
}
/** One = where a value is asked for sets something, and that is no answer. Object initializers keep theirs. */
function assigned(text) {
  const bare = text.replace(/"(?:\\.|[^"\\])*"/g, q => '"' + '_'.repeat(q.length - 2) + '"'), at = /\bnew\b[^{]*\{/.test(bare) ? -1 : bare.search(/(?<![=!<>])=(?![=>])/), left = at > 0 && text.slice(0, at).match(/[\w.[\]]+\s*$/)?.[0].trim(), right = text.slice(at + 1).match(/^\s*("[^"]*"|-?[\w.]+)/)?.[1]
  return left ? `This is an assignment. ${right ? `Write ${left} == ${right}` : 'Compare with =='}` : ''
}
/** The words of the page itself are no names in C#: one that is typed is as unknown as any other. js: the expression as JavaScript, known: the names it may use. */
function onlyKnown(js, known) {
  const bare = js.replace(/`((?:[^`\\]|\\.)*)`/g, (_, x) => ' ' + [...x.matchAll(/\$\{([^}]*)\}/g)].map(m => m[1]).join(' ; ') + ' ').replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""'), own = new Set([...bare.matchAll(/\(([\w\s,]*)\)\s*=>|(\w+)\s*=>/g)].flatMap(m => (m[1] ?? m[2]).split(',').map(x => x.trim())))
  for (const [, name] of bare.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)/g)) if (!known.includes(name) && !own.has(name) && !/^(Math|true|false|null|new|typeof|in|instanceof|void|function|return|this|const|let|var|if|else|for|while|class|switch|case|default|do|try|catch|throw|delete|with|await|async|yield|import|export|super|extends|enum|static|get|set|of|break|continue)$/.test(name) || /^(get|set|of|async|await|static|this|undefined)$/.test(name) && !known.includes(name) && !own.has(name)) { if (name === 'undefined' || name === 'this') throw new ReferenceError(name + ' is not defined'); let there = false; try { there = new Function(`return typeof ${name} !== 'undefined'`)() } catch { there = false } if (there) throw new ReferenceError(name + ' is not defined') }
}
/** Works out the C# of a field, so a typed expression shows its value or its mistake. */
function work(value, own) {
  const text = value.trim(); if (!text) return {}
  const given = screenNames(); if (given) own = { ...given, ...own }
  const broken = csWrong(text) || assigned(text); if (broken) return { err: broken }
  const like = (name, list) => list.find(n => n !== name && (n.toLowerCase() === name.toLowerCase() || (name.length > 2 && n.toLowerCase().startsWith(name.toLowerCase())) || (name.length > 3 && Math.abs(n.length - name.length) < 3 && [...name].filter((c, k) => n[k] !== c).length < 3)))
  // The columns of a row are known, so a name that is not one of them is a mistake.
  for (const rec of ['row', 'line']) { const cols = own?.[rec]; if (!cols || typeof cols !== 'object') continue; for (const [, col] of text.replace(/(?<!\$)"(?:[^"\\]|\\.)*"/g, '""').matchAll(new RegExp(`\\b${rec}\\??\\.(\\w+)(?!\\w|\\()`, 'g'))) if (!(col in cols)) { const near = like(col, Object.keys(cols)); return { err: `There is no column ${col} here${near ? `. Did you mean ${near}?` : ''}` } } }
  if (/^[\w.]+$/.test(text) && !(own && text.split('.')[0] in own)) { const hit = VARS.find(([n]) => n === text); if (hit) return { now: worthOf(hit), gives: hit[1] } }
  const all = { ...NAMES, ...own }; for (const v of VARS) { const now = worthOf(v), [a, b] = v[0].split('.'), x = { bool: now === 'true', int: Number(now), long: Number(now) }[v[1]] ?? now; if (now === FIRST_VALUES.get(v[0]) || (own && a in own)) continue; if (b) all[a] = { ...all[a], [b]: x }; else all[a] = x }
  // What a list, a number and a text can do is known by its type.
  const x = csEval(text, all, Object.fromEntries(VARS.filter(v => !own || !(v[0].split('.')[0] in own)).map(v => [v[0], v[1]]))), name = x.miss
  if (x.err) return { err: x.err }; if (x.bad || x.later || x.t === 'null' || x.t === 'enum') return {}
  if (!name) return x.t === 'list' ? x.v.some(v => v && typeof v === 'object') ? { now: plural(x.v.length, 'item') } : { now: x.v.join(', '), gives: 'a list' } : x.t === 'rec' ? {} : { now: String(x.v), gives: csWord(x) }
  const rec = ['row', 'line'].find(r => own?.[r] && typeof own[r] === 'object'), col = rec && Object.keys(own[rec]).find(c => c.toLowerCase() === name.toLowerCase()); if (col) return { err: `${col} is a column. Write ${rec}.${col}` }
  if (/^[A-Z]/.test(name) && new RegExp(`\\b${name}\\s*[.(<]`).test(text)) return {}
  const near = [...Object.keys(own || {}), ...VARS.map(v => v[0].split('.')[0])].find(n => n !== name && (n.toLowerCase() === name.toLowerCase() || (name.length > 3 && Math.abs(n.length - name.length) < 3 && [...name].filter((c, k) => n[k] !== c).length < 3)))
  return { err: `There is no variable or parameter called ${name} here${near ? `. Did you mean ${near}?` : ''}` }
}
const nowOf = value => work(value).now
/** A span of time in C#: what it is worth in words, or why it is none. {} when that is known only while it runs. */
function spanNow(value, own, label = 'This') {
  const text = value.trim(), words = ms => { for (const [n, u] of [[864e5, 'd'], [36e5, 'h'], [6e4, 'min'], [1e3, 's']]) if (ms >= n && ms % n === 0) return `${ms / n} ${u}`; return ms >= 1000 ? `${+(ms / 1000).toFixed(1)} s` : `${ms} ms` }, point = t => /^DateTime(Offset)?\.(Now|UtcNow|Today)$/.test(t) || /^window\.(Start|End)$/.test(t), no = what => ({ err: `${label} is a time, such as TimeSpan.FromMinutes(5). ${what}` })
  if (!text) return {}
  const broken = csWrong(text); if (broken) return { err: broken }
  const from = text.match(/^TimeSpan\.From(Milliseconds|Seconds|Minutes|Hours|Days)\((.+)\)$/); if (from) { const got = work(from[2], own); if (got.err) return got; const n = Number(got.now); return got.now === undefined ? {} : Number.isNaN(n) ? no(`${got.now} is not a number`) : { now: words(n * { Milliseconds: 1, Seconds: 1e3, Minutes: 6e4, Hours: 36e5, Days: 864e5 }[from[1]]) } }
  if (text === 'TimeSpan.Zero') return { now: '0 s' }
  if (/^window\.End\s*-\s*window\.Start$/.test(text)) return { now: '1 d' }
  if (point(text)) return no(`${text} is a point in time`)
  const ask = twoSides(text); if (ask) { const cond = work(text.slice(0, text.indexOf('?')), own), sides = ask.map(t => spanNow(t, own, label)); return cond.err ? cond : sides.find(x => x.err) || (cond.now === undefined ? {} : sides[cond.now === 'true' ? 0 : 1]) }
  const got = work(text, own); return got.err ? got : got.now === undefined ? {} : no(`${text.length > 24 ? 'This' : text} is ${/^-?[\d.]+$/.test(got.now) ? 'a number' : /^(true|false)$/.test(got.now) ? 'yes or no' : 'text'}`)
}
/** A condition gives true or false and nothing else. */
const noCondition = (label, got) => /^(Stop when|Only when|Only if|Condition)$/.test(label || '') && got.gives && got.gives !== 'bool' ? /\?$|^null$/.test(got.gives) ? 'This can be null after ?. Write == true behind it' : `A condition must give true or false. This gives ${got.gives}` : ''
/** C# or a name in a setting that takes a number or a time: its value, or why it does not fit. */
function fitNow(o, value) {
  const own = o?.names; if (o?.type === 'time') return spanNow(value, own, o.label)
  const got = work(value, own), odd = !got.err && noCondition(o?.label, got); if (odd) return { err: odd }; if (got.err || got.now === undefined || !/^(int|number)$/.test(o?.type || '')) return got
  const bad = wrongIn(o, got.now); return bad ? { err: `${bad}. This gives ${got.now}` } : got
}
/** Keeps what was typed for a setting, with the value the screen gave it, so another value from the screen wins later. */
const keepField = (id, f) => { const d = DRAWN.get(id); if (d && f.mode === 'fixed' && (d.mode || 'fixed') === 'fixed' && String(f.value) === String(d.value ?? '')) return FIELDS.delete(id); FIELDS.set(id, d ? { ...f, base: String(d.value ?? '') } : f) }
/** Rewrites only the lines under a field, so typing never loses its place. */
function writeUnder(id, f) {
  const at = fieldAt(id); if (!at) return
  at.querySelectorAll('.now,.err').forEach(e => e.remove()); at.classList.toggle('bad', !!f.err); at.classList.toggle('changed', FIELDS.has(id) || at.classList.contains('changed'))
  const html = underField(f), hint = at.querySelector('.hint'); hint ? hint.insertAdjacentHTML('beforebegin', html) : at.insertAdjacentHTML('beforeend', html)
}
function showNow(id, value) {
  const got = fitNow(DRAWN.get(id), value), f = { mode: 'cs', value: value.trim() && value.replace(/^\s+|\s+$/g, ''), now: got.now, from: got.now === undefined ? undefined : fromWords(), err: got.err || '' }
  keepField(id, f); writeUnder(id, f)
}
const mayBe = (id, mode) => { const o = DRAWN.get(id); return !(o?.always && mode !== 'fixed') && !(o?.alwaysCs && mode !== 'cs') }
const tellFixed = id => writeUnder(id, { err: `${DRAWN.get(id)?.label || 'This'} is always ${DRAWN.get(id)?.alwaysCs ? 'C#' : 'fixed'}. ${DRAWN.get(id)?.always || DRAWN.get(id)?.alwaysCs || ''}`.trim() })
/** A fixed time as C# says it: 30 min is TimeSpan.FromMinutes(30). Any other value stays as it is. */
const timeAsCs = (id, value) => { const o = DRAWN.get(id), m = o?.type === 'time' && value.trim().match(/^(\d+(?:\.\d+)?)\s?(ms|s|m|min|h|d)$/); return m ? `TimeSpan.From${{ ms: 'Milliseconds', s: 'Seconds', m: 'Minutes', min: 'Minutes', h: 'Hours', d: 'Days' }[m[2]]}(${m[1]})` : value }
function setMode(mode) {
  const id = fieldId, value = readField(id), was = FIELDS.get(id)?.mode || DRAWN.get(id)?.mode || 'fixed'
  if (mode !== 'reset' && !mayBe(id, mode)) return tellFixed(id)
  if (mode === 'reset') { FIELDS.delete(id); return render() }
  if (mode === 'var') return pickName(app.querySelector(`[data-pick="${CSS.escape(id)}"]`) || fieldAt(id)?.querySelector('.ctl') || fieldAt(id), id, '', true)
  if (mode === was) return
  if (mode === 'cs') { const text = value ? (/^-?\d+(\.\d+)?$/.test(value) || was === 'var' || VARS.some(([n]) => n === value) || timeAsCs(id, value) !== value ? timeAsCs(id, value) : `"${value}"`) : ''; keepField(id, { mode, value: text, err: '' }); if (text) showNow(id, text); render(); return focusCode(id) }
  const now = was === 'fixed' ? value : work(value, DRAWN.get(id)?.names).now ?? VARS.filter(v => v[0] === value).map(worthOf)[0] ?? value.replace(/^\$?"|"$/g, ''); keepField(id, { mode, value: /\b(undefined|NaN|\[object )/.test(String(now)) ? '' : now, now: undefined, err: '' }); render(); const box = fieldAt(id)?.querySelector('input,textarea,select'); box?.focus(); box?.select?.()
}
/** Puts the caret in a C# field: at the end, or after so many letters. */
function focusCode(id, at) {
  const box = app.querySelector(`[data-ce="${CSS.escape(id)}"]`); if (!box) return
  box.focus(); const range = document.createRange(), sel = getSelection(); range.selectNodeContents(box)
  if (at !== undefined) { const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT); let left = at, node; while ((node = walker.nextNode())) { if (left <= node.length) { range.setStart(node, left); break } left -= node.length } range.collapse(true) } else range.collapse(false)
  sel.removeAllRanges(); sel.addRange(range)
}
const beforeCaret = box => { if (box.value !== undefined) return box.value.slice(0, box.selectionStart ?? box.value.length); const sel = getSelection(); if (!sel.rangeCount || !box.contains(sel.anchorNode)) return box.innerText; const r = document.createRange(); r.selectNodeContents(box); r.setEnd(sel.anchorNode, sel.anchorOffset); return r.toString() }

/* The list of names: in a C# field while a word is typed, after @ in any other field, and from the Variable chip. */
let nameList = null
/** kind 'cs' or 'pick'. box: with a line to type in, for lists that were opened by a button. */
const MEMBERS = { text: [['Trim()'], ['ToUpper()'], ['ToLower()'], ['Length', 'int'], ['Substring(0, 3)'], ['Replace("a", "b")'], ['StartsWith("a")', 'bool'], ['EndsWith("a")', 'bool'], ['Contains("a")', 'bool'], ['PadLeft(10)'], ['Split(\',\')', 'list']], date: [['Year', 'int'], ['Month', 'int'], ['Day', 'int'], ['AddDays(1)', ''], ['AddMonths(1)', ''], ['ToString("yyyy-MM-dd")']], number: [['ToString("N0")'], ['ToString("0.00")']], list: [['Count', 'int'], ['First()', 'item'], ['Last()', 'item'], ['Any()', 'bool'], ['Distinct()', 'list'], ['Contains("a")', 'bool']] }
/** What can follow the dot behind a name with a plain value: the usual members of its type, each with what it gives. */
function memberRows(id, q, all) {
  const at = q.lastIndexOf('.'), head = q.slice(0, at), from = at > 0 && all.find(r => r[1] === head); if (!from || all.some(r => r[1].startsWith(head + '.'))) return []
  const kind = /^(n?var)?char|^string|^text/i.test(from[2]) ? 'text' : /^date/i.test(from[2]) ? 'date' : /^(int|long|short|bigint|decimal|double|number)/.test(from[2]) ? 'number' : /^(list|array)/.test(from[2]) ? 'list' : ''
  return (MEMBERS[kind] || []).map(([m, t = 'string']) => { const now = work(`${head}.${m}`, DRAWN.get(id)?.names).now; return [/\(/.test(m) ? 'symbol-method' : 'symbol-field', `${head}.${m}`, t || from[2], now === undefined ? '' : t === 'string' ? `"${now}"` : now] })
}
function nameRows(id, q, kind) {
  const o = DRAWN.get(id), low = q.toLowerCase(), named = namesFor(id), all = kind === 'cs' ? [...named, ...memberRows(id, q, named)] : named, fits = kind === 'cs' ? all : all.filter(r => fitsType(o, r[2]))
  return { rows: fits.filter(r => r[1].toLowerCase().includes(low)).sort((a, b) => b[1].toLowerCase().startsWith(low) - a[1].toLowerCase().startsWith(low)), other: all.filter(r => !fits.includes(r)) }
}
function listHtml() {
  const { id, rows, other, k, kind, q } = nameList, on = rows[k], o = DRAWN.get(id)
  return rows.length ? suggest(rows.map(r => [r[0], r[1], r[3] === '' ? r[2] : `${r[2]} = ${r[3]}`]), k, `${esc(on[1])}, ${esc(on[2])}${kind === 'cs' ? '. Tab or Enter puts it in, Esc closes the list.' : ''}${other.length && kind !== 'cs' ? `<div class="dim" style="margin-top:3px">${esc(o.label)} takes ${o.type === 'time' ? 'a time' : 'a number'}, so ${esc(other.slice(0, 3).map(r => r[1]).join(', '))}${other.length > 3 ? ` and ${other.length - 3} more` : ''} cannot stand here.</div>` : ''}`) : `<div class="sug"><div class="sd" style="border:0;margin:0">${!q && other.length ? `${esc(o.label)} takes ${o.type === 'time' ? 'a time' : 'a number'}. No name here is one. Type = for C#` : `No name has "${esc(q)}" in it.`}</div></div>`
}
function drawList() { const at = floating.querySelector('[data-names]'); at.innerHTML = listHtml(); at.querySelector('.si.on')?.scrollIntoView({ block: 'nearest' }) }
function offer(at, id, q, kind, box) {
  const { rows, other } = nameRows(id, q, kind); if (kind === 'cs' && !rows.length) return closeFloat()
  if (nameList?.id === id && nameList.kind === kind && floating?.isConnected) { Object.assign(nameList, { rows, other, q, k: nameList.q === q ? Math.min(nameList.k, Math.max(0, rows.length - 1)) : 0 }); return drawList() }
  float(at, `${box ? '<div class="filter" style="padding:6px 6px 0"><input class="in" data-pickq placeholder="Type to filter" aria-label="Find a name"></div>' : ''}<div data-names></div>`); nameList = { id, kind, q, rows, other, k: 0, box }; drawList(); placeFloat(at); if (box) floating.querySelector('input').focus()
}
const pickName = (at, id, q, box) => { fieldId = id; offer(at, id, q, 'pick', box) }
function placeFloat(at) { const box = app.getBoundingClientRect(), r = at.getBoundingClientRect(), f = floating.getBoundingClientRect(); floating.style.left = Math.max(6, Math.min(r.left - box.left, box.width - f.width - 8)) + 'px'; floating.style.top = (r.bottom - box.top + f.height + 6 > box.height && r.top - box.top > f.height ? r.top - box.top - f.height - 4 : r.bottom - box.top + 4) + 'px' }
function takeName(name) {
  const { id, kind } = nameList, row = nameList.rows.find(r => r[1] === name), box = fieldAt(id)?.querySelector('.ce') || app.querySelector(`[data-ce="${CSS.escape(id)}"]`)
  if (kind === 'cs' && box) { const before = beforeCaret(box), all = box.innerText.replace(/\n$/, ''), head = before.replace(/[\w.]*$/, name), value = head + all.slice(before.length); closeFloat(); keepField(id, { mode: 'cs', value, err: '' }); showNow(id, value); render(); return focusCode(id, head.length) }
  closeFloat(); keepField(id, { mode: 'var', value: name, now: String(row?.[3] ?? '').replace(/^"|"$/g, ''), from: fromWords(), err: fitNow(DRAWN.get(id), name).err || '' }); render(); app.querySelector(`[data-pick="${CSS.escape(id)}"]`)?.focus()
}
/** The list went away without a choice: a typed @ goes with it. */
function dropAt(id) { const box = fieldAt(id)?.querySelector('[data-fx]'); if (box?.value.startsWith('@')) { const f = FIELDS.get(id); box.value = f && f.mode === 'fixed' ? f.value : DRAWN.get(id)?.value ?? '' } }

/** The field with a fixed value that the cursor came into, and its value while nothing is typed. */
let freshIn = null
document.addEventListener('focusin', event => { const id = event.target.dataset?.fx; if (id && !redrawing) freshIn = { id, value: event.target.value } })
document.addEventListener('input', event => {
  const at = event.target, d = at.dataset || {}
  if (d.into !== undefined && at.tagName !== 'SELECT') return into(at)
  if (d.stay !== undefined && at.tagName !== 'SELECT') return void CHOSEN.set(chosenKey(d.stay), { was: d.was, now: at.value })
  // The first sign = turns the field to C#, here as in a field with a fixed value.
  if (d.pickq !== undefined && nameList && at.value.trimStart().startsWith('=')) { const id = nameList.id, value = at.value.trimStart().slice(1).trimStart(); if (!mayBe(id, 'cs')) { at.value = ''; return tellFixed(id) } const had = FIELDS.get(id); closeFloat(); keepField(id, { mode: 'cs', value, err: '' }); if (value) showNow(id, value); render(); cameIn = { id, was: had && { ...had } }; return focusCode(id) }
  if (d.pickq !== undefined && nameList) return offer(floatFrom || at, nameList.id, at.value.trim().replace(/^@/, ''), nameList.kind)
  if (d.fx) {
    const id = fieldId = d.fx, o = DRAWN.get(id), fresh = freshIn?.id === id ? freshIn.value : undefined; freshIn = null
    // A press puts the cursor behind the value, so = turns to C# wherever it stands when it is the first key in the field.
    if (event.data === '=' && fresh && at.tagName === 'INPUT' && !o?.nomode && mayBe(id, 'cs') && !at.value.trimStart().startsWith('=')) at.value = '=' + fresh
    if (at.value.trimStart().startsWith('=')) {
      if (!mayBe(id, 'cs')) { at.value = at.value.replace(/^\s*=/, ''); return tellFixed(id) }
      const value = timeAsCs(id, at.value.trimStart().slice(1).trimStart()); closeFloat(); keepField(id, { mode: 'cs', value, err: '' }); if (value) showNow(id, value); render(); focusCode(id)
      // The value that stood there is chosen, so that what is typed behind = takes its place.
      if (value && event.data === '=') getSelection().selectAllChildren(app.querySelector(`[data-ce="${CSS.escape(id)}"]`)); return
    }
    if (at.value.startsWith('@')) { if (!mayBe(id, 'var')) { at.value = at.value.slice(1); return tellFixed(id) } return pickName(at, id, at.value.slice(1)) }
    if (nameList) closeFloat()
    // While a number is typed only what can never become right is told. The rest waits until the field is left.
    const err = o ? wrongIn(o, at.value) : '', early = err && ((/^(int|number)$/.test(o.type) && (/[^\d.,\s-]/.test(at.value) || Number(at.value.replace(/,/g, '')) > o.max)) || o.type === 'name'); return writeUnder(id, { ...(early ? { err } : {}), warn: o?.warn })
  }
  if (d.ce) {
    // The sign = that starts C# elsewhere is not part of it here.
    const eq = at.innerText.match(/^\s*=(?![=>])\s*/)?.[0].length; if (eq) { const place = Math.max(0, beforeCaret(at).length - eq); at.textContent = at.innerText.replace(/\n$/, '').slice(eq); const node = at.firstChild; if (node) getSelection().collapse(node, Math.min(place, node.length)) }
    const id = fieldId = d.ce, before = beforeCaret(at), word = before.match(/(?:^|[^\w."])([A-Za-z_][\w.]*)$/)?.[1], quotes = (before.replace(/\\"/g, '').match(/"/g) || []).length % 2, inHole = quotes && /\{[^}"]*$/.test(before)
    showNow(id, at.innerText)
    const typed = event.inputType?.startsWith('insert') ? /[A-Za-z_.]/.test(event.data || '') : !!nameList
    if (word && typed && (!quotes || inHole)) offer(at, id, word, 'cs'); else closeFloat()
    return
  }
  if (at.id === 'note') { if (at.value.trim()) notes[current] = at.value; else delete notes[current]; store.set('notes', notes) }
})
/** The first letter in a file changes it: the tree, its tab and the status bar say so at once. The editor is not drawn again, so the cursor stays. */
let marking = 0
document.addEventListener('input', event => { if (event.target.closest?.('[data-src],[data-plain],[data-ce]')) { clearTimeout(marking); marking = setTimeout(marksNow, 60) } })
function marksNow() {
  const scene = SCENES.get(current), s = scene && holdOf(current); if (!scene || overlaid || overOf(scene, s)) return
  const says = () => REPO_FILES.map(f => f.path + f.git).join(), was = says(); noteWork(scene, s); if (says() === was) return
  const made = document.createElement('div'); made.innerHTML = shell(scene, s); callByNewNames(made)
  for (const part of ['.side', '.status', '.tabs']) { const old = app.querySelector(part), now = made.querySelector(part); if (!old || !now || old.contains(document.activeElement)) continue; const at = [...old.querySelectorAll('[data-keep]')].map(e => [e.dataset.keep, e.scrollTop]); old.innerHTML = now.innerHTML; for (const [k, top] of at) { const e = old.querySelector(`[data-keep="${k}"]`); if (e) e.scrollTop = top } }
}
/** Writes what is typed into the state of the screen, which draws everything that follows from it. */
function into(at) { const s = stateAt(at), key = at.dataset.into; if (at.value) s[key] = at.value; else delete s[key]; SCENES.get(current)?.typed?.(s, key); render() }
document.addEventListener('change', event => {
  const at = event.target, d = at.dataset || {}
  if (redrawing) return
  if (at.id === 'states' && at.value) return visit(current + '?' + at.value)
  if (at.tagName === 'SELECT' && d.into !== undefined) return into(at)
  if (at.tagName === 'SELECT' && d.stay !== undefined) { CHOSEN.set(chosenKey(d.stay), { was: d.was, now: at.value }); return }
  if (d.fsel !== undefined) { keepField(d.fsel, { mode: 'fixed', value: at.value, now: undefined, err: '' }); return laterRender() }
  if (d.fx && !/^[=@]/.test(at.value)) { const o = DRAWN.get(d.fx), value = o?.rows ? at.value : at.value.trim(); keepField(d.fx, { mode: 'fixed', value, now: undefined, err: o ? wrongIn(o, value) : '' }); laterRender() }
})
document.addEventListener('focusout', event => {
  if (redrawing) return
  const id = event.target.dataset?.ce, fx = event.target.dataset?.fx, stays = event.relatedTarget?.closest?.('.pop') === floating && floating
  if (fx && event.target.value?.startsWith?.('@') && !stays && document.hasFocus()) { dropAt(fx); if (nameList?.id === fx) closeFloat() }
  if (id && !stays) { const value = event.target.innerText.replace(/^\s+/, ''); if (event.target.isConnected) event.target.innerHTML = paint(value, 'cs'); if (event.target.isConnected && FIELDS.has(id)) { showNow(id, value); laterRender() } if (nameList?.id === id) closeFloat() }
})
// A press inside a floating list must not take the caret out of the field.
document.addEventListener('mousedown', event => { if (nameList && event.target.closest?.('.pop') === floating && !event.target.matches('input')) event.preventDefault() })

/* ---- clicking ---- */
/** What a button is called, without the letters of the icon font. */
const wordsOf = e => { const copy = e.cloneNode(true); copy.querySelectorAll('.i').forEach(i => i.remove()); return e.getAttribute('aria-label') || copy.textContent.trim().split('\n')[0] || e.title || 'a button without a name' }
document.addEventListener('click', event => {
  if (swallow) { event.preventDefault(); return }
  // Buttons in the list under the bell change that list, not the screen below.
  if (messages && app.contains(event.target)) {
    const inside = event.target.closest('.bellbox'), press = event.target.closest('[data-set]')
    if (inside && press) { for (const part of press.dataset.set.split(';')) { const k = part.indexOf('='); if (part.slice(k + 1)) messages[part.slice(0, k)] = part.slice(k + 1); else delete messages[part.slice(0, k)] } if (!messages.pop) messages = null; if (press.dataset.toast) toast(...press.dataset.toast.split('|')); return render() }
    if (inside && event.target.closest('[data-go],[data-do]')) messages = null
    else if (!inside && !event.target.closest('[data-do^="$bell"],.toasts,.gd,#bar')) { messages = null; if (!event.target.closest('button,[data-go],[data-set],[data-do],[data-menu],[data-tab]')) return render() }
  }
  if (event.target.dataset?.shutover !== undefined || (event.target.classList?.contains('scrim') && overlaid === current && !event.target.closest('.work'))) return closeOver()
  const at = event.target.closest('button,[data-go],[data-set],[data-do],[data-menu],[data-toast],[data-tab]'), inFloat = floating && floating.contains(event.target) && floating, own = inMover(event.target)
  // The side bar over the page folds when something is pressed beside it, and when a row of it leads somewhere.
  if (SIDEBAR.over && !inFloat && app.contains(event.target) && !event.target.closest('.rail,.toasts,.gd')) { const to = event.target.closest('.side.over [data-go],.side.over [data-do^="$peek"],.side.over [data-do^="$open"]'), inside = event.target.closest('.side.over'); if (!inside || to && !event.target.closest('.tw[data-do]')) { SIDEBAR.over = ''; if (!at) return render(); if (!inside) setTimeout(() => app.contains(app.querySelector('.side.over')) && render()) } }
  // A press beside the new name, or beside a question about a file, takes it back.
  if (moving && (moving.rename || moving.ask || moving.$by) && !own && app.contains(event.target)) { moving = null; if (!at) return render(); setTimeout(() => app.contains(at) && render()) }
  if (!at) {
    if (inFloat) return
    if (!event.target.closest('[data-ce],[data-fx]')) closeFloat()
    // A press beside a box that is open closes it, as a menu does.
    const s = SCENES.has(current) && holdOf(current); if (s?.pop && !asking && app.querySelector('.pop') && app.contains(event.target) && !event.target.closest('.pop,.dlg,.toast,input,textarea,select,[contenteditable],label,.gd') && !String(getSelection())) { delete s.pop; render() }
    return
  }
  const d = at.dataset
  if (d.g) return guideClick(d.g)
  if (d.drop) { toasts = toasts.filter(t => String(t.id) !== d.drop); return drawToasts() }
  const said = at.closest('.toast'); if (said && (d.do || d.go || d.set)) toasts = toasts.filter(t => String(t.id) !== said.querySelector('[data-drop]')?.dataset.drop)
  if (d.close) { event.stopPropagation(); return closeDocs(wsOf(SCENES.get(base?.id || current), base?.s), [d.close]) }
  if (d.tab && at.classList.contains('on') && SCENES.get(current)?.back && !base) return SCENES.get(current).back(holdOf(current))
  if (d.tab) return showDoc(wsOf(SCENES.get(base?.id || current), base?.s), d.tab)
  if (d.ws) return goWs(d.ws)
  if (d.why !== undefined && at.getAttribute('aria-disabled')) return
  if (d.submenu !== undefined) return openSub(at, event.detail === 0)
  if (d.tell !== undefined) { if (floatFrom === at) return closeFloat(); return float(at, `<div class="tell" role="note">${esc(d.tell)}</div>`) }
  if (d.mode) { fieldId = d.mode; if (floatFrom === at) return closeFloat(); float(at, MENUS.$mode(d.mode)); if (event.detail === 0) floating?.querySelector('.mi')?.focus(); return }
  if (d.pick) { if (floatFrom === at) return closeFloat(); return pickName(at, d.pick, '', true) }
  if (d.ins !== undefined && inFloat && nameList) return takeName(d.ins)
  if (d.ins !== undefined && fieldId && inFloat) { const held = fieldNow(fieldId), hit = VARS.find(([n]) => n === d.ins); const cs = held.mode === 'cs'; const value = cs ? (held.value || readField(fieldId)).replace(/[\w.]*$/, d.ins) : d.ins; closeFloat(); FIELDS.set(fieldId, { mode: cs ? 'cs' : 'var', value, now: hit && worthOf(hit), from: hit ? fromWords() : undefined, err: '' }); render(); return cs ? focusCode(fieldId) : undefined }
  if (d.menu) { if (floatFrom === at) return closeFloat(); return openMenu(at, d.menu, event.detail === 0) }
  if (inFloat) closeFloat()
  if (d.signs) signNow(...d.signs.split(':'))
  if (d.toast) { const [text, tone] = d.toast.split('|'); toast(text, tone) }
  if (d.set) {
    // A second press on what opened a box closes it.
    const opens = d.set.match(/^pop=([^;]+)$/)?.[1], s = holdOf(current); if (opens && s.pop === opens && !at.closest('.pop')) delete s.pop; else change(d.set, stateAt(at))
    closeFloat(); if (!d.go) return render()
  }
  if (d.do) { const [name, ...rest] = d.do.split(':'), arg = rest.join(':'), run = BUILT[name] || SCENES.get(own ? moving.$by || MOVER : current)?.on?.[name]; if (!run) return toast(`"${name}" is not drawn yet`); if (floatFrom && !inFloat) closeFloat(); if (run(own ? moving : holdOf(current), arg, at) !== true) render(); return }
  if (d.go === 'shell/status?case=worker&pop=worker' && at.closest('.status')) return BUILT.$bell(null, /stop|not/i.test(frameOf().worker) ? 'case=worker&pop=worker' : 'pop=worker'), render()
  if (d.go && d.side && fileNamed(d.side)?.go === d.go) return openFile(d.side)
  if (d.go) return go(beforeOf(d.go))
  if (!d.toast && at.tagName === 'BUTTON' && !at.disabled && app.contains(at)) toast(`Not drawn: ${wordsOf(at)}`)
})
document.addEventListener('auxclick', event => { const tab = event.button === 1 && event.target.closest?.('[data-tab]'); if (tab) { event.preventDefault(); closeDocs(wsOf(SCENES.get(base?.id || current), base?.s), [tab.dataset.tab]) } })
/** Dragging a bar of a timeline: on.moved(s, 'name>number'). On the way on.moving(s, 'name>number') may change what follows it, and gives the text above the bar. */
let barDrag = null
document.addEventListener('pointerdown', event => { const at = event.button === 0 && event.target.closest?.('[data-gdrag]'); if (at) barDrag = { at, x: event.clientX, a: Number(at.dataset.a), to: Number(at.dataset.a), left: at.style.left, gt: at.closest('.gt') } })
document.addEventListener('pointermove', event => { const d = barDrag; if (!d || (!d.on && Math.abs(event.clientX - d.x) < 4)) return; d.on = true; const { from, to, snap } = d.gt.dataset, span = to - from, moved = (event.clientX - d.x) / d.at.parentElement.clientWidth * span; d.to = Math.max(Number(from), Math.min(Number(to), Math.round((d.a + moved) / snap) * snap)); d.at.style.left = (d.to - from) / span * 100 + '%'; const said = SCENES.get(current).on?.moving?.(holdOf(current), `${d.at.dataset.gdrag}>${d.to}`); if (said) d.at.dataset.at = said })
document.addEventListener('pointerup', () => { const d = barDrag; barDrag = null; if (!d?.on) return; swallow = true; setTimeout(() => { swallow = false }); if (d.to !== d.a) SCENES.get(current).on?.moved?.(holdOf(current), `${d.at.dataset.gdrag}>${d.to}`, d.a); render() })
/** Dragging a tab moves it along the row. A line shows where it will stand. */
let tabDrag = null
document.addEventListener('pointerdown', event => { const at = event.button === 0 && !event.target.closest?.('.x') && event.target.closest?.('.tabs .tab[data-tab]'); if (at) tabDrag = { at, x: event.clientX, key: at.dataset.tab } })
document.addEventListener('pointermove', event => {
  if (!tabDrag || (!tabDrag.on && Math.abs(event.clientX - tabDrag.x) < 6)) return
  tabDrag.on = true; tabDrag.at.classList.add('moving'); const all = [...app.querySelectorAll('.tabs .tab[data-tab]')], next = all.find(e => { const r = e.getBoundingClientRect(); return event.clientX < r.left + r.width / 2 })
  tabDrag.to = next ? next.dataset.tab : ''; all.forEach(e => { e.classList.toggle('before', e === next); e.classList.toggle('after', !next && e === all.at(-1)) })
})
document.addEventListener('pointerup', () => {
  const d = tabDrag; tabDrag = null; if (!d?.on) return
  swallow = true; setTimeout(() => { swallow = false }); const ws = wsOf(SCENES.get(base?.id || current), base?.s), list = [...openDocs(ws)], from = list.findIndex(e => e.key === d.key)
  if (from >= 0 && d.to !== d.key) { const [e] = list.splice(from, 1), to = list.findIndex(x => x.key === d.to); list.splice(to < 0 ? list.length : to, 0, e); setDocs(ws, list) }
  render()
})
document.addEventListener('contextmenu', event => { const at = event.target.closest('[data-ctx]'), row = rowAt(event.target); if (row && SCENES.has(current) && !(at && row.contains(at)) && !event.target.closest('input,textarea,[contenteditable]')) { event.preventDefault(); if (event.button === 2 || event.clientX) openRowMenu(row, event.clientX, event.clientY); else openRowMenu(row); return } if (at) { event.preventDefault(); const html = SCENES.has(current) ? menuHtml(at.dataset.ctx) : null, r = at.getBoundingClientRect(), x = event.clientX || r.left + 12, y = event.clientY || r.bottom; if (html) { float({ getBoundingClientRect: () => ({ left: x, right: x, top: y, bottom: y }) }, html); if (event.button !== 2) floating.querySelector('.mi:not(.off)')?.focus() } } })
/** 'Ctrl+Shift+F5' for a key event. Screens list such names in keys: {}. */
const comboOf = e => { const k = e.key === ' ' ? 'Space' : e.key.length === 1 && (e.ctrlKey || e.altKey || e.metaKey) ? e.key.toUpperCase() : e.key; return `${e.ctrlKey || e.metaKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${e.shiftKey && (e.key.length > 1 || e.ctrlKey || e.altKey) ? 'Shift+' : ''}${k}` }
function menuKeys(event) {
  const list = [...(document.activeElement?.closest?.('.menu') || floating.querySelector('.menu')).children].filter(e => e.matches('.mi:not(.off)')), k = list.indexOf(document.activeElement), sub = document.activeElement?.closest?.('.sub'), bars = [...app.querySelectorAll('.title .menu-b')].filter(b => b.offsetWidth), at = bars.indexOf(floatFrom), step = by => { const b = bars[(at + by + bars.length) % bars.length]; openMenu(b, b.dataset.menu, true) }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') list.at(k < 0 ? (event.key === 'ArrowDown' ? 0 : -1) : (k + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length)?.focus()
  else if (event.key === 'Home' || event.key === 'End') list.at(event.key === 'Home' ? 0 : -1)?.focus()
  else if (event.key === 'ArrowRight' && document.activeElement?.dataset?.submenu !== undefined) openSub(document.activeElement, true)
  else if (event.key === 'ArrowLeft' && sub) { const from = subMenu.from; closeSub(); from.focus() }
  else if (/^Arrow(Left|Right)$/.test(event.key) && at >= 0) step(event.key === 'ArrowRight' ? 1 : -1)
  else return false
  event.preventDefault(); return true
}
/** Keys that work on every screen and in every product, after the keys of the screen itself. */
const KEY_PLACES = { 'Ctrl+P': 'shell/search?scope=files', 'Ctrl+Shift+F': 'shell/search?find=1', 'Ctrl+Shift+G': 'shell/git', 'Ctrl+,': 'shell/options', 'Shift+F1': 'shell/options?keys=1' }
/** Shift+F12: who uses the chosen step of load-orders, or else the file in front. */
const usesHere = s => {
  const scene = SCENES.get(current), f = wsOf(scene, s) === 'rune' && fileNamed(docKey(scene, s).split('@')[0]), sel = SEEN(s); if (!f) { toast('No file is open here'); return true }
  if ((f.was || f.path) === 'finance/orders/load-orders.graph' && sel && STEPS_OF_LOAD.has(sel)) { go(`shell/uses?of=${{ clean: 'clean', price: 'price' }[sel] || 'step'}&sel=${sel}`); return true }
  const to = PANELS.usersGo(f); if (to.go) go(to.go); else toast(to.off); return true
}
const STEPS_OF_LOAD = new Set(['last', 'now', 'changed', 'keep', 'clean', 'price', 'load', 'rejects', 'save', 'notify'])
/** The arrow of the pane below, which opens and shuts it on every page. */
const lowerPane = () => app.querySelector('.dock .dt.low .end .ib:last-child') || app.querySelector('.bar.gb [title^="Lower pane"]')
/** Find in the bar of a graph, on a page that has its own box for it: the key presses it, and goes to the box when it is open. */
const findButton = () => app.querySelector('.bar.gb [aria-label^="Find in this graph"]:not([data-set]):not(:disabled)')
BUILT.$findhere = () => { const b = findButton(); if (b?.getAttribute('aria-pressed') === 'true') app.querySelector('[data-into="fq"]')?.focus(); else b?.click(); return true }
const toolsButton = () => app.querySelector('.bar.gb [aria-label^="Tools"]:not(:disabled)')
const keyPlace = combo => combo === 'Alt+ArrowLeft' || combo === 'Alt+ArrowRight' ? () => { walkWay(combo.endsWith('Left') ? -1 : 1); return true } : combo === 'Ctrl+Shift+T' ? () => { openAgain(wsOf(SCENES.get(current))); return true } : combo === 'Shift+F12' ? usesHere : combo === 'Ctrl+Shift+M' || combo === 'Alt+F8' ? s => BUILT.$pane(s, 'problems') : combo === 'Ctrl+J' && lowerPane() ? () => { lowerPane().click(); return true } : combo === 'Ctrl+Alt+X' && toolsButton() ? () => { toolsButton().click(); return true } : KEY_PLACES[combo] ? () => { go(KEY_PLACES[combo]); return true } : combo === 'Ctrl+L' && wsOf(SCENES.get(current)) === 'sql' ? s => BUILT.$plan(s) : /^Alt\+[1-4]$/.test(combo) ? () => { goWs(WS[combo.at(-1) - 1][0]); return true } : null
document.addEventListener('keydown', event => {
  if (!recording || !SCENES.has(current) || ['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) return
  event.preventDefault(); event.stopImmediatePropagation(); if (event.key !== 'Escape') holdOf(current)[recording] = comboOf(event); recording = null; render()
}, true)
/** Arrow keys in a side bar: down from the box above it into the rows, up and down along them, right opens and left closes. */
function treeKeys(event) {
  const row = event.target.closest?.('.side .tr'), box = event.target.dataset?.sidekey; if (event.ctrlKey || event.altKey || event.metaKey || (!row && !(box && event.key === 'ArrowDown'))) return false
  const rows = [...app.querySelectorAll('.side .tr')], k = rows.indexOf(row), open = row?.getAttribute('aria-expanded'), flip = () => (row.querySelector('.tw[data-do]') || row).click()
  if (event.key === 'ArrowDown') rows[k + 1]?.focus()
  else if (event.key === 'ArrowUp') k > 0 ? rows[k - 1].focus() : app.querySelector('.side [data-sidekey]')?.focus()
  else if (event.key === 'Home' || event.key === 'End') rows.at(event.key === 'Home' ? 0 : -1).focus()
  else if (event.key === 'ArrowRight') open === 'false' ? flip() : rows[k + 1]?.focus()
  else if (event.key === 'ArrowLeft') { if (open === 'true') flip(); else { const pad = parseInt(row.style.paddingLeft); rows.slice(0, k).findLast(e => parseInt(e.style.paddingLeft) < pad)?.focus() } }
  else if (row?.dataset.do?.startsWith('$peek:') && ['Enter', ' ', 'F2', 'Delete'].includes(event.key)) { const path = row.dataset.side; peeked = ['', 0]; if (event.key === 'Enter') { if (current === 'shell/explorer' || docKey(SCENES.get(current), holdOf(current)) !== path) openFile(path) } else if (event.key === ' ') BUILT.$peek(holdOf(current), path); else go(`shell/move-rename?${event.key === 'F2' ? 'rename=1' : 'ask=delete'}&what=${path}`) }
  else return false
  event.preventDefault(); return true
}
/** The status bar of a query says where the cursor stands. */
document.addEventListener('selectionchange', () => {
  const at = app?.querySelector('[data-lncol]'), sel = getSelection(), node = sel.focusNode, line = at && (node?.nodeType === 1 ? node : node?.parentElement)?.closest('.code .l'); if (!line) return
  const r = document.createRange(); r.setStart(line, 0); r.setEnd(node, sel.focusOffset); at.textContent = `Ln ${[...line.parentNode.children].indexOf(line) + 1} Col ${r.toString().length + 1}`
})
/** The field with the cursor, and the value it had when the cursor came. */
let cameIn = null
document.addEventListener('focusin', event => { const id = event.target.dataset?.fx || event.target.dataset?.ce; if (id && cameIn?.id !== id) { const f = FIELDS.get(id); cameIn = { id, was: f && { ...f } } } else if (!id && event.target !== document.body) cameIn = null })
/** The first half of a key in two parts, Ctrl+K Ctrl+H. */
let chord = ''
document.addEventListener('keydown', event => {
  const typing = event.target.closest?.('input,textarea,select,[contenteditable]'), combo = comboOf(event), scene = SCENES.get(current)
  if (chord && !/^(Control|Shift|Alt|Meta)$/.test(event.key)) { chord = ''; toasts = toasts.filter(t => !t.chord); drawToasts(); event.preventDefault(); if (combo === 'Ctrl+H') return go('shell/options?keys=1'); return event.key === 'Escape' ? undefined : toast(`Ctrl+K ${combo} does nothing here`) }
  if (scene && combo === 'Ctrl+K' && !scene.keys?.['Ctrl+K'] && !recording) { event.preventDefault(); chord = combo; return toast('Ctrl+K was pressed. Ctrl+H shows the keys that work here', '', { chord: 1 }) }
  if (event.key === 'Escape') {
    if (floating && rowFrom?.isConnected) { closeFloat(); rowFrom.focus(); rowFrom = null; return }
    if (floating) { const from = floatFrom, id = nameList?.kind === 'pick' && nameList.id; closeFloat(); if (id) { dropAt(id); (fieldAt(id)?.querySelector('[data-fx],[data-pick]') || from)?.focus?.() } else if (!typing) from?.focus?.(); return }
    if (planFor) { planFor = ''; return render() } if (asking) { asking = null; return render() } if (messages) { messages = null; return render() } if (moving) { moving = null; return render() }
    const s = scene && holdOf(current)
    if (SIDEBAR.over && app.querySelector('.side.over') && !app.querySelector('.dlg,.pop')) { const from = SIDEBAR.over; SIDEBAR.over = ''; sideTo = from; return render() }
    if (scene && overOf(scene, s)) { if (s.pop && scene.escape !== 'close') { delete s.pop; return render() } return closeOver() }
    if (s?.dlg) { delete s.dlg; return render() } if (s?.new && !s.pop && app.querySelector('.dlg [data-set="new="]')) { delete s.new; return render() } if (scene?.back && !s.pop && !s.ask && !s.rename && !typing) return scene.back(s); if (s?.ask && app.querySelector('.pop,.dlg')) { delete s.ask; return render() } if (s?.pop) { delete s.pop; return render() }
    // Esc in a field takes back what was typed since the cursor came into it, and goes to the canvas.
    if (event.target.dataset?.fx || event.target.dataset?.ce) { const id = event.target.dataset.fx || event.target.dataset.ce, was = cameIn?.id === id ? cameIn.was : undefined; event.target.blur(); if (cameIn?.id === id && JSON.stringify(was) !== JSON.stringify(FIELDS.get(id))) { was ? FIELDS.set(id, was) : FIELDS.delete(id); render() } cameIn = null; return document.activeElement?.blur() }
    if (typing && app.contains(typing)) return typing.blur()
  }
  if (scene && !typing && wsOf(scene, holdOf(current)) === 'rune' && !app.querySelector('.scrim')) {
    if (combo === 'Ctrl+Z' && (!scene.on?.undo || current === 'shell/explorer') && undoMove()) { event.preventDefault(); return render() }
    if (/^Ctrl\+(Y|Shift\+Z)$/.test(combo) && (scene.on?.redo ? scene.on.redo(holdOf(current)) !== false : redoMove())) { event.preventDefault(); return render() }
  }
  if (event.key === 'Enter' && cameIn) setTimeout(() => { const f = cameIn && FIELDS.get(cameIn.id); if (cameIn) cameIn.was = f && { ...f } })
  if (nameList && floating) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); nameList.k = (nameList.k + (event.key === 'ArrowDown' ? 1 : -1) + nameList.rows.length) % Math.max(1, nameList.rows.length); return drawList() }
    if (event.key === 'Tab' || event.key === 'Enter') { event.preventDefault(); return nameList.rows.length ? takeName(nameList.rows[nameList.k][1]) : undefined }
  } else if (floating && typing?.dataset.ce && (event.key === 'Tab' || event.key === 'Enter')) { event.preventDefault(); return floating.querySelector('.si.on')?.click() }
  if (floating?.querySelector('.menu') && !typing && menuKeys(event)) return
  if (typing?.dataset.ce) {
    if (event.ctrlKey && event.code === 'Space') { event.preventDefault(); fieldId = typing.dataset.ce; return offer(typing, fieldId, beforeCaret(typing).match(/[\w.]*$/)[0], 'cs') }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey) { event.preventDefault(); const id = typing.dataset.ce, at = beforeCaret(typing).length; closeFloat(); showNow(id, typing.innerText); render(); return focusCode(id, at) }
  }
  if (event.key === 'Enter' && typing?.dataset.fx && typing.tagName === 'INPUT') { event.preventDefault(); typing.dispatchEvent(new Event('change', { bubbles: true })); return typing.select() }
  if (event.key === 'Enter' && typing?.dataset.enter !== undefined && !event.defaultPrevented) { event.preventDefault(); const [name, ...arg] = typing.dataset.enter.split(':'), run = scene?.on?.[name] || BUILT[name]; if (run?.(holdOf(current), arg.join(':') || typing.value, typing) !== true) render(); return }
  // A dialog is answered first: the search would lie under it.
  if (combo === 'Ctrl+Q' && scene && overlaid !== 'shell/search' && app.querySelector('.dlg')) return event.preventDefault()
  if (combo === 'Ctrl+Q') { event.preventDefault(); return scene && overlaid === 'shell/search' ? closeOver() : go('shell/search') }
  if (combo === 'Ctrl+Enter' && !event.defaultPrevented) { const box = topBox(), at = [...(box || app).querySelectorAll('[data-main]:not(:disabled)')].filter(e => e.offsetWidth && !e.closest('[inert]')).at(box ? 0 : -1) || (box && [...box.querySelectorAll('.btn.pri,.btn.danger')].find(e => e.offsetWidth && !e.disabled)); if (at) { event.preventDefault(); return at.click() } if (box) return event.preventDefault() }
  if (!event.defaultPrevented && treeKeys(event)) return
  if (scene && !event.defaultPrevented && !scene.keys?.[combo] && rowKeys(event, combo)) return
  const cell = event.key === 'Enter' && event.target.closest?.('td.edit'); if (cell) { const row = cell.parentElement, next = event.shiftKey ? row.previousElementSibling : row.nextElementSibling; event.preventDefault(); return next?.children[cell.cellIndex]?.querySelector('input')?.focus() }
  // The menu of what is selected on a canvas opens from the keyboard too, also when the focus is elsewhere.
  if ((combo === 'Shift+F10' || event.key === 'ContextMenu') && !typing && !event.target.closest?.('[data-ctx]:not(.cv)')) { const at = app.querySelector('.cv .sel[data-ctx], .cv .sel>[data-ctx]') || app.querySelector('.cv[data-ctx]'), r = at?.getBoundingClientRect(); if (at) { event.preventDefault(); at.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: at.matches('.cv') ? r.left + r.width / 2 : r.left + 24, clientY: at.matches('.cv') ? r.top + r.height / 3 : r.top + Math.min(r.height, 60) })); return } }
  if (event.key === 'F10' && !event.shiftKey && scene && !scene.keys?.F10 && !typing) { event.preventDefault(); const b = [...app.querySelectorAll('.title .menu-b')].find(x => x.offsetWidth); return openMenu(b, b.dataset.menu, true) }
  if (event.target.matches?.('.fn,.tab') && event.key === 'Enter') return event.target.click()
  // A button of a box, a panel or a pane that has the keyboard is pressed by Enter and Space, whatever these keys do on the page under it.
  if (/^(Enter| )$/.test(event.key) && !event.ctrlKey && event.target.closest?.('.dlg button,.dlg a,.pop button,.panel button,.panel a,.dock button')) return
  // A screen's own keys. In a text box only those that cannot be typed there.
  const key = scene?.keys?.[combo] || (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key.length === 1 || !event.shiftKey) && scene?.keys?.[event.key]) || (scene && keyPlace(combo))
  // The keys of the menus work from a text box too, except those that the box itself uses.
  if (typing && (!/^(Ctrl|Alt|Shift\+F|F\d)/.test(combo) || /^Ctrl\+[ACVX]$/.test(combo))) return
  if (key) { if (floating) closeFloat(); event.preventDefault(); if (key(holdOf(current), event) !== true) render(); return }
  if (scene && !app.querySelector('.scrim')) {
    if (/^(Shift\+)?F6$/.test(combo)) { event.preventDefault(); return nextRegion(event.shiftKey ? -1 : 1) }
    const words = combo === 'Ctrl+C' && String(getSelection()); if (!(typing && /^Ctrl\+[ACVXYZ]$/.test(combo)) && !(typing && !/^(Ctrl|Alt|F\d)/.test(combo)) && !words && /^(Ctrl|Alt|F\d|Insert|Delete)/.test(combo) && !/^F1$|^Ctrl\+(B|0|9|-|=|\+)$/.test(combo) && menuKey(combo, holdOf(current))) { if (floating) closeFloat(); return event.preventDefault() }
  }
  if (scene && combo === 'Ctrl+B') { event.preventDefault(); BUILT.$side(); return render() }
  if (scene && (combo === 'Ctrl+PageDown' || combo === 'Ctrl+PageUp')) { event.preventDefault(); return BUILT.$nexttab(holdOf(current), combo === 'Ctrl+PageDown' ? 1 : -1) }
  const zoomKey = { 'Ctrl+=': '+', 'Ctrl++': '+', 'Ctrl+Shift++': '+', 'Ctrl+-': '-', 'Ctrl+0': '0', 'Ctrl+9': 'fit' }[combo]; if (scene && zoomKey && app.querySelector('.cv[data-cv]')) { event.preventDefault(); BUILT.$zoom(holdOf(current), zoomKey); return render() }
  if (event.ctrlKey || event.metaKey || event.altKey || typing) return
  if (scene && event.key === 'F1') { event.preventDefault(); return go('shell/search?q=>') }
  if (walk && event.key === 'ArrowRight') return guideClick('next')
  if (walk && event.key === 'ArrowLeft') return guideClick('prev')
})

/* ---- the guide ---- */
/** The sentence of a step. Only <b> counts as markup in it. */
const stepText = text => esc(text).replace(/&lt;(\/?)b&gt;/g, '<$1b>')
const inArea = id => [...SCENES.values()].filter(s => s.area === id)
function guideBar() {
  const s = SCENES.get(guideId())
  if (walk) { const step = walk.flow.steps[walk.at], last = walk.at === walk.flow.steps.length - 1; return `<div id="bar" class="gbar flow"><button type="button" data-g="stop">${icon('close', 's')} Leave walk</button><b>${esc(walk.flow.title)}</b><span class="sep"></span><span>${walk.at + 1} of ${walk.flow.steps.length}</span><button type="button" data-g="prev" ${walk.at ? '' : 'disabled'}>Back</button><button type="button" data-g="next" ${last ? 'disabled' : ''}>Next</button><span class="gstep">${stepText(step.do)}</span><button type="button" data-g="drawer" aria-pressed="${drawer}">About this screen</button></div>` }
  const states = s ? Object.entries(s.states) : []
  return `<div id="bar" class="gbar"><button type="button" data-g="home">Mock guide</button>${s ? `<button type="button" data-g="before" aria-label="Previous screen">${icon('chevron-left', 's')}</button><button type="button" data-g="after" aria-label="Next screen">${icon('chevron-right', 's')}</button><b>${esc(AREAS.find(a => a.id === s.area)?.title)}: ${esc(s.title)}</b>${states.length ? `<span class="sep"></span><select id="states" aria-label="Show another state"><option value="">Other states (${states.length})</option>${each(states, ([q, label]) => `<option value="${esc(q)}">${esc(label)}</option>`)}</select>` : ''}<span class="gstep"></span><button type="button" data-g="drawer" aria-pressed="${drawer}">About this screen${notes[guideId()] ? ' · 1 note' : ''}</button>` : `<span class="gstep">A drawing of software that does not exist yet. The yellow bar is not part of Varia.</span><button type="button" data-g="guide/notes">Your notes (${Object.keys(notes).length})</button>`}<button type="button" data-g="theme">${theme === 'dark' ? 'Light' : 'Dark'}</button></div>`
}
const lines = list => `<ul style="list-style:disc;padding-left:18px">${each(list, x => `<li>${x}</li>`)}</ul>`
function guideDrawer(s) {
  const walks = [...FLOWS.values()].filter(f => f.steps.some(x => parse(x.go)[0] === s.id))
  return `<aside class="gd"><div class="row"><h2 class="grow">${esc(s.title)}</h2><button type="button" class="gb" data-g="drawer">Close</button></div><p>${s.about || ''}</p>${s.try ? `<h3>Try</h3>${lines(s.try)}` : ''}${s.vs ? `<h3>How this differs from other tools</h3>${lines(s.vs.map(([tool, theirs, ours]) => `<b>${esc(tool)}:</b> ${esc(theirs)} <b>Here:</b> ${esc(ours)}`))}` : ''}${Object.keys(s.states).length ? `<h3>States</h3>${lines(Object.entries(s.states).map(([q, label]) => `<button type="button" class="l" data-g="state:${esc(q)}">${esc(label)}</button>`))}` : ''}${walks.length ? `<h3>Walks through here</h3>${lines(walks.map(f => `<button type="button" class="l" data-g="walk:${f.id}">${esc(f.title)}</button>`))}` : ''}${s.open?.length ? `<h3>Not decided yet</h3>${lines(s.open)}` : ''}${s.features?.length ? `<h3>Features</h3><p class="dim">${s.features.map(n => `${n} ${esc(FEATURES[n]?.[0] || '')}`).join('; ')}</p>` : ''}${s.docs ? `<h3>Design</h3>${lines(s.docs.map(d => `<a href="../${d}.md" target="_blank" rel="noopener">${d}.md</a>`))}` : ''}<h3>Your note on this screen</h3><textarea id="note" aria-label="Your note" placeholder="What should change here?">${esc(notes[s.id] || '')}</textarea><p class="dim">Kept in this browser. "Your notes" in the guide copies them all as text.</p></aside>`
}
function guideClick(g) {
  const order = [...SCENES.keys()], at = order.indexOf(guideId())
  if (g === 'home' || g.startsWith('guide/')) { walk = null; return go(g) }
  if (g === 'before' || g === 'after') return visit(order[(at + (g === 'after' ? 1 : -1) + order.length) % order.length])
  if (g === 'drawer') { drawer = !drawer; drawGuide(); return settleAll() }
  if (g === 'theme') return BUILT.$theme()
  if (g === 'stop') { walk = null; return render() }
  if (g.startsWith('walk:')) { walk = { flow: FLOWS.get(g.slice(5)), at: 0 }; const step = walk.flow.steps[0]; return visit(step.go.includes('?') ? step.go : step.go + '?') }
  if (g === 'next' || g === 'prev') { const to = walk.at + (g === 'next' ? 1 : -1); if (!walk.flow.steps[to]) return; walk.at = to; const w = walk; walk = null; const step = w.flow.steps[to]; visit(step.go.includes('?') ? step.go : step.go + '?'); walk = w; relive(w); return render() }
  if (g.startsWith('state:')) return visit(guideId() + '?' + g.slice(6))
  if (g.startsWith('go:')) return visit(g.slice(3))
  if (g === 'copy') { const text = Object.entries(notes).map(([id, t]) => `## ${id}\n${t}`).join('\n\n'); navigator.clipboard?.writeText(text).then(() => { g = 'done' }, () => {}); document.getElementById('all')?.select() }
}
function guidePage(id) {
  const nav = `<p class="row wrap" style="margin-top:12px">${each([['home', 'Screens'], ['guide/walks', 'Walks'], ['guide/rules', 'How it should feel'], ['guide/others', 'Compared with other tools'], ['guide/features', 'Features covered'], ['guide/questions', 'Open questions'], ['guide/notes', `Your notes (${Object.keys(notes).length})`]], ([g, label]) => `<button type="button" class="btn" aria-pressed="${g === id}" data-g="${g}">${label}</button>`)}</p>`, a = x => `<button type="button" class="s" data-g="go:${x.id}">${esc(x.title)}</button>`
  const top = (title, text) => `<h1>${title}</h1><p class="lead">${text}</p>${nav}`
  if (id === 'guide/walks') return `<div class="guide">${top('Walks', 'Each walk is one real task from start to end. Press Next, use the arrow keys, or click the outlined thing.')}<div class="areas" style="margin-top:22px">${each([...FLOWS.values()], f => `<div><button type="button" class="s b" data-g="walk:${f.id}">${esc(f.title)}</button><p class="sm dim">${esc(f.who || '')}${f.who ? '. ' : ''}${f.steps.length} steps. ${esc(f.text || '')}</p></div>`)}</div></div>`
  if (id === 'guide/rules') return `<div class="guide">${top('How it should feel', 'The rules every screen follows. A screen that breaks one is a mistake in the mock.')}${grid({ cls: 'wrap roomy', cols: [{ n: 'Rule', w: 260 }, 'What it means', { n: 'See it', w: 190 }], rows: RULES.map(([r, t, to]) => [`<b>${esc(r)}</b>`, esc(t), link(SCENES.get(parse(to)[0])?.title || to, { go: to })]) })}</div>`
  if (id === 'guide/others') return `<div class="guide">${top('Compared with other tools', 'What is slow or hidden elsewhere, and what happens here instead.')}${grid({ cls: 'wrap', cols: [{ n: 'Tool', w: 170 }, 'There', 'Here', { n: 'Screen', w: 190 }], rows: [...SCENES.values()].flatMap(s => (s.vs || []).map(([tool, t, o]) => ({ tool, c: [`<b>${esc(tool)}</b>`, esc(t), esc(o), link(s.title, { go: s.id })] }))).sort((x, y) => x.tool.localeCompare(y.tool)).map(x => x.c) })}</div>`
  if (id === 'guide/features') { const where = {}; for (const s of SCENES.values()) for (const n of s.features || []) (where[n] ??= []).push(s); const wanted = Object.entries(FEATURES).filter(([, [, plan]]) => plan === 'Designed' || plan === 'Extension'), shown = wanted.filter(([n]) => where[n]).length; return `<div class="guide">${top('Features covered', `${shown} of the ${wanted.length} designed features and extensions are on at least one screen. Numbers are those of platform-parity.md.`)}${grid({ cols: [{ n: 'No', w: 50, num: true }, 'Feature', { n: 'Plan', w: 90 }, 'Screens'], cls: 'wrap', rows: wanted.map(([n, [name, plan]]) => ({ tone: where[n] ? '' : 'warn', c: [n, esc(name), plan, where[n] ? where[n].map(s => link(s.title, { go: s.id })).join(', ') : 'Not shown'] })) })}</div>` }
  if (id === 'guide/questions') { const list = [...SCENES.values()].flatMap(s => (s.open || []).map(q => [q, link(s.title, { go: s.id })])); return `<div class="guide">${top('Open questions', 'What nobody has decided yet. What was decided is drawn on the screens and is not listed here.')}${list.length ? grid({ cls: 'wrap roomy', cols: ['Question', { n: 'Screen', w: 220 }], rows: list }) : '<p>Nothing is open.</p>'}</div>` }
  if (id === 'guide/notes') { const text = Object.entries(notes).map(([k, t]) => `## ${SCENES.get(k)?.title || k} (${k})\n${t}`).join('\n\n'); return `<div class="guide">${top('Your notes', 'Write one from "About this screen" on any screen. They stay in this browser. Copy the text below to send them.')}<textarea id="all" class="in mono" rows="22" style="margin-top:16px;display:block" readonly aria-label="All notes">${esc(text || 'No notes yet.')}</textarea></div>` }
  return `<div class="guide">${top('Varia system mock', `${SCENES.size} screens and ${FLOWS.size} walks through SQL Workbench, SSIS Studio, Rune Engine and Rune Operation. Nothing here is built, and every name and number is invented.`)}<div class="areas" style="margin-top:22px">${each(AREAS, x => `<div><h3>${esc(x.title)}</h3><p class="sm dim" style="margin-bottom:5px">${esc(x.text)}</p>${each(inArea(x.id), a)}</div>`)}</div></div>`
}
const RULES = [
  ['Expressions live in the field', 'A small sign at its end opens the choice between Fixed, Variable and C#. The word stands there only for a Variable or C#. Type = to write C# there, @ to pick a variable. Its value now is on the line below.', 'graph/canvas'],
  ['A row says what it is, not what it can do', 'What can be done with it is in the panel and in the menu of a right click. The main action shows on hover, on the chosen row and with the keyboard.', 'jobs/list'],
  ['One filter for a list', 'Up to four choices stand side by side with their counts. More are one button. A choice without results is hidden. Round chips are only for states.', 'jobs/list'],
  ['Red means Production', 'After the title, in the status bar, in a dialog or button that changes it, and where several environments stand together. A tab has a red edge.', 'servers/tree'],
  ['Edit where you look', 'The panel follows the selection. Edits count at once and Ctrl+Z takes them back. No OK, Cancel or Apply.', 'graph/canvas'],
  ['Canvas and text are one file', 'Both are open side by side, and a selection in one shows in the other.', 'graph/text-and-canvas'],
  ['The data is always in reach', 'Wires carry counts and open to rows. Columns show on hover.', 'rows/data-flow'],
  ['Buttons say what they will do', 'With the name of what they act on, and what follows.', 'runs/execution'],
  ['Every no explains itself', 'Why it did not run, why it waits, why a button is off, and who can change that.', 'runs/why'],
  ['Quick from the keyboard', 'Type a step\'s name on the canvas and it is added and wired.', 'graph/add-step'],
  ['A change ripples once', 'When a source gets new columns, one list shows everything affected and fixes it together.', 'rows/source-changed'],
  ['Nothing connects behind your back', 'Opening a file reads only the file.', 'shell/start'],
  ['Quiet and dense', 'Defaults are quiet. What you changed is marked and can be reset.', 'graph/canvas'],
  ['Nothing jumps', 'A notice never moves the canvas, editor or grid. A lasting condition is a chip, a passing one a toast.', 'shell/status'],
  ['State is never colour alone', 'Icon, word and colour go together.', 'insight/overview']
]
// Back and Forward show a screen as it was left. An address that was typed opens its state anew.
addEventListener('popstate', event => {
  const was = TRAIL.get(event.state?.n), hash = decodeURI(location.hash.slice(1)) || 'home'
  // An address that was typed is a place of its own.
  if (!was || (was.s && !SCENES.has(was.id))) { steps++; WAY = [...WAY.slice(0, way + 1), steps]; way = WAY.length - 1; under = null; return visit(hash, false) }
  closeFloat(); leave(); if (was.s) HOLD.set(was.id, was.s); current = was.id; way = Math.max(0, WAY.indexOf(event.state.n)); guideAs = was.as || null; base = was.base || null; under = null; messages = asking = null; DONE.clear(); for (const [k, x] of was.done || []) DONE.set(k, x); clockMin = was.clock || ''; if (was.s?.as) person = was.s.as; render()
})
addEventListener('DOMContentLoaded', () => { app = document.getElementById('app'); theme = store.get('theme') || 'dark'; visit(decodeURI(location.hash.slice(1)) || 'home', false); for (const x of missing) console.error('Missing: ' + x) })
