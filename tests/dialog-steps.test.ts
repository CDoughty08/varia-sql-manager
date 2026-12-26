import { globSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { dialogSpecs, type ModalDialogId } from '../src/shared/actions/catalog'
import type { DeleteTarget } from '../src/shared/actions/schema'
import { definitionOf } from '../src/renderer/src/dialogs/definitions'
import { loginPropertiesModelOf } from '../src/renderer/src/dialogs/login-properties'
import type { SecretState } from '../src/renderer/src/dialogs/new-login'
import { agentServiceSteps, deleteSteps, detachSteps, dialogStepTitles, loginPropertiesSteps, newLoginSteps, unlockSteps, type PlannedStep } from '../src/renderer/src/dialogs/planned-steps'
import { loginPropertiesDescribe, propertiesNewLogin } from './fixtures/login-properties'

const lines = (steps: readonly PlannedStep[]) => steps.map(step => step.detail ? `${step.title}: ${step.detail}` : step.title)
const target = (changes: Partial<DeleteTarget> = {}): DeleteTarget => ({ name: 'AppData', type: 'Database', owner: 'sa', warnings: [], dependentsTruncated: false, ...changes } as DeleteTarget)

describe('the steps a dialog lists before its run answers', () => {
  it('titles every step as the backend\'s reply does, so a step changes state in place', () => {
    const backend = globSync('backend/Varia.Backend/Actions/*.cs').map(file => readFileSync(file, 'utf8')).join('\n')
    for (const title of Object.values(dialogStepTitles)) expect(backend, title).toContain(`"${title}"`)
  })
  it('plans Delete Object: a database with what its boxes ask for, a login after its users, any other object as one step', () => {
    expect(lines(deleteSteps({ closeConnections: true, deleteHistory: true }, target(), 'database', []))).toEqual(['Close existing connections', 'Drop the database', 'Delete backup and restore history'])
    expect(lines(deleteSteps({}, target(), 'database', []))).toEqual(['Drop the database'])
    const users = [{ database: 'AppData', user: 'app' }, { database: 'Hr', user: 'hr_app' }]
    expect(lines(deleteSteps({ dropMappedUsers: true }, target(), 'login', users))).toEqual(['Drop the database user: app in AppData', 'Drop the database user: hr_app in Hr', 'Drop the login'])
    expect(lines(deleteSteps({ dropMappedUsers: false }, target(), 'login', users))).toEqual(['Drop the login'])
    expect(deleteSteps({}, target(), 'table', [])).toEqual([])
  })
  it('is asked by every dialog that shows steps and can take more than one, for the request its OK sends', () => {
    const set: SecretState = { password: 'set', matches: true, wellFormed: true, tooLong: false }
    const login = loginPropertiesModelOf(loginPropertiesDescribe())!, database = { name: 'AppData', identity: { id: 7, created: '2026-01-02T03:04:05.000' }, warnings: [] }
    const stop = ['Stop SQL Server Agent: Agent', 'Wait for it to stop: Agent'], start = ['Start SQL Server Agent: Agent', 'Wait for it to run: Agent']
    const runs: { readonly [D in ModalDialogId]?: { readonly kind: string; readonly model: unknown; readonly draft?: object; readonly steps: readonly string[] } } = {
      deleteObject: { kind: 'database', model: target(), draft: { closeConnections: true, deleteHistory: false }, steps: ['Close existing connections', 'Drop the database'] },
      newLogin: { kind: 'server', model: propertiesNewLogin(), draft: { auth: 'sql', name: 'app', enabled: false }, steps: ['Create the login', 'Disable the login'] },
      detachDatabase: { kind: 'database', model: database, draft: { dropConnections: true }, steps: ['Close existing connections', 'Detach the database'] },
      unlockLogin: { kind: 'login', model: login, draft: { mode: 'keepPassword' }, steps: ['Turn off the password policy', 'Turn the password policy and expiration back on', 'Commit'] },
      loginProperties: { kind: 'login', model: login, draft: { enabled: false, serverRoles: ['bulkadmin', 'sysadmin'] }, steps: ['Change the password', 'Disable the login', 'Add to a server role: sysadmin'] },
      startAgent: { kind: 'agent', model: { service: 'Agent' }, steps: start },
      stopAgent: { kind: 'agent', model: { service: 'Agent' }, steps: stop },
      restartAgent: { kind: 'agent', model: { service: 'Agent' }, steps: [...stop, ...start] }
    }
    for (const [dialog, run] of Object.entries(runs)) {
      const definition = definitionOf(dialog as ModalDialogId), on = { kind: run.kind, name: 'AppData' } as never
      const draft = { ...definition.initialDraft(run.model as never, on), ...run.draft } as never
      const request = definition.request(on, run.model as never, draft, set)
      expect(request, dialog).toMatchObject({ action: dialogSpecs[dialog as ModalDialogId].action })
      expect(lines(definition.plannedSteps?.(request as never, run.model as never) ?? []), dialog).toEqual(run.steps)
    }
    // SET OFFLINE and SET ONLINE are one statement each.
    expect(Object.entries(dialogSpecs).filter(([dialog, spec]) => 'steps' in spec && spec.steps && !(dialog in runs)).map(([dialog]) => dialog)).toEqual(['takeOffline', 'bringOnline'])
  })
  it('plans Detach, Unlock and the Agent service\'s runs', () => {
    expect(lines(detachSteps(true))).toEqual(['Close existing connections', 'Detach the database'])
    expect(lines(unlockSteps(true))).toEqual(['Turn off the password policy', 'Turn the password policy and expiration back on', 'Commit'])
    expect(lines(unlockSteps(false))[1]).toBe('Turn the password policy back on')
    expect(lines(agentServiceSteps('restartAgent', { service: 'SQLSERVERAGENT' }))).toEqual([
      'Stop SQL Server Agent: SQLSERVERAGENT', 'Wait for it to stop: SQLSERVERAGENT', 'Start SQL Server Agent: SQLSERVERAGENT', 'Wait for it to run: SQLSERVERAGENT'
    ])
  })
  it('plans New Login in the backend\'s order: the login, its status, credentials, roles, mappings by database, then permissions', () => {
    expect(lines(newLoginSteps({
      login: { credentials: ['Proxy'] } as never, serverRoles: ['sysadmin', 'Dbcreator'], status: { connect: 'deny', enabled: false },
      mappings: [{ database: 'Sales', user: 'app', rolesAdd: ['db_owner', 'db_datareader'] }, { database: 'appdata', user: 'app', defaultSchema: 'dbo', rolesAdd: [] }],
      permissions: [{ securable: { type: 'login', name: 'sa' }, permission: 'ALTER', state: 'deny' }, { securable: { type: 'server' }, permission: 'VIEW SERVER STATE', state: 'grant' }]
    }))).toEqual([
      'Create the login', 'Deny permission to connect', 'Disable the login', 'Map a credential: Proxy', 'Add to a server role: Dbcreator', 'Add to a server role: sysadmin',
      'Create a user: appdata', 'Set the default schema: appdata', 'Create a user: Sales', 'Add to a database role: db_datareader in Sales', 'Add to a database role: db_owner in Sales',
      'Grant a permission: VIEW SERVER STATE', 'Deny a permission: ALTER on sa'
    ])
  })
  it('plans Login Properties: only what changed, in the backend\'s order', () => {
    expect(loginPropertiesSteps({})).toEqual([])
    expect(lines(loginPropertiesSteps({
      checkPolicy: false, password: {} as never, connect: 'grant', enabled: true, credentialsAdd: ['New'], credentialsDrop: ['Old'], rolesAdd: ['sysadmin'], rolesDrop: ['dbcreator'],
      mappings: [{ database: 'Sales', change: 'unmap', user: 'app' }, { database: 'Hr', change: 'update', user: 'app', newName: 'hr', rolesAdd: ['db_owner'], rolesDrop: ['db_datareader'] }],
      permissions: [{ securable: { type: 'server' }, permission: 'ALTER TRACE', state: 'revokeGrantOption' }]
    }))).toEqual([
      'Change the login\'s options', 'Change the password', 'Grant permission to connect', 'Enable the login', 'Remove a credential: Old', 'Map a credential: New',
      'Remove from a server role: dbcreator', 'Add to a server role: sysadmin', 'Rename a user: Hr', 'Remove from a database role: db_datareader in Hr', 'Add to a database role: db_owner in Hr',
      'Drop the database user: app in Sales', 'Revoke a grant option: ALTER TRACE'
    ])
  })
})
