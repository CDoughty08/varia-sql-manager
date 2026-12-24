import { globSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { DeleteTarget } from '../src/shared/actions/schema'
import { agentServiceSteps, deleteSteps, detachSteps, dialogStepTitles, loginPropertiesSteps, newLoginSteps, unlockSteps, type PlannedStep } from '../src/renderer/src/dialogs/planned-steps'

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
