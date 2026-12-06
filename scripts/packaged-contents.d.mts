/** Types for scripts/packaged-contents.mjs, which tests/packaging.test.ts imports. */
export function readAsar(path: string): Map<string, Buffer>
export function bareImports(code: string): string[]
export function builtScripts(root: string): Map<string, Buffer>
export function asarProblems(contents: ReadonlyMap<string, Buffer>): string[]
export function isReadyToRun(path: string): boolean
export const readyToRunAssemblies: readonly string[]
export const requiredLinuxIconSizes: readonly number[]
export const requiredIcoSizes: readonly number[]
export const requiredIcnsChunks: readonly string[]
export function appIconProblems(root: string): string[]
export function packagedIconProblems(resourcesDir: string, platform?: NodeJS.Platform): string[]
