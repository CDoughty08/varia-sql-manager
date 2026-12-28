import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { asFailure } from '../src/main/ssis-studio/failure'
import { registerSsisStudioPackageFilesIpc } from '../src/main/ssis-studio/package-files'
import { ssisSaveConnectionSchema } from '../src/shared/ssis-studio/connection-schemas'
import { ssisSavePackageVariablesSchema } from '../src/shared/ssis-studio/expressions'

const folder = 'src/main/ssis-studio'

describe('what a failed SSIS Studio request answers', () => {
  it("keeps the error's own message and code, and says the fallback for a request its schema refused", () => {
    expect(asFailure(Object.assign(new Error('The package is read-only.'), { code: 'INVALID_PARAMS' }), 'Could not save package variables.')).toEqual({ ok: false, error: 'The package is read-only.', code: 'INVALID_PARAMS' })
    expect(asFailure('no error object', 'Could not save package variables.')).toEqual({ ok: false, error: 'Could not save package variables.' })
    const refused = ssisSavePackageVariablesSchema.safeParse({ packageId: crypto.randomUUID(), variables: [{ name: '' }] })
    expect(refused.error?.message).toContain('"code"')
    expect(asFailure(refused.error, 'Could not save package variables.')).toEqual({ ok: false, error: 'Could not save package variables.' })
  })

  it("gives the reason of a schema's own rule, which is written for people", () => {
    const connection = { projectId: crypto.randomUUID(), scope: 'project', name: 'Sales', creationName: 'OLEDB', delayValidation: false, retainSameConnection: false, connectionString: '', propertyExpressions: [] }
    const answer = (more: object) => asFailure(ssisSaveConnectionSchema.safeParse({ ...connection, ...more }).error, 'Could not save SSIS connection manager.')
    expect(ssisSaveConnectionSchema.safeParse(connection).success).toBe(true)
    for (const name of ['Sales/Prod', 'HOST\\INST.Db']) expect(answer({ name })).toEqual({ ok: false, error: 'Connection manager name contains invalid characters.' })
    expect(answer({ name: 'a'.repeat(129) })).toEqual({ ok: false, error: 'Connection manager name must be 1 to 128 characters.' })
    expect(answer({ delayValidation: 'no' })).toEqual({ ok: false, error: 'Could not save SSIS connection manager.' })
  })

  it('answers a refused request over IPC in plain words', async () => {
    const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>()
    registerSsisStudioPackageFilesIpc({ ipcMain: { handle: (channel: string, handler: never) => handlers.set(channel, handler) }, trusted: () => true } as never)
    expect(await handlers.get('varia:ssis-studio-check-package-files')!({}, { packages: 1 })).toEqual({ ok: false, error: 'Could not check the open packages for changes.' })
  })

  it('is written once, so that no request answers with the JSON of a schema error', () => {
    const answering = readdirSync(folder).filter(file => file.endsWith('.ts') && /ok: false, error: (?!')/.test(readFileSync(`${folder}/${file}`, 'utf8')))
    expect(answering).toEqual(['failure.ts'])
  })
})
