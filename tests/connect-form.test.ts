import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { advancedCount, advancedSummary, applyParsedConnectionString, busyRequestNotice, clampConnectRailWidth, colorName, connectRailLimits, customSummary, keptServerNamed, listStep, nextConnectReconnecting, parseConnectionString, planConnectFollowUp, planConnectRequest, planKeptConnect, rowTitle, validateSqlAdvancedNumber, type ConnectIncomingRequest } from '../src/renderer/src/connect-form'
import EnvironmentTag from '../src/renderer/src/EnvironmentTag'
import { advancedDefaults, advancedToStore, connectionDefaults } from '../src/shared/connections'
import { connectionPresets } from '../src/shared/theme/connection-colors'
import { stylesheetRules } from './fixtures/css-rules'

const rules = stylesheetRules()
const valueOf = (selector: string, property: string, at: readonly string[] = []) => rules.filter(rule => rule.selector === selector && rule.at.join(' ') === at.join(' ')).flatMap(rule => rule.declarations).find(declaration => declaration.property === property)?.value

describe('Connect dialog v2 form', () => {
  it('counts only the Advanced Properties a connection sets', () => {
    expect(advancedCount(undefined)).toBe(0)
    expect(advancedCount({})).toBe(0)
    // A stored command timeout always counts, since it overrides Tools › Options; an unset property does not.
    expect(advancedCount({ commandTimeout: 7, packetSize: undefined })).toBe(1)
    expect(advancedCount({ commandTimeout: 0 })).toBe(1)
    // OK stores a property edited back to its default, which sets nothing: it does not count.
    const edited = advancedToStore({ ...advancedDefaults, commandTimeout: '' }, new Set(['multipleActiveResultSets', 'columnEncryption']))
    expect(edited).toEqual({ multipleActiveResultSets: false, columnEncryption: false })
    expect(advancedSummary(edited)).toBe('')
    // An earlier version's OK stored every property: only its command timeout (which it keeps) is set.
    expect(advancedSummary({ ...advancedDefaults })).toBe('1 property set')
    const { commandTimeout: _, ...legacy } = advancedDefaults
    expect(advancedSummary(legacy)).toBe('')
    expect(advancedSummary({ ...advancedDefaults, packetSize: 8192, replication: true })).toBe('3 properties set')
    expect(advancedSummary({})).toBe('')
    expect(advancedSummary({ connectTimeout: 20 })).toBe('1 property set')
    expect(advancedSummary({ connectTimeout: 20, applicationIntent: 'ReadOnly', multipleActiveResultSets: true })).toBe('3 properties set')
  })
  it('summarises the collapsed Custom Properties, so a production label stays in view', () => {
    expect(customSummary({})).toEqual({ name: undefined, color: undefined, environment: undefined, text: 'No name, color or environment' })
    const red = connectionPresets.find(preset => preset.name === 'red')!.stored
    expect(customSummary({ displayName: ' Development ', color: red, environment: 'Production' })).toEqual({ name: 'Development', color: 'Red', environment: 'Production', text: 'Name Development, Color Red, Environment Production' })
    // A Custom label still being typed ('' or blank) is not an environment yet; a custom colour reads as Custom.
    expect(customSummary({ environment: '  ', color: '#123456' })).toEqual({ name: undefined, color: 'Custom', environment: undefined, text: 'Color Custom' })
    expect(customSummary({ environment: 'UAT-EU' }).text).toBe('Environment UAT-EU')
    expect(colorName(red.toUpperCase())).toBe('Red')
    expect(colorName(undefined)).toBeUndefined()
  })
  it('moves through the server lists with the arrow keys, from the filter box and back to it', () => {
    // -1 is the filter box.
    expect(listStep(-1, 3, 'ArrowDown')).toBe(0)
    expect(listStep(0, 3, 'ArrowDown')).toBe(1)
    expect(listStep(2, 3, 'ArrowDown')).toBe(2)
    expect(listStep(1, 3, 'ArrowUp')).toBe(0)
    expect(listStep(0, 3, 'ArrowUp')).toBe(-1)
    expect(listStep(-1, 3, 'ArrowUp')).toBeUndefined()
    expect(listStep(1, 3, 'Home')).toBe(0)
    expect(listStep(0, 3, 'End')).toBe(2)
    // The filter box keeps Home and End for its text; an empty list and other keys are left alone.
    expect(listStep(-1, 3, 'Home')).toBeUndefined()
    expect(listStep(-1, 3, 'End')).toBeUndefined()
    expect(listStep(-1, 0, 'ArrowDown')).toBeUndefined()
    expect(listStep(1, 3, 'Enter')).toBeUndefined()
    // A modifier or an IME composition leaves the key to the filter's text: Shift+Down selects, Ctrl+Down moves the caret.
    expect(listStep(-1, 3, 'ArrowDown', true)).toBeUndefined()
    expect(listStep(1, 3, 'ArrowUp', true)).toBeUndefined()
    expect(listStep(1, 3, 'Home', true)).toBeUndefined()
  })
  it('puts a saved row\'s name in its tooltip, since the narrow list cuts it short', () => {
    expect(rowTitle({ displayName: 'Production Finance Reporting Cluster Primary', server: 'prod-sql-01', database: 'FinanceDW' })).toBe('Production Finance Reporting Cluster Primary\nprod-sql-01 · FinanceDW')
    expect(rowTitle({ displayName: '', server: 'localhost', database: '' })).toBe('localhost')
  })
  it('gives saved names and details the whole row until the action buttons appear', () => {
    const hidden = '.connection-list-row:not(:hover, :focus-within, .selected) .connection-row-actions'
    // The buttons remain in the tab order. Once shown they take real space beside the text, preserving the name's end.
    expect([valueOf(hidden, 'width'), valueOf(hidden, 'padding-inline-end'), valueOf(hidden, 'overflow')]).toEqual(['0', '0', 'clip'])
    expect(valueOf('.connection-row-actions', 'display')).toBe('flex')
    expect(valueOf('.connection-row-actions', 'flex-shrink')).toBe('0')
    expect(valueOf('.connection-list-row:hover .connection-row-actions', 'opacity')).toBe('1')
    expect(valueOf('.connection-list-row:focus-within .connection-row-actions, .connection-list-row.selected .connection-row-actions', 'opacity')).toBe('1')
  })
  it('keeps Folder, the filter and Reset aligned when History starts scrolling in either layout', () => {
    expect(valueOf('.connect-sources-header', 'overflow')).toBe('hidden')
    expect(valueOf('.connect-sources-header, .connect-sources-pane .connection-sources', 'scrollbar-gutter')).toBe('stable')
    expect(valueOf('.connect-sources-pane', 'padding')?.split(' ')[1]).toBe('var(--varia-space-1)')
  })
  it('keeps a line for each note and room for the scroll bar, so neither moves a field', () => {
    // The grid gap already separates the database note from TLS. The usual fieldset margin would make SQL auth scroll at 900 × 730.
    expect(valueOf('.connect-security-group', 'margin-top')).toBe('0')
    expect(valueOf('.connect-dialog .connect-note-row', 'min-height')).toBe('calc(var(--varia-size-xs) * 1.6 + var(--varia-space-1))')
    expect(valueOf('.connect-folder-note', 'min-height')).toBe('calc(var(--varia-size-xs) * 1.6)')
    expect(valueOf('.connect-form-scroll', 'scrollbar-gutter')).toBe('stable')
    // The account line's icon stays beside its first line rather than taking one of its own.
    expect([valueOf('.bq-account .field-note', 'flex-wrap'), valueOf('.bq-account .field-note', 'align-items')]).toEqual([undefined, 'flex-start'])
    expect([valueOf('.bq-account .field-note > [data-icon]', 'flex'), valueOf('.bq-account .field-note > [data-icon]', 'height')]).toEqual(['none', 'calc(var(--varia-size-xs) * 1.6)'])
    // A folder's name keeps its line: why it was refused goes on the next one.
    expect(['.connect-folder-form', '.connect-folder-rename'].map(form => valueOf(form, 'flex-wrap'))).toEqual(['wrap', 'wrap'])
    // Every note a line can show is stacked there unseen, so the line is as tall as the tallest in a narrow form too.
    expect([valueOf('.connect-note-space', 'display'), valueOf('.connect-note-space > :where(span), .connect-note-space > :where(p), .connect-note-space > :where(div)', 'grid-area')]).toEqual(['grid', '1 / 1'])
    expect([valueOf('.connect-note-space > [data-note]::before', 'content'), valueOf('.connect-note-space > [data-note]::before', 'visibility')]).toEqual(['attr(data-note)', 'hidden'])
    // One drawn with an icon or as a pill takes as much more there as it does when shown.
    expect(valueOf('.connect-note-space > [data-drawn="icon"]', 'padding-inline-start')).toBe('calc(16px + var(--varia-space-1))')
    expect([valueOf('.connect-note-space > [data-drawn="pill"]', 'padding'), valueOf('.connect-note-space > [data-drawn="pill"]', 'font-weight')]).toEqual(['2px 8px 2px 29px', valueOf('.connect-pw-saved', 'font-weight')])
    expect([valueOf('.connect-pw-saved', 'padding'), valueOf('.connect-pw-saved', 'gap')]).toEqual(['2px 8px', '5px'])
    // Stacked, the form does not scroll itself: it has the whole side padding again.
    const side = 'var(--varia-space-4)'
    expect(valueOf('.connect-form-scroll', 'padding')).toBe(`var(--varia-space-3) calc(${side} - 8px) var(--varia-space-3) ${side}`)
    expect([valueOf('.connection-modal.connect-dialog.is-stacked .connect-form-scroll', 'padding-inline-end'), valueOf('.connect-form-scroll', 'padding-inline-end', ['@media (max-width: 720px)'])]).toEqual([side, side])
  })
  it('gives the header actions a line of their own by the form\'s width, never by which buttons they are', () => {
    expect(valueOf('.connect-form-header', 'container')).toBe('connect-form-header / inline-size')
    expect(valueOf('.connect-header-actions', 'flex-basis', ['@container connect-form-header (width < 500px)'])).toBe('100%')
  })
  it('scrolls the password panel\'s buttons into view with the panel\'s own edge below them', () => {
    expect(valueOf('.connect-change-password-actions', 'scroll-margin-bottom')).toBe('calc(var(--varia-space-3) + 1px)')
    expect(valueOf('.connect-change-password', 'padding')).toBe('var(--varia-space-3)')
  })
  it('reserves both busy labels in the footer and password panel and lets narrow actions wrap', () => {
    const buttons = '.connect-dialog :is(.connection-footer, .connect-change-password-actions) button'
    const label = buttons + '[data-reserve-label]', busy = buttons + '[data-reserve-busy-label]'
    expect(valueOf(label, 'display')).toBe('grid')
    expect(valueOf([label + ' > span', label + '::before', busy + '::after'].join(',\n'), 'grid-area')).toBe('1 / 1')
    expect([valueOf(label + '::before', 'content'), valueOf(label + '::before', 'visibility')]).toEqual(['attr(data-reserve-label)', 'hidden'])
    expect([valueOf(busy + '::after', 'content'), valueOf(busy + '::after', 'visibility')]).toEqual(['attr(data-reserve-busy-label)', 'hidden'])
    const narrow = '.connect-dialog :is(.connection-footer, .connect-change-password-actions, .inline-error-actions) button'
    expect(['min-width', 'white-space', 'overflow-wrap'].map(property => valueOf(narrow, property))).toEqual(['0', 'normal', 'anywhere'])
  })
  it('stacks the password fields before the labels crowd out the inputs and keeps Cancel legible', () => {
    const narrow = ['@container password-panel (width < 300px)']
    expect(valueOf('.connect-change-password', 'container')).toBe('password-panel / inline-size')
    expect(valueOf('.connect-dialog .connect-change-password .property-row', 'grid-template-columns', narrow)).toBe('minmax(0, 1fr)')
    expect(valueOf('.connect-change-password .property-row > span:empty', 'display', narrow)).toBe('none')
    expect(valueOf('.connect-change-password-actions > button:last-child', 'flex-shrink', narrow)).toBe('0')
  })
  it('gives every warning note the warning color, its icon on the first line', () => {
    expect(valueOf('.field-note[data-tone="warning"]', 'color')).toBe('var(--varia-warningForeground)')
    const note = '.field-note:is([data-tone="warning"], [data-tone="error"]):has(> [data-icon])', icon = '.field-note:is([data-tone="warning"], [data-tone="error"]) > [data-icon]'
    expect([valueOf(note, 'display'), valueOf(note, 'align-items'), valueOf(note, 'gap')]).toEqual(['flex', 'flex-start', 'var(--varia-space-1)'])
    expect([valueOf(icon, 'flex'), valueOf(icon, 'height')]).toEqual(['none', 'calc(var(--varia-size-xs) * 1.6)'])
  })
  it('keeps one bounded two-pane size, stacking the panes in a narrow window', () => {
    expect(valueOf('.connection-modal.connect-dialog', 'width')).toBe('min(900px, calc(100vw - 40px))')
    expect(valueOf('.connection-modal.connect-dialog', 'height')).toBe('min(730px, calc(100vh - 40px))')
    expect(valueOf('.connection-modal.connect-dialog', 'display')).toBe('grid')
    expect(valueOf('.connection-modal.connect-dialog', 'grid-template-columns')).toBe('var(--connect-rail-width, 320px) 5px minmax(0, 1fr)')
    // The panes are the grid's cells side by side with a 5px splitter; the actions are their sibling under the form.
    expect(valueOf('.connect-panes', 'display')).toBe('contents')
    expect(valueOf('.connect-sources-pane', 'grid-row')).toBe('2 / 4')
    expect(valueOf('.connect-splitter', 'grid-column')).toBe('2')
    expect(valueOf('.connect-splitter', 'grid-row')).toBe('2 / 4')
    expect(valueOf('.connect-actions', 'grid-column')).toBe('3')
    expect(valueOf('.connect-actions', 'position')).toBeUndefined()
    // Both panes scroll on their own, and what sits under Connect is bounded, so Connect stays in view.
    expect(valueOf('.connect-sources-pane .connection-sources', 'min-height')).toBe('0')
    // A long custom label shrinks in the list instead of pushing the name and itself out of the row; a preset's word
    // (PROD, STAGING) keeps the base flex: none and stays whole, the name giving way to it.
    expect(valueOf('.connect-sources-pane .environment-tag[data-place="list"][data-custom]', 'flex')).toBe('0 1 auto')
    expect(valueOf('.environment-tag', 'flex')).toBe('none')
    expect(rules.filter(rule => rule.selector.includes('[data-place="list"]') && rule.declarations.some(declaration => declaration.property.startsWith('flex'))).map(rule => rule.selector)).toEqual(['.connect-sources-pane .environment-tag[data-place="list"][data-custom]'])
    expect(valueOf('.connect-form-scroll', 'overflow-y')).toBe('auto')
    // The outcome sits above the footer, so Connect and Stop never move; bounded against the viewport so an auto-sized track never collapses it.
    expect(valueOf('.connect-actions', 'max-height')).toBeUndefined()
    expect(valueOf('.connect-outcome', 'max-height')).toBe('min(260px, 35vh)')
    expect(valueOf('.connect-outcome', 'min-height')).toBe('0')
    expect(valueOf('.connect-outcome', 'overflow-y')).toBe('auto')
    // A long server name wraps beside the spinner instead of adding a horizontal scrollbar.
    expect(valueOf('.connect-wait, .connect-tested > .field-note', 'overflow-wrap')).toBe('anywhere')
    expect(valueOf('.codicon[data-icon]', 'flex')).toBe('none')
    // Stacked (a narrow or zoomed window, via class or viewport media query): one scroll, splitter hidden, actions across.
    expect(valueOf('.connection-modal.connect-dialog.is-stacked', 'grid-template-columns')).toBe('minmax(0, 1fr)')
    expect(valueOf('.connection-modal.connect-dialog.is-stacked .connect-splitter', 'display')).toBe('none')
    expect(valueOf('.connection-modal.connect-dialog.is-stacked .connect-actions', 'grid-column')).toBe('1')
    const stacked = ['@media (max-width: 720px)']
    expect(valueOf('.connection-modal.connect-dialog', 'grid-template-columns', stacked)).toBe('minmax(0, 1fr)')
    expect(valueOf('.connect-panes', 'display', stacked)).toBe('flex')
    expect(valueOf('.connect-panes', 'flex-direction', stacked)).toBe('column')
    expect(valueOf('.connect-panes', 'overflow-y', stacked)).toBe('auto')
    expect(valueOf('.connect-splitter', 'display', stacked)).toBe('none')
    expect(valueOf('.connect-sources-pane .connection-sources', 'height', stacked)).toBe('156px')
    expect(valueOf('.connect-form-scroll', 'overflow-y', stacked)).toBe('visible')
    expect(valueOf('.connect-actions', 'position', stacked)).toBeUndefined()
    expect(valueOf('.connect-actions', 'grid-column', stacked)).toBe('1')
    // The rows draw their focus ring inside, which the scrolling list would clip, and Browse's Refresh stays beside the
    // source select rather than wrapping under it as a lone, borderless word.
    expect(valueOf('.connect-sources-pane :is(.connection-choice, .discovered-server, summary):focus-visible', 'outline-offset')).toBe('-2px')
    expect(valueOf('.ui-field:focus-visible, .ui-button:focus-visible', 'outline-offset')).toBe('calc(-1 * var(--varia-space-0))')
    expect(valueOf('.connect-sources-pane .browse-toolbar', 'flex-wrap')).toBeUndefined()
    expect(valueOf('.connect-sources-pane .browse-toolbar select', 'min-width')).toBe('0')
  })
  it('clamps the resizable saved-connections rail safely against the form minimum width', () => {
    expect(connectRailLimits.defaultWidth).toBe(320)
    expect(clampConnectRailWidth(undefined, 900)).toBe(320)
    expect(clampConnectRailWidth(120, 900)).toBe(220)
    expect(clampConnectRailWidth(380, 900)).toBe(380)
    expect(clampConnectRailWidth(600, 900)).toBe(320)
    expect(clampConnectRailWidth(460, 740)).toBe(320)
  })
  it('parses ADO.NET / SqlClient connection strings without importing passwords', () => {
    const parsed = parseConnectionString('Server="tcp:sql.corp.local,1433";Initial Catalog=SalesLedger;User ID=reader;Password=super-secret;Encrypt=True;TrustServerCertificate=False;ApplicationIntent=ReadOnly;Connect Timeout=30;MultipleActiveResultSets=True;')
    expect(parsed.passwordOmitted).toBe(true)
    expect(parsed.patch).toEqual({ server: 'sql.corp.local,1433', database: 'SalesLedger', authentication: 'sql', username: 'reader', encrypt: 'mandatory', trustServerCertificate: false })
    expect(parsed.patch).not.toHaveProperty('password')
    expect(parsed.advancedPatch).toEqual({ applicationIntent: 'ReadOnly', connectTimeout: 30, multipleActiveResultSets: true })
    expect(parsed.matchedCount).toBe(8)
    expect(parseConnectionString('Data Source=localhost;Integrated Security=SSPI;Pwd=secret')).toEqual({
      patch: { server: 'localhost', authentication: 'windows' },
      advancedPatch: {},
      matchedCount: 2,
      passwordOmitted: true,
      ignoredKeys: []
    })
    expect(parseConnectionString('Server=az.database.windows.net;Authentication=Active Directory Interactive').patch).toEqual({
      server: 'az.database.windows.net',
      authentication: 'entraMfa'
    })
    // Strips control chars, enforces schema max lengths, and drops conflicting username on integrated auth.
    expect(parseConnectionString('Server=tcp:host\x00name\n;Database=' + 'd'.repeat(200) + ';User ID=attacker;Integrated Security=SSPI').patch).toEqual({
      server: 'hostname',
      database: 'd'.repeat(128),
      authentication: 'windows'
    })
    expect(parseConnectionString('Server=srv;TrustedConnection=Yes').patch).toEqual({ server: 'srv', authentication: 'windows' })
    expect(parseConnectionString('Server=srv;Authentication=Active Directory Service Principal').patch).toEqual({ server: 'srv', authentication: 'entraServicePrincipal' })
    expect(parseConnectionString('Server=srv;Authentication=Active Directory Managed Identity').patch).toEqual({ server: 'srv', authentication: 'entraManagedIdentity' })
  })
  it('tracks unknown and unsupported connection string keywords by sanitized key name only and resets stale state on full strings', () => {
    const parsed = parseConnectionString('Server=prod-sql;Column Encryption Setting=Enabled;Server SPN=MSSQLSvc/prod;Authentication=Active Directory Device Code Flow;Encrypt=bogus;Packet Size=10;ApiToken=top-secret-token-value;Pwd=super-secret')
    expect(parsed.matchedCount).toBe(1)
    expect(parsed.passwordOmitted).toBe(true)
    expect(parsed.ignoredKeys).toEqual(['Column Encryption Setting', 'Server SPN', 'Authentication', 'Encrypt', 'Packet Size', 'ApiToken'])
    expect(parsed.ignoredKeys.join(' ')).not.toContain('top-secret-token-value')
    expect(parsed.ignoredKeys.join(' ')).not.toContain('super-secret')
    expect(parsed.ignoredKeys.join(' ')).not.toContain('Device Code Flow')

    // Bounds key length and count, strips control chars, and deduplicates case/space-insensitively.
    const many = Array.from({ length: 30 }, (_, index) => `Custom\x00Key${index}_${'k'.repeat(80)}=secret${index}`).join(';')
    const bounded = parseConnectionString(`${many};custom key0_${'k'.repeat(80)}=dup`)
    expect(bounded.ignoredKeys).toHaveLength(20)
    expect(bounded.ignoredKeys.every(key => key.length <= 64 && !/[\x00-\x1f\x7f]/.test(key))).toBe(true)
    expect(bounded.ignoredKeys.join(' ')).not.toContain('secret0')

    // Full connection string (with Server) resets SqlClient-governed fields to defaults even for the same server.
    const defaults = connectionDefaults('win32')
    const staleForm = {
      server: 'prod-sql', database: 'OldDb', authentication: 'sql' as const, username: 'sa', password: 'old',
      encrypt: 'optional' as const, trustServerCertificate: true, hostNameInCertificate: 'old.cert',
      advanced: { failoverPartner: 'old-partner', connectTimeout: 99 }
    }
    const fullOutcome = applyParsedConnectionString(staleForm, parsed, defaults)
    expect(fullOutcome.applied).toBe(true)
    expect(fullOutcome.resetFull).toBe(true)
    expect(fullOutcome.server).toBe('prod-sql')
    expect(fullOutcome.patch).toEqual({
      database: defaults.database,
      authentication: defaults.authentication,
      username: defaults.username,
      encrypt: defaults.encrypt,
      trustServerCertificate: false,
      hostNameInCertificate: undefined,
      advanced: undefined,
      password: ''
    })
    expect(fullOutcome.notice).toContain('Password was omitted for security.')
    expect(fullOutcome.notice).toContain('Ignored: Column Encryption Setting, Server SPN, Authentication, Encrypt, Packet Size, …')
    expect(fullOutcome.notice).not.toContain('top-secret-token-value')

    // Partial snippet (no Server) keeps existing form settings and merges advanced options.
    const partial = parseConnectionString('Database=Sales;Connect Timeout=45;Network Library=dbmssocn')
    const partialOutcome = applyParsedConnectionString(staleForm, partial, defaults)
    expect(partialOutcome.applied).toBe(true)
    expect(partialOutcome.resetFull).toBe(false)
    expect(partialOutcome.patch).toEqual({ database: 'Sales', password: '', advanced: { failoverPartner: 'old-partner', connectTimeout: 45 } })
    expect(partialOutcome.notice).toContain('Ignored: Network Library.')

    // Unrecognized-only string (matchedCount === 0) still reports ignored keys and omitted password.
    const none = parseConnectionString('Network Library=dbmssocn;Pwd=secret-val')
    const noneOutcome = applyParsedConnectionString(staleForm, none, defaults)
    expect(noneOutcome.applied).toBe(false)
    expect(noneOutcome.notice).toBe('No recognized connection string settings were found. Password was omitted for security. Ignored: Network Library.')
    expect(noneOutcome.notice).not.toContain('secret-val')
  })
  it('preserves pending reconnect/execute state on plain raise and routes mid-session requests through ConnectDialog', () => {
    const serverA = { server: 'srv-a', database: '', authentication: 'windows' as const, trustServerCertificate: false }
    const first = { tabId: 'tab-a', kind: 'batch' as const, cancel: () => {}, resume: async () => {} }
    const second = { ...first, tabId: 'tab-b' }
    // Closed: opens immediately with the trigger's pending state.
    const blank = { server: '', database: '', authentication: 'windows' as const, trustServerCertificate: false }
    expect(planConnectRequest(false, false, 1, { kind: 'execute', pendingExecute: first, reconnecting: 'target-a', options: serverA }, blank)).toEqual({
      action: 'open', reconnecting: 'target-a', options: serverA, pendingExecute: first, pendingMonitor: false
    })
    // Closed + plain Connect (or a request with no server details): a blank form, not the last connection's settings.
    expect(planConnectRequest(false, false, 1, { kind: 'open' }, blank)).toEqual({ action: 'open', options: blank, pendingMonitor: false })
    // Execute with no remembered connection opens a new connection for the tab's engine; a remembered one wins.
    expect(planConnectRequest(false, false, 1, { kind: 'execute', pendingExecute: second, engine: 'bigquery' }, blank))
      .toMatchObject({ action: 'open', options: { provider: 'bigquery', project: '', authentication: 'gcloud' }, engine: 'bigquery' })
    expect(planConnectRequest(false, false, 1, { kind: 'execute', pendingExecute: second, engine: 'sqlserver' }, blank)).toMatchObject({ action: 'open', options: blank, engine: 'sqlserver' })
    expect(planConnectRequest(false, false, 1, { kind: 'execute', pendingExecute: first, options: serverA, engine: 'bigquery' }, blank)).not.toHaveProperty('engine')
    // An open dialog keeps its form and its Reconnect target: the engine is not server details.
    const incoming = planConnectRequest(true, false, 2, { kind: 'execute', pendingExecute: second, engine: 'bigquery' }, blank)
    expect(incoming).toMatchObject({ action: 'incoming', request: { kind: 'execute' } })
    expect(incoming.action === 'incoming' && incoming.request.options).toBeFalsy()
    expect(nextConnectReconnecting('lost-1', (incoming as { request: ConnectIncomingRequest }).request)).toBe('lost-1')
    expect(planConnectRequest(false, false, 1, { kind: 'monitor' }, blank)).toMatchObject({ action: 'open', options: blank, pendingMonitor: true })
    // Already open + plain Connect button: raises only, never clearing reconnecting or pendingExecute.
    expect(planConnectRequest(true, false, 2, { kind: 'open' }, blank)).toEqual({ action: 'raise' })
    // Reconnect from the backend's notice leaves the focus with the document, through a dialog opened for it or one already open.
    expect(planConnectRequest(false, false, 1, { kind: 'reconnect', options: serverA, keepFocus: true, stayInDocument: true }, blank)).toMatchObject({ action: 'open', keepFocus: true, stayInDocument: true })
    expect(planConnectRequest(true, false, 2, { kind: 'reconnect', options: serverA, keepFocus: true, stayInDocument: true }, blank)).toMatchObject({ action: 'incoming', request: { keepFocus: true, stayInDocument: true } })
    // Already open + F5 on another tab: emits an incoming request so App waits for ConnectDialog to accept it.
    expect(planConnectRequest(true, false, 2, { kind: 'execute', pendingExecute: second, reconnecting: 'target-b', targetId: 'target-b', options: serverA, autoReconnect: 'off' }, blank)).toEqual({
      action: 'incoming',
      request: { seq: 2, kind: 'execute', reconnecting: 'target-b', targetId: 'target-b', options: serverA, autoReconnect: 'off', pendingExecute: second, pendingMonitor: false }
    })
    // Details review open: raises only with an ignoredKind for non-open triggers, never disrupting the handoff.
    expect(planConnectRequest(true, true, 3, { kind: 'reconnect', reconnecting: 'target-b', options: serverA }, blank)).toEqual({ action: 'raise', ignoredKind: 'reconnect' })
    expect(planConnectRequest(true, true, 4, { kind: 'open' }, blank)).toEqual({ action: 'raise' })
    // Requests without server details (Activity Monitor, F5 on an unconnected tab) keep the current Reconnect target.
    expect(nextConnectReconnecting('conn-lost-x', { options: undefined, reconnecting: undefined })).toBe('conn-lost-x')
    expect(nextConnectReconnecting('conn-lost-x', { options: serverA, reconnecting: 'conn-lost-y' })).toBe('conn-lost-y')
    expect(nextConnectReconnecting('conn-lost-x', { options: serverA, reconnecting: undefined })).toBeUndefined()
    // Busy-request notices tell the user which action to retry.
    expect(busyRequestNotice('execute')).toContain('run the query again')
    expect(busyRequestNotice('monitor')).toContain('open Activity Monitor again')
    expect(busyRequestNotice('reconnect')).toContain('select Reconnect again')
  })
  it('opens the SQL SSIS Studio handed over whatever dialog is open, and leaves a dialog that waited for the server to go on', () => {
    const connection = { id: 'new', targetId: 'target-a' }, plan = (changes: Partial<Parameters<typeof planConnectFollowUp>[0]> = {}) => planConnectFollowUp({ workspace: 'sql', bridge: false, reused: false, connection, ...changes })
    const elsewhere = { connectionId: 'other', targetId: 'target-b' }, resumed = { connectionId: 'new', targetId: 'target-a' }, waiting = { connectionId: 'lost', targetId: 'target-a' }
    expect(plan()).toEqual({ focusExplorer: true, document: 'query' })
    expect(plan({ reused: true })).toEqual({ focusExplorer: true })
    expect(plan({ stayInDocument: true })).toEqual({ focusExplorer: true })
    // A dialog on another server only keeps the focus.
    expect(plan({ dialog: elsewhere })).toEqual({ focusExplorer: false, document: 'query' })
    expect(plan({ dialog: { connectionId: 'other' }, connection: { id: 'new' } })).toEqual({ focusExplorer: false, document: 'query' })
    for (const dialog of [resumed, waiting]) expect(plan({ dialog })).toEqual({ focusExplorer: false })
    for (const dialog of [elsewhere, resumed, waiting]) for (const workspace of ['sql', 'ssis'] as const) expect(plan({ bridge: true, workspace, dialog })).toEqual({ focusExplorer: false, document: 'bridge' })
    expect(plan({ bridge: true, reused: true })).toEqual({ focusExplorer: true, document: 'bridge' })
    expect(plan({ workspace: 'ssis' })).toEqual({ focusExplorer: false })
  })
  it('validates SQL Server Advanced numeric fields before they can enter options', () => {
    expect(validateSqlAdvancedNumber('commandTimeout', '')).toEqual({ ok: true, value: undefined })
    expect(validateSqlAdvancedNumber('commandTimeout', '0')).toEqual({ ok: true, value: 0 })
    expect(validateSqlAdvancedNumber('commandTimeout', '86400')).toEqual({ ok: true, value: 86400 })
    expect(validateSqlAdvancedNumber('commandTimeout', '86401').ok).toBe(false)
    expect(validateSqlAdvancedNumber('commandTimeout', '1.5').ok).toBe(false)
    expect(validateSqlAdvancedNumber('connectTimeout', '').ok).toBe(false)
    expect(validateSqlAdvancedNumber('connectTimeout', '30')).toEqual({ ok: true, value: 30 })
    expect(validateSqlAdvancedNumber('packetSize', '100').ok).toBe(false)
    expect(validateSqlAdvancedNumber('packetSize', '512')).toEqual({ ok: true, value: 512 })
    expect(validateSqlAdvancedNumber('packetSize', '32768').ok).toBe(false)
    expect(validateSqlAdvancedNumber('connectRetryInterval', '0').ok).toBe(false)
    expect(validateSqlAdvancedNumber('connectRetryInterval', '1')).toEqual({ ok: true, value: 1 })
    expect(validateSqlAdvancedNumber('connectTimeout', '', true).ok).toBe(false)
  })
  it('marks only a custom environment label as one that may give way', () => {
    const html = (environment: string) => renderToStaticMarkup(createElement(EnvironmentTag, { environment, place: 'list' }))
    for (const preset of ['Production', 'staging', 'Test', 'Development']) expect(html(preset), preset).not.toContain('data-custom')
    expect(html('UAT-EU')).toContain('<span class="environment-tag" data-place="list" data-tone="neutral" data-custom="">')
  })
})

