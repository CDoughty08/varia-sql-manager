// The steps a dialog's OK will run, listed as the run starts and replaced by the reply's: the backend's own order, titles and
// details (tests/dialog-steps.test.ts holds the titles to the C#). Compensations are left out, as they run only after a failure, and so
// is the CREATE SCHEMA of a default schema the database lacks, which only the run's preflight knows. No React here.
import type { AgentServiceAction } from '../../../shared/actions/catalog.ts'
import type { LoginChanges, LoginMappingChange } from '../../../shared/actions/logins.ts'
import {
  detachDatabaseStepTitle, dropDatabaseStepTitle, dropUserStepTitle, loginPasswordStepTitle, type AgentServiceFacts, type CreateLoginRequest, type DeleteTarget
} from '../../../shared/actions/schema.ts'
import { securableTypes, type PermissionChoice } from '../../../shared/actions/securables.ts'
import { displayText } from '../../../shared/explorer/refs.ts'

/** A step the run will take, as the backend's reply titles it. */
export interface PlannedStep { readonly title: string; readonly detail?: string }

/** The backend's step titles (ActionService.StepTitle, LoginJobs, LoginPropertiesJobs, PermissionSql, AgentJobs) the plans below use. */
export const dialogStepTitles = {
  close: 'Close existing connections', dropDatabase: dropDatabaseStepTitle, history: 'Delete backup and restore history', detach: detachDatabaseStepTitle,
  dropUser: dropUserStepTitle, dropLogin: 'Drop the login',
  policyOff: 'Turn off the password policy', policyOn: 'Turn the password policy back on', policyExpirationOn: 'Turn the password policy and expiration back on', commit: 'Commit',
  createLogin: 'Create the login', loginOptions: "Change the login's options", password: loginPasswordStepTitle,
  denyConnect: 'Deny permission to connect', grantConnect: 'Grant permission to connect', disable: 'Disable the login', enable: 'Enable the login',
  addCredential: 'Map a credential', dropCredential: 'Remove a credential', addServerRole: 'Add to a server role', dropServerRole: 'Remove from a server role',
  createUser: 'Create a user', renameUser: 'Rename a user', schema: 'Set the default schema', addRole: 'Add to a database role', dropRole: 'Remove from a database role',
  grant: 'Grant a permission', deny: 'Deny a permission', revoke: 'Revoke a permission', revokeGrantOption: 'Revoke a grant option',
  stopService: 'Stop SQL Server Agent', stoppedService: 'Wait for it to stop', startService: 'Start SQL Server Agent', runningService: 'Wait for it to run'
} as const
const titles = dialogStepTitles
const step = (title: string, detail?: string): PlannedStep => detail === undefined ? { title } : { title, detail }

const ordinal = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
/** By name, ignoring case and then ordinally, as LoginSql.Ordered runs roles and databases. */
const byName = (a: string, b: string) => ordinal(a.toUpperCase(), b.toUpperCase()) || ordinal(a, b)

/** Delete Object: a database's connections, DROP and history, or a login's mapped users and the login; any other object is one step. */
export function deleteSteps(request: { readonly closeConnections?: boolean; readonly deleteHistory?: boolean; readonly dropMappedUsers?: boolean }, model: DeleteTarget, kind: string,
  users: readonly { readonly database: string; readonly user: string }[]): PlannedStep[] {
  if (kind === 'database') return [...request.closeConnections ? [step(titles.close)] : [], step(titles.dropDatabase), ...request.deleteHistory && !model.isSnapshot ? [step(titles.history)] : []]
  if (kind === 'login') return [...request.dropMappedUsers ? users.map(user => step(titles.dropUser, `${displayText(user.user)} in ${displayText(user.database)}`)) : [], step(titles.dropLogin)]
  return []
}
export const detachSteps = (dropConnections: boolean): PlannedStep[] => [...dropConnections ? [step(titles.close)] : [], step(titles.detach)]
/** Unlock runs in one transaction, whose commit is a step. */
export const unlockSteps = (expiration: boolean): PlannedStep[] => [step(titles.policyOff), step(expiration ? titles.policyExpirationOn : titles.policyOn), step(titles.commit)]
export function agentServiceSteps(action: AgentServiceAction, { service }: Pick<AgentServiceFacts, 'service'>): PlannedStep[] {
  const stop = [step(titles.stopService, service), step(titles.stoppedService, service)], start = [step(titles.startService, service), step(titles.runningService, service)]
  return action === 'startAgent' ? start : action === 'stopAgent' ? stop : [...stop, ...start]
}

