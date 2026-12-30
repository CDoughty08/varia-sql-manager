import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { activeMenuItem, backendReady, dialogClosed, dialogWindow, dockShell, documentTabs, editorFindWidget, editorText as editorTextOf, editorViewLines, openMenus, paneTab, part, searchBox, sqlEditorGroups, statusBar, themeNotice, toolbar, queryBarButton, queryDatabase, queryServer, toolbarButton, expectEditorShown, editorTextbox, pressToClose, clickToClose } from './fixtures/ui.mjs'
import { glyphConditions, glyphSizes, glyphUse } from '../src/shared/theme/metrics.ts'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'theme-profile-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile }
delete env.ELECTRON_RUN_AS_NODE
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const launchOptions = { args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 }
const themesFolder = join(profile, 'themes'), smokeTheme = join(themesFolder, 'smoke.json'), appearanceFile = join(profile, 'appearance.json')
const canonical = /^#[0-9a-f]{6}([0-9a-f]{2})?$/
const sql = "SELECT COUNT((42)) AS answer, N'theme' AS label; -- survives a theme switch"
let application
let page
const failures = []
const watchdog = setTimeout(() => { console.error('Theme suite exceeded its time limit.'); application?.process()?.kill(); process.exitCode = 1 }, 180000)

async function launch(options = {}) {
  application = await electron.launch({ ...launchOptions, ...options })
  page = await application.firstWindow()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page)).toBeVisible({ timeout: 30000 })
  await expectEditorShown(page)
}
// Unsaved queries make a normal exit ask first; answer Don't Save.
async function close() {
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await application.close()
}
// Every theme change rebuilds the application menu, so items are looked up afresh for each click.
async function menu(id) {
  await application.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu().getMenuItemById(itemId)
    if (!item) throw new Error('Menu item missing: ' + itemId)
    item.click()
  }, id)
}
const menuItem = id => application.evaluate(({ Menu }, itemId) => {
  const item = Menu.getApplicationMenu().getMenuItemById(itemId)
  return item ? { label: item.label, checked: item.checked, enabled: item.enabled } : null
}, id)
const variable = key => page.evaluate(name => getComputedStyle(document.documentElement).getPropertyValue(name).trim(), '--varia-' + key.replaceAll('.', '-'))
const variables = keys => Promise.all(keys.map(variable))
const native = () => application.evaluate(({ BrowserWindow, nativeTheme }) => ({ source: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors, background: BrowserWindow.getAllWindows()[0].getBackgroundColor().toLowerCase() }))
const backgroundOf = selector => page.locator(selector).first().evaluate(element => getComputedStyle(element).backgroundColor)
const editorText = () => editorTextOf(page)
const themeState = () => page.evaluate(async () => (await window.varia.getThemeState()).value)
// Dockview draws the dock tab focus ring on ::after; programmatic focus counts as keyboard focus here.
// A key press first: Chromium shows a focus ring for programmatic focus only after keyboard input, not after the clicks
// that moved panels through their ⋯ menus.
const dockTabFocusRing = async () => { await page.keyboard.press('Shift'); return page.locator('.dv-tab').first().evaluate(tab => { tab.focus(); return [tab.matches(':focus-visible'), getComputedStyle(tab, '::after').outlineColor] }) }
// The neutral status bar shares Object Explorer's fill; without a connection color its own top line sets it apart.
const statusBarEdge = () => statusBar(page).evaluate(bar => { const style = getComputedStyle(bar); return `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}` })
const contextMenuBorder = () => openMenus(page).evaluate(menu => { const style = getComputedStyle(menu); return `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}` })
// A theme color as the browser resolves it, to compare with computed styles.
const colorOf = key => page.evaluate(name => {
  const probe = document.body.appendChild(document.createElement('div'))
  probe.style.background = `var(${name})`
  const color = getComputedStyle(probe).backgroundColor
  probe.remove()
  return color
}, '--varia-' + key.replaceAll('.', '-'))
// CI keeps screenshots only as artifacts, so a failure also logs the themes folder, the published theme state, and the
// native menu's theme items.
async function diagnostics() {
  const state = await themeState().catch(reason => ({ error: String(reason) }))
  const menuIds = await application?.evaluate(({ Menu }) => {
    const ids = []
    const visit = menu => { for (const item of menu?.items ?? []) { if (item.id?.startsWith('theme.')) ids.push(`${item.id}${item.checked ? ' [checked]' : ''}${item.enabled ? '' : ' [disabled]'}`); visit(item.submenu) } }
    visit(Menu.getApplicationMenu())
    return ids
  }).catch(reason => String(reason))
  return {
    files: await readdir(themesFolder).catch(reason => String(reason)), preference: state?.preference, revision: state?.revision, notice: state?.notice,
    themes: state?.themes?.map(theme => `${theme.id} (${theme.source}, ${theme.types?.join('/')}${theme.usable ? '' : ', unusable'})`), problems: state?.problems, error: state?.error, menu: menuIds
  }
}
// expect.poll does not retry a callback that throws, and appearance.json appears only after the first choice.
const appearance = () => readFile(appearanceFile, 'utf8').then(JSON.parse, () => null)
const lightKeys = ['editor.background', 'foreground', 'button.background', 'titleBar.activeBackground', 'connection.red']
// Monaco paints matched brackets by depth over the token colors; the outer and inner parentheses of COUNT((42)).
const bracketColors = () => page.evaluate(() => [0, 1].map(level => {
  const bracket = document.querySelector('.monaco-editor .view-lines .bracket-highlighting-' + level)
  return bracket && getComputedStyle(bracket).color
}))