describe('Connect from a kept document', () => {
  const blank = { server: '', database: 'master', authentication: 'windows' as const, trustServerCertificate: false }
  const target = { id: 't1', options: { server: 'server-a', database: 'AppData', authentication: 'sql' as const, username: 'reader', trustServerCertificate: true }, details: { displayName: 'Prod', autoReconnect: 'off' as const }, inExplorer: true }
  const stays = { kind: 'reconnect', engine: 'sqlserver', keepFocus: true, stayInDocument: true }

  it('connects a target in Object Explorer again as itself', () => {
    expect(planKeptConnect({ target, remembered: { id: 'c1', options: { ...target.options, database: 'Sales' } }, blank })).toEqual({ ...stays, reconnecting: 'c1', targetId: 't1', options: { ...target.options, database: 'Sales' }, autoReconnect: 'off' })
    expect(planKeptConnect({ target, blank })).toMatchObject({ reconnecting: 't1', targetId: 't1' })
  })
  it('fills in a hidden target\'s settings without connecting as it', () => {
    const plan = planKeptConnect({ target: { ...target, inExplorer: false }, blank })
    expect(plan).toEqual({ ...stays, options: { ...target.options, displayName: 'Prod' }, autoReconnect: 'off' })
  })
  it('fills in only the server of a copy without a target, or nothing when it is not known', () => {
    expect(planKeptConnect({ server: 'server-a', blank })).toEqual({ ...stays, options: { ...blank, server: 'server-a' } })
    expect(planKeptConnect({ blank })).toEqual(stays)
  })
  it('finds the server by the name a saved connection has, never taking the name for a server', () => {
    const profile = (server: string, displayName?: string) => ({ options: { ...blank, server, ...displayName ? { displayName } : {} } })
    expect(keptServerNamed('prod', [profile('server-b'), profile('server-a', 'Prod'), profile('SERVER-A', 'Prod')])?.toLowerCase()).toBe('server-a')
    expect(keptServerNamed('server-a', [profile('server-a', 'Prod')])).toBe('server-a')
    expect(keptServerNamed('Prod', [profile('server-a', 'Prod'), profile('server-b', 'Prod')])).toBeUndefined()
    expect(keptServerNamed('Prod', [profile('server-a')])).toBeUndefined()
    expect(keptServerNamed('  ', [profile('server-a')])).toBeUndefined()
  })
})
