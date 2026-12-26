import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { classifyVitestIsolation, classifyVitestOsScope } from './scripts/vitest-scope.mjs'

const osOnly = process.env.VARIA_VITEST_SCOPE === 'os'
const allowed = osOnly ? new Set(classifyVitestOsScope().osSensitive) : null
const { stateless, isolated } = classifyVitestIsolation()
const filter = (files: string[]) => allowed ? files.filter(file => allowed.has(file)) : files

const sharedTest = {
  testTimeout: 20000,
  hookTimeout: 20000,
  // Importing the real package downloads Electron when its binary is missing (tests/fixtures/electron.ts says more).
  alias: [{ find: /^electron$/, replacement: fileURLToPath(new URL('./tests/fixtures/electron.ts', import.meta.url)) }],
  // The alias does not reach Node's own require. Naming a folder makes the package return a path there without installing.
  env: { ELECTRON_OVERRIDE_DIST_PATH: resolve('node_modules/electron/dist') },
  // Monaco's ESM imports its CSS; inlining lets Vite turn those imports into empty modules for tests that load the editor.
  server: { deps: { inline: [/monaco-editor/] } }
}

export default defineConfig({
  test: {
    // The slow-test list says when each long test ran, to lay a starved one against check.mjs's other lanes.
    reporters: ['default', './tests/fixtures/slow-test-reporter.ts'],
    projects: [
      {
        test: {
          ...sharedTest,
          name: 'stateless',
          include: filter(stateless),
          isolate: false
        }
      },
      {
        test: {
          ...sharedTest,
          name: 'isolated',
          include: filter(isolated),
          isolate: true
        }
      }
    ]
  }
})