try {
  await launch()
  // A fresh profile paints Varia Dark's graphite and drives the native chrome before the first paint.
  expect(await variable('editor.background')).toBe('#16181d')
  expect(await backgroundOf('.monaco-editor')).toBe('rgb(22, 24, 29)')
  expect(await native()).toMatchObject({ source: 'dark', background: '#16181d' })
  expect(await dockShell(page)).toEqual({ themes: ['dockview-theme-dark'], varia: true })
  expect(await page.evaluate(() => [document.documentElement.style.colorScheme, document.documentElement.dataset.themeType])).toEqual(['dark', 'dark'])
  await expect(themeNotice(page)).toHaveCount(0)
  await expect(statusBar(page)).toHaveAttribute('data-state', 'disconnected')
  // The header's search box has its own colours (commandCenter.*) on the title bar's.
  expect(await searchBox(page).evaluate(box => { const style = getComputedStyle(box); return [style.backgroundColor, style.color] })).toEqual([await colorOf('commandCenter.background'), await colorOf('commandCenter.foreground')])
  // Hovered, the search box takes its own hover fill, and a primary button (Execute) keeps its text colour: the plain
  // hover rule would give it the secondary buttons' hover text.
  const paint = locator => locator.evaluate(element => { const style = getComputedStyle(element); return [style.backgroundColor, style.color] })
  await searchBox(page).hover()
  expect(await paint(searchBox(page))).toEqual([await colorOf('commandCenter.activeBackground'), await colorOf('commandCenter.foreground')])
  const execute = queryBarButton(page, 'Execute')
  await expect(execute).toBeEnabled()
  await execute.hover()
  expect(await paint(execute)).toEqual([await colorOf('button.hoverBackground'), await colorOf('button.foreground')])
  await page.mouse.move(0, 500)
  // The query bar's lists have the pill's opaque fill and the input text colour: Chromium draws an open list's options on
  // the list's background, and a transparent one left Dark's light text on white.
  const listsPainted = async () => [await paint(queryServer(page)), await paint(queryDatabase(page))]
  const inputPaint = async () => [await colorOf('input.background'), await colorOf('input.foreground')]
  expect(await listsPainted()).toEqual([await inputPaint(), await inputPaint()])
  console.log('Theme checks: fresh profile paints Varia Dark in CSS, Monaco, Dockview, and the native window.')

  // The metric tokens resolve, no workbench text is under the 11 px floor, and smoke runs start with reduced motion.
  expect(await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement)
    // The production stylesheet is minified, which may spell a zero duration 0s rather than the source's 0ms.
    const fast = style.getPropertyValue('--varia-motion-fast').trim()
    return { xs: style.getPropertyValue('--varia-size-xs').trim(), fastZero: /^0m?s$/.test(fast), reduced: matchMedia('(prefers-reduced-motion: reduce)').matches }
  })).toEqual({ xs: '11px', fastZero: true, reduced: true })
  expect(await statusBar(page).evaluate(element => [getComputedStyle(element).fontSize, element.getBoundingClientRect().height])).toEqual(['11px', 24])
  expect(await statusBarEdge()).toBe('1px solid rgb(38, 42, 49)')
  expect(await page.evaluate(() => [...document.querySelectorAll('body *')].filter(element => !element.closest('.monaco-editor') && [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.nodeValue.trim())
    && parseFloat(getComputedStyle(element).fontSize) < 11).map(element => element.className || element.tagName))).toEqual([])
  // Monaco's codicon spinners (the query status bar's, the tree's Loading rows) stop too, not only Varia's own.
  const spinners = () => page.evaluate(hosts => Object.fromEntries([['status', hosts[0], 'codicon codicon-loading codicon-modifier-spin'], ['tree', hosts[1], 'codicon codicon-loading']].map(([name, host, icon]) => {
    const probe = document.body.appendChild(document.createElement('span'))
    probe.className = host.slice(1)
    const glyph = probe.appendChild(document.createElement('span'))
    glyph.className = icon
    const animation = getComputedStyle(glyph).animationName
    probe.remove()
    return [name, animation]
  })), [part.queryState, part.explorerIcon])
  expect(await spinners()).toEqual({ status: 'none', tree: 'none' })
  console.log('Theme checks: metric tokens apply, with no text under 11 px and no spinner turning under reduced motion.')

  // The font stacks apply, and where Windows has the fonts, the first family is the one drawn: Chromium falls back
  // silently when a family name does not match (Windows 11's variable font matches only as 'Segoe UI Variable Text').
  const fonts = await page.evaluate(() => {
    const context = document.createElement('canvas').getContext('2d')
    const width = family => { context.font = `13px ${family}`; return context.measureText('Object Explorer: 0123456789 Wwi').width }
    const stack = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    const view = document.querySelector('.monaco-editor .view-lines'), editor = getComputedStyle(view)
    return {
      body: getComputedStyle(document.body).fontFamily, ui: width(stack('--varia-font-ui')), variable: width("'Segoe UI Variable Text', monospace"), segoe: width("'Segoe UI', monospace"), monospace: width('monospace'),
      mono: width(stack('--varia-font-mono')), cascadia: width("'Cascadia Mono', serif"), consolas: width('Consolas, serif'), serif: width('serif'),
      editor: [editor.fontSize, editor.fontFeatureSettings]
    }
  })
  expect(fonts.body.startsWith('"Segoe UI Variable Text", "Segoe UI", ')).toBe(true)
  // Monaco turns ligatures off with font-feature-settings, so Cascadia Code draws <= and <> as two glyphs; 13 px is the default size.
  expect(fonts.editor[0]).toBe('13px')
  expect(fonts.editor[1]).toMatch(/"liga" (?:0|off)/)
  expect(fonts.editor[1]).toMatch(/"calt" (?:0|off)/)
  if (process.platform === 'win32') {
    const windowsFonts = join(process.env.SystemRoot ?? 'C:\\Windows', 'Fonts'), has = file => readdir(windowsFonts).then(names => names.some(name => name.toLowerCase() === file), () => false)
    if (await has('seguivar.ttf')) {
      expect(fonts.variable).not.toBe(fonts.monospace)
      expect([fonts.ui === fonts.variable, fonts.ui === fonts.segoe]).toEqual([true, false])
    }
    if (await has('cascadiamono.ttf')) expect([fonts.mono === fonts.cascadia, fonts.mono === fonts.consolas, fonts.cascadia === fonts.serif]).toEqual([true, false, false])
  }
  // Icons come from the registry: Varia's SVGs and codicons share the 16 px grid, and a document tab keeps its kind icon.
  const activeTabContrastCheck = async () => {
    const contrastOfActiveTab = () => page.evaluate(p => {
      const parseRgb = value => {
        const match = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
        if (!match) return [0, 0, 0, 1]
        return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])]
      }
      const mixOver = (fg, bg) => {
        const a = fg[3]
        return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1]
      }
      const luminance = ([r, g, b]) => {
        const chan = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
        return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b)
      }
      const tab = document.querySelector(p.sqlActiveTab)
      const name = tab?.querySelector(p.tabName)
      if (!tab || !name) return 0
      const base = parseRgb(getComputedStyle(tab).backgroundColor)
      const beforeStyle = getComputedStyle(tab, '::before')
      const beforeColor = parseRgb(beforeStyle.backgroundColor)
      const wash = [beforeColor[0], beforeColor[1], beforeColor[2], beforeColor[3] * Number(beforeStyle.opacity || 0)]
      const surface = mixOver(wash, base)
      const fg = parseRgb(getComputedStyle(name).color)
      const l1 = luminance(fg), l2 = luminance(surface)
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }, part)
    await expect(sqlEditorGroups(page)).toHaveAttribute('data-tab-style', 'abCombined')
    for (const washPct of [0, 30]) {
      expect(await page.evaluate(pct => window.varia.updateSettings({ 'textEditor.editorTab.activeWashOpacity': pct }), washPct)).toMatchObject({ ok: true })
      await expect.poll(contrastOfActiveTab).toBeGreaterThanOrEqual(4.5)
    }
    expect(await page.evaluate(() => window.varia.updateSettings({ 'textEditor.editorTab.activeWashOpacity': null }))).toMatchObject({ ok: true })
  }
  await activeTabContrastCheck()
  const icons = await page.evaluate(p => {
    const box = element => { const rect = element?.getBoundingClientRect(); return rect && [rect.width, rect.height] }
    const brand = document.querySelector(p.titleBarBrand + ' [data-icon]'), tab = document.querySelector(p.documentTabs + ' ' + p.tabIcon)
    return { brand: [brand?.tagName.toLowerCase(), brand?.dataset.icon, box(brand), brand && getComputedStyle(brand.querySelector('path')).strokeLinecap], tab: [tab?.dataset.icon, box(tab), tab?.closest('[role="tab"]')?.querySelector(p.tabName)?.textContent] }
  }, part)
  expect(icons).toEqual({ brand: ['svg', 'varia', [16, 16], 'round'], tab: ['query-tsql', [16, 16], expect.stringMatching(/^SQLQuery\d+\.sql$/)] })
  // Under forced colours an svg keeps a colour set on itself (Chromium's preserve-parent-color), so the tab's kind icon
  // would stay the theme's pale amber on the system's Canvas; it takes the tab text's system colour instead.
  await page.emulateMedia({ forcedColors: 'active' })
  const forcedTab = await documentTabs(page).getByRole('tab').first().evaluate((tab, p) => [getComputedStyle(tab.querySelector(p.tabIcon + ' path')).stroke, getComputedStyle(tab.querySelector(p.tabName)).color], part)
  await page.emulateMedia({ forcedColors: null })
  expect(forcedTab[0]).toBe(forcedTab[1])
  // Every glyph size rule wins over Monaco's codicon.css (16px/1 codicon), so each icon glyphUse names is drawn at its size.
  const glyphs = await page.evaluate(({ use, conditions }) => Object.fromEntries(Object.entries(use).flatMap(([name, selectors]) => selectors.map(selector => {
    // A probe that matches the selector (class compounds joined by descendant or child combinators): Icon.tsx draws a
    // codicon as a span with the codicon classes, and Varia's own icons as an svg.icon.
    const compounds = selector.split(/\s*>\s*|\s+/)
    let parent = document.body, root
    const condition = conditions[selector]
    if (condition) {
      root = document.body.appendChild(document.createElement('div'))
      root.className = condition.container.slice(1)
      // Container queries use the content box, independent of the query bar's padding and border.
      root.style.boxSizing = 'content-box'
      root.style.width = `${condition.maxWidth}px`
      parent = root
    }
    compounds.forEach((compound, index) => {
      const classes = compound.split('.').filter(Boolean), svg = classes.includes('icon'), last = index === compounds.length - 1
      const element = parent.appendChild(svg ? document.createElementNS('http://www.w3.org/2000/svg', 'svg') : document.createElement('span'))
      element.setAttribute('class', [...classes, ...last && !svg ? ['codicon', 'codicon-close'] : []].join(' '))
      root ??= element
      parent = element
    })
    const sizes = [getComputedStyle(parent).fontSize]
    if (condition) {
      root.style.width = `${condition.maxWidth + 1}px`
      sizes.push(getComputedStyle(parent).fontSize)
    }
    root.remove()
    return [selector, `${name} ${sizes.join('/')}`]
  }))), { use: glyphUse, conditions: glyphConditions })
  expect(glyphs).toEqual(Object.fromEntries(Object.entries(glyphUse).flatMap(([name, selectors]) => selectors.map(selector => {
    const condition = glyphConditions[selector]
    return [selector, `${name} ${glyphSizes[name].px}px` + (condition ? `/${glyphSizes[condition.outside].px}px` : '')]
  }))))
  console.log('Theme checks: the font stacks are the ones drawn, the editor has no ligatures, and icons sit on the 16 px grid.')

  // Panels alone in their group hide their dock tabs; Window › Panel Tabs shows them, for the focus ring checks here and below.
  await menu('window.togglePanelTabs')
  await expect(paneTab(page, 'explorer')).toBeVisible()
  expect(await dockTabFocusRing()).toEqual([true, 'rgb(143, 156, 255)'])
  // The editor's context menu is the workbench's: its border and highlighted item use the menu colors.
  await editorViewLines(page).click({ button: 'right' })
  await expect(openMenus(page)).toBeVisible()
  expect(await contextMenuBorder()).toBe('1px solid rgb(58, 64, 77)')
  await page.keyboard.press('ArrowDown')
  await expect(activeMenuItem(page)).toBeFocused()
  expect(await activeMenuItem(page).evaluate(item => getComputedStyle(item).backgroundColor)).toBe(await colorOf('menu.selectionBackground'))
  await page.keyboard.press('Escape')
  await expect(openMenus(page)).toHaveCount(0)
  // The find and hover widgets take their shadow from --vscode-shadow-lg, which standalone Monaco leaves undefined too.
  await editorTextbox(page).focus()
  await page.keyboard.press('Control+F')
  const findWidget = editorFindWidget(page)
  await expect(findWidget).toHaveClass(/\bvisible\b/)
  expect(await findWidget.evaluate(element => getComputedStyle(element).boxShadow)).toBe('rgba(0, 0, 0, 0.52) 0px 0px 12px 0px')
  await page.keyboard.press('Escape')
  // Monaco keeps the closed widget in the layout, so its class says whether it is open.
  await expect(findWidget).not.toHaveClass(/\bvisible\b/)
  console.log('Theme checks: dock tab focus rings, the editor context menu border, and the find widget shadow use the theme colors.')

  await editorTextbox(page).focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(sql)
  // Monaco renders spaces as no-break spaces.
  await expect.poll(editorText).toContain('SELECT\u00a0COUNT((42))')
  const typed = await editorText()
  await expect.poll(bracketColors).toEqual(['rgb(220, 192, 106)', 'rgb(205, 159, 240)'])
  await page.screenshot({ path: resolve('artifacts', 'theme-dark.png') })
  await page.evaluate(() => { window.__themeSentinel = 1 })
  if (process.platform !== 'darwin') await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0], original = window.setTitleBarOverlay.bind(window)
    globalThis.themeOverlays = []
    window.setTitleBarOverlay = options => { globalThis.themeOverlays.push(options); return original(options) }
  })
  await menu('theme.mode.light')
  await expect.poll(() => variables(lightKeys)).toEqual(['#ffffff', '#1c1f26', '#4453d0', '#f7f8fa', '#c42b3c'])
  await expect.poll(() => backgroundOf('.monaco-editor')).toBe('rgb(255, 255, 255)')
  expect(await dockShell(page)).toEqual({ themes: ['dockview-theme-light'], varia: true })
  expect(await page.evaluate(() => [document.documentElement.style.colorScheme, document.documentElement.dataset.themeType])).toEqual(['light', 'light'])
  await expect.poll(native).toMatchObject({ source: 'light', background: '#ffffff' })
  if (process.platform !== 'darwin') expect(await application.evaluate(() => globalThis.themeOverlays.at(-1))).toEqual({ color: '#f7f8fa', symbolColor: '#1c1f26', height: 39 })
  await expect.poll(async () => (await appearance())?.mode).toBe('light')
  expect(await page.evaluate(() => window.__themeSentinel)).toBe(1)
  expect(await editorText()).toBe(typed)
  expect(await menuItem('theme.mode.light')).toMatchObject({ checked: true })
  expect(await dockTabFocusRing()).toEqual([true, 'rgb(68, 83, 208)'])
  await expect.poll(bracketColors).toEqual(['rgb(122, 92, 0)', 'rgb(131, 56, 180)'])
  expect(await statusBarEdge()).toBe('1px solid rgb(227, 230, 235)')
  expect(await listsPainted()).toEqual([await inputPaint(), await inputPaint()])
  await activeTabContrastCheck()
  await page.screenshot({ path: resolve('artifacts', 'theme-light.png') })
  console.log('Theme checks: switching to Light updates CSS, Monaco, Dockview, native chrome, and the preference without a reload.')

  await mkdir(themesFolder, { recursive: true })
  await writeFile(smokeTheme, JSON.stringify({ kind: 'varia-color-theme', version: 1, name: 'Smoke', type: 'dark', palette: { accent: '#ffb000' } }))
  await menu('theme.reload')
  await expect.poll(() => menuItem('theme.dark.smoke')).toMatchObject({ label: 'Smoke', enabled: true })
  await menu('theme.dark.smoke')
  // A Dark-list choice while the mode is Light switches the mode too.
  await expect.poll(() => variables(['button.background', 'tab.activeBorderTop', 'editor.background'])).toEqual(['#ffb000', '#ffb000', '#16181d'])
  await expect.poll(native).toMatchObject({ source: 'dark', background: '#16181d' })
  await expect.poll(appearance).toEqual({ version: 1, mode: 'dark', darkTheme: 'smoke', lightTheme: 'varia-light' })
  await expect(themeNotice(page)).toHaveCount(0)

  // Theme values never reach CSS as text: the grammar drops this entry and the default accent is used.
  await writeFile(smokeTheme, '{ "kind": "varia-color-theme", "version": 1, "name": "Smoke", "type": "dark", "palette": { "accent": "red;}body{display:none" } }')
  await menu('theme.reload')
  const notice = themeNotice(page).and(page.getByRole('status'))
  await expect(notice).toContainText('smoke.json /palette/accent')
  await expect(notice).toContainText('Reloaded 1 theme; 1 has problems.')
  await expect.poll(() => variable('button.background')).toBe('#8f9cff')
  const applied = await page.evaluate(() => [...document.documentElement.style].filter(name => name.startsWith('--varia-')).map(name => [name, document.documentElement.style.getPropertyValue(name)]))
  expect(applied).toHaveLength(Object.keys((await themeState()).active.colors).length)
  expect(applied.filter(([, value]) => !canonical.test(value))).toEqual([])
  await expect(page.locator('body')).toBeVisible()
  expect(await page.evaluate(() => getComputedStyle(document.body).display)).not.toBe('none')
  // The button's own failure is shown once, under the notice, and does not also become the notice.
  await application.evaluate(({ shell }) => { shell.openPath = async () => 'No application is registered' })
  await notice.getByRole('button', { name: 'Open Themes Folder', exact: true }).click()
  await expect(notice).toContainText('The themes folder could not be opened: No application is registered')
  expect((await notice.innerText()).split('could not be opened').length - 1).toBe(1)
  expect((await themeState()).notice).toBe('Reloaded 1 theme; 1 has problems.')
  // A later notice, even one with the same text, starts without that failure.
  const reported = (await themeState()).noticeId
  await menu('theme.reload')
  await expect.poll(async () => (await themeState()).noticeId).toBeGreaterThan(reported)
  await expect(notice).toContainText('Reloaded 1 theme; 1 has problems.')
  await expect(notice).not.toContainText('could not be opened')
  await application.evaluate(({ shell }) => { shell.openPath = async path => { globalThis.openedThemes = path; return '' } })
  await notice.getByRole('button', { name: 'Open Themes Folder', exact: true }).click()
  await expect.poll(() => application.evaluate(() => globalThis.openedThemes)).toBe(themesFolder)
  await notice.getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(themeNotice(page)).toHaveCount(0)
  // Dismissing hides that notice, not its text: reloading again reports again.
  await menu('theme.reload')
  await expect(notice).toContainText('Reloaded 1 theme; 1 has problems.')
  await notice.getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(themeNotice(page)).toHaveCount(0)
  await toolbarButton(page, 'New query').click()
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(2)
  expect((await page.evaluate(() => window.varia.health())).ok).toBe(true)
  console.log('Theme checks: custom themes load and switch, and an injection attempt only warns.')

  // A selected theme that breaks falls back for the session; the file and the preference stay for a later fix.
  const broken = '{ "kind": "varia-color-theme", "version": 1, "name": "Smoke", '
  await writeFile(smokeTheme, broken)
  await close()
  await launch({ motion: true })
  // Without the smoke runs' reduced motion, a hovered button and menus take the 80 and 120 ms of the motion tokens, and the
  // spinners turn, even when the system asks for reduced motion: Varia follows it only with Reduce motion when the system asks.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await toolbar(page).locator('button:not(:disabled)').first().hover()
  const motion = () => page.evaluate(menuClass => {
    const probe = document.body.appendChild(document.createElement('div'))
    probe.className = menuClass.slice(1)
    const menu = getComputedStyle(probe).animationDuration
    probe.remove()
    return { button: getComputedStyle(document.querySelector('button:hover')).transitionDuration, menu }
  }, part.menu)
  const moving = { button: '0.08s, 0.08s, 0.08s', menu: '0.12s' }, still = { button: '0s, 0s, 0s', menu: '0s' }
  expect(await motion()).toEqual(moving)
  expect(await spinners()).toEqual({ status: 'codicon-spin', tree: 'codicon-spin' })
  // With the setting on, the system's request stops them at once, and only while the system asks.
  expect(await page.evaluate(() => window.varia.updateSettings({ 'environment.reduceMotionWithSystem': true }))).toMatchObject({ ok: true })
  await expect.poll(motion).toEqual(still)
  expect(await spinners()).toEqual({ status: 'none', tree: 'none' })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect.poll(motion).toEqual(moving)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(motion).toEqual(still)
  expect(await page.evaluate(() => window.varia.updateSettings({ 'environment.reduceMotionWithSystem': null }))).toMatchObject({ ok: true })
  await expect.poll(motion).toEqual(moving)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.mouse.move(0, 0)
  // Only hover fades: a tree row moved to with the keys, the current dialog page and a menu-bar button opened from the
  // keyboard take their colours at once, as in SSMS. A row given a transition of its own shows that this would see one.
  const states = await page.evaluate(p => {
    const element = (parent, tag, className, attributes = {}) => {
      const child = parent.appendChild(document.createElement(tag))
      if (className) child.className = className
      for (const [name, value] of Object.entries(attributes)) child.setAttribute(name, value)
      return child
    }
    const colour = key => { const probe = element(document.body, 'div', '', { style: `background: var(--varia-${key})` }); const value = getComputedStyle(probe).backgroundColor; probe.remove(); return value }
    const host = element(document.body, 'div', '', { style: 'position: fixed; right: 0; bottom: 0; width: 240px' })
    const tree = element(host, 'div', p.explorerTreeView.slice(1), { tabindex: '-1', style: 'height: 80px' })
    const [first, second, control] = ['0', '22px', '44px'].map((top, index) => element(tree, 'div', p.explorerRow.slice(1), { role: 'treeitem', 'aria-selected': String(index === 0), style: `top: ${top}${index === 2 ? '; transition: background-color 1s' : ''}` }))
    const current = element(element(host, 'div', p.dialogPages.slice(1)), 'button', '', { type: 'button' })
    const menu = element(element(host, 'div', p.titleBarMenus.slice(1)), 'button', '', { type: 'button' })
    tree.focus()
    for (const target of [first, second, control, current, menu]) getComputedStyle(target).backgroundColor
    first.setAttribute('aria-selected', 'false')
    second.setAttribute('aria-selected', 'true')
    control.setAttribute('aria-selected', 'true')
    current.setAttribute('aria-current', 'page')
    menu.setAttribute('aria-expanded', 'true')
    const now = target => getComputedStyle(target).backgroundColor
    const selected = colour(tree.matches(':focus') ? 'list-activeSelectionBackground' : 'list-inactiveSelectionBackground')
    const result = {
      selected: now(second) === selected, deselected: now(first) === now(tree), page: now(current) === colour('list-inactiveSelectionBackground'),
      menu: now(menu) === colour('menubar-selectionBackground'), control: now(control) !== selected
    }
    host.remove()
    return result
  }, part)
  expect(states).toEqual({ selected: true, deselected: true, page: true, menu: true, control: true })
  console.log('Theme checks: motion is 80 ms for hovered buttons and 120 ms for menus even when the system asks for less, stops only with Reduce motion when the system asks, and selection changes at once.')
  const alert = themeNotice(page).and(page.getByRole('alert'))
  await expect(alert).toBeVisible()
  await expect(alert).toContainText('smoke.json')
  await expect(alert).toContainText('Varia Dark is used instead')
  expect(await variables(['editor.background', 'button.background'])).toEqual(['#16181d', '#8f9cff'])
  expect(await native()).toMatchObject({ source: 'dark', background: '#16181d' })
  expect(await readFile(smokeTheme, 'utf8')).toBe(broken)
  expect(await appearance()).toEqual({ version: 1, mode: 'dark', darkTheme: 'smoke', lightTheme: 'varia-light' })
  // A file that does not parse has no name, so the menu shows its id.
  expect(await menuItem('theme.dark.smoke')).toEqual({ label: 'smoke (invalid: using Varia Dark)', checked: true, enabled: false })
  console.log('Theme checks: a broken selected theme falls back to Varia Dark with an alert and keeps the file and preference.')

  await application.evaluate(({ shell }) => { shell.showItemInFolder = path => { globalThis.shownTheme = path } })
  await menu('theme.create')
  await expect.poll(() => application.evaluate(() => globalThis.shownTheme)).toBe(join(themesFolder, 'custom-theme.json'))
  await expect.poll(async () => (await appearance())?.darkTheme).toBe('custom-theme')
  expect(JSON.parse(await readFile(join(themesFolder, 'custom-theme.json'), 'utf8'))).toMatchObject({ kind: 'varia-color-theme', version: 1, name: 'My Theme', type: 'dark', palette: { accent: '#8f9cff' } })
  expect(JSON.parse(await readFile(join(themesFolder, 'varia-theme.schema.json'), 'utf8')).title).toMatch(/Varia/)
  await expect(themeNotice(page)).toHaveCount(0)
  console.log('Theme checks: Create Custom Theme writes a starter and the schema, then selects the starter.')

  // The same two actions from Tools › Options. Its window is itself the open modal dialog, so its buttons must pass the
  // modal rule.
  await application.evaluate(({ shell }) => { shell.openPath = async path => { globalThis.openedThemes = path; return '' } })
  await menu('preferences.options')
  const options = await dialogWindow(application, 'Options')
  options.setDefaultTimeout(15000)
  if (options !== page) options.on('pageerror', error => failures.push(error.message))
  const optionsDialog = options.getByRole('dialog', { name: 'Options', exact: true })
  await optionsDialog.getByRole('button', { name: 'Create Custom Theme…', exact: true }).click()
  await expect.poll(() => application.evaluate(() => globalThis.shownTheme)).toBe(join(themesFolder, 'custom-theme-2.json'))
  await expect.poll(async () => (await appearance())?.darkTheme).toBe('custom-theme-2')
  await optionsDialog.getByRole('button', { name: 'Open Themes Folder', exact: true }).click()
  await expect.poll(() => application.evaluate(() => globalThis.openedThemes)).toBe(themesFolder)
  await expect(optionsDialog.getByRole('alert')).toHaveCount(0)
  await pressToClose(options, 'Escape')
  await dialogClosed(options, 'Options')
  console.log('Theme checks: Options runs Create Custom Theme and Open Themes Folder from its own window.')

  // A later menu command overrides only the mode preview. Exercise both paths out of Options with two custom
  // palettes and an unrelated edit. Replacing the broken Smoke file also leaves the test free of reload notices.
  const palettes = { dark: 'smoke', light: 'smoke-light' }
  const accents = { dark: '#ffb000', light: '#2053c0' }
  for (const type of ['dark', 'light']) {
    await writeFile(join(themesFolder, palettes[type] + '.json'), JSON.stringify({ kind: 'varia-color-theme', version: 1, name: 'Smoke ' + type, type, palette: { accent: accents[type] } }))
  }
  await menu('theme.reload')
  await expect.poll(() => menuItem('theme.light.smoke-light')).toMatchObject({ enabled: true })
  const saved = await appearance()
  const recentFiles = () => page.evaluate(async () => (await window.varia.getSettings()).value.values['environment.recentFiles.count'])
  for (const action of ['Cancel', 'Apply']) {
    await menu('preferences.options')
    const view = await dialogWindow(application, 'Options')
    if (view !== page) view.on('pageerror', error => failures.push(error.message))
    const dialog = view.getByRole('dialog', { name: 'Options', exact: true })
    const button = name => dialog.getByRole('button', { name, exact: true })
    const modeGroup = dialog.getByRole('radiogroup', { name: 'Color theme mode' })
    const card = mode => modeGroup.getByRole('radio', { name: { dark: /^Dark/, light: /^Light/, system: /^Follow System/ }[mode] })
    const palette = type => dialog.getByLabel(type === 'dark' ? 'Dark theme palette' : 'Light theme palette', { exact: true })
    const count = dialog.getByLabel('Items shown in recently used file lists', { exact: true })
    const chooseMode = async mode => {
      await menu('theme.mode.' + mode)
      await expect(card(mode)).toHaveAttribute('aria-checked', 'true')
      await expect.poll(() => menuItem('theme.mode.' + mode)).toMatchObject({ checked: true })
      await expect.poll(native).toMatchObject({ source: mode })
      const type = (await native()).dark ? 'dark' : 'light'
      for (const window of [page, view]) await expect.poll(() => window.evaluate(() => document.documentElement.dataset.themeType)).toBe(type)
      await expect(palette(type)).toHaveValue(palettes[type])
      await expect.poll(() => variable('button.background')).toBe(accents[type])
      await expect(count).toHaveValue('12')
      await expect.poll(appearance).toEqual({ ...saved, mode })
      expect(await recentFiles()).toBe(10)
    }
    await count.fill('12')
    await palette('dark').selectOption(palettes.dark)
    await card('light').click()
    await palette('light').selectOption(palettes.light)
    await expect.poll(() => variable('button.background')).toBe(accents.light)
    await chooseMode('dark') // Already stored, so there is no preference change to follow.
    if (action === 'Cancel') {
      await button('Cancel').click()
      await clickToClose(button('Discard Changes'))
      await dialogClosed(view, 'Options')
      await expect.poll(() => variable('button.background')).toBe('#8f9cff')
      expect(await appearance()).toEqual(saved)
      expect(await recentFiles()).toBe(10)
    } else {
      await card('light').click()
      await chooseMode('system')
      await card('dark').click()
      await chooseMode('light')
      await button('Apply').click()
      await expect(dialog).toContainText('Changes applied')
      await expect(button('Apply')).toBeDisabled()
      await expect.poll(appearance).toEqual({ version: 1, mode: 'light', darkTheme: palettes.dark, lightTheme: palettes.light })
      expect(await recentFiles()).toBe(12)
      await pressToClose(view, 'Escape')
      await dialogClosed(view, 'Options')
    }
  }
  console.log('Theme checks: menu choices replace only the Options mode preview and preserve pending palettes and settings until Apply or Cancel.')

  await menu('theme.mode.system')
  await expect.poll(async () => (await native()).source).toBe('system')
  const system = await native()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(system.dark ? 'dark' : 'light')
  expect((await themeState()).active.type).toBe(system.dark ? 'dark' : 'light')
  await expect.poll(async () => (await appearance())?.mode).toBe('system')
  expect(failures).toEqual([])
  console.log('Theme checks passed: fresh-profile Dark, live Light switch with native chrome, custom and injected themes, fallback after restart, Create Custom Theme, the Options theme buttons, and Follow System.')
} catch (error) {
  await page?.screenshot({ path: resolve('artifacts', 'theme-failure.png') }).catch(() => {})
  console.log(await diagnostics().catch(reason => 'Diagnostics failed: ' + reason))
  throw error
} finally {
  clearTimeout(watchdog)
  await close().catch(() => application?.process()?.kill())
  await rm(profile, { recursive: true, force: true })
}
