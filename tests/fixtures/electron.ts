// What vitest loads for `electron` (vitest.config.ts). The npm package's own entry point downloads the application
// whenever its binary is missing, as it is in CI's check until its last step, and test files doing that at the same time
// break each other's half-written node_modules/electron.
const absent = (name: string): never => { throw new Error(`Electron's ${name} does not exist in vitest: mock 'electron' in the test that needs it.`) }

/** Main-process modules import it by value; a test that reaches a dialog brings its own. */
export const dialog = new Proxy({}, { get: (_target, name) => absent(`dialog.${String(name)}`) })