/** The Securables page's statements, last in both login dialogs: by type in the catalogue's order, then by name and permission. */
function permissionSteps(permissions: readonly PermissionChoice[] = []): PlannedStep[] {
  const name = (choice: PermissionChoice) => choice.securable.type === 'server' ? '' : choice.securable.name ?? ''
  return [...permissions]
    .sort((a, b) => securableTypes.indexOf(a.securable.type) - securableTypes.indexOf(b.securable.type) || byName(name(a), name(b)) || ordinal(a.permission, b.permission))
    .map(choice => step(choice.state === 'deny' ? titles.deny : choice.state === 'revoke' ? titles.revoke : choice.state === 'revokeGrantOption' ? titles.revokeGrantOption : titles.grant,
      choice.permission + (name(choice) ? ` on ${displayText(name(choice))}` : '')))
}
/** User Mapping's statements, database by database in name order. */
function mappingSteps(mappings: readonly LoginMappingChange[] = []): PlannedStep[] {
  return [...mappings].sort((a, b) => byName(a.database, b.database)).flatMap(({ database, change, user, newName, defaultSchema, rolesAdd = [], rolesDrop = [] }) => change === 'unmap'
    ? [step(titles.dropUser, `${displayText(user)} in ${displayText(database)}`)]
    : [
        ...change === 'map' ? [step(titles.createUser, database)] : newName !== undefined ? [step(titles.renameUser, database)] : [],
        ...defaultSchema !== undefined ? [step(titles.schema, database)] : [],
        ...[...rolesAdd, ...rolesDrop].sort(byName).map(role => step(rolesAdd.includes(role) ? titles.addRole : titles.dropRole, `${role} in ${database}`))
      ])
}
/** New Login: CREATE LOGIN, then Status, the credentials, the server roles, User Mapping and Securables. */
export function newLoginSteps({ login, serverRoles, status, mappings, permissions }: Pick<CreateLoginRequest, 'login' | 'serverRoles' | 'status' | 'mappings' | 'permissions'>): PlannedStep[] {
  return [
    step(titles.createLogin), ...status.connect === 'deny' ? [step(titles.denyConnect)] : [], ...status.enabled ? [] : [step(titles.disable)],
    ...(login.credentials ?? []).map(credential => step(titles.addCredential, credential)), ...[...serverRoles].sort(byName).map(role => step(titles.addServerRole, role)),
    ...mappingSteps(mappings.map(mapping => ({ ...mapping, change: 'map' }))), ...permissionSteps(permissions)
  ]
}
/** Login Properties: the options and the password, then New Login's order over what changed. */
export function loginPropertiesSteps(changes: LoginChanges): PlannedStep[] {
  const options = changes.defaultDatabase !== undefined || changes.defaultLanguage !== undefined || changes.checkPolicy !== undefined || changes.checkExpiration !== undefined
  const added = changes.rolesAdd ?? []
  return [
    ...options ? [step(titles.loginOptions)] : [], ...changes.password ? [step(titles.password)] : [],
    ...changes.connect ? [step(changes.connect === 'deny' ? titles.denyConnect : titles.grantConnect)] : [], ...changes.enabled === undefined ? [] : [step(changes.enabled ? titles.enable : titles.disable)],
    ...(changes.credentialsDrop ?? []).map(credential => step(titles.dropCredential, credential)), ...(changes.credentialsAdd ?? []).map(credential => step(titles.addCredential, credential)),
    ...[...added, ...changes.rolesDrop ?? []].sort(byName).map(role => step(added.includes(role) ? titles.addServerRole : titles.dropServerRole, role)),
    ...mappingSteps(changes.mappings), ...permissionSteps(changes.permissions)
  ]
}
